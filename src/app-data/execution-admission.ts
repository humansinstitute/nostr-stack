import { getDb } from '../db';
import { executionSubject } from '../apps/execution-profiles';
import { normalizeWorkspaceContext } from './workspace-context';
import { publishExecution } from './execution-chat';
import { workspaceBinding } from './device-authority';
import { nativeCanonicalJson } from '../services/app-db-native';
import { digest, fail, fields } from './manifest';
import { active, lockAppContext, permission, transaction, type Context } from './service';
import { checkDecision, requireLiveFence, supportsAdmission } from './execution';
import { verifyRole, type Db } from './connections';

type Scope = {channel_id:string; subject_id:string};
type Request = Scope & {action:'admit'; post_to_chat?:boolean; version_id:string; trigger_key:string; source_id:string; inputs:Record<string,unknown>};
type History = {action:'history'; channel_id:string; limit?:number; cursor?:string};
export type ExecutionAdmissionRequest = History | Request | (Scope & (
  {action:'pending'} | {action:'deliver'; occurrence_id:string} | {action:'read'; occurrence_id:string}
));
const uuid = (v:unknown) => typeof v==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const deny = ():never => fail('unavailable',404);
const conflict = ():never => fail('admission_conflict',409);

export function boundedObject(value:unknown) {
  function valid(item:unknown,depth:number):boolean {
    if(depth>32) return false;
    if(typeof item==='number') return Number.isFinite(item) && (!Number.isInteger(item)||Number.isSafeInteger(item));
    return !item || typeof item!=='object' || Object.values(item).every(child=>valid(child,depth+1));
  }
  if(!value || typeof value!=='object' || Array.isArray(value) || !valid(value,0) ||
    Buffer.byteLength(nativeCanonicalJson(value))>65536) fail('invalid_execution_object');
}

async function current(sql:Db,ctx:Context,w:any,d:Scope) {
  const [head]=await sql`SELECT id,intent FROM nstack_app.execution_events
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
    AND subject_id=${d.subject_id} ORDER BY seq DESC LIMIT 1`;
  if(!head || head.intent.action==='cancel') return deny();
  const [legacy]=await sql`SELECT intent FROM nstack_app.execution_events
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
    AND id=${head.intent.binding_id} AND action='enroll'
    AND NOT EXISTS (SELECT FROM nstack_app.execution_events WHERE action='revoke' AND binding_id=${head.intent.binding_id})`;
  const binding=legacy??await workspaceBinding(sql,ctx,w,head.intent.binding_id,d.channel_id);
  if(!binding || !supportsAdmission(binding.intent.device_suite)) return deny();
  const payload=await checkDecision(sql,ctx,w,head.intent);
  return {head,payload,executor:binding.intent.executor_id};
}

function config(item:any) {
  try { return JSON.parse(item.config_json); } catch { return deny(); }
}

async function admissionFor(sql:Db,ctx:Context,d:Scope & {occurrence_id:string}) {
  const [row]=await sql`SELECT * FROM nstack_app.execution_admissions
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
      AND subject_id=${d.subject_id} AND occurrence_id=${d.occurrence_id}`;
  if(!row) return deny();
  return {...row,scope_id:row.scope_id as string|null,channel_id:d.channel_id,subject_id:d.subject_id,source_id:row.source_id as string,
    decision_id:row.decision_id as string,kind:row.kind as string,actor_id:row.actor_id as string};
}

// Completed event sources are immutable. Keep counting their ancestry even
// when the upstream lease no longer exists, including mixed event/child paths.
async function checkHistory(sql:Db,ctx:Context,channel:string,source:string,seen:Set<string>) {
  let action='complete';
  while(true) {
    if(seen.size>8) return deny();
    const [event]=await sql`SELECT e.subject_id,a.kind,a.source_id FROM nstack_app.execution_events e
      LEFT JOIN nstack_app.execution_admissions a ON a.workspace_id=e.workspace_id AND a.app_npub=e.app_npub
        AND a.channel_id=e.channel_id AND a.subject_id=e.subject_id AND a.occurrence_id::text=e.intent->>'occurrence_id'
      WHERE e.workspace_id=${ctx.workspace} AND e.app_npub=${ctx.app} AND e.channel_id=${channel}
        AND e.id=${source} AND e.action=${action}`;
    if(!event || seen.has(event.subject_id)) return deny();
    seen.add(event.subject_id);
    if(!['routine','nstack_event'].includes(event.kind)) return;
    source=event.source_id;
    action=event.kind==='routine'?'claim':'complete';
  }
}

