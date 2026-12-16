// A handler's value, checked against the operation's shape and put in wire
// form, and the same check of a result an idempotency key remembered.
import { isEnumType, isScalarType, type GraphQLSchema } from 'graphql';
import { InvalidResultError } from './errors.ts';
import { encodeId, isWireId } from './ids.ts';
import { scalarRule } from './scalars.ts';
import type { DeclaredErrorValue, JsonValue, ObjectShape, ResponseShape } from './types.ts';

function invalid(path: string, why: string): never {
  throw new InvalidResultError(path, why);
}

type ReadLeaf = (type: string, value: unknown, path: string) => JsonValue;

/** How one source of values is read. */
interface Source {
  readonly leaf: ReadLeaf;
  readonly link: (type: string, value: unknown, path: string) => string;
  /** A handler may leave out a nullable field or an empty `errors`; a remembered result has every field. */
  readonly complete: boolean;
}

/** One key of an object a handler gave. What every object inherits, such as `constructor`, isn't a value of it. */
function property(value: object, name: string): unknown {
  const found = (value as Record<string, unknown>)[name];
  return !Object.hasOwn(value, name) && found === (Object.prototype as unknown as Record<string, unknown>)[name] ? undefined : found;
}

const isObject = (value: unknown): value is object => value !== null && typeof value === 'object' && !Array.isArray(value);

function readValue(source: Source, shape: ResponseShape, value: unknown, path: string): JsonValue {
  if (value === undefined && source.complete) invalid(path, 'it is missing');
  if (value === null || value === undefined) {
    if (shape.kind === 'errors' && value === undefined) return [];
    return shape.nullable ? null : invalid(path, 'there is no value, and the schema says there always is one');
  }
  switch (shape.kind) {
    case 'scalar':
    case 'enum':
      return source.leaf(shape.type, value, path);
    case 'link':
      return source.link(shape.type, value, path);
    case 'list':
      return readList(value, path, (item, at) => readValue(source, shape.item, item, at));
    case 'object':
      return readObject(source, shape, value, path);
    case 'errors':
      return readList(value, path, (item, at) => {
        const typename = isObject(item) ? property(item, '__typename') : undefined;
        const member = shape.members.find((m) => m.type === typename);
        if (!member) return invalid(at, "its __typename names none of the operation's declared errors");
        return { __typename: member.type, ...readObject(source, member, item, at) };
      });
  }
}

function readList(value: unknown, path: string, read: (item: unknown, path: string) => JsonValue): JsonValue[] {
  if (!Array.isArray(value)) return invalid(path, 'it is not a list');
  // By index, so a hole in the list is a missing item.
  return Array.from({ length: value.length }, (_, i) => read(value[i], `${path}[${i}]`));
}

function readObject(source: Source, shape: ObjectShape, value: unknown, path: string): Record<string, JsonValue> {
  if (!isObject(value)) return invalid(path, `it is not an object, as ${shape.type} is`);
  const out: Record<string, JsonValue> = {};
  for (const { name, shape: field } of shape.fields) out[name] = readValue(source, field, property(value, name), `${path}.${name}`);
  return out;
}

function handlerSource(schema: GraphQLSchema): Source {
  return {
    complete: false,
    leaf(name, value, path) {
      if (name === 'ID') return encodeId(value) ?? invalid(path, 'an ID must be a UUID');
      const rule = scalarRule(name);
      if (rule && !isEnumType(schema.getType(name))) return rule.output(value) ?? invalid(path, `a ${name} must be ${rule.returned}`);
      // graphql-js would turn an object, such as a JS Date, into whatever text or number it can.
      if (typeof value === 'object') return invalid(path, `an object is not a ${name}`);
      const type = schema.getType(name);
      if (!isScalarType(type) && !isEnumType(type)) return invalid(path, `${name} is not in the schema`);
      let sent: JsonValue;
      try {
        sent = type.serialize(value) as JsonValue;
      } catch {
        return invalid(path, `it is not a ${name}`);
      }
      // JSON has no negative zero, so the first answer would differ from a remembered one.
      return sent === 0 ? 0 : sent;
    },
    link: (type, value, path) =>
      encodeId(isObject(value) ? property(value, 'id') : value) ?? invalid(path, `it must be the linked ${type}'s ID, a UUID, or an object with it as id`),
  };
}

function rememberedSource(schema: GraphQLSchema): Source {
  const wireId = (value: unknown, path: string) => (isWireId(value) ? value : invalid(path, 'it is not an ID'));
  return {
    complete: true,
    leaf(name, value, path) {
      if (name === 'ID') return wireId(value, path);
      const type = schema.getType(name);
      const fits = (): boolean => {
        if (isEnumType(type)) return typeof value === 'string' && type.getValue(value) !== undefined;
        const rule = scalarRule(name);
        if (rule) return typeof value === 'string' && rule.input(value) === value;
        if (name === 'Boolean') return typeof value === 'boolean';
        if (name === 'String') return typeof value === 'string';
        if (typeof value !== 'number') return false;
        return name === 'Float' || (Number.isInteger(value) && Math.abs(value) <= 2 ** 31 && value !== 2 ** 31);
      };
      return fits() ? (value as JsonValue) : invalid(path, `it is not a ${name}`);
    },
    link: (_type, value, path) => wireId(value, path),
  };
}

export interface ResultReader {
  /** A handler's value as `result`: every field, in wire form, each link a bare ID. Throws `InvalidResultError` when it doesn't fit. */
  fromHandler(value: unknown): JsonValue;
  /** A remembered result, checked against the shape the operation has now. */
  fromMemory(value: unknown): JsonValue;
}

export function resultReader(schema: GraphQLSchema, operation: string, shape: ResponseShape): ResultReader {
  const [handler, remembered] = [handlerSource(schema), rememberedSource(schema)];
  return {
    fromHandler: (value) => readValue(handler, shape, value, operation),
    fromMemory: (value) => readValue(remembered, shape, value, operation),
  };
}

/** The declared errors in an operation's result, in order. */
export function declaredErrorsIn(shape: ResponseShape, result: JsonValue): readonly DeclaredErrorValue[] {
  if (shape.kind !== 'object' || result === null) return [];
  const field = shape.fields.find((f) => f.shape.kind === 'errors');
  return field ? ((result as Record<string, JsonValue>)[field.name] as unknown as DeclaredErrorValue[]) : [];
}

/** `result` with each link as an object with its `id`, the form a document selects from. */
export function withLinkObjects(shape: ResponseShape, result: JsonValue): JsonValue {
  if (result === null) return null;
  const ofObject = (object: ObjectShape, value: JsonValue) => {
    const out: Record<string, JsonValue> = { ...(value as Record<string, JsonValue>) };
    for (const { name, shape: field } of object.fields) out[name] = withLinkObjects(field, out[name]!);
    return out;
  };
  switch (shape.kind) {
    case 'scalar':
    case 'enum':
      return result;
    case 'link':
      return { id: result };
    case 'list':
      return (result as JsonValue[]).map((item) => withLinkObjects(shape.item, item));
    case 'object':
      return ofObject(shape, result);
    case 'errors':
      return (result as unknown as DeclaredErrorValue[]).map((error) => ofObject(shape.members.find((m) => m.type === error.__typename)!, error));
  }
}
