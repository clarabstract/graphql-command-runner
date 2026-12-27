import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getIntrospectionQuery } from 'graphql';
import { DOCUMENT_LIMITS, EDIT_LIMITS, RESPONSE_LIMITS, createCommandRunner, newId, type Caller, type ExecuteResult, type Handler } from '../../src/index.ts';
import { handlers as notesHandlers } from '../fixtures/notes/service.ts';
import { definitionOf, fixtureDefinition } from '../support/definitions.ts';
import { fakeSql, memoryLog } from '../support/fake-sql.ts';
import { newWireId } from '../support/ids.ts';

const notes: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['notes:read', 'notes:write'] };
const nobody: Caller = { ...notes, roles: [], scopes: [] };
const messageOf = (result: ExecuteResult) => ('message' in result ? result.message : undefined);

async function setupNotes(overrides: Record<string, Handler> = {}) {
  const { sql, transactions } = fakeSql();
  const log = memoryLog();
  const runner = await createCommandRunner({ ...fixtureDefinition('notes'), handlers: { ...notesHandlers, ...overrides }, sql, logFailure: log.logFailure });
  return { runner, transactions, records: log.records };
}

const listType = (levels: number) => `${'['.repeat(levels)}Int${']'.repeat(levels)}`;
const listValue = (levels: number) => `${'['.repeat(levels)}1${']'.repeat(levels)}`;
/** An input object value nested `levels` deep, counting each object and each list: `{}`, `{children: []}`, `{children: [{}]}`, ... */
const treeValue = (levels: number): string => (levels <= 1 ? '{}' : levels === 2 ? '{children: []}' : `{children: [${treeValue(levels - 2)}]}`);

// A service whose arguments take what the limits are about: lists and input objects as deep as anyone writes them.
async function setupDeep() {
  const { sql, transactions } = fakeSql();
  const log = memoryLog();
  const definition = definitionOf(`
    input Tree { children: [Tree!] }
    type Query {
      lists(x: ${listType(DOCUMENT_LIMITS.maxDepth)}): Int @allow(roles: [MEMBER])
      tree(t: Tree): Int @allow(roles: [MEMBER])
    }
  `);
  const runner = await createCommandRunner({ ...definition, handlers: { lists: () => 1, tree: () => 1 }, sql, logFailure: log.logFailure });
  const caller: Caller = { ...notes, scopes: ['test-service:read'] };
  return { runner, transactions, records: log.records, caller };
}

describe('DOCUMENT_LIMITS', () => {
  it('are 10000 tokens, 16 levels and 500 fields, and cannot be changed', () => {
    assert.deepEqual({ ...DOCUMENT_LIMITS }, { maxTokens: 10_000, maxDepth: 16, maxFields: 500 });
    assert.ok(Object.isFrozen(DOCUMENT_LIMITS));
    assert.throws(() => ((DOCUMENT_LIMITS as { maxDepth: number }).maxDepth = 99));
  });
});

describe('the token limit', () => {
  // `{ echoIds(ids: [ "<id>" ... ]) }` has 9 tokens besides the IDs, and each ID is one token.
  const withTokens = (tokens: number) => {
    const id = newWireId();
    return `{ echoIds(ids: [${` "${id}"`.repeat(tokens - 9)} ]) }`;
  };

  it('takes a document of exactly 10000 tokens', async () => {
    const { runner, transactions } = await setupNotes({ echoIds: () => [] });
    const result = await runner.execute({ document: withTokens(DOCUMENT_LIMITS.maxTokens), caller: notes });
    assert.equal(result.outcome, 'ok', messageOf(result));
    assert.equal(transactions.length, 1);
  });

  it('refuses a document of one token more, as bad input, before anything runs, and logs nothing', async () => {
    const { runner, transactions, records } = await setupNotes({ echoIds: () => [] });
    const result = await runner.execute({ document: withTokens(DOCUMENT_LIMITS.maxTokens + 1), caller: notes });
    assert.equal(result.outcome, 'badInput');
    assert.equal(result.response.errors?.length, 1);
    assert.equal(transactions.length, 0);
    assert.deepEqual(records, []);
  });

  it('is checked before the caller has any scope, so it is bad input for a caller with no scopes and no roles', async () => {
    const { runner } = await setupNotes();
    const result = await runner.execute({ document: withTokens(DOCUMENT_LIMITS.maxTokens + 1), caller: nobody });
    assert.equal(result.outcome, 'badInput');
    const within = await runner.execute({ document: withTokens(DOCUMENT_LIMITS.maxTokens), caller: nobody });
    assert.equal(within.outcome, 'missingScope');
  });

  it('does not count comments', async () => {
    const { runner } = await setupNotes({ echoIds: () => [] });
    const document = `${withTokens(DOCUMENT_LIMITS.maxTokens)}\n${'# a comment that is not a token\n'.repeat(20_000)}`;
    const result = await runner.execute({ document, caller: notes });
    assert.equal(result.outcome, 'ok', messageOf(result));
  });

  it('is bad input, never internal, for a long chain of fragments that is over the limit', async () => {
    const { runner, records } = await setupNotes();
    const chain = (depth: number) =>
      `{ notes { ...F0 } } ${Array.from({ length: depth }, (_, i) => `fragment F${i} on Note { ...F${i + 1} }`).join(' ')} fragment F${depth} on Note { id }`;
    for (const depth of [3000, 4000]) {
      const result = await runner.execute({ document: chain(depth), caller: notes });
      assert.equal(result.outcome, 'badInput');
    }
    assert.deepEqual(records, []);
  });
});

