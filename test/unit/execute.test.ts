import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { parse, GraphQLError } from 'graphql';
import {
  BadInputError,
  OUTCOME_CODES,
  createCommandRunner,
  describeService,
  newId,
  ServiceDefinitionError,
  type Caller,
  type ExecuteRequest,
  type ExecuteResult,
  type Handler,
} from '../../src/index.ts';
import { decodeId } from '../../src/ids.ts';
import { oneOperationProblem } from '../../src/one-operation.ts';
import { handlers as notesHandlers } from '../fixtures/notes/service.ts';
import { fixtureDefinition } from '../support/definitions.ts';
import { fakeSql, memoryLog, type FakeSqlOptions } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

const newCaller = (over: Partial<Caller> = {}): Caller => ({
  userId: newWireId(),
  tenantId: newWireId(),
  roles: ['MEMBER'],
  // The admin scope too, so that every role a test gives counts.
  scopes: ['notes:read', 'notes:write', 'notes:admin'],
  ...over,
});

async function setup(overrides: Record<string, Handler> = {}, fake: FakeSqlOptions = {}) {
  const { sql, transactions } = fakeSql(fake);
  const log = memoryLog();
  const runner = await createCommandRunner({ ...fixtureDefinition('notes'), handlers: { ...notesHandlers, ...overrides }, sql, logFailure: log.logFailure });
  return { runner, transactions, records: log.records };
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const note = () => ({ id: newId(), body: 'b', colour: 'RED', authorId: newId() });
const codesOf = (result: ExecuteResult) => (result.response.errors ?? []).map((e) => e.extensions.code);
const messageOf = (result: ExecuteResult) => ('message' in result ? result.message : undefined);
const ADD_NOTE = 'mutation { addNote(body: "b", colour: RED) { note { id } } }';
const TAKEN = () => ({ note: null, errors: [{ __typename: 'BodyTaken', message: 'taken', note: note() }] });

describe('a caller that is malformed', () => {
  const MISSING = 'ERR_CALLER_MISSING';
  const USER = 'ERR_CALLER_USER_ID';
  const TENANT = 'ERR_CALLER_TENANT_ID';
  const ROLES = 'ERR_CALLER_ROLES';
  const SCOPES = 'ERR_CALLER_SCOPES';
  const kelvin = (id: string) => `${id.slice(0, 25)}\u212A`;
  const cases: [string, (c: Caller) => unknown, string][] = [
    ['is missing', () => undefined, MISSING],
    ['is null', () => null, MISSING],
    ['is text', () => 'LEAKED-CALLER', MISSING],
    ['has no userId', (c) => ({ ...c, userId: undefined }), USER],
    ['has a userId that is a UUID, not the wire form', (c) => ({ ...c, userId: decodeId(c.userId) }), USER],
    ['has a userId that is not text', (c) => ({ ...c, userId: 7 }), USER],
    ['has a userId with a character that case-folds to a valid one', (c) => ({ ...c, userId: kelvin(c.userId) }), USER],
    ['has a userId that is no ID', (c) => ({ ...c, userId: 'LEAKED-USER' }), USER],
    ['has no tenantId', (c) => ({ ...c, tenantId: undefined }), TENANT],
    ['has a tenantId that is a UUID, not the wire form', (c) => ({ ...c, tenantId: decodeId(c.tenantId) }), TENANT],
    ['has a tenantId that is null', (c) => ({ ...c, tenantId: null }), TENANT],
    ['has a tenantId with a character that case-folds to a valid one', (c) => ({ ...c, tenantId: kelvin(c.tenantId) }), TENANT],
    ['has a tenantId that is no ID', (c) => ({ ...c, tenantId: 'LEAKED-TENANT' }), TENANT],
    ['has no roles', (c) => ({ ...c, roles: undefined }), ROLES],
    ['has roles that are text', (c) => ({ ...c, roles: 'MEMBER' }), ROLES],
    ['has roles that are null', (c) => ({ ...c, roles: null }), ROLES],
    ['has roles that are an object', (c) => ({ ...c, roles: { 0: 'MEMBER', length: 1 } }), ROLES],
    ['has a role that is not text', (c) => ({ ...c, roles: ['MEMBER', 7] }), ROLES],
    ['has a role that is null', (c) => ({ ...c, roles: [null] }), ROLES],
    ['has no scopes', (c) => ({ ...c, scopes: undefined }), SCOPES],
    ['has scopes that are text', (c) => ({ ...c, scopes: 'notes:read' }), SCOPES],
    ['has a scope that is not text', (c) => ({ ...c, scopes: ['notes:read', {}] }), SCOPES],
  ];
  for (const [what, make, code] of cases) {
    it(`is internal with ${code}, whatever the document, when it ${what}`, async () => {
      const { runner, transactions, records } = await setup();
      const result = await runner.execute({ document: '{ notes { id } }', caller: make(newCaller()) as never });
      assert.equal(result.outcome, 'internal');
      assert.equal(messageOf(result), 'Unexpected error.');
      assert.deepEqual(codesOf(result), ['INTERNAL_SERVER_ERROR']);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.operation, null);
      assert.equal(records[0]!.resultPath, null);
      assert.equal(records[0]!.errors[0]!.code, code);
      assert.doesNotMatch(JSON.stringify(records[0]), /LEAKED/, 'the record names the part, never the value');
      assert.equal(transactions.length, 0);
    });
  }

  it('is reported by the first part that is wrong, in the order caller, userId, tenantId, roles, scopes', async () => {
    const { runner, records } = await setup();
    const chain: [unknown, string][] = [
      [undefined, MISSING],
      [{ userId: 1, tenantId: 1, roles: 1, scopes: 1 }, USER],
      [{ ...newCaller(), tenantId: 1, roles: 1, scopes: 1 }, TENANT],
      [{ ...newCaller(), roles: 1, scopes: 1 }, ROLES],
      [{ ...newCaller(), scopes: 1 }, SCOPES],
    ];
    for (const [caller] of chain) await runner.execute({ document: '{ notes { id } }', caller: caller as never });
    assert.deepEqual(records.map((r) => r.errors[0]!.code), chain.map(([, code]) => code));
  });

  it('is checked before the document, so a bad document does not make it bad input', async () => {
    const { runner, records } = await setup();
    for (const document of ['{ notes { id }', '{ nope }', '{ adminReport }', 42 as never, undefined as never]) {
      const result = await runner.execute({ document, caller: undefined as never });
      assert.equal(result.outcome, 'internal');
    }
    assert.equal(records.length, 5);
  });

  it('is internal for a caller part that throws when it is read', async () => {
    const { runner, records } = await setup();
    const caller = newCaller();
    const throwing = (name: string) =>
      Object.defineProperty({ ...caller }, name, { get: () => { throw new Error('LEAKED'); }, enumerable: true });
    const results = [];
    for (const name of ['userId', 'tenantId', 'roles', 'scopes']) results.push(await runner.execute({ document: '{ notes { id } }', caller: throwing(name) }));
    assert.deepEqual(results.map((r) => r.outcome), ['internal', 'internal', 'internal', 'internal']);
    assert.deepEqual(records.map((r) => r.errors[0]!.code), ['ERR_CALLER_USER_ID', 'ERR_CALLER_TENANT_ID', 'ERR_CALLER_ROLES', 'ERR_CALLER_SCOPES']);
  });
});

