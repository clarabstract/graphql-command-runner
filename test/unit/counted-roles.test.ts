// Which of a caller's roles count, and that `execute` goes by the same ones.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCommandRunner, type Caller, type Handler } from '../../src/index.ts';
import { definitionOf } from '../support/definitions.ts';
import { fakeSql } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

const ADMIN = 'test-service:admin';
const caller = (roles: string[], scopes: string[] = []): Caller => ({ userId: newWireId(), tenantId: newWireId(), roles, scopes: ['test-service:read', 'test-service:write', ...scopes] });

async function start() {
  const { sql, transactions, runs } = fakeSql();
  const seen: string[][] = [];
  const schema = `enum Role { OWNER CHAT SCRIPT HELPER @chat } type Query { all: Int @allow(roles: [OWNER, CHAT, SCRIPT, HELPER]) own: Int @allow(roles: [OWNER]) }
    type Mutation { m: Int @effect(kind: WRITE) @allow(roles: [OWNER, CHAT, SCRIPT, HELPER]) }`;
  const keep: Handler = ({ caller: { roles } }) => (seen.push([...roles]), 1);
  const runner = await createCommandRunner({ ...definitionOf(''), schema, sql, handlers: { all: keep, own: keep, m: keep } });
  return { runner, transactions, runs, seen };
}

describe('countedRoles', () => {
  it('gives CHAT and the marked roles without the admin scope, and every declared one with it, in schema order', async () => {
    const { runner } = await start();
    const all = ['HELPER', 'SCRIPT', 'GHOST', 'OWNER', 'CHAT', 'HELPER', 'owner'];
    assert.deepEqual(runner.countedRoles(caller(all)), ['CHAT', 'HELPER']);
    assert.deepEqual(runner.countedRoles(caller(all, [ADMIN])), ['OWNER', 'CHAT', 'SCRIPT', 'HELPER']);
    assert.deepEqual(runner.countedRoles(caller([], [ADMIN])), [], 'the scope adds none');
    for (const scope of ['other:admin', `${ADMIN}s`, ADMIN.toUpperCase()]) assert.deepEqual(runner.countedRoles(caller(['OWNER'], [scope])), [], scope);
  });

  it('gives none for a caller that is malformed, and never throws', async () => {
    const { runner } = await start();
    const good = caller(['CHAT']);
    const throwing = Object.defineProperty({ ...good }, 'roles', { get: () => { throw new Error('no'); } });
    for (const bad of [undefined, null, 5, {}, { ...good, userId: 'x' }, { ...good, tenantId: undefined }, { ...good, roles: 'CHAT' }, { ...good, scopes: [1] }, throwing]) {
      assert.deepEqual(runner.countedRoles(bad as never), []);
    }
  });

  it('is what the role check, the transaction, the handler and the record of who ran what go by', async () => {
    const { runner, transactions, runs, seen } = await start();
    const partly = caller(['OWNER', 'HELPER']);
    assert.equal((await runner.execute({ document: '{ own }', caller: partly })).outcome, 'notAllowed');
    assert.equal((await runner.execute({ document: 'mutation { m }', caller: caller(['OWNER', 'SCRIPT']) })).outcome, 'notAllowed');
    assert.equal((await runner.execute({ document: 'mutation { m }', caller: partly })).outcome, 'ok');
    assert.equal((await runner.execute({ document: '{ own }', caller: { ...partly, scopes: [...partly.scopes, ADMIN] } })).outcome, 'ok');
    assert.deepEqual(seen, [['HELPER'], ['OWNER', 'HELPER']]);
    assert.deepEqual(transactions.map((t) => t.settings.roles), ['HELPER', 'OWNER,HELPER']);
    assert.equal(runs.length, 1);
    assert.ok(runs[0]!.includes('HELPER') && !runs[0]!.includes('OWNER,HELPER'));
  });
});
