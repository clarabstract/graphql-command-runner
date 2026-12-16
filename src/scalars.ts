import { GraphQLError, Kind, isScalarType, isSpecifiedScalarType, type GraphQLSchema, type ValueNode } from 'graphql';

// The wire forms of the framework's scalars. Each one travels as text in one
// form on every surface. What a handler gets is that same text, normalised,
// so nothing passes through a JS number or loses precision:
//
//   Date      in: 'YYYY-MM-DD'            out: that string, or a JS Date at exactly UTC midnight
//   DateTime  in: RFC 3339 with offset,   out: an RFC 3339 string with an offset, or a JS Date;
//             normalised to UTC ('Z')         always sent in UTC
//   Decimal   in: plain decimal string    out: a plain decimal string, or a bigint; never a JS number
//   Cursor    in: any string              out: a string
//
// A scalar the service's schema declares goes through like a Cursor. `ID` isn't
// here: graphql-js shares its one `ID` type between schemas, so inputs.ts and
// results.ts apply its wire form.
//

// ASCII only, checked on the raw text: classes are spelled out as [0-9],
// with no `i` flag and no case folding before the match.
const DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const DATE_TIME = /^([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?([Zz]|[+-][0-9]{2}:[0-9]{2})$/;
const DECIMAL = /^([+-]?)([0-9]+)(?:\.([0-9]+))?$/;

const pad = (n: number, width: number) => String(n).padStart(width, '0');

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function daysInMonth(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return month === 2 && leap ? 29 : MONTH_DAYS[month - 1]!;
}

/** Year 0000 isn't accepted: Postgres has no year zero. */
function validDate(year: number, month: number, day: number): boolean {
  return year >= 1 && year <= 9999 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

/** A `Date` value's wire form, or undefined if `text` isn't one. */
function parseDateText(text: string): string | undefined {
  const m = DATE.exec(text);
  if (!m) return undefined;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return validDate(year, month, day) ? text : undefined;
}

function utcText(ms: number, fraction: string): string | undefined {
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  if (Number.isNaN(ms) || year < 1 || year > 9999) return undefined;
  const trimmed = fraction.replace(/0+$/, '');
  return (
    `${pad(year, 4)}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}` +
    `T${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}` +
    `${trimmed ? `.${trimmed}` : ''}Z`
  );
}

/**
 * A `DateTime` value's wire form, or undefined if `text` isn't one: RFC 3339
 * with an offset, moved to UTC, with the fraction kept to the digit (up to
 * nanoseconds) and trailing zeros dropped. A leap second (`:60`) isn't accepted.
 */
function parseDateTimeText(text: string): string | undefined {
  const m = DATE_TIME.exec(text);
  if (!m) return undefined;
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i]));
  if (!validDate(year!, month!, day!) || hour! > 23 || minute! > 59 || second! > 59) return undefined;
  let offsetMinutes = 0;
  const offset = m[8]!;
  if (offset !== 'Z' && offset !== 'z') {
    const [oh, om] = [Number(offset.slice(1, 3)), Number(offset.slice(4, 6))];
    if (oh > 23 || om > 59) return undefined;
    offsetMinutes = (offset[0] === '-' ? -1 : 1) * (oh * 60 + om);
  }
  const local = new Date(0);
  local.setUTCFullYear(year!, month! - 1, day!);
  local.setUTCHours(hour!, minute!, second!, 0);
  return utcText(local.getTime() - offsetMinutes * 60_000, m[7] ?? '');
}

/** A `Decimal` value's wire form, or undefined if `text` isn't one: no exponent, no leading `+` or zeros, no `-0`. */
function parseDecimalText(text: string): string | undefined {
  const m = DECIMAL.exec(text);
  if (!m) return undefined;
  const whole = m[2]!.replace(/^0+(?=[0-9])/, '');
  const fraction = m[3];
  const zero = /^0+$/.test(whole) && (fraction === undefined || /^0+$/.test(fraction));
  const sign = m[1] === '-' && !zero ? '-' : '';
  return `${sign}${whole}${fraction === undefined ? '' : `.${fraction}`}`;
}

export interface ScalarRule {
  /** A wire form, normalised, or undefined when `text` isn't one. */
  input(text: string): string | undefined;
  /** What a handler gave, in wire form, or undefined when it can't be sent. */
  output(value: unknown): string | undefined;
  /** What a caller has to send. */
  expected: string;
  /** What a handler has to give. */
  returned: string;
}

const STRING: ScalarRule = {
  expected: 'a string',
  returned: 'a string',
  input: (text) => text,
  output: (value) => (typeof value === 'string' ? value : undefined),
};

const RULES: ReadonlyMap<string, ScalarRule> = new Map<string, ScalarRule>([
  [
    'Date',
    {
      expected: 'a date as YYYY-MM-DD',
      returned: 'a YYYY-MM-DD string or a JS Date at exactly midnight UTC',
      input: parseDateText,
      output(value) {
        if (typeof value === 'string') return parseDateText(value);
        if (!(value instanceof Date) || value.getTime() % 86_400_000 !== 0) return undefined;
        return utcText(value.getTime(), '')?.slice(0, 10);
      },
    },
  ],
  [
    'DateTime',
    {
      expected: 'an RFC 3339 date-time with an offset, such as 2026-12-01T09:30:00Z',
      returned: 'an RFC 3339 string with an offset or a valid JS Date',
      input: parseDateTimeText,
      output(value) {
        if (typeof value === 'string') return parseDateTimeText(value);
        if (!(value instanceof Date) || Number.isNaN(value.getTime())) return undefined;
        return utcText(value.getTime(), pad(value.getUTCMilliseconds(), 3));
      },
    },
  ],
  [
    'Decimal',
    {
      expected: 'a plain decimal string with no exponent, such as "12.50"',
      returned: 'a plain decimal string or a bigint, never a number',
      input: parseDecimalText,
      output(value) {
        if (typeof value === 'bigint') return value.toString();
        return typeof value === 'string' ? parseDecimalText(value) : undefined;
      },
    },
  ],
  ['Cursor', STRING],
]);

/** The rule of the scalar `name`, or undefined for one GraphQL itself defines. */
export function scalarRule(name: string): ScalarRule | undefined {
  return RULES.get(name) ?? (BUILT_IN.has(name) ? undefined : STRING);
}

const BUILT_IN: ReadonlySet<string> = new Set(['ID', 'String', 'Int', 'Float', 'Boolean']);

/**
 * Gives a schema's own scalars their wire forms. Each schema built by
 * `buildASTSchema` has its own scalar objects, so this changes only this
 * schema. Default values were read while the schema was built, before the
 * scalars had their rules; inputs.ts applies the rules to those as it decodes.
 */
export function applyScalarRules(schema: GraphQLSchema): void {
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isScalarType(type) || isSpecifiedScalarType(type)) continue;
    const { name } = type;
    const rule = scalarRule(name)!;
    const read = (text: unknown): string => {
      const value = typeof text === 'string' ? rule.input(text) : undefined;
      if (value === undefined) throw new GraphQLError(`${name} must be ${rule.expected}.`);
      return value;
    };
    type.parseValue = read;
    type.parseLiteral = (node: ValueNode) => {
      // Only a string literal: an Int or Float literal would invite clients to send JSON numbers.
      if (node.kind !== Kind.STRING) throw new GraphQLError(`${name} must be ${rule.expected}, written as a string.`);
      return read(node.value);
    };
    type.serialize = (value: unknown) => {
      const text = rule.output(value);
      if (text === undefined) throw new GraphQLError(`${name} must be ${rule.returned}.`);
      return text;
    };
  }
}
