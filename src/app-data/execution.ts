import { executionSubject } from '../apps/execution-profiles';
import { workspaceBinding } from './device-authority';
import { boundedObject, checkAdmission } from './execution-admission';
import { nativeCanonicalJson } from '../services/app-db-native';
import { createHash, ECDH, verify } from 'node:crypto';
import { nip19, verifyEvent, type Event } from 'nostr-tools';
import { active, permission, readPhysical, transaction, verifyBinding, type Context } from './service';
import { digest, fail, fields } from './manifest';
import type { Db } from './connections';

const suite = 'p256-sha256-v2';
export type ExecutionDeviceSuite = typeof suite | 'nostr-v1';
export function supportsAdmission(value:unknown):value is ExecutionDeviceSuite {
  return value===suite || value==='nostr-v1';
}
export type P256Proof = {device_suite:typeof suite; created_at:number; nonce:string; sig:string};
export type ExecutionProof = Event | P256Proof;
type Enrollment = {action:'enroll'; executor_id:string; public_key:string; verified_fingerprint:string}
  & {device_suite?:ExecutionDeviceSuite};

type Pin = {
  subject_id:string; subject_field:string; binding_id:string; family:string; decision_id:string;
  version_id:string; grant_id:string; payload_sha256:string; previous_id:string|null;
};
export type ExecutionIntent = {channel_id:string} & (
  | Enrollment
  | {action:'revoke'; binding_id:string}
  | {action:'binding'; binding_id:string}
  | {action:'inspect'; subject_id:string}
  | {action:'cancel'; subject_id:string; previous_id:string}
  | (Pin & ({action:'assign'} | {action:'claim'; occurrence_id:string; start_mode?:'bound-v1'} | {action:'renew'; occurrence_id:string} | {action:'complete'; occurrence_id:string; result_sha256:string;object_id?:string;size_bytes?:number;prepared_id?:string}))
);
export type ExecutionRequest = {intent:ExecutionIntent; proof?:ExecutionProof; result?:Record<string,unknown>};

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{64}$/;
const pins = ['subject_id','subject_field','binding_id','family','decision_id','version_id','grant_id','payload_sha256'];
const deny = ():never => fail('unavailable',404);
const stale = ():never => fail('execution_conflict',409);

