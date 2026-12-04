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
const metadata=(r:any)=>({object_id:r.object_id,resource_id:r.resource_id,logical_table:r.logical_table,row_key:r.row_key,
 size_bytes:r.expected_size,sha256_hex:r.expected_sha256,completed_at:r.completed_at??null});
export async function prepareResourceObject(ctx:Context,table:string,key:string,input:any) {
 normalizeWorkspaceContext(ctx);
 fields(input,['client_mutation_id','sha256_hex','size_bytes','file_name','content_type']);
 if(!uuid(input.client_mutation_id)||typeof input.sha256_hex!=='string'||!/^[a-f0-9]{64}$/.test(input.sha256_hex)||
 !Number.isInteger(input.size_bytes)||input.size_bytes<1||input.size_bytes>8388608||
 typeof input.file_name!=='string'||!input.file_name||input.file_name.length>128||/[\r\n\0]/.test(input.file_name)||
 typeof input.content_type!=='string'||!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(input.content_type))fail('bad_storage_identity');
 return getDb().begin(async tx=>{
  const sql=tx as unknown as ReturnType<typeof getDb>;await lockCoreAuthority(sql);
  const record=await authorizeCoreAppRecord(sql,ctx,table,key,true);
  if(!record.row.container_id)fail('resource_storage_requires_container',409);
  const request=digest([table,key,input]);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.workspace+':'+ctx.app+':'+record.actor.id+':'+input.client_mutation_id},27))`;
  const [prior]=await sql`SELECT b.*,o.completed_at FROM nstack_app_resource_objects b JOIN v4_storage_objects o ON o.id=b.object_id
   WHERE b.workspace_id=${ctx.workspace} AND b.app_npub=${ctx.app} AND b.created_by_actor_id=${record.actor.id} AND b.mutation_id=${input.client_mutation_id}`;
  if(prior){if(prior.request_sha256!==request)fail('storage_mutation_reused',409);return {...metadata(prior),replayed:true};}
  const id=randomUUID(),path=buildStorageKey(id,record.workspace.workspace_owner_npub,null,input.file_name);
  await sql`INSERT INTO v4_storage_objects(id,owner_npub,created_by_npub,access_group_ids,is_public,file_name,content_type,size_bytes,storage_path,pg_workspace_id,core_resource_bound)
   VALUES(${id},${record.workspace.workspace_owner_npub},${ctx.actor},ARRAY[]::uuid[],false,${input.file_name},${input.content_type},${input.size_bytes},${path},${ctx.workspace},true)`;
  const [binding]=await sql`INSERT INTO nstack_app_resource_objects(workspace_id,app_npub,logical_table,row_key,resource_id,object_id,mutation_id,request_sha256,expected_sha256,expected_size,created_by_actor_id)
   VALUES(${ctx.workspace},${ctx.app},${table},${key},${record.row.container_id},${id},${input.client_mutation_id},${request},${input.sha256_hex},${input.size_bytes},${record.actor.id}) RETURNING *`;
  return {...metadata(binding),replayed:false};
 });
}
async function bound<T>(ctx:Context,table:string,key:string,id:string,write:boolean,fn:(sql:ReturnType<typeof getDb>,row:V4StorageObject,binding:any)=>Promise<T>) {
 normalizeWorkspaceContext(ctx);
 if(!uuid(id))fail('unavailable',404);
 return getDb().begin(async tx=>{
  const sql=tx as unknown as ReturnType<typeof getDb>;await lockCoreAuthority(sql);
  const record=await authorizeCoreAppRecord(sql,ctx,table,key,write);
  const [binding]=await sql`SELECT * FROM nstack_app_resource_objects WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND logical_table=${table} AND row_key=${key} AND object_id=${id} AND resource_id=${record.row.container_id}`;
  if(!binding)fail('unavailable',404);
  const [row]=await sql<V4StorageObject[]>`SELECT * FROM v4_storage_objects WHERE id=${id} FOR UPDATE`;
  if(!row||(row as any).core_resource_bound!==true)fail('unavailable',404);
  return fn(sql,row,binding);
 });
}
/** Upload identity is immutable; a lost response can only resend the same bytes. */
export async function uploadResourceObject(ctx:Context,table:string,key:string,id:string,bytes:Uint8Array) {
 return bound(ctx,table,key,id,true,async(sql,row,binding)=>{
  if(bytes.byteLength!==binding.expected_size||hash(bytes)!==binding.expected_sha256)fail('storage_identity_mismatch',422);
  if(row.completed_at)return {...metadata({...binding,completed_at:row.completed_at}),replayed:true};
  await writeAuthorizedStorageBytes(row,bytes);
  const [done]=await sql`UPDATE v4_storage_objects SET sha256_hex=${binding.expected_sha256},completed_at=now() WHERE id=${id} RETURNING completed_at`;
  return {...metadata({...binding,completed_at:done.completed_at}),replayed:false};
 });
}
/** No presigned/public URL: each bounded download rechecks current row/resource ACL. */
export async function readResourceObject(ctx:Context,table:string,key:string,id:string) {
 return bound(ctx,table,key,id,false,async(_sql,row,binding)=>{
  if(!row.completed_at)fail('unavailable',404);
  const content=await getStorageObjectContent(id);
  if(!content||content.bytes.length!==binding.expected_size||hash(content.bytes)!==binding.expected_sha256)fail('storage_integrity_unavailable',503);
  return {bytes:content.bytes,content_type:row.content_type};
 });
}