// Follow original claim IDs, not renewal IDs. Each ancestor must still own
// that occurrence and a live lease. Cancellation propagates without polling.
async function ancestors(sql:Db,ctx:Context,w:any,d:Scope & {source_id:string},seen:Set<string>) {
  if(seen.size>8) return deny();
  const [claim]=await sql`SELECT subject_id,intent FROM nstack_app.execution_events
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
      AND action='claim' AND id=${d.source_id}`;
  if(!claim || seen.has(claim.subject_id)) return deny();
  seen.add(claim.subject_id);
  const scope={channel_id:d.channel_id,subject_id:claim.subject_id};
  const parent=await current(sql,ctx,w,scope);
  const last=parent.head.intent;
  if(!['claim','renew'].includes(last.action) || last.occurrence_id!==claim.intent.occurrence_id) return conflict();
  await requireLiveFence(sql,parent.head.id);
  const input=await admissionFor(sql,ctx,last);
  if(input.decision_id!==last.decision_id) return deny();
  if(input.kind==='nstack_event') await checkHistory(sql,ctx,d.channel_id,input.source_id,seen);
  if(input.kind==='routine') await ancestors(sql,ctx,w,input,seen);
  return parent;
}

export async function checkAdmission(sql:Db,ctx:Context,w:any,d:Scope & {occurrence_id:string;decision_id:string}) {
  const row=await admissionFor(sql,ctx,d);
  if(row.decision_id!==d.decision_id) return deny();
  if(row.scope_id) {
    const [channel]=await sql`SELECT scope_id FROM flightdeck_pg_channels WHERE workspace_id=${ctx.workspace} AND id=${d.channel_id}`;
    if(channel?.scope_id!==row.scope_id) return deny();
  }
  const [origin]=await sql`SELECT a.npub FROM flightdeck_pg_actors a
    JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id
    WHERE m.workspace_id=${ctx.workspace} AND a.id=${row.actor_id}`;
  if(row.actor_id!==ctx.device?.id &&
    (!origin || !await permission(sql,{...ctx,device:undefined,actor:origin.npub},w,'channel.read',d.channel_id))) return deny();
  if(row.kind==='routine') await ancestors(sql,ctx,w,row,new Set([d.subject_id]));
}

async function authorize(sql:Db,ctx:Context,w:any,actor:string,d:Request,target:Awaited<ReturnType<typeof current>>) {
  const {payload,executor,head}=target;
  if(head.intent.version_id!==d.version_id || !Array.isArray(payload.triggers)) return deny();
  const matches=payload.triggers.filter((t:any)=>t.trigger_key===d.trigger_key);
  if(matches.length!==1) return deny();
  const trigger=matches[0];
  switch(trigger.kind) {
    case 'manual': case 'schedule':
      if(actor!==executor) return deny();
      break;
    case 'api':
      if(config(trigger)?.actor_id!==actor) return deny();
      break;
    case 'nstack_event': {
      const rule=config(trigger);
      if(actor!==executor || Object.keys(d.inputs).length || !uuid(rule?.subject_id) || !uuid(rule.version_id)) return deny();
      const [event]=await sql`SELECT 1 FROM nstack_app.execution_events
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
        AND id=${d.source_id} AND action='complete' AND subject_id=${rule.subject_id}
        AND intent->>'version_id'=${rule.version_id}`;
      if(!event) return deny();
      await checkHistory(sql,ctx,d.channel_id,d.source_id,new Set([d.subject_id]));
      break;
    }
    case 'routine': {
      const parent=await ancestors(sql,ctx,w,d,new Set([d.subject_id]));
      if(parent.executor!==actor || parent.head.intent.subject_id!==config(trigger)?.subject_id ||
        !Array.isArray(parent.payload.steps) || !parent.payload.steps.some((step:any)=>{
          if(step.kind!=='trigger_routine') return false;
          const pin=config(step);
          return pin?.child_subject_id===d.subject_id && pin.child_version_id===d.version_id;
        })) return deny();
      break;
    }
    default: return deny();
  }
  return trigger.kind;
}

