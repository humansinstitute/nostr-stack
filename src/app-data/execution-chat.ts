import { createThreadPost, recordThreadActivity } from '../services/flightdeck-pg-thread-post';
import { deriveFlightDeckPgThreadTitle } from '../services/flightdeck-pg-thread-titles';
import { isSyncEncryptedWorkspace } from '../services/workspace-sync-presence';
import { createFlightDeckPgChatOutboxEvent, createFlightDeckPgThread, type FlightDeckPgThreadRow, type FlightDeckPgMessageRow,
  type FlightDeckPgChannelRow } from '../services/flightdeck-pg-api';
import { createHash } from 'node:crypto';
import { finalizeEvent, nip19 } from 'nostr-tools';
import { isE1EncryptedWorkspace } from '../services/workspace-e1-presence';
import { AGENT_INSTRUCTION_SIGNATURE_KIND, AGENT_INSTRUCTION_SIGNATURE_PROTOCOL,
  canonicalMentionsSha256, validateFlightDeckPgMessageInstructionSignature } from '../services/flightdeck-pg-message-signatures';
import { digest, fail, fields } from './manifest';
import type { Db } from './connections';
import type { Context } from './service';

const maxRoutineBodyBytes=100_000;

function finalReply(result:unknown) {
  return (typeof result==='string'?result.trim():'')||'Routine completed without text output.';
}

// Already signed completions can only be retried with their original body.
export function routineMessageText(result:unknown) {
  const text=finalReply(result);
  if(Buffer.byteLength(text)<=8000) return text;
  const suffix='… (See Run for the full result.)';
  const bytes=Buffer.from(text);
  let cut=8000-Buffer.byteLength(suffix);
  while((bytes[cut]!&0xc0)===0x80) cut--;
  return bytes.subarray(0,cut).toString()+suffix;
}

export function matchesRoutineReply(result:unknown,body:string) {
  return Buffer.byteLength(body)<=maxRoutineBodyBytes &&
    (body===finalReply(result) || body===routineMessageText(result));
}

// Maintenance only. Never populated from the HTTP request.
export type DeliveryRepair = {messageId:string; bytes:number; apply:boolean};

