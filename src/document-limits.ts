/**
 * The largest document the runner takes, whoever wrote it. The
 * numbers are fixed: no option, service or request changes them.
 * They are applied in this order, before anything else is checked
 * about the document, and the first one it is over refuses it:
 *
 * - `maxTokens`: GraphQL tokens in the text, comments not counted.
 *   Counted while the text is parsed, which stops at the limit.
 * - `maxDepth`: levels of nesting. The operation's own braces are
 *   level 1. Each pair of braces inside adds one, a field's and an
 *   inline fragment's alike. A named fragment's own braces add
 *   none: what is in them counts at the level where it is spread.
 *   Lists and objects nested in one argument value, and lists in
 *   one variable's type, are counted on their own against the same
 *   limit. Each fragment is measured once, however often it is
 *   spread, and measuring stops at the limit, so a short document
 *   whose fragments multiply costs no more to measure than any
 *   other.
 * - `maxFields`: fields the operation selects, its root field
 *   included, with each fragment's fields counted again everywhere
 *   it is spread. Every field counts as written: each alias, each
 *   repeat and each `__typename`, whatever `@skip` and `@include`
 *   say. Counting stops at the limit, so a short document whose
 *   fragments multiply costs no more to refuse than any other.
 *
 * A fragment that leads back to itself is refused. No count
 * follows it round: each ends on such a document as on any other.
 *
 * The full introspection query graphql-js generates fits, whichever
 * parts its options add, at its default type depth of 9.
 *
 * None of these bounds the size of a response. `RESPONSE_LIMITS`
 * does.
 */
export const DOCUMENT_LIMITS: { readonly maxTokens: 10000; readonly maxDepth: 16; readonly maxFields: 500 } = Object.freeze({ maxTokens: 10000, maxDepth: 16, maxFields: 500 });

/**
 * The largest GraphQL response the runner builds. The number is
 * fixed: no option, service or request changes it.
 *
 * - `maxCharacters`: the lengths of every key and every value in
 *   `response.data`, added up, each counted every time it
 *   appears. A key and a text value count as JavaScript's
 *   `length` gives them, an empty text value as 1; a number,
 *   true, false and null count the length of their JSON text.
 *   Quotes, commas, colons, brackets and escapes count nothing,
 *   so the response as text is several times larger than the
 *   limit at most.
 *
 * `DOCUMENT_LIMITS` can't bound this: a document may select one
 * field under hundreds of aliases, so a response can be hundreds
 * of times the size of the records it is read from. Counting
 * stops at the limit, before the response is copied or written
 * out as text. `result` isn't counted by itself, but a call over
 * the limit gives none, so a page too large for GraphQL is
 * refused on every surface.
 */
export const RESPONSE_LIMITS: { readonly maxCharacters: 4000000 } = Object.freeze({ maxCharacters: 4000000 });

/**
 * The most records one edit of several records takes. The number is
 * fixed: no option, service or request changes it. The runner locks
 * the records before the handler runs, so a handler can't limit
 * this as it limits a page.
 */
export const EDIT_LIMITS: { readonly maxRecords: 1000 } = Object.freeze({ maxRecords: 1000 });
