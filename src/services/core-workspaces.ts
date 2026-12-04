import { createHash } from 'node:crypto';
import { nip19 } from 'nostr-tools';
import { getDb } from '../db';

/** Shared identity table names are retained for installed consumers. No app tables are used here. */
type Db = ReturnType<typeof getDb>;
export interface CoreWorkspaceCreateInput { workspace_id: string; name: string; description?: string }
export interface CoreWorkspace {
  workspace_id: string;
  service_npub: string;
  workspace_service_npub: string;
  workspace_owner_npub: string;
  name: string;
  description: string;
  created_at: Date;
  updated_at: Date;
}
export class CoreWorkspaceError extends Error {
  constructor(readonly code: string, readonly status: 400 | 404 | 409 | 503) { super(code); }
}
const fail = (code: string, status: 400 | 404 | 409 | 503 = 400): never => { throw new CoreWorkspaceError(code, status); };
const validUuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
function publicIdentity(value: string) {
  try { const decoded = nip19.decode(value); if (decoded.type !== 'npub' || nip19.npubEncode(decoded.data) !== value) fail('invalid_identity'); }
  catch { fail('invalid_identity'); }
}
export function validateCoreWorkspaceCreate(input: unknown): CoreWorkspaceCreateInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid_workspace');
  const body = input as Record<string, unknown>;
  if (Object.keys(body).some(key => !['workspace_id', 'name', 'description'].includes(key))) fail('invalid_workspace');
  if (!validUuid(body.workspace_id)) fail('invalid_workspace_id');
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200 || body.name.includes('\0') || !body.name.isWellFormed()) fail('invalid_workspace_name');
  if (body.description !== undefined && (typeof body.description !== 'string' || body.description.length > 4096 || body.description.includes('\0') || !body.description.isWellFormed())) fail('invalid_workspace_description');
  return { workspace_id: body.workspace_id.toLowerCase(), name: body.name.trim(), description: (body.description as string | undefined) ?? '' };
}
function serialize(row: any): CoreWorkspace {
  return { workspace_id: row.id, service_npub: row.tower_service_npub, workspace_service_npub: row.workspace_service_npub,
    workspace_owner_npub: row.workspace_owner_npub, name: row.name, description: row.description ?? '', created_at: row.created_at, updated_at: row.updated_at };
}
/** A namespace identifier, never a signing key or authority grant. */
function namespaceIdentity(service: string, owner: string, id: string) {
  return nip19.npubEncode(createHash('sha256').update(JSON.stringify(['nstack-workspace-v1', service, owner, id])).digest('hex'));
}
export async function createCoreWorkspace(signer: string, service: string, input: unknown, sql: Db = getDb()) {
  publicIdentity(signer);
  try { publicIdentity(service); } catch { fail('service_identity_unavailable', 503); }
  const body = validateCoreWorkspaceCreate(input);
  return sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${body.workspace_id}, 17))`;
    const [prior] = await tx`SELECT * FROM flightdeck_pg_workspaces WHERE id=${body.workspace_id}`;
    if (prior) {
      if (prior.workspace_owner_npub !== signer || prior.app_npub !== null || prior.name !== body.name || (prior.description ?? '') !== body.description) fail('workspace_conflict', 409);
      return { workspace: serialize(prior), replayed: true };
    }
    const [appColumn] = await tx`SELECT is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='flightdeck_pg_workspaces' AND column_name='app_npub'`;
    if (appColumn?.is_nullable !== 'YES') fail('core_workspace_creation_unavailable', 503);
    const [actor] = await tx`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${signer},'human')
      ON CONFLICT(npub) DO UPDATE SET npub=EXCLUDED.npub RETURNING id`;
    const [workspace] = await tx`INSERT INTO flightdeck_pg_workspaces(id,tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,description,created_by_actor_id)
      VALUES(${body.workspace_id},${service},${namespaceIdentity(service, signer, body.workspace_id)},${signer},NULL,${body.name},${body.description!},${actor!.id}) RETURNING *`;
    await tx`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id)
      VALUES(${workspace!.id},${actor!.id},'owner',${actor!.id})`;
    return { workspace: serialize(workspace), replayed: false };
  });
}
export async function readCoreWorkspace(signer: string, workspaceId: string, sql: Db = getDb()) {
  if (!validUuid(workspaceId)) fail('invalid_workspace_id');
  workspaceId=workspaceId.toLowerCase();
  const [workspace] = await sql`SELECT w.* FROM flightdeck_pg_workspaces w
    WHERE w.id=${workspaceId} AND EXISTS(SELECT 1 FROM flightdeck_pg_workspace_memberships m JOIN flightdeck_pg_actors a ON a.id=m.actor_id WHERE m.workspace_id=w.id AND a.npub=${signer})`;
  if (!workspace) fail('workspace_unavailable', 404);
  return { workspace: serialize(workspace) };
}
export async function listCoreWorkspaces(signer: string, input: { limit?: string; after?: string }, sql: Db = getDb()) {
  const limit = input.limit === undefined ? 100 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || input.limit !== undefined && !/^[1-9][0-9]*$/.test(input.limit)) fail('invalid_limit');
  if (input.after !== undefined && !validUuid(input.after)) fail('invalid_cursor');
  const rows = input.after === undefined
    ? await sql`SELECT w.* FROM flightdeck_pg_workspaces w WHERE EXISTS(SELECT 1 FROM flightdeck_pg_workspace_memberships m JOIN flightdeck_pg_actors a ON a.id=m.actor_id WHERE m.workspace_id=w.id AND a.npub=${signer}) ORDER BY w.id LIMIT ${limit + 1}`
    : await sql`SELECT w.* FROM flightdeck_pg_workspaces w WHERE w.id>${input.after}::uuid AND EXISTS(SELECT 1 FROM flightdeck_pg_workspace_memberships m JOIN flightdeck_pg_actors a ON a.id=m.actor_id WHERE m.workspace_id=w.id AND a.npub=${signer}) ORDER BY w.id LIMIT ${limit + 1}`;
  const page = rows.slice(0, limit);
  return { workspaces: page.map(serialize), has_more: rows.length > limit, next_after: rows.length > limit ? page[page.length - 1]!.id : null };
}
