import type { Db } from './connections';
import { digest,fail,ident } from './manifest';
export type AdoptionTarget={workspace_id:string;app_npub:string;logical_table:string;schema:string;table:string;migration_id:string};
/** Read-only catalog/row inventory. It never claims writer or client parity from table shape. */
export async function inventory(sql:Db,target:AdoptionTarget) {
 ident(target.schema);ident(target.table);ident(target.logical_table);
 const columns=await sql`SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_schema=${target.schema} AND table_name=${target.table} ORDER BY ordinal_position`;
 const constraints=await sql`SELECT contype,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid=to_regclass(${target.schema+'.'+target.table}) ORDER BY contype,definition`;
 const triggers=await sql`SELECT tgname,tgenabled,pg_get_triggerdef(oid) AS definition FROM pg_trigger WHERE tgrelid=to_regclass(${target.schema+'.'+target.table}) AND NOT tgisinternal ORDER BY tgname`;
 const [role]=await sql`SELECT current_user AS name,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`;
 const blockers:string[]=[];
 if(!columns.length) blockers.push('source_table_missing');
 for(const c of ['id','workspace_id','row_version','created_at','created_by_actor_id','container_id','deleted_at'])if(!columns.some(x=>x.column_name===c)) blockers.push('unmapped_required_field:'+c);
 if(constraints.some(c=>/ON DELETE (CASCADE|SET NULL)/.test(c.definition)))blockers.push('lifecycle_cascade_requires_mapping');
 if(triggers.some(t=>t.tgname!=='app_data_guard'&&t.tgname!=='app_data_capture'))blockers.push('existing_trigger_requires_emitter_and_writer_review');
 const [binding]=await sql`SELECT * FROM nstack_app.bindings WHERE workspace_id=${target.workspace_id} AND app_npub=${target.app_npub} AND logical_table=${target.logical_table}`;
 let fingerprint:any=null;
 if(columns.some(c=>c.column_name==='workspace_id')&&columns.some(c=>c.column_name==='id')) {
  const rows=await sql.unsafe(`SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS image FROM ${ident(target.schema)}.${ident(target.table)} t WHERE workspace_id=$1 ORDER BY id::text COLLATE "C" LIMIT 10001`,[target.workspace_id]);
  // SQL text retains bigint and timestamp precision, including tombstones/history.
  if(rows.length>10000) blockers.push('bounded_inventory_limit_10000');
  else fingerprint={rows:rows.length,sha256:digest(rows.map(r=>r.image))};
 }
 return {target,role,columns,constraints,triggers,binding:binding??null,fingerprint,structural_blockers:blockers,
  migration_ready:false,gates:['reviewed_release_binding','all_writer_paths','actor_operation_parity','legacy_receipt_hash_mapping','journal_emitter_and_commit_order','client_serializer_and_rollback_parity','backup_restore'],
  provenance:'No timestamps, actors, versions or source data were changed. Missing creation provenance remains unknown.'};
}
/** Release-migration primitive only. No route accepts physical table names or executes this function.
 * The release caller owns writer conversion/parity review and must fence shared writers before invoking it.
 * Identity mappings only: richer legacy mappings require a separately reviewed release migration.
 */
