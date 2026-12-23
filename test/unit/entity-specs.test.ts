// The checks about entity specs and about which object types are known to be
// entities: object_type_without_spec, entity_spec_invalid, entity_spec_missing,
// entity_field_without_property and property_too_sensitive.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'graphql';
import { createCommandRunner, describeService, ServiceDefinitionError, type ServiceCheck, type ServiceDefinition, type ServiceProblem } from '../../src/index.ts';
import { definitionOf, entitySpec, returningLabels } from '../support/definitions.ts';
import { fakeSql } from '../support/fake-sql.ts';

const R = '@allow(roles: [MEMBER])';
const W = '@effect(kind: WRITE) @allow(roles: [MEMBER])';
const PING = `type Query { ping: Int ${R} }`;

type Pair = readonly [check: ServiceCheck, object: string];
const pairsOf = (problems: readonly { check: ServiceCheck; object: string }[]) => [...new Set(problems.map((p) => `${p.check} ${JSON.stringify(p.object)}`))].sort();

function problemsOf(definition: ServiceDefinition): readonly ServiceProblem[] {
  try {
    describeService(definition);
    return [];
  } catch (error) {
    assert.ok(error instanceof ServiceDefinitionError, String(error));
    for (const p of error.problems) assert.ok(!/[\r\n]/.test(p.message), `one line: ${p.message}`);
    assert.equal(error.message, error.problems.map((p) => p.message).join('\n'));
    return error.problems;
  }
}

/** Refused with exactly these problems, by describeService and by createCommandRunner. Every label is returned: entity-labels.test.ts has the checks of labels. */
async function refused(given: ServiceDefinition, expected: readonly Pair[]) {
  const definition = returningLabels(given);
  const want = pairsOf(expected.map(([check, object]) => ({ check, object })));
  assert.deepEqual(pairsOf(problemsOf(definition)), want);
  const { sql, transactions } = fakeSql();
  await assert.rejects(
    createCommandRunner({ ...definition, sql, handlers: handlersFor(definition.schema) }),
    (error: unknown) => error instanceof ServiceDefinitionError && JSON.stringify(pairsOf(error.problems)) === JSON.stringify(want),
  );
  assert.equal(transactions.length, 0);
}

function handlersFor(schema: string) {
  const out: Record<string, () => null> = {};
  for (const def of parse(schema).definitions) {
    if ((def.kind === 'ObjectTypeDefinition' || def.kind === 'ObjectTypeExtension') && (def.name.value === 'Query' || def.name.value === 'Mutation')) {
      for (const field of def.fields ?? []) out[field.name.value] = () => null;
    }
  }
  return out;
}

const accepted = (definition: ServiceDefinition) => assert.ok(describeService(returningLabels(definition)));

const spec = (path: string) => `@spec(path: "${path}")`;

describe('object_type_without_spec', () => {
  it('refuses an object type with no @spec path, by its name, whether or not an operation reaches it', async () => {
    await refused(definitionOf(`${PING} type Orphan { x: Int }`), [['object_type_without_spec', 'Orphan']]);
    await refused(definitionOf(`type Plain { x: Int } type Query { a: Plain ${R} }`), [['object_type_without_spec', 'Plain']]);
  });

  it('refuses a @spec whose path is neither an entity nor a value type', async () => {
    for (const path of ['entities.x.properties.p', 'scalars.x', 'value-types', 'value-types.', 'value-types.Foo', 'value-types.a--b', 'Entities.x', 'entities.x.rules.y', 'pkg:entities.x']) {
      await refused(definitionOf(`${PING} type Odd @spec(path: "${path}") { x: Int }`, { x: ['p'], other: [] }), [['object_type_without_spec', 'Odd']]);
    }
    await refused(definitionOf(`${PING} type Odd @spec(serves: ["pkg:requirements.a.b"]) { x: Int }`), [['object_type_without_spec', 'Odd']]);
  });

  it('takes an entity, a value type and another package’s value type', async () => {
    accepted(
      definitionOf(
        `${PING}
         type Thing ${spec('entities.thing')} { id: ID! }
         type Money ${spec('value-types.money')} { amount: Decimal }
         type Other ${spec('some-package:value-types.other-thing')} { x: Int }`,
        { thing: [] },
      ),
    );
  });

  it('exempts the query and mutation types, the framework’s types and a type that implements Error', async () => {
    accepted(definitionOf(`${PING} type Mutation { m: Int ${W} } type Bad implements Error { message: String! }`));
  });

  it('exempts a Page or Payload an operation returns directly, but not one nobody returns directly', async () => {
    accepted(
      definitionOf(
        `type ItemPage { n: Int next: Cursor }
         type DoPayload { n: Int errors: [E!]! } union E = NotFound
         type Query { items: ItemPage! ${R} }
         type Mutation { do: DoPayload! ${W} }`,
      ),
    );
    // Returned by no operation directly: through a field, in a list or not at all.
    await refused(
      definitionOf(
        `type FooPage { n: Int } type BarPayload { n: Int } type BazPage { n: Int } type QuxPayload { n: Int }
         type Holder ${spec('value-types.holder')} { bar: BarPayload }
         type Query { holder: Holder ${R} baz: [BazPage!]! ${R} }`,
      ),
      [
        ['object_type_without_spec', 'FooPage'],
        ['object_type_without_spec', 'BarPayload'],
        ['object_type_without_spec', 'BazPage'],
        ['object_type_without_spec', 'QuxPayload'],
      ],
    );
  });

  it('does not exempt a type whose name merely contains Page or Payload', async () => {
    await refused(definitionOf(`type PageOne { n: Int } type Query { a: PageOne ${R} }`), [['object_type_without_spec', 'PageOne']]);
  });

  it('counts a @spec on an extension of the type', async () => {
    accepted(definitionOf(`${PING} type Money { amount: Decimal } extend type Money ${spec('value-types.money')}`));
    accepted(definitionOf(`${PING} type Thing { id: ID! name: String } extend type Thing ${spec('entities.thing')}`, { thing: ['name'] }));
    await refused(definitionOf(`${PING} type Money { amount: Decimal } extend type Money { more: Int }`), [['object_type_without_spec', 'Money']]);
  });

  it('checks object types only', async () => {
    accepted(definitionOf(`${PING} input In { x: Int } interface I { x: Int } union U = Money type Money ${spec('value-types.money')} { x: Int } enum Kind { A } scalar Custom`));
  });
});