describe('execute', () => {
  it('never rejects, and never throws before it returns its promise, whatever it is given', async () => {
    const { runner } = await setup();
    const throwingDocument = { caller: newCaller(), get document(): string { throw new Error('boom'); } };
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const requests: unknown[] = [
      undefined,
      null,
      7,
      'text',
      {},
      { document: '{ notes { id } }' },
      { document: 5, caller: newCaller() },
      { document: '{ notes { id } }', caller: newCaller(), variables: 'x' },
      { document: '{ notes { id } }', caller: newCaller(), variables: [] },
      { document: '{ notes { id } }', caller: newCaller(), operationName: {} },
      throwingDocument,
      revoked.proxy,
    ];
    for (const [index, request] of requests.entries()) {
      let promise: Promise<ExecuteResult> | undefined;
      assert.doesNotThrow(() => (promise = runner.execute(request as never)));
      const result = await promise!;
      assert.ok(['badInput', 'internal'].includes(result.outcome), `${String(result.outcome)} for request ${index}`);
      assert.ok(result.response.errors && result.response.errors.length > 0);
    }
  });

  it('answers a request that is undefined as internal, with no operation in the log', async () => {
    const { runner, records, transactions } = await setup();
    const result = await runner.execute(undefined as never);
    assert.equal(result.outcome, 'internal');
    assert.equal(records.length, 1);
    assert.equal(records[0]!.operation, null);
    assert.equal(transactions.length, 0);
  });

  it('answers a document that is not text as bad input', async () => {
    const { runner } = await setup();
    for (const document of [undefined, null, 7, { kind: 'Document' }, parse('{ notes { id } }')]) {
      const result = await runner.execute({ document: document as never, caller: newCaller() });
      assert.equal(result.outcome, 'badInput');
    }
  });

  it('is safe to call concurrently: each call keeps its own caller, roles and result', async () => {
    const seen: string[] = [];
    const { runner, transactions } = await setup({
      notes: async ({ caller }) => {
        await new Promise((resolve) => setImmediate(resolve));
        seen.push(`${caller.userId}/${caller.tenantId}/${caller.roles.join()}`);
        return [];
      },
    });
    const callers = Array.from({ length: 20 }, (_, i) => newCaller({ roles: i % 2 ? ['MEMBER', 'ADMIN'] : ['MEMBER'] }));
    const results = await Promise.all(callers.map((caller) => runner.execute({ document: '{ notes { id } }', caller })));
    assert.ok(results.every((r) => r.outcome === 'ok'));
    assert.deepEqual(
      [...seen].sort(),
      callers.map((c, i) => `${decodeId(c.userId)}/${decodeId(c.tenantId)}/${i % 2 ? 'MEMBER,ADMIN' : 'MEMBER'}`).sort(),
    );
    assert.equal(transactions.length, 20);
  });
});

describe('the caller is copied when execute is called', () => {
  it('takes no notice of a roles or scopes list changed right after the call', async () => {
    const roles = ['MEMBER'];
    const scopes = ['notes:read'];
    let seen: readonly string[] = [];
    const { runner, transactions } = await setup({ notes: ({ caller }) => ((seen = [...caller.roles]), []) });
    const caller = { ...newCaller(), roles, scopes };
    const pending = runner.execute({ document: '{ notes { id } }', caller });
    roles.length = 0;
    roles.push('ADMIN');
    scopes.length = 0;
    const result = await pending;
    assert.equal(result.outcome, 'ok');
    assert.deepEqual(seen, ['MEMBER']);
    assert.equal(transactions[0]?.settings.roles, 'MEMBER');
  });

  it('takes no notice of a scope or role added right after the call', async () => {
    const roles: string[] = [];
    const scopes: string[] = [];
    const { runner } = await setup();
    const caller = { ...newCaller(), roles, scopes };
    const noScope = runner.execute({ document: '{ notes { id } }', caller });
    scopes.push('notes:read');
    const noRole = runner.execute({ document: '{ notes { id } }', caller: { ...caller, scopes: ['notes:read'], roles } });
    roles.push('MEMBER');
    assert.equal((await noScope).outcome, 'missingScope');
    assert.equal((await noRole).outcome, 'notAllowed');
  });

  it('takes no notice of a userId or tenantId reassigned right after the call', async () => {
    let seen: Record<string, unknown> = {};
    const { runner, transactions } = await setup({ notes: ({ caller }) => ((seen = { ...caller }), []) });
    const caller = newCaller();
    const [userId, tenantId] = [caller.userId, caller.tenantId];
    const pending = runner.execute({ document: '{ notes { id } }', caller });
    (caller as { userId: string }).userId = newWireId();
    (caller as { tenantId: string }).tenantId = 'nonsense';
    assert.equal((await pending).outcome, 'ok');
    assert.equal(seen['userId'], decodeId(userId));
    assert.equal(seen['tenantId'], decodeId(tenantId));
    assert.equal(transactions[0]?.settings.tenantId, decodeId(tenantId));
  });
});

