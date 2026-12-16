import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCommandRunner, newId, type Caller, type ExecuteResult, type Handler } from '../../src/index.ts';
import { decodeId, encodeId, isWireId } from '../../src/ids.ts';
import { handlers as notesHandlers } from '../fixtures/notes/service.ts';
import { fixtureDefinition } from '../support/definitions.ts';
import { fakeSql, memoryLog } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

describe('wire-form IDs', () => {
  it('encodes the smallest and largest UUIDs', () => {
    assert.equal(encodeId('00000000-0000-0000-0000-000000000000'), '0'.repeat(26));
    assert.equal(encodeId('ffffffff-ffff-ffff-ffff-ffffffffffff'), `7${'z'.repeat(25)}`);
  });

  it('encodes a known UUID to 26 lower-case Crockford base32 characters, and back', () => {
    const uuid = '0195d6f2-7c1a-7b3e-9a4f-1c2d3e4f5a6b';
    const wire = encodeId(uuid)!;
    assert.match(wire, /^[0-9a-hjkmnp-tv-z]{26}$/);
    assert.equal(decodeId(wire), uuid);
  });

  it('round-trips random UUIDs', () => {
    for (let i = 0; i < 500; i++) {
      const uuid = crypto.randomUUID();
      assert.equal(decodeId(encodeId(uuid)), uuid);
    }
  });

  it('accepts either case on the way in and always sends lower case', () => {
    const wire = newWireId();
    assert.equal(wire, wire.toLowerCase());
    assert.equal(decodeId(wire.toUpperCase()), decodeId(wire));
    assert.ok(isWireId(wire.toUpperCase()));
  });

  it('lower-cases an upper-case UUID it encodes', () => {
    const uuid = crypto.randomUUID();
    assert.equal(encodeId(uuid.toUpperCase()), encodeId(uuid));
  });

  it('sorts wire IDs the way their UUIDs sort', () => {
    const uuids = Array.from({ length: 200 }, () => crypto.randomUUID());
    assert.deepEqual([...uuids].sort().map((u) => encodeId(u)), uuids.map((u) => encodeId(u)!).sort());
  });

  const malformed: [string, unknown][] = [
    ['too short', '0'.repeat(25)],
    ['too long', '0'.repeat(27)],
    ['empty', ''],
    ['the letter i', `0${'i'.repeat(25)}`],
    ['the letter l', `0${'l'.repeat(25)}`],
    ['the letter o', `0${'o'.repeat(25)}`],
    ['the letter u', `0${'u'.repeat(25)}`],
    ['punctuation', `0${'-'.repeat(25)}`],
    ['a first character past 128 bits', `8${'0'.repeat(25)}`],
    ['the 36-character UUID form', '0195d6f2-7c1a-7b3e-9a4f-1c2d3e4f5a6b'],
    ['a number', 12345],
    ['null', null],
    ['surrounding spaces', ` ${'0'.repeat(26)} `],
    ['a trailing newline', `${'0'.repeat(26)}\n`],
    ['the Kelvin sign, which lowercases to k', `${'0'.repeat(25)}K`],
    ['a fullwidth digit', `０${'0'.repeat(25)}`],
    ['an Arabic-Indic digit', `${'0'.repeat(25)}٣`],
    ['a dotted capital I', `${'0'.repeat(25)}İ`],
  ];
  for (const [label, value] of malformed) {
    it(`refuses ${label}`, () => {
      assert.equal(decodeId(value), undefined);
      assert.equal(isWireId(value), false);
    });
  }

  it("refuses to encode what isn't a UUID", () => {
    assert.equal(encodeId('not-a-uuid'), undefined);
    assert.equal(encodeId(`${crypto.randomUUID().slice(0, 35)}０`), undefined);
    assert.equal(encodeId(`${crypto.randomUUID()}\n`), undefined);
    assert.equal(encodeId(42), undefined);
  });
});

describe('newId', () => {
  it('makes a version 7, RFC 9562 variant UUID carrying the current time, in lower case', () => {
    const before = Date.now();
    const id = newId();
    const after = Date.now();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const ms = parseInt(id.replace(/-/g, '').slice(0, 12), 16);
    assert.ok(ms >= before && ms <= after);
  });

  it('makes IDs that sort in the order they were made, as UUIDs and on the wire', () => {
    const ids = Array.from({ length: 20_000 }, () => newId());
    assert.equal(new Set(ids).size, ids.length, 'all distinct');
    assert.deepEqual([...ids].sort(), ids);
    const wire = ids.map((id) => encodeId(id)!);
    assert.deepEqual([...wire].sort(), wire);
  });
});

