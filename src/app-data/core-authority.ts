import { requireMemberCreationEngine } from './member-authority';
import { normalizeWorkspaceContext } from './workspace-context';
import { nip19 } from 'nostr-tools';
import { getDb } from '../db';
import { digest, fail, fields, readAliases, writeAliases } from './manifest';
import type { Db } from './connections';

export interface CoreAuthorityContext { workspace: string; app: string; actor: string }
export const coreReadAliases = ['resource.read', ...readAliases] as const;
export const coreWriteAliases = ['resource.write', ...writeAliases] as const;
export const CORE_RESOURCE_LIMIT = 1000;
export const CORE_RESOURCE_ACTOR_LIMIT = 100;
export const CORE_RESOURCE_GRANT_LIMIT = 256;
export const CORE_RESOURCE_MAX_DEPTH = 16;
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const version = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775806n;
function validateContext(ctx: CoreAuthorityContext) {
  normalizeWorkspaceContext(ctx);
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
/** Installation control-plane authority must not depend on an existing app.
 * Callers hold authority locks through commit; this assertion never returns a
 * boolean that a management caller could accidentally ignore. */
export async function requireCoreWorkspaceOwner(sql: Db, ctx: CoreAuthorityContext): Promise<void> {
  if (!await coreManage(sql, ctx)) fail('unavailable', 404);
}
function verbClass(verb: string): 'can_read' | 'can_write' | 'can_manage' | null {
  if ((coreReadAliases as readonly string[]).includes(verb)) return 'can_read';
  if ((coreWriteAliases as readonly string[]).includes(verb)) return 'can_write';
  if (verb === 'resource.manage') return 'can_manage';
  return null;
}
/** Only explicit ancestor grants inherit, and only across edges opting into the
 * requested permission. Ownership, workspace management and membership never inherit.
 * The bounded single-parent walk cannot turn hidden ancestor content into readable rows. */
function ancestors(sourceFilter: string, permissionParameter: string) {
  return `WITH RECURSIVE ancestors AS (
    SELECT r.id AS resource_id,r.id AS ancestor_id,r.parent_resource_id,r.inherit_permissions,
      0 AS depth,ARRAY[r.id] AS path,false AS cycle
    FROM nstack_app_resources r WHERE r.workspace_id=$1 AND r.app_npub=$2 ${sourceFilter}
    UNION ALL
    SELECT a.resource_id,p.id,p.parent_resource_id,p.inherit_permissions,a.depth+1,a.path||p.id,p.id=ANY(a.path)
    FROM ancestors a JOIN nstack_app_resources p ON p.workspace_id=$1 AND p.app_npub=$2 AND p.id=a.parent_resource_id
    WHERE ${permissionParameter}=ANY(a.inherit_permissions) AND a.depth<${CORE_RESOURCE_MAX_DEPTH} AND NOT a.cycle
  )`;
}
const permissionName = (column: string) => ({ can_read: 'read', can_write: 'write', can_manage: 'manage' }[column]!);
function permitted(column: string, actorParameter: string, permissionParameter: string) {
  return `(r.owner_actor_id=${actorParameter} OR EXISTS(SELECT 1 FROM ancestors a JOIN nstack_app_resource_grants g
    ON g.workspace_id=r.workspace_id AND g.app_npub=r.app_npub AND g.resource_id=a.ancestor_id
    WHERE a.resource_id=r.id AND g.${column} AND ((g.principal_type='actor' AND g.actor_id=${actorParameter})
      OR (g.principal_type='workspace' AND g.principal_id=r.workspace_id)
      OR (g.principal_type='group' AND EXISTS(SELECT 1 FROM flightdeck_pg_group_memberships m
        WHERE m.workspace_id=r.workspace_id AND m.group_id=g.group_id AND m.actor_id=${actorParameter})))))
    AND NOT EXISTS(SELECT 1 FROM ancestors a WHERE a.resource_id=r.id AND (a.cycle OR
      (a.depth=${CORE_RESOURCE_MAX_DEPTH} AND a.parent_resource_id IS NOT NULL AND ${permissionParameter}=ANY(a.inherit_permissions))))`;
}
export async function corePermission(sql: Db, ctx: CoreAuthorityContext, verb: string, resourceId?: string): Promise<boolean> {
  if (verb === 'workspace.manage') return coreManage(sql, ctx);
  const column = verbClass(verb);
  if (!column || !uuid(resourceId)) return false;
  const actor = await context(sql, ctx);
  if (!actor) return false;
  const [row] = await sql.unsafe(`${ancestors('AND r.id=$3', '$5')}
    SELECT 1 FROM nstack_app_resources r WHERE r.workspace_id=$1 AND r.app_npub=$2 AND r.id=$3
      AND ${permitted(column, '$4', '$5')}`, [ctx.workspace, ctx.app, resourceId, actor.actor_id, permissionName(column)]);
  return !!row;
}
export async function allowedCoreContainers(sql: Db, ctx: CoreAuthorityContext, verb: string): Promise<string[]> {
  const column = verbClass(verb), actor = await context(sql, ctx);
  if (!column || !actor) return [];
  const rows = await sql.unsafe(`${ancestors('', '$4')}
    SELECT r.id FROM nstack_app_resources r WHERE r.workspace_id=$1 AND r.app_npub=$2
      AND ${permitted(column, '$3', '$4')} ORDER BY r.id LIMIT ${CORE_RESOURCE_LIMIT + 1}`,
    [ctx.workspace, ctx.app, actor.actor_id, permissionName(column)]);
  if (rows.length > CORE_RESOURCE_LIMIT) fail('resource_limit', 409);
  return rows.map(row => row.id);
}
/** Internal control-plane helper; callers hold lockCoreAuthority through commit. */
export const coreResourceContext = context;
export async function bumpCoreAccess(sql: Db, ctx: CoreAuthorityContext) {
  await sql`INSERT INTO flightdeck_pg_record_clock(workspace_id) VALUES(${ctx.workspace}) ON CONFLICT DO NOTHING`;
  await sql`UPDATE flightdeck_pg_record_clock SET access_revision=access_revision+1 WHERE workspace_id=${ctx.workspace}`;
}
export function serializeCoreResource(row: any) { return { id: row.id, workspace_id: row.workspace_id, app_npub: row.app_npub, owner_actor_id: row.owner_actor_id, revision: String(row.revision), created_at: row.created_at, parent_resource_id: row.parent_resource_id ?? null, inherit_permissions: row.inherit_permissions ?? [], allow_member_private_children: Boolean(row.allow_member_private_children) }; }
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
  id=id.toLowerCase();
  fields(input, ['expected_revision']);
  if ((input as any).expected_revision !== '0') fail('bad_revision');
  return resourceTransaction(ctx, true, sql, async db => {
    await requireMemberCreationEngine(db);
    const actor = await context(db, ctx);
    const [prior] = await db`SELECT * FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${id}`;
    if (prior) {
      if(prior.owner_actor_id!==actor.actor_id)fail('unavailable',404);
      await requireCoreCreationParent(db,ctx,prior.parent_resource_id);
      return { resource: serializeCoreResource(prior), replayed: true };
    }
    await assertCoreResourceCapacity(db,ctx,actor.actor_id);
    const [created] = await db`INSERT INTO nstack_app_resources(workspace_id,app_npub,id,owner_actor_id)
      VALUES(${ctx.workspace},${ctx.app},${id},${actor.actor_id}) RETURNING *`;
    await bumpCoreAccess(db, ctx);
    return { resource: serializeCoreResource(created), replayed: false };
  });
}
/** Current parent authority is separate from new-resource ownership; root creation
 * grants no authority on any existing source resource or workspace control plane.
 * A parent resource opting into allow_member_private_children permits any member
 * with read access on that parent to create strictly non-inheriting self-owned
 * children without granting parent management or parent/manager read access. */
