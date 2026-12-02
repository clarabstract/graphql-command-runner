import {
  GraphQLError,
  Kind,
  isInputObjectType,
  isObjectType,
  isScalarType,
  valueFromAST,
  type GraphQLArgument,
  type GraphQLInputField,
  type GraphQLInputType,
  type GraphQLSchema,
  type ValueNode,
  getNullableType,
  isListType,
} from 'graphql';
import { isWireId } from './ids.ts';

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
// Errors are GraphQLErrors so graphql-js reports them as the caller's bad
// input rather than as a failure of ours.

function refuse(message: string): never {
  throw new GraphQLError(message);
}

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
export function parseDateText(text: string): string | undefined {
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
export function parseDateTimeText(text: string): string | undefined {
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
export function parseDecimalText(text: string): string | undefined {
  const m = DECIMAL.exec(text);
  if (!m) return undefined;
  const whole = m[2]!.replace(/^0+(?=[0-9])/, '');
  const fraction = m[3];
  const zero = /^0+$/.test(whole) && (fraction === undefined || /^0+$/.test(fraction));
  const sign = m[1] === '-' && !zero ? '-' : '';
  return `${sign}${whole}${fraction === undefined ? '' : `.${fraction}`}`;
}

interface ScalarRule {
  /** What a caller sends, as text, to what the handler gets. */
  input(text: string): string | undefined;
  /** What a handler returns to what the caller gets. Throws when it can't be sent. */
  output(value: unknown): string;
  expected: string;
}

const RULES: Record<string, ScalarRule> = {
  Date: {
    expected: 'a date as YYYY-MM-DD',
    input: parseDateText,
    output(value) {
      if (value instanceof Date) {
        const t = value.getTime();
        const text = Number.isNaN(t) || t % 86_400_000 !== 0 ? undefined : utcText(t, '')?.slice(0, 10);
        if (text) return text;
        throw new Error('a Date returned as a JS Date must be at exactly midnight UTC');
      }
      const text = typeof value === 'string' ? parseDateText(value) : undefined;
      if (text === undefined) throw new Error('a Date must be a YYYY-MM-DD string or a JS Date at midnight UTC');
      return text;
    },
  },
  DateTime: {
    expected: 'an RFC 3339 date-time with an offset, such as 2026-12-01T09:30:00Z',
    input: parseDateTimeText,
    output(value) {
      const text =
        value instanceof Date
          ? utcText(value.getTime(), pad(Number.isNaN(value.getTime()) ? 0 : value.getUTCMilliseconds(), 3))
          : typeof value === 'string'
            ? parseDateTimeText(value)
            : undefined;
      if (text === undefined) throw new Error('a DateTime must be an RFC 3339 string with an offset, or a valid JS Date');
      return text;
    },
  },
  Decimal: {
    expected: 'a plain decimal string with no exponent, such as "12.50"',
    input: parseDecimalText,
    output(value) {
      if (typeof value === 'bigint') return value.toString();
      const text = typeof value === 'string' ? parseDecimalText(value) : undefined;
      if (text === undefined) throw new Error('a Decimal must be a plain decimal string or a bigint, never a JS number');
      return text;
    },
  },
  Cursor: {
    expected: 'a cursor string',
    input: (text) => text,
    output(value) {
      if (typeof value !== 'string') throw new Error('a Cursor must be a string');
      return value;
    },
  },
};

/** The names of the scalars whose wire forms the runner applies. */
export const FRAMEWORK_SCALARS = Object.freeze(Object.keys(RULES));

/**
 * Gives the schema's framework scalars their wire forms. Each schema built by
 * `buildASTSchema` has its own scalar objects, so this changes only this schema.
 * Default values were read while the schema was built, before the scalars had
 * their rules, so they are read again here; one that doesn't fit is a problem.
 */
export function applyFrameworkScalars(schema: GraphQLSchema): string[] {
  for (const [name, rule] of Object.entries(RULES)) {
    const type = schema.getType(name);
    if (!isScalarType(type)) continue;
    const read = (text: unknown): string => {
      const value = typeof text === 'string' ? rule.input(text) : undefined;
      if (value === undefined) refuse(`${name} must be ${rule.expected}.`);
      return value;
    };
    type.parseValue = read;
    type.parseLiteral = (node: ValueNode) => {
      // Only a string literal: an Int or Float literal would invite clients to send JSON numbers.
      if (node.kind !== Kind.STRING) refuse(`${name} must be ${rule.expected}, written as a string.`);
      return read(node.value);
    };
    type.serialize = (value: unknown) => rule.output(value);
  }
  return rereadDefaults(schema);
}

function rereadDefaults(schema: GraphQLSchema): string[] {
  const problems: string[] = [];
  const reread = (owner: string, item: GraphQLArgument | GraphQLInputField) => {
    const node = item.astNode?.defaultValue;
    if (!node) return;
    const value = valueFromAST(node, item.type);
    if (value === undefined) problems.push(`${owner}.${item.name} has a default value that isn't a valid ${String(item.type)}`);
    else {
      const bad = invalidIdIn(item.type, value, '');
      if (bad !== undefined) problems.push(`${owner}.${item.name} has a default value${bad} that isn't a valid ID: expected 26 Crockford base32 characters`);
      item.defaultValue = value;
    }
  };
  for (const type of Object.values(schema.getTypeMap())) {
    if (type.name.startsWith('__')) continue;
    if (isObjectType(type)) {
      for (const field of Object.values(type.getFields())) for (const arg of field.args) reread(`${type.name}.${field.name}`, arg);
    } else if (isInputObjectType(type)) {
      for (const field of Object.values(type.getFields())) reread(type.name, field);
    }
  }
  return problems;
}

/**
 * Where in a default value an `ID` isn't in wire form: '' for the value
 * itself, otherwise a path such as ` at [1]` or ` at .first`. Undefined when
 * every ID in it is valid. graphql-js reads a default with the built-in `ID`
 * rules, which take any string or integer, so this is the only check.
 */
function invalidIdIn(type: GraphQLInputType, value: unknown, path: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  const t = getNullableType(type) as GraphQLInputType;
  if (isListType(t)) {
    const items = Array.isArray(value) ? value : [value];
    for (const [i, v] of items.entries()) {
      const bad = invalidIdIn(t.ofType as GraphQLInputType, v, `${path}[${i}]`);
      if (bad !== undefined) return bad;
    }
    return undefined;
  }
  if (isInputObjectType(t)) {
    const input = value as Record<string, unknown>;
    for (const [name, field] of Object.entries(t.getFields())) {
      if (!Object.hasOwn(input, name)) continue;
      const bad = invalidIdIn(field.type, input[name], `${path}.${name}`);
      if (bad !== undefined) return bad;
    }
    return undefined;
  }
  if (isScalarType(t) && t.name === 'ID') return isWireId(value) ? undefined : path === '' ? '' : ` at ${path}`;
  return undefined;
}
