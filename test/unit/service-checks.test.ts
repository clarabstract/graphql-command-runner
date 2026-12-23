// The checks that refuse a service before its database is looked at, other than
// those about entity specs (entity-specs.test.ts). Each refusal is asserted as
// the `{check, object}` pairs the contract names, never by message text.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'graphql';
import {
  createCommandRunner,
  describeService,
  newId,
  ServiceDefinitionError,
  type CommandRunnerOptions,
  type Handler,
  type ServiceCheck,
  type ServiceDefinition,
  type ServiceProblem,
} from '../../src/index.ts';
import { encodeId } from '../../src/ids.ts';
import { definitionOf } from '../support/definitions.ts';
import { fakeSql } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

const R = '@allow(roles: [MEMBER])';
const W = '@effect(kind: WRITE) @allow(roles: [MEMBER])';
/** A root query field, for a schema about something else. A schema needs a query type. */
const PING = `type Query { ping: Int ${R} }`;

type Pair = readonly [check: ServiceCheck, object: string];

/** The distinct `{check, object}` pairs, in a fixed order. */
function pairsOf(problems: readonly (ServiceProblem | { check: ServiceCheck; object: string })[]): string[] {
  return [...new Set(problems.map((p) => `${p.check} ${JSON.stringify(p.object)}`))].sort();
}
const expectedPairs = (pairs: readonly Pair[]) => pairsOf(pairs.map(([check, object]) => ({ check, object })));

/** The names of the operations a schema text declares, so a test can give each a handler. */
function operationNames(schema: string): string[] {
  try {
    const names: string[] = [];
    for (const def of parse(schema).definitions) {
      if ((def.kind === 'ObjectTypeDefinition' || def.kind === 'ObjectTypeExtension') && (def.name.value === 'Query' || def.name.value === 'Mutation')) {
        for (const field of def.fields ?? []) names.push(field.name.value);
      }
    }
    return names;
  } catch {
    return [];
  }
}

const noHandlers = (schema: string): Record<string, Handler> => Object.fromEntries(operationNames(schema).map((name) => [name, () => null]));

/** What `createCommandRunner` makes of a definition: its problems, or undefined when it starts. No transaction opens either way. */
async function tryStart(definition: ServiceDefinition, extra: Partial<CommandRunnerOptions> = {}) {
  const { sql, transactions } = fakeSql();
  try {
    const runner = await createCommandRunner({ handlers: noHandlers(definition.schema), sql, ...definition, ...extra });
    return { runner, transactions };
  } catch (error) {
    assert.ok(error instanceof ServiceDefinitionError, `expected a ServiceDefinitionError, got ${String(error)}`);
    assert.equal(transactions.length, 0, 'the definition is checked before any database is used');
    return { error, transactions };
  }
}

/** The problems `describeService` finds, or none when it describes the service. */
function describeProblems(definition: ServiceDefinition): readonly ServiceProblem[] {
  try {
    describeService(definition);
    return [];
  } catch (error) {
    assert.ok(error instanceof ServiceDefinitionError, `expected a ServiceDefinitionError, got ${String(error)}`);
    return error.problems;
  }
}

const notAboutHandlers = (p: { check: ServiceCheck }) => !p.check.startsWith('handler_') && p.check !== 'schemas_invalid';

/**
 * The definition is refused with exactly these problems, by `createCommandRunner`, and by
 * `describeService` apart from those about handlers and `schemas`.
 */
async function refused(definition: ServiceDefinition, expected: readonly Pair[], extra: Partial<CommandRunnerOptions> = {}) {
  const { error, runner } = await tryStart(definition, extra);
  assert.equal(runner, undefined, 'the runner started');
  assert.ok(error);
  assert.deepEqual(pairsOf(error.problems), expectedPairs(expected));
  assert.ok(error.problems.length >= 1);
  for (const problem of error.problems) {
    assert.ok(!/[\r\n]/.test(problem.message), `a message is one line: ${problem.message}`);
    assert.ok(problem.message.includes(problem.object), `a message names its object ${problem.object}: ${problem.message}`);
  }
  assert.equal(error.message, error.problems.map((p) => p.message).join('\n'));
  assert.equal(error.name, 'ServiceDefinitionError');
  assert.deepEqual(pairsOf(describeProblems({ ...definition, ...pickDefinition(extra) })), expectedPairs(expected.filter(([check]) => notAboutHandlers({ check }))));
}

const pickDefinition = (extra: Partial<CommandRunnerOptions>): Partial<ServiceDefinition> => {
  const { name, schema, entitySpecs, documents } = extra;
  return { ...(name === undefined ? {} : { name }), ...(schema === undefined ? {} : { schema }), ...(entitySpecs === undefined ? {} : { entitySpecs }), ...(documents === undefined ? {} : { documents }) };
};

/** The definition starts as a runner, and is described. */
async function accepted(definition: ServiceDefinition, extra: Partial<CommandRunnerOptions> = {}) {
  const { error, runner } = await tryStart(definition, extra);
  assert.ok(runner, `the runner was refused: ${error?.message}`);
  assert.ok(describeService({ ...definition, ...pickDefinition(extra) }));
  return runner;
}

const schemaOf = (schema: string, entities?: { readonly [entity: string]: readonly string[] }) => definitionOf(schema, entities);

