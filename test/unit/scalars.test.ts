import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ServiceDefinitionError,
  createCommandRunner,
  describeService,
  newId,
  type Caller,
  type ExecuteResult,
  type Handler,
} from '../../src/index.ts';
import { encodeId } from '../../src/ids.ts';
import { scalarRule } from '../../src/scalars.ts';
import { handlers as notesHandlers } from '../fixtures/notes/service.ts';
import { definitionOf, fixtureDefinition } from '../support/definitions.ts';
import { fakeSql, memoryLog } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

const member: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['notes:read', 'notes:write'] };
const noScopes: Caller = { ...member, scopes: [], roles: [] };
const noRoles: Caller = { ...member, roles: [] };
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
const messageOf = (result: ExecuteResult) => ('message' in result ? result.message : undefined);

async function setup(overrides: Record<string, Handler> = {}) {
  const { sql, transactions } = fakeSql();
  const log = memoryLog();
  const calls: string[] = [];
  const counted = Object.fromEntries(
    Object.entries({ ...notesHandlers, ...overrides }).map(([name, handler]) => [name, ((context) => (calls.push(name), handler(context))) as Handler]),
  );
  const runner = await createCommandRunner({ ...fixtureDefinition('notes'), handlers: counted, sql, logFailure: log.logFailure });
  return { runner, transactions, records: log.records, calls };
}

const rule = (name: string) => scalarRule(name)!;

