import { nip19 } from 'nostr-tools';
import { getDb } from '../db';
import { digest, fail, fields, readAliases, writeAliases } from './manifest';
import type { Db } from './connections';

export interface CoreAuthorityContext { workspace: string; app: string; actor: string }
export const coreReadAliases = ['resource.read', ...readAliases] as const;
export const coreWriteAliases = ['resource.write', ...writeAliases] as const;
export const CORE_RESOURCE_LIMIT = 1000;
export const CORE_RESOURCE_GRANT_LIMIT = 256;
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const version = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775806n;
function validateContext(ctx: CoreAuthorityContext) {
  if (!uuid(ctx.workspace)) fail('bad_workspace');
  for (const identity of [ctx.app, ctx.actor]) {
    try { const decoded = nip19.decode(identity); if (decoded.type !== 'npub' || nip19.npubEncode(decoded.data) !== identity) fail('bad_identity'); }
    catch { fail('bad_identity'); }
  }
}
/** Must be held through the authorized row/storage operation's commit. Mutations
 * use a stronger resource lock from the start, avoiding concurrent lock upgrades. */
export async function lockCoreAuthority(sql: Db, mutateResources = false) {
  await sql.unsafe(`LOCK TABLE flightdeck_pg_workspaces,flightdeck_pg_actors,flightdeck_pg_workspace_memberships,flightdeck_pg_groups,flightdeck_pg_group_memberships,flightdeck_pg_group_edges,nstack_app.registrations IN SHARE MODE`);
  await sql.unsafe(`LOCK TABLE nstack_app_resources,nstack_app_resource_grants IN ${mutateResources ? 'SHARE ROW EXCLUSIVE' : 'SHARE'} MODE`);
}
async function context(sql: Db, ctx: CoreAuthorityContext, registered = true) {
  validateContext(ctx);
  const [row] = await sql`SELECT w.workspace_owner_npub,a.id AS actor_id FROM flightdeck_pg_workspaces w
    JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=w.id
    JOIN flightdeck_pg_actors a ON a.id=m.actor_id
    WHERE w.id=${ctx.workspace} AND w.app_npub IS NULL AND a.npub=${ctx.actor}
      AND (NOT ${registered} OR EXISTS(SELECT 1 FROM nstack_app.registrations app WHERE app.workspace_id=w.id AND app.app_npub=${ctx.app}))`;
  return row;
}
/** Workspace management is never granted by app resource ACLs. */
export async function coreManage(sql: Db, ctx: CoreAuthorityContext): Promise<boolean> {
  const row = await context(sql, ctx, false);
  return !!row && row.workspace_owner_npub === ctx.actor;
}
function verbClass(verb: string): 'can_read' | 'can_write' | 'can_manage' | null {
  if ((coreReadAliases as readonly string[]).includes(verb)) return 'can_read';
  if ((coreWriteAliases as readonly string[]).includes(verb)) return 'can_write';
  if (verb === 'resource.manage') return 'can_manage';
  return null;
}
/** Flat resources and direct group memberships only. No app namespace, workspace
 * membership, legacy channel UUID or foreign resource implies resource access. */