describe('the service name', () => {
  const schema = `${PING}`;
  it('takes words of a to z and digits joined by single hyphens, starting with a letter', async () => {
    for (const name of ['media-wishlist', 'a', 'notes', 'a1', 'a-1', 'a1-2b', 'room-booking-2']) {
      const runner = await accepted({ ...schemaOf(schema), name });
      assert.equal(runner.service.name, name);
      assert.deepEqual(runner.service.scopes, { read: `${name}:read`, write: `${name}:write` });
    }
  });

  it('refuses anything else, naming the name', async () => {
    for (const name of ['Notes', 'a--b', '1a', 'a-', '', '-a', 'a_b', 'my notes', 'notes:v1', 'notés', 'A', 'a-B']) {
      await refused({ ...schemaOf(schema), name }, [['service_name_invalid', name]]);
    }
  });
});

describe('schema_invalid', () => {
  const entitySpecs = [
    // names no entity, and the second of the list
    'properties: {}',
    // too sensitive
    'entity: secrets\ndescription: Secrets.\nlabel: "{properties.token}"\nproperties:\n  token:\n    type: short-text\n    sensitivity: secret\n',
  ];
  const others: Pair[] = [
    ['service_name_invalid', 'Bad Name'],
    ['entity_spec_invalid', 'entitySpecs[0]'],
    ['property_too_sensitive', 'entities.secrets.properties.token'],
    ['schemas_invalid', 'schemas'],
  ];
  const broken: [string, string][] = [
    ['repeats a framework declaration', `scalar Date ${PING}`],
    ['repeats the framework interface', `interface Error { message: String! } ${PING}`],
    ['extends a framework type', `extend type NotFound { more: Int } ${PING}`],
    ['extends a framework enum', `extend enum Effect { OTHER } ${PING}`],
    ['allows a role Role does not declare', `type Query { a: Int @allow(roles: [GHOST]) }`],
    ['does not parse', `type Query { a: Int ${R}`],
    ['has no query type', `type Mutation { a: Int ${W} }`],
    ['repeats Role', `enum Role { OTHER } ${PING}`],
  ];
  for (const [what, schema] of broken) {
    it(`is the one problem of a schema that ${what}, beside the other kinds of problem`, async () => {
      // Role is added by the helper, so the "repeats Role" case repeats it for real.
      await refused(
        { name: 'Bad Name', schema: `enum Role { MEMBER ADMIN }\n${schema}`, entitySpecs },
        [['schema_invalid', 'schema'], ...others],
        { schemas: [] },
      );
    });
  }

  it('makes no other check of the schema', async () => {
    // Everything below is a problem of its own once the schema is valid.
    const text = `scalar Date
      type Query { a(tenant: ID): [[Int]] }
      type Subscription { s: Int }
      type Orphan { x: Int }
      type Mutation { a: Int }`;
    await refused(schemaOf(text), [['schema_invalid', 'schema']]);
  });

  it('refuses a schema that is not text', async () => {
    await refused({ ...schemaOf(PING), schema: undefined as never }, [['schema_invalid', 'schema']]);
  });

  it('is not made by a schema that needs nothing the framework did not declare', async () => {
    await accepted(schemaOf(PING));
  });
});

describe('operations', () => {
  it('refuses a subscription, by its name', async () => {
    await refused(schemaOf(`${PING} type Subscription @spec(path: "value-types.subscription") { changes: Int ${R} other: Int }`), [
      ['subscription_declared', 'changes'],
      ['subscription_declared', 'other'],
    ]);
  });

  it('refuses a query and a mutation of one name, by that name', async () => {
    await refused(schemaOf(`type Query { x: Int ${R} y: Int ${R} } type Mutation { x: Int ${W} z: Int ${W} }`), [['operation_name_repeated', 'x']]);
  });

  it('refuses an operation with no @allow or an empty one', async () => {
    await refused(schemaOf(`type Query { a: Int ${R} b: Int } type Mutation { c: Int @effect(kind: WRITE) d: Int @effect(kind: WRITE) @allow(roles: []) }`), [
      ['no_roles_allowed', 'b'],
      ['no_roles_allowed', 'c'],
      ['no_roles_allowed', 'd'],
    ]);
  });

  it('refuses a mutation with no @effect and a query with one', async () => {
    await refused(schemaOf(`type Query { a: Int ${R} @effect(kind: WRITE) b: Int ${R} } type Mutation { m: Int ${R} n: Int ${W} }`), [
      ['effect_on_query', 'a'],
      ['effect_missing', 'm'],
    ]);
  });

  it('refuses an argument named idempotencyKey or tenant, by operation.argument, on a query, a mutation and an idempotent one', async () => {
    await refused(
      schemaOf(`type Query { q(tenant: ID, ok: Int): Int ${R} }
        type Mutation {
          a(idempotencyKey: String): Int ${W}
          b(tenant: ID!, n: Int): Int ${W}
          c(idempotencyKey: String): Int @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER])
        }`),
      [
        ['argument_name_reserved', 'q.tenant'],
        ['argument_name_reserved', 'a.idempotencyKey'],
        ['argument_name_reserved', 'b.tenant'],
        ['argument_name_reserved', 'c.idempotencyKey'],
      ],
    );
  });

  it('takes arguments with names that only look like the reserved ones', async () => {
    await accepted(schemaOf(`type Query { q(tenantId: ID, Tenant: ID, idempotencyKeys: Int, tenant_: ID): Int ${R} } type Mutation { m(key: String, idempotency: Int): Int ${W} }`));
  });

  it('takes an operation added by an extension, and checks it like any other', async () => {
    await refused(schemaOf(`${PING} type Mutation { first: Int ${W} } extend type Query { late: Int } extend type Mutation { later: Int }`), [
      ['no_roles_allowed', 'late'],
      ['no_roles_allowed', 'later'],
      ['effect_missing', 'later'],
    ]);
  });
});

