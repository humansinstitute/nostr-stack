import { createHash } from 'node:crypto';
import { nip19, verifyEvent, type Event } from 'nostr-tools';
import { active, permission, readPhysical, transaction, verifyBinding, type Context } from './service';
import { digest, fail, fields } from './manifest';
import type { Db } from './connections';

type Pin = {
  subject_id:string; subject_field:string; binding_id:string; family:string; decision_id:string;
  version_id:string; grant_id:string; payload_sha256:string; previous_id:string|null;
};
export type ExecutionIntent = {channel_id:string} & (
  | {action:'enroll'; executor_id:string; public_key:string; verified_fingerprint:string}
  | {action:'revoke'; binding_id:string}
  | {action:'binding'; binding_id:string}
  | {action:'inspect'; subject_id:string}
  | {action:'cancel'; subject_id:string; previous_id:string}
  | (Pin & ({action:'assign'} | {action:'claim'|'renew'; occurrence_id:string} | {action:'complete'; occurrence_id:string; result_sha256:string;object_id?:string;size_bytes?:number}))
);
export type ExecutionRequest = {intent:ExecutionIntent; proof?:Event};

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{64}$/;
const pins = ['subject_id','subject_field','binding_id','family','decision_id','version_id','grant_id','payload_sha256'];
const deny = ():never => fail('unavailable',404);
const stale = ():never => fail('execution_conflict',409);

function validate(body:ExecutionRequest) {
  fields(body,['intent','proof']);
  const d = body.intent;
  const keys = ['action','channel_id'];
  switch(d?.action) {
    case 'enroll': keys.push('public_key','verified_fingerprint','executor_id'); break;
    case 'binding': case 'revoke': keys.push('binding_id'); break;
    case 'inspect': keys.push('subject_id'); break;
    case 'cancel': keys.push('subject_id','previous_id'); break;
    case 'claim': case 'renew': case 'complete':
      if(d.action==='complete') {
        keys.push('result_sha256');
        if('object_id' in d || 'size_bytes' in d) keys.push('object_id','size_bytes');
      }
      keys.push('occurrence_id',...pins,'previous_id'); break;
    case 'assign': keys.push(...pins,'previous_id'); break;
    default: return fail('invalid_execution');
  }
  fields(d,keys);
  for(const key of keys) {
    const v = (d as any)[key];
    if(key==='previous_id' && d.action==='assign' && v===null) continue;
    if(key==='size_bytes' && Number.isSafeInteger(v) && v>8388608) continue;
    if(key==='size_bytes') fail('invalid_size');
    const pattern = key.endsWith('_id') ? uuid : key==='subject_field' ? /^[a-z][a-z0-9_]{0,59}_id$/ : key==='family' ? /^[a-z][a-z0-9_]{0,62}$/ :
      key==='action' ? /^[a-z]+$/ : hex;
    if(typeof v!=='string'||!pattern.test(v)) fail('invalid_execution');
  }
  if(!['claim','renew','complete','enroll'].includes(d.action) && body.proof!==undefined)
    fail('unexpected_proof');
}

export function executionDigest(ctx:Context,tower:string,intent:ExecutionIntent) {
  return digest(['nstack.execution.v1',tower,ctx.workspace,ctx.app,ctx.actor,intent]);
}

export function authenticate(ctx:Context,tower:string,body:ExecutionRequest,key:string) {
  // Never accept a cached nostr-tools verification result from a caller.
  const proof = body.proof && JSON.parse(JSON.stringify(body.proof));
  if(!proof || proof.pubkey!==key || proof.kind!==27236 ||
     !Number.isSafeInteger(proof.created_at) || !Array.isArray(proof.tags) || proof.tags.length ||
     proof.content!==executionDigest(ctx,tower,body.intent)) return deny();
  try { if(verifyEvent(proof)) return; } catch {}
  return deny();
}

async function checkDecision(sql:Db,ctx:Context,w:any,d:Pin & {channel_id:string}) {
  const r = await active(sql,ctx);
  const policy = r.manifest.tables[d.family]?.policy?.approval;
  if(policy?.kind!=='decision') return deny();
  async function live(table:string,id:string) {
    await verifyBinding(sql,ctx,r,table);
    const row = await readPhysical(sql,r,table,id);
    if(!row || row.deleted_at || row.container_id!==d.channel_id) return deny();
    return row;
  }
  const decision = await live(d.family,d.decision_id);
  const grant = await live(policy.grants,d.grant_id);
  const edition = await live(policy.versions,d.version_id);
  if(decision.grant_id!==grant.id || decision.version_id!==edition.id ||
     grant.grantee_id!==decision.created_by_actor_id || edition.created_by_actor_id===grant.grantee_id ||
     decision.payload_sha256!==d.payload_sha256 || digest(edition.payload)!==d.payload_sha256 ||
     edition.payload.assigned_device_id!==d.binding_id || d.subject_field==='assigned_device_id' || edition.payload[d.subject_field]!==d.subject_id)
    return deny();
  const [reviewer] = await sql`SELECT a.npub FROM flightdeck_pg_actors a
    JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id
    WHERE m.workspace_id=${ctx.workspace} AND a.id=${grant.grantee_id}`;
  if(!reviewer || !await permission(sql,{...ctx,actor:reviewer.npub},w,'channel.read',d.channel_id)) deny();
}