describe('entity_spec_invalid', () => {
  const HEAD = 'entity: x\ndescription: An x.\nlabel: "{properties.p}"\n';
  const withSpecs = (...entitySpecs: string[]): ServiceDefinition => ({ ...definitionOf(PING), entitySpecs });

  it('refuses text that is not YAML, by its index in entitySpecs', async () => {
    await refused(withSpecs(entitySpec('good', {}), 'entity: [unclosed'), [['entity_spec_invalid', 'entitySpecs[1]']]);
    await refused(withSpecs('entity: a\n  b: c\n d'), [['entity_spec_invalid', 'entitySpecs[0]']]);
    await refused(withSpecs('{'), [['entity_spec_invalid', 'entitySpecs[0]']]);
  });

  it('refuses several YAML documents in one text', async () => {
    await refused(withSpecs('entity: a\n---\nentity: b\n'), [['entity_spec_invalid', 'entitySpecs[0]']]);
  });

  it('refuses a spec that names no entity, by its index', async () => {
    for (const text of ['properties: {}', '', 'entity:', 'entity: 5', 'entity: [a]', 'entity: Not-Kebab', 'entity: a_b', 'entity: a--b', '- a\n- b', 'plain text', 'null']) {
      await refused(withSpecs(entitySpec('first', {}), entitySpec('second', {}), text), [['entity_spec_invalid', 'entitySpecs[2]']]);
    }
  });

  it('refuses an entity given twice, by the entity', async () => {
    await refused(withSpecs(entitySpec('twice', {}), entitySpec('other', {}), entitySpec('twice', { x: 'none' })), [['entity_spec_invalid', 'entities.twice']]);
  });

  it('refuses a property with a sensitivity the format does not have, null included', async () => {
    for (const level of ['top-secret', 'NONE', '5', '""', '[none]', 'null', '~', 'true']) {
      await refused(withSpecs(`${HEAD}properties:\n  p:\n    type: short-text\n    sensitivity: ${level}\n`), [['entity_spec_invalid', 'entities.x']]);
    }
    await refused(withSpecs(`${HEAD}properties:\n  p:\n    type: short-text\n    sensitivity:\n`), [['entity_spec_invalid', 'entities.x']]);
  });

  it('takes a property with no sensitivity key, and each of the levels the format has below sensitive', async () => {
    accepted(withSpecs(entitySpec('x', { a: undefined, b: 'none', c: 'personal', d: 'confidential' })));
  });

  it('refuses a duplicate YAML key, so a sensitivity can not be given twice', async () => {
    await refused(withSpecs('entity: x\nproperties:\n  p:\n    type: short-text\n    sensitivity: none\n    sensitivity: secret\n'), [['entity_spec_invalid', 'entitySpecs[0]']]);
    await refused(withSpecs('entity: x\nentity: y\nproperties: {}\n'), [['entity_spec_invalid', 'entitySpecs[0]']]);
    await refused(withSpecs('entity: x\nproperties:\n  p:\n    type: short-text\n  p:\n    sensitivity: secret\n'), [['entity_spec_invalid', 'entitySpecs[0]']]);
  });

  it('sees a sensitivity brought in by a YAML merge key', async () => {
    const merged = (level: string) =>
      `${HEAD}shared: &shared\n  type: short-text\n  sensitivity: ${level}\nproperties:\n  p:\n    <<: *shared\n  q:\n    type: short-text\n`;
    await refused(withSpecs(merged('secret')), [['property_too_sensitive', 'entities.x.properties.p']]);
    await refused(withSpecs(merged('sensitive')), [['property_too_sensitive', 'entities.x.properties.p']]);
    await refused(withSpecs(merged('unheard-of')), [['entity_spec_invalid', 'entities.x']]);
    accepted(withSpecs(merged('personal')));
  });

  it('refuses properties that are not a mapping', async () => {
    await refused(withSpecs(`${HEAD}properties: [a, b]\n`), [['entity_spec_invalid', 'entities.x']]);
    await refused(withSpecs(`${HEAD}properties:\n  p: text\n`), [['entity_spec_invalid', 'entities.x']]);
  });
});

