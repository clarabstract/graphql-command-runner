import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OUTCOME_CODES, createCommandRunner, newId, type Caller, type ExecuteRequest, type ExecuteResult, type Handler, type Outcome } from '../../src/index.ts';
import { encodeId } from '../../src/ids.ts';
import { handlers as notesHandlers } from '../fixtures/notes/service.ts';
import { definitionOf, fixtureDefinition } from '../support/definitions.ts';
import { fakeSql, memoryLog } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

const member: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['notes:read', 'notes:write'] };
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const note = () => ({ id: newId(), body: 'b', colour: 'RED', authorId: newId() });
const wireNote = (n: ReturnType<typeof note>) => ({ id: encodeId(n.id), body: n.body, colour: n.colour, authorId: encodeId(n.authorId) });
const ADD_NOTE = 'mutation { addNote(body: "b", colour: RED) { note { id } } }';
const REMOVE = (id = newWireId()) => `mutation { removeNote(id: "${id}") { id } }`;

async function setup(overrides: Record<string, Handler> = {}) {
  const { sql, transactions } = fakeSql();
  const log = memoryLog();
  const runner = await createCommandRunner({ ...fixtureDefinition('notes'), handlers: { ...notesHandlers, ...overrides }, sql, logFailure: log.logFailure });
  return { runner, transactions, records: log.records };
}

describe('the outcome code table', () => {
  it('is exactly the framework table', () => {
    assert.deepEqual(plain(OUTCOME_CODES), {
      ok: { graphql: null, rest: 200, jsonrpc: null, connect: null, mcp: null },
      notFound: { graphql: null, rest: 404, jsonrpc: -32004, connect: 'not_found', mcp: 'isError' },
      declaredError: { graphql: null, rest: 409, jsonrpc: -32009, connect: 'failed_precondition', mcp: 'isError' },
      badInput: { graphql: 'BAD_USER_INPUT', rest: 400, jsonrpc: -32602, connect: 'invalid_argument', mcp: 'isError' },
      outdated: { graphql: 'CONFLICT', rest: 409, jsonrpc: -32009, connect: 'aborted', mcp: 'isError' },
      unauthenticated: { graphql: 'UNAUTHENTICATED', rest: 401, jsonrpc: 401, connect: 'unauthenticated', mcp: 401 },
      missingScope: { graphql: 'FORBIDDEN', rest: 403, jsonrpc: -32003, connect: 'permission_denied', mcp: 403 },
      notAllowed: { graphql: 'FORBIDDEN', rest: 403, jsonrpc: -32003, connect: 'permission_denied', mcp: 'isError' },
      internal: { graphql: 'INTERNAL_SERVER_ERROR', rest: 500, jsonrpc: -32603, connect: 'internal', mcp: 'isError' },
    });
  });

  it('is frozen all the way down', () => {
    assert.ok(Object.isFrozen(OUTCOME_CODES));
    assert.ok(Object.isFrozen(OUTCOME_CODES.notFound));
    assert.throws(() => ((OUTCOME_CODES.notFound as Record<string, unknown>)['rest'] = 200));
    assert.throws(() => ((OUTCOME_CODES as Record<string, unknown>)['teapot'] = {}));
    assert.equal(OUTCOME_CODES.notFound.rest, 404);
  });
});

