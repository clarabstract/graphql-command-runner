import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { TenantWallError } from 'pg-tenant-guard';
import { BadInputError, newId, type Caller, type CommandRunner, type ExecuteResult } from '../../src/index.ts';
import { decodeId } from '../../src/ids.ts';
import { notesTable } from '../fixtures/notes/service.ts';
import { ROLES } from '../support/cluster.ts';
import { fixtureDefinition } from '../support/definitions.ts';
import { newWireId } from '../support/ids.ts';
import { NOTES_MIGRATION, createNotesDatabase, someone, type NotesDatabase } from '../support/notes-database.ts';

const alice = someone();
const bob = someone();

const ADD = 'mutation ($body: String!) { addNote(body: $body, colour: BLUE) { note { id body colour authorId } errors { __typename ... on BodyTaken { message note { id body } } } } }';

/** The `result` of a call that ran, as loose JSON. */
function resultOf(answer: ExecuteResult): any {
  assert.ok('result' in answer, JSON.stringify(answer));
  return answer.result;
}

describe('the runner against Postgres', () => {
  let notes: NotesDatabase;
  let runner: CommandRunner;

  const add = (caller: Caller, body: string) => runner.execute({ document: ADD, variables: { body }, caller });
  const bodies = async (caller: Caller) => resultOf(await runner.execute({ document: '{ notes { body } }', caller })).map((n: { body: string }) => n.body);
  const lastRecord = () => notes.records.at(-1)!;

  before(async () => {
    notes = await createNotesDatabase('runner');
    runner = await notes.start();
  });
  after(() => notes.db.drop());

  it("adds a note in the caller's tenant, with a new wire-form ID and the caller as author", async () => {
    const answer = await add(alice, 'milk');
    assert.equal(answer.outcome, 'ok');
    const { note, errors } = resultOf(answer);
    assert.deepEqual(errors, []);
    assert.match(note.id, /^[0-9a-hjkmnp-tv-z]{26}$/);
    assert.equal(note.authorId, alice.userId);
    const [row] = await notes.superuser`select tenant_id, author_id from note where id = ${decodeId(note.id)!}`;
    assert.deepEqual({ ...row }, { tenant_id: decodeId(alice.tenantId), author_id: decodeId(alice.userId) });
  });

  it("shows each tenant only its own notes, though the handler's SQL names no tenant", async () => {
    await add(alice, 'eggs');
    await add(bob, 'bread');
    assert.deepEqual(await bodies(alice), ['milk', 'eggs']);
    assert.deepEqual(await bodies(bob), ['bread']);
  });

  it('applies uniqueness within the tenant only, and reports the clash as a declared error', async () => {
    assert.equal((await add(bob, 'milk')).outcome, 'ok', 'another tenant may use the same body');
    const again = await add(alice, 'milk');
    assert.equal(again.outcome, 'declaredError');
    const { note, errors } = resultOf(again);
    assert.equal(note, null);
    assert.equal(errors[0].__typename, 'BodyTaken');
    assert.equal(errors[0].note.body, 'milk');
    assert.equal(await notes.stored('milk'), 2);
  });

  it("can't read, find or remove another tenant's note by its ID", async () => {
    const [milk] = resultOf(await runner.execute({ document: '{ notes { id } }', caller: alice }));
    const note = (caller: Caller) => runner.execute({ document: `{ note(id: "${milk.id}") { body } }`, caller });
    const read = await note(bob);
    assert.equal(read.outcome, 'notFound');
    assert.deepEqual(read.response, { data: { note: null } });
    const removed = await runner.execute({ document: `mutation { removeNote(id: "${milk.id}") { id errors { __typename } } }`, caller: bob });
    assert.equal(removed.outcome, 'notFound');
    assert.deepEqual(removed.response, { data: { removeNote: { id: null, errors: [{ __typename: 'NotFound' }] } } });
    assert.deepEqual((await note(alice)).response, { data: { note: { body: 'milk' } } });
  });

  it('removes a note named by its ID in capitals, and returns the ID in lower case', async () => {
    const { note } = resultOf(await add(alice, 'to remove'));
    const removed = await runner.execute({ document: `mutation { removeNote(id: "${note.id.toUpperCase()}") { id } }`, caller: alice });
    assert.deepEqual(resultOf(removed), { id: note.id, errors: [] });
    assert.equal(await notes.stored('to remove'), 0);
  });

  it('keeps none of the writes of an operation that returns a declared error', async () => {
    const answer = await runner.execute({ document: 'mutation { addNoteThenRefuse(body: "refused") { errors { __typename } } }', caller: alice });
    assert.equal(answer.outcome, 'declaredError');
    assert.equal(await notes.stored('refused'), 0);
  });

  it('keeps none of the writes of an operation that throws, and neither tells nor logs what it said', async () => {
    const answer = await runner.execute({ document: 'mutation { addNoteThenThrow(body: "thrown") { note { id } } }', caller: alice });
    assert.deepEqual(answer.response, { errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
    assert.equal(answer.outcome, 'internal');
    assert.equal(await notes.stored('thrown'), 0);
    const record = lastRecord();
    assert.equal(record.operation, 'addNoteThenThrow');
    assert.ok(record.errors[0]!.stack.some((entry) => /service\.ts:\d+:\d+$/.test(entry)), 'it says where');
    assert.doesNotMatch(JSON.stringify(record), /secret|thrown/);
  });

  it("keeps none of the writes of an operation whose result the schema can't carry, and logs where it is", async () => {
    const answer = await runner.execute({ document: 'mutation { addNoteBadResult(body: "bad result") { note { id } } }', caller: alice });
    assert.equal(answer.outcome, 'internal');
    assert.equal(await notes.stored('bad result'), 0);
    assert.equal(lastRecord().resultPath, 'addNoteBadResult.note.colour');
  });

  it('logs the names a database error gives, and no value, SQL or message', async () => {
    const answer = await runner.execute({ document: 'mutation { addNoteTwice(body: "pair") { note { id } } }', caller: alice });
    assert.equal(answer.outcome, 'internal');
    assert.doesNotMatch(JSON.stringify(answer), /note_body_key|23505|insert|pair/);
    assert.equal(await notes.stored('pair'), 0);
    const { type, code, schema, table, column, constraint, stack } = lastRecord().errors[0]!;
    assert.deepEqual({ type, code, schema, table, column, constraint }, { type: 'PostgresError', code: '23505', schema: 'public', table: 'note', column: null, constraint: 'note_body_key' });
    assert.ok(stack.length > 0);
    assert.doesNotMatch(JSON.stringify(lastRecord()), /insert|duplicate|pair|Key \(/i);
  });

  it('runs a query where it cannot write: the write fails and nothing changes', async () => {
    const answer = await runner.execute({ document: 'query { writeFromQuery(body: "from a query") { id } }', caller: alice });
    assert.equal(answer.outcome, 'internal');
    assert.equal(await notes.stored('from a query'), 0);
    assert.equal(lastRecord().errors[0]!.code, '25006');
  });

  it("lets the database read the caller's tenant, user and declared roles inside the transaction", async () => {
    const caller = { ...alice, roles: ['ADMIN', 'made,up', 'MEMBER', 'ADMIN'] };
    const answer = await runner.execute({ document: '{ transactionSettings { roles } }', caller });
    assert.deepEqual(resultOf(answer), { tenantId: decodeId(alice.tenantId), userId: decodeId(alice.userId), roles: 'ADMIN,MEMBER', readOnly: true });
  });

  it('leaves nothing of the caller on the connection once the transaction ends', async () => {
    const single = notes.db.connect(ROLES.service, { max: 1 });
    const oneConnection = await notes.start({}, { sql: single });
    await oneConnection.execute({ document: '{ transactionSettings { tenantId } }', caller: alice });
    const [left] = await single`
      select coalesce(current_setting('app.tenant_id', true), '') t, coalesce(current_setting('app.user_id', true), '') u,
             coalesce(current_setting('app.roles', true), '') r`;
    assert.deepEqual({ ...left }, { t: '', u: '', r: '' });
  });

  it('masks and rolls back an operation whose handler moves the tenant, and logs why', async () => {
    const moving = await notes.start({
      async addNote({ tx, args }) {
        await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red')`;
        await tx`select set_config('app.tenant_id', ${newId()}, true)`;
        return { note: null };
      },
    });
    const answer = await moving.execute({ document: ADD, variables: { body: 'moved tenant' }, caller: alice });
    assert.equal(answer.outcome, 'internal');
    assert.equal(await notes.stored('moved tenant'), 0);
    assert.equal(lastRecord().errors[0]!.type, 'TenantTransactionError');
  });

  it('keeps nothing a handler wrote before refusing its arguments as bad input, and logs nothing', async () => {
    const refusing = await notes.start({
      async addNote({ tx, args }) {
        await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red')`;
        throw new BadInputError('That body is refused.');
      },
    });
    const logged = notes.records.length;
    const answer = await refusing.execute({ document: ADD, variables: { body: 'refused input' }, caller: alice });
    assert.equal(answer.outcome, 'badInput');
    assert.deepEqual(answer.response, { errors: [{ message: 'That body is refused.', extensions: { code: 'BAD_USER_INPUT' } }] });
    assert.equal(await notes.stored('refused input'), 0);
    assert.equal(notes.records.length, logged);
  });

  it('gives the same result through the generated document as through any other', async () => {
    const { responseDocument } = runner.service.operations.find((op) => op.name === 'note')!;
    const { note } = resultOf(await add(alice, 'generated'));
    const whole = await runner.execute({ document: responseDocument, variables: { id: note.id }, caller: alice });
    const part = await runner.execute({ document: `{ note(id: "${note.id}") { colour } }`, caller: alice });
    assert.deepEqual(resultOf(whole), { id: note.id, body: 'generated', colour: 'BLUE', authorId: alice.userId });
    assert.deepEqual(resultOf(part), resultOf(whole));
    assert.deepEqual(whole.response, { data: { note: resultOf(whole) } });
    assert.deepEqual(part.response, { data: { note: { colour: 'BLUE' } } });
  });

  it('carries dates, date-times and decimals through Postgres and back in their wire forms', async () => {
    const answer = await runner.execute({
      document: 'query ($d: Date, $t: DateTime, $n: Decimal) { scalarValues(day: $d, at: $t, amount: $n) { day } }',
      variables: { d: '2024-02-29', t: '2026-12-01T09:30:00.123456+01:00', n: '-000123456789012345678901234567890.1234567890' },
      caller: alice,
    });
    assert.deepEqual(resultOf(answer), { day: '2024-02-29', at: '2026-12-01T08:30:00.123456Z', amount: '-123456789012345678901234567890.1234567890' });
  });

  it('gives new notes IDs that sort in the order they were added', async () => {
    const tenant: Caller = { ...alice, tenantId: newWireId() };
    for (const body of ['1', '2', '3', '4', '5', '6']) await add(tenant, body);
    assert.deepEqual(await bodies(tenant), ['1', '2', '3', '4', '5', '6']);
  });

  it('lets a handler go on after a query that failed in a savepoint', async () => {
    const careful = await notes.start({
      async addNote({ tx, args }) {
        await tx.savepoint((inner) => inner`select 1 / 0`).catch(() => {});
        await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red')`;
        return { note: null };
      },
    });
    const answer = await careful.execute({ document: ADD, variables: { body: 'after a savepoint' }, caller: alice });
    assert.equal(answer.outcome, 'ok');
    assert.equal(await notes.stored('after a savepoint'), 1);
  });

  describe('keeps nothing of a write a handler left running', () => {
    const schema = `${fixtureDefinition('notes').schema}
      extend type Mutation { touchNote(id: ID!): Note @effect(kind: WRITE) @allow(roles: [MEMBER]) }`;
    /** A handler that keeps writing, one write after another so that one is always on its way while the call ends, and then ends as `then` says. */
    const leaving = (then: () => unknown) => async ({ tx }: { tx: any }) => {
      const writeOn = async () => {
        for (;;) await tx`insert into note (id, body, colour) values (${newId()}, ${`late ${newId()}`}, 'red')`;
      };
      writeOn().catch(() => {});
      await tx`select 1`;
      return then();
    };
    const cases = [
      ['when it found nothing', 'touchNote', `mutation { touchNote(id: "${newWireId()}") { id } }`, () => null, 'notFound'],
      [
        'when it refused its arguments',
        'touchNote',
        `mutation { touchNote(id: "${newWireId()}") { id } }`,
        () => {
          throw new BadInputError('No.');
        },
        'badInput',
      ],
      ['when it returned a declared error', 'addNote', 'mutation { addNote(body: "x", colour: RED) { note { id } } }', () => taken, 'declaredError'],
    ] as const;

    for (const [when, operation, document, then, outcome] of cases) {
      it(when, async () => {
        const runner = await notes.start({ touchNote: () => null, [operation]: leaving(then) }, { schema });
        for (let i = 0; i < 5; i++) {
          const answer = await runner.execute({ document, caller: alice });
          const [late] = await notes.superuser`select count(*)::int as n from note where body like 'late %'`;
          assert.equal(late!['n'], 0);
          assert.equal(answer.outcome, outcome);
        }
      });
    }
  });

  it("undoes a handler's writes when it found nothing, whatever savepoints it made", async () => {
    const schema = `${fixtureDefinition('notes').schema}
      extend type Mutation { touchNote(id: ID!): Note @effect(kind: WRITE) @allow(roles: [MEMBER]) }`;
    const runner = await notes.start(
      {
        async touchNote({ tx }) {
          await tx`insert into note (id, body, colour) values (${newId()}, 'own savepoint', 'red')`;
          // The name the runner once used for its own.
          await tx.unsafe('SAVEPOINT graphql_command_runner_start');
          return null;
        },
      },
      { schema },
    );
    const answer = await runner.execute({ document: `mutation { touchNote(id: "${newWireId()}") { id } }`, caller: alice });
    assert.equal(answer.outcome, 'notFound');
    assert.equal(await notes.stored('own savepoint'), 0);
  });

  describe('once the handler has settled', () => {
    const schema = `${fixtureDefinition('notes').schema}
      extend type Mutation { touchNote(id: ID!): Note @effect(kind: WRITE) @allow(roles: [MEMBER]) }`;
    const touch = `mutation { touchNote(id: "${newWireId()}") { id } }`;
    const unlogged = async () => (await notes.superuser`select count(*)::int as n from unlogged_note`)[0]!['n'];

    before(async () => {
      // A table with no tenant column, which a late write after a COMMIT could reach in autocommit.
      await notes.db.migrate(`CREATE TABLE unlogged_note (body text); GRANT SELECT, INSERT ON unlogged_note TO ${ROLES.service};`);
    });

    it('waits for a query the handler started, and sends none it starts later', async () => {
      const seen: unknown[] = [];
      const runner = await notes.start({
        async addNote({ args, tx }) {
          const [row] = await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red') returning id, body, author_id`;
          // Started, not waited for: the call waits for it. What follows it is started after the handler settled.
          void tx`select pg_sleep(0.2)`
            .then(() => tx`insert into note (id, body, colour) values (${newId()}, 'started late', 'red')`)
            .catch((error: unknown) => seen.push(error));
          return { note: { id: row!['id'], body: row!['body'], colour: 'RED', authorId: row!['author_id'] } };
        },
      });
      const began = performance.now();
      const answer = await runner.execute({ document: ADD, variables: { body: 'waited for' }, caller: alice });
      assert.equal(answer.outcome, 'ok');
      assert.ok(performance.now() - began >= 190, 'the call waited for the slow query');
      assert.equal(await notes.stored('waited for'), 1);
      assert.equal(await notes.stored('started late'), 0);
      assert.equal(seen.length, 1);
      assert.equal((seen[0] as { code?: unknown }).code, 'ERR_CALL_OVER');
    });

    const addWith = (body: (tx: any) => Promise<void>) => ({
      async addNote({ tx, args }: { tx: any; args: Record<string, unknown> }) {
        await body(tx);
        const [row] = await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red') returning id, body, author_id`;
        return { note: { id: row.id, body: row.body, colour: 'RED', authorId: row.author_id } };
      },
    });

    it('finishes a call whose handler read a cursor with for await', async () => {
      const runner = await notes.start(
        addWith(async (tx) => {
          for await (const rows of tx`select generate_series(1, 5) as n`.cursor(2)) assert.ok(rows.length > 0);
          for await (const rows of tx`select generate_series(1, 5) as n`.cursor(2)) if (rows.length) break;
        }),
      );
      assert.equal((await runner.execute({ document: ADD, variables: { body: 'after a cursor' }, caller: alice })).outcome, 'ok');
    });

    it('sends a notification the handler did not wait for', async () => {
      const heard: string[] = [];
      const listening = await notes.superuser.listen('handler_note', (payload) => heard.push(payload));
      try {
        const runner = await notes.start(
          addWith(async (tx) => {
            void tx.notify('handler_note', 'sent');
          }),
        );
        assert.equal((await runner.execute({ document: ADD, variables: { body: 'notified' }, caller: alice })).outcome, 'ok');
        for (let i = 0; i < 50 && heard.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual(heard, ['sent']);
      } finally {
        await listening.unlisten();
      }
    });

    it('raises no unhandled rejection for SQL refused after the handler settled', async () => {
      const unhandled: unknown[] = [];
      const record = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', record);
      try {
        let send!: () => void;
        const runner = await notes.start(
          addWith(async (tx) => {
            send = () => {
              tx`select 1`.execute();
              void tx.savepoint((s: any) => s`select 1`);
              void tx.rollback();
              void tx.notify('handler_note', 'late');
            };
          }),
        );
        assert.equal((await runner.execute({ document: ADD, variables: { body: 'refused quietly' }, caller: alice })).outcome, 'ok');
        send();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', record);
      }
    });

    it('waits for a COPY the handler left open before going on', async () => {
      const runner = await notes.start({
        async addNote({ tx, args }: { tx: any; args: Record<string, unknown> }) {
          const [row] = await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red') returning id, body, author_id`;
          const stream = await tx`copy unlogged_note (body) from stdin`.writable();
          setTimeout(() => stream.end('copied\n'), 100);
          return { note: { id: row.id, body: row.body, colour: 'RED', authorId: row.author_id } };
        },
      });
      const began = performance.now();
      assert.equal((await runner.execute({ document: ADD, variables: { body: 'after a copy' }, caller: alice })).outcome, 'ok');
      assert.ok(performance.now() - began >= 90, 'the call waited for the COPY');
      assert.equal((await notes.superuser`select count(*)::int as n from unlogged_note where body = 'copied'`)[0]!['n'], 1);
      await notes.superuser`delete from unlogged_note`;
    });

    it('does not wait for a COPY TO STDOUT nobody reads', async () => {
      const runner = await notes.start(
        addWith(async (tx) => {
          await tx`copy (select generate_series(1, 10)) to stdout`.readable();
        }),
      );
      assert.equal((await runner.execute({ document: ADD, variables: { body: 'after an unread copy' }, caller: alice })).outcome, 'ok');
      assert.equal(await notes.stored('after an unread copy'), 1);
    });

    it('drops a large COPY TO STDOUT nobody reads, so what follows it is not blocked', async () => {
      let unread: any;
      const runner = await notes.start({
        async addNote({ tx, args }: { tx: any; args: Record<string, unknown> }) {
          const [row] = await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red') returning id, body, author_id`;
          unread = await tx`copy (select repeat('x', 100) from generate_series(1, 200000)) to stdout`.readable();
          return { note: { id: row.id, body: row.body, colour: 'RED', authorId: row.author_id } };
        },
      });
      const began = performance.now();
      assert.equal((await runner.execute({ document: ADD, variables: { body: 'after a large unread copy' }, caller: alice })).outcome, 'ok');
      assert.ok(performance.now() - began < 4000, 'not held to the wait limit');
      assert.equal(await notes.stored('after a large unread copy'), 1);
      // A reader that comes later fails, rather than getting part of it.
      await assert.rejects(async () => {
        for await (const chunk of unread) assert.ok(chunk);
      }, { code: 'ERR_CALL_OVER' });
    });

    it('fails a later error listener and pipe on a COPY TO STDOUT nobody read, with no partial data', async () => {
      let unread: any;
      const runner = await notes.start(
        addWith(async (tx) => {
          unread = await tx`copy (select generate_series(1, 10)) to stdout`.readable();
        }),
      );
      assert.equal((await runner.execute({ document: ADD, variables: { body: 'late listeners' }, caller: alice })).outcome, 'ok');
      const heard = await new Promise<{ code?: unknown }>((resolve) => unread.on('error', resolve));
      assert.equal(heard.code, 'ERR_CALL_OVER');
      assert.equal(unread.read(), null);
      const sink = new PassThrough();
      const sinkError = new Promise<{ code?: unknown }>((resolve) => sink.on('error', resolve));
      unread.pipe(sink);
      assert.equal((await sinkError).code, 'ERR_CALL_OVER');
    });

    it('drops a COPY TO STDOUT handed over after the handler settled', async () => {
      let late: Promise<any> | undefined;
      const runner = await notes.start({
        async addNote({ tx, args }: { tx: any; args: Record<string, unknown> }) {
          const [row] = await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red') returning id, body, author_id`;
          late = tx`copy (select repeat('x', 100) from generate_series(1, 200000)) to stdout`.readable();
          return { note: { id: row.id, body: row.body, colour: 'RED', authorId: row.author_id } };
        },
      });
      assert.equal((await runner.execute({ document: ADD, variables: { body: 'copy not awaited' }, caller: alice })).outcome, 'ok');
      assert.equal(await notes.stored('copy not awaited'), 1);
      await assert.rejects(async () => {
        for await (const chunk of await late!) assert.ok(chunk);
      }, { code: 'ERR_CALL_OVER' });
    });

    it('raises no uncaught exception for a COPY TO STDOUT that fails at once', async () => {
      const uncaught: unknown[] = [];
      const record = (error: unknown) => uncaught.push(error);
      process.on('uncaughtException', record);
      try {
        const runner = await notes.start(
          addWith(async (tx) => {
            await tx.unsafe('copy (select 1 / (5 - g) from generate_series(1, 10) g) to stdout').readable();
          }),
        );
        assert.equal((await runner.execute({ document: ADD, variables: { body: 'copy failed' }, caller: alice })).outcome, 'internal');
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(uncaught, []);
      } finally {
        process.off('uncaughtException', record);
      }
    });

    it('keeps what a savepoint started before the handler settled writes', async () => {
      const runner = await notes.start(
        addWith(async (tx) => {
          void tx.savepoint(async (sp: any) => {
            await sp`insert into note (id, body, colour) values (${newId()}, 'in a savepoint', 'red')`;
          });
        }),
      );
      assert.equal((await runner.execute({ document: ADD, variables: { body: 'beside a savepoint' }, caller: alice })).outcome, 'ok');
      assert.equal(await notes.stored('in a savepoint'), 1);
    });

    describe('when it leaves a query unsettled for 5 seconds', () => {
      const leftRunning = (start: (tx: any) => Promise<void>) =>
        notes.start({
          async addNote({ tx, args }: { tx: any; args: Record<string, unknown> }) {
            const [row] = await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red') returning id, body, author_id`;
            await start(tx);
            return { note: { id: row.id, body: row.body, colour: 'RED', authorId: row.author_id } };
          },
        });

      /** Whether every connection of the service's login is idle, outside a transaction, within 2 seconds. */
      const allIdle = async () => {
        for (let i = 0; i < 40; i++) {
          const [row] = await notes.superuser`select count(*)::int as n from pg_stat_activity where usename = ${ROLES.service} and datname = current_database() and state <> 'idle'`;
          if (row!['n'] === 0) return true;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return false;
      };

      it('ends the call as internal and its connection, keeping nothing', async () => {
        const runner = await leftRunning(async (tx) => {
          void tx.savepoint(() => new Promise(() => {}));
        });
        const began = performance.now();
        const answer = await runner.execute({ document: ADD, variables: { body: 'left a savepoint open' }, caller: alice });
        const took = performance.now() - began;
        assert.equal(answer.outcome, 'internal');
        assert.ok(took >= 4900 && took < 8000, `took ${took} ms`);
        assert.equal(lastRecord().errors[0]!.code, 'handler_left_work_running');
        assert.ok(await allIdle(), 'no connection is left in its transaction');
        assert.equal(await notes.stored('left a savepoint open'), 0);
        // The pool still serves calls.
        assert.equal((await (await notes.start()).execute({ document: ADD, variables: { body: 'next call' }, caller: alice })).outcome, 'ok');
      });

      it('ends a COPY left open on a pool of one connection, and the pool serves the next call', async () => {
        const sql = notes.db.connect(ROLES.service, { max: 1 });
        try {
          const handlers = {
            async addNote({ tx, args }: { tx: any; args: Record<string, unknown> }) {
              const [row] = await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red') returning id, body, author_id`;
              // A session setting that outlives the call: what the runner compares must not depend on it.
              if (args['body'] === 'zone on one') await tx.unsafe("set time zone 'Asia/Tokyo'");
              if (args['body'] === 'copy on one') (await tx`copy unlogged_note (body) from stdin`.writable()).write('half\n');
              return { note: { id: row.id, body: row.body, colour: 'RED', authorId: row.author_id } };
            },
          };
          const runner = await notes.start(handlers, { sql });
          assert.equal((await runner.execute({ document: ADD, variables: { body: 'zone on one' }, caller: alice })).outcome, 'ok');
          assert.equal((await runner.execute({ document: ADD, variables: { body: 'copy on one' }, caller: alice })).outcome, 'internal');
          assert.deepEqual(lastRecord().errors.map((e) => e.code), ['handler_left_work_running']);
          assert.ok(await allIdle(), 'no connection is left in its COPY');
          assert.equal((await runner.execute({ document: ADD, variables: { body: 'next on one' }, caller: alice })).outcome, 'ok');
          assert.equal(await notes.stored('copy on one'), 0);
          assert.equal(await notes.stored('next on one'), 1);
        } finally {
          await sql.end({ timeout: 0 });
        }
      });

      it('stops a statement left running on the server, not only the client side', async () => {
        const runner = await leftRunning(async (tx) => {
          void tx`select pg_sleep(12)`.catch(() => {});
        });
        const answer = await runner.execute({ document: ADD, variables: { body: 'left a sleep running' }, caller: alice });
        assert.equal(answer.outcome, 'internal');
        assert.deepEqual(lastRecord().errors.map((e) => e.code), ['handler_left_work_running']);
        assert.ok(await allIdle(), 'the sleeping backend is gone');
        assert.equal(await notes.stored('left a sleep running'), 0);
      });

      it("ends the server process by closing the connection from the runner's own side, with no slot to spare", async () => {
        // A login allowed one connection: the pool holds it, so ending the server process from another can't work.
        await notes.superuser.unsafe(`CREATE ROLE closer_login LOGIN PASSWORD 'closer_login' CONNECTION LIMIT 1 IN ROLE ${ROLES.service}`);
        const sql = notes.db.connect('closer_login', { max: 1 });
        try {
          const handlers = {
            async addNote({ tx, args }: { tx: any; args: Record<string, unknown> }) {
              const [row] = await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red') returning id, body, author_id`;
              if (args['body'] === 'closed by the runner') void tx`select pg_sleep(12)`.catch(() => {});
              return { note: { id: row.id, body: row.body, colour: 'RED', authorId: row.author_id } };
            },
          };
          const runner = await notes.start(handlers, { sql });
          const [before] = await notes.superuser`select pid from pg_stat_activity where usename = 'closer_login'`;
          assert.equal((await runner.execute({ document: ADD, variables: { body: 'closed by the runner' }, caller: alice })).outcome, 'internal');
          assert.deepEqual(lastRecord().errors.map((e) => e.code), ['handler_left_work_running']);
          let gone = false;
          for (let i = 0; i < 40 && !gone; i++) {
            gone = (await notes.superuser`select 1 from pg_stat_activity where pid = ${before!['pid']}`).length === 0;
            if (!gone) await new Promise((resolve) => setTimeout(resolve, 50));
          }
          assert.ok(gone, 'the server process is gone');
          assert.equal(await notes.stored('closed by the runner'), 0);
          assert.equal((await runner.execute({ document: ADD, variables: { body: 'after the close' }, caller: alice })).outcome, 'ok');
        } finally {
          await sql.end({ timeout: 0 });
          await notes.superuser.unsafe('DROP ROLE closer_login');
        }
      });

      it('ends a COPY left open, so no ROLLBACK waits behind it', async () => {
        const runner = await leftRunning(async (tx) => {
          const stream = await tx`copy unlogged_note (body) from stdin`.writable();
          stream.write('half written\n');
        });
        const answer = await runner.execute({ document: ADD, variables: { body: 'left a copy open' }, caller: alice });
        assert.equal(answer.outcome, 'internal');
        assert.equal(lastRecord().errors[0]!.code, 'handler_left_work_running');
        assert.ok(await allIdle(), 'no connection is left in its COPY');
        assert.equal(await notes.stored('left a copy open'), 0);
        assert.equal(await unlogged(), 0);
      });
    });

    const ends = [
      ['returns a result', 'ok', ADD, async (tx: any) => {
        const [row] = await tx`insert into note (id, body, colour) values (${newId()}, 'kept', 'red') returning id, body, author_id`;
        return { note: { id: row.id, body: row.body, colour: 'RED', authorId: row.author_id } };
      }],
      ['finds nothing', 'notFound', touch, () => null],
      ['refuses its arguments', 'badInput', touch, () => {
        throw new BadInputError('No.');
      }],
      ['returns a declared error', 'declaredError', ADD, () => taken],
    ] as const;
    for (const [what, outcome, document, end] of ends) {
      it(`sends none of the SQL it leaves behind, a COMMIT and a write included, when it ${what}`, async () => {
        const late: Promise<unknown>[] = [];
        const handler = async ({ tx }: { tx: any }) => {
          // Made now, sent once the handler has settled.
          const made = [tx.unsafe('COMMIT'), tx`insert into unlogged_note values ('late')`];
          const result = (async () => end(tx))();
          void result.catch(() => {}).finally(() => setImmediate(() => {
            const later = [() => tx`insert into unlogged_note values ('later')`, () => tx.savepoint((s: any) => s`select 1`), () => tx.notify('late', 'x')];
            for (const send of [...made.map((query) => () => query), ...later]) {
              late.push(Promise.resolve().then(send).then(() => 'sent', (error: { code?: unknown }) => error.code));
            }
          }));
          return result;
        };
        const runner = await notes.start({ touchNote: handler, addNote: handler }, { schema });
        const answer = await runner.execute({ document, variables: { body: 'x' }, caller: alice });
        assert.equal(answer.outcome, outcome);
        while (late.length < 5) await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(await Promise.all(late), Array(5).fill('ERR_CALL_OVER'));
        assert.equal(await unlogged(), 0);
      });
    }
  });

  describe('when a query failed and the handler hid it', () => {
    const hiding = (then: () => unknown) => {
      const handler = async ({ tx }: { tx: any }) => {
        await tx`select 1 / 0`.catch(() => {});
        return then();
      };
      return notes.start({ note: handler, addNote: handler });
    };
    const call = { document: ADD, variables: { body: 'x' }, caller: alice };

    it('a null entity is internal, never notFound', async () => {
      const answer = await (await hiding(() => null)).execute({ document: `{ note(id: "${newWireId()}") { id } }`, caller: alice });
      assert.equal(answer.outcome, 'internal');
    });

    it('a result is internal', async () => {
      assert.equal((await (await hiding(() => ({ note: null }))).execute(call)).outcome, 'internal');
    });

    it('a declared error and bad input still stand', async () => {
      assert.equal((await (await hiding(() => taken)).execute(call)).outcome, 'declaredError');
      const refusing = await hiding(() => {
        throw new BadInputError('No.');
      });
      assert.equal((await refusing.execute(call)).outcome, 'badInput');
    });
  });
});

const taken = { errors: [{ __typename: 'BodyTaken', message: 'Taken.', note: { id: newId(), body: 'x', colour: 'RED', authorId: newId() } }] };

describe('a handler that ends its transaction', () => {
  let notes: NotesDatabase;
  before(async () => {
    notes = await createNotesDatabase('ended');
  });
  after(() => notes.db.drop());

  const endings: Record<string, (tx: any) => Promise<unknown>> = {
    'commits it': (tx) => tx.unsafe('COMMIT'),
    'rolls it back': (tx) => tx.unsafe('ROLLBACK'),
    'commits it and begins another': async (tx) => {
      await tx.unsafe('COMMIT');
      await tx.unsafe('BEGIN');
    },
    "rolls it back with postgres.js's own tx.rollback()": (tx) => tx.rollback(),
  };
  const reports: Record<string, () => unknown> = {
    'a declared error': () => taken,
    'bad input': () => {
      throw new BadInputError('No.');
    },
    'a result': () => ({ note: null }),
  };

  for (const [how, end] of Object.entries(endings)) {
    for (const [what, report] of Object.entries(reports)) {
      it(`and ${how} gives internal, not ${what}`, async () => {
        const runner = await notes.start({
          async addNote({ tx }) {
            await end(tx);
            return report();
          },
        });
        const logged = notes.records.length;
        const answer = await runner.execute({ document: ADD, variables: { body: 'ended' }, caller: alice });
        assert.equal(answer.outcome, 'internal');
        assert.equal(notes.records.length, logged + 1);
        assert.equal(notes.records.at(-1)!.errors[0]!.type, 'TenantTransactionError');
      });
    }
    it(`and ${how} gives internal, not notFound, when a query finds nothing`, async () => {
      const runner = await notes.start({
        async note({ tx }) {
          await end(tx);
          return null;
        },
      });
      const answer = await runner.execute({ document: `{ note(id: "${newWireId()}") { id } }`, caller: alice });
      assert.equal(answer.outcome, 'internal');
      assert.equal(notes.records.at(-1)!.errors[0]!.type, 'TenantTransactionError');
    });
  }

  it('gives internal, with the error that stopped the check, when the connection is lost', async () => {
    const runner = await notes.start({
      async addNote({ tx }) {
        const [row] = await tx`select pg_backend_pid() as pid`;
        await notes.superuser`select pg_terminate_backend(${row!['pid']})`;
        return taken;
      },
    });
    const answer = await runner.execute({ document: ADD, variables: { body: 'lost' }, caller: alice });
    assert.equal(answer.outcome, 'internal');
    const [error] = notes.records.at(-1)!.errors;
    assert.ok(error!.code, 'it names the error');
    assert.notEqual(error!.type, 'TenantTransactionError');
  });

  it('leaves the pool usable', async () => {
    const runner = await notes.start();
    assert.equal((await runner.execute({ document: ADD, variables: { body: 'fine again' }, caller: alice })).outcome, 'ok');
  });
});

describe('schemas', () => {
  let notes: NotesDatabase;
  before(async () => {
    notes = await createNotesDatabase(
      'schemas',
      `CREATE SCHEMA "Odd name"; GRANT USAGE ON SCHEMA "Odd name" TO ${ROLES.service}; SET search_path = "Odd name"; ${NOTES_MIGRATION}`,
    );
  });
  after(() => notes.db.drop());

  it("are where a handler's tables and the key table are found", async () => {
    const runner = await notes.start({}, { schemas: ['Odd name'] });
    const document = 'mutation { addNote(body: "elsewhere", colour: RED, idempotencyKey: "k") { note { id } } }';
    const first = await runner.execute({ document, caller: alice });
    assert.equal(first.outcome, 'ok', JSON.stringify(notes.records));
    assert.deepEqual(await runner.execute({ document, caller: alice }), first);
  });
});

describe('the runner refuses to start against a database with a gap in the tenant wall', () => {
  let notes: NotesDatabase;
  before(async () => {
    notes = await createNotesDatabase('untrusted', notesTable(ROLES.service).replace('ALTER TABLE note FORCE ROW LEVEL SECURITY;', ''));
  });
  after(() => notes.db.drop());

  it("with pg-tenant-guard's own error, for the pool and for a named connection", async () => {
    const gap = (error: unknown) => error instanceof TenantWallError && error.gaps.some((g) => g.check === 'rls_not_forced');
    await assert.rejects(notes.start(), gap);
    await assert.rejects(notes.start({}, { wallCheck: { connectionUrl: notes.db.url(ROLES.service) } }), gap);
  });

  it('when the login is a superuser', async () => {
    const gap = (error: unknown) => error instanceof TenantWallError && error.gaps.some((g) => g.check === 'login_is_superuser');
    await assert.rejects(notes.start({}, { sql: notes.superuser }), gap);
  });
});
