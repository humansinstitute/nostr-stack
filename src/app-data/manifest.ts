import { nativeDigest, nativeIdentifier } from '../services/app-db-native';
import { AppDbError } from '../services/app-db';
import Ajv from 'ajv';
import { validateEnvelopeDeclarations, type EnvelopeRule } from './signed-envelope';
export const fail = (code: string, status = 400): never => { throw new AppDbError(code,status,code); };
export const ident = nativeIdentifier;
export const digest = nativeDigest;
export function fields(value: any, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k=>!keys.includes(k))) fail('invalid_fields');
}
export type Column = {type:'uuid'|'text'|'int'|'bigint'|'bool'|'timestamptz'|'json';nullable?:boolean;default?:any;max_len?:number;enum?:string[];max_bytes?:number;schema?:any;immutable?:boolean;monotonic?:'increase'|'decrease';transitions?:Record<string,string[]>;initial?:string[];server?:'now'|'counter'};
export type ChannelApproval =
  | { kind: 'grant'; decisions: string }
  | { kind: 'decision'; grants: string; versions: string };
export type Table = {edit_session_required?:boolean;resource_key?:boolean;signed_envelopes?:EnvelopeRule[];revision_history?:boolean;profile:'MR'|'IH';key_scope?:'global'|'actor';columns:Record<string,Column>;indexes:string[][];unique?:string[][];foreign_keys?:{columns:string[];table:string;references:string[];on_delete:'restrict';same_creator?:boolean}[];policy:{approval?:ChannelApproval;mode:'owner_only'|'container'|'owner_or_grant';owner_column?:string;delegation?:string;grants?:{table:string;grantee_column:string;read_column?:string;write_column?:string};read?:string;insert?:string;update_own?:string;update_any?:string;delete_own?:string;delete_any?:string}};
export type Manifest = {legacy_read_version?:number;version:number;app_slug:string;verbs:Record<string,string>;tables:Record<string,Table>};
/** Existing channel-anchored registered permissions an app verb may alias, by class. Grant-management
 * (channel.manage/grant/grants.*) and every workspace/scope-anchored permission are deliberately absent. */
