import { checkRemoteEvent } from './remote-agent';
import { agentTable, designation, validDelegateEdition } from './agent-designation';
import { executionSubject } from '../apps/execution-profiles';
import { deviceAuthority, deviceProfile, permitted, type DeviceAuthority } from './device-authority';
import { verifyCreatorBoundReferences } from './creator-bound-references';
import { requireManagePolicyEngine } from './member-authority';
import { editSessionDb, validateEditSessionInput, validateEditSessionProof, verifyEditSessionEngine } from './edit-sessions';
import { canonicalWorkspaceId, normalizeWorkspaceContext } from './workspace-context';
import { verifyRowEnvelopes } from './signed-envelope';
import { readRevisionHistory, validateRevisionHistoryInput, verifyRevisionHistoryEngine } from './revision-history';
import { nip19 } from 'nostr-tools';
import { randomUUID } from 'crypto';
import { requireCoreWorkspaceOwner, corePermission, allowedCoreContainers } from './core-authority';
import { authorizeFlightDeckPgOperation } from '../services/flightdeck-pg-authorization';
import { connection,verifyRole,type Db } from './connections';
import { snapshotLimits,SnapshotLimitError } from './limits';
import { hasChannelApprovals,additive,checks,columnSql,delegations,digest,fail,fields,ident,literal,validateManifest,verifyReadProfile,value,readAliases,writeAliases,manageAliases,type Column,type Manifest,type Table } from './manifest';
export type Context={device?:DeviceAuthority;deviceManifest?:string;workspace:string;app:string;actor:string;readVersion?:number;approvalEvent?:Record<string,unknown>};
const aclTables='flightdeck_pg_workspaces,flightdeck_pg_actors,flightdeck_pg_workspace_memberships,flightdeck_pg_channels,flightdeck_pg_scopes,flightdeck_pg_permission_grants,flightdeck_pg_group_memberships,flightdeck_pg_group_edges,workspace_apps';
export async function transaction<T>(ctx:Context,ddl:boolean,fn:(sql:Db,w:any,actor:any)=>Promise<T>,allowUnregistered=false):Promise<T> {
 normalizeWorkspaceContext(ctx);
 return connection(ddl).begin(async tx=>{
  const sql=tx as unknown as Db;await verifyRole(sql,ddl);
  const {w,actor}=await lockAppContext(sql,ctx,allowUnregistered);
  return fn(sql,w,actor);
 }) as unknown as Promise<T>;
}
export async function lockAppContext(sql:Db,ctx:Context,allowUnregistered=false) {
 try {const decoded=nip19.decode(ctx.app);if(decoded.type!=='npub'||nip19.npubEncode(decoded.data as string)!==ctx.app) fail('bad_app');}catch{fail('bad_app');}
  await sql`SELECT nstack_app.lock_authority()`;
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.workspace+':'+ctx.app},5))`;
  const [w]=await sql`SELECT * FROM flightdeck_pg_workspaces WHERE id=${ctx.workspace}`;
  const [registered]=w?.app_npub===null ? await sql`SELECT 1 FROM nstack_app.registrations WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}` : w?await sql`SELECT 1 FROM workspace_apps WHERE workspace_owner_npub=${w.workspace_owner_npub} AND app_npub=${ctx.app} AND enabled=true`:[];
  if(ctx.device) {
    if(!registered) return fail('unavailable',404);
    await deviceProfile(sql,ctx,w);
    const {row,authority}=await deviceAuthority(sql,ctx,ctx.device.id);
    if(ctx.actor!==row.signer_npub) return fail('unavailable',404);
    ctx.device=authority;
    return {w,actor:{id:row.id,kind:'device',npub:ctx.actor,enrollment:row.enrollment}};
  }
  const [actor]=await sql`SELECT a.* FROM flightdeck_pg_actors a JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id WHERE m.workspace_id=${ctx.workspace} AND a.npub=${ctx.actor}`;
  if(!w||!actor||!registered&&!allowUnregistered) fail('unavailable',404);
  return {w,actor};
}
export async function permission(sql:Db,ctx:Context,w:any,verb:string,container?:string) {
 if(ctx.device)return permitted(ctx.device,container,verb);
 if(w.app_npub===null)return corePermission(sql,ctx,verb,container);
 if(manageAliases.includes(verb))return false; // No legacy resource.manage adapter.
 const decision=await authorizeFlightDeckPgOperation({actorNpub:ctx.actor,appNpub:w.app_npub,workspaceId:ctx.workspace,permission:verb as any,resource:container?{type:'channel',channelId:container}:{type:'workspace'}},sql);
 return decision.allowed;
}
async function manage(sql:Db,ctx:Context,w:any){if(w.app_npub===null){await requireCoreWorkspaceOwner(sql,ctx);return;}if(!await permission(sql,ctx,w,'workspace.manage')) fail('unavailable',404);}
export async function registration(ctx:Context) {
 return transaction(ctx,true,async(sql,w)=>{
  if(w.app_npub===null)fail('exact_approval_required',409);
  await manage(sql,ctx,w);
  const schema='app_'+digest([ctx.workspace,ctx.app]).slice(0,40);
  const [old]=await sql`SELECT * FROM nstack_app.registrations WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}`;
  if(old) return {registration:old};
  const [collision]=await sql`SELECT 1 FROM pg_namespace WHERE nspname=${schema}`;
  if(collision) fail('namespace_collision',409);
  const [r]=await sql`INSERT INTO nstack_app.registrations(workspace_id,app_npub,schema_name) VALUES(${ctx.workspace},${ctx.app},${schema}) RETURNING *`;
  return {registration:r};
 });
}
export async function stagedManifests(ctx:Context, query:URLSearchParams) {
 const limit=query.get('limit')??'50';
 const after=query.get('after_version'), snapshot=query.get('snapshot');
 for(const key of query.keys()) {
  if(!['status','limit','after_version','snapshot'].includes(key)||query.getAll(key).length!==1)
   fail('bad_manifest_query');
 }
 if(query.get('status')!=='staged'||!/^(?:[1-9][0-9]?|100)$/.test(limit)||
    (after===null)!==(snapshot===null)||
    (after!==null&&(!/^[1-9][0-9]{0,9}$/.test(after)||Number(after)>2147483647))||
    (snapshot!==null&&!/^[a-f0-9]{64}$/.test(snapshot))) fail('bad_manifest_query');

 // The same workspace/app transaction lock serializes stage and approval.
 // Versions append consecutively and approval advances a contiguous prefix.
 return transaction(ctx,false,async(sql,w)=>{
  if(w.app_npub===null)fail('unavailable',404);
  await manage(sql,ctx,w);
  await registered(sql,ctx);
  const heads=await sql`
   (SELECT version,checksum,manifest FROM nstack_app.manifests
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} ORDER BY version DESC LIMIT 1)
   UNION ALL
   (SELECT version,checksum,manifest FROM nstack_app.manifests
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved ORDER BY version DESC LIMIT 1)
   ORDER BY version DESC`;
  heads.forEach(verifyManifestIdentity);
  const approved_head=heads[1]?.version??0, all_head=heads[0]?.version??0;
  const current=digest([ctx.workspace,ctx.app,approved_head,all_head,heads.map(h=>h.checksum)]);
  if(snapshot!==null&&snapshot!==current)fail('manifest_snapshot_changed',409);
  const start=after===null?approved_head:Number(after);
  if(after!==null&&(start<=approved_head||start>=all_head))fail('bad_manifest_query');
  const rows=await sql`SELECT version,checksum,manifest FROM nstack_app.manifests
   WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND NOT approved
   AND version>${start} ORDER BY version LIMIT ${Number(limit)}`;
  if(rows.length!==Math.min(Number(limit),all_head-start))fail('manifest_identity_mismatch',409);
  const staged=rows.map((row,index)=>{
   verifyManifestIdentity(row);
   if(row.version!==start+index+1)fail('manifest_identity_mismatch',409);
   return {manifest_version:row.version,checksum:row.checksum};
  });
  const end=start+rows.length;
  return {approved_head,all_head,staged,snapshot:current,next_after_version:end<all_head?end:null};
 });
}
export async function stage(ctx:Context,input:any) {
 fields(input,['expected_manifest_version','manifest']);validateManifest(input.manifest);
 return transaction(ctx,true,(sql,w)=>{if(w.app_npub===null)fail('exact_approval_required',409);return stageInTransaction(sql,ctx,w,input);});
}
async function stageInTransaction(sql:Db,ctx:Context,w:any,input:any) {
  // Publishing as the app still requires explicit workspace registration.
  if(ctx.actor!==ctx.app) await manage(sql,ctx,w);
  await registered(sql,ctx);
  const m:Manifest=input.manifest,h=digest(m);
  const [same]=await sql`SELECT manifest,version,checksum,approved FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND version=${m.version}`;
  if(same) {verifyManifestIdentity(same);if(same.checksum!==h) fail('manifest_version_reused',409);return {manifest_version:m.version,checksum:h,approved:same.approved};}
  const [last]=await sql`SELECT version,manifest,checksum FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} ORDER BY version DESC LIMIT 1`;
  if((last?.version??0)!==input.expected_manifest_version||m.version!==(last?.version??0)+1) fail('manifest_conflict',409);
  if(last)verifyManifestIdentity(last);
  additive(last?.manifest,m);await validateDeclaredProfile(sql,ctx,m);await aliasesRegistered(sql,ctx,m);
  await sql`INSERT INTO nstack_app.manifests(workspace_id,app_npub,version,checksum,manifest) VALUES(${ctx.workspace},${ctx.app},${m.version},${h},${sql.json(m as any)})`;
  return {manifest_version:m.version,checksum:h,approved:false};
}
async function validateDeclaredProfile(sql:Db,ctx:Context,m:Manifest) {
 if(m.legacy_read_version === undefined)return;
 const [old]=await sql`SELECT manifest,version,checksum FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND version=${m.legacy_read_version} AND approved`;
 if(!old)fail('read_profile_not_approved',409);
 verifyManifestIdentity(old);
 verifyReadProfile(old.manifest,m);
}
const systemColumns=['workspace_id','container_id','row_version','created_at','created_by_actor_id','updated_at','updated_by_actor_id','deleted_at'];
function readerTable(r:any,name:string):Table { return table(r.reader??r.manifest,name); }
function projectRow(r:any,name:string,row:any):any {
 if(row == null)return row;
 const allowed=new Set([...Object.keys(readerTable(r,name).columns),...systemColumns]);
 return Object.fromEntries(Object.entries(row).filter(([key])=>allowed.has(key)));
}
function validateReaderInput(r:any,name:string,input:any) {
 const reader=readerTable(r,name);
 if(input.data){fields(input.data,Object.keys(reader.columns).filter(c=>c!=='id'&&!reader.columns[c].server));for(const [c,v] of Object.entries(input.data))value(reader.columns[c],v);}
}
function projectMutation(r:any,name:string,result:any):any {return {...result,...('row' in result?{row:projectRow(r,name,result.row)}:{})};}

/** Verbs may only alias permissions that are registered as channel-anchored in this deployment. */
async function aliasesRegistered(sql:Db,ctx:Context,m:Manifest) {
 const wanted=[...new Set(Object.values(m.verbs))];
 if(!wanted.length) return;
 const [workspace]=await sql`SELECT app_npub FROM flightdeck_pg_workspaces WHERE id=${ctx.workspace}`;
 if(workspace?.app_npub===null) {if(hasChannelApprovals(m))fail('channel_workspace_required',422);if(wanted.some(v=>manageAliases.includes(v)))await requireManagePolicyEngine(sql);if(wanted.some(v=>![...readAliases,...writeAliases,...manageAliases].includes(v)))fail('unregistered_verb_alias',422);return;}
 if(wanted.some(v=>manageAliases.includes(v)))fail('unregistered_verb_alias',422);
 const known=await sql`SELECT permission FROM flightdeck_pg_permission_definitions WHERE resource_type='channel' AND permission=ANY(${wanted}::text[])`;
 if(known.length!==wanted.length) fail('unregistered_verb_alias',422);
}
async function registered(sql:Db,ctx:Context) {
 const [r]=await sql`SELECT * FROM nstack_app.registrations WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}`;
 if(!r) fail('unavailable',404);return r;
}
function verifyManifestIdentity(row:any) {
 if(row.manifest?.version!==row.version||digest(row.manifest)!==row.checksum) fail('manifest_identity_mismatch',409);
}
export async function active(sql:Db,ctx:Context) {
 const registration=await registered(sql,ctx);
 const [m]=await sql`SELECT manifest,version,checksum FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved ORDER BY version DESC LIMIT 1`;
 if(!m) fail('manifest_not_active',409);
 verifyManifestIdentity(m);
 const manifest = m.manifest as Manifest;
 const version = ctx.readVersion === undefined ? Number(m.version) : ctx.readVersion || manifest.legacy_read_version || Number(m.version);
 if (!Number.isSafeInteger(version) || version < 1 || version > Number(m.version)) fail('unsupported_read_profile',409);
 const [profile] = await sql`SELECT manifest,version,checksum FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved AND version=${version}`;
 if (!profile) fail('unsupported_read_profile',409);
 verifyManifestIdentity(profile);
 verifyReadProfile(profile.manifest,manifest);
 return {...registration,manifest,version:m.version,reader:profile.manifest as Manifest,readerVersion:version};
}
export async function approve(ctx:Context,input:any) {
 fields(input,['manifest_version','manifest_sha256']);if(!Number.isSafeInteger(input.manifest_version)) fail('bad_version');
 return transaction(ctx,true,(sql,w)=>{if(w.app_npub===null)fail('exact_approval_required',409);return approveInTransaction(sql,ctx,w,input);});
}
async function approveInTransaction(sql:Db,ctx:Context,w:any,input:any) {
  await manage(sql,ctx,w);const r=await registered(sql,ctx);
  const [next]=await sql`SELECT * FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND version=${input.manifest_version}`;
  if(!next) fail('manifest_not_staged',409);
  verifyManifestIdentity(next);
  if(w.app_npub!==null&&(input.manifest_sha256!==undefined||hasChannelApprovals(next.manifest))&&input.manifest_sha256!==next.checksum)fail('manifest_digest_mismatch',409);
  if(next.approved) return {manifest_version:next.version,checksum:next.checksum,approved:true};
  const [prior]=await sql`SELECT manifest,version,checksum FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved ORDER BY version DESC LIMIT 1`;
  if(prior)verifyManifestIdentity(prior);
  if((prior?.version??0)!==next.version-1) fail('approval_order_conflict',409);
  validateManifest(next.manifest);additive(prior?.manifest,next.manifest);await validateDeclaredProfile(sql,ctx,next.manifest);await aliasesRegistered(sql,ctx,next.manifest);
  const m:Manifest=next.manifest,s=ident(r.schema_name);
  if(Object.values(m.tables).some(t=>t.edit_session_required))await verifyEditSessionEngine(sql);
  if(Object.values(m.tables).some(t=>t.foreign_keys?.some(f=>f.same_creator)))await verifyEditSessionEngine(sql);
  if(Object.values(m.tables).some(t=>t.revision_history))await verifyRevisionHistoryEngine(sql);
  if(!prior) await sql.unsafe(`CREATE SCHEMA ${s} AUTHORIZATION nstack_app_owner`);
  for(const [name,t] of Object.entries(m.tables)) {
   const old:Table|undefined=prior?.manifest.tables[name],q=s+'.'+ident(name);
   if(old&&await location(sql,r,name)!==q) fail('adopted_evolution_requires_release',409);
   if(!old) {
    const columns=Object.entries(t.columns).map(([c,d])=>columnSql(c,d)+(checks(c,d)?' '+checks(c,d):''));
    columns.push(`workspace_id uuid NOT NULL CHECK(workspace_id=${literal(ctx.workspace)}::uuid)`,`container_id uuid`,`row_version bigint NOT NULL CHECK(row_version>=1)`,`created_at timestamptz NOT NULL`,`created_by_actor_id uuid NOT NULL`,`deleted_at timestamptz`);
    if(t.profile==='MR') columns.push('updated_at timestamptz NOT NULL','updated_by_actor_id uuid NOT NULL');
    if(t.key_scope==='actor') columns.push('PRIMARY KEY(created_by_actor_id,id)');
    else columns.push('PRIMARY KEY(id)','UNIQUE(id,workspace_id,container_id)','UNIQUE(id,workspace_id,created_by_actor_id)');
    columns.push(t.policy.mode==='container'?'CHECK(container_id IS NOT NULL)':'CHECK(container_id IS NULL)');
    // Deferred so an atomic batch may swap/reorder values; the check still runs at commit.
    // Actor-keyed uniqueness is personal: it can neither collide across actors nor reveal another actor's values.
    // A list that already names the owner column (as the validator permits) is not given it twice.
    for(const u of t.unique??[]) columns.push(`UNIQUE(${[...new Set([...t.key_scope==='actor'?['created_by_actor_id']:[],...u])].map(ident).join(',')}) DEFERRABLE INITIALLY DEFERRED`);
    await sql.unsafe(`CREATE TABLE ${q} (${columns.join(',')})`);
    await sql`INSERT INTO nstack_app.bindings(workspace_id,app_npub,logical_table,schema_name,physical_table,state,profile,key_scope) VALUES(${ctx.workspace},${ctx.app},${name},${r.schema_name},${name},'active',${t.profile},${t.key_scope??'global'})`;
    await sql.unsafe(`CREATE TRIGGER app_data_guard BEFORE INSERT OR UPDATE OR DELETE ON ${q} FOR EACH ROW EXECUTE FUNCTION nstack_app.guard()`);
    await sql.unsafe(`ALTER TABLE ${q} ENABLE ALWAYS TRIGGER app_data_guard`);
    await sql.unsafe(`CREATE TRIGGER app_data_capture AFTER INSERT OR UPDATE ON ${q} FOR EACH ROW EXECUTE FUNCTION nstack_app.capture(${literal(t.policy.mode)})`);
    await sql.unsafe(`ALTER TABLE ${q} ENABLE ALWAYS TRIGGER app_data_capture`);
    await sql.unsafe(`GRANT USAGE ON SCHEMA ${s} TO nstack_app_runtime; GRANT SELECT ON ${q} TO nstack_app_runtime`);
    if(t.key_scope!=='actor') await sql.unsafe(`CREATE INDEX ON ${q}(created_by_actor_id,id)`);
    if(t.policy.mode==='container') await sql.unsafe(`CREATE INDEX ON ${q}(container_id,id)`);
   } else {
    for(const [c,d] of Object.entries(t.columns)) {
     const oldCol=old.columns[c];
     if(!oldCol) await sql.unsafe(`ALTER TABLE ${q} ADD COLUMN ${columnSql(c,d)}`);
     // Replace only compiler-owned checks, preserving all existing rows and versions.
     if(!oldCol||digest(oldCol)!==digest(d)) {
      const constraint=ident('ck_'+digest([name,c]).slice(0,20));
      // Bootstrap inline checks get Postgres-generated names. Drop only this column's compiled checks.
      const existing=await sql`SELECT conname FROM pg_constraint WHERE conrelid=${r.schema_name+'.'+name}::regclass AND contype='c' AND conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=${r.schema_name+'.'+name}::regclass AND attname=${c})]::smallint[]`;
      for(const e of existing) await sql.unsafe(`ALTER TABLE ${q} DROP CONSTRAINT ${ident(e.conname)}`);
      if(checks(c,d)) await sql.unsafe(`ALTER TABLE ${q} ADD CONSTRAINT ${constraint} ${checks(c,d)}`);
     }
    }
   }
   await sql`UPDATE nstack_app.bindings SET edit_session_required=${!!t.edit_session_required} WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND logical_table=${name}`;
   for(const index of t.indexes) if(!old?.indexes.some(i=>digest(i)===digest(index))) await sql.unsafe(`CREATE INDEX ${ident('ix_'+digest([name,index]).slice(0,24))} ON ${q}(${index.map(ident).join(',')}${tieSql(t,index)})`);
  }
  // All tables exist before scoped foreign keys are installed; no forward-reference ordering hazard.
  for(const [name,t] of Object.entries(m.tables)) if(!prior?.manifest.tables[name]) for(const fk of t.foreign_keys??[]) {
   const target=m.tables[fk.table];if(target.policy.mode!==t.policy.mode||t.policy.mode==='owner_or_grant') fail('foreign_key_policy_mismatch');
   // Actor-keyed references are always scoped to the owning actor, so a child can only reference its own actor's parent.
   const scope=t.policy.mode==='container'&&t.key_scope!=='actor'?'container_id':'created_by_actor_id';
   // Actor-keyed parents are keyed (created_by_actor_id,id) inside a per-registration schema; they carry no (id,workspace_id,scope) unique.
   const wsCol=t.key_scope==='actor'?'':',workspace_id';
   await sql.unsafe(`ALTER TABLE ${s}.${ident(name)} ADD FOREIGN KEY (${fk.columns.map(ident).join(',')}${wsCol},${scope}) REFERENCES ${s}.${ident(fk.table)}(${fk.references.map(ident).join(',')}${wsCol},${scope}) ON DELETE RESTRICT`);
   if(fk.same_creator&&scope!=='created_by_actor_id')await sql.unsafe(`ALTER TABLE ${s}.${ident(name)} ADD FOREIGN KEY (${fk.columns.map(ident).join(',')},workspace_id,created_by_actor_id) REFERENCES ${s}.${ident(fk.table)}(${fk.references.map(ident).join(',')},workspace_id,created_by_actor_id) ON DELETE RESTRICT`);
  }
  // Grants tables advance access_revision on every write, so sync clients discard rows whose authority changed.
  for(const o of Object.values(m.tables)) if(o.policy.grants) await sql`UPDATE nstack_app.bindings SET bumps_access=true WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND logical_table=${o.policy.grants.table}`;
  await sql`UPDATE nstack_app.manifests SET approved=true WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND version=${next.version}`;
  return {manifest_version:next.version,checksum:next.checksum,approved:true};
}
/** Stable tie-break columns appended after the declared index (unique across actors for actor-keyed tables). */
const tie=(t:Table)=>t.key_scope==='actor'?['id','created_by_actor_id']:['id'];
const tieSql=(t:Table,index:string[])=>tie(t).filter(c=>!index.includes(c)).map(c=>','+c).join('');
function table(m:Manifest,name:string):Table {ident(name);if(!Object.hasOwn(m.tables,name)) fail('unavailable',404);return m.tables[name];}
/** Owners whose records `actorId` may reach under the table's declared authority. Never granted or edited here:
 * either a named legacy platform adapter, or live rows of an owner_only grants table in the same namespace
 * (the grantor is the row's creator, so delegates cannot re-delegate and revoked/tombstoned rows deny). */
async function delegators(sql:Db,ctx:Context,m:Manifest,t:Table,actorId:string,access:'read'|'write',owner?:string):Promise<string[]> {
 if(owner!==undefined&&!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(owner)) return [];
 const p=t.policy;
 if(agentTable(m,t)) {
  if(access==='write' && t!==m.tables.agent_editions && t!==m.tables.agent_remote_events) return [];
  const current=await designation(sql,ctx);
  return current && (!owner || owner===current.owner) ? [current.owner] : [];
 }
 if(p.delegation) {
  const rows=await sql.unsafe(`SELECT owner_actor_id::text AS owner FROM ${delegations[p.delegation]} WHERE workspace_id=$1 AND agent_actor_id=$2::uuid AND can_read AND ($3='read' OR can_write) AND revoked_at IS NULL${owner?' AND owner_actor_id=$4::uuid':''} ORDER BY 1 LIMIT 1001`,owner?[ctx.workspace,actorId,access,owner]:[ctx.workspace,actorId,access]);
  return rows.map(r=>r.owner);
 }
 const g=p.grants!,q=await location(sql,{workspace_id:ctx.workspace,app_npub:ctx.app},g.table);
 const need=[g.read_column&&ident(g.read_column),access==='write'?(g.write_column?ident(g.write_column):'false'):undefined].filter(Boolean);
 const rows=await sql.unsafe(`SELECT DISTINCT created_by_actor_id::text AS owner FROM ${q} WHERE workspace_id=$1 AND ${ident(g.grantee_column)}=$2::uuid AND deleted_at IS NULL${need.map(c=>' AND '+c).join('')}${owner?' AND created_by_actor_id=$3::uuid':''} ORDER BY 1 LIMIT 1001`,owner?[ctx.workspace,actorId,owner]:[ctx.workspace,actorId]);
 return rows.map(r=>r.owner);
}
async function rowAllowed(sql:Db,ctx:Context,w:any,actor:any,t:Table,m:Manifest,row:any,op='read') {
 if(ctx.device && t.policy.mode!=='container') return false;
 if(t.policy.mode==='owner_only') return row.created_by_actor_id===actor.id;
 if(t.policy.mode==='owner_or_grant') {
  const owner=row[t.policy.owner_column!];
  return typeof owner==='string'&&(owner===actor.id||(await delegators(sql,ctx,m,t,actor.id,op==='read'?'read':'write',owner)).length>0);
 }
 const own=row.created_by_actor_id===actor.id;
 const verb=t.policy[op==='read'?'read':op==='insert'?'insert':`${op}_${own?'own':'any'}` as keyof Table['policy']];
 return typeof verb==='string'&&!!m.verbs[verb]&&await permission(sql,ctx,w,m.verbs[verb],row.container_id);
}
async function location(sql:Db,r:any,name:string) {
 const [b]=await sql`SELECT * FROM nstack_app.bindings WHERE workspace_id=${r.workspace_id} AND app_npub=${r.app_npub} AND logical_table=${name}`;
 if(!b) fail('unavailable',404);
 return `${ident(b.schema_name)}.${ident(b.physical_table)}`;
}
export async function readPhysical(sql:Db,r:any,name:string,key:string,owner?:string) {
 const q=await location(sql,r,name);
 // Actor-keyed tables address only the caller's own row for a plain id.
 const actorKeyed=r.manifest.tables[name]?.key_scope==='actor';
 if(actorKeyed&&!owner) fail('unavailable',404);
 const [found]=await sql.unsafe(`SELECT nstack_app.serialize($1,$3,$4,to_jsonb(t)) AS row FROM ${q} t WHERE workspace_id=$1 AND id::text=$2${actorKeyed?' AND created_by_actor_id=$5::uuid':''}`,actorKeyed?[r.workspace_id,key,r.app_npub,name,owner!]:[r.workspace_id,key,r.app_npub,name]);
 return found?.row;
}
export async function verifyBinding(sql:Db,ctx:Context,r:any,name:string) {
 normalizeWorkspaceContext(ctx);
 if(Object.values(r?.manifest?.verbs??{}).some(v=>v==='resource.manage'))await requireManagePolicyEngine(sql);
 if(r?.manifest?.tables[name]?.edit_session_required)await verifyEditSessionEngine(sql);
 if(r?.manifest?.tables[name]?.revision_history)await verifyRevisionHistoryEngine(sql);
 const [b]=await sql`SELECT * FROM nstack_app.bindings WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND logical_table=${name}`;
 if(!b||b.state!=='active') fail('binding_unavailable',409);
 await verifyCreatorBoundReferences(sql,ctx,b,r.manifest.tables[name]);
 if(!!b.edit_session_required!==!!r.manifest.tables[name]?.edit_session_required)fail('edit_sessions_unavailable',503);
 const triggers=await sql`SELECT tgname,tgenabled,tgfoid='nstack_app.guard()'::regprocedure AS guard,tgfoid='nstack_app.capture()'::regprocedure AS capture FROM pg_trigger WHERE tgrelid=${b.schema_name+'.'+b.physical_table}::regclass AND NOT tgisinternal`;
 if(triggers.filter(t=>t.capture&&t.tgenabled!=='D').length!==1||triggers.some(t=>!t.guard&&!t.capture&&t.tgenabled!=='D')||!triggers.some(t=>t.tgname==='app_data_capture'&&t.capture&&t.tgenabled==='A')||!triggers.some(t=>t.tgname==='app_data_guard'&&t.guard&&t.tgenabled==='A')) fail('binding_guard_invalid',503);
}
export async function read(ctx:Context,name:string,key:string) {
 return transaction(ctx,false,async(sql,w,actor)=>{
  const r=await active(sql,ctx),t=table(r.manifest,name);readerTable(r,name);await verifyBinding(sql,ctx,r,name);
  const row=await readPhysical(sql,r,name,key,actor.id);
  if(!row||row.deleted_at||!await rowAllowed(sql,ctx,w,actor,t,r.manifest,row)) fail('unavailable',404);
  return {row:projectRow(r,name,row)};
 });
}
/** Authorized consumers can inspect the exact immutable schema they are using. */
export async function readManifest(ctx:Context) {
 return transaction(ctx,false,async(sql)=>{
  const r=await active(sql,ctx);
  return {workspace_id:ctx.workspace,app_npub:ctx.app,manifest_version:r.readerVersion,
   manifest_sha256:digest(r.reader),manifest:r.reader,storage_manifest_version:r.version,storage_manifest_sha256:digest(r.manifest)};
 });
}
type Op={table:string;key:string;kind:'insert'|'update'|'delete';input:any};
const keyPattern=/^[A-Za-z0-9._:-]{1,128}$/,versionPattern=/^(0|[1-9][0-9]{0,18})$/;
const mutationId=(v:any)=>typeof v==='string'&&keyPattern.test(v);
const expectedVersion=(v:any)=>versionPattern.test(String(v))&&BigInt(v)<=9223372036854775806n;
/** Rolls the enclosing transaction back while carrying the neutral CAS conflict to the caller. */
class BatchConflict extends Error{constructor(public payload:any){super('batch_conflict');}}
/** Exact ordering key: integers as-is, timestamps as whole microseconds (Postgres precision, rounded half up). */
const decimal=(v:any)=>{
 if(typeof v==='number') return BigInt(v);
 if(typeof v==='string'&&/^-?\d+$/.test(v)) return BigInt(v);
 const m=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d(?::?\d\d)?)$/.exec(String(v));
 if(!m) fail('bad_timestamp');
 const zone=m![3]==='Z'?'Z':m![3].length===3?m![3]+':00':m![3].includes(':')?m![3]:m![3].slice(0,3)+':'+m![3].slice(3);
 const frac=(m![2]??'').padEnd(7,'0');
 return BigInt(Date.parse(m![1]+zone))*1000n+BigInt(frac.slice(0,6))+(frac[6]>='5'?1n:0n);
};
/** Declarative column rules, enforced by the sole engine writer inside the serialized transaction. */
function rules(t:Table,current:any,data:any,kind:'insert'|'update'|'delete',now:string) {
 const out:any={};
 for(const [c,d] of Object.entries(t.columns)) {
  if(d.server==='now') {out[c]=now;continue;}
  if(d.server==='counter') {
   const next=BigInt(current?.[c]??0)+1n;
   if(next>(d.type==='bigint'?9223372036854775807n:2147483647n)) fail('counter_overflow',409);
   out[c]=d.type==='bigint'?String(next):Number(next);continue;
  }
  if(!(c in data)) continue;
  const v=data[c];
  if(kind==='insert') {if(d.initial&&!d.initial.includes(v)) fail('invalid_initial_state',422);continue;}
  const old=current[c];
  if(d.transitions&&v!==old&&!(d.transitions[old]??[]).includes(v)) fail('invalid_transition',409);
  // A monotonic value may be set once but never cleared or moved backwards.
  if(d.monotonic&&old!==null&&old!==undefined&&(v===null||(d.monotonic==='increase'?decimal(v)<decimal(old):decimal(v)>decimal(old)))) fail('monotonic_violation',409);
 }
 return out;
}
// Called under the namespace advisory lock and authority snapshot, including
// every batch operation. A receipt replay never executes this transition again.
async function authorizeApproval(sql:Db,ctx:Context,w:any,actor:any,r:any,name:string,t:Table,scope:any,kind:Op['kind'],data:any) {
 const policy=t.policy.approval!;
 const channel=scope.container_id;
 if(w.app_npub===null||!channel||kind==='update'||!await permission(sql,ctx,w,'channel.read',channel)) fail('unavailable',404);
 if(policy.kind==='grant') {
  if(!await permission(sql,ctx,w,'channel.grants.manage',channel)) fail('unavailable',404);
  if(kind==='insert') {
   const grantee=data?.grantee_id;
   value(t.columns.grantee_id,grantee);
   if(grantee.toLowerCase()===actor.id) fail('self_grant',422);
   const [member]=await sql`SELECT 1 FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${ctx.workspace} AND actor_id=${grantee}::uuid`;
   if(!member) fail('unavailable',404);
   const grants=await location(sql,r,name);
   const [existing]=await sql.unsafe(`SELECT 1 FROM ${grants} WHERE workspace_id=$1 AND container_id=$2
     AND grantee_id=$3 AND deleted_at IS NULL LIMIT 1`,[ctx.workspace,channel,grantee]);
   if(existing) fail('active_grant_exists',409);
  }
  return;
 }
 const decision=kind==='insert'?data:scope;
 if(kind==='delete'&&scope.created_by_actor_id!==actor.id) fail('unavailable',404);
 value(t.columns.grant_id,decision?.grant_id);
 await verifyBinding(sql,ctx,r,policy.grants);
 const grant=await readPhysical(sql,r,policy.grants,decision.grant_id);
 if(!grant||grant.deleted_at||grant.container_id!==channel||grant.grantee_id!==actor.id) fail('unavailable',404);
 value(t.columns.version_id,decision.version_id);
 await verifyBinding(sql,ctx,r,policy.versions);
 const version=await readPhysical(sql,r,policy.versions,decision.version_id);
 if(!version||version.deleted_at||version.container_id!==channel||version.created_by_actor_id===actor.id) fail('unavailable',404);
 if(decision.payload_sha256!==digest(version.payload)) fail('approval_digest_mismatch',409);
}

/** One authorized, validated row write. Returns a neutral conflict or the committed row. */
async function apply(sql:Db,ctx:Context,w:any,actor:any,r:any,op:Op) {
 const {table:name,key,kind,input}=op,t=table(r.manifest,name),reader=readerTable(r,name);
 if((t.resource_key||t.signed_envelopes?.length)&&t.columns.id.type==='uuid'&&key!==key.toLowerCase())fail('noncanonical_row_key',422);
 if(kind==='insert'&&t.resource_key&&key!==String(input.container_id).toLowerCase())fail('resource_key_mismatch',422);
 if(input.data){fields(input.data,Object.keys(reader.columns).filter(c=>c!=='id'&&!reader.columns[c].server));for(const [c,v] of Object.entries(input.data))value(reader.columns[c],v);}
 await verifyBinding(sql,ctx,r,name);
 const current=await readPhysical(sql,r,name,key,actor.id);
 const ownerColumn=t.policy.owner_column;
 const scope=current??{created_by_actor_id:actor.id,container_id:input.container_id??null,...ownerColumn?{[ownerColumn]:input.data?.[ownerColumn]}:{}};
 if(t.policy.approval) await authorizeApproval(sql,ctx,w,actor,r,name,t,scope,kind,input.data);
 else if(!await rowAllowed(sql,ctx,w,actor,t,r.manifest,scope,kind==='update'?'update':kind==='delete'?'delete':'insert')) fail('unavailable',404);
 if(kind==='insert'&&r.manifest.verbs[t.policy.insert??'']==='resource.manage'&&!await rowAllowed(sql,ctx,w,actor,t,r.manifest,scope))fail('unavailable',404);
 if(current&&!await rowAllowed(sql,ctx,w,actor,t,r.manifest,current)) fail('unavailable',404);
 if(t.edit_session_required&&kind!=='insert'){
  if(input.edit_session!==undefined)validateEditSessionProof(input.edit_session);
  await editSessionDb(()=>sql`SELECT nstack_app.assert_edit_session(${ctx.workspace},${ctx.app},${name},${key},${actor.id},${input.edit_session===undefined?null:sql.json(input.edit_session)})`);
 }
 if((current?.row_version??'0')!==String(input.expected_row_version)||kind==='insert'&&current||kind!=='insert'&&!current||current?.deleted_at) return {conflict:true,table:name,key,row_version:current?.row_version??'0',row:current??null};
 if(t.profile==='IH'&&kind!=='insert') fail('immutable_history',409);
 const data=input.data??{};fields(data,Object.keys(t.columns).filter(c=>c!=='id'&&!t.columns[c].server));
 if(kind==='delete'&&Object.keys(data).length) fail('delete_data_forbidden');
 for(const [c,v] of Object.entries(data)) {value(t.columns[c],v);if(current&&t.columns[c].immutable&&digest(current[c])!==digest(v)) fail('immutable_column');}
 if(name==='agent_remote_events' && r.manifest.app_slug==='ambulando') {
  await verifyBinding(sql,ctx,r,'agent_machines');
  await checkRemoteEvent(sql,ctx,t,actor.id,data,await location(sql,r,name),await location(sql,r,'agent_machines'));
 }
 if(name==='agent_editions' && agentTable(r.manifest,t) && scope.owner_id!==actor.id) {
  if(kind!=='insert' || !t.columns.payload || !await validDelegateEdition(sql,ctx.workspace,
    await location(sql,r,name),await location(sql,r,'agent_machines'),data)) fail('unavailable',404);
 }
 // A grantor cannot grant themselves access: grants must name another actor.
 if(kind!=='delete') for(const o of Object.values((r.manifest as Manifest).tables)) if(o.policy.grants?.table===name&&data[o.policy.grants.grantee_column]===actor.id) fail('self_grant',422);
 const now=new Date().toISOString();
 const d:any={...data,row_version:String(BigInt(input.expected_row_version)+1n),deleted_at:kind==='delete'?now:null};
 if(kind!=='delete') Object.assign(d,rules(t,current,data,kind,now));
 if(kind==='insert') {
  value(t.columns.id,key);Object.assign(d,{id:key,workspace_id:ctx.workspace,container_id:t.policy.mode==='container'?input.container_id:null,created_at:now,created_by_actor_id:actor.id});
  for(const [c,def] of Object.entries(t.columns)) if(c!=='id'&&!(c in d)) {if('default' in def) d[c]=def.default;else if(def.nullable) d[c]=null;else fail('required_column');}
 } else if(input.container_id!==undefined&&input.container_id!==current.container_id) {
  const profile=executionSubject(r.manifest.app_slug,r.manifest.version,digest(r.manifest),'routine_decisions');
  if(kind!=='update'||name!==profile?.table||data.state!=='paused'||typeof data.name!=='string'||typeof input.container_id!=='string') fail('immutable_scope');
  value(t.columns.id,input.container_id);
  const destination={...current,container_id:input.container_id};
  if(!await rowAllowed(sql,ctx,w,actor,t,r.manifest,destination,'insert') ||
     !await rowAllowed(sql,ctx,w,actor,t,r.manifest,destination)) fail('unavailable',404);
  const [target]=await sql`SELECT 1 FROM flightdeck_pg_channels c JOIN flightdeck_pg_scopes s
    ON s.workspace_id=c.workspace_id AND c.scope_id=s.id WHERE c.workspace_id=${ctx.workspace}
    AND c.id=${input.container_id} AND c.archived_at IS NULL AND s.archived_at IS NULL`;
  if(!target) fail('unavailable',404);
  const [head]=await sql`SELECT action FROM nstack_app.execution_events WHERE workspace_id=${ctx.workspace}
    AND app_npub=${ctx.app} AND channel_id=${current.container_id} AND subject_id=${key} ORDER BY seq DESC LIMIT 1`;
  if(head && head.action!=='cancel') fail('cancel_assignment_before_move',409);
  d.container_id=input.container_id;
  d.assigned_device_id=null;
  if(!('description' in data)) d.description='';
 }
 if(t.profile==='MR') Object.assign(d,{updated_at:now,updated_by_actor_id:actor.id});
 if(Buffer.byteLength(JSON.stringify(d))>262144) fail('row_too_large',413);
 if(t.signed_envelopes?.length){
  const [author]=current?await sql`SELECT npub FROM flightdeck_pg_actors WHERE id=${current.created_by_actor_id}`:[{npub:ctx.actor}];
  if(!author)fail('unavailable',404);
  verifyRowEnvelopes(t,{...current,...d},author.npub,{workspace:ctx.workspace,app:ctx.app,key,resource:(current?.container_id??input.container_id)});
 }
 // Validate parent visibility as well as the database-enforced same-container/owner FK.
 // Actor-scoped references restrict parent removal: tombstone the caller's live children first (same atomic batch).
 if(kind==='delete'&&t.key_scope==='actor') for(const [child,ct] of Object.entries((r.manifest as Manifest).tables)) for(const fk of ct.foreign_keys??[]) if(fk.table===name&&ct.key_scope==='actor') {
  const [live]=await sql.unsafe(`SELECT 1 FROM ${await location(sql,r,child)} WHERE workspace_id=$1 AND ${ident(fk.columns[0])}=$2 AND created_by_actor_id=$3::uuid AND deleted_at IS NULL LIMIT 1`,[ctx.workspace,key,actor.id]);
  if(live) fail('foreign_key_in_use',409);
 }
 if(kind!=='delete') for(const fk of t.foreign_keys??[]) {
  const parentKey=fk.columns[0] in d?d[fk.columns[0]]:current?.[fk.columns[0]];
  if(parentKey===null) continue;
  const parent=await readPhysical(sql,r,fk.table,parentKey,actor.id);
  if(!parent||parent.deleted_at||!await rowAllowed(sql,ctx,w,actor,r.manifest.tables[fk.table],r.manifest,parent)) fail('foreign_key_unavailable',422);
  if(fk.same_creator&&parent.created_by_actor_id!==scope.created_by_actor_id)fail('unavailable',404);
 }
 if(input.edit_session!==undefined)validateEditSessionProof(input.edit_session);
 const [written]=await editSessionDb(()=>t.edit_session_required||input.edit_session!==undefined
  ?sql`SELECT nstack_app.write_row(${ctx.workspace},${ctx.app},${name},${key},${sql.json(d)},${String(input.expected_row_version)}::bigint,${actor.id},${scope.container_id},${kind==='delete'},${input.edit_session===undefined?null:sql.json(input.edit_session)}) AS row`
  :sql`SELECT nstack_app.write_row(${ctx.workspace},${ctx.app},${name},${key},${sql.json(d)},${String(input.expected_row_version)}::bigint,${actor.id},${scope.container_id},${kind==='delete'}) AS row`);
 // An older installer ignores container_id on update. Roll back the whole batch.
 if(kind==='update' && d.container_id && written.row.container_id!==d.container_id) fail('move_requires_upgrade',409);
 return {row:written.row};
}
/** A row a request committed: the engine's serialized image, never a replay or a conflict. */
export type CommittedRow={table:string;key:string;row:Record<string,any>};
export type CommitObserver=(ctx:Context,actor:{id:string;kind?:string},rows:CommittedRow[])=>Promise<void>;
const commitObservers=new Set<CommitObserver>();
/**
 * Registers a platform observer of committed App Data writes. It runs after the write transaction committed, once per
 * request, and only for rows that request wrote (receipt replays and conflicts never notify). The engine stays
 * app-agnostic: observers decide what, if anything, a row means. A failing observer is logged and never changes the
 * committed result.
 */
export function onCommittedRows(fn:CommitObserver){commitObservers.add(fn);return ()=>{commitObservers.delete(fn);};}
async function notifyCommitted(ctx:Context,actor:any,rows:CommittedRow[]) {
 if(!rows.length||!actor) return;
 for(const fn of commitObservers) {
  try{await fn(ctx,{id:actor.id,kind:actor.kind},rows);}
  catch(e:any){console.error('[app-data] commit observer',e?.code??e?.name);}
 }
}
export async function mutate(ctx:Context,name:string,key:string,input:any,kind:'insert'|'update'|'delete') {
 fields(input,['client_mutation_id','expected_row_version','data','container_id','edit_session']);
 if(!mutationId(input.client_mutation_id)||!expectedVersion(input.expected_row_version)) fail('bad_mutation');
 if(!keyPattern.test(key)) fail('bad_key');
 let committed:CommittedRow[]=[],writer:any;
 const response=await transaction(ctx,false,async(sql,w,actor)=>{
  const r=await active(sql,ctx),t=table(r.manifest,name);validateReaderInput(r,name,input);await verifyBinding(sql,ctx,r,name);
  const h=digest([ctx.workspace,ctx.app,kind,name,key,input]);
  const [receipt]=await sql`SELECT * FROM nstack_app.receipts WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND actor_id=${actor.id} AND client_mutation_id=${input.client_mutation_id}`;
  if(receipt) {
   if(receipt.request_sha256!==h) fail('mutation_id_reused',409);
   const now=await readPhysical(sql,r,name,key,actor.id);
   if(!now||(t.policy.approval&&now.deleted_at)||!await rowAllowed(sql,ctx,w,actor,t,r.manifest,now)) return {status:'committed',client_mutation_id:input.client_mutation_id,replayed:true,unavailable:true};
   return projectMutation(r,name,{...receipt.result,replayed:true});
  }
  const done:any=await apply(sql,ctx,w,actor,r,{table:name,key,kind,input});
  if(done.conflict) return projectMutation(r,name,{conflict:true,row_version:done.row_version,row:done.row});
  const result={status:'committed',client_mutation_id:input.client_mutation_id,row:done.row,replayed:false};
  await sql`SELECT nstack_app.save_receipt(${ctx.workspace},${ctx.app},${actor.id},${input.client_mutation_id},${h},${sql.json(result)})`;
  committed=[{table:name,key,row:done.row}];writer=actor;
  return projectMutation(r,name,result);
 });
 await notifyCommitted(ctx,writer,committed);
 return response;
}
const maxBatch=100;
/** Atomic multi-row write: every operation commits with one receipt, or none does. */
export async function batch(ctx:Context,input:any) {
 fields(input,['client_mutation_id','ops']);
 if(!mutationId(input.client_mutation_id)||!Array.isArray(input.ops)||input.ops.length<1||input.ops.length>maxBatch) fail('bad_batch');
 const ops:Op[]=input.ops.map((o:any)=>{
  fields(o,['table','key','kind','expected_row_version','data','container_id','edit_session']);
  if(!['insert','update','delete'].includes(o.kind)||typeof o.table!=='string'||!/^[a-z][a-z0-9_]*$/.test(o.table)||typeof o.key!=='string'||!keyPattern.test(o.key)||!expectedVersion(o.expected_row_version)) fail('bad_batch');
  return {table:o.table,key:o.key,kind:o.kind,input:{expected_row_version:o.expected_row_version,data:o.data,container_id:o.container_id,edit_session:o.edit_session}};
 });
 // A repeated row would make a reported conflict version transient; one operation per row keeps every reported version canonical.
 if(new Set(ops.map(o=>o.table+'\0'+o.key)).size!==ops.length) fail('duplicate_batch_key');
 let committed:CommittedRow[]=[],writer:any;
 try {
  const response=await transaction(ctx,false,async(sql,w,actor)=>{
   const r=await active(sql,ctx);
   for(const op of ops)validateReaderInput(r,op.table,op.input);
   const h=digest([ctx.workspace,ctx.app,'batch',input]);
   const [receipt]=await sql`SELECT * FROM nstack_app.receipts WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND actor_id=${actor.id} AND client_mutation_id=${input.client_mutation_id}`;
   if(receipt) {
    if(receipt.request_sha256!==h) fail('mutation_id_reused',409);
    // Replay never returns a row the actor can no longer read.
    const results=[];
    for(const res of receipt.result.results) {
     const now=await readPhysical(sql,r,res.table,res.key,actor.id);
     results.push(now&&!(r.manifest.tables[res.table].policy.approval&&now.deleted_at)&&await rowAllowed(sql,ctx,w,actor,table(r.manifest,res.table),r.manifest,now)?projectMutation(r,res.table,res):{table:res.table,key:res.key,unavailable:true});
    }
    return {...receipt.result,results,replayed:true};
   }
   const results=[];
   for(const [index,op] of ops.entries()) {
    const done:any=await apply(sql,ctx,w,actor,r,op);
    if(done.conflict) throw new BatchConflict({conflict:true,failed_index:index,table:done.table,key:done.key,row_version:done.row_version,row:projectRow(r,op.table,done.row)});
    results.push({table:op.table,key:op.key,row:done.row});
   }
   const result={status:'committed',client_mutation_id:input.client_mutation_id,results,replayed:false};
   await sql`SELECT nstack_app.save_receipt(${ctx.workspace},${ctx.app},${actor.id},${input.client_mutation_id},${h},${sql.json(result as any)})`;
   committed=results;writer=actor;
   return {...result,results:result.results.map(res=>projectMutation(r,res.table,res))};
  });
  await notifyCommitted(ctx,writer,committed);
  return response;
 } catch(e) {if(e instanceof BatchConflict) return e.payload;throw e;}
}
type Visibility=(ref:(column:string)=>string,bind:(value:any)=>string)=>string;
/** Resolves current authority into a SQL predicate; `ref` maps a system column to the table or journal-row expression. */
async function visibility(sql:Db,ctx:Context,w:any,actor:any,t:Table,m:Manifest):Promise<Visibility> {
 if(ctx.device && t.policy.mode!=='container') return ()=>'false';
 if(t.policy.mode==='owner_only') return (ref,bind)=>`${ref('created_by_actor_id')}=${bind(actor.id)}::uuid`;
 if(t.policy.mode==='owner_or_grant') {
  const owners=await delegators(sql,ctx,m,t,actor.id,'read');
  if(owners.length>1000) fail('scope_query_limit',413);
  const allowed=[actor.id,...owners];
  return (ref,bind)=>`${ref(t.policy.owner_column!)}=ANY(${bind(allowed)}::uuid[])`;
 }
 const channels=w.app_npub===null ? (await allowedCoreContainers(sql,ctx,m.verbs[t.policy.read!])).map(id=>({id})) : await sql`SELECT id FROM flightdeck_pg_channels WHERE workspace_id=${ctx.workspace} ORDER BY id LIMIT 1001`;
 if(channels.length>1000) fail('scope_query_limit',413);
 const allowed:string[]=[];
 for(const c of channels) if(await permission(sql,ctx,w,m.verbs[t.policy.read!],c.id)) allowed.push(c.id);
 return (ref,bind)=>`${ref('container_id')}=ANY(${bind(allowed)}::uuid[])`;
}
async function saveCursor(sql:Db,ctx:Context,actor:any,state:any) {
 const [r]=await sql`SELECT nstack_app.save_cursor(${ctx.workspace},${ctx.app},${actor.id},${sql.json(state)}) AS token`;return r.token;
}
async function cursor(sql:Db,ctx:Context,actor:any,token:any) {
 if(typeof token!=='string'||!/^[a-f0-9-]{36}$/i.test(token)) fail('bad_cursor');
 const [r]=await sql`SELECT state FROM nstack_app.cursors WHERE token=${token} AND workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND actor_id=${actor.id} AND created_at>now()-interval '24 hours'`;
 if(!r) fail('reset_required',409);return r.state;
}
export async function query(ctx:Context,name:string,input:any) {
 fields(input,['where','order','after','limit']);
 const limit=input.limit??100;if(!Number.isInteger(limit)||limit<1||limit>200) fail('bad_limit');
 return transaction(ctx,false,async(sql,w,actor)=>{
  const r=await active(sql,ctx),t=readerTable(r,name);await verifyBinding(sql,ctx,r,name);
  const where=input.where??[],order=input.order??[{column:'id',direction:'asc'}];
  if(!Array.isArray(where)||where.length>8||!Array.isArray(order)||order.length!==1) fail('bad_query');
  fields(order[0],['column','direction']);
  const column=order[0].column,dir=order[0].direction??'asc';
  if(!t.columns[column]||t.columns[column].nullable||!['asc','desc'].includes(dir)||['json','bool'].includes(t.columns[column].type)) fail('bad_order');
  const queryColumn=(name:string):Column|undefined=>name==='container_id'&&t.policy.mode==='container'?{type:'uuid'}:t.columns[name];
  const equality:string[]=[];
  for(const f of where) {fields(f,['column','op','value']);if(f.column==='container_id'&&f.op!=='eq')fail('bad_filter');if(!queryColumn(f.column)||!['eq','neq','is_null','in','lt','lte','gt','gte','prefix'].includes(f.op)) fail('bad_filter');if(f.op==='eq') equality.push(f.column);}
  const indexes=[tie(t),...(t.policy.mode==='container'?[['container_id',...tie(t)]]:[]),...t.indexes.map(i=>[...i,...tie(t).filter(c=>!i.includes(c))])];
  const used=[...new Set([...where.map((f:any)=>f.column),column])];
  if(!indexes.some(i=>{const eq=equality.filter(c=>c!==column);return eq.every(c=>i.slice(0,eq.length).includes(c))&&i[eq.length]===column&&used.every(c=>[...eq,column].includes(c));})) fail('index_required');
  const vis=await visibility(sql,ctx,w,actor,table(r.manifest,name),r.manifest),params:any[]=[];
  const bind=(v:any)=>{params.push(v);return '$'+params.length;};
  const clauses=[vis(ident,bind),`workspace_id=${bind(ctx.workspace)}::uuid`,'deleted_at IS NULL'];
  for(const f of where) {
   const q=ident(f.column),d=queryColumn(f.column)!;
   if(f.op==='is_null'){if(typeof f.value!=='boolean') fail('bad_filter');clauses.push(q+(f.value?' IS NULL':' IS NOT NULL'));continue;}
   if(f.op==='in'){if(!Array.isArray(f.value)||!f.value.length||f.value.length>100) fail('bad_filter');for(const v of f.value)value(d,v);clauses.push(`${q} IN (${f.value.map(bind).join(',')})`);continue;}
   value(d,f.value);
   if(f.op==='prefix') {if(d.type!=='text') fail('bad_prefix');clauses.push(`${q} LIKE ${bind(f.value.replaceAll('\\','\\\\').replaceAll('%','\\%').replaceAll('_','\\_')+'%')}`);}
   else clauses.push(`${q} ${{eq:'=',neq:'<>',lt:'<',lte:'<=',gt:'>',gte:'>='}[f.op as string]} ${bind(f.value)}`);
  }
  const fingerprint=digest([name,where,order,r.readerVersion]);
  if(input.after) {
   const state=await cursor(sql,ctx,actor,input.after);
   if((state.readerVersion??state.version)!==r.readerVersion)fail('reset_required',409);
   if(state.kind!=='query'||state.fingerprint!==fingerprint) fail('cursor_query_mismatch');
   if(state.version!==r.version) fail('reset_required',409);
   const comparison=dir==='asc'?'>':'<';
   const tupleCols=[...column==='id'?[]:[column],...tie(t)],tupleVals=[...column==='id'?[]:[state.value],state.id,...t.key_scope==='actor'?[state.actor]:[]];
   clauses.push(tupleCols.length===1?`${ident(tupleCols[0])} ${comparison} ${bind(tupleVals[0])}`:`(${tupleCols.map(ident).join(',')}) ${comparison} (${tupleVals.map(bind).join(',')})`);
  }
  const q=`SELECT nstack_app.serialize(workspace_id,${bind(ctx.app)},${bind(name)},to_jsonb(t)) AS row FROM ${await location(sql,r,name)} t WHERE ${clauses.join(' AND ')} ORDER BY ${ident(column)} ${dir},${tie(t).map(c=>c+' '+dir).join(',')} LIMIT ${bind(limit+1)}`;
  const found=await sql.unsafe(q,params),rows:any[]=[];let bytes=0;
  for(const f of found.slice(0,limit)){bytes+=Buffer.byteLength(JSON.stringify(f.row));if(bytes>1_000_000)break;rows.push(projectRow(r,name,f.row));}
  if(found.length&&!rows.length) fail('row_too_large',413);
  const more=found.length>rows.length,last=rows.at(-1);
  const after=more?await saveCursor(sql,ctx,actor,{kind:'query',fingerprint,version:r.version,readerVersion:r.readerVersion,id:last.id,actor:last.created_by_actor_id,value:last[column]}):null;
  return {rows,after,has_more:more};
 });
}
export async function sync(ctx:Context,input:any) {
 fields(input,['cursor','limit']);const limit=input.limit??100;if(!Number.isInteger(limit)||limit<1||limit>200) fail('bad_limit');
 return transaction(ctx,false,async(sql,w,actor)=>{
  const r=await active(sql,ctx);
  const [clock]=await sql`SELECT position::text,epoch,access_revision::text,journal_floor::text FROM flightdeck_pg_record_clock WHERE workspace_id=${ctx.workspace}`;
  const k=clock??{position:'0',epoch:null,access_revision:'0',journal_floor:'0'};
  if(ctx.device) k.access_revision=digest([k.access_revision,[...ctx.device.grants].map(([id,set])=>[id,[...set]])]);
  if(!ctx.device && Object.values(r.reader.tables).some(t=>agentTable(r.reader,t)))
    k.access_revision=digest([k.access_revision,'agent-designation-v1',await designation(sql,ctx)]);
  const state=input.cursor?await cursor(sql,ctx,actor,input.cursor):{kind:'snapshot',position:k.position,epoch:k.epoch,access:k.access_revision,version:r.version,readerVersion:r.readerVersion,last_table:'',last_id:''};
  if(!['snapshot','delta'].includes(state.kind)) fail('cursor_kind_mismatch');
  if(state.epoch!==k.epoch||state.version!==r.version||(state.readerVersion??state.version)!==r.readerVersion||BigInt(state.position)<BigInt(k.journal_floor)) fail('reset_required',409);
  if(state.access!==k.access_revision) return {access_changed:{access_revision:k.access_revision},reset_required:true,rows:[],cursor:null};
  
  // Policies become SQL predicates before any row images leave the DB.
  const clauses:string[]=[],params:any[]=[ctx.workspace,ctx.app];
  const bind=(v:any)=>{params.push(v);return '$'+params.length;};
  for(const [name,t] of Object.entries(r.manifest.tables)) {
   if(!(name in r.reader.tables))continue;
   const vis=await visibility(sql,ctx,w,actor,t,r.manifest);
   clauses.push(`(logical_table=${bind(name)} AND ${vis(c=>`(row->>'${ident(c).slice(1,-1)}')::uuid`,bind)})`);
  }
  let found:any[];
  if(state.kind==='snapshot') {
   if(!state.snapshot_id) {
    const limits=snapshotLimits();
    // A finite immutable projection at p0. Same-app writes are serialized by
    // the namespace advisory lock; unrelated workspace traffic does not reset it.
    const [quota]=await sql`SELECT count(*)::int AS n FROM nstack_app.snapshots WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND actor_id=${actor.id} AND expires_at>now()`;
    if(quota.n>=16) fail('snapshot_quota',429);
    const [size]=await sql.unsafe(`SELECT count(*)::int AS rows,COALESCE(sum(bytes),0)::text AS bytes FROM (SELECT bytes+octet_length(jsonb_build_object('logical_table',logical_table,'id',id,'canonical_key',canonical_key,'acl_context',acl_context)::text)+16 AS bytes FROM flightdeck_pg_record_current WHERE workspace_id=$1 AND app_npub=$2 AND (${clauses.join(' OR ')}) ORDER BY logical_table,id LIMIT ${limits.max_rows+1}) bounded`,params);
    // Metadata-only preflight: an overflow is refused before any row image is read, decoded or allocated.
    if(size.rows>limits.max_rows||BigInt(size.bytes)>BigInt(limits.max_bytes))throw new SnapshotLimitError(limits,size.rows,size.bytes);
    const images=await sql.unsafe(`SELECT logical_table,id,row,canonical_key,acl_context FROM flightdeck_pg_record_current WHERE workspace_id=$1 AND app_npub=$2 AND (${clauses.join(' OR ')}) ORDER BY logical_table,id LIMIT ${limits.max_rows+1}`,params);
    if(images.length>limits.max_rows||Buffer.byteLength(JSON.stringify(images))>limits.max_bytes) throw new SnapshotLimitError(limits,images.length,String(Buffer.byteLength(JSON.stringify(images))));
    for(const name of Object.keys(r.manifest.tables))await verifyBinding(sql,ctx,r,name);
    const [saved]=await sql`SELECT nstack_app.save_snapshot(${ctx.workspace},${ctx.app},${actor.id},${sql.json(images as any)}) AS id`;
    state.snapshot_id=saved.id;state.offset=0;
   }
   const [snapshot]=await sql`SELECT id FROM nstack_app.snapshots WHERE id=${state.snapshot_id} AND workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND actor_id=${actor.id} AND expires_at>now()`;
   if(!snapshot) fail('reset_required',409);
   // Current membership, registration, manifest and access_revision were checked
   // above under the fixed authority lock before any saved image is returned.
   const page=await sql`SELECT e.value AS entry,e.ordinality::int AS ordinal FROM nstack_app.snapshots s,
    jsonb_array_elements(s.rows) WITH ORDINALITY e(value,ordinality)
    WHERE s.id=${state.snapshot_id} AND e.ordinality>${state.offset} ORDER BY e.ordinality LIMIT ${limit+1}`;
   found=page.map(p=>({...p.entry,ordinal:p.ordinal}));
  } else found=await sql.unsafe(`SELECT position::text,logical_table,id,operation,row,canonical_key,acl_context FROM flightdeck_pg_record_journal WHERE workspace_id=$1 AND app_npub=$2 AND (${clauses.join(' OR ')}) AND position>${bind(state.position)}::bigint ORDER BY position LIMIT ${bind(limit+1)}`,params);
  const rows:any[]=[];let bytes=0;
  for(const f of found.slice(0,limit)){bytes+=Buffer.byteLength(JSON.stringify(f));if(bytes>1_000_000)break;rows.push({...f,row:projectRow(r,f.logical_table,{...f.row,row_version:String(f.row.row_version)})});}
  if(found.length&&!rows.length) fail('row_too_large',413);
  const more=found.length>rows.length,last=rows.at(-1);
  let next:any;
  if(state.kind==='snapshot') next=more?{...state,offset:last.ordinal}:{kind:'delta',position:state.position,epoch:state.epoch,access:state.access,version:state.version,readerVersion:state.readerVersion};
  else next={...state,position:more?last.position:k.position};
  return {phase:state.kind,rows,has_more:more,cursor:await saveCursor(sql,ctx,actor,next)};
 });
}
/** Read-only description of what is really installed and approved for this workspace/app. It never stages, approves or compiles,
 * discloses no row data, and is available to any current member of the workspace. 404 `not_installed` means no registration or no
 * approved manifest; transient database or configuration faults surface as 503 and must never be read as "not installed". */
export async function capabilities(ctx:Context) {
 return transaction(ctx,false,async(sql)=>{
  const [reg]=await sql`SELECT schema_name FROM nstack_app.registrations WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}`;
  const [m]=reg?await sql`SELECT version FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved ORDER BY version DESC LIMIT 1`:[];
  if(!reg||!m) fail('not_installed',404);
  const r=await active(sql,ctx),manifest=r.reader;
  const snapshot=snapshotLimits();
  const tables=[];
  for(const [name,t] of Object.entries(manifest.tables)) {
   const [b]=await sql`SELECT state,key_scope FROM nstack_app.bindings WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND logical_table=${name}`;
   // Same guard/emitter verification every write performs; a drifted binding is reported, not hidden.
   let verified=false;
   if(b?.state==='active') try{await verifyBinding(sql,ctx,r,name);verified=true;}catch(e:any){if(e?.name!=='AppDbError')throw e;}
   tables.push({name,...(r.manifest.tables[name]?.edit_session_required?{edit_session_required:true}:{}),profile:t.profile,key_scope:t.key_scope??'global',policy_mode:t.policy.mode,
    columns:Object.fromEntries(Object.entries(t.columns).map(([c,d])=>[c,{type:d.type,nullable:!!d.nullable}])),
    foreign_keys:(t.foreign_keys??[]).map(fk=>({column:fk.columns[0],table:fk.table,on_delete:fk.on_delete,...(fk.same_creator?{same_creator:true}:{})})),
    binding:{state:b?.state??'missing',verified}});
  }
  return {contract:'app-data-v5',app_slug:manifest.app_slug,manifest_version:String(r.readerVersion),manifest_sha256:digest(manifest),
   storage_manifest_version:String(r.version),storage_manifest_sha256:digest(r.manifest),read_profile:{version:String(r.readerVersion),verified:true,selection:'x-nstack-app-data-manifest-version'},
   ready:tables.every(t=>t.binding.state==='active'&&t.binding.verified),tables,
   limits:{snapshot:{max_rows:snapshot.max_rows,max_bytes:snapshot.max_bytes,hard_max_rows:snapshot.hard_rows,per_actor_quota:snapshot.per_actor_quota,expiry_seconds:snapshot.expiry_seconds},
    page:{max_limit:200,max_bytes:1_000_000},query:{max_limit:200},batch:{max_ops:maxBatch},row:{max_bytes:262144}},
   features:[...(hasChannelApprovals(manifest)?['channel_approval_v1']:[]),'manifest_read_profiles_v1','atomic_batch','actor_scoped_references','snapshot_limit_413_details',...(Object.values(r.manifest.tables).some((t:any)=>t.foreign_keys?.some((f:any)=>f.same_creator))?['creator_bound_references_v1']:[])]};
 });
}

/** Explicit exact-change approval. The manifest bytes are declarative data, never SQL.
 * Registration, staging, compilation and approval ledger commit atomically. */
export async function install(ctx:Context,input:any) {
 fields(input,['manifest','manifest_sha256','expected_version','expected_sha256']);
 validateManifest(input.manifest);
 if(!Number.isSafeInteger(input.expected_version)||input.expected_version<0||
   !/^[a-f0-9]{64}$/.test(input.manifest_sha256)||
   (input.expected_version===0?input.expected_sha256!==null:typeof input.expected_sha256!=='string'||!/^[a-f0-9]{64}$/.test(input.expected_sha256))) fail('bad_installation_approval');
 const checksum=digest(input.manifest);
 if(checksum!==input.manifest_sha256)fail('manifest_digest_mismatch',409);
 return transaction(ctx,true,async(sql,w,actor)=>{
  await manage(sql,ctx,w);
  // Existing typed installations retain their explicit migration gates. This
  // operation cannot activate, adopt or convert a legacy family.
  if(w.app_npub!==null)fail('installation_requires_core_workspace',409);
  const [current]=await sql`SELECT version,checksum FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved ORDER BY version DESC LIMIT 1`;
  if(current?.version===input.manifest.version&&current.checksum===checksum) {
   const [receipt]=await sql`SELECT expected_version,expected_sha256,request_sha256 FROM nstack_app.installation_approvals WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND manifest_version=${current.version}`;
   if(!receipt||receipt.request_sha256!==digest(input))fail('installation_conflict',409);
   return {manifest_version:current.version,checksum,approved:true,replayed:true};
  }
  if((current?.version??0)!==input.expected_version||(current?.checksum??null)!==input.expected_sha256||input.manifest.version!==input.expected_version+1)fail('installation_conflict',409);
  const schema='app_'+digest([ctx.workspace,ctx.app]).slice(0,40);
  const [reg]=await sql`SELECT * FROM nstack_app.registrations WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}`;
  if(!reg) {
   const [collision]=await sql`SELECT 1 FROM pg_namespace WHERE nspname=${schema}`;
   if(collision)fail('namespace_collision',409);
   await sql`INSERT INTO nstack_app.registrations(workspace_id,app_npub,schema_name) VALUES(${ctx.workspace},${ctx.app},${schema})`;
  }
  await stageInTransaction(sql,ctx,w,{expected_manifest_version:input.expected_version,manifest:input.manifest});
  const result=await approveInTransaction(sql,ctx,w,{manifest_version:input.manifest.version});
  await sql`INSERT INTO nstack_app.installation_approvals(workspace_id,app_npub,manifest_version,manifest_sha256,expected_version,expected_sha256,approved_by_actor_id,request_sha256,approval_event)
   VALUES(${ctx.workspace},${ctx.app},${input.manifest.version},${checksum},${input.expected_version},${input.expected_sha256},${actor.id},${digest(input)},${sql.json((ctx.approvalEvent??null) as any)})`;
  return {...result,replayed:false};
 },true);
}
/** Read-only review: does not register, stage, compile or approve any application. */
export async function previewInstallation(ctx:Context,input:any) {
 fields(input,['manifest']);validateManifest(input.manifest);
 return transaction(ctx,true,async(sql,w)=>{
  await manage(sql,ctx,w);
  if(w.app_npub!==null)fail('installation_requires_core_workspace',409);
  const [current]=await sql`SELECT version,checksum,manifest FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved ORDER BY version DESC LIMIT 1`;
  additive(current?.manifest,input.manifest);await aliasesRegistered(sql,ctx,input.manifest);
  if(input.manifest.version!==(current?.version??0)+1)fail('installation_conflict',409);
  return {workspace_id:ctx.workspace,app_npub:ctx.app,expected_version:current?.version??0,expected_sha256:current?.checksum??null,
   manifest:input.manifest,manifest_sha256:digest(input.manifest),added_verbs:Object.fromEntries(Object.entries(input.manifest.verbs).filter(([name])=>!current?.manifest.verbs[name])),changes:Object.entries(input.manifest.tables as Manifest['tables']).map(([name,t])=>({table:name,created:!current?.manifest.tables[name],added_columns:Object.keys(t.columns).filter(c=>!current?.manifest.tables[name]?.columns[c]),changed_columns:Object.entries(t.columns).filter(([c,d])=>current?.manifest.tables[name]?.columns[c]&&digest(d)!==digest(current.manifest.tables[name].columns[c])).map(([column,after])=>({column,before:current.manifest.tables[name].columns[column],after})),added_indexes:t.indexes.filter(index=>!current?.manifest.tables[name]?.indexes.some((old:string[])=>digest(old)===digest(index))),edit_session_required:{before:current?.manifest.tables[name]?.edit_session_required===true,after:t.edit_session_required===true},revision_history:{before:current?.manifest.tables[name]?.revision_history===true,after:t.revision_history===true}}))};
 },true);
}
export async function installationStatus(ctx:Context) {
 return transaction(ctx,true,async(sql,w)=>{
  const [current]=await sql`SELECT version,checksum FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved ORDER BY version DESC LIMIT 1`;
  return {workspace_id:ctx.workspace,app_npub:ctx.app,installed:Boolean(current),manifest_version:current?.version??0,manifest_sha256:current?.checksum??null};
 },true);
}

export async function listInstallations(workspace:string,actor:string) {
 workspace=canonicalWorkspaceId(workspace);
 return connection().begin(async tx=>{
  const sql=tx as unknown as Db;await verifyRole(sql);await sql`SELECT nstack_app.lock_authority()`;
  const [member]=await sql`SELECT 1 FROM flightdeck_pg_workspace_memberships m JOIN flightdeck_pg_actors a ON a.id=m.actor_id WHERE m.workspace_id=${workspace} AND a.npub=${actor}`;
  if(!member)fail('unavailable',404);
  const apps=await sql`SELECT DISTINCT ON(app_npub) app_npub,version AS manifest_version,checksum AS manifest_sha256,manifest->>'app_slug' AS app_slug
   FROM nstack_app.manifests WHERE workspace_id=${workspace} AND approved ORDER BY app_npub,version DESC LIMIT 201`;
  if(apps.length>200)fail('installation_list_limit',413);
  return {apps};
 });
}

export async function history(ctx:Context,name:string,key:string,input:any) {
 validateRevisionHistoryInput(input);
 return transaction(ctx,false,async(sql,w,actor)=>{
  const r=await active(sql,ctx),t=table(r.manifest,name);readerTable(r,name);await verifyBinding(sql,ctx,r,name);
  if(!t.revision_history)fail('history_not_enabled',409);
  const row=await readPhysical(sql,r,name,key,actor.id);
  if(!row||!await rowAllowed(sql,ctx,w,actor,t,r.manifest,row))fail('unavailable',404);
  const result=await readRevisionHistory(sql,ctx,name,key,t.key_scope==='actor'?actor.id:undefined,input,row.container_id);
  return {...result,revisions:result.revisions.map(revision=>({...revision,row:projectRow(r,name,revision.row)}))};
 });
}
/** For shared server primitives which hold the same authority locks through commit. */
export async function authorizeCoreAppRecord(sql:Db,ctx:Context,name:string,key:string,write=false) {
 normalizeWorkspaceContext(ctx);
 const [w]=await sql`SELECT * FROM flightdeck_pg_workspaces WHERE id=${ctx.workspace} AND app_npub IS NULL`;
 const [actor]=await sql`SELECT a.* FROM flightdeck_pg_actors a JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id WHERE m.workspace_id=${ctx.workspace} AND a.npub=${ctx.actor}`;
 if(!w||!actor)fail('unavailable',404);
 const r=await active(sql,ctx),t=table(r.manifest,name);await verifyBinding(sql,ctx,r,name);
 const row=await readPhysical(sql,r,name,key,actor.id);
 if(!row||row.deleted_at||!await rowAllowed(sql,ctx,w,actor,t,r.manifest,row,write?'update':'read'))fail('unavailable',404);
 return {row,actor,workspace:w,table:t};
}

/** Internal control-plane adapter for the generic resource/row coordinator. The
 * caller must hold core authority/resource locks and the namespace advisory lock.
 * It reuses the same schema, reader, CAS, history and row-policy enforcement as
 * ordinary v5 writes; it accepts no physical identifiers, SQL or owner override. */
export async function applyCoreResourceRowOperation(sql:Db,ctx:Context,input:any) {
 normalizeWorkspaceContext(ctx);
 fields(input,['table','key','kind','expected_row_version','data','container_id','edit_session']);
 if(!['insert','update','delete'].includes(input.kind)||typeof input.table!=='string'||!/^[a-z][a-z0-9_]*$/.test(input.table)||typeof input.key!=='string'||!keyPattern.test(input.key)||!expectedVersion(input.expected_row_version))fail('bad_batch');
 const [w]=await sql`SELECT * FROM flightdeck_pg_workspaces WHERE id=${ctx.workspace} AND app_npub IS NULL`;
 const [actor]=await sql`SELECT a.* FROM flightdeck_pg_actors a JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id WHERE m.workspace_id=${ctx.workspace} AND a.npub=${ctx.actor}`;
 if(!w||!actor)fail('unavailable',404);
 const r=await active(sql,ctx);
 const op={table:input.table,key:input.key,kind:input.kind,input:{expected_row_version:input.expected_row_version,data:input.data,container_id:input.container_id,edit_session:input.edit_session}};
 validateReaderInput(r,op.table,op.input);
 const result:any=await apply(sql,ctx,w,actor,r,op);
 if(result.conflict)fail('row_conflict',409);
 return {table:op.table,key:op.key,row:projectRow(r,op.table,result.row)};
}
/** Replays report current authorized canonical rows rather than stale receipt
 * images. A tombstone can be returned only under its current retained row ACL. */
export async function readCoreResourceTransactionRow(sql:Db,ctx:Context,name:string,key:string) {
 normalizeWorkspaceContext(ctx);
 const [w]=await sql`SELECT * FROM flightdeck_pg_workspaces WHERE id=${ctx.workspace} AND app_npub IS NULL`;
 const [actor]=await sql`SELECT a.* FROM flightdeck_pg_actors a JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id WHERE m.workspace_id=${ctx.workspace} AND a.npub=${ctx.actor}`;
 if(!w||!actor)fail('unavailable',404);
 const r=await active(sql,ctx),t=table(r.manifest,name);readerTable(r,name);await verifyBinding(sql,ctx,r,name);
 const row=await readPhysical(sql,r,name,key,actor.id);
 return row&&await rowAllowed(sql,ctx,w,actor,t,r.manifest,row)?{table:name,key,row:projectRow(r,name,row)}:{table:name,key,unavailable:true};
}

/** Edit sessions grant no row permission. Authority and namespace locks are held
 * through command commit, including idempotent retries and inspections. */
export async function editSessions(ctx:Context,name:string,key:string,op:string,input:any,leaseId?:string) {
 if(!keyPattern.test(key)||!['inspect','acquire','renew','release'].includes(op))fail('bad_edit_session');
 validateEditSessionInput(op,input);
 return transaction(ctx,false,async(sql,w,actor)=>{
  const r=await active(sql,ctx),t=table(r.manifest,name);readerTable(r,name);await verifyBinding(sql,ctx,r,name);
  await verifyEditSessionEngine(sql);
  if(t.profile!=='MR'||t.key_scope==='actor')fail('edit_session_unsupported',409);
  const row=await readPhysical(sql,r,name,key,actor.id);
  if(!row||row.deleted_at||!await rowAllowed(sql,ctx,w,actor,t,r.manifest,row)||!await rowAllowed(sql,ctx,w,actor,t,r.manifest,row,'update'))fail('unavailable',404);
  const body=leaseId===undefined?input:{...input,lease_id:leaseId};
  const [result]=await editSessionDb(()=>sql`SELECT nstack_app.edit_session_command(${ctx.workspace},${ctx.app},${name},${key},${actor.id},${op},${sql.json(body)}) AS result`);
  if(result.result.code) {const error:any=new (await import('../services/app-db')).AppDbError(result.result.code,409,result.result.code);error.details={sessions:result.result.sessions};throw error;}
  return result.result;
 });
}
export async function assertCoreEditSession(sql:Db,ctx:Context,name:string,key:string,proof:any) {
 validateEditSessionProof(proof);
 const {actor}=await authorizeCoreAppRecord(sql,ctx,name,key,true);
 await verifyEditSessionEngine(sql);
 await editSessionDb(()=>sql`SELECT nstack_app.assert_edit_session(${ctx.workspace},${ctx.app},${name},${key},${actor.id},${sql.json({...proof})})`);
}
