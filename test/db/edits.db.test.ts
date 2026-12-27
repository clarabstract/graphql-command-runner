// Edits against Postgres: the version each is based on, the lock it holds, and
// what two of them at once do.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EDIT_LIMITS, type Caller, type CommandRunner, type ExecuteResult, type Handler } from '../../src/index.ts';
import { decodeId } from '../../src/ids.ts';
import { handlers } from '../fixtures/workshop/service.ts';
import { ROLES } from '../support/cluster.ts';
import { newWireId } from '../support/ids.ts';
import { createWorkshopDatabase, member, type WorkshopDatabase } from '../support/workshop-database.ts';

const ONE = 'The record has changed since it was read. Read it again, then decide whether to repeat the change.';
const SEVERAL = 'At least one of the records has changed since it was read. Read them again, then decide whether to repeat the change.';
const RENAME = 'mutation ($id: ID!, $name: String!, $v: Int!, $key: String) { renameTool(id: $id, name: $name, expectedVersion: $v, idempotencyKey: $key) { tool { id version name } errors { __typename } } }';
const MOVE = 'mutation ($ids: [ID!]!, $shelf: ID!, $v: [RecordVersion!]!) { moveTools(ids: $ids, shelf: $shelf, expectedVersion: $v) { tools { id version } errors { __typename } } }';
const RENAME_ALL = 'mutation ($items: [RenameInput!]!, $v: [RecordVersion!]!) { renameTools(items: $items, expectedVersion: $v) { tools { id version name } } }';

const resultOf = (answer: ExecuteResult): any => {
  assert.ok('result' in answer, JSON.stringify(answer));
  return answer.result;
};
const refused = (answer: ExecuteResult, message: string) => {
  assert.equal(answer.outcome, 'outdated');
  assert.equal('message' in answer && answer.message, message);
  assert.deepEqual(answer.response, { errors: [{ message, extensions: { code: 'CONFLICT' } }] });
};

