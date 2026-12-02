import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import {
  badInput,
  createCommandRunner,
  decodeId,
  newId,
  loadTypeDefs,
  newWireId,
  ServiceDefinitionError,
  TenantWallError,
  type Caller,
  type CommandRunner,
} from '../../src/index.ts';
import { SCHEMA_FILES, handlers, notesTable } from '../fixtures/notes/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { memoryLogger } from '../support/fake-sql.ts';

const typeDefs = await loadTypeDefs(SCHEMA_FILES);
const scopes = ['notes:read', 'notes:write'];
const alice: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes };
const bob: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes };
const json = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

const ADD = 'mutation ($body: String!) { addNote(body: $body, colour: BLUE) { note { id body colour authorId } errors { __typename ... on BodyTaken { message note { id body } } } } }';

describe('the runner against Postgres', () => {
  let db: TestDatabase;
  let sql: Sql;
  let superuser: Sql;
  let runner: CommandRunner;
  const logger = memoryLogger();

  const add = (caller: Caller, body: string) => runner.execute({ document: ADD, variables: { body }, caller });
  const bodies = async (caller: Caller) => {
    const result = await runner.execute({ document: '{ notes { body } }', caller });
    assert.equal(result.errors, undefined);
    return json(result.data).notes.map((n: { body: string }) => n.body);
  };
  const stored = async (body: string) => (await superuser`select count(*)::int n from note where body = ${body}`)[0]?.n;

  before(async () => {
    db = await createTestDatabase('runner');
    await db.migrate(notesTable(ROLES.service));
    sql = db.connect(ROLES.service);
    superuser = db.connect(ROLES.superuser);
    runner = await createCommandRunner({ typeDefs, handlers, sql, serviceName: 'notes', logger });
  });
  after(async () => {
    await db.drop();
  });

  it('adds a note in the caller’s tenant, with a new wire-form ID and the caller as author', async () => {
    const result = await add(alice, 'milk');
    assert.equal(result.errors, undefined);
    const { note, errors } = json(result.data).addNote;
    assert.deepEqual(errors, []);
    assert.match(note.id, /^[0-9a-hjkmnp-tv-z]{26}$/);
    assert.equal(note.authorId, alice.userId);
    const [row] = await superuser`select tenant_id, author_id from note where id = ${decodeId(note.id)!}`;
    assert.equal(row?.tenant_id, decodeId(alice.tenantId));
    assert.equal(row?.author_id, decodeId(alice.userId));
  });

  it('shows each tenant only its own notes, though the handler’s SQL names no tenant', async () => {
    await add(alice, 'eggs');
    await add(bob, 'bread');
    assert.deepEqual(await bodies(alice), ['milk', 'eggs']);
    assert.deepEqual(await bodies(bob), ['bread']);
  });

  it('applies uniqueness within the tenant only, and reports the clash as a declared error', async () => {
    const theirs = json((await add(bob, 'milk')).data).addNote;
    assert.deepEqual(theirs.errors, [], 'another tenant may use the same body');
    const again = json((await add(alice, 'milk')).data).addNote;
    assert.equal(again.note, null);
    assert.equal(again.errors[0].__typename, 'BodyTaken');
    assert.equal(again.errors[0].note.body, 'milk');
    assert.equal(await stored('milk'), 2);
  });

  it("can't read, find or remove another tenant's note by its ID", async () => {
    const milk = json((await runner.execute({ document: '{ notes { id body } }', caller: alice })).data).notes[0];
    const read = await runner.execute({ document: `{ note(id: "${milk.id}") { id } }`, caller: bob });
    assert.deepEqual(json(read.data), { note: null });
    const removed = await runner.execute({ document: `mutation { removeNote(id: "${milk.id}") { id errors { __typename } } }`, caller: bob });
    assert.deepEqual(json(removed.data), { removeNote: { id: null, errors: [{ __typename: 'NotFound' }] } });
    const mine = await runner.execute({ document: `{ note(id: "${milk.id}") { body } }`, caller: alice });
    assert.deepEqual(json(mine.data), { note: { body: 'milk' } });
  });

  it('answers NotFound for a well-formed ID that matches nothing', async () => {
    const result = await runner.execute({ document: `mutation { removeNote(id: "${newWireId()}") { errors { __typename ... on NotFound { message } } } }`, caller: alice });
    assert.deepEqual(json(result.data), { removeNote: { errors: [{ __typename: 'NotFound', message: 'No note has that ID.' }] } });
  });

  it('removes a note and returns its wire-form ID', async () => {
    const eggs = json((await add(alice, 'to remove')).data).addNote.note;
    const result = await runner.execute({ document: `mutation { removeNote(id: "${eggs.id.toUpperCase()}") { id errors { __typename } } }`, caller: alice });
    assert.deepEqual(json(result.data), { removeNote: { id: eggs.id, errors: [] } });
    assert.equal(await stored('to remove'), 0);
  });

  it('keeps none of the writes of an operation that returns a declared error', async () => {
    const result = await runner.execute({ document: 'mutation { addNoteThenRefuse(body: "refused") { errors { __typename } } }', caller: alice });
    assert.deepEqual(json(result.data), { addNoteThenRefuse: { errors: [{ __typename: 'BodyTaken' }] } });
    assert.equal(await stored('refused'), 0);
  });

  it('keeps none of the writes of an operation that throws, and tells the caller nothing internal', async () => {
    const result = await runner.execute({ document: 'mutation { addNoteThenThrow(body: "thrown") { note { id } } }', caller: alice });
    assert.equal(result.errors?.[0]?.message, 'Unexpected error.');
    assert.doesNotMatch(JSON.stringify(result), /secret|srv|line 42/);
    assert.equal(await stored('thrown'), 0);
    assert.ok(logger.entries.some((e) => e.message === 'addNoteThenThrow failed' && JSON.stringify(e.details).includes('secret internal detail')));
  });

  it('keeps none of the writes of an operation whose result the schema can’t carry', async () => {
    const result = await runner.execute({ document: 'mutation { addNoteBadResult(body: "bad result") { note { id } } }', caller: alice });
    assert.equal(result.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR');
    assert.equal(await stored('bad result'), 0);
  });

  it('hides the constraint, SQL and value of a database error, and logs them', async () => {
    const result = await runner.execute({ document: 'mutation { addNoteTwice(body: "twice") { note { id } } }', caller: alice });
    assert.equal(result.errors?.[0]?.message, 'Unexpected error.');
    assert.doesNotMatch(JSON.stringify(result), /note_body_key|23505|insert|twice/);
    assert.equal(await stored('twice'), 0);
    const entry = logger.entries.find((e) => e.message === 'addNoteTwice failed');
    const error = entry?.details?.['error'] as Record<string, unknown>;
    assert.equal(error['code'], '23505');
    assert.equal(error['constraint_name'], 'note_body_key');
  });

  it('runs a query where it cannot write: the write fails and nothing changes', async () => {
    const before = (await superuser`select count(*)::int n from note`)[0]?.n;
    const result = await runner.execute({ document: 'query { writeFromQuery(body: "from a query") { id } }', caller: alice });
    assert.equal(result.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR');
    assert.equal((await superuser`select count(*)::int n from note`)[0]?.n, before);
    const entry = logger.entries.find((e) => e.message === 'writeFromQuery failed');
    assert.equal((entry?.details?.['error'] as Record<string, unknown>)['code'], '25006');
  });

  it('lets the database read the caller’s tenant, user and roles inside the transaction', async () => {
    const caller = { ...alice, roles: ['ADMIN', 'MEMBER'] };
    const result = await runner.execute({ document: '{ transactionSettings { tenantId userId roles readOnly } }', caller });
    assert.deepEqual(json(result.data).transactionSettings, {
      tenantId: decodeId(alice.tenantId),
      userId: decodeId(alice.userId),
      roles: 'ADMIN,MEMBER',
      readOnly: true,
    });
  });

  it('leaves nothing of the caller on the connection once the transaction ends', async () => {
    const single = db.connect(ROLES.service, { max: 1 });
    const oneConnection = await createCommandRunner({ typeDefs, handlers, sql: single, serviceName: 'notes', logger });
    const inside = await oneConnection.execute({ document: '{ transactionSettings { tenantId } }', caller: alice });
    assert.equal(json(inside.data).transactionSettings.tenantId, decodeId(alice.tenantId));
    const [after] = await single`
      select coalesce(current_setting('app.tenant_id', true), '') t, coalesce(current_setting('app.user_id', true), '') u,
             coalesce(current_setting('app.roles', true), '') r`;
    assert.deepEqual({ ...after }, { t: '', u: '', r: '' });
    const bobs = await oneConnection.execute({ document: '{ notes { body } }', caller: bob });
    assert.ok(!json(bobs.data).notes.some((n: { body: string }) => n.body === 'eggs'), "the next caller on the connection doesn't see the last one's rows");
  });

  it('masks and rolls back an operation whose handler moves the tenant or leaves a temporary table, and logs why', async () => {
    const other = newWireId();
    const guarded = await createCommandRunner({
      typeDefs,
      sql,
      serviceName: 'notes',
      logger,
      handlers: {
        ...handlers,
        async addNote({ tx, args }) {
          await tx`insert into note (id, body, colour) values (${newId()}, ${args.body}, 'red')`;
          await tx`select set_config('app.tenant_id', ${decodeId(other)!}, true)`;
          return { note: null };
        },
        async addNoteTwice({ tx, args }) {
          await tx`insert into note (id, body, colour) values (${newId()}, ${args.body}, 'red')`;
          await tx`create temporary table carried (body text) on commit drop`;
          return { note: null };
        },
      },
    });
    const cases = [
      ['addNote', 'moved tenant', 'mutation { addNote(body: "moved tenant", colour: RED) { note { id } } }'],
      ['addNoteTwice', 'temp table', 'mutation { addNoteTwice(body: "temp table") { note { id } } }'],
    ] as const;
    // The wall check refuses a login that may make temporary objects, so TEMP is granted only once the runner has
    // started, to show the transaction's own check refusing one.
    await db.asSuperuser(`GRANT TEMPORARY ON DATABASE ${db.name} TO ${ROLES.service}`);
    try {
      for (const [name, body, document] of cases) {
        const before = logger.entries.length;
        const result = await guarded.execute({ document, caller: alice });
        assert.equal(result.errors?.[0]?.message, 'Unexpected error.', name);
        assert.equal(result.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR', name);
        assert.equal(await stored(body), 0, name);
        const entry = logger.entries.slice(before).find((e) => e.message === `${name} failed`);
        assert.equal((entry?.details?.['error'] as Record<string, unknown>)['name'], 'TenantTransactionError', name);
      }
    } finally {
      await db.asSuperuser(`REVOKE TEMPORARY ON DATABASE ${db.name} FROM ${ROLES.service}`);
    }
  });

  it('runs the generated response document for an operation', async () => {
    const doc = runner.operations.find((op) => op.name === 'addNote')!.responseDocument;
    const result = await runner.execute({ document: doc, variables: { body: 'generated', colour: 'RED' }, caller: alice });
    const payload = json(result.data).addNote;
    assert.deepEqual(Object.keys(payload.note).sort(), ['authorId', 'body', 'colour', 'id']);
    assert.deepEqual(payload.errors, []);
    const again = await runner.execute({ document: doc, variables: { body: 'generated', colour: 'RED' }, caller: alice });
    assert.deepEqual(Object.keys(json(again.data).addNote.errors[0]).sort(), ['__typename', 'message', 'note']);
  });

  it("answers NotFound for another tenant's note on an idempotent mutation", async () => {
    const milk = json((await runner.execute({ document: '{ notes { id body } }', caller: alice })).data).notes[0];
    const result = await runner.execute({ document: `mutation { markNoteRead(id: "${milk.id}") { id errors { __typename } } }`, caller: bob });
    assert.deepEqual(json(result.data), { markNoteRead: { id: null, errors: [{ __typename: 'NotFound' }] } });
  });

  it('carries dates, date-times and decimals through Postgres and back in their wire forms', async () => {
    const result = await runner.execute({
      document: 'query ($d: Date, $t: DateTime, $n: Decimal) { scalarValues(day: $d, at: $t, amount: $n) { day at amount } }',
      variables: { d: '2024-02-29', t: '2026-12-01T09:30:00.123456+01:00', n: '-000123456789012345678901234567890.1234567890' },
      caller: alice,
    });
    assert.equal(result.errors, undefined);
    assert.deepEqual(json(result.data).scalarValues, {
      day: '2024-02-29',
      at: '2026-12-01T08:30:00.123456Z',
      amount: '-123456789012345678901234567890.1234567890',
    });
  });

  it('gives new notes IDs that sort in the order they were added', async () => {
    const tenant: Caller = { ...alice, tenantId: newWireId() };
    for (const body of ['1', '2', '3', '4', '5', '6']) await add(tenant, body);
    assert.deepEqual(await bodies(tenant), ['1', '2', '3', '4', '5', '6']);
  });
});

describe('the runner refuses to start against a database it can’t trust', () => {
  let db: TestDatabase;
  before(async () => {
    db = await createTestDatabase('runner_untrusted');
    await db.migrate(notesTable(ROLES.service).replace('ALTER TABLE note FORCE ROW LEVEL SECURITY;', ''));
  });
  after(async () => {
    await db.drop();
  });

  it('naming a tenant table whose row-level security is not forced', async () => {
    await assert.rejects(
      createCommandRunner({ typeDefs, handlers, sql: db.connect(ROLES.service), serviceName: 'notes', logger: memoryLogger() }),
      (error: unknown) => error instanceof TenantWallError && error.gaps.some((g) => g.check === 'rls_not_forced' && g.object === 'note'),
    );
  });

  it('naming the table when the login owns it', async () => {
    await assert.rejects(
      createCommandRunner({ typeDefs, handlers, sql: db.connect(ROLES.owner), serviceName: 'notes', logger: memoryLogger() }),
      (error: unknown) => error instanceof TenantWallError && error.gaps.some((g) => g.check === 'login_owns_or_is_member_of_owner' && g.object === 'note'),
    );
  });

  it('when the login is a superuser', async () => {
    await assert.rejects(
      createCommandRunner({ typeDefs, handlers, sql: db.connect(ROLES.superuser), serviceName: 'notes', logger: memoryLogger() }),
      (error: unknown) => error instanceof TenantWallError && error.gaps.some((g) => g.check === 'login_is_superuser'),
    );
  });
});

describe('the runner in a schema of its own', () => {
  let db: TestDatabase;
  let superuser: Sql;
  const logger = memoryLogger();
  before(async () => {
    db = await createTestDatabase('runner_schema');
    await db.migrate(`CREATE SCHEMA app; GRANT USAGE ON SCHEMA app TO ${ROLES.service}; SET search_path = app;${notesTable(ROLES.service)}
CREATE TABLE app.log (body text); GRANT INSERT ON app.log TO ${ROLES.service};`);
    superuser = db.connect(ROLES.superuser);
  });
  after(async () => {
    await db.drop();
  });

  const stored = async (body: string) => (await superuser`select count(*)::int n from app.note where body = ${body}`)[0]?.n;

  it("finds the service's tables through the search path it is given, and only there", async () => {
    const inApp = await createCommandRunner({ typeDefs, handlers, sql: db.connect(ROLES.service), serviceName: 'notes', logger, searchPath: ['app'] });
    const added = await inApp.execute({ document: ADD, variables: { body: 'in app' }, caller: alice });
    assert.equal(added.errors, undefined);
    assert.equal(await stored('in app'), 1);
    const inPublic = await createCommandRunner({ typeDefs, handlers, sql: db.connect(ROLES.service), serviceName: 'notes', logger });
    const missed = await inPublic.execute({ document: '{ notes { body } }', caller: alice });
    assert.equal(missed.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR');
  });

  it("refuses to start when the search path names a schema that doesn't exist", async () => {
    await assert.rejects(
      createCommandRunner({ typeDefs, handlers, sql: db.connect(ROLES.service), serviceName: 'notes', logger, searchPath: ['app', 'nowhere'] }),
      (e: unknown) => e instanceof ServiceDefinitionError && e.problems.includes("searchPath names schemas that don't exist: nowhere"),
    );
  });

  it('keeps nothing a handler wrote before refusing its arguments as bad input', async () => {
    const runner = await createCommandRunner({
      typeDefs,
      sql: db.connect(ROLES.service),
      serviceName: 'notes',
      logger,
      searchPath: ['app'],
      handlers: {
        ...handlers,
        async addNote({ tx, args }) {
          await tx`insert into note (id, body, colour) values (${newId()}, ${args.body}, 'red')`;
          throw badInput('That body is refused.');
        },
      },
    });
    const result = await runner.execute({ document: ADD, variables: { body: 'refused input' }, caller: alice });
    assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
    assert.equal(result.errors?.[0]?.message, 'That body is refused.');
    assert.equal(await stored('refused input'), 0);
  });

  it('keeps no write a handler makes after its own COMMIT, in a mutation or a query, since the login is read-only by default', async () => {
    const runner = await createCommandRunner({
      typeDefs,
      sql: db.connect(ROLES.service),
      serviceName: 'notes',
      logger,
      searchPath: ['app'],
      handlers: {
        ...handlers,
        async addNote({ tx, args }) {
          await tx.unsafe('commit');
          // A table outside the wall, so only the read-only default stops the write.
          await tx`insert into app.log (body) values (${args.body})`;
          return { note: null };
        },
        async writeFromQuery({ tx, args }) {
          await tx.unsafe('commit');
          // A table outside the wall, so only the read-only default stops the write.
          await tx`insert into app.log (body) values (${args.body})`;
          return null;
        },
      },
    });
    const mutation = await runner.execute({ document: ADD, variables: { body: 'after commit, mutation' }, caller: alice });
    const query = await runner.execute({ document: 'query { writeFromQuery(body: "after commit, query") { id } }', caller: alice });
    for (const result of [mutation, query]) assert.equal(result.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR');
    assert.equal((await superuser`select body from app.log`).length, 0);
    for (const name of ['addNote', 'writeFromQuery']) {
      const entry = logger.entries.findLast((e) => e.message === `${name} failed`);
      assert.match(JSON.stringify(entry?.details), /25006/, 'the write after COMMIT failed as read-only');
    }
  });
});