describe('every response', () => {
  const admin: Caller = { ...member, roles: ['MEMBER', 'ADMIN'], scopes: ['notes:read', 'notes:admin'] };
  const cases: [Outcome, ExecuteRequest, Record<string, Handler>][] = [
    ['ok', { document: '{ notes { id } }', caller: member }, { notes: () => [note()] }],
    ['ok', { document: '{ adminReport }', caller: admin }, { adminReport: () => null }],
    ['ok', { document: '{ __typename }', caller: { ...member, roles: [], scopes: [] } }, {}],
    ['notFound', { document: `{ note(id: "${newWireId()}") { id } }`, caller: member }, { note: () => null }],
    ['notFound', { document: REMOVE(), caller: member }, { removeNote: () => ({ id: null, errors: [{ __typename: 'NotFound', message: 'gone' }] }) }],
    ['declaredError', { document: ADD_NOTE, caller: member }, { addNote: () => ({ note: null, errors: [{ __typename: 'BodyTaken', message: 'taken', note: note() }] }) }],
    ['badInput', { document: '{ notes { id }', caller: member }, {}],
    ['badInput', { document: `{ note(id: "nope") { id } }`, caller: member }, {}],
    ['badInput', { document: '{ notes { id } }', operationName: 'x', caller: member }, {}],
    ['badInput', { document: 'query ($id: ID!) { note(id: $id) { id } }', variables: {}, caller: member }, {}],
    ['missingScope', { document: '{ notes { id } }', caller: { ...member, scopes: [] } }, {}],
    ['notAllowed', { document: '{ adminReport }', caller: member }, {}],
    ['internal', { document: '{ notes { id } }', caller: member }, { notes: () => { throw new Error('secret detail: /srv/app/handler.ts line 42'); } }],
    ['internal', { document: ADD_NOTE, caller: member }, { addNote: () => ({ note: { ...note(), colour: 'GREEN' } }) }],
    ['internal', { document: '{ notes { id } }', caller: undefined as never }, {}],
  ];

  for (const [outcome, request, overrides] of cases) {
    it(`for ${outcome}: ${JSON.stringify(request.document).slice(0, 50)} has data alone, or errors alone and never empty, with the code the table gives`, async () => {
      const { runner } = await setup(overrides);
      const result = await runner.execute(request);
      assert.equal(result.outcome, outcome, 'message' in result ? result.message : undefined);
      const { response } = result;
      const code = OUTCOME_CODES[outcome].graphql;
      if (code === null) {
        assert.deepEqual(Object.keys(response), ['data']);
        assert.equal(typeof response.data, 'object');
        assert.ok(response.data !== null);
      } else {
        assert.deepEqual(Object.keys(response), ['errors']);
        assert.ok(response.errors!.length > 0);
        for (const error of response.errors!) {
          assert.equal(typeof error.message, 'string');
          assert.ok(error.message.length > 0);
          assert.deepEqual(Object.keys(error.extensions), ['code']);
          assert.equal(error.extensions.code, code);
          for (const key of Object.keys(error)) assert.ok(['message', 'locations', 'path', 'extensions'].includes(key), key);
        }
      }
      assert.deepEqual(plain(response), response, 'plain JSON, ready to send');
    });
  }

  it('says Unexpected error. for every internal outcome, whatever went wrong, and nothing else of it', async () => {
    const throwing = (error: unknown): Handler => () => {
      throw error;
    };
    const faults: Record<string, Handler>[] = [
      { notes: throwing(new Error('secret detail: /srv/app/handler.ts line 42')) },
      { notes: throwing('a string with SECRET') },
      { notes: throwing(Object.assign(new Error('duplicate key "note_body_key"'), { code: '23505' })) },
      { notes: () => ({ not: 'a list SECRET' }) },
      { notes: async () => { throw new Error('async SECRET'); } },
    ];
    for (const overrides of faults) {
      const { runner } = await setup(overrides);
      const result = await runner.execute({ document: '{ notes { id } }', caller: member });
      assert.equal(result.outcome, 'internal');
      assert.equal('message' in result && result.message, 'Unexpected error.');
      assert.deepEqual(plain(result.response), { errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
    }
  });
});

describe('ok, notFound and declaredError', () => {
  it('is ok for a result with no declared error, with the whole value as result and the selection as response', async () => {
    const n = note();
    const { runner } = await setup({ addNote: () => ({ note: n }) });
    const result = await runner.execute({ document: 'mutation { addNote(body: "b", colour: RED) { n: note { text: body } } }', caller: member });
    assert.equal(result.outcome, 'ok');
    assert.deepEqual(plain(result.outcome === 'ok' && result.result), { note: wireNote(n), errors: [] });
    assert.deepEqual(plain(result.response), { data: { addNote: { n: { text: 'b' } } } });
  });

  it('is ok for a nullable value that is not an entity, with null as the result', async () => {
    const admin: Caller = { ...member, roles: ['ADMIN'], scopes: ['notes:read', 'notes:admin'] };
    const { runner } = await setup({ adminReport: () => null, scalarValues: () => null });
    const report = await runner.execute({ document: '{ adminReport }', caller: admin });
    assert.equal(report.outcome, 'ok');
    assert.deepEqual(plain(report.response), { data: { adminReport: null } });
    assert.equal(report.outcome === 'ok' && report.result, null);
    const amounts = await runner.execute({ document: '{ scalarValues { day } }', caller: member });
    assert.equal(amounts.outcome, 'ok');
    assert.deepEqual(plain(amounts.response), { data: { scalarValues: null } });
  });

  it('is notFound for null where a nullable entity is returned, with result null, one NotFound with a message, and response with the null', async () => {
    for (const nothing of [null, undefined]) {
      const { runner, records } = await setup({ note: () => nothing });
      const result = await runner.execute({ document: `{ n: note(id: "${newWireId()}") { id } }`, caller: member });
      assert.equal(result.outcome, 'notFound');
      assert.ok(result.outcome === 'notFound');
      assert.equal(result.result, null);
      assert.equal(result.errors.length, 1);
      assert.deepEqual(Object.keys(result.errors[0]).sort(), ['__typename', 'message']);
      assert.equal(result.errors[0].__typename, 'NotFound');
      assert.equal(typeof result.errors[0].message, 'string');
      assert.ok(result.errors[0].message.length > 0);
      assert.deepEqual(plain(result.response), { data: { n: null } });
      assert.deepEqual(records, []);
    }
  });

  it('is notFound for a query handler that gives null for a nullable entity it was to write', async () => {
    const { runner } = await setup({ writeFromQuery: () => null });
    const result = await runner.execute({ document: '{ writeFromQuery(body: "x") { id } }', caller: member });
    assert.equal(result.outcome, 'notFound');
  });

  it('is declaredError when the first declared error is any other than NotFound, carrying the payload in response and the errors in order', async () => {
    const taken = { __typename: 'BodyTaken', message: 'taken', note: note() };
    const { runner } = await setup({ addNote: () => ({ note: null, errors: [taken] }) });
    const result = await runner.execute({ document: 'mutation { addNote(body: "b", colour: RED) { note { id } errors { __typename ... on BodyTaken { message } } } }', caller: member });
    assert.ok(result.outcome === 'declaredError');
    assert.deepEqual(plain(result.errors), [{ ...taken, note: wireNote(taken.note) }]);
    assert.deepEqual(plain(result.result), { note: null, errors: [{ ...taken, note: wireNote(taken.note) }] });
    assert.deepEqual(plain(result.response), { data: { addNote: { note: null, errors: [{ __typename: 'BodyTaken', message: 'taken' }] } } });
  });

  it('is notFound when the first declared error is the framework NotFound', async () => {
    const { runner } = await setup({ removeNote: () => ({ id: null, errors: [{ __typename: 'NotFound', message: 'No note has that ID.' }] }) });
    const result = await runner.execute({ document: REMOVE(), caller: member });
    assert.ok(result.outcome === 'notFound');
    assert.deepEqual(plain(result.errors), [{ __typename: 'NotFound', message: 'No note has that ID.' }]);
    assert.deepEqual(plain(result.result), { id: null, errors: [{ __typename: 'NotFound', message: 'No note has that ID.' }] });
  });

  describe('with a payload that declares both', () => {
    const definition = definitionOf(
      `
      type Thing @spec(path: "entities.thing") { id: ID! name: String! }
      type Query { thing: Thing @allow(roles: [MEMBER]) }
      type Mutation { rename(name: String!): RenamePayload! @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER]) }
      type RenamePayload { thing: Thing errors: [RenameError!]! }
      union RenameError = NotFound | Clash
      type Clash implements Error { message: String! }
      `,
      { thing: ['name'] },
    );
    const caller: Caller = { ...member, scopes: ['test-service:read', 'test-service:write'] };
    const NOT_FOUND = { __typename: 'NotFound', message: 'missing' };
    const CLASH = { __typename: 'Clash', message: 'clash' };
    const run = async (errors: unknown[]) => {
      const { sql } = fakeSql();
      const runner = await createCommandRunner({ ...definition, handlers: { thing: () => null, rename: () => ({ thing: null, errors }) }, sql, logFailure: () => {} });
      return runner.execute({ document: 'mutation { rename(name: "n") { thing { id } errors { __typename ... on Error { message } } } }', caller });
    };

    it('is notFound when NotFound comes first, and keeps every error in order', async () => {
      const result = await run([NOT_FOUND, CLASH]);
      assert.ok(result.outcome === 'notFound');
      assert.deepEqual(plain(result.errors), [NOT_FOUND, CLASH]);
    });

    it('is declaredError when another error comes first, and keeps every error in order', async () => {
      const result = await run([CLASH, NOT_FOUND]);
      assert.ok(result.outcome === 'declaredError');
      assert.deepEqual(plain(result.errors), [CLASH, NOT_FOUND]);
    });

    it('is declaredError for the other error alone, and notFound for NotFound alone', async () => {
      assert.equal((await run([CLASH])).outcome, 'declaredError');
      assert.equal((await run([NOT_FOUND])).outcome, 'notFound');
    });

    it('is ok when there are no errors', async () => {
      assert.equal((await run([])).outcome, 'ok');
    });
  });
});

describe('the errors of a payload', () => {
  const document = 'mutation { addNote(body: "b", colour: RED) { errors { __typename } } }';

  it('is an empty list when the handler left errors out', async () => {
    for (const payload of [{ note: note() }, {}, { errors: undefined }]) {
      const { runner } = await setup({ addNote: () => payload });
      const result = await runner.execute({ document, caller: member });
      assert.equal(result.outcome, 'ok');
      assert.equal((plain(result.outcome === 'ok' && result.result) as { errors: unknown }).errors instanceof Array, true);
      assert.deepEqual((plain(result.outcome === 'ok' && result.result) as { errors: unknown }).errors, []);
      assert.deepEqual(plain(result.response), { data: { addNote: { errors: [] } } });
    }
  });

  it('is internal when the handler gave null for errors', async () => {
    const { runner, records, transactions } = await setup({ addNote: () => ({ note: note(), errors: null }) });
    const result = await runner.execute({ document, caller: member });
    assert.equal(result.outcome, 'internal');
    assert.equal(records[0]!.resultPath, 'addNote.errors');
    assert.equal(transactions[0]?.outcome, 'rolled back');
  });

  it('is internal when an error names a type the payload does not declare, or is not an object', async () => {
    for (const bad of [{ __typename: 'Nope', message: 'm' }, { message: 'm' }, 'text', null, 7]) {
      const { runner, records } = await setup({ addNote: () => ({ note: null, errors: [bad] }) });
      const result = await runner.execute({ document, caller: member });
      assert.equal(result.outcome, 'internal', JSON.stringify(bad));
      assert.equal(records[0]!.resultPath, 'addNote.errors[0]');
    }
  });
});

describe('what a handler returns', () => {
  it('drops keys the schema does not declare, in the payload and in the entity', async () => {
    const n = note();
    const { runner } = await setup({ addNote: () => ({ note: { ...n, extra: 'SECRET', nested: { deeper: 'SECRET' } }, other: 'SECRET' }) });
    const result = await runner.execute({ document: ADD_NOTE, caller: member });
    assert.equal(result.outcome, 'ok');
    assert.deepEqual(plain(result.outcome === 'ok' && result.result), { note: wireNote(n), errors: [] });
    assert.doesNotMatch(JSON.stringify(result), /SECRET|extra|nested|other/);
  });

  it('drops keys of a declared error that the schema does not declare', async () => {
    const taken = { __typename: 'BodyTaken', message: 'taken', note: note(), extra: 'SECRET' };
    const { runner } = await setup({ addNote: () => ({ note: null, errors: [taken] }) });
    const result = await runner.execute({ document: ADD_NOTE, caller: member });
    assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  });

  it('gives null for a nullable field the handler left out', async () => {
    for (const returned of [{}, { note: undefined }, { note: null }]) {
      const { runner } = await setup({ addNote: () => returned });
      const result = await runner.execute({ document: 'mutation { addNote(body: "b", colour: RED) { note { id } } }', caller: member });
      assert.equal(result.outcome, 'ok');
      assert.deepEqual(plain(result.outcome === 'ok' && result.result), { note: null, errors: [] });
      assert.deepEqual(plain(result.response), { data: { addNote: { note: null } } });
    }
  });

  it('keeps list order, in result and response', async () => {
    const ns = [note(), note(), note()];
    const { runner } = await setup({ notes: () => ns });
    const result = await runner.execute({ document: '{ notes { body id } }', caller: member });
    assert.deepEqual(plain(result.outcome === 'ok' && result.result), ns.map(wireNote));
    assert.deepEqual(plain(result.response), { data: { notes: ns.map((n) => ({ body: 'b', id: encodeId(n.id) })) } });
  });

  describe('that does not fit the schema is internal, at the exact path', () => {
    const [good, other] = [note(), note()];
    const cases: [string, string, Handler, string][] = [
      ['an enum value the schema does not have', ADD_NOTE, () => ({ note: { ...good, colour: 'GREEN' } }), 'addNote.note.colour'],
      ['an enum value in the wrong case', ADD_NOTE, () => ({ note: { ...good, colour: 'red' } }), 'addNote.note.colour'],
      ['a missing non-null field', ADD_NOTE, () => ({ note: { id: good.id, colour: 'RED', authorId: good.authorId } }), 'addNote.note.body'],
      ['a null non-null field', ADD_NOTE, () => ({ note: { ...good, body: null } }), 'addNote.note.body'],
      ['an ID that is not a UUID', ADD_NOTE, () => ({ note: { ...good, id: '42' } }), 'addNote.note.id'],
      ['an author ID that is not a UUID', ADD_NOTE, () => ({ note: { ...good, authorId: encodeId(good.authorId) } }), 'addNote.note.authorId'],
      ['a note that is not an object', ADD_NOTE, () => ({ note: 'a note' }), 'addNote.note'],
      ['a note that is a list', ADD_NOTE, () => ({ note: [good] }), 'addNote.note'],
      ['no payload at all', ADD_NOTE, () => null, 'addNote'],
      ['a payload that is a string', ADD_NOTE, () => 'ok', 'addNote'],
      ['an error whose own field is wrong', ADD_NOTE, () => ({ note: null, errors: [{ __typename: 'BodyTaken', message: 'm', note: { ...good, colour: 'GREEN' } }] }), 'addNote.errors[0].note.colour'],
      ['an error with a missing message', ADD_NOTE, () => ({ note: null, errors: [{ __typename: 'BodyTaken', note: good }] }), 'addNote.errors[0].message'],
      ['the second of two errors that is wrong', ADD_NOTE, () => ({ note: null, errors: [{ __typename: 'BodyTaken', message: 'm', note: good }, { __typename: 'BodyTaken', message: 'm' }] }), 'addNote.errors[1].note'],
      ['a list that is not a list', '{ notes { id } }', () => ({ 0: good }), 'notes'],
      ['a list that is null', '{ notes { id } }', () => null, 'notes'],
      ['an item of a list that is wrong, by its position', '{ notes { id } }', () => [good, { ...other, colour: 'GREEN' }], 'notes[1].colour'],
      ['an item of a list that is null', '{ notes { id } }', () => [good, good, null], 'notes[2]'],
      ['a hole in a list', '{ notes { id } }', () => [good, , good], 'notes[1]'],
      ['a value type with a field that is wrong', '{ transactionSettings { userId } }', () => ({ tenantId: 't', userId: { x: 1 }, roles: 'r', readOnly: true }), 'transactionSettings.userId'],
      ['a boolean that is not one', '{ transactionSettings { userId } }', () => ({ tenantId: 't', userId: 'u', roles: 'r', readOnly: 'yes' }), 'transactionSettings.readOnly'],
    ];
    for (const [what, document, handler, path] of cases) {
      it(`${what}: ${path}`, async () => {
        const operation = /^\{ (\w+)/.exec(document)?.[1] ?? /\{ (\w+)/.exec(document.replace('mutation', ''))![1]!;
        const { runner, records, transactions } = await setup({ [operation]: handler });
        const result = await runner.execute({ document, caller: member });
        assert.equal(result.outcome, 'internal');
        assert.equal(records.length, 1);
        assert.equal(records[0]!.resultPath, path);
        assert.match(path, /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[\d+\])*$/);
        assert.equal(transactions[0]?.outcome, 'rolled back');
        assert.doesNotMatch(JSON.stringify(result), new RegExp(path.replace(/[[\].]/g, '\\$&')));
      });
    }
  });

  it('gives no path for a failure that is not about the value: the path is for a value that does not fit', async () => {
    const { runner, records } = await setup({ notes: () => { throw new Error('boom'); } });
    await runner.execute({ document: '{ notes { id } }', caller: member });
    assert.equal(records[0]!.resultPath, null);
  });
});
