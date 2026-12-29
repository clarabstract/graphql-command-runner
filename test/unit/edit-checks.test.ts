// What the schema says of the records an operation acts on, the checks that no
// edit goes without a version, and those about records every tenant shares.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeService, ServiceDefinitionError, type OperationDescription, type ServiceCheck, type ServiceDefinition } from '../../src/index.ts';
import { entitySpec } from '../support/definitions.ts';

const R = '@allow(roles: [MEMBER])';
const W = '@effect(kind: WRITE) @allow(roles: [MEMBER])';
const at = (path: string) => `@spec(path: "entities.${path}")`;
const NAME = `name: String ${at('tool.properties.name')}`;

const SPECS = [
  entitySpec('shelf', { name: undefined }),
  `${entitySpec('tool', { name: undefined, uses: undefined })}  shelf:\n    type: entities.shelf\n  next:\n    type: entities.tool\n`,
];
const TYPES = `
  type Tool ${at('tool')} { id: ID! version: Int! name: String! uses: String }
  type Shelf ${at('shelf')} { id: ID! version: Int! name: String! }
  type Query { tool(id: ID!): Tool ${R} shelf: Shelf ${R} }`;

/** A service of tools and shelves with this mutation, called `m`. */
const service = (mutation: string, { types = '', schema = TYPES, specs = SPECS } = {}): ServiceDefinition => ({
  name: 'test-service',
  schema: `enum Role { MEMBER @chat EDITOR }\n${schema}\n${types}\ntype Mutation { ${mutation} }`,
  entitySpecs: specs,
});
const changes = (...properties: string[]) => `@spec(changes: [${properties.map((p) => `"entities.${p}"`).join(' ')}])`;

function problemsOf(definition: ServiceDefinition): string[] {
  try {
    describeService(definition);
    return [];
  } catch (error) {
    assert.ok(error instanceof ServiceDefinitionError, String(error));
    for (const { message, object } of error.problems) assert.ok(message.includes(object) && !message.includes('\n'), message);
    return error.problems.map((p) => `${p.check} ${p.object}`).sort();
  }
}
const refused = (definition: ServiceDefinition, ...expected: [ServiceCheck, string][]) =>
  assert.deepEqual(problemsOf(definition), expected.map(([check, object]) => `${check} ${object}`).sort());
const accepted = (definition: ServiceDefinition) => assert.deepEqual(problemsOf(definition), []);
function described(mutation: string, more = {}): OperationDescription {
  const definition = service(mutation, more);
  accepted(definition);
  return describeService(definition).operations.find((op) => op.name === 'm')!;
}
const takes = (op: OperationDescription) => Object.fromEntries(op.arguments.map((a) => [a.name, a.takesIdOf]));

