import { getDb } from '../db';

type DbClient = ReturnType<typeof getDb>;

// Non-E1 code paths (route guard, storage, setup, notification projection) ask whether a
// workspace is encrypted. Runtime schema always creates the E1 tables; databases built from a
// partial bootstrap (some fixtures, early setup scripts) may not have them, and then no
// workspace can be encrypted. Presence is cached per client once seen; absence is re-checked.
const schemaSeen = new WeakSet<object>();

export async function isE1SchemaPresent(sql: DbClient = getDb()): Promise<boolean> {
  if (schemaSeen.has(sql)) return true;
  const [row] = await sql<{ present: boolean }[]>`
    SELECT to_regclass('flightdeck_pg_e1_workspace_state') IS NOT NULL AS present
  `;
  if (row?.present === true) {
    schemaSeen.add(sql);
    return true;
  }
  return false;
}

/** True when the workspace (canonical UUID) has E1 state, i.e. was created encrypted. */
export async function isE1EncryptedWorkspace(workspaceId: string, sql: DbClient = getDb()): Promise<boolean> {
  if (!workspaceId || !await isE1SchemaPresent(sql)) return false;
  const [row] = await sql<{ ok: number }[]>`
    SELECT 1 AS ok FROM flightdeck_pg_e1_workspace_state WHERE workspace_id = ${workspaceId}
  `;
  return row?.ok === 1;
}