describe('handlers', () => {
  const schema = schemaOf(`type Query { a: Int ${R} b: Int ${R} } type Mutation { c: Int ${W} }`);

  it('starts with one function per operation', async () => {
    await accepted(schema, { handlers: { a: () => 1, b: () => 2, c: () => 3 } });
  });

  it('refuses an operation with no handler', async () => {
    await refused(schema, [['handler_missing', 'b']], { handlers: { a: () => 1, c: () => 3 } });
    await refused(schema, [['handler_missing', 'a'], ['handler_missing', 'b'], ['handler_missing', 'c']], { handlers: {} });
  });

  it('refuses a handler with no operation, by its key', async () => {
    await refused(schema, [['handler_unknown', 'd'], ['handler_unknown', 'Query']], { handlers: { a: () => 1, b: () => 2, c: () => 3, d: () => 4, Query: () => 5 } });
  });

  it('refuses a handler that is not a function, whatever it is', async () => {
    for (const given of ['select 1', null, undefined, 5, {}, [], Symbol('x')]) {
      await refused(schema, [['handler_not_function', 'b']], { handlers: { a: () => 1, b: given as never, c: () => 3 } });
    }
  });

  it('does not count a name every object has as a handler', async () => {
    const inherited = schemaOf(`type Query { toString: Int ${R} constructor: Int ${R} hasOwnProperty: Int ${R} valueOf: Int ${R} }`);
    await refused(inherited, [['handler_missing', 'toString'], ['handler_missing', 'constructor'], ['handler_missing', 'hasOwnProperty'], ['handler_missing', 'valueOf']], { handlers: {} });
    await accepted(inherited, { handlers: { toString: () => 1, constructor: () => 1, hasOwnProperty: () => 1, valueOf: () => 1 } });
  });

  it('does not count a handler that is only inherited', async () => {
    const handlers = Object.create({ a: () => 1, b: () => 2 }, { c: { value: () => 3, enumerable: true } }) as Record<string, Handler>;
    await refused(schema, [['handler_missing', 'a'], ['handler_missing', 'b']], { handlers });
  });

  it('does not count a name every object has as a handler with no operation', async () => {
    const handlers = Object.assign(Object.create(null) as Record<string, Handler>, { a: () => 1, b: () => 2, c: () => 3 });
    await accepted(schema, { handlers });
    await accepted(schema, { handlers: { a: () => 1, b: () => 2, c: () => 3 } });
  });

  it('asks nothing of handlers when the schema does not say what the operations are', async () => {
    await refused(schemaOf(`type Query { a: Int ${R}`), [['schema_invalid', 'schema']], { handlers: { x: () => 1, y: 'no' as never } });
  });

  it('is not what describeService looks at', () => {
    assert.ok(describeService(schema));
  });

  it('reports a handler a mutation and a query would share once, with the repeated name', async () => {
    await refused(schemaOf(`type Query { x: Int ${R} } type Mutation { x: Int ${W} }`), [['operation_name_repeated', 'x']], { handlers: { x: () => 1 } });
  });
});

describe('schemas', () => {
  const definition = schemaOf(PING);
  const handlers = { ping: () => 1 };

  it('takes a list of schema names, or none given', async () => {
    await accepted(definition, { handlers });
    await accepted(definition, { handlers, schemas: ['public'] });
    await accepted(definition, { handlers, schemas: ['app', 'public'] });
  });

  it('refuses what pg-tenant-guard would not take', async () => {
    for (const schemas of [[], [''], ['pg_x'], ['public', 'pg_catalog'], ['public', ''], [5], [null], null, 'public', {}, 5, true]) {
      await refused(definition, [['schemas_invalid', 'schemas']], { handlers, schemas: schemas as never });
    }
  });

  it('is not what describeService looks at', () => {
    assert.ok(describeService(definition));
  });
});

describe('several problems at once', () => {
  it('reports each problem of each kind in one error', async () => {
    await refused(
      {
        name: '1bad',
        schema: `enum Role { MEMBER }
          type Item @spec(path: "entities.item") { id: ID! title: String! secret: String }
          type Plain { x: Int }
          type Query { items(tenant: ID, id: ID = "nope"): [Item!]! ${R} loose: Int }
          type Mutation { add: Int ${R} }
          type Subscription @spec(path: "value-types.subscription") { s: Int }
          type Odd { q: Query }`,
        entitySpecs: [
          'entity: item\ndescription: An item.\nlabel: "{properties.title}"\nproperties:\n  title:\n    type: short-text\n    sensitivity: secret\n',
        ],
        documents: { broken: '{ nothing }' },
      },
      [
        ['service_name_invalid', '1bad'],
        ['subscription_declared', 's'],
        ['no_roles_allowed', 'loose'],
        ['effect_missing', 'add'],
        ['argument_name_reserved', 'items.tenant'],
        ['default_value_invalid', 'items.id'],
        ['root_type_returned', 'Odd.q'],
        ['document_refused', 'broken'],
        ['object_type_without_spec', 'Plain'],
        ['object_type_without_spec', 'Odd'],
        ['entity_field_without_property', 'Item.secret'],
        ['property_too_sensitive', 'entities.item.properties.title'],
        ['handler_missing', 'items'],
        ['handler_unknown', 'ghost'],
        ['schemas_invalid', 'schemas'],
      ],
      { handlers: { ghost: () => 1, loose: () => 1, add: () => 1 }, schemas: [] },
    );
  });
});

