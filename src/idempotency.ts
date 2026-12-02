import { createHash } from 'node:crypto';
import { parse, visit, type DocumentNode, type InputValueDefinitionNode, type ObjectTypeDefinitionNode, type ObjectTypeExtensionNode } from 'graphql';
import type { Sql, TransactionSql } from 'postgres';
import { badInput } from './errors.ts';

// Idempotency keys. Every mutation not declared idempotent takes an optional
// `idempotencyKey` argument, added to the schema here, so it travels like any
// other argument on every surface. A keyed call first claims its key with an
// insert into the key table, in the operation's own transaction: a concurrent
// call with the same key waits on that row until the first commits (and then
// finds its result) or rolls back (and then runs itself). The result is
// written to the row before the transaction commits, so it is remembered
// exactly when the operation's writes are.

export const IDEMPOTENCY_KEY = 'idempotencyKey';

/** The longest key accepted, in characters. */
export const MAX_KEY_LENGTH = 255;

const KEY_ARGUMENT: InputValueDefinitionNode = (() => {
  const doc = parse(`type T { f(
    "Optional. A repeat of this call with the same key, by the same caller and with the same arguments, runs nothing and returns the first call's result. The same key with other arguments, or on another operation, is refused."
    ${IDEMPOTENCY_KEY}: String
  ): Int }`);
  return (doc.definitions[0] as ObjectTypeDefinitionNode).fields![0]!.arguments![0]!;
})();

/** `document` with the key argument added to each field of the mutation type named in `keyed`. */
export function withIdempotencyKeys(document: DocumentNode, mutationType: string, keyed: ReadonlySet<string>): DocumentNode {
  const addKey = (node: ObjectTypeDefinitionNode | ObjectTypeExtensionNode) =>
    node.name.value !== mutationType
      ? undefined
      : { ...node, fields: node.fields?.map((f) => (keyed.has(f.name.value) ? { ...f, arguments: [...(f.arguments ?? []), KEY_ARGUMENT] } : f)) };
  return visit(document, { ObjectTypeDefinition: addKey, ObjectTypeExtension: addKey });
}

/**
 * The key table, for a service's migration to include. Run it as the table
 * owner, with `:service_login` replaced by the service's own login. It is an
 * ordinary tenant table, so pg-tenant-guard's wall check covers it. Rows are
 * kept for good: nothing here forgets a key.
 */
export const IDEMPOTENCY_KEY_TABLE_SQL = `
CREATE TABLE idempotency_key (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  key text NOT NULL,
  operation text NOT NULL,
  arguments_hash text NOT NULL,
  -- Written in the transaction that claimed the key, before it commits.
  result jsonb,
  PRIMARY KEY (tenant_id, user_id, key)
);

ALTER TABLE idempotency_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_key FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_wall ON idempotency_key AS RESTRICTIVE
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY anyone_inside ON idempotency_key USING (true);

GRANT SELECT, INSERT, UPDATE ON idempotency_key TO :service_login;
`;

/** Why keyed calls couldn't be remembered with this login, or undefined when they can. */
export async function keyTableProblem(sql: Sql): Promise<string | undefined> {
  const [row] = await sql`
    select t is not null
       and has_table_privilege(t, 'SELECT') and has_table_privilege(t, 'INSERT') and has_table_privilege(t, 'UPDATE') as ready
    from to_regclass('idempotency_key') t`;
  if (row?.['ready'] === true) return undefined;
  return (
    "mutations take idempotency keys, but the login can't select, insert and update an idempotency_key table " +
    "on its search path: add the runner's IDEMPOTENCY_KEY_TABLE_SQL to the service's migration"
  );
}

/** Refuses a key that is empty, too long to keep or holds a NUL (which Postgres text can't), before anything runs. */
export function checkKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH || key.includes('\0')) {
    throw badInput(`${IDEMPOTENCY_KEY} must be 1 to ${MAX_KEY_LENGTH} characters, none of them NUL.`);
  }
}

/**
 * The arguments' fingerprint: a hash of the decoded arguments the handler
 * gets, in which every ID is already its canonical UUID and every scalar its
 * normalised form. Their keys follow the schema's order, so the same
 * arguments always give the same text.
 */
function fingerprint(args: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(args)).digest('hex');
}

export interface KeyedCall {
  tenantId: string;
  userId: string;
  key: string;
  operation: string;
  args: Record<string, unknown>;
}

/**
 * Runs `run` once per key, inside the operation's transaction `tx`, and
 * remembers its result there. A repeat with the same operation and arguments
 * gets the remembered result; any other repeat is refused as bad input.
 */
export async function runOncePerKey(tx: TransactionSql, call: KeyedCall, run: () => Promise<unknown>): Promise<unknown> {
  const { tenantId, userId, key, operation } = call;
  const hash = fingerprint(call.args);
  const [claimed] = await tx`
    insert into idempotency_key (tenant_id, user_id, key, operation, arguments_hash)
    values (${tenantId}, ${userId}, ${key}, ${operation}, ${hash})
    on conflict do nothing
    returning key`;
  if (claimed) {
    const result = await run();
    await tx`update idempotency_key set result = ${tx.json(result as never)} where user_id = ${userId} and key = ${key}`;
    return result;
  }
  const [first] = await tx`select operation, arguments_hash, result from idempotency_key where user_id = ${userId} and key = ${key}`;
  if (!first) throw new Error(`the idempotency key row for ${operation} could not be read back`);
  if (first['operation'] !== operation || first['arguments_hash'] !== hash) {
    throw badInput(`That ${IDEMPOTENCY_KEY} was already used for a different call: another operation or other arguments.`);
  }
  return first['result'];
}