export async function adoptIdentityTable(sql:Db,target:AdoptionTarget) {
 const report=await inventory(sql,target);
 if(report.structural_blockers.length) fail('adoption_preflight_failed',409);
 const q=ident(target.schema)+'.'+ident(target.table);
 await sql`SELECT pg_advisory_xact_lock(hashtextextended(${target.workspace_id+':'+target.app_npub},5))`;
 await sql.unsafe(`LOCK TABLE ${q} IN ACCESS EXCLUSIVE MODE`);
 const [b]=await sql`SELECT * FROM nstack_app.bindings WHERE workspace_id=${target.workspace_id} AND app_npub=${target.app_npub} AND logical_table=${target.logical_table} FOR UPDATE`;
 if(!b) fail('compiled_binding_required',409);
 if(b.migration_id===target.migration_id&&b.schema_name===target.schema&&b.physical_table===target.table)return {replayed:true,report};
 if(b.migration_id||b.state!=='active')fail('binding_migration_conflict',409);
 if(b.key_scope==='actor')fail('actor_key_adoption_requires_release',409);
 // Target must have exactly the same columns and constraints as the approved compiled table.
 const expected=await sql`SELECT column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema=${b.schema_name} AND table_name=${b.physical_table} ORDER BY ordinal_position`;
 const observed=report.columns.map(({column_name,data_type,is_nullable})=>({column_name,data_type,is_nullable}));
 if(digest(expected)!==digest(observed))fail('identity_mapping_mismatch',409);
 const expectedConstraints=await sql`SELECT contype,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid=${b.schema_name+'.'+b.physical_table}::regclass ORDER BY contype,definition`;
 if(digest(expectedConstraints)!==digest(report.constraints))fail('constraint_mapping_mismatch',409);
 const oldq=ident(b.schema_name)+'.'+ident(b.physical_table);
 const [oldRows]=await sql.unsafe(`SELECT count(*)::int AS n FROM ${oldq}`);
 if(oldRows.n!==0)fail('nonempty_compiled_target',409);
 const [foreign]=await sql.unsafe(`SELECT 1 FROM ${q} WHERE workspace_id<>$1 LIMIT 1`,[target.workspace_id]);
 if(foreign)fail('shared_adoption_requires_scoped_guard',409);
 const [manifest]=await sql`SELECT manifest FROM nstack_app.manifests WHERE workspace_id=${target.workspace_id} AND app_npub=${target.app_npub} AND approved ORDER BY version DESC LIMIT 1`;
 if(!manifest?.manifest.tables[target.logical_table])fail('manifest_not_active',409);
 if(manifest.manifest.tables[target.logical_table].policy.approval ||
    (manifest.manifest.app_slug==='ambulando' && target.logical_table==='agent_remote_events'))fail('approval_adoption_forbidden',409);
 const policy=manifest.manifest.tables[target.logical_table].policy.mode;
 await sql`UPDATE nstack_app.bindings SET state='fenced' WHERE workspace_id=${target.workspace_id} AND app_npub=${target.app_npub} AND logical_table=${target.logical_table}`;
 // Fence the previous physical table permanently; it is retained, never dropped.
 await sql.unsafe(`DROP TRIGGER app_data_capture ON ${oldq}`);
 await sql`UPDATE nstack_app.bindings SET schema_name=${target.schema},physical_table=${target.table},migration_id=${target.migration_id},state='active' WHERE workspace_id=${target.workspace_id} AND app_npub=${target.app_npub} AND logical_table=${target.logical_table}`;
 await sql.unsafe(`GRANT USAGE ON SCHEMA ${ident(target.schema)} TO nstack_app_owner,nstack_app_runtime; GRANT SELECT,INSERT,UPDATE ON ${q} TO nstack_app_owner; GRANT SELECT ON ${q} TO nstack_app_runtime`);
 await sql.unsafe(`CREATE TRIGGER app_data_guard BEFORE INSERT OR UPDATE OR DELETE ON ${q} FOR EACH ROW EXECUTE FUNCTION nstack_app.guard(); ALTER TABLE ${q} ENABLE ALWAYS TRIGGER app_data_guard`);
 await sql.unsafe(`CREATE TRIGGER app_data_capture AFTER INSERT OR UPDATE ON ${q} FOR EACH ROW EXECUTE FUNCTION nstack_app.capture('${policy}'); ALTER TABLE ${q} ENABLE ALWAYS TRIGGER app_data_capture`);
 // Seed the shared current/journal from exact source images; no data UPDATE or revision bump.
 const rows=await sql.unsafe(`SELECT to_jsonb(t)::text AS image FROM ${q} t WHERE workspace_id=$1 ORDER BY id::text COLLATE "C"`,[target.workspace_id]);
 for(const row of rows) {
  await sql`INSERT INTO flightdeck_pg_record_clock(workspace_id) VALUES(${target.workspace_id}) ON CONFLICT DO NOTHING`;
  const [clock]=await sql`UPDATE flightdeck_pg_record_clock SET position=position+1 WHERE workspace_id=${target.workspace_id} RETURNING position::text`;
  await sql.unsafe(`WITH normalized AS (SELECT nstack_app.serialize($1,$2,$3,$4::text::jsonb) AS r), image AS (SELECT r,jsonb_build_object('policy_mode',$5::text,'owner_actor_id',r->'created_by_actor_id','container_id',r->'container_id') AS acl FROM normalized)
   INSERT INTO flightdeck_pg_record_journal(workspace_id,position,family,id,operation,row,app_npub,logical_table,canonical_key,acl_context)
   SELECT $1,$6::bigint,$7,r->>'id',CASE WHEN r->>'deleted_at' IS NULL THEN 'upsert' ELSE 'delete' END,r,$2,$3,jsonb_build_object('id',r->'id'),acl FROM image`,[target.workspace_id,target.app_npub,target.logical_table,row.image,policy,clock.position,'app:'+target.app_npub+':'+target.logical_table]);
  await sql`INSERT INTO flightdeck_pg_record_current(workspace_id,family,id,row,position,app_npub,logical_table,canonical_key,acl_context)
   SELECT workspace_id,family,id,row,position,app_npub,logical_table,canonical_key,acl_context FROM flightdeck_pg_record_journal WHERE workspace_id=${target.workspace_id} AND position=${clock.position}::bigint AND operation='upsert'`;
  await sql`INSERT INTO flightdeck_pg_record_heads(workspace_id,family,id,operation,position,bytes,context)
   SELECT workspace_id,family,id,operation,position,bytes,acl_context FROM flightdeck_pg_record_journal WHERE workspace_id=${target.workspace_id} AND position=${clock.position}::bigint`;
 }
 return {replayed:false,report};
}
