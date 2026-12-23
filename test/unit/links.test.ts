import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCommandRunner, type Caller, type ExecuteResult, type Handler, type HandlerContext } from '../../src/index.ts';
import { encodeId } from '../../src/ids.ts';
import { definitionOf } from '../support/definitions.ts';
import { fakeSql, memoryLog } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

// Bookings link to rooms (one, one that may be null, a list, one through a value type); rooms link to a building.
// A hold is an entity that declares errors, one of which is an entity too.
const DEFINITION = definitionOf(
  `
  type Building @spec(path: "entities.building") { id: ID! name: String! }
  type Room @spec(path: "entities.room") { id: ID! code: String! building: Building! }
  type Stay @spec(path: "value-types.stay") { room: Room! nights: Int! }
  type Booking @spec(path: "entities.booking") { id: ID! room: Room! backup: Room neighbours: [Room!]! stay: Stay }
  type BookingPage { items: [Booking!]! next: Cursor }
  type Query {
    booking: Booking @allow(roles: [MEMBER])
    bookings: BookingPage! @allow(roles: [MEMBER])
    room: Room @allow(roles: [MEMBER])
    building: Building @allow(roles: [MEMBER])
  }
  type Mutation {
    holdRoom(taken: Boolean!): HoldRoomPayload! @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER])
    reserve(clash: String): Hold! @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER])
  }
  type Hold @spec(path: "entities.hold") { id: ID! room: Room errors: [ReserveError!]! }
  union ReserveError = Conflict | RoomTaken
  type Conflict implements Error @spec(path: "entities.conflict") { id: ID! message: String! room: Room! }
  type HoldRoomPayload { booking: Booking errors: [HoldRoomError!]! }
  union HoldRoomError = RoomTaken
  type RoomTaken implements Error { message: String! booking: Booking! }
  `,
  { building: ['name'], room: ['code', 'building'], booking: ['room', 'backup', 'neighbours', 'stay'], hold: ['room', 'errors'], conflict: ['message', 'room'] },
);

const uuid = (n: number) => `01900000-0000-7000-8000-00000000000${n}`;
const [B1, R1, R2, R3, K1, H1, C1] = [1, 2, 3, 4, 5, 6, 7].map(uuid) as [string, string, string, string, string, string, string];
const wire = (id: string) => encodeId(id)!;

const caller: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['test-service:read', 'test-service:write'] };
const nobody: Caller = { ...caller, roles: [], scopes: [] };

/** A link as the whole linked entity, with everything it links to in turn. */
const wholeRoom = (id: string) => ({ id, code: `code of ${id}`, building: { id: B1, name: 'North' } });
const idOnlyRoom = (id: string) => ({ id });
const bareRoom = (id: string) => id;
const upperRoom = (id: string) => id.toUpperCase();

function handlersReturning(room: (id: string) => unknown): Record<string, Handler> {
  const booking = () => ({ id: K1, room: room(R1), backup: room(R2), neighbours: [room(R2), room(R3)], stay: { room: room(R3), nights: 2 } });
  return {
    booking,
    bookings: () => ({ items: [booking()], next: null }),
    room: () => ({ id: R1, code: 'A', building: room === bareRoom ? B1 : { id: B1, name: 'North' } }),
    building: () => ({ id: B1, name: 'South' }),
    holdRoom: ({ args }) => (args['taken'] ? { booking: null, errors: [{ __typename: 'RoomTaken', message: 'Taken.', booking: booking() }] } : { booking: booking() }),
    reserve: ({ args }) =>
      args['clash'] === 'conflict'
        ? { id: H1, room: null, errors: [{ __typename: 'Conflict', id: C1, message: 'Clash.', room: room(R2) }] }
        : args['clash'] === 'taken'
          ? { id: H1, room: null, errors: [{ __typename: 'RoomTaken', message: 'Taken.', booking: booking() }] }
          : { id: H1, room: room(R2) },
  };
}

async function setup(handlers: Record<string, Handler> = handlersReturning(wholeRoom)) {
  const { sql, transactions } = fakeSql();
  const log = memoryLog();
  let calls = 0;
  const counted = Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, ((context: HandlerContext) => (calls++, handler(context))) as Handler]));
  const runner = await createCommandRunner({ ...DEFINITION, handlers: counted, sql, logFailure: log.logFailure });
  return { runner, transactions, records: log.records, calls: () => calls };
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const resultOf = (r: ExecuteResult) => ('result' in r ? plain(r.result) : undefined);

