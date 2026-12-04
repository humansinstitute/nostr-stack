import { nip19, verifyEvent } from 'nostr-tools';
import { AppDbError } from '../services/app-db';
import type { Table } from './manifest';
export interface EnvelopeRule {
 event_column:string;kind:number;content_column:string;
 tags:Record<string,{column?:string;literal?:string;context?:'workspace_id'|'app_npub'|'record_id'|'resource_id'}>;
}
const fail=(code:string):never=>{throw new AppDbError(code,422,code);};
const closed=(v:any,keys:string[])=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>keys.includes(k));
/** Declarative signature binding, independent of application vocabulary. */
export function validateEnvelopeDeclarations(table:Table) {
 const rules=table.signed_envelopes;if(rules===undefined)return;
 if(!Array.isArray(rules)||!rules.length||rules.length>4)fail('bad_signed_envelopes');
 const used=new Set<string>();
 for(const rule of rules) {
  if(!closed(rule,['event_column','kind','content_column','tags'])||!Number.isInteger(rule.kind)||rule.kind<0||rule.kind>65535||used.has(rule.event_column))fail('bad_signed_envelopes');
  used.add(rule.event_column);
  const event=table.columns?.[rule.event_column],content=table.columns?.[rule.content_column];
  if(!event||event.type!=='text'||event.nullable||event.server||!content||content.type!=='text'||content.nullable||content.server||rule.event_column===rule.content_column)fail('bad_signed_envelope_columns');
  if(!closed(rule.tags,Object.keys(rule.tags??{}))||Object.keys(rule.tags).length<3||Object.keys(rule.tags).length>16)fail('bad_signed_envelope_tags');
  const contexts=new Set<string>();
  for(const [name,binding] of Object.entries(rule.tags)) {
   if(!/^[a-z][a-z0-9_]{0,63}$/.test(name)||!closed(binding,['column','literal','context'])||Object.keys(binding).length!==1)fail('bad_signed_envelope_tags');
   if(binding.column!==undefined){const c=table.columns?.[binding.column];if(!c||!['uuid','text','int','bigint','bool'].includes(c.type)||c.nullable||c.server||c.type==='text'&&c.max_len!>1024)fail('bad_signed_envelope_tags');}
   else if(binding.literal!==undefined){if(typeof binding.literal!=='string'||binding.literal.length>128||binding.literal.includes('\0'))fail('bad_signed_envelope_tags');}
   else if(!['workspace_id','app_npub','record_id','resource_id'].includes(binding.context!))fail('bad_signed_envelope_tags');
   else {if(binding.context==='resource_id'&&table.policy?.mode!=='container')fail('bad_signed_envelope_tags');contexts.add(binding.context!);}
  }
  if(!['workspace_id','app_npub','record_id'].every(c=>contexts.has(c)))fail('signed_envelope_scope_required');
 }
}
/** The NIP-98 actor creates the row; its durable proof remains bound to that
 * original actor and canonical namespace/key even when another authorized actor
 * archives it. Mutable signed fields require a matching original-author proof. */
export function verifyRowEnvelopes(table:Table,row:any,authorNpub:string,scope:{workspace:string;app:string;key:string;resource?:string}) {
 for(const rule of table.signed_envelopes??[]) {
  let event:any,pubkey:string;
  try {
   const decoded=nip19.decode(authorNpub);if(decoded.type!=='npub')fail('invalid_signed_envelope');pubkey=decoded.data;
   if(typeof row[rule.event_column]!=='string')fail('invalid_signed_envelope');
   event=JSON.parse(row[rule.event_column]);
   if(!event||!verifyEvent(event)||event.pubkey!==pubkey||event.kind!==rule.kind||event.content!==row[rule.content_column])fail('invalid_signed_envelope');
   if(!Array.isArray(event.tags)||event.tags.length>32||event.tags.some((t:any)=>!Array.isArray(t)||t.length>8||t.some((v:any)=>typeof v!=='string'||v.length>1024)))fail('invalid_signed_envelope');
  }catch{fail('invalid_signed_envelope');}
  for(const [tag,binding] of Object.entries(rule.tags)) {
   const expected=binding.column!==undefined?(table.columns[binding.column].type==='uuid'?String(row[binding.column]).toLowerCase():String(row[binding.column])):binding.literal!==undefined?binding.literal:
    binding.context==='workspace_id'?scope.workspace.toLowerCase():binding.context==='app_npub'?scope.app:binding.context==='resource_id'?scope.resource?.toLowerCase():scope.key;
   const tags=event.tags.filter((t:string[])=>t[0]===tag);
   if(tags.length!==1||tags[0].length!==2||tags[0][1]!==expected)fail('signed_envelope_binding_mismatch');
  }
 }
}