export const readAliases=['resource.read','channel.read','task.read','doc.read','file.read','audio_note.read'];
export const manageAliases=['resource.manage'];
export const writeAliases=['resource.write','channel.write','task.create','task.update','task.comment','comment.create','doc.write','file.write','audio_note.write'];
/** Closed registry of existing owner-to-actor delegation sources (read by the engine, never written). */
export const delegations:Record<string,string>={daily_scope:'flightdeck_pg_daily_scope_agent_access'};
const system = ['workspace_id','row_version','created_at','updated_at','created_by_actor_id','updated_by_actor_id','deleted_at','container_id'];
export const literal = (v:any):string => v===null?'NULL':typeof v==='boolean'?(v?'TRUE':'FALSE'):typeof v==='number'&&Number.isFinite(v)?String(v):typeof v==='object'?`'${JSON.stringify(v).replaceAll("'","''")}'::jsonb`:`'${String(v).replaceAll("'","''")}'`;
function schema(s:any, depth=0) {
  fields(s,['type','properties','required','enum','minLength','maxLength','minimum','maximum','items','maxItems','additionalProperties']);
  if (depth>4 || !['object','array','string','number','integer','boolean','null'].includes(s.type)) fail('bad_json_schema');
  if(s.type==='object') {if(s.additionalProperties!==false) fail('json_schema_must_be_closed');for(const child of Object.values(s.properties??{})) schema(child,depth+1);}
  if(s.type==='array') {if(!Number.isSafeInteger(s.maxItems)||s.maxItems<0||s.maxItems>1000||!s.items) fail('unbounded_json_array');schema(s.items,depth+1);}
  try {new Ajv({strict:true}).compile(s);} catch {fail('bad_json_schema');}
}
export function validateManifest(m:any): asserts m is Manifest {
  fields(m,['version','app_slug','verbs','tables','legacy_read_version']);
  if(m.legacy_read_version !== undefined && (!Number.isSafeInteger(m.legacy_read_version) || m.legacy_read_version < 1 || m.legacy_read_version >= m.version)) fail('bad_read_profile');
  if(!Number.isSafeInteger(m.version)||m.version<1||!/^[a-z][a-z0-9_]{0,31}$/.test(m.app_slug)) fail('bad_manifest');
  fields(m.verbs,Object.keys(m.verbs??{}));
  if(Object.keys(m.verbs).length>64) fail('too_many_verbs');
  for(const [v,alias] of Object.entries(m.verbs)) if(!v.startsWith(m.app_slug+'.')||!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(v)||![...readAliases,...writeAliases,...manageAliases].includes(alias as string)) fail('bad_verb');
  fields(m.tables,Object.keys(m.tables??{}));
  if(Object.keys(m.tables).length<1||Object.keys(m.tables).length>100) fail('table_limit');
  for(const [name,t] of Object.entries(m.tables) as [string,Table][]) {
    ident(name); fields(t,['edit_session_required','resource_key','signed_envelopes','revision_history','profile','key_scope','columns','indexes','unique','foreign_keys','policy']);
    if(t.resource_key!==undefined&&(typeof t.resource_key!=='boolean'||t.resource_key&&(t.policy?.mode!=='container'||t.columns?.id?.type!=='uuid')))fail('bad_resource_key');
    if(t.edit_session_required!==undefined&&(typeof t.edit_session_required!=='boolean'||t.edit_session_required&&(t.profile!=='MR'||t.key_scope==='actor')))fail('bad_edit_session_requirement');
    validateEnvelopeDeclarations(t);
    if(t.revision_history!==undefined&&(typeof t.revision_history!=='boolean'||t.revision_history&&t.profile!=='MR'))fail('bad_revision_history');
    if(!['MR','IH'].includes(t.profile)) fail('unsupported_profile');
    if(t.key_scope!==undefined&&!['global','actor'].includes(t.key_scope)) fail('bad_key_scope');
    // Actor-keyed rows may reference only other actor-keyed tables (the reference is scoped to the same actor);
    // a mixed global/actor reference has no single owner scope and stays unsupported.
    if(t.key_scope==='actor'&&(t.policy?.update_any||t.policy?.delete_any)) fail('actor_key_scope_unsupported');
    for(const fk of Array.isArray(t.foreign_keys)?t.foreign_keys:[]) {const target=m.tables?.[fk?.table];if(target&&(target.key_scope==='actor')!==(t.key_scope==='actor')) fail('actor_key_scope_unsupported');}
    fields(t.columns,Object.keys(t.columns??{}));
    if(Object.keys(t.columns).length>64-system.length||!t.columns.id||!['uuid','text'].includes(t.columns.id.type)||t.columns.id.nullable||'default' in t.columns.id) fail('bad_columns');
    for(const [c,d] of Object.entries(t.columns)) {
      ident(c);if(system.includes(c)) fail('reserved_column');
      fields(d,['type','nullable','default','max_len','enum','max_bytes','schema','immutable','monotonic','transitions','initial','server']);
      if(!['uuid','text','int','bigint','bool','timestamptz','json'].includes(d.type)) fail('unsupported_type');
      if(d.nullable!==undefined&&typeof d.nullable!=='boolean'||d.immutable!==undefined&&typeof d.immutable!=='boolean') fail('bad_column');
      if(d.type==='text'&&(!Number.isSafeInteger(d.max_len)||d.max_len!<1||d.max_len!>32768)) fail('bad_text_bound');
      if(d.enum&& (d.type!=='text'||!Array.isArray(d.enum)||d.enum.length<1||d.enum.length>256||new Set(d.enum).size!==d.enum.length||d.enum.some(e=>typeof e!=='string'||e.length>d.max_len!))) fail('bad_enum');
      if(d.type==='json') {if(!Number.isSafeInteger(d.max_bytes)||d.max_bytes!<1||d.max_bytes!>65536) fail('bad_json_bound');schema(d.schema);}
      if('default' in d) value(d,d.default);
      rule(d);
    }
    if(!Array.isArray(t.indexes)||t.indexes.length>16|| (t.unique?.length??0)>16 ||(t.foreign_keys?.length??0)>16) fail('index_limit');
    for(const index of [...t.indexes,...t.unique??[]]) {
      if(!Array.isArray(index)||index.length<1||index.length>8||new Set(index).size!==index.length||index.some(c=>!t.columns[c]&&!['container_id','created_by_actor_id'].includes(c))) fail('bad_index');
    }
    fields(t.policy,['mode','approval','owner_column','delegation','grants','read','insert','update_own','update_any','delete_own','delete_any']);
    if(!['owner_only','container','owner_or_grant'].includes(t.policy.mode)) fail('unsupported_policy');
    if(t.policy.mode!=='owner_or_grant'&&(t.policy.owner_column!==undefined||t.policy.delegation!==undefined||t.policy.grants!==undefined)) fail('bad_policy');
    if(t.policy.mode==='owner_or_grant') {
      const p=t.policy,o=t.columns[p.owner_column as string];
      // Exactly one authority: a named legacy platform adapter, or an app-owned grants table in this namespace.
      if(!o||o.type!=='uuid'||o.nullable||!o.immutable||(p.delegation===undefined)===(p.grants===undefined)||t.key_scope==='actor'||t.foreign_keys?.length||Object.keys(p).some(k=>!['mode','owner_column','delegation','grants'].includes(k))||Object.values((m as Manifest).tables).some(x=>x.foreign_keys?.some(fk=>fk.table===name))) fail('bad_owner_or_grant_policy');
      if(p.delegation!==undefined&&!Object.hasOwn(delegations,p.delegation)) fail('bad_owner_or_grant_policy');
      if(p.grants!==undefined) {
        fields(p.grants,['table','grantee_column','read_column','write_column']);
        const g=m.tables[p.grants.table],col=(c?:string)=>c===undefined?undefined:g?.columns?.[c];
        // Grants live in an owner_only table, so only the grantor (its creator) can issue or revoke them: delegates cannot re-delegate, and a self-grant is refused at write time.
        if(!g||p.grants.table===name||g.profile!=='MR'||g.policy?.mode!=='owner_only'||g.foreign_keys?.length) fail('bad_grants_table');
        const who=col(p.grants.grantee_column);
        if(!who||who.type!=='uuid'||who.nullable||!who.immutable||(p.grants.read_column===undefined&&p.grants.write_column===undefined)) fail('bad_grants_table');
        for(const c of [p.grants.read_column,p.grants.write_column]) if(c!==undefined&&(col(c)?.type!=='bool'||col(c)?.nullable)) fail('bad_grants_table');
      }
    }
    if(t.policy.approval!==undefined) validateApproval(m,name,t);
    else if(t.policy.mode==='container') {
      if(!t.policy.read||!t.policy.insert) fail('policy_verbs_required');
      for(const [op,v] of Object.entries(t.policy)) if(op!=='mode'&&(typeof v!=='string'||!m.verbs[v]||!(op==='read'?readAliases:[...writeAliases,...manageAliases]).includes(m.verbs[v]))) fail('bad_policy_verb');
    }
    for(const fk of t.foreign_keys??[]) {
      fields(fk,['columns','table','references','on_delete','same_creator']);
      if(fk.same_creator!==undefined&&typeof fk.same_creator!=='boolean'||fk.same_creator&&(!Array.isArray(fk.columns)||fk.columns.some(c=>!t.columns[c]?.immutable)))fail('bad_foreign_key');
      if(fk.on_delete!=='restrict'||!Array.isArray(fk.columns)||!Array.isArray(fk.references)||fk.columns.length!==1||fk.references.length!==1||fk.references[0]!=='id'||!m.tables[fk.table]||fk.columns.some(c=>!t.columns[c])||t.columns[fk.columns[0]].type!==m.tables[fk.table].columns.id.type) fail('bad_foreign_key');
    }
  }
}
export function hasChannelApprovals(m: Manifest) {
  return Object.values(m.tables).some(t => t.policy.approval !== undefined);
}

