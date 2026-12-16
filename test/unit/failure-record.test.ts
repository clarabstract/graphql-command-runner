import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { createCommandRunner, type Caller, type FailureRecord } from '../../src/index.ts';
import { handlers as notesHandlers } from '../fixtures/notes/service.ts';
import { fixtureDefinition } from '../support/definitions.ts';
import { fakeSql, memoryLog } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

const caller: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['notes:read', 'notes:write'] };

/** The record of the `internal` outcome of a call whose handler throws `thrown`. */
async function recordOf(thrown: unknown): Promise<FailureRecord> {
  const { sql } = fakeSql();
  const log = memoryLog();
  const runner = await createCommandRunner({
    ...fixtureDefinition('notes'),
    handlers: { ...notesHandlers, notes: () => { throw thrown; } },
    sql,
    logFailure: log.logFailure,
  });
  const result = await runner.execute({ document: '{ notes { id } }', caller });
  assert.equal(result.outcome, 'internal');
  assert.equal(log.records.length, 1);
  return log.records[0]!;
}

const first = async (thrown: unknown) => (await recordOf(thrown)).errors[0]!;
const PostgresError = postgres.PostgresError as unknown as new (fields: Record<string, unknown>) => Error;
const withCode = (code: unknown, message = 'm') => Object.assign(new Error(message), { code });
const THIS_FILE = /failure-record\.test\.ts:\d+:\d+$/;

describe('a failure record', () => {
  it('holds the name of the operation and no path for a failure that is not about the value', async () => {
    const record = await recordOf(new Error('boom'));
    assert.equal(record.operation, 'notes');
    assert.equal(record.resultPath, null);
    assert.equal(record.errors.length, 1);
  });

  it('has exactly the fields of an entry, each of the right kind', async () => {
    const [entry] = (await recordOf(new TypeError('boom'))).errors;
    assert.deepEqual(Object.keys(entry!).sort(), ['code', 'column', 'constraint', 'schema', 'stack', 'table', 'type']);
    assert.equal(entry!.type, 'TypeError');
    for (const key of ['code', 'schema', 'table', 'column', 'constraint'] as const) assert.equal(entry![key], null);
    assert.ok(Array.isArray(entry!.stack));
  });
});

describe('the type of an error', () => {
  it('is the name of its class, read from its prototype and never from its own name', async () => {
    class DatabaseDown extends Error {}
    assert.equal((await first(new DatabaseDown('m'))).type, 'DatabaseDown');
    assert.equal((await first(new RangeError('m'))).type, 'RangeError');
    const renamed = Object.assign(new DatabaseDown('m'), { name: 'SECRET-NAME' });
    assert.equal((await first(renamed)).type, 'DatabaseDown');
    const lying = Object.defineProperty(new TypeError('m'), 'constructor', { value: { name: 'Spoof' }, enumerable: false });
    assert.equal((await first(lying)).type, 'TypeError');
  });

  it('is the name of a class that has had its name changed, as the class says it', async () => {
    class A extends Error {}
    Object.defineProperty(A, 'name', { value: 'Renamed' });
    assert.equal((await first(new A('m'))).type, 'Renamed');
  });

  it('is Error when the class name is not a plain JavaScript identifier of at most 100 characters', async () => {
    for (const name of ['', 'has space', 'with-dash', '1starts', 'semi;colon', 'new\nline', 'x'.repeat(101), 'caf\u00e9', 'SECRET message']) {
      class A extends Error {}
      Object.defineProperty(A, 'name', { value: name });
      assert.equal((await first(new A('m'))).type, 'Error', JSON.stringify(name));
    }
    for (const name of ['x'.repeat(100), '_under', '$dollar', 'A1']) {
      class A extends Error {}
      Object.defineProperty(A, 'name', { value: name });
      assert.equal((await first(new A('m'))).type, name);
    }
  });

  it('is Error when the class name is not a string', async () => {
    class A extends Error {}
    Object.defineProperty(A, 'name', { value: 42 });
    assert.equal((await first(new A('m'))).type, 'Error');
  });

  it('is the typeof of anything thrown that is not an Error', async () => {
    const cases: [unknown, string][] = [
      ['text SECRET', 'string'],
      [42, 'number'],
      [true, 'boolean'],
      [undefined, 'undefined'],
      [null, 'object'],
      [{ message: 'SECRET', name: 'Error' }, 'object'],
      [[new Error('m')], 'object'],
      [10n, 'bigint'],
      [Symbol('SECRET'), 'symbol'],
      [() => 1, 'function'],
    ];
    for (const [thrown, type] of cases) {
      const entry = await first(thrown);
      assert.equal(entry.type, type, String(typeof thrown));
      assert.equal(entry.code, null);
      assert.deepEqual(entry.stack, []);
    }
  });

  it('is the typeof of an object that looks like an error but is not one, whatever it holds', async () => {
    const lookalike = { name: 'TypeError', message: 'SECRET', stack: 'TypeError: SECRET\n    at f (/secret/x.js:1:1)', code: 'SECRET_CODE', cause: new Error('SECRET') };
    const record = await recordOf(lookalike);
    assert.equal(record.errors.length, 1);
    assert.deepEqual(record.errors[0], { type: 'object', code: null, schema: null, table: null, column: null, constraint: null, stack: [] });
  });
});

