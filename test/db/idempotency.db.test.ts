import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { createCommandRunner, decodeId, IDEMPOTENCY_KEY_TABLE_SQL, loadTypeDefs, newWireId, type Caller, type CommandRunner, type Handler } from '../../src/index.ts';
import { SCHEMA_FILES, handlers, notesTable } from '../fixtures/notes/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { memoryLogger } from '../support/fake-sql.ts';

const typeDefs = await loadTypeDefs(SCHEMA_FILES);
const scopes = ['notes:read', 'notes:write'];
const json = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
const someone = (): Caller => ({ userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes });

const ADD = 'mutation ($body: String!, $key: String) { addNote(body: $body, colour: RED, idempotencyKey: $key) { note { id body } errors { __typename } } }';

describe('idempotency keys against Postgres', () => {
  let db: TestDatabase;
  let sql: Sql;
  let superuser: Sql;
  let runner: CommandRunner;
  /** Every call that reached a handler: its operation and the arguments it got. */
  const ran: { operation: string; args: Record<string, unknown> }[] = [];
  let failNext = false;

  const counted = (name: string): Handler => async (context) => {
    ran.push({ operation: name, args: context.args });
    if (name === 'addNote') {
      await context.tx`select pg_sleep(0.2)`; // long enough for concurrent calls to overlap
      if (failNext) {
        failNext = false;
        await handlers[name]!(context);
        throw new Error('failed after writing');
      }
    }
    return handlers[name]!(context);
  };
  const runs = (operation: string) => ran.filter((r) => r.operation === operation).length;
  const add = (caller: Caller, body: string, key?: string) => runner.execute({ document: ADD, variables: { body, key }, caller });
  const stored = async (body: string) => (await superuser`select count(*)::int n from note where body = ${body}`)[0]?.n;
  const keys = async (key: string) => (await superuser`select count(*)::int n from idempotency_key where key = ${key}`)[0]?.n;

  before(async () => {
    db = await createTestDatabase('idempotency');
    await db.migrate(notesTable(ROLES.service) + IDEMPOTENCY_KEY_TABLE_SQL.replaceAll(':service_login', ROLES.service));
    sql = db.connect(ROLES.service);
    superuser = db.connect(ROLES.superuser);
    const all = Object.fromEntries(Object.keys(handlers).map((name) => [name, counted(name)]));
    runner = await createCommandRunner({ typeDefs, handlers: all, sql, serviceName: 'notes', logger: memoryLogger() });
  });
  after(async () => {
    await db.drop();
  });

  it('returns the first result to a repeat without running the handler again, and the handler never sees the key', async () => {
    const caller = someone();
    const first = await add(caller, 'once', 'k1');
    assert.equal(first.errors, undefined);
    const before = runs('addNote');
    const again = await add(caller, 'once', 'k1');
    assert.deepEqual(json(again), json(first));
    assert.equal(runs('addNote'), before, 'the handler did not run again');
    assert.equal(await stored('once'), 1);
    assert.ok(ran.every((r) => !Object.hasOwn(r.args, 'idempotencyKey')));
    // Any selection is served from what was remembered, and so is the generated response document.
    const wider = await runner.execute({ document: 'mutation { addNote(body: "once", colour: RED, idempotencyKey: "k1") { note { id body colour authorId } } }', caller });
    assert.equal(json(wider.data).addNote.note.id, json(first.data).addNote.note.id);
    assert.equal(json(wider.data).addNote.note.authorId, caller.userId);
    const doc = runner.operations.find((op) => op.name === 'addNote')!.responseDocument;
    const generated = await runner.execute({ document: doc, variables: { body: 'once', colour: 'RED', idempotencyKey: 'k1' }, caller });
    assert.equal(json(generated.data).addNote.note.id, json(first.data).addNote.note.id);
    assert.equal(runs('addNote'), before);
  });

  it('runs a call without a key every time', async () => {
    const caller = someone();
    await add(caller, 'unkeyed');
    const second = json((await add(caller, 'unkeyed')).data).addNote;
    assert.equal(second.errors[0].__typename, 'BodyTaken');
  });

  it('checks a repeat like a first call: roles and scopes', async () => {
    const caller = someone();
    await add(caller, 'checked', 'k2');
    const before = runs('addNote');
    const noRole = await add({ ...caller, roles: ['ADMIN'] }, 'checked', 'k2');
    assert.equal(noRole.errors?.[0]?.extensions['code'], 'PERMISSION_DENIED');
    const noScope = await add({ ...caller, scopes: ['notes:read'] }, 'checked', 'k2');
    assert.equal(noScope.errors?.[0]?.extensions['code'], 'PERMISSION_DENIED');
    assert.equal(runs('addNote'), before);
  });

  it('refuses the same key with other arguments, or on another operation, as bad input', async () => {
    const caller = someone();
    await add(caller, 'first body', 'k3');
    const before = ran.length;
    const otherArgs = await add(caller, 'second body', 'k3');
    assert.equal(otherArgs.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
    const otherOp = await runner.execute({ document: 'mutation { addNoteThenRefuse(body: "first body", idempotencyKey: "k3") { errors { __typename } } }', caller });
    assert.equal(otherOp.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
    assert.equal(ran.length, before, 'no handler ran');
    assert.equal(await stored('second body'), 0);
  });

  it('remembers nothing of a call that failed or returned a declared error, so a retry runs again', async () => {
    const caller = someone();
    failNext = true;
    const failed = await add(caller, 'retried', 'k4');
    assert.equal(failed.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR');
    assert.equal(await keys('k4'), 0);
    assert.equal(await stored('retried'), 0);
    const retried = await add(caller, 'retried', 'k4');
    assert.deepEqual(json(retried.data).addNote.errors, []);
    assert.equal(await stored('retried'), 1);
    assert.equal(await keys('k4'), 1);

    const before = runs('addNoteThenRefuse');
    for (let i = 0; i < 2; i++) {
      const refused = await runner.execute({ document: 'mutation { addNoteThenRefuse(body: "refused", idempotencyKey: "k5") { errors { __typename } } }', caller });
      assert.equal(json(refused.data).addNoteThenRefuse.errors[0].__typename, 'BodyTaken');
    }
    assert.equal(runs('addNoteThenRefuse'), before + 2, 'a declared error is not remembered');
    assert.equal(await keys('k5'), 0);
  });

  it('keeps each tenant’s keys, and each user’s, apart', async () => {
    const alice = someone();
    const bob = someone();
    const carol = { ...alice, userId: newWireId() }; // alice's tenant, another user
    const before = runs('addNote');
    const results = [];
    for (const caller of [alice, bob, carol]) results.push(json((await add(caller, `shared ${caller.userId}`, 'shared-key')).data).addNote);
    assert.equal(runs('addNote'), before + 3);
    assert.equal(new Set(results.map((r) => r.note.id)).size, 3);
    // A repeat by each gets only their own first result.
    for (const [i, caller] of [alice, bob, carol].entries()) {
      const again = json((await add(caller, `shared ${caller.userId}`, 'shared-key')).data).addNote;
      assert.equal(again.note.id, results[i].note.id);
    }
    assert.equal(runs('addNote'), before + 3);
    // Bob's key with alice's arguments is still bob's own key: refused as a different call, never alice's result.
    const crossed = await add(bob, `shared ${alice.userId}`, 'shared-key');
    assert.equal(crossed.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT');
    // The service login sees only the rows of the transaction's tenant.
    const seen = await sql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${decodeId(bob.tenantId)!}, true)`;
      return (await tx`select count(*)::int n from idempotency_key where key = 'shared-key'`)[0]?.n;
    });
    assert.equal(seen, 1, "the login sees only bob's tenant's row");
    assert.equal(await keys('shared-key'), 3);
  });

  it('runs concurrent calls with the same key once, and gives each the result', async () => {
    const caller = someone();
    const before = runs('addNote');
    const results = await Promise.all([1, 2, 3, 4].map(() => add(caller, 'concurrent', 'k6')));
    assert.equal(runs('addNote'), before + 1);
    for (const r of results) assert.equal(r.errors, undefined);
    assert.equal(new Set(results.map((r) => json(r.data).addNote.note.id)).size, 1);
    assert.deepEqual(json(results[0]!.data).addNote.errors, []);
    assert.equal(await stored('concurrent'), 1);
  });

  it('lets a concurrent duplicate run after the first fails', async () => {
    const caller = someone();
    failNext = true;
    const before = runs('addNote');
    const [a, b] = await Promise.all([add(caller, 'second chance', 'k7'), add(caller, 'second chance', 'k7')]);
    assert.equal(runs('addNote'), before + 2);
    const codes = [a, b].map((r) => r.errors?.[0]?.extensions['code'] ?? 'ok').sort();
    assert.deepEqual(codes, ['INTERNAL_SERVER_ERROR', 'ok']);
    assert.equal(await stored('second chance'), 1);
  });
});