describe('the record an operation acts on', () => {
  it('is the one a bare id names, alone or in an input object, when there is one entity it can be', () => {
    assert.deepEqual(described(`m(id: ID!, ${NAME}): Int ${W} ${changes('tool.properties.name')}`).actsOn, { entity: 'tool', idPath: ['id'] });
    const inside = described(`m(in: In!): Int ${W} ${changes('tool.properties.name')}`, { types: `input In { id: ID! ${NAME} }` });
    assert.deepEqual(inside.actsOn, { entity: 'tool', idPath: ['in', 'id'] });
    assert.equal(inside.versionArgument, 'expectedVersion');
    assert.deepEqual(takes(inside), { in: null, expectedVersion: null, idempotencyKey: null });
    const both = '@spec(removes: ["entities.tool" "entities.shelf"])';
    assert.equal(described(`m(id: ID!): Int ${W} ${both}`).actsOn, null);
  });

  it('is the one marked value, or the one named id of several', () => {
    const removes = '@spec(removes: ["entities.tool"])';
    assert.deepEqual(described(`m(which: ID! ${at('tool')}): Int ${W} ${removes}`).actsOn, { entity: 'tool', idPath: ['which'] });
    assert.deepEqual(described(`m(id: ID! ${at('tool')}, into: ID! ${at('tool')}): Int ${W} ${removes}`).actsOn, { entity: 'tool', idPath: ['id'] });
    const merge = described(`m(from: ID! ${at('tool')}, to: ID! ${at('tool')}): Int ${W} ${removes}`);
    assert.equal(merge.actsOn, null);
    assert.deepEqual(takes(merge), { from: 'tool', to: 'tool', idempotencyKey: null });
    assert.equal(described(`m(id: ID!, other: ID! ${at('tool')}): Int ${W} ${removes}`).actsOn, null, 'a bare id beside a marked one');
  });

  it('is never one that may be missing, is in a list or refers to a property', () => {
    const removes = '@spec(removes: ["entities.tool"])';
    for (const args of ['id: ID', 'in: In', 'ins: [In!]!', 'tool: ID!', `id: ID! ${at('tool.properties.next')}`]) {
      assert.equal(described(`m(${args}): Int ${W} ${removes}`, { types: 'input In { id: ID! }' }).actsOn, null, args);
    }
  });

  it('is never an id given a path to another package’s item, which says that it is not this record’s', () => {
    const elsewhere = described(`m(id: ID! @spec(path: "other:entities.user"), ${NAME}): Int ${W} ${changes('tool.properties.name')}`);
    assert.deepEqual([elsewhere.actsOn, elsewhere.versionArgument, takes(elsewhere)['id']], [null, null, null]);
  });

  it('is never one the operation creates, and for a query is what it returns directly', () => {
    assert.equal(described(`m(id: ID!): Int ${W} @spec(creates: ["entities.tool"] performs: [] removes: ["entities.tool"])`).actsOn, null);
    const operations = describeService(service(`m: Int ${W}`)).operations;
    assert.deepEqual(operations[0]!.actsOn, { entity: 'tool', idPath: ['id'] });
    assert.equal(operations[0]!.versionArgument, null);
  });

  it('is several when one list of IDs refers to the entity, however the list is made', () => {
    const c = changes('tool.properties.name');
    const several = (args: string, types = '') => described(`m(${args}): Int ${W} ${c}`, { types });
    assert.deepEqual(several(`ids: [ID!]! ${at('tool')}, ${NAME}`).actsOnSeveral, { entity: 'tool', idPath: ['ids'] });
    const items = several('items: [In!]!', `input In { id: ID! ${at('tool')} ${NAME} }`);
    assert.deepEqual([items.actsOn, items.actsOnSeveral], [null, { entity: 'tool', idPath: ['items', 'id'] }]);
    const version = describeService(service(`m(ids: [ID!]! ${at('tool')}, ${NAME}): Int ${W} ${c}`)).schema.getMutationType()!.getFields()['m']!.args.find((a) => a.name === 'expectedVersion')!;
    assert.equal(String(version.type), '[RecordVersion!]!');
    // Two lists around it, or anything that may be missing on the way.
    for (const [args, types] of [
      [`ids: [[ID!]!]! ${at('tool')}`, ''],
      [`ids: [ID!] ${at('tool')}`, ''],
      [`ids: [ID]! ${at('tool')}`, ''],
      ['items: [In!]!', `input In { ids: [ID!]! ${at('tool')} }`],
    ] as const) {
      assert.equal(described(`m(${args}): Int ${W} @spec(removes: ["entities.tool"])`, { types }).actsOnSeveral, null, args);
    }
  });

  it('is no edit when no argument is a new value, and an edit takes a key even when it is declared idempotent', () => {
    const removal = described(`m(id: ID!): Int @effect(kind: DESTRUCTIVE, idempotent: true) @allow(roles: [MEMBER]) @spec(removes: ["entities.tool"])`);
    assert.deepEqual([removal.versionArgument, takes(removal)], [null, { id: 'tool' }]);
    const edit = described(`m(id: ID!, ${NAME}): Int @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER]) ${changes('tool.properties.name')}`);
    assert.deepEqual(edit.arguments.map((a) => a.name), ['id', 'name', 'expectedVersion', 'idempotencyKey']);
    assert.match(edit.responseDocument, /\$expectedVersion: Int!/);
  });

  it('takes the ID of a link property’s entity where an argument refers to one', () => {
    assert.deepEqual(takes(described(`m(shelf: ID ${at('tool.properties.shelf')}): Int ${W}`)), { shelf: 'shelf', idempotencyKey: null });
  });
});

describe('edit_record_unclear', () => {
  const c = changes('tool.properties.name');
  it('refuses a mutation that may change a record it is given the ID of and does not say which', () => {
    refused(service(`m(tool: ID!, ${NAME}): Int ${W} ${c}`), ['edit_record_unclear', 'm']);
    refused(service(`m(id: ID, ${NAME}): Int ${W}`), ['edit_record_unclear', 'm']);
    refused(service(`m(ids: [ID!]!, ${NAME}): Int ${W} ${c}`), ['edit_record_unclear', 'm']);
    refused(service(`m(a: ID! ${at('tool')}, b: ID! ${at('tool')}, ${NAME}): Int ${W} ${c}`), ['edit_record_unclear', 'm']);
    refused(service(`m(id: ID!, ${NAME}): Int ${W} @spec(creates: ["entities.tool"] changes: ["entities.tool.properties.name"])`), ['edit_record_unclear', 'm']);
  });

  it('refuses an edit that takes the ID of another record of the entity too', () => {
    refused(service(`m(id: ID! ${at('tool')}, after: ID ${at('tool')} @notNewValue, ${NAME}): Int ${W} ${c}`), ['edit_record_unclear', 'm']);
  });

  it('takes a mutation that only adds a record, or is given no ID that could be its record’s', () => {
    accepted(service(`m(shelf: ID ${at('tool.properties.shelf')}, ${NAME}): Int ${W} @spec(creates: ["entities.tool"])`));
    accepted(service(`m(${NAME}): Int ${W} ${c}`));
    accepted(service(`m(id: ID!, after: ID ${at('tool.properties.next')}, ${NAME}): Int ${W} ${c}`));
  });
});

