// The framework's one table of outcomes and their codes on each surface, and
// how to tell which outcome a result carries without reading message text.

export type Surface = 'graphql' | 'connect' | 'rest' | 'jsonrpc' | 'mcp';

export type Outcome = 'notFound' | 'declaredError' | 'badInput' | 'unauthenticated' | 'notAllowed' | 'internal';

function frozen<T extends object>(value: T): Readonly<T> {
  for (const v of Object.values(value)) if (v && typeof v === 'object') Object.freeze(v);
  return Object.freeze(value);
}

/**
 * Each outcome's code on each surface. On GraphQL, `notFound` and
 * `declaredError` stay in the payload's `errors` list as typed errors; their
 * GraphQL code is only for use outside a payload.
 */
export const OUTCOME_CODES: Readonly<Record<Outcome, Readonly<Record<Surface, string | number>>>> = frozen({
  notFound: { graphql: 'NOT_FOUND', connect: 'not_found', rest: 404, jsonrpc: -32004, mcp: 'isError' },
  declaredError: { graphql: 'FAILED_PRECONDITION', connect: 'failed_precondition', rest: 409, jsonrpc: -32009, mcp: 'isError' },
  badInput: { graphql: 'BAD_USER_INPUT', connect: 'invalid_argument', rest: 400, jsonrpc: -32602, mcp: 'isError' },
  unauthenticated: { graphql: 'UNAUTHENTICATED', connect: 'unauthenticated', rest: 401, jsonrpc: 401, mcp: 401 },
  notAllowed: { graphql: 'PERMISSION_DENIED', connect: 'permission_denied', rest: 403, jsonrpc: -32003, mcp: 'isError' },
  internal: { graphql: 'INTERNAL_SERVER_ERROR', connect: 'internal', rest: 500, jsonrpc: -32603, mcp: 'isError' },
});

/** The outcome names, in the table's order. */
export const OUTCOMES: readonly Outcome[] = Object.freeze(Object.keys(OUTCOME_CODES) as Outcome[]);

/** The code `outcome` has on `surface`. */
export function outcomeCode(outcome: Outcome, surface: Surface): string | number {
  const row = OUTCOME_CODES[outcome];
  if (!row || !Object.hasOwn(row, surface)) throw new TypeError(`No code for outcome ${String(outcome)} on surface ${String(surface)}`);
  return row[surface];
}

const BY_GRAPHQL_CODE = new Map<unknown, Outcome>(OUTCOMES.map((o) => [OUTCOME_CODES[o].graphql, o]));

/** The type name of the framework's own declared error, which is the `notFound` outcome. */
export const NOT_FOUND_TYPENAME = 'NotFound';

/** The message of the NotFound every surface but GraphQL answers for a null entity result (`nullIsNotFound`). */
export const NOT_FOUND_MESSAGE = 'Nothing in this tenant has that ID.';

interface ErrorLike {
  readonly extensions?: { readonly [key: string]: unknown } | undefined;
}

/**
 * The outcome of one error in an `execute` result, read from its
 * `extensions.code`. Every error `execute` returns carries one of the table's
 * GraphQL codes; anything else is treated as `internal`.
 */
export function outcomeOfError(error: ErrorLike): Outcome {
  return BY_GRAPHQL_CODE.get(error?.extensions?.['code']) ?? 'internal';
}

/** The outcome of a declared error in a payload's `errors` list, from its `__typename`. */
export function outcomeOfDeclaredError(error: { readonly __typename?: unknown }): 'notFound' | 'declaredError' {
  return error?.__typename === NOT_FOUND_TYPENAME ? 'notFound' : 'declaredError';
}

interface ResultLike {
  readonly errors?: readonly ErrorLike[] | undefined;
  readonly data?: Readonly<Record<string, unknown>> | null | undefined;
}

/** What `outcomeOf` reads of an operation: an `OperationInfo` from the runner fits. */
interface OperationLike {
  readonly name: string;
  readonly nullIsNotFound: boolean;
}

/**
 * The outcome of a result from running one operation's generated response
 * document, or `undefined` when it succeeded. An error outside the payload
 * wins; a null result is `notFound` when the operation's result is a
 * nullable entity (a query for one record that found none), and a success
 * otherwise; else the first declared error in the payload's `errors` list
 * decides between `notFound` and `declaredError`.
 */
export function outcomeOf(result: ResultLike, operation: OperationLike): Outcome | undefined {
  const first = result.errors?.[0];
  if (first) return outcomeOfError(first);
  if (result.data === undefined || result.data === null || !Object.hasOwn(result.data, operation.name)) return 'internal';
  const payload = result.data[operation.name];
  // A query for one record answers null when nothing in the tenant has that ID.
  if (payload === null) return operation.nullIsNotFound ? 'notFound' : undefined;
  if (typeof payload === 'object' && !Array.isArray(payload)) {
    const errors = (payload as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) return outcomeOfDeclaredError(errors[0] as { __typename?: unknown });
  }
  return undefined;
}
