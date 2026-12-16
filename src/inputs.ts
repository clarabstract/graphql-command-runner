// Arguments: the wire forms of what a caller sends, checked as written in a
// document or as given in a variable, and turned into what a handler gets.
import {
  Kind,
  getNullableType,
  isInputObjectType,
  isListType,
  isScalarType,
  valueFromAST,
  type GraphQLArgument,
  type GraphQLInputField,
  type GraphQLInputType,
  type GraphQLSchema,
  type ValueNode,
  isInterfaceType,
  isObjectType,
} from 'graphql';
import { BadInputError } from './errors.ts';
import { IDEMPOTENCY_KEY, MAX_KEY_LENGTH } from './idempotency.ts';
import { decodeId, isWireId } from './ids.ts';
import { report, type Problems } from './problems.ts';
import { scalarRule } from './scalars.ts';
import { isRootType } from './service-schema.ts';

const notAnId = (path: string) => `${path} is not a valid ID: expected 26 Crockford base32 characters.`;
// Postgres text can't hold NUL, so a value carrying one could only fail later, as an internal error.
const holdsNul = (path: string) => `${path} must not contain a NUL character.`;

/**
 * Why a value written in a document or a schema isn't in wire form, beyond
 * what graphql-js checks: its `ID` takes any string or integer, and no type of
 * its own refuses a NUL. Undefined when it is sound, variables in it aside.
 */
export function literalProblem(type: GraphQLInputType, node: ValueNode, path: string): string | undefined {
  if (node.kind === Kind.VARIABLE || node.kind === Kind.NULL) return undefined;
  const t = getNullableType(type) as GraphQLInputType;
  if (isListType(t)) {
    const item = t.ofType as GraphQLInputType;
    if (node.kind !== Kind.LIST) return literalProblem(item, node, path);
    for (const [i, value] of node.values.entries()) {
      const problem = literalProblem(item, value, `${path}[${i}]`);
      if (problem) return problem;
    }
    return undefined;
  }
  if (isInputObjectType(t)) {
    if (node.kind !== Kind.OBJECT) return undefined;
    for (const { name, value } of node.fields) {
      const field = t.getFields()[name.value];
      const problem = field && literalProblem(field.type, value, `${path}.${name.value}`);
      if (problem) return problem;
    }
    return undefined;
  }
  if (isScalarType(t) && t.name === 'ID') return node.kind === Kind.STRING && isWireId(node.value) ? undefined : notAnId(path);
  return node.kind === Kind.STRING && node.value.includes('\0') ? holdsNul(path) : undefined;
}

/**
 * A value graphql-js has coerced to `type`, as a handler gets it: each ID a
 * UUID, each of the framework's scalars normalised. Throws `BadInputError`
 * for a malformed ID or a NUL in any text. A default value reaches this as
 * the schema wrote it, so the scalars' rules are applied here too.
 */
export function decodeInput(type: GraphQLInputType, value: unknown, path: string): unknown {
  if (value === null || value === undefined) return null;
  const t = getNullableType(type) as GraphQLInputType;
  if (isListType(t)) {
    const item = t.ofType as GraphQLInputType;
    return (Array.isArray(value) ? value : [value]).map((v, i) => decodeInput(item, v, `${path}[${i}]`));
  }
  if (isInputObjectType(t)) {
    const input = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [name, field] of Object.entries(t.getFields())) {
      if (Object.hasOwn(input, name)) out[name] = decodeInput(field.type, input[name], `${path}.${name}`);
    }
    return out;
  }
  if (isScalarType(t) && t.name === 'ID') {
    const uuid = decodeId(value);
    if (uuid === undefined) throw new BadInputError(notAnId(path));
    return uuid;
  }
  if (typeof value !== 'string') return value;
  if (value.includes('\0')) throw new BadInputError(holdsNul(path));
  const rule = isScalarType(t) ? scalarRule(t.name) : undefined;
  if (!rule) return value;
  const text = rule.input(value);
  if (text === undefined) throw new BadInputError(`${path} must be ${rule.expected}.`);
  return text;
}

/** An operation's arguments as its handler gets them. One with no value is absent. */
export function decodeArguments(args: readonly GraphQLArgument[], values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const arg of args) {
    if (Object.hasOwn(values, arg.name)) out[arg.name] = decodeInput(arg.type, values[arg.name], arg.name);
  }
  return out;
}

/** Why `key` can't be an idempotency key, or undefined when it can. */
export function keyProblem(key: string): string | undefined {
  return key.length >= 1 && key.length <= MAX_KEY_LENGTH ? undefined : `${IDEMPOTENCY_KEY} must be 1 to ${MAX_KEY_LENGTH} characters.`;
}

/**
 * Reports each default value that isn't a wire form of its type. graphql-js
 * quietly drops one that doesn't fit, so each is read again from its source.
 */
export function checkDefaults(schema: GraphQLSchema, problems: Problems): void {
  const check = (object: string, item: GraphQLArgument | GraphQLInputField) => {
    const node = item.astNode?.defaultValue;
    if (!node) return;
    const problem = valueFromAST(node, item.type) === undefined ? `its default value is not a valid ${String(item.type)}` : literalProblem(item.type, node, 'its default value');
    if (problem) report(problems, 'default_value_invalid', object, problem);
  };
  for (const type of Object.values(schema.getTypeMap())) {
    if (type.name.startsWith('__')) continue;
    if (isInputObjectType(type)) {
      for (const field of Object.values(type.getFields())) check(`${type.name}.${field.name}`, field);
    } else if (isObjectType(type) || isInterfaceType(type)) {
      const prefix = isRootType(schema, type) ? '' : `${type.name}.`;
      for (const field of Object.values(type.getFields())) for (const arg of field.args) check(`${prefix}${field.name}.${arg.name}`, arg);
    }
  }
  for (const directive of schema.getDirectives()) for (const arg of directive.args) check(`@${directive.name}.${arg.name}`, arg);
}
