import {
  GraphQLError,
  execute as graphqlExecute,
  isObjectType,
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
import { IDEMPOTENCY_KEY, checkKey, keyTableProblem, runOncePerKey } from './idempotency.ts';
import { decodeId } from './ids.ts';
import { MASKED_MESSAGE, ServiceDefinitionError, badInput, internalError, isBadInputRefusal, notAllowed, outcomeError } from './errors.ts';
import { linkProblem } from './link-selections.ts';
import { consoleLogger, errorDetails, type Logger } from './logging.ts';
import { oneOperationProblem } from './one-operation.ts';
import { OUTCOME_CODES } from './outcomes.ts';
import { isEntityType } from './link-positions.ts';
import { generateResponseDocument } from './response-documents.ts';
import { applyFrameworkScalars } from './scalars.ts';
import { buildServiceSchema, declaredRoles, readOperations, type Effect, type Operation, type OperationKind } from './schema.ts';
import { decodeArguments, prepareOutput } from './values.ts';

/** What a handler gets. Its SQL never names the tenant: the transaction is already confined to it. */
export interface HandlerContext<Args = Record<string, unknown>> {
  /**
   * The operation's arguments: every ID as a UUID, a `Date` as
   * 'YYYY-MM-DD', a `DateTime` as an RFC 3339 string in UTC, a `Decimal` as
   * a plain decimal string.
   */
  args: Args;
  /** The tenant-scoped transaction. Read-only for a query. */
  tx: TransactionSql;
  /** Who called, with the user as a UUID and only the roles the schema declares. */
  caller: { userId: string; roles: readonly string[] };
  operation: { name: string; kind: OperationKind };
}

/**
 * One operation's code. It returns the operation's result with UUIDs for IDs,
 * and each link to another entity as that entity's ID or as an object carrying
 * its `id` (whatever else the object holds is dropped).
 * For a payload, putting any declared error in `errors` rolls back the
 * operation's writes and returns the payload as it is. Throwing anything is an
 * unexpected failure: rolled back, logged and masked.
 */
export type Handler<Args = any> = (context: HandlerContext<Args>) => unknown;

/** A declared error for a payload's `errors` list: `declaredError('NotFound', { message: '…' })`. */
export function declaredError<F extends { message: string }>(typename: string, fields: F): F & { __typename: string } {
  return { __typename: typename, ...fields };
}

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
  /** Document text, or a document already parsed. Either way it is validated against the runner's schema. */
  document: string | DocumentNode;
  variables?: Readonly<Record<string, unknown>> | null;
  operationName?: string | null;
  caller: Caller;
}

/** One operation, as plain data for the surfaces. */
export interface OperationInfo {
  readonly name: string;
  readonly kind: OperationKind;
  readonly description: string | null;
  /** The roles `@allow` lets call it. */
  readonly allow: readonly string[];
  /** `@effect(kind:)`; null for a query. */
  readonly effect: Effect | null;
  /** `@effect(idempotent:)`; false for a query. */
  readonly idempotent: boolean;
  /** The generated GraphQL document every surface but GraphQL runs. Its variables are the operation's arguments. */
  readonly responseDocument: string;
  /**
   * Whether a null result means nothing in the tenant has the ID asked for:
   * true when the result is a nullable entity. Any other null result (a
   * nullable list, scalar, enum or value type) is an ordinary success.
   */
  readonly nullIsNotFound: boolean;
}

export interface CommandRunner {
  /** The schema with every operation's resolver attached. */
  readonly schema: GraphQLSchema;
  readonly operations: readonly OperationInfo[];
  /** The GraphQL context value carrying a caller, for servers that call graphql-js themselves. */
  contextFor(caller: Caller): Record<string, unknown>;
  /**
   * The one in-process entry point: runs a document for a caller and returns
   * a result with internals masked. A document that doesn't parse or validate,
   * doesn't run exactly one operation, or selects more of a linked entity
   * than its ID, is refused as bad input before anything runs.
   */
  execute(request: ExecuteRequest): Promise<ExecutionResult>;
  /**
   * Why `execute` would refuse `document` whoever sent it, one line each: it
   * doesn't parse, doesn't validate against `schema`, doesn't run exactly
   * one operation, or selects more of a linked entity than its ID. Empty when
   * it would run. For a surface to check each
   * document registered with it at startup, and refuse to start on any problem.
   */
  documentProblems(document: string | DocumentNode): string[];
}