export async function corePermission(sql: Db, ctx: CoreAuthorityContext, verb: string, resourceId?: string): Promise<boolean> {
  if (verb === 'workspace.manage') return coreManage(sql, ctx);
  const column = verbClass(verb);
  if (!column || !uuid(resourceId)) return false;
  const actor = await context(sql, ctx);
  if (!actor) return false;
  const [row] = await sql.unsafe(`SELECT 1 FROM nstack_app_resources r WHERE r.workspace_id=$1 AND r.app_npub=$2 AND r.id=$3
    AND (r.owner_actor_id=$4 OR EXISTS(SELECT 1 FROM nstack_app_resource_grants g
      WHERE g.workspace_id=r.workspace_id AND g.app_npub=r.app_npub AND g.resource_id=r.id AND g.${column}
      AND ((g.principal_type='actor' AND g.actor_id=$4) OR (g.principal_type='group' AND EXISTS(
        SELECT 1 FROM flightdeck_pg_group_memberships m WHERE m.workspace_id=r.workspace_id AND m.group_id=g.group_id AND m.actor_id=$4)))))`,
    [ctx.workspace, ctx.app, resourceId, actor.actor_id]);
  return !!row;
}
export async function allowedCoreContainers(sql: Db, ctx: CoreAuthorityContext, verb: string): Promise<string[]> {
  const column = verbClass(verb), actor = await context(sql, ctx);
  if (!column || !actor) return [];
  const rows = await sql.unsafe(`SELECT r.id FROM nstack_app_resources r WHERE r.workspace_id=$1 AND r.app_npub=$2
    AND (r.owner_actor_id=$3 OR EXISTS(SELECT 1 FROM nstack_app_resource_grants g
      WHERE g.workspace_id=r.workspace_id AND g.app_npub=r.app_npub AND g.resource_id=r.id AND g.${column}
      AND ((g.principal_type='actor' AND g.actor_id=$3) OR (g.principal_type='group' AND EXISTS(
        SELECT 1 FROM flightdeck_pg_group_memberships m WHERE m.workspace_id=r.workspace_id AND m.group_id=g.group_id AND m.actor_id=$3)))))
    ORDER BY r.id LIMIT ${CORE_RESOURCE_LIMIT + 1}`, [ctx.workspace, ctx.app, actor.actor_id]);
  if (rows.length > CORE_RESOURCE_LIMIT) fail('resource_limit', 409);
  return rows.map(row => row.id);
}
async function bump(sql: Db, ctx: CoreAuthorityContext) {
  await sql`INSERT INTO flightdeck_pg_record_clock(workspace_id) VALUES(${ctx.workspace}) ON CONFLICT DO NOTHING`;
  await sql`UPDATE flightdeck_pg_record_clock SET access_revision=access_revision+1 WHERE workspace_id=${ctx.workspace}`;
}
function resource(row: any) { return { id: row.id, workspace_id: row.workspace_id, app_npub: row.app_npub, owner_actor_id: row.owner_actor_id, revision: String(row.revision), created_at: row.created_at }; }
async function resourceTransaction<T>(ctx: CoreAuthorityContext, write: boolean, sql: Db, run: (tx: Db) => Promise<T>): Promise<T> {
  validateContext(ctx);
  return sql.begin(async tx => {
    const db = tx as unknown as Db;
    await lockCoreAuthority(db, write);
    if (!await context(db, ctx)) fail('unavailable', 404);
    return run(db);
  }) as unknown as Promise<T>;
}
export async function createCoreResource(ctx: CoreAuthorityContext, id: string, input: unknown, sql: Db = getDb()) {
  if (!uuid(id)) fail('bad_resource');
  fields(input, ['expected_revision']);
  if ((input as any).expected_revision !== '0') fail('bad_revision');
  return resourceTransaction(ctx, true, sql, async db => {
    if (!await coreManage(db, ctx)) fail('unavailable', 404);
    const actor = await context(db, ctx);
    const [prior] = await db`SELECT * FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${id}`;
    if (prior) return { resource: resource(prior), replayed: true };
    const [count] = await db`SELECT count(*)::int AS n FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}`;
    if (count.n >= CORE_RESOURCE_LIMIT) fail('resource_limit', 409);
    const [created] = await db`INSERT INTO nstack_app_resources(workspace_id,app_npub,id,owner_actor_id)
      VALUES(${ctx.workspace},${ctx.app},${id},${actor.actor_id}) RETURNING *`;
    await bump(db, ctx);
    return { resource: resource(created), replayed: false };
  });
}
interface Grant { principal_type: 'actor' | 'group'; principal_id: string; read: boolean; write: boolean; manage: boolean }
function grants(input: unknown): { expected_revision: string; grants: Grant[] } {
  fields(input, ['expected_revision', 'grants']);
  const body = input as any;
  if (!version(body.expected_revision) || body.expected_revision === '0') fail('bad_revision');
  if (!Array.isArray(body.grants) || body.grants.length > CORE_RESOURCE_GRANT_LIMIT) fail('grant_limit');
  const seen = new Set<string>();
  for (const grant of body.grants) {
    fields(grant, ['principal_type', 'principal_id', 'read', 'write', 'manage']);
    if (!['actor', 'group'].includes(grant.principal_type) || !uuid(grant.principal_id)
      || ['read', 'write', 'manage'].some(k => typeof grant[k] !== 'boolean') || !(grant.read || grant.write || grant.manage)) fail('bad_grant');
    const key = grant.principal_type + ':' + grant.principal_id.toLowerCase();
    if (seen.has(key)) fail('duplicate_grant');
    seen.add(key);
  }
  return { expected_revision: body.expected_revision, grants: body.grants.map((g: Grant) => ({ ...g, principal_id: g.principal_id.toLowerCase() })).sort((a: Grant, b: Grant) => (a.principal_type + a.principal_id).localeCompare(b.principal_type + b.principal_id)) };
}
export async function replaceCoreResourceGrants(ctx: CoreAuthorityContext, id: string, input: unknown, sql: Db = getDb()) {
  if (!uuid(id)) fail('bad_resource');
  const body = grants(input), checksum = digest(body);
  return resourceTransaction(ctx, true, sql, async db => {
    if (!await corePermission(db, ctx, 'resource.manage', id)) fail('unavailable', 404);
    const [prior] = await db`SELECT * FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${id}`;
    if (String(prior.revision) !== body.expected_revision) {
      if (BigInt(prior.revision) === BigInt(body.expected_revision) + 1n && prior.last_change_hash === checksum) return { resource: resource(prior), replayed: true };
      fail('resource_conflict', 409);
    }
    for (const grant of body.grants) {
      const found = grant.principal_type === 'actor'
        ? await db`SELECT 1 FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${ctx.workspace} AND actor_id=${grant.principal_id}`
        : await db`SELECT 1 FROM flightdeck_pg_groups WHERE workspace_id=${ctx.workspace} AND id=${grant.principal_id}`;
      if (!found.length) fail('unavailable', 404);
    }
    await db`DELETE FROM nstack_app_resource_grants WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND resource_id=${id}`;
    for (const grant of body.grants) await db`INSERT INTO nstack_app_resource_grants(workspace_id,app_npub,resource_id,principal_type,principal_id,actor_id,group_id,can_read,can_write,can_manage)
      VALUES(${ctx.workspace},${ctx.app},${id},${grant.principal_type},${grant.principal_id},${grant.principal_type === 'actor' ? grant.principal_id : null},${grant.principal_type === 'group' ? grant.principal_id : null},${grant.read},${grant.write},${grant.manage})`;
    const [updated] = await db`UPDATE nstack_app_resources SET revision=revision+1,last_change_hash=${checksum}
      WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${id} RETURNING *`;
    await bump(db, ctx);
    return { resource: resource(updated), replayed: false };
  });
}
export async function readCoreResource(ctx: CoreAuthorityContext, id: string, sql: Db = getDb()) {
  if (!uuid(id)) fail('bad_resource');
  return resourceTransaction(ctx, false, sql, async db => {
    if (!await corePermission(db, ctx, 'resource.read', id)) fail('unavailable', 404);
    const [row] = await db`SELECT * FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${id}`;
    return { resource: resource(row) };
  });
}
export async function readCoreResourceGrants(ctx: CoreAuthorityContext, id: string, sql: Db = getDb()) {
  if (!uuid(id)) fail('bad_resource');
  return resourceTransaction(ctx, false, sql, async db => {
    if (!await corePermission(db, ctx, 'resource.manage', id)) fail('unavailable', 404);
    const [row] = await db`SELECT * FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${id}`;
    const entries = await db`SELECT principal_type,principal_id,can_read AS read,can_write AS write,can_manage AS manage
      FROM nstack_app_resource_grants WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND resource_id=${id}
      ORDER BY principal_type,principal_id LIMIT ${CORE_RESOURCE_GRANT_LIMIT + 1}`;
    if (entries.length > CORE_RESOURCE_GRANT_LIMIT) fail('grant_limit', 409);
    return { resource: resource(row), grants: entries };
  });
}
