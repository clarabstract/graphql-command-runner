// Which record or records an operation acts on, whether it edits them, and
// which entity's ID each argument takes, all worked out from the schema by
// the rules `OperationDescription` gives.
import {
  getNamedType,
  getNullableType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isObjectType,
  type GraphQLArgument,
  type GraphQLField,
  type GraphQLInputField,
  type GraphQLInputObjectType,
  type GraphQLSchema,
} from 'graphql';
import type { EntitySpecs } from './entity-specs.ts';
import { entityOf } from './link-positions.ts';
import { specPathOf, type OperationRecords } from './service-schema.ts';
import { itemAt, pathRefersTo, specOf } from './spec-references.ts';
import type { OperationDescription, SpecItem } from './types.ts';

/** An argument, or a field of an input object. */
export type InputValue = GraphQLArgument | GraphQLInputField;

/** The input object type a value holds, alone or in lists, or undefined when it holds anything else. */
export function inputObjectOf(value: InputValue): GraphQLInputObjectType | undefined {
  const type = getNamedType(value.type);
  return isInputObjectType(type) ? type : undefined;
}

export const isIdValue = (value: InputValue) => getNamedType(value.type).name === 'ID';

/** Whether a field of an entity's type is its record's version, for an edit to be based on. */
export const isRecordVersion = (field: GraphQLField<unknown, unknown>) => field.name === 'version' && String(field.type) === 'Int!';

export const isPropertyOf = (item: SpecItem | null, entity: string) => item?.kind === 'property' && item.entity === entity;
export const isEntity = (item: SpecItem | null, entity: string) => item?.kind === 'entity' && item.entity === entity;

/** Whether a value says nothing of what it is. A reference to another package's or a solution's item says something, though it is no `SpecItem`. */
export function refersToNothing(schema: GraphQLSchema, specs: EntitySpecs, value: InputValue): boolean {
  return pathRefersTo(schema, specs, value) === null && !/^[^.:]+:/.test(specPathOf(schema, value) ?? '');
}

/** Each argument and each field at any depth inside one, once, however many ways lead to it. */
export function everyValue(args: readonly InputValue[]): InputValue[] {
  const seen = new Set<GraphQLInputObjectType>();
  const found: InputValue[] = [];
  const read = (values: readonly InputValue[]) => {
    for (const value of values) {
      found.push(value);
      const inside = inputObjectOf(value);
      if (!inside || seen.has(inside)) continue;
      seen.add(inside);
      read(Object.values(inside.getFields()));
    }
  };
  read(args);
  return found;
}

/** The key of the entity whose ID `value` takes, from what it refers to alone. */
export function takesIdOf(schema: GraphQLSchema, specs: EntitySpecs, value: InputValue): string | null {
  const type = getNullableType(value.type);
  const item = isListType(type) ? getNullableType(type.ofType) : type;
  if (String(item) !== 'ID') return null;
  const to = pathRefersTo(schema, specs, value);
  if (to?.kind === 'entity') return to.entity;
  const property = to?.kind === 'property' ? specs.get(to.entity)?.properties.get(to.property)?.type : undefined;
  return property?.kind === 'link' ? property.entity : null;
}

type IdPath = readonly [string, ...string[]];
interface Found {
  readonly path: IdPath;
  readonly value: InputValue;
}

/** The values of type `ID!` that are always there, outside any list. */
function singleIds(args: readonly InputValue[], above: readonly string[] = []): Found[] {
  return args.flatMap((value): Found[] => {
    const path: IdPath = [...above, value.name] as unknown as IdPath;
    if (!isNonNullType(value.type)) return [];
    const type = value.type.ofType;
    if (isInputObjectType(type)) return singleIds(Object.values(type.getFields()), path);
    return String(type) === 'ID' ? [{ path, value }] : [];
  });
}

/** The values of type `ID!`, always there, with exactly one list around them. */
function listedIds(args: readonly InputValue[], above: readonly string[] = [], inList = false): Found[] {
  return args.flatMap((value): Found[] => {
    const path: IdPath = [...above, value.name] as unknown as IdPath;
    if (!isNonNullType(value.type)) return [];
    let type = value.type.ofType;
    let listed = inList;
    if (isListType(type)) {
      if (inList || !isNonNullType(type.ofType)) return [];
      type = type.ofType.ofType;
      listed = true;
    }
    if (isInputObjectType(type)) return listedIds(Object.values(type.getFields()), path, listed);
    return listed && String(type) === 'ID' ? [{ path, value }] : [];
  });
}

/** What the schema says of the records `field`, an operation without the runner's own arguments, acts on. */
export function readRecords(schema: GraphQLSchema, specs: EntitySpecs, kind: 'query' | 'mutation', field: GraphQLField<unknown, unknown>): OperationRecords {
  const entities = new Set<string>();
  if (kind === 'query') {
    const type = getNullableType(field.type);
    const entity = isObjectType(type) ? entityOf(schema, type) : undefined;
    if (entity !== undefined && specs.get(entity)) entities.add(entity);
  } else {
    const spec = specOf(schema, field);
    for (const reference of [...(spec?.performs ?? []), ...(spec?.changes ?? []), ...(spec?.removes ?? [])]) {
      const item = itemAt(specs, reference);
      if (item) entities.add(item.entity);
    }
    for (const reference of spec?.creates ?? []) entities.delete(itemAt(specs, reference)?.entity ?? '');
  }
  /** The entity a value refers to itself, when it is one of these. */
  const marks = ({ value }: Found): string | undefined => {
    const item = pathRefersTo(schema, specs, value);
    return item?.kind === 'entity' && entities.has(item.entity) ? item.entity : undefined;
  };

  const actsOn = ((): OperationDescription['actsOn'] => {
    const ids = singleIds(field.args);
    const marked = ids.filter((id) => marks(id) !== undefined);
    const bare = ids.filter(({ value }) => value.name === 'id' && refersToNothing(schema, specs, value));
    if (bare.length > 0) {
      const [entity, ...others] = entities;
      return bare.length === 1 && marked.length === 0 && entity !== undefined && others.length === 0 ? { entity, idPath: bare[0]!.path } : null;
    }
    const chosen = marked.length === 1 ? marked : marked.filter(({ value }) => value.name === 'id');
    return chosen.length === 1 ? { entity: marks(chosen[0]!)!, idPath: chosen[0]!.path } : null;
  })();
  const several = kind === 'mutation' && !actsOn ? listedIds(field.args).filter((id) => marks(id) !== undefined) : [];
  const actsOnSeveral = several.length === 1 ? { entity: marks(several[0]!)!, idPath: several[0]!.path } : null;

  const entity = (actsOn ?? actsOnSeveral)?.entity;
  const edit = kind === 'mutation' && entity !== undefined && everyValue(field.args).some((value) => isPropertyOf(pathRefersTo(schema, specs, value), entity));
  return { actsOn, actsOnSeveral, edit };
}