describe('the causes of an error', () => {
  it('are listed in turn after the error, each as an entry of its own', async () => {
    const error = new Error('a', { cause: new TypeError('b', { cause: new RangeError('c') }) });
    const record = await recordOf(error);
    assert.deepEqual(record.errors.map((e) => e.type), ['Error', 'TypeError', 'RangeError']);
  });

  it('are at most 10 in all, the error included', async () => {
    let error = new Error('level 14');
    for (let i = 13; i >= 0; i--) error = new Error(`level ${i}`, { cause: error });
    const record = await recordOf(error);
    assert.equal(record.errors.length, 10);
    assert.doesNotMatch(JSON.stringify(record), /level/);
  });

  it('stop at one already listed, so a cycle gives each error once', async () => {
    const a = new Error('a');
    const b = new TypeError('b', { cause: a });
    (a as { cause?: unknown }).cause = b;
    assert.deepEqual((await recordOf(a)).errors.map((e) => e.type), ['Error', 'TypeError']);
    const self = new Error('self');
    (self as { cause?: unknown }).cause = self;
    assert.equal((await recordOf(self)).errors.length, 1);
  });

  it('stop at a cause that is missing, null or undefined', async () => {
    for (const cause of [undefined, null]) assert.equal((await recordOf(new Error('a', { cause }))).errors.length, 1);
  });

  it('include a cause that is not an error, as its typeof, and go no further', async () => {
    const record = await recordOf(new Error('a', { cause: { cause: new Error('deeper SECRET'), message: 'SECRET' } }));
    assert.deepEqual(record.errors.map((e) => e.type), ['Error', 'object']);
    const text = await recordOf(new Error('a', { cause: 'a string SECRET' }));
    assert.deepEqual(text.errors.map((e) => e.type), ['Error', 'string']);
    assert.doesNotMatch(JSON.stringify([record, text]), /SECRET/);
  });

  it('are described by their own class, code and stack, not by the error that holds them', async () => {
    const cause = Object.assign(new RangeError('b'), { code: 'ECONNREFUSED' });
    const [outer, inner] = (await recordOf(new Error('a', { cause }))).errors;
    assert.equal(outer!.code, null);
    assert.equal(inner!.type, 'RangeError');
    assert.equal(inner!.code, 'ECONNREFUSED');
  });
});

