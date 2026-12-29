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
import type { TransactionSql } from 'postgres';
import { checkCaller, type CheckedCaller } from './caller.ts';
import { checkDocument, type CheckedDocument } from './documents.ts';
import { checkVersions, versionsProblem, wantedVersions, type WantedVersions } from './edit-versions.ts';
import { BadInputError, EditedRecordError, ServiceDefinitionError } from './errors.ts';
import { failureRecord, logSafely, logToConsole } from './failure-record.ts';
import { IDEMPOTENCY_KEY, claimKey, keyedCall, rememberResult, type KeyedCall } from './idempotency.ts';
import { decodeArguments, decodeInput, keyProblem } from './inputs.ts';
import { VERSION_ARGUMENT } from './names.ts';
import { recordRun } from './operation-runs.ts';
import { NOT_FOUND_TYPENAME, OUTCOME_CODES } from './outcomes.ts';
import { report, type Problems } from './problems.ts';
import { isOverResponseLimit } from './response-size.ts';
import { declaredErrorsIn, resultReader, withLinkObjects, type ResultReader } from './results.ts';
import { givenRecords, returnedRecords, withoutRepeats, type RecordReference } from './run-records.ts';
import { ownArguments } from './service-schema.ts';
import { copyDefinition, descriptionOf, prepareService, type PreparedOperation } from './service.ts';
import { checkDatabase } from './startup-check.ts';
import type { Caller, CommandRunner, CommandRunnerOptions, DeclaredErrorValue, ExecuteRequest, ExecuteResult, GraphQLResponse, Handler, JsonValue } from './types.ts';

/** The whole of what a caller learns of an `internal` outcome. */
const INTERNAL_MESSAGE = 'Unexpected error.';

/** The whole of what a caller learns of an outdated edit: neither a version nor which record it was. */
const OUTDATED_MESSAGES = {
  one: 'The record has changed since it was read. Read it again, then decide whether to repeat the change.',
  several: 'At least one of the records has changed since it was read. Read them again, then decide whether to repeat the change.',
} as const;

const TOO_LARGE_MESSAGE = 'The answer is too large to send. Select less, or ask for a smaller page.';

const NOT_FOUND_MESSAGE = 'Nothing was found in this tenant.';

function refusedResponse(outcome: 'badInput' | 'missingScope' | 'notAllowed' | 'outdated' | 'internal', errors: readonly GraphQLError[]): GraphQLResponse {
  return {
    errors: errors.map((error) => ({
      message: error.message,
      ...(error.locations?.length ? { locations: error.locations.map(({ line, column }) => ({ line, column })) } : {}),
      extensions: { code: OUTCOME_CODES[outcome].graphql },
    })),
  };
}

