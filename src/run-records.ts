// The records an operation was given and gave back, for the record of who ran
// what. Only a value the schema ties to an entity's ID is one: nothing else a
// caller sent is looked at.
import type { GraphQLSchema } from 'graphql';
import type { EntitySpecs } from './entity-specs.ts';
import { decodeId } from './ids.ts';
import { inputObjectOf, takesIdOf, type InputValue } from './record-references.ts';
import type { OperationRecords } from './service-schema.ts';
import type { JsonValue, ObjectShape, ResponseShape } from './types.ts';

/** One record, by its entity's key and its ID as a lower-case UUID. */
export interface RecordReference {
  readonly entity: string;
  readonly id: string;
}

/** `value`, or each item of it when it is a list, lists in it opened too. */
const itemsOf = (value: unknown): unknown[] => (Array.isArray(value) ? value.flatMap(itemsOf) : value === null || value === undefined ? [] : [value]);

/** The IDs at `path` in an operation's arguments, as a handler gets them, a list on the way opened. */
export function idsAt(args: Record<string, unknown>, path: readonly string[]): string[] {
  return path.reduce<unknown[]>((values, step) => values.flatMap((value) => itemsOf((value as Record<string, unknown>)[step])), [args]) as string[];
}

/** Finds the records an operation's arguments name. `args` are the ones it declares itself, and `values` what a handler gets. */
export function givenRecords(schema: GraphQLSchema, specs: EntitySpecs, args: readonly InputValue[], { actsOn }: OperationRecords, values: Record<string, unknown>): RecordReference[] {
  const found: RecordReference[] = [];
  const read = (inputs: readonly InputValue[], from: Record<string, unknown>) => {
    for (const input of inputs) {
      const items = itemsOf(from[input.name]);
      const entity = takesIdOf(schema, specs, input);
      const type = inputObjectOf(input);
      if (entity !== null) for (const id of items) found.push({ entity, id: id as string });
      else if (type) for (const item of items) read(Object.values(type.getFields()), item as Record<string, unknown>);
    }
  };
  read(args, values);
  if (actsOn) for (const id of idsAt(values, actsOn.idPath)) found.push({ entity: actsOn.entity, id });
  return found;
}

/** What each type and field refers to, for `returnedRecords`: the entity whose ID a field holds, or undefined. */
export type EntityOfField = (type: string, field: string) => string | undefined;

/** Finds the records in an operation's result. */
export function returnedRecords(shape: ResponseShape, result: JsonValue, entityOfField: EntityOfField): RecordReference[] {
  const found: RecordReference[] = [];
  const readObject = (object: ObjectShape, value: JsonValue) => {
    for (const field of object.fields) read(field.shape, (value as Record<string, JsonValue>)[field.name]!, entityOfField(object.type, field.name));
  };
  const read = (s: ResponseShape, value: JsonValue, entity?: string): void => {
    if (value === null) return;
    if (s.kind === 'list') for (const item of value as readonly JsonValue[]) read(s.item, item, entity);
    else if (s.kind === 'object') readObject(s, value);
    else if (s.kind === 'scalar' && s.type === 'ID' && entity !== undefined) found.push({ entity, id: decodeId(value)! });
  };
  read(shape, result);
  return found;
}

/** Each record once, in the order given. */
export function withoutRepeats(records: readonly RecordReference[]): RecordReference[] {
  return [...new Map(records.map((record) => [`${record.entity} ${record.id}`, record])).values()];
}
