import { createFlightDeckPgChatOutboxEvent } from '../services/flightdeck-pg-api';
import { createHash } from 'node:crypto';
import { finalizeEvent, nip19 } from 'nostr-tools';
import { isE1EncryptedWorkspace } from '../services/workspace-e1-presence';
import { AGENT_INSTRUCTION_SIGNATURE_KIND, AGENT_INSTRUCTION_SIGNATURE_PROTOCOL,
  canonicalMentionsSha256, validateFlightDeckPgMessageInstructionSignature } from '../services/flightdeck-pg-message-signatures';
import { digest, fail, fields } from './manifest';
import type { Db } from './connections';
import type { Context } from './service';

export function routineMessageText(result:unknown) {
  const text=(typeof result==='string'?result.trim():'')||'Routine completed without text output.';
  if(Buffer.byteLength(text)<=8000) return text;
  const suffix='… (See Run for the full result.)';
  const bytes=Buffer.from(text);
  let cut=8000-Buffer.byteLength(suffix);
  while((bytes[cut]!&0xc0)===0x80) cut--;
  return bytes.subarray(0,cut).toString()+suffix;
}

export async function publishExecution(sql:Db,ctx:Context,service:string,row:any,payload:any) {
  const {admission:a,completion,intent,result}=row;
  if(!completion || !a.post_to_chat || !result || digest(result)!==intent.result_sha256 ||
     intent.family!=='routine_decisions' || intent.version_id!==a.version_id ||
     intent.decision_id!==a.decision_id) return fail('delivery_unavailable',409);
  fields(result.delivery,['scope_id','body']);
  const {scope_id,body}=result.delivery;
  if(typeof body!=='string'||!body.trim()||Buffer.byteLength(body)>8000) return fail('invalid_delivery_body');
  const [channel]=await sql`SELECT c.scope_id FROM flightdeck_pg_channels c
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
    if(body!==routineMessageText(step.result)) return fail('invalid_delivery_body');
  }
  // Same transaction and locks as the execution ACL check. Only platform
  // code may touch chat, and the restricted app role cannot forge receipts.
  await sql`RESET ROLE`;
  if(await isE1EncryptedWorkspace(ctx.workspace,sql)) return fail('unavailable',404);
  const [old]=await sql`SELECT message_id FROM nstack_app.execution_deliveries WHERE occurrence_id=${a.occurrence_id}`;
  if(old) return old;
  let key;
  try { key=nip19.decode(process.env.SUPERBASED_SERVICE_NSEC||''); }
  catch { return fail('delivery_signer_unavailable',503); }
  if(key.type!=='nsec') return fail('delivery_signer_unavailable',503);
  const hash=createHash('sha256').update(body).digest('hex');
  const tags=[['protocol',AGENT_INSTRUCTION_SIGNATURE_PROTOCOL],['body_sha256',hash],
    ['workspace_id',ctx.workspace],['channel_id',a.channel_id],['scope_id',scope_id],
    ['routine_id',a.subject_id],['version_id',a.version_id],['run_id',a.occurrence_id],
    ['mentions_sha256',canonicalMentionsSha256([])]];
  const event=finalizeEvent({kind:AGENT_INSTRUCTION_SIGNATURE_KIND,created_at:Math.floor(Date.now()/1000),content:body,tags},key.data);
  const {signature}=validateFlightDeckPgMessageInstructionSignature({
    value:{version:1,signer_npub:service,nostr_event:event,body_sha256:hash},
    actorNpub:service,workspaceId:ctx.workspace,channelId:a.channel_id,body,mentions:[]});
  if(!signature) return fail('delivery_signer_unavailable',503);
  let [author]=await sql`SELECT id,kind FROM flightdeck_pg_actors WHERE npub=${service} FOR SHARE`;
  if(!author) [author]=await sql`INSERT INTO flightdeck_pg_actors(npub,kind,display_name)
    VALUES(${service},'service','NStack') RETURNING id,kind`;
  if(author.kind!=='service') return fail('delivery_signer_unavailable',503);
  const metadata={mentions:[],agent_instruction_signature:signature,routine_run:{
    workspace_id:ctx.workspace,scope_id,channel_id:a.channel_id,routine_id:a.subject_id,
    version_id:a.version_id,run_id:a.occurrence_id}};
  const [message]=await sql`INSERT INTO flightdeck_pg_messages
    (workspace_id,scope_id,channel_id,body,created_by_actor_id,updated_by_actor_id,client_request_id,metadata,routine_author_id)
    VALUES(${ctx.workspace},${scope_id},${a.channel_id},${body},${author.id},${author.id},
      ${'execution:'+a.occurrence_id},${sql.json(metadata as any)},${author.id}) RETURNING id,row_version,created_at`;
  await sql`INSERT INTO nstack_app.execution_deliveries(occurrence_id,message_id,service_actor_id)
    VALUES(${a.occurrence_id},${message.id},${author.id})`;
  await createFlightDeckPgChatOutboxEvent({
    workspaceId:ctx.workspace,scopeId:scope_id,channelId:a.channel_id,actorId:author.id,
    eventType:'flightdeck_pg.message.created',entityType:'message',entityId:message.id,
    operation:'created',entityRowVersion:message.row_version,
    payload:{event_type:'message.created',workspace_id:ctx.workspace,scope_id,channel_id:a.channel_id,
      thread_id:null,entity_type:'message',entity_id:message.id,actor_id:author.id,
      routine_postback:true,actor_npub:service,created_at:message.created_at,mentions:[]},
  },sql);
  return {message_id:message.id};
}