describe('edit_argument_unclear', () => {
  const c = changes('tool.properties.name', 'tool.properties.uses');
  it('refuses an argument, or a field inside one, that is neither the ID, a new value nor marked', () => {
    refused(service(`m(id: ID!, by: Int!, ${NAME}): Int ${W} ${c}`), ['edit_argument_unclear', 'm.by']);
    refused(service(`m(id: ID!, by: Int!): Int ${W} ${c}`), ['edit_argument_unclear', 'm.by']);
    refused(service(`m(id: ID!, in: In): Int ${W} ${c}`, { types: `input In { ${NAME} why: String deep: Deep } input Deep { x: Int }` }), ['edit_argument_unclear', 'In.why'], ['edit_argument_unclear', 'Deep.x']);
    refused(service(`m(id: ID!, shelf: ID! ${at('shelf')}, ${NAME}): Int ${W} ${c}`), ['edit_argument_unclear', 'm.shelf']);
  });

  it('refuses one marked as no new value that refers to a property, and marking an input object says nothing of its fields', () => {
    refused(service(`m(id: ID!, ${NAME} @notNewValue): Int ${W} ${c}`), ['edit_argument_unclear', 'm.name']);
    refused(service(`m(id: ID!, in: In @notNewValue, ${NAME}): Int ${W} ${c}`, { types: 'input In { x: Int }' }), ['edit_argument_unclear', 'In.x']);
  });

  it('takes them once each is one of the three, and asks nothing inside an input object that is a property’s value', () => {
    accepted(service(`m(id: ID!, by: Int! @notNewValue): Int ${W} ${c}`));
    accepted(service(`m(id: ID!, in: In ${at('tool.properties.name')}): Int ${W} ${c}`, { types: 'input In { first: String last: String }' }));
    accepted(service(`m(id: ID!, why: String): Int ${W} @spec(removes: ["entities.tool"])`));
  });

  it('ends for an input object that holds itself', () => {
    refused(service(`m(id: ID!, in: Tree): Int ${W} ${c}`, { types: 'input Tree { x: Int more: [Tree!] }' }), ['edit_argument_unclear', 'Tree.x']);
  });
});

describe('edit_without_version', () => {
  const edit = `m(id: ID!, ${NAME}): Int ${W} ${changes('tool.properties.name')}`;
  it('refuses a type of an edited entity with no version: Int!', () => {
    for (const version of ['', 'version: Int', 'version: String!']) {
      const problems = problemsOf(service(edit, { schema: TYPES.replace('id: ID! version: Int! name: String! uses', `id: ID! ${version} name: String! uses`) }));
      assert.ok(problems.includes('edit_without_version Tool'), `${version}: ${problems.join()}`);
    }
  });

  it('refuses a spec with a property named version', () => {
    const specs = [SPECS[0]!, `${SPECS[1]}  version:\n    type: whole-number\n`];
    refused(service(edit, { specs }), ['edit_without_version', 'Tool']);
  });

  it('asks nothing of an entity nothing edits', () => {
    accepted(service(`m: Int ${W}`, { schema: TYPES.replaceAll(' version: Int!', '') }));
  });
});

describe('a schema’s roles and reserved names', () => {
  it('refuse SCRIPT marked for chat, and an argument named expectedVersion anywhere', () => {
    const definition = service(`m(expectedVersion: Int): Int ${W}`);
    refused({ ...definition, schema: definition.schema.replace('EDITOR }', 'EDITOR SCRIPT @chat }') }, ['script_marked_for_chat', 'Role.SCRIPT'], ['argument_name_reserved', 'm.expectedVersion']);
  });

  it('show CHAT as counting without a mark', () => {
    const definition = service(`m: Int ${W}`);
    const { roles } = describeService({ ...definition, schema: definition.schema.replace('EDITOR }', 'EDITOR CHAT SCRIPT }') });
    assert.deepEqual(roles.map((r) => [r.name, r.chat]), [['MEMBER', true], ['EDITOR', false], ['CHAT', true], ['SCRIPT', false]]);
  });
});