describe('the order of the checks', () => {
  it('refuses a document that is bad before it checks the scope', async () => {
    const { runner, transactions } = await setup();
    const result = await runner.execute({ document: '{ adminReport { nope } }', caller: newCaller({ scopes: [], roles: [] }) });
    assert.equal(result.outcome, 'badInput');
    assert.equal(transactions.length, 0);
  });

  it('refuses a missing scope before it checks the roles, and carries the scope it needed', async () => {
    const { runner, transactions } = await setup();
    const query = await runner.execute({ document: '{ adminReport }', caller: newCaller({ scopes: [], roles: [] }) });
    assert.equal(query.outcome, 'missingScope');
    assert.equal(query.outcome === 'missingScope' && query.scope, 'notes:read');
    assert.deepEqual(codesOf(query), ['FORBIDDEN']);
    const mutation = await runner.execute({ document: ADD_NOTE, caller: newCaller({ scopes: [], roles: [] }) });
    assert.equal(mutation.outcome === 'missingScope' && mutation.scope, 'notes:write');
    assert.equal(transactions.length, 0);
  });

  it('refuses a role that is not allowed before it checks the variables', async () => {
    const { runner } = await setup();
    const result = await runner.execute({
      document: 'query ($id: ID!) { adminReport }',
      variables: {},
      caller: newCaller(),
    });
    assert.equal(result.outcome, 'badInput', 'a variable nothing uses is a document that is not valid');
    const notAllowed = await runner.execute({
      document: 'query ($id: ID!) { note(id: $id) { id } }',
      variables: { id: 'bad' },
      caller: newCaller({ roles: [] }),
    });
    assert.equal(notAllowed.outcome, 'notAllowed');
    assert.deepEqual(codesOf(notAllowed), ['FORBIDDEN']);
  });

  it('checks the variables last, and only for a caller who may call the operation', async () => {
    const { runner, transactions } = await setup();
    const document = 'query ($id: ID!) { note(id: $id) { id } }';
    const variables = { id: 'not an id' };
    assert.equal((await runner.execute({ document, variables, caller: newCaller({ scopes: [] }) })).outcome, 'missingScope');
    assert.equal((await runner.execute({ document, variables, caller: newCaller({ roles: [] }) })).outcome, 'notAllowed');
    assert.equal((await runner.execute({ document, variables, caller: newCaller() })).outcome, 'badInput');
    assert.equal((await runner.execute({ document, variables: {}, caller: newCaller() })).outcome, 'badInput', 'a required variable that is missing');
    assert.equal(transactions.length, 0);
  });

  it('is badInput for an operationName that does not fit, even for a caller without the scope', async () => {
    const { runner } = await setup();
    const result = await runner.execute({ document: 'query A { notes { id } }', operationName: 'B', caller: newCaller({ scopes: [], roles: [] }) });
    assert.equal(result.outcome, 'badInput');
  });

  it('refuses nothing in introspection for a caller with no scopes and no roles', async () => {
    const { runner, transactions, records } = await setup();
    const result = await runner.execute({ document: '{ __type(name: "Note") { name } }', caller: newCaller({ scopes: [], roles: [] }) });
    assert.equal(result.outcome, 'ok');
    assert.equal(result.outcome === 'ok' && result.result, null);
    assert.deepEqual(plain(result.response), { data: { __type: { name: 'Note' } } });
    assert.equal(transactions.length, 0);
    assert.deepEqual(records, []);
  });
});

describe('roles and scopes', () => {
  it('refuses a caller without the role, before any transaction', async () => {
    const { runner, transactions } = await setup();
    const result = await runner.execute({ document: '{ adminReport }', caller: newCaller() });
    assert.equal(result.outcome, 'notAllowed');
    assert.deepEqual(codesOf(result), [OUTCOME_CODES.notAllowed.graphql]);
    assert.equal(transactions.length, 0);
  });

  it('runs for a caller holding one of the allowed roles', async () => {
    const { runner } = await setup();
    const result = await runner.execute({ document: '{ adminReport }', caller: newCaller({ roles: ['MEMBER', 'ADMIN'] }) });
    assert.equal(result.outcome, 'ok');
    assert.deepEqual(plain(result.response), { data: { adminReport: 'all good' } });
  });

  it('grants nothing to a caller with no roles', async () => {
    const { runner, transactions } = await setup();
    const result = await runner.execute({ document: '{ notes { id } }', caller: newCaller({ roles: [] }) });
    assert.equal(result.outcome, 'notAllowed');
    assert.equal(transactions.length, 0);
  });

  it('drops roles the schema does not declare, deduplicates the rest, and keeps them out of the transaction', async () => {
    let seen: readonly string[] = [];
    const { runner, transactions } = await setup({ notes: ({ caller }) => ((seen = caller.roles), []) });
    const denied = await runner.execute({ document: '{ adminReport }', caller: newCaller({ roles: ['admin', 'SUPERUSER'] }) });
    assert.equal(denied.outcome, 'notAllowed');
    await runner.execute({ document: '{ notes { id } }', caller: newCaller({ roles: ['MEMBER', 'SUPERUSER', 'ADMIN', 'MEMBER', 'ADMIN'] }) });
    assert.deepEqual(seen, ['MEMBER', 'ADMIN']);
    assert.equal(transactions[0]?.settings.roles, 'MEMBER,ADMIN');
  });

  it('drops every role name the schema does not declare, however odd, and never refuses the call for one', async () => {
    const odd = ['not a graphql name', '1ADMIN', '', 'MEM-BER', 'MEMBER,ADMIN', "MEMBER'; --", 'MEMBER ', 'ＭEMBER', '__proto__', 'constructor', 'toString', 'x'.repeat(10_000), 'member'];
    let seen: readonly string[] = [];
    const { runner, transactions, records } = await setup({ notes: ({ caller }) => ((seen = caller.roles), []) });
    const ok = await runner.execute({ document: '{ notes { id } }', caller: newCaller({ roles: [...odd, 'MEMBER', ...odd, 'MEMBER'] }) });
    assert.equal(ok.outcome, 'ok');
    assert.deepEqual(seen, ['MEMBER']);
    assert.equal(transactions[0]?.settings.roles, 'MEMBER');
    const none = await runner.execute({ document: '{ adminReport }', caller: newCaller({ roles: [...odd, 'admin'] }) });
    assert.equal(none.outcome, 'notAllowed');
    assert.deepEqual(records, []);
  });

  it('refuses a query without the read scope, whatever the roles', async () => {
    const { runner, transactions } = await setup();
    const result = await runner.execute({ document: '{ notes { id } }', caller: newCaller({ roles: ['MEMBER', 'ADMIN'], scopes: ['notes:write'] }) });
    assert.equal(result.outcome, 'missingScope');
    assert.equal(transactions.length, 0);
  });

  it('refuses a mutation, including a destructive one, without the write scope', async () => {
    const { runner, transactions } = await setup();
    for (const document of [ADD_NOTE, `mutation { removeNote(id: "${newWireId()}") { id } }`]) {
      const result = await runner.execute({ document, caller: newCaller({ scopes: ['notes:read'] }) });
      assert.equal(result.outcome, 'missingScope');
      assert.equal(result.outcome === 'missingScope' && result.scope, 'notes:write');
    }
    assert.equal(transactions.length, 0);
  });

  it("doesn't take another service's scopes, or a scope that only starts like its own", async () => {
    const { runner } = await setup();
    const result = await runner.execute({ document: '{ notes { id } }', caller: newCaller({ scopes: ['other:read', 'notes:readx', 'Notes:read', 'notes:*', 'notes'] }) });
    assert.equal(result.outcome, 'missingScope');
  });
});