describe('the code of an error', () => {
  it('is null for any code that is not one of the kinds the record allows', async () => {
    for (const code of ['SOMETHING_ELSE', '23505', 'econnrefused', 'ECONNREFUSED ', 'ERR_', 'ERR_lower', 'ERR_WITH SPACE', 'ERR_WITH-DASH', 'err_lower', '', 5, true, {}, ['ERR_X'], null, undefined, 'x'.repeat(5000)]) {
      assert.equal((await first(withCode(code))).code, null, JSON.stringify(code) ?? 'undefined');
    }
  });

  it('is kept for a Node system or DNS error name, such as ECONNREFUSED', async () => {
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ENOENT', 'EACCES', 'ETIMEDOUT', 'EADDRINUSE', 'ENOTFOUND', 'ESERVFAIL']) {
      assert.equal((await first(withCode(code))).code, code);
    }
  });

  it('is kept for a code of capitals, digits and underscores that starts with ERR_', async () => {
    for (const code of ['ERR_INVALID_ARG_TYPE', 'ERR_X', 'ERR_A1_B2', 'ERR_CALLER_USER_ID']) assert.equal((await first(withCode(code))).code, code);
  });

  it('is kept for a code postgres.js gives its own errors', async () => {
    for (const code of ['CONNECTION_CLOSED', 'CONNECT_TIMEOUT', 'UNDEFINED_VALUE', 'NOT_TAGGED_CALL', 'MAX_PARAMETERS_EXCEEDED']) {
      assert.equal((await first(withCode(code))).code, code);
    }
  });

  it('is the SQLSTATE of a PostgresError from the postgres package', async () => {
    assert.equal((await first(new PostgresError({ code: '23505', message: 'm' }))).code, '23505');
    assert.equal((await first(new PostgresError({ code: '42P01', message: 'm' }))).code, '42P01');
    assert.equal((await first(new PostgresError({ code: 'XX000', message: 'm' }))).code, 'XX000');
  });

  it('is null for a PostgresError whose code is not a SQLSTATE and not a known code', async () => {
    for (const code of ['2350', '235055', '23-05', 'abcde', 23505, undefined]) assert.equal((await first(new PostgresError({ code, message: 'm' }))).code, null, String(code));
  });

  it('is null for a code a plain error has that only looks like a SQLSTATE', async () => {
    assert.equal((await first(withCode('23505'))).code, null);
    const lookalike = Object.assign(new Error('m'), { name: 'PostgresError', code: '23505', constraint_name: 'k' });
    assert.equal((await first(lookalike)).code, null);
  });

  it('is null when reading it throws', async () => {
    const error = new Error('m');
    Object.defineProperty(error, 'code', { get: () => { throw new Error('SECRET'); } });
    const entry = await first(error);
    assert.equal(entry.code, null);
    assert.equal(entry.type, 'Error');
  });
});

describe('the names Postgres gave', () => {
  const FIELDS = { code: '23505', message: 'duplicate key SECRET', schema_name: 'public', table_name: 'note', column_name: 'body', constraint_name: 'note_body_key' };

  it('are the schema, table, column and constraint of a PostgresError from the postgres package', async () => {
    const entry = await first(new PostgresError(FIELDS));
    assert.equal(entry.type, 'PostgresError');
    assert.deepEqual({ schema: entry.schema, table: entry.table, column: entry.column, constraint: entry.constraint }, { schema: 'public', table: 'note', column: 'body', constraint: 'note_body_key' });
  });

  it('are null for a plain error that has the same properties, whatever its name', async () => {
    for (const make of [() => Object.assign(new Error(FIELDS.message), FIELDS), () => Object.assign(new Error(FIELDS.message), FIELDS, { name: 'PostgresError' })]) {
      const entry = await first(make());
      assert.deepEqual({ schema: entry.schema, table: entry.table, column: entry.column, constraint: entry.constraint, code: entry.code }, { schema: null, table: null, column: null, constraint: null, code: null });
    }
  });

  it('are null for a PostgresError that lacks them, or holds them as anything but a name', async () => {
    const lacking = await first(new PostgresError({ code: '23505', message: 'm' }));
    assert.deepEqual([lacking.schema, lacking.table, lacking.column, lacking.constraint], [null, null, null, null]);
    const odd = await first(new PostgresError({ code: '23505', message: 'm', schema_name: 5, table_name: '', column_name: { a: 1 }, constraint_name: null }));
    assert.deepEqual([odd.schema, odd.table, odd.column, odd.constraint], [null, null, null, null]);
  });

  it('are null for one whose reading throws, and the rest are still given', async () => {
    const error = new PostgresError(FIELDS);
    Object.defineProperty(error, 'table_name', { get: () => { throw new Error('SECRET'); } });
    const entry = await first(error);
    assert.deepEqual([entry.schema, entry.table, entry.column, entry.constraint, entry.code], ['public', null, 'body', 'note_body_key', '23505']);
  });

  it('are those of a PostgresError that is a cause, for that entry alone', async () => {
    const [outer, inner] = (await recordOf(new Error('wrapped', { cause: new PostgresError(FIELDS) }))).errors;
    assert.equal(outer!.table, null);
    assert.equal(inner!.table, 'note');
  });
});