export async function publishExecution(sql:Db,ctx:Context,service:string,row:any,payload:any,actorId:string,repair?:DeliveryRepair) {
  const {admission:a,completion,intent,result}=row;
  if(!completion || !a.post_to_chat || !result || digest(result)!==intent.result_sha256 ||
     intent.family!=='routine_decisions' || intent.version_id!==a.version_id ||
     intent.decision_id!==a.decision_id) return fail('delivery_unavailable',409);
  fields(result.delivery,['scope_id','body']);
  const {scope_id,body}=result.delivery;
  if(typeof body!=='string'||!body.trim()||Buffer.byteLength(body)>maxRoutineBodyBytes) return fail('invalid_delivery_body');
  const [channel]=await sql<FlightDeckPgChannelRow[]>`SELECT c.* FROM flightdeck_pg_channels c
    JOIN flightdeck_pg_scopes s ON s.id=c.scope_id AND s.workspace_id=c.workspace_id
    WHERE c.workspace_id=${ctx.workspace} AND c.id=${a.channel_id} AND c.archived_at IS NULL AND s.archived_at IS NULL`;
  if(!channel || channel.scope_id!==scope_id) return fail('unavailable',404);
  if(a.scope_id!==scope_id || result.scope_id!==scope_id || result.post_to_chat!==true) return fail('delivery_scope_mismatch',409);
  const manual=payload.triggers.find((t:any)=>t.kind==='manual');
  const selected=manual && JSON.parse(manual.config_json).output_step_id;
  const dependencies=new Set(payload.steps.flatMap((step:any)=>step.depends_on));
  const leaves=payload.steps.map((step:any)=>step.step_key).filter((key:string)=>!dependencies.has(key));
  const output=selected??(leaves.length===1?leaves[0]:null);
  if(!output || !leaves.includes(output) || result.output_step_id!==output) return fail('invalid_delivery_output');
  if(result.state==='failed') {
    if(body!=='Routine failed. Open See Run for details.') return fail('invalid_delivery_body');
  } else {
    const step=result.steps?.[result.output_step_id];
    if(result.state!=='succeeded'||step?.state!=='succeeded') return fail('invalid_delivery_output');
    if(!matchesRoutineReply(step.result,body)) return fail('invalid_delivery_body');
  }
  // Same transaction and locks as the execution ACL check. Only platform
  // code may touch chat, and the restricted app role cannot forge receipts.
  await sql`RESET ROLE`;
  if(await isE1EncryptedWorkspace(ctx.workspace,sql)) return fail('unavailable',404);
  if(await isSyncEncryptedWorkspace(ctx.workspace,sql)) return fail('unavailable',404);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'execution:'+a.occurrence_id},5))`;
  const [old]=await sql`SELECT message_id,service_actor_id FROM nstack_app.execution_deliveries
    WHERE occurrence_id=${a.occurrence_id} FOR UPDATE`;
  if(old && !repair) return {message_id:old.message_id};
  const workspaceId=ctx.workspace;
  const run={workspace_id:workspaceId,scope_id,channel_id:a.channel_id,routine_id:a.subject_id,
    version_id:a.version_id,run_id:a.occurrence_id};
  const hash=createHash('sha256').update(body).digest('hex');
  const tags=[['protocol',AGENT_INSTRUCTION_SIGNATURE_PROTOCOL],['body_sha256',hash],
    ['workspace_id',ctx.workspace],['channel_id',a.channel_id],['scope_id',scope_id],
    ['routine_id',a.subject_id],['version_id',a.version_id],['run_id',a.occurrence_id],
    ['mentions_sha256',canonicalMentionsSha256([])]];
  const root={workspaceId,actorId,channel,title:deriveFlightDeckPgThreadTitle(body),latest:body};

  if(repair) {
    const conflict=()=>fail('repair_conflict',409);
    if(!old || old.message_id!==repair.messageId || Buffer.byteLength(body)!==repair.bytes ||
       result.state!=='succeeded') return conflict();
    const [source]=await sql`SELECT m.* FROM flightdeck_pg_messages m
      JOIN flightdeck_pg_actors u ON u.id=m.routine_author_id
      WHERE m.id=${old.message_id} AND m.workspace_id=${workspaceId} AND m.channel_id=${channel.id}
      AND m.scope_id=${scope_id} AND m.deleted_at IS NULL AND m.client_request_id=${'execution:'+a.occurrence_id}
      AND u.id=${old.service_actor_id} AND u.kind='service' AND u.npub=${service} FOR UPDATE OF m`;
    if(!source || source.body!==body || digest(source.metadata.routine_run??{})!==digest(run) ||
       !Array.isArray(source.metadata.mentions) || source.metadata.mentions.length ||
       source.metadata.e1 || digest(source.metadata.agent_instruction_signature?.nostr_event?.tags??[])!==digest(tags) ||
       !validateFlightDeckPgMessageInstructionSignature({value:source.metadata.agent_instruction_signature,
         actorNpub:service,workspaceId,channelId:channel.id,body,mentions:[]}).signature) return conflict();
    const links=await sql`SELECT * FROM flightdeck_pg_threads WHERE source_message_id=${source.id} FOR UPDATE`;
    if(source.thread_id || links.length) {
      const [link]=links;
      if(links.length!==1 || link.id!==source.thread_id || link.workspace_id!==workspaceId ||
         link.channel_id!==channel.id || link.scope_id!==scope_id || link.deleted_at || link.archived_at ||
         link.parent_thread_id || Number(source.row_version)!==2) return conflict();
      return {message_id:source.id,thread_id:link.id,replayed:true};
    }
    if(Number(source.row_version)!==1) return conflict();
    if(!repair.apply) return {message_id:source.id,ready:true};
    const thread=await createFlightDeckPgThread({...root,sourceMessageId:source.id},sql);
    // The receipt binds both author columns to the service. Audit the executor separately.
    const [message]=await sql<FlightDeckPgMessageRow[]>`UPDATE flightdeck_pg_messages SET thread_id=${thread.id},row_version=row_version+1,
      updated_at=now() WHERE id=${source.id} AND thread_id IS NULL AND row_version=1 RETURNING *`;
    if(!message) return conflict();
    await recordThreadActivity(sql,root,'routine',thread,message);
    return publish(message,thread);
  }
  return createThreadPost(sql,root,'routine',async threadId=>{
    let key;
    try { key=nip19.decode(process.env.SUPERBASED_SERVICE_NSEC||''); }
    catch { return fail('delivery_signer_unavailable',503); }
    if(key.type!=='nsec') return fail('delivery_signer_unavailable',503);
    const event=finalizeEvent({kind:AGENT_INSTRUCTION_SIGNATURE_KIND,created_at:Math.floor(Date.now()/1000),content:body,tags:[...tags,['thread_id',threadId]]},key.data);
    const {signature}=validateFlightDeckPgMessageInstructionSignature({
      value:{version:1,signer_npub:service,nostr_event:event,body_sha256:hash},
      actorNpub:service,workspaceId:ctx.workspace,channelId:a.channel_id,threadId,body,mentions:[]});
    if(!signature) return fail('delivery_signer_unavailable',503);
    let [author]=await sql`SELECT id,kind FROM flightdeck_pg_actors WHERE npub=${service} FOR SHARE`;
    if(!author) [author]=await sql`INSERT INTO flightdeck_pg_actors(npub,kind,display_name)
      VALUES(${service},'service','NStack') RETURNING id,kind`;
    if(author.kind!=='service') return fail('delivery_signer_unavailable',503);
    const metadata={mentions:[],agent_instruction_signature:signature,routine_run:run};
    const [message]=await sql<FlightDeckPgMessageRow[]>`INSERT INTO flightdeck_pg_messages
      (workspace_id,scope_id,channel_id,thread_id,body,created_by_actor_id,updated_by_actor_id,client_request_id,metadata,routine_author_id)
      VALUES(${ctx.workspace},${scope_id},${a.channel_id},${threadId},${body},${author.id},${author.id},
        ${'execution:'+a.occurrence_id},${sql.json(metadata as any)},${author.id}) RETURNING *`;
    await sql`INSERT INTO nstack_app.execution_deliveries(occurrence_id,message_id,service_actor_id)
      VALUES(${a.occurrence_id},${message.id},${author.id})`;
    return {message};
  },({message},thread)=>publish(message,thread));

  async function publish(message:FlightDeckPgMessageRow,thread:FlightDeckPgThreadRow) {
    const activityVersion=Number(thread.activity_version);
    const [operator]=repair ? await sql`SELECT session_user AS db_operator` : [];
    const audit={channel_id:channel.id,scope_id,thread_id:thread.id,source_message_id:message.id,
      executor_id:ctx.device?.id??actorId,executor_npub:ctx.actor,repair_db_operator:operator?.db_operator??null,
      occurrence_id:a.occurrence_id,prior_source_row_version:repair?1:null};
    await sql`INSERT INTO flightdeck_pg_audit_events(workspace_id,actor_id,action,resource_type,resource_id,metadata)
      VALUES(${workspaceId},${actorId},${repair?'thread.source_adopt':'thread.create'},'thread',${thread.id},${sql.json(audit)}),
            (${workspaceId},${actorId},${repair?'message.update':'message.create'},'message',${message.id},${sql.json(audit)})`;
    const route={workspaceId,scopeId:scope_id,channelId:channel.id,actorId};
    await createFlightDeckPgChatOutboxEvent({...route,eventType:'flightdeck_pg.thread.created',entityType:'thread',
      entityId:thread.id,operation:'created',entityRowVersion:thread.row_version,
      payload:{thread_id:thread.id,source_message_id:message.id,activity_version:activityVersion}},sql);
    if(repair) {
      await createFlightDeckPgChatOutboxEvent({...route,eventType:'flightdeck_pg.message.updated',entityType:'message',
        entityId:message.id,operation:'updated',entityRowVersion:message.row_version,
        payload:{message_id:message.id,thread_id:thread.id,prior_thread_id:null,source_adopted:true,routine_postback:true}},sql);
      return {message_id:message.id,thread_id:thread.id,replayed:false};
    }
    await createFlightDeckPgChatOutboxEvent({
      workspaceId:ctx.workspace,scopeId:scope_id,channelId:a.channel_id,actorId:message.created_by_actor_id,
      eventType:'flightdeck_pg.message.created',entityType:'message',entityId:message.id,
      operation:'created',entityRowVersion:message.row_version,
      payload:{event_type:'message.created',workspace_id:ctx.workspace,scope_id,channel_id:a.channel_id,
        thread_id:thread.id,entity_type:'message',entity_id:message.id,actor_id:message.created_by_actor_id,
        routine_postback:true,actor_npub:service,created_at:message.created_at,mentions:[]},
    },sql);
    return {message_id:message.id};
  }
}