describe('default_value_invalid', () => {
  const m = (args: string, types = '') => schemaOf(`${PING} ${types} type Mutation { m(${args}): Int ${W} }`);
  const okId = newWireId();
  const uuid = '01890a5d-ac96-774b-bcb8-0123456789ab';

  it('refuses an ID default that is not in wire form, a UUID and an integer included, by operation.argument', async () => {
    for (const bad of [`"${uuid}"`, '5', '"not-an-id"', '""', `"${okId}0"`, `"${okId.slice(1)}"`, `"i${okId.slice(1)}"`, '"\\u0000"']) {
      await refused(m(`id: ID = ${bad}`), [['default_value_invalid', 'm.id']]);
    }
  });

  it('takes an ID default in wire form, in either case', async () => {
    await accepted(m(`id: ID = "${okId}"`));
    await accepted(m(`id: ID = "${okId.toUpperCase()}"`));
    await accepted(m(`id: ID!  = "${okId}"`));
  });

  it('refuses a Date, DateTime or Decimal default that is malformed', async () => {
    const bad: [string, string][] = [
      ['Date', '"2025-02-30"'],
      ['Date', '"2025-1-1"'],
      ['Date', '"0000-01-01"'],
      ['Date', '"25-01-01"'],
      ['Date', '20250101'],
      ['DateTime', '"2025-01-01T00:00:00"'],
      ['DateTime', '"2025-01-01"'],
      ['DateTime', '"2025-01-01T00:00:60Z"'],
      ['DateTime', '"2025-01-01T25:00:00Z"'],
      ['DateTime', '"2025-01-01T00:00:00.1234567890Z"'],
      ['Decimal', '"1e5"'],
      ['Decimal', '"abc"'],
      ['Decimal', '""'],
      ['Decimal', '5'],
      ['Decimal', '1.5'],
    ];
    for (const [type, value] of bad) await refused(m(`v: ${type} = ${value}`), [['default_value_invalid', 'm.v']]);
  });

  it('takes the forms that are well formed', async () => {
    await accepted(
      m(
        `a: Date = "2025-02-28", b: DateTime = "2025-01-01T00:00:00Z", c: DateTime = "2025-01-01T00:00:00.123456789+02:00", d: Decimal = "-1.50", e: Decimal = "+7.50", f: Decimal = "007", g: Cursor = "any text", h: String = "", i: Int = 5, j: Boolean = false, k: Kind = A, l: [Kind!] = [A, B]`,
        'enum Kind { A B }',
      ),
    );
  });

  it('refuses a default inside a list, by operation.argument', async () => {
    await refused(m(`ids: [ID!] = ["${okId}", "bad"]`), [['default_value_invalid', 'm.ids']]);
    await refused(m(`days: [Date!] = ["2025-02-30"]`), [['default_value_invalid', 'm.days']]);
    await refused(m(`ids: [ID!] = "bad"`), [['default_value_invalid', 'm.ids']]);
    await accepted(m(`ids: [ID!] = ["${okId}"], days: [Date!] = ["2025-02-28"]`));
  });

  it('refuses a default value nested in an input object, an input object in a list, and a list in an input object', async () => {
    const types = 'input Pair { first: ID second: [Date!] }';
    await refused(m(`p: Pair = { first: "bad" }`, types), [['default_value_invalid', 'm.p']]);
    await refused(m(`p: [Pair!] = [{ first: "${okId}" }, { second: ["2025-02-30"] }]`, types), [['default_value_invalid', 'm.p']]);
    await refused(m(`p: Pair = { second: ["2025-02-30"] }`, types), [['default_value_invalid', 'm.p']]);
    await accepted(m(`p: [Pair!] = [{ first: "${okId}" }, { second: ["2025-02-28"] }]`, types));
  });

  it('refuses the default of an input field, by input.field, once, however many arguments use the input', async () => {
    await refused(m(`a: Pair, b: [Pair!]`, 'input Pair { first: ID = "bad" second: Date = "2025-13-01" }'), [
      ['default_value_invalid', 'Pair.first'],
      ['default_value_invalid', 'Pair.second'],
    ]);
    await accepted(m(`a: Pair`, `input Pair { first: ID = "${okId}" second: Date = "2025-12-01" }`));
  });

  it('refuses a NUL in a default, written as an escape', async () => {
    await refused(m(`s: String = "a\\u0000b"`), [['default_value_invalid', 'm.s']]);
    await refused(m(`s: Cursor = "\\u0000"`), [['default_value_invalid', 'm.s']]);
    await refused(m(`p: Pair`, 'input Pair { text: [String!] = ["fine", "a\\u0000"] }'), [['default_value_invalid', 'Pair.text']]);
    await accepted(m(`s: String = "a\\u0001b"`));
  });

  it('refuses the default of a query argument too, and a mutation argument that is not nullable', async () => {
    await refused(schemaOf(`type Query { q(d: Date! = "nope"): Int ${R} }`), [['default_value_invalid', 'q.d']]);
  });

  it('hands the handler a good default in its normal form', async () => {
    const uuid = newId();
    const wire = encodeId(uuid)!;
    const seen: unknown[] = [];
    const definition = schemaOf(
      `type Query {
        q(
          id: ID = "${wire.toUpperCase()}"
          day: Date = "2025-03-04"
          at: DateTime = "2025-01-01T10:00:00.500+02:00"
          amount: Decimal = "+007.50"
          ids: [ID!] = ["${wire}"]
          pair: Pair = {}
          pairs: [Pair!] = [{ second: "2025-03-04" }]
        ): Int ${R}
      }
      input Pair { first: ID = "${wire}" second: Date = "2025-12-31" at: DateTime = "2025-01-01T00:00:00Z" }`,
    );
    const { sql, transactions } = fakeSql();
    const runner = await createCommandRunner({ ...definition, name: 'svc', sql, handlers: { q: ({ args }) => (seen.push(args), 1) } });
    const result = await runner.execute({
      document: '{ q }',
      caller: { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['svc:read'] },
    });
    assert.equal(result.outcome, 'ok', JSON.stringify(result));
    assert.equal(transactions.length, 1);
    assert.deepEqual(seen, [
      {
        id: uuid,
        day: '2025-03-04',
        at: '2025-01-01T08:00:00.5Z',
        amount: '7.50',
        ids: [uuid],
        pair: { first: uuid, second: '2025-12-31', at: '2025-01-01T00:00:00Z' },
        pairs: [{ first: uuid, second: '2025-03-04', at: '2025-01-01T00:00:00Z' }],
      },
    ]);
  });
});