function refusal(outcome: 'badInput' | 'notAllowed' | 'outdated' | 'internal', problem: string | readonly GraphQLError[]): ExecuteResult {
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
  /** The version each record was read at, when the operation is an edit. */
  readonly versions: WantedVersions | undefined;
  /** The records the arguments name. */
  readonly given: readonly RecordReference[];
  /** What the document selects from the operation's result, or undefined when that is over `RESPONSE_LIMITS`. */
  readonly respond: (result: JsonValue) => GraphQLResponse | undefined;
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
async function undoIfStillOpen(tx: TransactionSql, savepoint: string, saved: Promise<unknown>): Promise<void> {
  try {
    await tx.unsafe(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}; SET TRANSACTION READ ONLY`);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    // No transaction, no such savepoint in it, or one ended through postgres.js's own `tx.rollback()`.
    // No such savepoint because making it failed: then that is what went wrong, and this throws it.
    if (code === '3B001') await saved;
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
 * - pg-tenant-guard's `assertTenantWall` runs on `sql`, the pool
 *   handlers use. There is no second connection to name. It is told
 *   the table of each shared entity, and the roles its spec lets add
 *   to it, change it and remove from it, each once. A table that is
 *   missing or doesn't match is a gap like any other. When the
 *   database has a table or view named
 *   `record_history.shared_record_version`, where pg-record-history
 *   keeps shared records' history, it is told that one too, as a
 *   table only triggers add to. The runner doesn't check those
 *   triggers: whoever makes a table keep history has
 *   pg-record-history's `readTrackedTables` run at startup, as the
 *   service's login, before the service serves anything.
 * - When a mutation takes `idempotencyKey`, the key table must be
 *   there and usable by the login.
 * - When there is a mutation, the `operation_run` table must be
 *   there, and the login able to add to it and nothing more.
 * - When there is an edit, the table of the record it edits must be
 *   there, with its version. That the database counts the version up
 *   isn't checked: where it doesn't, an outdated edit goes through.
 *
 * It writes nothing to the database.
 *
 * Requires PostgreSQL 15 or later, which the startup check enforces
 * through pg-tenant-guard.
 * The service's login must have both of these set. The runner
 * doesn't check them, and has no time limits of its own for a
 * handler's work:
 * - `idle_in_transaction_session_timeout`, for example `ALTER ROLE
 *   <login> SET idle_in_transaction_session_timeout = '60s'`. It ends
 *   the connection of a call whose handler never settles, with its
 *   locks and any claim of an idempotency key that it holds.
 * - `statement_timeout`, for example `ALTER ROLE <login> SET
 *   statement_timeout = '60s'`, at least the service's request
 *   timeout. It ends a query that runs too long.
 * Neither ends a handler that keeps sending short queries and never
 * settles, nor a `COPY`.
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

  const { schema, specs, checked: knownDocuments } = prepared;
  await checkDatabase({
    sql,
    schemas,
    needsKeyTable: prepared.operations.some((op) => op.added.has(IDEMPOTENCY_KEY)),
    needsRunTable: prepared.operations.some((op) => op.kind === 'mutation'),
    shared: prepared.sharedEntities,
    edited: new Set(prepared.operations.flatMap(({ records }) => (records.edit ? [(records.actsOn ?? records.actsOnSeveral)!.entity] : []))),
  });

  // Described from a schema of its own, so nothing done to the one it shows changes the one that runs.
  const service = descriptionOf(prepareService(definition, []).service!);
  /** For each field of an object type that holds a record's ID, the record's entity. */
  const idFields = new Map<string, string>();
  for (const type of prepared.types) {
    if (type.refersTo?.kind === 'entity') idFields.set(`${type.name}.id`, type.refersTo.entity);
    for (const member of type.members) if (member.refersTo?.kind === 'entity') idFields.set(`${type.name}.${member.name}`, member.refersTo.entity);
  }
  const entityOfField = (type: string, field: string) => idFields.get(`${type}.${field}`);
  const operations: ReadonlyMap<string, RunnableOperation> = new Map(
    prepared.operations.map((op) => [op.name, { ...op, handler: handlers.get(op.name)!, reader: resultReader(schema, op.name, op.responseShape) }]),
  );

  const internal = (operation: string | null, error: unknown): ExecuteResult => {
    logSafely(logFailure, failureRecord(operation, error));
    return refusal('internal', INTERNAL_MESSAGE);
  };

  /** Runs a document's selections over a value already worked out. Gives undefined when the response is over the limit. None of the service's code runs here. */
  const select = ({ document }: CheckedDocument, rootValue: Record<string, unknown>, variableValues: Record<string, unknown>): GraphQLResponse | undefined => {
    if (isOverResponseLimit(schema, document, rootValue, variableValues)) return undefined;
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
    let versions: WantedVersions | undefined;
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
        const { [IDEMPOTENCY_KEY]: key, [VERSION_ARGUMENT]: version, ...rest } = decodeArguments(operation.field.args, getArgumentValues(operation.field, field, values));
        args = rest;
        if (typeof key === 'string') {
          const problem = keyProblem(key);
          if (problem) return refusal('badInput', problem);
          keyed = keyedCall(caller.tenantId, caller.userId, key, operation.name, operation.records.edit ? { ...args, [VERSION_ARGUMENT]: version } : args);
        }
        if (operation.records.edit) {
          const problem = versionsProblem(operation.records, args, version);
          if (problem) return refusal('badInput', problem);
          versions = wantedVersions(operation.records, args, version);
        }
      }
    } catch (error) {
      if (error instanceof BadInputError) return refusal('badInput', error.message);
      if (error instanceof GraphQLError) return refusal('badInput', [error]);
      if (error instanceof RangeError) return refusal('badInput', 'The variables are nested too deeply.');
      throw error;
    }
    if (!operation || !args) {
      const response = select(checked, {}, values);
      return response ? { outcome: 'ok', result: null, response } : refusal('badInput', TOO_LARGE_MESSAGE);
    }
    const respond = (result: JsonValue) => select(checked, { [operation.name]: withLinkObjects(operation.responseShape, result) }, values);
    // Read now: a handler may change its arguments.
    const given = operation.kind === 'mutation' ? givenRecords(schema, specs, ownArguments(operation), operation.records, args) : [];
    return { operation, caller, args, keyed, versions, given, respond };
  }

  async function run({ operation, caller: { userId, tenantId, roles }, args, keyed, versions, given, respond }: AdmittedCall): Promise<ExecuteResult> {
    const scope = { tenantId, userId, roles, readOnly: operation.kind === 'query', schemas };
    try {
      return await tenantTransaction(sql, scope, async (tx): Promise<ExecuteResult> => {
        const savepoint = newSavepoint();
        // Sent now and not waited for, which saves a round trip: Postgres runs a connection's statements in the
        // order they are sent. If it fails, so does the transaction, and `undoIfStillOpen` throws why.
        const saved = tx.unsafe(`SAVEPOINT ${savepoint}`);
        saved.catch(() => {});
        const earlier = keyed && (await claimKey(tx, keyed));
        if (earlier) {
          if (earlier.hash !== keyed.hash) {
            throw new RolledBack(refusal('badInput', `That ${IDEMPOTENCY_KEY} was already used for a different call: another operation or other arguments.`));
          }
          const result = operation.reader.fromMemory(JSON.parse(earlier.result));
          const response = respond(result);
          if (!response) throw new RolledBack(refusal('badInput', TOO_LARGE_MESSAGE));
          return { outcome: 'ok', result, response };
        }

        const compared = versions && (await checkVersions(tx, versions));
        if (compared === 'outdated') throw new RolledBack(refusal('outdated', OUTDATED_MESSAGES[operation.records.actsOn ? 'one' : 'several']));

        let value: unknown;
        try {
          value = await operation.handler({ args, tx, caller: { userId, tenantId, roles: [...roles] } });
        } catch (error) {
          if (!(error instanceof BadInputError)) throw error;
          const refused = refusal('badInput', String(error.message));
          await undoIfStillOpen(tx, savepoint, saved);
          throw new RolledBack(refused);
        }

        if (operation.nullIsNotFound && (value === null || value === undefined)) {
          const errors = [{ __typename: NOT_FOUND_TYPENAME, message: NOT_FOUND_MESSAGE }] as const;
          // A null is never too large to answer with.
          const nothing: ExecuteResult = { outcome: 'notFound', result: null, errors, response: respond(null)! };
          await undoIfStillOpen(tx, savepoint, saved);
          // This resolves, where the other refusals reject, so that tenantTransaction
          // makes its closing checks: a null after a failed query is a failure. What
          // it then commits holds none of the handler's writes: everything was undone
          // above, and the transaction is read-only from there.
          return nothing;
        }

        const result = operation.reader.fromHandler(value);
        const [first, ...rest] = declaredErrorsIn(operation.responseShape, result);
        if (first) {
          const errors: [DeclaredErrorValue, ...DeclaredErrorValue[]] = [first, ...rest];
          const outcome = first.__typename === NOT_FOUND_TYPENAME ? 'notFound' : 'declaredError';
          const response = respond(result);
          const refused: ExecuteResult = response ? { outcome, result, errors, response } : refusal('badInput', TOO_LARGE_MESSAGE);
          await undoIfStillOpen(tx, savepoint, saved);
          throw new RolledBack(refused);
        }
        if (compared === 'missing') throw new EditedRecordError('ERR_EDITED_RECORD_NOT_FOUND');
        const response = respond(result);
        if (!response) {
          // This resolves too, for the same reason: a result after a failed query is a failure, however large it is.
          await undoIfStillOpen(tx, savepoint, saved);
          return refusal('badInput', TOO_LARGE_MESSAGE);
        }
        if (operation.kind === 'mutation') {
          const records = withoutRepeats([...given, ...returnedRecords(operation.responseShape, result, entityOfField)]);
          try {
            await recordRun(tx, { tenantId, userId, roles, operation: operation.name, records });
            if (keyed) await rememberResult(tx, keyed, result);
          } catch (error) {
            // When the handler ended the transaction, that is what went wrong, and this throws it.
            await undoIfStillOpen(tx, savepoint, saved);
            throw error;
          }
        }
        return { outcome: 'ok', result, response };
      });
    } catch (error) {
      return error instanceof RolledBack ? error.result : internal(operation.name, error);
    }
  }

  return Object.freeze({
    service,
    countedRoles(caller: Caller): readonly string[] {
      try {
        return [...checkCaller({ caller }, prepared).roles];
      } catch {
        return [];
      }
    },
    execute(request: ExecuteRequest): Promise<ExecuteResult> {
      let name: string | null = null;
      try {
        const caller = checkCaller(request, prepared);
        const call = admit(request, caller, (operation) => (name = operation));
        return 'outcome' in call ? Promise.resolve(call) : run(call);
      } catch (error) {
        return Promise.resolve(internal(name, error));
      }
    },
  });
}
