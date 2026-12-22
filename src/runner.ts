import {
  GraphQLError,
  GraphQLIncludeDirective,
  GraphQLSkipDirective,
  execute as graphqlExecute,
  getArgumentValues,
  getDirectiveValues,
  getVariableValues,
  typeFromAST,
  type ExecutionResult,
  type GraphQLInputType,
} from 'graphql';
import { randomBytes } from 'node:crypto';
import { TenantTransactionError, tenantTransaction } from 'pg-tenant-guard';
import postgres, { type TransactionSql } from 'postgres';
import { checkCaller, type CheckedCaller } from './caller.ts';
import { checkDocument, type CheckedDocument } from './documents.ts';
import { BadInputError, HandlerWorkError, ServiceDefinitionError } from './errors.ts';
import { handlerTransaction, type HandlerTransaction } from './handler-tx.ts';
import { failureRecord, logSafely, logToConsole } from './failure-record.ts';
import { IDEMPOTENCY_KEY, claimKey, keyedCall, rememberResult, type KeyedCall } from './idempotency.ts';
import { decodeArguments, decodeInput, keyProblem } from './inputs.ts';
import { NOT_FOUND_TYPENAME, OUTCOME_CODES } from './outcomes.ts';
import { report, type Problems } from './problems.ts';
import { declaredErrorsIn, resultReader, withLinkObjects, type ResultReader } from './results.ts';
import { copyDefinition, descriptionOf, prepareService, type PreparedOperation } from './service.ts';
import { checkDatabase, namedConnection } from './startup-check.ts';
import type { CommandRunner, CommandRunnerOptions, DeclaredErrorValue, ExecuteRequest, ExecuteResult, GraphQLResponse, Handler, JsonValue } from './types.ts';

/** The whole of what a caller learns of an `internal` outcome. */
const INTERNAL_MESSAGE = 'Unexpected error.';

const NOT_FOUND_MESSAGE = 'Nothing was found in this tenant.';

function refusedResponse(outcome: 'badInput' | 'missingScope' | 'notAllowed' | 'internal', errors: readonly GraphQLError[]): GraphQLResponse {
  return {
    errors: errors.map((error) => ({
      message: error.message,
      ...(error.locations?.length ? { locations: error.locations.map(({ line, column }) => ({ line, column })) } : {}),
      extensions: { code: OUTCOME_CODES[outcome].graphql },
    })),
  };
}

function refusal(outcome: 'badInput' | 'notAllowed' | 'internal', problem: string | readonly GraphQLError[]): ExecuteResult {
  const errors = typeof problem === 'string' ? [new GraphQLError(problem)] : problem;
  return { outcome, message: errors.map((e) => e.message).join(' '), response: refusedResponse(outcome, errors) };
}

/** Thrown inside a transaction to roll it back and end the call with `result`. */
class RolledBack extends Error {
  readonly result: ExecuteResult;
  constructor(result: ExecuteResult) {
    super('rolled back');
    this.result = result;
  }
}

/** An operation ready to run. */
interface RunnableOperation extends PreparedOperation {
  readonly handler: Handler;
  readonly reader: ResultReader;
}

/** A call that passed steps 1 to 4. */
interface AdmittedCall {
  readonly operation: RunnableOperation;
  readonly caller: CheckedCaller;
  readonly args: Record<string, unknown>;
  readonly keyed: KeyedCall | undefined;
  /** What the document selects from the operation's result. */
  readonly respond: (result: JsonValue) => GraphQLResponse;
}

/** How long the runner waits, once a handler has settled, for the queries it sent. */
const HANDLER_WAIT_MS = 5000;
/** How long it waits for a connection of its own to end the one a handler left work running on. */
const END_CONNECTION_WAIT_MS = 2000;
/** How long Postgres waits for the backend to go: less than the above, which also covers connecting. */
const BACKEND_EXIT_WAIT_MS = 1500;
/** How long it waits for cancel requests to go out. */
const CANCEL_WAIT_MS = 500;

