// The record of who ran what, and records every tenant shares, against Postgres.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TenantWallError } from 'pg-tenant-guard';
import { BadInputError, OPERATION_RUN_TABLE_SQL, StartupCheckError, type Caller, type CommandRunner, type ExecuteResult, type StartupCheckFailure } from '../../src/index.ts';
import { decodeId } from '../../src/ids.ts';
import { ROLES, clusterSql } from '../support/cluster.ts';
import { newWireId } from '../support/ids.ts';
import { RUN_TABLE_GRANT } from '../support/notes-database.ts';
import { createWorkshopDatabase, member, type WorkshopDatabase } from '../support/workshop-database.ts';

const resultOf = (answer: ExecuteResult): any => {
  assert.ok('result' in answer, JSON.stringify(answer));
  return answer.result;
};
const uuid = (id: string) => decodeId(id)!;

describe('who ran what', () => {
  let workshop: WorkshopDatabase;
  let runner: CommandRunner;
  before(async () => {
    workshop = await createWorkshopDatabase('runs');
    runner = await workshop.start();
  });
  after(() => workshop.db.drop());

  const runsOf = async (caller: Caller) => [...(await workshop.superuser`select * from operation_run where tenant_id = ${uuid(caller.tenantId)} order by ran_at`)];
  const call = (caller: Caller, document: string, using = runner) => using.execute({ document, caller });

  it('is one row for each mutation that ends ok, with the roles that counted and the records given and given back', async () => {
    const caller = member({ roles: ['EDITOR', 'MEMBER', 'NOBODY'], scopes: ['workshop:write', 'workshop:read', 'workshop:admin'] });
    const shelf = newWireId();
    const { id } = resultOf(await call(caller, `mutation { addTool(name: "saw", shelf: "${shelf}") { name } }`));
    await call(caller, `mutation { renameTool(id: "${id}", name: "secret text", expectedVersion: 1, idempotencyKey: "secret key") { tool { name } } }`);
    const [added, renamed, ...more] = await runsOf(caller);
    assert.deepEqual(more, []);
    const { id: run, ran_at, ...row } = added!;
    assert.match(run, /^[0-9a-f]{8}-[0-9a-f]{4}-4/);
    assert.ok(Math.abs(Date.now() - ran_at.getTime()) < 60_000);
    // The shelf was given. As a link inside the tool given back it adds nothing.
    assert.deepEqual(row, {
      tenant_id: uuid(caller.tenantId),
      user_id: uuid(caller.userId),
      roles: ['MEMBER', 'EDITOR'],
      operation: 'addTool',
      records: [{ entity: 'shelf', id: uuid(shelf) }, { entity: 'tool', id: uuid(id) }],
    });
    assert.deepEqual([renamed!['operation'], renamed!['records']], ['renameTool', [{ entity: 'tool', id: uuid(id) }]]);
    assert.doesNotMatch(JSON.stringify(renamed), /secret/);
  });

  it('holds each ID of a list, once, and nothing of an ID the schema ties to no entity', async () => {
    const caller = member();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(resultOf(await call(caller, 'mutation { addTool(name: "saw") { id } }')).id);
    const shelf = newWireId();
    const listed = ids.map((id) => `"${id}"`).join(' ');
    const versions = ids.map((id) => `{id: "${id}", version: 1}`).join(' ');
    assert.equal((await call(caller, `mutation { moveTools(ids: [${listed}], shelf: "${shelf}", expectedVersion: [${versions}]) { tools { id } } }`)).outcome, 'ok');
    assert.equal((await call(caller, `mutation { noteId(anything: "${ids[0]}", text: "private") }`)).outcome, 'ok');
    const [moved, noted] = (await runsOf(caller)).slice(-2);
    const sorted = (records: { entity: string; id: string }[]) => records.map((r) => `${r.entity} ${r.id}`).sort();
    assert.deepEqual(sorted(moved!['records']), [`shelf ${uuid(shelf)}`, ...ids.map((id) => `tool ${uuid(id)}`)].sort());
    assert.deepEqual(noted!['records'], []);
  });

  it('is nothing for a query, a keyed repeat or any outcome but ok', async () => {
    const caller = member();
    const add = 'mutation { addTool(name: "saw", idempotencyKey: "k") { id } }';
    const { id } = resultOf(await call(caller, add));
    assert.equal((await call(caller, add)).outcome, 'ok');
    const throwing = await workshop.start({ addTool: () => { throw new BadInputError('no'); }, removeTool: () => { throw new Error('no'); } });
    const others: [string, string, CommandRunner?][] = [
      [`{ tool(id: "${id}") { id } }`, 'ok'],
      [`mutation { renameTool(id: "${newWireId()}", name: "x", expectedVersion: 1) { tool { id } } }`, 'notFound'],
      [`mutation { renameTool(id: "${id}", name: "x", expectedVersion: 5) { tool { id } } }`, 'outdated'],
      ['mutation { addTool(name: "x") { id } }', 'badInput', throwing],
      [`mutation { removeTool(id: "${id}") { tool { id } } }`, 'internal', throwing],
    ];
    for (const [document, outcome, using] of others) assert.equal((await call(caller, document, using)).outcome, outcome, document);
    assert.equal((await runsOf(caller)).length, 1);
  });

  it('keeps nothing of a call whose row can not be added', async () => {
    const caller = member();
    await workshop.db.asSuperuser(`REVOKE INSERT ON operation_run FROM ${ROLES.service}`);
    try {
      assert.equal((await call(caller, 'mutation { addTool(name: "unrecorded") { id } }')).outcome, 'internal');
      assert.equal(workshop.records.at(-1)!.errors[0]!.code, '42501');
    } finally {
      await workshop.db.asSuperuser(RUN_TABLE_GRANT);
    }
    assert.equal((await workshop.superuser`select count(*)::int as n from tool where name = 'unrecorded'`)[0]!['n'], 0);
  });

  it('is undone with everything else when the response is over the limit', async () => {
    const caller = member();
    const name = 'x'.repeat(10_000);
    const aliases = Array.from({ length: 450 }, (_, i) => `a${i}: name`).join(' ');
    const document = `mutation ($name: String!) { addTool(name: $name, idempotencyKey: "large") { ${aliases} } }`;
    const answer = await runner.execute({ document, variables: { name }, caller });
    assert.equal(answer.outcome, 'badInput');
    assert.match('message' in answer ? answer.message : '', /Select less, or ask for a smaller page/);
    assert.equal((await runsOf(caller)).length, 0);
    assert.equal((await workshop.superuser`select count(*)::int as n from tool where tenant_id = ${uuid(caller.tenantId)}`)[0]!['n'], 0);
    // The key was not used up, and once it is, a repeat that selects too much leaves its result as it was.
    const small = await runner.execute({ document: 'mutation ($name: String!) { addTool(name: $name, idempotencyKey: "large") { id } }', variables: { name }, caller });
    assert.equal(small.outcome, 'ok');
    assert.equal((await runner.execute({ document, variables: { name }, caller })).outcome, 'badInput');
    assert.deepEqual(resultOf(await runner.execute({ document: 'mutation ($name: String!) { addTool(name: $name, idempotencyKey: "large") { id } }', variables: { name }, caller })), resultOf(small));
    assert.equal((await runsOf(caller)).length, 1);
  });

  it('can be added to by the service and never read, changed or removed', async () => {
    const service = workshop.db.connect(ROLES.service);
    for (const text of ['select 1 from operation_run', "update operation_run set operation = 'x'", 'delete from operation_run', 'truncate operation_run']) {
      // Inside a tenant, as a handler is: only the missing right stands in the way.
      const inside = service.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', ${uuid(newWireId())}, true)`;
        await tx.unsafe(text);
      });
      await assert.rejects(inside, { code: '42501' }, text);
    }
  });

  describe('needs its table as it should be', () => {
    const refusal = (reason: StartupCheckFailure) => (error: unknown) => error instanceof StartupCheckError && error.reason === reason;
    const other = 'run_reader';
    before(() => clusterSql(`CREATE ROLE ${other} NOLOGIN; GRANT ${other} TO ${ROLES.service} WITH INHERIT FALSE`));
    after(async () => {
      await workshop.db.asSuperuser(`DROP OWNED BY ${other}`);
      await clusterSql(`DROP ROLE ${other}`);
    });

    const wrong: Record<string, string> = {
      'there is none': '',
      'the login may not add to it': OPERATION_RUN_TABLE_SQL,
      'the login may read it': `${OPERATION_RUN_TABLE_SQL} ${RUN_TABLE_GRANT} GRANT SELECT ON operation_run TO ${ROLES.service};`,
      'the login may read a column of it': `${OPERATION_RUN_TABLE_SQL} ${RUN_TABLE_GRANT} GRANT SELECT (operation) ON operation_run TO ${ROLES.service};`,
      'the login may refer to it': `${OPERATION_RUN_TABLE_SQL} ${RUN_TABLE_GRANT} GRANT REFERENCES ON operation_run TO ${ROLES.service};`,
      'everyone may read it': `${OPERATION_RUN_TABLE_SQL} ${RUN_TABLE_GRANT} GRANT SELECT ON operation_run TO PUBLIC;`,
      'a role the login could take up may read it': `${OPERATION_RUN_TABLE_SQL} ${RUN_TABLE_GRANT} GRANT SELECT ON operation_run TO ${other};`,
      'a column is of another type': `${OPERATION_RUN_TABLE_SQL} ${RUN_TABLE_GRANT} ALTER TABLE operation_run ALTER COLUMN records TYPE json;`,
      'a column is missing': `${OPERATION_RUN_TABLE_SQL} ${RUN_TABLE_GRANT} ALTER TABLE operation_run DROP COLUMN roles;`,
    };
    for (const [what, migration] of Object.entries(wrong)) {
      it(`and refuses to start when ${what}`, async () => {
        await workshop.db.migrate(`DROP TABLE IF EXISTS operation_run; ${migration}`);
        await assert.rejects(workshop.start(), refusal('run_table_unusable'));
      });
    }

    it('and starts once it is made and granted', async () => {
      await workshop.db.migrate(`DROP TABLE IF EXISTS operation_run; ${OPERATION_RUN_TABLE_SQL} ${RUN_TABLE_GRANT}`);
      await workshop.start();
    });

    it('as an edit does the version of its record', async () => {
      const changes: [string, string][] = [
        [`REVOKE UPDATE ON tool FROM ${ROLES.service}`, `GRANT UPDATE ON tool TO ${ROLES.service}`],
        ['ALTER TABLE tool RENAME COLUMN version TO edition', 'ALTER TABLE tool RENAME COLUMN edition TO version'],
        ['ALTER TABLE tool ALTER COLUMN version TYPE bigint', 'ALTER TABLE tool ALTER COLUMN version TYPE integer'],
        ['ALTER TABLE tool RENAME TO tools', 'ALTER TABLE tools RENAME TO tool'],
      ];
      for (const [change, back] of changes) {
        await workshop.db.migrate(change);
        await assert.rejects(workshop.start(), refusal('version_unreadable'), change);
        await workshop.db.migrate(back);
      }
      // One column that may be written is enough to lock a row.
      await workshop.db.migrate(`REVOKE UPDATE ON tool FROM ${ROLES.service}; GRANT UPDATE (name) ON tool TO ${ROLES.service}`);
      await workshop.start();
    });
  });
});

