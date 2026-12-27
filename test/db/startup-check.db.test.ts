// The startup check: a pool that fails, the time limit, and the tables the
// runner itself uses. The tenant wall is pg-tenant-guard's, and is tested there.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { IDEMPOTENCY_KEY_TABLE_SQL, OPERATION_RUN_TABLE_SQL, StartupCheckError, type StartupCheckFailure } from '../../src/index.ts';
import { checkDatabase } from '../../src/startup-check.ts';
import { notesTable } from '../fixtures/notes/service.ts';
import { ROLES } from '../support/cluster.ts';
import { KEY_TABLE_GRANT, RUN_TABLE_GRANT, createNotesDatabase, type NotesDatabase } from '../support/notes-database.ts';

const CHECK = { schemas: ['public'], needsKeyTable: true, needsRunTable: true, shared: new Map(), edited: new Set<string>() };

/** Passes for a `StartupCheckError` with this reason that gives away nothing of the connection. */
const refusal = (reason: StartupCheckFailure, message = /./) => (error: unknown) => {
  assert.ok(error instanceof StartupCheckError, String(error));
  assert.equal(error.reason, reason, error.message);
  assert.match(error.message, message);
  assert.doesNotMatch(JSON.stringify({ ...error, message: error.message, stack: error.stack }), /hunter2|postgres:\/\/\w/);
  assert.equal(error.cause, undefined);
  return true;
};

describe("the service's own pool failing", () => {
  let notes: NotesDatabase;
  before(async () => {
    notes = await createNotesDatabase('pool');
  });
  after(() => notes.db.drop());

  it('is refused without saying where it tried to connect or with what password', async () => {
    await assert.rejects(notes.start({}, { sql: notes.db.connect(ROLES.service, { password: 'hunter2' }) }), refusal('pool_failed', /28P01/));
    await assert.rejects(notes.start({}, { sql: notes.db.connect(ROLES.service, { port: 1, password: 'hunter2' }) }), refusal('pool_failed', /ECONNREFUSED/));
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

  it('ends a check whose pool never answers', async () => {
    const { port } = silent.address() as net.AddressInfo;
    const began = performance.now();
    await assert.rejects(checkDatabase({ ...CHECK, sql: notes.db.connect(ROLES.service, { port, password: 'hunter2' }), timeLimitMs: 300 }), refusal('timed_out'));
    assert.ok(performance.now() - began < 3000);
  });

  it('ends a check whose pool has no connection free', async () => {
    const busy = notes.db.connect(ROLES.service, { max: 1 });
    let release = () => {};
    const held = busy.begin(() => new Promise<void>((resolve) => (release = resolve)));
    await assert.rejects(checkDatabase({ ...CHECK, sql: busy, timeLimitMs: 500 }), refusal('timed_out'));
    release();
    await held;
  });
});

describe('the startup check of the idempotency key table', () => {
  let notes: NotesDatabase;
  before(async () => {
    notes = await createNotesDatabase('key_table', `${notesTable(ROLES.service)} ${OPERATION_RUN_TABLE_SQL} ${RUN_TABLE_GRANT}`);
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
