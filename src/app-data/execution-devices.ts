import { connection, type Db, verifyRole } from './connections';
import { getDb } from '../db';
import { hostingWriteBlock } from '../services/hosting-billing';
import { canonicalWorkspaceId } from './workspace-context';
import type { V4StorageObject } from '../types';
import { createHash, randomBytes } from 'node:crypto';
import { nip19, verifyEvent, type Event } from 'nostr-tools';
import { fields, fail, digest } from './manifest';
import { lockAppContext, permission, transaction, query, read, sync, type Context } from './service';
import { authenticate, execution } from './execution';
import { executionAdmission } from './execution-admission';
import { executionStepData } from './execution-step-data';
import { executionStorage } from './execution-storage';
import { deny, deviceProfile, permitted, uuid } from './device-authority';
import { resolveFlightDeckPgDoc, resolveFlightDeckPgFile, serializeFlightDeckPgFile, serializeFlightDeckPgDoc } from '../services/flightdeck-pg-api';
import { resolveFlightDeckPgStorageLink } from '../services/flightdeck-pg-storage-access';
import { getStorageObjectContent } from '../services/storage';

type Enrollment={action:'enroll';name:string;nonce:string;public_key:string;verified_fingerprint:string;device_suite:'nostr-v1'};
export type ExecutionDevice = Omit<Enrollment,'action'|'nonce'> & {
  binding_id:string; executor_id:string; signer_npub:string; group_ids:string[]; revoked:boolean;
  /** Last machine-signed report of usable model identifiers; null if never reported or revoked. */
  model_ids:string[]|null; models_reported_at:string|null;
};
export type ModelReport={binding_id:string;model_ids:string[];models_reported_at:string};
// Bare identifiers only: no provider, endpoint, price or credential metadata.
const MODEL_ID=/^[A-Za-z0-9][A-Za-z0-9._:\/@+-]{0,127}$/;
export const MAX_MODEL_IDS=256;
export function validModelIds(value:unknown):value is string[] {
  return Array.isArray(value) && value.length<=MAX_MODEL_IDS && new Set(value).size===value.length &&
    value.every(id=>typeof id==='string' && MODEL_ID.test(id));
}
export type DeviceResponse={nonce:string}|{devices:ExecutionDevice[]};
export type DeviceManagement =
 | {intent:Enrollment;proof:Event}
 | {intent:{action:'challenge'|'list'}|{action:'revoke';binding_id:string}|{action:'add_group'|'remove_group';binding_id:string;group_id:string}};
export type DeviceRequest={intent:{binding_id:string;nonce:string;manifest_sha256:string;path:string;body:Record<string,unknown>};proof:Event};
const hex=(s:unknown):s is string=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);

export async function manageDevices(ctx:Context,request:DeviceManagement):Promise<DeviceResponse> {
  const d=request?.intent;
  fields(request,d?.action==='enroll'?['intent','proof']:['intent']);
  return transaction(ctx,false,async(sql,w,actor)=>{
    if(actor.kind!=='human') return deny();
    const manager=await permission(sql,ctx,w,'workspace.manage');
    if(!manager && d?.action!=='list') return deny();
    if(d?.action!=='revoke' && d?.action!=='remove_group') await deviceProfile(sql,ctx,w);
    if(d?.action==='challenge'||d?.action==='list') {
      fields(d,['action']);
      if(d.action==='challenge') {
        const nonce=randomBytes(32).toString('hex');
        await sql`DELETE FROM nstack_app.device_nonces WHERE expires_at<=clock_timestamp()`;
        await sql`INSERT INTO nstack_app.device_nonces VALUES
          (${nonce},${actor.id},${ctx.workspace},${ctx.app},clock_timestamp()+interval '120 seconds')`;
        return {nonce};
      }
    } else if(d?.action==='enroll') {
      fields(d,['action','name','nonce','device_suite','public_key','verified_fingerprint']);
      if(typeof d.name!=='string'||!d.name.length||d.name.length>80||d.name!==d.name.trim()||
         /[\p{Cc}\p{Cf}]/u.test(d.name)||!hex(d.nonce)||!hex(d.public_key)||d.device_suite!=='nostr-v1')
        return fail('invalid_device');
      const signer=nip19.npubEncode(d.public_key);
      if(createHash('sha256').update(Buffer.from(d.public_key,'hex')).digest('hex')!==d.verified_fingerprint) return deny();
      const verified=authenticate(ctx,w.tower_service_npub,request as any,d as any);
      const [challenge]=await sql`DELETE FROM nstack_app.device_nonces WHERE nonce=${d.nonce}
        AND workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND manager_id=${actor.id}
        AND expires_at>clock_timestamp() AND abs(extract(epoch from clock_timestamp())-${verified.created_at})<=60 RETURNING nonce`;
      if(!challenge) return deny();
      const [existing]=await sql`SELECT FROM flightdeck_pg_actors WHERE npub=${signer}`;
      if(existing) return deny();
      const [live]=await sql`SELECT FROM nstack_app.device_directory WHERE workspace_id=${ctx.workspace}
        AND app_npub=${ctx.app} AND signer_npub=${signer} AND NOT revoked`;
      if(!live) await sql`INSERT INTO nstack_app.execution_devices(workspace_id,app_npub,signer_npub,enrollment,manager_id,proof_id)
        VALUES(${ctx.workspace},${ctx.app},${signer},${sql.json(d)},${actor.id},${verified.id})`;
    } else {
      const group=d?.action==='add_group'||d?.action==='remove_group';
      if(!group && d?.action!=='revoke') return fail('invalid_device');
      fields(d,group?['action','binding_id','group_id']:['action','binding_id']);
      if(!('binding_id' in d)||!uuid(d.binding_id)) return deny();
      const [device]=await sql`SELECT FROM nstack_app.device_directory WHERE id=${d.binding_id}
        AND workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND NOT revoked`;
      if(!device) return deny();
      let groupId:string|null=null;
      if(group) {
        if(!('group_id' in d)||!uuid(d.group_id)) return deny();
        const [found]=await sql`SELECT FROM flightdeck_pg_groups WHERE workspace_id=${ctx.workspace} AND id=${d.group_id}`;
        if(!found) return deny();
        groupId=d.group_id;
      }
      await sql`INSERT INTO nstack_app.device_changes(device_id,manager_id,group_id,action,request_id)
        VALUES(${d.binding_id},${actor.id},${groupId},${d.action},${String(ctx.approvalEvent?.id)})`;
    }
    const rows=await sql`SELECT id,signer_npub,enrollment,groups,revoked,model_ids,models_reported_at
      FROM nstack_app.device_directory
      WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} ORDER BY enrolled_at DESC`;
    return {devices:rows.map(({id,signer_npub,enrollment,groups,revoked,model_ids,models_reported_at})=>{
      const {name,public_key,verified_fingerprint,device_suite}=enrollment;
      return {binding_id:id,executor_id:id,name,public_key,verified_fingerprint,device_suite,signer_npub,revoked,
        group_ids:revoked||!manager?[]:groups,
        model_ids:revoked||!model_ids?null:model_ids,
        models_reported_at:revoked||!models_reported_at?null:new Date(models_reported_at).toISOString()};
    })};
  });
}

