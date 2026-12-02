import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'graphql';
import { createCommandRunner, declaredError, encodeId, responseShape, withLinksAsIds, type Caller, type Handler, type HandlerContext } from '../../src/index.ts';
import { linkProblem } from '../../src/link-selections.ts';
import { SCHEMA_FILES } from '../fixtures/notes/service.ts';
import { fakeSql, memoryLogger } from '../support/fake-sql.ts';

// Bookings link to rooms (one, one that may be null, a list, one through a
// value type, and through an interface and a union on fields that take
// arguments); rooms link to a building. A hold is an entity that declares
// errors, one of which is an entity too.
const typeDefs = [
  await readFile(SCHEMA_FILES[0]!, 'utf8'),
  `
  enum Role { STAFF }
  type Building @spec(path: "entities.building") { id: ID! name: String! }
  interface Node { id: ID! }
  union Thing = Room | Building
  type Room implements Node @spec(path: "entities.room") { id: ID! code: String! building: Building! }
  type Stay @spec(path: "value-types.stay") { room: Room! nights: Int! }
  type Booking @spec(path: "entities.booking") { id: ID! room: Room! backup: Room neighbours: [Room!]! stay: Stay related(n: Int): Node things(n: Int): [Thing!] }
  type BookingPage { items: [Booking!]! next: Cursor }
  type Query {
    booking: Booking @allow(roles: [STAFF])
    bookings: BookingPage! @allow(roles: [STAFF])
    room: Room @allow(roles: [STAFF])
  }
  type Mutation {
    holdRoom(taken: Boolean!): HoldRoomPayload! @effect(kind: WRITE, idempotent: true) @allow(roles: [STAFF])
    reserve(clash: String): Hold! @effect(kind: WRITE, idempotent: true) @allow(roles: [STAFF])
  }
  type Hold @spec(path: "entities.hold") { id: ID! room: Room errors: [ReserveError!]! }
  union ReserveError = Conflict | RoomTaken
  type Conflict implements Error @spec(path: "entities.conflict") { id: ID! message: String! room: Room! }
  type HoldRoomPayload { booking: Booking errors: [HoldRoomError!]! }
  union HoldRoomError = RoomTaken
  type RoomTaken implements Error { message: String! booking: Booking! }
  `,
];

const uuid = (n: number) => `01900000-0000-7000-8000-00000000000${n}`;
const [B1, R1, R2, R3, K1, H1, C1] = [1, 2, 3, 4, 5, 6, 7].map(uuid) as [string, string, string, string, string, string, string];
const wire = (id: string) => encodeId(id)!;

const caller: Caller = { userId: wire(uuid(8)), tenantId: wire(uuid(9)), roles: ['STAFF'], scopes: ['rooms:read', 'rooms:write'] };

/** A link as the whole linked entity, with everything it links to in turn. */
const wholeRoom = (id: string) => ({ id, code: `code of ${id}`, building: { id: B1, name: 'North' } });
/** A link as the bare ID. */
const bareRoom = (id: string) => id;

function handlersReturning(room: (id: string) => unknown): Record<string, Handler> {
  const booking = () => ({ id: K1, room: room(R1), backup: room(R2), neighbours: [room(R2), room(R3)], stay: { room: room(R3), nights: 2 } });
  return {
    booking,
    bookings: () => ({ items: [booking()], next: null }),
    room: () => ({ id: R1, code: 'A', building: room === bareRoom ? B1 : { id: B1, name: 'North' } }),
    holdRoom: ({ args }) =>
      args.taken ? { booking: null, errors: [declaredError('RoomTaken', { message: 'Taken.', booking: booking() })] } : { booking: booking() },
    reserve: ({ args }) =>
      args.clash === 'conflict'
        ? { id: H1, room: null, errors: [declaredError('Conflict', { id: C1, message: 'Clash.', room: room(R2) })] }
        : args.clash === 'taken'
          ? { id: H1, room: null, errors: [declaredError('RoomTaken', { message: 'Taken.', booking: booking() })] }
          : { id: H1, room: room(R2) },
  };
}

async function setup(handlers: Record<string, Handler> = handlersReturning(wholeRoom)) {
  const { sql, transactions } = fakeSql();
  const logger = memoryLogger();
  let calls = 0;
  const counted = Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, (context: HandlerContext) => (calls++, handler(context))] as [string, Handler]));
  const runner = await createCommandRunner({ typeDefs, handlers: counted, sql, serviceName: 'rooms', logger });
  return { runner, transactions, logger, calls: () => calls };
}

