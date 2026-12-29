// Whether a service may start on the database its pool reaches: the tenant
// wall has no gap, and the tables the runner itself uses are there and open to
// the login as far as it needs, and no further.
import { TenantWallError, assertTenantWall, type SharedTable } from 'pg-tenant-guard';
import type { Sql } from 'postgres';
import { canLockVersions, findTable } from './catalog.ts';
import { StartupCheckError } from './errors.ts';
import { errorCode } from './failure-record.ts';
import { keyTableProblem } from './idempotency.ts';
import { snakeCase } from './names.ts';
import { runTableProblem } from './operation-runs.ts';
import type { SharedEntityDescription, StartupCheckFailure } from './types.ts';

/** How long the whole check may take. */
const TIME_LIMIT_MS = 30_000;

export interface StartupCheck {
  readonly sql: Sql;
  readonly schemas: readonly string[];
  /** Whether some mutation takes an idempotency key. */
  readonly needsKeyTable: boolean;
  /** Whether there is a mutation, whose runs are recorded. */
  readonly needsRunTable: boolean;
  /** The entities every tenant shares, with who may write each. */
  readonly shared: readonly SharedEntityDescription[];
  /** The entities some operation edits, by key. */
  readonly edited: ReadonlySet<string>;
  readonly timeLimitMs?: number;
}

/**
 * An error from the driver as a `StartupCheckError`. Only its code is kept:
 * its message and properties can hold the database's address or password.
 */
function poolFailed(error: unknown): Error {
  if (error instanceof StartupCheckError || error instanceof TenantWallError) return error;
  const code = errorCode(error);
  return new StartupCheckError('pool_failed', `The service's pool, sql, failed during the startup check${code ? ` (${code})` : ''}.`);
}

/** The table of each shared entity, and of their history when there is one, as pg-tenant-guard takes it. */
async function sharedTables({ sql, schemas, shared }: StartupCheck): Promise<SharedTable[]> {
  const tables: SharedTable[] = [];
  for (const { table: name, add, change, remove } of shared) {
    // One that isn't there is a gap for pg-tenant-guard to report, under the first schema it could have been in.
    const schema = (await findTable(sql, schemas, name))?.schema ?? schemas[0]!;
    tables.push({ schema, name, insert: add, update: change, delete: remove });
  }
  if (!tables.some((t) => t.schema === SHARED_HISTORY.schema && t.name === SHARED_HISTORY.name) && (await keepsSharedHistory(sql))) {
    tables.push(SHARED_HISTORY);
  }
  return tables;
}

/** Where pg-record-history keeps what shared records held. Its triggers add the rows, with the rights of the service's login. */
const SHARED_HISTORY: SharedTable = { schema: 'record_history', name: 'shared_record_version', insert: 'triggers', update: [], delete: [] };

/** Whether the database has `SHARED_HISTORY`, found by name so that it works also when the login has no rights on the schema. */
async function keepsSharedHistory(sql: Sql): Promise<boolean> {
  const found = await sql`
    select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = ${SHARED_HISTORY.schema!}::text and c.relname = ${SHARED_HISTORY.name}::text and c.relkind in ('r', 'p', 'f', 'v', 'm')`;
  return found.length > 0;
}

/** Why an edit of `entity` couldn't be checked against its record's version, or undefined when it can. */
async function versionProblem({ sql, schemas }: StartupCheck, entity: string): Promise<string | undefined> {
  const name = snakeCase(entity);
  const table = await findTable(sql, schemas, name);
  if (!table?.ordinary) return `the login can use no table ${name} in ${schemas.join(', ')}`;
  if (!(await canLockVersions(sql, table))) return `the table ${name} has no id uuid and version integer that the login can read, in rows it can lock`;
  return undefined;
}

/** Runs the check. Rejects with a `StartupCheckError` or pg-tenant-guard's `TenantWallError`. */
export async function checkDatabase(check: StartupCheck): Promise<void> {
  const limit = check.timeLimitMs ?? TIME_LIMIT_MS;
  const { sql, schemas } = check;
  let expired = false;
  /** Runs one part of the check, unless the time ran out during the one before. */
  const part = async <T>(run: () => Promise<T>): Promise<T> => {
    if (expired) throw new Error('The startup check ran out of time.');
    return run().catch((error: unknown) => {
      throw poolFailed(error);
    });
  };
  const refuseIf = (reason: StartupCheckFailure, why: string, problem: string | undefined) => {
    if (problem) throw new StartupCheckError(reason, `${why}, but ${problem}.`);
  };
  const work = async () => {
    const tables = await part(() => sharedTables(check));
    await part(() => assertTenantWall(sql, { sharedTables: tables }));
    if (check.needsKeyTable) refuseIf('key_table_unusable', 'Mutations take idempotency keys', await part(() => keyTableProblem(sql, schemas)));
    if (check.needsRunTable) refuseIf('run_table_unusable', 'Who runs each mutation is recorded', await part(() => runTableProblem(sql, schemas)));
    for (const entity of check.edited) refuseIf('version_unreadable', `An operation edits entities.${entity}`, await part(() => versionProblem(check, entity)));
  };
  let timer: NodeJS.Timeout | undefined;
  const outOfTime = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new StartupCheckError('timed_out', `The startup check didn't finish within ${limit / 1000} seconds.`));
    }, limit);
  });
  try {
    await Promise.race([work(), outOfTime]);
  } finally {
    clearTimeout(timer);
  }
}
