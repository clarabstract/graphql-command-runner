// Hard wraps are removed from every description before the schema is served.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { GraphQLEnumType, GraphQLInputObjectType } from 'graphql';
import { describeService } from '../../src/index.ts';
import { unwrapDescription } from '../../src/unwrap-description.ts';
import { definitionOf } from '../support/definitions.ts';

const unchanged = (text: string) => assert.equal(unwrapDescription(text), text);

describe('unwrapDescription', () => {
  it('joins the lines of a paragraph, and keeps the blank line between two', () => {
    assert.equal(unwrapDescription('One line\nand the next.\n\nA second\nparagraph.'), 'One line and the next.\n\nA second paragraph.');
  });

  it('keeps list items apart, and joins the lines of each', () => {
    assert.equal(unwrapDescription('Either:\n- the first,\n  wrapped\n- the second\n  - nested,\nlazily wrapped\n\n1. one\n2. two'), 'Either:\n- the first, wrapped\n- the second\n  - nested, lazily wrapped\n\n1. one\n2. two');
  });

  it('keeps fenced and indented code', () => {
    unchanged('```\na\n  b\n```');
    unchanged('~~~\na\nb\n~~~');
    unchanged('Run:\n\n    a\n    b');
    unchanged('- item\n\n  ```\n  a\n  b\n  ```');
  });

  it('keeps headings, hard breaks and tables', () => {
    unchanged('# Title\nText.');
    unchanged('one  \ntwo\\\nthree');
    unchanged('| a | b |\n|---|---|\n| 1 | 2 |');
  });

  it('keeps list items and tables that CommonMark reads as a paragraph', () => {
    unchanged('One of:\n• a\n• b');
    unchanged('Values:\n2. two\n3. three');
    unchanged('a | b\n--- | ---\n1 | 2');
    assert.equal(unwrapDescription('Intro that\nwraps:\n| a |\n| b |\nafter'), 'Intro that wraps:\n| a |\n| b |\nafter');
  });

  it('keeps the quotation marker after a hard break', () => {
    unchanged('> one  \n> two');
    unchanged('> one\\\n> two');
  });

  it('joins the lines of a quotation', () => {
    assert.equal(unwrapDescription('> quoted\n> and wrapped'), '> quoted and wrapped');
  });
});

describe('a served service', () => {
  it('has no hard wraps in any description', () => {
    const wrapped = '"""\nFirst\nsecond.\n"""\n';
    const service = describeService(
      definitionOf(`
        ${wrapped} schema { query: Query }
        ${wrapped} enum Colour { ${wrapped} RED }
        ${wrapped} input Filter { ${wrapped} colour: Colour }
        type Query { ${wrapped} a(${wrapped} filter: Filter): Int @allow(roles: [MEMBER]) }
      `),
    );
    const one = 'First second.';
    const colour = service.schema.getType('Colour') as GraphQLEnumType;
    const filter = service.schema.getType('Filter') as GraphQLInputObjectType;
    const query = service.schema.getQueryType()!.getFields()['a']!;
    assert.deepEqual(
      [service.description, service.operations[0]!.description, query.description, query.args[0]!.description, colour.description, colour.getValues()[0]!.description, filter.description, filter.getFields()['colour']!.description],
      Array(8).fill(one),
    );
  });
});
