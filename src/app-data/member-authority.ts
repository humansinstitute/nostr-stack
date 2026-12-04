import { readFileSync } from 'node:fs';
import type { Db } from './connections';
import { verifyEditSessionEngine } from './edit-sessions';
import { fail } from './manifest';

const body=(file:string,tag:string)=>readFileSync(new URL(file,import.meta.url),'utf8').split('$'+tag+'$')[1];
const admission=body('./core-authority.sql','admission');
const manage=body('./manage-policy.sql','manage');
/** Compare installed enforcement bodies, enabled trigger and both trusted writer
 * signatures. Source support alone never establishes installed semantics. */
export async function inspectMemberAuthority(sql:Db) {
 const functions=await sql`SELECT n.nspname,p.proname,p.prosrc,p.prosecdef,p.proconfig,r.rolname AS owner,
  p.oid=to_regprocedure('nstack_app.assert_manage_mutation(uuid,text,text,text,uuid,boolean,jsonb)') AS current_manage FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
  WHERE (n.nspname='public' AND p.proname='nstack_app_core_resource_admission' AND p.pronargs=0)
   OR (n.nspname='nstack_app' AND p.proname IN ('assert_manage_mutation','write_row'))`;
 const [trigger]=await sql`SELECT t.tgenabled,t.tgtype FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
  JOIN pg_proc p ON p.oid=t.tgfoid WHERE n.nspname='public' AND c.relname='nstack_app_resources' AND t.tgname='core_resource_admission'
   AND p.proname='nstack_app_core_resource_admission' AND NOT t.tgisinternal`;
 const member=functions.some(f=>f.nspname==='public'&&f.proname==='nstack_app_core_resource_admission'&&f.prosrc===admission&&!f.prosecdef)&&trigger?.tgenabled==='A'&&trigger.tgtype===7;
 const helper=functions.some(f=>f.nspname==='nstack_app'&&f.proname==='assert_manage_mutation'&&f.current_manage&&f.prosrc===manage&&f.prosecdef&&f.owner==='nstack_app_owner'&&f.proconfig?.includes('search_path=pg_catalog, nstack_app'));
 let writer=false;
 try{await verifyEditSessionEngine(sql);writer=true;}catch(e:any){if(e?.code!=='edit_sessions_unavailable')throw e;}
 const manager=helper&&writer;
 return {member,manager};
}
export async function requireMemberCreationEngine(sql:Db) {
 if(!(await inspectMemberAuthority(sql)).member)fail('member_resource_creation_unavailable',503);
}
export async function requireManagePolicyEngine(sql:Db) {
 if(!(await inspectMemberAuthority(sql)).manager)fail('resource_manage_policy_unavailable',503);
}
