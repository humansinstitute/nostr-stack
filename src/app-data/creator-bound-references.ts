import type { Db } from './connections';
import { verifyEditSessionEngine } from './edit-sessions';
import { fail, type Table } from './manifest';

/** A declared creator relation is an actual database invariant, not a trusted
 * client annotation. Existing ordinary FK descriptors retain their semantics. */
export async function verifyCreatorBoundReferences(sql:Db,ctx:{workspace:string;app:string},binding:any,table:Table) {
 const declared=(table.foreign_keys??[]).filter(fk=>fk.same_creator);
 if(!declared.length)return;
 await verifyEditSessionEngine(sql);
 const parents=await sql`SELECT logical_table,schema_name,physical_table,state FROM nstack_app.bindings
  WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND logical_table=ANY(${declared.map(f=>f.table)}::text[])`;
 const constraints=await sql`SELECT c.convalidated,c.condeferrable,c.confdeltype,p.relname AS parent_table,n.nspname AS parent_schema,
  ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(num,pos) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.pos) AS columns,
  ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(num,pos) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.num ORDER BY k.pos) AS referenced_columns,
  (SELECT count(*)=4 AND bool_and(tgenabled IN ('O','A')) FROM pg_trigger WHERE tgconstraint=c.oid) AS enforced
  FROM pg_constraint c JOIN pg_class p ON p.oid=c.confrelid JOIN pg_namespace n ON n.oid=p.relnamespace
  WHERE c.conrelid=${binding.schema_name+'.'+binding.physical_table}::regclass AND c.contype='f'`;
 const scopes=[table.key_scope==='actor'?['created_by_actor_id']:['workspace_id','created_by_actor_id']];
 if(table.policy.mode==='container'&&table.key_scope!=='actor')scopes.push(['workspace_id','container_id']);
 for(const fk of declared){
  const parent=parents.find(p=>p.logical_table===fk.table&&p.state==='active');
  for(const scope of scopes)if(!parent||!constraints.some(c=>c.convalidated&&!c.condeferrable&&c.confdeltype==='r'&&c.enforced
   &&c.parent_schema===parent.schema_name&&c.parent_table===parent.physical_table
   &&JSON.stringify(c.columns)===JSON.stringify([...fk.columns,...scope])
   &&JSON.stringify(c.referenced_columns)===JSON.stringify([...fk.references,...scope])))fail('creator_bound_reference_unavailable',503);
 }
}