describe('entity_spec_missing', () => {
  const entity = `type Thing ${spec('entities.thing')} { id: ID! }`;

  it('refuses a schema @spec path that names an entity with no spec, by entities.<entity>', async () => {
    await refused(definitionOf(`${PING} ${entity}`), [['entity_spec_missing', 'entities.thing']]);
    await refused(definitionOf(`${PING} ${entity}`, { other: [] }), [['entity_spec_missing', 'entities.thing']]);
  });

  it('refuses the other arguments of @spec too, wherever they are written, once per entity', async () => {
    await refused(
      definitionOf(
        `type Query { ping: Int ${R} @spec(applies: ["entities.room.definitions.free"], serves: ["x:requirements.a.b"]) }
         type Mutation {
           add: Int ${W} @spec(creates: ["entities.booking"], enforces: ["entities.booking.rules.no-overlap", "entities.room.identity"])
           go: Int ${W} @spec(performs: ["entities.guest.lifecycles.status.transitions.arrive"], requires: ["entities.guest.rules.r"], changes: ["entities.desk.properties.p"], removes: ["entities.lamp"])
         }
         enum Kind @spec(path: "entities.kind-holder.properties.kind") { A }`,
      ),
      [
        ['entity_spec_missing', 'entities.room'],
        ['entity_spec_missing', 'entities.booking'],
        ['entity_spec_missing', 'entities.guest'],
        ['entity_spec_missing', 'entities.desk'],
        ['entity_spec_missing', 'entities.lamp'],
        ['entity_spec_missing', 'entities.kind-holder'],
      ],
    );
  });

  it('does not refuse a reference with a colon, which is to another package’s or a solution’s item', async () => {
    accepted(
      definitionOf(
        `type Query { ping: Int ${R} @spec(serves: ["room-booking:requirements.access.two-roles"], applies: ["other-package:entities.elsewhere.definitions.d"], enforces: ["pkg:entities.far.identity"]) }
         scalar Email @spec(path: "contact-formats:scalars.email")`,
      ),
    );
  });

  it('does not refuse a spec that was given, whatever its other contents', async () => {
    accepted(definitionOf(`${PING} ${entity}`, { thing: [] }));
  });
});

