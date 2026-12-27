// Whether every mutation that may change a record says which one and what each
// argument is for, so that no edit goes without a version, and whether a
// mutation's roles agree with who may write what every tenant shares.
import { getDirectiveValues, isObjectType, type GraphQLInputObjectType, type GraphQLSchema } from 'graphql';
import type { EntitySpecs, WrittenBy } from './entity-specs.ts';
import { entityOf } from './link-positions.ts';
import { report, type Problems } from './problems.ts';
import { everyValue, inputObjectOf, isEntity, isIdValue, isPropertyOf, isRecordVersion, refersToNothing, type InputValue } from './record-references.ts';
import { declaredRoles, ownArguments, type Operation, type ServiceSchema } from './service-schema.ts';
import { itemAt, pathRefersTo, specOf } from './spec-references.ts';

const isNotNewValue = (schema: GraphQLSchema, value: InputValue) => getDirectiveValues(schema.getDirective('notNewValue')!, value.astNode!) !== undefined;

/** Whether more than `most` ways lead to a value inside `values` that `matches`. An input type inside itself gives more than any number of ways. */
function moreThan(most: number, values: readonly InputValue[], matches: (value: InputValue) => boolean): boolean {
  const holds = (type: GraphQLInputObjectType) => everyValue(Object.values(type.getFields())).some(matches);
  let found = 0;
  const read = (inside: readonly InputValue[], around: readonly GraphQLInputObjectType[]): boolean =>
    inside.some((value) => {
      if (matches(value) && ++found > most) return true;
      const type = inputObjectOf(value);
      // Every type gone into holds a match, so the walk soon ends.
      if (!type || !holds(type)) return false;
      return around.includes(type) || read(Object.values(type.getFields()), [...around, type]);
    });
  return read(values, []);
}

/** Reports each edit the runner couldn't protect from being based on an outdated record. Goes after `checkReferences`. */
export function checkEdits({ schema, operations }: ServiceSchema, specs: EntitySpecs, problems: Problems): void {
  const unknown = problems.filter((p) => p.check === 'entity_reference_unknown').map((p) => p.object);
  const refersTo = (value: InputValue) => pathRefersTo(schema, specs, value);
  for (const operation of operations) {
    if (operation.kind !== 'mutation' || unknown.some((object) => object === operation.name || object.startsWith(`${operation.name}.`))) continue;
    const { name, records } = operation;
    const args = ownArguments(operation);
    const values = everyValue(args);
    const spec = specOf(schema, operation.field);
    const creates = (entity: string) => (spec?.creates ?? []).some((reference) => itemAt(specs, reference)?.entity === entity);
    const changes = (entity: string) => (spec?.changes ?? []).some((reference) => isPropertyOf(itemAt(specs, reference) ?? null, entity));
    const target = records.actsOn ?? records.actsOnSeveral;

    for (const [entity, entitySpec] of specs) {
      if (!entitySpec || entity === target?.entity) continue;
      const mayChange = changes(entity) || (!creates(entity) && values.some((value) => isPropertyOf(refersTo(value), entity)));
      const mayName = (value: InputValue) => isIdValue(value) && (isEntity(refersTo(value), entity) || refersToNothing(schema, specs, value));
      if (mayChange && values.some(mayName)) {
        report(problems, 'edit_record_unclear', name, `it may change a record of entities.${entity} that it is given the ID of, and the schema doesn't say which argument, or which list, holds the ID`);
      }
    }
    if (!target || !(records.edit || changes(target.entity))) continue;

    const { entity, idPath } = target;
    const names = (value: InputValue) => isIdValue(value) && isEntity(refersTo(value), entity);
    const found = idPath.reduce<{ value?: InputValue; inside: readonly InputValue[] }>(
      ({ inside }, step) => {
        const value = inside.find((v) => v.name === step)!;
        return { value, inside: Object.values(inputObjectOf(value)?.getFields() ?? {}) };
      },
      { inside: args },
    ).value!;
    if (moreThan(names(found) ? 1 : 0, args, names)) {
      report(problems, 'edit_record_unclear', name, `it takes the ID of another record of entities.${entity} than the one at ${idPath.join('.')}, and only that one's version is compared`);
    }
    checkArguments(schema, operation, entity, idPath, refersTo, problems);
  }

  for (const entity of new Set(operations.flatMap(({ records }) => (records.edit ? [(records.actsOn ?? records.actsOnSeveral)!.entity] : [])))) {
    const hasProperty = specs.get(entity)?.properties.has('version');
    for (const type of Object.values(schema.getTypeMap())) {
      if (!isObjectType(type) || entityOf(schema, type) !== entity) continue;
      const field = type.getFields()['version'];
      if (hasProperty) report(problems, 'edit_without_version', type.name, `an operation edits entities.${entity}, whose spec has a property named version, and version is the name of the record's own`);
      else if (!field || !isRecordVersion(field)) report(problems, 'edit_without_version', type.name, `an operation edits entities.${entity}, so it needs a field version: Int!`);
    }
  }
}

