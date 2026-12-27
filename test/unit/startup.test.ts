// createCommandRunner's start: what it checks before and without a database,
// and the arguments it refuses before anything runs. The tables
// it looks at are tested against a real database in test/db.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TenantWallError } from 'pg-tenant-guard';
import { createCommandRunner, ServiceDefinitionError, StartupCheckError, type Handler } from '../../src/index.ts';
import { definitionOf, fixtureDefinition } from '../support/definitions.ts';
import { fakeSql, memoryLog, type FakeSqlOptions } from '../support/fake-sql.ts';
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

describe('the tables the runner needs', () => {
  const start = async (tables: FakeSqlOptions['tables'], schema: string) => {
    const definition = definitionOf(schema);
    return createCommandRunner({ ...definition, sql: fakeSql({ tables }).sql, handlers: { q: () => 1, ...(schema === query ? {} : { m: () => 1 }) } });
  };
  const query = `type Query { q: Int ${R} }`;
  const keyed = `${query} type Mutation { m: Int ${W} }`;
  const unkeyed = `${query} type Mutation { m: Int @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER]) }`;
  const refusedAs = (reason: string) => (error: unknown) => error instanceof StartupCheckError && error.reason === reason && error.name === 'StartupCheckError';

  it('are none for a service that only reads', async () => {
    await start({ idempotency_key: undefined, operation_run: undefined }, query);
  });

  it('are the key table when a mutation takes a key, and the run table whenever there is a mutation', async () => {
    await start({ idempotency_key: undefined }, unkeyed);
    await assert.rejects(start({ idempotency_key: undefined }, keyed), refusedAs('key_table_unusable'));
    await assert.rejects(start({ operation_run: undefined }, unkeyed), refusedAs('run_table_unusable'));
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
