import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'graphql';
import { createCommandRunner, DOCUMENT_TOO_DEEP, loadTypeDefs, MAX_DOCUMENT_TOKENS, newWireId, type Caller } from '../../src/index.ts';
import { SCHEMA_FILES, handlers } from '../fixtures/notes/service.ts';
import { fakeSql, memoryLogger } from '../support/fake-sql.ts';

const typeDefs = await loadTypeDefs(SCHEMA_FILES);
const member: Caller = { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes: ['notes:read', 'notes:write'] };

async function setup() {
  const { sql, transactions } = fakeSql();
  const logger = memoryLogger();
  const runner = await createCommandRunner({ typeDefs, handlers, sql, serviceName: 'notes', logger });
  return { runner, transactions, logger };
}

/** `{ notes { id … } }` with exactly `tokens` tokens. */
const wide = (tokens: number) => `{ notes { ${'id '.repeat(tokens - 5)}} }`;
/** A chain of named fragments, each spreading the next: 8 tokens a fragment. */
const chain = (depth: number) =>
  `{ notes { ...F0 } } ${Array.from({ length: depth }, (_, i) => `fragment F${i} on Note { ...F${i + 1} }`).join(' ')} fragment F${depth} on Note { id }`;
/** Inline fragments inside one another: 3 tokens a level. */
const nested = (depth: number) => `{ notes { ${'... { '.repeat(depth)}id ${'} '.repeat(depth)}} }`;

describe('a document sent as text', () => {
  it('is parsed with as many tokens as the limit', async () => {
    const { runner } = await setup();
    assert.equal(MAX_DOCUMENT_TOKENS, 10_000);
    // graphql-js has budgets of its own for validating a document this repetitive; the token limit is not what stops it.
    assert.doesNotMatch(runner.documentProblems(wide(MAX_DOCUMENT_TOKENS)).join(), /tokens|parse/);
    assert.deepEqual(runner.documentProblems(wide(500)), []);
  });

  it('is bad input with one token more, before anything runs, and logs nothing', async () => {
    const { runner, transactions, logger } = await setup();
    for (const document of [wide(MAX_DOCUMENT_TOKENS + 1), chain(3000), chain(4000)]) {
      const result = await runner.execute({ document, caller: member });
      assert.equal(result.data, undefined);
      assert.equal(result.errors?.length, 1);
      assert.equal(result.errors[0]!.extensions['code'], 'BAD_USER_INPUT');
      assert.match(result.errors[0]!.message, /Document contains more tha[nt] 10000 tokens/);
      const [problem] = runner.documentProblems(document);
      assert.match(problem ?? '', /^it doesn't parse: .*10000 tokens/);
    }
    assert.equal(transactions.length, 0);
    assert.deepEqual(logger.entries, []);
  });
});

describe('a document nested too deeply to be read', () => {
  it('is bad input, never an internal error, when it comes already parsed', async () => {
    const { runner, transactions, logger } = await setup();
    // No token limit applies to a parsed document, so this one is far past what validation can walk.
    const document = parse(chain(6000));
    const result = await runner.execute({ document, caller: member });
    assert.deepEqual(JSON.parse(JSON.stringify(result)), { errors: [{ message: DOCUMENT_TOO_DEEP, extensions: { code: 'BAD_USER_INPUT' } }] });
    assert.deepEqual(runner.documentProblems(document), [DOCUMENT_TOO_DEEP]);
    assert.equal(transactions.length, 0);
    assert.deepEqual(logger.entries, []);
  });

  it('is bad input or runs, never an internal error, when it fits the token limit as text', async () => {
    const { runner, logger } = await setup();
    // 3 tokens a level: within the limit, and near where parsing or validation runs out of stack.
    for (const depth of [1000, 2000, 2500, 3000, 3300]) {
      const result = await runner.execute({ document: nested(depth), caller: member });
      if (result.errors) assert.deepEqual(JSON.parse(JSON.stringify(result.errors)), [{ message: DOCUMENT_TOO_DEEP, extensions: { code: 'BAD_USER_INPUT' } }], String(depth));
      const problems = runner.documentProblems(nested(depth));
      assert.ok(problems.length === 0 || /nested too deeply/.test(problems[0]!), `${depth}: ${problems[0]}`);
    }
    assert.deepEqual(logger.entries, []);
  });
});
