import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse, printSchema, validate } from 'graphql';
import { createCommandRunner, describeService, loadTypeDefs, newWireId, ServiceDefinitionError, type Handler } from '../../src/index.ts';
import { SCHEMA_FILES, handlers as notesHandlers } from '../fixtures/notes/service.ts';
import { fakeSql, memoryLogger } from '../support/fake-sql.ts';

const framework = await readFile(SCHEMA_FILES[0]!, 'utf8');
// Copies of the spec format's example schema and media-wishlist-service's schema.
const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}/schema.graphql`, import.meta.url));
const ROOM_BOOKING = fixture('room-booking');
const WISHLIST = fixture('media-wishlist');

/** One no-op handler per root field of `sdl`. */
function handlersFor(sdl: string): Record<string, Handler> {
  const doc = parse(sdl);
  const out: Record<string, Handler> = {};
  for (const def of doc.definitions) {
    if (def.kind === 'ObjectTypeDefinition' && (def.name.value === 'Query' || def.name.value === 'Mutation')) {
      for (const f of def.fields ?? []) out[f.name.value] = () => null;
    }
  }
  return out;
}

async function start(sdl: string) {
  const { sql } = fakeSql();
  return createCommandRunner({ typeDefs: [framework, sdl], handlers: handlersFor(sdl), sql, serviceName: 'svc', logger: memoryLogger() });
}

async function problems(sdl: string): Promise<readonly string[]> {
  try {
    await start(sdl);
  } catch (error) {
    assert.ok(error instanceof ServiceDefinitionError, String(error));
    return error.problems;
  }
  assert.fail('the runner started');
}

/** A document with its whitespace collapsed, for comparing. */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

describe('operations as plain data', () => {
  it('lists each operation with its description, roles, effect, idempotence and response document', async () => {
    const { sql } = fakeSql();
    const runner = await createCommandRunner({ typeDefs: await loadTypeDefs(SCHEMA_FILES), handlers: notesHandlers, sql, serviceName: 'notes', logger: memoryLogger() });
    const byName = Object.fromEntries(runner.operations.map((op) => [op.name, op]));
    const { responseDocument, ...addNote } = byName['addNote']!;
    assert.deepEqual(addNote, {
      name: 'addNote',
      kind: 'mutation',
      description: 'Adds a note. Refused if the tenant already has a note with that body.',
      allow: ['MEMBER'],
      effect: 'WRITE',
      idempotent: false,
      nullIsNotFound: false,
    });
    assert.equal(typeof responseDocument, 'string');
    // Null means not found only for a nullable entity: not a nullable scalar or value type.
    assert.deepEqual(
      Object.fromEntries(['note', 'notes', 'adminReport', 'scalarValues', 'writeFromQuery'].map((name) => [name, byName[name]!.nullIsNotFound])),
      { note: true, notes: false, adminReport: false, scalarValues: false, writeFromQuery: true },
    );
    assert.equal(byName['removeNote']!.effect, 'DESTRUCTIVE');
    assert.equal(byName['markNoteRead']!.idempotent, true);
    assert.deepEqual({ effect: byName['notes']!.effect, idempotent: byName['notes']!.idempotent, kind: byName['notes']!.kind }, { effect: null, idempotent: false, kind: 'query' });
    assert.deepEqual(JSON.parse(JSON.stringify(runner.operations)), runner.operations, 'nothing but plain data');
    assert.ok(Object.isFrozen(runner.operations) && Object.isFrozen(byName['addNote']));
  });
});

describe('describing a service without a database', () => {
  it('gives the schema and operations the runner would serve', async () => {
    const typeDefs = await loadTypeDefs(SCHEMA_FILES);
    const described = describeService(typeDefs);
    const { sql } = fakeSql();
    const runner = await createCommandRunner({ typeDefs, handlers: notesHandlers, sql, serviceName: 'notes', logger: memoryLogger() });
    assert.deepEqual(described.operations, runner.operations);
    assert.equal(printSchema(described.schema), printSchema(runner.schema));
    assert.ok(described.schema.getMutationType()!.getFields()['addNote']!.args.some((a) => a.name === 'idempotencyKey'));
  });

  it('throws naming every problem that comes from the schema alone', () => {
    assert.throws(
      () => describeService([framework, 'enum Role { STAFF } type Query { a(tenant: ID): [[Int!]!] @allow(roles: [STAFF]) }']),
      (error: unknown) =>
        error instanceof ServiceDefinitionError &&
        error.problems.includes('a has an argument named tenant, which the framework reserves') &&
        error.problems.some((p) => /a list of lists/.test(p)),
    );
  });
});

describe('generated response documents', () => {
  it('select scalars, enums and value types, entities in full, links as IDs, and declared errors with their type names', async () => {
    const runner = await start(`
      enum Role { STAFF }
      enum Kind { A B }
      type Money @spec(path: "value-types.money") { amount: Decimal! currency: String! }
      type Room @spec(path: "entities.room") { id: ID! code: String! kind: Kind! price: Money rooms(first: Int): [Room!] }
      type Booking @spec(path: "entities.booking") {
        id: ID! room: Room! neighbours: [Room!]! price: Money! start: DateTime!
      }
      type BookingPage { items: [Booking!]! next: Cursor }
      type Query {
        bookings(day: Date!, first: Int = 10, after: Cursor): BookingPage! @allow(roles: [STAFF])
        room(id: ID!): Room @allow(roles: [STAFF])
        count: Int! @allow(roles: [STAFF])
      }
      type Mutation {
        holdRoom(room: ID!, start: DateTime!): HoldRoomPayload! @effect(kind: WRITE) @allow(roles: [STAFF])
      }
      type HoldRoomPayload { booking: Booking errors: [HoldRoomError!]! }
      union HoldRoomError = NotFound | SlotTaken
      type SlotTaken implements Error @spec(path: "entities.booking.rules.no-overlap") { message: String! booking: Booking! }
    `);
    const doc = Object.fromEntries(runner.operations.map((op) => [op.name, flat(op.responseDocument)]));
    assert.equal(
      doc['bookings'],
      flat(`query bookings($day: Date!, $first: Int, $after: Cursor) {
        bookings(day: $day, first: $first, after: $after) {
          items { id room { id } neighbours { id } price { amount currency } start }
          next
        }
      }`),
    );
    assert.equal(doc['room'], flat('query room($id: ID!) { room(id: $id) { id code kind price { amount currency } } }'));
    assert.equal(doc['count'], flat('query count { count }'));
    assert.equal(
      doc['holdRoom'],
      flat(`mutation holdRoom($room: ID!, $start: DateTime!, $idempotencyKey: String) {
        holdRoom(room: $room, start: $start, idempotencyKey: $idempotencyKey) {
          booking { id room { id } neighbours { id } price { amount currency } start }
          errors {
            __typename
            ... on NotFound { message }
            ... on SlotTaken { message booking { id room { id } neighbours { id } price { amount currency } start } }
          }
        }
      }`),
    );
    for (const op of runner.operations) assert.deepEqual(validate(runner.schema, parse(op.responseDocument)), [], op.name);
  });

  it('tells an entity from an error type that points into the same entity', async () => {
    const runner = await start(`
      enum Role { STAFF }
      type Item @spec(path: "entities.item") { id: ID! title: String! }
      type Taken implements Error @spec(path: "entities.item.identity") { message: String! item: Item! }
      type Query { x: Int @allow(roles: [STAFF]) }
      type Mutation { addItem(title: String!): AddItemPayload! @effect(kind: WRITE) @allow(roles: [STAFF]) }
      type AddItemPayload { item: Item errors: [AddItemError!]! }
      union AddItemError = Taken
    `);
    const doc = flat(runner.operations.find((op) => op.name === 'addItem')!.responseDocument);
    assert.match(doc, /\.\.\. on Taken \{ message item \{ id title \} \}/);
  });

  it('works on the spec format example and on media-wishlist-service', async () => {
    for (const file of [ROOM_BOOKING, WISHLIST]) {
      const sdl = await readFile(file, 'utf8');
      const runner = await start(sdl);
      for (const op of runner.operations) assert.deepEqual(validate(runner.schema, parse(op.responseDocument)), [], `${file} ${op.name}`);
      if (file === WISHLIST) {
        const items = runner.operations.find((op) => op.name === 'items')!;
        assert.equal(
          flat(items.responseDocument),
          flat('query items($statuses: [ItemStatus!], $first: Int, $after: Cursor) { items(statuses: $statuses, first: $first, after: $after) { items { id title kind status } next } }'),
        );
      } else {
        const hold = flat(runner.operations.find((op) => op.name === 'holdRoom')!.responseDocument);
        assert.match(hold, /booking \{ id room \{ id \} start end holder status \}/, 'a booking links its room by ID');
      }
    }
  });
});

describe('refusing to start', () => {
  const base = `enum Role { STAFF } type Item @spec(path: "entities.item") { id: ID! title: String! }`;

  it('names each operation with a reserved argument name, and the argument, together with other problems', async () => {
    const found = await problems(`${base}
      type Query { items(tenant: ID): [Item!]! @allow(roles: [STAFF]) other: Int }
      type Mutation {
        addItem(title: String!, idempotencyKey: String): Item @effect(kind: WRITE) @allow(roles: [STAFF])
      }`);
    assert.ok(found.includes('items has an argument named tenant, which the framework reserves'), found.join('\n'));
    assert.ok(found.includes('addItem has an argument named idempotencyKey, which the framework reserves'), found.join('\n'));
    assert.ok(found.includes('other has no @allow, so no role may call it'), 'reported with the other problems at once');
  });

  it('refuses unsupported response shapes, naming the operation and the field', async () => {
    const cases: [string, RegExp][] = [
      ['type Query { a: [[Int!]!]! @allow(roles: [STAFF]) }', /^a's generated response would hold a list of lists at a,/],
      ['type Query { a: [Int]! @allow(roles: [STAFF]) }', /^a's generated response would hold a list whose items may be null at a,/],
      ['type W { xs: [String] } type Query { a: W @allow(roles: [STAFF]) }', /^a's .* a list whose items may be null at a\.xs,/],
      ['union U = Item type W { u: U } type Query { a: W @allow(roles: [STAFF]) }', /^a's .* a union \(U\) at a\.u,/],
      ['interface Named { title: String! } type Query { a: Named @allow(roles: [STAFF]) }', /^a's .* an interface \(Named\) at a,/],
      ['type Query { a: Error @allow(roles: [STAFF]) }', /^a's .* an interface \(Error\) at a,/],
      [
        'type Query { x: Int @allow(roles: [STAFF]) } type Mutation { m: P! @effect(kind: WRITE) @allow(roles: [STAFF]) } type P { item: Item errors: [U]! } union U = NotFound',
        /^m's .* a list whose items may be null at m\.errors,/,
      ],
      [
        'type Query { x: Int @allow(roles: [STAFF]) } type Mutation { m: P! @effect(kind: WRITE) @allow(roles: [STAFF]) } type P { other: [U!]! } union U = NotFound',
        /^m's .* a union \(U\) at m\.other,/,
      ],
      ['type W { w: W } type Query { a: W @allow(roles: [STAFF]) }', /^a's .* W inside itself at a\.w,/],
    ];
    for (const [sdl, expected] of cases) {
      const found = await problems(`${base} ${sdl}`);
      assert.ok(found.some((p) => expected.test(p)), `${sdl}\n${found.join('\n')}`);
    }
  });

  it('refuses a union nested inside a declared error', async () => {
    const found = await problems(`${base}
      type Query { x: Int @allow(roles: [STAFF]) }
      type Mutation { m: P! @effect(kind: WRITE) @allow(roles: [STAFF]) }
      type P { item: Item errors: [E!]! }
      union E = Bad
      union V = Item
      type Bad implements Error { message: String! v: V }`);
    assert.ok(found.some((p) => /^m's .* a union \(V\) at m\.errors\(Bad\)\.v,/.test(p)), found.join('\n'));
  });

  it('refuses a linked entity with no ID to send', async () => {
    const found = await problems(`enum Role { STAFF }
      type A @spec(path: "entities.a") { id: ID! b: B! }
      type B @spec(path: "entities.b") { name: String! }
      type Query { a: A @allow(roles: [STAFF]) }`);
    assert.ok(found.some((p) => /a link to B, which has no id: ID! field at a\.b/.test(p)), found.join('\n'));
  });

  it('refuses a mutation with no @effect, and a query with one', async () => {
    const found = await problems(`${base}
      type Query { a: Int @allow(roles: [STAFF]) @effect(kind: WRITE) }
      type Mutation { m: Int @allow(roles: [STAFF]) }`);
    assert.ok(found.includes("a is a query, so it can't have an @effect"), found.join('\n'));
    assert.ok(found.includes('m is a mutation with no @effect'), found.join('\n'));
  });

  it('refuses a non-null field below the root that takes arguments', async () => {
    const found = await problems(`${base}
      type W { k: Int n(x: Int): Int! m(x: Int): Int }
      type Query { a: W @allow(roles: [STAFF]) }`);
    assert.deepEqual(found, ['W.n takes arguments and is non-null, but only operations can take arguments']);
  });

  it('starts on a schema with nothing unsupported', async () => {
    await start(`${base} type Query { a: [Item!]! @allow(roles: [STAFF]) }`);
  });
});

describe('handlers run only as root fields of their own kind', () => {
  const caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['svc:read', 'svc:write'] };
  const rootsAsFields = `
    enum Role { MEMBER ADMIN }
    type Thing @spec(path: "entities.thing") { id: ID! name: String! }
    type Query {
      things: [Thing!]! @allow(roles: [MEMBER])
      adminReport: String @allow(roles: [ADMIN])
      ops: Mutation @allow(roles: [MEMBER])
    }
    type AddPayload { thing: Thing errors: [AddError!]! query: Query }
    union AddError = NotFound
    type Mutation {
      addThing(name: String!): AddPayload! @effect(kind: WRITE) @allow(roles: [MEMBER])
      wipe: Boolean @effect(kind: DESTRUCTIVE) @allow(roles: [MEMBER])
    }`;

  it('refuses a root type used as a field type, anywhere, naming the type and field', async () => {
    const found = await problems(rootsAsFields);
    assert.ok(found.includes('Query.ops returns the root type Mutation; operations are only reachable from the root'), found.join('\n'));
    assert.ok(found.includes('AddPayload.query returns the root type Query; operations are only reachable from the root'), found.join('\n'));
    const unreachable = await problems(`enum Role { MEMBER }
      type Query { a: Int @allow(roles: [MEMBER]) }
      type Mutation { m: Int @effect(kind: WRITE) @allow(roles: [MEMBER]) }
      type Nowhere { back: [Mutation!] }`);
    assert.ok(unreachable.includes('Nowhere.back returns the root type Mutation; operations are only reachable from the root'), unreachable.join('\n'));
  });

  it('names the operation and the field when its generated response would reach the query or mutation type', async () => {
    const found = await problems(rootsAsFields);
    assert.ok(
      found.includes("addThing's generated response would reach the root type Query at addThing.query, so one document could run several operations"),
      found.join('\n'),
    );
    assert.ok(found.includes("ops's generated response would reach the root type Mutation at ops, so one document could run several operations"), found.join('\n'));
    const nested = await problems(`enum Role { MEMBER }
      type Thing @spec(path: "entities.thing") { id: ID! name: String! }
      type Box { inner: Wrapper }
      type Wrapper { more: [Mutation!]! }
      type Query { box: Box @allow(roles: [MEMBER]) }
      type Mutation { m: Int @effect(kind: WRITE) @allow(roles: [MEMBER]) }`);
    assert.ok(nested.includes("box's generated response would reach the root type Mutation at box.inner.more, so one document could run several operations"), nested.join('\n'));
    assert.ok(nested.includes('Wrapper.more returns the root type Mutation; operations are only reachable from the root'), nested.join('\n'));
  });

  it('refuses a root type as a union member or an interface implementer', async () => {
    const found = await problems(`enum Role { MEMBER }
      interface Node { a: Int }
      type Query implements Node { a: Int @allow(roles: [MEMBER]) }
      type Mutation { m: Int @effect(kind: WRITE) @allow(roles: [MEMBER]) }
      union Either = Mutation | NotFound`);
    assert.ok(found.includes('Either has the root type Mutation as a member; operations are only reachable from the root'), found.join('\n'));
    assert.ok(found.includes('Query implements Node; a root type may not implement an interface'), found.join('\n'));
  });

  it('runs a resolver only when its field sits directly under the root of its own kind', async () => {
    const sdl = `enum Role { MEMBER }
      type Query { ping: String @allow(roles: [MEMBER]) }
      type Mutation { wipe: Boolean @effect(kind: DESTRUCTIVE) @allow(roles: [MEMBER]) }`;
    const calls: string[] = [];
    const { sql, transactions } = fakeSql();
    const logger = memoryLogger();
    const runner = await createCommandRunner({
      typeDefs: [framework, sdl],
      handlers: { ping: () => (calls.push('ping'), 'p'), wipe: () => (calls.push('wipe'), true) },
      sql,
      serviceName: 'svc',
      logger,
    });
    const wipe = runner.schema.getMutationType()!.getFields()['wipe']!;
    const ping = runner.schema.getQueryType()!.getFields()['ping']!;
    // Called directly, as graphql-js would if a schema ever let the field be reached another way.
    const info = (operation: 'query' | 'mutation', parent: 'Query' | 'Mutation', nested: boolean) => ({
      operation: { operation },
      parentType: runner.schema.getType(parent),
      path: nested ? { prev: { prev: undefined, key: 'outer' }, key: 'f' } : { prev: undefined, key: 'f' },
    });
    const context = runner.contextFor(caller);
    const misplaced = [
      [wipe, info('query', 'Mutation', false)],
      [wipe, info('mutation', 'Query', false)],
      [wipe, info('mutation', 'Mutation', true)],
      [ping, info('mutation', 'Query', false)],
      [ping, info('query', 'Query', true)],
    ] as const;
    for (const [field, i] of misplaced) {
      await assert.rejects(Promise.resolve().then(() => field.resolve!(undefined, {}, context, i as never)), (e: Error) => e.message === 'Unexpected error.');
    }
    assert.deepEqual(calls, []);
    assert.equal(transactions.length, 0);
    assert.ok(logger.entries.some((e) => /outside its root/.test(e.message)));
    assert.equal(await wipe.resolve!(undefined, {}, context, info('mutation', 'Mutation', false) as never), true);
    assert.deepEqual(calls, ['wipe']);
  });

  it('attaches resolvers to root fields only', async () => {
    const runner = await start(`enum Role { STAFF }
      type Item @spec(path: "entities.item") { id: ID! title: String! }
      type Query { a: [Item!]! @allow(roles: [STAFF]) }
      type Mutation { m: Item @effect(kind: WRITE) @allow(roles: [STAFF]) }`);
    const roots = new Set<unknown>([runner.schema.getQueryType(), runner.schema.getMutationType()]);
    for (const type of Object.values(runner.schema.getTypeMap())) {
      if (!('getFields' in type) || roots.has(type) || type.name.startsWith('__')) continue;
      for (const f of Object.values((type as { getFields(): Record<string, { resolve?: unknown }> }).getFields())) {
        assert.equal(f.resolve, undefined, `${type.name} has a resolver`);
      }
    }
  });
});

describe('idempotency keys', () => {
  const sdl = `enum Role { STAFF }
    type Query { count(after: Int): Int @allow(roles: [STAFF]) }
    type Mutation {
      add(n: Int!): Int @effect(kind: WRITE) @allow(roles: [STAFF])
      remove(n: Int!): Int @effect(kind: DESTRUCTIVE) @allow(roles: [STAFF])
      set(n: Int!): Int @effect(kind: WRITE, idempotent: true) @allow(roles: [STAFF])
    }
    extend type Mutation { more(n: Int!): Int @effect(kind: WRITE) @allow(roles: [STAFF]) }`;
  const caller = { userId: newWireId(), tenantId: newWireId(), roles: ['STAFF'], scopes: ['svc:read', 'svc:write'] };
  const keyHandlers = { count: () => 1, add: () => 1, remove: () => 1, more: () => 1, set: () => 1 };

  it('gives every mutation not declared idempotent an optional String key, and nothing else one', async () => {
    const runner = await createCommandRunner({ typeDefs: [framework, sdl], handlers: keyHandlers, sql: fakeSql().sql, serviceName: 'svc', logger: memoryLogger() });
    const argsOf = (root: 'Query' | 'Mutation', name: string) =>
      (runner.schema.getType(root) as unknown as { getFields(): Record<string, { args: { name: string; type: unknown }[] }> }).getFields()[name]!.args.map((a) => `${a.name}: ${String(a.type)}`);
    assert.deepEqual(argsOf('Mutation', 'add'), ['n: Int!', 'idempotencyKey: String']);
    assert.deepEqual(argsOf('Mutation', 'remove'), ['n: Int!', 'idempotencyKey: String']);
    assert.deepEqual(argsOf('Mutation', 'more'), ['n: Int!', 'idempotencyKey: String'], 'a mutation added by an extension too');
    assert.deepEqual(argsOf('Mutation', 'set'), ['n: Int!']);
    assert.deepEqual(argsOf('Query', 'count'), ['after: Int']);
    const add = runner.operations.find((op) => op.name === 'add')!;
    assert.equal(flat(add.responseDocument), flat('mutation add($n: Int!, $idempotencyKey: String) { add(n: $n, idempotencyKey: $idempotencyKey) }'));
  });

  it('refuses a key on a query or an idempotent mutation as bad input, before anything runs', async () => {
    const { sql, transactions } = fakeSql();
    const calls: string[] = [];
    const runner = await createCommandRunner({
      typeDefs: [framework, sdl],
      handlers: { count: () => (calls.push('count'), 1), add: () => 1, remove: () => 1, more: () => 1, set: () => (calls.push('set'), 1) },
      sql,
      serviceName: 'svc',
      logger: memoryLogger(),
    });
    for (const document of ['{ count(idempotencyKey: "k") }', 'mutation { set(n: 1, idempotencyKey: "k") }']) {
      const result = await runner.execute({ document, caller });
      assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT', document);
    }
    assert.deepEqual(calls, []);
    assert.equal(transactions.length, 0);
  });

  it('refuses an empty key, one over 255 characters or one holding a NUL as bad input, before any transaction opens', async () => {
    const { sql, transactions } = fakeSql();
    const runner = await createCommandRunner({
      typeDefs: [framework, sdl],
      handlers: { count: () => 1, add: () => 1, remove: () => 1, more: () => 1, set: () => 1 },
      sql,
      serviceName: 'svc',
      logger: memoryLogger(),
    });
    for (const [key, message] of [
      ['', 'idempotencyKey must be 1 to 255 characters.'],
      ['k'.repeat(256), 'idempotencyKey must be 1 to 255 characters.'],
      ['a\u0000b', 'idempotencyKey must not contain a NUL character.'],
    ]) {
      const result = await runner.execute({ document: 'mutation ($k: String) { add(n: 1, idempotencyKey: $k) }', variables: { k: key }, caller });
      assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
      assert.equal(result.errors?.[0]?.message, message);
    }
    assert.equal(transactions.length, 0);
  });

  it('refuses to start without a usable key table, unless no mutation takes a key', async () => {
    const { sql } = fakeSql({ keyTableReady: false });
    const handlers = { count: () => 1, add: () => 1, remove: () => 1, more: () => 1, set: () => 1 };
    await assert.rejects(
      createCommandRunner({ typeDefs: [framework, sdl], handlers, sql, serviceName: 'svc', logger: memoryLogger() }),
      (error: unknown) => error instanceof ServiceDefinitionError && /idempotency_key table/.test(error.problems[0]!),
    );
    await createCommandRunner({
      typeDefs: [framework, 'enum Role { STAFF } type Query { a: Int @allow(roles: [STAFF]) } type Mutation { set(n: Int!): Int @effect(kind: WRITE, idempotent: true) @allow(roles: [STAFF]) }'],
      handlers: { a: () => 1, set: () => 1 },
      sql,
      serviceName: 'svc',
      logger: memoryLogger(),
    });
  });
});

describe('text arguments', () => {
  it('refuses a NUL anywhere in text as bad input, naming where, before the handler runs', async () => {
    const sdl = `enum Role { STAFF }
      input Tag { name: String! labels: [String!] }
      type Query { echo(text: String, tags: [Tag!], after: Cursor): Int @allow(roles: [STAFF]) }`;
    const calls: unknown[] = [];
    const { sql, transactions } = fakeSql();
    const runner = await createCommandRunner({ typeDefs: [framework, sdl], handlers: { echo: ({ args }) => (calls.push(args), 1) }, sql, serviceName: 'svc', logger: memoryLogger() });
    const caller = { userId: newWireId(), tenantId: newWireId(), roles: ['STAFF'], scopes: ['svc:read'] };
    const document = 'query ($text: String, $tags: [Tag!], $after: Cursor) { echo(text: $text, tags: $tags, after: $after) }';
    const cases: [Record<string, unknown>, string][] = [
      [{ text: 'a\u0000b' }, 'text must not contain a NUL character.'],
      [{ tags: [{ name: 'ok' }, { name: '\u0000' }] }, 'tags[1].name must not contain a NUL character.'],
      [{ tags: [{ name: 'ok', labels: ['x', 'y\u0000'] }] }, 'tags[0].labels[1] must not contain a NUL character.'],
      [{ after: 'c\u0000' }, 'after must not contain a NUL character.'],
    ];
    for (const [variables, message] of cases) {
      const result = await runner.execute({ document, variables, caller });
      assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT', message);
      assert.equal(result.errors?.[0]?.message, message);
    }
    const literal = await runner.execute({ document: '{ echo(text: "a\\u0000b") }', caller });
    assert.equal(literal.errors?.[0]?.message, 'text must not contain a NUL character.');
    assert.deepEqual(calls, []);
    assert.equal(transactions.length, 0);
    const fine = await runner.execute({ document, variables: { text: 'fine', tags: [{ name: 'n', labels: ['l'] }] }, caller });
    assert.equal(fine.data?.['echo'], 1);
  });
});

describe('links', () => {
  it('refuses a link to an entity whose id may be null', async () => {
    const found = await problems(`enum Role { STAFF }
      type A @spec(path: "entities.a") { id: ID! b: B! }
      type B @spec(path: "entities.b") { id: ID name: String! }
      type Query { a: A @allow(roles: [STAFF]) }`);
    assert.ok(found.some((p) => /a link to B, which has no id: ID! field at a\.b/.test(p)), found.join('\n'));
  });
});
