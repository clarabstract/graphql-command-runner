import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Caller, CommandRunner, ExecuteResult, Handler } from '../../src/index.ts';
import { decodeId } from '../../src/ids.ts';
import { handlers } from '../fixtures/notes/service.ts';
import { fixtureDefinition } from '../support/definitions.ts';
import { newWireId } from '../support/ids.ts';
import { createNotesDatabase, someone, type NotesDatabase } from '../support/notes-database.ts';

const ADD = 'mutation ($body: String!, $key: String) { addNote(body: $body, colour: RED, idempotencyKey: $key) { note { id body } errors { __typename } } }';

function noteOf(answer: ExecuteResult): { id: string; body: string } {
  assert.equal(answer.outcome, 'ok', JSON.stringify(answer));
  return (answer as any).result.note;
}

describe('idempotency keys against Postgres', () => {
  let notes: NotesDatabase;
  let runner: CommandRunner;
  /** Every call that reached a handler: its operation and the arguments it got. */
  const ran: { operation: string; args: object }[] = [];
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
  const add = (caller: Caller, body: string, key?: string | null) => runner.execute({ document: ADD, variables: { body, key }, caller });
  const keys = async (key: string) => (await notes.superuser`select count(*)::int as n from idempotency_key where key = ${key}`)[0]!['n'];

  before(async () => {
    notes = await createNotesDatabase('idempotency');
    runner = await notes.start(Object.fromEntries(Object.keys(handlers).map((name) => [name, counted(name)])));
  });
  after(() => notes.db.drop());

  it('returns the first result to a repeat without running the handler again, whatever the repeat selects', async () => {
    const caller = someone();
    const first = await add(caller, 'once', 'k1');
    const { id } = noteOf(first);
    const before = ran.length;
    assert.deepEqual(await add(caller, 'once', 'k1'), first);
    assert.equal(await notes.stored('once'), 1);
    assert.ok(ran.every((r) => !Object.hasOwn(r.args, 'idempotencyKey')), 'the handler never sees the key');
    const wider = await runner.execute({ document: 'mutation { addNote(body: "once", colour: RED, idempotencyKey: "k1") { note { id authorId } } }', caller });
    assert.deepEqual(wider.response, { data: { addNote: { note: { id, authorId: caller.userId } } } });
    const { responseDocument } = runner.service.operations.find((op) => op.name === 'addNote')!;
    const generated = await runner.execute({ document: responseDocument, variables: { body: 'once', colour: 'RED', idempotencyKey: 'k1' }, caller });
    assert.equal(noteOf(generated).id, id);
    assert.equal(ran.length, before, 'the handler did not run again');
  });

  it('runs a call with no key, or a null one, every time', async () => {
    const caller = someone();
    assert.equal((await add(caller, 'unkeyed')).outcome, 'ok');
    assert.equal((await add(caller, 'unkeyed')).outcome, 'declaredError');
    assert.equal((await add(caller, 'unkeyed', null)).outcome, 'declaredError');
  });

  it('checks a repeat like a first call: scopes and roles', async () => {
    const caller = someone();
    await add(caller, 'checked', 'k2');
    const before = ran.length;
    assert.equal((await add({ ...caller, roles: ['ADMIN'] }, 'checked', 'k2')).outcome, 'notAllowed');
    assert.equal((await add({ ...caller, scopes: ['notes:read'] }, 'checked', 'k2')).outcome, 'missingScope');
    assert.equal(ran.length, before);
  });

  it('refuses the same key with other arguments, or on another operation, as bad input', async () => {
    const caller = someone();
    const first = await add(caller, 'first body', 'k3');
    const before = ran.length;
    assert.equal((await add(caller, 'second body', 'k3')).outcome, 'badInput');
    const other = await runner.execute({ document: 'mutation { addNoteThenRefuse(body: "first body", idempotencyKey: "k3") { errors { __typename } } }', caller });
    assert.equal(other.outcome, 'badInput');
    assert.equal(ran.length, before, 'no handler ran');
    assert.deepEqual(await add(caller, 'first body', 'k3'), first, 'the first call is still remembered');
  });

  it('takes the same arguments written another way for the same call', async () => {
    const caller = someone();
    const { id } = noteOf(await add(caller, 'removed once'));
    const remove = (written: string) => runner.execute({ document: `mutation { removeNote(id: "${written}", idempotencyKey: "k-form") { id } }`, caller });
    const first = await remove(id);
    assert.equal(first.outcome, 'ok');
    assert.deepEqual(await remove(id.toUpperCase()), first);
  });

  it('remembers nothing of a call that failed, returned a declared error or found nothing', async () => {
    const caller = someone();
    failNext = true;
    assert.equal((await add(caller, 'retried', 'k4')).outcome, 'internal');
    assert.equal(await keys('k4'), 0);
    assert.equal(await notes.stored('retried'), 0);
    assert.equal((await add(caller, 'retried', 'k4')).outcome, 'ok');
    assert.equal(await keys('k4'), 1);

    const before = runs('addNoteThenRefuse');
    for (let i = 0; i < 2; i++) {
      const refused = await runner.execute({ document: 'mutation { addNoteThenRefuse(body: "refused", idempotencyKey: "k5") { errors { __typename } } }', caller });
      assert.equal(refused.outcome, 'declaredError');
    }
    assert.equal(runs('addNoteThenRefuse'), before + 2);
    const missing = await runner.execute({ document: `mutation { removeNote(id: "${newWireId()}", idempotencyKey: "k5") { id } }`, caller });
    assert.equal(missing.outcome, 'notFound', 'the key was free for another call');
    assert.equal(await keys('k5'), 0);
  });

  it("keeps each tenant's keys, and each user's, apart", async () => {
    const alice = someone();
    const bob = someone();
    const carol = { ...alice, userId: newWireId() }; // alice's tenant, another user
    const before = runs('addNote');
    const ids: string[] = [];
    for (const caller of [alice, bob, carol]) ids.push(noteOf(await add(caller, `shared ${caller.userId}`, 'shared-key')).id);
    assert.equal(new Set(ids).size, 3);
    for (const [i, caller] of [alice, bob, carol].entries()) {
      assert.equal(noteOf(await add(caller, `shared ${caller.userId}`, 'shared-key')).id, ids[i]);
    }
    assert.equal(runs('addNote'), before + 3);
    // Bob's key with alice's arguments is still bob's own key: refused as a different call, never alice's result.
    assert.equal((await add(bob, `shared ${alice.userId}`, 'shared-key')).outcome, 'badInput');
    const seen = await notes.sql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${decodeId(bob.tenantId)!}, true)`;
      return (await tx`select count(*)::int as n from idempotency_key where key = 'shared-key'`)[0]!['n'];
    });
    assert.equal(seen, 1, "the login sees only bob's tenant's row");
  });

  it('runs concurrent calls with the same key once, and gives each the result', async () => {
    const caller = someone();
    const before = runs('addNote');
    const answers = await Promise.all([1, 2, 3, 4].map(() => add(caller, 'concurrent', 'k6')));
    assert.equal(runs('addNote'), before + 1);
    assert.equal(new Set(answers.map((a) => noteOf(a).id)).size, 1);
    assert.equal(await notes.stored('concurrent'), 1);
  });

  it('lets a concurrent duplicate run after the first fails', async () => {
    const caller = someone();
    failNext = true;
    const before = runs('addNote');
    const answers = await Promise.all([add(caller, 'second chance', 'k7'), add(caller, 'second chance', 'k7')]);
    assert.equal(runs('addNote'), before + 2);
    assert.deepEqual(answers.map((a) => a.outcome).sort(), ['internal', 'ok']);
    assert.equal(await notes.stored('second chance'), 1);
  });

  it('keeps a hash of the arguments, not the arguments', async () => {
    const caller = someone();
    const { id } = noteOf(await add(caller, 'hashed'));
    const answer = await runner.execute({ document: `mutation { removeNote(id: "${id}", idempotencyKey: "k8") { id } }`, caller });
    assert.equal(answer.outcome, 'ok');
    const [row] = await notes.superuser`select * from idempotency_key where key = 'k8'`;
    assert.deepEqual(Object.keys(row!).sort(), ['hash', 'key', 'result', 'tenant_id', 'user_id']);
    assert.ok(!String(row!['hash']).includes(id) && !String(row!['hash']).includes(decodeId(id)!));
  });

  it('remembers a key and a result with any characters a caller may send', async () => {
    const caller = someone();
    const body = 'quote " back \\ emoji \u{1F389} line\nbreak';
    const key = '\u{1F511}'.repeat(127);
    const first = await add(caller, body, key);
    assert.equal(noteOf(first).body, body);
    assert.deepEqual(await add(caller, body, key), first);
  });

  it('is internal, and runs nothing, when the remembered result no longer fits the schema', async () => {
    const caller = someone();
    await add(caller, 'before the change', 'k9');
    const definition = fixtureDefinition('notes');
    const changed = await notes.start(
      { addNote: () => assert.fail('the handler ran') },
      {
        schema: `${definition.schema}\nextend type Note { pinned: Boolean! }`,
        entitySpecs: definition.entitySpecs.map((text) => `${text.trimEnd()}\n  pinned:\n    type: yes-no\n`),
      },
    );
    const answer = await changed.execute({ document: ADD, variables: { body: 'before the change', key: 'k9' }, caller });
    assert.equal(answer.outcome, 'internal');
    assert.equal(notes.records.at(-1)!.resultPath, 'addNote.note.pinned');
  });
});