/** Which server session, and which transaction in it, a call runs in. */
interface Backend {
  readonly pid: number;
  /** Microseconds since the epoch, as text, to compare with Postgres's own without losing precision. */
  readonly backendStart: string;
  readonly xactStart: string;
}
// Microseconds since the epoch, as text: the same in every session, whatever its time zone or date style.
const micros = (column: string) => `(extract(epoch from ${column}) * 1000000)::bigint::text`;
const BACKEND_SQL = `SELECT pid, ${micros('backend_start')} AS started, ${micros('xact_start')} AS began FROM pg_stat_activity WHERE pid = pg_backend_pid()`;

/**
 * The client side of a connection, as postgres.js 4.1.1 keeps it on each query it sends. Not public API: the
 * package pins postgres.js to that exact version, and a test proves closing it ends the server process.
 */
interface ClientConnection {
  destroy(error: Error): void;
}

/** The connection a sent query went out on, if postgres.js says. */
function connectionOf(query: unknown): ClientConnection | null {
  const connection = (query as { connection?: { destroy?: unknown } } | null)?.connection;
  return connection && typeof connection.destroy === 'function' ? (connection as ClientConnection) : null;
}

/**
 * Closes a connection from the runner's side. Postgres rolls back the transaction of a client that has gone,
 * and postgres.js never hands a closed connection out again. Needs no connection slot. Says whether it could.
 */
function closeConnection(connection: ClientConnection | null): boolean {
  if (connection === null) return false;
  try {
    connection.destroy(new Error('The runner closed this connection: a handler left work running on it.'));
    return true;
  } catch {
    return false;
  }
}

/** The `Backend` from the second result of `SAVEPOINT …; ${BACKEND_SQL}`, if it is there. */
function backendOf(results: unknown): Backend | null {
  const row = Array.isArray(results) ? (results[1] as Record<string, unknown>[] | undefined)?.[0] : undefined;
  // One-word names, which a pool's column transform leaves as they are.
  const { pid, started: backendStart, began: xactStart } = row ?? {};
  return typeof pid === 'number' && Number.isSafeInteger(pid) && typeof backendStart === 'string' && typeof xactStart === 'string'
    ? { pid, backendStart, xactStart }
    : null;
}

/** A savepoint name for one call, which no handler can know in advance and so make its own. */
const newSavepoint = () => `graphql_command_runner_${randomBytes(16).toString('hex')}`;

/**
 * Undoes everything since the call's `savepoint`, the claim of its key
 * included, and so proves the transaction is still the one the runner opened:
 * no other has that savepoint. It works in one that a failed query aborted.
 * The transaction is read-only from then on, so a write the handler left
 * running can't follow. One statement string does it all, so nothing gets in
 * between. The savepoint goes first: rolling back to it or releasing it would
 * make the transaction writable again.
 * Throws a `TenantTransactionError` when the transaction is another or none,
 * and whatever stopped the statement when that settles neither.
 */