describe('entity_field_without_property', () => {
  const type = (fields: string) => `type Thing ${spec('entities.thing')} { id: ID! ${fields} }`;
  const thing = (properties: string[], rest = ''): ServiceDefinition['entitySpecs'] => [entitySpec('thing', Object.fromEntries(properties.map((p) => [p, undefined])), rest)];
  const build = (schema: string, entitySpecs: ServiceDefinition['entitySpecs']): ServiceDefinition => ({ ...definitionOf(`${PING} ${schema}`), entitySpecs });

  it('refuses a field with no @spec path that is no property’s name, by type.field', async () => {
    await refused(build(type('title: String extra: Int'), thing(['title'])), [['entity_field_without_property', 'Thing.extra']]);
  });

  it('refuses a field whose @spec path names no property or definition of the entity', async () => {
    await refused(
      build(type(`a: Int ${spec('entities.thing.properties.nope')} b: Int ${spec('entities.thing.definitions.nope')} c: Int ${spec('entities.thing.rules.r')} d: Int ${spec('scalars.x')}`), thing(['a'])),
      [
        ['entity_field_without_property', 'Thing.a'],
        ['entity_field_without_property', 'Thing.b'],
        ['entity_field_without_property', 'Thing.c'],
        ['entity_field_without_property', 'Thing.d'],
      ],
    );
  });

  it('refuses a field whose @spec path names another entity’s property', async () => {
    await refused(
      {
        ...definitionOf(`${PING} ${type(`name: Int ${spec('entities.other.properties.name')}`)} type Other ${spec('entities.other')} { id: ID! name: String }`),
        entitySpecs: [...thing([]), ...[entitySpec('other', { name: undefined })]],
      },
      [['entity_field_without_property', 'Thing.name']],
    );
    // Even when the property of the same name is the entity's own: the path decides.
    await refused(build(type(`name: Int ${spec('entities.other.properties.name')}`), [...thing(['name']), entitySpec('other', { name: undefined })]), [['entity_field_without_property', 'Thing.name']]);
  });

  it('takes a field whose @spec path names a property or a definition of its own entity, whatever the field is called', async () => {
    accepted(
      build(
        type(`title: String ${spec('entities.thing.properties.title')} shown: Boolean ${spec('entities.thing.definitions.is-shown')} renamed: Int ${spec('entities.thing.properties.long-name')}`),
        thing(['title', 'long-name'], 'definitions:\n  is-shown:\n    kind: condition\n    definition: When it is shown.\n'),
      ),
    );
  });

  it('takes a field with no path named as a property in camelCase, and never asks for id', async () => {
    accepted(build(type('authorId: ID! title: String longerName: Int a1: Int'), thing(['author-id', 'title', 'longer-name', 'a1'])));
    await refused(build(type('authorid: ID'), thing(['author-id'])), [['entity_field_without_property', 'Thing.authorid']]);
    await refused(build(type('author_id: ID'), thing(['author-id'])), [['entity_field_without_property', 'Thing.author_id']]);
  });

  it('does not take a definition as a property’s name when it has no @spec path', async () => {
    await refused(build(type('isShown: Boolean'), thing(['title'], 'definitions:\n  is-shown:\n    kind: condition\n')), [['entity_field_without_property', 'Thing.isShown']]);
  });

  it('does not report an entity that entity_spec_missing already names', async () => {
    await refused({ ...definitionOf(`${PING} ${type('extra: Int')}`), entitySpecs: [] }, [['entity_spec_missing', 'entities.thing']]);
  });

  it('does not report an entity that entity_spec_invalid already names', async () => {
    await refused(
      build(type('extra: Int'), ['entity: thing\ndescription: A thing.\nproperties:\n  p:\n    type: short-text\n    sensitivity: bogus\n']),
      [['entity_spec_invalid', 'entities.thing']],
    );
    await refused(build(type('extra: Int'), ['entity: thing\ndescription: A thing.\nproperties: [x]\n']), [['entity_spec_invalid', 'entities.thing']]);
    await refused(build(type('extra: Int'), [entitySpec('thing', {}), entitySpec('thing', {})]), [['entity_spec_invalid', 'entities.thing']]);
  });

  it('checks a type whose @spec is on an extension, and only types that are entities', async () => {
    await refused(
      build(`type Thing { id: ID! extra: Int } extend type Thing ${spec('entities.thing')} type Value ${spec('value-types.v')} { anything: Int }`, thing([])),
      [['entity_field_without_property', 'Thing.extra']],
    );
  });
});

describe('property_too_sensitive', () => {
  it('refuses a property marked sensitive or secret, by entities.<entity>.properties.<property>', async () => {
    await refused({ ...definitionOf(PING), entitySpecs: [entitySpec('person', { 'tax-number': 'sensitive', password: 'secret', name: 'personal', mood: 'none', notes: 'confidential', other: undefined })] }, [
      ['property_too_sensitive', 'entities.person.properties.tax-number'],
      ['property_too_sensitive', 'entities.person.properties.password'],
    ]);
  });

  it('refuses each in turn, in one entity or several', async () => {
    await refused({ ...definitionOf(PING), entitySpecs: [entitySpec('a', { x: 'secret' }), entitySpec('b', { y: 'sensitive' })] }, [
      ['property_too_sensitive', 'entities.a.properties.x'],
      ['property_too_sensitive', 'entities.b.properties.y'],
    ]);
  });

  it('refuses it whether or not the schema has the entity', async () => {
    await refused(
      { ...definitionOf(`${PING} type Thing ${spec('entities.thing')} { id: ID! pin: String }`), entitySpecs: [entitySpec('thing', { pin: 'secret' })] },
      [['property_too_sensitive', 'entities.thing.properties.pin']],
    );
  });

  it('takes none, personal and confidential', async () => {
    accepted({ ...definitionOf(PING), entitySpecs: [entitySpec('person', { a: 'none', b: 'personal', c: 'confidential' })] });
  });
});