describe('records every tenant shares', () => {
  let workshop: WorkshopDatabase;
  let runner: CommandRunner;
  before(async () => {
    workshop = await createWorkshopDatabase('shared');
    runner = await workshop.start();
  });
  after(() => workshop.db.drop());
  const editor = () => member({ roles: ['EDITOR', 'MEMBER'], scopes: ['workshop:read', 'workshop:write', 'workshop:admin'] });

  it('are read by every tenant, and changed only by a role that may', async () => {
    const [here, there] = [member(), editor()];
    const { id } = resultOf(await runner.execute({ document: 'mutation { addTradeName(name: "Acme") { id } }', caller: here }));
    const rename = (caller: Caller, version: number) =>
      runner.execute({ document: `mutation { renameTradeName(id: "${id}", name: "Acme Tools", expectedVersion: ${version}) { version } }`, caller });
    assert.equal((await rename(here, 1)).outcome, 'notAllowed');
    assert.equal((await rename({ ...there, scopes: ['workshop:write'] }, 1)).outcome, 'notAllowed', 'the role counts only with the admin scope');
    assert.equal(resultOf(await rename(there, 1)).version, 2);
    assert.equal((await rename(there, 1)).outcome, 'outdated');
    assert.deepEqual(resultOf(await runner.execute({ document: '{ tradeNames { name } }', caller: member() })), [{ id, version: 2, name: 'Acme Tools' }]);
    const runs = await workshop.superuser`select tenant_id, operation from operation_run order by ran_at`;
    assert.deepEqual([...runs.map((r) => ({ ...r }))], [{ tenant_id: uuid(here.tenantId), operation: 'addTradeName' }, { tenant_id: uuid(there.tenantId), operation: 'renameTradeName' }]);
  });

  it('are refused at startup when their table does not match their spec', async () => {
    const gap = (check: string) => (error: unknown) => error instanceof TenantWallError && error.gaps.some((g) => g.check === check);
    const policy = (roles: string) => `CREATE POLICY may_change ON trade_name FOR UPDATE USING (string_to_array(current_setting('app.roles'), ',') && array[${roles}])`;
    await workshop.db.migrate(`DROP POLICY may_change ON trade_name; ${policy("'EDITOR', 'MEMBER'")}`);
    await assert.rejects(workshop.start(), gap('shared_table_policies_differ'));
    await workshop.db.migrate(`DROP POLICY may_change ON trade_name; ${policy("'EDITOR'")}`);
    await workshop.start();
    await workshop.db.migrate('ALTER TABLE trade_name RENAME TO trade_names');
    await assert.rejects(workshop.start(), gap('shared_table_missing'));
  });
});