async function undoIfStillOpen(tx: TransactionSql, savepoint: string): Promise<void> {
  try {
    await tx.unsafe(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}; SET TRANSACTION READ ONLY`);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    // No transaction, no such savepoint in it, or one ended through postgres.js's own `tx.rollback()`.
    if (code === '25P01' || code === '3B001' || code === 'TRANSACTION_ROLLED_BACK') throw new TenantTransactionError('transaction_ended');
    throw error;
  }
}

/** A copy of the handlers, and the problems with them. */
function readHandlers(given: unknown, operationNames: readonly string[], problems: Problems): ReadonlyMap<string, Handler> {
  const entries = new Map<string, unknown>(Object.entries(given !== null && typeof given === 'object' ? given : {}));
  for (const name of new Set(operationNames)) {
    if (!entries.has(name)) report(problems, 'handler_missing', name, 'it has no handler');
    else if (typeof entries.get(name) !== 'function') report(problems, 'handler_not_function', name, 'its handler is not a function');
  }
  for (const name of entries.keys()) {
    if (!operationNames.includes(name)) report(problems, 'handler_unknown', name, 'it has a handler, and the schema has no such operation');
  }
  return entries as Map<string, Handler>;
}

/** The schemas a transaction may use, in the form pg-tenant-guard's `TenantScope` takes them. */
function readSchemas(given: unknown, problems: Problems): readonly string[] {
  if (given === undefined) return ['public'];
  const schemas: unknown[] = Array.isArray(given) ? Array.from(given as unknown[]) : [];
  if (schemas.length === 0 || !schemas.every((s) => typeof s === 'string' && s !== '' && !s.startsWith('pg_') && !s.includes('\0'))) {
    report(problems, 'schemas_invalid', 'schemas', 'it must be a list of at least one schema name, none of them empty or starting with pg_');
  }
  return schemas as string[];
}

/**
 * Checks a service and its database, and only then resolves to the
 * runner, so nothing that can run an operation exists before the
 * check passes. The service's definition is checked first, with no
 * database. Then, within 30 seconds in all:
 *
 * - pg-tenant-guard's `assertTenantWall` runs on the connection
 *   `wallCheck` names, or on `sql` when it names none. A named
 *   connection that fails refuses the start; `sql` is never tried
 *   in its place.
 * - When one is named, the runner proves that `sql` reaches the same
 *   live database. The named connection is one connection, opened
 *   once: the wall check and the lock below both run on it, and if it
 *   breaks or would have to be reopened between them the start is
 *   refused as `connection_failed`. In a transaction, it takes an
 *   exclusive transaction-level advisory lock on a 64-bit key from a
 *   cryptographic random source, new for each start, and holds it
 *   until `sql` has answered. Meanwhile a transaction on `sql` calls
 *   `pg_try_advisory_xact_lock` with the same key. Only the answer
 *   `false`, meaning the key is already held, is proof. `true`
 *   refuses the start as `different_database`. An error, a lost
 *   connection or no answer is never proof, and refuses it as
 *   `pool_failed`, or `timed_out` when the 30 seconds run out.
 *   `session_user` is read in those same two transactions and must be
 *   the same in both, or the start is refused as `different_login`.
 *   Names of databases and servers aren't compared, so a branch or a
 *   replica with the same names is refused.
 * - When none is named, the wall check runs on `sql` itself, so there
 *   is no second connection to compare and no proof is made.
 * - When a mutation takes `idempotencyKey`, the key table must be
 *   there and usable by the login.
 *
 * It writes nothing to the database. The named connection is closed
 * before the promise settles.
 *
 * Requires PostgreSQL 15 or later, which the startup check enforces
 * through pg-tenant-guard.
 * The service's login should have `idle_in_transaction_session_timeout`
 * set, for example `ALTER ROLE <login> SET
 * idle_in_transaction_session_timeout = '60s'`, so that the server
 * ends a connection the runner couldn't, together with its locks and
 * any claim of an idempotency key that it holds.
 * The login should also have `statement_timeout` set, for example
 * `ALTER ROLE <login> SET statement_timeout = '60s'`, at least the
 * service's request timeout. It ends a statement the runner can't
 * see the end of, such as a `COPY` a handler started and left unread.
 *
 * @throws {ServiceDefinitionError} The definition, the handlers or
 *   `schemas` have a problem that `ServiceCheck` lists.
 * @throws {StartupCheckError} The check couldn't vouch for the
 *   database, as `StartupCheckFailure` describes.
 * @throws {TenantWallError} pg-tenant-guard's own error, unchanged:
 *   the wall has a gap.
 */
export async function createCommandRunner(options: CommandRunnerOptions): Promise<CommandRunner> {
  const { sql, logFailure = logToConsole } = options;
  const definition = copyDefinition(options);
  const problems: Problems = [];
  const { service: prepared, operationNames } = prepareService(definition, problems);
  const handlers = operationNames ? readHandlers(options.handlers, operationNames, problems) : new Map<string, Handler>();
  const schemas = readSchemas(options.schemas, problems);
  if (!prepared || problems.length > 0) throw new ServiceDefinitionError(problems);

  await checkDatabase({ sql, connectionUrl: namedConnection(options), schemas, needsKeyTable: prepared.operations.some((op) => op.keyed) });

  // Described from a schema of its own, so nothing done to the one it shows changes the one that runs.
  const service = descriptionOf(prepareService(definition, []).service!);
  const { schema, checked: knownDocuments } = prepared;
  const roleNames: ReadonlySet<string> = new Set(prepared.roles.map((role) => role.name));
  const operations: ReadonlyMap<string, RunnableOperation> = new Map(
    prepared.operations.map((op) => [op.name, { ...op, handler: handlers.get(op.name)!, reader: resultReader(schema, op.name, op.responseShape) }]),
  );

  const internal = (operation: string | null, error: unknown): ExecuteResult => {
    logSafely(logFailure, failureRecord(operation, error));
    return refusal('internal', INTERNAL_MESSAGE);
  };

  /** Runs a document's selections over a value already worked out. None of the service's code runs here. */
  const select = ({ document }: CheckedDocument, rootValue: Record<string, unknown>, variableValues: Record<string, unknown>): GraphQLResponse => {
    const result = graphqlExecute({ schema, document, rootValue, variableValues }) as ExecutionResult;
    if (result.errors?.length || !result.data) throw new Error('A checked document could not select from a checked result.', { cause: result.errors?.[0] });
    // graphql-js gives objects with no prototype. This gives plain ones, holding nothing but JSON.
    return { data: JSON.parse(JSON.stringify(result.data)) as Record<string, JsonValue> };
  };

  /**
   * Steps 1 to 4. Nothing here waits, so all of it is done, and everything
   * given is copied, before `execute` returns. `found` is told the operation
   * once it is known.
   */
  function admit(request: ExecuteRequest, caller: CheckedCaller, found: (operation: string) => void): ExecuteResult | AdmittedCall {
    // Step 1.
    const text: unknown = request.document;
    const checked = knownDocuments.get(text as string) ?? checkDocument(schema, text);
    if ('errors' in checked) return refusal('badInput', checked.errors);
    const { definition: document, field, selections } = checked;
    const operationName: unknown = request.operationName;
    if (operationName !== null && operationName !== undefined && operationName !== document.name?.value) {
      return refusal('badInput', "operationName does not name the document's operation.");
    }

    // Steps 2 and 3, which introspection skips.
    const operation = operations.get(field.name.value);
    if (operation) {
      const { name, scope, roles } = operation;
      found(name);
      if (!caller.scopes.includes(scope)) {
        const message = `Not allowed to call ${name}: it needs the scope ${scope}.`;
        return { outcome: 'missingScope', scope, message, response: refusedResponse('missingScope', [new GraphQLError(message)]) };
      }
      if (!roles.some((role) => caller.roles.includes(role))) return refusal('notAllowed', `Not allowed to call ${name}.`);
    } else if (!field.name.value.startsWith('__')) {
      throw new Error('A checked document selects an operation the service does not have.');
    }

    // Step 4.
    let values: { [name: string]: unknown };
    let args: Record<string, unknown> | undefined;
    let keyed: KeyedCall | undefined;
    try {
      const given: unknown = request.variables ?? {};
      if (typeof given !== 'object' || Array.isArray(given)) return refusal('badInput', 'The variables must be an object.');
      const definitions = document.variableDefinitions ?? [];
      const coerced = getVariableValues(schema, definitions, given as Record<string, unknown>, { maxErrors: 10 });
      if (coerced.errors) return refusal('badInput', coerced.errors);
      values = coerced.coerced;
      for (const { variable, type } of definitions) {
        const name = variable.name.value;
        if (Object.hasOwn(values, name)) decodeInput(typeFromAST(schema, type) as GraphQLInputType, values[name], `$${name}`);
      }
      // Nothing is run for an operation the document itself skips.
      const included = selections.every(
        (node) => getDirectiveValues(GraphQLSkipDirective, node, values)?.['if'] !== true && getDirectiveValues(GraphQLIncludeDirective, node, values)?.['if'] !== false,
      );
      if (operation && included) {
        const { [IDEMPOTENCY_KEY]: key, ...rest } = decodeArguments(operation.field.args, getArgumentValues(operation.field, field, values));
        args = rest;
        if (typeof key === 'string') {
          const problem = keyProblem(key);
          if (problem) return refusal('badInput', problem);
          keyed = keyedCall(caller.tenantId, caller.userId, key, operation.name, args);
        }
      }
    } catch (error) {
      if (error instanceof BadInputError) return refusal('badInput', error.message);
      if (error instanceof GraphQLError) return refusal('badInput', [error]);
      if (error instanceof RangeError) return refusal('badInput', 'The variables are nested too deeply.');
      throw error;
    }
    if (!operation || !args) return { outcome: 'ok', result: null, response: select(checked, {}, values) };
    const respond = (result: JsonValue) => select(checked, { [operation.name]: withLinkObjects(operation.responseShape, result) }, values);
    return { operation, caller, args, keyed, respond };
  }

  /**
   * Ends the server connection a call ran on, so that its transaction is rolled back even when a query left
   * open on it, such as a COPY, would stop a ROLLBACK. It uses a connection of its own, not one of the pool's:
   * the pool may have none free, and one queued there could run late. It ends the session only while it is
   * still in the call's transaction: behind a pooler, a session the handler committed on may already serve
   * another client. So it misses a session whose handler began a new transaction itself, which the login's
   * `idle_in_transaction_session_timeout` then ends. It waits until the session has gone.
   * Gives up after `END_CONNECTION_WAIT_MS`: the call is `internal` either way. Says whether it ended it,
   * found it already gone, or failed. Never throws.
   */
  async function endConnection(backend: Backend | null): Promise<'ended' | 'gone' | 'failed'> {
    if (backend === null) return 'failed';
    let own: postgres.Sql | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      // The pool's own parsed options, which postgres.js takes as they are.
      own = postgres({ ...sql.options, max: 1, connect_timeout: END_CONNECTION_WAIT_MS / 1000, fetch_types: false, onnotice: () => {} } as unknown as postgres.Options<{}>);
      const ending = own`
        select pg_terminate_backend(pid, ${BACKEND_EXIT_WAIT_MS}) as ended from pg_stat_activity
        where pid = ${backend.pid}
          and (extract(epoch from backend_start) * 1000000)::bigint::text = ${backend.backendStart}
          and (extract(epoch from xact_start) * 1000000)::bigint::text = ${backend.xactStart}`.then(
        (rows): 'ended' | 'gone' | 'failed' => (rows.length === 0 ? 'gone' : rows[0]!['ended'] === true ? 'ended' : 'failed'),
        (): 'failed' => 'failed',
      );
      const late = new Promise<'failed'>((resolve) => (timer = setTimeout(resolve, END_CONNECTION_WAIT_MS, 'failed')));
      return await Promise.race([ending, late]);
    } catch {
      return 'failed';
    } finally {
      clearTimeout(timer);
      void own?.end({ timeout: 0 }).catch(() => {});
    }
  }

  /**
   * Ends the connection a handler left work running on, never to be used again, in every way that works:
   * cancel requests for its running statements, which a closed socket alone doesn't stop until the
   * statement next touches it; then closing it from the runner's side; then, with a free slot, ending the
   * server process. Says whether it was ended.
   */
  async function endStuckConnection(handlerTx: HandlerTransaction, connection: ClientConnection | null, backend: Backend | null): Promise<boolean> {
    await handlerTx.cancelRunning(CANCEL_WAIT_MS);
    const closed = closeConnection(connection);
    const ended = await endConnection(backend);
    return ended !== 'failed' || closed;
  }

  async function run({ operation, caller: { userId, tenantId, roles }, args, keyed, respond }: AdmittedCall): Promise<ExecuteResult> {
    const scope = { tenantId, userId, roles, readOnly: operation.kind === 'query', schemas };
    // Settles when a handler left a query running past the wait: the call is then over, whatever its transaction does.
    let abandon!: (error: HandlerWorkError) => void;
    // Set as soon as the wait runs out, so that whatever the transaction then fails with, the call is logged as this.
    let leftRunning = false;
    const abandoned = new Promise<HandlerWorkError>((resolve) => (abandon = resolve));
    try {
      const done = tenantTransaction(sql, scope, async (tx): Promise<ExecuteResult> => {
        const savepoint = newSavepoint();
        // The server's own ID for this session and transaction, in the same round trip: a pooler's would be another.
        const marker = tx.unsafe(`SAVEPOINT ${savepoint}; ${BACKEND_SQL}`);
        const backend = backendOf(await marker);
        const connection = connectionOf(marker);
        /** Closes the handler's `tx` once what it sent has settled, or ends the connection when that takes too long. */
        const closeHandlerTx = async (handlerTx: HandlerTransaction): Promise<void> => {
          if (await handlerTx.close(HANDLER_WAIT_MS)) return;
          leftRunning = true;
          const error = new HandlerWorkError(HANDLER_WAIT_MS, await endStuckConnection(handlerTx, connection, backend));
          abandon(error);
          // A connection that may still be open stays held and unused: settling here would let postgres.js
          // roll it back and return it to the pool. Holding it costs one pool slot for good.
          if (!error.connectionEnded) await new Promise<never>(() => {});
          throw error;
        };
        const earlier = keyed && (await claimKey(tx, keyed));
        if (earlier) {
          if (earlier.hash !== keyed.hash) {
            throw new RolledBack(refusal('badInput', `That ${IDEMPOTENCY_KEY} was already used for a different call: another operation or other arguments.`));
          }
          const result = operation.reader.fromMemory(JSON.parse(earlier.result));
          return { outcome: 'ok', result, response: respond(result) };
        }

        // The handler's own view of the transaction. Once its function settles, the
        // runner waits for every query it started, and nothing it starts later is sent.
        const handlerTx = handlerTransaction(tx);
        let value: unknown;
        try {
          value = await operation.handler({ args, tx: handlerTx.tx, caller: { userId, tenantId, roles: [...roles] } });
        } catch (error) {
          await closeHandlerTx(handlerTx);
          if (!(error instanceof BadInputError)) throw error;
          const refused = refusal('badInput', String(error.message));
          await undoIfStillOpen(tx, savepoint);
          throw new RolledBack(refused);
        }
        await closeHandlerTx(handlerTx);

        if (operation.nullIsNotFound && (value === null || value === undefined)) {
          const errors = [{ __typename: NOT_FOUND_TYPENAME, message: NOT_FOUND_MESSAGE }] as const;
          const nothing: ExecuteResult = { outcome: 'notFound', result: null, errors, response: respond(null) };
          await undoIfStillOpen(tx, savepoint);
          // This resolves, where the other refusals reject, so that tenantTransaction
          // makes its closing checks: a null after a failed query is a failure. What
          // it then commits holds none of the handler's writes: everything was undone
          // above, and nothing the handler starts later is sent.
          return nothing;
        }

        const result = operation.reader.fromHandler(value);
        const [first, ...rest] = declaredErrorsIn(operation.responseShape, result);
        if (first) {
          const errors: [DeclaredErrorValue, ...DeclaredErrorValue[]] = [first, ...rest];
          const outcome = first.__typename === NOT_FOUND_TYPENAME ? 'notFound' : 'declaredError';
          const refused: ExecuteResult = { outcome, result, errors, response: respond(result) };
          await undoIfStillOpen(tx, savepoint);
          throw new RolledBack(refused);
        }
        const answer: ExecuteResult = { outcome: 'ok', result, response: respond(result) };
        if (keyed) await rememberResult(tx, keyed, result);
        return answer;
      });
      done.catch(() => {});
      const settled = await Promise.race([done, abandoned]);
      return settled instanceof HandlerWorkError ? internal(operation.name, settled) : settled;
    } catch (error) {
      if (leftRunning) return internal(operation.name, error instanceof HandlerWorkError ? error : await abandoned);
      return error instanceof RolledBack ? error.result : internal(operation.name, error);
    }
  }

  return Object.freeze({
    service,
    execute(request: ExecuteRequest): Promise<ExecuteResult> {
      let name: string | null = null;
      try {
        const caller = checkCaller(request, roleNames);
        const call = admit(request, caller, (operation) => (name = operation));
        return 'outcome' in call ? Promise.resolve(call) : run(call);
      } catch (error) {
        return Promise.resolve(internal(name, error));
      }
    },
  });
}
