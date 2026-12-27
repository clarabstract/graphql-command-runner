// Who ran what: one row for each mutation that ends `ok`, written in the
// operation's own transaction, by a login that can add rows and do nothing
// else with them. So the insert returns nothing and is never read back.
import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { TenantTransactionError } from 'pg-tenant-guard';
import { findTable, otherRightsOn } from './catalog.ts';
import type { RecordReference } from './run-records.ts';

/**
 * SQL that creates the runner's `operation_run` table, the record of
 * who ran what. It is run once, by the same rules as
 * `IDEMPOTENCY_KEY_TABLE_SQL`: by the deployment setup, as the role
 * that owns the tables, in the first schema of that session's
 * `search_path`, and it fails if the table exists. The table is a
 * tenant table with the forced tenant policy, so `assertTenantWall`
 * passes on it.
 *
 * The SQL grants nothing. The deployment setup grants the service's
 * login `INSERT` on it and nothing else, so the service can add to
 * the record, and can never read, change or remove what is there.
 * The owner reads it as the role that owns the tables.
 *
 * `execute` adds one row for each mutation that ends `ok`, in the
 * operation's own transaction, and the columns are for the
 * service's owner to read:
 *
 * - `tenant_id uuid`, `id uuid`: the key. `id` is the run's ID, a
 *   random UUID (version 4) the runner makes for each run. It is
 *   never the idempotency key, never taken from the request and
 *   never worked out from the user or the tenant.
 * - `user_id uuid`: the caller's user.
 * - `roles text[]`: the caller's roles that counted, in schema
 *   order.
 * - `operation text`: its name in the schema.
 * - `ran_at timestamptz`: when its transaction began, by the
 *   database's clock.
 * - `records jsonb`: a list of
 *   `{"entity": "<key>", "id": "<uuid>"}`, each once, of the records
 *   the operation was given or gave back. It may be empty.
 *
 * A record is in `records` only through a value the schema ties to an
 * entity's ID:
 *
 * - given: each ID sent as an argument, or inside one, that
 *   `takesIdOf` or `actsOn` gives an entity for;
 * - given back: the `id` of each entity the result holds in full, and
 *   each other ID in it whose `refersTo` in `TypeDescription` is an
 *   entity itself. One that refers to a property isn't kept, and
 *   neither is a link inside a returned entity: the operation gave
 *   back the entity, not what it links to.
 *
 * Only a value of the schema's type `ID` is kept, as a lower-case
 * UUID. An `id` field of any other type is left out. An ID that was
 * given is what the caller sent: it may name no record.
 *
 * Nothing else the caller sent is kept: no other argument, no text,
 * no version, no idempotency key. An ID that the schema doesn't tie
 * to an entity is left out too. Rows are never removed.
 */
export const OPERATION_RUN_TABLE_SQL: string = `
CREATE TABLE operation_run (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  -- The caller's roles that counted, in the order of the schema's Role enum.
  roles text[] NOT NULL,
  operation text NOT NULL,
  -- When the operation's transaction began.
  ran_at timestamptz NOT NULL DEFAULT now(),
  -- [{"entity": "<key>", "id": "<uuid>"}, ...]: the records it was given or gave back.
  records jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

ALTER TABLE operation_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE operation_run FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_wall ON operation_run AS RESTRICTIVE
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY every_row_inside ON operation_run USING (true);
`;

// Every column above, as `findTable` reads them back from the catalog.
const COLUMNS =
  'id uuid true, operation text true, ran_at timestamp with time zone true, records jsonb true, roles text[] true, tenant_id uuid true, user_id uuid true';
const PRIMARY_KEY = 'tenant_id, id';

/** Why the runs of operations couldn't be recorded with this login as they should be, or undefined when they can. Reads only the catalog. */
export async function runTableProblem(sql: Sql, schemas: readonly string[]): Promise<string | undefined> {
  const table = await findTable(sql, schemas, 'operation_run');
  if (!table) return `the login can use no operation_run table in ${schemas.join(', ')}`;
  if (table.columns !== COLUMNS || table.key !== PRIMARY_KEY || !table.open) return 'the operation_run table is not as OPERATION_RUN_TABLE_SQL makes it';
  if (!table.rights.has('INSERT')) return 'the login lacks INSERT on the operation_run table';
  const others = await otherRightsOn(sql, table, 'INSERT');
  if (others.length > 0) return `the login may do more with the operation_run table than add to it: ${others.join(', ')}`;
  return undefined;
}

/** One run of an operation, as its row holds it. */
export interface OperationRun {
  readonly tenantId: string;
  readonly userId: string;
  readonly roles: readonly string[];
  readonly operation: string;
  readonly records: readonly RecordReference[];
}

/** Adds a run's row in the operation's transaction. Throws a `TenantTransactionError`, with nothing written, when the settings no longer name the run's tenant. */
export async function recordRun(tx: TransactionSql, { tenantId, userId, roles, operation, records }: OperationRun): Promise<void> {
  // A role is a GraphQL name, so it holds no comma.
  const added = await tx`
    insert into operation_run (tenant_id, id, user_id, roles, operation, ran_at, records)
    select ${tenantId}::text::uuid, ${randomUUID()}::text::uuid, ${userId}::text::uuid, string_to_array(${roles.join(',')}::text, ','), ${operation}::text, now(), ${JSON.stringify(records)}::text::jsonb
     where current_setting('app.tenant_id', true) = ${tenantId}::text`;
  if (added.count !== 1) throw new TenantTransactionError('scope_changed');
}
