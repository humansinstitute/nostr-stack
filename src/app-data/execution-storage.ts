import type { ResourceMultipartPart, V4StorageObject } from '../types';
import { getDb } from '../db';
import { isE1EncryptedWorkspace } from '../services/workspace-e1-presence';
import { verifyRole, type Db } from './connections';
import { lockAppContext, permission, type Context } from './service';
import { normalizeWorkspaceContext } from './workspace-context';
import { receiptProof, transition, requireLiveFence, type ExecutionRequest, type ExecutionIntent } from './execution';
import { digest, fields, fail } from './manifest';
import { multipart } from './multipart';
import { streamMultipart } from './multipart-read';

type Completion = Extract<ExecutionIntent,{action:'complete'}>;
type Target = Completion & {object_id:string; size_bytes:number};
export type ExecutionStorageRequest =
  | {action:'read'; channel_id:string; object_id:string}
  | {action:'create'|'stage'; intent:Completion & {object_id?:never;size_bytes:number};
     input:{client_mutation_id:string;file_name:string;content_type:string}}
  | {action:'sign'; staged?:true; intent:Target; input:ResourceMultipartPart}
  | {action:'status'|'abort'; staged?:true; intent:Target; input?:never}
  | {action:'prepare'; intent:Target; input?:never}
  | {action:'complete'; intent:Target; proof:NonNullable<ExecutionRequest['proof']>};

const deny = ():never => fail('unavailable',404);
const uuid = (v:unknown) => typeof v==='string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);

// Storage owns the transaction. Drop to the same restricted role as ordinary
// execution for all app queries. Fail closed if the installation lacks SET ROLE.
async function appContext(sql:Db,ctx:Context) {
  await sql`SET LOCAL ROLE nstack_app_runtime`;
  await verifyRole(sql);
  return lockAppContext(sql,ctx);
}

