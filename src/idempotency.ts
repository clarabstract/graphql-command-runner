// Idempotency keys. Every mutation not declared idempotent takes an optional
// `idempotencyKey` argument, so it travels like any other argument on every
// surface. A keyed call first claims its key with an insert into the key
// table, in the operation's own transaction: a concurrent call with the same
// key waits on that row until the first commits (and then finds its result)
// or rolls back (and then runs itself). The result is written to the row
// before the transaction commits, so it is remembered exactly when the
// operation's writes are. Waiting and then seeing the committed row relies on
// READ COMMITTED, Postgres's default.
import { createHash } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import type { JsonValue } from './types.ts';

export const IDEMPOTENCY_KEY = 'idempotencyKey';

/** The longest key accepted, in UTF-16 code units. */
export const MAX_KEY_LENGTH = 255;

/**
 * SQL that creates the runner's `idempotency_key` table. The
 * deployment setup runs it once, as the role that owns the tables;
 * the service's own migrations don't, and the runner never does. It
 * creates the table in the first schema of that session's
 * `search_path`, which must be one of the runner's `schemas`, and
 * fails if the table exists.
 *
 * It is a tenant table like any other: `tenant_id` is in its key
 * and row-level security is enabled and forced with the tenant
 * policy, so `assertTenantWall` passes on it. The SQL grants
 * nothing: the deployment setup grants the service's login
 * `SELECT`, `INSERT` and `UPDATE` on it.
 *
 * Rows are never removed. Each keeps a copy of the result it
 * remembers, personal properties included. Of the arguments it keeps
 * only a SHA-256 hash, taken over the tenant, the user, the key, the
 * operation and the arguments together, and never the arguments
 * themselves. The hash is not a copy, but someone who can read the
 * row can test a guess at the arguments against it. The columns are
 * the runner's own; don't read them.
 */
export const IDEMPOTENCY_KEY_TABLE_SQL: string = `
CREATE TABLE idempotency_key (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  key text NOT NULL,
  -- SHA-256 over the tenant, the user, the key, the operation and the arguments.
  hash text NOT NULL,
  -- The operation's result, as JSON. Written before the transaction that claimed the key commits.
  result text,
  PRIMARY KEY (tenant_id, user_id, key)
);

ALTER TABLE idempotency_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_key FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_wall ON idempotency_key AS RESTRICTIVE
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY every_row_inside ON idempotency_key USING (true);
`;

// Every column above, as `keyTableProblem` reads them back from the catalog.
const COLUMNS = 'hash text true, key text true, result text false, tenant_id uuid true, user_id uuid true';
const PRIMARY_KEY = 'tenant_id, user_id, key';

/**
 * Why a keyed call couldn't be remembered with this login, or undefined when
 * it can. It looks at the table an unqualified `idempotency_key` means when
 * the search path is `schemas`, and reads only the catalog.
 */
export async function keyTableProblem(sql: Sql, schemas: readonly string[]): Promise<string | undefined> {
  // Every value comes back as text under a one-word name, so a pool's own parsers and name transforms don't matter.
  const [found] = await sql`
    select
      (select string_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull::text, ', ' order by a.attname::text collate "C")
         from pg_catalog.pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
      (select string_agg(a.attname, ', ' order by k.position)
         from pg_catalog.pg_constraint p
         cross join lateral unnest(p.conkey) with ordinality k(attnum, position)
         join pg_catalog.pg_attribute a on a.attrelid = p.conrelid and a.attnum = k.attnum
        where p.conrelid = c.oid and p.contype = 'p') as key,
      (c.relkind in ('r', 'p') and c.relrowsecurity and c.relforcerowsecurity
         and exists (select from pg_catalog.pg_policy p
                      where p.polrelid = c.oid and p.polpermissive and p.polcmd = '*' and p.polroles = '{0}'
                        and pg_catalog.pg_get_expr(p.polqual, p.polrelid) = 'true'))::text as open,
      (pg_catalog.has_table_privilege(c.oid, 'SELECT') and pg_catalog.has_table_privilege(c.oid, 'INSERT')
         and pg_catalog.has_table_privilege(c.oid, 'UPDATE'))::text as granted
    from json_array_elements_text(${JSON.stringify(schemas)}::text::json) with ordinality s(name, position)
    join pg_catalog.pg_namespace n on n.nspname = s.name and pg_catalog.has_schema_privilege(n.oid, 'USAGE')
    join pg_catalog.pg_class c on c.relnamespace = n.oid and c.relname = 'idempotency_key'
    order by s.position
    limit 1`;
  if (!found) return `the login can use no idempotency_key table in ${schemas.join(', ')}`;
  if (found['columns'] !== COLUMNS || found['key'] !== PRIMARY_KEY || found['open'] !== 'true') {
    return 'the idempotency_key table is not as IDEMPOTENCY_KEY_TABLE_SQL makes it';
  }
  if (found['granted'] !== 'true') return 'the login lacks SELECT, INSERT or UPDATE on the idempotency_key table';
  return undefined;
}

/** One call with a key, as the key table knows it. */
export interface KeyedCall {
  readonly tenantId: string;
  readonly userId: string;
  readonly key: string;
  readonly hash: string;
}

/** `value` as JSON with every object's keys in order, so equal values give equal text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** Describes a keyed call. `args` are the ones the handler would get, where every value is already in its normal form. */
export function keyedCall(tenantId: string, userId: string, key: string, operation: string, args: Record<string, unknown>): KeyedCall {
  const hash = createHash('sha256')
    .update(canonicalJson([tenantId, userId, key, operation, args]))
    .digest('hex');
  return { tenantId, userId, key, hash };
}

/** The row an earlier call left for a key. */
export interface Remembered {
  readonly hash: string;
  /** The result, as JSON. */
  readonly result: string;
}

/** Claims a call's key in its transaction, or gives what the call that already has it left. */
export async function claimKey(tx: TransactionSql, call: KeyedCall): Promise<Remembered | undefined> {
  const { tenantId, userId, key, hash } = call;
  const claimed = await tx`
    insert into idempotency_key (tenant_id, user_id, key, hash)
    values (${tenantId}, ${userId}, ${key}, ${hash})
    on conflict do nothing
    returning 1 as claimed`;
  if (claimed.length > 0) return undefined;
  const [row] = await tx`
    select hash, result from idempotency_key
    where tenant_id = ${tenantId} and user_id = ${userId} and key = ${key}`;
  if (!row) throw new Error('The row that holds the idempotency key could not be read back.');
  return row as unknown as Remembered;
}

/** Keeps a claimed call's result. */
export async function rememberResult(tx: TransactionSql, call: KeyedCall, result: JsonValue): Promise<void> {
  const { tenantId, userId, key } = call;
  const updated = await tx`
    update idempotency_key set result = ${JSON.stringify(result)}
    where tenant_id = ${tenantId} and user_id = ${userId} and key = ${key}`;
  // The handler can reach the row too. A result that isn't kept would let a retry run again.
  if (updated.count !== 1) throw new Error('The row that holds the idempotency key is gone.');
}
