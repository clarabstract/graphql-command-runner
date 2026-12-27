import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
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

  it("lets the database read the caller's tenant, user and counted roles inside the transaction", async () => {
    const caller = { ...alice, roles: ['ADMIN', 'made,up', 'MEMBER', 'ADMIN'] };
    const answer = await runner.execute({ document: '{ transactionSettings { roles } }', caller });
    assert.deepEqual(resultOf(answer), { tenantId: decodeId(alice.tenantId), userId: decodeId(alice.userId), roles: 'MEMBER,ADMIN', readOnly: true });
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
          // A null entity is no report of a failure, and a write that comes too late may fail.
          if (outcome === 'notFound') assert.ok(['notFound', 'internal'].includes(answer.outcome), answer.outcome);
          else assert.equal(answer.outcome, outcome);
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

  describe("a query the handler didn't wait for", () => {
    const schema = `${fixtureDefinition('notes').schema}
      extend type Mutation { touchNote(id: ID!): Note @effect(kind: WRITE) @allow(roles: [MEMBER]) }`;
    const touch = `mutation { touchNote(id: "${newWireId()}") { id } }`;
    const codeOf = (error: { code?: unknown }) => error.code;
    /** Adds the note asked for, after `body`. */
    const addWith = (body: (tx: any, caller: any) => unknown) => ({
      async addNote({ tx, args, caller }: { tx: any; args: Record<string, unknown>; caller: any }) {
        await body(tx, caller);
        const [row] = await tx`insert into note (id, body, colour) values (${newId()}, ${args['body'] as string}, 'red') returning id, body, author_id`;
        return { note: { id: row.id, body: row.body, colour: 'RED', authorId: row.author_id } };
      },
    });
    /** Runs `body` with a runner on a pool of one connection, so that every call shares it. */
    const onOneConnection = async (options: object, body: (start: (handlers: object) => Promise<CommandRunner>) => Promise<void>) => {
      const sql = notes.db.connect(ROLES.service, { max: 1, ...options });
      try {
        await body((handlers) => notes.start(handlers as never, { sql, schema: schema as never }));
      } finally {
        await sql.end({ timeout: 0 });
      }
    };
    const touchNote = () => null;

    it('is part of the call when it was sent before the handler settled', async () => {
      const runner = await notes.start({
        addNote: async (context: any) => {
          const answer = await addWith(() => {}).addNote(context);
          context.tx`insert into note (id, body, colour) select ${newId()}::uuid, 'not waited for', 'red' from pg_sleep(0.2)`.catch(() => {});
          return answer;
        },
      });
      const began = performance.now();
      assert.equal((await runner.execute({ document: ADD, variables: { body: 'waited for' }, caller: alice })).outcome, 'ok');
      assert.ok(performance.now() - began >= 190, 'the call waited for it');
      assert.equal(await notes.stored('waited for'), 1);
      assert.equal(await notes.stored('not waited for'), 1);
    });

    it('fails an ok call when it fails, and leaves a refusal as it is', async () => {
      const failing = (end: (context: any) => unknown) => async (context: any) => {
        const answer = await end(context);
        context.tx`select 1 / 0`.catch(() => {});
        return answer;
      };
      const ok = await notes.start({ addNote: failing(addWith(() => {}).addNote) });
      assert.equal((await ok.execute({ document: ADD, variables: { body: 'beside a failure' }, caller: alice })).outcome, 'internal');
      assert.equal(await notes.stored('beside a failure'), 0);
      const nothing = await notes.start({ touchNote: failing(() => null) }, { schema });
      assert.equal((await nothing.execute({ document: touch, caller: alice })).outcome, 'internal');
      const refused = await notes.start({ addNote: failing(() => taken) });
      assert.equal((await refused.execute({ document: ADD, variables: { body: 'x' }, caller: alice })).outcome, 'declaredError');
    });

    it("follows the runner's savepoint, even as the handler's first statement", async () => {
      // Were the savepoint sent after a statement that fails, it would fail too, and the refusal would be internal.
      const runner = await notes.start({
        addNote: async ({ tx }: any) => {
          await tx`select 1 / 0`.catch(() => {});
          return taken;
        },
      });
      const keyed = 'mutation ($key: String) { addNote(body: "x", colour: RED, idempotencyKey: $key) { note { id } errors { __typename } } }';
      for (const variables of [{}, { key: `first statement ${newWireId()}` }]) {
        assert.equal((await runner.execute({ document: keyed, variables, caller: alice })).outcome, 'declaredError');
      }
    });

    it("follows the runner's savepoint when the call claims a key, so a call that found nothing leaves no claim", async () => {
      let runs = 0;
      const runner = await notes.start({ touchNote: () => (runs++, null) }, { schema });
      const key = `found nothing ${newWireId()}`;
      const document = `mutation { touchNote(id: "${newWireId()}", idempotencyKey: "${key}") { id } }`;
      for (const run of [1, 2]) {
        assert.equal((await runner.execute({ document, caller: alice })).outcome, 'notFound');
        assert.equal(runs, run);
        assert.equal((await notes.superuser`select count(*)::int as n from idempotency_key where key = ${key}`)[0]!['n'], 0);
      }
    });

    it('is refused after a call that was rolled back too', async () => {
      await onOneConnection({}, async (start) => {
        for (const end of [() => taken, () => { throw new BadInputError('No.'); }, () => { throw new Error('broken'); }]) {
          let left: any;
          let made: any;
          const runner = await start({
            touchNote,
            addNote: ({ tx }: any) => {
              left = tx;
              made = tx.unsafe('COMMIT');
              return end();
            },
          });
          assert.notEqual((await runner.execute({ document: ADD, variables: { body: 'x' }, caller: alice })).outcome, 'ok');
          for (const send of [() => made, () => left`select 1`, () => left.savepoint((sp: any) => sp`select 1`)]) {
            await assert.rejects(async () => send(), { code: 'UNSAFE_TRANSACTION' });
          }
        }
      });
    });

    it('is refused once the transaction has ended, while another tenant has the connection', async () => {
      // A tenant table: the runners later tests start would be refused with a table outside the wall.
      await notes.db.migrate(`
        CREATE TABLE unlogged_note (tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid, id uuid DEFAULT gen_random_uuid(), body text, PRIMARY KEY (tenant_id, id));
        ALTER TABLE unlogged_note ENABLE ROW LEVEL SECURITY;
        ALTER TABLE unlogged_note FORCE ROW LEVEL SECURITY;
        CREATE POLICY tenant_wall ON unlogged_note AS RESTRICTIVE USING (tenant_id = current_setting('app.tenant_id')::uuid);
        CREATE POLICY anyone_inside ON unlogged_note USING (true);
        GRANT SELECT, INSERT ON unlogged_note TO ${ROLES.service};`);
      const file = new URL('../../.tmp/late-query.sql', import.meta.url);
      await writeFile(file, "insert into unlogged_note (body) values ('file')");
      let left: any;
      let made: any[] = [];
      let inner: any;
      const answers: Record<string, unknown> = {};
      const handlers = {
        touchNote,
        ...addWith(async (tx, caller) => {
          if (left === undefined) {
            left = tx;
            await tx.savepoint(async (sp: any) => void (inner = sp));
            made = [tx`insert into unlogged_note (body) values ('made')`, tx.unsafe('COMMIT'), tx`select 1 as n`.cursor(1)];
            return;
          }
          const tries: Record<string, () => unknown> = {
            'made earlier': () => made[0],
            'COMMIT made earlier': () => made[1],
            'cursor made earlier': async () => {
              for await (const rows of made[2]) assert.ok(rows);
            },
            tagged: () => left`insert into unlogged_note (body) values ('tagged')`,
            unsafe: () => left.unsafe('COMMIT'),
            savepoint: () => left.savepoint((sp: any) => sp`insert into unlogged_note (body) values ('savepoint')`),
            'in an old savepoint': () => inner`insert into unlogged_note (body) values ('inner')`,
            begin: () => left.begin((sp: any) => sp`insert into unlogged_note (body) values ('begin')`),
            notify: () => left.notify('late', 'x'),
            file: () => left.file(file),
            batch: () => left.batch([left`insert into unlogged_note (body) values ('batch')`]),
            forEach: () => left`insert into unlogged_note (body) values ('each') returning body`.forEach(() => {}),
            describe: () => left`select 1`.describe(),
            copy: () => left`copy unlogged_note (body) from stdin`.writable(),
            rollback: () => left.rollback(),
          };
          for (const [name, send] of Object.entries(tries)) answers[name] = await (async () => send())().then(() => 'sent', codeOf);
          const [row] = await tx`select current_setting('app.tenant_id') as tenant`;
          answers['tenant'] = row.tenant === caller.tenantId;
        }),
      };
      try {
        await onOneConnection({}, async (start) => {
          const runner = await start(handlers);
          assert.equal((await runner.execute({ document: ADD, variables: { body: 'left its tx' }, caller: alice })).outcome, 'ok');
          assert.equal((await runner.execute({ document: ADD, variables: { body: 'has the connection' }, caller: bob })).outcome, 'ok');
        });
      } finally {
        await rm(file, { force: true });
      }
      const { tenant, ...codes } = answers;
      assert.equal(tenant, true);
      assert.equal(Object.keys(codes).length, 15);
      assert.deepEqual(new Set(Object.values(codes)), new Set(['UNSAFE_TRANSACTION']), JSON.stringify(codes));
      assert.equal((await notes.superuser`select count(*)::int as n from unlogged_note`)[0]!['n'], 0);
      assert.deepEqual((await bodies(alice)).filter((body: string) => body === 'has the connection'), []);
    });

    it('never loses the writes of an ok call when it is a tx.rollback() that comes late', async () => {
      await onOneConnection({}, async (start) => {
        let turns = 0;
        const seen = new Set<string>();
        const runner = await start({
          touchNote,
          ...addWith((tx) => {
            const wait = turns;
            // Called a growing number of event-loop turns later, so that some land in each step after the handler settles.
            void (async () => {
              for (let i = 0; i <= wait; i++) await new Promise((resolve) => setImmediate(resolve));
              await tx.rollback();
            })().catch(() => {});
          }),
        });
        for (; turns < 60; turns++) {
          const body = `late rollback ${turns}`;
          const { outcome } = await runner.execute({ document: ADD, variables: { body }, caller: alice });
          seen.add(outcome);
          assert.equal(await notes.stored(body), outcome === 'ok' ? 1 : 0);
        }
        assert.deepEqual([...seen].sort(), ['internal', 'ok']);
      });
    });

    it("never runs in another tenant's transaction, over 300 calls that each leave a loop running", async () => {
      const ends: unknown[] = [];
      let wrong = 0;
      await onOneConnection({}, async (start) => {
        const runner = await start({
          touchNote: async ({ tx, caller }: any) => {
            const loop = async () => {
              for (;;) {
                const [row] = await tx`select current_setting('app.tenant_id', true) as tenant`;
                if (row.tenant !== caller.tenantId) wrong++;
              }
            };
            loop().catch((error) => ends.push(codeOf(error)));
            await tx`select 1`;
            return null;
          },
        });
        for (let i = 0; i < 300; i++) assert.equal((await runner.execute({ document: touch, caller: someone() })).outcome, 'notFound');
      });
      assert.equal(wrong, 0);
      assert.deepEqual(ends, Array(300).fill('UNSAFE_TRANSACTION'));
    });

    const limits = { connection: { statement_timeout: 500, idle_in_transaction_session_timeout: 500 } };
    const stuck = [
      ['that runs too long', (tx: any) => void tx`select pg_sleep(8)`.catch(() => {})],
      ['and never settles itself', () => new Promise(() => {})],
      ['when it is a cursor left half read', (tx: any) => tx`select generate_series(1, 5)`.cursor(1)[Symbol.asyncIterator]().next()],
    ] as const;
    for (const [what, leave] of stuck) {
      it(`ends by the login's timeouts ${what}, and the pool serves the next call`, async () => {
        await onOneConnection(limits, async (start) => {
          let first = true;
          const runner = await start({
            touchNote,
            ...addWith((tx) => {
              const wasFirst = first;
              first = false;
              return wasFirst ? leave(tx) : undefined;
            }),
          });
          const began = performance.now();
          assert.equal((await runner.execute({ document: ADD, variables: { body: `stuck ${what}` }, caller: alice })).outcome, 'internal');
          assert.ok(performance.now() - began < 5000);
          assert.equal((await runner.execute({ document: ADD, variables: { body: `after ${what}` }, caller: bob })).outcome, 'ok');
        });
        assert.equal(await notes.stored(`stuck ${what}`), 0);
        assert.equal(await notes.stored(`after ${what}`), 1);
      });
    }

    it('may be a savepoint, a notification or a cursor', async () => {
      const heard: string[] = [];
      const listening = await notes.superuser.listen('handler_note', (payload) => heard.push(payload));
      try {
        const runner = await notes.start(
          addWith(async (tx) => {
            tx.savepoint((sp: any) => sp`insert into note (id, body, colour) values (${newId()}, 'in a savepoint', 'red')`).catch(() => {});
            tx.notify('handler_note', 'sent').catch(() => {});
            for await (const rows of tx`select generate_series(1, 5) as n`.cursor(2)) if (rows.length) break;
          }),
        );
        assert.equal((await runner.execute({ document: ADD, variables: { body: 'beside a savepoint' }, caller: alice })).outcome, 'ok');
        assert.equal(await notes.stored('in a savepoint'), 1);
        for (let i = 0; i < 50 && heard.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual(heard, ['sent']);
      } finally {
        await listening.unlisten();
      }
    });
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

  it("with pg-tenant-guard's own error", async () => {
    const gap = (error: unknown) => error instanceof TenantWallError && error.gaps.some((g) => g.check === 'rls_not_forced');
    await assert.rejects(notes.start(), gap);
  });

  it('when the login is a superuser', async () => {
    const gap = (error: unknown) => error instanceof TenantWallError && error.gaps.some((g) => g.check === 'login_is_superuser');
    await assert.rejects(notes.start({}, { sql: notes.superuser }), gap);
  });
});
