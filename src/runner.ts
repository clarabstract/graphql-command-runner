import {
  GraphQLError,
  execute as graphqlExecute,
  parse,
  validate,
  type DocumentNode,
  type ExecutionResult,
  type GraphQLFieldResolver,
  type GraphQLSchema,
} from 'graphql';
import type { Sql, TransactionSql } from 'postgres';
import { assertTenantWall, tenantTransaction, type WallCheckOptions } from 'pg-tenant-guard';
import { CALLER_KEY, callerProblem, type Caller } from './caller.ts';
import { decodeId } from './ids.ts';
import {
  ERROR_CODES,
  ServiceDefinitionError,
  badInput,
  internalError,
  notBuiltError,
  permissionDenied,
} from './errors.ts';
import { buildServiceSchema, declaredRoles, readOperations, type Operation, type OperationKind } from './schema.ts';
import { decodeArguments, prepareOutput } from './values.ts';

/** What a handler gets. Its SQL never names the tenant: the transaction is already confined to it. */
export interface HandlerContext<Args = Record<string, unknown>> {
  /** The operation's arguments, with every ID as a UUID. */
  args: Args;
  /** The tenant-scoped transaction. Read-only for a query. */
  tx: TransactionSql;
  /** Who called, with the user as a UUID and only the roles the schema declares. */
  caller: { userId: string; roles: readonly string[] };
  operation: { name: string; kind: OperationKind };
}

/**
 * One operation's code. It returns the operation's result with UUIDs for IDs.
 * For a payload, putting any declared error in `errors` rolls back the
 * operation's writes and returns the payload as it is. Throwing anything is an
 * unexpected failure: rolled back, logged and masked.
 */
export type Handler<Args = any> = (context: HandlerContext<Args>) => unknown;

const NOT_BUILT = Symbol('notBuilt');

/**
 * A stand-in handler for an operation that exists in the schema but isn't
 * built yet. It counts for the one-to-one match, and a call to it is refused
 * with `NOT_IMPLEMENTED` after the role and scope checks, before any transaction.
 */
export function notBuilt(): Handler {
  const handler: Handler = () => {
    throw new Error('not built');
  };
  (handler as unknown as Record<symbol, boolean>)[NOT_BUILT] = true;
  return handler;
}

function isNotBuilt(handler: Handler): boolean {
  return (handler as unknown as Record<symbol, boolean>)[NOT_BUILT] === true;
}

/** A declared error for a payload's `errors` list: `declaredError('NotFound', { message: '…' })`. */
export function declaredError<F extends { message: string }>(typename: string, fields: F): F & { __typename: string } {
  return { __typename: typename, ...fields };
}

export interface Logger {
  error(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
}

const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? ''),
  warn: (message, details) => console.warn(message, details ?? ''),
};

export interface CommandRunnerOptions {
  /** SDL sources: the service's schema and the framework's declarations. See `loadTypeDefs`. */
  typeDefs: readonly string[];
  /** One handler per query and mutation, keyed by the operation's name. */
  handlers: Readonly<Record<string, Handler>>;
  /** A postgres.js pool logged in as the service's own login, which owns no tables. */
  sql: Sql;
  /** The service's name, which its scopes start with: `<name>:read` and `<name>:write`. */
  serviceName: string;
  logger?: Logger;
  /** Which schemas the startup wall check covers. Every non-system schema by default. */
  wallCheck?: WallCheckOptions;
}

export interface ExecuteRequest {
  document: string | DocumentNode;
  variables?: Readonly<Record<string, unknown>> | null;
  operationName?: string | null;
  caller: Caller;
}

export interface CommandRunner {
  /** The schema with every operation's resolver attached. GraphQL servers serve this one. */
  readonly schema: GraphQLSchema;
  readonly operations: readonly Pick<Operation, 'name' | 'kind' | 'allow'>[];
  /** The GraphQL context value carrying a caller, for servers that call graphql-js themselves. */
  contextFor(caller: Caller): Record<string, unknown>;
  /** The one in-process entry point: runs a document for a caller and returns a result with internals masked. */
  execute(request: ExecuteRequest): Promise<ExecutionResult>;
}

class DeclaredErrorRollback extends Error {
  readonly payload: unknown;
  constructor(payload: unknown) {
    super('declared error');
    this.payload = payload;
  }
}

