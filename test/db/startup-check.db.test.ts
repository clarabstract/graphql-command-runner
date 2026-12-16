// The startup check's named connection, time limit and key table check. The
// tenant wall itself is pg-tenant-guard's, and is tested there.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { Sql } from 'postgres';
import { IDEMPOTENCY_KEY_TABLE_SQL, StartupCheckError, type StartupCheckFailure } from '../../src/index.ts';
import { checkDatabase } from '../../src/startup-check.ts';
import { notesTable } from '../fixtures/notes/service.ts';
import { ROLES, clusterSql, createTestDatabase, type TestDatabase } from '../support/cluster.ts';
import { KEY_TABLE_GRANT, NOTES_MIGRATION, createNotesDatabase, type NotesDatabase } from '../support/notes-database.ts';

/** Passes for a `StartupCheckError` with this reason that gives away nothing of the connection. */
const refusal = (reason: StartupCheckFailure, message = /./) => (error: unknown) => {
  assert.ok(error instanceof StartupCheckError, String(error));
  assert.equal(error.reason, reason, error.message);
  assert.match(error.message, message);
  assert.doesNotMatch(JSON.stringify({ ...error, message: error.message, stack: error.stack }), /hunter2|postgres:\/\/\w/);
  assert.equal(error.cause, undefined);
  return true;
};

describe('a named connection for the startup check', () => {
  let notes: NotesDatabase;
  let elsewhere: TestDatabase;
  const other = 'other_service_login';

  before(async () => {
    notes = await createNotesDatabase('named');
    elsewhere = await createTestDatabase('named_elsewhere');
    await elsewhere.migrate(NOTES_MIGRATION);
    await clusterSql(`create role ${other} login password '${other}' nosuperuser nobypassrls`);
  });
  after(async () => {
    await notes.db.drop();
    await elsewhere.drop();
    await clusterSql(`drop role ${other}`);
  });
  const start = (connectionUrl: string, sql: Sql = notes.sql) => notes.start({}, { sql, wallCheck: { connectionUrl } });

  it('starts when it reaches the same database as the same login, and is closed afterwards', async () => {
    const connections = async () => (await notes.superuser`select count(*)::int as n from pg_stat_activity where datname = ${notes.db.name} and usename = ${ROLES.service}`)[0]!['n'];
    const single = notes.db.connect(ROLES.service, { max: 1 });
    await single`select 1`;
    const before = await connections();
    const runner = await start(notes.db.url(ROLES.service), single);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await connections(), before);
    assert.equal((await runner.execute({ document: '{ __typename }', caller: undefined as never })).outcome, 'internal');
  });

  it('is refused when it reaches another database, even one set up the same', async () => {
    await assert.rejects(start(elsewhere.url(ROLES.service)), refusal('different_database'));
  });

  it('is refused when it logs in as someone else', async () => {
    await assert.rejects(start(notes.db.url(other)), refusal('different_login'));
  });

  it('is refused when it cannot connect, without saying where it tried to or with what password', async () => {
    await assert.rejects(start(`postgres://${ROLES.service}:hunter2@127.0.0.1:${notes.db.port}/${notes.db.name}`), refusal('connection_failed', /28P01/));
    await assert.rejects(start(`postgres://u:hunter2@127.0.0.1:1/x`), refusal('connection_failed', /ECONNREFUSED/));
  });

  it('is refused when it is not a postgres URL', async () => {
    for (const url of ['hunter2', 'http://u:hunter2@127.0.0.1/x', 'postgres://u:hunter2@[bad/x', 'postgres://u:hunter2%@h/x']) {
      await assert.rejects(start(url), refusal('connection_failed'), url);
    }
  });

  it("is told apart from the service's own pool failing", async () => {
    const badPool = notes.db.connect(ROLES.service, { password: 'hunter2' });
    await assert.rejects(start(notes.db.url(ROLES.service), badPool), refusal('pool_failed', /28P01/));
    await assert.rejects(notes.start({}, { sql: badPool }), refusal('pool_failed', /28P01/));
  });
});

