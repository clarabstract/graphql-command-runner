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

export function badInput(message: string): GraphQLError {
  return outcomeError('badInput', message);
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