describe('response_shape_unsupported', () => {
  const item = `type Item @spec(path: "entities.item") { id: ID! title: String! }`;
  const items = { item: ['title'] };
  const unsupported = async (schema: string, objects: readonly string[], entities: { readonly [entity: string]: readonly string[] } = {}) =>
    refused(schemaOf(`${PING} ${schema}`, entities), objects.map((object): Pair => ['response_shape_unsupported', object]));
  const value = (name: string, body: string) => `type ${name} @spec(path: "value-types.${name.toLowerCase()}") { ${body} }`;

  it('refuses a union that is not the payload’s declared errors, by its path', async () => {
    await unsupported(`union U = Item ${item} ${value('Box', 'u: U')} extend type Query { a: Box ${R} }`, ['a.u'], items);
    await unsupported(`union U = Item ${item} extend type Query { a: U ${R} }`, ['a'], items);
    await unsupported(`union U = Item ${item} extend type Query { a: [U!]! ${R} }`, ['a'], items);
  });

  it('refuses an interface, including the framework’s Error', async () => {
    await unsupported(`interface Named { title: String! } extend type Query { a: Named ${R} }`, ['a']);
    await unsupported(`extend type Query { a: Error ${R} }`, ['a']);
    await unsupported(`interface Named { title: String! } ${value('Box', 'n: [Named!]!')} extend type Query { a: Box ${R} }`, ['a.n']);
  });

  it('refuses a list of lists and a list whose items may be null', async () => {
    await unsupported(`extend type Query { a: [[Int!]!]! ${R} }`, ['a']);
    await unsupported(`extend type Query { a: [Int]! ${R} }`, ['a']);
    await unsupported(`${value('Box', 'xs: [[String!]!] ys: [String] zs: [String!]!')} extend type Query { a: Box ${R} }`, ['a.xs', 'a.ys']);
  });

  it('refuses a type that is not an entity inside itself, directly, in a list or through another type', async () => {
    await unsupported(`${value('Loop', 'self: Loop')} extend type Query { a: Loop ${R} }`, ['a.self']);
    await unsupported(`${value('Loop', 'many: [Loop!]!')} extend type Query { a: Loop ${R} }`, ['a.many']);
    await unsupported(`${value('Ping', 'pong: Pong')} ${value('Pong', 'ping: Ping')} extend type Query { a: Ping ${R} }`, ['a.pong.ping']);
  });

  it('refuses a value type inside itself through a declared error', async () => {
    await unsupported(
      `type RunPayload { run: Int errors: [RunError!]! } union RunError = Bad type Bad implements Error { message: String! again: RunPayload }
       extend type Mutation { m: RunPayload! ${W} }`.replace('extend type Mutation', 'type Mutation'),
      ['m.errors.again'],
    );
    await unsupported(`${value('Holder', 'bad: Bad')} type Bad implements Error { message: String! holder: Holder } extend type Query { a: Holder ${R} }`, ['a.bad.holder']);
  });

  it('takes an entity inside itself, which is a link', async () => {
    const node = 'type Node @spec(path: "entities.node") { id: ID! parent: Node children: [Node!]! }';
    const runner = await accepted(schemaOf(`${PING} ${node} extend type Query { node: Node ${R} }`, { node: ['parent', 'children'] }));
    const shape = runner.service.operations.find((op) => op.name === 'node')!.responseShape;
    assert.equal(shape.kind, 'object');
  });

  it('refuses a link to an entity with no id: ID! field, by the link’s path', async () => {
    await unsupported(
      `type A @spec(path: "entities.a") { id: ID! none: B! nullable: C many: [D!]! wrong: E! }
       type B @spec(path: "entities.b") { name: String! }
       type C @spec(path: "entities.c") { id: ID name: String! }
       type D @spec(path: "entities.d") { name: String! }
       type E @spec(path: "entities.e") { id: String! }
       extend type Query { a: A ${R} }`,
      ['a.none', 'a.nullable', 'a.many', 'a.wrong'],
      { a: ['none', 'nullable', 'many', 'wrong'], b: ['name'], c: ['name'], d: ['name'], e: ['name'] },
    );
  });

  it('does not refuse an entity with no id that is the result itself, not a link, though its label needs one', async () => {
    await refused(schemaOf(`${PING} type A @spec(path: "entities.a") { name: String! } extend type Query { a: A ${R} }`, { a: ['name'] }), [['entity_label_not_returned', 'entities.a.label']]);
  });

  describe('declared errors', () => {
    const mutation = (payload: string, rest = '') =>
      `${payload} union E = NotFound ${rest} type Mutation { m: MPayload! ${W} }`;

    it('are recognised for exactly errors: [U!]! where every member implements Error', async () => {
      await accepted(schemaOf(`${PING} ${mutation('type MPayload { n: Int errors: [E!]! }')}`));
      await accepted(schemaOf(`${PING} type Bad implements Error { message: String! } union E = NotFound | Bad type MPayload { n: Int errors: [E!]! } type Mutation { m: MPayload ${W} }`));
    });

    it('are not recognised when the field is nullable, has nullable items, is not a list or is named otherwise', async () => {
      for (const [field, path] of [
        ['errors: [E!]', 'm.errors'],
        ['errors: [E]!', 'm.errors'],
        ['errors: [E]', 'm.errors'],
        ['errors: E!', 'm.errors'],
        ['errors: E', 'm.errors'],
        ['problems: [E!]!', 'm.problems'],
        ['Errors: [E!]!', 'm.Errors'],
      ] as const) {
        await refused(schemaOf(`${PING} ${mutation(`type MPayload { n: Int ${field} }`)}`), [['response_shape_unsupported', path]]);
      }
    });

    it('are not recognised when a member does not implement Error', async () => {
      await refused(
        schemaOf(`${PING} type Plain @spec(path: "value-types.plain") { x: Int } union E = NotFound | Plain type MPayload { errors: [E!]! } type Mutation { m: MPayload! ${W} }`),
        [['response_shape_unsupported', 'm.errors']],
      );
    });

    it('are recognised only on the object type the operation returns directly', async () => {
      // The type returned directly may be a value type: a payload is any such type.
      await accepted(schemaOf('union E = NotFound type Inner @spec(path: "value-types.inner") { errors: [E!]! } type Query { a: Inner ' + R + ' }'));
      await refused(
        schemaOf(`${PING} union E = NotFound type XPayload @spec(path: "value-types.x") { n: Int errors: [E!]! } type Mutation { m: [XPayload!]! ${W} }`),
        [['response_shape_unsupported', 'm.errors']],
      );
      await refused(
        schemaOf(`${PING} union E = NotFound type Wrapper @spec(path: "value-types.wrapper") { inner: XPayload } type XPayload @spec(path: "value-types.x") { errors: [E!]! } type Mutation { m: Wrapper ${W} }`),
        [['response_shape_unsupported', 'm.inner.errors']],
      );
    });

    it('may be a query result’s too', async () => {
      await accepted(schemaOf(`${PING.replace('type Query { ping: Int ' + R + ' }', '')} union E = NotFound type QPayload { n: Int errors: [E!]! } type Query { q: QPayload! ${R} }`));
    });
  });
});

