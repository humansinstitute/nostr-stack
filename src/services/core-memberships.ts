import { canonicalWorkspaceId } from '../app-data/workspace-context';
import { nip19 } from 'nostr-tools';
import { getDb } from '../db';
import { digest, fail, fields } from '../app-data/manifest';

type Db = ReturnType<typeof getDb>;
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const decimal = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775806n;
export const CORE_AUTHORITY_LIMIT = 1000;
export const CORE_AUTHORITY_OP_LIMIT = 100;
type AddMember = { kind: 'add_member'; npub: string; actor_kind: 'human' | 'agent' };
type Member = { kind: 'remove_member'; npub: string };
type CreateGroup = { kind: 'create_group'; group_id: string; name: string };
type GroupMember = { kind: 'add_group_member' | 'remove_group_member'; group_id: string; npub: string };
export type CoreAuthorityOp = AddMember | Member | CreateGroup | GroupMember;
export interface CoreAuthorityChange { expected_revision: string; client_mutation_id: string; ops: CoreAuthorityOp[] }
function identity(value: unknown): asserts value is string {
  if (typeof value !== 'string') fail('bad_identity');
  try { const d = nip19.decode(value); if (d.type !== 'npub' || nip19.npubEncode(d.data) !== value) fail('bad_identity'); }
  catch { fail('bad_identity'); }
}
export function validateCoreAuthorityChange(input: unknown): CoreAuthorityChange {
  fields(input, ['expected_revision', 'client_mutation_id', 'ops']);
  const body = input as CoreAuthorityChange;
  if (!decimal(body.expected_revision) || !uuid(body.client_mutation_id)) fail('bad_authority_change');
  if (!Array.isArray(body.ops) || !body.ops.length || body.ops.length > CORE_AUTHORITY_OP_LIMIT) fail('authority_operation_limit');
  for (const op of body.ops) {
    switch (op?.kind) {
      case 'add_member':
        fields(op, ['kind', 'npub', 'actor_kind']); identity(op.npub);
        if (!['human', 'agent'].includes(op.actor_kind)) fail('bad_actor_kind');
        break;
      case 'remove_member': fields(op, ['kind', 'npub']); identity(op.npub); break;
      case 'create_group':
        fields(op, ['kind', 'group_id', 'name']);
        if (!uuid(op.group_id) || typeof op.name !== 'string' || !op.name.trim() || op.name.length > 128 || op.name.includes('\0') || !op.name.isWellFormed()) fail('bad_group');
        break;
      case 'add_group_member': case 'remove_group_member':
        fields(op, ['kind', 'group_id', 'npub']);
        if (!uuid(op.group_id)) fail('bad_group'); identity(op.npub);
        break;
      default: fail('bad_authority_operation');
    }
  }
  return body;
}
async function lock(sql: Db, write: boolean) {
  // Same public table order as resource/row/download admission. No application
  // registration or application schema is needed to manage the workspace.
  await sql.unsafe(`LOCK TABLE flightdeck_pg_workspaces,flightdeck_pg_actors,flightdeck_pg_workspace_memberships,flightdeck_pg_groups,flightdeck_pg_group_memberships,flightdeck_pg_group_edges IN ${write ? 'SHARE ROW EXCLUSIVE' : 'SHARE'} MODE`);
}
async function authorize(sql: Db, workspace: string, signer: string, owner: boolean) {
  if (!uuid(workspace)) fail('bad_workspace'); identity(signer);
  const [row] = await sql`SELECT w.workspace_owner_npub,a.id AS actor_id FROM flightdeck_pg_workspaces w
    JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=w.id JOIN flightdeck_pg_actors a ON a.id=m.actor_id
    WHERE w.id=${workspace} AND w.app_npub IS NULL AND a.npub=${signer}`;
  if (!row || owner && row.workspace_owner_npub !== signer) fail('unavailable', 404);
  return row;
}
async function revision(sql: Db, workspace: string) {
  const [row] = await sql`SELECT revision::text AS value FROM nstack_core_authority_revisions WHERE workspace_id=${workspace}`;
  return row?.value ?? '0';
}
async function member(sql: Db, workspace: string, npub: string) {
  const [row] = await sql`SELECT a.id,a.kind,m.role FROM flightdeck_pg_actors a JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id
    WHERE m.workspace_id=${workspace} AND a.npub=${npub}`;
  return row;
}
async function group(sql: Db, workspace: string, id: string) {
  const [row] = await sql`SELECT g.id,g.name,g.kind,managed.id IS NOT NULL AS membership_managed
    FROM flightdeck_pg_groups g LEFT JOIN flightdeck_pg_managed_groups managed USING (workspace_id,id)
    WHERE g.workspace_id=${workspace} AND g.id=${id}`;
  return row;
}
async function bounded(sql: Db, workspace: string) {
  const [counts] = await sql`SELECT (SELECT count(*) FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspace})::int AS members,
    (SELECT count(*) FROM flightdeck_pg_groups WHERE workspace_id=${workspace})::int AS groups,
    (SELECT count(*) FROM flightdeck_pg_group_memberships WHERE workspace_id=${workspace})::int AS links`;
  if ([counts.members, counts.groups, counts.links].some(n => n > CORE_AUTHORITY_LIMIT)) fail('authority_capacity_limit', 409);
}
export async function readCoreAuthority(workspace: string, signer: string, sql: Db = getDb()) {
  workspace=canonicalWorkspaceId(workspace);
  return sql.begin(async tx => {
    const db = tx as unknown as Db;
    await lock(db, false); await authorize(db, workspace, signer, false); await bounded(db, workspace);
    const members = await db`SELECT a.id AS actor_id,a.npub,a.kind,m.role FROM flightdeck_pg_workspace_memberships m
      JOIN flightdeck_pg_actors a ON a.id=m.actor_id WHERE m.workspace_id=${workspace} ORDER BY a.npub LIMIT ${CORE_AUTHORITY_LIMIT}`;
    const groups = await db`SELECT id,name,kind FROM flightdeck_pg_groups WHERE workspace_id=${workspace} ORDER BY id LIMIT ${CORE_AUTHORITY_LIMIT}`;
    const group_memberships = await db`SELECT group_id,actor_id FROM flightdeck_pg_group_memberships WHERE workspace_id=${workspace}
      ORDER BY group_id,actor_id LIMIT ${CORE_AUTHORITY_LIMIT}`;
    return { workspace_id: workspace, revision: await revision(db, workspace), members, groups, group_memberships };
  });
}
export async function changeCoreAuthority(workspace: string, signer: string, input: unknown, sql: Db = getDb()) {
  workspace=canonicalWorkspaceId(workspace);
  const body = validateCoreAuthorityChange(input), checksum = digest(input);
  return sql.begin(async tx => {
    const db = tx as unknown as Db;
    await lock(db, true);
    const actor = await authorize(db, workspace, signer, true);
    const [receipt] = await db`SELECT request_sha256,result FROM nstack_core_authority_receipts
      WHERE workspace_id=${workspace} AND actor_id=${actor.actor_id} AND client_mutation_id=${body.client_mutation_id}`;
    if (receipt) { if (receipt.request_sha256 !== checksum) fail('authority_mutation_reused', 409); return { ...receipt.result, replayed: true }; }
    if (await revision(db, workspace) !== body.expected_revision) fail('authority_conflict', 409);
    for (const op of body.ops) {
      if (op.kind === 'add_member') {
        const [known] = await db`SELECT id,kind FROM flightdeck_pg_actors WHERE npub=${op.npub}`;
        if (known && known.kind !== op.actor_kind) fail('actor_kind_conflict', 409);
        const [target] = known ? [known] : await db`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${op.npub},${op.actor_kind}) RETURNING id`;
        await db`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id)
          VALUES(${workspace},${target.id},'member',${actor.actor_id}) ON CONFLICT(workspace_id,actor_id) DO NOTHING`;
      } else if (op.kind === 'remove_member') {
        if (op.npub === actor.workspace_owner_npub) fail('workspace_owner_removal_forbidden', 409);
        const target = await member(db, workspace, op.npub);
        if (target) {
          const [resource] = await db`SELECT 1 FROM nstack_app_resources WHERE workspace_id=${workspace} AND owner_actor_id=${target.id} LIMIT 1`;
          if (resource) fail('resource_ownership_transfer_required', 409);
          await db`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspace} AND actor_id=${target.id}`;
        }
      } else if (op.kind === 'create_group') {
        const prior = await group(db, workspace, op.group_id);
        if (prior) { if (prior.name !== op.name.trim() || prior.kind !== 'custom') fail('group_identity_conflict', 409); }
        else await db`INSERT INTO flightdeck_pg_groups(id,workspace_id,name,kind,created_by_actor_id)
          VALUES(${op.group_id},${workspace},${op.name.trim()},'custom',${actor.actor_id})`;
      } else {
        const targetGroup = await group(db, workspace, op.group_id);
        if (!targetGroup) fail('unavailable', 404);
        if (targetGroup.membership_managed) fail('system_group_managed', 409);
        const target = await member(db, workspace, op.npub);
        if (!target) fail('unavailable', 404);
        if (op.kind === 'add_group_member') await db`INSERT INTO flightdeck_pg_group_memberships(workspace_id,group_id,actor_id,created_by_actor_id)
          VALUES(${workspace},${op.group_id},${target.id},${actor.actor_id}) ON CONFLICT DO NOTHING`;
        else await db`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id=${workspace} AND group_id=${op.group_id} AND actor_id=${target.id}`;
      }
      await bounded(db, workspace);
    }
    const result = { workspace_id: workspace, revision: await revision(db, workspace), client_mutation_id: body.client_mutation_id, applied_operations: body.ops.length, replayed: false };
    await db`INSERT INTO nstack_core_authority_receipts(workspace_id,actor_id,client_mutation_id,request_sha256,result)
      VALUES(${workspace},${actor.actor_id},${body.client_mutation_id},${checksum},${db.json(result)})`;
    return result;
  });
}
