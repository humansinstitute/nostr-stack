import { createHash } from 'node:crypto';
import { getDb } from '../db';
import { getStorageObjectContent } from '../services/storage';
import { listFlightDeckPgActorsWithWorkspacePermission } from '../services/flightdeck-pg-authorization';
import type { Db } from './connections';
import type { Manifest, Table } from './manifest';
import type { Context } from './service';

// v7 also uses agent_grants for routine consent. Keep that independent policy.
export function agentTable(m: Manifest, t: Table) {
  return m.app_slug === 'ambulando' && t.policy.grants?.table === 'agent_grants' &&
    ['agent_remote_events', 'agent_machines', 'agent_editions', 'agent_status'].some(name => m.tables[name] === t);
}

type Authority = { owner: string; version: string } | null;
const decisions = new WeakMap<Db, Promise<Authority>>();

export function designation(sql: Db, ctx: Context) {
  // The key is the transaction handle, never a pooled connection or client token.
  if (!decisions.has(sql)) decisions.set(sql, resolveDesignation(sql, ctx));
  return decisions.get(sql)!;
}

export async function resolveDesignation(sql: Db, ctx: Context): Promise<Authority> {
  const [subject] = await sql`
    SELECT a.id, o.id AS owner, o.npub AS owner_npub
    FROM flightdeck_pg_workspaces w
    JOIN flightdeck_pg_actors o ON o.npub=w.workspace_owner_npub
    JOIN flightdeck_pg_actors a ON a.npub=${ctx.actor} AND a.kind='agent'
    JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id AND m.workspace_id=w.id
    WHERE w.id=${ctx.workspace} AND w.app_npub=${ctx.app} AND a.id<>o.id`;
  if (!subject || ctx.device) return null;

  // lock_authority already stabilizes membership, permissions, channels and scopes.
  // Serialize the File head with platform writers without expanding runtime SQL grants.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.workspace}::uuid::text, 7047))`;
  const db = getDb();
  const meta = { kind:'assignment', schema_version:1, workspace_id:ctx.workspace, app_npub:ctx.app };
  const channels = await sql`
    SELECT c.id,c.created_by_actor_id FROM flightdeck_pg_channels c
    JOIN flightdeck_pg_scopes s ON s.workspace_id=c.workspace_id AND s.id=c.scope_id
    WHERE c.workspace_id=${ctx.workspace} AND c.kind='channel' AND s.kind<>'dm'
      AND c.archived_at IS NULL AND s.archived_at IS NULL
      AND c.metadata->>'system_key'='ambulando.chief_of_staff'
      AND c.metadata->'chief_of_staff' @> ${sql.json(meta)} LIMIT 2`;
  if (channels.length !== 1) return null;
  const [channel] = channels;
  if (!await safeAssignmentAcl(sql, ctx, channel.id, subject.owner)) return null;
  const files = await db`
    SELECT f.created_by_actor_id, f.updated_by_actor_id, v.created_by_actor_id AS writer,
           v.id, v.storage_object_id
    FROM flightdeck_pg_files f
    LEFT JOIN flightdeck_pg_file_versions v ON v.workspace_id=f.workspace_id AND v.file_id=f.id
      AND v.id=f.current_version_id AND v.storage_object_id=f.storage_object_id
    WHERE f.workspace_id=${ctx.workspace} AND f.channel_id=${channel.id}
      AND f.deleted_at IS NULL AND f.archived_at IS NULL
      AND f.metadata->'chief_of_staff' @> ${db.json(meta)} LIMIT 2`;
  const [file] = files;
  if (files.length !== 1 || !file.writer) return null;
  const authors = [channel.created_by_actor_id,file.created_by_actor_id,file.updated_by_actor_id,file.writer];
  if (authors.some(id => !id)) return null;
  const managers = await listFlightDeckPgActorsWithWorkspacePermission({
    workspaceId:ctx.workspace, appNpub:ctx.app, permission:'workspace.manage', actorIds:authors,
  }, sql);
  if (authors.some(id => id !== subject.owner && !managers.has(id))) return null;
  const [writer] = await sql`SELECT npub FROM flightdeck_pg_actors WHERE id=${file.writer}`;
  const object = await getStorageObjectContent(file.storage_object_id, db, 256 * 1024);
  if (!object?.row.completed_at ||
      object.row.content_type.split(';')[0].trim().toLowerCase() !== 'application/vnd.ambulando.chief-of-staff-assignment+json' ||
      createHash('sha256').update(object.bytes).digest('hex') !== object.row.sha256_hex) return null;
  let envelope;
  try { envelope = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(object.bytes)); }
  catch { return null; }
  const p = envelope?.payload;
  if (envelope?.envelope_version !== 1 || envelope.encryption?.mode !== 'none' ||
      p?.schema !== 'ambulando.chief_of_staff.assignment' || p.schema_version !== 1 ||
      p.workspace_id !== ctx.workspace || p.app_npub !== ctx.app || p.workspace_owner_npub !== subject.owner_npub ||
      !Number.isSafeInteger(p.assignment_revision) || p.assignment_revision < 1 ||
      p.updated_by_actor_id !== file.writer || p.updated_by_npub !== writer?.npub ||
      p.assigned_actor_id !== subject.id || p.assigned_npub !== ctx.actor) return null;
  return {owner:subject.owner, version:file.id};
}