describe('field_takes_arguments', () => {
  const onQuery = (schema: string, entities: { readonly [entity: string]: readonly string[] } = {}) => schemaOf(`${schema}`, entities);
  const room = (body: string) => `type Room @spec(path: "entities.room") { id: ID! big: Int ${body} }`;

  it('refuses the id of a linked entity that takes arguments, by the path of the link’s id', async () => {
    await refused(
      onQuery(
        `type Booking @spec(path: "entities.booking") { id: ID! room: Room! }
         type Room @spec(path: "entities.room") { id(x: Int): ID! big: Int }
         type Query { booking: Booking ${R} }`,
        { booking: ['room'], room: ['big'] },
      ),
      [['field_takes_arguments', 'booking.room.id']],
    );
  });

  it('refuses a link in a list the same way', async () => {
    await refused(
      onQuery(
        `type Booking @spec(path: "entities.booking") { id: ID! rooms: [Room!]! }
         type Room @spec(path: "entities.room") { id(x: Int): ID! big: Int }
         type Query { booking: Booking ${R} }`,
        { booking: ['rooms'], room: ['big'] },
      ),
      [['field_takes_arguments', 'booking.rooms.id']],
    );
  });

  it('refuses a field of the result itself, of an entity, a value type, a payload, a page and a declared error', async () => {
    await refused(
      onQuery(`${room('rooms(first: Int): [Room!]')} type Query { room: Room ${R} }`, { room: ['big', 'rooms'] }),
      [['field_takes_arguments', 'room.rooms']],
    );
    await refused(onQuery(`type Box @spec(path: "value-types.box") { f(x: Int): Int g: Int } type Query { a: Box ${R} }`), [['field_takes_arguments', 'a.f']]);
    await refused(
      onQuery(`type Item @spec(path: "entities.item") { id: ID! t: String! }
        type MPayload { item(x: Int): Item errors: [E!]! } union E = Bad
        type Bad implements Error { message: String! detail(y: Int): String }
        type Query { ping: Int ${R} } type Mutation { m: MPayload! ${W} }`, { item: ['t'] }),
      [['field_takes_arguments', 'm.item'], ['field_takes_arguments', 'm.errors.detail']],
    );
    await refused(
      onQuery(`type Item @spec(path: "entities.item") { id: ID! t: String! } type ItemPage { items: [Item!]! next(x: Int): Cursor } type Query { q: ItemPage! ${R} }`, { item: ['t'] }),
      [['field_takes_arguments', 'q.next']],
    );
  });

  it('takes arguments on a field no result would hold', async () => {
    await accepted(
      onQuery(
        `type Booking @spec(path: "entities.booking") { id: ID! room: Room! }
         type Room @spec(path: "entities.room") { id: ID! big(x: Int): Int }
         type Unused @spec(path: "value-types.unused") { f(x: Int): Int }
         interface Named { f(x: Int): Int }
         type RoomSize @spec(path: "entities.room") { id: ID! big: Int }
         type Query { booking: Booking ${R} named(x: Int): Int ${R} size: RoomSize ${R} }`,
        { booking: ['room'], room: ['big'] },
      ),
    );
  });

  it('takes arguments on the operations themselves and on a field of the root types', async () => {
    await accepted(onQuery(`type Query { a(x: Int, y: [ID!]): Int ${R} } type Mutation { m(z: String!): Int ${W} }`));
  });
});

