// Handlers and tables for the workshop test service. No handler looks at a
// version: the runner has compared it by the time one runs.
import { newId, type Handler } from '../../../src/index.ts';

const versioned = (table: string) => `
CREATE TRIGGER count_version BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION count_version();`;
const tenantTable = (table: string, service: string) => `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON ${table} AS RESTRICTIVE USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY anyone_inside ON ${table} USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${service};`;

/** Tables as a service with edits has them: the database counts each version. */
export const workshopTables = (service: string) => `
CREATE FUNCTION count_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN NEW.version := 1;
  ELSE
    NEW.version := OLD.version;
    IF NEW IS DISTINCT FROM OLD THEN NEW.version := OLD.version + 1; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TABLE shelf (tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid, id uuid NOT NULL, name text NOT NULL, PRIMARY KEY (tenant_id, id));
CREATE TABLE tool (
  tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid,
  id uuid NOT NULL,
  version integer NOT NULL,
  name text NOT NULL,
  uses integer NOT NULL DEFAULT 0,
  shelf_id uuid,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE trade_name (id uuid PRIMARY KEY, version integer NOT NULL, name text NOT NULL);
${versioned('tool')}
${versioned('trade_name')}
${tenantTable('shelf', service)}
${tenantTable('tool', service)}
ALTER TABLE trade_name ENABLE ROW LEVEL SECURITY;
ALTER TABLE trade_name FORCE ROW LEVEL SECURITY;
CREATE POLICY may_read ON trade_name FOR SELECT USING (true);
CREATE POLICY may_add ON trade_name FOR INSERT WITH CHECK (true);
CREATE POLICY may_change ON trade_name FOR UPDATE USING (string_to_array(current_setting('app.roles'), ',') && array['EDITOR']);
GRANT SELECT, INSERT, UPDATE ON trade_name TO ${service};
`;

const toTool = (row: any) => ({ id: row.id, version: row.version, name: row.name, uses: row.uses, shelf: row.shelf_id });
const NOT_FOUND = [{ __typename: 'NotFound', message: 'No tool has that ID.' }];

export const handlers: Record<string, Handler> = {
  async tool({ tx, args }) {
    const [row] = await tx`select * from tool where id = ${args.id}`;
    return row ? toTool(row) : null;
  },
  async shelf({ tx, args }) {
    return (await tx`select * from shelf where id = ${args.id}`)[0] ?? null;
  },
  async tradeNames({ tx }) {
    return tx`select id, version, name from trade_name order by id`;
  },
  async addTool({ tx, args }) {
    return toTool((await tx`insert into tool (id, name, shelf_id) values (${newId()}, ${args.name}, ${args.shelf ?? null}) returning *`)[0]);
  },
  async renameTool({ tx, args }) {
    const [row] = await tx`update tool set name = ${args.name} where id = ${args.id} returning *`;
    return row ? { tool: toTool(row) } : { errors: NOT_FOUND };
  },
  async moveTools({ tx, args }) {
    const rows = await tx`update tool set shelf_id = ${args.shelf} where id = any(${args.ids}::uuid[]) returning *`;
    return rows.length < args.ids.length ? { tools: [], errors: NOT_FOUND } : { tools: rows.map(toTool) };
  },
  async renameTools({ tx, args }) {
    const tools = [];
    for (const { id, name } of args.items) tools.push(...(await tx`update tool set name = ${name} where id = ${id} returning *`).map(toTool));
    return { tools };
  },
  async removeTool({ tx, args }) {
    const [row] = await tx`delete from tool where id = ${args.id} returning *`;
    return row ? { tool: toTool(row) } : { errors: NOT_FOUND };
  },
  noteId: () => true,
  async addTradeName({ tx, args }) {
    return (await tx`insert into trade_name (id, name) values (${newId()}, ${args.name}) returning *`)[0];
  },
  async renameTradeName({ tx, args }) {
    return (await tx`update trade_name set name = ${args.name} where id = ${args.id} returning *`)[0];
  },
};
