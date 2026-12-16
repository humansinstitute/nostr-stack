import { supportsDeviceProfile } from '../apps/execution-profiles';
import type { Db } from './connections';
import type { Context } from './service';
import { fail, digest, readAliases } from './manifest';

export const deny = ():never => fail('unavailable',404);
export const uuid = (s:unknown):s is string => typeof s==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
export type DeviceAuthority = {id:string; grants:Map<string,Set<string>>};

// Called under lock_authority and the namespace lock. Never use a platform
// actor, workspace role, direct user grant or agent delegation for this key.
export async function deviceProfile(sql:Db,ctx:Context,w:any) {
  if(!w?.app_npub) return deny();
  const [state]=await sql`SELECT version,checksum,manifest FROM nstack_app.manifests
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved
    AND nstack_app.standard_execution_workspace(${ctx.workspace})
    ORDER BY version DESC LIMIT 1`;
  if(!state || digest(state.manifest)!==state.checksum ||
     state.manifest.version!==state.version || (ctx.device && ctx.deviceManifest!==state.checksum) ||
     !supportsDeviceProfile(state.manifest.app_slug,state.version,state.checksum)) return deny();
  ctx.readVersion=state.version;
}

export async function deviceAuthority(sql:Db,ctx:Context,id:string) {
  const [row]=await sql`SELECT * FROM nstack_app.device_directory d WHERE id=${id}
    AND workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND NOT revoked
    AND NOT EXISTS (SELECT FROM flightdeck_pg_actors WHERE npub=d.signer_npub)`;
  if(!row) return deny();
  const grants=new Map<string,Set<string>>();
  const permissions=await sql`WITH RECURSIVE effective(id) AS (
    SELECT id FROM flightdeck_pg_groups WHERE workspace_id=${ctx.workspace} AND id=ANY(${row.groups}::uuid[])
    UNION SELECT parent_group_id FROM flightdeck_pg_group_edges e JOIN effective g ON g.id=e.child_group_id
    WHERE e.workspace_id=${ctx.workspace})
    SELECT DISTINCT c.id,p.permission FROM flightdeck_pg_permission_grants p
    JOIN flightdeck_pg_permission_definitions def ON def.permission=p.permission AND def.resource_type='channel'
    JOIN effective g ON g.id=p.principal_group_id
    JOIN flightdeck_pg_channels c ON c.workspace_id=p.workspace_id AND c.id=p.resource_channel_id
    WHERE p.workspace_id=${ctx.workspace} AND p.principal_type='group' AND p.resource_type='channel'
    AND c.archived_at IS NULL AND p.revoked_at IS NULL ORDER BY c.id,p.permission`;
  for(const {id,permission} of permissions) {
    if(!grants.has(id)) grants.set(id,new Set());
    grants.get(id)!.add(permission);
  }
  return {row,authority:{id,grants}};
}

export function permitted(device:DeviceAuthority,channel:string|undefined,verb:string) {
  if(!channel || !(readAliases.includes(verb)||verb==='channel.write')) return false;
  const grants=device.grants.get(channel);
  return !!grants?.has('channel.read') && grants.has(verb);
}

export async function workspaceBinding(sql:Db,ctx:Context,w:any,id:string,channel:string) {
  await deviceProfile(sql,ctx,w);
  const {row,authority}=await deviceAuthority(sql,ctx,id);
  if(!permitted(authority,channel,'channel.read') || (ctx.device && ctx.device.id!==id)) return deny();
  const {public_key,verified_fingerprint,device_suite}=row.enrollment;
  return {intent:{action:'enroll',channel_id:channel,executor_id:id,public_key,verified_fingerprint,device_suite}};
}