describe('root_type_returned', () => {
  const unreached = (body: string, extra = '') =>
    schemaOf(`type Query { a: Int ${R} } type Mutation { m: Int ${W} } type Holder @spec(path: "value-types.holder") { ${body} } ${extra}`);

  it('refuses a field that returns the query or mutation type, as type.field', async () => {
    await refused(unreached('q: Query'), [['root_type_returned', 'Holder.q']]);
    await refused(unreached('m: Mutation!'), [['root_type_returned', 'Holder.m']]);
    await refused(unreached('ms: [Mutation!]!', ''), [['root_type_returned', 'Holder.ms']]);
    await refused(schemaOf(`type Query { a: Int ${R} self: Query ${R} } type Mutation { m: Int ${W} }`), [['root_type_returned', 'Query.self']]);
  });

  it('refuses it through a union that holds one', async () => {
    await refused(unreached('u: U', `union U = Query | Other type Other @spec(path: "value-types.other") { x: Int }`), [['root_type_returned', 'Holder.u']]);
    await refused(unreached('us: [U!]!', `union U = Other | Mutation type Other @spec(path: "value-types.other") { x: Int }`), [['root_type_returned', 'Holder.us']]);
  });

  it('refuses it through an interface a root type implements', async () => {
    await refused(
      schemaOf(`interface Reachable { a: Int } type Query implements Reachable { a: Int ${R} } type Mutation { m: Int ${W} }
        type Holder @spec(path: "value-types.holder") { r: Reachable }`),
      [['root_type_returned', 'Holder.r']],
    );
  });

  it('refuses it on a type an operation returns, with nothing else wrong', async () => {
    await refused(
      schemaOf(`type Query { a: Int ${R} } type Mutation { m: MPayload! ${W} } type MPayload { n: Int query: Query errors: [E!]! } union E = NotFound`),
      [['root_type_returned', 'MPayload.query']],
    );
  });

  it('takes a union or interface no root type is part of', async () => {
    await accepted(unreached('u: U', 'union U = Other | Another type Other @spec(path: "value-types.other") { x: Int } type Another @spec(path: "value-types.another") { y: Int }'));
  });
});

describe('response_document_too_large', () => {
  const chain = (types: number) => {
    const lines: string[] = [];
    for (let i = 1; i <= types; i++) lines.push(`type T${i} @spec(path: "value-types.t${i}") { ${i < types ? `t: T${i + 1}` : 'x: Int'} }`);
    return schemaOf(`${lines.join('\n')} type Query { deep: T1 ${R} }`);
  };

  it('refuses a document nested more than 16 levels, by operation, and takes one nested exactly 16', async () => {
    // The operation's braces are level 1, so a result of n value types nested in each other is n + 1 levels.
    await accepted(chain(15));
    await refused(chain(16), [['response_document_too_large', 'deep']]);
    await refused(chain(40), [['response_document_too_large', 'deep']]);
  });

  it('refuses it for a mutation, and names only the operation that is too large', async () => {
    const lines: string[] = [];
    for (let i = 1; i <= 20; i++) lines.push(`type T${i} @spec(path: "value-types.t${i}") { ${i < 20 ? `t: T${i + 1}` : 'x: Int'} }`);
    await refused(schemaOf(`${lines.join('\n')} type Query { shallow: Int ${R} } type Mutation { deep: T1 ${W} also: Int ${W} }`), [['response_document_too_large', 'deep']]);
  });

  const wide = (fields: number, uses = 1) => {
    const names = Array.from({ length: fields }, (_, i) => `f${i}: Int`).join(' ');
    const outer = Array.from({ length: uses }, (_, i) => `w${i}: Wide`).join(' ');
    return schemaOf(`type Wide @spec(path: "value-types.wide") { ${names} } type Outer @spec(path: "value-types.outer") { ${outer} } type Query { one: Wide ${R} several: Outer ${R} }`);
  };

  it('refuses a document with more tokens than 10000, by one type with many fields or by several used together', async () => {
    await accepted(wide(5000, 1));
    await refused(wide(10500, 1), [['response_document_too_large', 'one'], ['response_document_too_large', 'several']]);
    // Each use of Wide is under the limit; together they are over it.
    await refused(wide(6000, 2), [['response_document_too_large', 'several']]);
  });

  it('finishes a schema whose value types fan out exponentially in well under a second', async () => {
    const fan = (levels: number, width: number) => {
      const lines: string[] = [];
      for (let i = 1; i <= levels; i++) {
        const fields = i < levels ? Array.from({ length: width }, (_, k) => `f${k}: F${i + 1}`).join(' ') : 'x: Int';
        lines.push(`type F${i} @spec(path: "value-types.f${i}") { ${fields} }`);
      }
      return schemaOf(`${lines.join('\n')} type Query { fan: F1 ${R} }`);
    };
    for (const [levels, width] of [[40, 2], [14, 4], [60, 3], [10, 10]] as const) {
      const definition = fan(levels, width);
      const started = performance.now();
      await refused(definition, [['response_document_too_large', 'fan']]);
      const took = performance.now() - started;
      assert.ok(took < 500, `${levels} levels of ${width} took ${Math.round(took)} ms`);
    }
  });
});

