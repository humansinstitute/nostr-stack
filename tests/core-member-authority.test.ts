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
import { inspectMemberAuthority } from '../src/app-data/member-authority';
import { validateManifest, additive } from '../src/app-data/manifest';
import { connection, type Db } from '../src/app-data/connections';
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';

const fixture=process.env.CORE_FIXTURE_DATABASE_URL;
if(fixture&&(!['localhost','127.0.0.1'].includes(new URL(fixture).hostname)||!new URL(fixture).pathname.startsWith('/core_fixture')))throw Error('Only explicit disposable local core_fixture database allowed');
describe.skipIf(!fixture)('bounded member creation and manager mutation authority',()=>{
 const name='core_fixture_member_authority_'+randomUUID().replaceAll('-','');
 const base=new URL(fixture??'postgres://localhost:1/core_fixture'),database=new URL(base);database.pathname='/'+name;
 const admin=postgres(base.toString(),{max:1,onnotice:()=>{}}),sql=postgres(database.toString(),{max:6,onnotice:()=>{}});
 const secret=(label:string)=>new Uint8Array(createHash('sha256').update('hierarchy-fixture:'+label).digest());
 const npub=(label:string)=>nip19.npubEncode(getPublicKey(secret(label)));
 const workspace=randomUUID();
 const actorIds:Record<string,string>={};
 const oldRuntime=process.env.NSTACK_APP_DATA_RUNTIME_URL,oldProvisioner=process.env.NSTACK_APP_DATA_PROVISIONER_URL,oldAdmin=config.adminNpub,oldService=config.service.npub;
 let app:Hono;
 const hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
 const request=async(suffix:string,body?:any,actor='owner',method=body===undefined?'GET':'POST',label='inventory')=>{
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
 const manifest=(label:string)=>({version:1,app_slug:label,verbs:{[label+'.read']:'resource.read',[label+'.write']:'resource.write',[label+'.manage']:'resource.manage'},tables:Object.fromEntries(['nodes','records','authored','protected','signed','deletions'].map(table=>[table,{profile:'MR',revision_history:true,...(table==='protected'?{edit_session_required:true}:{}),columns:{id:{type:'text',max_len:128},title:{type:'text',max_len:128},...(table==='signed'?{proof:{type:'text',max_len:8192}}:{})},...(table==='signed'?{signed_envelopes:[{event_column:'proof',content_column:'title',kind:33358,tags:{workspace:{context:'workspace_id'},app:{context:'app_npub'},record:{context:'record_id'},resource:{context:'resource_id'}}}]}:{}),indexes:[['title']],policy:{mode:'container',read:label+'.read',insert:label+'.write',update_own:label+'.write',update_any:label+(['authored','protected','signed'].includes(table)?'.manage':'.write'),delete_own:label+'.write',delete_any:label+(['authored','protected','signed','deletions'].includes(table)?'.manage':'.write')}}]))});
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
  for(const label of ['inventory','notes']){const m=manifest(label);expect((await request('installation',{manifest:m,manifest_sha256:digest(m),expected_version:0,expected_sha256:null},'owner','POST',label)).status).toBe(200);}
 },30000);
 afterAll(async()=>{await closeAppData();config.adminNpub=oldAdmin;config.service.npub=oldService;if(oldRuntime===undefined)delete process.env.NSTACK_APP_DATA_RUNTIME_URL;else process.env.NSTACK_APP_DATA_RUNTIME_URL=oldRuntime;if(oldProvisioner===undefined)delete process.env.NSTACK_APP_DATA_PROVISIONER_URL;else process.env.NSTACK_APP_DATA_PROVISIONER_URL=oldProvisioner;await closeDb();await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);await admin.end();});
 test('member initializes private root and rows without source or workspace authority',async()=>{
  const id=randomUUID(),key='private-draft';
  const intent={client_mutation_id:randomUUID(),expected_access_revision:(await snapshot('member')).body.access_revision,ops:[create(id),row('records',key,id,'Private draft')]};
  const result=await request('resources/transaction',intent,'member');expect(result.status,JSON.stringify(result.body)).toBe(200);
  expect(result.body.results[0].resource.owner_actor_id).toBe(actorIds.member);
  expect((await request('resources/'+id,undefined,'member')).body.resource.effective_permissions).toEqual({read:true,write:true,manage:true});
  expect((await request('tables/records/rows/'+key,undefined,'owner')).status).toBe(404);
  expect((await request('tables/records/rows/'+key,undefined,'manager')).status).toBe(404);
  expect((await request('resources/transaction',intent,'member')).body.replayed).toBe(true);
  expect((await request('resources/transaction',{...intent,ops:[create(randomUUID())]},'member')).body.code).toBe('resource_mutation_reused');
  expect((await request('installation/preview',{manifest:manifest('inventory')},'member')).status).toBe(404);
  expect((await request('resources/'+id,{expected_revision:'0'},'owner','PUT')).status).toBe(404);
  expect((await request('resources/'+randomUUID(),{expected_revision:'0',owner_actor_id:actorIds.owner},'member','PUT')).status).toBe(400);
  expect((await request('resources/'+randomUUID(),{expected_revision:'0'},'member','PUT','unregistered')).status).toBe(404);
  expect((await request('resources/'+id,undefined,'member','GET','notes')).status).toBe(404);
  const [w]=await sql`SELECT count(*)::int AS n FROM nstack_app_resource_grants WHERE resource_id=${id}`;expect(w.n).toBe(0);
 });
 test('standalone root creation uses actor ownership, canonical UUID and serial exact retry',async()=>{
  const id=randomUUID(),body={expected_revision:'0'};
  const responses=await Promise.all([request('resources/'+id,body,'member','PUT'),request('resources/'+id.toUpperCase(),body,'member','PUT')]);
  expect(responses.map(r=>r.status)).toEqual([200,200]);expect(responses.filter(r=>r.body.replayed)).toHaveLength(1);
  expect((await request('resources/'+id,body,'manager','PUT')).status).toBe(404);
  expect(await sql`SELECT * FROM nstack_app_resources WHERE id=${id}`).toHaveLength(1);
 });
 test('child creation requires current exact parent manage, rechecks revoked rights on replay, and grants no parent read',async()=>{
  const parent=randomUUID(),id=randomUUID();expect((await transaction([create(parent)])).status).toBe(200);
  expect((await transaction([create(id,parent)],'member')).status).toBe(404);
  await grant(parent,[forActor('member',false,true,false)]);
  expect((await transaction([create(id,parent)],'member')).status).toBe(404);
  await grant(parent,[forActor('member',false,false,true)]);
  const intent={client_mutation_id:randomUUID(),expected_access_revision:(await snapshot('member')).body.access_revision,ops:[create(id,parent,['read','write'])]};
  expect((await request('resources/transaction',intent,'member')).status).toBe(200);
  expect((await request('resources/'+parent,undefined,'member')).status).toBe(404);
  expect((await request('resources/'+id,undefined,'member')).body.resource.effective_permissions).toEqual({read:true,write:true,manage:true});
  expect((await request('resources/transaction',intent,'member')).body.replayed).toBe(true);
  await grant(parent,[]);
  expect((await request('resources/transaction',intent,'member')).status).toBe(404);
  expect((await transaction([create(randomUUID(),parent)],'member')).status).toBe(404);
  const foreign=randomUUID();expect((await request('resources/'+foreign,{expected_revision:'0'},'owner','PUT','notes')).status).toBe(200);
  expect((await transaction([create(randomUUID(),foreign)],'member')).status).toBe(404);
 });
 test('removed membership rejects root creation and exact receipt retry without transferring ownership',async()=>{
  const id=randomUUID();const intent={client_mutation_id:randomUUID(),expected_access_revision:(await snapshot('recipient')).body.access_revision,ops:[create(id)]};
  expect((await request('resources/transaction',intent,'recipient')).status).toBe(200);
  // Existing removal contract requires ownership transfer first; arrange that
  // explicitly in the isolated fixture without weakening any database constraint.
  await sql`UPDATE nstack_app_resources SET owner_actor_id=${actorIds.manager} WHERE id=${id}`;
  try{
   await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspace} AND actor_id=${actorIds.recipient}`;
   expect((await request('resources/transaction',intent,'recipient')).status).toBe(404);
   expect((await request('resources/'+randomUUID(),{expected_revision:'0'},'recipient','PUT')).status).toBe(404);
  }finally{
   await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace},${actorIds.recipient},'member')`;
   await sql`UPDATE nstack_app_resources SET owner_actor_id=${actorIds.recipient} WHERE id=${id}`;
  }
 });
 test('author-own writer and manager-any mutation policies preserve author, CAS, history and collaborative behavior',async()=>{
  const id=randomUUID();expect((await transaction([create(id),row('authored','message',id,'Authored'),row('records','collaborative',id,'Shared')],'member')).status).toBe(200);
  const grantBody={expected_revision:'1',grants:[forActor('owner',true,true,false),forActor('manager',true,false,true)]};
  expect((await request('resources/'+id+'/grants',grantBody,'member')).status).toBe(200);
  const patch=(title:string,v='1')=>({client_mutation_id:randomUUID(),expected_row_version:v,data:{title}});
  expect((await request('tables/authored/rows/message',patch('Foreign metadata tamper'),'owner','PATCH')).status).toBe(404);
  expect((await request('tables/authored/rows/message',{client_mutation_id:randomUUID(),expected_row_version:'1'},'owner','DELETE')).status).toBe(404);
  expect((await request('tables/records/rows/collaborative',patch('Collaborative edit'),'owner','PATCH')).status).toBe(200);
  expect((await request('tables/authored/rows/message',patch('Own edit'),'member','PATCH')).status).toBe(200);
  const updated=await request('tables/authored/rows/message',patch('Managed edit','2'),'manager','PATCH');expect(updated.status,JSON.stringify(updated.body)).toBe(200);
  expect(updated.body.row.created_by_actor_id).toBe(actorIds.member);expect(updated.body.row.updated_by_actor_id).toBe(actorIds.manager);
  expect((await request('tables/authored/rows/message',patch('Stale','2'),'manager','PATCH')).status).toBe(409);
  const history=await request('tables/authored/rows/message/history',undefined,'member');expect(history.status).toBe(200);
  expect(JSON.stringify(history.body)).toContain('Managed edit');
  expect((await request('tables/authored/rows/message',{client_mutation_id:randomUUID(),expected_row_version:'3'},'manager','DELETE')).status).toBe(200);
 });
 test('trusted SQL writer independently rejects foreign writer manage mutation and allows current manager',async()=>{
  const id=randomUUID();expect((await transaction([create(id),row('authored','sql-policy',id,'Original')],'member')).status).toBe(200);
  expect((await request('resources/'+id+'/grants',{expected_revision:'1',grants:[forActor('owner',true,true,false),forActor('manager',true,false,true)]},'member')).status).toBe(200);
  const direct=(actor:string)=>connection().begin(async tx=>{
   const db=tx as unknown as Db;
   const [r]=await db`SELECT nstack_app.write_row(${workspace}::uuid,${npub('inventory')},'authored','sql-policy',${db.json({title:'SQL manager check',row_version:'2',updated_at:new Date().toISOString(),updated_by_actor_id:actorIds[actor]})}::jsonb,1::bigint,${actorIds[actor]}::uuid,${id}::uuid,false)`;return r;
  });
  await expect(direct('owner')).rejects.toMatchObject({message:'resource_manage_denied'});
  await direct('manager');
  expect((await request('tables/authored/rows/sql-policy',undefined,'member')).body.row.title).toBe('SQL manager check');
 });
 test('manager mutations still require protected-head lease proof and current manager grant',async()=>{
  const id=randomUUID();expect((await transaction([create(id),row('protected','head',id,'Protected')],'recipient')).status).toBe(200);
  const permissions={expected_revision:'1',grants:[forActor('manager',true,false,true)]};
  expect((await request('resources/'+id+'/grants',permissions,'recipient')).status).toBe(200);
  const patch={client_mutation_id:randomUUID(),expected_row_version:'1',data:{title:'Managed protected'}};
  expect((await request('tables/protected/rows/head',patch,'manager','PATCH')).status).toBe(409);
  const acquired=await request('tables/protected/rows/head/edit-sessions/acquire',{client_mutation_id:randomUUID(),editor_session_id:'supervisor',mode:'exclusive'},'manager');expect(acquired.status).toBe(200);
  const session=acquired.body.session,proof={lease_id:session.id,lease_token:session.lease_token,editor_session_id:'supervisor'};
  expect((await request('tables/protected/rows/head',{...patch,edit_session:proof},'manager','PATCH')).status).toBe(200);
  expect((await request('resources/'+id+'/grants',{expected_revision:'2',grants:[]},'recipient')).status).toBe(200);
  expect((await request('tables/protected/rows/head',{...patch,client_mutation_id:randomUUID(),expected_row_version:'2',edit_session:proof},'manager','PATCH')).status).toBe(404);
 });
 test('manifest refuses manager read and retains immutable existing policy mapping',()=>{
  for(const op of ['read']){const m=manifest('inventory');(m.tables.authored.policy as any)[op]='inventory.manage';expect(()=>validateManifest(m)).toThrow();}
 });
 test('manager cannot forge signed author content or bypass deletion policy with mislabeled SQL operation',async()=>{
  const id=randomUUID();expect((await transaction([create(id),row('deletions','tombstone',id,'Keep')],'member')).status).toBe(200);
  expect((await request('resources/'+id+'/grants',{expected_revision:'1',grants:[forActor('owner',true,true,false),forActor('manager',true,true,true)]},'member')).status).toBe(200);
  const proof=JSON.stringify(finalizeEvent({kind:33358,created_at:1,content:'Original author',tags:[['workspace',workspace],['app',npub('inventory')],['record','signed-content'],['resource',id]]},secret('member')));
  expect((await request('tables/signed/rows/signed-content',{client_mutation_id:randomUUID(),expected_row_version:'0',container_id:id,data:{title:'Original author',proof}},'member')).status).toBe(200);
  expect((await request('tables/signed/rows/signed-content',{client_mutation_id:randomUUID(),expected_row_version:'1',data:{title:'Forged manager body'}},'manager','PATCH')).status).toBe(422);
  await expect(connection().begin(async tx=>{const db=tx as unknown as Db;return db`SELECT nstack_app.write_row(${workspace}::uuid,${npub('inventory')},'deletions','tombstone',${db.json({deleted_at:new Date().toISOString(),row_version:'2',updated_by_actor_id:actorIds.owner})}::jsonb,1::bigint,${actorIds.owner}::uuid,${id}::uuid,false)`;})).rejects.toMatchObject({message:'resource_manage_denied'});
  expect((await request('tables/deletions/rows/tombstone',undefined,'member')).status).toBe(200);
 });
 test('trusted manager writer follows explicit inherited group management and current group revocation',async()=>{
  const parent=randomUUID(),id=randomUUID(),group=randomUUID();
  expect((await transaction([create(parent),create(id,parent,['read']),row('authored','inherited',id,'Group draft')],'recipient')).status).toBe(200);
  await sql`INSERT INTO flightdeck_pg_groups(id,workspace_id,name,kind) VALUES(${group},${workspace},'Supervisors','custom')`;
  await sql`INSERT INTO flightdeck_pg_group_memberships(workspace_id,group_id,actor_id) VALUES(${workspace},${group},${actorIds.manager})`;
  expect((await request('resources/'+parent+'/grants',{expected_revision:'1',grants:[{principal_type:'group',principal_id:group,read:true,write:false,manage:true}]},'recipient')).status).toBe(200);
  const direct=(v:string)=>connection().begin(async tx=>{const db=tx as unknown as Db;return db`SELECT nstack_app.write_row(${workspace}::uuid,${npub('inventory')},'authored','inherited',${db.json({title:'Group managed',row_version:String(BigInt(v)+1n),updated_by_actor_id:actorIds.manager})}::jsonb,${v}::bigint,${actorIds.manager}::uuid,${id}::uuid,false)`;});
  await expect(direct('1')).rejects.toMatchObject({message:'resource_manage_denied'});
  const placement={parent_resource_id:parent,inherit_permissions:['read','manage']};
  const preview=await request('resources/'+id+'/move-preview',placement,'recipient');expect(preview.status).toBe(200);
  expect((await transaction([{kind:'resource_move',resource_id:id,...placement,confirmation_sha256:preview.body.preview.confirmation_sha256}],'recipient')).status).toBe(200);
  await direct('1');
  await sql`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id=${workspace} AND group_id=${group} AND actor_id=${actorIds.manager}`;
  await expect(direct('2')).rejects.toMatchObject({message:'resource_manage_denied'});
 });
 test('manager-only insert is a signed initial policy and enforces exact current authority in HTTP and both SQL writers',async()=>{
  const label='catalog',m=manifest(label);m.tables.authored.policy.insert=label+'.manage';
  expect((await request('installation',{manifest:m,manifest_sha256:digest(m),expected_version:0,expected_sha256:null},'owner','POST',label)).status).toBe(200);
  const id=randomUUID();expect((await request('resources/'+id,{expected_revision:'0'},'member','PUT',label)).status).toBe(200);
  const grants=[forActor('owner',true,true,false),forActor('manager',true,false,true),forActor('recipient',false,false,true)];
  expect((await request('resources/'+id+'/grants',{expected_revision:'1',grants},'member','POST',label)).status).toBe(200);
  const insert=(key:string,actor:string,body?:any)=>request('tables/authored/rows/'+key,body??{client_mutation_id:randomUUID(),expected_row_version:'0',container_id:id,data:{title:'Supervisor catalog'}},actor,'POST',label);
  expect((await insert('forged-config','owner')).status).toBe(404);
  expect((await insert('unreadable-config','recipient')).status).toBe(404);
  expect((await insert('owned-config','member')).status).toBe(200);
  const intent={client_mutation_id:randomUUID(),expected_row_version:'0',container_id:id,data:{title:'Approved catalog'}};
  expect((await insert('managed-config','manager',intent)).status).toBe(200);
  expect((await insert('managed-config','manager',intent)).body.replayed).toBe(true);
  expect((await insert('managed-config','manager')).status).toBe(409);
  const direct=(key:string,actor:string,container=id,writerContainer=id,workspaceId=workspace,withProof=false)=>connection().begin(async tx=>{
   const db=tx as unknown as Db,payload={id:key,workspace_id:workspaceId,container_id:container,created_by_actor_id:actorIds[actor],updated_by_actor_id:actorIds[actor],row_version:'1',title:'SQL catalog',created_at:new Date().toISOString(),updated_at:new Date().toISOString()};
   if(withProof)return db`SELECT nstack_app.write_row(${workspace}::uuid,${npub(label)},'authored',${key},${db.json(payload)}::jsonb,0::bigint,${actorIds[actor]}::uuid,${writerContainer}::uuid,false,NULL::jsonb)`;
   return db`SELECT nstack_app.write_row(${workspace}::uuid,${npub(label)},'authored',${key},${db.json(payload)}::jsonb,0::bigint,${actorIds[actor]}::uuid,${writerContainer}::uuid,false)`;
  });
  await expect(direct('sql-forged','owner')).rejects.toMatchObject({message:'resource_manage_denied'});
  await expect(direct('sql-unreadable','recipient')).rejects.toMatchObject({message:'resource_manage_denied'});
  await direct('sql-approved','manager');
  await direct('sql-approved-new','manager',id,id,workspace,true);
  await expect(direct('sql-forged-new','owner',id,id,workspace,true)).rejects.toMatchObject({message:'resource_manage_denied'});
  expect((await request('tables/authored/rows/sql-approved',undefined,'manager','GET',label)).status).toBe(200);
  // The physical inserted scope wins over a caller-supplied writer container.
  await expect(direct('sql-foreign','manager',randomUUID(),id)).rejects.toMatchObject({message:'resource_manage_denied'});
  await expect(direct('sql-foreign-workspace','manager',id,id,randomUUID())).rejects.toMatchObject({message:'resource_manage_denied'});
  const parent=randomUUID(),child=randomUUID(),group=randomUUID();
  const createIntent={client_mutation_id:randomUUID(),expected_access_revision:(await request('resources/graph',undefined,'member','GET',label)).body.access_revision,ops:[create(parent),create(child,parent,['manage'])]};
  expect((await request('resources/transaction',createIntent,'member','POST',label)).status).toBe(200);
  await sql`INSERT INTO flightdeck_pg_groups(id,workspace_id,name,kind) VALUES(${group},${workspace},'Catalog supervisors','custom')`;
  await sql`INSERT INTO flightdeck_pg_group_memberships(workspace_id,group_id,actor_id) VALUES(${workspace},${group},${actorIds.manager})`;
  expect((await request('resources/'+parent+'/grants',{expected_revision:'1',grants:[{principal_type:'group',principal_id:group,read:false,write:false,manage:true}]},'member','POST',label)).status).toBe(200);
  expect((await request('resources/'+child+'/grants',{expected_revision:'1',grants:[forActor('manager',true,false,false)]},'member','POST',label)).status).toBe(200);
  expect((await insert('group-catalog','manager',{client_mutation_id:randomUUID(),expected_row_version:'0',container_id:child,data:{title:'Inherited manage with direct read'}})).status).toBe(200);
  await sql`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id=${workspace} AND group_id=${group} AND actor_id=${actorIds.manager}`;
  expect((await insert('revoked-group-catalog','manager',{client_mutation_id:randomUUID(),expected_row_version:'0',container_id:child,data:{title:'Denied'}})).status).toBe(404);
  expect((await request('resources/'+id+'/grants',{expected_revision:'2',grants:[forActor('manager',true,true,false)]},'member','POST',label)).status).toBe(200);
  expect((await insert('revoked-config','manager')).status).toBe(404);
  await expect(direct('sql-revoked','manager')).rejects.toMatchObject({message:'resource_manage_denied'});
 });
 test('secure initial manifest remains additive-only through ordinary v2 upgrade',async()=>{
  const old=manifest('inventory'),next=structuredClone(old);next.version=2;
  (next.tables.authored.columns as any).extra={type:'text',max_len:32,nullable:true};
  expect((await request('installation',{manifest:next,manifest_sha256:digest(next),expected_version:1,expected_sha256:digest(old)})).status).toBe(200);
  const bad=structuredClone(next);bad.version=3;bad.tables.authored.policy.update_any='inventory.write';
  expect(()=>additive(next as any,bad as any)).toThrow();
  expect((await request('installation',{manifest:bad,manifest_sha256:digest(bad),expected_version:2,expected_sha256:digest(next)})).status).toBe(409);
 });
 test('negotiation detects removed or altered installed admission and SQL manage guards',async()=>{
  expect(await inspectMemberAuthority(sql)).toEqual({member:true,manager:true});
  await sql.unsafe('ALTER TABLE nstack_app_resources DISABLE TRIGGER core_resource_admission');
  try{expect((await inspectMemberAuthority(sql)).member).toBe(false);expect((await transaction([create(randomUUID())],'member')).status).toBe(503);}
  finally{await sql.unsafe('ALTER TABLE nstack_app_resources ENABLE ALWAYS TRIGGER core_resource_admission');}
  await sql.unsafe("CREATE OR REPLACE FUNCTION nstack_app.assert_manage_mutation(w uuid,a text,t text,k text,actor uuid,remove boolean,inserted jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$ BEGIN RETURN; END $$");
  try{expect((await inspectMemberAuthority(sql)).manager).toBe(false);expect((await request('tables/authored/rows/sql-policy',undefined,'member')).status).toBe(503);}
  finally{await sql.unsafe(readFileSync(new URL('../src/app-data/manage-policy.sql',import.meta.url),'utf8'));}
 });
 test('actor admission limits count existing resources and roll back whole transactions',async()=>{
  const [count]=await sql`SELECT count(*)::int AS n FROM nstack_app_resources WHERE workspace_id=${workspace} AND app_npub=${npub('inventory')} AND owner_actor_id=${actorIds.member}`;
  for(let n=count.n;n<99;n++)expect((await request('resources/'+randomUUID(),{expected_revision:'0'},'member','PUT')).status).toBe(200);
  const ids=[randomUUID(),randomUUID()];const result=await transaction(ids.map(id=>create(id)),'member');expect(result.body.code).toBe('resource_actor_limit');
  expect(await sql`SELECT * FROM nstack_app_resources WHERE id=ANY(${ids}::uuid[])`).toHaveLength(0);
  const last=randomUUID(),overflow=randomUUID();
  const racing=await Promise.all([request('resources/'+last,{expected_revision:'0'},'member','PUT'),request('resources/'+overflow.toUpperCase(),{expected_revision:'0'},'member','PUT')]);
  expect(racing.map(r=>r.status).sort()).toEqual([200,409]);
  const accepted=racing[0].status===200?last:overflow;
  expect((await request('resources/'+accepted,{expected_revision:'0'},'member','PUT')).body.replayed).toBe(true);
  expect((await request('resources/'+randomUUID(),{expected_revision:'0'},'member','PUT')).body.code).toBe('resource_actor_limit');
 });
 test('owner retains aggregate1000 capacity, admission trigger backs quotas and no partial row survives failure',async()=>{
  const [count]=await sql`SELECT count(*)::int AS n FROM nstack_app_resources WHERE workspace_id=${workspace} AND app_npub=${npub('inventory')}`;
  // Bulk-fill only this isolated fixture via the same installed admission trigger.
  await sql`INSERT INTO nstack_app_resources(workspace_id,app_npub,id,owner_actor_id)
   SELECT ${workspace}::uuid,${npub('inventory')},gen_random_uuid(),${actorIds.owner}::uuid FROM generate_series(1,${999-count.n})`;
  const a=randomUUID(),b=randomUUID();
  expect((await transaction([create(a),create(b)])).body.code).toBe('resource_limit');
  expect(await sql`SELECT * FROM nstack_app_resources WHERE id=ANY(${[a,b]}::uuid[])`).toHaveLength(0);
  expect((await request('resources/'+a,{expected_revision:'0'},'owner','PUT')).status).toBe(200);
  expect((await request('resources/'+b,{expected_revision:'0'},'owner','PUT')).body.code).toBe('resource_limit');
  await expect(sql`INSERT INTO nstack_app_resources(workspace_id,app_npub,id,owner_actor_id) VALUES(${workspace},${npub('inventory')},${b},${actorIds.owner})`).rejects.toMatchObject({message:'resource_limit'});
 });

});