/**
 * The most tokens a document sent as text may hold; past it, parsing stops
 * and the document is bad input. A document here runs one operation, and the
 * largest a service is likely to register is a few hundred tokens, so this is
 * far above any real one; it keeps the work a caller's text can ask for small
 * next to what the body limit alone would let through.
 */
export const MAX_DOCUMENT_TOKENS = 10_000;

/**
 * What a caller is told when a document nests so deeply that reading it runs
 * out of stack. The token limit doesn't rule that out (some 2,500 levels of
 * nesting fit in it), and no fixed limit can: how deep is too deep depends on
 * the stack left.
 */
export const DOCUMENT_TOO_DEEP = 'The document is nested too deeply.';

class DeclaredErrorRollback extends Error {
  readonly payload: unknown;
  constructor(payload: unknown) {
    super('declared error');
    this.payload = payload;
  }
}

const KNOWN_GRAPHQL_CODES = new Set<unknown>(Object.values(OUTCOME_CODES).map((row) => row.graphql));

interface PreparedService {
  schema?: GraphQLSchema;
  operations: Operation[];
  roles: Set<string>;
  responseDocuments: Map<string, string>;
  problems: string[];
}

/**
 * Everything the runner reads from the type definitions alone: the schema
 * with the framework's scalars and idempotency keys, each operation, the
 * declared roles and each generated response document, with every problem
 * that stops the schema being served.
 */
function prepareService(typeDefs: readonly string[]): PreparedService {
  const built = buildServiceSchema(typeDefs);
  const problems = [...built.problems];
  const schema = built.schema;
  if (!schema) return { operations: [], roles: new Set(), responseDocuments: new Map(), problems };
  problems.push(...applyFrameworkScalars(schema));

  const { operations, problems: operationProblems } = readOperations(schema);
  problems.push(...operationProblems);

  const names = new Map<string, Operation>();
  for (const op of operations) {
    const clash = names.get(op.name);
    if (clash) problems.push(`${op.name} is both a ${clash.kind} and a ${op.kind}, so one handler can't serve both`);
    names.set(op.name, op);
  }
  const roles = declaredRoles(schema);
  if (roles.size === 0) problems.push('the schema declares no roles: add an enum Role');
  for (const op of operations) {
    const unknown = op.allow.filter((r) => !roles.has(r));
    if (unknown.length) problems.push(`${op.name} allows roles the schema doesn't declare: ${unknown.join(', ')}`);
  }

  const responseDocuments = new Map<string, string>();
  for (const op of operations) {
    const generated = generateResponseDocument(schema, op);
    problems.push(...generated.problems);
    if (generated.document) responseDocuments.set(op.name, generated.document);
  }
  return { schema, operations, roles, responseDocuments, problems };
}

function operationInfo(schema: GraphQLSchema, operations: readonly Operation[], responseDocuments: ReadonlyMap<string, string>): readonly OperationInfo[] {
  return Object.freeze(
    operations.map((op) =>
      Object.freeze({
        name: op.name,
        kind: op.kind,
        description: op.description,
        allow: Object.freeze([...op.allow]),
        effect: op.effect,
        idempotent: op.idempotent,
        responseDocument: responseDocuments.get(op.name)!,
        nullIsNotFound: isObjectType(op.field.type) && isEntityType(schema, op.field.type),
      }),
    ),
  );
}

/** The schema and operations a runner would serve from `typeDefs`. */
export interface ServiceDescription {
  /** The schema as served: the framework's scalars applied, `idempotencyKey` added. No resolvers are attached. */
  readonly schema: GraphQLSchema;
  readonly operations: readonly OperationInfo[];
}

/**
 * What `createCommandRunner` would serve from `typeDefs`, with no database
 * and no handlers: for build tools such as a contract generator. Throws a
 * `ServiceDefinitionError` naming every problem the runner would refuse to
 * start on that comes from the schema alone.
 */
export function describeService(typeDefs: readonly string[]): ServiceDescription {
  const { schema, operations, responseDocuments, problems } = prepareService(typeDefs);
  if (!schema || problems.length) throw new ServiceDefinitionError(problems);
  return { schema, operations: operationInfo(schema, operations, responseDocuments) };
}

