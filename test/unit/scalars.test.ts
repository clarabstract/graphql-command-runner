import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createCommandRunner,
  encodeId,
  loadTypeDefs,
  newId,
  newWireId,
  parseDateText,
  parseDateTimeText,
  parseDecimalText,
  ServiceDefinitionError,
  type Caller,
  type Handler,
} from '../../src/index.ts';
import { SCHEMA_FILES, handlers as realHandlers } from '../fixtures/notes/service.ts';
import { fakeSql, memoryLogger } from '../support/fake-sql.ts';

const typeDefs = await loadTypeDefs(SCHEMA_FILES);
const member: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['notes:read', 'notes:write'] };
const json = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

async function setup(overrides: Record<string, Handler> = {}) {
  const { sql, transactions } = fakeSql();
  const runner = await createCommandRunner({ typeDefs, handlers: { ...realHandlers, ...overrides }, sql, serviceName: 'notes', logger: memoryLogger() });
  return { runner, transactions };
}

describe('the wire forms as text', () => {
  it('Date: YYYY-MM-DD, real calendar dates only', () => {
    assert.equal(parseDateText('2024-02-29'), '2024-02-29');
    for (const bad of ['2023-02-29', '1900-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '2026-1-01', '26-01-01', '0000-01-01', '2026-01-01T00:00:00Z', ' 2026-01-01']) {
      assert.equal(parseDateText(bad), undefined, bad);
    }
    assert.equal(parseDateText('2000-02-29'), '2000-02-29');
    for (const bad of ['２026-12-01', '2026-12-0١', '2026-12-01\n', '2026‐12-01']) assert.equal(parseDateText(bad), undefined, JSON.stringify(bad));
  });

  it('DateTime: RFC 3339 with an offset, moved to UTC, fraction kept to the digit', () => {
    const cases: [string, string][] = [
      ['2026-12-01T09:30:00Z', '2026-12-01T09:30:00Z'],
      ['2026-12-01t09:30:00z', '2026-12-01T09:30:00Z'],
      ['2026-12-01T09:30:00+02:00', '2026-12-01T07:30:00Z'],
      ['2026-12-01T00:30:00+05:45', '2026-11-30T18:45:00Z'],
      ['2026-12-31T23:30:00-01:00', '2027-01-01T00:30:00Z'],
      ['2026-12-01T09:30:00.123456789Z', '2026-12-01T09:30:00.123456789Z'],
      ['2026-12-01T09:30:00.120000-00:00', '2026-12-01T09:30:00.12Z'],
      ['2026-12-01T09:30:00.000Z', '2026-12-01T09:30:00Z'],
      ['0099-06-01T00:00:00Z', '0099-06-01T00:00:00Z'],
    ];
    for (const [given, expected] of cases) assert.equal(parseDateTimeText(given), expected, given);
    for (const bad of [
      '2026-12-01T09:30:00', '2026-12-01 09:30:00Z', '2026-12-01T09:30Z', '2026-12-01T24:00:00Z', '2026-12-01T09:60:00Z',
      '2026-12-01T09:30:60Z', '2026-12-01T09:30:00+24:00', '2026-12-01T09:30:00+0200', '2026-02-30T09:30:00Z',
      '2026-12-01T09:30:00.Z', '2026-12-01T09:30:00.1234567890Z', '0001-01-01T00:30:00+01:00',
    ]) {
      assert.equal(parseDateTimeText(bad), undefined, bad);
    }
    for (const bad of ['2026-12-01T09:30:00K', '2026-12-01İT09:30:00Z', '2026-12-01T09:30:0０Z', '2026-12-01T09:30:00.١Z', '2026-12-01T09:30:00Z\n', '2026-12-01T09:30:00−01:00']) {
      assert.equal(parseDateTimeText(bad), undefined, JSON.stringify(bad));
    }
  });

  it('Decimal: plain, no exponent, normalised without losing scale', () => {
    const cases: [string, string][] = [
      ['12.50', '12.50'], ['0012.5', '12.5'], ['+3', '3'], ['-0.00', '0.00'], ['-0', '0'], ['-1.5', '-1.5'], ['0.0001', '0.0001'],
      ['123456789012345678901234567890.123456789012345678901234567890', '123456789012345678901234567890.123456789012345678901234567890'],
    ];
    for (const [given, expected] of cases) assert.equal(parseDecimalText(given), expected, given);
    for (const bad of ['1e5', '1E-2', '.5', '5.', '1,5', 'NaN', 'Infinity', '', '--1', '0x10', ' 1', '1\n', '１', '1.٥', '−1', '¹']) {
      assert.equal(parseDecimalText(bad), undefined, JSON.stringify(bad));
    }
  });
});

describe('the framework scalars through execute', () => {
  const QUERY = `query ($day: Date, $at: DateTime, $amount: Decimal, $many: [AmountsInput!]) {
    scalarValues(day: $day, at: $at, amount: $amount, many: $many) { day at amount } }`;

  it('gives the handler normalised text, from variables and from literals, inside lists of input objects too', async () => {
    let seen: unknown;
    const { runner } = await setup({ scalarValues: ({ args }) => ((seen = args), null) });
    await runner.execute({
      document: QUERY,
      variables: { day: '2026-12-01', at: '2026-12-01T09:30:00.5+01:00', amount: '007.10', many: [{ day: '2024-02-29', at: '2026-01-01T00:00:00-05:00', amount: '-0' }] },
      caller: member,
    });
    const expected = {
      day: '2026-12-01', at: '2026-12-01T08:30:00.5Z', amount: '7.10',
      many: [{ day: '2024-02-29', at: '2026-01-01T05:00:00Z', amount: '0' }],
    };
    assert.deepEqual(seen, expected);
    await runner.execute({
      document: `{ scalarValues(day: "2026-12-01", at: "2026-12-01T09:30:00.5+01:00", amount: "007.10",
        many: [{ day: "2024-02-29", at: "2026-01-01T00:00:00-05:00", amount: "-0" }]) { day } }`,
      caller: member,
    });
    assert.deepEqual(seen, expected);
  });

  it('refuses a malformed value as bad input before any transaction, in variables and literals, alone or nested', async () => {
    const { runner, transactions } = await setup();
    const variables: Record<string, unknown>[] = [
      { day: '2026-02-30' }, { day: '2026/12/01' }, { day: 20261201 },
      { at: '2026-12-01T09:30:00' }, { at: '2026-12-01 09:30:00Z' }, { at: 1764581400000 },
      { amount: 1.5 }, { amount: 3 }, { amount: '1e5' }, { amount: 'NaN' },
      { many: [{ amount: '1' }, { amount: '1e5' }] }, { many: [{ day: '2026-02-30' }] }, { many: { at: 'soon' } },
    ];
    for (const v of variables) {
      const result = await runner.execute({ document: QUERY, variables: v, caller: member });
      assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT', JSON.stringify(v));
      assert.equal(result.data, undefined);
    }
    for (const literal of ['day: "2026-02-30"', 'amount: 1.5', 'amount: 3', 'amount: "1e5"', 'at: "yesterday"', 'many: [{ day: "x" }]', 'many: { amount: 2.5 }']) {
      const result = await runner.execute({ document: `{ scalarValues(${literal}) { day } }`, caller: member });
      assert.equal(result.errors?.[0]?.extensions['code'], 'BAD_USER_INPUT', literal);
    }
    assert.equal(transactions.length, 0);
  });

  it('sends what a handler returns in its wire form', async () => {
    const cases: [unknown, unknown][] = [
      [{ day: '2026-12-01', at: '2026-12-01T09:30:00+01:00', amount: '0012.50' }, { day: '2026-12-01', at: '2026-12-01T08:30:00Z', amount: '12.50' }],
      [{ day: new Date('2026-12-01'), at: new Date('2026-12-01T09:30:00.120Z'), amount: 12345678901234567890n }, { day: '2026-12-01', at: '2026-12-01T09:30:00.12Z', amount: '12345678901234567890' }],
      [{ day: null, at: null, amount: null }, { day: null, at: null, amount: null }],
    ];
    for (const [returned, sent] of cases) {
      const { runner } = await setup({ scalarValues: () => returned });
      const result = await runner.execute({ document: '{ scalarValues { day at amount } }', caller: member });
      assert.deepEqual(json(result), { data: { scalarValues: sent } });
    }
  });

  it('treats a value that has no wire form as an unexpected failure, including a decimal as a JS number', async () => {
    const bad: Record<string, unknown>[] = [
      { amount: 12.5 }, { amount: 3 }, { amount: '1e3' }, { amount: 'NaN' },
      { day: '2026-02-30' }, { day: new Date('2026-12-01T10:00:00Z') }, { day: 20261201 },
      { at: '2026-12-01T09:30:00' }, { at: new Date('nope') }, { at: 1764581400000 },
    ];
    for (const returned of bad) {
      const { runner, transactions } = await setup({ scalarValues: () => returned });
      const result = await runner.execute({ document: '{ scalarValues { day } }', caller: member });
      assert.equal(result.errors?.[0]?.extensions['code'], 'INTERNAL_SERVER_ERROR', JSON.stringify(returned, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v)));
      assert.equal(result.errors?.[0]?.message, 'Unexpected error.');
      assert.equal(transactions[0]?.outcome, 'rolled back');
    }
  });
});