describe('the wire forms as text', () => {
  it('Date: YYYY-MM-DD, real calendar dates from year 0001', () => {
    const date = rule('Date');
    assert.equal(date.input('2024-02-29'), '2024-02-29');
    assert.equal(date.input('2000-02-29'), '2000-02-29');
    assert.equal(date.input('0001-01-01'), '0001-01-01');
    for (const bad of ['2023-02-29', '1900-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '2026-1-01', '26-01-01', '0000-01-01', '2026-01-01T00:00:00Z', ' 2026-01-01']) {
      assert.equal(date.input(bad), undefined, bad);
    }
    for (const bad of ['２2026-12-01', '2026-12-0١', '2026-12-01\n', '2026‐12-01']) assert.equal(date.input(bad), undefined, JSON.stringify(bad));
  });

  it('DateTime: RFC 3339 with an offset, up to nine digits of fraction, moved to UTC', () => {
    const dateTime = rule('DateTime');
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
    for (const [given, expected] of cases) assert.equal(dateTime.input(given), expected, given);
    for (const bad of [
      '2026-12-01T09:30:00', '2026-12-01 09:30:00Z', '2026-12-01T09:30Z', '2026-12-01T24:00:00Z', '2026-12-01T09:60:00Z',
      '2026-12-01T09:30:60Z', '2026-12-01T09:30:00+24:00', '2026-12-01T09:30:00+0200', '2026-02-30T09:30:00Z',
      '2026-12-01T09:30:00.Z', '2026-12-01T09:30:00.1234567890Z', '0001-01-01T00:30:00+01:00',
    ]) {
      assert.equal(dateTime.input(bad), undefined, bad);
    }
    for (const bad of ['2026-12-01T09:30:00K', '2026-12-01İT09:30:00Z', '2026-12-01T09:30:0０Z', '2026-12-01T09:30:00.١Z', '2026-12-01T09:30:00Z\n', '2026-12-01T09:30:00−01:00']) {
      assert.equal(dateTime.input(bad), undefined, JSON.stringify(bad));
    }
  });

  it('Decimal: digits with an optional sign and fraction, no exponent, normalised without losing scale', () => {
    const decimal = rule('Decimal');
    const cases: [string, string][] = [
      ['12.50', '12.50'], ['0012.5', '12.5'], ['+3', '3'], ['-0.00', '0.00'], ['-0', '0'], ['-1.5', '-1.5'], ['0.0001', '0.0001'],
      ['123456789012345678901234567890.123456789012345678901234567890', '123456789012345678901234567890.123456789012345678901234567890'],
    ];
    for (const [given, expected] of cases) assert.equal(decimal.input(given), expected, given);
    for (const bad of ['1e5', '1E-2', '.5', '5.', '1,5', 'NaN', 'Infinity', '', '--1', '0x10', ' 1', '1\n', '１', '1.٥', '−1', '¹']) {
      assert.equal(decimal.input(bad), undefined, JSON.stringify(bad));
    }
  });

  it('Cursor, and any scalar the schema declares: any string, as sent', () => {
    for (const name of ['Cursor', 'Slug', 'Anything']) {
      assert.equal(rule(name).input('  as sent é '), '  as sent é ');
      assert.equal(rule(name).input(''), '');
    }
    assert.equal(scalarRule('ID'), undefined);
    assert.equal(scalarRule('String'), undefined);
    assert.equal(scalarRule('Int'), undefined);
  });
});

describe('the wire forms a handler may give', () => {
  it('Date: YYYY-MM-DD, or a JS Date at exactly midnight UTC', () => {
    const date = rule('Date');
    assert.equal(date.output('2026-12-01'), '2026-12-01');
    assert.equal(date.output(new Date('2026-12-01T00:00:00Z')), '2026-12-01');
    for (const bad of [new Date('2026-12-01T10:00:00Z'), new Date('2026-12-01T00:00:00.001Z'), new Date('nope'), '2026-02-30', '2026-12-01T00:00:00Z', 20261201, null]) {
      assert.equal(date.output(bad), undefined, String(bad));
    }
  });

  it('DateTime: an RFC 3339 string with an offset, or a valid JS Date, always in UTC', () => {
    const dateTime = rule('DateTime');
    assert.equal(dateTime.output('2026-12-01T09:30:00+01:00'), '2026-12-01T08:30:00Z');
    assert.equal(dateTime.output(new Date('2026-12-01T09:30:00.120Z')), '2026-12-01T09:30:00.12Z');
    assert.equal(dateTime.output(new Date('2026-12-01T09:30:00Z')), '2026-12-01T09:30:00Z');
    for (const bad of [new Date('nope'), '2026-12-01T09:30:00', 1764581400000, null, {}]) assert.equal(dateTime.output(bad), undefined, String(bad));
  });

  it('Decimal: a plain decimal string or a bigint, never a number', () => {
    const decimal = rule('Decimal');
    assert.equal(decimal.output('0012.50'), '12.50');
    assert.equal(decimal.output(12345678901234567890n), '12345678901234567890');
    assert.equal(decimal.output(-5n), '-5');
    for (const bad of [12.5, 3, '1e3', 'NaN', null, {}]) assert.equal(decimal.output(bad), undefined, String(bad));
  });

  it('Cursor, and any scalar the schema declares: a string, unchanged', () => {
    for (const name of ['Cursor', 'Slug']) {
      assert.equal(rule(name).output('Ab  Cd\t'), 'Ab  Cd\t');
      for (const bad of [7, null, {}, ['a']]) assert.equal(rule(name).output(bad), undefined);
    }
  });
});

describe('the framework scalars through execute', () => {
  const QUERY = `query ($day: Date, $at: DateTime, $amount: Decimal, $many: [AmountsInput!]) {
    scalarValues(day: $day, at: $at, amount: $amount, many: $many) { day } }`;

  it('gives the handler normalised text, the same from variables and from literals, inside lists of input objects too', async () => {
    let seen: unknown;
    const { runner } = await setup({ scalarValues: ({ args }) => ((seen = args), null) });
    await runner.execute({
      document: QUERY,
      variables: { day: '2026-12-01', at: '2026-12-01T09:30:00.5+01:00', amount: '007.10', many: [{ day: '2024-02-29', at: '2026-01-01T00:00:00-05:00', amount: '-0' }] },
      caller: member,
    });
    const expected = { day: '2026-12-01', at: '2026-12-01T08:30:00.5Z', amount: '7.10', many: [{ day: '2024-02-29', at: '2026-01-01T05:00:00Z', amount: '0' }] };
    assert.deepEqual(seen, expected);
    seen = undefined;
    await runner.execute({
      document: `{ scalarValues(day: "2026-12-01", at: "2026-12-01T09:30:00.5+01:00", amount: "007.10",
        many: [{ day: "2024-02-29", at: "2026-01-01T00:00:00-05:00", amount: "-0" }]) { day } }`,
      caller: member,
    });
    assert.deepEqual(seen, expected);
  });

  it('refuses a malformed value in a variable as bad input, before any transaction, alone or nested', async () => {
    const { runner, transactions, calls } = await setup();
    const variables: Record<string, unknown>[] = [
      { day: '2026-02-30' }, { day: '2026/12/01' }, { day: 20261201 },
      { at: '2026-12-01T09:30:00' }, { at: '2026-12-01 09:30:00Z' }, { at: 1764581400000 },
      { amount: 1.5 }, { amount: 3 }, { amount: '1e5' }, { amount: 'NaN' },
      { many: [{ amount: '1' }, { amount: '1e5' }] }, { many: [{ day: '2026-02-30' }] }, { many: { at: 'soon' } },
    ];
    for (const v of variables) {
      const result = await runner.execute({ document: QUERY, variables: v, caller: member });
      assert.equal(result.outcome, 'badInput', JSON.stringify(v));
      assert.equal(result.response.data, undefined);
    }
    assert.equal(transactions.length, 0);
    assert.deepEqual(calls, []);
  });

  it('refuses a malformed value in the document as bad input, before any transaction', async () => {
    const { runner, transactions } = await setup();
    for (const literal of ['day: "2026-02-30"', 'amount: 1.5', 'amount: 3', 'amount: "1e5"', 'at: "yesterday"', 'many: [{ day: "x" }]', 'many: { amount: 2.5 }']) {
      const result = await runner.execute({ document: `{ scalarValues(${literal}) { day } }`, caller: member });
      assert.equal(result.outcome, 'badInput', literal);
    }
    assert.equal(transactions.length, 0);
  });

  it('sends what a handler returns in its wire form, in the result and in the response', async () => {
    const cases: [unknown, unknown][] = [
      [{ day: '2026-12-01', at: '2026-12-01T09:30:00+01:00', amount: '0012.50' }, { day: '2026-12-01', at: '2026-12-01T08:30:00Z', amount: '12.50' }],
      [{ day: new Date('2026-12-01'), at: new Date('2026-12-01T09:30:00.120Z'), amount: 12345678901234567890n }, { day: '2026-12-01', at: '2026-12-01T09:30:00.12Z', amount: '12345678901234567890' }],
      [{ day: null, at: null, amount: null }, { day: null, at: null, amount: null }],
      [{}, { day: null, at: null, amount: null }],
    ];
    for (const [returned, sent] of cases) {
      const { runner } = await setup({ scalarValues: () => returned });
      const result = await runner.execute({ document: '{ scalarValues { day at amount } }', caller: member });
      assert.equal(result.outcome, 'ok');
      assert.deepEqual(plain(result.response), { data: { scalarValues: sent } });
      assert.deepEqual(plain(result.outcome === 'ok' && result.result), sent);
    }
  });

  it('treats a value that has no wire form as an unexpected failure at its path, including a decimal as a JS number', async () => {
    const bad: [string, Record<string, unknown>][] = [
      ['amount', { amount: 12.5 }], ['amount', { amount: 3 }], ['amount', { amount: '1e3' }], ['amount', { amount: 'NaN' }],
      ['day', { day: '2026-02-30' }], ['day', { day: new Date('2026-12-01T10:00:00Z') }], ['day', { day: 20261201 }],
      ['at', { at: '2026-12-01T09:30:00' }], ['at', { at: new Date('nope') }], ['at', { at: 1764581400000 }],
    ];
    for (const [field, returned] of bad) {
      const { runner, transactions, records } = await setup({ scalarValues: () => returned });
      const result = await runner.execute({ document: '{ scalarValues { day } }', caller: member });
      assert.equal(result.outcome, 'internal', JSON.stringify(returned, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v)));
      assert.equal(messageOf(result), 'Unexpected error.');
      assert.equal(transactions[0]?.outcome, 'rolled back');
      assert.equal(records[0]!.resultPath, `scalarValues.${field}`);
    }
  });
});