// Cursors reference an immutable admission, never a timestamp supplied by the caller.
// Read and history share the same channel-scoped joins, even after reassignment.
async function history(sql:Db,ctx:Context,d:History | (Scope & {action:'read';occurrence_id:string})) {
  const limit=d.action==='read'?1:d.limit??10;
  let filter=sql``;
  if(d.action==='read') filter=sql`AND a.subject_id=${d.subject_id} AND a.occurrence_id=${d.occurrence_id}`;
  else if(d.cursor) {
    const [cursor]=await sql`SELECT seq FROM nstack_app.execution_admissions
      WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
        AND occurrence_id=${d.cursor}`;
    if(!cursor) return deny();
    filter=sql`AND a.seq < ${cursor.seq}`;
  }
  const rows=await sql`SELECT to_jsonb(a)-'seq' AS admission, c.id AS claim_id,c.recorded_at AS claimed_at,e.recorded_at AS completed_at,
      p.intent->>'occurrence_id' AS parent_occurrence_id, e.id AS completion,e.intent,r.result
    FROM nstack_app.execution_admissions a
    LEFT JOIN nstack_app.execution_events c ON c.workspace_id=a.workspace_id AND c.app_npub=a.app_npub
      AND c.channel_id=a.channel_id AND c.subject_id=a.subject_id AND c.action='claim'
      AND c.intent->>'occurrence_id'=a.occurrence_id::text
    LEFT JOIN nstack_app.execution_events p ON a.kind='routine' AND p.id=a.source_id AND p.action='claim'
      AND p.workspace_id=a.workspace_id AND p.app_npub=a.app_npub AND p.channel_id=a.channel_id
    LEFT JOIN nstack_app.execution_events e ON e.workspace_id=a.workspace_id AND e.app_npub=a.app_npub
      AND e.channel_id=a.channel_id AND e.subject_id=a.subject_id AND e.action='complete'
      AND e.intent->>'occurrence_id'=a.occurrence_id::text
    LEFT JOIN nstack_app.execution_results r ON r.event_id=e.id
    WHERE a.workspace_id=${ctx.workspace} AND a.app_npub=${ctx.app} AND a.channel_id=${d.channel_id}
      ${filter} ORDER BY a.seq DESC LIMIT ${limit+1}`;
  if(d.action==='read') return rows[0]??deny();
  return {items:rows.slice(0,limit),next_cursor:rows.length>limit?rows[limit-1].admission.occurrence_id:null};
}

