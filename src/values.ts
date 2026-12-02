import {
  GraphQLError,
  getNullableType,
  isAbstractType,
  isEnumType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  type GraphQLArgument,
  type GraphQLInputType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
} from 'graphql';
import { decodeId, encodeId } from './ids.ts';
import { badInput, InvalidResultError } from './errors.ts';
import { isEntityType } from './response-documents.ts';

// Arguments in: wire-form IDs become UUIDs before a handler sees them.

function decodeInput(type: GraphQLInputType, value: unknown, path: string): unknown {
  if (value === null || value === undefined) return value;
  const t = getNullableType(type) as GraphQLInputType;
  if (isListType(t)) {
    const item = t.ofType as GraphQLInputType;
    return Array.isArray(value) ? value.map((v, i) => decodeInput(item, v, `${path}[${i}]`)) : decodeInput(item, value, path);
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
    if (uuid === undefined) throw badInput(`${path} is not a valid ID: expected 26 Crockford base32 characters.`);
    return uuid;
  }
  // Postgres text can't hold NUL, so a value carrying one could only fail later, as an internal error.
  if (typeof value === 'string' && value.includes('\0')) throw badInput(`${path} must not contain a NUL character.`);
  return value;
}

/** The operation's arguments as its handler gets them. Throws a bad-input GraphQL error for a malformed ID or a NUL in any text. */
export function decodeArguments(args: readonly GraphQLArgument[], values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const arg of args) {
    if (Object.hasOwn(values, arg.name)) out[arg.name] = decodeInput(arg.type, values[arg.name], arg.name);
  }
  return out;
}

// Results out: checked against the schema and given wire-form IDs while the
// transaction is still open, so a result that can't be sent rolls back.

function invalid(path: string, why: string): never {
  throw new InvalidResultError(`The handler's result doesn't fit the schema at ${path}: ${why}`);
}

function prepareObject(schema: GraphQLSchema, type: GraphQLObjectType, value: unknown, path: string, insideEntity: boolean): Record<string, unknown> {
  const entity = isEntityType(schema, type);
  if (entity && insideEntity) {
    // A link. The handler gives the linked entity's ID, or an object carrying it; only the ID goes on.
    const id = encodeId(value !== null && typeof value === 'object' ? (value as { id?: unknown }).id : value);
    if (id === undefined) invalid(path, `expected the linked ${type.name}'s ID (a UUID), or an object with it as id`);
    return { __typename: type.name, id };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(path, `expected an object for ${type.name}`);
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = { __typename: type.name };
  for (const [name, field] of Object.entries(type.getFields())) {
    // Fields that take arguments would need resolvers of their own; none are served yet.
    if (field.args.length > 0) continue;
    out[name] = prepareOutput(schema, field.type, source[name], `${path}.${name}`, insideEntity || entity);
  }
  return out;
}

/**
 * Checks a value against an output type and returns it ready to serialize:
 * only the schema's fields, every ID in wire form, `__typename` on every
 * object so unions resolve, and each link (an entity inside another entity,
 * given as its ID or as an object carrying its `id`) as `{ id }` alone.
 * Throws `InvalidResultError` if it doesn't fit.
 */
export function prepareOutput(schema: GraphQLSchema, type: GraphQLOutputType, value: unknown, path: string, insideEntity = false): unknown {
  if (isNonNullType(type)) {
    if (value === null || value === undefined) invalid(path, 'missing, but the schema says it is never null');
    return prepareOutput(schema, type.ofType, value, path, insideEntity);
  }
  if (value === null || value === undefined) return null;
  if (isListType(type)) {
    if (!Array.isArray(value)) invalid(path, 'expected a list');
    return value.map((v, i) => prepareOutput(schema, type.ofType, v, `${path}[${i}]`, insideEntity));
  }
  if (isScalarType(type)) {
    if (type.name === 'ID') {
      const wire = encodeId(value);
      if (wire === undefined) invalid(path, 'an ID must be a UUID');
      return wire;
    }
    try {
      return type.serialize(value);
    } catch (error) {
      invalid(path, error instanceof GraphQLError ? error.message : String(error));
    }
  }
  if (isEnumType(type)) {
    try {
      return type.serialize(value);
    } catch (error) {
      invalid(path, error instanceof GraphQLError ? error.message : String(error));
    }
  }
  if (isAbstractType(type)) {
    const typename = (value as { __typename?: unknown }).__typename;
    if (typeof typename !== 'string') invalid(path, `a ${type.name} needs a __typename naming its member type`);
    const concrete = schema.getType(typename);
    if (!isObjectType(concrete) || !schema.isSubType(type, concrete)) invalid(path, `${typename} is not a member of ${type.name}`);
    return prepareObject(schema, concrete, value, path, insideEntity);
  }
  if (isObjectType(type)) return prepareObject(schema, type, value, path, insideEntity);
  return invalid(path, `unsupported type ${String(type)}`);
}
