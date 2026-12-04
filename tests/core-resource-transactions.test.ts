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
import { inspectCoreResourceHierarchy,validateCoreResourceTransaction } from '../src/app-data/core-resource-transactions';
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';
import { enableInMemoryStorageForTest,resetInMemoryStorageForTest } from '../src/services/storage';

const fixture=process.env.CORE_FIXTURE_DATABASE_URL;
if(fixture&&(!['localhost','127.0.0.1'].includes(new URL(fixture).hostname)||!new URL(fixture).pathname.startsWith('/core_fixture')))throw Error('Only explicit disposable local core_fixture database allowed');
test('resource transaction grammar requires explicit bounded hierarchy and one first move',()=>{
 const base={client_mutation_id:randomUUID(),expected_access_revision:'0',ops:[{kind:'resource_create',resource_id:randomUUID(),parent_resource_id:null,inherit_permissions:[]}]};
 expect(validateCoreResourceTransaction(base)).toEqual(base);
 for(const bad of [{...base,sql:'SELECT 1'},{...base,expected_access_revision:0},{...base,ops:[]},{...base,ops:Array(101).fill(base.ops[0])},{...base,ops:[{...base.ops[0],inherit_permissions:['read']}]},{...base,ops:[{...base.ops[0],owner_actor_id:randomUUID()}]}])expect(()=>validateCoreResourceTransaction(bad)).toThrow();
});
describe.skipIf(!fixture)('generic hierarchy and atomic resource/row transactions',()=>{
 const name='core_fixture_hierarchy_'+randomUUID().replaceAll('-','');
 const base=new URL(fixture??'postgres://localhost:1/core_fixture'),database=new URL(base);database.pathname='/'+name;
 const admin=postgres(base.toString(),{max:1,onnotice:()=>{}}),sql=postgres(database.toString(),{max:6,onnotice:()=>{}});
 const secret=(label:string)=>new Uint8Array(createHash('sha256').update('hierarchy-fixture:'+label).digest());
 const npub=(label:string)=>nip19.npubEncode(getPublicKey(secret(label)));
 const workspace=randomUUID(),rootA=randomUUID(),rootB=randomUUID(),child=randomUUID(),leaf=randomUUID(),flat=randomUUID();
 const actorIds:Record<string,string>={};
 const oldRuntime=process.env.NSTACK_APP_DATA_RUNTIME_URL,oldProvisioner=process.env.NSTACK_APP_DATA_PROVISIONER_URL,oldAdmin=config.adminNpub,oldService=config.service.npub;
 let app:Hono,initial:any,moveReceipt:any,objectId:string;
 const bytes=new TextEncoder().encode('History and object identity survive a generic parent relocation.');
 const hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
 const request=async(suffix:string,body?:any,actor='owner',method=body===undefined?'GET':'POST',label='inventory')=>{
  const target=`http://localhost/api/v5/workspaces/${workspace}/apps/${npub(label)}/${suffix}`,raw=body===undefined?undefined:body instanceof Uint8Array?body:new TextEncoder().encode(JSON.stringify(body));
  const event=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),content:'',tags:[['u',target],['method',method],...(raw?[['payload',hash(raw)]]:[])]},secret(actor));
  const response=await app.request(target,{method,headers:{authorization:'Nostr '+Buffer.from(JSON.stringify(event)).toString('base64'),'content-type':body instanceof Uint8Array?'application/octet-stream':'application/json'},body:raw});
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
 const manifest=(label:string)=>({version:1,app_slug:label,verbs:{[label+'.read']:'resource.read',[label+'.write']:'resource.write'},tables:Object.fromEntries(['nodes','records'].map(table=>[table,{profile:'MR',revision_history:true,columns:{id:{type:'text',max_len:128},title:{type:'text',max_len:128}},indexes:[['title']],policy:{mode:'container',read:label+'.read',insert:label+'.write',update_own:label+'.write',update_any:label+'.write',delete_own:label+'.write',delete_any:label+'.write'}}]))});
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
  for(const label of ['inventory','notes']){const m=manifest(label);expect((await request('installation',{manifest:m,manifest_sha256:digest(m),expected_version:0,expected_sha256:null},'owner','POST',label)).status).toBe(200);}
 },30000);
 afterAll(async()=>{resetInMemoryStorageForTest();await closeAppData();config.adminNpub=oldAdmin;config.service.npub=oldService;if(oldRuntime===undefined)delete process.env.NSTACK_APP_DATA_RUNTIME_URL;else process.env.NSTACK_APP_DATA_RUNTIME_URL=oldRuntime;if(oldProvisioner===undefined)delete process.env.NSTACK_APP_DATA_PROVISIONER_URL;else process.env.NSTACK_APP_DATA_PROVISIONER_URL=oldProvisioner;await closeDb();await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);await admin.end();});
 test('resource hierarchy and app metadata/content initialize in one exact receipt',async()=>{
  const before=await snapshot();
  initial={client_mutation_id:randomUUID(),expected_access_revision:before.body.access_revision,ops:[create(rootA),row('nodes',rootA,rootA,'Root A'),create(rootB),row('nodes',rootB,rootB,'Root B'),create(child,rootA,['read','write']),row('nodes',child,child,'Channel'),create(leaf,child,['read']),row('nodes',leaf,leaf,'Leaf'),row('records','stable',child,'Canonical content'),row('records','leaf-content',leaf,'Leaf content')]};
  const committed=await request('resources/transaction',initial);expect(committed.status,JSON.stringify(committed.body)).toBe(200);
  expect(committed.body.results).toHaveLength(10);expect((await snapshot()).body.resources).toHaveLength(4);
  expect(await request('resources/transaction',initial)).toMatchObject({status:200,body:{replayed:true}});
  expect((await request('resources/transaction',{...initial,ops:initial.ops.slice(0,1)})).body.code).toBe('resource_mutation_reused');
  const [publicWriter]=await sql`SELECT has_table_privilege('nstack_app_runtime','nstack_app_resources','INSERT,UPDATE,DELETE') AS runtime,has_table_privilege('nstack_app_owner','nstack_app_resources','INSERT,UPDATE,DELETE') AS provisioner`;
  expect(publicWriter).toEqual({runtime:false,provisioner:false});
 });
 test('container list filters use the compiler-owned index and retain current resource visibility',async()=>{
  const query=(container:string,op='eq')=>({where:[{column:'container_id',op,value:container}],order:[{column:'id',direction:'asc'}],limit:20});
  const listed=await request('tables/records/query',query(child));
  expect(listed.status,JSON.stringify(listed.body)).toBe(200);
  expect(listed.body.rows.map((r:any)=>r.id)).toEqual(['stable']);
  const denied=await request('tables/records/query',query(child),'member');
  expect(denied.status).toBe(200);expect(denied.body.rows).toEqual([]);
  expect((await request('tables/records/query',query(child,'neq'))).body.code).toBe('bad_filter');
 });
 test('a failed row CAS rolls back resource creation, content, history and receipt',async()=>{
  const id=randomUUID(),before=await snapshot();
  const failed=await transaction([create(id),row('nodes',id,id,'Rolled back'),{kind:'row_update',table:'records',key:'stable',expected_row_version:'0',data:{title:'Wrong version'}}]);
  expect(failed).toMatchObject({status:409,body:{code:'row_conflict'}});
  expect((await snapshot()).body).toEqual(before.body);
  expect(await sql`SELECT * FROM nstack_app_resources WHERE id=${id}`).toHaveLength(0);
  expect(await sql`SELECT * FROM nstack_app.row_revisions WHERE canonical_key=${id}`).toHaveLength(0);
 });
 test('inheritance is explicit per permission and link-only ancestors disclose no parent app rows',async()=>{
  expect((await grant(rootA,[forActor('member',true,true)])).status).toBe(200);
  expect((await request('tables/records/rows/stable',undefined,'member')).status).toBe(200);
  expect((await request('tables/records/rows/leaf-content',undefined,'member')).status).toBe(200);
  expect((await request('tables/records/rows/leaf-content',{client_mutation_id:randomUUID(),expected_row_version:'1',data:{title:'Forbidden write'}},'member','PATCH')).status).toBe(404);
  expect((await transaction([create(flat,rootA),row('nodes',flat,flat,'Flat child')])).status).toBe(200);
  expect((await request('tables/nodes/rows/'+flat,undefined,'member')).status).toBe(404);
  expect((await grant(flat,[forActor('member')])).status).toBe(200);
  const oldCursor=await request('sync',{},'member');expect(oldCursor.status).toBe(200);
  expect((await grant(rootA,[])).status).toBe(200);
  const memberGraph=await snapshot('member');expect(memberGraph.body.resources.map((r:any)=>r.id)).toEqual([flat]);
  expect(memberGraph.body.ancestor_links).toEqual([{id:rootA,parent_resource_id:null,link_only:true}]);
  expect((await request('tables/nodes/rows/'+rootA,undefined,'member')).status).toBe(404);
  expect((await request('tables/records/rows/stable',undefined,'member')).status).toBe(404);
  expect(await request('sync',{cursor:oldCursor.body.cursor},'member')).toMatchObject({status:200,body:{reset_required:true,rows:[],cursor:null}});
  expect((await grant(rootA,[forActor('member',true,true)])).status).toBe(200);
  expect((await grant(rootB,[forActor('recipient')])).status).toBe(200);
 });
 test('move preview pins source/destination authority and computes descendant actor gains/losses',async()=>{
  const preparation=await request('tables/records/rows/stable/objects',{client_mutation_id:randomUUID(),sha256_hex:hash(bytes),size_bytes:bytes.length,file_name:'stable.txt',content_type:'text/plain'});expect(preparation.status).toBe(200);objectId=preparation.body.object_id;
  expect((await request('tables/records/rows/stable/objects/'+objectId,bytes,'owner','PUT')).status).toBe(200);
  const body={parent_resource_id:rootB,inherit_permissions:['read','write']};
  expect((await request('resources/'+child+'/move-preview',body,'member')).status).toBe(404);
  const first=await request('resources/'+child+'/move-preview',body);expect(first.status,JSON.stringify(first.body)).toBe(200);
  expect(first.body.preview.access_changes.gained).toEqual(expect.arrayContaining([expect.objectContaining({resource_id:child,actor_id:actorIds.recipient,read:true}),expect.objectContaining({resource_id:leaf,actor_id:actorIds.recipient,read:true})]));
  expect(first.body.preview.access_changes.lost).toEqual(expect.arrayContaining([expect.objectContaining({resource_id:child,actor_id:actorIds.member,read:true,write:true}),expect.objectContaining({resource_id:leaf,actor_id:actorIds.member,read:true})]));
  await grant(rootA,[forActor('member',true,false)]);
  const stale=await transaction([{kind:'resource_move',resource_id:child,...body,confirmation_sha256:first.body.preview.confirmation_sha256}]);
  expect(stale).toMatchObject({status:409,body:{code:'resource_move_preview_stale'}});
  const current=await request('resources/'+child+'/move-preview',body);
  moveReceipt={client_mutation_id:randomUUID(),expected_access_revision:current.body.preview.access_revision,ops:[{kind:'resource_move',resource_id:child,...body,confirmation_sha256:current.body.preview.confirmation_sha256},{kind:'row_update',table:'nodes',key:child,expected_row_version:'1',data:{title:'Channel moved'}}]};
  expect(await request('resources/transaction',moveReceipt)).toMatchObject({status:200,body:{replayed:false}});
  const node=await request('resources/'+child);expect(node.body.resource.parent_resource_id).toBe(rootB);expect(node.body.resource.id).toBe(child);
  expect((await request('tables/records/rows/stable',undefined,'owner')).body.row).toMatchObject({id:'stable',container_id:child,row_version:'1',title:'Canonical content'});
  const history=await request('tables/records/rows/stable/history');expect(history.body.revisions).toHaveLength(1);expect(history.body.revisions[0].row.row_version).toBe('1');
  expect((await request('tables/records/rows/stable/objects/'+objectId,undefined,'member')).status).toBe(404);
  const downloaded=await request('tables/records/rows/stable/objects/'+objectId,undefined,'recipient');expect(downloaded.status).toBe(200);expect(downloaded.body).toEqual(bytes);
 });
 test('replay reports current canonical rows and a superseded move refuses stale materialization',async()=>{
  const replay=await request('resources/transaction',initial);expect(replay.status).toBe(200);
  expect(replay.body.results.find((r:any)=>r.kind==='resource_create'&&r.resource.id===child).resource.parent_resource_id).toBe(rootB);
  expect(replay.body.results.find((r:any)=>r.kind==='row_insert'&&r.key===child).row).toMatchObject({row_version:'2',title:'Channel moved'});
  expect(await request('resources/transaction',moveReceipt)).toMatchObject({status:200,body:{replayed:true}});
  const body={parent_resource_id:rootA,inherit_permissions:['read','write']},preview=await request('resources/'+child+'/move-preview',body);
  expect((await transaction([{kind:'resource_move',resource_id:child,...body,confirmation_sha256:preview.body.preview.confirmation_sha256}])).status).toBe(200);
  expect(await request('resources/transaction',moveReceipt)).toMatchObject({status:409,body:{code:'resource_move_superseded'}});
  expect((await request('tables/records/rows/stable/objects/'+objectId,undefined,'member')).status).toBe(200);
  expect((await request('tables/records/rows/stable/objects/'+objectId,undefined,'recipient')).status).toBe(404);
 });
 test('cycles, cross-app parents, missing target manage and depth overflow fail atomically',async()=>{
  expect((await request('resources/'+rootA+'/move-preview',{parent_resource_id:leaf,inherit_permissions:[]})).status).toBe(409);
  expect((await transaction([create(randomUUID(),rootA)],'owner',undefined)).status).toBe(200);
  const graph=await snapshot();
  expect((await request('resources/transaction',{client_mutation_id:randomUUID(),expected_access_revision:graph.body.access_revision,ops:[create(randomUUID(),rootA)]},'owner','POST','notes')).status).toBe(404);
  await grant(child,[forActor('manager',false,false,true)]);
  expect((await request('resources/'+child+'/move-preview',{parent_resource_id:rootB,inherit_permissions:[]},'manager')).status).toBe(404);
  await grant(rootA,[forActor('member'),forActor('manager',false,false,true)]);
  expect((await request('resources/'+child+'/move-preview',{parent_resource_id:rootB,inherit_permissions:[]},'manager')).status).toBe(404);
  const chain:string[]=Array.from({length:16},()=>randomUUID());
  expect((await transaction(chain.map((id,i)=>create(id,i?chain[i-1]:rootB)))).status).toBe(200);
  const overflow=randomUUID();expect((await transaction([create(overflow,chain.at(-1)!)])).status).toBe(409);
  expect(await sql`SELECT * FROM nstack_app_resources WHERE id=${overflow}`).toHaveLength(0);
 });
 test('explicit workspace audience admits future current members, reports effective permissions and revokes without copying actors',async()=>{
  const board=randomUUID(),boardChild=randomUUID(),privateRoot=randomUUID();
  expect((await transaction([create(board),create(boardChild,board,['read','write']),create(privateRoot),row('records','team-board',boardChild,'Shared team board')])).status).toBe(200);
  expect((await request('resources/'+board,undefined,'member')).status).toBe(404);
  const entry=(write=false)=>({principal_type:'workspace',principal_id:workspace,read:true,write,manage:false});
  const current=await request('resources/'+board);
  const intent={expected_revision:current.body.resource.revision,grants:[entry()]};
  expect((await request('resources/'+board+'/grants',intent)).status).toBe(200);
  expect((await request('resources/'+board+'/grants',intent)).body.replayed).toBe(true);
  expect((await request('resources/'+board+'/grants',{...intent,grants:[entry(true)]})).body.code).toBe('resource_conflict');
  expect((await request('resources/'+board+'/grants')).body.grants).toEqual([entry()]);
  expect((await request('resources/'+boardChild,undefined,'member')).body.resource.effective_permissions).toEqual({read:true,write:false,manage:false});
  expect((await snapshot('member')).body.resources.find((r:any)=>r.id===boardChild).effective_permissions).toEqual({read:true,write:false,manage:false});
  const patch={client_mutation_id:randomUUID(),expected_row_version:'1',data:{title:'Edited by current member'}};
  expect((await request('tables/records/rows/team-board',patch,'member','PATCH')).status).toBe(404);
  const [future]=await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${npub('future')},'human') RETURNING id`;
  expect((await request('resources/'+board,undefined,'future')).status).toBe(404);
  await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace},${future.id},'member')`;
  expect((await request('tables/records/rows/team-board',undefined,'future')).status).toBe(200);
  expect((await grant(board,[entry(true),forActor('manager',true,false,true)])).status).toBe(200);
  const permissions={read:true,write:true,manage:false};
  expect((await request('resources/'+boardChild,undefined,'future')).body.resource.effective_permissions).toEqual(permissions);
  expect((await snapshot('future')).body.resources.find((r:any)=>r.id===boardChild).effective_permissions).toEqual(permissions);
  expect((await request('resources/'+board,undefined,'manager')).body.resource.effective_permissions).toEqual({read:true,write:true,manage:true});
  expect((await request('tables/records/rows/team-board',patch,'future','PATCH')).status).toBe(200);
  const preview=await request('resources/'+boardChild+'/move-preview',{parent_resource_id:privateRoot,inherit_permissions:['read','write']});
  expect(preview.body.preview.access_changes.lost).toEqual(expect.arrayContaining([expect.objectContaining({resource_id:boardChild,actor_id:future.id,read:true,write:true}),expect.objectContaining({resource_id:boardChild,actor_id:actorIds.member,read:true,write:true})]));
  expect(preview.body.preview.access_changes.gained).toHaveLength(0);
  expect((await grant(board,[{...entry(),principal_id:randomUUID()}])).status).toBe(404);
  await expect(sql`INSERT INTO nstack_app_resource_grants(workspace_id,app_npub,resource_id,principal_type,principal_id,can_read,can_write,can_manage) VALUES(${workspace},${npub('inventory')},${board},'workspace',${randomUUID()},true,false,false)`).rejects.toMatchObject({code:'23514'});
  await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspace} AND actor_id=${future.id}`;
  expect((await request('resources/'+board,undefined,'future')).status).toBe(404);
  expect((await snapshot('future')).status).toBe(404);
  expect((await grant(board,[])).status).toBe(200);
  expect((await request('resources/'+boardChild,undefined,'member')).status).toBe(404);
  expect((await snapshot('member')).body.resources.some((r:any)=>r.id===boardChild)).toBe(false);
  // A direct child read must not reveal its now-hidden parent's capabilities.
  await grant(boardChild,[forActor('member')]);
  const hidden=(await snapshot('member')).body.ancestor_links.find((r:any)=>r.id===board);
  expect(hidden).toEqual({id:board,parent_resource_id:null,link_only:true});
  const group=randomUUID();
  await sql`INSERT INTO flightdeck_pg_groups(id,workspace_id,name,kind) VALUES(${group},${workspace},'Effective editors','custom')`;
  await sql`INSERT INTO flightdeck_pg_group_memberships(workspace_id,group_id,actor_id) VALUES(${workspace},${group},${actorIds.member})`;
  await grant(boardChild,[{principal_type:'group',principal_id:group,read:true,write:true,manage:false}]);
  expect((await snapshot('member')).body.resources.find((r:any)=>r.id===boardChild).effective_permissions).toEqual({read:true,write:true,manage:false});
  await sql`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id=${workspace} AND group_id=${group} AND actor_id=${actorIds.member}`;
  expect((await snapshot('member')).body.resources.some((r:any)=>r.id===boardChild)).toBe(false);
 });
 test('negotiation verifies hierarchy DDL rather than an environment toggle',async()=>{
  expect(await inspectCoreResourceHierarchy(sql)).toMatchObject({ready:true,contract:'app-resource-hierarchy-v1'});
  await sql.unsafe('ALTER TABLE nstack_app_resources DROP CONSTRAINT core_resource_parent');
  try{expect((await inspectCoreResourceHierarchy(sql)).ready).toBe(false);}finally{await sql.unsafe(readFileSync(new URL('../src/app-data/core-authority.sql',import.meta.url),'utf8'));}
  expect((await inspectCoreResourceHierarchy(sql)).ready).toBe(true);
 });
});
