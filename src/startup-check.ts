// Whether a service may start on the database its pool reaches: the tenant
// wall has no gap, the pool reaches the database that was checked, and the
// table the idempotency keys need is there.
import { randomBytes } from 'node:crypto';
import { TenantWallError, assertTenantWall } from 'pg-tenant-guard';
import postgres, { type Sql } from 'postgres';
import { StartupCheckError } from './errors.ts';
import { errorCode } from './failure-record.ts';
import { keyTableProblem } from './idempotency.ts';

/** How long the whole check may take. */
const TIME_LIMIT_MS = 30_000;

export interface StartupCheck {
  readonly sql: Sql;
  /** The URL of the connection to check on, or undefined to check on `sql`. */
  readonly connectionUrl: string | undefined;
  readonly schemas: readonly string[];
  /** Whether some mutation takes an idempotency key. */
  readonly needsKeyTable: boolean;
  readonly timeLimitMs?: number;
}

/**
 * The URL `options.wallCheck` names, or undefined when there is no such
 * property. Anything the property holds but a usable name is refused: a
 * missing environment variable must not quietly move the check to the pool.
 */
export function namedConnection(options: object): string | undefined {
  if (!('wallCheck' in options)) return undefined;
  const given = options.wallCheck;
  const url: unknown = given !== null && typeof given === 'object' ? (given as { connectionUrl?: unknown }).connectionUrl : undefined;
  if (typeof url === 'string' && url.trim() !== '') return url;
  throw new StartupCheckError('connection_not_named', 'wallCheck was given, but its connectionUrl names no connection. Is an environment variable missing?');
}

/**
 * An error from the driver as a `StartupCheckError`. Only its code is kept:
 * its message and properties can hold the connection's URL or password.
 */
function failed(reason: 'connection_failed' | 'pool_failed', error: unknown): Error {
  if (error instanceof StartupCheckError || error instanceof TenantWallError) return error;
  const code = errorCode(error);
  const what = reason === 'connection_failed' ? 'The connection wallCheck names failed' : "The service's pool, sql, failed";
  return new StartupCheckError(reason, `${what} during the startup check${code ? ` (${code})` : ''}.`);
}

/** Runs the check. Rejects with a `StartupCheckError` or pg-tenant-guard's `TenantWallError`. */
export async function checkDatabase(check: StartupCheck): Promise<void> {
  const limit = check.timeLimitMs ?? TIME_LIMIT_MS;
  const named = check.connectionUrl === undefined ? undefined : openConnection(check.connectionUrl);
  let expired = false;
  /** Stops work still going when the time ran out from starting anything more. */
  const goOn = () => {
    if (expired) throw new Error('The startup check ran out of time.');
  };
  const work = async () => {
    const reason = named ? 'connection_failed' : 'pool_failed';
    try {
      await assertTenantWall(named ? named.sql : check.sql);
    } catch (error) {
      throw failed(reason, error);
    }
    goOn();
    if (named) await proveSameDatabase(named, check.sql);
    goOn();
    if (!check.needsKeyTable) return;
    let problem: string | undefined;
    try {
      problem = await keyTableProblem(check.sql, check.schemas);
    } catch (error) {
      throw failed('pool_failed', error);
    }
    if (problem) throw new StartupCheckError('key_table_unusable', `Mutations take idempotency keys, but ${problem}.`);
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
    await named?.close();
  }
}

interface NamedConnection {
  readonly sql: Sql;
  /** Whether the one connection has closed since it was opened. postgres.js would quietly open another. */
  readonly broken: () => boolean;
  readonly close: () => Promise<void>;
}

function openConnection(url: string): NamedConnection {
  let closed = false;
  try {
    // postgres.js takes other text too, and would fill in a host of its own.
    if (!/^postgres(?:ql)?:\/\//i.test(url)) throw new Error('not a postgres URL');
    const sql = postgres(url, {
      max: 1,
      // It is opened once, so nothing may close it while it waits.
      idle_timeout: 0,
      max_lifetime: 0,
      onnotice: () => {},
      onclose: () => {
        closed = true;
      },
    });
    return { sql, broken: () => closed, close: () => sql.end({ timeout: 0 }).catch(() => {}) };
  } catch {
    // What postgres.js or the URL parser throws can quote the URL.
    throw new StartupCheckError('connection_failed', 'The connectionUrl of wallCheck is not a valid postgres:// URL.');
  }
}

/**
 * Proves that `pool` reaches the live database the named connection is on:
 * that connection holds an advisory lock on a key nobody else knows, and the
 * pool must find it taken. No replica, branch or other database shares it.
 */
async function proveSameDatabase(named: NamedConnection, pool: Sql): Promise<void> {
  const key = randomBytes(8).readBigInt64BE().toString();
  const stillOpen = () => {
    if (named.broken()) throw new StartupCheckError('connection_failed', 'The connection wallCheck names broke during the startup check.');
  };
  const askPool = async () => {
    try {
      return await pool.begin('read only', async (tx) => {
        const [row] = await tx`select pg_catalog.pg_try_advisory_xact_lock(${key}::text::bigint)::text as free, session_user::text as login`;
        return row;
      });
    } catch (error) {
      throw failed('pool_failed', error);
    }
  };
  try {
    stillOpen();
    await named.sql.begin('read only', async (tx) => {
      const [mine] = await tx`select pg_catalog.pg_advisory_xact_lock(${key}::text::bigint)::text as locked, session_user::text as login`;
      stillOpen();
      const theirs = await askPool();
      // The lock has been held without a break until here, so the answer means what it says.
      await tx`select 1 as held`;
      stillOpen();
      if (theirs?.['free'] === 'true') {
        throw new StartupCheckError('different_database', 'The connection wallCheck names and sql do not reach the same live database, so the check says nothing about the one the service would use.');
      }
      if (theirs?.['free'] !== 'false') throw new StartupCheckError('pool_failed', "The service's pool, sql, gave no answer about the lock.");
      if (typeof mine?.['login'] !== 'string' || mine['login'] !== theirs['login']) {
        throw new StartupCheckError('different_login', 'The connection wallCheck names and sql log in as different users, so the check says nothing about the login the service would use.');
      }
    });
  } catch (error) {
    throw failed('connection_failed', error);
  }
}
