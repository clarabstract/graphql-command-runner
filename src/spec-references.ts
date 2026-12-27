// What the schema's `@spec`s refer to in the entity specs: the item each one
// names, the check that it is there, and what each type and operation says.
import {
  getDirectiveValues,
  isEnumType,
  isInputObjectType,
  isObjectType,
  type DirectiveNode,
  type GraphQLArgument,
  type GraphQLEnumType,
  type GraphQLField,
  type GraphQLInputField,
  type GraphQLObjectType,
  type GraphQLSchema,
} from 'graphql';
import type { EntitySpecs } from './entity-specs.ts';
import { entityOf } from './link-positions.ts';
import { VERSION_ARGUMENT, camelCase, screamingSnakeCase } from './names.ts';
import { report, type Problems } from './problems.ts';
import { isRecordVersion, takesIdOf } from './record-references.ts';
import { isRootType, specPathOf, type Operation, type ServiceSchema } from './service-schema.ts';
import type { OperationDescription, SpecItem, SpecItemOf, TypeDescription } from './types.ts';

/** The item of a valid entity spec that `reference` names, or undefined when it names none of the kinds a `SpecItem` has. */
export function itemAt(specs: EntitySpecs, reference: string): SpecItem | undefined {
  const [folder, entity, section, key, inner, innerKey, ...more] = reference.split('.');
  const spec = folder === 'entities' && entity !== undefined ? specs.get(entity) : undefined;
  if (!spec || entity === undefined || more.length > 0) return undefined;
  if (section === undefined) return { kind: 'entity', entity };
  if (key === undefined) return undefined;
  if (section === 'properties') return inner === undefined && spec.properties.has(key) ? { kind: 'property', entity, property: key } : undefined;
  const lifecycle = section === 'lifecycles' ? spec.lifecycles.get(key) : undefined;
  if (!lifecycle) return undefined;
  if (inner === undefined) return { kind: 'lifecycle', entity, lifecycle: key };
  if (inner === 'states' && lifecycle.states.some((s) => s.name === innerKey)) return { kind: 'state', entity, lifecycle: key, state: innerKey! };
  if (inner === 'transitions' && lifecycle.transitions.some((t) => t.name === innerKey)) return { kind: 'transition', entity, lifecycle: key, transition: innerKey! };
  return undefined;
}

/** Whether `reference` is to an entity that `entity_spec_missing` or `entity_spec_invalid` names. */
function namesUnreadEntity(specs: EntitySpecs, reference: string): boolean {
  const entity = /^entities\.([^.]*)/.exec(reference)?.[1];
  return entity !== undefined && !specs.get(entity);
}

/** What a field of the object type `type` refers to. */
export function fieldRefersTo(schema: GraphQLSchema, specs: EntitySpecs, type: GraphQLObjectType, field: GraphQLField<unknown, unknown>): SpecItem | null {
  const entity = entityOf(schema, type);
  if (entity !== undefined && (field.name === 'id' || (isRecordVersion(field) && !specs.get(entity)?.properties.has('version')))) return null;
  const path = specPathOf(schema, field);
  if (path !== undefined) return itemAt(specs, path) ?? null;
  const property = entity === undefined ? undefined : [...(specs.get(entity)?.properties.keys() ?? [])].find((key) => camelCase(key) === field.name);
  return entity === undefined || property === undefined ? null : { kind: 'property', entity, property };
}

/** What `path` on an argument or input field refers to. */
export const pathRefersTo = (schema: GraphQLSchema, specs: EntitySpecs, on: GraphQLArgument | GraphQLInputField): SpecItem | null => itemAt(specs, specPathOf(schema, on) ?? '') ?? null;

/** The value or state each value of an enum refers to, when the enum's `path` names `item`. */
function enumMember(specs: EntitySpecs, item: SpecItem | undefined, name: string): SpecItem | null {
  const matches = (key: string) => screamingSnakeCase(key) === name;
  if (item?.kind === 'property') {
    const type = specs.get(item.entity)?.properties.get(item.property)?.type;
    const value = type?.kind === 'one-of' ? type.values.find(matches) : undefined;
    return value === undefined ? null : { ...item, kind: 'value', value };
  }
  if (item?.kind === 'lifecycle') {
    const state = specs.get(item.entity)?.lifecycles.get(item.lifecycle)?.states.find((s) => matches(s.name))?.name;
    return state === undefined ? null : { ...item, kind: 'state', state };
  }
  return null;
}

/** The arguments of one `@spec`. */
type SpecArguments = { readonly path?: string | null } & { readonly [list in 'creates' | 'performs' | 'changes' | 'removes']?: readonly string[] | null };

/** The arguments of an operation's own `@spec`. */
export const specOf = (schema: GraphQLSchema, field: GraphQLField<unknown, unknown>) => getDirectiveValues(schema.getDirective('spec')!, field.astNode!) as SpecArguments | undefined;

/** The kind of item each list of `@spec` holds, for those that say what an operation does. */
const LISTS = [
  ['creates', 'entity'],
  ['performs', 'transition'],
  ['changes', 'property'],
  ['removes', 'entity'],
] as const;