describe('operationName', () => {
  const caller = newCaller();

  it('is fine when it is null, or left out, or names the operation', async () => {
    const { runner } = await setup();
    for (const operationName of [null, undefined, 'Q']) {
      const result = await runner.execute({ document: 'query Q { notes { id } }', operationName, caller });
      assert.equal(result.outcome, 'ok', String(operationName));
    }
    const anonymous = await runner.execute({ document: '{ notes { id } }', operationName: null, caller });
    assert.equal(anonymous.outcome, 'ok');
  });

  it('is refused when it is an empty string, which is not the same as left out', async () => {
    const { runner, transactions } = await setup();
    for (const document of ['query Q { notes { id } }', '{ notes { id } }']) {
      const result = await runner.execute({ document, operationName: '', caller });
      assert.equal(result.outcome, 'badInput');
    }
    assert.equal(transactions.length, 0);
  });

  it('is refused when it is not the name of the operation', async () => {
    const { runner } = await setup();
    for (const operationName of ['q', 'Q ', 'notes', 'Other']) {
      const result = await runner.execute({ document: 'query Q { notes { id } }', operationName, caller });
      assert.equal(result.outcome, 'badInput', operationName);
    }
  });

  it('is refused for an anonymous operation when a name is given', async () => {
    const { runner, transactions } = await setup();
    for (const document of ['{ notes { id } }', 'query { notes { id } }', '{ __typename }', '{ __schema { queryType { name } } }']) {
      const result = await runner.execute({ document, operationName: 'notes', caller });
      assert.equal(result.outcome, 'badInput', document);
    }
    assert.equal(transactions.length, 0);
  });

  it('does not choose between two operation definitions: such a document is refused whatever the name', async () => {
    const { runner } = await setup();
    const result = await runner.execute({ document: 'query a { notes { id } } query b { adminReport }', operationName: 'a', caller });
    assert.equal(result.outcome, 'badInput');
  });
});

describe('one root field per document', () => {
  const refused: [string, string, string?][] = [
    ['two root fields', '{ notes { id } adminReport }'],
    ['the same field under two aliases', 'mutation { a: addNote(body: "1", colour: RED) { note { id } } b: addNote(body: "2", colour: RED) { note { id } } }'],
    ['the same field twice', '{ adminReport adminReport }'],
    ['root fields reached through a fragment', 'query { ...Both } fragment Both on Query { notes { id } adminReport }'],
    ['a root field beside a fragment holding another', 'query { adminReport ...One } fragment One on Query { notes { id } }'],
    ['one fragment spread twice', 'query { ...One ...One } fragment One on Query { adminReport }'],
    ['root fields in an inline fragment', '{ ... on Query { notes { id } } adminReport }'],
    ['a skipped root field beside another', '{ notes { id } adminReport @skip(if: true) }'],
    ['a never-included root field beside another', '{ notes { id } adminReport @include(if: false) }'],
    ['__typename beside an operation', '{ __typename adminReport }'],
    ['__typename beside introspection', '{ __typename __schema { queryType { name } } }'],
    ['two operation definitions, one of them named to run', 'query a { notes { id } } query b { adminReport }', 'a'],
    ['a fragment cycle', 'query { ...A } fragment A on Query { ...B } fragment B on Query { ...A }'],
  ];
  for (const [label, document, operationName] of refused) {
    it(`refuses ${label} as bad input, before any handler runs or transaction opens`, async () => {
      const calls: string[] = [];
      const { runner, transactions } = await setup({
        notes: () => (calls.push('notes'), []),
        adminReport: () => (calls.push('adminReport'), 'x'),
        addNote: () => (calls.push('addNote'), { note: note() }),
      });
      const result = await runner.execute({ document, operationName: operationName ?? null, caller: newCaller({ roles: ['MEMBER', 'ADMIN'] }) });
      assert.equal(result.outcome, 'badInput');
      assert.ok((result.response.errors?.length ?? 0) >= 1);
      assert.equal(result.response.data, undefined);
      assert.deepEqual(calls, []);
      assert.equal(transactions.length, 0);
    });
  }

  it('runs one root field, written directly or through fragments, whatever it is named', async () => {
    const { runner, transactions } = await setup();
    const caller = newCaller({ roles: ['MEMBER', 'ADMIN'] });
    for (const document of [
      '{ adminReport }',
      'query { ...One } fragment One on Query { adminReport }',
      '{ ... on Query { adminReport } }',
      'query Named { report: adminReport }',
    ]) {
      const result = await runner.execute({ document, caller });
      assert.equal(result.outcome, 'ok', document);
    }
    assert.equal(transactions.length, 4);
  });

  it('gives a short refusal, quickly, for fragments that each spread the next one twice', () => {
    const depth = 30;
    let document = 'query { ...F0 }\n';
    for (let i = 0; i < depth; i++) document += `fragment F${i} on Query { ...F${i + 1} ...F${i + 1} }\n`;
    document += `fragment F${depth} on Query { adminReport }\n`;
    const started = performance.now();
    const problem = oneOperationProblem(parse(document));
    assert.ok(performance.now() - started < 50);
    assert.equal(typeof problem, 'string');
    assert.ok(problem!.length < 300, problem);
  });

  it('counts a fragment cycle as no root field, quickly, rather than following it', () => {
    const depth = 30;
    let document = 'query { ...F0 }\n';
    for (let i = 0; i < depth; i++) document += `fragment F${i} on Query { ...F${i + 1} ...F${i + 1} }\n`;
    document += `fragment F${depth} on Query { ...F0 }\n`;
    const started = performance.now();
    const problem = oneOperationProblem(parse(document));
    assert.ok(performance.now() - started < 50);
    assert.equal(typeof problem, 'string');
  });

  it('names only the first few root fields of a document with many', () => {
    const document = `{ ${Array.from({ length: 200 }, (_, i) => `a${i}: adminReport`).join(' ')} }`;
    const problem = oneOperationProblem(parse(document));
    assert.match(problem ?? '', /a0: adminReport/);
    assert.doesNotMatch(problem ?? '', /a10: adminReport/);
    assert.ok(problem!.length < 300);
  });

  it('finds no problem in a document with one root field', () => {
    assert.equal(oneOperationProblem(parse('{ adminReport }')), undefined);
    assert.equal(oneOperationProblem(parse('query { ...One } fragment One on Query { adminReport }')), undefined);
  });
});

