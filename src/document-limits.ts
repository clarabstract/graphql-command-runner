/**
 * The largest document the runner takes, whoever wrote it.
 *
 * - `maxTokens`: GraphQL tokens in the text, comments not counted.
 * - `maxDepth`: levels of nesting. The operation's own braces are
 *   level 1 and each selection set inside adds one, with a fragment
 *   counted where it is spread. Lists and objects nested in one
 *   argument value, and lists in one variable's type, are counted
 *   on their own against the same limit.
 *
 * The full introspection query graphql-js generates fits.
 */
export const DOCUMENT_LIMITS: { readonly maxTokens: 10000; readonly maxDepth: 16 } = Object.freeze({ maxTokens: 10000, maxDepth: 16 });
