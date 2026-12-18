import { getDb } from '../db';

// Dependency-light presence check for workspace sync encryption, safe to import from storage and
// route guards without pulling in the Flight Deck service graph.

type DbClient = ReturnType<typeof getDb>;

export type SyncEncState = { epoch: number; rotation_required: boolean };

/** Accepts any spelling Postgres accepts for a UUID (callers pass route params). Null when plaintext or unknown. */
export async function resolveSyncEncState(workspaceId: string, sql: DbClient = getDb()): Promise<SyncEncState | null> {
  if (!workspaceId || workspaceId.length > 64) return null;
  try {
    const [row] = await sql<{ epoch: number | null; rotation_required: boolean }[]>`
      SELECT encryption_epoch AS epoch, encryption_rotation_required AS rotation_required
      FROM flightdeck_pg_workspaces WHERE id = ${workspaceId}::uuid
    `;
    return row && row.epoch !== null ? { epoch: Number(row.epoch), rotation_required: row.rotation_required } : null;
  } catch (error) {
    if (error && typeof error === 'object' && (error as { code?: unknown }).code === '22P02') return null;
    throw error;
  }
}

export async function isSyncEncryptedWorkspace(workspaceId: string, sql: DbClient = getDb()): Promise<boolean> {
  return (await resolveSyncEncState(workspaceId, sql)) !== null;
}
