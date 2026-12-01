import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createCommandRunner, loadTypeDefs, notBuilt, ServiceDefinitionError, TenantWallError } from '../../src/index.ts';
import { SCHEMA_FILES, handlers } from '../fixtures/notes/service.ts';
import { fakeSql, memoryLogger } from '../support/fake-sql.ts';

const framework = await readFile(SCHEMA_FILES[0]!, 'utf8');

function problemsOf(error: unknown): readonly string[] {
  assert.ok(error instanceof ServiceDefinitionError, `expected a ServiceDefinitionError, got ${String(error)}`);
  return error.problems;
}

async function refusal(options: Partial<Parameters<typeof createCommandRunner>[0]>): Promise<readonly string[]> {
  const { sql, transactions } = fakeSql();
  try {
    await createCommandRunner({ typeDefs: await loadTypeDefs(SCHEMA_FILES), handlers, sql, serviceName: 'notes', logger: memoryLogger(), ...options });
  } catch (error) {
    assert.equal(transactions.length, 0);
    return problemsOf(error);
  }
  assert.fail('the runner started');
}

describe('createCommandRunner refuses to start', () => {
  it('starts when every operation has exactly one handler', async () => {
    const { sql } = fakeSql();
    const logger = memoryLogger();
    const runner = await createCommandRunner({ typeDefs: await loadTypeDefs(SCHEMA_FILES), handlers, sql, serviceName: 'notes', logger });
    assert.ok(runner.operations.some((op) => op.name === 'addNote' && op.kind === 'mutation'));
    assert.ok(logger.entries.some((e) => e.level === 'warn' && e.message.includes('archiveNote')), 'stand-ins are named at startup');
  });

  it('naming every operation that has no handler, and every handler with no operation, at once', async () => {
    const { notes: _n, addNote: _a, removeNote: _r, ...rest } = handlers;
    const problems = await refusal({ handlers: { ...rest, addNotes: () => null, listNotes: () => null } });
    const text = problems.join('\n');
    for (const name of ['notes', 'addNote', 'removeNote']) assert.match(text, new RegExp(`no handler: .*\\b${name}\\b`));
    for (const name of ['addNotes', 'listNotes']) assert.match(text, new RegExp(`no operation in the schema: .*\\b${name}\\b`));
  });

  it('when a handler is not a function', async () => {
    const problems = await refusal({ handlers: { ...handlers, notes: 'select * from note' as never } });
    assert.ok(problems.some((p) => p.includes('handler for notes is not a function')));
  });

  it('when an operation has no @allow', async () => {
    const schema = `
      type Query { a: String @allow(roles: [MEMBER]) b: String }
      enum Role { MEMBER }`;
    const problems = await refusal({ typeDefs: [framework, schema], handlers: { a: () => '', b: () => '' } });
    assert.deepEqual(problems, ['b has no @allow, so no role may call it']);
  });

  it('when an operation allows no roles at all', async () => {
    const schema = `
      type Query { a: String @allow(roles: []) }
      enum Role { MEMBER }`;
    const problems = await refusal({ typeDefs: [framework, schema], handlers: { a: () => '' } });
    assert.deepEqual(problems, ['a allows no roles']);
  });

  it('when @allow names a role the schema does not declare', async () => {
    const schema = `
      type Query { a: String @allow(roles: [OWNER]) }
      enum Role { MEMBER }`;
    const problems = await refusal({ typeDefs: [framework, schema], handlers: { a: () => '' } });
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /^a has an invalid @allow/);
  });

  it('when the schema has subscriptions', async () => {
    const schema = `
      type Query { a: String @allow(roles: [MEMBER]) }
      type Subscription { changes: String @allow(roles: [MEMBER]) }
      enum Role { MEMBER }`;
    const problems = await refusal({ typeDefs: [framework, schema], handlers: { a: () => '', changes: () => '' } });
    assert.ok(problems.some((p) => p.startsWith("subscriptions aren't supported")));
  });

  it("when the framework declarations aren't included", async () => {
    const schema = await readFile(SCHEMA_FILES[1]!, 'utf8');
    const problems = await refusal({ typeDefs: [schema] });
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /doesn't build/);
  });

  it('when the service name is missing or has a colon', async () => {
    for (const serviceName of ['', 'notes:v1', 'my notes']) {
      const problems = await refusal({ serviceName });
      assert.ok(problems.some((p) => p.startsWith('serviceName')));
    }
  });

  it('when a stand-in is the only thing missing a real handler, it still counts as a handler', async () => {
    const { sql } = fakeSql();
    await createCommandRunner({
      typeDefs: await loadTypeDefs(SCHEMA_FILES),
      handlers: Object.fromEntries(Object.keys(handlers).map((k) => [k, notBuilt()])),
      sql,
      serviceName: 'notes',
      logger: memoryLogger(),
    });
  });

  it('when the database login can see past the wall', async () => {
    const { sql } = fakeSql();
    (sql as unknown as { unsafe: () => Promise<unknown[]> }).unsafe = async () => [
      { check_name: 'login_bypasses_rls', object: 'service', detail: null },
    ];
    await assert.rejects(
      createCommandRunner({ typeDefs: await loadTypeDefs(SCHEMA_FILES), handlers, sql, serviceName: 'notes', logger: memoryLogger() }),
      (error: unknown) => error instanceof TenantWallError && error.message.includes('BYPASSRLS'),
    );
  });
});
