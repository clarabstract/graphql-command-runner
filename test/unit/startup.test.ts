// createCommandRunner's start: what it checks before and without a database,
// and the arguments it refuses before anything runs. The named connection and
// the key table are tested against a real database in test/db.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TenantWallError } from 'pg-tenant-guard';
import { createCommandRunner, ServiceDefinitionError, StartupCheckError, type CommandRunnerOptions, type Handler } from '../../src/index.ts';
import { definitionOf, fixtureDefinition } from '../support/definitions.ts';
import { fakeSql, memoryLog } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

const R = '@allow(roles: [MEMBER])';
const W = '@effect(kind: WRITE) @allow(roles: [MEMBER])';

const notes = fixtureDefinition('notes');
const NOTE_OPERATIONS = ['notes', 'note', 'transactionSettings', 'writeFromQuery', 'adminReport', 'echoIds', 'scalarValues', 'addNote', 'addNoteThenRefuse', 'addNoteThenThrow', 'addNoteBadResult', 'addNoteTwice', 'removeNote', 'markNoteRead'];
const noteHandlers: Record<string, Handler> = Object.fromEntries(NOTE_OPERATIONS.map((name) => [name, () => null]));

describe('createCommandRunner', () => {
  it('starts when every operation has exactly one handler, and logs nothing', async () => {
    const { sql } = fakeSql();
    const log = memoryLog();
    const runner = await createCommandRunner({ ...notes, handlers: noteHandlers, sql, logFailure: log.logFailure });
    assert.deepEqual(
      runner.service.operations.map((op) => op.name),
      NOTE_OPERATIONS,
    );
    assert.deepEqual(log.records, []);
  });

  it('checks the definition before it uses the database', async () => {
    const { sql, transactions } = fakeSql();
    await assert.rejects(
      createCommandRunner({ ...notes, name: 'Notes', handlers: noteHandlers, sql }),
      (error: unknown) => error instanceof ServiceDefinitionError && error.problems.some((p) => p.check === 'service_name_invalid' && p.object === 'Notes'),
    );
    assert.equal(transactions.length, 0);
  });

  it('rejects with the tenant wall’s own error, unchanged, when the login can see past the wall', async () => {
    const { sql } = fakeSql({ wallGaps: [{ check_name: 'login_bypasses_rls', object: 'service', detail: null }] });
    await assert.rejects(
      createCommandRunner({ ...notes, handlers: noteHandlers, sql }),
      (error: unknown) => error instanceof TenantWallError && error.message.includes('BYPASSRLS'),
    );
  });
});

describe('wallCheck', () => {
  const base = (): CommandRunnerOptions => ({ ...notes, handlers: noteHandlers, sql: fakeSql().sql });

  async function notNamed(wallCheck: unknown) {
    const { sql, transactions } = fakeSql();
    await assert.rejects(
      createCommandRunner({ ...base(), sql, wallCheck } as CommandRunnerOptions),
      (error: unknown) => error instanceof StartupCheckError && error.reason === 'connection_not_named' && error.name === 'StartupCheckError',
      JSON.stringify(wallCheck) ?? 'undefined',
    );
    assert.equal(transactions.length, 0, 'the check did not fall back to sql');
  }

  it('refuses a wallCheck property that is undefined, null or not an object', async () => {
    for (const wallCheck of [undefined, null, 5, 'postgres://user@host/db', true, []]) await notNamed(wallCheck);
  });

  it('refuses a wallCheck whose connectionUrl is missing, undefined, empty, only white space or not a string', async () => {
    for (const wallCheck of [{}, { connectionUrl: undefined }, { connectionUrl: '' }, { connectionUrl: '  ' }, { connectionUrl: '\t\n' }, { connectionUrl: 5 }, { connectionUrl: null }, { connectionUrl: ['postgres://x'] }]) {
      await notNamed(wallCheck);
    }
  });

  it('checks on sql when options has no wallCheck property at all', async () => {
    const { sql } = fakeSql();
    const options: CommandRunnerOptions = { ...notes, handlers: noteHandlers, sql };
    assert.ok(!('wallCheck' in options));
    assert.ok(await createCommandRunner(options));
  });

  it('puts the definition’s problems before a wallCheck that names nothing', async () => {
    const { sql, transactions } = fakeSql();
    await assert.rejects(
      createCommandRunner({ ...notes, name: 'Notes', handlers: noteHandlers, sql, wallCheck: {} as never }),
      (error: unknown) => error instanceof ServiceDefinitionError,
    );
    assert.equal(transactions.length, 0);
  });

  it('refuses a URL that is no postgres URL as connection_failed, without repeating it', async () => {
    const { sql, transactions } = fakeSql();
    const url = 'not-a-url-user:hunter2@somewhere/db';
    await assert.rejects(createCommandRunner({ ...base(), sql, wallCheck: { connectionUrl: url } }), (error: unknown) => {
      assert.ok(error instanceof StartupCheckError);
      assert.equal(error.reason, 'connection_failed');
      assert.ok(!error.message.includes('hunter2') && !error.message.includes('somewhere'), error.message);
      assert.ok(!JSON.stringify(Object.values(error)).includes('hunter2'));
      return true;
    });
    assert.equal(transactions.length, 0);
  });
});