// A reserved policy replaces ordinary mutation verbs. No alternate write path or
// grant reuse across decision families. Fixed shapes make additive drift fail closed.
function validateApproval(m: Manifest, name: string, t: Table) {
  const a = t.policy.approval!;
  const invalid = () => fail('bad_channel_approval', 422);
  fields(t.policy, ['mode', 'read', 'approval']);
  if (t.policy.mode !== 'container' || m.verbs[t.policy.read!] !== 'channel.read'
    || t.profile !== 'MR' || t.key_scope === 'actor' || t.resource_key || t.edit_session_required
    || t.signed_envelopes || !a || typeof a !== 'object') invalid();
  const id = { type: 'uuid' };
  const ref = { ...id, immutable: true };
  if (a.kind === 'grant') {
    fields(a, ['kind', 'decisions']);
    const target = m.tables[a.decisions]?.policy?.approval;
    if (typeof a.decisions !== 'string' || target?.kind !== 'decision' || target.grants !== name
      || !t.indexes.some(index => index[0] === 'grantee_id')
      || digest(t.columns) !== digest({ id, grantee_id: ref }) || t.foreign_keys?.length || t.unique?.length) invalid();
  } else if (a.kind === 'decision') {
    fields(a, ['kind', 'grants', 'versions']);
    const grant = m.tables[a.grants]?.policy?.approval;
    const v = m.tables[a.versions];
    if (typeof a.grants !== 'string' || grant?.kind !== 'grant' || grant.decisions !== name
      || typeof a.versions !== 'string' || v?.profile !== 'IH' || v.policy?.mode !== 'container'
      || m.verbs[v.policy.read!] !== 'channel.read' || v.columns?.id?.type !== 'uuid'
      || v.columns?.payload?.type !== 'json' || v.columns.payload.nullable
      || Object.keys(v.columns).length !== 2 || v.foreign_keys?.length
      || digest(t.columns) !== digest({ id, grant_id: ref, version_id: ref,
        payload_sha256: { type: 'text', max_len: 64, immutable: true } })
      || digest(t.unique ?? []) !== digest([['version_id']])) invalid();
    const keys = t.foreign_keys ?? [];
    if (keys.length !== 2 || !keys.some(k => k.columns?.[0] === 'grant_id' && k.table === a.grants)
      || !keys.some(k => k.columns?.[0] === 'version_id' && k.table === a.versions)) invalid();
  } else invalid();
}