describe('a malformed value written in a document', () => {
  // Step 1 refuses these whoever sent them: a caller with no scopes and no roles gets bad input, not missingScope.
  const NUL = '\\u0000';
  const literals: [string, string][] = [
    ['an ID that is not in wire form', '{ note(id: "nope") { id } }'],
    ['an ID that is a number', '{ note(id: 5) { id } }'],
    ['an ID in a list', `{ echoIds(ids: ["${newWireId()}", "nope"]) }`],
    ['an ID in an input object', '{ echoIds(ids: [], pair: { first: "nope" }) }'],
    ['a Date that is no date', '{ scalarValues(day: "2026-02-30") { day } }'],
    ['a DateTime without an offset', '{ scalarValues(at: "2026-12-01T09:30:00") { day } }'],
    ['a Decimal with an exponent', '{ scalarValues(amount: "1e5") { day } }'],
    ['a Decimal written as a number', '{ scalarValues(amount: 1.5) { day } }'],
    ['a Date in a list of input objects', '{ scalarValues(many: [{ day: "x" }]) { day } }'],
    ['a NUL in a string', `mutation { addNote(body: "a${NUL}b", colour: RED) { note { id } } }`],
    ['an ID as the default of a variable', 'query ($id: ID = "nope") { note(id: $id) { id } }'],
    ['a Date as the default of a variable', 'query ($d: Date = "2026-02-30") { scalarValues(day: $d) { day } }'],
    ['a Decimal as the default of a variable', 'query ($a: Decimal = "1e5") { scalarValues(amount: $a) { day } }'],
    ['a NUL as the default of a variable', `mutation ($b: String = "a${NUL}") { addNote(body: $b, colour: RED) { note { id } } }`],
    ['an idempotencyKey that is empty', 'mutation { addNote(body: "b", colour: RED, idempotencyKey: "") { note { id } } }'],
    ['an idempotencyKey of 256 characters', `mutation { addNote(body: "b", colour: RED, idempotencyKey: "${'k'.repeat(256)}") { note { id } } }`],
    ['an idempotencyKey of 256 UTF-16 units that is 128 characters', `mutation { addNote(body: "b", colour: RED, idempotencyKey: "${'\u{1F600}'.repeat(128)}") { note { id } } }`],
    ['an idempotencyKey that is the empty default of a variable', 'mutation ($k: String = "") { addNote(body: "b", colour: RED, idempotencyKey: $k) { note { id } } }'],
    ['an idempotencyKey that is a default of 256 characters', `mutation ($k: String = "${'k'.repeat(256)}") { addNote(body: "b", colour: RED, idempotencyKey: $k) { note { id } } }`],
  ];
  for (const [what, document] of literals) {
    it(`is bad input, for a caller with no scopes and no roles: ${what}`, async () => {
      const { runner, transactions, calls } = await setup();
      for (const caller of [noScopes, noRoles, member]) {
        const result = await runner.execute({ document, caller });
        assert.equal(result.outcome, 'badInput', `${what} for ${caller.scopes.length ? 'a caller with scopes' : 'a caller with none'}`);
        assert.equal(result.response.errors?.[0]?.extensions.code, 'BAD_USER_INPUT');
      }
      assert.equal(transactions.length, 0);
      assert.deepEqual(calls, []);
    });
  }

  it('is passed by a well-formed value, which then meets the scope check', async () => {
    const { runner } = await setup();
    const sound = [
      '{ note(id: "00000000000000000000000000") { id } }',
      `{ note(id: "${newWireId().toUpperCase()}") { id } }`,
      '{ scalarValues(day: "2026-02-28", at: "2026-12-01T09:30:00.123+01:00", amount: "-1.50") { day } }',
      `mutation { addNote(body: "b", colour: RED, idempotencyKey: "${'k'.repeat(255)}") { note { id } } }`,
      `mutation { addNote(body: "b", colour: RED, idempotencyKey: "${'\u{1F600}'.repeat(127)}") { note { id } } }`,
      'mutation { addNote(body: "b", colour: RED, idempotencyKey: "a") { note { id } } }',
      'mutation ($k: String = "k") { addNote(body: "b", colour: RED, idempotencyKey: $k) { note { id } } }',
      'mutation ($k: String = null) { addNote(body: "b", colour: RED, idempotencyKey: $k) { note { id } } }',
    ];
    for (const document of sound) assert.equal((await runner.execute({ document, caller: noScopes })).outcome, 'missingScope', document);
  });
});

