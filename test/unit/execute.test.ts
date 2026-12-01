import { describe, it, beforeEach } from 'node:test';
import { parse } from 'graphql';
import assert from 'node:assert/strict';
import { createCommandRunner, decodeId, encodeId, loadTypeDefs, newId, newWireId, type Caller, type Handler } from '../../src/index.ts';
import { SCHEMA_FILES, handlers as realHandlers } from '../fixtures/notes/service.ts';
import { fakeSql, memoryLogger } from '../support/fake-sql.ts';

const typeDefs = await loadTypeDefs(SCHEMA_FILES);

const member: Caller = {
  userId: newWireId(),
  tenantId: newWireId(),
  roles: ['MEMBER'],
  scopes: ['notes:read', 'notes:write'],
};

async function setup(overrides: Record<string, Handler> = {}) {
  const { sql, transactions } = fakeSql();
  const logger = memoryLogger();
  const runner = await createCommandRunner({ typeDefs, handlers: { ...realHandlers, ...overrides }, sql, serviceName: 'notes', logger });
  return { runner, transactions, logger };
}

const json = (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const note = () => ({ id: newId(), body: 'b', colour: 'RED', authorId: newId() });

describe('roles and scopes', () => {
  it('refuses a caller without the role, before any transaction', async () => {
    const { runner, transactions } = await setup();
    const result = await runner.execute({ document: '{ adminReport }', caller: member });
    assert.equal(result.errors?.[0]?.extensions['code'], 'PERMISSION_DENIED');
    assert.equal(result.data?.['adminReport'], null);
    assert.equal(transactions.length, 0);
  });

  it('runs for a caller holding one of the allowed roles', async () => {
    const { runner } = await setup();
    const result = await runner.execute({ document: '{ adminReport }', caller: { ...member, roles: ['MEMBER', 'ADMIN'] } });
    assert.deepEqual(json(result), { data: { adminReport: 'all good' } });
  });

  it("ignores roles the schema doesn't declare, and keeps them out of the transaction", async () => {
    let seen: readonly string[] = [];
    const { runner, transactions } = await setup({ notes: ({ caller }) => ((seen = caller.roles), []) });
    const denied = await runner.execute({ document: '{ adminReport }', caller: { ...member, roles: ['admin', 'SUPERUSER'] } });
    assert.equal(denied.errors?.[0]?.extensions['code'], 'PERMISSION_DENIED');
    await runner.execute({ document: '{ notes { id } }', caller: { ...member, roles: ['MEMBER', 'SUPERUSER'] } });
    assert.deepEqual(seen, ['MEMBER']);
    assert.equal(transactions[0]?.settings[5], 'MEMBER');
  });

  it('refuses a query without the read scope, whatever the roles', async () => {
    const { runner, transactions } = await setup();
    const result = await runner.execute({ document: '{ notes { id } }', caller: { ...member, roles: ['MEMBER', 'ADMIN'], scopes: ['notes:write'] } });
    assert.equal(result.errors?.[0]?.extensions['code'], 'PERMISSION_DENIED');
    assert.equal(transactions.length, 0);
  });

  it('refuses a mutation, including a destructive one, without the write scope', async () => {
    const { runner, transactions } = await setup();
    for (const document of [
      'mutation { addNote(body: "x", colour: RED) { note { id } } }',
      `mutation { removeNote(id: "${newWireId()}") { id } }`,
    ]) {
      const result = await runner.execute({ document, caller: { ...member, scopes: ['notes:read'] } });
      assert.equal(result.errors?.[0]?.extensions['code'], 'PERMISSION_DENIED');
    }
    assert.equal(transactions.length, 0);
  });

  it("doesn't take another service's scopes", async () => {
    const { runner } = await setup();
    const result = await runner.execute({ document: '{ notes { id } }', caller: { ...member, scopes: ['other:read', 'notes:readx'] } });
    assert.equal(result.errors?.[0]?.extensions['code'], 'PERMISSION_DENIED');
  });
});

describe('transactions', () => {
  it('runs a query read-only and a mutation read-write, with the caller as UUIDs', async () => {
    const { runner, transactions } = await setup({ addNote: () => ({ note: note() }) });
    await runner.execute({ document: '{ notes { id } }', caller: member });
    await runner.execute({ document: 'mutation { addNote(body: "x", colour: RED) { note { id } } }', caller: member });
    assert.deepEqual(transactions.map((t) => t.mode), ['read only', 'read write']);
    assert.deepEqual(transactions[0]?.settings, ['app.tenant_id', decodeId(member.tenantId), 'app.user_id', decodeId(member.userId), 'app.roles', 'MEMBER']);
    assert.deepEqual(transactions.map((t) => t.outcome), ['committed', 'committed']);
  });

  it('rolls back and returns the payload when the handler returns a declared error', async () => {
    const existing = note();
    const { runner, transactions } = await setup({
      addNote: () => ({ note: null, errors: [{ __typename: 'BodyTaken', message: 'taken', note: existing }] }),
    });
    const result = await runner.execute({
      document: 'mutation { addNote(body: "b", colour: RED) { note { id } errors { __typename ... on BodyTaken { message note { id body } } } } }',
      caller: member,
    });
    assert.equal(result.errors, undefined);
    assert.deepEqual(json(result.data), {
      addNote: { note: null, errors: [{ __typename: 'BodyTaken', message: 'taken', note: { id: encodeId(existing.id), body: 'b' } }] },
    });
    assert.equal(transactions[0]?.outcome, 'rolled back');
  });

  it('commits when the errors list is empty or left out', async () => {
    const { runner, transactions } = await setup({ addNote: () => ({ note: note() }) });
    const result = await runner.execute({ document: 'mutation { addNote(body: "b", colour: BLUE) { errors { __typename } } }', caller: member });
    assert.deepEqual(json(result.data), { addNote: { errors: [] } });
    assert.equal(transactions[0]?.outcome, 'committed');
  });

  it('masks an unexpected failure, rolls back, and logs the cause', async () => {
    const { runner, transactions, logger } = await setup({
      addNote: () => {
        throw Object.assign(new Error('duplicate key value violates unique constraint "note_body_key"'), { code: '23505', constraint_name: 'note_body_key' });
      },
    });
    const result = await runner.execute({ document: 'mutation { addNote(body: "b", colour: RED) { note { id } } }', caller: member });
    assert.equal(result.data, null);
    assert.equal(result.errors?.length, 1);
    assert.equal(result.errors?.[0]?.message, 'Unexpected error.');
    assert.deepEqual(result.errors?.[0]?.extensions, { code: 'INTERNAL_SERVER_ERROR' });
    assert.doesNotMatch(JSON.stringify(result), /note_body_key|23505|duplicate|stack/);
    assert.equal(transactions[0]?.outcome, 'rolled back');
    const logged = logger.entries.find((e) => e.level === 'error');
    assert.match(logged?.message ?? '', /addNote/);
    assert.equal((logged?.details?.['error'] as Record<string, unknown>)['constraint_name'], 'note_body_key');
  });

  it('masks a transaction the tenant guard finds no longer confined, rolls it back, and logs the cause', async () => {
    const { sql, transactions } = fakeSql({ endState: (state) => ({ ...state, tenant_id: newId() }) });
    const logger = memoryLogger();
    const runner = await createCommandRunner({ typeDefs, handlers: { ...realHandlers, addNote: () => ({ note: note() }) }, sql, serviceName: 'notes', logger });
    const result = await runner.execute({ document: 'mutation { addNote(body: "b", colour: RED) { note { id } } }', caller: member });
    assert.deepEqual(json(result), { data: null, errors: [{ message: 'Unexpected error.', path: ['addNote'], locations: [{ line: 1, column: 12 }], extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
    assert.equal(transactions[0]?.outcome, 'rolled back');
    const logged = logger.entries.find((e) => e.message === 'addNote failed');
    assert.equal((logged?.details?.['error'] as Record<string, unknown>)['name'], 'TenantTransactionError');
  });

  it("treats a declared error the payload doesn't declare as an unexpected failure", async () => {
    const { runner, transactions } = await setup({
      addNote: () => ({ note: null, errors: [{ __typename: 'NotFound', message: 'no' }] }),
    });
    const result = await runner.execute({ document: 'mutation { addNote(body: "b", colour: RED) { note { id } } }', caller: member });
    assert.equal(result.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR');
    assert.equal(transactions[0]?.outcome, 'rolled back');
  });

  it("rolls back when the result doesn't fit the schema, rather than committing and failing later", async () => {
    const cases: [string, unknown][] = [
      ['an unknown enum value', { note: { ...note(), colour: 'GREEN' } }],
      ['a missing non-null field', { note: { id: newId(), colour: 'RED', authorId: newId() } }],
      ['an ID that is not a UUID', { note: { ...note(), id: '42' } }],
      ['no payload at all', null],
    ];
    for (const [label, value] of cases) {
      const { runner, transactions } = await setup({ addNote: () => value });
      const result = await runner.execute({ document: 'mutation { addNote(body: "b", colour: RED) { note { body } } }', caller: member });
      assert.equal(result.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR', label);
      assert.equal(transactions[0]?.outcome, 'rolled back', label);
    }
  });

  it('runs each root field of a document as its own operation, in its own transaction', async () => {
    const { runner, transactions } = await setup({ addNote: () => ({ note: note() }) });
    await runner.execute({ document: 'mutation { a: addNote(body: "1", colour: RED) { note { id } } b: addNote(body: "2", colour: RED) { note { id } } }', caller: member });
    assert.equal(transactions.length, 2);
  });
});

describe('IDs on the way in and out', () => {
  it('gives the handler UUIDs for wire IDs in arguments, lists and input objects, either case', async () => {
    const { runner } = await setup();
    const [a, b, c] = [newWireId(), newWireId(), newWireId()];
    const result = await runner.execute({
      document: 'query ($ids: [ID!]!, $pair: IdPair) { echoIds(ids: $ids, pair: $pair) }',
      variables: { ids: [a, b.toUpperCase()], pair: { first: c } },
      caller: member,
    });
    assert.deepEqual(json(result.data?.["echoIds"]), [decodeId(a), decodeId(b), decodeId(c), '-']);
  });

  it('accepts a single ID where a list is expected, as GraphQL does', async () => {
    const { runner } = await setup();
    const a = newWireId();
    const result = await runner.execute({ document: `{ echoIds(ids: "${a}") }`, caller: member });
    assert.deepEqual(json(result.data?.["echoIds"]), [decodeId(a), '-', '-']);
  });

  it('sends every ID in the result in wire form', async () => {
    const n = note();
    const { runner } = await setup({ note: () => n });
    const result = await runner.execute({ document: `{ note(id: "${newWireId()}") { id authorId } }`, caller: member });
    assert.deepEqual(json(result.data), { note: { id: encodeId(n.id), authorId: encodeId(n.authorId) } });
  });

  it('refuses a malformed ID as bad input, before any transaction', async () => {
    const { runner, transactions } = await setup();
    for (const id of ['0195d6f2-7c1a-7b3e-9a4f-1c2d3e4f5a6b', 'abc', `${newWireId()}x`, '01m71gwf76ejp9zprexytb7t1o']) {
      const result = await runner.execute({ document: 'query ($id: ID!) { note(id: $id) { id } }', variables: { id }, caller: member });
      assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT', id);
    }
    const inList = await runner.execute({ document: `{ echoIds(ids: ["${newWireId()}", "nope"]) }`, caller: member });
    assert.equal(inList.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
    assert.match(inList.errors?.[0]?.message ?? '', /ids\[1\]/);
    const inObject = await runner.execute({ document: `{ echoIds(ids: [], pair: { first: "nope" }) }`, caller: member });
    assert.match(inObject.errors?.[0]?.message ?? '', /pair\.first/);
    const viaVariables = await runner.execute({
      document: 'query ($ids: [ID!]!, $pair: IdPair) { echoIds(ids: $ids, pair: $pair) }',
      variables: { ids: [newWireId()], pair: { first: newWireId(), second: 'NOPE' } },
      caller: member,
    });
    assert.equal(viaVariables.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
    assert.match(viaVariables.errors?.[0]?.message ?? '', /pair\.second/);
    const listViaVariables = await runner.execute({
      document: 'query ($ids: [ID!]!) { echoIds(ids: $ids) }',
      variables: { ids: [newWireId().toUpperCase(), `${newWireId().slice(0, 25)}u`] },
      caller: member,
    });
    assert.equal(listViaVariables.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
    assert.match(listViaVariables.errors?.[0]?.message ?? '', /ids\[1\]/);
    assert.equal(transactions.length, 0);
  });
});

describe('the execute entry point', () => {
  let runner: Awaited<ReturnType<typeof setup>>['runner'];
  beforeEach(async () => {
    ({ runner } = await setup());
  });

  it('reports a document that does not parse as bad input', async () => {
    const result = await runner.execute({ document: '{ notes { id }', caller: member });
    assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
    assert.equal(result.data, undefined);
  });

  it('reports a document that does not validate as bad input', async () => {
    const result = await runner.execute({ document: '{ notes { nope } }', caller: member });
    assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
  });

  it('reports variables of the wrong type as bad input', async () => {
    const result = await runner.execute({
      document: 'mutation ($c: NoteColour!) { addNote(body: "x", colour: $c) { note { id } } }',
      variables: { c: 'GREEN' },
      caller: member,
    });
    assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
  });

  it('reports a document naming no operation among several as bad input', async () => {
    const result = await runner.execute({ document: 'query a { notes { id } } query b { adminReport }', caller: member });
    assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
  });

  it('runs a document it is handed already parsed, validating it first', async () => {
    const ok = await runner.execute({ document: parse('{ adminReport }'), caller: { ...member, roles: ['ADMIN'] } });
    assert.deepEqual(json(ok), { data: { adminReport: 'all good' } });
    const invalid = await runner.execute({ document: parse('{ nope }'), caller: member });
    assert.equal(invalid.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
  });

  it('answers something that is not a document with a masked internal error, and logs it', async () => {
    const { runner, logger } = await setup();
    const result = await runner.execute({ document: { kind: 'Nope' } as never, caller: member });
    assert.deepEqual(json(result), { errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
    assert.ok(logger.entries.some((e) => e.level === 'error'));
  });

  it('fails closed, masked, when the context carries no usable caller', async () => {
    const { runner, transactions, logger } = await setup();
    for (const caller of [undefined, { ...member, tenantId: 'household-1' }, { ...member, roles: 'MEMBER' }]) {
      const result = await runner.execute({ document: '{ notes { id } }', caller: caller as never });
      assert.equal(result.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR');
    }
    assert.equal(transactions.length, 0);
    assert.ok(logger.entries.every((e) => e.level === 'warn' || e.message.includes('without a usable caller')));
  });

  it('refuses a caller whose IDs hold a non-ASCII character that case-folds to a valid one', async () => {
    const { runner, transactions } = await setup();
    const kelvin = (id: string) => `${id.slice(0, 25)}K`;
    for (const caller of [{ ...member, tenantId: kelvin(member.tenantId) }, { ...member, userId: kelvin(member.userId) }]) {
      const result = await runner.execute({ document: '{ notes { id } }', caller });
      assert.equal(result.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR');
    }
    assert.equal(transactions.length, 0);
  });

  it('refuses an ID with a non-ASCII character as bad input, in arguments, variables, lists and input objects', async () => {
    const { runner, transactions } = await setup();
    const k = `${newWireId().slice(0, 25)}K`;
    const cases: { document: string; variables?: Record<string, unknown> }[] = [
      { document: `{ note(id: "${k}") { id } }` },
      { document: 'query ($id: ID!) { note(id: $id) { id } }', variables: { id: k } },
      { document: 'query ($ids: [ID!]!) { echoIds(ids: $ids) }', variables: { ids: [newWireId(), k] } },
      { document: `{ echoIds(ids: [], pair: { first: "${k}" }) }` },
      { document: 'query ($p: IdPair) { echoIds(ids: [], pair: $p) }', variables: { p: { first: newWireId(), second: k } } },
    ];
    for (const c of cases) {
      const result = await runner.execute({ ...c, caller: member });
      assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT', c.document);
    }
    assert.equal(transactions.length, 0);
  });

  it('serves introspection without any transaction', async () => {
    const { runner, transactions } = await setup();
    const result = await runner.execute({ document: '{ __type(name: "Note") { name } }', caller: member });
    assert.deepEqual(json(result.data), { __type: { name: 'Note' } });
    assert.equal(transactions.length, 0);
  });
});
