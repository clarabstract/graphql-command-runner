import type { ServiceProblem, StartupCheckFailure } from './types.ts';

/**
 * Thrown by a handler to refuse its arguments. Its writes are
 * rolled back and the call ends as `badInput` with `message`, which
 * the caller sees as written: never pass on a database error's.
 */
export class BadInputError extends Error {
  override readonly name: 'BadInputError' = 'BadInputError';
  // Written out so the published type takes a message and nothing else.
  constructor(message: string) {
    super(message);
  }
}

/**
 * Thrown when a service's definition can't be served. The message
 * holds every problem's `message`, each on a line of its own.
 */
export class ServiceDefinitionError extends Error {
  override readonly name: 'ServiceDefinitionError' = 'ServiceDefinitionError';
  /** Every problem found, at least one. */
  readonly problems: readonly ServiceProblem[];
  constructor(problems: readonly ServiceProblem[]) {
    super(problems.map((p) => p.message).join('\n'));
    this.problems = problems;
  }
}

/**
 * Rejected by `createCommandRunner` when the startup check couldn't
 * vouch for the database. The message says what was found, with the
 * driver's error code if there is one. Neither it nor any property
 * holds the connection's URL or password.
 */
export class StartupCheckError extends Error {
  override readonly name: 'StartupCheckError' = 'StartupCheckError';
  readonly reason: StartupCheckFailure;
  constructor(reason: StartupCheckFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** A value that doesn't fit the schema: a handler's, or a remembered result's. */
export class InvalidResultError extends Error {
  override readonly name = 'InvalidResultError';
  /** Where, from the operation down: field names the schema declares and list positions, nothing else. */
  readonly path: string;
  constructor(path: string, why: string) {
    super(`The result doesn't fit the schema at ${path}: ${why}`);
    this.path = path;
  }
}

/** A `Caller` that `execute` can't use. Its code says which part, and nothing in it holds the value. */
export class InvalidCallerError extends Error {
  override readonly name = 'InvalidCallerError';
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** The cause of a `HandlerWorkError` when the runner couldn't end the connection. */
export class ConnectionNotEndedError extends Error {
  override readonly name = 'ConnectionNotEndedError';
  readonly code = 'ERR_CONNECTION_NOT_ENDED';
  constructor() {
    super("The runner couldn't end the connection a handler left work running on.");
  }
}

/** A handler left a query unsettled past the runner's wait. Logged with the code `handler_left_work_running`. */
export class HandlerWorkError extends Error {
  override readonly name = 'HandlerWorkError';
  readonly code = 'handler_left_work_running';
  /** Whether the runner could end the connection. */
  readonly connectionEnded: boolean;
  constructor(waitedMs: number, connectionEnded: boolean) {
    super(
      `A query the handler sent was still unsettled ${waitedMs} ms after the handler settled; ` +
        (connectionEnded ? 'its connection was ended.' : 'its connection could not be ended.'),
      // A cause with a code of its own, so that the log says so: a `FailureRecord` keeps codes, not messages.
      connectionEnded ? undefined : { cause: new ConnectionNotEndedError() },
    );
    this.connectionEnded = connectionEnded;
  }
}
