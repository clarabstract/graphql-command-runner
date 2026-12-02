import { GraphQLError, type GraphQLErrorOptions } from 'graphql';
import { OUTCOME_CODES, type Outcome } from './outcomes.ts';

/** Matches GraphQL Yoga's own masked error, so a failure reads the same wherever it's masked. */
export const MASKED_MESSAGE = 'Unexpected error.';

/** A GraphQL error carrying `outcome`'s GraphQL code from the outcome table. */
export function outcomeError(outcome: Outcome, message: string, options: GraphQLErrorOptions = {}): GraphQLError {
  return new GraphQLError(message, { ...options, extensions: { ...options.extensions, code: OUTCOME_CODES[outcome].graphql } });
}

export function notAllowed(operation: string): GraphQLError {
  return outcomeError('notAllowed', `Not allowed to call ${operation}.`);
}

const madeByBadInput = new WeakSet<object>();

/**
 * A bad-input refusal, with `message` sent to the caller as it is. A handler
 * throws it to refuse its arguments: the operation's writes are rolled back,
 * and the caller gets the bad-input code of each surface (`BAD_USER_INPUT` on
 * GraphQL). Only an error made here is passed through from a handler; anything
 * else a handler throws is an unexpected failure.
 */
export function badInput(message: string): GraphQLError {
  const error = outcomeError('badInput', String(message));
  madeByBadInput.add(error);
  return error;
}

/** Whether `error` came from `badInput`. */
export function isBadInputRefusal(error: unknown): error is GraphQLError {
  return typeof error === 'object' && error !== null && madeByBadInput.has(error);
}

export function internalError(): GraphQLError {
  return outcomeError('internal', MASKED_MESSAGE);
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