/** Reports each argument, and each field inside one, that isn't the record's ID, a new value for it, or marked as neither. */
function checkArguments(schema: GraphQLSchema, { name, ...operation }: Operation, entity: string, idPath: readonly string[], refersTo: (value: InputValue) => ReturnType<typeof pathRefersTo>, problems: Problems): void {
  const seen = new Set<GraphQLInputObjectType>();
  /** `steps` is what is left of the way to the record's ID, when these values are on it. */
  const check = (values: readonly InputValue[], within: string, steps: readonly string[]) => {
    for (const value of values) {
      const object = `${within}.${value.name}`;
      const property = isPropertyOf(refersTo(value), entity);
      const marked = isNotNewValue(schema, value);
      if (property) {
        if (marked) report(problems, 'edit_argument_unclear', object, `it refers to a property of entities.${entity}, so it is the new value, and @notNewValue says that it isn't`);
        continue;
      }
      const onTheWay = steps[0] === value.name;
      const type = inputObjectOf(value);
      if (type) {
        // The fields on the way to the ID are read apart: the same type may stand elsewhere too, where its ID is another record's.
        if (!onTheWay && seen.has(type)) continue;
        if (!onTheWay) seen.add(type);
        check(Object.values(type.getFields()), type.name, onTheWay ? steps.slice(1) : []);
      } else if (!(onTheWay && steps.length === 1) && !marked) {
        report(problems, 'edit_argument_unclear', object, `${name} changes a record of entities.${entity}, and this is neither its ID nor a new value for one of its properties. Give it a @spec path to the property it sets, or mark it @notNewValue`);
      }
    }
  };
  check(ownArguments(operation), name, idPath);
}

/** Reports each role a shared entity's spec names that the schema doesn't have, and each mutation open to a role that spec keeps from doing what it does. */
export function checkSharedRoles({ schema, operations }: ServiceSchema, specs: EntitySpecs, problems: Problems): void {
  const declared = new Set(declaredRoles(schema).map((role) => role.name));
  for (const spec of specs.values()) {
    if (!spec?.shared) continue;
    const { add, change, remove } = spec.shared;
    const missing = [...new Set([...(add === 'everyone' ? [] : add), ...change, ...remove])].filter((role) => !declared.has(role));
    if (missing.length > 0) report(problems, 'shared_role_unknown', `entities.${spec.name}`, `its written-by names ${missing.join(', ')}, and the schema's Role has no such value`);
  }
  for (const { name, kind, field, roles, records } of operations) {
    if (kind !== 'mutation') continue;
    const spec = specOf(schema, field);
    const entitiesIn = (references: readonly string[] | null | undefined) => (references ?? []).flatMap((reference) => itemAt(specs, reference)?.entity ?? []);
    const edited = records.edit ? [(records.actsOn ?? records.actsOnSeveral)!.entity] : [];
    const does: readonly [keyof WrittenBy, readonly string[]][] = [
      ['add', entitiesIn(spec?.creates)],
      ['change', [...edited, ...entitiesIn(spec?.changes), ...entitiesIn(spec?.performs)]],
      ['remove', entitiesIn(spec?.removes)],
    ];
    for (const [verb, entities] of does) {
      for (const entity of new Set(entities)) {
        const allowed = specs.get(entity)?.shared?.[verb];
        if (allowed === undefined || allowed === 'everyone') continue;
        const refused = roles.filter((role) => !allowed.includes(role));
        if (refused.length > 0) report(problems, 'shared_role_not_allowed', name, `it allows ${refused.join(', ')}, and the written-by of entities.${entity} doesn't let ${refused.length > 1 ? 'them' : 'that role'} ${verb} one`);
      }
    }
  }
}