export async function requireCoreCreationParent(sql:Db,ctx:CoreAuthorityContext,parent:string|null,inheritPermissions:string[]=[]) {
  if(parent===null) return;
  if(await corePermission(sql,ctx,'resource.manage',parent)) return;
  if(inheritPermissions.length===0 && await corePermission(sql,ctx,'resource.read',parent)) {
    const [row]=await sql`SELECT allow_member_private_children FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${parent}`;
    if(row?.allow_member_private_children===true) return;
  }
  fail('unavailable',404);
}
export async function inspectMemberPrivateChildCapability(sql:Db) {
  const [col]=await sql`SELECT column_name,data_type,is_nullable FROM information_schema.columns
    WHERE table_schema='public' AND table_name='nstack_app_resources' AND column_name='allow_member_private_children'`;
  return col?.data_type==='boolean' && col?.is_nullable==='NO';
}
export async function assertCoreResourceCapacity(sql:Db,ctx:CoreAuthorityContext,actorId:string) {
  const [count]=await sql`SELECT count(*)::int AS total,count(*) FILTER(WHERE owner_actor_id=${actorId})::int AS own
    FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}`;
  if(count.total>=CORE_RESOURCE_LIMIT)fail('resource_limit',409);
  if(count.own>=CORE_RESOURCE_ACTOR_LIMIT&&!await coreManage(sql,ctx))fail('resource_actor_limit',409);
}
interface Grant { principal_type: 'actor' | 'group' | 'workspace'; principal_id: string; read: boolean; write: boolean; manage: boolean }
function grants(input: unknown): { expected_revision: string; grants: Grant[] } {
  fields(input, ['expected_revision', 'grants']);
  const body = input as any;
  if (!version(body.expected_revision) || body.expected_revision === '0') fail('bad_revision');
  if (!Array.isArray(body.grants) || body.grants.length > CORE_RESOURCE_GRANT_LIMIT) fail('grant_limit');
  const seen = new Set<string>();
  for (const grant of body.grants) {
    fields(grant, ['principal_type', 'principal_id', 'read', 'write', 'manage']);
    if (!['actor', 'group', 'workspace'].includes(grant.principal_type) || !uuid(grant.principal_id)
      || ['read', 'write', 'manage'].some(k => typeof grant[k] !== 'boolean') || !(grant.read || grant.write || grant.manage)) fail('bad_grant');
    const key = grant.principal_type + ':' + grant.principal_id.toLowerCase();
    if (seen.has(key)) fail('duplicate_grant');
    seen.add(key);
  }
  return { expected_revision: body.expected_revision, grants: body.grants.map((g: Grant) => ({ ...g, principal_id: g.principal_id.toLowerCase() })).sort((a: Grant, b: Grant) => (a.principal_type + a.principal_id).localeCompare(b.principal_type + b.principal_id)) };
}
export async function replaceCoreResourceGrants(ctx: CoreAuthorityContext, id: string, input: unknown, sql: Db = getDb()) {
  return resourceTransaction(ctx, true, sql, db => replaceCoreResourceGrantsInTransaction(db, ctx, id, input));
}
/** Internal typed operation; never opens another transaction or accepts SQL. */
export async function replaceCoreResourceGrantsInTransaction(db: Db, ctx: CoreAuthorityContext, id: string, input: unknown) {
  if (!uuid(id)) fail('bad_resource');
  const body = grants(input), checksum = digest(body);
    if (!await corePermission(db, ctx, 'resource.manage', id)) fail('unavailable', 404);
    const [prior] = await db`SELECT * FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${id}`;
    if (String(prior.revision) !== body.expected_revision) {
      if (BigInt(prior.revision) === BigInt(body.expected_revision) + 1n && prior.last_change_hash === checksum) return { resource: serializeCoreResource(prior), replayed: true };
      fail('resource_conflict', 409);
    }
    for (const grant of body.grants) {
      const found = grant.principal_type === 'actor'
        ? await db`SELECT 1 FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${ctx.workspace} AND actor_id=${grant.principal_id}`
        : grant.principal_type==='workspace' ? (grant.principal_id===ctx.workspace?[{allowed:true}]:[])
        : await db`SELECT 1 FROM flightdeck_pg_groups WHERE workspace_id=${ctx.workspace} AND id=${grant.principal_id}`;
      if (!found.length) fail('unavailable', 404);
    }
    await db`DELETE FROM nstack_app_resource_grants WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND resource_id=${id}`;
    for (const grant of body.grants) await db`INSERT INTO nstack_app_resource_grants(workspace_id,app_npub,resource_id,principal_type,principal_id,actor_id,group_id,can_read,can_write,can_manage)
      VALUES(${ctx.workspace},${ctx.app},${id},${grant.principal_type},${grant.principal_id},${grant.principal_type === 'actor' ? grant.principal_id : null},${grant.principal_type === 'group' ? grant.principal_id : null},${grant.read},${grant.write},${grant.manage})`;
    const [updated] = await db`UPDATE nstack_app_resources SET revision=revision+1,last_change_hash=${checksum}
      WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${id} RETURNING *`;
    await bumpCoreAccess(db, ctx);
    return { resource: serializeCoreResource(updated), replayed: false };
}
export async function readCoreResource(ctx: CoreAuthorityContext, id: string, sql: Db = getDb()) {
  if (!uuid(id)) fail('bad_resource');
  return resourceTransaction(ctx, false, sql, async db => {
    if (!await corePermission(db, ctx, 'resource.read', id)) fail('unavailable', 404);
    const [row] = await db`SELECT * FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${id}`;
    return { resource: {...serializeCoreResource(row),effective_permissions:{read:true,write:await corePermission(db,ctx,'resource.write',id),manage:await corePermission(db,ctx,'resource.manage',id)}} };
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
    return { resource: serializeCoreResource(row), grants: entries };
  });
}

/** Negotiation checks the installed cross-namespace backstop, not just the new
 * application code. Workspace audience remains explicit and membership-bound. */
export async function inspectWorkspaceResourcePrincipal(sql:Db) {
 const [present]=await sql`SELECT to_regclass('public.nstack_app_resource_grants')::text AS grants`;
 if(!present?.grants)return false;
 const constraints=await sql`SELECT conname,convalidated,pg_get_constraintdef(oid) AS definition FROM pg_constraint
  WHERE conrelid='public.nstack_app_resource_grants'::regclass AND conname IN ('core_resource_principal_types','core_resource_principal_scope')`;
 return constraints.length===2&&constraints.every(c=>c.convalidated&&c.definition.includes('workspace'))&&
  constraints.some(c=>c.conname==='core_resource_principal_scope'&&c.definition.includes('principal_id = workspace_id')&&c.definition.includes('actor_id IS NULL')&&c.definition.includes('group_id IS NULL'));
}
