import { deepFrozen } from './frozen.ts';
import type { Outcome, Surface } from './types.ts';

/**
 * The framework's one table of each outcome's code on each surface:
 * `OUTCOME_CODES[outcome][surface]`. Frozen. What a code is:
 *
 * - `graphql`: an error's `extensions.code`. `notFound` and
 *   `declaredError` have none: the response has `data` alone, with
 *   declared errors in the payload's `errors` by type name.
 * - `rest`: the HTTP status.
 * - `jsonrpc`: a negative number is the JSON-RPC error code. A
 *   positive one is the HTTP status of a request refused whole.
 * - `connect`: the Connect error code.
 * - `mcp`: `'isError'` is a tool result with `isError: true`,
 *   which answers a tool call. A number is the HTTP status of a
 *   request refused with a challenge. When the token check refuses
 *   any other request, or refuses one before its body is read,
 *   `badInput` and `notAllowed` get their `rest` status instead,
 *   with no challenge.
 *   One case isn't refused there: the request names no tenant, and
 *   the token lists at least one but marks no default, so the token
 *   check can't choose. That is so when the token lists several, and
 *   also when only one is left because a tenant listed twice was
 *   dropped. Only a tool call is refused for that. Any other such
 *   request has no `Caller` and can't run an operation, and no
 *   surface picks a tenant for it. A token that lists no tenant, or
 *   has none left after such a drop, or marks a default it doesn't
 *   list, is refused on every request.
 *
 * `null` means the outcome has no code on that surface.
 *
 * `outdated` shares its `rest` and `jsonrpc` codes with
 * `declaredError`. A body with a declared error's type name is a
 * declared error, and one without is `outdated`. On MCP its message
 * tells.
 */
export const OUTCOME_CODES = deepFrozen({
  ok: { graphql: null, rest: 200, jsonrpc: null, connect: null, mcp: null },
  notFound: { graphql: null, rest: 404, jsonrpc: -32004, connect: 'not_found', mcp: 'isError' },
  declaredError: { graphql: null, rest: 409, jsonrpc: -32009, connect: 'failed_precondition', mcp: 'isError' },
  badInput: { graphql: 'BAD_USER_INPUT', rest: 400, jsonrpc: -32602, connect: 'invalid_argument', mcp: 'isError' },
  unauthenticated: { graphql: 'UNAUTHENTICATED', rest: 401, jsonrpc: 401, connect: 'unauthenticated', mcp: 401 },
  missingScope: { graphql: 'FORBIDDEN', rest: 403, jsonrpc: -32003, connect: 'permission_denied', mcp: 403 },
  notAllowed: { graphql: 'FORBIDDEN', rest: 403, jsonrpc: -32003, connect: 'permission_denied', mcp: 'isError' },
  outdated: { graphql: 'CONFLICT', rest: 409, jsonrpc: -32009, connect: 'aborted', mcp: 'isError' },
  internal: { graphql: 'INTERNAL_SERVER_ERROR', rest: 500, jsonrpc: -32603, connect: 'internal', mcp: 'isError' },
} as const satisfies { readonly [O in Outcome]: { readonly [S in Surface]: string | number | null } });

/** The type name of the framework's own declared error, which is the `notFound` outcome. */
export const NOT_FOUND_TYPENAME = 'NotFound';