describe('document_refused', () => {
  const schema = `type Item @spec(path: "entities.item") { id: ID! title: String! room: Room }
    type Room @spec(path: "entities.room") { id: ID! name: String! }
    type Query { item(id: ID!, day: Date): Item ${R} items(ids: [ID!]): [Item!]! ${R} room: Room ${R} }
    type Mutation { rename(id: ID!, title: String!): Item ${W} }`;
  const entities = { item: ['title', 'room'], room: ['name'] };
  const withDocuments = (documents: { readonly [name: string]: string }): ServiceDefinition => ({ ...schemaOf(schema, entities), documents });
  const id = newWireId();

  it('starts with the documents it is given, each checked as execute would', async () => {
    const documents = {
      one: `query One { item(id: "${id}") { id title } }`,
      link: `{ items { room { id } } }`,
      typename: `{ items { room { __typename id } } }`,
      mutation: `mutation { rename(id: "${id}", title: "t") { id } }`,
      introspection: `{ __schema { queryType { name } } }`,
      variable: `query ($id: ID!) { item(id: $id) { title } }`,
      renamedSame: `{ items { t: title } }`,
      renamedInFragments: `{ items { t: title ...F } } fragment F on Item { t: title }`,
    };
    await accepted(withDocuments(documents));
  });

  it('refuses a document that fails validation, by its name', async () => {
    await refused(withDocuments({ ok: '{ items { id } }', unknownField: '{ nothing }', unknownArgument: '{ items(first: 1) { id } }', noSelection: '{ items }' }), [
      ['document_refused', 'unknownField'],
      ['document_refused', 'unknownArgument'],
      ['document_refused', 'noSelection'],
    ]);
  });

  it('refuses a document that does not parse, has two operations or two root fields', async () => {
    await refused(withDocuments({ broken: '{ items { id ', two: '{ items { id } } { items { id } }', fields: '{ items { id } item(id: "' + id + '") { id } }', empty: '' }), [
      ['document_refused', 'broken'],
      ['document_refused', 'two'],
      ['document_refused', 'fields'],
      ['document_refused', 'empty'],
    ]);
  });

  it('refuses a document that selects past a link', async () => {
    await refused(withDocuments({ past: '{ items { room { name } } }', alias: '{ items { room { id name } } }', fragment: '{ items { ...F } } fragment F on Item { room { name } }' }), [
      ['document_refused', 'past'],
      ['document_refused', 'alias'],
      ['document_refused', 'fragment'],
    ]);
  });

  it('refuses a document with a malformed value written in it, whoever sent it', async () => {
    await refused(
      withDocuments({
        id: '{ item(id: "not-an-id") { id } }',
        uuid: '{ item(id: "01890a5d-ac96-774b-bcb8-0123456789ab") { id } }',
        number: '{ item(id: 5) { id } }',
        date: `{ item(id: "${id}", day: "2025-02-30") { id } }`,
        list: `{ items(ids: ["${id}", "x"]) { id } }`,
        nul: `{ item(id: "${id}") { id } r: items { id } } mutation M { rename(id: "${id}", title: "a\\u0000b") { id } }`,
        variableDefault: 'query ($id: ID = "x") { item(id: $id) { id } }',
        mutationValue: 'mutation { rename(id: "x", title: "t") { id } }',
      }),
      [
        ['document_refused', 'id'],
        ['document_refused', 'uuid'],
        ['document_refused', 'number'],
        ['document_refused', 'date'],
        ['document_refused', 'list'],
        ['document_refused', 'nul'],
        ['document_refused', 'variableDefault'],
        ['document_refused', 'mutationValue'],
      ],
    );
  });

  it('refuses a document that gives one field of a type two response keys', async () => {
    await refused(withDocuments({ twoKeys: '{ items { a: title b: title } }', mixed: '{ items { title ...F } } fragment F on Item { t: title }', fine: '{ items { t: title ...G } } fragment G on Item { t: title }' }), [
      ['document_refused', 'twoKeys'],
      ['document_refused', 'mixed'],
    ]);
  });

  it('refuses a document over the limits', async () => {
    await refused(withDocuments({ deep: `{ items { ${'... on Item { '.repeat(20)} id ${'}'.repeat(20)} } }`, tokens: `{ items { ${'id '.repeat(10100)} } }` }), [
      ['document_refused', 'deep'],
      ['document_refused', 'tokens'],
    ]);
  });
});