describe('the depth limit on selections', () => {
  // `{ __schema { types { ofType { ofType { ... { name } } } } } }`: the operation's braces are level 1, `__schema` 2, `types` 3.
  const selectionsTo = (depth: number) => `{ __schema { types ${'{ ofType '.repeat(depth - 3)}{ name }${' }'.repeat(depth - 3)} } }`;
  // The same, with each `ofType` level in a named fragment spread where it is wanted.
  const fragmentsTo = (depth: number) => {
    const count = depth - 3;
    const defs = Array.from({ length: count }, (_, i) => `fragment F${i} on __Type { ofType { ${i + 1 < count ? `...F${i + 1}` : 'name'} } }`);
    return `{ __schema { types { ...F0 } } } ${defs.join(' ')}`;
  };

  it('takes 16 levels and refuses 17, written out', async () => {
    const { runner, transactions } = await setupNotes();
    assert.equal((await runner.execute({ document: selectionsTo(16), caller: nobody })).outcome, 'ok');
    const deeper = await runner.execute({ document: selectionsTo(17), caller: nobody });
    assert.equal(deeper.outcome, 'badInput');
    assert.equal(transactions.length, 0);
  });

  it('counts a fragment where it is spread, so it takes 16 levels and refuses 17 through fragments', async () => {
    const { runner } = await setupNotes();
    assert.equal((await runner.execute({ document: fragmentsTo(16), caller: nobody })).outcome, 'ok');
    assert.equal((await runner.execute({ document: fragmentsTo(17), caller: nobody })).outcome, 'badInput');
  });

  it('counts the braces of an inline fragment as a level, and a fragment spread inside it where it stands', async () => {
    const { runner } = await setupNotes();
    const inline = (depth: number) =>
      `{ __schema { types { ... on __Type { ...F } } } } fragment F on __Type { ${'ofType { '.repeat(depth - 4)}name${' }'.repeat(depth - 4)} }`;
    assert.equal((await runner.execute({ document: inline(16), caller: nobody })).outcome, 'ok');
    assert.equal((await runner.execute({ document: inline(17), caller: nobody })).outcome, 'badInput');
  });

  it('is bad input, never internal, for a document nested far deeper than anything can read', async () => {
    const { runner, records } = await setupNotes();
    const nested = (depth: number) => `{ notes { ${'... { '.repeat(depth)}id ${'} '.repeat(depth)}} }`;
    for (const depth of [1000, 2000, 2500, 3000, 3300]) {
      const result = await runner.execute({ document: nested(depth), caller: notes });
      assert.equal(result.outcome, 'badInput', String(depth));
    }
    assert.deepEqual(records, []);
  });

  it('is checked before the caller has any scope', async () => {
    const { runner } = await setupNotes();
    const result = await runner.execute({ document: selectionsTo(17), caller: { ...nobody } });
    assert.equal(result.outcome, 'badInput');
  });
});