describe('a malformed value in a variable', () => {
  // Step 4 refuses these, after the scope and the roles: the same caller gets missingScope, then notAllowed, then bad input.
  const SCALARS = 'query ($day: Date, $at: DateTime, $amount: Decimal) { scalarValues(day: $day, at: $at, amount: $amount) { day } }';
  const ADD = 'mutation ($body: String!, $key: String) { addNote(body: $body, colour: RED, idempotencyKey: $key) { note { id } } }';
  const NOTE = 'query ($id: ID!) { note(id: $id) { id } }';
  const cases: [string, string, Record<string, unknown>][] = [
    ['an ID that is not in wire form', NOTE, { id: 'nope' }],
    ['an ID that is a UUID', NOTE, { id: '0195d6f2-7c1a-7b3e-9a4f-1c2d3e4f5a6b' }],
    ['an ID that is a number', NOTE, { id: 5 }],
    ['an ID with a letter Crockford leaves out', NOTE, { id: `${newWireId().slice(0, 25)}u` }],
    ['a required variable that is missing', NOTE, {}],
    ['a required variable that is null', NOTE, { id: null }],
    ['a Date that is no date', SCALARS, { day: '2026-02-30' }],
    ['a Date that is a number', SCALARS, { day: 20261201 }],
    ['a DateTime without an offset', SCALARS, { at: '2026-12-01T09:30:00' }],
    ['a DateTime with a leap second', SCALARS, { at: '2026-12-31T23:59:60Z' }],
    ['a Decimal that is a number', SCALARS, { amount: 1.5 }],
    ['a Decimal with an exponent', SCALARS, { amount: '1e5' }],
    ['a NUL in a string', ADD, { body: 'a\u0000b' }],
    ['a NUL in the body only after other text', ADD, { body: `${'x'.repeat(1000)}\u0000` }],
    ['an idempotencyKey that is empty', ADD, { body: 'b', key: '' }],
    ['an idempotencyKey of 256 characters', ADD, { body: 'b', key: 'k'.repeat(256) }],
    ['an idempotencyKey of 128 characters that are 256 UTF-16 units', ADD, { body: 'b', key: '\u{1F600}'.repeat(128) }],
    ['an idempotencyKey that is not text', ADD, { body: 'b', key: 7 }],
  ];
  for (const [what, document, variables] of cases) {
    it(`is bad input, after the scope and the roles: ${what}`, async () => {
      const { runner, transactions, calls } = await setup();
      const asNobody = await runner.execute({ document, variables, caller: noScopes });
      assert.equal(asNobody.outcome, 'missingScope', 'no scope');
      assert.equal((await runner.execute({ document, variables, caller: noRoles })).outcome, 'notAllowed', 'no role');
      const result = await runner.execute({ document, variables, caller: member });
      assert.equal(result.outcome, 'badInput');
      assert.equal(result.response.errors?.[0]?.extensions.code, 'BAD_USER_INPUT');
      assert.equal(result.response.data, undefined);
      assert.equal(transactions.length, 0);
      assert.deepEqual(calls, []);
    });
  }

  it('is not mistaken for a malformed value when it is only text that looks odd', async () => {
    const seen: unknown[] = [];
    const { runner } = await setup({ addNote: ({ args }) => (seen.push(args['body']), { note: { id: newId(), body: 'b', colour: 'RED', authorId: newId() } }) });
    const odd = ['', ' ', '\n', 'é\u{1F600}', 'a\\u0000b', '0'.repeat(10_000)];
    for (const body of odd) assert.equal((await runner.execute({ document: ADD, variables: { body }, caller: member })).outcome, 'ok', JSON.stringify(body).slice(0, 20));
    assert.deepEqual(seen, odd);
  });
});