describe('response keys', () => {
  const caller = newCaller();
  const ADD = 'mutation { addNote(body: "b", colour: RED)';
  const fine: [string, string][] = [
    ['two aliases of one field of one type', '{ notes { a: body b: body } }'],
    ['the field itself and an alias of it', '{ notes { body b: body } }'],
    ['an alias of the field and the field itself, apart', `${ADD} { note { t: body } errors { ... on BodyTaken { note { body } } } } }`],
    ['two different renames in different places', `${ADD} { note { t: body } errors { ... on BodyTaken { note { u: body } } } } }`],
    ['two aliases across fragments', '{ notes { ...A ...B } } fragment A on Note { a: body } fragment B on Note { b: body }'],
    ['an alias in a fragment and the field itself outside it', '{ notes { body ...A } } fragment A on Note { b: body }'],
    ['an alias in an inline fragment and the field itself outside it', '{ notes { body ... on Note { b: body } } }'],
    ['__typename under two response keys', '{ notes { __typename t: __typename } }'],
    ['__typename renamed in one place only', `${ADD} { note { __typename } errors { ... on BodyTaken { note { t: __typename } } } } }`],
    ['two aliases, one of them skipped', '{ notes { a: body b: body @skip(if: true) } }'],
    ['two aliases, one of them never included', '{ notes { a: body b: body @include(if: false) } }'],
    ['two aliases in introspection', '{ __schema { types { a: name b: name } } }'],
    ['an alias in introspection, and the field itself elsewhere', '{ __schema { queryType { n: name } types { name } } }'],
    ['the aliases of a fragment on introspection', '{ __schema { types { ...T } } } fragment T on __Type { a: name b: name }'],
    ['one field under a response key of its own', '{ notes { t: body } }'],
    ['the same rename everywhere', `${ADD} { note { t: body } errors { ... on BodyTaken { note { t: body } } } } }`],
    ['the same rename in a fragment and outside it', '{ notes { t: body ...A } } fragment A on Note { t: body }'],
    ['the field repeated under its own name', '{ notes { body body ... on Note { body } } }'],
    ['__typename renamed the same way everywhere', `${ADD} { note { t: __typename } errors { ... on BodyTaken { note { t: __typename } } } } }`],
    ['fields of different types that share a name, under different keys', '{ __schema { directives { n: name } types { name } } }'],
    ['the same field of one type selected in several places', '{ __schema { queryType { name } mutationType { name } types { name } } }'],
    ['one field with a directive on it', '{ notes { body @skip(if: false) } }'],
  ];
  for (const [what, document] of fine) {
    it(`accepts ${what}`, async () => {
      const { runner } = await setup({ addNote: TAKEN });
      const result = await runner.execute({ document, caller });
      assert.ok(result.outcome === 'ok' || result.outcome === 'declaredError', `${what}: ${result.outcome} ${messageOf(result)}`);
    });
  }

  it('gives one field under each of its keys', async () => {
    const { runner } = await setup({ notes: () => [note()] });
    const result = await runner.execute({ document: '{ notes { a: body body } }', caller });
    assert.deepEqual(plain(result.response), { data: { notes: [{ a: 'b', body: 'b' }] } });
  });

  it('answers a renamed field under its new key', async () => {
    const { runner } = await setup({ notes: () => [note()] });
    const result = await runner.execute({ document: '{ all: notes { text: body } }', caller });
    assert.deepEqual(plain(result.response), { data: { all: [{ text: 'b' }] } });
  });
});