async function input(ctx:Context,path:'doc'|'file',body:any) {
  fields(body,['channel_id','id','revision']);
  if(!uuid(body.channel_id)||!uuid(body.id)||typeof body.revision!=='string') return deny();
  return getDb().begin(async tx=>{
    const sql=tx as unknown as Db;
    await sql`SET LOCAL ROLE nstack_app_runtime`;
    await verifyRole(sql);
    const {w}=await lockAppContext(sql,ctx);
    if(!await permission(sql,ctx,w,path+'.read',body.channel_id)) return deny();
    await sql`RESET ROLE`;
    const [pin]=await sql`SELECT id FROM ${sql(path==='doc'?'flightdeck_pg_docs':'flightdeck_pg_files')}
      WHERE workspace_id=${ctx.workspace} AND id=${body.id} AND channel_id=${body.channel_id}
      AND deleted_at IS NULL AND archived_at IS NULL AND row_version::text=${body.revision} FOR SHARE`;
    if(!pin) return deny();
    const row=await (path==='doc'?resolveFlightDeckPgDoc:resolveFlightDeckPgFile)(ctx.workspace,body.id,sql);
    if(!row||row.channel_id!==body.channel_id||String(row.row_version)!==body.revision) return deny();
    const objectId=row.storage_object_id;
    await sql`SELECT id FROM flightdeck_pg_storage_links WHERE workspace_id=${ctx.workspace}
      AND storage_object_id=${objectId} AND deleted_at IS NULL FOR SHARE`;
    const link=await resolveFlightDeckPgStorageLink({workspaceId:ctx.workspace,storageObjectId:objectId},sql);
    if(!link||link.entity_type!==path||link.entity_id!==row.id||link.channel_id!==row.channel_id) return deny();
    const [object]=await sql<V4StorageObject[]>`SELECT * FROM v4_storage_objects
      WHERE id=${objectId} AND owner_npub=${w.workspace_owner_npub}
      AND (pg_workspace_id IS NULL OR pg_workspace_id=${ctx.workspace})
      AND (pg_transfer_channel_id IS NULL OR pg_transfer_channel_id=${body.channel_id}) FOR SHARE`;
    if(!object?.completed_at || Number(object.size_bytes)>32768) return deny();
    const content=await getStorageObjectContent(objectId,sql,32768);
    if(!content || content.bytes.length!==Number(object.size_bytes) || content.size>32768 || !object.sha256_hex ||
       createHash('sha256').update(content.bytes).digest('hex')!==object.sha256_hex) return deny();
    const data={object_id:objectId,content_type:object.content_type,size_bytes:content.size,sha256_hex:object.sha256_hex,
      encoding:'base64',base64_data:Buffer.from(content.bytes).toString('base64')};
    if(path==='file') return {file:serializeFlightDeckPgFile(row as NonNullable<Awaited<ReturnType<typeof resolveFlightDeckPgFile>>>),object:data};
    return {doc:serializeFlightDeckPgDoc(row as NonNullable<Awaited<ReturnType<typeof resolveFlightDeckPgDoc>>>),body:data};
  });
}

