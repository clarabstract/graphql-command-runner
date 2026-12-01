import { GraphQLError } from 'graphql';

/**
 * The `extensions.code` each framework outcome carries in a GraphQL error.
 * Declared errors aren't here: they come back in the payload's `errors` list.
 */
export const ERROR_CODES = {
  /** The caller lacks the scope or every role the operation needs. Nothing ran. */
  permissionDenied: 'PERMISSION_DENIED',
  /** The request was malformed: a document, a variable or an ID. Nothing ran. */
  badInput: 'BAD_USER_INPUT',
  /** Something failed that nobody declared. Its writes were rolled back and the detail is only in the server log. */
  internal: 'INTERNAL_SERVER_ERROR',
  /** The service names the operation but its handler is a `notBuilt()` stand-in. Nothing ran. */
  notBuilt: 'NOT_IMPLEMENTED',
} as const;

/** Matches GraphQL Yoga's own masked error, so a failure reads the same wherever it's masked. */
export const MASKED_MESSAGE = 'Unexpected error.';

export function permissionDenied(operation: string): GraphQLError {
  return new GraphQLError(`Not allowed to call ${operation}.`, {
    extensions: { code: ERROR_CODES.permissionDenied },
  });
}

export function badInput(message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: ERROR_CODES.badInput } });
}

export function internalError(): GraphQLError {
  return new GraphQLError(MASKED_MESSAGE, { extensions: { code: ERROR_CODES.internal } });
}

export function notBuiltError(operation: string): GraphQLError {
  return new GraphQLError(`${operation} is not built yet.`, {
    extensions: { code: ERROR_CODES.notBuilt },
  });
}

/** Thrown at startup when the schema and handlers can't be served. Lists every problem found. */
export class ServiceDefinitionError extends Error {
  override name = 'ServiceDefinitionError';
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`The service can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    this.problems = problems;
  }
}

/** A handler's result that doesn't fit the schema. Treated as an unexpected failure. */
export class InvalidResultError extends Error {
  override name = 'InvalidResultError';
}