describe('the depth limit on one argument value', () => {
  it('takes 16 levels of lists and objects and refuses 17', async () => {
    const { runner, caller, transactions } = await setupDeep();
    const ok = await runner.execute({ document: `{ tree(t: ${treeValue(16)}) }`, caller });
    assert.equal(ok.outcome, 'ok', messageOf(ok));
    const deeper = await runner.execute({ document: `{ tree(t: ${treeValue(17)}) }`, caller });
    assert.equal(deeper.outcome, 'badInput');
    assert.equal(transactions.length, 1);
  });

  it('takes 16 levels of lists and refuses 17', async () => {
    const { runner, caller } = await setupDeep();
    assert.equal((await runner.execute({ document: `{ lists(x: ${listValue(16)}) }`, caller })).outcome, 'ok');
    assert.equal((await runner.execute({ document: `{ lists(x: ${listValue(17)}) }`, caller })).outcome, 'badInput');
  });

  it('counts each argument value on its own: two values of 16 levels in one document are fine', async () => {
    const { sql } = fakeSql();
    const definition = definitionOf(`
      input Tree { children: [Tree!] }
      type Query { two(a: Tree, b: Tree): Int @allow(roles: [MEMBER]) }
    `);
    const runner = await createCommandRunner({ ...definition, handlers: { two: () => 1 }, sql, logFailure: () => {} });
    const result = await runner.execute({ document: `{ two(a: ${treeValue(16)}, b: ${treeValue(16)}) }`, caller: { ...notes, scopes: ['test-service:read'] } });
    assert.equal(result.outcome, 'ok', messageOf(result));
  });

  it('counts the default of a variable the same way', async () => {
    const { runner, caller } = await setupDeep();
    assert.equal((await runner.execute({ document: `query ($t: Tree = ${treeValue(16)}) { tree(t: $t) }`, caller })).outcome, 'ok');
    assert.equal((await runner.execute({ document: `query ($t: Tree = ${treeValue(17)}) { tree(t: $t) }`, caller })).outcome, 'badInput');
  });

  it('is bad input, never internal, for a value nested far deeper than anything can read', async () => {
    const { runner, caller, records } = await setupDeep();
    const result = await runner.execute({ document: `{ lists(x: ${listValue(4000)}) }`, caller });
    assert.equal(result.outcome, 'badInput');
    assert.deepEqual(records, []);
  });

  it('is checked before the caller has any scope', async () => {
    const { runner } = await setupDeep();
    const result = await runner.execute({ document: `{ tree(t: ${treeValue(17)}) }`, caller: { ...notes, roles: [], scopes: [] } });
    assert.equal(result.outcome, 'badInput');
  });
});

describe('the depth limit on a variable list type', () => {
  it('takes a variable of 16 levels of lists and refuses 17', async () => {
    const { runner, caller, transactions } = await setupDeep();
    const ok = await runner.execute({ document: `query ($v: ${listType(16)}) { lists(x: $v) }`, caller });
    assert.equal(ok.outcome, 'ok', messageOf(ok));
    const deeper = await runner.execute({ document: `query ($v: ${listType(17)}) { lists(x: $v) }`, caller });
    assert.equal(deeper.outcome, 'badInput');
    assert.equal(transactions.length, 1);
  });

  it('does not count the non-null markers between the lists', async () => {
    const { runner, caller } = await setupDeep();
    const type = `${'['.repeat(16)}Int${']!'.repeat(16)}`.replace('Int', 'Int!');
    const result = await runner.execute({ document: `query ($v: ${type}) { lists(x: $v) }`, caller });
    // Valid for the document's limits; whether the argument takes it is the schema's concern, so only the limit is checked.
    assert.ok(result.outcome === 'ok' || result.outcome === 'badInput');
    assert.doesNotMatch(String(messageOf(result)), /nested/);
  });

  it('is bad input, never internal, for a type nested far deeper than anything can read', async () => {
    const { runner, caller, records } = await setupDeep();
    const result = await runner.execute({ document: `query ($v: ${listType(3000)}) { lists(x: $v) }`, caller });
    assert.equal(result.outcome, 'badInput');
    assert.deepEqual(records, []);
  });
});

describe('introspection', () => {
  it('runs the full query graphql-js generates, for a caller with no roles or scopes, and opens no transaction', async () => {
    const { runner, transactions, records } = await setupNotes();
    const result = await runner.execute({ document: getIntrospectionQuery(), caller: nobody });
    assert.equal(result.outcome, 'ok', messageOf(result));
    assert.equal(result.outcome === 'ok' && result.result, null);
    const data = result.response.data as { __schema: { types: { name: string }[] } };
    assert.ok(data.__schema.types.some((t) => t.name === 'Note'));
    assert.equal(transactions.length, 0);
    assert.deepEqual(records, []);
  });

  it('runs it with every option graphql-js has, still within the limits', async () => {
    const { runner } = await setupNotes();
    const document = getIntrospectionQuery({ descriptions: true, specifiedByUrl: true, directiveIsRepeatable: true, schemaDescription: true, inputValueDeprecation: true });
    assert.equal((await runner.execute({ document, caller: nobody })).outcome, 'ok');
  });

  it('runs __type and __typename the same way', async () => {
    const { runner, transactions } = await setupNotes();
    for (const document of ['{ __type(name: "Note") { name } }', '{ __typename }']) {
      const result = await runner.execute({ document, caller: nobody });
      assert.equal(result.outcome, 'ok', document);
      assert.equal(result.outcome === 'ok' && result.result, null);
    }
    assert.equal(transactions.length, 0);
  });

  it('is still refused when the document is bad: step 1 applies to it in full', async () => {
    const { runner } = await setupNotes();
    for (const document of ['{ __schema { nope } }', '{ __schema { queryType { name } } __typename }', '{ __schema { queryType { name } } '.concat('} { __typename }')]) {
      const result = await runner.execute({ document, caller: nobody });
      assert.equal(result.outcome, 'badInput', document);
    }
  });
});

