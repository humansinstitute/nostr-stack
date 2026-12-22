import { recordThreadActivity } from '../services/flightdeck-pg-thread-post';
import { deriveFlightDeckPgThreadTitle } from '../services/flightdeck-pg-thread-titles';
import { isSyncEncryptedWorkspace } from '../services/workspace-sync-presence';
import { createFlightDeckPgChatOutboxEvent, createFlightDeckPgThread, type FlightDeckPgMessageRow,
  type FlightDeckPgChannelRow } from '../services/flightdeck-pg-api';
import { createHash } from 'node:crypto';
import { isE1EncryptedWorkspace } from '../services/workspace-e1-presence';
import { AGENT_INSTRUCTION_SIGNATURE_PROTOCOL,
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

export async function publishExecution(sql:Db,ctx:Context,service:string,row:any,payload:any,actorId:string,repair?:DeliveryRepair, chat?:AgentChat, prepare=false) {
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
  if(old && !repair && !chat) return {message_id:old.message_id};
  const workspaceId=ctx.workspace;
  const run={workspace_id:workspaceId,scope_id,channel_id:a.channel_id,routine_id:a.subject_id,
    version_id:a.version_id,run_id:a.occurrence_id};
  if(!repair) {
    if(!prepare && !chat) return fail('agent_chat_required',409);
    const signer=finalAgent(payload,result,output,body);
    if(!chat) return {message_id:null};
    const requiredTags={scope_id,routine_id:a.subject_id,version_id:a.version_id,
      run_id:a.occurrence_id,mentions_sha256:canonicalMentionsSha256([])};
    for(const [key,value] of Object.entries(requiredTags)) {
      const matching=chat.tags.filter(tag=>tag[0]===key);
      if(matching.length!==1 || matching[0]?.[1]!==value) return fail('invalid_routine_signature',409);
    }
    if(chat.signer!==signer || chat.body!==body || digest(chat.run)!==digest({...run,app_npub:ctx.app}))
      return fail('invalid_routine_chat',409);
    return {message_id:old?.message_id??null};
  }
  const hash=createHash('sha256').update(body).digest('hex');
  const tags=[['protocol',AGENT_INSTRUCTION_SIGNATURE_PROTOCOL],['body_sha256',hash],
    ['workspace_id',ctx.workspace],['channel_id',a.channel_id],['scope_id',scope_id],
    ['routine_id',a.subject_id],['version_id',a.version_id],['run_id',a.occurrence_id],
    ['mentions_sha256',canonicalMentionsSha256([])]];
  const root={workspaceId,actorId,channel,title:deriveFlightDeckPgThreadTitle(body),latest:body};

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
  const activityVersion=Number(thread.activity_version);
  const [operator]=await sql`SELECT session_user AS db_operator`;
  const audit={channel_id:channel.id,scope_id,thread_id:thread.id,source_message_id:message.id,
    executor_id:ctx.device?.id??actorId,executor_npub:ctx.actor,repair_db_operator:operator?.db_operator??null,
    occurrence_id:a.occurrence_id,prior_source_row_version:1};
  await sql`INSERT INTO flightdeck_pg_audit_events(workspace_id,actor_id,action,resource_type,resource_id,metadata)
    VALUES(${workspaceId},${actorId},'thread.source_adopt','thread',${thread.id},${sql.json(audit)}),
          (${workspaceId},${actorId},'message.update','message',${message.id},${sql.json(audit)})`;
  const route={workspaceId,scopeId:scope_id,channelId:channel.id,actorId};
  await createFlightDeckPgChatOutboxEvent({...route,eventType:'flightdeck_pg.thread.created',entityType:'thread',
    entityId:thread.id,operation:'created',entityRowVersion:thread.row_version,
    payload:{thread_id:thread.id,source_message_id:message.id,activity_version:activityVersion}},sql);
  await createFlightDeckPgChatOutboxEvent({...route,eventType:'flightdeck_pg.message.updated',entityType:'message',
    entityId:message.id,operation:'updated',entityRowVersion:message.row_version,
    payload:{message_id:message.id,thread_id:thread.id,prior_thread_id:null,source_adopted:true,routine_postback:true}},sql);
  return {message_id:message.id,thread_id:thread.id,replayed:false};
}

export type AgentChat={signer:string; body:string; tags:string[][]; run:Record<string,unknown>};

// A legacy preview or failure summary is never a new agent-authored reply.
export function finalAgent(payload:any,result:any,output:string,body:string):string {
  const step=payload.steps.find((item:any)=>item.step_key===output);
  const completed=result.steps?.[output];
  const config=step && JSON.parse(step.config_json);
  if(step?.kind!=='agent' || config?.provider==='apple_on_device' ||
     typeof config?.agent!=='string' || !config.agent || config.agent!==completed?.agent ||
     result.state!=='succeeded' || completed.state!=='succeeded' ||
     typeof completed.result!=='string' || !body || completed.result.trim()!==body ||
     Buffer.byteLength(body)>maxRoutineBodyBytes) return fail('invalid_delivery_output');
  return config.agent;
}
