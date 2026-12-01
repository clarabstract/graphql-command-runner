import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeId, encodeId, isWireId, newId, newWireId } from '../../src/index.ts';

describe('wire-form IDs', () => {
  it('encodes the smallest and largest UUIDs', () => {
    assert.equal(encodeId('00000000-0000-0000-0000-000000000000'), '0'.repeat(26));
    assert.equal(encodeId('ffffffff-ffff-ffff-ffff-ffffffffffff'), `7${'z'.repeat(25)}`);
  });

  it('encodes a known UUID to its ULID-style string, and back', () => {
    // 0x0195d6f27c1a7b3e9a4f1c2d3e4f5a6b in base32, checked by hand: 26 characters, lowercase.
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

  it('accepts uppercase on the way in and always sends lowercase', () => {
    const wire = newWireId();
    assert.equal(wire, wire.toLowerCase());
    assert.equal(decodeId(wire.toUpperCase()), decodeId(wire));
    assert.ok(isWireId(wire.toUpperCase()));
  });

  it('lower-cases an uppercase UUID it encodes', () => {
    const uuid = crypto.randomUUID();
    assert.equal(encodeId(uuid.toUpperCase()), encodeId(uuid));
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
  it('makes a version 7, RFC 9562 variant UUID carrying the current time', () => {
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
