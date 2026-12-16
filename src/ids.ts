import { getRandomValues } from 'node:crypto';

// The wire form of an ID: a UUID's 128 bits as 26 Crockford base32
// characters, lowercase, the same string form as a ULID. The alphabet is in
// ASCII order, so wire IDs sort the way their UUIDs do.
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const VALUE = new Map<string, number>([...ALPHABET].map((c, i) => [c, i]));
// Both patterns spell out every accepted character, either case, and are
// tested on the raw string before any case folding: toLowerCase() maps some
// non-ASCII characters to ASCII ones (U+212A KELVIN SIGN to 'k'), and the
// `i` flag can fold them too.
const WIRE = /^[0-7][0-9a-hjkmnp-tv-zA-HJKMNP-TV-Z]{25}$/;
const UUID = /^([0-9a-fA-F]{8})-([0-9a-fA-F]{4})-([0-9a-fA-F]{4})-([0-9a-fA-F]{4})-([0-9a-fA-F]{12})$/;

/** True when `value` is a wire-form ID: 26 Crockford base32 characters, either case. */
export function isWireId(value: unknown): value is string {
  return typeof value === 'string' && WIRE.test(value);
}

/**
 * Turns a wire-form ID into the UUID it stands for, in the standard
 * lowercase 36-character form. Uppercase is accepted. Returns undefined for
 * anything else, including Crockford's optional aliases (I, L, O) and
 * values whose first character would overflow 128 bits.
 */
export function decodeId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !WIRE.test(value)) return undefined;
  const lower = value.toLowerCase();
  let n = 0n;
  for (const c of lower) n = (n << 5n) | BigInt(VALUE.get(c)!);
  const hex = n.toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Turns a UUID (any case) into its wire form. Returns undefined if `value` isn't a UUID. */
export function encodeId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const m = UUID.exec(value);
  if (!m) return undefined;
  let n = BigInt(`0x${m.slice(1).join('')}`);
  let out = '';
  for (let i = 0; i < 26; i++) {
    out = ALPHABET[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
}

const MAX_74 = (1n << 74n) - 1n;
let lastMs = -1;
let lastRandom = 0n;

function random74(): bigint {
  const bytes = getRandomValues(new Uint8Array(10));
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return n & MAX_74;
}

/**
 * A new UUIDv7, lower case, for a handler to give a record it
 * creates. Each one sorts after every one this process made before
 * it, as a UUID and in the wire form. Between processes, IDs sort
 * by their clocks, to the millisecond.
 */
export function newId(): string {
  // Within one millisecond, or when the clock goes back, the 74 random bits
  // are advanced by a random step instead of drawn afresh, so order holds.
  let ms = Date.now();
  let rand: bigint;
  if (ms > lastMs) {
    rand = random74();
  } else {
    ms = lastMs;
    const step = BigInt(1 + (getRandomValues(new Uint32Array(1))[0]! >>> 1));
    rand = lastRandom + step;
    if (rand > MAX_74) {
      ms = lastMs + 1;
      rand = random74();
    }
  }
  lastMs = ms;
  lastRandom = rand;
  const randA = (rand >> 62n) & 0xfffn;
  const randB = rand & ((1n << 62n) - 1n);
  const n = (BigInt(ms) << 80n) | (0x7n << 76n) | (randA << 64n) | (0x2n << 62n) | randB;
  const hex = n.toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
