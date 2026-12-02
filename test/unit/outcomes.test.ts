import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCommandRunner,
  loadTypeDefs,
  newId,
  newWireId,
  OUTCOME_CODES,
  OUTCOMES,
  outcomeCode,
  outcomeOf,
  outcomeOfDeclaredError,
  outcomeOfError,
  type Caller,
  type Handler,
} from '../../src/index.ts';
import { SCHEMA_FILES, handlers as realHandlers } from '../fixtures/notes/service.ts';
import { fakeSql, memoryLogger } from '../support/fake-sql.ts';

const typeDefs = await loadTypeDefs(SCHEMA_FILES);
const member: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['notes:read', 'notes:write'] };

async function setup(overrides: Record<string, Handler> = {}) {
  const { sql } = fakeSql();
  return createCommandRunner({ typeDefs, handlers: { ...realHandlers, ...overrides }, sql, serviceName: 'notes', logger: memoryLogger() });
}

describe('the outcome code table', () => {
  it('is exactly the framework table', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(OUTCOME_CODES)), {
      notFound: { graphql: 'NOT_FOUND', connect: 'not_found', rest: 404, jsonrpc: -32004, mcp: 'isError' },
      declaredError: { graphql: 'FAILED_PRECONDITION', connect: 'failed_precondition', rest: 409, jsonrpc: -32009, mcp: 'isError' },
      badInput: { graphql: 'BAD_USER_INPUT', connect: 'invalid_argument', rest: 400, jsonrpc: -32602, mcp: 'isError' },
      unauthenticated: { graphql: 'UNAUTHENTICATED', connect: 'unauthenticated', rest: 401, jsonrpc: 401, mcp: 401 },
      notAllowed: { graphql: 'PERMISSION_DENIED', connect: 'permission_denied', rest: 403, jsonrpc: -32003, mcp: 'isError' },
      internal: { graphql: 'INTERNAL_SERVER_ERROR', connect: 'internal', rest: 500, jsonrpc: -32603, mcp: 'isError' },
    });
    assert.deepEqual(OUTCOMES, ['notFound', 'declaredError', 'badInput', 'unauthenticated', 'notAllowed', 'internal']);
  });

  it('cannot be changed at run time', () => {
    assert.throws(() => {
      (OUTCOME_CODES.notFound as Record<string, unknown>)['rest'] = 200;
    });
    assert.equal(outcomeCode('notFound', 'rest'), 404);
  });

  it('answers outcomeCode for every outcome and surface, and refuses anything else', () => {
    assert.equal(outcomeCode('badInput', 'jsonrpc'), -32602);
    assert.equal(outcomeCode('unauthenticated', 'mcp'), 401);
    assert.equal(outcomeCode('internal', 'connect'), 'internal');
    assert.throws(() => outcomeCode('teapot' as never, 'rest'), TypeError);
    assert.throws(() => outcomeCode('internal', 'soap' as never), TypeError);
    assert.throws(() => outcomeCode('internal', 'toString' as never), TypeError);
  });

  it('reads outcomes back from GraphQL codes and declared error type names', () => {
    for (const outcome of OUTCOMES) assert.equal(outcomeOfError({ extensions: { code: OUTCOME_CODES[outcome].graphql } }), outcome);
    assert.equal(outcomeOfError({ extensions: { code: 'SOMETHING_ELSE' } }), 'internal');
    assert.equal(outcomeOfError({}), 'internal');
    assert.equal(outcomeOfDeclaredError({ __typename: 'NotFound' }), 'notFound');
    assert.equal(outcomeOfDeclaredError({ __typename: 'BodyTaken' }), 'declaredError');
  });
});

describe('classifying what execute returns', () => {
  const doc = (name: string) => async () => (await setup()).operations.find((op) => op.name === name)!.responseDocument;
  const op = (runner: Awaited<ReturnType<typeof setup>>, name: string) => runner.operations.find((o) => o.name === name)!;

  it('a success', async () => {
    const runner = await setup({ addNote: () => ({ note: { id: newId(), body: 'b', colour: 'RED', authorId: newId() } }) });
    const result = await runner.execute({ document: await doc('addNote')(), variables: { body: 'b', colour: 'RED' }, caller: member });
    assert.equal(outcomeOf(result, op(runner, 'addNote')), undefined);
  });

  it('a declared error, and NotFound, from the payload', async () => {
    const runner = await setup({
      addNote: () => ({ note: null, errors: [{ __typename: 'BodyTaken', message: 'taken', note: { id: newId(), body: 'b', colour: 'RED', authorId: newId() } }] }),
    });
    const taken = await runner.execute({ document: await doc('addNote')(), variables: { body: 'b', colour: 'RED' }, caller: member });
    assert.equal(outcomeOf(taken, op(runner, 'addNote')), 'declaredError');
    const payload = (taken.data as Record<string, { errors: Record<string, unknown>[] }>)['addNote']!;
    assert.deepEqual(Object.keys(payload.errors[0]!).sort(), ['__typename', 'message', 'note'], 'the type name and its fields');

    const gone = await runner.execute({ document: await doc('removeNote')(), variables: { id: newWireId() }, caller: member });
    assert.equal(outcomeOf(gone, op(runner, 'removeNote')), 'notFound');
  });

  it('a query for one record that finds none is not found', async () => {
    const runner = await setup({ note: () => null });
    const result = await runner.execute({ document: await doc('note')(), variables: { id: newWireId() }, caller: member });
    assert.deepEqual({ ...result.data }, { note: null });
    assert.equal(outcomeOf(result, op(runner, 'note')), 'notFound');
  });

  it('a null result that is not an entity is a success carrying null', async () => {
    const admin: Caller = { ...member, roles: ['ADMIN'] };
    const runner = await setup({ adminReport: () => null, scalarValues: () => null });
    const report = await runner.execute({ document: await doc('adminReport')(), caller: admin });
    assert.deepEqual({ ...report.data }, { adminReport: null });
    assert.equal(outcomeOf(report, op(runner, 'adminReport')), undefined);
    const amounts = await runner.execute({ document: await doc('scalarValues')(), caller: member });
    assert.deepEqual({ ...amounts.data }, { scalarValues: null });
    assert.equal(outcomeOf(amounts, op(runner, 'scalarValues')), undefined);
  });

  it('not allowed, bad input and internal, each with its code from the table', async () => {
    const runner = await setup({ notes: () => { throw new Error('boom'); } });
    const cases: [Parameters<typeof runner.execute>[0], string, string][] = [
      [{ document: '{ adminReport }', caller: member }, 'adminReport', 'notAllowed'],
      [{ document: '{ notes { id } }', caller: { ...member, scopes: ['notes:write'] } }, 'notes', 'notAllowed'],
      [{ document: '{ note(id: "nope") { id } }', caller: member }, 'note', 'badInput'],
      [{ document: '{ notes { id }', caller: member }, 'notes', 'badInput'],
      [{ document: '{ notes { id } }', caller: member }, 'notes', 'internal'],
    ];
    for (const [request, name, expected] of cases) {
      const result = await runner.execute(request);
      assert.equal(outcomeOf(result, op(runner, name)), expected, String(request.document));
      for (const error of result.errors ?? []) {
        assert.equal(error.extensions['code'], OUTCOME_CODES[expected as 'internal'].graphql);
      }
    }
  });
});
