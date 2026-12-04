import { readFileSync } from 'node:fs';
import type { Db } from './connections';
import { fail, fields } from './manifest';
export interface EditSessionProof { lease_id:string; lease_token:string; editor_session_id:string }
const bounded=(v:unknown,max=128):v is string=>typeof v==='string'&&v.length>0&&v.length<=max&&!v.includes('\0');
export function validateEditSessionProof(proof:unknown):asserts proof is EditSessionProof {
 fields(proof,['lease_id','lease_token','editor_session_id']);
 const p=proof as EditSessionProof;
 if(!bounded(p.lease_id)||!bounded(p.lease_token,256)||!bounded(p.editor_session_id))fail('bad_edit_session');
}
export function validateEditSessionInput(op:string,input:any) {
 fields(input,op==='acquire'?['editor_session_id','mode','ttl_seconds','client_mutation_id','expected_lease_id']:op==='renew'?['lease_token','ttl_seconds','client_mutation_id']:op==='release'?['lease_token','client_mutation_id']:[]);
 if(op==='inspect')return;
 if(!bounded(input.client_mutation_id)||!/^[A-Za-z0-9._:-]+$/.test(input.client_mutation_id))fail('bad_mutation');
 if(input.ttl_seconds!==undefined&&(!Number.isInteger(input.ttl_seconds)||input.ttl_seconds<1||input.ttl_seconds>300))fail('bad_edit_session');
 if(op==='acquire'&&(!bounded(input.editor_session_id)||!['exclusive','concurrent'].includes(input.mode)||input.expected_lease_id!==undefined&&!bounded(input.expected_lease_id)))fail('bad_edit_session');
 if(op!=='acquire'&&!bounded(input.lease_token,256))fail('bad_edit_session');
}
export async function editSessionDb<T>(run:()=>Promise<T>):Promise<T> {
 try{return await run();}catch(e:any){
  if(['edit_session_invalid','edit_session_limit','mutation_id_reused'].includes(e.message))fail(e.message,409);
  if(e.message==='bad_edit_session')fail(e.message);
  throw e;
 }
}
/** Presence alone is insufficient: verify both writer entry points and private
 * proof persistence. No mutable configuration flag can replace the proof. */
const expectedEngine=readFileSync(new URL('./edit-sessions.sql',import.meta.url),'utf8');
const bodies=[...expectedEngine.matchAll(/CREATE OR REPLACE FUNCTION nstack_app\.(\w+)\([^;]+?AS \$\$([\s\S]*?)\$\$;/g)].map(m=>({name:m[1],body:m[2].trim()}));
export async function verifyEditSessionEngine(sql:Db) {
 const [shape]=await sql`SELECT to_regclass('nstack_app.edit_sessions')::text AS sessions,
  to_regprocedure('nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean,jsonb)')::text AS writer,
  to_regprocedure('nstack_app.assert_edit_session(uuid,text,text,text,uuid,jsonb)')::text AS proof,
  to_regprocedure('nstack_app.edit_session_command(uuid,text,text,text,uuid,text,jsonb)')::text AS command`;
 if(!shape?.sessions||!shape.writer||!shape.proof||!shape.command)fail('edit_sessions_unavailable',503);
 const functions=await sql`SELECT p.proname,p.prosrc,pg_get_functiondef(p.oid) AS definition,p.prosecdef,r.rolname AS owner
  FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
  WHERE n.nspname='nstack_app' AND p.proname IN ('write_row','assert_edit_session','edit_session_command')`;
 if(bodies.length!==4||functions.length!==4||functions.some(f=>!f.prosecdef||f.owner!=='nstack_app_owner'||!bodies.some(b=>b.name===f.proname&&b.body===f.prosrc.trim())))fail('edit_sessions_unavailable',503);
 const [role]=await sql`SELECT current_user AS name,
  has_table_privilege('nstack_app_runtime','nstack_app.edit_sessions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS exposed,
  has_table_privilege('nstack_app_runtime','nstack_app.edit_session_receipts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS receipts,
  has_table_privilege('nstack_app_runtime','nstack_app.bindings','INSERT,UPDATE,DELETE,TRUNCATE') AS binding_writer`;
 if(role.exposed||role.receipts||role.binding_writer)fail('edit_sessions_unavailable',503);
}
