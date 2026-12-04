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
import { transactCoreResources,inspectCoreResourceHierarchy,validateCoreResourceTransaction } from '../src/app-data/core-resource-transactions';
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';
import { enableInMemoryStorageForTest,resetInMemoryStorageForTest } from '../src/services/storage';

const fixture=process.env.CORE_FIXTURE_DATABASE_URL;
if(fixture&&(!['localhost','127.0.0.1'].includes(new URL(fixture).hostname)||!new URL(fixture).pathname.startsWith('/core_fixture')))throw Error('Only explicit disposable local core_fixture database allowed');
describe.skipIf(!fixture)('bounded generic edit session kernel',()=>{
 const name='core_fixture_edits_'+randomUUID().replaceAll('-','');
 const base=new URL(fixture??'postgres://localhost:1/core_fixture'),database=new URL(base);database.pathname='/'+name;
 const admin=postgres(base.toString(),{max:1,onnotice:()=>{}}),sql=postgres(database.toString(),{max:6,onnotice:()=>{}});
 const secret=(label:string)=>new Uint8Array(createHash('sha256').update('hierarchy-fixture:'+label).digest());
 const npub=(label:string)=>nip19.npubEncode(getPublicKey(secret(label)));
 const workspace=randomUUID(),rootA=randomUUID(),rootB=randomUUID(),child=randomUUID(),leaf=randomUUID(),flat=randomUUID();
 let server:ReturnType<typeof Bun.serve>;
 const actorIds:Record<string,string>={};
 const oldRuntime=process.env.NSTACK_APP_DATA_RUNTIME_URL,oldProvisioner=process.env.NSTACK_APP_DATA_PROVISIONER_URL,oldAdmin=config.adminNpub,oldService=config.service.npub;
 let app:Hono,initial:any,moveReceipt:any,objectId:string;
 const bytes=new TextEncoder().encode('History and object identity survive a generic parent relocation.');
 const hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
 const request=async(suffix:string,body?:any,actor='owner',method=body===undefined?'GET':'POST',label='inventory')=>{
  const target=`${server.url.origin}/api/v5/workspaces/${workspace}/apps/${npub(label)}/${suffix}`,raw=body===undefined?undefined:body instanceof Uint8Array?body:new TextEncoder().encode(JSON.stringify(body));
  const event=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),content:'',tags:[['u',target],['method',method],...(raw?[['payload',hash(raw)]]:[])]},secret(actor));
  const response=await fetch(target,{method,headers:{authorization:'Nostr '+Buffer.from(JSON.stringify(event)).toString('base64'),'content-type':body instanceof Uint8Array?'application/octet-stream':'application/json'},body:raw as BodyInit|undefined});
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
 const manifest=(label:string)=>({version:1,app_slug:label,verbs:{[label+'.read']:'resource.read',[label+'.write']:'resource.write'},tables:Object.fromEntries(['nodes','records'].map(table=>[table,{profile:'MR',edit_session_required:table==='records',revision_history:true,columns:{id:{type:'text',max_len:128},title:{type:'text',max_len:128}},indexes:[['title']],policy:{mode:'container',read:label+'.read',insert:label+'.write',update_own:label+'.write',update_any:label+'.write',delete_own:label+'.write',delete_any:label+'.write'}}]))});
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
  enableInMemoryStorageForTest();
  app=createApp({legacyDomainInstalled:false,agentCeiling:unclassifiedFixtureCeiling});
  server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:app.fetch});
  for(const label of ['inventory','notes','cad']){const m=manifest(label);expect((await request('installation',{manifest:m,manifest_sha256:digest(m),expected_version:0,expected_sha256:null},'owner','POST',label)).status).toBe(200);}
 },30000);
 afterAll(async()=>{server?.stop(true);resetInMemoryStorageForTest();await closeAppData();config.adminNpub=oldAdmin;config.service.npub=oldService;if(oldRuntime===undefined)delete process.env.NSTACK_APP_DATA_RUNTIME_URL;else process.env.NSTACK_APP_DATA_RUNTIME_URL=oldRuntime;if(oldProvisioner===undefined)delete process.env.NSTACK_APP_DATA_PROVISIONER_URL;else process.env.NSTACK_APP_DATA_PROVISIONER_URL=oldProvisioner;await closeDb();await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);await admin.end();});

 const leaseRoute=(key='head')=>'tables/records/rows/'+key+'/edit-sessions';
 const acquire=(actor='owner',mode='exclusive',extra:any={},key='head')=>request(leaseRoute(key)+'/acquire',{editor_session_id:actor+'-editor',mode,client_mutation_id:randomUUID(),...extra},actor);
 const proof=(s:any)=>({lease_id:s.id,lease_token:s.lease_token,editor_session_id:s.editor_session_id});
 const update=(s?:any,key='head',version='1')=>request('tables/records/rows/'+key,{client_mutation_id:randomUUID(),expected_row_version:version,data:{title:'Published'},...(s?{edit_session:proof(s)}:{})},'owner','PATCH');
 let resource= randomUUID();
 test('installed enforcement negotiates and independent CAD/design consumer uses the same kernel',async()=>{
  expect((await transaction([create(resource),row('records','head',resource,'Uploading')])).status).toBe(200);
  expect((await grant(resource,[forActor('member',true,true)])).status).toBe(200);
  const status=await request('capabilities');expect(status.body.ready).toBe(true);
  const cad=randomUUID();expect((await request('resources/transaction',{client_mutation_id:randomUUID(),expected_access_revision:(await request('resources/graph',undefined,'owner','GET','cad')).body.access_revision,ops:[create(cad),row('records','drawing',cad,'CAD design')]},'owner','POST','cad')).status).toBe(200);
  const session=await request('tables/records/rows/drawing/edit-sessions/acquire',{editor_session_id:'cad-editor',mode:'exclusive',client_mutation_id:randomUUID()},'owner','POST','cad');expect(session.status).toBe(200);
  expect((await request('tables/records/rows/drawing',{client_mutation_id:randomUUID(),expected_row_version:'1',data:{title:'Design revision'},edit_session:proof(session.body.session)},'owner','PATCH','cad')).status).toBe(200);
 });
 test('ordinary, batch, coordinator and restricted direct old writer cannot bypass fencing; rollback preserves history and version',async()=>{
  expect(await update()).toMatchObject({status:409,body:{code:'edit_session_invalid'}});
  const before=await request('tables/records/rows/head/history');
  const ops=[{kind:'insert',table:'nodes',key:'rolled-back',container_id:resource,expected_row_version:'0',data:{title:'Atomic'}},{kind:'update',table:'records',key:'head',expected_row_version:'1',data:{title:'Bypass'}}];
  expect((await request('batch',{client_mutation_id:randomUUID(),ops})).body.code).toBe('edit_session_invalid');
  expect((await request('tables/nodes/rows/rolled-back')).status).toBe(404);
  expect((await transaction(ops.map(o=>({...o,kind:'row_'+o.kind})))).body.code).toBe('edit_session_invalid');
  expect((await request('tables/records/rows/head/history')).body).toEqual(before.body);
  const runtime=postgres(process.env.NSTACK_APP_DATA_RUNTIME_URL!,{max:1});
  try {
   await expect(runtime`SELECT nstack_app.write_row(${workspace},${npub('inventory')},'records','head','{"row_version":"2","title":"Forged"}'::jsonb,1,${actorIds.owner},${resource},false)`).rejects.toThrow('edit_session_invalid');
   await expect(runtime`SELECT * FROM nstack_app.edit_sessions`).rejects.toThrow();
   await expect(runtime`UPDATE nstack_app.bindings SET edit_session_required=false`).rejects.toThrow();
   await expect(runtime.begin(async tx0=>{const tx=tx0 as unknown as typeof runtime;await tx`SELECT set_config('nstack_app.edit_session','fake',true)`;await tx`SELECT nstack_app.write_row(${workspace},${npub('inventory')},'records','head','{"row_version":"2"}'::jsonb,1,${actorIds.owner},${resource},false)`;})).rejects.toThrow('edit_session_invalid');
  }finally{await runtime.end();}
 });
 test('exclusive contention, exact lost-response retry, intent conflict, explicit takeover and stale proof',async()=>{
  const input={editor_session_id:'native-editor',mode:'exclusive',client_mutation_id:randomUUID()};
  const first=await request(leaseRoute()+'/acquire',input);expect(first.status).toBe(200);
  expect(await request(leaseRoute()+'/acquire',input)).toEqual(first);
  expect((await request(leaseRoute()+'/acquire',{...input,mode:'concurrent'})).body.code).toBe('mutation_id_reused');
  const inspect=await request(leaseRoute());expect(inspect.body.sessions).toHaveLength(1);expect(JSON.stringify(inspect.body)).not.toContain('lease_token');
  expect((await acquire('member')).body.code).toBe('edit_session_held');
  expect((await acquire('member','exclusive',{expected_lease_id:randomUUID()})).body.code).toBe('edit_session_invalid');
  const taken=await acquire('member','exclusive',{expected_lease_id:first.body.session.id});expect(taken.status).toBe(200);
  expect((await request(leaseRoute()+'/acquire',input)).body.code).toBe('edit_session_invalid');
  expect((await update(first.body.session)).body.code).toBe('edit_session_invalid');
  expect((await request(leaseRoute()+'/'+taken.body.session.id+'/renew',{lease_token:taken.body.session.lease_token,client_mutation_id:randomUUID()},'owner')).body.code).toBe('edit_session_invalid');
  const release={lease_token:taken.body.session.lease_token,client_mutation_id:randomUUID()};
  expect((await request(leaseRoute()+'/'+taken.body.session.id+'/release',release,'member')).status).toBe(200);
  expect((await request(leaseRoute()+'/'+taken.body.session.id+'/release',release,'member')).body.released).toBe(true);
  expect((await request('tables/records/rows/head',{client_mutation_id:randomUUID(),expected_row_version:'1',data:{title:'Stale'},edit_session:proof(taken.body.session)},'member','PATCH')).body.code).toBe('edit_session_invalid');
 });
 test('concurrent sessions coexist, reject ambiguous takeover and exclusive; renew/release enforce expiry using server clock',async()=>{
  const acquireInput={editor_session_id:'expiry-editor',mode:'concurrent',ttl_seconds:1,client_mutation_id:randomUUID()};
  const a=await request(leaseRoute()+'/acquire',acquireInput),b=await acquire('member','concurrent');expect(a.status).toBe(200);expect(b.status).toBe(200);
  expect((await request(leaseRoute())).body.sessions).toHaveLength(2);
  expect((await acquire('owner','exclusive',{expected_lease_id:a.body.session.id})).body.code).toBe('edit_session_invalid');
  expect((await acquire()).body.code).toBe('edit_session_held');
  const renewal={lease_token:a.body.session.lease_token,ttl_seconds:1,client_mutation_id:randomUUID()};
  const renewed=await request(leaseRoute()+'/'+a.body.session.id+'/renew',renewal);expect(renewed.status).toBe(200);
  expect(await request(leaseRoute()+'/'+a.body.session.id+'/renew',renewal)).toEqual(renewed);
  expect((await request(leaseRoute()+'/'+a.body.session.id+'/renew',{...renewal,ttl_seconds:2})).body.code).toBe('mutation_id_reused');
  await new Promise(r=>setTimeout(r,1100));
  expect((await request(leaseRoute()+'/acquire',acquireInput)).body.code).toBe('edit_session_invalid');
  expect((await request(leaseRoute()+'/'+a.body.session.id+'/renew',renewal)).body.code).toBe('edit_session_invalid');
  expect((await update(a.body.session)).body.code).toBe('edit_session_invalid');
  expect((await request(leaseRoute()+'/'+a.body.session.id+'/renew',{...renewal,client_mutation_id:randomUUID()})).body.code).toBe('edit_session_invalid');
  expect((await request(leaseRoute()+'/'+b.body.session.id+'/release',{lease_token:b.body.session.lease_token,client_mutation_id:randomUUID()},'member')).status).toBe(200);
 });
 test('transaction assertion is scoped, rechecks at actual update and rolls back stale CAS/history atomically',async()=>{
  const session=(await acquire()).body.session;
  const assertion={kind:'edit_session_assert',table:'records',key:'head',...proof(session)};
  const body={client_mutation_id:randomUUID(),expected_access_revision:(await snapshot()).body.access_revision,ops:[assertion,{kind:'row_insert',table:'nodes',key:'version-1',container_id:resource,expected_row_version:'0',data:{title:'Version'}},{kind:'row_update',table:'records',key:'head',expected_row_version:'1',data:{title:'Published'}}]};
  expect((await request('resources/transaction',body)).status).toBe(200);
  expect((await request('resources/transaction',body)).body.replayed).toBe(true);
  const before=await request('tables/records/rows/head/history');
  expect((await transaction([assertion,{kind:'row_insert',table:'nodes',key:'failed-version',container_id:resource,expected_row_version:'0',data:{title:'Version'}},{kind:'row_update',table:'records',key:'head',expected_row_version:'1',data:{title:'Stale'}}])).body.code).toBe('row_conflict');
  expect((await request('tables/nodes/rows/failed-version')).status).toBe(404);expect((await request('tables/records/rows/head/history')).body).toEqual(before.body);
  expect((await update(session,'head','2')).status).toBe(200);
  const renewedInput={lease_token:session.lease_token,client_mutation_id:randomUUID()};
  expect((await request(leaseRoute()+'/'+session.id+'/renew',renewedInput)).status).toBe(200);
  expect((await request(leaseRoute()+'/'+session.id+'/release',{lease_token:session.lease_token,client_mutation_id:randomUUID()})).status).toBe(200);
  expect((await request(leaseRoute()+'/'+session.id+'/renew',renewedInput)).body.code).toBe('edit_session_invalid');
  expect((await request('resources/transaction',body)).body.replayed).toBe(true);
 });
 test('batch proofs bind exact rows and fence tombstones; TTL and session bounds are strict',async()=>{
  expect((await transaction([row('records','batch-head',resource,'Uploading')])).status).toBe(200);
  const acquired=await acquire('owner','exclusive',{},'batch-head');expect(acquired.status).toBe(200);
  const session=acquired.body.session;
  for(const ttl_seconds of [0,301,1.5,'120'])expect((await acquire('owner','exclusive',{ttl_seconds},'batch-head')).status).toBe(400);
  expect((await acquire('owner','exclusive',{editor_session_id:'x'.repeat(129)},'batch-head')).status).toBe(400);
  expect((await update(session,'head','3')).body.code).toBe('edit_session_invalid');
  const body={client_mutation_id:randomUUID(),ops:[{kind:'insert',table:'nodes',key:'batch-history',expected_row_version:'0',container_id:resource,data:{title:'Version'}},{kind:'update',table:'records',key:'batch-head',expected_row_version:'1',data:{title:'Batch published'},edit_session:proof(session)}]};
  expect((await request('batch',body)).status).toBe(200);
  const remove={client_mutation_id:randomUUID(),expected_row_version:'2'};
  expect((await request('tables/records/rows/batch-head',remove,'owner','DELETE')).body.code).toBe('edit_session_invalid');
  expect((await request('tables/records/rows/batch-head',{...remove,edit_session:proof(session)},'owner','DELETE')).status).toBe(200);
  expect((await request('tables/records/rows/batch-head/history')).body.revisions).toHaveLength(3);
 });
 test('signed coordinator also runs through a non-superuser platform connection',async()=>{
  await sql.unsafe(`DROP ROLE IF EXISTS kernel_coordinator;CREATE ROLE kernel_coordinator LOGIN PASSWORD 'fixture_coordinator' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
   GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO kernel_coordinator;
   GRANT UPDATE ON nstack_app.registrations TO kernel_coordinator;
   GRANT USAGE ON SCHEMA nstack_app TO kernel_coordinator;
   GRANT SELECT ON nstack_app.bindings,nstack_app.manifests,nstack_app.registrations,nstack_app.row_revisions TO kernel_coordinator;
   GRANT EXECUTE ON FUNCTION nstack_app.serialize(uuid,text,text,jsonb),nstack_app.assert_edit_session(uuid,text,text,text,uuid,jsonb),nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean,jsonb) TO kernel_coordinator`);
  const schemas=await sql`SELECT schema_name FROM nstack_app.registrations`;
  for(const s of schemas)await sql.unsafe(`GRANT USAGE ON SCHEMA "${s.schema_name}" TO kernel_coordinator;GRANT SELECT ON ALL TABLES IN SCHEMA "${s.schema_name}" TO kernel_coordinator`);
  const url=new URL(database);url.username='kernel_coordinator';url.password='fixture_coordinator';
  const platform=postgres(url.toString(),{max:2,onnotice:()=>{}});
  try{
   const [identity]=await platform`SELECT rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=current_user`;expect(Object.values(identity).every(v=>v===false)).toBe(true);
   const session=(await acquire()).body.session;
   const graph=await snapshot();setDb(platform);
   const body={client_mutation_id:randomUUID(),expected_access_revision:graph.body.access_revision,ops:[{kind:'edit_session_assert',table:'records',key:'head',...proof(session)},{kind:'row_update',table:'records',key:'head',expected_row_version:'3',data:{title:'Restricted coordinator'}}]};
   expect((await request('resources/transaction',body)).status).toBe(200);
   setDb(sql);await request(leaseRoute()+'/'+session.id+'/release',{lease_token:session.lease_token,client_mutation_id:randomUUID()});
  }finally{setDb(sql);await platform.end();}
 });
 test('approved flag tightening cannot be removed, actor-keyed requirement is rejected, altered engine fails closed',async()=>{
  const first:any=manifest('upgrade');delete first.tables.records.edit_session_required;
  expect((await request('installation',{manifest:first,manifest_sha256:digest(first),expected_version:0,expected_sha256:null},'owner','POST','upgrade')).status).toBe(200);
  const next=structuredClone(first);next.version=2;next.tables.records.edit_session_required=true;
  const preview=await request('installation/preview',{manifest:next},'owner','POST','upgrade');expect(preview.body.changes.find((t:any)=>t.table==='records').edit_session_required).toEqual({before:false,after:true});
  expect((await request('installation',{manifest:next,manifest_sha256:digest(next),expected_version:1,expected_sha256:digest(first)},'owner','POST','upgrade')).status).toBe(200);
  const weaken=structuredClone(next);weaken.version=3;delete weaken.tables.records.edit_session_required;
  expect((await request('installation/preview',{manifest:weaken},'owner','POST','upgrade')).body.code).toBe('non_additive');
  const actorKey=structuredClone(first);actorKey.tables.records.edit_session_required=true;actorKey.tables.records.key_scope='actor';
  expect((await request('installation/preview',{manifest:actorKey},'owner','POST','upgrade')).body.code).toBe('bad_edit_session_requirement');
  const [definition]=await sql`SELECT pg_get_functiondef('nstack_app.assert_edit_session(uuid,text,text,text,uuid,jsonb)'::regprocedure) AS source`;
  await sql.unsafe(`CREATE OR REPLACE FUNCTION nstack_app.assert_edit_session(w uuid,a text,t text,k text,actor uuid,proof jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$ BEGIN RETURN; END $$`);
  try{expect((await acquire()).body.code).toBe('edit_sessions_unavailable');}finally{await sql.unsafe(definition.source);}
 });
 test('two racing exclusive editors admit exactly one; release waits behind admitted writer; expiry is checked again at actual write',async()=>{
  await transaction([row('records','race',resource,'Race')]);
  const raced=await Promise.all([acquire('owner','exclusive',{},'race'),acquire('member','exclusive',{},'race')]);
  expect(raced.map(r=>r.status).sort()).toEqual([200,409]);
  const winner=raced.find(r=>r.status===200)!.body.session;
  const who=winner.holder_actor_npub===npub('owner')?'owner':'member';
  const runtime=postgres(process.env.NSTACK_APP_DATA_RUNTIME_URL!,{max:1});
  let unblock!:()=>void,admitted!:()=>void;
  const wait=new Promise<void>(r=>{unblock=r;}),ready=new Promise<void>(r=>{admitted=r;});
  const held=runtime.begin(async tx0=>{const tx=tx0 as unknown as typeof runtime;
   await tx`SELECT nstack_app.assert_edit_session(${workspace},${npub('inventory')},'records','race',${actorIds[who]},${tx.json(proof(winner))})`;
   admitted();await wait;
   await tx`SELECT nstack_app.write_row(${workspace},${npub('inventory')},'records','race','{"title":"Admitted","row_version":"2"}'::jsonb,1,${actorIds[who]},${resource},false,${tx.json(proof(winner))})`;
  });
  await ready;
  let released=false;
  const release=request(leaseRoute('race')+'/'+winner.id+'/release',{lease_token:winner.lease_token,client_mutation_id:randomUUID()},who).then(r=>{released=true;return r;});
  try{
   let waiting=false;
   for(let i=0;i<100;i++){const [locks]=await sql`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted) AS waiting`;if(locks.waiting){waiting=true;break;}await new Promise(r=>setTimeout(r,10));}
   expect(waiting).toBe(true);expect(released).toBe(false);
  }finally{unblock();}
  await held;expect((await release).status).toBe(200);
  expect((await request('tables/records/rows/race')).body.row.title).toBe('Admitted');
  const expiring=(await acquire('owner','exclusive',{ttl_seconds:1},'race')).body.session;
  await expect(runtime.begin(async tx0=>{const tx=tx0 as unknown as typeof runtime;
   await tx`SELECT nstack_app.assert_edit_session(${workspace},${npub('inventory')},'records','race',${actorIds.owner},${tx.json(proof(expiring))})`;
   await new Promise(r=>setTimeout(r,1100));
   await tx`SELECT nstack_app.write_row(${workspace},${npub('inventory')},'records','race','{"title":"Expired","row_version":"3"}'::jsonb,2,${actorIds.owner},${resource},false,${tx.json(proof(expiring))})`;
  })).rejects.toThrow('edit_session_invalid');
  expect((await request('tables/records/rows/race')).body.row.row_version).toBe('2');
  await runtime.end();
 });
 test('current ACL and namespace denial applies to inspect, retries and proofs after direct group/member revocation',async()=>{
  const group=randomUUID();await sql`INSERT INTO flightdeck_pg_groups(id,workspace_id,name,kind) VALUES(${group},${workspace},'Editors','custom')`;
  await sql`INSERT INTO flightdeck_pg_group_memberships(workspace_id,group_id,actor_id) VALUES(${workspace},${group},${actorIds.member})`;
  expect((await grant(resource,[{principal_type:'group',principal_id:group,read:true,write:true,manage:false}])).status).toBe(200);
  const input={editor_session_id:'group-editor',mode:'exclusive',client_mutation_id:randomUUID()};
  const session=(await request(leaseRoute()+'/acquire',input,'member')).body.session;
  expect((await request(leaseRoute(),undefined,'recipient')).status).toBe(404);
  expect((await request(leaseRoute(),undefined,'member','GET','notes')).status).toBe(404);
  await sql`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id=${workspace} AND group_id=${group} AND actor_id=${actorIds.member}`;
  expect((await request(leaseRoute()+'/acquire',input,'member')).status).toBe(404);
  expect((await request(leaseRoute()+'/'+session.id+'/renew',{lease_token:session.lease_token,client_mutation_id:randomUUID()},'member')).status).toBe(404);
  expect((await request('tables/records/rows/head',{client_mutation_id:randomUUID(),expected_row_version:'4',data:{title:'Revoked'},edit_session:proof(session)},'member','PATCH')).status).toBe(404);
  await grant(resource,[forActor('member',true,true)]);
  await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspace} AND actor_id=${actorIds.member}`;
  expect((await request(leaseRoute(),undefined,'member')).status).toBe(404);
 });
});