export async function executionAdmission(ctx:Context,d:ExecutionAdmissionRequest) {
  const keys=['action','channel_id','subject_id'];
  if(!uuid(d?.channel_id)) return fail('invalid_admission');
  if(d.action==='history') {
    fields(d,['action','channel_id','limit','cursor']);
    if(('cursor' in d && !uuid(d.cursor)) || ('limit' in d &&
       (typeof d.limit!=='number'||!Number.isInteger(d.limit)||d.limit<1||d.limit>20))) return fail('invalid_history');
  } else if(!uuid(d.subject_id)) return fail('invalid_admission');
  if(d.action==='admit') {
    if('post_to_chat' in d && typeof d.post_to_chat!=='boolean') return fail('invalid_admission');
    keys.push('post_to_chat','version_id','source_id','trigger_key','inputs');
    if(!uuid(d.version_id)||!uuid(d.source_id)||typeof d.trigger_key!=='string'||!d.trigger_key.length||d.trigger_key.length>64)
      return fail('invalid_admission');
    boundedObject(d.inputs);
  } else if((d.action==='read'||d.action==='deliver') && uuid(d.occurrence_id)) keys.push('occurrence_id');
  else if(d.action!=='pending' && d.action!=='history') return fail('invalid_admission');
  if(d.action!=='history') fields(d,keys);
  if(d.action==='deliver') {
    normalizeWorkspaceContext(ctx);
    return getDb().begin(async tx=>{
      const sql=tx as unknown as Db;
      await sql`SET LOCAL ROLE nstack_app_runtime`;
      await verifyRole(sql);
      // Serialize first-use service membership before taking shared ACL locks.
      // Two concurrent upgrades of those locks would otherwise deadlock.
      const [member]=await sql`SELECT 1 FROM flightdeck_pg_workspaces w
        JOIN flightdeck_pg_actors a ON a.npub=w.tower_service_npub
        JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=w.id AND m.actor_id=a.id
        WHERE w.id=${ctx.workspace}`;
      if(!member) await sql`SELECT pg_advisory_xact_lock(hashtextextended('nstack.execution.service',5))`;
      const {w,actor}=await lockAppContext(sql,ctx);
      if(!w.app_npub || !await permission(sql,ctx,w,'channel.read',d.channel_id)) return deny();
      const target=await current(sql,ctx,w,d);
      const decision=target.head.intent.decision_id;
      if(actor.id!==target.executor || !await permission(sql,ctx,w,'channel.write',d.channel_id)) return deny();
      const row=await history(sql,ctx,{...d,action:'read'});
      if(row.admission.decision_id!==decision || row.intent?.binding_id!==target.head.intent.binding_id ||
         row.admission.version_id!==target.head.intent.version_id) return deny();
      await checkAdmission(sql,ctx,w,{...d,decision_id:decision});
      const {manifest}=await active(sql,ctx);
      if(!executionSubject(manifest.app_slug,manifest.version,digest(manifest),row.intent.family)) return deny();
      return publishExecution(sql,ctx,w.tower_service_npub,row,target.payload);
    });
  }
  return transaction(ctx,false,async(sql,w,actor)=>{
    if(!w.app_npub || !await permission(sql,ctx,w,'channel.read',d.channel_id)) return deny();
    if(d.action==='read'||d.action==='history') return history(sql,ctx,d);
    if(ctx.device && d.action==='admit' && !await permission(sql,ctx,w,'channel.write',d.channel_id)) return deny();
    const target=await current(sql,ctx,w,d);
    if(ctx.device && target.executor!==ctx.device.id) return deny();
    const decision=target.head.intent.decision_id;
    const pending=(countOnly=false)=>sql`SELECT ${countOnly?sql`a.occurrence_id`:sql`to_jsonb(a)-'seq' AS admission`} FROM nstack_app.execution_admissions a
      WHERE a.workspace_id=${ctx.workspace} AND a.app_npub=${ctx.app} AND a.channel_id=${d.channel_id}
      AND a.subject_id=${d.subject_id} AND a.decision_id=${decision}
      AND NOT EXISTS (SELECT FROM nstack_app.execution_events e WHERE e.action='claim'
        AND e.workspace_id=a.workspace_id AND e.app_npub=a.app_npub AND e.channel_id=a.channel_id
        AND e.subject_id=a.subject_id AND e.intent->>'occurrence_id'=a.occurrence_id::text)
      ORDER BY a.recorded_at,a.occurrence_id LIMIT 500`;
    if(d.action==='pending') {
      if(actor.id!==target.executor) return deny();
      return {pending:(await pending()).map(row=>row.admission)};
    }
    const kind=await authorize(sql,ctx,w,actor.id,d,target);
    let post=false, scope:string|null=null;
    const {manifest}=await active(sql,ctx);
    if(executionSubject(manifest.app_slug,manifest.version,digest(manifest),target.head.intent.family)) {
      const [channel]=await sql`SELECT scope_id FROM flightdeck_pg_channels WHERE workspace_id=${ctx.workspace} AND id=${d.channel_id}`;
      scope=channel.scope_id;
      const manual=target.payload.triggers.find((t:any)=>t.kind==='manual');
      const settings=manual?config(manual):{};
      if(kind==='manual') post=d.post_to_chat===true;
      if(kind==='schedule') post=(settings?.post_to_chat??true)===true;
    }
    if(d.post_to_chat!==undefined && d.post_to_chat!==post) return conflict();
    if(post && !await permission(sql,ctx,w,'channel.write',d.channel_id)) return deny();
    const [old]=await sql`SELECT * FROM nstack_app.execution_admissions
      WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
      AND subject_id=${d.subject_id} AND trigger_key=${d.trigger_key} AND source_id=${d.source_id}`;
    if(old) {
      if(old.scope_id!==scope || old.post_to_chat!==post || old.actor_id!==actor.id || old.decision_id!==decision || digest(old.inputs)!==digest(d.inputs)) return conflict();
      return {occurrence_id:old.occurrence_id};
    }
    if((await pending(true)).length>=500) return fail('queue_full',409);
    const [row]=await sql`INSERT INTO nstack_app.execution_admissions
      (workspace_id,app_npub,channel_id,subject_id,version_id,decision_id,trigger_key,kind,source_id,actor_id,inputs,post_to_chat,scope_id)
      VALUES (${ctx.workspace},${ctx.app},${d.channel_id},${d.subject_id},${d.version_id},${decision},
        ${d.trigger_key},${kind},${d.source_id},${actor.id},${sql.json(d.inputs as any)},${post},${scope}) RETURNING occurrence_id`;
    return row;
  });
}
