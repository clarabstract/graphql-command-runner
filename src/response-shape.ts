// What every surface but GraphQL returns for an operation, from the schema
// alone: its shape, and the generated document that selects it. The rule is
// the one `describeService` documents.
import {
  getNamedType,
  getNullableType,
  isEnumType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
} from 'graphql';
import { DOCUMENT_LIMITS } from './document-limits.ts';
import { isEntityType, positionOf, resultPosition, type Position } from './link-positions.ts';
import { report, type Problems } from './problems.ts';
import { isRootType, type Operation, type ServiceSchema } from './service-schema.ts';
import type { ObjectShape, ResponseShape } from './types.ts';

/** Whether a null result of `operation` means nothing was found: it returns one nullable entity. */
export function nullIsNotFound(schema: GraphQLSchema, operation: Operation): boolean {
  return isObjectType(operation.field.type) && isEntityType(schema, operation.field.type);
}

/** Thrown when a shape has more fields than a document may have tokens, before it is all made. */
class TooManyFields extends Error {}

/**
 * The shape of `operation`'s result. Reports what stops it from having one,
 * and gives undefined then.
 */
export function readResponseShape(schema: GraphQLSchema, operation: Operation, problems: Problems): ResponseShape | undefined {
  const before = problems.length;
  let fieldsLeft: number = DOCUMENT_LIMITS.maxTokens;
  // Reported once each, so a refused field is left out and the walk goes on to find the rest.
  const unsupported = (path: string, what: string): undefined => report(problems, 'response_shape_unsupported', path, `the result would hold ${what}, which not every surface can carry`) as undefined;

  const ofType = (type: GraphQLOutputType, path: string, at: Position, around: readonly GraphQLObjectType[]): ResponseShape | undefined => {
    const nullable = !isNonNullType(type);
    const t = getNullableType(type) as GraphQLOutputType;
    if (isListType(t)) {
      const item = t.ofType as GraphQLOutputType;
      if (isListType(getNullableType(item))) return unsupported(path, 'a list of lists');
      if (!isNonNullType(item)) return unsupported(path, 'a list whose items may be null');
      const union = getNullableType(item);
      if (isUnionType(union) && at.declaredErrors) {
        // Each error stands as the operation's own, but still inside the payload, for a value type that holds itself.
        const members = union.getTypes().map((member) => ofObject(member, path, at, around));
        return { nullable, kind: 'errors', members: members.filter((m) => m !== undefined) };
      }
      const shape = ofType(item, path, at, around);
      return shape && { nullable, kind: 'list', item: shape };
    }
    if (isScalarType(t)) return { nullable, kind: 'scalar', type: t.name };
    if (isEnumType(t)) return { nullable, kind: 'enum', type: t.name };
    if (!isObjectType(t)) return unsupported(path, `${isUnionType(t) ? 'a union' : 'an interface'} (${String(t)})`);
    // `root_type_returned` reports it.
    if (isRootType(schema, t)) return undefined;
    if (at.link) {
      const id = t.getFields()['id'];
      // A link is sent as its entity's ID, so the ID must always be there.
      if (!id || String(id.type) !== 'ID!') return unsupported(path, `a link to ${t.name}, which has no id: ID! field`);
      if (id.args.length > 0) return takesArguments(`${path}.id`);
      return { nullable, kind: 'link', type: t.name };
    }
    const shape = ofObject(t, path, at, around);
    return shape && { nullable, ...shape };
  };

  const takesArguments = (path: string): undefined =>
    report(problems, 'field_takes_arguments', path, 'the result would hold this field, and it takes arguments, which only operations can') as undefined;

  const ofObject = (type: GraphQLObjectType, path: string, at: Position, around: readonly GraphQLObjectType[]): ObjectShape | undefined => {
    // An entity inside itself is a link, so only other types can go round for ever.
    if (around.includes(type)) return unsupported(path, `${type.name} inside itself`);
    const inside = isEntityType(schema, type) ? around : [...around, type];
    const fields: { name: string; shape: ResponseShape }[] = [];
    for (const field of Object.values(type.getFields())) {
      if (fieldsLeft-- <= 0) throw new TooManyFields();
      const fieldPath = `${path}.${field.name}`;
      if (field.args.length > 0) {
        takesArguments(fieldPath);
        continue;
      }
      const shape = ofType(field.type, fieldPath, positionOf(schema, type, field, at), inside);
      if (shape) fields.push({ name: field.name, shape });
    }
    return { kind: 'object', type: type.name, fields };
  };

  let shape: ResponseShape | undefined;
  try {
    shape = ofType(operation.field.type, operation.name, resultPosition(operation.field.type), []);
  } catch (error) {
    if (!(error instanceof TooManyFields)) throw error;
    report(problems, 'response_document_too_large', operation.name, `its result has more than ${DOCUMENT_LIMITS.maxTokens} fields`);
  }
  if (!shape || problems.length > before) return undefined;
  // Null is `notFound` there, never an `ok` result.
  return nullIsNotFound(schema, operation) ? { ...shape, nullable: false } : shape;
}