const framework = await readFile(SCHEMA_FILES[0]!, 'utf8');

describe('default values of the framework scalars', () => {
  const start = (sdl: string, handler: Handler = () => null) =>
    createCommandRunner({ typeDefs: [framework, sdl], handlers: { a: handler }, sql: fakeSql().sql, serviceName: 's', logger: memoryLogger() });

  it('reach the handler in their wire form', async () => {
    let seen: unknown;
    const runner = await start(
      `enum Role { R } input I { at: DateTime = "2026-12-01T10:00:00+01:00" }
       type Query { a(amount: Decimal = "+01.50", i: I = {}): Int @allow(roles: [R]) }`,
      ({ args }) => ((seen = args), 1),
    );
    await runner.execute({ document: '{ a }', caller: { ...member, roles: ['R'], scopes: ['s:read'] } });
    assert.deepEqual(seen, { amount: '1.50', i: { at: '2026-12-01T09:00:00Z' } });
  });

  it('refuse to start when one is malformed', async () => {
    await assert.rejects(
      start('enum Role { R } type Query { a(day: Date = "2026-02-30"): Int @allow(roles: [R]) }'),
      (error: unknown) => error instanceof ServiceDefinitionError && error.problems.includes("Query.a.day has a default value that isn't a valid Date"),
    );
  });

  it('refuse to start when an ID default is not in wire form, naming the operation and argument', async () => {
    const wire = encodeId(newId())!;
    for (const bad of ['"abc"', '"5"', '5', `"${wire}0"`, `"${wire.slice(1)}"`, '"i' + wire.slice(1) + '"', '"8' + wire.slice(1) + '"', '"550e8400-e29b-41d4-a716-446655440000"']) {
      await assert.rejects(
        start(`enum Role { R } type Query { items(owner: ID = ${bad}): Int @allow(roles: [R]) }`),
        (error: unknown) => error instanceof ServiceDefinitionError && error.problems.some((p) => p.startsWith("Query.items.owner has a default value that isn't a valid ID")),
        bad,
      );
    }
    await assert.rejects(
      start('enum Role { R } input F { id: ID! } type Query { a(ids: [ID!] = ["bad"], f: F = { id: "bad" }): Int @allow(roles: [R]) }'),
      (error: unknown) =>
        error instanceof ServiceDefinitionError &&
        error.problems.includes("Query.a.ids has a default value at [0] that isn't a valid ID: expected 26 Crockford base32 characters") &&
        error.problems.includes("Query.a.f has a default value at .id that isn't a valid ID: expected 26 Crockford base32 characters"),
    );
  });

  it('start when an ID default is a wire-form ID, either case, and the handler gets the UUID', async () => {
    const id = newId();
    const wire = encodeId(id)!;
    let seen: unknown;
    const runner = await start(
      `enum Role { R } type Query { a(x: ID = "${wire}", y: ID = "${wire.toUpperCase()}", z: ID): Int @allow(roles: [R]) }`,
      ({ args }) => ((seen = args), 1),
    );
    await runner.execute({ document: '{ a }', caller: { ...member, roles: ['R'], scopes: ['s:read'] } });
    assert.deepEqual(seen, { x: id, y: id });
  });
});