describe('what a record never holds', () => {
  const SECRET = 'SECRETTOKEN-8f3a';

  it('is the message of an error, or of a cause, or of an error that is not an Error', async () => {
    const record = await recordOf(new Error(SECRET, { cause: new TypeError(`${SECRET} again`, { cause: new PostgresError({ code: '23505', message: SECRET }) }) }));
    assert.equal(record.errors.length, 3);
    assert.doesNotMatch(JSON.stringify(record), new RegExp(SECRET));
    assert.doesNotMatch(JSON.stringify(await recordOf(SECRET)), new RegExp(SECRET));
    assert.doesNotMatch(JSON.stringify(await recordOf({ message: SECRET })), new RegExp(SECRET));
  });

  it('is any other property of an error', async () => {
    const error = Object.assign(new Error('m'), { detail: SECRET, hint: SECRET, query: `select '${SECRET}'`, parameters: [SECRET], extra: { deep: SECRET } });
    assert.doesNotMatch(JSON.stringify(await recordOf(error)), new RegExp(SECRET));
    const database = new PostgresError({ code: '23505', message: 'm', detail: `Key (body)=(${SECRET}) already exists.`, query: SECRET, where: SECRET });
    assert.doesNotMatch(JSON.stringify(await recordOf(database)), new RegExp(SECRET));
  });

  it('is a line of a message that looks like a stack frame, whether the message is still the one the error was made with or not', async () => {
    const message = `first line\n    at ${SECRET} (C:\\secret\\evil.js:1:2)\n    at /${SECRET}/evil2.js:3:4\n    at file:///${SECRET}/evil3.js:5:6`;
    const kept = await recordOf(new Error(message));
    assert.doesNotMatch(JSON.stringify(kept), new RegExp(SECRET));
    assert.ok(kept.errors[0]!.stack.length > 0, 'the real frames are still there');
    assert.ok(kept.errors[0]!.stack.every((entry) => !entry.includes('evil')));
    const changed = new Error('before');
    changed.message = message;
    assert.doesNotMatch(JSON.stringify(await recordOf(changed)), new RegExp(SECRET));
  });

  it('is anything when the message cannot be read', async () => {
    const error = new Error('m');
    Object.defineProperty(error, 'message', { get: () => { throw new Error(SECRET); } });
    const record = await recordOf(error);
    assert.doesNotMatch(JSON.stringify(record), new RegExp(SECRET));
    assert.equal(record.errors[0]!.type, 'Error');
  });
});

