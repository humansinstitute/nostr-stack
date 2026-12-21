import type { Db } from './connections';
import { digest,fail,fields,ident,value,type Manifest } from './manifest';
export type ImportTarget={workspace_id:string;app_npub:string;logical_table:string;migration_id:string};
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const stamp=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/;
const maxRows=500;
/** Release-migration primitive only; no route calls it. Imports complete historical row images into an approved,
 * active compiled table, preserving the caller-supplied provenance (creator, timestamps, row_version, tombstone)
 * exactly. Nothing is fabricated: a missing system field is refused rather than defaulted. Rows are only ever
 * inserted: an existing live row, or a previously imported row with a different image, is a conflict and is never
 * overwritten. Re-running the same migration_id with identical images is idempotent (the ledger records each key's
 * digest). Declarative rules (transitions, monotonic, server-owned fields) describe live writes and are not
 * applied to history; types, enums, bounds, constraints and foreign keys still are. Call on the provisioner (owner
 * role) connection inside a transaction, ordering parent tables before children. */
export async function importRows(sql:Db,target:ImportTarget,images:any[]) {
 if(!uuid.test(target.workspace_id)||!uuid.test(target.migration_id)||!Array.isArray(images)||images.length<1||images.length>maxRows) fail('bad_import');
 ident(target.logical_table);
 await sql`SELECT nstack_app.lock_authority()`;
 await sql`SELECT pg_advisory_xact_lock(hashtextextended(${target.workspace_id+':'+target.app_npub},5))`;
 const [b]=await sql`SELECT * FROM nstack_app.bindings WHERE workspace_id=${target.workspace_id} AND app_npub=${target.app_npub} AND logical_table=${target.logical_table}`;
 if(!b||b.state!=='active') fail('compiled_binding_required',409);
 const [row]=await sql`SELECT manifest FROM nstack_app.manifests WHERE workspace_id=${target.workspace_id} AND app_npub=${target.app_npub} AND approved ORDER BY version DESC LIMIT 1`;
 const manifest=row?.manifest as Manifest|undefined,t=manifest?.tables[target.logical_table];
 if(!t) fail('manifest_not_active',409);
 if(t?.policy.approval || (manifest?.app_slug==='ambulando' && target.logical_table==='agent_remote_events')) fail('approval_import_forbidden',409);
 const table=t!,q=ident(b.schema_name)+'.'+ident(b.physical_table),actorKeyed=b.key_scope==='actor',container=table.policy.mode==='container';
 const systemFields=['workspace_id','row_version','created_at','created_by_actor_id','container_id','deleted_at',...table.profile==='MR'?['updated_at','updated_by_actor_id']:[]];
 const allowed=[...Object.keys(table.columns),...systemFields];
 const prepared=images.map((image:any)=>{
  fields(image,allowed);
  const d:any={};
  for(const [c,def] of Object.entries(table.columns)) {
   if(c in image) {value(def,image[c]);d[c]=image[c];}
   else if(def.nullable) d[c]=null;
   else fail('missing_column:'+c);
  }
  if(image.workspace_id!==undefined&&image.workspace_id!==target.workspace_id) fail('foreign_workspace_row');
  d.workspace_id=target.workspace_id;
  const need=['created_at','created_by_actor_id','row_version',...table.profile==='MR'?['updated_at','updated_by_actor_id']:[]];
  for(const f of need) if(image[f]===undefined||image[f]===null) fail('missing_provenance:'+f);
  for(const f of ['created_at','updated_at','deleted_at']) if(image[f]!==undefined&&image[f]!==null&&(typeof image[f]!=='string'||!stamp.test(image[f])||!Number.isFinite(Date.parse(image[f])))) fail('bad_timestamp:'+f);
  for(const f of ['created_by_actor_id','updated_by_actor_id']) if(image[f]!==undefined&&!uuid.test(image[f])) fail('bad_actor:'+f);
  if(!/^(0|[1-9][0-9]{0,18})$/.test(String(image.row_version))||BigInt(image.row_version)<1n||BigInt(image.row_version)>9223372036854775806n||table.profile==='IH'&&String(image.row_version)!=='1') fail('bad_row_version');
  if(container?!uuid.test(image.container_id):image.container_id!==undefined&&image.container_id!==null) fail('bad_container');
  for(const f of systemFields) if(f in image&&!(f in d)&&f!=='workspace_id') d[f]=image[f];
  d.deleted_at??=null;d.container_id??=null;d.row_version=String(d.row_version);
  return d;
 });
 const actors=[...new Set(prepared.flatMap(d=>[d.created_by_actor_id,d.updated_by_actor_id].filter(Boolean)))];
 const found=await sql`SELECT id::text FROM flightdeck_pg_actors WHERE id=ANY(${actors}::uuid[])`;
 if(found.length!==actors.length) fail('unknown_actor',422);
 if(container) {
  const channels=[...new Set(prepared.map(d=>d.container_id))];
  const known=await sql`SELECT id::text FROM flightdeck_pg_channels WHERE workspace_id=${target.workspace_id} AND id=ANY(${channels}::uuid[])`;
  if(known.length!==channels.length) fail('unknown_container',422);
 }
 let inserted=0,replayed=0,tombstones=0;
 for(const d of prepared) {
  const key=actorKeyed?d.created_by_actor_id+'/'+d.id:String(d.id),image=digest(d);
  const [prior]=await sql`SELECT migration_id::text,image_sha256 FROM nstack_app.imports WHERE workspace_id=${target.workspace_id} AND app_npub=${target.app_npub} AND logical_table=${target.logical_table} AND row_key=${key}`;
  if(prior) {
   if(prior.migration_id!==target.migration_id||prior.image_sha256!==image) fail('import_conflict',409);
   replayed++;continue;
  }
  const [live]=await sql.unsafe(`SELECT 1 FROM ${q} WHERE workspace_id=$1 AND id::text=$2${actorKeyed?' AND created_by_actor_id=$3::uuid':''}`,actorKeyed?[target.workspace_id,String(d.id),d.created_by_actor_id]:[target.workspace_id,String(d.id)]);
  if(live) fail('import_target_row_exists',409);
  const names=Object.keys(d).sort();
  await sql.unsafe(`INSERT INTO ${q} (${names.map(ident).join(',')}) SELECT ${names.map(n=>`(jsonb_populate_record(NULL::${q},$1::text::jsonb)).${ident(n)}`).join(',')}`,[JSON.stringify(d)]);
  await sql`INSERT INTO nstack_app.imports(workspace_id,app_npub,logical_table,row_key,migration_id,image_sha256) VALUES(${target.workspace_id},${target.app_npub},${target.logical_table},${key},${target.migration_id},${image})`;
  inserted++;if(d.deleted_at) tombstones++;
 }
 return {inserted,replayed,tombstones};
}