describe('the field limit', () => {
  const run = async (document: string, caller = notes) => {
    const { runner, transactions } = await setupNotes({ notes: () => [] });
    return { result: await runner.execute({ document, caller }), transactions };
  };
  const aliases = (count: number, from = 0) => Array.from({ length: count }, (_, i) => `a${from + i}: body`).join(' ');

  it('takes 500 fields and refuses 501, each alias and each __typename counted', async () => {
    assert.equal((await run(`{ notes { __typename ${aliases(498)} } }`)).result.outcome, 'ok');
    const { result, transactions } = await run(`{ notes { __typename ${aliases(499)} } }`, nobody);
    assert.equal(result.outcome, 'badInput');
    assert.match(messageOf(result)!, /500 fields/);
    assert.equal(transactions.length, 0);
  });

  it('counts a skipped field, and a fragment everywhere it is spread', async () => {
    assert.equal((await run(`{ notes { ${aliases(499)} colour @skip(if: true) } }`)).result.outcome, 'badInput');
    const spread = (fields: number) => `{ notes { ...F ... on Note { ...F } } } fragment F on Note { ${aliases(fields)} }`;
    assert.equal((await run(spread(249))).result.outcome, 'ok');
    assert.equal((await run(spread(250))).result.outcome, 'badInput');
  });

  it('refuses fragments that multiply, and one that leads back to itself, quickly', async () => {
    const chain = Array.from({ length: 12 }, (_, i) => `fragment F${i} on Note { ...F${i + 1} ...F${i + 1} }`).join(' ');
    const started = performance.now();
    for (const document of [`{ notes { ...F0 } } ${chain} fragment F12 on Note { body }`, '{ notes { ...A } } fragment A on Note { body ...B } fragment B on Note { ...A }']) {
      assert.equal((await run(document)).result.outcome, 'badInput');
    }
    assert.ok(performance.now() - started < 1000);
  });

  it('leaves room for the whole introspection query', async () => {
    const document = getIntrospectionQuery({ descriptions: true, specifiedByUrl: true, directiveIsRepeatable: true, schemaDescription: true, inputValueDeprecation: true, oneOf: true });
    assert.equal((await run(document, nobody)).result.outcome, 'ok');
  });
});

describe('RESPONSE_LIMITS', () => {
  const max = RESPONSE_LIMITS.maxCharacters;
  const note = (body: string) => ({ id: newId(), body, colour: 'RED', authorId: newId() });

  it('is 4000000 characters and, like EDIT_LIMITS, cannot be changed', () => {
    assert.deepEqual([{ ...RESPONSE_LIMITS }, { ...EDIT_LIMITS }], [{ maxCharacters: 4_000_000 }, { maxRecords: 1000 }]);
    assert.ok(Object.isFrozen(RESPONSE_LIMITS) && Object.isFrozen(EDIT_LIMITS));
  });

  it('counts each key and value every time it appears, to the character', async () => {
    // Keys: notes, and b twice. Values: the body twice, an empty one counting as 1.
    const ask = async (length: number) => {
      const { runner, transactions } = await setupNotes({ notes: () => [note('x'.repeat(length)), note('')] });
      return { result: await runner.execute({ document: '{ notes { b: body } }', caller: notes }), transactions };
    };
    const fits = max - 'notes'.length - 2 - 1;
    assert.equal((await ask(fits)).result.outcome, 'ok');
    const { result, transactions } = await ask(fits + 1);
    assert.equal(result.outcome, 'badInput');
    assert.deepEqual(Object.keys(result).sort(), ['message', 'outcome', 'response']);
    assert.match(messageOf(result)!, /Select less, or ask for a smaller page/);
    assert.equal(transactions.length, 1);
  });

  it('refuses a declared error the same way, rolled back and not logged', async () => {
    const { runner, transactions, records } = await setupNotes({
      addNote: () => ({ note: null, errors: [{ __typename: 'BodyTaken', message: 'taken', note: note('x'.repeat(10_000)) }] }),
    });
    const many = Array.from({ length: 450 }, (_, i) => `a${i}: body`).join(' ');
    const document = `mutation { addNote(body: "b", colour: RED) { errors { ... on BodyTaken { note { ${many} } } } } }`;
    assert.equal((await runner.execute({ document, caller: notes })).outcome, 'badInput');
    assert.equal(transactions[0]!.outcome, 'rolled back');
    assert.deepEqual(records, []);
  });
});
