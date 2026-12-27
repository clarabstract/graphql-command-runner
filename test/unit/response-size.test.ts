// The size of a response, worked out before it is built, against the one graphql-js builds.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema, execute, getIntrospectionQuery, parse } from 'graphql';
import { RESPONSE_LIMITS } from '../../src/index.ts';
import { isOverResponseLimit } from '../../src/response-size.ts';

const schema = buildSchema(`
  interface Named { name: String }
  type Cat implements Named { name: String lives: Int friend: Named }
  type Dog implements Named { name: String good: Boolean friends: [Cat!] }
  union Pet = Cat | Dog
  type Query { pets(first: Int = 3): [Pet]! filler: String }`);
const cat = { __typename: 'Cat', name: '', lives: 9, friend: { __typename: 'Dog', name: 'Rex', good: true, friends: null } };
const pets = [cat, null, { __typename: 'Dog', name: 'Fido "x"\n', good: false, friends: [cat, cat] }];

/** The characters of a response as `RESPONSE_LIMITS` counts them, by the plainest reading of it. */
const sizeOf = (value: unknown): number => {
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + sizeOf(item), 0);
  if (value !== null && typeof value === 'object') return Object.entries(value).reduce((sum, [key, item]) => sum + key.length + sizeOf(item), 0);
  return typeof value === 'string' ? value.length || 1 : String(value).length;
};

const documents: [string, string, Record<string, unknown>?][] = [
  ['objects of a union, lists, nulls and __typename', '{ pets { __typename ... on Cat { name lives friend { name } } ... on Dog { name good friends { name } } } }'],
  ['fragments on an interface, spread twice', '{ pets { ...N ...N ... on Named { other: name } } } fragment N on Named { name __typename }'],
  ['one key selected twice, its selections joined', '{ pets { ... on Dog { friends { name } friends { lives friend { name } } friends { lives } } } }'],
  ['@skip and @include, by a variable with a default too', 'query ($no: Boolean = false, $yes: Boolean!) { pets { ... on Cat { name @include(if: $no) lives @skip(if: $yes) a: name @include(if: $yes) } ... @skip(if: $yes) { __typename } } }', { yes: true }],
  ['the whole introspection', getIntrospectionQuery({ specifiedByUrl: true, directiveIsRepeatable: true, schemaDescription: true, inputValueDeprecation: true, oneOf: true })],
  ['__type by a variable, and none', 'query ($n: String!) { a: __type(name: $n) { name kind possibleTypes { name } fields(includeDeprecated: true) { name type { ofType { name } } } } b: __type(name: "None") { name } }', { n: 'Named' }],
];

describe('the size of a response', () => {
  for (const [what, text, variableValues = {}] of documents) {
    it(`is exact for ${what}`, () => {
      // What the rest of the response leaves of the limit, filled to the last character, then one more.
      const document = parse(text.trim().replace(/^((?:query \([^)]*\) )?(?:query \w+ )?)\{/, '$1{ filler '));
      const built = (filler: string) => execute({ schema, document, rootValue: { pets, filler }, variableValues }) as { data?: unknown; errors?: unknown };
      const small = built('x');
      assert.equal(small.errors, undefined);
      const room = RESPONSE_LIMITS.maxCharacters - (sizeOf(small.data) - 1);
      assert.ok(room > 0 && sizeOf(small.data) > 'filler'.length + 1);
      assert.equal(isOverResponseLimit(schema, document, { pets, filler: 'x'.repeat(room) }, variableValues), false);
      assert.equal(isOverResponseLimit(schema, document, { pets, filler: 'x'.repeat(room + 1) }, variableValues), true);
    });
  }

  it('is found over the limit in a moment for introspection that goes round', () => {
    const types = Array.from({ length: 150 }, (_, i) => `type T${i} { ${Array.from({ length: 25 }, (_, j) => `f${j}: T${(i + j) % 150}`).join(' ')} }`).join('\n');
    const large = buildSchema(`${types} type Query { t: T0 }`);
    const names = Array.from({ length: 480 }, (_, i) => `a${i}: name`).join(' ');
    const document = parse(`{ __schema { types { fields { type { fields { type { ${names} } } } } } } }`);
    const started = performance.now();
    assert.equal(isOverResponseLimit(large, document, {}, {}), true);
    assert.ok(performance.now() - started < 500);
  });
});