// The service transaction holds both ACL and workspace/app locks until commit.
type Publisher = (sql:Db, completion:Extract<ExecutionIntent,{action:'complete'}>)=>Promise<void>;
export async function execution(ctx:Context,body:ExecutionRequest,
  publish?: Publisher) {
  validate(body);
  if('object_id' in body.intent) return fail('multipart_required');
  return transaction(ctx,false,(sql,w,actor)=>transition(sql,ctx,w,actor,body,publish));
}

// Internal only. Preflight never consumes a proof or advances the ledger.
export async function transition(sql:Db,ctx:Context,w:any,actor:any,body:ExecutionRequest,
  publish?:Publisher,preflight=false) {
  validate(body);
  const d=body.intent, channel=d.channel_id;
  if('object_id' in d && !preflight && !publish) return fail('multipart_required');
  if(publish && d.action!=='complete') return fail('completion_required');
    if(!w.app_npub || !await permission(sql,ctx,w,'channel.read',channel)) return deny();
    const admin = ['enroll','revoke','assign','cancel'].includes(d.action);
    if(admin && !await permission(sql,ctx,w,'channel.grants.manage',channel)) return deny();
    let head;
    if('subject_id' in d) {
      [head] = await sql`SELECT id,intent,expires_at,recorded_at FROM nstack_app.execution_events
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${channel}
        AND subject_id=${d.subject_id} ORDER BY seq DESC LIMIT 1`;
      if(d.action==='inspect') return {head:head??null};
      if((head?.id??null)!==d.previous_id) return stale();
    }
    if(d.action==='enroll') {
      const fingerprint = createHash('sha256').update(Buffer.from(d.public_key,'hex')).digest('hex');
      const [member] = await sql`SELECT 1 FROM flightdeck_pg_workspace_memberships
        WHERE workspace_id=${ctx.workspace} AND actor_id=${d.executor_id}`;
      const [shared] = await sql`SELECT 1 FROM flightdeck_pg_actors WHERE npub=${nip19.npubEncode(d.public_key)}`;
      if(!member || shared || actor.id===d.executor_id || fingerprint!==d.verified_fingerprint) return deny();
      authenticate(ctx,w.tower_service_npub,body,d.public_key);
    } else if(d.action!=='cancel') {
      const [binding] = await sql`SELECT intent FROM nstack_app.execution_events
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${channel}
        AND action='enroll' AND id=${d.binding_id} AND NOT EXISTS
          (SELECT FROM nstack_app.execution_events WHERE action='revoke' AND binding_id=${d.binding_id})`;
      if(!binding) return deny();
      if(d.action==='binding') return {binding_id:d.binding_id,...binding.intent};
      if(d.action!=='revoke') {
        await checkDecision(sql,ctx,w,d);
        if(d.action==='assign') {
          // First assignment fixes the subject mapping for this decision family.
          // Later assignments cannot create a parallel stream via a different field.
          const [mapping] = await sql`SELECT intent->>'subject_field' AS field
            FROM nstack_app.execution_events WHERE workspace_id=${ctx.workspace}
            AND app_npub=${ctx.app} AND channel_id=${channel} AND action='assign'
            AND intent->>'family'=${d.family} LIMIT 1`;
          if(mapping && mapping.field!==d.subject_field) return deny();
        } else {
          if(actor.id!==binding.intent.executor_id) return deny();
          if(!preflight || body.proof!==undefined) authenticate(ctx,w.tower_service_npub,body,binding.intent.public_key);
          const last = head?.intent;
          if(!last || pins.some(k=>last[k] !== (d as any)[k])) return stale();
          if(d.action==='claim') {
            if(!['assign','complete'].includes(last.action)) return stale();
          } else if(!['claim','renew'].includes(last.action) || last.occurrence_id!==d.occurrence_id) return stale();
        }
      }
    }
    if(preflight) {
      if(d.action!=='complete') return deny();
      return requireLiveFence(sql,d.previous_id);
    }
    const [event] = await sql`SELECT id,recorded_at,expires_at FROM nstack_app.append_execution(
      ${ctx.workspace},${ctx.app},${channel},${actor.id},${sql.json(d)},${body.proof?.id??null},${body.proof?.created_at??null})`;
    if(!event?.id) return stale();
    if(publish && d.action==='complete') {
      await publish(sql,d);
      await requireLiveFence(sql,d.previous_id);
    }
    return event;
}

export async function requireLiveFence(sql:Db,id:string|null) {
  const [live] = await sql`SELECT expires_at FROM nstack_app.execution_events
    WHERE id=${id} AND expires_at>clock_timestamp()`;
  if(!live) return stale();
  return live.expires_at as Date;
}
