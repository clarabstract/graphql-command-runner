// The startup check: a pool that fails, the time limit, and the tables the
// runner itself uses. The tenant wall is pg-tenant-guard's, and is tested there.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import net from 'node:net';
import { TenantWallError } from 'pg-tenant-guard';
import { IDEMPOTENCY_KEY_TABLE_SQL, OPERATION_RUN_TABLE_SQL, StartupCheckError, type StartupCheckFailure } from '../../src/index.ts';
import { checkDatabase } from '../../src/startup-check.ts';
import { notesTable } from '../fixtures/notes/service.ts';
import { ROLES } from '../support/cluster.ts';
import { KEY_TABLE_GRANT, RUN_TABLE_GRANT, createNotesDatabase, type NotesDatabase } from '../support/notes-database.ts';

const CHECK = { schemas: ['public'], needsKeyTable: true, needsRunTable: true, shared: [], edited: new Set<string>() };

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

describe('the startup check of a table named like the history of shared records', () => {
  const TABLE = 'record_history.shared_record_version';
  const HISTORY = `CREATE SCHEMA record_history; CREATE TABLE ${TABLE} (id int);
    ALTER TABLE ${TABLE} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${TABLE} FORCE ROW LEVEL SECURITY;
    CREATE POLICY r ON ${TABLE} FOR SELECT USING (true);
    CREATE POLICY a ON ${TABLE} FOR INSERT WITH CHECK (pg_trigger_depth() > 0);
    CREATE POLICY d ON ${TABLE} FOR DELETE TO CURRENT_USER USING (true);`;
  const GRANTS = `GRANT USAGE ON SCHEMA record_history TO ${ROLES.service}; GRANT SELECT, INSERT ON ${TABLE} TO ${ROLES.service};`;
  let notes: NotesDatabase;
  before(async () => {
    notes = await createNotesDatabase('history_name');
  });
  after(() => notes.db.drop());

  const gaps = (...expected: string[]) => (error: unknown) => {
    assert.ok(error instanceof TenantWallError, String(error));
    assert.deepEqual(error.gaps.map((g) => `${g.check} ${g.object}`), expected);
    return true;
  };
  const make = (sql: string) => notes.db.migrate(`DROP SCHEMA IF EXISTS record_history CASCADE; ${sql}`);

  it('starts when only triggers may add to it, and also when the login has no rights on its schema', async () => {
    await make(`${HISTORY} ${GRANTS}`);
    await notes.start();
    await make(HISTORY);
    await notes.start();
  });

  it('refuses to start when anyone may add to it, whether or not the login has rights on its schema', async () => {
    const loosened = `${HISTORY} ALTER POLICY a ON ${TABLE} WITH CHECK (true);`;
    await make(`${loosened} ${GRANTS}`);
    await assert.rejects(notes.start(), gaps(`shared_table_policies_differ ${TABLE}`));
    await make(loosened);
    await assert.rejects(notes.start(), gaps(`shared_table_policies_differ ${TABLE}`));
  });

  it('refuses to start when it is a view', async () => {
    await make(`CREATE SCHEMA record_history; CREATE VIEW ${TABLE} WITH (security_invoker = true) AS SELECT 1 AS id;`);
    await assert.rejects(notes.start(), gaps(`shared_table_missing ${TABLE}`));
  });

  it('holds it to the roles of a shared entity that is kept in it', async () => {
    await make(`${HISTORY} ${GRANTS}`);
    const shared = [{ entity: 'SharedRecordVersion', table: 'shared_record_version', add: ['EDITOR'], change: [], remove: [] }];
    const check = { ...CHECK, needsKeyTable: false, needsRunTable: false, schemas: ['public', 'record_history'], shared, timeLimitMs: 10_000 };
    await assert.rejects(checkDatabase({ ...check, sql: notes.db.connect(ROLES.service) }), gaps(`shared_table_policies_differ ${TABLE}`));
  });
});

// The history's own SQL, so that a change of its policies shows here.
const HISTORY_LIBRARY = new URL('../../../pg-record-history/dist/index.js', import.meta.url);

describe('the startup check of a database that keeps record history', { skip: !existsSync(HISTORY_LIBRARY) && 'pg-record-history is not beside this package' }, () => {
  let notes: NotesDatabase;
  before(async () => {
    notes = await createNotesDatabase('history');
    const { installHistorySql } = (await import(HISTORY_LIBRARY.href)) as { installHistorySql(o: { login: string; tenantSetting: string }): string };
    await notes.db.migrate(installHistorySql({ login: ROLES.service, tenantSetting: 'app.tenant_id' }));
  });
  after(() => notes.db.drop());

  it('starts, though the login may insert into the history of shared records', async () => {
    const [right] = await notes.db.connect(ROLES.service)`select has_table_privilege('record_history.shared_record_version', 'insert') as held`;
    assert.equal(right!.held, true);
    await notes.start();
  });

  it('refuses to start when a policy on it is loosened', async () => {
    await notes.db.migrate('ALTER POLICY triggers_add ON record_history.shared_record_version WITH CHECK (true)');
    await assert.rejects(notes.start(), (error: unknown) => {
      assert.ok(error instanceof TenantWallError);
      assert.deepEqual(error.gaps.map((g) => [g.check, g.object]), [['shared_table_policies_differ', 'record_history.shared_record_version']]);
      return true;
    });
  });
});