/**
 * The object types some operation's result holds in full, not as a link. Goes
 * by the same positions as `readResponseShape`, but however large a result is,
 * and is only right for a service whose results are all supported.
 */
export function objectTypesInFull({ schema, operations }: ServiceSchema): ReadonlySet<GraphQLObjectType> {
  const inFull = new Set<GraphQLObjectType>();
  const seen = new Set<string>();
  const visit = (type: GraphQLOutputType, at: Position): void => {
    const named = getNamedType(type);
    if (isUnionType(named) && at.declaredErrors) return named.getTypes().forEach((member) => visit(member, at));
    if (!isObjectType(named) || at.link) return;
    const key = JSON.stringify([named.name, at.result, at.declaredErrors, at.insideEntity]);
    if (seen.has(key)) return;
    seen.add(key);
    inFull.add(named);
    for (const field of Object.values(named.getFields())) visit(field.type, positionOf(schema, named, field, at));
  };
  for (const { field } of operations) visit(field.type, resultPosition(field.type));
  return inFull;
}

/** The generated document for `operation`, whose result has `shape`. */
export function generateResponseDocument(operation: Operation, shape: ResponseShape): string {
  const { name, kind, field } = operation;
  const aliases = errorFieldAliases(shape);
  const select = (s: ResponseShape): string => {
    switch (s.kind) {
      case 'scalar':
      case 'enum':
        return '';
      case 'link':
        return ' { id }';
      case 'list':
        return select(s.item);
      case 'object':
        return ` { ${selectFields(s)} }`;
      case 'errors':
        return ` { __typename ${s.members.map((m) => `... on ${m.type} { ${selectFields(m)} }`).join(' ')} }`;
    }
  };
  const selectFields = (object: ObjectShape) =>
    object.fields
      .map((f) => {
        const alias = aliases.get(`${object.type}.${f.name}`);
        return `${alias ? `${alias}: ` : ''}${f.name}${select(f.shape)}`;
      })
      .join(' ');
  // A non-null argument with a default may be left out, so its variable may be too.
  const variables = field.args.map((a) => `$${a.name}: ${String(a.defaultValue === undefined ? a.type : getNullableType(a.type))}`).join(', ');
  const args = field.args.map((a) => `${a.name}: $${a.name}`).join(', ');
  return `${kind} ${name}${variables && `(${variables})`} { ${name}${args && `(${args})`}${select(shape)} }`;
}

/**
 * The fields of declared errors that need an alias, as `<type>.<field>` to the
 * alias. GraphQL merges the fields one document selects under one name, even
 * on two error types that no value can both be, and refuses the document when
 * their types differ. The first type keeps the name.
 */
function errorFieldAliases(shape: ResponseShape): ReadonlyMap<string, string> {
  const aliases = new Map<string, string>();
  const errors = shape.kind === 'object' ? shape.fields.find((f) => f.shape.kind === 'errors')?.shape : undefined;
  if (errors?.kind !== 'errors') return aliases;

  const keyOf = (type: string, field: string) => aliases.get(`${type}.${field}`) ?? field;
  const responseOf = (s: ResponseShape): ReadonlyMap<string, ResponseShape> | undefined => {
    if (s.kind === 'object') return new Map(s.fields.map((f) => [keyOf(s.type, f.name), f.shape]));
    if (s.kind === 'link') return new Map([['id', { nullable: false, kind: 'scalar', type: 'ID' }]]);
    return undefined;
  };
  /** Whether GraphQL refuses to merge two fields of these shapes: it asks for the same nullability, lists and leaf types all the way down. */
  const clash = (a: ResponseShape, b: ResponseShape): boolean => {
    if (a.nullable !== b.nullable) return true;
    if (a.kind === 'list' || b.kind === 'list') return a.kind !== 'list' || b.kind !== 'list' || clash(a.item, b.item);
    const [inA, inB] = [responseOf(a), responseOf(b)];
    if (inA && inB) return [...inA].some(([key, sub]) => inB.has(key) && clash(sub, inB.get(key)!));
    return Boolean(inA || inB) || (a as { type: string }).type !== (b as { type: string }).type;
  };

  const taken = new Set(errors.members.flatMap((m) => m.fields.map((f) => f.name)));
  // An alias can change what a field that holds one of these types selects, so it goes on until nothing clashes.
  for (let changed = true; changed; ) {
    changed = false;
    const first = new Map<string, ResponseShape[]>();
    for (const member of errors.members) {
      for (const field of member.fields) {
        const key = keyOf(member.type, field.name);
        const earlier = first.get(key) ?? [];
        if (earlier.some((s) => clash(s, field.shape))) {
          let alias = `${member.type}_${field.name}`;
          while (taken.has(alias)) alias += '_';
          taken.add(alias);
          aliases.set(`${member.type}.${field.name}`, alias);
          changed = true;
        } else first.set(key, [...earlier, field.shape]);
      }
    }
  }
  return aliases;
}
