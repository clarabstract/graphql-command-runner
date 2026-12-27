// An edit's version: what the caller says each record's version was, and the
// comparison with what it is now, on rows locked until the call ends.
import type { TransactionSql } from 'postgres';
import { EDIT_LIMITS } from './document-limits.ts';
import { EditedRecordError } from './errors.ts';
import { VERSION_ARGUMENT, snakeCase } from './names.ts';
import { idsAt } from './run-records.ts';
import type { OperationRecords } from './service-schema.ts';

/** The records an edit names, all of one entity, each with the version it was read at. */
export interface WantedVersions {
  readonly entity: string;
  /** By the record's ID, a lower-case UUID. */
  readonly versions: ReadonlyMap<string, number>;
}

type RecordVersion = { readonly id: string; readonly version: number };

/** Why an edit of several records names them or their versions wrongly, or undefined when it doesn't. `args` and `version` are as a handler would get them. */
export function versionsProblem({ actsOnSeveral }: OperationRecords, args: Record<string, unknown>, version: unknown): string | undefined {
  if (!actsOnSeveral) return undefined;
  const list = actsOnSeveral.idPath.join('.');
  const ids = idsAt(args, actsOnSeveral.idPath);
  if (ids.length === 0) return `${list} must name at least one record.`;
  if (ids.length > EDIT_LIMITS.maxRecords) return `${list} must name at most ${EDIT_LIMITS.maxRecords} records.`;
  const named = new Set(ids);
  if (named.size < ids.length) return `${list} names a record twice.`;
  const given = version as readonly RecordVersion[];
  // As many entries as records, each for a record, and none for the same one: so each has exactly one.
  if (given.length !== named.size || new Set(given.map(({ id }) => id)).size !== named.size || !given.every(({ id }) => named.has(id))) {
    return `${VERSION_ARGUMENT} must hold each record in ${list} exactly once, and no other.`;
  }
  return undefined;
}

/** What an edit with no `versionsProblem` is based on. */
export function wantedVersions({ actsOn, actsOnSeveral }: OperationRecords, args: Record<string, unknown>, version: unknown): WantedVersions {
  if (actsOn) return { entity: actsOn.entity, versions: new Map([[idsAt(args, actsOn.idPath)[0]!, version as number]]) };
  return { entity: actsOnSeveral!.entity, versions: new Map((version as readonly RecordVersion[]).map((given) => [given.id, given.version])) };
}

/**
 * Locks the records and compares their versions: `outdated` when one that was
 * found has another version, else `missing` when one wasn't found, else
 * `current`. Throws when an ID has more than one row.
 *
 * Postgres sorts before it locks, so two edits lock the records they share in
 * the same order, and it gives each row as it is once the lock is held.
 */
export async function checkVersions(tx: TransactionSql, { entity, versions }: WantedVersions): Promise<'current' | 'outdated' | 'missing'> {
  // The table's name comes from an entity's key, which is kebab-case, and the IDs have been read as UUIDs.
  const rows = await tx.unsafe(`select id::text as id, version::text as seen from "${snakeCase(entity)}" where id = any($1::text::uuid[]) order by "${snakeCase(entity)}".id for update`, [
    `{${[...versions.keys()].join(',')}}`,
  ]);
  if (new Set(rows.map((row) => row['id'] as string)).size < rows.length) throw new EditedRecordError('ERR_EDITED_RECORD_NOT_UNIQUE');
  if (rows.some((row) => row['seen'] !== String(versions.get(row['id'] as string)))) return 'outdated';
  return rows.length < versions.size ? 'missing' : 'current';
}