describe('IDs through execute', () => {
  const caller: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['notes:read', 'notes:write'] };
  const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
  const codes = (result: ExecuteResult) => (result.response.errors ?? []).map((e) => e.extensions.code);
  const messages = (result: ExecuteResult) => (result.response.errors ?? []).map((e) => e.message);

  async function setup(overrides: Record<string, Handler> = {}) {
    const { sql, transactions } = fakeSql();
    const log = memoryLog();
    const runner = await createCommandRunner({ ...fixtureDefinition('notes'), handlers: { ...notesHandlers, ...overrides }, sql, logFailure: log.logFailure });
    return { runner, transactions, records: log.records };
  }

  it('sends every ID in the result in wire form, and in the response too', async () => {
    const n = { id: newId(), body: 'b', colour: 'RED', authorId: newId() };
    const { runner } = await setup({ note: () => n });
    const result = await runner.execute({ document: `{ note(id: "${newWireId()}") { id authorId } }`, caller });
    assert.equal(result.outcome, 'ok');
    assert.deepEqual(plain(result.response), { data: { note: { id: encodeId(n.id), authorId: encodeId(n.authorId) } } });
    assert.equal(result.outcome === 'ok' && (result.result as Record<string, unknown>)['id'], encodeId(n.id));
  });

  it('takes the IDs a handler returns in any case', async () => {
    const id = newId();
    const { runner } = await setup({ note: () => ({ id: id.toUpperCase(), body: 'b', colour: 'RED', authorId: id.toUpperCase() }) });
    const result = await runner.execute({ document: `{ note(id: "${newWireId()}") { id } }`, caller });
    assert.deepEqual(plain(result.response), { data: { note: { id: encodeId(id) } } });
  });

  it('refuses a handler value that is not a UUID, such as a wire-form ID, as internal, naming the path in the log only', async () => {
    for (const bad of ['42', encodeId(newId())!, 7, null, '']) {
      const { runner, records } = await setup({ note: () => ({ id: bad, body: 'b', colour: 'RED', authorId: newId() }) });
      const result = await runner.execute({ document: `{ note(id: "${newWireId()}") { id } }`, caller });
      assert.equal(result.outcome, 'internal', String(bad));
      assert.doesNotMatch(JSON.stringify(result), /note\.id/);
      assert.equal(records[0]!.resultPath, 'note.id');
    }
  });

  it('refuses a malformed ID as bad input, before any transaction, in arguments, lists, input objects and variables', async () => {
    const { runner, transactions } = await setup();
    const bad = [
      '0195d6f2-7c1a-7b3e-9a4f-1c2d3e4f5a6b',
      'abc',
      `${newWireId()}x`,
      '01m71gwf76ejp9zprexytb7t1o',
      `${newWireId().slice(0, 25)}K`,
      '',
    ];
    for (const id of bad) {
      const result = await runner.execute({ document: 'query ($id: ID!) { note(id: $id) { id } }', variables: { id }, caller });
      assert.equal(result.outcome, 'badInput', id);
      assert.deepEqual(codes(result), ['BAD_USER_INPUT']);
    }
    const inList = await runner.execute({ document: 'query ($ids: [ID!]!) { echoIds(ids: $ids) }', variables: { ids: [newWireId(), 'nope'] }, caller });
    assert.equal(inList.outcome, 'badInput');
    assert.match(messages(inList)[0]!, /ids\[1\]/);
    const inObject = await runner.execute({
      document: 'query ($ids: [ID!]!, $pair: IdPair) { echoIds(ids: $ids, pair: $pair) }',
      variables: { ids: [], pair: { first: newWireId(), second: 'NOPE' } },
      caller,
    });
    assert.equal(inObject.outcome, 'badInput');
    assert.match(messages(inObject)[0]!, /pair\.second/);
    assert.equal(transactions.length, 0);
  });

  it('refuses a malformed ID written in the document as bad input, even for a caller with no scopes and no roles', async () => {
    const { runner, transactions } = await setup();
    const nobody: Caller = { ...caller, roles: [], scopes: [] };
    for (const document of [
      '{ note(id: "nope") { id } }',
      '{ note(id: 5) { id } }',
      `{ note(id: "${newWireId()}x") { id } }`,
      `{ echoIds(ids: ["${newWireId()}", "nope"]) }`,
      `{ echoIds(ids: [], pair: { first: "nope" }) }`,
      `{ echoIds(ids: [], pair: { first: "${newWireId()}", second: "nope" }) }`,
      `{ note(id: "${newWireId().slice(0, 25)}K") { id } }`,
    ]) {
      const result = await runner.execute({ document, caller: nobody });
      assert.equal(result.outcome, 'badInput', document);
    }
    assert.equal(transactions.length, 0);
  });

  it('is fine with a well-formed ID written in the document, in either case, for a caller with no scopes (it stops at the scope)', async () => {
    const { runner } = await setup();
    const nobody: Caller = { ...caller, roles: [], scopes: [] };
    for (const id of [newWireId(), newWireId().toUpperCase()]) {
      const result = await runner.execute({ document: `{ note(id: "${id}") { id } }`, caller: nobody });
      assert.equal(result.outcome, 'missingScope');
    }
  });
});
