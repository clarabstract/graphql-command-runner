// How a label says that a value is written: the last part of an argument in ICU
// message syntax, such as `date, ::yMMM`. FormatJS reads that syntax. It skips
// what it doesn't know without a word, so this refuses that first.
import { IntlMessageFormat } from 'intl-messageformat';
import type { LabelFormat, PropertyDescription } from './types.ts';

const NAMED_STYLES: Readonly<Record<LabelFormat['type'], readonly string[]>> = {
  date: ['short', 'medium', 'long', 'full'],
  time: ['short', 'medium', 'long', 'full'],
  number: ['integer', 'percent'],
};

/** What each type of value can be written as. A type that isn't here takes no format. */
const FORMATS_OF: Readonly<Record<string, readonly LabelFormat['type'][]>> = {
  'date-time': ['date', 'time'],
  date: ['date'],
  'whole-number': ['number'],
  decimal: ['number'],
};

/** The letters of a pattern for a date or time, with how many times each can be written. Each has one run at most. */
const LETTERS: ReadonlyMap<string, number> = new Map([['y', 4], ['M', 5], ['d', 2], ['E', 5], ['j', 2], ['h', 2], ['H', 2], ['m', 2], ['s', 2], ['z', 4]]);
const DATE_LETTERS = 'yMdE';

/** What a pattern sets, as options of Intl, or null when FormatJS can't read it. */
function optionsOf(type: LabelFormat['type'], pattern: string): Readonly<Record<string, unknown>> | null {
  try {
    const message = new IntlMessageFormat(`{v, ${type}, ::${pattern}}`, 'en');
    // Intl itself refuses some of what FormatJS lets through, such as a currency that can't be one.
    message.format({ v: type === 'number' ? 1 : new Date(0) });
    const [argument, ...more] = message.getAst();
    if (more.length > 0 || !argument || !('style' in argument) || !argument.style || typeof argument.style !== 'object' || !('parsedOptions' in argument.style)) return null;
    const options = { ...argument.style.parsedOptions } as Record<string, unknown>;
    return Object.values(options).every((value) => value !== undefined && !Number.isNaN(value)) ? options : null;
  } catch {
    return null;
  }
}

function patternProblem(type: LabelFormat['type'], pattern: string, of: string): string | null {
  const unknown = `it has the pattern ::${pattern}, which can't be read`;
  if (type === 'number') {
    const words = pattern.split(/\s+/);
    // Each word by itself has to set something, as one that is skipped sets nothing. A scale would lose digits of a decimal sent as text.
    const known = words.every((word) => !word.startsWith('scale/') && /^[\w.,/+*#@!?-]+$/.test(word) && Object.keys(optionsOf(type, word) ?? {}).length > 0);
    return known && optionsOf(type, pattern) ? null : unknown;
  }
  const runs = pattern.match(/([A-Za-z])\1*|[^A-Za-z]/g) ?? [];
  const letters = runs.map((run) => run[0]!);
  if (new Set(letters).size < letters.length || runs.some((run) => run.length > (LETTERS.get(run[0]!) ?? 0)) || letters.filter((letter) => 'jhH'.includes(letter)).length > 1 || !optionsOf(type, pattern)) return unknown;
  if (letters.every((letter) => letter === 'z')) return `it has the pattern ::${pattern}, which shows no part of a date or time`;
  if (of === 'date' && letters.some((letter) => !DATE_LETTERS.includes(letter))) return `it has the pattern ::${pattern}, which shows a time of day, and a date has none`;
  return null;
}

/** The format `written` after the property in a label, such as `date, medium`, or why the property can't have it. */
export function readLabelFormat(written: string, property: PropertyDescription): LabelFormat | { problem: string } {
  const [, type = '', style] = /^\s*([^\s,]*)\s*(?:,\s*(.*?)\s*)?$/s.exec(written) ?? [];
  if (!Object.hasOwn(NAMED_STYLES, type)) return { problem: `it has the format "${written.trim()}", which doesn't start with date, time or number` };
  const format = { type: type as LabelFormat['type'], style: style?.replace(/\s+/g, ' ') ?? '' };
  const of = property.type.kind === 'built-in' ? property.type.type : property.type.kind;
  if (!(Object.hasOwn(FORMATS_OF, of) && FORMATS_OF[of]!.includes(format.type))) return { problem: `it writes ${property.name} as a ${format.type}, and that is a ${of}` };
  if (!format.style.startsWith('::')) {
    const named = NAMED_STYLES[format.type];
    return named.includes(format.style) ? format : { problem: `it writes ${property.name} in the ${format.type} style "${format.style}", which is none of ${named.join(', ')} or a pattern after ::` };
  }
  const pattern = format.style.slice(2).trim();
  const problem = patternProblem(format.type, pattern, of);
  return problem === null ? { type: format.type, style: `::${pattern}` } : { problem };
}