describe('a scalar the schema declares, and Cursor', () => {
  async function start(handler: Handler) {
    const { sql } = fakeSql();
    const log = memoryLog();
    const definition = definitionOf(`
      scalar Slug
      type Query { echo(after: Cursor, slug: Slug): Slug @allow(roles: [MEMBER]) }
    `);
    const runner = await createCommandRunner({ ...definition, handlers: { echo: handler }, sql, logFailure: log.logFailure });
    return { runner, records: log.records, caller: { ...member, scopes: ['test-service:read'] } };
  }

  it('reaches the handler as the string sent, whatever it looks like, from variables and from literals', async () => {
    const seen: unknown[] = [];
    const { runner, caller } = await start(({ args }) => (seen.push(args), 'x'));
    const odd = ['  Ab  Cd ', '2026-02-30', '1e5', 'é\u{1F600}', '', 'a'.repeat(5000)];
    for (const text of odd) {
      assert.equal((await runner.execute({ document: 'query ($c: Cursor, $s: Slug) { echo(after: $c, slug: $s) }', variables: { c: text, s: text }, caller })).outcome, 'ok');
    }
    assert.equal((await runner.execute({ document: '{ echo(after: "2026-02-30", slug: "1e5") }', caller })).outcome, 'ok');
    assert.deepEqual(seen, [...odd.map((text) => ({ after: text, slug: text })), { after: '2026-02-30', slug: '1e5' }]);
  });

  it('refuses a value that is not a string, and a NUL, as bad input', async () => {
    const { runner, caller } = await start(() => 'x');
    for (const request of [
      { document: 'query ($s: Slug) { echo(slug: $s) }', variables: { s: 5 } },
      { document: 'query ($c: Cursor) { echo(after: $c) }', variables: { c: { a: 1 } } },
      { document: 'query ($s: Slug) { echo(slug: $s) }', variables: { s: 'a\u0000' } },
      { document: '{ echo(slug: 5) }' },
      { document: '{ echo(after: 1.5) }' },
      { document: '{ echo(slug: "a\\u0000") }' },
    ]) {
      assert.equal((await runner.execute({ ...request, caller })).outcome, 'badInput', request.document);
    }
  });

  it('is sent as the string the handler gave, unchanged', async () => {
    const { runner, caller } = await start(() => '  Ab  Cd\t');
    const result = await runner.execute({ document: '{ echo }', caller });
    assert.deepEqual(plain(result.response), { data: { echo: '  Ab  Cd\t' } });
  });

  it('is an unexpected failure when the handler gives anything but a string', async () => {
    for (const value of [7, {}, ['a'], true]) {
      const { runner, caller, records } = await start(() => value);
      const result = await runner.execute({ document: '{ echo }', caller });
      assert.equal(result.outcome, 'internal');
      assert.equal(records[0]!.resultPath, 'echo');
    }
  });
});