describe("the startup check's time limit", () => {
  let notes: NotesDatabase;
  /** Accepts connections and never answers. */
  let silent: net.Server;
  const sockets: net.Socket[] = [];
  before(async () => {
    notes = await createNotesDatabase('slow');
    silent = net.createServer((socket) => void sockets.push(socket.on('error', () => {})));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  });
  after(async () => {
    for (const socket of sockets) socket.destroy();
    silent.close();
    await notes.db.drop();
  });

  it('ends a check whose named connection never answers', async () => {
    const { port } = silent.address() as net.AddressInfo;
    const began = performance.now();
    await assert.rejects(
      checkDatabase({ sql: notes.sql, connectionUrl: `postgres://u:hunter2@127.0.0.1:${port}/x`, schemas: ['public'], needsKeyTable: true, timeLimitMs: 300 }),
      refusal('timed_out'),
    );
    assert.ok(performance.now() - began < 3000, 'closing the connection does not wait for it');
  });

  it('ends a check whose pool has no connection free', async () => {
    const busy = notes.db.connect(ROLES.service, { max: 1 });
    let release = () => {};
    const held = busy.begin(() => new Promise<void>((resolve) => (release = resolve)));
    await assert.rejects(checkDatabase({ sql: busy, connectionUrl: notes.db.url(ROLES.service), schemas: ['public'], needsKeyTable: true, timeLimitMs: 500 }), refusal('timed_out'));
    release();
    await held;
  });
});

describe('the startup check of the idempotency key table', () => {
  let notes: NotesDatabase;
  before(async () => {
    notes = await createNotesDatabase('key_table', notesTable(ROLES.service));
  });
  after(() => notes.db.drop());

  const unusable: Record<string, string> = {
    'there is none': '',
    'the login may not write it': `${IDEMPOTENCY_KEY_TABLE_SQL} GRANT SELECT ON idempotency_key TO ${ROLES.service};`,
    'a column is missing': `${IDEMPOTENCY_KEY_TABLE_SQL} ${KEY_TABLE_GRANT} ALTER TABLE idempotency_key DROP COLUMN hash;`,
    'its primary key is another': `${IDEMPOTENCY_KEY_TABLE_SQL} ${KEY_TABLE_GRANT} ALTER TABLE idempotency_key DROP CONSTRAINT idempotency_key_pkey, ADD PRIMARY KEY (tenant_id, key);`,
  };
  for (const [what, migration] of Object.entries(unusable)) {
    it(`refuses to start when ${what}`, async () => {
      await notes.db.migrate(`DROP TABLE IF EXISTS idempotency_key; ${migration}`);
      await assert.rejects(notes.start(), refusal('key_table_unusable'));
    });
  }

  it('refuses to start when the table is in a schema not in `schemas`', async () => {
    await notes.db.migrate(
      `DROP TABLE IF EXISTS idempotency_key; CREATE SCHEMA aside; GRANT USAGE ON SCHEMA aside TO ${ROLES.service}; SET search_path = aside; ${IDEMPOTENCY_KEY_TABLE_SQL} ${KEY_TABLE_GRANT}`,
    );
    await assert.rejects(notes.start(), refusal('key_table_unusable'));
    await notes.start({}, { schemas: ['public', 'aside'] });
  });

  it('starts once the migration has made the table and granted it', async () => {
    await notes.db.migrate(`DROP TABLE IF EXISTS idempotency_key; ${IDEMPOTENCY_KEY_TABLE_SQL} ${KEY_TABLE_GRANT}`);
    await notes.start();
  });

  it('is not made for a service none of whose mutations takes a key', async () => {
    await notes.db.migrate('DROP TABLE IF EXISTS idempotency_key');
    const schema = 'enum Role { MEMBER } type Query { ping: String! @allow(roles: [MEMBER]) }';
    await notes.start({}, { name: 'pinger', schema, entitySpecs: [], handlers: { ping: () => 'pong' } });
  });
});