describe('arguments refused before anything runs', () => {
  const sdl = `
    type Query { count(after: Int): Int ${R} echo(text: String, tags: [Tag!], after: Cursor): Int ${R} }
    input Tag { name: String! labels: [String!] }
    type Mutation {
      add(n: Int!): Int ${W}
      set(n: Int!): Int @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER])
    }`;
  const caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['svc:read', 'svc:write'] };

  async function start() {
    const { sql, transactions } = fakeSql();
    const calls: string[] = [];
    const call = (name: string) => () => (calls.push(name), 1);
    const runner = await createCommandRunner({
      ...definitionOf(sdl),
      name: 'svc',
      sql,
      handlers: { count: call('count'), echo: call('echo'), add: call('add'), set: call('set') },
    });
    return { runner, calls, transactions };
  }

  it('refuses an idempotencyKey on a query or an idempotent mutation as badInput', async () => {
    const { runner, calls, transactions } = await start();
    for (const document of ['{ count(idempotencyKey: "k") }', 'mutation { set(n: 1, idempotencyKey: "k") }']) {
      const result = await runner.execute({ document, caller });
      assert.equal(result.outcome, 'badInput', document);
    }
    assert.deepEqual(calls, []);
    assert.equal(transactions.length, 0);
  });

  it('refuses an empty key, one over 255 characters or one holding a NUL', async () => {
    const { runner, calls, transactions } = await start();
    const document = 'mutation ($k: String) { add(n: 1, idempotencyKey: $k) }';
    for (const key of ['', 'k'.repeat(256), 'a\u0000b']) {
      const result = await runner.execute({ document, variables: { k: key }, caller });
      assert.equal(result.outcome, 'badInput', JSON.stringify(key.length));
      assert.equal(result.response.errors?.[0]?.extensions.code, 'BAD_USER_INPUT');
    }
    const written = await runner.execute({ document: `mutation { add(n: 1, idempotencyKey: "${'k'.repeat(256)}") }`, caller });
    assert.equal(written.outcome, 'badInput');
    assert.deepEqual(calls, []);
    assert.equal(transactions.length, 0);
  });

  it('refuses a NUL anywhere in text, in a variable or written in the document', async () => {
    const { runner, calls, transactions } = await start();
    const document = 'query ($text: String, $tags: [Tag!], $after: Cursor) { echo(text: $text, tags: $tags, after: $after) }';
    const bad: Record<string, unknown>[] = [
      { text: 'a\u0000b' },
      { tags: [{ name: 'ok' }, { name: '\u0000' }] },
      { tags: [{ name: 'ok', labels: ['x', 'y\u0000'] }] },
      { after: 'c\u0000' },
    ];
    for (const variables of bad) {
      const result = await runner.execute({ document, variables, caller });
      assert.equal(result.outcome, 'badInput', JSON.stringify(variables));
    }
    assert.equal((await runner.execute({ document: '{ echo(text: "a\\u0000b") }', caller })).outcome, 'badInput');
    assert.deepEqual(calls, []);
    assert.equal(transactions.length, 0);
    const fine = await runner.execute({ document, variables: { text: 'fine', tags: [{ name: 'n', labels: ['l'] }] }, caller });
    assert.equal(fine.outcome, 'ok');
    assert.deepEqual(calls, ['echo']);
  });
});
