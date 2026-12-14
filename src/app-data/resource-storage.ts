import { streamMultipart } from './multipart-read';
import { head } from './multipart-provider';
import { isE1EncryptedWorkspace } from '../services/workspace-e1-presence';
import { normalizeWorkspaceContext } from './workspace-context';
import { createHash, randomUUID } from 'node:crypto';
import { getDb } from '../db';
import { authorizeCoreAppRecord, type Context } from './service';
import { lockCoreAuthority } from './core-authority';
import { digest, fail, fields } from './manifest';
import { buildStorageKey, getStorageObjectContent, writeAuthorizedStorageBytes } from '../services/storage';
import type { V4StorageObject } from '../types';
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const hash=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
export const objectRecordKey=(record:any,key:string)=>record.table.key_scope==='actor'?{id:key,created_by_actor_id:record.row.created_by_actor_id}:{id:key};
const metadata=(r:any)=>({object_id:r.object_id,resource_id:r.resource_id,logical_table:r.logical_table,row_key:r.row_key,
 size_bytes:Number(r.expected_size),sha256_hex:r.expected_sha256,completed_at:r.completed_at??null});
export async function prepareResourceObject(ctx:Context,table:string,key:string,input:any) {
 normalizeWorkspaceContext(ctx);
 fields(input,['client_mutation_id','sha256_hex','size_bytes','file_name','content_type']);
 if(!uuid(input.client_mutation_id)||typeof input.sha256_hex!=='string'||!/^[a-f0-9]{64}$/.test(input.sha256_hex)||
 !Number.isInteger(input.size_bytes)||input.size_bytes<1||input.size_bytes>8388608||
 typeof input.file_name!=='string'||!input.file_name||input.file_name.length>128||/[\r\n\0]/.test(input.file_name)||
 typeof input.content_type!=='string'||!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(input.content_type))fail('bad_storage_identity');
 return getDb().begin(async tx=>{
  const sql=tx as unknown as ReturnType<typeof getDb>;await lockCoreAuthority(sql);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.workspace+':'+ctx.app},5))`;
  const record=await authorizeCoreAppRecord(sql,ctx,table,key,true);
  const owner=record.table.policy.mode==='owner_only'?record.actor.id:null;
  if(!owner&&!record.row.container_id)fail('resource_storage_requires_container',409);
  const canonical=objectRecordKey(record,key);
  const request=digest([table,key,input]);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.workspace+':'+ctx.app+':'+record.actor.id+':'+input.client_mutation_id},27))`;
  const [transfer]=await sql`SELECT 1 FROM nstack_resource_uploads WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND actor_id=${record.actor.id} AND mutation_id=${input.client_mutation_id}`;
  if(transfer)fail('storage_mutation_reused',409);
  const [prior]=await sql`SELECT b.*,o.completed_at FROM nstack_app_resource_objects b JOIN v4_storage_objects o ON o.id=b.object_id
   WHERE b.workspace_id=${ctx.workspace} AND b.app_npub=${ctx.app} AND b.created_by_actor_id=${record.actor.id} AND b.mutation_id=${input.client_mutation_id}`;
  if(prior){if(prior.owner_actor_id!==owner||prior.resource_id!==(owner?null:record.row.container_id))fail('unavailable',404);if(prior.request_sha256!==request)fail('storage_mutation_reused',409);if(JSON.stringify(prior.canonical_key)!==JSON.stringify(canonical)) {
   // jsonb key order is not a contract; compare through PostgreSQL.
   const [same]=await sql`SELECT canonical_key=${sql.json(canonical)}::jsonb AS ok FROM nstack_app_resource_objects WHERE object_id=${prior.object_id}`;
   if(!same.ok)fail('unavailable',404);
  } return {...metadata(prior),replayed:true};}
  const id=randomUUID(),path=buildStorageKey(id,record.workspace.workspace_owner_npub,null,input.file_name);
  await sql`INSERT INTO v4_storage_objects(id,owner_npub,created_by_npub,access_group_ids,is_public,file_name,content_type,size_bytes,storage_path,pg_workspace_id,core_resource_bound)
   VALUES(${id},${record.workspace.workspace_owner_npub},${ctx.actor},ARRAY[]::uuid[],false,${input.file_name},${input.content_type},${input.size_bytes},${path},${ctx.workspace},true)`;
  const [binding]=await sql`INSERT INTO nstack_app_resource_objects(workspace_id,app_npub,logical_table,row_key,resource_id,object_id,mutation_id,request_sha256,expected_sha256,expected_size,created_by_actor_id,owner_actor_id,canonical_key)
   VALUES(${ctx.workspace},${ctx.app},${table},${key},${owner?null:record.row.container_id},${id},${input.client_mutation_id},${request},${input.sha256_hex},${input.size_bytes},${record.actor.id},${owner},${sql.json(canonical)}) RETURNING *`;
  return {...metadata(binding),replayed:false};
 });
}
async function bound<T>(ctx:Context,table:string,key:string,id:string,write:boolean,fn:(sql:ReturnType<typeof getDb>,row:V4StorageObject,binding:any)=>Promise<T>) {
 normalizeWorkspaceContext(ctx);
 if(!uuid(id))fail('unavailable',404);
 return getDb().begin(async tx=>{
  const sql=tx as unknown as ReturnType<typeof getDb>;await lockCoreAuthority(sql);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.workspace+':'+ctx.app},5))`;
  const record=await authorizeCoreAppRecord(sql,ctx,table,key,write);
  const canonical=objectRecordKey(record,key);
  const [binding]=await sql`SELECT * FROM nstack_app_resource_objects WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}
   AND logical_table=${table} AND row_key=${key} AND canonical_key=${sql.json(canonical)}::jsonb AND object_id=${id}
   AND ((owner_actor_id=${record.actor.id} AND owner_actor_id=${record.row.created_by_actor_id} AND resource_id IS NULL AND ${record.table.policy.mode==='owner_only'})
     OR (owner_actor_id IS NULL AND resource_id=${record.row.container_id}))`;
  let authorized=binding;
  if(!authorized&&!write&&record.row.container_id) {
   const [published]=await sql`SELECT b.* FROM nstack_app_object_publications p JOIN nstack_app_resource_objects b ON b.object_id=p.object_id
    WHERE p.workspace_id=${ctx.workspace} AND p.app_npub=${ctx.app} AND p.logical_table=${table} AND p.row_key=${key}
     AND p.canonical_key=${sql.json(canonical)}::jsonb AND p.resource_id=${record.row.container_id} AND p.object_id=${id}
     AND b.workspace_id=p.workspace_id AND b.app_npub=p.app_npub`;
   authorized=published;
  }
  if(!authorized)fail('unavailable',404);
  const [row]=await sql<V4StorageObject[]>`SELECT * FROM v4_storage_objects WHERE id=${id} FOR UPDATE`;
  if(!row||(row as any).core_resource_bound!==true)fail('unavailable',404);
  return fn(sql,row,authorized);
 });
}
/** Upload identity is immutable; a lost response can only resend the same bytes. */
export async function uploadResourceObject(ctx:Context,table:string,key:string,id:string,bytes:Uint8Array) {
 return bound(ctx,table,key,id,true,async(sql,row,binding)=>{
  if(binding.multipart)fail('multipart_required',409);
  if(bytes.byteLength!==Number(binding.expected_size)||hash(bytes)!==binding.expected_sha256)fail('storage_identity_mismatch',422);
  if(row.completed_at)return {...metadata({...binding,completed_at:row.completed_at}),replayed:true};
  await writeAuthorizedStorageBytes(row,bytes);
  const [done]=await sql`UPDATE v4_storage_objects SET sha256_hex=${binding.expected_sha256},completed_at=now() WHERE id=${id} RETURNING completed_at`;
  return {...metadata({...binding,completed_at:done.completed_at}),replayed:false};
 });
}
/** No presigned/public URL: each bounded download rechecks current row/resource ACL. */
export async function readResourceObject(ctx:Context,table:string,key:string,id:string,range?:string) {
 return bound(ctx,table,key,id,false,async(_sql,row,binding)=>{
  if(!row.completed_at)fail('unavailable',404);
  if(binding.multipart){
   if(await isE1EncryptedWorkspace(ctx.workspace,_sql)||row.sha256_hex!==binding.expected_sha256||Number(row.size_bytes)!==Number(binding.expected_size))fail('unavailable',404);
   return streamMultipart(row,range);
  }
  const content=await getStorageObjectContent(id);
  if(!content||content.bytes.length!==Number(binding.expected_size)||hash(content.bytes)!==binding.expected_sha256)fail('storage_integrity_unavailable',503);
  return {bytes:content!.bytes,content_type:row.content_type};
 });
}

/** Called only by the coordinator under authority + namespace locks, after all
 * target mutations succeed. Publication never changes the private origin. */
export async function publishResourceObject(sql:ReturnType<typeof getDb>,ctx:Context,op:any,replay=false) {
 const source=await authorizeCoreAppRecord(sql,ctx,op.source_table,op.source_key,true);
 await authorizeCoreAppRecord(sql,ctx,op.source_table,op.source_key,false);
 if(source.table.policy.mode!=='owner_only'||source.row.created_by_actor_id!==source.actor.id)fail('unavailable',404);
 const [binding]=await sql`SELECT b.*,o.completed_at,o.sha256_hex,o.size_bytes,o.sha256_verified_etag,o.storage_path FROM nstack_app_resource_objects b
  JOIN v4_storage_objects o ON o.id=b.object_id
  WHERE b.workspace_id=${ctx.workspace} AND b.app_npub=${ctx.app} AND b.logical_table=${op.source_table} AND b.row_key=${op.source_key}
   AND b.canonical_key=${sql.json(objectRecordKey(source,op.source_key))}::jsonb AND b.object_id=${op.object_id}
   AND b.owner_actor_id=${source.actor.id} AND b.resource_id IS NULL AND o.core_resource_bound=true FOR UPDATE OF o`;
 if(!binding)fail('unavailable',404);
 if(!binding.completed_at||binding.sha256_hex!==binding.expected_sha256||Number(binding.size_bytes)!==Number(binding.expected_size))fail('object_incomplete',409);
 const target=await authorizeCoreAppRecord(sql,ctx,op.table,op.key,true);
 await authorizeCoreAppRecord(sql,ctx,op.table,op.key,false);
 if(!target.row.container_id||target.table.policy.mode==='owner_only')fail('publication_requires_resource',409);
 const canonical=objectRecordKey(target,op.key);
 if(replay){
  const [prior]=await sql`SELECT 1 FROM nstack_app_object_publications WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}
   AND logical_table=${op.table} AND row_key=${op.key} AND canonical_key=${sql.json(canonical)}::jsonb
   AND resource_id=${target.row.container_id} AND object_id=${op.object_id}`;
  if(!prior)fail('unavailable',404);
 }else{
  // Verify provider bytes too: completion metadata alone cannot publish corruption.
  if(binding.multipart){
   if(await isE1EncryptedWorkspace(ctx.workspace,sql))fail('unavailable',404);
   const current=await head(binding.storage_path);
   if(!current?.ETag||current.ETag!==binding.sha256_verified_etag||current.ContentLength!==Number(binding.expected_size))fail('storage_integrity_unavailable',503);
  }else{
  const content=await getStorageObjectContent(op.object_id);
  if(!content||content.bytes.length!==Number(binding.expected_size)||hash(content.bytes)!==binding.expected_sha256)fail('storage_integrity_unavailable',503);
  }
  await sql`INSERT INTO nstack_app_object_publications(workspace_id,app_npub,logical_table,row_key,canonical_key,resource_id,object_id,published_by_actor_id)
   VALUES(${ctx.workspace},${ctx.app},${op.table},${op.key},${sql.json(canonical)},${target.row.container_id},${op.object_id},${source.actor.id})
   ON CONFLICT DO NOTHING`;
  const [current]=await sql`SELECT resource_id FROM nstack_app_object_publications WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}
   AND logical_table=${op.table} AND canonical_key=${sql.json(canonical)}::jsonb AND object_id=${op.object_id}`;
  if(current.resource_id!==target.row.container_id)fail('publication_binding_conflict',409);
 }
 return {kind:'object_publish',table:op.table,key:op.key,object_id:op.object_id,resource_id:target.row.container_id,sha256_hex:binding.expected_sha256,size_bytes:Number(binding.expected_size)};
}

/** Negotiate checked installed shapes; a table name alone is insufficient. */
export async function inspectPrivateObjectStorage(sql:ReturnType<typeof getDb>) {
 const rows=await sql`SELECT c.conrelid=to_regclass('public.nstack_app_object_publications') AS publication,c.conname,c.contype,c.convalidated,pg_get_constraintdef(c.oid) AS definition
  FROM pg_constraint c WHERE c.conrelid=to_regclass('public.nstack_app_resource_objects')
   OR c.conrelid=to_regclass('public.nstack_app_object_publications')`;
 const [shape]=await sql`SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid=to_regclass('public.nstack_app_resource_objects')
  AND ((attname='resource_id' AND NOT attnotnull) OR (attname='canonical_key' AND attnotnull))`;
 const publications=rows.filter(r=>r.publication);
 const check=rows.find(r=>r.conname==='core_object_private_binding'&&r.contype==='c'&&r.convalidated);
 const owner=shape.n===2&&!!check&&check.definition==='CHECK ((((owner_actor_id IS NOT NULL) AND (owner_actor_id = created_by_actor_id) AND (resource_id IS NULL)) OR ((owner_actor_id IS NULL) AND (resource_id IS NOT NULL))))';
 const publication=owner&&publications.some(r=>r.contype==='p'&&r.definition==='PRIMARY KEY (workspace_id, app_npub, logical_table, canonical_key, object_id)')
  &&publications.some(r=>r.contype==='f'&&r.convalidated&&r.definition==='FOREIGN KEY (workspace_id, app_npub, resource_id) REFERENCES nstack_app_resources(workspace_id, app_npub, id)')
  &&publications.some(r=>r.contype==='f'&&r.convalidated&&r.definition==='FOREIGN KEY (object_id) REFERENCES nstack_app_resource_objects(object_id) ON DELETE RESTRICT');
 return {owner,publication};
}