/** Declarative, server-enforced column rules. All are additive-only on new columns. */
function rule(d:Column) {
 if(d.monotonic!==undefined&&(!['increase','decrease'].includes(d.monotonic)||!['int','bigint','timestamptz'].includes(d.type))) fail('bad_monotonic');
 if(d.server!==undefined&&(d.server==='now'?d.type!=='timestamptz':d.server==='counter'?!['int','bigint'].includes(d.type):true)||d.server&&(d.nullable||'default' in d||d.immutable||d.monotonic||d.transitions||d.initial)) fail('bad_server_column');
 if(d.transitions!==undefined) {
  const states=d.enum;
  if(!states||!d.transitions||typeof d.transitions!=='object'||Array.isArray(d.transitions)) fail('bad_transitions');
  for(const [from,to] of Object.entries(d.transitions)) if(!states!.includes(from)||!Array.isArray(to)||to.length>states!.length||to.some(x=>!states!.includes(x))) fail('bad_transitions');
 }
 if(d.initial!==undefined&&(!d.enum||!Array.isArray(d.initial)||!d.initial.length||d.initial.some(x=>!d.enum!.includes(x)))) fail('bad_initial');
 if(d.initial&&'default' in d&&!d.initial.includes(d.default as string)) fail('bad_initial');
}
export function value(d:Column,v:any) {
  if(v===null) {if(!d.nullable) fail('null_forbidden');return;}
  if(d.type==='text'&&(typeof v!=='string'||v.length>d.max_len!||v.includes('\0')||d.enum&&!d.enum.includes(v))) fail('bad_text');
  if(d.type==='uuid'&&(typeof v!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v))) fail('bad_uuid');
  if(d.type==='int'&&(!Number.isInteger(v)||v< -2147483648||v>2147483647)) fail('bad_int');
  if(d.type==='bigint'&&(typeof v!=='string'||! /^-?(0|[1-9][0-9]{0,18})$/.test(v)||BigInt(v)<-9223372036854775808n||BigInt(v)>9223372036854775807n)) fail('bad_bigint');
  if(d.type==='bool'&&typeof v!=='boolean') fail('bad_bool');
  if(d.type==='timestamptz'&&(typeof v!=='string'||!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(v)||!Number.isFinite(Date.parse(v)))) fail('bad_timestamp');
  if(d.type==='json'&&(Buffer.byteLength(JSON.stringify(v))>d.max_bytes!||!new Ajv({strict:true}).compile(d.schema)(v))) fail('bad_json');
}
export function additive(old:Manifest|undefined,m:Manifest) {
  if(!old) return;
  if(old.app_slug!==m.app_slug) fail('non_additive',409);
  for(const [v,a] of Object.entries(old.verbs)) if(m.verbs[v]!==a) fail('non_additive',409);
  for(const [n,t] of Object.entries(old.tables)) {
    const next=m.tables[n];if(t.edit_session_required&&!next?.edit_session_required)fail('non_additive',409);if(!!t.resource_key!==!!next?.resource_key)fail('non_additive',409);if(digest(t.signed_envelopes??[])!==digest(next?.signed_envelopes??[]))fail('non_additive',409);if(t.revision_history&&!next?.revision_history)fail('non_additive',409);if(!next||t.profile!==next.profile||(t.key_scope??'global')!==(next.key_scope??'global')||digest(t.policy)!==digest(next.policy)||digest(t.unique??[])!==digest(next.unique??[])||digest(t.foreign_keys??[])!==digest(next.foreign_keys??[])) fail('non_additive',409);
    for(const index of t.indexes) if(!next.indexes.some(i=>digest(i)===digest(index))) fail('non_additive',409);
    for(const [c,d] of Object.entries(t.columns)) {
      const nd=next.columns[c];if(!nd) fail('non_additive',409);
      const base=(x:Column)=>({...x,max_len:undefined,max_bytes:undefined,enum:undefined});
      if(digest(base(d))!==digest(base(nd))||(nd.max_len??0)<(d.max_len??0)||(nd.max_bytes??0)<(d.max_bytes??0)||d.enum&&(!nd.enum||d.enum.some(e=>!nd.enum!.includes(e)))||!d.enum&&nd.enum) fail('non_additive',409);
    }
    for(const [c,d] of Object.entries(next.columns)) if(!t.columns[c]&&!d.nullable&&!('default' in d)) fail('new_column_needs_default',409);
  }
}
export function columnSql(c:string,d:Column) {
  const q=ident(c), type={uuid:'uuid',text:'text COLLATE "C"',int:'integer',bigint:'bigint',bool:'boolean',timestamptz:'timestamptz',json:'jsonb'}[d.type];
  return `${q} ${type}${d.nullable?'':' NOT NULL'}${'default' in d?' DEFAULT '+literal(d.default):''}`;
}
export function checks(c:string,d:Column) {
  const q=ident(c),parts=[];
  if(d.type==='text') {parts.push(`length(${q})<=${d.max_len}`);if(d.enum) parts.push(`${q} IN (${d.enum.map(literal).join(',')})`);}
  if(d.type==='json') parts.push(`octet_length(${q}::text)<=${d.max_bytes}`);
  if(c==='id'&&d.type==='text') parts.push(`${q} ~ '^[A-Za-z0-9._:-]{1,128}$'`);
  return parts.length?`CHECK (${parts.join(' AND ')})`:'';
}

/** A compatibility profile permits only new columns/tables, never reinterpretation of an old field or policy. */
export function verifyReadProfile(old: Manifest, current: Manifest) {
  additive(old, current);
  for (const [name, t] of Object.entries(old.tables)) for (const [column, definition] of Object.entries(t.columns))
    if (digest(definition) !== digest(current.tables[name].columns[column])) fail('unsafe_read_profile',409);
}