// Channel permissions are stored one per row. Combine only within one principal.
async function safeAssignmentAcl(sql: Db, ctx: Context, channel: string, owner: string) {
  const grants = await sql`
    WITH RECURSIVE members(root,id) AS (
      SELECT id,id FROM flightdeck_pg_groups WHERE workspace_id=${ctx.workspace} AND kind='system'
      UNION
      SELECT m.root,e.child_group_id FROM members m JOIN flightdeck_pg_group_edges e
        ON e.parent_group_id=m.id AND e.workspace_id=${ctx.workspace}
    )
    SELECT principal_type,principal_actor_id,
      array_agg(permission) AS perms,
      ARRAY(SELECT DISTINCT gm.actor_id FROM members m JOIN flightdeck_pg_group_memberships gm
        ON gm.group_id=m.id AND gm.workspace_id=${ctx.workspace}
        WHERE m.root=g.principal_group_id) AS members
    FROM flightdeck_pg_permission_grants g
    WHERE workspace_id=${ctx.workspace} AND revoked_at IS NULL AND resource_type='channel' AND resource_channel_id=${channel}
    GROUP BY principal_type,principal_actor_id,principal_group_id`;
  const writers = new Set<string>();
  let complete = false;
  for (const g of grants) {
    if (!['actor','group'].includes(g.principal_type)) return false;
    if (!['file.write','channel.manage','channel.grants.manage'].some(p => g.perms.includes(p))) continue;
    const ids = g.principal_type === 'actor' ? [g.principal_actor_id] : g.members;
    if (!ids.length || ids.some((id:string) => !id)) return false;
    for (const id of ids) writers.add(id);
    if (['channel.read','file.read','file.write'].every(p => g.perms.includes(p))) complete = true;
  }
  if (!complete) return false;
  const managers = await listFlightDeckPgActorsWithWorkspacePermission({
    workspaceId:ctx.workspace, appNpub:ctx.app, permission:'workspace.manage', actorIds:[...writers],
  }, sql);
  return [...writers].every(id => id === owner || managers.has(id));
}

// The namespace transaction lock serializes these reads with machine changes.
export async function validDelegateEdition(sql: Db, workspace: string, editions: string, machines: string, data: any) {
  const p = data.payload;
  if (p?.schema !== 'ambulando.agent-edition.v1' || p.agent_id !== data.agent_id ||
      p.home_workspace_id !== workspace || !Number.isSafeInteger(p.revision_no) ||
      typeof p.machine_binding_id !== 'string') return false;
  const keys = [workspace, data.owner_id, data.agent_id];
  if (p.kind === 'edit') {
    if (p.revision_no < 2 || !p.base_edition_id) return false;
    const [base] = await sql.unsafe(`SELECT payload FROM ${editions}
      WHERE workspace_id=$1 AND owner_id=$2 AND agent_id=$3 AND id::text=$4 AND deleted_at IS NULL`,
      [...keys, p.base_edition_id]);
    const prior = base?.payload;
    return prior?.schema === p.schema && prior.agent_id === data.agent_id &&
      prior.home_workspace_id === workspace && prior.machine_binding_id === p.machine_binding_id &&
      prior.kind !== 'backup' && prior.revision_no === p.revision_no - 1;
  }
  if (p.kind !== 'create' || p.revision_no !== 1 || p.base_edition_id !== '') return false;
  const offers = await sql.unsafe(`SELECT payload FROM ${machines}
    WHERE workspace_id=$1 AND owner_id=$2 AND created_by_actor_id=$2 AND binding_id::text=$3
      AND deleted_at IS NULL LIMIT 2`, [workspace, data.owner_id, p.machine_binding_id]);
  const offer = offers[0]?.payload;
  if (offers.length !== 1 || offer?.schema !== 'ambulando.agent-machine.v1' ||
      offer.binding_id !== p.machine_binding_id || offer.offered !== true) return false;
  const existing = await sql.unsafe(`SELECT 1 FROM ${editions}
    WHERE workspace_id=$1 AND owner_id=$2 AND agent_id=$3 LIMIT 1`, keys);
  return existing.length === 0;
}