function validate(body:ExecutionRequest) {
  fields(body,['intent','proof','result']);
  if('result' in body) {
    boundedObject(body.result);
    if(body.intent?.action!=='complete' || 'object_id' in body.intent ||
       digest(body.result)!==body.intent.result_sha256) fail('invalid_execution_result');
  }
  const d = body.intent;
  const keys = ['action','channel_id'];
  switch(d?.action) {
    case 'enroll':
      keys.push('public_key','verified_fingerprint','executor_id');
      if('device_suite' in d) {
        if(!supportsAdmission(d.device_suite)) return fail('invalid_execution');
        keys.push('device_suite');
      }
      break;
    case 'binding': case 'revoke': keys.push('binding_id'); break;
    case 'inspect': keys.push('subject_id'); break;
    case 'cancel': keys.push('subject_id','previous_id'); break;
    case 'claim': case 'renew': case 'complete':
      if(d.action==='claim' && 'start_mode' in d) keys.push('start_mode');
      if(d.action==='complete') {
        keys.push('result_sha256');
        if('prepared_id' in d) keys.push('prepared_id','object_id','size_bytes');
        else if('object_id' in d || 'size_bytes' in d) keys.push('object_id','size_bytes');
      }
      keys.push('occurrence_id',...pins,'previous_id'); break;
    case 'assign': keys.push(...pins,'previous_id'); break;
    default: return fail('invalid_execution');
  }
  fields(d,keys);
  for(const key of keys) {
    const v = (d as any)[key];
    if(key==='device_suite' || (key==='start_mode' && v==='bound-v1')) continue;
    if(key==='public_key' && 'device_suite' in d && d.device_suite===suite) {
      if(typeof v!=='string'||!/^04[0-9a-f]{128}$/.test(v)) fail('invalid_execution');
      continue;
    }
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

const order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
// SubjectPublicKeyInfo header for id-ecPublicKey with named curve prime256v1.
const spki = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200','hex');

export function authenticate(ctx:Context,tower:string,body:ExecutionRequest,binding:Enrollment) {
  const key = binding.public_key;
  const proof = body.proof;
  if(!proof || typeof proof!=='object' || !Number.isSafeInteger(proof.created_at)) return deny();
  try {
    if('device_suite' in binding && binding.device_suite!=='nostr-v1') {
      if(binding.device_suite!==suite || !('device_suite' in proof) || proof.device_suite!==suite ||
         Object.keys(proof).length!==4 || typeof proof.nonce!=='string' || !hex.test(proof.nonce) ||
         typeof proof.sig!=='string' || !/^[0-9a-f]{128}$/.test(proof.sig) || !/^04[0-9a-f]{128}$/.test(key))
        return deny();
      const raw = Buffer.from(key,'hex');
      if(!raw.equals(ECDH.convertKey(raw,'prime256v1') as Buffer) ||
         createHash('sha256').update(raw).digest('hex')!==binding.verified_fingerprint) return deny();
      const r = BigInt('0x'+proof.sig.slice(0,64)), s = BigInt('0x'+proof.sig.slice(64));
      if(r<1n || r>=order || s<1n || s>order/2n) return deny();
      const message = Buffer.from(nativeCanonicalJson(['nstack.execution.v2',suite,tower,ctx.workspace,
        ctx.app,ctx.actor,binding.verified_fingerprint,proof.created_at,proof.nonce,body.intent]));
      if(!verify('sha256',message,{key:Buffer.concat([spki,raw]),format:'der',type:'spki',
        dsaEncoding:'ieee-p1363'},Buffer.from(proof.sig,'hex'))) return deny();
      return {id:'p256-v2.'+createHash('sha256').update(message).digest('hex'),created_at:proof.created_at};
    }
    // Never accept a cached nostr-tools verification result from a caller.
    const event = JSON.parse(JSON.stringify(proof));
    fields(event,['id','pubkey','kind','created_at','tags','content','sig']);
    if(hex.test(key) && event.pubkey===key && event.kind===27236 &&
       Array.isArray(event.tags) && !event.tags.length &&
       event.content===executionDigest(ctx,tower,body.intent) && verifyEvent(event))
      return {id:event.id,created_at:event.created_at};
  } catch { /* malformed key, event or signature */ }
  return deny();
}

// Historical verification may read a revoked enrollment. Only transition can
// authorize a new publication, with a live binding and unspent predecessor.
export async function receiptProof(sql:Db,ctx:Context,w:{tower_service_npub:string;app_npub:string},actorId:string,body:ExecutionRequest) {
  validate(body);
  const d=body.intent;
  if(d.action!=='complete') return deny();
  const [legacy]=await sql`SELECT intent FROM nstack_app.execution_events
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
    AND action='enroll' AND id=${d.binding_id}`;
  const binding=ctx.device ? await workspaceBinding(sql,ctx,w,d.binding_id,d.channel_id) : legacy;
  if(binding?.intent.executor_id!==actorId) return deny();
  return authenticate(ctx,w.tower_service_npub,body,binding.intent);
}

export async function checkDecision(sql:Db,ctx:Context,w:any,d:Pin & {channel_id:string},action='admit') {
  const r = await active(sql,ctx);
  const policy = r.manifest.tables[d.family]?.policy?.approval;
  if(policy?.kind!=='decision') return deny();
  async function live(table:string,id:string) {
    await verifyBinding(sql,ctx,r,table);
    const row = await readPhysical(sql,r,table,id);
    if(!row || row.deleted_at || row.container_id!==d.channel_id) return deny();
    return row;
  }
  const edition = await live(policy.versions,d.version_id);
  if(digest(edition.payload)!==d.payload_sha256 || edition.payload.assigned_device_id!==d.binding_id ||
     d.subject_field==='assigned_device_id' || edition.payload[d.subject_field]!==d.subject_id) return deny();

  const subject=executionSubject(r.manifest.app_slug,r.manifest.version,digest(r.manifest),d.family);
  if(subject) {
    if(d.subject_field!==subject.field || edition.payload[subject.versionField]!==d.version_id ||
       !subject.eligible(await live(subject.table,d.subject_id),action)) return deny();
    const manual=edition.payload.triggers.filter((item:any)=>item.kind==='manual');
    if(manual.length>1) return deny();
    let settings;
    try {settings=manual.length?JSON.parse(manual[0].config_json):{};} catch {return deny();}
    const [channel]=await sql`SELECT c.scope_id FROM flightdeck_pg_channels c
      JOIN flightdeck_pg_scopes s ON c.workspace_id=s.workspace_id AND c.scope_id=s.id
      WHERE c.workspace_id=${ctx.workspace} AND c.id=${d.channel_id} AND c.archived_at IS NULL AND s.archived_at IS NULL`;
    if(!channel || !settings || typeof settings!=='object' || Array.isArray(settings) ||
       (settings.channel_id!=null && settings.channel_id!==d.channel_id) ||
       (settings.scope_id!=null && settings.scope_id!==channel.scope_id) ||
       (settings.post_to_chat!==undefined && typeof settings.post_to_chat!=='boolean')) return deny();
    // A direct assignment uses a fresh execution generation, never a stored
    // decision. A coincident legacy grant/version UUID must still honor revocation.
    if(d.grant_id===d.version_id) {
      await verifyBinding(sql,ctx,r,d.family);
      if(!await readPhysical(sql,r,d.family,d.decision_id)) return edition.payload;
    }
  }
  const decision = await live(d.family,d.decision_id);
  const grant = await live(policy.grants,d.grant_id);
  if(decision.grant_id!==grant.id || decision.version_id!==edition.id ||
     grant.grantee_id!==decision.created_by_actor_id || edition.created_by_actor_id===grant.grantee_id ||
     decision.payload_sha256!==d.payload_sha256) return deny();
  const [reviewer] = await sql`SELECT a.npub FROM flightdeck_pg_actors a
    JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id
    WHERE m.workspace_id=${ctx.workspace} AND a.id=${grant.grantee_id}`;
  if(!reviewer || !await permission(sql,{...ctx,device:undefined,actor:reviewer.npub},w,'channel.read',d.channel_id)) deny();
  return edition.payload;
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
    if(ctx.device && (admin || (!['binding','inspect'].includes(d.action) &&
       !await permission(sql,ctx,w,'channel.write',channel)))) return deny();
    if(admin && !await permission(sql,ctx,w,'channel.grants.manage',channel)) return deny();
    let head;
    let bound=false;
    let verified:ReturnType<typeof authenticate>|undefined;
    if('subject_id' in d) {
      [head] = await sql`SELECT id,intent,expires_at,recorded_at FROM nstack_app.execution_events
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${channel}
        AND subject_id=${d.subject_id} ORDER BY seq DESC LIMIT 1`;
      if(d.action==='inspect') return {head:head??null};
      if('family' in d) {
        const {manifest}=await active(sql,ctx);
        bound=!!executionSubject(manifest.app_slug,manifest.version,digest(manifest),d.family);
      }
      // A legacy runner expects an expiry and would abandon a consumed occurrence.
      if(d.action==='claim' && (bound ? d.start_mode!=='bound-v1' : 'start_mode' in d)) return stale();
      if(!(bound && d.action==='complete') && (head?.id??null)!==d.previous_id) return stale();
    }
    if(d.action==='enroll') {
      const fingerprint = createHash('sha256').update(Buffer.from(d.public_key,'hex')).digest('hex');
      const [member] = await sql`SELECT 1 FROM flightdeck_pg_workspace_memberships
        WHERE workspace_id=${ctx.workspace} AND actor_id=${d.executor_id}`;
      const [shared] = d.device_suite===suite ? [] : await sql`SELECT 1 FROM flightdeck_pg_actors WHERE npub=${nip19.npubEncode(d.public_key)}`;
      if(!member || shared || actor.id===d.executor_id || fingerprint!==d.verified_fingerprint) return deny();
      verified=authenticate(ctx,w.tower_service_npub,body,d);
    } else if(d.action!=='cancel') {
      const [legacy] = await sql`SELECT intent FROM nstack_app.execution_events
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${channel}
        AND action='enroll' AND id=${d.binding_id} AND NOT EXISTS
          (SELECT FROM nstack_app.execution_events WHERE action='revoke' AND binding_id=${d.binding_id})`;
      if(!legacy && d.action==='revoke') return deny();
      const binding=legacy??await workspaceBinding(sql,ctx,w,d.binding_id,channel);
      if(!legacy && d.action==='assign' && actor.kind!=='human') return deny();
      if(d.action==='binding') return {binding_id:d.binding_id,...binding.intent};
      if(d.action!=='revoke') {
        const payload=await checkDecision(sql,ctx,w,d,d.action);
        if('triggers' in payload && d.action!=='assign') {
          if(!supportsAdmission(binding.intent.device_suite)) return deny();
          await checkAdmission(sql,ctx,w,d);
        }
        if(d.action==='assign') {
          // The transaction locks keep the head and binding stable through append.
          // Revocation ends a lease immediately, even before its server deadline.
          if(!bound && head && ['claim','renew'].includes(head.intent.action)) {
            const [live] = await sql`SELECT 1 FROM nstack_app.execution_events lease
              WHERE lease.id=${head.id} AND lease.expires_at>clock_timestamp()
              AND NOT EXISTS (SELECT FROM nstack_app.execution_events revoked
                WHERE revoked.action='revoke' AND revoked.binding_id=lease.binding_id)
              AND NOT EXISTS (SELECT FROM nstack_app.device_changes WHERE device_id=lease.binding_id AND action='revoke')`;
            if(live) return stale();
          }
          // First assignment fixes the subject mapping for this decision family.
          // Later assignments cannot create a parallel stream via a different field.
          const [mapping] = await sql`SELECT intent->>'subject_field' AS field
            FROM nstack_app.execution_events WHERE workspace_id=${ctx.workspace}
            AND app_npub=${ctx.app} AND channel_id=${channel} AND action='assign'
            AND intent->>'family'=${d.family} LIMIT 1`;
          if(mapping && mapping.field!==d.subject_field) return deny();
        } else {
          if(actor.id!==binding.intent.executor_id) return deny();
          if(!preflight || body.proof!==undefined) verified=authenticate(ctx,w.tower_service_npub,body,binding.intent);
          const last = head?.intent;
          if(!last || pins.some(k=>last[k] !== (d as any)[k])) return stale();
          if(bound) {
            if(d.action==='renew') return stale();
            if(d.action==='complete') {
              const [start]=await sql`SELECT id,intent FROM nstack_app.execution_events
                WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${channel}
                AND subject_id=${d.subject_id} AND intent->>'occurrence_id'=${d.occurrence_id}
                ORDER BY seq DESC LIMIT 1`;
              if(!start || start.id!==d.previous_id || !['claim','renew'].includes(start.intent.action)
                 || pins.some(k=>start.intent[k] !== (d as any)[k])) return stale();
            } else if(!['assign','complete','claim','renew'].includes(last.action)) return stale();
          } else if(d.action==='claim') {
            if(!['assign','complete'].includes(last.action)) return stale();
          } else if(!['claim','renew'].includes(last.action) || last.occurrence_id!==d.occurrence_id) return stale();
        }
      }
    }
    if(preflight) {
      if(d.action!=='complete') return deny();
      return bound ? undefined : requireLiveFence(sql,d.previous_id);
    }
    const append=bound && d.action!=='assign' ? sql`nstack_app.append_bound_run` : sql`nstack_app.append_execution`;
    const [event] = await sql`SELECT id,recorded_at,expires_at FROM ${append}(
      ${ctx.workspace},${ctx.app},${channel},${actor.id},${sql.json(d)},${verified?.id??null},${verified?.created_at??null})`;
    if(!event?.id) return stale();
    if(d.action==='complete') {
      await sql`UPDATE nstack_app.execution_step_attempts SET state='failed',closed_at=clock_timestamp()
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${channel}
          AND subject_id=${d.subject_id} AND occurrence_id=${d.occurrence_id} AND state='active'`;
    }
    if(body.result && d.action==='complete') {
      await sql`INSERT INTO nstack_app.execution_results(event_id,result)
        VALUES (${event.id},${sql.json(body.result as any)})`;
      if(!bound) await requireLiveFence(sql,d.previous_id);
    }
    if(publish && d.action==='complete') {
      await publish(sql,d);
      if(!bound) await requireLiveFence(sql,d.previous_id);
    }
    return event;
}

export async function requireLiveFence(sql:Db,id:string|null) {
  const [live] = await sql`SELECT expires_at FROM nstack_app.execution_events
    WHERE id=${id} AND expires_at>clock_timestamp()`;
  if(!live) return stale();
  return live.expires_at as Date;
}