describe('getters that throw', () => {
  it('count as missing: the record is still made, from what can be read', async () => {
    const error = new TypeError('m');
    for (const name of ['code', 'cause', 'stack', 'message', 'name']) Object.defineProperty(error, name, { get: () => { throw new Error('getter'); } });
    const record = await recordOf(error);
    assert.equal(record.errors.length, 1);
    assert.equal(record.errors[0]!.type, 'TypeError');
    assert.equal(record.errors[0]!.code, null);
    assert.deepEqual(record.errors[0]!.stack, []);
  });

  it('end the chain of causes at the error whose cause cannot be read', async () => {
    const error = new Error('m');
    Object.defineProperty(error, 'cause', { get: () => { throw new Error('getter'); } });
    assert.equal((await recordOf(error)).errors.length, 1);
  });

  it('are survived by a cause that cannot be told apart either', async () => {
    const trap = new Proxy({}, { getPrototypeOf() { throw new Error('trap'); }, get() { throw new Error('trap'); } });
    const record = await recordOf(new Error('m', { cause: trap }));
    assert.deepEqual(record.errors.map((e) => e.type), ['Error', 'object']);
  });

  it('are survived by an error whose prototype constructor cannot be read', async () => {
    const proto = Object.create(Error.prototype, { constructor: { get: () => { throw new Error('getter'); } } });
    const error = Object.assign(Object.create(proto), {});
    const record = await recordOf(error);
    assert.equal(record.errors.length, 1);
    assert.equal(record.errors[0]!.type, 'Error');
  });
});

describe('the stack of an error', () => {
  /** An error with a stack of our own making, whose first line is the message it was made with. */
  const withStack = (...frames: string[]) => Object.assign(new Error('boom'), { stack: ['Error: boom', ...frames].join('\n') });

  it('is the places the error came from, innermost first, each as file:line:column', async () => {
    const entry = await first(new Error('boom'));
    assert.ok(entry.stack.length > 0);
    assert.match(entry.stack[0]!, THIS_FILE);
    for (const place of entry.stack) assert.match(place, /^(?:file:\/\/\/?.+|node:.+|[A-Za-z]:[\\/].+|\/.+):\d+:\d+$/, place);
  });

  it('keeps nothing but the location: no function name, no query or fragment of a URL, no other text', async () => {
    const entry = await first(
      withStack(
        '    at SECRET.method (file:///C:/app/x.js?token=SECRET#frag:10:20)',
        '    at async file:///C:/app/y.js:7:8',
        '    at node:internal/modules/run_main:1:2',
        '    at new Thing (C:\\app\\z.js:3:4)',
        '    at /usr/lib/w.js:5:6',
      ),
    );
    assert.deepEqual(entry.stack, ['file:///C:/app/x.js:10:20', 'file:///C:/app/y.js:7:8', 'node:internal/modules/run_main:1:2', 'C:\\app\\z.js:3:4', '/usr/lib/w.js:5:6']);
    assert.doesNotMatch(JSON.stringify(entry), /SECRET|token|frag|method|Thing/);
  });

  it('leaves out a line that is not in the form of a V8 frame, or whose file is not a file URL, a node module or an absolute path', async () => {
    const entry = await first(
      withStack(
        '    at nowhere',
        '    at <anonymous>',
        '    at eval (eval at f (file:///a.js:1:1), <anonymous>:1:1)',
        '    at http://evil.example/x.js:1:1',
        '    at relative/path.js:1:1',
        '    at ./relative.js:1:1',
        '    at file:///ok.js:1',
        '    at file:///ok.js:a:b',
        'not a frame at all /x.js:1:1',
        '    at file:///kept.js:9:9',
        '',
      ),
    );
    assert.deepEqual(entry.stack, ['file:///kept.js:9:9']);
  });

  it('has at most 50 entries', async () => {
    const entry = await first(withStack(...Array.from({ length: 80 }, (_, i) => `    at f${i} (file:///a.js:${i + 1}:1)`)));
    assert.equal(entry.stack.length, 50);
    assert.equal(entry.stack[0], 'file:///a.js:1:1');
    assert.equal(entry.stack[49], 'file:///a.js:50:1');
  });

  it('is empty when the stack is not text, or there is none', async () => {
    for (const stack of [undefined, null, 42, {}, '']) assert.deepEqual((await first(Object.assign(new Error('boom'), { stack }))).stack, [], String(stack));
  });

  it('is empty for something that is not an error, whatever stack it holds', async () => {
    assert.deepEqual((await first({ stack: 'Error: m\n    at f (file:///a.js:1:1)' })).stack, []);
  });
});