describe('an entity every tenant shares', () => {
  const shelf = (rest: string) => ({ specs: [entitySpec('shelf', { name: undefined }, rest), SPECS[1]!] });
  const shared = (add: string, change: string, remove: string) => shelf(`belongs-to: every-tenant\nwritten-by:\n  add: ${add}\n  change: ${change}\n  remove: ${remove}`);

  it('is read from its spec strictly', () => {
    const m = `m: Int ${W}`;
    accepted(service(m, shared('everyone', '[MEMBER, EDITOR]', 'nobody')));
    for (const rest of ['belongs-to: tenant', 'belongs-to: global', 'belongs-to: entities.tool']) accepted(service(m, shelf(rest)));
    const invalid = [
      'belongs-to: everyone',
      'belongs-to: [every-tenant]',
      'belongs-to: every-tenant',
      'written-by:\n  add: nobody\n  change: nobody\n  remove: nobody',
      'belongs-to: every-tenant\nwritten-by:\n  add: nobody\n  change: nobody',
      'belongs-to: every-tenant\nwritten-by:\n  add: nobody\n  change: nobody\n  remove: nobody\n  read: nobody',
      'belongs-to: every-tenant\nwritten-by: nobody',
    ];
    for (const rest of invalid) assert.ok(problemsOf(service(m, shelf(rest))).includes('entity_spec_invalid entities.shelf'), rest);
    for (const [add, change, remove] of [['[]', 'nobody', 'nobody'], ['nobody', 'everyone', 'nobody'], ['nobody', 'nobody', 'everyone'], ['MEMBER', 'nobody', 'nobody'], ['["a,b"]', 'nobody', 'nobody'], ['[1]', 'nobody', 'nobody']] as const) {
      assert.ok(problemsOf(service(m, shared(add, change, remove))).includes('entity_spec_invalid entities.shelf'), `${add} ${change} ${remove}`);
    }
  });

  it('is described with its table and who may write it, in the order of the specs', () => {
    const m = `m: Int ${W}`;
    const spec = (entity: string, add: string, change: string, remove: string) => entitySpec(entity, { name: undefined }, `belongs-to: every-tenant\nwritten-by:\n  add: ${add}\n  change: ${change}\n  remove: ${remove}`);
    const types = ['tool-kind', 'order'].map((entity, n) => `type T${n} ${at(entity)} { id: ID! name: String! } extend type Query { t${n}: T${n} ${R} }`).join('\n');
    const specs = [spec('tool-kind', 'everyone', '[EDITOR, MEMBER]', 'nobody'), ...SPECS, spec('order', 'nobody', 'nobody', '[EDITOR]')];
    assert.deepEqual(describeService(service(m, { types, specs })).sharedEntities, [
      { entity: 'tool-kind', table: 'tool_kind', add: 'everyone', change: ['EDITOR', 'MEMBER'], remove: [] },
      { entity: 'order', table: 'order', add: [], change: [], remove: ['EDITOR'] },
    ]);
    for (const rest of ['', 'belongs-to: tenant', 'belongs-to: global', 'belongs-to: entities.tool']) assert.deepEqual(describeService(service(m, shelf(rest))).sharedEntities, []);
  });

  it('names only roles the schema has', () => {
    refused(service(`m: Int ${W}`, shared('[MEMBER, GHOST]', 'nobody', '[GONE]')), ['shared_role_unknown', 'entities.shelf']);
  });

  it('is written only by operations whose every role may', () => {
    const both = '@effect(kind: WRITE) @allow(roles: [MEMBER, EDITOR])';
    const written = shared('[EDITOR]', '[EDITOR]', 'nobody');
    const refusedFor = (mutation: string, more = written) => refused(service(mutation, more), ['shared_role_not_allowed', 'm']);
    refusedFor(`m: Int ${both} @spec(creates: ["entities.shelf"])`);
    refusedFor(`m(id: ID!, name: String ${at('shelf.properties.name')}): Int ${both} ${changes('shelf.properties.name')}`);
    refusedFor(`m(id: ID!): Int @effect(kind: DESTRUCTIVE) @allow(roles: [EDITOR]) @spec(removes: ["entities.shelf"])`);
    accepted(service(`m: Int @effect(kind: WRITE) @allow(roles: [EDITOR]) @spec(creates: ["entities.shelf"])`, written));
    accepted(service(`m: Int ${both} @spec(creates: ["entities.shelf"])`, shared('everyone', 'nobody', 'nobody')));
  });

  it('links to no entity of a tenant’s own', () => {
    const specs = [SPECS[0]!, `${SPECS[1]}belongs-to: every-tenant\nwritten-by:\n  add: nobody\n  change: nobody\n  remove: nobody\n`];
    refused(service(`m: Int ${W}`, { specs }), ['shared_entity_links_to_tenant', 'entities.tool.properties.shelf']);
  });
});
