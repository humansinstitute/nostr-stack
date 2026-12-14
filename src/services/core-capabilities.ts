import { multipartCapability } from '../app-data/multipart';
import { inspectMemberAuthority } from '../app-data/member-authority';
import { inspectPrivateObjectStorage } from '../app-data/resource-storage';
import { inspectMemberPrivateChildCapability, inspectWorkspaceResourcePrincipal } from '../app-data/core-authority';
import { verifyEditSessionEngine } from '../app-data/edit-sessions';
import { canonicalWorkspaceId } from '../app-data/workspace-context';
import { inspectCoreResourceHierarchy } from '../app-data/core-resource-transactions';
import { connection, verifyRole, type Db } from '../app-data/connections';
import { fail } from '../app-data/manifest';
import { verifyRevisionHistoryEngine } from '../app-data/revision-history';

/** Authenticated infrastructure negotiation before any app is registered. No DDL,
 * app-specific release data or permission grant is performed by this operation. */
export async function coreCapabilities(workspace:string,actor:string) {
 workspace=canonicalWorkspaceId(workspace);
 return connection().begin(async tx=>{
  const sql=tx as unknown as Db;await verifyRole(sql);await sql`SELECT nstack_app.lock_authority()`;
  const [member]=await sql`SELECT 1 FROM flightdeck_pg_workspaces w
   JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=w.id
   JOIN flightdeck_pg_actors a ON a.id=m.actor_id WHERE w.id=${workspace} AND w.app_npub IS NULL AND a.npub=${actor}`;
  if(!member)fail('unavailable',404);
  const [tables]=await sql`SELECT to_regclass('nstack_app.installation_approvals')::text AS approvals,
   to_regclass('nstack_app_resources')::text AS resources,to_regclass('nstack_app_resource_grants')::text AS grants,
   to_regclass('nstack_app_resource_objects')::text AS objects,to_regclass('nstack_core_authority_revisions')::text AS authority`;
  const [engine]=await sql`SELECT to_regprocedure('nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean)')::text AS writer`;
  let history=false;
  try {await verifyRevisionHistoryEngine(sql);history=true;}catch(e:any){if(e?.code!=='revision_history_unavailable')throw e;}
  let editSessions=false;try{await verifyEditSessionEngine(sql);editSessions=true;}catch(e:any){if(e?.code!=='edit_sessions_unavailable')throw e;}
  const hierarchy=await inspectCoreResourceHierarchy(sql);
  const objects=await inspectPrivateObjectStorage(sql);
  const memberAuthority=await inspectMemberAuthority(sql);
  const features=[
   {id:'app-installation.v1',version:1,ready:!!tables.approvals&&!!engine.writer},
   {id:'app-resource-workspace-principal.v1',version:1,ready:await inspectWorkspaceResourcePrincipal(sql)},
   {id:'app-member-resource-create.v1',version:1,ready:memberAuthority.member&&hierarchy.ready},
   {id:'app-member-private-child.v1',version:1,ready:memberAuthority.member&&hierarchy.ready&&await inspectMemberPrivateChildCapability(sql)},
   {id:'app-resource-manage-policy.v1',version:1,ready:memberAuthority.manager&&editSessions},
   {id:'app-resources.v1',version:1,ready:!!tables.resources&&!!tables.grants},
   {id:'app-resource-hierarchy.v1',version:1,ready:hierarchy.ready},
   {id:'app-edit-sessions.v1',version:1,ready:editSessions},
   {id:'app-creator-bound-references.v1',version:1,ready:editSessions&&!!engine.writer},
   {id:'app-row-history.v1',version:1,ready:history},
   {id:'app-signed-envelopes.v1',version:1,ready:!!engine.writer},
   {id:'app-resource-storage.v1',version:1,ready:!!tables.objects&&!!tables.resources&&!!engine.writer},
   {id:'app-owner-storage.v1',version:1,ready:objects.owner&&!!engine.writer},
   {id:'app-object-publication.v1',version:1,ready:objects.publication&&hierarchy.ready&&editSessions&&!!engine.writer},
   {id:'workspace-authority.v1',version:1,ready:!!tables.authority},
  ];
  const multipart=await multipartCapability(workspace);
  const [sizeConstraint]=await sql`SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.nstack_app_resource_objects')
   AND conname='resource_object_size_v2' AND convalidated`;
  multipart.ready=!!(multipart.ready&&tables.objects&&tables.resources&&engine.writer&&objects.owner&&sizeConstraint);
  return {contract:'nstack-core-capabilities-v1',workspace_id:workspace,ready:features.every(f=>f.ready),features:[...features,multipart],
   limits:{app_tables:100,resource_count:1000,resources_per_member:100,resources_per_workspace_owner:1000,resource_grants:256,atomic_rows:100,object_bytes:8388608},
   resource_inheritance:hierarchy.ready,private_content_encryption:false};
 });
}