export async function executionStorage(ctx:Context,body:ExecutionStorageRequest,range?:string) {
  normalizeWorkspaceContext(ctx);
  if(body?.action==='read') {
    fields(body,['action','channel_id','object_id']);
    if(!uuid(body.channel_id)||!uuid(body.object_id)) return deny();
    const row = await getDb().begin(async tx=>{
      const sql=tx as unknown as Db;
      const {w}=await appContext(sql,ctx);
      if(!w.app_npub || !await permission(sql,ctx,w,'channel.read',body.channel_id)) return deny();
      const [event]=await sql`SELECT intent FROM nstack_app.execution_events
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${body.channel_id}
        AND action='complete' AND intent->>'object_id'=${body.object_id}`;
      if(!event) return deny();
      await sql`RESET ROLE`;
      if(await isE1EncryptedWorkspace(ctx.workspace,sql)) return deny();
      const [object]=await sql`SELECT o.*,u.prepared_version FROM v4_storage_objects o JOIN nstack_resource_uploads u ON u.object_id=o.id
        WHERE o.id=${body.object_id} AND o.pg_workspace_id=${ctx.workspace} AND u.workspace_id=o.pg_workspace_id
        AND u.app_npub=${ctx.app} AND u.state='completed' AND o.storage_path=u.storage_path
        AND (u.prepared_id IS NULL AND ${event.intent.prepared_id??null}::text IS NULL
          OR u.prepared_id::text=${event.intent.prepared_id??null} AND u.prepared_version IS NOT NULL
          AND u.prepared_etag=o.sha256_verified_etag)
        AND o.core_resource_bound AND NOT o.is_public AND o.sha256_hex=${event.intent.result_sha256}
        AND o.size_bytes=${event.intent.size_bytes}`;
      return object || deny();
    });
    return streamMultipart(row as V4StorageObject,range);
  }

  const action=body?.action;
  if(!['stage','prepare','create','sign','status','abort','complete'].includes(action)) return fail('invalid_action');
  const creating=action==='create'||action==='stage';
  const flagged='staged' in body;
  if(flagged && (!['sign','status','abort'].includes(action)||body.staged!==true)) return fail('invalid_publication');
  fields(body,action==='complete'?['action','intent','proof']:
    action==='prepare'?['action','intent']:['action','intent','input',...(flagged?['staged']:[])]);
  const d=body.intent;
  if(d?.action!=='complete'||!d.previous_id||!uuid(d.previous_id)||!uuid(d.channel_id)||
     !Number.isSafeInteger(d.size_bytes)||d.size_bytes<=8388608 ||
     (creating?d.object_id!==undefined:!uuid(d.object_id))) return fail('invalid_publication');
  const {object_id,size_bytes,prepared_id,...pins}=d;
  if('prepared_id' in d && (action!=='complete'||!uuid(prepared_id))) return fail('invalid_publication');
  const staged=flagged||action==='stage'||action==='prepare'||!!prepared_id;
  const {previous_id,...stable}=pins;
  const request:ExecutionRequest=action==='complete'?{intent:d,proof:body.proof}:{intent:pins};
  const identity={size_bytes,sha256_hex:d.result_sha256};
  const input=action==='complete'||action==='prepare'?identity:body.input;
  if(creating) fields(input,['file_name','content_type','client_mutation_id']);
  if(action==='status'||action==='abort') fields(input??{},[]);
  let bound=false;
  let verificationHead:string|undefined;
  let authority:Awaited<ReturnType<typeof appContext>>;
  return multipart(ctx,'execution',d.previous_id,creating?'create':action,object_id,
    creating?{...input as object,...identity}:input,{
    staged, preparedId:prepared_id,
    async lockContext(sql) {
      authority=await appContext(sql,ctx);
    },
    async authorize(sql,finishingVerification) {
      const {w,actor}=authority;
      if(!w.app_npub || !await permission(sql,ctx,w,'channel.read',d.channel_id) ||
         !await permission(sql,ctx,w,'channel.write',d.channel_id)) return deny();
      // A committed receipt can be replayed after the head moves. No new
      // publication can pass transition() with an already spent predecessor.
      const verified=action==='complete'?await receiptProof(sql,ctx,{tower_service_npub:w.tower_service_npub,app_npub:w.app_npub},actor.id,request):null;
      const [receipt]=verified?await sql`SELECT intent
        FROM nstack_app.execution_events e
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
        AND actor_id=${actor.id} AND previous_id=${d.previous_id} AND action='complete'
        AND proof_id=${verified.id}`:[];
      let deadline;
      if(!receipt || digest(receipt.intent)!==digest(d)) {
        // Only a private verification lease may finish across a renewal.
        // Never substitute a newer head in a client request or signed publication.
        let check=request;
        if(finishingVerification && action==='prepare' && !bound) {
          const [latest]=await sql`SELECT id FROM nstack_app.execution_events
            WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
            AND subject_id=${d.subject_id} ORDER BY seq DESC LIMIT 1`;
          verificationHead=latest?.id;
          check={intent:{...pins,previous_id:latest?.id}};
        }
        deadline=await transition(sql,ctx,w,actor,check,undefined,true);
        bound=deadline===undefined;
      }
      // execution_occurrence is unique even after expiry, cancellation or reassignment.
      const [root]=staged?await sql`SELECT id FROM nstack_app.execution_events
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
        AND subject_id=${d.subject_id} AND actor_id=${actor.id} AND binding_id=${d.binding_id}
        AND action='claim' AND intent->>'occurrence_id'=${d.occurrence_id}`:[];
      if(staged&&!root) return deny();
      await sql`RESET ROLE`;
      return {bound,key:root?.id,deadline,actorId:actor.id,ownerNpub:w.workspace_owner_npub,binding:staged?['execution.stage.v1',stable,size_bytes]:['execution.v1',pins,size_bytes]};
    },
    async publish(sql,o) {
      if(action!=='complete'||o.id!==object_id||o.size!==size_bytes||o.sha256!==d.result_sha256) return deny();
      const {w,actor}=authority;
      await sql`SET LOCAL ROLE nstack_app_runtime`;
      await transition(sql,ctx,w,actor,request,async ()=>{
        await sql`RESET ROLE`;
        await sql`INSERT INTO v4_storage_objects(id,owner_npub,created_by_npub,access_group_ids,is_public,
          file_name,content_type,size_bytes,storage_path,pg_workspace_id,core_resource_bound,
          sha256_hex,sha256_verified_etag,completed_at)
          VALUES(${o.id},${w.workspace_owner_npub},${ctx.actor},ARRAY[]::uuid[],false,${o.name},${o.contentType},
          ${o.size},${o.path},${ctx.workspace},true,${o.sha256},${o.etag},now())`;
        await sql`SET LOCAL ROLE nstack_app_runtime`;
      });
      await sql`RESET ROLE`;
    },
    async afterPrepare(sql) {
      if(bound) return;
      if(!verificationHead) return deny();
      await sql`SET LOCAL ROLE nstack_app_runtime`;
      await requireLiveFence(sql,verificationHead);
    },
    async beforeCommit(sql) {
      await sql`SET LOCAL ROLE nstack_app_runtime`;
      if(action!=='complete') return deny();
      const [fresh]=await sql`SELECT 1 WHERE abs(extract(epoch FROM clock_timestamp())-${body.proof.created_at}::bigint)<=60`;
      if(!fresh) return fail('execution_conflict',409);
      if(!bound) await requireLiveFence(sql,d.previous_id);
    },
  });
}
