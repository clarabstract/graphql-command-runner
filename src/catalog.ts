// What the startup check reads of one table from Postgres's catalog. Every
// value comes back as text under a one-word name, so a pool's own parsers and
// name transforms don't matter.
import type { Sql } from 'postgres';

/** A table an unqualified name means when the search path is the runner's `schemas`. */
export interface FoundTable {
  readonly oid: string;
  readonly schema: string;
  /** Whether it is an ordinary or partitioned table, and not a view or anything else that has a name. */
  readonly ordinary: boolean;
  /** `<name> <type> <not null>` of each column, in the order of their names. */
  readonly columns: string;
  /** The primary key's columns, in order. Null when there is none. */
  readonly key: string | null;
  /** Whether it is a table with row-level security forced, and a policy that lets every row through for the tenant policy to restrict. */
  readonly open: boolean;
  /** Which of SELECT, INSERT and UPDATE the login has on the whole table. */
  readonly rights: ReadonlySet<string>;
}

/** Looks a table up by its unqualified name, as the login. */
export async function findTable(sql: Sql, schemas: readonly string[], name: string): Promise<FoundTable | undefined> {
  const [found] = await sql`
    select c.oid::text as oid, n.nspname::text as home, (c.relkind in ('r', 'p'))::text as ordinary,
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
      (select string_agg(r.name, ' ') from (values ('SELECT'), ('INSERT'), ('UPDATE')) r(name)
        where c.relkind in ('r', 'p') and pg_catalog.has_table_privilege(c.oid, r.name)) as rights
    from json_array_elements_text(${JSON.stringify(schemas)}::text::json) with ordinality s(name, position)
    join pg_catalog.pg_namespace n on n.nspname = s.name and pg_catalog.has_schema_privilege(n.oid, 'USAGE')
    join pg_catalog.pg_class c on c.relnamespace = n.oid and c.relname = ${name}::text
    order by s.position
    limit 1`;
  if (!found) return undefined;
  const text = (column: string) => (found[column] ?? '') as string;
  return {
    oid: text('oid'),
    schema: text('home'),
    ordinary: found['ordinary'] === 'true',
    columns: text('columns'),
    key: found['key'] as string | null,
    open: found['open'] === 'true',
    rights: new Set(text('rights').split(' ')),
  };
}

/**
 * The rights on `table`, or on a column of it, other than `allowed`, that the
 * login has or could take up: as its owner, through `PUBLIC`, or through any
 * role it belongs to, inherited or not. `has_table_privilege` for each of
 * those roles covers ownership and the predefined roles, such as
 * `pg_read_all_data`; the two lists of grants cover every right there is.
 */
export async function otherRightsOn(sql: Sql, table: FoundTable, allowed: string): Promise<readonly string[]> {
  const rows = await sql`
    with role as (
      select r.oid from pg_catalog.pg_roles r where pg_catalog.pg_has_role(session_user, r.oid, 'MEMBER')
    ), relation as (
      select c.oid, c.relowner, c.relacl from pg_catalog.pg_class c where c.oid = ${table.oid}::text::oid
    ), held as (
      select 'OWNER' as name from relation c where c.relowner in (select oid from role)
      union
      select g.privilege_type from relation c, pg_catalog.aclexplode(c.relacl) g
       where g.grantee = 0 or g.grantee in (select oid from role)
      union
      select g.privilege_type from relation c
        join pg_catalog.pg_attribute a on a.attrelid = c.oid and not a.attisdropped
        cross join lateral pg_catalog.aclexplode(a.attacl) g
       where g.grantee = 0 or g.grantee in (select oid from role)
      union
      select p.name from relation c, role r, (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER'), ('MAINTAIN')) p(name)
       where case when p.name = 'MAINTAIN' and pg_catalog.current_setting('server_version_num')::int < 170000 then false
                  else pg_catalog.has_table_privilege(r.oid, c.oid, p.name) end
    )
    select name from held where name <> ${allowed}::text order by name`;
  return rows.map((row) => row['name'] as string);
}

/** Whether the login can read `id uuid` and `version integer` of `table` and lock its rows, which takes UPDATE on some column. */
export async function canLockVersions(sql: Sql, table: FoundTable): Promise<boolean> {
  const [found] = await sql`
    select (count(*) = 2 and bool_and(pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT'))
              and bool_and(pg_catalog.has_any_column_privilege(a.attrelid, 'UPDATE')))::text as usable
      from pg_catalog.pg_attribute a
     where a.attrelid = ${table.oid}::text::oid and a.attnum > 0 and not a.attisdropped
       and (a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod)) in (('id', 'uuid'), ('version', 'integer'))`;
  return found?.['usable'] === 'true';
}