const json = (value: unknown) => JSON.parse(JSON.stringify(value));

const BOOKING_LINKS = '{ id room { id } backup { id } neighbours { id } stay { nights room { id } } }';
const bookingAsIds = { id: wire(K1), room: { id: wire(R1) }, backup: { id: wire(R2) }, neighbours: [{ id: wire(R2) }, { id: wire(R3) }], stay: { nights: 2, room: { id: wire(R3) } } };

describe('what a handler may return for a link', () => {
  for (const [form, room] of [['the whole linked entity', wholeRoom], ['an object carrying only the id', (id: string) => ({ id })], ['the bare ID', bareRoom]] as const) {
    it(`gives the caller the ID when the handler returns ${form}: one link, a list of them, one through a value type`, async () => {
      const { runner } = await setup(handlersReturning(room));
      const result = await runner.execute({ document: `{ booking ${BOOKING_LINKS} }`, caller });
      assert.deepEqual(json(result), { data: { booking: bookingAsIds } });
    });

    it(`does the same inside a page, a payload and a declared error when the handler returns ${form}`, async () => {
      const { runner } = await setup(handlersReturning(room));
      const page = await runner.execute({ document: `{ bookings { items ${BOOKING_LINKS} } }`, caller });
      assert.deepEqual(json(page), { data: { bookings: { items: [bookingAsIds] } } });
      const payload = await runner.execute({ document: `mutation { holdRoom(taken: false) { booking ${BOOKING_LINKS} errors { __typename } } }`, caller });
      assert.deepEqual(json(payload), { data: { holdRoom: { booking: bookingAsIds, errors: [] } } });
      const refused = await runner.execute({
        document: `mutation { holdRoom(taken: true) { booking { id } errors { __typename ... on RoomTaken { message booking ${BOOKING_LINKS} } } } }`,
        caller,
      });
      assert.deepEqual(json(refused), {
        data: { holdRoom: { booking: null, errors: [{ __typename: 'RoomTaken', message: 'Taken.', booking: bookingAsIds }] } },
      });
    });

    it(`gives a declared error that is an entity in full, though the result declaring it is an entity too, when the handler returns ${form}`, async () => {
      const { runner } = await setup(handlersReturning(room));
      const document = 'mutation($clash: String) { reserve(clash: $clash) { id room { id } errors { __typename ... on Conflict { id message room { id } } ... on RoomTaken { message booking { id room { id } } } } } }';
      const hold = { id: wire(H1), room: null };
      assert.deepEqual(json(await runner.execute({ document, caller })), { data: { reserve: { id: wire(H1), room: { id: wire(R2) }, errors: [] } } });
      assert.deepEqual(json(await runner.execute({ document, variables: { clash: 'conflict' }, caller })), {
        data: { reserve: { ...hold, errors: [{ __typename: 'Conflict', id: wire(C1), message: 'Clash.', room: { id: wire(R2) } }] } },
      });
      assert.deepEqual(json(await runner.execute({ document, variables: { clash: 'taken' }, caller })), {
        data: { reserve: { ...hold, errors: [{ __typename: 'RoomTaken', message: 'Taken.', booking: { id: wire(K1), room: { id: wire(R1) } } }] } },
      });
    });
  }

  it('gives null for a nullable link the handler returned as null or left out', async () => {
    for (const backup of [null, undefined]) {
      const { runner } = await setup({ ...handlersReturning(bareRoom), booking: () => ({ id: K1, room: R1, backup, neighbours: [] }) });
      const result = await runner.execute({ document: '{ booking { backup { id } } }', caller });
      assert.deepEqual(json(result), { data: { booking: { backup: null } } });
    }
  });

  it('gives an entity the operation itself returns in full, and that entity’s own links as IDs', async () => {
    const { runner } = await setup(handlersReturning(bareRoom));
    const result = await runner.execute({ document: '{ room { id code building { id __typename } } }', caller });
    assert.deepEqual(json(result), { data: { room: { id: wire(R1), code: 'A', building: { id: wire(B1), __typename: 'Building' } } } });
  });

  it('sends nothing else the handler returned for a linked entity', async () => {
    const { runner } = await setup(handlersReturning((id) => ({ ...wholeRoom(id), code: 'SECRET-CODE', extra: 'SECRET-EXTRA' })));
    for (const op of runner.operations) {
      for (const clash of ['conflict', 'taken']) {
        const result = await runner.execute({ document: op.responseDocument, variables: { taken: true, clash }, caller });
        assert.equal(result.errors, undefined);
        assert.doesNotMatch(JSON.stringify(result), /SECRET|North/, op.name);
      }
    }
  });

  for (const [what, bad] of [
    ['a number', 7],
    ['a string that is no UUID', 'room-1'],
    ['an ID already in wire form', wire(R1)],
    ['an object with no id', { code: 'A' }],
    ['an object whose id is no UUID', { id: 7 }],
    ['a list', [R1]],
    ['true', true],
  ] as const) {
    it(`treats ${what} for a link as a handler fault: an internal error, with the details only in the log`, async () => {
      for (const field of ['room', 'neighbours'] as const) {
        const booking = { id: K1, room: R1, backup: null, neighbours: [R2], stay: null, ...(field === 'room' ? { room: bad } : { neighbours: [R2, bad] }) };
        const { runner, logger, transactions } = await setup({ ...handlersReturning(bareRoom), booking: () => booking });
        const result = await runner.execute({ document: '{ booking { id } }', caller });
        assert.deepEqual(json(result), {
          data: { booking: null },
          errors: [{ message: 'Unexpected error.', locations: [{ line: 1, column: 3 }], path: ['booking'], extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
        });
        assert.equal(transactions[0]?.outcome, 'rolled back');
        const logged = logger.entries.find((e) => e.message === 'booking failed');
        assert.match(JSON.stringify(logged?.details), field === 'room' ? /booking\.room: expected the linked Room/ : /booking\.neighbours\[1\]: expected the linked Room/);
      }
    });
  }

  it('treats a missing link the schema says is never null as a handler fault', async () => {
    const { runner } = await setup({ ...handlersReturning(bareRoom), booking: () => ({ id: K1, neighbours: [], room: null }) });
    const result = await runner.execute({ document: '{ booking { id } }', caller });
    assert.equal(result.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR');
  });
});

describe('the other surfaces’ results', () => {
  // What `execute` returned for each generated response document, with
  // `withLinksAsIds` applied, before a handler could return a bare ID.
  // Captured by running this test on the commit before; the IDs are fixed.
  const [b1, r1, r2, r3, k1, h1, c1] = [1, 2, 3, 4, 5, 6, 7].map((n) => `01j0000000e00800000000000${n}`);
  const rawBooking = `{"id":"${k1}","room":{"id":"${r1}"},"backup":{"id":"${r2}"},"neighbours":[{"id":"${r2}"},{"id":"${r3}"}],"stay":{"room":{"id":"${r3}"},"nights":2}}`;
  const plainBooking = `{"id":"${k1}","room":"${r1}","backup":"${r2}","neighbours":["${r2}","${r3}"],"stay":{"room":"${r3}","nights":2}}`;
  const BEFORE: Record<string, string> = {
    booking: `{"data":{"booking":${rawBooking}}}\n${plainBooking}`,
    bookings: `{"data":{"bookings":{"items":[${rawBooking}],"next":null}}}\n{"items":[${plainBooking}],"next":null}`,
    room: `{"data":{"room":{"id":"${r1}","code":"A","building":{"id":"${b1}"}}}}\n{"id":"${r1}","code":"A","building":"${b1}"}`,
    holdRoom: `{"data":{"holdRoom":{"booking":${rawBooking},"errors":[]}}}\n{"booking":${plainBooking},"errors":[]}`,
    'holdRoom refused':
      `{"data":{"holdRoom":{"booking":null,"errors":[{"__typename":"RoomTaken","message":"Taken.","booking":${rawBooking}}]}}}\n` +
      `{"booking":null,"errors":[{"__typename":"RoomTaken","message":"Taken.","booking":${plainBooking}}]}`,
    reserve: `{"data":{"reserve":{"id":"${h1}","room":{"id":"${r2}"},"errors":[]}}}\n{"id":"${h1}","room":"${r2}","errors":[]}`,
    'reserve conflict':
      `{"data":{"reserve":{"id":"${h1}","room":null,"errors":[{"__typename":"Conflict","id":"${c1}","message":"Clash.","room":{"id":"${r2}"}}]}}}\n` +
      `{"id":"${h1}","room":null,"errors":[{"__typename":"Conflict","id":"${c1}","message":"Clash.","room":"${r2}"}]}`,
    // The one entry that is not what it was: the booking held by a declared error of an entity result used to be
    // sent as its ID (`"booking":"${k1}"`), though the generated document selects it in full.
    'reserve taken':
      `{"data":{"reserve":{"id":"${h1}","room":null,"errors":[{"__typename":"RoomTaken","message":"Taken.","booking":${rawBooking}}]}}}\n` +
      `{"id":"${h1}","room":null,"errors":[{"__typename":"RoomTaken","message":"Taken.","booking":${plainBooking}}]}`,
  };
  const CASES: Record<string, [label: string, variables: Record<string, unknown>][]> = {
    holdRoom: [['', { taken: false }], [' refused', { taken: true }]],
    reserve: [['', {}], [' conflict', { clash: 'conflict' }], [' taken', { clash: 'taken' }]],
  };

  for (const [form, room] of [['whole linked entities', wholeRoom], ['bare IDs', bareRoom]] as const) {
    it(`are byte for byte what they were, for handlers returning ${form}`, async () => {
      const { runner } = await setup(handlersReturning(room));
      const seen: Record<string, string> = {};
      for (const op of runner.operations) {
        for (const [label, variables] of CASES[op.name] ?? [['', {}]]) {
          const result = await runner.execute({ document: op.responseDocument, variables, caller });
          const raw = JSON.stringify(result);
          const plain = JSON.stringify(withLinksAsIds(responseShape(runner.schema, op.responseDocument), result.data?.[op.name]));
          seen[`${op.name}${label}`] = `${raw}\n${plain}`;
        }
      }
      assert.deepEqual(seen, BEFORE);
    });
  }
});

describe('a document that reads past a link', () => {
  const REFUSED: [what: string, document: string, names: RegExp][] = [
    ['another field of a linked entity', '{ booking { room { id code } } }', /Booking\.room.*\bcode\b/],
    ['only another field', '{ booking { room { code } } }', /Booking\.room.*\bcode\b/],
    ['another field under an alias', '{ booking { r: room { c: code } } }', /Booking\.room.*\bcode\b/],
    ['an aliased id beside another field', '{ booking { room { ident: id code } } }', /Booking\.room.*\bcode\b/],
    ['a field of a link two deep', '{ booking { room { building { name } } } }', /Booking\.room.*\bbuilding\b/],
    ['the id of a link two deep', '{ booking { room { id building { id } } } }', /Booking\.room.*\bbuilding\b/],
    ['another field through an inline fragment', '{ booking { room { ... on Room { code } } } }', /Booking\.room.*\bcode\b/],
    ['another field through an inline fragment with no type', '{ booking { room { ... { id ... { code } } } } }', /Booking\.room.*\bcode\b/],
    ['another field through a named fragment', '{ booking { room { ...R } } } fragment R on Room { id code }', /Booking\.room.*\bcode\b/],
    ['another field through nested named fragments', '{ booking { ...B } } fragment B on Booking { room { ...R } } fragment R on Room { ...S } fragment S on Room { code }', /Booking\.room.*\bcode\b/],
    ['another field of a link in a list', '{ booking { neighbours { id code } } }', /Booking\.neighbours.*\bcode\b/],
    ['another field of a nullable link', '{ booking { backup { code } } }', /Booking\.backup.*\bcode\b/],
    ['another field of a link held by a value type', '{ booking { stay { room { code } } } }', /Stay\.room.*\bcode\b/],
    ['a skipped field', '{ booking { room { id code @skip(if: true) } } }', /Booking\.room.*\bcode\b/],
    ['a link of the entity an operation returns', '{ room { code building { name } } }', /Room\.building.*\bname\b/],
    ['a link inside a page', '{ bookings { items { room { code } } } }', /Booking\.room.*\bcode\b/],
    ['a link inside a payload', 'mutation { holdRoom(taken: false) { booking { room { code } } } }', /Booking\.room.*\bcode\b/],
    ['a link inside a declared error', 'mutation { holdRoom(taken: true) { errors { ... on RoomTaken { booking { room { code } } } } } }', /Booking\.room.*\bcode\b/],
    ['a link of an entity that declares errors', 'mutation { reserve { room { code } } }', /Hold\.room.*\bcode\b/],
    ['a link of a declared error that is an entity', 'mutation { reserve { errors { ... on Conflict { message room { code } } } } }', /Conflict\.room.*\bcode\b/],
    ['a link inside a declared error of an entity', 'mutation { reserve { errors { ... on RoomTaken { booking { room { code } } } } } }', /Booking\.room.*\bcode\b/],
    ['a link held as an interface, through a fragment on the entity', '{ booking { related(n: 1) { ... on Room { code } } } }', /Booking\.related.*\bcode\b/],
    ['a link held as an interface, through nested fragments', '{ booking { related(n: 1) { id ... on Node { ...R } } } } fragment R on Room { building { id } }', /Booking\.related.*\bbuilding\b/],
    ['a link held as a union', '{ booking { things(n: 1) { ... on Room { code } } } }', /Booking\.things.*\bcode\b/],
    ['a link held as a union, by another member', '{ booking { things(n: 1) { ... on Room { id } ... on Building { name } } } }', /Booking\.things.*\bname\b/],
  ];

  for (const [what, document, names] of REFUSED) {
    it(`is refused as bad input, naming the field, before anything runs: ${what}`, async () => {
      const { runner, transactions, calls } = await setup();
      const result = await runner.execute({ document, caller });
      assert.equal(result.data, undefined);
      assert.equal(result.errors?.length, 1);
      assert.equal(result.errors[0]!.extensions['code'], 'BAD_USER_INPUT');
      assert.match(result.errors[0]!.message, names);
      assert.equal(calls(), 0, 'no handler ran');
      assert.equal(transactions.length, 0, 'no transaction opened');
      // The same rule, for a surface to refuse the document when it is registered.
      assert.deepEqual(runner.documentProblems(document), [result.errors[0]!.message]);
      assert.deepEqual(runner.documentProblems(parse(document)), [result.errors[0]!.message]);
    });
  }

  it('says which link and which field', async () => {
    const { runner } = await setup();
    assert.deepEqual(runner.documentProblems('{ booking { r: room { id c: code } } }'), [
      "A link gives only the linked entity's ID, so Booking.room may select only id; this document selects code.",
    ]);
  });

  it('runs a document that selects only id, or __typename, on each link, however it is written', async () => {
    const { runner } = await setup();
    for (const document of [
      `{ booking ${BOOKING_LINKS} }`,
      '{ booking { room { ident: id __typename } } }',
      '{ booking { room { ... on Room { id } ...R } } } fragment R on Room { __typename ... { id } }',
      '{ booking { room { id id } neighbours { __typename } } }',
      '{ room { id code building { id } } }',
      '{ bookings { next items { id room { id } } } }',
      'mutation { holdRoom(taken: true) { booking { id room { id } } errors { __typename ... on RoomTaken { message booking { id stay { nights room { id } } } } } } }',
      'mutation { reserve(clash: "conflict") { id room { id } errors { __typename ... on Error { message } ... on Conflict { id message room { id } } } } }',
      'mutation { reserve(clash: "taken") { errors { ... on RoomTaken { booking { id stay { nights } room { id } } } } } }',
      '{ booking { related(n: 1) { id __typename ... on Room { id } } things(n: 1) { __typename ... on Room { id } ... on Building { id } } } }',
    ]) {
      assert.deepEqual(runner.documentProblems(document), [], document);
      assert.equal((await runner.execute({ document, caller })).errors, undefined, document);
    }
  });

  it('passes every generated response document', async () => {
    const { runner } = await setup();
    for (const op of runner.operations) assert.deepEqual(runner.documentProblems(op.responseDocument), [], op.name);
  });

  it('works each fragment out once, so fragments that each spread the next one twice cost little', async () => {
    const { runner } = await setup();
    const depth = 60;
    const fragments = Array.from({ length: depth }, (_, i) => `fragment F${i} on Room { ...F${i + 1} ...F${i + 1} }`).join(' ');
    const document = parse(`{ booking { room { ...F0 } } } ${fragments} fragment F${depth} on Room { code }`);
    const started = performance.now();
    assert.match(linkProblem(runner.schema, document) ?? '', /Booking\.room.*\bcode\b/);
    assert.ok(performance.now() - started < 1000);
  });
});