/** Every `@spec` in the service's own schema, with the object a problem with it names. */
function* specDirectives({ schema, document }: ServiceSchema): Generator<{ object: string; args: SpecArguments }> {
  const at = function* (object: string, node: { readonly directives?: readonly DirectiveNode[] | undefined }) {
    for (const directive of node.directives ?? []) {
      if (directive.name.value === 'spec') yield { object, args: getDirectiveValues(schema.getDirective('spec')!, { directives: [directive] }) as SpecArguments };
    }
  };
  const roots = [schema.getQueryType()?.name, schema.getMutationType()?.name];
  for (const definition of document.definitions) {
    const name = 'name' in definition && definition.name ? definition.name.value : 'schema';
    if ('directives' in definition) yield* at(name, definition);
    // The arguments of a directive the service declares.
    if ('arguments' in definition) for (const arg of definition.arguments ?? []) yield* at(`@${name}.${arg.name.value}`, arg);
    if (!('fields' in definition)) continue;
    for (const field of definition.fields ?? []) {
      const object = roots.includes(name) ? field.name.value : `${name}.${field.name.value}`;
      yield* at(object, field);
      if ('arguments' in field) for (const arg of field.arguments ?? []) yield* at(`${object}.${arg.name.value}`, arg);
    }
  }
}

/** Reports each `@spec` that names something its entity spec doesn't have. Goes after `checkTypesAgainstSpecs`. */
export function checkReferences(service: ServiceSchema, specs: EntitySpecs, problems: Problems): void {
  const unknown = (object: string, what: string) => report(problems, 'entity_reference_unknown', object, what);
  const reportedFields = new Set(problems.filter((p) => p.check === 'entity_field_without_property').map((p) => p.object));
  for (const { object, args } of specDirectives(service)) {
    if (reportedFields.has(object)) continue;
    for (const [list, kind] of LISTS) {
      for (const reference of args[list] ?? []) {
        if (namesUnreadEntity(specs, reference) || itemAt(specs, reference)?.kind === kind) continue;
        unknown(object, `its @spec ${list} ${reference}, which is no ${kind} in the entity specs`);
      }
    }
    const { path } = args;
    // A path to anything else, such as a rule or a scalar, is to something the runner doesn't read. One that goes on
    // past an item, such as to a property's limits, is checked as far as that item.
    const item = /^entities\.[^.]*\.(?:properties\.[^.]*|lifecycles\.[^.]*(?:\.(?:states|transitions)\.[^.]*)?)/.exec(path ?? '')?.[0];
    if (item !== undefined && !namesUnreadEntity(specs, item) && !itemAt(specs, item)) unknown(object, `its @spec names ${path}, and the entity spec has no ${item}`);
  }
  for (const type of ownTypes(service)) {
    if (!isEnumType(type)) continue;
    const path = specPathOf(service.schema, type);
    const item = path === undefined ? undefined : itemAt(specs, path);
    if (!item || item.kind === 'entity') continue;
    for (const { name } of type.getValues()) {
      if (!enumMember(specs, item, name)) unknown(`${type.name}.${name}`, `${path} has no value or state of that name`);
    }
  }
}

/** The types the service's own schema declares, in its order. */
function ownTypes({ schema, document }: ServiceSchema) {
  return document.definitions.flatMap((definition) => ('name' in definition && definition.kind.endsWith('TypeDefinition') && definition.name ? [schema.getType(definition.name.value)!] : []));
}

/** Each type as `describeService` gives it out. Only for a service with no problem. */
export function describeTypes(service: ServiceSchema, specs: EntitySpecs): TypeDescription[] {
  const { schema } = service;
  const refersTo = (type: Parameters<typeof specPathOf>[1]) => itemAt(specs, specPathOf(schema, type) ?? '');
  const describeEnum = (type: GraphQLEnumType): TypeDescription => {
    const item = refersTo(type);
    return { name: type.name, refersTo: item?.kind === 'property' || item?.kind === 'lifecycle' ? item : null, members: type.getValues().map(({ name }) => ({ name, refersTo: enumMember(specs, item, name), takesIdOf: null })) };
  };
  return ownTypes(service).flatMap((type): TypeDescription[] => {
    if (isEnumType(type)) return [describeEnum(type)];
    if (isInputObjectType(type)) {
      return [{ name: type.name, refersTo: refersTo(type) ?? null, members: Object.values(type.getFields()).map((f) => ({ name: f.name, refersTo: pathRefersTo(schema, specs, f), takesIdOf: takesIdOf(schema, specs, f) })) }];
    }
    if (!isObjectType(type) || isRootType(schema, type)) return [];
    return [{ name: type.name, refersTo: refersTo(type) ?? null, members: Object.values(type.getFields()).map((f) => ({ name: f.name, refersTo: fieldRefersTo(schema, specs, type, f), takesIdOf: null })) }];
  });
}

/** What `operation`'s `@spec` and its arguments' refer to. Only for a service with no problem. */
export function describeReferences(schema: GraphQLSchema, specs: EntitySpecs, { field, records }: Operation): Pick<OperationDescription, 'actsOn' | 'actsOnSeveral' | 'versionArgument' | 'creates' | 'performs' | 'changes' | 'removes' | 'arguments'> {
  const args = specOf(schema, field);
  const items = <K extends SpecItem['kind']>(references: readonly string[] | null | undefined, kind: K) =>
    [...new Set(references ?? [])].map((reference) => itemAt(specs, reference)).filter((item): item is SpecItemOf<K> => item?.kind === kind);
  return {
    creates: items(args?.creates, 'entity').map((item) => item.entity),
    performs: items(args?.performs, 'transition'),
    changes: items(args?.changes, 'property'),
    removes: items(args?.removes, 'entity').map((item) => item.entity),
    actsOn: records.actsOn,
    actsOnSeveral: records.actsOnSeveral,
    versionArgument: records.edit ? VERSION_ARGUMENT : null,
    arguments: field.args.map((arg) => ({
      name: arg.name,
      refersTo: pathRefersTo(schema, specs, arg),
      takesIdOf: takesIdOf(schema, specs, arg) ?? (records.actsOn?.idPath.length === 1 && records.actsOn.idPath[0] === arg.name ? records.actsOn.entity : null),
    })),
  };
}
