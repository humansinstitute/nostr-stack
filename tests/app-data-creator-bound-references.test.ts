import { afterAll,beforeAll,describe,expect,test } from 'bun:test';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { createHash,randomUUID } from 'node:crypto';
import { finalizeEvent,getPublicKey,nip19 } from 'nostr-tools';
import { Hono } from 'hono';
import { config } from '../src/config';
import { closeDb,setDb } from '../src/db';
import { closeAppData } from '../src/app-data/connections';
import { digest } from '../src/app-data/manifest';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { createCoreWorkspace } from '../src/services/core-workspaces';
import { createApp } from '../src/server';
import { validateManifest, additive } from '../src/app-data/manifest';
import { connection, type Db } from '../src/app-data/connections';
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';

const fixture=process.env.CORE_FIXTURE_DATABASE_URL;
if(fixture&&(!['localhost','127.0.0.1'].includes(new URL(fixture).hostname)||!new URL(fixture).pathname.startsWith('/core_fixture')))throw Error('Only explicit disposable local core_fixture database allowed');
describe.skipIf(!fixture)('generic creator-bound references',()=>{
 const name='core_fixture_creator_refs_'+randomUUID().replaceAll('-','');
 const base=new URL(fixture??'postgres://localhost:1/core_fixture'),database=new URL(base);database.pathname='/'+name;
 const admin=postgres(base.toString(),{max:1,onnotice:()=>{}}),sql=postgres(database.toString(),{max:6,onnotice:()=>{}});
 const secret=(label:string)=>new Uint8Array(createHash('sha256').update('hierarchy-fixture:'+label).digest());
 const npub=(label:string)=>nip19.npubEncode(getPublicKey(secret(label)));
 const workspace=randomUUID();
 const actorIds:Record<string,string>={};
 const oldRuntime=process.env.NSTACK_APP_DATA_RUNTIME_URL,oldProvisioner=process.env.NSTACK_APP_DATA_PROVISIONER_URL,oldAdmin=config.adminNpub,oldService=config.service.npub;
 let app:Hono;
 const hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
 const request=async(suffix:string,body?:any,actor='owner',method=body===undefined?'GET':'POST',label='provenance')=>{
  const target=`http://localhost/api/v5/workspaces/${workspace}/apps/${npub(label)}/${suffix}`,raw=body===undefined?undefined:body instanceof Uint8Array?body:new TextEncoder().encode(JSON.stringify(body));
  const event=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),content:'',tags:[['u',target],['method',method],...(raw?[['payload',hash(raw)]]:[])]},secret(actor));
  const response=await app.request(target,{method,headers:{authorization:'Nostr '+Buffer.from(JSON.stringify(event)).toString('base64'),'content-type':body instanceof Uint8Array?'application/octet-stream':'application/json'},body:raw as BodyInit});
  const binary=response.status===200&&response.headers.get('content-type')==='text/plain';
  return {status:response.status,body:binary?new Uint8Array(await response.arrayBuffer()):await response.json() as any};
 };
 const snapshot=(actor='owner')=>request('resources/graph',undefined,actor);
 const transaction=async(ops:any[],actor='owner',expected?:string)=>{
  const graph=expected===undefined?await snapshot():undefined;
  return request('resources/transaction',{client_mutation_id:randomUUID(),expected_access_revision:expected??graph!.body.access_revision,ops},actor);
 };
 const create=(id:string,parent:string|null=null,inherit:string[]=[])=>({kind:'resource_create',resource_id:id,parent_resource_id:parent,inherit_permissions:inherit});
 const row=(table:string,key:string,container:string,title:string)=>({kind:'row_insert',table,key,container_id:container,expected_row_version:'0',data:{title}});
 const grant=async(id:string,entries:any[])=>{
  const current=await request('resources/'+id);
  return request('resources/'+id+'/grants',{expected_revision:current.body.resource.revision,grants:entries});
 };
 const forActor=(name:string,read=true,write=false,manage=false)=>({principal_type:'actor',principal_id:actorIds[name],read,write,manage});
 const manifest=(label:string)=>{
  const policy={mode:'container',read:label+'.read',insert:label+'.write',update_own:label+'.write',update_any:label+'.write',delete_own:label+'.write',delete_any:label+'.write'};
  const parent={profile:'MR',revision_history:true,columns:{id:{type:'text',max_len:128},title:{type:'text',max_len:128}},indexes:[['title']],policy};
  const child=(profile='MR',same_creator=true)=>({...structuredClone(parent),profile,revision_history:profile==='MR',columns:{...parent.columns,parent_id:{type:'text',max_len:128,immutable:true}},foreign_keys:[{columns:['parent_id'],table:'records',references:['id'],on_delete:'restrict',...(same_creator?{same_creator:true}:{})}]});
  const personal={...structuredClone(parent),key_scope:'actor',policy:{mode:'owner_only'}};
  return {version:1,app_slug:label,verbs:{[label+'.read']:'resource.read',[label+'.write']:'resource.write'},tables:{records:parent,children:child(),history:child('IH'),collaborative:child('MR',false),personal,personal_children:{...child(),key_scope:'actor',policy:{mode:'owner_only'},foreign_keys:[{columns:['parent_id'],table:'personal',references:['id'],on_delete:'restrict',same_creator:true}]}}};
 };

 beforeAll(async()=>{
  await admin.unsafe(`CREATE DATABASE "${name}"`);await ensureRuntimeSchema(sql);
  await sql.unsafe(readFileSync(new URL('../src/app-data/core-resource-transactions.sql',import.meta.url),'utf8'));setDb(sql);
  config.adminNpub=npub('owner');config.service.npub=npub('service');
  await createCoreWorkspace(npub('owner'),npub('service'),{workspace_id:workspace,name:'Hierarchy fixture'},sql);
  for(const label of ['owner','member','recipient','manager']){
   const [a]=await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${npub(label)},'human') ON CONFLICT(npub) DO UPDATE SET npub=EXCLUDED.npub RETURNING id`;actorIds[label]=a.id;
   await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace},${a.id},${label==='owner'?'owner':'member'}) ON CONFLICT DO NOTHING`;
  }
  const install=Bun.spawnSync(['bun','scripts/app-data-install.ts'],{env:{...process.env,NSTACK_APP_DATA_INSTALL_URL:database.toString()},stdout:'pipe',stderr:'pipe'});expect(install.exitCode,install.stderr.toString()).toBe(0);
  await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD 'app_data_fixture_owner';ALTER ROLE nstack_app_runtime LOGIN PASSWORD 'app_data_fixture_runtime'`);
  const provisioner=new URL(database);provisioner.username='nstack_app_owner';provisioner.password='app_data_fixture_owner';
  const runtime=new URL(database);runtime.username='nstack_app_runtime';runtime.password='app_data_fixture_runtime';process.env.NSTACK_APP_DATA_PROVISIONER_URL=provisioner.toString();process.env.NSTACK_APP_DATA_RUNTIME_URL=runtime.toString();
  app=createApp({legacyDomainInstalled:false,agentCeiling:unclassifiedFixtureCeiling});
  for(const label of ['provenance','inventory']){const m=manifest(label);const result=await request('installation',{manifest:m,manifest_sha256:digest(m),expected_version:0,expected_sha256:null},'owner','POST',label);expect(result.status,JSON.stringify(result.body)).toBe(200);}
 },30000);
 afterAll(async()=>{await closeAppData();config.adminNpub=oldAdmin;config.service.npub=oldService;if(oldRuntime===undefined)delete process.env.NSTACK_APP_DATA_RUNTIME_URL;else process.env.NSTACK_APP_DATA_RUNTIME_URL=oldRuntime;if(oldProvisioner===undefined)delete process.env.NSTACK_APP_DATA_PROVISIONER_URL;else process.env.NSTACK_APP_DATA_PROVISIONER_URL=oldProvisioner;await closeDb();await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);await admin.end();});
 const resource=randomUUID(),otherResource=randomUUID();
 const put=(table:string,key:string,actor:string,parent_id?:string,container:string=resource,label='provenance')=>request('tables/'+table+'/rows/'+key,{client_mutation_id:randomUUID(),expected_row_version:'0',...(container?{container_id:container}:{}),data:{title:'Creator-bound value',...(parent_id?{parent_id}:{})}},actor,'POST',label);
 test('creator flag is closed, boolean and requires an immutable declared reference',()=>{
  const m=manifest('provenance');expect(()=>validateManifest(m)).not.toThrow();
  for(const value of ['yes',1,null]){const bad=structuredClone(m) as any;bad.tables.children.foreign_keys[0].same_creator=value;expect(()=>validateManifest(bad)).toThrow();}
  const mutable=structuredClone(m) as any;mutable.tables.children.columns.parent_id.immutable=false;expect(()=>validateManifest(mutable)).toThrow();
 });
 test('signed insert/receipt and IH references admit original creator and deny foreign writer or manager; ordinary collaborative FK unchanged',async()=>{
  for(const id of [resource,otherResource])expect((await request('resources/'+id,{expected_revision:'0'},'owner','PUT')).status).toBe(200);
  expect((await request('resources/'+resource+'/grants',{expected_revision:'1',grants:[forActor('member',true,true,false),forActor('manager',true,true,true)]})).status).toBe(200);
  expect((await put('records','source-a','owner')).status).toBe(200);
  expect((await put('records','source-b','member')).status).toBe(200);
  expect((await put('children','foreign','member','source-a')).status).toBe(404);
  expect((await put('children','manager-foreign','manager','source-a')).status).toBe(404);
  const intent={client_mutation_id:randomUUID(),expected_row_version:'0',container_id:resource,data:{title:'Author child',parent_id:'source-a'}};
  expect((await request('tables/children/rows/own-a',intent)).status).toBe(200);
  expect((await request('tables/children/rows/own-a',intent)).body.replayed).toBe(true);
  expect((await put('children','own-b','member','source-b')).status).toBe(200);
  expect((await put('history','own-history','owner','source-a')).status).toBe(200);
  expect((await put('history','foreign-history','member','source-a')).status).toBe(404);
  expect((await put('collaborative','other-author-comment','member','source-a')).status).toBe(200);
  expect((await put('children','missing-parent','member','absent')).status).toBe(422);
  expect((await put('children','wrong-container','owner','source-a',otherResource)).status).toBe(422);
  expect((await put('children','wrong-app','owner','source-a',resource,'inventory')).status).toBe(404);
  expect((await request('resources/'+resource,{expected_revision:'0'},'owner','PUT','inventory')).status).toBe(200);
  expect((await put('children','allowed-resource-foreign-parent','owner','source-a',resource,'inventory')).status).toBe(422);
 });
 test('same-batch current parent resolves under ACL and failed later creator constraint rolls back all rows/history/receipt',async()=>{
  const ops=[{kind:'row_insert',table:'records',key:'atomic-parent',expected_row_version:'0',container_id:resource,data:{title:'Parent'}},
   {kind:'row_insert',table:'children',key:'atomic-child',expected_row_version:'0',container_id:resource,data:{title:'Child',parent_id:'atomic-parent'}}];
  const expected=(await request('resources/graph',undefined,'member')).body.access_revision;
  const intent={client_mutation_id:randomUUID(),expected_access_revision:expected,ops};
  expect((await request('resources/transaction',intent,'member')).status).toBe(200);
  expect((await request('resources/transaction',intent,'member')).body.replayed).toBe(true);
  const bad={client_mutation_id:randomUUID(),expected_access_revision:expected,ops:[{...ops[0],key:'rolled-back-parent'},{...ops[1],key:'rolled-back-child',data:{title:'Foreign',parent_id:'source-a'}}]};
  expect((await request('resources/transaction',bad,'member')).status).toBe(404);
  expect((await request('tables/records/rows/rolled-back-parent',undefined,'member')).status).toBe(404);
  expect(await sql`SELECT * FROM nstack_app.row_revisions WHERE workspace_id=${workspace} AND row->>'id'='rolled-back-parent'`).toHaveLength(0);
  expect(await sql`SELECT * FROM nstack_app_resource_transactions WHERE client_mutation_id=${bad.client_mutation_id}`).toHaveLength(0);
 });
 test('actual restricted SQL old/new writers enforce FK and bind creator to actor even if payload spoofs parent author',async()=>{
  const direct=(key:string,actor:string,parent:string,creator=actor,container=resource,proof=false)=>connection().begin(async tx=>{
   const db=tx as unknown as Db,d={id:key,workspace_id:workspace,container_id:container,created_by_actor_id:actorIds[creator],updated_by_actor_id:actorIds[actor],created_at:new Date().toISOString(),updated_at:new Date().toISOString(),row_version:'1',title:'SQL child',parent_id:parent};
   return proof?db`SELECT nstack_app.write_row(${workspace}::uuid,${npub('provenance')},'children',${key},${db.json(d)}::jsonb,0::bigint,${actorIds[actor]}::uuid,${container}::uuid,false,NULL::jsonb)`:
    db`SELECT nstack_app.write_row(${workspace}::uuid,${npub('provenance')},'children',${key},${db.json(d)}::jsonb,0::bigint,${actorIds[actor]}::uuid,${container}::uuid,false)`;
  });
  await expect(direct('sql-foreign','member','source-a')).rejects.toMatchObject({code:'23503'});
  await expect(direct('sql-spoof','member','source-a','owner')).rejects.toMatchObject({message:'app_data_creator_mismatch'});
  await expect(direct('sql-spoof-new','member','source-a','owner',resource,true)).rejects.toMatchObject({message:'app_data_creator_mismatch'});
  await expect(direct('sql-container','owner','source-a','owner',otherResource)).rejects.toMatchObject({code:'23503'});
  await direct('sql-owned','member','source-b');await direct('sql-owned-new','member','source-b','member',resource,true);
 });
 test('actor-key references remain creator-scoped and independently keyed for equal IDs',async()=>{
  expect((await put('personal','personal-parent','owner',undefined,'')).status).toBe(200);
  expect((await put('personal','personal-parent','member',undefined,'')).status).toBe(200);
  expect((await put('personal_children','same-child','owner','personal-parent','')).status).toBe(200);
  expect((await put('personal_children','same-child','member','personal-parent','')).status).toBe(200);
  expect((await request('capabilities',undefined,'member')).body.ready).toBe(true);
 });
 test('capability verifies actual creator FK and enabled constraint triggers, failing closed on installed drift',async()=>{
  const status=await request('capabilities',undefined,'member');expect(status.status).toBe(200);expect(status.body.features).toContain('creator_bound_references_v1');
  const [binding]=await sql`SELECT schema_name,physical_table FROM nstack_app.bindings WHERE workspace_id=${workspace} AND app_npub=${npub('provenance')} AND logical_table='children'`;
  const q=binding.schema_name+'.'+binding.physical_table;
  const [fk]=await sql`SELECT c.oid,c.conname,pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c WHERE conrelid=${q}::regclass AND contype='f' AND (SELECT attnum FROM pg_attribute WHERE attrelid=${q}::regclass AND attname='created_by_actor_id')=ANY(c.conkey)`;
  await sql.unsafe('ALTER TABLE '+q+' DROP CONSTRAINT "'+fk.conname+'"');
  try{expect((await request('tables/children/rows/own-a',undefined)).status).toBe(503);expect((await request('capabilities',undefined)).body.ready).toBe(false);}
  finally{await sql.unsafe('ALTER TABLE '+q+' ADD CONSTRAINT "'+fk.conname+'" '+fk.definition);}
  const [trigger]=await sql`SELECT tgname FROM pg_trigger WHERE tgrelid=${q}::regclass AND tgconstraint=(SELECT oid FROM pg_constraint WHERE conrelid=${q}::regclass AND conname=${fk.conname}) LIMIT 1`;
  await sql.unsafe('ALTER TABLE '+q+' DISABLE TRIGGER "'+trigger.tgname+'"');
  try{expect((await request('tables/children/rows/own-a',undefined)).status).toBe(503);}finally{await sql.unsafe('ALTER TABLE '+q+' ENABLE TRIGGER "'+trigger.tgname+'"');}
  expect((await request('capabilities',undefined)).body.ready).toBe(true);
  const [base]=await sql`SELECT c.conname,pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c WHERE conrelid=${q}::regclass AND contype='f' AND (SELECT attnum FROM pg_attribute WHERE attrelid=${q}::regclass AND attname='container_id')=ANY(c.conkey)`;
  await sql.unsafe('ALTER TABLE '+q+' DROP CONSTRAINT "'+base.conname+'"');
  try{expect((await request('tables/children/rows/own-a',undefined)).status).toBe(503);}finally{await sql.unsafe('ALTER TABLE '+q+' ADD CONSTRAINT "'+base.conname+'" '+base.definition);}
 });
 test('existing approved creator flags cannot be changed; ordinary additive version and second independent namespace remain usable',async()=>{
  const old=manifest('provenance'),next=structuredClone(old) as any;next.version=2;next.tables.children.columns.extra={type:'text',max_len:32,nullable:true};
  expect((await request('installation',{manifest:next,manifest_sha256:digest(next),expected_version:1,expected_sha256:digest(old)})).status).toBe(200);
  const bad=structuredClone(next);bad.version=3;bad.tables.children.foreign_keys[0].same_creator=false;
  expect((await request('installation',{manifest:bad,manifest_sha256:digest(bad),expected_version:2,expected_sha256:digest(next)})).status).toBe(409);
  const id=randomUUID();expect((await request('resources/'+id,{expected_revision:'0'},'member','PUT','inventory')).status).toBe(200);
  expect((await put('records','draft','member',undefined,id,'inventory')).status).toBe(200);
  expect((await put('children','draft-line','member','draft',id,'inventory')).status).toBe(200);
 });
});