// Only the enrolled installation key reports, through the device envelope; the
// list replaces the previous report and is kept in the append-only change log.
async function reportModels(ctx:Context,body:any,proofId:string):Promise<ModelReport> {
  fields(body,['model_ids']);
  if(!validModelIds(body.model_ids)) return fail('invalid_model_ids',422);
  return transaction(ctx,false,async(sql,_w,actor)=>{
    if(actor?.kind!=='device') return deny();
    // An unchanged list appends nothing: the latest entry already states it. The per-device lock
    // keeps concurrent identical reports from both appending.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('nstack.device.models:'||${actor.id}::text,0))`;
    const [latest]=await sql`SELECT model_ids,recorded_at FROM nstack_app.device_changes
      WHERE device_id=${actor.id} AND action='models' ORDER BY seq DESC LIMIT 1`;
    const row=latest&&JSON.stringify(latest.model_ids)===JSON.stringify(body.model_ids)?latest:
      (await sql`INSERT INTO nstack_app.device_changes(device_id,manager_id,group_id,action,request_id,model_ids)
        VALUES(${actor.id},NULL,NULL,'models',${proofId},${sql.json(body.model_ids)}) RETURNING recorded_at`)[0];
    return {binding_id:actor.id,model_ids:body.model_ids,models_reported_at:new Date(row.recorded_at).toISOString()};
  });
}

export async function deviceRequest(workspace:string,app:string,request:DeviceRequest) {
  fields(request,['intent','proof']);
  fields(request.intent,['binding_id','path','body','nonce','manifest_sha256']);
  const {binding_id,nonce,path,body}=request.intent;
  if(!uuid(binding_id)||!hex(nonce)||typeof path!=='string'||!hex(request.proof?.pubkey)||
     !body||typeof body!=='object'||Array.isArray(body)) return deny();
  workspace=canonicalWorkspaceId(workspace);
  const event=JSON.parse(JSON.stringify(request.proof)) as Event;
  fields(event,['id','pubkey','kind','created_at','tags','content','sig']);
  if(!hex(request.intent.manifest_sha256)||event.kind!==27236||!Array.isArray(event.tags)||event.tags.length||
     !Number.isSafeInteger(event.created_at)||Math.abs(Date.now()/1000-event.created_at)>60) return deny();
  try { if(!verifyEvent(event)) return deny(); } catch { return deny(); }
  const actor=nip19.npubEncode(event.pubkey);
  const ctx:Context={workspace,app,actor,deviceManifest:request.intent.manifest_sha256,device:{id:binding_id,grants:new Map()}};
  // Reject even correctly signed strangers before taking any authority lock.
  const [candidate]=await connection()`SELECT w.tower_service_npub FROM flightdeck_pg_workspaces w
    JOIN nstack_app.execution_devices d ON d.workspace_id=w.id WHERE w.id=${workspace}
    AND d.id=${binding_id} AND d.app_npub=${app} AND d.signer_npub=${actor}`;
  if(!candidate || event.content!==digest(['nstack.device.v1',candidate.tower_service_npub,workspace,app,actor,request.intent]))
    return deny();
  // Consume once before dispatch. Multipart work can span several transactions.
  // Each operation reacquires the locks and reloads the live principal and ACL.
  await transaction(ctx,false,async(sql,w)=>{
    if(w.tower_service_npub!==candidate.tower_service_npub) return deny();
    await sql`DELETE FROM nstack_app.device_nonces WHERE expires_at<=clock_timestamp()`;
    const [used]=await sql`INSERT INTO nstack_app.device_nonces
      SELECT ${nonce},NULL::uuid,${workspace}::uuid,${app},clock_timestamp()+interval '130 seconds'
      WHERE abs(extract(epoch from clock_timestamp())-${event.created_at})<=60
      ON CONFLICT DO NOTHING RETURNING nonce`;
    if(!used) return deny();
  });
  const block=await hostingWriteBlock(ctx.workspace);
  if(block) return Response.json(block,{status:402});
  switch(path) {
    case 'models': return reportModels(ctx,body,event.id);
    case 'discover':
      fields(body,[]);
      return {channel_ids:[...ctx.device!.grants.keys()].filter(id=>permitted(ctx.device!,id,'channel.read'))};
    case 'doc': case 'file': return input(ctx,path,body);
    case 'sync': return sync(ctx,body);
    case 'execution': return execution(ctx,body as any);
    case 'execution/admission': return executionAdmission(ctx,body as any);
    case 'execution/step-data': return executionStepData(ctx,body as any);
    case 'execution/storage': return executionStorage(ctx,body as any);
  }
  const match=/^tables\/([a-z][a-z0-9_]*)\/(query|rows\/([a-f0-9-]{36}))$/.exec(path);
  if(!match) return deny();
  if(!match[3]) return query(ctx,match[1]!,body);
  fields(body,[]);
  return read(ctx,match[1]!,match[3]);
}