const BOOKING_LINKS = '{ id room { id } backup { id } neighbours { id } stay { nights room { id } } }';
/** The booking the handlers return, as `result` has it: every link a bare ID. */
const bookingResult = { id: wire(K1), room: wire(R1), backup: wire(R2), neighbours: [wire(R2), wire(R3)], stay: { room: wire(R3), nights: 2 } };
/** The same, as a document selecting only ids on its links gets it. */
const bookingResponse = { id: wire(K1), room: { id: wire(R1) }, backup: { id: wire(R2) }, neighbours: [{ id: wire(R2) }, { id: wire(R3) }], stay: { nights: 2, room: { id: wire(R3) } } };

const FORMS = [
  ['the whole linked entity', wholeRoom],
  ['an object carrying only the id', idOnlyRoom],
  ['the bare UUID', bareRoom],
  ['the UUID in upper case', upperRoom],
] as const;

describe('what a handler may return for a link', () => {
  for (const [form, room] of FORMS) {
    it(`gives the ID as a bare ID in result and as { id } in response when the handler returns ${form}: one link, a list of them, one through a value type`, async () => {
      const { runner } = await setup(handlersReturning(room));
      const result = await runner.execute({ document: `{ booking ${BOOKING_LINKS} }`, caller });
      assert.equal(result.outcome, 'ok');
      assert.deepEqual(resultOf(result), bookingResult);
      assert.deepEqual(plain(result.response), { data: { booking: bookingResponse } });
    });

    it(`does the same inside a page, a payload and a declared error when the handler returns ${form}`, async () => {
      const { runner } = await setup(handlersReturning(room));
      const page = await runner.execute({ document: `{ bookings { items ${BOOKING_LINKS} } }`, caller });
      assert.deepEqual(plain(page.response), { data: { bookings: { items: [bookingResponse] } } });
      assert.deepEqual(resultOf(page), { items: [bookingResult], next: null });
      const payload = await runner.execute({ document: `mutation { holdRoom(taken: false) { booking ${BOOKING_LINKS} errors { __typename } } }`, caller });
      assert.equal(payload.outcome, 'ok');
      assert.deepEqual(plain(payload.response), { data: { holdRoom: { booking: bookingResponse, errors: [] } } });
      assert.deepEqual(resultOf(payload), { booking: bookingResult, errors: [] });
      const refused = await runner.execute({
        document: `mutation { holdRoom(taken: true) { booking { id } errors { __typename ... on RoomTaken { message booking ${BOOKING_LINKS} } } } }`,
        caller,
      });
      assert.equal(refused.outcome, 'declaredError');
      assert.deepEqual(plain(refused.response), {
        data: { holdRoom: { booking: null, errors: [{ __typename: 'RoomTaken', message: 'Taken.', booking: bookingResponse }] } },
      });
      const expected = { booking: null, errors: [{ __typename: 'RoomTaken', message: 'Taken.', booking: bookingResult }] };
      assert.deepEqual(resultOf(refused), expected);
      assert.deepEqual('errors' in refused && plain(refused.errors), expected.errors);
    });

    it(`gives a declared error that is an entity in full, though the result declaring it is an entity too, when the handler returns ${form}`, async () => {
      const { runner } = await setup(handlersReturning(room));
      const document =
        'mutation($clash: String) { reserve(clash: $clash) { id room { id } errors { __typename ... on Conflict { id message room { id } } ... on RoomTaken { message booking { id room { id } } } } } }';
      const hold = { id: wire(H1), room: null };
      const fine = await runner.execute({ document, caller });
      assert.equal(fine.outcome, 'ok');
      assert.deepEqual(plain(fine.response), { data: { reserve: { id: wire(H1), room: { id: wire(R2) }, errors: [] } } });
      assert.deepEqual(resultOf(fine), { id: wire(H1), room: wire(R2), errors: [] });
      const conflict = await runner.execute({ document, variables: { clash: 'conflict' }, caller });
      assert.equal(conflict.outcome, 'declaredError');
      assert.deepEqual(plain(conflict.response), {
        data: { reserve: { ...hold, errors: [{ __typename: 'Conflict', id: wire(C1), message: 'Clash.', room: { id: wire(R2) } }] } },
      });
      assert.deepEqual(resultOf(conflict), { ...hold, errors: [{ __typename: 'Conflict', id: wire(C1), message: 'Clash.', room: wire(R2) }] });
      const taken = await runner.execute({ document, variables: { clash: 'taken' }, caller });
      assert.deepEqual(plain(taken.response), {
        data: { reserve: { ...hold, errors: [{ __typename: 'RoomTaken', message: 'Taken.', booking: { id: wire(K1), room: { id: wire(R1) } } }] } },
      });
      assert.deepEqual(resultOf(taken), { ...hold, errors: [{ __typename: 'RoomTaken', message: 'Taken.', booking: bookingResult }] });
    });
  }

  it('gives null for a nullable link the handler returned as null or left out', async () => {
    for (const backup of [null, undefined]) {
      const { runner } = await setup({ ...handlersReturning(bareRoom), booking: () => ({ id: K1, room: R1, backup, neighbours: [], stay: null }) });
      const result = await runner.execute({ document: '{ booking { backup { id } } }', caller });
      assert.deepEqual(plain(result.response), { data: { booking: { backup: null } } });
      assert.deepEqual(resultOf(result), { id: wire(K1), room: wire(R1), backup: null, neighbours: [], stay: null });
    }
  });

  it("gives an entity the operation itself returns in full, and that entity's own links as IDs", async () => {
    const { runner } = await setup(handlersReturning(bareRoom));
    const result = await runner.execute({ document: '{ room { id code building { id __typename } } }', caller });
    assert.deepEqual(plain(result.response), { data: { room: { id: wire(R1), code: 'A', building: { id: wire(B1), __typename: 'Building' } } } });
    assert.deepEqual(resultOf(result), { id: wire(R1), code: 'A', building: wire(B1) });
  });

  it('sends nothing else the handler returned for a linked entity, in result or response', async () => {
    const { runner } = await setup(handlersReturning((id) => ({ ...wholeRoom(id), code: 'SECRET-CODE', extra: 'SECRET-EXTRA' })));
    for (const op of runner.service.operations) {
      for (const clash of ['conflict', 'taken']) {
        const result = await runner.execute({ document: op.responseDocument, variables: { taken: true, clash }, caller });
        assert.ok(result.outcome === 'ok' || result.outcome === 'declaredError', `${op.name}: ${result.outcome}`);
        assert.doesNotMatch(JSON.stringify(result), /SECRET|North/, op.name);
      }
    }
  });

  it('drops keys the schema does not declare from the whole result, not only from links', async () => {
    const { runner } = await setup({
      ...handlersReturning(bareRoom),
      booking: () => ({ id: K1, room: R1, neighbours: [], extra: 'SECRET', stay: { room: R2, nights: 1, extra: 'SECRET' } }),
    });
    const result = await runner.execute({ document: '{ booking { id } }', caller });
    assert.doesNotMatch(JSON.stringify(result), /SECRET|extra/);
  });

  for (const [what, bad] of [
    ['a number', 7],
    ['a string that is no UUID', 'room-1'],
    ['an ID already in wire form', wire(R1)],
    ['an object with no id', { code: 'A' }],
    ['an object whose id is no UUID', { id: 7 }],
    ['a list', [R1]],
    ['true', true],
    ['an empty string', ''],
  ] as const) {
    it(`treats ${what} for a link as a handler fault: internal, with the path in the log only`, async () => {
      for (const field of ['room', 'neighbours'] as const) {
        const booking = { id: K1, room: R1, backup: null, neighbours: [R2], stay: null, ...(field === 'room' ? { room: bad } : { neighbours: [R2, bad] }) };
        const { runner, records, transactions } = await setup({ ...handlersReturning(bareRoom), booking: () => booking });
        const result = await runner.execute({ document: '{ booking { id } }', caller });
        assert.equal(result.outcome, 'internal');
        assert.deepEqual(plain(result.response), { errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
        assert.equal(transactions[0]?.outcome, 'rolled back');
        assert.equal(records[0]!.resultPath, field === 'room' ? 'booking.room' : 'booking.neighbours[1]');
      }
    });
  }

  it('treats a missing link the schema says is never null as a handler fault', async () => {
    for (const room of [null, undefined]) {
      const { runner, records } = await setup({ ...handlersReturning(bareRoom), booking: () => ({ id: K1, neighbours: [], room }) });
      const result = await runner.execute({ document: '{ booking { id } }', caller });
      assert.equal(result.outcome, 'internal');
      assert.equal(records[0]!.resultPath, 'booking.room');
    }
  });
});

describe('result and response', () => {
  it('has a result that is the same whatever the document selected, and a response that is only what it selected', async () => {
    const { runner } = await setup(handlersReturning(wholeRoom));
    const documents = ['{ booking { id } }', `{ booking ${BOOKING_LINKS} }`, '{ b: booking { stay { nights } } }', '{ booking { __typename } }'];
    const results = [];
    for (const document of documents) {
      const result = await runner.execute({ document, caller });
      assert.equal(result.outcome, 'ok');
      results.push(resultOf(result));
    }
    assert.deepEqual(results, documents.map(() => bookingResult));
    const narrow = await runner.execute({ document: '{ booking { id } }', caller });
    assert.deepEqual(plain(narrow.response), { data: { booking: { id: wire(K1) } } });
  });

  it("has a response that follows the document's aliases, and a result that does not", async () => {
    const { runner } = await setup(handlersReturning(bareRoom));
    const result = await runner.execute({ document: '{ mine: booking { key: id where: room { id } } }', caller });
    assert.deepEqual(plain(result.response), { data: { mine: { key: wire(K1), where: { id: wire(R1) } } } });
    assert.deepEqual(resultOf(result), bookingResult);
  });

  it('runs every generated response document, for each way an operation can end', async () => {
    const { runner } = await setup();
    const outcomes = new Set<string>();
    for (const op of runner.service.operations) {
      for (const variables of [{}, { taken: false }, { taken: true }, { clash: 'conflict' }, { clash: 'taken' }]) {
        if (op.name === 'holdRoom' && !('taken' in variables)) continue;
        const result = await runner.execute({ document: op.responseDocument, variables, caller });
        assert.ok(result.outcome === 'ok' || result.outcome === 'declaredError', `${op.name} ${JSON.stringify(variables)}: ${result.outcome}`);
        outcomes.add(result.outcome);
        assert.deepEqual(resultOf(result) !== undefined, true);
      }
    }
    assert.deepEqual([...outcomes].sort(), ['declaredError', 'ok']);
  });
});

describe('a document that reads past a link', () => {
  const REFUSED: [what: string, document: string][] = [
    ['another field of a linked entity', '{ booking { room { id code } } }'],
    ['only another field', '{ booking { room { code } } }'],
    ['another field under an alias', '{ booking { r: room { c: code } } }'],
    ['an aliased id beside another field', '{ booking { room { ident: id code } } }'],
    ['a field of a link two deep', '{ booking { room { building { name } } } }'],
    ['the id of a link two deep', '{ booking { room { id building { id } } } }'],
    ['another field through an inline fragment', '{ booking { room { ... on Room { code } } } }'],
    ['another field through an inline fragment with no type', '{ booking { room { ... { id ... { code } } } } }'],
    ['another field through a named fragment', '{ booking { room { ...R } } } fragment R on Room { id code }'],
    ['another field through nested named fragments', '{ booking { ...B } } fragment B on Booking { room { ...R } } fragment R on Room { ...S } fragment S on Room { code }'],
    ['another field of a link in a list', '{ booking { neighbours { id code } } }'],
    ['another field of a nullable link', '{ booking { backup { code } } }'],
    ['another field of a link held by a value type', '{ booking { stay { room { code } } } }'],
    ['a skipped field', '{ booking { room { id code @skip(if: true) } } }'],
    ['a link of the entity an operation returns', '{ room { code building { name } } }'],
    ['a link inside a page', '{ bookings { items { room { code } } } }'],
    ['a link inside a payload', 'mutation { holdRoom(taken: false) { booking { room { code } } } }'],
    ['a link inside a declared error', 'mutation { holdRoom(taken: true) { errors { ... on RoomTaken { booking { room { code } } } } } }'],
    ['a link of an entity that declares errors', 'mutation { reserve { room { code } } }'],
    ['a link of a declared error that is an entity', 'mutation { reserve { errors { ... on Conflict { message room { code } } } } }'],
    ['a link inside a declared error of an entity', 'mutation { reserve { errors { ... on RoomTaken { booking { room { code } } } } } }'],
  ];

  for (const [what, document] of REFUSED) {
    it(`is refused as bad input, before anything runs, even for a caller with no scopes: ${what}`, async () => {
      const { runner, transactions, calls } = await setup();
      for (const who of [caller, nobody]) {
        const result = await runner.execute({ document, caller: who });
        assert.equal(result.outcome, 'badInput');
        assert.equal(result.response.data, undefined);
        assert.equal(result.response.errors?.length, 1);
      }
      assert.equal(calls(), 0, 'no handler ran');
      assert.equal(transactions.length, 0, 'no transaction opened');
    });
  }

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
    ]) {
      const result = await runner.execute({ document, caller });
      assert.ok(result.outcome === 'ok' || result.outcome === 'declaredError', `${document}: ${result.outcome}`);
    }
  });

  it('reads fragments that each spread the next one twice in little time', async () => {
    const { runner } = await setup();
    const depth = 30;
    const fragments = Array.from({ length: depth }, (_, i) => `fragment F${i} on Room { ...F${i + 1} ...F${i + 1} }`).join(' ');
    const document = `{ booking { room { ...F0 } } } ${fragments} fragment F${depth} on Room { code }`;
    const started = performance.now();
    const result = await runner.execute({ document, caller });
    assert.equal(result.outcome, 'badInput');
    assert.ok(performance.now() - started < 2000);
  });
});