function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error };
  const out: Record<string, unknown> = { name: error.name, message: error.message, stack: error.stack };
  for (const key of ['code', 'detail', 'hint', 'constraint_name', 'table_name', 'column_name', 'schema_name', 'where', 'query']) {
    const v = (error as unknown as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/**
 * Builds the schema, matches handlers to operations one to one, and checks
 * that the database login can't see past the tenant wall. Rejects with a
 * `ServiceDefinitionError` naming every mismatch, or a `TenantWallError`
 * naming every gap, so a service that can't be served never starts.
 */
export async function createCommandRunner(options: CommandRunnerOptions): Promise<CommandRunner> {
  const { handlers, sql, serviceName } = options;
  const logger = options.logger ?? consoleLogger;
  const problems: string[] = [];

  if (typeof serviceName !== 'string' || !/^[^\s:]+$/.test(serviceName)) {
    problems.push('serviceName must be a non-empty name with no spaces or colons');
  }
  const built = buildServiceSchema(options.typeDefs);
  problems.push(...built.problems);
  const schema = built.schema;
  if (!schema) throw new ServiceDefinitionError(problems);

  const { operations, problems: operationProblems } = readOperations(schema);
  problems.push(...operationProblems);

  const names = new Map<string, Operation>();
  for (const op of operations) {
    const clash = names.get(op.name);
    if (clash) problems.push(`${op.name} is both a ${clash.kind} and a ${op.kind}, so one handler can't serve both`);
    names.set(op.name, op);
  }
  const given = handlers && typeof handlers === 'object' ? handlers : {};
  const missing = operations.filter((op) => !Object.hasOwn(given, op.name)).map((op) => op.name);
  const extra = Object.keys(given).filter((name) => !names.has(name));
  if (missing.length) problems.push(`operations with no handler: ${missing.join(', ')}`);
  if (extra.length) problems.push(`handlers with no operation in the schema: ${extra.join(', ')}`);
  for (const [name, handler] of Object.entries(given)) {
    if (names.has(name) && typeof handler !== 'function') problems.push(`the handler for ${name} is not a function`);
  }
  const roles = declaredRoles(schema);
  for (const op of operations) {
    const unknown = op.allow.filter((r) => !roles.has(r));
    if (unknown.length) problems.push(`${op.name} allows roles the schema doesn't declare: ${unknown.join(', ')}`);
  }
  if (problems.length) throw new ServiceDefinitionError(problems);

  await assertTenantWall(sql, options.wallCheck);

  const stubs = operations.filter((op) => isNotBuilt(given[op.name]!)).map((op) => op.name);
  if (stubs.length) logger.warn(`Serving operations that aren't built yet: ${stubs.join(', ')}`, { operations: stubs });

  const scopes: Record<OperationKind, string> = { query: `${serviceName}:read`, mutation: `${serviceName}:write` };

  for (const op of operations) {
    const handler = given[op.name]!;
    const resolve: GraphQLFieldResolver<unknown, Record<string, unknown>> = async (_source, rawArgs, context) => {
      const caller = context?.[CALLER_KEY] as Caller | undefined;
      const problem = callerProblem(caller);
      if (problem || !caller) {
        logger.error(`${op.name} was called without a usable caller: ${problem}`, { operation: op.name });
        throw internalError();
      }
      if (!caller.scopes.includes(scopes[op.kind])) throw permissionDenied(op.name);
      const callerRoles = [...new Set(caller.roles.filter((r) => roles.has(r)))];
      if (!callerRoles.some((r) => op.allow.includes(r))) throw permissionDenied(op.name);
      if (isNotBuilt(handler)) throw notBuiltError(op.name);

      const args = decodeArguments(op.field.args, rawArgs);
      const tenantId = decodeId(caller.tenantId)!;
      const userId = decodeId(caller.userId)!;
      try {
        return await tenantTransaction(sql, { tenantId, userId, roles: callerRoles, readOnly: op.kind === 'query' }, async (tx) => {
          let result = await handler({ args, tx, caller: { userId, roles: callerRoles }, operation: { name: op.name, kind: op.kind } });
          if (op.declaresErrors && result !== null && typeof result === 'object' && !Object.hasOwn(result, 'errors')) {
            result = { ...result, errors: [] };
          }
          const output = prepareOutput(schema, op.field.type, result, op.name);
          if (op.declaresErrors && ((output as { errors?: unknown[] }).errors?.length ?? 0) > 0) {
            throw new DeclaredErrorRollback(output);
          }
          return output;
        });
      } catch (error) {
        if (error instanceof DeclaredErrorRollback) return error.payload;
        logger.error(`${op.name} failed`, { operation: op.name, kind: op.kind, error: errorDetails(error) });
        throw internalError();
      }
    };
    op.field.resolve = resolve as GraphQLFieldResolver<unknown, unknown>;
  }

  function contextFor(caller: Caller): Record<string, unknown> {
    return { [CALLER_KEY]: caller };
  }

  function codeOf(error: GraphQLError): unknown {
    return error.extensions?.['code'];
  }

  /** Request errors (parse, validation, variables) are bad input; anything not raised as a GraphQLError is masked. */
  function finish(result: ExecutionResult): ExecutionResult {
    if (!result.errors?.length) return result;
    const requestError = !('data' in result);
    const errors = result.errors.map((error) => {
      const original = error.originalError;
      if (original && !(original instanceof GraphQLError)) {
        logger.error('Unexpected failure while executing', { error: errorDetails(original), path: error.path });
        return new GraphQLError(internalError().message, { path: error.path, extensions: { code: ERROR_CODES.internal } });
      }
      if (requestError && codeOf(error) === undefined) {
        return new GraphQLError(error.message, { nodes: error.nodes, extensions: { ...error.extensions, code: ERROR_CODES.badInput } });
      }
      return error;
    });
    return { ...result, errors };
  }

  async function execute(request: ExecuteRequest): Promise<ExecutionResult> {
    let document: DocumentNode;
    try {
      document = typeof request.document === 'string' ? parse(request.document) : request.document;
    } catch (error) {
      return { errors: [badInput(error instanceof GraphQLError ? error.message : 'The document could not be parsed.')] };
    }
    const invalid = validate(schema!, document);
    if (invalid.length) return finish({ errors: invalid });
    const result = await graphqlExecute({
      schema: schema!,
      document,
      variableValues: request.variables ?? undefined,
      operationName: request.operationName ?? undefined,
      contextValue: contextFor(request.caller),
    });
    return finish(result);
  }

  return {
    schema,
    operations: operations.map(({ name, kind, allow }) => ({ name, kind, allow })),
    contextFor,
    execute,
  };
}