describe('the arguments a handler gets', () => {
  const caller = newCaller();
  const SCALARS = `query ($day: Date, $at: DateTime, $amount: Decimal, $many: [AmountsInput!]) {
    scalarValues(day: $day, at: $at, amount: $amount, many: $many) { day } }`;

  async function argsOf(document: string, variables?: Record<string, unknown>, operation = 'scalarValues'): Promise<Record<string, unknown>> {
    let seen: Record<string, unknown> | undefined;
    const { runner } = await setup({ [operation]: ({ args }) => ((seen = args), operation === 'scalarValues' ? null : []) });
    const result = await runner.execute({ document, variables, caller: newCaller() });
    assert.equal(result.outcome, 'ok', messageOf(result));
    return seen!;
  }

  it('has each ID as a lower-case UUID, in arguments, lists and input objects, whatever case it was sent in', async () => {
    const [a, b, c] = [newWireId(), newWireId(), newWireId()];
    const args = await argsOf(
      'query ($ids: [ID!]!, $pair: IdPair) { echoIds(ids: $ids, pair: $pair) }',
      { ids: [a, b.toUpperCase()], pair: { first: c, second: c.toUpperCase() } },
      'echoIds',
    );
    assert.deepEqual(args, { ids: [decodeId(a), decodeId(b)], pair: { first: decodeId(c), second: decodeId(c) } });
    assert.match(String((args['ids'] as string[])[0]), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('has the same value for every spelling of one ID, from variables and from literals', async () => {
    const wire = newWireId();
    const seen: string[] = [];
    const { runner } = await setup({ echoIds: ({ args }) => (seen.push(JSON.stringify(args)), []) });
    for (const spelling of [wire, wire.toUpperCase(), `${wire.slice(0, 13).toUpperCase()}${wire.slice(13)}`]) {
      for (const request of [
        { document: 'query($ids: [ID!]!, $p: IdPair) { echoIds(ids: $ids, pair: $p) }', variables: { ids: [spelling], p: { first: spelling } } },
        { document: `{ echoIds(ids: ["${spelling}"], pair: { first: "${spelling}" }) }` },
      ]) {
        assert.equal((await runner.execute({ ...request, caller })).outcome, 'ok');
      }
    }
    assert.equal(new Set(seen).size, 1);
    assert.deepEqual(JSON.parse(seen[0]!), { ids: [decodeId(wire)], pair: { first: decodeId(wire) } });
  });

  it('has a single ID where a list is expected as a list of one, as GraphQL does', async () => {
    const a = newWireId();
    assert.deepEqual(await argsOf(`{ echoIds(ids: "${a}") }`, undefined, 'echoIds'), { ids: [decodeId(a)] });
  });

  it('has a DateTime in UTC, ending in Z, without the trailing zeros of its fraction', async () => {
    const cases: [string, string][] = [
      ['2026-12-01T09:30:00.500+01:00', '2026-12-01T08:30:00.5Z'],
      ['2026-12-01T09:30:00.000Z', '2026-12-01T09:30:00Z'],
      ['2026-12-01T00:30:00+05:45', '2026-11-30T18:45:00Z'],
      ['2026-12-01T09:30:00.123456789-02:00', '2026-12-01T11:30:00.123456789Z'],
      ['2026-12-01t09:30:00z', '2026-12-01T09:30:00Z'],
    ];
    for (const [sent, expected] of cases) {
      assert.deepEqual(await argsOf(SCALARS, { at: sent }), { at: expected }, sent);
      assert.deepEqual(await argsOf(`{ scalarValues(at: "${sent}") { day } }`), { at: expected }, sent);
    }
  });

  it('has a Decimal as a plain decimal string with its scale kept, and no plus, extra leading zeros or negative zero', async () => {
    const cases: [string, string][] = [['007.10', '7.10'], ['+1.50', '1.50'], ['-0', '0'], ['-0.00', '0.00'], ['12.50', '12.50'], ['0012', '12'], ['-1.5', '-1.5']];
    for (const [sent, expected] of cases) assert.deepEqual(await argsOf(SCALARS, { amount: sent }), { amount: expected }, sent);
  });

  it('has a Date as YYYY-MM-DD', async () => {
    assert.deepEqual(await argsOf(SCALARS, { day: '2024-02-29' }), { day: '2024-02-29' });
  });

  it('has the scalars normalised inside a list of input objects too', async () => {
    const args = await argsOf(SCALARS, { many: [{ day: '2024-02-29', at: '2026-01-01T00:00:00-05:00', amount: '-0' }, { amount: '+3' }] });
    assert.deepEqual(args, { many: [{ day: '2024-02-29', at: '2026-01-01T05:00:00Z', amount: '0' }, { amount: '3' }] });
  });

  it('has no entry for an argument the caller left out, and an entry of null for one given as null', async () => {
    assert.deepEqual(await argsOf(SCALARS, {}), {});
    assert.deepEqual(await argsOf('{ scalarValues { day } }'), {});
    assert.deepEqual(await argsOf(SCALARS, { day: null, amount: '1' }), { day: null, amount: '1' });
    const args = await argsOf('{ echoIds(ids: []) }', undefined, 'echoIds');
    assert.equal(Object.hasOwn(args, 'pair'), false);
  });

  it('has no idempotencyKey, whether the caller left it out or sent it as null', async () => {
    const seen: Record<string, unknown>[] = [];
    const { runner } = await setup({ addNote: ({ args }) => (seen.push(args), { note: note() }) });
    const withNull = 'mutation ($k: String) { addNote(body: "b", colour: RED, idempotencyKey: $k) { note { id } } }';
    assert.equal((await runner.execute({ document: ADD_NOTE, caller })).outcome, 'ok');
    assert.equal((await runner.execute({ document: withNull, variables: { k: null }, caller })).outcome, 'ok');
    assert.equal((await runner.execute({ document: withNull, caller })).outcome, 'ok');
    assert.deepEqual(seen, [{ body: 'b', colour: 'RED' }, { body: 'b', colour: 'RED' }, { body: 'b', colour: 'RED' }]);
  });

  it('does not take an idempotencyKey for a mutation declared idempotent', async () => {
    const { runner } = await setup();
    const document = `mutation { markNoteRead(id: "${newWireId()}", idempotencyKey: "k") { id } }`;
    const result = await runner.execute({ document, caller });
    assert.equal(result.outcome, 'badInput');
  });

  it('has an enum as its name', async () => {
    const seen: unknown[] = [];
    const { runner } = await setup({ addNote: ({ args }) => (seen.push(args['colour']), { note: note() }) });
    await runner.execute({ document: ADD_NOTE.replace('RED', 'BLUE'), caller });
    assert.deepEqual(seen, ['BLUE']);
  });
});

describe('the caller a handler gets', () => {
  it('has the userId and tenantId as lower-case UUIDs and the declared roles in schema order, and nothing else', async () => {
    let seen: unknown;
    const { runner } = await setup({ notes: ({ caller }) => ((seen = plain(caller)), []) });
    const caller = newCaller({ roles: ['ADMIN', 'MEMBER', 'GUEST'] });
    await runner.execute({ document: '{ notes { id } }', caller: { ...caller, userId: caller.userId.toUpperCase(), tenantId: caller.tenantId.toUpperCase() } });
    assert.deepEqual(seen, { userId: decodeId(caller.userId), tenantId: decodeId(caller.tenantId), roles: ['MEMBER', 'ADMIN'] });
  });

  it('is made for the call alone: what one handler does to it changes nothing for the next call', async () => {
    const seen: unknown[] = [];
    const attempt = (change: () => void) => {
      try {
        change();
      } catch {
        // A handler that is not let change it has changed nothing, which is as good.
      }
    };
    let first = true;
    const { runner, transactions } = await setup({
      notes: ({ caller }) => {
        seen.push(plain(caller));
        if (first) {
          first = false;
          attempt(() => ((caller as { userId: string }).userId = 'changed'));
          attempt(() => ((caller as { tenantId: string }).tenantId = 'changed'));
          attempt(() => (caller.roles as string[]).push('ADMIN'));
          attempt(() => ((caller.roles as string[]).length = 0));
        }
        return [];
      },
    });
    const caller = newCaller();
    for (let i = 0; i < 2; i++) assert.equal((await runner.execute({ document: '{ notes { id } }', caller })).outcome, 'ok');
    const expected = { userId: decodeId(caller.userId), tenantId: decodeId(caller.tenantId), roles: ['MEMBER'] };
    assert.deepEqual(seen, [expected, expected]);
    assert.deepEqual(transactions[0]!.settings, transactions[1]!.settings);
    assert.equal(transactions[1]!.settings.roles, 'MEMBER');
  });

  it('is a copy of its own for two calls running at once', async () => {
    const roleLists: string[][] = [];
    const { runner } = await setup({
      notes: async ({ caller }) => {
        (caller.roles as string[]).push('CHANGED');
        await new Promise((resolve) => setImmediate(resolve));
        roleLists.push([...caller.roles]);
        return [];
      },
    });
    const caller = newCaller();
    const results = await Promise.all([runner.execute({ document: '{ notes { id } }', caller }), runner.execute({ document: '{ notes { id } }', caller })]);
    assert.ok(results.every((r) => r.outcome === 'ok'));
    assert.deepEqual(roleLists, [['MEMBER', 'CHANGED'], ['MEMBER', 'CHANGED']]);
  });
});

describe('transactions', () => {
  it('runs a query read-only and a mutation read-write, with the caller as UUIDs', async () => {
    const caller = newCaller();
    const { runner, transactions } = await setup({ addNote: () => ({ note: note() }) });
    await runner.execute({ document: '{ notes { id } }', caller });
    await runner.execute({ document: ADD_NOTE, caller });
    assert.deepEqual(transactions.map((t) => t.mode), ['read only', 'read write']);
    assert.deepEqual(
      { ...transactions[0]?.settings, searchPath: undefined },
      { searchPath: undefined, tenantId: decodeId(caller.tenantId), userId: decodeId(caller.userId), roles: 'MEMBER' },
    );
    assert.deepEqual(transactions.map((t) => t.outcome), ['committed', 'committed']);
  });

  it('opens one transaction for each call that runs a handler, and none for a call that is refused', async () => {
    const { runner, transactions } = await setup();
    await runner.execute({ document: '{ notes { id } }', caller: newCaller() });
    await runner.execute({ document: '{ nope }', caller: newCaller() });
    await runner.execute({ document: '{ adminReport }', caller: newCaller() });
    assert.equal(transactions.length, 1);
  });

  it('rolls back and returns the payload when the handler returns a declared error', async () => {
    const { runner, transactions } = await setup({ addNote: TAKEN });
    const result = await runner.execute({
      document: 'mutation { addNote(body: "b", colour: RED) { note { id } errors { __typename ... on BodyTaken { message note { body } } } } }',
      caller: newCaller(),
    });
    assert.equal(result.outcome, 'declaredError');
    assert.deepEqual(plain(result.response), {
      data: { addNote: { note: null, errors: [{ __typename: 'BodyTaken', message: 'taken', note: { body: 'b' } }] } },
    });
    assert.equal(transactions[0]?.outcome, 'rolled back');
  });

  it('commits when the errors list is empty or left out', async () => {
    for (const returned of [{ note: note() }, { note: note(), errors: [] }]) {
      const { runner, transactions } = await setup({ addNote: () => returned });
      const result = await runner.execute({ document: 'mutation { addNote(body: "b", colour: BLUE) { errors { __typename } } }', caller: newCaller() });
      assert.equal(result.outcome, 'ok');
      assert.deepEqual(plain(result.response), { data: { addNote: { errors: [] } } });
      assert.equal(transactions[0]?.outcome, 'committed');
    }
  });

  it('answers a null for a nullable entity as not found', async () => {
    const { runner } = await setup({ note: () => null });
    const result = await runner.execute({ document: `{ note(id: "${newWireId()}") { id } }`, caller: newCaller() });
    assert.equal(result.outcome, 'notFound');
  });

  it('masks an unexpected failure, rolls back, and logs the cause without its message', async () => {
    const { runner, transactions, records } = await setup({
      addNote: () => {
        throw Object.assign(new Error('duplicate key value violates unique constraint "note_body_key"'), { code: '23505', constraint_name: 'note_body_key' });
      },
    });
    const result = await runner.execute({ document: ADD_NOTE, caller: newCaller() });
    assert.equal(result.outcome, 'internal');
    assert.deepEqual(plain(result.response), { errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
    assert.doesNotMatch(JSON.stringify(result), /note_body_key|23505|duplicate|stack/);
    assert.equal(transactions[0]?.outcome, 'rolled back');
    assert.equal(records.length, 1);
    assert.equal(records[0]!.operation, 'addNote');
    assert.doesNotMatch(JSON.stringify(records[0]), /note_body_key|23505|duplicate/);
  });

  it('masks a transaction the tenant guard finds no longer confined, rolls it back, and logs the cause', async () => {
    const { runner, transactions, records } = await setup({ addNote: () => ({ note: note() }) }, { endState: (state) => ({ ...state, tenant_id: newId() }) });
    const result = await runner.execute({ document: ADD_NOTE, caller: newCaller() });
    assert.equal(result.outcome, 'internal');
    assert.equal(transactions[0]?.outcome, 'rolled back');
    assert.equal(records.length, 1);
    assert.equal(records[0]!.operation, 'addNote');
    assert.equal(records[0]!.errors[0]!.type, 'TenantTransactionError');
    assert.equal(typeof records[0]!.errors[0]!.code, 'string');
  });

  it("treats a declared error the payload doesn't declare as an unexpected failure", async () => {
    const { runner, transactions, records } = await setup({ addNote: () => ({ note: null, errors: [{ __typename: 'NotFound', message: 'no' }] }) });
    const result = await runner.execute({ document: ADD_NOTE, caller: newCaller() });
    assert.equal(result.outcome, 'internal');
    assert.equal(transactions[0]?.outcome, 'rolled back');
    assert.equal(records[0]!.resultPath, 'addNote.errors[0]');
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
      const result = await runner.execute({ document: ADD_NOTE, caller: newCaller() });
      assert.equal(result.outcome, 'internal', label);
      assert.equal(transactions[0]?.outcome, 'rolled back', label);
    }
  });
});

describe('a handler that ended the transaction itself', () => {
  // The SQLSTATE for no such savepoint: the runner's savepoint is not in the transaction there now.
  const ended = () => {
    throw Object.assign(new Error('no such savepoint'), { code: '3B001' });
  };
  const outcomes: [string, Handler, string][] = [
    ['a declared error', TAKEN, ADD_NOTE],
    ['a refusal of its arguments', () => { throw new BadInputError('no'); }, ADD_NOTE],
    ['not found', () => null, `{ note(id: "${newWireId()}") { id } }`],
  ];
  for (const [what, handler, document] of outcomes) {
    it(`is internal with the reason transaction_ended, not ${what}`, async () => {
      const { runner, transactions, records } = await setup({ addNote: handler, note: handler }, { onRollbackToSavepoint: ended });
      const result = await runner.execute({ document, caller: newCaller() });
      assert.equal(result.outcome, 'internal');
      assert.equal(transactions[0]?.outcome, 'rolled back');
      assert.equal(records.length, 1);
      assert.equal(records[0]!.errors[0]!.type, 'TenantTransactionError');
      assert.equal(records[0]!.errors[0]!.code, 'transaction_ended');
    });
  }

  it('is internal, with the error that stopped the check, when the check gets no clear answer', async () => {
    const { runner, records } = await setup(
      { addNote: TAKEN },
      { onRollbackToSavepoint: () => { throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }); } },
    );
    const result = await runner.execute({ document: ADD_NOTE, caller: newCaller() });
    assert.equal(result.outcome, 'internal');
    assert.equal(records.length, 1);
    assert.equal(records[0]!.errors[0]!.code, 'ECONNRESET');
  });

  it('lets the outcome stand when the transaction is still the one the runner opened, as after a failed query', async () => {
    const { runner } = await setup({ addNote: TAKEN });
    assert.equal((await runner.execute({ document: ADD_NOTE, caller: newCaller() })).outcome, 'declaredError');
  });

  it('is not checked for a call that ends as ok', async () => {
    const { runner, records } = await setup({ notes: () => [] }, { onRollbackToSavepoint: ended });
    const query = await runner.execute({ document: '{ notes { id } }', caller: newCaller() });
    assert.equal(query.outcome, 'ok');
    assert.deepEqual(records, []);
  });
});

describe('a handler refusing its arguments as bad input', () => {
  it('comes out as bad input with its message, rolls the transaction back, and is not logged as a failure', async () => {
    const { runner, transactions, records } = await setup({
      addNote: async ({ tx }) => {
        await tx`insert into note (body) values ('written first')`;
        throw new BadInputError('The body must not be blank.');
      },
      notes: () => {
        throw new BadInputError('Not that way.');
      },
    });
    const mutation = await runner.execute({ document: 'mutation { addNote(body: " ", colour: RED) { note { id } } }', caller: newCaller() });
    assert.equal(mutation.outcome, 'badInput');
    assert.equal(messageOf(mutation), 'The body must not be blank.');
    const [error] = mutation.response.errors!;
    assert.equal(error!.message, 'The body must not be blank.');
    assert.equal(error!.extensions.code, 'BAD_USER_INPUT');
    const query = await runner.execute({ document: '{ notes { id } }', caller: newCaller() });
    assert.equal(query.outcome, 'badInput');
    assert.equal(messageOf(query), 'Not that way.');
    assert.deepEqual(transactions.map((t) => [t.mode, t.outcome]), [['read write', 'rolled back'], ['read only', 'rolled back']]);
    assert.deepEqual(records, []);
  });

  it('only for an error made by BadInputError: one that merely carries the code is an unexpected failure', async () => {
    const { runner, records } = await setup({
      notes: () => {
        throw new GraphQLError('looks like bad input', { extensions: { code: 'BAD_USER_INPUT' } });
      },
    });
    const result = await runner.execute({ document: '{ notes { id } }', caller: newCaller() });
    assert.equal(result.outcome, 'internal');
    assert.equal(messageOf(result), 'Unexpected error.');
    assert.equal(records.length, 1);
  });

  it('is also bad input when it is thrown by a handler that returns a promise', async () => {
    const { runner } = await setup({ adminReport: async () => { throw new BadInputError('async refusal'); } });
    const result = await runner.execute({ document: '{ adminReport }', caller: newCaller({ roles: ['ADMIN'] }) });
    assert.equal(result.outcome, 'badInput');
    assert.equal(messageOf(result), 'async refusal');
  });
});

describe('logFailure', () => {
  it('is called once for each internal outcome, and for no other outcome', async () => {
    const { runner, records } = await setup({
      addNote: TAKEN,
      note: () => null,
      adminReport: () => { throw new BadInputError('no'); },
      notes: () => { throw new Error('boom'); },
    });
    const member = newCaller();
    const admin = newCaller({ roles: ['ADMIN'] });
    const calls: [string, ExecuteRequest, string][] = [
      ['ok', { document: '{ __typename }', caller: member }, 'ok'],
      ['declaredError', { document: ADD_NOTE, caller: member }, 'declaredError'],
      ['notFound', { document: `{ note(id: "${newWireId()}") { id } }`, caller: member }, 'notFound'],
      ['badInput', { document: '{ nope }', caller: member }, 'badInput'],
      ['badInput from a handler', { document: '{ adminReport }', caller: admin }, 'badInput'],
      ['missingScope', { document: '{ notes { id } }', caller: newCaller({ scopes: [] }) }, 'missingScope'],
      ['notAllowed', { document: '{ adminReport }', caller: member }, 'notAllowed'],
      ['internal', { document: '{ notes { id } }', caller: member }, 'internal'],
      ['internal from a caller', { document: '{ notes { id } }', caller: undefined as never }, 'internal'],
    ];
    for (const [label, request, outcome] of calls) {
      const before = records.length;
      const result = await runner.execute(request);
      assert.equal(result.outcome, outcome, label);
      assert.equal(records.length - before, outcome === 'internal' ? 1 : 0, label);
    }
    assert.equal(records.length, 2);
  });

  it('is told the operation by its name in the schema, never by a name from the document', async () => {
    const { runner, records } = await setup({ notes: () => { throw new Error('boom'); } });
    await runner.execute({ document: 'query Spoof { everything: notes { id } }', caller: newCaller() });
    assert.equal(records[0]!.operation, 'notes');
  });

  it('is told where a value that does not fit the schema is, by its path', async () => {
    const { runner, records } = await setup({ addNote: () => ({ note: { ...note(), colour: 'GREEN' } }) });
    await runner.execute({ document: ADD_NOTE, caller: newCaller() });
    assert.equal(records[0]!.resultPath, 'addNote.note.colour');
  });

  it('is ignored when it throws', async () => {
    const { sql } = fakeSql();
    const runner = await createCommandRunner({
      ...fixtureDefinition('notes'),
      handlers: { ...notesHandlers, notes: () => { throw new Error('boom'); } },
      sql,
      logFailure: () => { throw new Error('the log is down'); },
    });
    const result = await runner.execute({ document: '{ notes { id } }', caller: newCaller() });
    assert.equal(result.outcome, 'internal');
    assert.equal(messageOf(result), 'Unexpected error.');
  });

  it('is ignored when it returns a promise that rejects, and no rejection goes unhandled', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const { sql } = fakeSql();
      const runner = await createCommandRunner({
        ...fixtureDefinition('notes'),
        handlers: { ...notesHandlers, notes: () => { throw new Error('boom'); } },
        sql,
        logFailure: (() => Promise.reject(new Error('the log is down'))) as never,
      });
      const result = await runner.execute({ document: '{ notes { id } }', caller: newCaller() });
      assert.equal(result.outcome, 'internal');
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('is never waited for', async () => {
    const { sql } = fakeSql();
    const runner = await createCommandRunner({
      ...fixtureDefinition('notes'),
      handlers: { ...notesHandlers, notes: () => { throw new Error('boom'); } },
      sql,
      logFailure: (() => new Promise(() => {})) as never,
    });
    const result = await runner.execute({ document: '{ notes { id } }', caller: newCaller() });
    assert.equal(result.outcome, 'internal');
  });

  it('writes the record to console.error when none is given', async () => {
    const written = mock.method(console, 'error', () => {});
    try {
      const { sql } = fakeSql();
      const runner = await createCommandRunner({ ...fixtureDefinition('notes'), handlers: { ...notesHandlers, notes: () => { throw new Error('boom'); } }, sql });
      await runner.execute({ document: '{ notes { id } }', caller: newCaller() });
      await runner.execute({ document: '{ nope }', caller: newCaller() });
      assert.equal(written.mock.callCount(), 1);
      assert.match(String(written.mock.calls[0]!.arguments.join(' ')), /"operation":"notes"/);
    } finally {
      written.mock.restore();
    }
  });
});