/**
 * Builds the schema, matches handlers to operations one to one, generates
 * each operation's response document, and checks that the database login
 * can't see past the tenant wall. Rejects with a `ServiceDefinitionError`
 * naming every problem, or a `TenantWallError` naming every gap, so a service
 * that can't be served never starts.
 */
export async function createCommandRunner(options: CommandRunnerOptions): Promise<CommandRunner> {
  const { handlers, sql, serviceName } = options;
  const logger = options.logger ?? consoleLogger;
  const problems: string[] = [];

  if (typeof serviceName !== 'string' || !/^[^\s:]+$/.test(serviceName)) {
    problems.push('serviceName must be a non-empty name with no spaces or colons');
  }
  const prepared = prepareService(options.typeDefs);
  problems.push(...prepared.problems);
  const { schema, operations, roles, responseDocuments } = prepared;
  if (!schema) throw new ServiceDefinitionError(problems);

  const given: Readonly<Record<string, unknown>> = handlers && typeof handlers === 'object' ? handlers : {};
  const names = new Set(operations.map((op) => op.name));
  const missing = operations.filter((op) => !Object.hasOwn(given, op.name)).map((op) => op.name);
  const extra = Object.keys(given).filter((name) => !names.has(name));
  if (missing.length) problems.push(`operations with no handler: ${missing.join(', ')}`);
  if (extra.length) problems.push(`handlers with no operation in the schema: ${extra.join(', ')}`);
  for (const [name, handler] of Object.entries(given)) {
    if (names.has(name) && typeof handler !== 'function') problems.push(`the handler for ${name} is not a function`);
  }
  if (problems.length) throw new ServiceDefinitionError(problems);

  await assertTenantWall(sql, options.wallCheck);
  if (operations.some((op) => op.kind === 'mutation' && !op.idempotent)) {
    const keyTable = await keyTableProblem(sql);
    if (keyTable) throw new ServiceDefinitionError([keyTable]);
  }

  const scopes: Record<OperationKind, string> = { query: `${serviceName}:read`, mutation: `${serviceName}:write` };

  for (const op of operations) {
    const handler = given[op.name] as Handler;
    const root = op.kind === 'query' ? schema.getQueryType() : schema.getMutationType();
    const resolve: GraphQLFieldResolver<unknown, Record<string, unknown>> = async (_source, rawArgs, context, info) => {
      // Startup refuses every schema that could reach a root field any other
      // way; this holds even if a schema slipped past that.
      if (info?.operation?.operation !== op.kind || info.parentType !== root || info.path?.prev !== undefined) {
        logger.error(`${op.name} was resolved outside its root`, {
          operation: op.name,
          documentOperation: info?.operation?.operation,
          parentType: info?.parentType?.name,
        });
        throw internalError();
      }
      const caller = context?.[CALLER_KEY] as Caller | undefined;
      const problem = callerProblem(caller);
      if (problem || !caller) {
        logger.error(`${op.name} was called without a usable caller: ${problem}`, { operation: op.name });
        throw internalError();
      }
      if (!caller.scopes.includes(scopes[op.kind])) throw notAllowed(op.name);
      // Any entry that isn't a declared role name (undeclared, malformed, not even a string) is dropped, never an error.
      const callerRoles = [...new Set(caller.roles.filter((r): r is string => typeof r === 'string' && roles.has(r)))];
      if (!callerRoles.some((r) => op.allow.includes(r))) throw notAllowed(op.name);

      // The handler never sees the key.
      const { [IDEMPOTENCY_KEY]: key, ...args } = decodeArguments(op.field.args, rawArgs);
      if (key != null) checkKey(key);
      const tenantId = decodeId(caller.tenantId)!;
      const userId = decodeId(caller.userId)!;
      try {
        const scope = { tenantId, userId, roles: callerRoles, readOnly: op.kind === 'query' };
        return await tenantTransaction(sql, scope, async (tx) => {
          const run = async () => {
            let result = await handler({ args, tx, caller: { userId, roles: callerRoles }, operation: { name: op.name, kind: op.kind } });
            if (op.declaresErrors && result !== null && typeof result === 'object' && !Object.hasOwn(result, 'errors')) {
              result = { ...result, errors: [] };
            }
            const output = prepareOutput(schema, op.field.type, result, op.name);
            if (op.declaresErrors && ((output as { errors?: unknown[] }).errors?.length ?? 0) > 0) {
              throw new DeclaredErrorRollback(output);
            }
            return output;
          };
          return typeof key === 'string' ? runOncePerKey(tx, { tenantId, userId, key, operation: op.name, args }, run) : run();
        });
      } catch (error) {
        if (error instanceof DeclaredErrorRollback) return error.payload;
        // The handler refused its arguments; its writes were rolled back with the transaction.
        if (isBadInputRefusal(error)) throw error;
        logger.error(`${op.name} failed`, { operation: op.name, kind: op.kind, error: errorDetails(error) });
        throw internalError();
      }
    };
    op.field.resolve = resolve as GraphQLFieldResolver<unknown, unknown>;
  }

  function contextFor(caller: Caller): Record<string, unknown> {
    return { [CALLER_KEY]: caller };
  }

  /**
   * Gives every error one of the table's codes. Errors raised before execution
   * (parse, validation, variables) and graphql-js's own errors during it
   * (argument values) are bad input; anything that isn't a GraphQLError, or
   * carries a code outside the table, is masked and logged.
   */
  function finish(result: ExecutionResult): ExecutionResult {
    if (!result.errors?.length) return result;
    const errors = result.errors.map((error) => {
      const original = error.originalError;
      const code = error.extensions?.['code'];
      const foreign = (original && !(original instanceof GraphQLError)) || (code !== undefined && !KNOWN_GRAPHQL_CODES.has(code));
      if (foreign) {
        logger.error('Unexpected failure while executing', { error: errorDetails(original ?? error), path: error.path });
        return outcomeError('internal', MASKED_MESSAGE, { path: error.path });
      }
      if (code === undefined) {
        return outcomeError('badInput', error.message, { nodes: error.nodes, path: error.path });
      }
      return error;
    });
    return { ...result, errors };
  }

  /**
   * Why a parsed document is refused whoever sent it: it doesn't validate,
   * doesn't run exactly one operation, reads past a link, or nests too deeply
   * to be read. Empty when it may run. Throws what graphql-js throws for
   * something that isn't a document.
   */
  function refusals(document: DocumentNode): readonly GraphQLError[] {
    try {
      const invalid = validate(schema!, document);
      if (invalid.length) return invalid;
      const problem = oneOperationProblem(document) ?? linkProblem(schema!, document);
      return problem ? [badInput(problem)] : [];
    } catch (error) {
      if (error instanceof RangeError) return [badInput(DOCUMENT_TOO_DEEP)];
      throw error;
    }
  }

  function documentProblems(document: string | DocumentNode): string[] {
    let parsed: DocumentNode;
    try {
      parsed = typeof document === 'string' ? parse(document, { maxTokens: MAX_DOCUMENT_TOKENS }) : document;
    } catch (error) {
      return [`it doesn't parse: ${error instanceof RangeError ? DOCUMENT_TOO_DEEP : error instanceof Error ? error.message : String(error)}`];
    }
    try {
      return refusals(parsed).map((e) => e.message);
    } catch {
      return ['it is not a GraphQL document'];
    }
  }

  async function execute(request: ExecuteRequest): Promise<ExecutionResult> {
    let document: DocumentNode;
    try {
      document = typeof request.document === 'string' ? parse(request.document, { maxTokens: MAX_DOCUMENT_TOKENS }) : request.document;
    } catch (error) {
      const message = error instanceof GraphQLError ? error.message : error instanceof RangeError ? DOCUMENT_TOO_DEEP : 'The document could not be parsed.';
      return { errors: [badInput(message)] };
    }
    try {
      // Before anything runs: no handler is called and no transaction opens.
      const refused = refusals(document);
      if (refused.length) return finish({ errors: refused });
      const result = await graphqlExecute({
        schema: schema!,
        document,
        variableValues: request.variables ?? undefined,
        operationName: request.operationName ?? undefined,
        contextValue: contextFor(request.caller),
      });
      return finish(result);
    } catch (error) {
      // graphql-js throws, rather than reporting, only when it's called wrongly, such as with something that isn't a document.
      logger.error('execute was called with arguments graphql-js refused', { error: errorDetails(error) });
      return { errors: [internalError()] };
    }
  }

  return {
    schema,
    operations: operationInfo(schema, operations, responseDocuments),
    contextFor,
    execute,
    documentProblems,
  };
}