describe('edits against Postgres', () => {
  let workshop: WorkshopDatabase;
  let runner: CommandRunner;
  /** The operations whose handler was called. */
  const ran: string[] = [];
  const counted = (name: string): Handler => (context) => (ran.push(name), handlers[name]!(context));

  before(async () => {
    workshop = await createWorkshopDatabase('edits');
    runner = await workshop.start(Object.fromEntries(Object.keys(handlers).map((name) => [name, counted(name)])));
  });
  after(() => workshop.db.drop());

  const addTool = async (caller: Caller, name = 'saw'): Promise<string> =>
    resultOf(await runner.execute({ document: 'mutation ($name: String!) { addTool(name: $name) { id } }', variables: { name }, caller })).id;
  const rename = (caller: Caller, id: string, v: number, name: string, key?: string, using = runner) =>
    using.execute({ document: RENAME, variables: { id, v, name, key }, caller });
  const read = async (caller: Caller, id: string) => resultOf(await runner.execute({ document: `{ tool(id: "${id}") { id } }`, caller }));
  const move = (caller: Caller, ids: string[], v: { id: string; version: number }[], shelf = newWireId(), using = runner) =>
    using.execute({ document: MOVE, variables: { ids, v, shelf }, caller });
  const lastCode = () => workshop.records.at(-1)!.errors[0]!.code;

  it('go through at the version the record has, and then not at that one again', async () => {
    const caller = member();
    const id = await addTool(caller);
    const { tool } = resultOf(await rename(caller, id, 1, 'hand saw'));
    assert.deepEqual([tool.version, tool.name], [2, 'hand saw']);
    const before = ran.length;
    refused(await rename(caller, id, 1, 'band saw'), ONE);
    refused(await rename(caller, id, 3, 'band saw'), ONE);
    assert.equal(ran.length, before, 'the handler is not called');
    assert.equal((await read(caller, id)).name, 'hand saw');
  });

  it('are bad input with no version, before anything is looked at', async () => {
    const id = newWireId();
    for (const document of [`mutation { renameTool(id: "${id}", name: "x") { tool { id } } }`, `mutation { renameTool(id: "${id}", name: "x", expectedVersion: null) { tool { id } } }`]) {
      assert.equal((await runner.execute({ document, caller: member() })).outcome, 'badInput');
    }
  });

  it('never tell a record of another tenant from none: the handler reports what it finds', async () => {
    const id = await addTool(member());
    for (const missing of [id, newWireId()]) assert.equal((await rename(member(), missing, 1, 'theirs')).outcome, 'notFound');
  });

  it('are a failure when the record is not found and the handler reports a success, and nothing is kept', async () => {
    const caller = member();
    const careless = await workshop.start({
      async renameTool({ tx }) {
        await tx`insert into shelf (id, name) values (gen_random_uuid(), 'written anyway')`;
        return { tool: null };
      },
    });
    assert.equal((await rename(caller, newWireId(), 1, 'x', undefined, careless)).outcome, 'internal');
    assert.equal(lastCode(), 'ERR_EDITED_RECORD_NOT_FOUND');
    assert.equal((await workshop.superuser`select count(*)::int as n from shelf where name = 'written anyway'`)[0]!['n'], 0);
  });

  it('let one of two at once through, and the other waits for it and is outdated', async () => {
    const caller = member();
    const id = await addTool(caller);
    const slow = await workshop.start({
      async renameTool(context) {
        await context.tx`select pg_sleep(0.2)`;
        return handlers['renameTool']!(context);
      },
    });
    const answers = await Promise.all(['a', 'b', 'c'].map((name) => rename(caller, id, 1, name, undefined, slow)));
    assert.deepEqual(answers.map((a) => a.outcome).sort(), ['ok', 'outdated', 'outdated']);
    assert.equal((await read(caller, id)).version, 2);
  });

  it('let the one that waited through when the first kept nothing', async () => {
    const caller = member();
    const id = await addTool(caller);
    let first = true;
    const failing = await workshop.start({
      async renameTool(context) {
        if (!first) return handlers['renameTool']!(context);
        first = false;
        await handlers['renameTool']!(context);
        await context.tx`select pg_sleep(0.2)`;
        throw new Error('failed after writing');
      },
    });
    const answers = await Promise.all(['a', 'b'].map((name) => rename(caller, id, 1, name, undefined, failing)));
    assert.deepEqual(answers.map((a) => a.outcome).sort(), ['internal', 'ok']);
    assert.equal((await read(caller, id)).version, 2);
  });

  it('answer a keyed repeat before looking at the version, though the operation is declared idempotent', async () => {
    const caller = member();
    const id = await addTool(caller);
    const first = await rename(caller, id, 1, 'file', 'k');
    assert.equal(first.outcome, 'ok');
    const before = ran.length;
    assert.deepEqual(await rename(caller, id, 1, 'file', 'k'), first);
    assert.equal((await rename(caller, id, 2, 'file', 'k')).outcome, 'badInput', 'another version is another call');
    assert.equal(ran.length, before);
    refused(await rename(caller, id, 1, 'file', 'k2'), ONE);
    assert.equal((await rename(caller, id, 2, 'rasp', 'k2')).outcome, 'ok', 'an outdated call is not remembered');
  });

  it('take no part of a removal, or of an operation that adds a record', async () => {
    const caller = member();
    const id = await addTool(caller);
    await rename(caller, id, 1, 'x');
    assert.equal((await runner.execute({ document: `mutation { removeTool(id: "${id}") { tool { id } } }`, caller })).outcome, 'ok');
  });

  it('of a table with more than one row for an ID are a failure, and the handler is not called', async () => {
    const odd = await createWorkshopDatabase('edits_twice');
    try {
      await odd.db.migrate(`ALTER TABLE tool ADD COLUMN part integer NOT NULL DEFAULT 1, DROP CONSTRAINT tool_pkey, ADD PRIMARY KEY (tenant_id, id, part);`);
      const caller = member();
      const id = newWireId();
      for (const part of [1, 2]) await odd.superuser`insert into tool (tenant_id, id, name, part) values (${decodeId(caller.tenantId)!}, ${decodeId(id)!}, 'twice', ${part})`;
      let called = false;
      const using = await odd.start({ renameTool: () => ((called = true), { tool: null }), moveTools: () => ((called = true), { tools: [] }) });
      for (const answer of [await rename(caller, id, 1, 'x', undefined, using), await move(caller, [id], [{ id, version: 9 }], undefined, using)]) {
        assert.equal(answer.outcome, 'internal');
        assert.equal(odd.records.at(-1)!.errors[0]!.code, 'ERR_EDITED_RECORD_NOT_UNIQUE');
      }
      assert.equal(called, false);
    } finally {
      await odd.db.drop();
    }
  });

  describe('of several records', () => {
    const at = (version: number) => (id: string) => ({ id, version });

    it('go through when each has its version, in any order and any letter case', async () => {
      const caller = member();
      const ids = [await addTool(caller), await addTool(caller), await addTool(caller)];
      await rename(caller, ids[1]!, 1, 'x');
      const versions = [{ id: ids[2]!, version: 1 }, { id: ids[0]!.toUpperCase(), version: 1 }, { id: ids[1]!, version: 2 }];
      const { tools } = resultOf(await move(caller, ids, versions));
      assert.deepEqual(tools.map((t: { version: number }) => t.version).sort(), [2, 2, 3]);
    });

    it('take a single record for the list, as GraphQL does', async () => {
      const caller = member();
      const id = await addTool(caller);
      const document = `mutation { moveTools(ids: "${id}", shelf: "${newWireId()}", expectedVersion: {id: "${id}", version: 1}) { tools { version } } }`;
      assert.deepEqual(resultOf(await runner.execute({ document, caller })).tools.length, 1);
    });

    it('change none when one is outdated', async () => {
      const caller = member();
      const ids = [await addTool(caller), await addTool(caller)];
      await rename(caller, ids[0]!, 1, 'x');
      const before = ran.length;
      refused(await move(caller, ids, ids.map(at(1))), SEVERAL);
      assert.equal(ran.length, before);
      assert.equal((await read(caller, ids[1]!)).version, 1);
      const items = ids.map((id) => ({ id, name: 'y' }));
      refused(await runner.execute({ document: RENAME_ALL, variables: { items, v: ids.map(at(1)) }, caller }), SEVERAL);
      const right = [{ id: ids[0]!, version: 2 }, { id: ids[1]!, version: 1 }];
      assert.equal((await runner.execute({ document: RENAME_ALL, variables: { items, v: right }, caller })).outcome, 'ok');
    });

    it('are outdated when one is outdated and another is not found, and otherwise the handler reports what is missing', async () => {
      const caller = member();
      const ids = [await addTool(caller), newWireId()];
      refused(await move(caller, ids, ids.map(at(7))), SEVERAL);
      assert.equal((await move(caller, ids, ids.map(at(1)))).outcome, 'notFound');
      assert.equal((await read(caller, ids[0]!)).version, 1, 'what the handler changed is undone');
      const careless = await workshop.start({ moveTools: () => ({ tools: [] }) });
      assert.equal((await move(caller, ids, ids.map(at(1)), undefined, careless)).outcome, 'internal');
      assert.equal(lastCode(), 'ERR_EDITED_RECORD_NOT_FOUND');
    });

    it('are bad input when the list or the versions are wrong, after the scope and role', async () => {
      const [a, b, c] = [newWireId(), newWireId(), newWireId()];
      const many = Array.from({ length: EDIT_LIMITS.maxRecords + 1 }, newWireId);
      const wrong: [string, string[], { id: string; version: number }[]][] = [
        ['no record', [], []],
        ['too many records', many, many.map(at(1))],
        ['a record twice', [a, a], [at(1)(a)]],
        ['a record twice, in another letter case', [a, a.toUpperCase()], [a, a.toUpperCase()].map(at(1))],
        ['a record with no version', [a, b], [a].map(at(1))],
        ['a version for another record', [a], [a, b].map(at(1))],
        ['a version for another record in place of one', [a, b], [a, c].map(at(1))],
        ['two versions for one record', [a, b], [a, a].map(at(1))],
      ];
      const before = ran.length;
      for (const [what, ids, versions] of wrong) {
        assert.equal((await move(member(), ids, versions)).outcome, 'badInput', what);
        assert.equal((await move(member({ scopes: [] }), ids, versions)).outcome, 'missingScope', what);
        assert.equal((await move(member({ roles: [] }), ids, versions)).outcome, 'notAllowed', what);
      }
      assert.equal(ran.length, before);
      const most = many.slice(1);
      assert.equal((await move(member(), most, most.map(at(1)))).outcome, 'notFound');
    });

    it('never deadlock when two name the same records in opposite orders', async () => {
      const caller = member();
      const ids = await Promise.all(Array.from({ length: 20 }, () => addTool(caller)));
      const wide = await workshop.start({}, workshop.db.connect(ROLES.service, { max: 8 }));
      for (let version = 1; version <= 10; version++) {
        const orders = [ids, [...ids].reverse(), ids, [...ids].reverse()];
        const answers = await Promise.all(orders.map((order) => move(caller, order, order.map(at(version)), newWireId(), wide)));
        assert.deepEqual(answers.map((a) => a.outcome).sort(), ['ok', 'outdated', 'outdated', 'outdated']);
      }
    });
  });
});