describe('default values', () => {
  async function start(sdl: string, handler: Handler = () => 1) {
    const { sql } = fakeSql();
    const runner = await createCommandRunner({ ...definitionOf(sdl), handlers: { a: handler }, sql, logFailure: () => {} });
    return { runner, caller: { ...member, scopes: ['test-service:read'] } };
  }
  const refusedFor = (sdl: string) => () => describeService(definitionOf(sdl));
  const defaultProblem = (object: string) => (error: unknown) =>
    error instanceof ServiceDefinitionError && error.problems.some((p) => p.check === 'default_value_invalid' && p.object === object);

  it('reach the handler in their wire form', async () => {
    let seen: unknown;
    const { runner, caller } = await start(
      `input I { at: DateTime = "2026-12-01T10:00:00+01:00" }
       type Query { a(amount: Decimal = "+01.50", i: I = {}): Int @allow(roles: [MEMBER]) }`,
      ({ args }) => ((seen = args), 1),
    );
    await runner.execute({ document: '{ a }', caller });
    assert.deepEqual(seen, { amount: '1.50', i: { at: '2026-12-01T09:00:00Z' } });
  });

  it('are refused when one is not a wire form of its type, naming the argument', () => {
    assert.throws(refusedFor('type Query { a(day: Date = "2026-02-30"): Int @allow(roles: [MEMBER]) }'), defaultProblem('a.day'));
    assert.throws(refusedFor('type Query { a(amount: Decimal = "1e5"): Int @allow(roles: [MEMBER]) }'), defaultProblem('a.amount'));
    assert.throws(refusedFor('input F { when: DateTime = "yesterday" } type Query { a(f: F): Int @allow(roles: [MEMBER]) }'), defaultProblem('F.when'));
  });

  it('are refused when an ID default is not in wire form, or a text default holds a NUL', () => {
    const wire = encodeId(newId())!;
    for (const bad of ['"abc"', '"5"', '5', `"${wire}0"`, `"${wire.slice(1)}"`, `"i${wire.slice(1)}"`, `"8${wire.slice(1)}"`, '"550e8400-e29b-41d4-a716-446655440000"']) {
      assert.throws(refusedFor(`type Query { items(owner: ID = ${bad}): Int @allow(roles: [MEMBER]) }`), defaultProblem('items.owner'), bad);
    }
    assert.throws(
      refusedFor('input F { id: ID! } type Query { a(ids: [ID!] = ["bad"]): Int @allow(roles: [MEMBER]) }'),
      defaultProblem('a.ids'),
    );
    assert.throws(refusedFor('input F { id: ID = "bad" } type Query { a(f: F): Int @allow(roles: [MEMBER]) }'), defaultProblem('F.id'));
    assert.throws(refusedFor('type Query { a(text: String = "a\\u0000b"): Int @allow(roles: [MEMBER]) }'), defaultProblem('a.text'));
  });

  it('are fine when an ID default is a wire-form ID, either case, and the handler gets the UUID', async () => {
    const id = newId();
    const wire = encodeId(id)!;
    let seen: unknown;
    const { runner, caller } = await start(
      `type Query { a(x: ID = "${wire}", y: ID = "${wire.toUpperCase()}", z: ID): Int @allow(roles: [MEMBER]) }`,
      ({ args }) => ((seen = args), 1),
    );
    await runner.execute({ document: '{ a }', caller });
    assert.deepEqual(seen, { x: id, y: id });
  });
});
