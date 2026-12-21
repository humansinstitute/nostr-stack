import { beforeAll,afterAll,test,expect,describe } from 'bun:test';
import postgres from 'postgres';
import { readFileSync } from 'fs';
import { randomUUID,createHash } from 'crypto';
import { finalizeEvent,getPublicKey,nip19 } from 'nostr-tools';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { splitSqlStatements } from '../src/schema/sql-statements';
import { createApp } from '../src/server';
import { setDb } from '../src/db';
import { closeAppData } from '../src/app-data/connections';
import { resolveOrCreateFlightDeckPgActor } from '../src/services/flightdeck-pg-authorization';
import { inventory,adoptIdentityTable } from '../src/app-data/migration';
import { digest } from '../src/app-data/manifest';
import { deviceRequest } from '../src/app-data/execution-devices';
import { executionSubject } from '../src/apps/execution-profiles';
import { importRows } from '../src/app-data/import';
import { recordVisibility } from '../src/services/flightdeck-record-visibility';
const url=process.env.APP_DATA_FIXTURE_DATABASE_URL;
if(url&&(!['127.0.0.1','localhost'].includes(new URL(url).hostname)||!new URL(url).pathname.startsWith('/app_data_fixture')))throw new Error('Only explicit task-owned local app_data_fixture database allowed');
describe.skipIf(!url)('App Data restricted-role signed HTTP candidate',()=>{
const sql=postgres(url??'postgres://localhost:1/app_data_fixture',{max:8,onnotice:()=>{}});
const sk=(s:string)=>new Uint8Array(createHash('sha256').update('app-data-fixture:'+s).digest());
const npub=(s:string)=>nip19.npubEncode(getPublicKey(sk(s)));
let w:any,channel:any,scope:any,actors:any={},apps=['inventory','notes'];
const app=createApp();
const external=process.env.APP_DATA_CANDIDATE_URL;
const request=async(label:string,path:string,body?:any,actor='owner',method='POST',workspace=w.id,readVersion?:number)=>{
 const target=(external??'http://localhost')+`/api/v5/workspaces/${workspace}/apps/${npub(label)}/${path}`;
 const bytes=body===undefined?undefined:JSON.stringify(body);
 const event=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),content:'',tags:[['u',target],['method',method],...(bytes?[['payload',createHash('sha256').update(bytes).digest('hex')]]:[])]},sk(actor));
 const init={method,headers:{...(readVersion?{'x-nstack-app-data-manifest-version':String(readVersion)}:{}),'content-type':'application/json',authorization:'Nostr '+Buffer.from(JSON.stringify(event)).toString('base64')},body:bytes};
 const response=external?await fetch(target,init):await app.request(target,init);
 const result=await response.json() as any;return {...result,status:response.status,commit_status:result.status};
};
const manifest=(label:string,version=1)=>({version,app_slug:label,verbs:{[label+'.read']:'file.read',[label+'.write']:'file.write'},tables:{
 records:{profile:'MR',columns:{id:{type:'text',max_len:128},title:{type:'text',max_len:128},status:{type:'text',max_len:20,enum:version===1?['new']:['new','done']},...(version>1?{extra:{type:'text',max_len:64,nullable:true}}:{})},indexes:version===1?[['title']]:[['title'],['extra']],policy:{mode:'container',read:label+'.read',insert:label+'.write',update_own:label+'.write',update_any:label+'.write',delete_own:label+'.write',delete_any:label+'.write'}},
 private_rows:{profile:'MR',columns:{id:{type:'text',max_len:128},secret:{type:'text',max_len:128},channel_id:{type:'uuid',nullable:true}},indexes:[],policy:{mode:'owner_only'}},
 history:{profile:'IH',columns:{id:{type:'text',max_len:128},parent_id:{type:'text',max_len:128},revision_at_save:{type:'bigint'}},indexes:[],foreign_keys:[{columns:['parent_id'],table:'records',references:['id'],on_delete:'restrict'}],policy:{mode:'container',read:label+'.read',insert:label+'.write'}}
}});
const mutation=(data:any,revision='0',extra={})=>({client_mutation_id:randomUUID(),expected_row_version:revision,data,container_id:channel.id,...extra});
beforeAll(async()=>{
 setDb(sql);
 for(const stmt of splitSqlStatements(readFileSync(new URL('../src/schema/001_init.sql',import.meta.url),'utf8')))await sql.unsafe(stmt);
 await sql.unsafe(readFileSync(new URL('../src/schema/app-db-native-v1.sql',import.meta.url),'utf8'));
 await ensureRuntimeSchema(sql);
 // Real login roles: the candidate never SET ROLEs from a superuser request connection.
 const installed=Bun.spawnSync(['bun','scripts/app-data-install.ts'],{env:{...process.env,NSTACK_APP_DATA_INSTALL_URL:url},stdout:'pipe',stderr:'pipe'});
 expect(installed.exitCode,installed.stderr.toString()).toBe(0);
 await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD 'app_data_fixture_owner'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD 'app_data_fixture_runtime'`);
 const runtimeUrl=new URL(url!);runtimeUrl.username='nstack_app_runtime';runtimeUrl.password='app_data_fixture_runtime';
 const ownerUrl=new URL(url!);ownerUrl.username='nstack_app_owner';ownerUrl.password='app_data_fixture_owner';
 process.env.NSTACK_APP_DATA_RUNTIME_URL=runtimeUrl.toString();process.env.NSTACK_APP_DATA_PROVISIONER_URL=ownerUrl.toString();
 for(const s of ['owner','member','agent','outsider'])actors[s]=await resolveOrCreateFlightDeckPgActor(npub(s),s==='agent'?'agent':'human',{sql});
 const [workspace]=await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id) VALUES(${npub('tower')},${npub('service')},${npub('owner')},${npub('routing')},'App Data isolated fixture',${actors.owner.id}) RETURNING *`;w=workspace;
 for(const s of ['owner','member','agent'])await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${w.id},${actors[s].id},'member',${actors.owner.id})`;
 [scope]=await sql`INSERT INTO flightdeck_pg_scopes(workspace_id,name,kind,created_by_actor_id) VALUES(${w.id},'Fixture','project',${actors.owner.id}) RETURNING *`;
 [channel]=await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id) VALUES(${w.id},${scope.id},'Shared','channel',${actors.owner.id}) RETURNING *`;
 await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id) VALUES(${w.id},'actor',${actors.owner.id},'workspace','workspace.manage',${actors.owner.id})`;
 for(const s of ['owner','agent']) for(const p of ['file.read','file.write','channel.read'])await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id) VALUES(${w.id},'actor',${actors[s].id},'channel',${channel.id},${p},${actors.owner.id})`;
 for(const label of [...apps,'matrix'])await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${npub('owner')},${npub(label)},${label},${npub('owner')})`;
},90000);
afterAll(async()=>{await closeAppData();await sql.end();});
test('manager staged inventory is verified, bounded and invalidated by either head',async()=>{
 const label='pending',path='manifests?status=staged';
 const get=(suffix='',actor='owner')=>request(label,path+suffix,undefined,actor,'GET');
 const stage=(version:number,expected=version-1)=>request(label,'manifest',{manifest:manifest(label,version),expected_manifest_version:expected},'owner','PUT');
 const next=(page:any)=>get('&after_version='+page.next_after_version+'&snapshot='+page.snapshot);
 await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${npub('owner')},${npub(label)},${label},${npub('owner')})`;
 expect((await get()).status).toBe(404);
 expect((await request(label,'registration',{})).status).toBe(200);
 expect(await get()).toMatchObject({status:200,approved_head:0,all_head:0,staged:[],next_after_version:null});
 for(const actor of ['member','agent','outsider'])expect((await get('',actor)).status).toBe(404);
 for(const suffix of ['&limit=0','&limit=101','&limit=01','&status=staged','&foo=x','&after_version=1','&snapshot=bad'])
  expect((await get(suffix)).status).toBe(400);
 const publisher=await resolveOrCreateFlightDeckPgActor(npub(label),'human',{sql});
 await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${w.id},${publisher.id},'member',${actors.owner.id})`;
 expect((await get('',label)).status).toBe(404);
 const one=await stage(1),two=await stage(2);
 expect(one.status).toBe(200);
 expect(two.status).toBe(200);
 expect((await request(label,path,undefined,'owner','GET',randomUUID())).status).toBe(404);
 const divergent=manifest(label,2);divergent.tables.records.columns.title.max_len=127;
 expect(await request(label,'manifest',{manifest:divergent,expected_manifest_version:1},'owner','PUT')).toMatchObject({status:409,code:'manifest_version_reused'});
 const first=await get('&limit=1');
 expect(first.staged).toEqual([{manifest_version:1,checksum:one.checksum}]);
 expect(first.next_after_version).toBe(1);
 expect((await next(first)).staged).toEqual([{manifest_version:2,checksum:two.checksum}]);
 expect((await request(label,'manifest/approve',{manifest_version:1})).status).toBe(200);
 expect(await next(first)).toMatchObject({status:409,code:'manifest_snapshot_changed'});
 expect((await stage(3,1)).status).toBe(409);
 const concurrent=await Promise.all([stage(3),stage(3)]);
 expect(concurrent.map(r=>r.status)).toEqual([200,200]);
 expect(concurrent[0].checksum).toBe(concurrent[1].checksum);
 const restarted=await get('&limit=1');
 expect(restarted).toMatchObject({approved_head:1,all_head:3,next_after_version:2});
 const [append,racingRead]=await Promise.all([stage(4),next(restarted)]);
 expect(append.status).toBe(200);
 if(racingRead.status===200){
  expect(racingRead.all_head).toBe(3);
  expect(racingRead.staged).toEqual([{manifest_version:3,checksum:concurrent[0].checksum}]);
 }else expect(racingRead).toMatchObject({status:409,code:'manifest_snapshot_changed'});
 expect(await next(restarted)).toMatchObject({status:409,code:'manifest_snapshot_changed'});
 await sql`UPDATE nstack_app.manifests SET checksum='bad' WHERE workspace_id=${w.id} AND app_npub=${npub(label)} AND version=2`;
 expect(await get()).toMatchObject({status:409,code:'manifest_identity_mismatch'});
 await sql`UPDATE workspace_apps SET enabled=false WHERE workspace_owner_npub=${npub('owner')} AND app_npub=${npub(label)}`;
 expect((await get()).status).toBe(404);
},30000);
for(const label of apps)test(`${label}: independent registration, staged schema, CRUD, CAS, receipts, evolution and sync`,async()=>{
 expect((await request(label,'registration',{})).status).toBe(200);
 const m=manifest(label);
 const managerPolicy=structuredClone(m) as any;managerPolicy.verbs[label+'.manage']='resource.manage';managerPolicy.tables.records.policy.update_any=label+'.manage';managerPolicy.tables.records.policy.insert=label+'.manage';
 expect(await request(label,'manifest',{expected_manifest_version:0,manifest:managerPolicy},'owner','PUT')).toMatchObject({status:422,code:'unregistered_verb_alias'});
 expect((await request(label,'manifest',{expected_manifest_version:0,manifest:m},'owner','PUT')).approved).toBe(false);
 expect((await request(label,'tables/records/query',{limit:10})).status).toBe(409);
 expect((await request(label,'manifest/approve',{manifest_version:1},'agent')).status).toBe(404);
 expect((await request(label,'manifest/approve',{manifest_version:1})).status).toBe(200);
 const insert=mutation({title:'Original',status:'new'});
 const created=await request(label,'tables/records/rows/item',insert,'agent');expect(created.status,JSON.stringify(created)).toBe(200);expect(created.row.created_by_actor_id).toBe(actors.agent.id);expect(created.row.row_version).toBe('1');
 expect((await request(label,'tables/records/rows/item',insert,'agent')).replayed).toBe(true);
 expect((await request(label,'tables/records/rows/item',{...insert,data:{title:'Tampered',status:'new'}},'agent')).status).toBe(409);
 expect((await request(label,'tables/records/rows/item',mutation({title:'Stale'},'0'),'agent','PATCH')).status).toBe(409);
 const edited=await request(label,'tables/records/rows/item',mutation({title:'Updated'},'1'),'agent','PATCH');expect(edited.row?.row_version,JSON.stringify(edited)).toBe('2');
 expect((await request(label,'tables/records/query',{where:[{column:'title',op:'eq',value:'Updated'}],limit:1},'agent')).rows).toHaveLength(1);
 expect((await request(label,'tables/records/query',{where:[{column:'status',op:'eq',value:'new'}]},'agent')).status).toBe(400);
 const history=await request(label,'tables/history/rows/save',mutation({parent_id:'item',revision_at_save:'9007199254740993'}));expect(history.status,JSON.stringify(history)).toBe(200);expect(history.row.revision_at_save).toBe('9007199254740993');
 expect((await request(label,'tables/history/rows/save',mutation({revision_at_save:'3'},'1'),'owner','PATCH')).status).toBe(404);
 const snapshot=await request(label,'sync',{limit:200},'agent');expect(snapshot.status,JSON.stringify(snapshot)).toBe(200);expect(snapshot.rows.some((e:any)=>e.logical_table==='records')).toBe(true);
 const next=manifest(label,2);
 expect((await request(label,'manifest',{expected_manifest_version:1,manifest:next},'owner','PUT')).status).toBe(200);
 expect((await request(label,'manifest/approve',{manifest_version:2})).status).toBe(200);
 expect((await request(label,'tables/records/rows/item',mutation({status:'done',extra:'Added by manifest'},'2'),'agent','PATCH')).row?.row_version).toBe('3');
 expect((await request(label,'tables/records/query',{where:[{column:'extra',op:'eq',value:'Added by manifest'}],order:[{column:'id',direction:'asc'}]},'agent')).status).toBe(200);
 const now=await request(label,'sync',{limit:200},'agent');
 const tombstone=await request(label,'tables/records/rows/item',{client_mutation_id:randomUUID(),expected_row_version:'3'},'agent','DELETE');expect(tombstone.row?.deleted_at).toBeTruthy();
 const delta=await request(label,'sync',{cursor:now.cursor},'agent');expect(delta.rows.some((e:any)=>e.operation==='delete'&&e.logical_table==='records')).toBe(true);
 expect((await request(label,'tables/records/rows/item',undefined,'agent','GET')).status).toBe(404);
});
test('neutral denial, spoof rejection, SQL rejection, namespace isolation and legacy sync privacy',async()=>{
 const first=await request('inventory','tables/private_rows/rows/secret',mutation({secret:'Private payload',channel_id:channel.id}));expect(first.status,JSON.stringify(first)).toBe(200);
 const missing=await request('inventory','tables/private_rows/rows/missing',undefined,'member','GET');
 const denied=await request('inventory','tables/private_rows/rows/secret',undefined,'member','GET');expect(denied).toEqual(missing);
 expect((await request('inventory','tables/private_rows/query',{},'member')).rows).toEqual([]);
 expect((await request('inventory','tables/private_rows/rows/forge',mutation({secret:'Bad',created_by_actor_id:actors.owner.id}))).status).toBe(400);
 const bad:any=manifest('inventory',3);bad.sql='DROP SCHEMA public CASCADE';expect((await request('inventory','manifest',{expected_manifest_version:2,manifest:bad},'owner','PUT')).status).toBe(400);
 const badForeign:any=manifest('inventory',3);badForeign.tables.history.foreign_keys[0].table='public.flightdeck_pg_workspaces';expect((await request('inventory','manifest',{expected_manifest_version:2,manifest:badForeign},'owner','PUT')).status).toBe(400);
 expect((await request('notes','tables/private_rows/rows/secret',undefined,'owner','GET')).status).toBe(404);
 const family='app:'+npub('inventory')+':private_rows';
 const visible=recordVisibility(w.id,actors.agent.id,{npub:actors.agent.npub,app_npub:w.app_npub},sql);
 expect(await visible({family,id:'secret',operation:'upsert',position:'1',bytes:100,row:{channel_id:channel.id,secret:'Private'}})).toBe(false);
 const [j]=await sql`SELECT position::text FROM flightdeck_pg_record_current WHERE workspace_id=${w.id} AND family=${family} AND id='secret'`;expect(BigInt(j.position)>0n).toBe(true);
});
test('actual DML login cannot own/alter/write platform or compiled data, spoof flags, disable guards, or edit history',async()=>{
 const u=new URL(url!);u.username='nstack_app_runtime';u.password='app_data_fixture_runtime';const rt=postgres(u.toString(),{onnotice:()=>{}});
 try {
  const [role]=await rt`SELECT current_user AS name,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`;expect(role).toMatchObject({name:'nstack_app_runtime',rolsuper:false,rolbypassrls:false});
  const [r]=await sql`SELECT schema_name FROM nstack_app.registrations WHERE workspace_id=${w.id} AND app_npub=${npub('inventory')}`;
  for(const q of [`UPDATE flightdeck_pg_workspaces SET name='escape'`,`ALTER TABLE "${r.schema_name}".records DISABLE TRIGGER ALL`,`UPDATE "${r.schema_name}".records SET title='escape'`,`DELETE FROM "${r.schema_name}".history`,`UPDATE nstack_app.receipts SET result='{}'`,`SET ROLE nstack_app_owner`])await expect(rt.unsafe(q)).rejects.toBeDefined();
  await rt`SELECT set_config('nstack.native_write','on',false)`;
  await expect(rt.unsafe(`UPDATE "${r.schema_name}".records SET title='flags'`)).rejects.toBeDefined();
 }finally{await rt.end();}
});
test('in-place identity adoption: interrupted/repeated release, exact provenance, sole writer and adapter rollback',async()=>{
 const [binding]=await sql`SELECT * FROM nstack_app.bindings WHERE workspace_id=${w.id} AND app_npub=${npub('notes')} AND logical_table='private_rows'`;
 await sql.unsafe(`CREATE TABLE public.app_data_rehearsal_source (LIKE "${binding.schema_name}".private_rows INCLUDING ALL)`);
 const source='public.app_data_rehearsal_source';
 await sql.unsafe(`INSERT INTO ${source}(id,secret,workspace_id,container_id,row_version,created_at,updated_at,created_by_actor_id,updated_by_actor_id)
 VALUES('legacy-stable-id','Preserved history',$1,NULL,47,'2024-01-02T03:04:05.123456Z','2024-02-03T04:05:06.654321Z',$2,$2)`,[w.id,actors.owner.id]);
 const target={workspace_id:w.id,app_npub:npub('notes'),logical_table:'private_rows',schema:'public',table:'app_data_rehearsal_source',migration_id:randomUUID()};
 await sql.unsafe(`ALTER TABLE ${source} DROP CONSTRAINT app_data_rehearsal_source_pkey`);
 await expect(sql.begin(tx=>adoptIdentityTable(tx as any,target))).rejects.toMatchObject({code:'constraint_mapping_mismatch'});
 await sql.unsafe(`ALTER TABLE ${source} ADD PRIMARY KEY(id)`);
 const before=await inventory(sql,target);expect(before.structural_blockers).toEqual([]);expect(before.migration_ready).toBe(false);
 const [positionBefore]=await sql`SELECT position::text FROM flightdeck_pg_record_clock WHERE workspace_id=${w.id}`;
 await expect(sql.begin(async tx=>{await adoptIdentityTable(tx as any,target);throw new Error('simulated interruption');})).rejects.toThrow('simulated interruption');
 const [afterInterrupted]=await sql`SELECT position::text FROM flightdeck_pg_record_clock WHERE workspace_id=${w.id}`;expect(afterInterrupted).toEqual(positionBefore);
 expect((await inventory(sql,target)).binding.schema_name).toBe(binding.schema_name);
 await sql.begin(tx=>adoptIdentityTable(tx as any,target));
 const after=await inventory(sql,target);expect(after.fingerprint).toEqual(before.fingerprint);
 const [journalCount]=await sql`SELECT count(*)::int AS n FROM flightdeck_pg_record_journal WHERE workspace_id=${w.id} AND app_npub=${target.app_npub} AND logical_table='private_rows'`;
 expect((await sql.begin(tx=>adoptIdentityTable(tx as any,target))).replayed).toBe(true);
 const [repeatedCount]=await sql`SELECT count(*)::int AS n FROM flightdeck_pg_record_journal WHERE workspace_id=${w.id} AND app_npub=${target.app_npub} AND logical_table='private_rows'`;expect(repeatedCount).toEqual(journalCount);
 const row=await request('notes','tables/private_rows/rows/legacy-stable-id',undefined,'owner','GET');expect(row.row.row_version).toBe('47');expect(row.row.created_at).toBe('2024-01-02T03:04:05.123456+00:00');
 await expect(sql.unsafe(`UPDATE ${source} SET secret='legacy bypass'`)).rejects.toMatchObject({message:'app_data_engine_required'});
 const updated=await request('notes','tables/private_rows/rows/legacy-stable-id',{client_mutation_id:randomUUID(),expected_row_version:'47',data:{secret:'Via sole engine'}},'owner','PATCH');expect(updated.row?.row_version,JSON.stringify(updated)).toBe('48');
 const queried=await request('notes','tables/private_rows/query',{});expect(queried.rows.some((r:any)=>r.id==='legacy-stable-id'&&r.row_version==='48')).toBe(true);
 const recovered=await request('notes','sync',{});expect(recovered.rows.some((r:any)=>r.logical_table==='private_rows'&&r.id==='legacy-stable-id')).toBe(true);
 // Roll back adapter selection only: the in-place source and its exact IDs/history remain canonical.
 const [legacyView]=await sql.unsafe(`SELECT id,row_version::text,created_at::text,secret FROM ${source} WHERE id='legacy-stable-id'`);
 expect(legacyView).toMatchObject({id:'legacy-stable-id',row_version:'48',secret:'Via sole engine'});
 const unknown=await sql.unsafe(`SELECT created_at::text FROM ${source} WHERE id='legacy-stable-id'`);expect(unknown[0].created_at).toContain('123456');
 const evolution:any=manifest('notes',3);evolution.tables.private_rows.columns.new_column={type:'text',max_len:64,nullable:true};
 expect((await request('notes','manifest',{expected_manifest_version:2,manifest:evolution},'owner','PUT')).status).toBe(200);
 const refused=await request('notes','manifest/approve',{manifest_version:3});expect(refused).toMatchObject({status:409,code:'adopted_evolution_requires_release'});
 const [ledger]=await sql`SELECT max(version) AS version FROM nstack_app.manifests WHERE workspace_id=${w.id} AND app_npub=${npub('notes')} AND approved`;expect(ledger.version).toBe(2);
 const [unchanged]=await sql`SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='app_data_rehearsal_source' AND column_name='new_column'`;expect(unchanged).toBeUndefined();
});
test('DELETE requires the actual JSON payload hash at the backend',async()=>{
 const target=(external??'http://localhost')+`/api/v5/workspaces/${w.id}/apps/${npub('notes')}/tables/records/rows/item`;
 const original=JSON.stringify({client_mutation_id:randomUUID(),expected_row_version:'4'});
 const signed=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),content:'',tags:[['u',target],['method','DELETE'],['payload',createHash('sha256').update(original).digest('hex')]]},sk('owner'));
 const init={method:'DELETE',headers:{'content-type':'application/json',authorization:'Nostr '+Buffer.from(JSON.stringify(signed)).toString('base64')},body:JSON.stringify({client_mutation_id:randomUUID(),expected_row_version:'999'})};
 const response=external?await fetch(target,init):await app.request(target,init);expect(response.status).toBe(401);
});
test('manifest checksum, narrowing, exact bigint keyset and concurrent CAS',async()=>{
 const same=await request('inventory','manifest',{expected_manifest_version:1,manifest:manifest('inventory',2)},'owner','PUT');expect(same.status).toBe(200);
 const changed:any=manifest('inventory',2);changed.tables.records.columns.title.max_len=64;
 expect((await request('inventory','manifest',{expected_manifest_version:2,manifest:changed},'owner','PUT')).status).toBe(409);
 const narrowing:any=manifest('inventory',3);narrowing.tables.records.columns.title.max_len=64;
 expect((await request('inventory','manifest',{expected_manifest_version:2,manifest:narrowing},'owner','PUT')).status).toBe(409);
 const next:any=manifest('inventory',3);next.tables.numbers={profile:'MR',columns:{id:{type:'text',max_len:128},amount:{type:'bigint'}},indexes:[['amount']],policy:{mode:'owner_only'}};
 expect((await request('inventory','manifest',{expected_manifest_version:2,manifest:next},'owner','PUT')).status).toBe(200);
 expect((await request('inventory','manifest/approve',{manifest_version:3})).status).toBe(200);
 for(const [id,amount] of [['one','9007199254740992'],['two','9007199254740993'],['three','9223372036854775807']])expect((await request('inventory','tables/numbers/rows/'+id,{client_mutation_id:randomUUID(),expected_row_version:'0',data:{amount}})).row.amount).toBe(amount);
 const first=await request('inventory','tables/numbers/query',{order:[{column:'amount',direction:'asc'}],limit:1});expect(first.rows[0].amount).toBe('9007199254740992');
 const second=await request('inventory','tables/numbers/query',{order:[{column:'amount',direction:'asc'}],limit:1,after:first.after});expect(second.rows[0].amount).toBe('9007199254740993');
 const sync=await request('inventory','sync',{});expect(sync.rows.find((x:any)=>x.logical_table==='numbers'&&x.id==='two').row.amount).toBe('9007199254740993');
 const writes=await Promise.all([request('inventory','tables/numbers/rows/two',{client_mutation_id:randomUUID(),expected_row_version:'1',data:{amount:'9007199254740994'}},'owner','PATCH'),request('inventory','tables/numbers/rows/two',{client_mutation_id:randomUUID(),expected_row_version:'1',data:{amount:'9007199254740995'}},'owner','PATCH')]);
 expect(writes.map(r=>r.status).sort()).toEqual([200,409]);
});
test('finite snapshot completes under same-app and unrelated writes, then delta recovers post-p0 changes',async()=>{
 const first=await request('inventory','sync',{limit:1});expect(first.phase).toBe('snapshot');expect(first.has_more).toBe(true);
 const post=await request('inventory','tables/records/rows/after-p0',mutation({title:'After captured snapshot',status:'done'}));expect(post.status).toBe(200);
 expect((await request('notes','tables/private_rows/rows/unrelated',{client_mutation_id:randomUUID(),expected_row_version:'0',data:{secret:'Unrelated traffic'}})).status).toBe(200);
 let page=first,seen=first.rows.map((r:any)=>r.logical_table+':'+r.id),count=0;
 while(page.has_more){page=await request('inventory','sync',{limit:1,cursor:page.cursor});expect(page.status).toBe(200);seen.push(...page.rows.map((r:any)=>r.logical_table+':'+r.id));if(++count>20)throw new Error('snapshot did not terminate');}
 expect(new Set(seen).size).toBe(seen.length);expect(seen).not.toContain('records:after-p0');
 const delta=await request('inventory','sync',{cursor:page.cursor});expect(delta.phase).toBe('delta');expect(delta.rows.some((r:any)=>r.logical_table==='records'&&r.id==='after-p0')).toBe(true);
 const agentFirst=await request('inventory','sync',{limit:1},'agent');expect(agentFirst.has_more).toBe(true);
 await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${w.id} AND principal_actor_id=${actors.agent.id} AND permission='file.read'`;
 const revoked=await request('inventory','sync',{limit:1,cursor:agentFirst.cursor},'agent');expect(revoked.rows).toEqual([]);expect(revoked.reset_required).toBe(true);
 await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=NULL WHERE workspace_id=${w.id} AND principal_actor_id=${actors.agent.id} AND permission='file.read'`;
});
test('duplicate emitter drift fails closed before any mutation',async()=>{
 const [b]=await sql`SELECT * FROM nstack_app.bindings WHERE workspace_id=${w.id} AND app_npub=${npub('inventory')} AND logical_table='records'`;
 await sql.unsafe(`CREATE TRIGGER second_emitter AFTER INSERT OR UPDATE ON "${b.schema_name}".records FOR EACH ROW EXECUTE FUNCTION nstack_app.capture('container')`);
 try{const failed=await request('inventory','tables/records/rows/drift',mutation({title:'Drift',status:'done'}));expect(failed).toMatchObject({status:503,code:'binding_guard_invalid'});}finally{await sql.unsafe(`DROP TRIGGER second_emitter ON "${b.schema_name}".records`);}
});
test('billing exhaustion blocks v5 mutations while queries and sync remain available',async()=>{
 const [account]=await sql`INSERT INTO hosting_accounts(owner_actor_id,paid_units,promo_units,promo_expires_at,depleted_at) VALUES(${actors.owner.id},0,0,now()-interval '1 day',now()) RETURNING id`;
 await sql`INSERT INTO hosting_workspace_accounts(workspace_id,account_id) VALUES(${w.id},${account.id})`;
 try {
  expect((await request('inventory','tables/records/rows/billing',mutation({title:'Blocked',status:'done'}))).status).toBe(402);
  expect((await request('inventory','tables/records/query',{})).status).toBe(200);
  expect((await request('inventory','sync',{})).status).toBe(200);
 }finally{await sql`DELETE FROM hosting_workspace_accounts WHERE workspace_id=${w.id}`;}
});
test('snapshot rejects oversized totals and per-actor quota before storing recovery payload',async()=>{
 const m:any=manifest('inventory',4);m.tables.numbers={profile:'MR',columns:{id:{type:'text',max_len:128},amount:{type:'bigint'}},indexes:[['amount']],policy:{mode:'owner_only'}};
 const columns:any={id:{type:'text',max_len:128}};for(let i=0;i<7;i++)columns['text_'+i]={type:'text',max_len:32768};
 m.tables.big_rows={profile:'MR',columns,indexes:[],policy:{mode:'owner_only'}};
 expect((await request('inventory','manifest',{expected_manifest_version:3,manifest:m},'owner','PUT')).status).toBe(200);
 expect((await request('inventory','manifest/approve',{manifest_version:4})).status).toBe(200);
 const data=Object.fromEntries(Array.from({length:7},(_,i)=>['text_'+i,'x'.repeat(32768)]));
 for(let i=0;i<36;i++)expect((await request('inventory','tables/big_rows/rows/big'+i,{client_mutation_id:randomUUID(),expected_row_version:'0',data})).status).toBe(200);
 const [before]=await sql`SELECT count(*)::int AS n FROM nstack_app.snapshots WHERE workspace_id=${w.id}`;
 const refused=await request('inventory','sync',{});expect(refused).toMatchObject({status:413,code:'snapshot_limit'});
 const [after]=await sql`SELECT count(*)::int AS n FROM nstack_app.snapshots WHERE workspace_id=${w.id}`;expect(after.n).toBe(before.n);
 const ids=[];for(let i=0;i<16;i++){const [s]=await sql`SELECT nstack_app.save_snapshot(${w.id},${npub('notes')},${actors.member.id},'[]'::jsonb) AS id`;ids.push(s.id);}
 try{expect(await request('notes','sync',{},'member')).toMatchObject({status:429,code:'snapshot_quota'});}finally{await sql`DELETE FROM nstack_app.snapshots WHERE id=ANY(${ids}::uuid[])`;}
});
test('revoked replay redacts payload and revocation recovery resets caches; rollback leaves receipt/journal untouched',async()=>{
 const body=mutation({title:'Before revoke',status:'done'});
 expect((await request('notes','tables/records/rows/revoke',body,'agent')).status).toBe(200);
 const synced=await request('notes','sync',{},'agent');
 const [before]=await sql`SELECT count(*)::int n FROM nstack_app.receipts WHERE workspace_id=${w.id}`;
 const invalid=await request('notes','tables/history/rows/bad',mutation({parent_id:'foreign',revision_at_save:'1'}),'agent');expect(invalid.status).toBe(422);
 const [after]=await sql`SELECT count(*)::int n FROM nstack_app.receipts WHERE workspace_id=${w.id}`;expect(after.n).toBe(before.n);
 await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${w.id} AND principal_actor_id=${actors.agent.id}`;
 const replay=await request('notes','tables/records/rows/revoke',body,'agent');expect(replay.unavailable).toBe(true);expect(replay.row).toBeUndefined();
 const recovery=await request('notes','sync',{cursor:synced.cursor},'agent');expect(recovery.reset_required).toBe(true);
 await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${w.id} AND actor_id=${actors.agent.id}`;
 expect((await request('notes','tables/records/rows/revoke',body,'agent')).status).toBe(404);
});

describe('application permission aliases and actor-keyed rows',()=>{
 const matrix=(over:any={})=>({version:1,app_slug:'matrix',verbs:{'matrix.task_read':'task.read','matrix.task_write':'task.update','matrix.chat_read':'channel.read','matrix.chat_write':'channel.write','matrix.doc_write':'doc.write'},tables:{
  items:{profile:'MR',columns:{id:{type:'text',max_len:128},title:{type:'text',max_len:128}},indexes:[['title']],policy:{mode:'container',read:'matrix.task_read',insert:'matrix.task_write',update_own:'matrix.task_write',update_any:'matrix.task_write',delete_own:'matrix.task_write',delete_any:'matrix.task_write'}},
  marks:{profile:'MR',key_scope:'actor',columns:{id:{type:'text',max_len:128},note:{type:'text',max_len:64}},indexes:[['note']],unique:[['note']],policy:{mode:'container',read:'matrix.task_read',insert:'matrix.task_write',update_own:'matrix.task_write',delete_own:'matrix.task_write'}},
  prefs:{profile:'MR',key_scope:'actor',columns:{id:{type:'text',max_len:128},value:{type:'text',max_len:64}},indexes:[],policy:{mode:'owner_only'}}
 },...over});
 const grant=async(actor:string,permission:string,channelId=channel.id)=>(await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id) VALUES(${w.id},'actor',${actors[actor].id},'channel',${channelId},${permission},${actors.owner.id}) RETURNING id`)[0].id;
 const revoke=(id:string)=>sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE id=${id}`;
 const rows=(table:string,key:string,body:any,actor:string,method='POST')=>request('matrix',`tables/${table}/rows/${key}`,body,actor,method);
 test('manifest rejects aliases outside the registered channel-resource classes and wrong-class policy verbs',async()=>{
  expect((await request('matrix','registration',{})).status).toBe(200);
  for(const alias of ['channel.manage','channel.grant','channel.grants.manage','workspace.manage','org_data.write','scope.manage','daily_note.write','invented.permission']){
   const m:any=matrix();m.verbs['matrix.task_write']=alias;
   expect(await request('matrix','manifest',{expected_manifest_version:0,manifest:m},'owner','PUT'),alias).toMatchObject({status:400,code:'bad_verb'});
  }
  const writeAsRead:any=matrix();writeAsRead.tables.items.policy.read='matrix.task_write';
  expect(await request('matrix','manifest',{expected_manifest_version:0,manifest:writeAsRead},'owner','PUT')).toMatchObject({status:400,code:'bad_policy_verb'});
  const readAsWrite:any=matrix();readAsWrite.tables.items.policy.insert='matrix.task_read';
  expect(await request('matrix','manifest',{expected_manifest_version:0,manifest:readAsWrite},'owner','PUT')).toMatchObject({status:400,code:'bad_policy_verb'});
  for(const bad of [{foreign_keys:[{columns:['id'],table:'items',references:['id'],on_delete:'restrict'}]},{policy:{mode:'container',read:'matrix.task_read',insert:'matrix.task_write',update_any:'matrix.task_write'}},{key_scope:'tenant'}]){
   const m:any=matrix();Object.assign(m.tables.marks,bad);
   expect((await request('matrix','manifest',{expected_manifest_version:0,manifest:m},'owner','PUT')).status).toBe(400);
  }
 });
 test('alias must exist in the deployed channel permission registry',async()=>{
  const [def]=await sql`SELECT permission,resource_type,description FROM flightdeck_pg_permission_definitions WHERE permission='doc.write'`;
  const saved=await sql`SELECT * FROM flightdeck_pg_permission_grants WHERE permission='doc.write'`;expect(saved).toHaveLength(0);
  await sql`DELETE FROM flightdeck_pg_permission_definitions WHERE permission='doc.write'`;
  try{expect(await request('matrix','manifest',{expected_manifest_version:0,manifest:matrix()},'owner','PUT')).toMatchObject({status:422,code:'unregistered_verb_alias'});}
  finally{await sql`INSERT INTO flightdeck_pg_permission_definitions(permission,resource_type,description) VALUES(${def.permission},${def.resource_type},${def.description})`;}
  expect((await request('matrix','manifest',{expected_manifest_version:0,manifest:matrix()},'owner','PUT')).approved).toBe(false);
  expect((await request('matrix','manifest/approve',{manifest_version:1})).status).toBe(200);
 });
 test('positive/negative authorization matrix reuses existing grants, never grants or escalates, and revocation is neutral',async()=>{
  const [other]=await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id) VALUES(${w.id},${scope.id},'Other','channel',${actors.owner.id}) RETURNING *`;
  await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${w.id},${actors.agent.id},'member',${actors.owner.id}) ON CONFLICT DO NOTHING`;
  actors.reader=await resolveOrCreateFlightDeckPgActor(npub('reader'),'human',{sql});
  await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${w.id},${actors.reader.id},'member',${actors.owner.id})`;
  const [grantsBefore]=await sql`SELECT count(*)::int AS n FROM flightdeck_pg_permission_grants WHERE workspace_id=${w.id}`;
  const body=(data:any,v='0',cid=channel.id)=>({client_mutation_id:randomUUID(),expected_row_version:v,data,container_id:cid});
  // No grant at all: member is denied identically to a missing row, outsider likewise.
  const missing=await rows('items','absent',undefined,'member','GET');
  expect((await rows('items','a',body({title:'x'}),'member')).status).toBe(404);
  expect((await rows('items','a',body({title:'x'}),'outsider')).status).toBe(404);
  // Only task.read: can read but not write; doc.write is a different permission and does not satisfy task.update.
  const readGrant=await grant('member','task.read');await grant('member','doc.write');
  expect((await rows('items','a',body({title:'x'}),'member')).status).toBe(404);
  // Writer holds task.update only (no task.read): write allowed, read verb still denied.
  const writeGrant=await grant('agent','task.update');
  const created=await rows('items','a',body({title:'Shared'}),'agent');expect(created.status,JSON.stringify(created)).toBe(200);
  expect(await rows('items','a',undefined,'agent','GET')).toEqual(missing);
  expect((await rows('items','a',undefined,'member','GET')).row.title).toBe('Shared');
  expect((await request('matrix','tables/items/query',{},'member')).rows.map((r:any)=>r.id)).toEqual(['a']);
  // Authority is per channel: neither grant extends to another channel.
  expect((await rows('items','b',body({title:'x'},'0',other.id),'agent')).status).toBe(404);
  expect((await request('matrix','tables/items/query',{},'member')).rows.every((r:any)=>r.container_id===channel.id)).toBe(true);
  // channel.read alias is read class: holding only it cannot satisfy the task.read policy.
  await grant('reader','channel.read');expect((await rows('items','a',undefined,'reader','GET')).status).toBe(404);
  // Read-only member cannot mutate or delete another actor's row.
  expect((await rows('items','a',body({title:'edit'},'1'),'member','PATCH')).status).toBe(404);
  expect((await rows('items','a',{client_mutation_id:randomUUID(),expected_row_version:'1'},'member','DELETE')).status).toBe(404);
  // Revocation takes effect immediately, replay is acknowledged without payload, and denial is neutral.
  const replay=body({title:'Replay'});expect((await rows('items','r',replay,'agent')).status).toBe(200);
  await revoke(writeGrant);
  expect((await rows('items','a',body({title:'edit'},'1'),'agent','PATCH')).status).toBe(404);
  expect(await rows('items','r',replay,'agent')).toMatchObject({replayed:true,unavailable:true});
  await revoke(readGrant);
  expect(await rows('items','a',undefined,'member','GET')).toEqual(missing);
  expect((await request('matrix','tables/items/query',{},'member')).rows).toEqual([]);
  expect((await request('matrix','sync',{},'member')).rows.filter((r:any)=>r.logical_table==='items')).toEqual([]);
  // Approval and alias mapping created no grants.
  const [grantsAfter]=await sql`SELECT count(*)::int AS n FROM flightdeck_pg_permission_grants WHERE workspace_id=${w.id}`;
  expect(grantsAfter.n-grantsBefore.n).toBe(4);
 });
 test('actor-keyed rows: equal ids are separate per actor, CAS/receipts/journal/queries stay isolated and neutral',async()=>{
  await grant('owner','task.read');await grant('owner','task.update');await grant('agent','task.read');await grant('agent','task.update');
  const own=(data:any,v='0')=>({client_mutation_id:randomUUID(),expected_row_version:v,data,container_id:channel.id});
  const a=await rows('marks','thread-1',own({note:'owner'}),'owner');expect(a.status,JSON.stringify(a)).toBe(200);
  const b=await rows('marks','thread-1',own({note:'agent'}),'agent');expect(b.status,JSON.stringify(b)).toBe(200);
  expect(a.row.created_by_actor_id).toBe(actors.owner.id);expect(b.row.created_by_actor_id).toBe(actors.agent.id);
  expect((await rows('marks','thread-1',undefined,'owner','GET')).row.note).toBe('owner');
  expect((await rows('marks','thread-1',undefined,'agent','GET')).row.note).toBe('agent');
  expect((await rows('marks','thread-1',own({note:'dup'}),'agent')).status).toBe(409);
  const edited=await rows('marks','thread-1',own({note:'agent2'},'1'),'agent','PATCH');expect(edited.row.row_version).toBe('2');
  expect((await rows('marks','thread-1',undefined,'owner','GET')).row).toMatchObject({note:'owner',row_version:'1'});
  // The same mutation id is scoped per actor and never replays across actors.
  const shared=own({note:'same-mutation'});const id=shared.client_mutation_id;
  expect((await rows('marks','m1',shared,'owner')).replayed).toBe(false);
  expect((await rows('marks','m1',{...shared,client_mutation_id:id},'agent')).replayed).toBe(false);
  // Uniqueness of an actor-keyed table is personal: the same payload is allowed for another actor, refused for the same one without database detail.
  expect((await rows('marks','u1',own({note:'unique-note'}),'owner')).status).toBe(200);
  expect((await rows('marks','u1',own({note:'unique-note'}),'agent')).status).toBe(200);
  const duplicate=await rows('marks','u2',own({note:'unique-note'}),'owner');expect(duplicate).toMatchObject({status:422,code:'constraint_violation'});expect(JSON.stringify(duplicate)).not.toMatch(/unique|violates|schema|app_/i);
  expect((await rows('marks','u2',undefined,'owner','GET')).status).toBe(404);
  // Keyset paging has a unique tie-break across equal ids and equal ordered values.
  const seen:string[]=[];let after:any;
  for(let i=0;i<10;i++){const page=await request('matrix','tables/marks/query',{limit:1,after,order:[{column:'id',direction:'asc'}]},'owner');expect(page.status).toBe(200);seen.push(...page.rows.map((r:any)=>r.id+'/'+r.created_by_actor_id));after=page.after;if(!after)break;}
  expect(seen).toHaveLength(6);expect(new Set(seen).size).toBe(6);
  const byNote=await request('matrix','tables/marks/query',{where:[{column:'note',op:'eq',value:'same-mutation'}],order:[{column:'note',direction:'asc'}],limit:1},'owner');expect(byNote.has_more,JSON.stringify(byNote)).toBe(true);
  expect((await request('matrix','tables/marks/query',{where:[{column:'note',op:'eq',value:'same-mutation'}],order:[{column:'note',direction:'asc'}],limit:1,after:byNote.after},'owner')).rows[0].created_by_actor_id).not.toBe(byNote.rows[0].created_by_actor_id);
  // Journal and recovery keep equal ids distinct and tombstones only affect the caller's row.
  const sync=await request('matrix','sync',{limit:200},'owner');
  const marks=sync.rows.filter((r:any)=>r.logical_table==='marks'&&r.id.endsWith('/thread-1'));expect(marks.map((r:any)=>r.id).sort()).toEqual([actors.agent.id+'/thread-1',actors.owner.id+'/thread-1'].sort());
  expect(marks[0].canonical_key).toMatchObject({id:'thread-1'});
  const gone=await rows('marks','thread-1',{client_mutation_id:randomUUID(),expected_row_version:'2'},'agent','DELETE');expect(gone.row.deleted_at).toBeTruthy();
  expect((await rows('marks','thread-1',undefined,'owner','GET')).row.note).toBe('owner');
  const delta=await request('matrix','sync',{cursor:sync.cursor},'owner');expect(delta.rows.some((r:any)=>r.operation==='delete'&&r.id===actors.agent.id+'/thread-1')).toBe(true);
  // Owner-only actor-keyed rows: neutral isolation between actors using the same id.
  expect((await rows('prefs','theme',{client_mutation_id:randomUUID(),expected_row_version:'0',data:{value:'dark'}},'owner')).status).toBe(200);
  expect((await rows('prefs','theme',{client_mutation_id:randomUUID(),expected_row_version:'0',data:{value:'light'}},'agent')).row.value).toBe('light');
  expect((await rows('prefs','theme',undefined,'member','GET')).status).toBe(404);
  expect((await request('matrix','tables/prefs/query',{},'agent')).rows.map((r:any)=>r.value)).toEqual(['light']);
  // Existing global-key tables retain primary key id and are not reinterpreted.
  const [schemaRow]=await sql`SELECT schema_name FROM nstack_app.registrations WHERE workspace_id=${w.id} AND app_npub=${npub('matrix')}`;
  const pk=async(t:string)=>(await sql`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid=${schemaRow.schema_name+'.'+t}::regclass AND contype='p'`)[0].d;
  expect(await pk('items')).toBe('PRIMARY KEY (id)');expect(await pk('marks')).toBe('PRIMARY KEY (created_by_actor_id, id)');
  const [bindings]=await sql`SELECT array_agg(logical_table||':'||key_scope ORDER BY logical_table) AS b FROM nstack_app.bindings WHERE app_npub=${npub('matrix')}`;expect(bindings.b).toEqual(['items:global','marks:actor','prefs:actor']);
  // key_scope cannot change after adoption of the table.
  const flipped:any=matrix({version:2});flipped.tables.marks.key_scope='global';
  expect((await request('matrix','manifest',{expected_manifest_version:1,manifest:flipped},'owner','PUT')).status).toBe(409);
 });

 test('atomic batches, declarative transitions, monotonic and server-owned fields',async()=>{
  const m:any=matrix({version:2});
  m.tables.board={profile:'MR',columns:{id:{type:'text',max_len:128},state:{type:'text',max_len:16,enum:['todo','doing','done'],initial:['todo'],transitions:{todo:['doing'],doing:['todo','done']}},position:{type:'int'},progress:{type:'bigint',monotonic:'increase'},touched:{type:'timestamptz',server:'now'},edits:{type:'int',server:'counter'}},indexes:[['position']],unique:[['position']],
   policy:{mode:'container',read:'matrix.task_read',insert:'matrix.task_write',update_own:'matrix.task_write',update_any:'matrix.task_write',delete_own:'matrix.task_write',delete_any:'matrix.task_write'}};
  expect((await request('matrix','manifest',{expected_manifest_version:1,manifest:m},'owner','PUT')).status).toBe(200);
  expect((await request('matrix','manifest/approve',{manifest_version:2})).status).toBe(200);
  const op=(key:string,kind:string,v:string,data?:any)=>({table:'board',key,kind,expected_row_version:v,data,container_id:channel.id});
  const batch=(ops:any[],id=randomUUID(),actor='owner')=>request('matrix','batch',{client_mutation_id:id,ops},actor);
  const get=(key:string,actor='owner')=>request('matrix',`tables/board/rows/${key}`,undefined,actor,'GET');
  // server-owned fields cannot be supplied; initial state rule applies.
  expect((await batch([op('c1','insert','0',{state:'todo',position:1,progress:'0',edits:9})])).status).toBe(400);
  expect((await batch([op('c1','insert','0',{state:'doing',position:1,progress:'0'})])).code).toBe('invalid_initial_state');
  const created=await batch([op('c1','insert','0',{state:'todo',position:1,progress:'0'}),op('c2','insert','0',{state:'todo',position:2,progress:'5'}),op('c3','insert','0',{state:'todo',position:3,progress:'5'})]);
  expect(created.status,JSON.stringify(created)).toBe(200);expect(created.results).toHaveLength(3);
  expect(created.results[0].row.edits).toBe(1);expect(Date.parse(created.results[0].row.touched)).toBeGreaterThan(0);
  // Replay returns the same receipt; a changed payload under the same id is refused.
  const id=randomUUID();const swap=[op('c1','update','1',{position:2}),op('c2','update','1',{position:1})];
  const swapped=await batch(swap,id);expect(swapped.status,JSON.stringify(swapped)).toBe(200);
  expect((await get('c1')).row).toMatchObject({position:2,row_version:'2',edits:2});expect((await get('c2')).row.position).toBe(1);
  expect(await batch(swap,id)).toMatchObject({status:200,replayed:true});
  expect((await batch([op('c1','update','2',{position:9})],id)).status).toBe(409);
  // Atomic rollback: a stale CAS in the last op leaves earlier ops and the journal untouched, reporting only neutral current state.
  const [clockBefore]=await sql`SELECT position::text FROM flightdeck_pg_record_clock WHERE workspace_id=${w.id}`;
  const stale=await batch([op('c3','update','1',{position:7}),op('c1','update','1',{position:8})]);
  expect(stale).toMatchObject({status:409,conflict:true,failed_index:1,key:'c1',row_version:'2'});
  expect((await get('c3')).row).toMatchObject({position:3,row_version:'1'});
  expect((await sql`SELECT position::text FROM flightdeck_pg_record_clock WHERE workspace_id=${w.id}`)[0]).toEqual(clockBefore);
  // Unique violations at commit roll the entire batch back with a generic error.
  const dup=await batch([op('c3','update','1',{position:1})]);expect(dup).toMatchObject({status:422,code:'constraint_violation'});
  // State machine: forbidden jumps are refused, allowed ones commit; counters bump once per accepted write.
  expect(await batch([op('c3','update','1',{state:'done'})])).toMatchObject({status:409,code:'invalid_transition'});
  expect((await batch([op('c3','update','1',{state:'doing'})])).status).toBe(200);
  expect(await batch([op('c3','update','2',{state:'todo'}),op('c3','update','3',{state:'doing'})])).toMatchObject({status:400,code:'duplicate_batch_key'});
  expect((await batch([op('c3','update','2',{state:'todo'})])).status).toBe(200);expect((await batch([op('c3','update','3',{state:'doing'})])).status).toBe(200);
  expect((await get('c3')).row).toMatchObject({state:'doing',edits:4,row_version:'4'});
  // Monotonic bigint, including values above 2^53, never moves backwards.
  expect((await batch([op('c3','update','4',{progress:'9007199254740993'})])).status).toBe(200);
  expect(await batch([op('c3','update','5',{progress:'9007199254740992'})])).toMatchObject({status:409,code:'monotonic_violation'});
  expect((await batch([op('c3','update','5',{progress:'9007199254740993'})])).status).toBe(200);
  // Batch authorization is the same as single writes: a read-only actor and an ungranted channel are denied neutrally, leaving nothing behind.
  expect((await batch([op('c1','update','2',{position:5})],randomUUID(),'member')).status).toBe(404);
  expect((await batch([{...op('x','insert','0',{state:'todo',position:50,progress:'0'}),container_id:randomUUID()}])).status).toBe(404);
  expect((await batch([])).status).toBe(400);expect((await batch(Array.from({length:101},(_,i)=>op('b'+i,'insert','0',{state:'todo',position:100+i,progress:'0'})))).status).toBe(400);
  // Revoked read authority means replay acknowledges without returning rows.
  const [g]=await sql`SELECT id FROM flightdeck_pg_permission_grants WHERE workspace_id=${w.id} AND principal_actor_id=${actors.agent.id} AND permission='task.update' AND revoked_at IS NULL LIMIT 1`;
  const agentId=randomUUID();const agentOp=[op('a1','insert','0',{state:'todo',position:60,progress:'0'})];
  expect((await batch(agentOp,agentId,'agent')).status).toBe(200);
  await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${w.id} AND principal_actor_id=${actors.agent.id} AND permission='task.read'`;
  const replay=await batch(agentOp,agentId,'agent');expect(replay.replayed).toBe(true);expect(replay.results[0]).toEqual({table:'board',key:'a1',unavailable:true});
  // Rules cannot be retrofitted onto existing columns.
  const retro:any=matrix({version:3});retro.tables.board=structuredClone(m.tables.board);retro.tables.board.columns.position.monotonic='increase';
  expect((await request('matrix','manifest',{expected_manifest_version:2,manifest:retro},'owner','PUT')).status).toBe(409);
  for(const bad of [{state:{type:'text',max_len:8,transitions:{a:['b']}}},{p:{type:'text',max_len:8,monotonic:'increase'}},{p:{type:'int',server:'counter',nullable:true}},{s:{type:'text',max_len:8,enum:['a'],transitions:{a:['z']}}}]){
   const x:any=matrix({version:3});x.tables.board=structuredClone(m.tables.board);Object.assign(x.tables.board.columns,bad);
   expect((await request('matrix','manifest',{expected_manifest_version:2,manifest:x},'owner','PUT')).status).toBe(400);
  }
 });

 test('owner_or_grant: owner or existing registered delegation only, immutable owner, revocation resets sync, no escalation from workspace grants',async()=>{
  const [{manifest:active}]=await sql`SELECT manifest FROM nstack_app.manifests WHERE workspace_id=${w.id} AND app_npub=${npub('matrix')} AND approved ORDER BY version DESC LIMIT 1`;
  const daily=()=>({profile:'MR',columns:{id:{type:'text',max_len:128},owner_actor_id:{type:'uuid',immutable:true},note_date:{type:'text',max_len:10},body:{type:'text',max_len:256}},indexes:[['owner_actor_id','note_date']],unique:[['owner_actor_id','note_date']],policy:{mode:'owner_or_grant',owner_column:'owner_actor_id',delegation:'daily_scope'}});
  const next=(table:any)=>({...structuredClone(active),version:active.version+1,tables:{...structuredClone(active.tables),daily:table}});
  for(const patch of [(t:any)=>{t.columns.owner_actor_id.nullable=true},(t:any)=>{delete t.columns.owner_actor_id.immutable},(t:any)=>{t.policy.delegation='workspace_members'},(t:any)=>{t.policy.read='matrix.task_read'},(t:any)=>{t.policy.owner_column='note_date'},(t:any)=>{t.key_scope='actor'},(t:any)=>{t.foreign_keys=[{columns:['id'],table:'items',references:['id'],on_delete:'restrict'}]}]){
   const t=daily();patch(t);expect((await request('matrix','manifest',{expected_manifest_version:active.version,manifest:next(t)},'owner','PUT')).status).toBe(400);
  }
  expect((await request('matrix','manifest',{expected_manifest_version:active.version,manifest:next(daily())},'owner','PUT')).status).toBe(200);
  expect((await request('matrix','manifest/approve',{manifest_version:active.version+1})).status).toBe(200);
  const put=(key:string,owner:string,data:any,actor:string,v='0',method='POST')=>request('matrix',`tables/daily/rows/${key}`,{client_mutation_id:randomUUID(),expected_row_version:v,data:{owner_actor_id:actors[owner].id,...data}},actor,method);
  const get=(key:string,actor:string)=>request('matrix',`tables/daily/rows/${key}`,undefined,actor,'GET');
  const list=async(actor:string)=>(await request('matrix','tables/daily/query',{},actor)).rows.map((r:any)=>r.id);
  const missing=await get('nothing','member');
  expect((await put('own','owner',{note_date:'2026-11-30',body:'mine'},'owner')).status).toBe(200);
  // No delegation, including a workspace-level daily_note grant: neutral denial for read, write and forged owner.
  await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id) VALUES(${w.id},'actor',${actors.agent.id},'workspace','daily_note.write',${actors.owner.id})`;
  expect(await get('own','agent')).toEqual(missing);expect(await get('own','member')).toEqual(missing);
  expect((await put('forged','owner',{note_date:'2026-12-01',body:'x'},'agent')).status).toBe(404);
  expect((await put('own','owner',{body:'x'},'agent','1','PATCH')).status).toBe(404);
  expect(await list('agent')).toEqual([]);
  // Read-only delegation reads but cannot write; delegation to another actor does not apply to this one.
  await sql`INSERT INTO flightdeck_pg_daily_scope_agent_access(workspace_id,owner_actor_id,agent_actor_id,can_read,can_write,created_by_actor_id,updated_by_actor_id) VALUES(${w.id},${actors.owner.id},${actors.agent.id},true,false,${actors.owner.id},${actors.owner.id})`;
  expect((await get('own','agent')).row.body).toBe('mine');expect(await get('own','member')).toEqual(missing);
  expect(await list('agent')).toEqual(['own']);expect(await list('member')).toEqual([]);
  expect((await put('own','owner',{body:'x'},'agent','1','PATCH')).status).toBe(404);
  const snapshot=await request('matrix','sync',{limit:200},'agent');expect(snapshot.rows.filter((r:any)=>r.logical_table==='daily').map((r:any)=>r.id)).toEqual(['own']);
  // Write delegation lets the agent write for that owner only, with provenance preserved and the owner immutable.
  await sql`UPDATE flightdeck_pg_daily_scope_agent_access SET can_write=true WHERE workspace_id=${w.id} AND owner_actor_id=${actors.owner.id} AND agent_actor_id=${actors.agent.id}`;
  const edited=await put('own','owner',{body:'agent edit'},'agent','1','PATCH');expect(edited.row,JSON.stringify(edited)).toMatchObject({body:'agent edit',created_by_actor_id:actors.owner.id,updated_by_actor_id:actors.agent.id});
  const made=await put('by-agent','owner',{note_date:'2026-12-02',body:'new'},'agent');expect(made.row).toMatchObject({created_by_actor_id:actors.agent.id,owner_actor_id:actors.owner.id});
  expect((await get('by-agent','owner')).row.body).toBe('new');
  expect((await put('other','member',{note_date:'2026-12-03',body:'x'},'agent')).status).toBe(404);
  expect((await request('matrix','tables/daily/rows/own',{client_mutation_id:randomUUID(),expected_row_version:'2',data:{owner_actor_id:actors.agent.id}},'agent','PATCH')).code).toBe('immutable_column');
  expect((await put('dup','owner',{note_date:'2026-11-30',body:'dup'},'owner')).status).toBe(422);
  // Revocation: reads become neutral denials and an existing sync cursor must reset.
  const first=await request('matrix','sync',{limit:1},'agent');expect(first.has_more).toBe(true);
  await sql`UPDATE flightdeck_pg_daily_scope_agent_access SET revoked_at=now() WHERE workspace_id=${w.id} AND owner_actor_id=${actors.owner.id} AND agent_actor_id=${actors.agent.id}`;
  expect(await get('own','agent')).toEqual(missing);expect(await list('agent')).toEqual([]);
  expect(await request('matrix','sync',{limit:1,cursor:first.cursor},'agent')).toMatchObject({reset_required:true,rows:[]});
  expect((await put('own','owner',{body:'again'},'agent','2','PATCH')).status).toBe(404);
  expect((await get('own','owner')).row.body).toBe('agent edit');
 });

 test('batch duplicate keys, exact timestamp monotonicity, nullable reset, initial/default, counter overflow and explicit-null foreign keys',async()=>{
  const [{manifest:active}]=await sql`SELECT manifest FROM nstack_app.manifests WHERE workspace_id=${w.id} AND app_npub=${npub('matrix')} AND approved ORDER BY version DESC LIMIT 1`;
  const edge=()=>({profile:'MR',columns:{id:{type:'text',max_len:128},ts:{type:'timestamptz',nullable:true,monotonic:'increase'},st:{type:'text',max_len:4,enum:['a','b'],initial:['a'],default:'a'},cnt:{type:'int',server:'counter'},parent_id:{type:'text',max_len:128,nullable:true}},indexes:[],foreign_keys:[{columns:['parent_id'],table:'board',references:['id'],on_delete:'restrict'}],
   policy:{mode:'container',read:'matrix.task_read',insert:'matrix.task_write',update_own:'matrix.task_write',update_any:'matrix.task_write',delete_own:'matrix.task_write',delete_any:'matrix.task_write'}});
  const bad=edge();bad.columns.st.default='b';
  const stage=(t:any)=>request('matrix','manifest',{expected_manifest_version:active.version,manifest:{...structuredClone(active),version:active.version+1,tables:{...structuredClone(active.tables),edge:t}}},'owner','PUT');
  expect((await stage(bad)).status).toBe(400);
  expect((await stage(edge())).status).toBe(200);expect((await request('matrix','manifest/approve',{manifest_version:active.version+1})).status).toBe(200);
  const row=(key:string,kind:string,v:string,data?:any)=>({table:'edge',key,kind,expected_row_version:v,data,container_id:channel.id});
  const batch=(ops:any[])=>request('matrix','batch',{client_mutation_id:randomUUID(),ops});
  const get=(table:string,key:string)=>request('matrix',`tables/${table}/rows/${key}`,undefined,'owner','GET');
  const [clock0]=await sql`SELECT position::text FROM flightdeck_pg_record_clock WHERE workspace_id=${w.id}`;
  const [receipts0]=await sql`SELECT count(*)::int AS n FROM nstack_app.receipts WHERE workspace_id=${w.id}`;
  expect(await batch([row('e1','insert','0',{ts:'2026-01-01T00:00:00.000002Z'}),row('e1','update','1',{st:'b'})])).toMatchObject({status:400,code:'duplicate_batch_key'});
  expect((await get('edge','e1')).status).toBe(404);
  expect((await sql`SELECT position::text FROM flightdeck_pg_record_clock WHERE workspace_id=${w.id}`)[0]).toEqual(clock0);
  expect((await sql`SELECT count(*)::int AS n FROM nstack_app.receipts WHERE workspace_id=${w.id}`)[0]).toEqual(receipts0);
  // Default initial state applies; microsecond decreases and clearing are refused, equal instants in another zone are not decreases.
  const created=await batch([row('e1','insert','0',{ts:'2026-01-01T00:00:00.000002Z'}),row('e2','insert','0',{})]);expect(created.status,JSON.stringify(created)).toBe(200);
  expect(created.results[1].row).toMatchObject({st:'a',ts:null});
  expect(await batch([row('e1','update','1',{ts:'2026-01-01T00:00:00.000001Z'})])).toMatchObject({status:409,code:'monotonic_violation'});
  expect(await batch([row('e1','update','1',{ts:null})])).toMatchObject({status:409,code:'monotonic_violation'});
  expect((await batch([row('e1','update','1',{ts:'2026-01-01T01:00:00.000002+01:00'})])).status).toBe(200);
  expect(await batch([row('e1','update','2',{ts:'2026-01-01T00:00:00.0000014Z'})])).toMatchObject({status:409,code:'monotonic_violation'});
  expect((await batch([row('e1','update','2',{ts:'2026-01-01T00:00:00.000003Z'})])).status).toBe(200);
  expect((await batch([row('e2','update','1',{ts:'2026-01-01T00:00:00Z'})])).status).toBe(200);
  expect(await batch([row('e3','insert','0',{st:'b'})])).toMatchObject({status:422,code:'invalid_initial_state'});
  // Counter overflow is a neutral conflict, not a database error.
  await sql.begin(async tx=>{await tx.unsafe('SET LOCAL ROLE nstack_app_owner');const [reg]=await tx`SELECT schema_name FROM nstack_app.registrations WHERE workspace_id=${w.id} AND app_npub=${npub('matrix')}`;await tx.unsafe(`UPDATE "${reg.schema_name}".edge SET cnt=2147483647,row_version=row_version+1 WHERE id='e2'`);});
  expect(await batch([row('e2','update','3',{st:'b'})])).toMatchObject({status:409,code:'counter_overflow'});
  // An explicit null clears a foreign key instead of silently keeping the old parent.
  expect((await batch([{table:'board',key:'p1',kind:'insert',expected_row_version:'0',container_id:channel.id,data:{state:'todo',position:900,progress:'0'}}])).status).toBe(200);
  expect((await batch([row('e4','insert','0',{parent_id:'p1'})])).status).toBe(200);
  expect((await get('edge','e4')).row.parent_id).toBe('p1');
  expect(await batch([row('e4','update','1',{parent_id:'missing'})])).toMatchObject({status:422,code:'foreign_key_unavailable'});
  const cleared=await batch([row('e4','update','1',{parent_id:null})]);expect(cleared.status).toBe(200);expect(cleared.results[0].row.parent_id).toBeNull();
 });

 test('owner_or_grant with an app-owned grants table: grantor-only issuance, no re-delegation or self-grant, tombstone revocation resets sync',async()=>{
  const [{manifest:active}]=await sql`SELECT manifest FROM nstack_app.manifests WHERE workspace_id=${w.id} AND app_npub=${npub('matrix')} AND approved ORDER BY version DESC LIMIT 1`;
  const shares=()=>({profile:'MR',columns:{id:{type:'text',max_len:128},grantee_actor_id:{type:'uuid',immutable:true},can_read:{type:'bool'},can_write:{type:'bool'}},indexes:[],policy:{mode:'owner_only'}});
  const entries=()=>({profile:'MR',columns:{id:{type:'text',max_len:128},owner_actor_id:{type:'uuid',immutable:true},body:{type:'text',max_len:256}},indexes:[['owner_actor_id']],policy:{mode:'owner_or_grant',owner_column:'owner_actor_id',grants:{table:'shares',grantee_column:'grantee_actor_id',read_column:'can_read',write_column:'can_write'}}});
  const stage=(version:number,tables:any)=>request('matrix','manifest',{expected_manifest_version:version-1,manifest:{...structuredClone(active),version,tables:{...structuredClone(active.tables),...tables}}},'owner','PUT');
  const v=active.version+1;
  const mutate=(f:(s:any,e:any)=>void)=>{const s=shares(),e=entries();f(s,e);return {shares:s,entries:e};};
  for(const f of [
   (s:any,e:any)=>{s.policy={mode:'container',read:'matrix.task_read',insert:'matrix.task_write'}},
   (s:any)=>{s.columns.grantee_actor_id.nullable=true},(s:any)=>{delete s.columns.grantee_actor_id.immutable},
   (s:any,e:any)=>{delete e.policy.grants.read_column;delete e.policy.grants.write_column},
   (s:any,e:any)=>{e.policy.grants.table='entries'},(s:any,e:any)=>{e.policy.grants.table='absent'},
   (s:any,e:any)=>{e.policy.delegation='daily_scope'},(s:any,e:any)=>{e.policy.grants.read_column='grantee_actor_id'},
   (s:any,e:any)=>{s.foreign_keys=[{columns:['id'],table:'items',references:['id'],on_delete:'restrict'}]},
   (s:any,e:any)=>{e.policy.grants.extra=1},
  ]) expect((await stage(v,mutate(f))).status).toBe(400);
  expect((await stage(v,mutate(()=>{}))).status).toBe(200);expect((await request('matrix','manifest/approve',{manifest_version:v})).status).toBe(200);
  const [binding]=await sql`SELECT bumps_access FROM nstack_app.bindings WHERE workspace_id=${w.id} AND app_npub=${npub('matrix')} AND logical_table='shares'`;expect(binding.bumps_access).toBe(true);
  const [other]=await sql`SELECT bumps_access FROM nstack_app.bindings WHERE workspace_id=${w.id} AND app_npub=${npub('matrix')} AND logical_table='entries'`;expect(other.bumps_access).toBe(false);
  const call=(table:string,key:string,actor:string,data?:any,v='0',method='POST')=>request('matrix',`tables/${table}/rows/${key}`,data===undefined?undefined:{client_mutation_id:randomUUID(),expected_row_version:v,data},actor,method);
  const entry=(key:string,actor:string,owner:string,body:string,v='0',method='POST')=>call('entries',key,actor,method==='PATCH'?{body}:{owner_actor_id:actors[owner].id,body},v,method);
  const share=(key:string,actor:string,grantee:string,read:boolean,write:boolean,v='0',method='POST')=>call('shares',key,actor,method==='PATCH'?{can_read:read,can_write:write}:{grantee_actor_id:actors[grantee].id,can_read:read,can_write:write},v,method);
  const read=(table:string,key:string,actor:string)=>call(table,key,actor,undefined,'0','GET');
  const list=async(actor:string)=>(await request('matrix','tables/entries/query',{},actor)).rows.map((r:any)=>r.id);
  const missing=await read('entries','absent','member');
  expect((await entry('e1','owner','owner','mine')).status).toBe(200);
  expect(await read('entries','e1','agent')).toEqual(missing);
  // Self-grant refused; a grant by a non-owner never reaches the owner's records and delegates cannot re-delegate.
  expect(await share('self','owner','owner',true,true)).toMatchObject({status:422,code:'self_grant'});
  expect((await share('m1','member','agent',true,true)).status).toBe(200);
  expect(await read('entries','e1','agent')).toEqual(missing);
  expect((await share('s1','owner','agent',true,false)).status).toBe(200);
  expect((await read('entries','e1','agent')).row.body).toBe('mine');expect(await list('agent')).toEqual(['e1']);
  expect((await entry('e1','agent','owner','x','1','PATCH')).status).toBe(404);
  expect((await share('re','agent','member',true,true)).status).toBe(200);
  expect(await read('entries','e1','member')).toEqual(missing);expect(await list('member')).toEqual([]);
  // Grant rows themselves are private to the grantor.
  expect(await read('shares','s1','agent')).toEqual(missing);expect((await read('shares','s1','owner')).row.grantee_actor_id).toBe(actors.agent.id);
  // Upgrade the same grant to write; provenance and immutable owner hold.
  expect((await share('s1','owner','agent',true,true,'1','PATCH')).row.row_version).toBe('2');
  const edited=await entry('e1','agent','owner','agent edit','1','PATCH');expect(edited.row).toMatchObject({body:'agent edit',created_by_actor_id:actors.owner.id,updated_by_actor_id:actors.agent.id});
  expect((await entry('e2','agent','owner','by agent')).row).toMatchObject({created_by_actor_id:actors.agent.id,owner_actor_id:actors.owner.id});
  expect((await entry('e3','agent','reader','forged')).status).toBe(404);
  // Revocation by tombstone: neutral denial immediately and cached sync state must reset.
  const first=await request('matrix','sync',{limit:1},'agent');expect(first.has_more).toBe(true);
  const revoked=await request('matrix','tables/shares/rows/s1',{client_mutation_id:randomUUID(),expected_row_version:'2'},'owner','DELETE');expect(revoked.row.deleted_at).toBeTruthy();
  expect(await read('entries','e1','agent')).toEqual(missing);expect(await list('agent')).toEqual([]);
  expect(await request('matrix','sync',{limit:1,cursor:first.cursor},'agent')).toMatchObject({reset_required:true,rows:[]});
  expect((await entry('e1','agent','owner','again','2','PATCH')).status).toBe(404);
  expect((await read('entries','e1','owner')).row.body).toBe('agent edit');
  // A fresh grant id restores access.
  expect((await share('s2','owner','agent',true,false)).status).toBe(200);expect(await list('agent')).toEqual(['e1','e2']);
 });

 test('release import preserves provenance exactly, is idempotent, atomic and never overwrites',async()=>{
  const ownerSql=postgres(process.env.NSTACK_APP_DATA_PROVISIONER_URL!,{max:1,onnotice:()=>{}});
  const runtimeSql=postgres(process.env.NSTACK_APP_DATA_RUNTIME_URL!,{max:1,onnotice:()=>{}});
  try {
   const migration=randomUUID(),target=(table:string,id=migration)=>({workspace_id:w.id,app_npub:npub('matrix'),logical_table:table,migration_id:id});
   const item=(id:string,extra:any={})=>({id,title:'Historic '+id,container_id:channel.id,created_at:'2024-01-02T03:04:05.123456Z',created_by_actor_id:actors.agent.id,updated_at:'2024-02-03T04:05:06.654321Z',updated_by_actor_id:actors.owner.id,row_version:'47',...extra});
   const run=(table:string,rows:any[],id=migration,conn:any=ownerSql)=>conn.begin((tx:any)=>importRows(tx,target(table,id),rows));
   const [before]=await sql`SELECT (SELECT count(*) FROM nstack_app.imports)::int AS n, (SELECT position::text FROM flightdeck_pg_record_clock WHERE workspace_id=${w.id}) AS p`;
   // Rejections leave nothing behind, including earlier valid rows of the same call.
   const bad:[string,any,string][]=[
    ['missing created_at',(()=>{const i=item('x1');delete (i as any).created_at;return i;})(),'missing_provenance:created_at'],
    ['missing updater',(()=>{const i=item('x2');delete (i as any).updated_by_actor_id;return i;})(),'missing_provenance:updated_by_actor_id'],
    ['unknown actor',item('x3',{created_by_actor_id:randomUUID()}),'unknown_actor'],
    ['unknown container',item('x4',{container_id:randomUUID()}),'unknown_container'],
    ['foreign workspace',item('x5',{workspace_id:randomUUID()}),'foreign_workspace_row'],
    ['bad version',item('x6',{row_version:'0'}),'bad_row_version'],
    ['bad timestamp',item('x7',{created_at:'yesterday'}),'bad_timestamp:created_at'],
    ['unknown field',item('x8',{extra_field:1}),'invalid_fields'],
    ['missing container',(()=>{const i=item('x9');delete (i as any).container_id;return i;})(),'bad_container'],
    ['bad enum-free text',item('x10',{title:'t'.repeat(500)}),'bad_text'],
   ];
   for(const [label,image,code] of bad) await expect(run('items',[item('ok-before'),image]),label).rejects.toMatchObject({code});
   await expect(run('items',[item('h1')],migration,runtimeSql)).rejects.toBeDefined();
   expect((await sql`SELECT count(*)::int AS n FROM nstack_app.imports`)[0].n).toBe(before.n);
   // Exact provenance, tombstones and actor-keyed rows.
   const tomb=item('h2',{deleted_at:'2024-03-04T05:06:07.000001Z',row_version:'5'});
   expect(await run('items',[item('h1'),tomb])).toEqual({inserted:2,replayed:0,tombstones:1});
   const marks=(a:string,note:string)=>({id:'thread',note,container_id:channel.id,created_at:'2024-01-01T00:00:00.000001Z',created_by_actor_id:actors[a].id,updated_at:'2024-01-01T00:00:00.000009Z',updated_by_actor_id:actors[a].id,row_version:'3'});
   expect(await run('marks',[marks('owner','n-owner'),marks('agent','n-agent')])).toMatchObject({inserted:2});
   const got=await request('matrix','tables/items/rows/h1',undefined,'owner','GET');
   expect(got.row).toMatchObject({row_version:'47',created_at:'2024-01-02T03:04:05.123456+00:00',updated_at:'2024-02-03T04:05:06.654321+00:00',created_by_actor_id:actors.agent.id,updated_by_actor_id:actors.owner.id});
   expect((await request('matrix','tables/items/rows/h2',undefined,'owner','GET')).status).toBe(404);
   const [journal]=await sql`SELECT operation FROM flightdeck_pg_record_journal WHERE workspace_id=${w.id} AND app_npub=${npub('matrix')} AND logical_table='items' AND id='h2'`;expect(journal.operation).toBe('delete');
   expect((await request('matrix','tables/marks/rows/thread',undefined,'owner','GET')).row.note).toBe('n-owner');
   const [reg]=await sql`SELECT schema_name FROM nstack_app.registrations WHERE workspace_id=${w.id} AND app_npub=${npub('matrix')}`;
   expect((await sql.unsafe(`SELECT note FROM "${reg.schema_name}".marks WHERE id='thread' ORDER BY note`)).map((r:any)=>r.note)).toEqual(['n-agent','n-owner']);
   const recovered=await request('matrix','sync',{limit:200},'owner');
   expect(recovered.rows.some((r:any)=>r.logical_table==='items'&&r.id==='h1'&&r.row.row_version==='47')).toBe(true);expect(recovered.rows.some((r:any)=>r.logical_table==='items'&&r.id==='h2')).toBe(false);
   // The next live write continues the imported version line under CAS.
   const next=await request('matrix','tables/items/rows/h1',{client_mutation_id:randomUUID(),expected_row_version:'47',data:{title:'Live edit'}},'owner','PATCH');expect(next.row?.row_version,JSON.stringify(next)).toBe('48');
   // Idempotent replay and non-overwrite: identical images skip, any difference or other migration conflicts, live rows are never touched.
   expect(await run('items',[item('h1'),tomb])).toEqual({inserted:0,replayed:2,tombstones:0});
   await expect(run('items',[item('h1',{title:'Changed'})])).rejects.toMatchObject({code:'import_conflict'});
   await expect(run('items',[item('h1')],randomUUID())).rejects.toMatchObject({code:'import_conflict'});
   expect((await request('matrix','tables/items/rows/live',{client_mutation_id:randomUUID(),expected_row_version:'0',data:{title:'Live'},container_id:channel.id},'owner')).status).toBe(200);
   await expect(run('items',[item('live')])).rejects.toMatchObject({code:'import_target_row_exists'});
   expect((await request('matrix','tables/items/rows/live',undefined,'owner','GET')).row.title).toBe('Live');
  } finally {await ownerSql.end();await runtimeSql.end();}
 });
});
describe('real-volume snapshot recovery',()=>{
 const label='volume',VIEW=4121,PINS=380,ORDERS=250,AGENT_VIEW=300;
 const env=(name:string,value?:string)=>{if(value===undefined)delete process.env[name];else process.env[name]=value;};
 const ROWS='NSTACK_APP_DATA_SNAPSHOT_MAX_ROWS',BYTES='NSTACK_APP_DATA_SNAPSHOT_MAX_BYTES';
 const imageFetches=async()=>{
  try{const [r]=await sql`SELECT COALESCE(sum(calls),0)::int AS n FROM pg_stat_statements WHERE query LIKE 'SELECT logical_table,id,row,canonical_key,acl_context FROM flightdeck_pg_record_current%'`;return r.n as number;}catch{return null;}
 };
 const drain=async(first:any,actor:string,between?:(page:number)=>Promise<void>,limit=200)=>{
  let page=first,rows=[...first.rows],pages=1;
  while(page.has_more){if(between)await between(pages);page=await request(label,'sync',{limit,cursor:page.cursor},actor);expect(page.status,JSON.stringify(page)).toBe(200);rows.push(...page.rows);if(++pages>200)throw new Error('snapshot did not terminate');}
  return {rows,pages,last:page};
 };
 const key=(r:any)=>r.logical_table+':'+r.id;
 // Rows the actor may read, computed from SQL truth rather than through the API under test.
 const visibleTo=async(actor:string)=>(await sql.unsafe(`SELECT logical_table||':'||id AS k FROM flightdeck_pg_record_current WHERE workspace_id=$1 AND app_npub=$2 AND (logical_table='pins' OR row->>'created_by_actor_id'=$3) ORDER BY 1`,[w.id,npub(label),actors[actor].id])).map((r:any)=>r.k);
 const ownKeys=(rows:any[],actor:string)=>{for(const r of rows)if(r.logical_table!=='pins'){
  expect(r.row.created_by_actor_id).toBe(actors[actor].id);expect(r.canonical_key).toEqual({id:r.row.id,actor_id:actors[actor].id});expect(r.id).toBe(actors[actor].id+'/'+r.row.id);}};
 beforeAll(async()=>{
  await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${npub('owner')},${npub(label)},${label},${npub('owner')})`;
  // Earlier suites revoke or cascade-delete the agent's channel grants; give it the read access this suite exercises.
  for(const p of ['file.read','file.write','channel.read'])await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id) VALUES(${w.id},'actor',${actors.agent.id},'channel',${channel.id},${p},${actors.owner.id})`;
  expect((await request(label,'registration',{})).status).toBe(200);
  const m={version:1,app_slug:label,verbs:{[label+'.read']:'file.read',[label+'.write']:'file.write'},tables:{
   view_states:{profile:'MR',key_scope:'actor',columns:{id:{type:'text',max_len:128},state:{type:'text',max_len:512}},indexes:[],policy:{mode:'owner_only'}},
   orders:{profile:'MR',key_scope:'actor',columns:{id:{type:'text',max_len:128},position:{type:'int'}},indexes:[],policy:{mode:'owner_only'}},
   pins:{profile:'MR',columns:{id:{type:'text',max_len:128},label:{type:'text',max_len:128}},indexes:[],policy:{mode:'container',read:label+'.read',insert:label+'.write'}}}};
  expect((await request(label,'manifest',{expected_manifest_version:0,manifest:m},'owner','PUT')).status).toBe(200);
  expect((await request(label,'manifest/approve',{manifest_version:1})).status).toBe(200);
  const ownerSql=postgres(process.env.NSTACK_APP_DATA_PROVISIONER_URL!,{max:1,onnotice:()=>{}});
  try {
   const migration=randomUUID(),target=(table:string)=>({workspace_id:w.id,app_npub:npub(label),logical_table:table,migration_id:migration});
   const image=(id:string,extra:any,who='owner')=>({id,created_at:'2024-01-02T03:04:05.123456Z',created_by_actor_id:actors[who].id,updated_at:'2024-02-03T04:05:06.654321Z',updated_by_actor_id:actors[who].id,row_version:'3',...extra});
   const load=async(table:string,images:any[])=>{for(let i=0;i<images.length;i+=500)await ownerSql.begin((tx:any)=>importRows(tx,target(table),images.slice(i,i+500)));};
   await load('view_states',Array.from({length:VIEW},(_,i)=>image('vs-'+String(i).padStart(5,'0'),{state:'viewed '+i+' '+'x'.repeat(64)})));
   // Plain ids deliberately collide across actors: actor-keyed identity is (actor,id), never id alone.
   await load('view_states',Array.from({length:AGENT_VIEW},(_,i)=>image('vs-'+String(i).padStart(5,'0'),{state:'agent view '+i},'agent')));
   await load('orders',Array.from({length:ORDERS},(_,i)=>image('ord-'+String(i).padStart(4,'0'),{position:i})));
   await load('pins',Array.from({length:PINS},(_,i)=>image('pin-'+String(i).padStart(4,'0'),{label:'Pin '+i,container_id:channel.id})));
  } finally {await ownerSql.end();}
 },120000);
 afterAll(()=>{env(ROWS);env(BYTES);});

 test('default ceiling still refuses a 5,051-row actor-keyed app before any row image is read, with honest limits in the body',async()=>{
  env(ROWS);env(BYTES);if(external)return;
  const before=await imageFetches(),[snaps]=await sql`SELECT count(*)::int AS n FROM nstack_app.snapshots WHERE workspace_id=${w.id} AND app_npub=${npub(label)}`;
  const refused=await request(label,'sync',{limit:200});
  expect(refused).toMatchObject({status:413,code:'snapshot_limit',limits:{max_rows:2000,max_bytes:8_000_000},reason:'rows'});
  expect(refused.observed.rows_at_least).toBe(2001);
  expect(refused.rows).toBeUndefined();
  expect((await sql`SELECT count(*)::int AS n FROM nstack_app.snapshots WHERE workspace_id=${w.id} AND app_npub=${npub(label)}`)[0].n).toBe(snaps.n);
  // Where pg_stat_statements is available the image-fetch statement must not have executed at all.
  if(before!==null)expect(await imageFetches()).toBe(before);
 });
 test('byte ceiling is enforced from SQL metadata even when the row ceiling would admit the snapshot',async()=>{
  if(external)return;
  env(ROWS,'10000');env(BYTES,'65536');
  try{
   const before=await imageFetches();
   const refused=await request(label,'sync',{limit:200});
   expect(refused).toMatchObject({status:413,code:'snapshot_limit',reason:'bytes',limits:{max_rows:10000,max_bytes:65536}});
   if(before!==null)expect(await imageFetches()).toBe(before);
  }finally{env(ROWS);env(BYTES);}
 });
 test.each(['abc','0','-1','2e3','10001',' 5','5 ','1,000','0x10','99999999999'])('unsafe row ceiling %p fails closed rather than clamping',async bad=>{
  if(external)return;
  env(ROWS,bad);
  try{expect(await request(label,'sync',{limit:10})).toMatchObject({status:503,code:'app_data_bad_config'});}finally{env(ROWS);}
 });
 test.each(['abc','0','65535','8388609','8e6','-8'])('unsafe byte ceiling %p fails closed',async bad=>{
  if(external)return;
  env(BYTES,bad);
  try{expect(await request(label,'sync',{limit:10})).toMatchObject({status:503,code:'app_data_bad_config'});}finally{env(BYTES);}
 });
 test('configured 10,000-row ceiling recovers every authorized row across pages under concurrent same-app writes via delta',async()=>{
  if(external)return;
  env(ROWS,'10000');
  try{
   const expected=await visibleTo('owner');
   expect(expected.length).toBe(VIEW+PINS+ORDERS);
   const first=await request(label,'sync',{limit:200});expect(first.status,JSON.stringify(first)).toBe(200);expect(first.phase).toBe('snapshot');
   const [stored]=await sql`SELECT jsonb_array_length(rows)::int AS n,octet_length(rows::text)::int AS bytes FROM nstack_app.snapshots WHERE workspace_id=${w.id} AND app_npub=${npub(label)} AND actor_id=${actors.owner.id} ORDER BY expires_at DESC LIMIT 1`;
   expect(stored.n).toBe(expected.length);expect(stored.bytes).toBeLessThan(8_388_608);
   const writes:string[]=[];
   const drained=await drain(first,'owner',async page=>{
    // Same-app writes while pages are still being served: insert, update and tombstone one row each.
    if(page===2){
     expect((await request(label,'tables/view_states/rows/vs-new-1',{client_mutation_id:randomUUID(),expected_row_version:'0',data:{state:'inserted during snapshot'}})).status).toBe(200);writes.push('view_states:vs-new-1');
     expect((await request(label,'tables/view_states/rows/vs-00001',{client_mutation_id:randomUUID(),expected_row_version:'3',data:{state:'edited during snapshot'}},'owner','PATCH')).status).toBe(200);writes.push('view_states:vs-00001');
     expect((await request(label,'tables/orders/rows/ord-0001',{client_mutation_id:randomUUID(),expected_row_version:'3'},'owner','DELETE')).status).toBe(200);writes.push('orders:ord-0001');
    }
   });
   expect(drained.pages).toBeGreaterThanOrEqual(24);
   const seen=drained.rows.map(key);
   expect(new Set(seen).size).toBe(seen.length);          // no duplicates, including colliding plain ids across actors
   ownKeys(drained.rows,'owner');expect(seen.some(k=>k.includes(actors.agent.id))).toBe(false);
   expect([...seen].sort()).toEqual(expected);            // no omissions, nothing post-p0
   expect(drained.rows.find((r:any)=>r.row.id==='vs-00001').row.state).not.toBe('edited during snapshot');
   const delta=await drain(await request(label,'sync',{cursor:drained.last.cursor,limit:200}),'owner');
   expect(delta.rows.map((r:any)=>r.operation+':'+key(r)).sort()).toEqual([`delete:orders:${actors.owner.id}/ord-0001`,`upsert:view_states:${actors.owner.id}/vs-00001`,`upsert:view_states:${actors.owner.id}/vs-new-1`]);
   expect(delta.rows.find((r:any)=>r.row.id==='vs-00001').row.state).toBe('edited during snapshot');
  }finally{env(ROWS);}
 });
 test('authorization: agent sees shared pins and only its own personal rows, outsider nothing, revocation mid-snapshot returns no cached payload',async()=>{
  if(external)return;
  env(ROWS,'10000');
  try{
   const first=await request(label,'sync',{limit:100},'agent');expect(first.status).toBe(200);
   const all=await drain(first,'agent');
   // Agent: shared pins plus only its own 300 colliding-id view states; none of the owner's 4,121.
   expect(all.rows.length).toBe(PINS+AGENT_VIEW);ownKeys(all.rows,'agent');
   expect(all.rows.map(key).sort()).toEqual(await visibleTo('agent'));
   expect(new Set(all.rows.map((r:any)=>r.logical_table+':'+r.row.id)).size).toBe(all.rows.length);
   expect((await request(label,'sync',{limit:100},'outsider')).status).toBe(404);
   // member has no channel grant: an authorized but empty snapshot, never owner_only rows.
   expect((await request(label,'sync',{limit:100},'member')).rows).toEqual([]);
   // The agent's own same-id row is addressable by plain id and cannot touch the owner's.
   expect((await request(label,'tables/view_states/rows/vs-00001',undefined,'agent','GET')).row.state).toBe('agent view 1');
   const partial=await request(label,'sync',{limit:50},'agent');expect(partial.has_more).toBe(true);
   await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${w.id} AND principal_actor_id=${actors.agent.id} AND permission='file.read'`;
   try{expect(await request(label,'sync',{limit:50,cursor:partial.cursor},'agent')).toMatchObject({reset_required:true,rows:[]});
    // A fresh snapshot after revocation yields nothing of the app either.
    expect((await request(label,'sync',{limit:100},'agent')).rows.map((r:any)=>r.logical_table).filter((t:string)=>t==='pins')).toEqual([]);
   }finally{await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=NULL WHERE workspace_id=${w.id} AND principal_actor_id=${actors.agent.id} AND permission='file.read'`;}
  }finally{env(ROWS);}
 });
 test('per-actor quota of 16 and one-hour expiry are unchanged at the larger ceiling; installer is idempotent over the relaxed check',async()=>{
  if(external)return;
  const [c]=await sql`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid='nstack_app.snapshots'::regclass AND contype='c'`;
  expect(c.def).toContain('10000');
  const [{ttl}]=await sql`SELECT extract(epoch FROM (expires_at-now()))::int AS ttl FROM nstack_app.snapshots WHERE workspace_id=${w.id} AND app_npub=${npub(label)} ORDER BY expires_at DESC LIMIT 1`;expect(ttl).toBeLessThanOrEqual(3600);expect(ttl).toBeGreaterThan(3500);
  const again=Bun.spawnSync(['bun','scripts/app-data-install.ts'],{env:{...process.env,NSTACK_APP_DATA_INSTALL_URL:url},stdout:'pipe',stderr:'pipe'});expect(again.exitCode,again.stderr.toString()).toBe(0);
  expect((await sql`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid='nstack_app.snapshots'::regclass AND contype='c'`)[0].n).toBe(1);
  // The database backstop still refuses a payload over the hard row bound.
  await expect(sql`SELECT nstack_app.save_snapshot(${w.id},${npub('notes')},${actors.agent.id},(SELECT jsonb_agg(i) FROM generate_series(1,10001) i))`).rejects.toBeDefined();
 });
});
describe('actor-scoped references between actor-keyed tables',()=>{
 const label='refs';
 const op=(table:string,key:string,kind:string,v:string,data?:any)=>({table,key,kind,expected_row_version:v,...data?{data}:{}});
 const batch=(ops:any[],actor='owner')=>request(label,'batch',{client_mutation_id:randomUUID(),ops},actor);
 const manifest=(fk=true)=>({version:1,app_slug:label,verbs:{},tables:{
  subscriptions:{profile:'MR',key_scope:'actor',columns:{id:{type:'text',max_len:128},url:{type:'text',max_len:256}},indexes:[],policy:{mode:'owner_only'}},
  states:{profile:'MR',key_scope:'actor',columns:{id:{type:'text',max_len:128},subscription_id:{type:'text',max_len:128},seen:{type:'int'}},indexes:[],
   ...fk?{foreign_keys:[{columns:['subscription_id'],table:'subscriptions',references:['id'],on_delete:'restrict'}]}:{},policy:{mode:'owner_only'}}}});
 beforeAll(async()=>{
  await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${npub('owner')},${npub(label)},${label},${npub('owner')})`;
  expect((await request(label,'registration',{})).status).toBe(200);
  expect((await request(label,'manifest',{expected_manifest_version:0,manifest:manifest()},'owner','PUT')).status).toBe(200);
  expect((await request(label,'manifest/approve',{manifest_version:1})).status).toBe(200);
 });
 test('mixed global/actor references and cross-table scope escapes stay rejected at validation',async()=>{
  const mixed:any=manifest();mixed.tables.states.key_scope=undefined;
  expect((await request(label,'manifest',{expected_manifest_version:1,manifest:mixed},'owner','PUT')).status).toBe(400);
  const reverse:any=manifest();reverse.tables.subscriptions.key_scope=undefined;
  expect((await request(label,'manifest',{expected_manifest_version:1,manifest:reverse},'owner','PUT')).status).toBe(400);
 });
 test('database enforces a same-actor composite reference; plain ids collide freely across actors',async()=>{
  const [reg]=await sql`SELECT schema_name FROM nstack_app.registrations WHERE workspace_id=${w.id} AND app_npub=${npub(label)}`;
  const [fk]=await sql`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid=(${reg.schema_name+'.states'})::regclass AND contype='f'`;
  expect(fk.def).toBe('FOREIGN KEY (subscription_id, created_by_actor_id) REFERENCES '+reg.schema_name+'.subscriptions(id, created_by_actor_id) ON DELETE RESTRICT');
  const mk=(table:string,key:string,data:any,actor='owner')=>request(label,`tables/${table}/rows/${key}`,{client_mutation_id:randomUUID(),expected_row_version:'0',data},actor);
  // Missing parent and another actor's parent with the same plain id are both unavailable.
  expect((await mk('states','st-x',{subscription_id:'feed',seen:1})).status).toBe(422);
  expect((await mk('subscriptions','feed',{url:'https://agent.example/feed'},'agent')).status).toBe(200);
  expect(await mk('states','st-x',{subscription_id:'feed',seen:1})).toMatchObject({status:422,code:'foreign_key_unavailable'});
  expect((await mk('subscriptions','feed',{url:'https://owner.example/feed'})).status).toBe(200);
  expect((await mk('states','st-x',{subscription_id:'feed',seen:1})).status).toBe(200);
  expect((await mk('states','st-x',{subscription_id:'feed',seen:7},'agent')).status).toBe(200);
  // The physical constraint backs the service check: a forged cross-actor image is refused by the database itself.
  const ownerSql=postgres(process.env.NSTACK_APP_DATA_PROVISIONER_URL!,{max:1,onnotice:()=>{}});
  try{await expect(ownerSql.unsafe(`INSERT INTO ${reg.schema_name}.states(id,workspace_id,created_by_actor_id,updated_by_actor_id,subscription_id,seen,row_version,created_at,updated_at) VALUES('forged',$1,$2,$2,'only-agent-has',1,1,now(),now())`,[w.id,actors.owner.id])).rejects.toMatchObject({code:'23503'});}finally{await ownerSql.end();}
 });
 test('subscription and state are created atomically; a failing op leaves neither',async()=>{
  const ok=await batch([op('subscriptions','atomic','insert','0',{url:'https://a.example'}),op('states','atomic-state','insert','0',{subscription_id:'atomic',seen:0})]);
  expect(ok.status,JSON.stringify(ok)).toBe(200);expect(ok.results).toHaveLength(2);
  const bad=await batch([op('subscriptions','rolled-back','insert','0',{url:'https://b.example'}),op('states','orphan','insert','0',{subscription_id:'does-not-exist',seen:0})]);
  expect(bad).toMatchObject({status:422,code:'foreign_key_unavailable'});
  expect((await request(label,'tables/subscriptions/rows/rolled-back',undefined,'owner','GET')).status).toBe(404);
 });
 test('removing a subscription is restricted while live state references it, and atomic when children go first',async()=>{
  expect(await request(label,'tables/subscriptions/rows/atomic',{client_mutation_id:randomUUID(),expected_row_version:'1'},'owner','DELETE')).toMatchObject({status:409,code:'foreign_key_in_use'});
  // Another actor's same-id live child does not block this actor, and this actor's deletion never touches theirs.
  const gone=await batch([op('states','atomic-state','delete','1'),op('subscriptions','atomic','delete','1')]);expect(gone.status,JSON.stringify(gone)).toBe(200);
  expect(await request(label,'tables/states/rows/new-ref',{client_mutation_id:randomUUID(),expected_row_version:'0',data:{subscription_id:'atomic',seen:0}})).toMatchObject({status:422,code:'foreign_key_unavailable'});
  // A failed ordering (parent first) rolls the whole batch back and both rows stay live.
  expect((await batch([op('subscriptions','pair','insert','0',{url:'https://p.example'}),op('states','pair-state','insert','0',{subscription_id:'pair',seen:0})])).status).toBe(200);
  expect((await batch([op('subscriptions','pair','delete','1'),op('states','pair-state','delete','1')])).code).toBe('foreign_key_in_use');
  expect((await request(label,'tables/states/rows/pair-state',undefined,'owner','GET')).row.deleted_at).toBeNull();
  expect((await request(label,'tables/subscriptions/rows/pair',undefined,'owner','GET')).row.deleted_at).toBeNull();
 });
 test('both families recover through sync with actor-qualified canonical keys',async()=>{
  const sync=await request(label,'sync',{limit:200},'agent');expect(sync.status).toBe(200);
  expect(sync.rows.map((r:any)=>r.logical_table+':'+r.row.id).sort()).toEqual(['states:st-x','subscriptions:feed']);
  expect(sync.rows.every((r:any)=>r.canonical_key.actor_id===actors.agent.id&&r.row.created_by_actor_id===actors.agent.id)).toBe(true);
 });
});
describe('actor-keyed unique list that already names the owner column',()=>{
 const label='ownerkey';
 const manifest={version:1,app_slug:label,verbs:{},tables:{marks:{profile:'MR',key_scope:'actor',columns:{id:{type:'text',max_len:128},kind:{type:'text',max_len:16},ref:{type:'text',max_len:64}},indexes:[],unique:[['created_by_actor_id','kind','ref']],policy:{mode:'owner_only'}}}};
 const mk=(key:string,data:any,actor='owner')=>request(label,`tables/marks/rows/${key}`,{client_mutation_id:randomUUID(),expected_row_version:'0',data},actor);
 test('compiles one personal unique constraint (the owner column is listed once), approval succeeds and the key stays per actor',async()=>{
  await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${npub('owner')},${npub(label)},${label},${npub('owner')})`;
  expect((await request(label,'registration',{})).status).toBe(200);
  expect((await request(label,'manifest',{expected_manifest_version:0,manifest},'owner','PUT')).status).toBe(200);
  expect(await request(label,'manifest/approve',{manifest_version:1})).toMatchObject({status:200,approved:true});
  const [reg]=await sql`SELECT schema_name FROM nstack_app.registrations WHERE workspace_id=${w.id} AND app_npub=${npub(label)}`;
  const defs=await sql`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid=(${reg.schema_name+'.marks'})::regclass AND contype='u'`;
  expect(defs.map((d:any)=>d.def)).toEqual(['UNIQUE (created_by_actor_id, kind, ref) DEFERRABLE INITIALLY DEFERRED']);
  expect((await mk('a',{kind:'thread',ref:'r1'})).status).toBe(200);
  expect((await mk('a',{kind:'thread',ref:'r1'},'agent')).status).toBe(200);
  expect((await mk('b',{kind:'thread',ref:'r1'})).status).not.toBe(200);
  expect((await mk('c',{kind:'thread',ref:'r2'})).status).toBe(200);
 });
});
describe('read-only capabilities status',()=>{
 const label='caps';
 const counts=async()=>(await sql`SELECT (SELECT count(*) FROM nstack_app.manifests)::int AS m,(SELECT count(*) FROM nstack_app.registrations)::int AS r,(SELECT count(*) FROM nstack_app.bindings)::int AS b,(SELECT position::text FROM flightdeck_pg_record_clock WHERE workspace_id=${w.id}) AS p`)[0];
 test('distinguishes not-installed 404 from neutral denial and transient 503, mutates nothing',async()=>{
  await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${npub('owner')},${npub(label)},${label},${npub('owner')})`;
  const before=await counts();
  expect(await request(label,'capabilities',undefined,'owner','GET')).toMatchObject({status:404,code:'not_installed'});
  expect(await request(label,'capabilities',undefined,'outsider','GET')).toMatchObject({status:404,code:'unavailable'});
  expect((await request(label,'registration',{})).status).toBe(200);
  expect((await request(label,'manifest',{expected_manifest_version:0,manifest:{version:1,app_slug:label,verbs:{},tables:{notes:{profile:'MR',key_scope:'actor',columns:{id:{type:'text',max_len:64},body:{type:'text',max_len:64,nullable:true}},indexes:[],policy:{mode:'owner_only'}}}}},'owner','PUT')).status).toBe(200);
  // Staged but not approved is still not installed; GET never approves or compiles.
  expect(await request(label,'capabilities',undefined,'owner','GET')).toMatchObject({status:404,code:'not_installed'});
  expect((await request(label,'manifest/approve',{manifest_version:1})).status).toBe(200);
  const caps=await request(label,'capabilities',undefined,'member','GET');
  expect(caps).toMatchObject({status:200,contract:'app-data-v5',app_slug:label,manifest_version:'1',ready:true});
  expect(caps.manifest_sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(caps.tables).toEqual([{name:'notes',profile:'MR',key_scope:'actor',policy_mode:'owner_only',columns:{id:{type:'text',nullable:false},body:{type:'text',nullable:true}},foreign_keys:[],binding:{state:'active',verified:true}}]);
  expect(caps.limits.snapshot).toEqual({max_rows:2000,max_bytes:8_000_000,hard_max_rows:10000,per_actor_quota:16,expiry_seconds:3600});
  expect(JSON.stringify(caps)).not.toContain('created_by_actor_id');
  const after=await counts();expect(after).toEqual({...before,m:before.m+1,r:before.r+1,b:before.b+1});
  expect((await counts()).p).toBe(after.p);
  // Non-GET and non-JSON verbs are not capabilities routes.
  expect((await request(label,'capabilities',{},'owner','POST')).status).toBe(404);
 });
 test('reports configured limits, real drift, and fails closed on unsafe configuration',async()=>{
  if(external)return;
  process.env.NSTACK_APP_DATA_SNAPSHOT_MAX_ROWS='10000';
  try{expect((await request(label,'capabilities',undefined,'owner','GET')).limits.snapshot.max_rows).toBe(10000);
   process.env.NSTACK_APP_DATA_SNAPSHOT_MAX_ROWS='lots';
   expect(await request(label,'capabilities',undefined,'owner','GET')).toMatchObject({status:503,code:'app_data_bad_config'});
  }finally{delete process.env.NSTACK_APP_DATA_SNAPSHOT_MAX_ROWS;}
  const [b]=await sql`SELECT schema_name,physical_table FROM nstack_app.bindings WHERE workspace_id=${w.id} AND app_npub=${npub(label)}`;
  await sql.unsafe(`CREATE TRIGGER second_emitter AFTER INSERT OR UPDATE ON "${b.schema_name}"."${b.physical_table}" FOR EACH ROW EXECUTE FUNCTION nstack_app.capture('owner_only')`);
  try{const drift=await request(label,'capabilities',undefined,'owner','GET');expect(drift).toMatchObject({status:200,ready:false});expect(drift.tables[0].binding).toEqual({state:'active',verified:false});}
  finally{await sql.unsafe(`DROP TRIGGER second_emitter ON "${b.schema_name}"."${b.physical_table}"`);}
  expect((await request(label,'capabilities',undefined,'owner','GET')).ready).toBe(true);
 });
});
test.skipIf(!!external)('Ambulando designation replaces agent grants and invalidates sync independently of routines',async()=>{
 const {enableInMemoryStorageForTest,resetInMemoryStorageForTest,writeAuthorizedStorageBytes}=await import('../src/services/storage');
 const {createFlightDeckPgFile}=await import('../src/services/flightdeck-pg-api');
 const app='routing', owner_id=actors.owner.id;
 await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${npub('owner')},${npub(app)},'ambulando',${npub('owner')})`;
 const id={type:'text',max_len:128},ref={type:'uuid',immutable:true};
 const personal=(write=true)=>({profile:'MR',columns:{id,owner_id:ref},indexes:[],policy:{mode:'owner_or_grant',owner_column:'owner_id',
   grants:{table:'agent_grants',grantee_column:'grantee_id',read_column:'can_read',...(write?{write_column:'can_write'}:{})}}});
 const tables={...JSON.parse(readFileSync(new URL('./fixtures/ambulando-agent-tables-v7.json',import.meta.url),'utf8')),
   agent_remote_events:JSON.parse(readFileSync(new URL("../docs/contract/agent_remote_events.json",import.meta.url),"utf8")),
   routine_trigger_consents:personal()};
 expect(await request(app,'registration',{})).toMatchObject({status:200});
 expect(await request(app,'manifest',{expected_manifest_version:0,manifest:{version:1,app_slug:'ambulando',verbs:{},tables}},'owner','PUT')).toMatchObject({status:200});
 expect(await request(app,'manifest/approve',{manifest_version:1})).toMatchObject({status:200});
 const target={workspace_id:w.id,app_npub:npub(app),logical_table:'agent_remote_events',migration_id:randomUUID()};
 const [binding]=await sql`SELECT * FROM nstack_app.bindings WHERE workspace_id=${w.id} AND app_npub=${npub(app)} AND logical_table='agent_remote_events'`;
 await sql.unsafe(`CREATE TABLE public.remote_source (LIKE "${binding.schema_name}"."${binding.physical_table}" INCLUDING ALL)`);
 await expect(sql.begin(tx=>adoptIdentityTable(tx as any,{...target,schema:'public',table:'remote_source'})))
   .rejects.toMatchObject({code:'approval_adoption_forbidden'});
 await expect(sql.begin(tx=>importRows(tx as any,target,[{}]))).rejects.toMatchObject({code:'approval_import_forbidden'});
 const insert=(table:string,key:string,actor='agent',data:any={owner_id})=>request(app,`tables/${table}/rows/${key}`,{client_mutation_id:randomUUID(),expected_row_version:'0',data},actor);
 const list=()=>request(app,'tables/agent_machines/query',{},'agent');
 const mac=randomUUID(),binding_id=randomUUID(),agent_id=randomUUID(),root=randomUUID();
 const machine=(binding_id:string,offered:boolean)=>({owner_id,binding_id,payload:{schema:'ambulando.agent-machine.v1',binding_id,
   label:'Mac',offered,model_ids:[],models_reported_at:''}});
 const edition=(id=agent_id,binding=binding_id,base='')=>({owner_id,agent_id:id,payload:{schema:'ambulando.agent-edition.v1',
   agent_id:id,revision_no:base?2:1,kind:base?'edit':'create',base_edition_id:base,home_workspace_id:w.id,
   machine_binding_id:binding,name:'Agent',harness:'codex',model_id:'',instructors:[],internet:'off',folders:[],
   template:{ref:'ambulando-agent',version:'1'}}});
 expect(await insert('agent_machines',mac,'owner',machine(binding_id,false))).toMatchObject({status:200});
 expect((await insert('agent_editions',randomUUID())).status).toBe(404);
 const chief_of_staff={kind:'assignment',schema_version:1,workspace_id:w.id,app_npub:npub(app)};
 const [ch]=await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id,metadata)
 VALUES(${w.id},${scope.id},'Assignment','channel',${owner_id},${sql.json({system_key:'ambulando.chief_of_staff',chief_of_staff})}) RETURNING *`;
 const payload={schema:'ambulando.chief_of_staff.assignment',...chief_of_staff,workspace_owner_npub:npub('owner'),assignment_revision:2,
   updated_by_actor_id:actors.agent.id,updated_by_npub:npub('agent'),assigned_actor_id:actors.agent.id,assigned_npub:npub('agent')};
 const bytes=new TextEncoder().encode(JSON.stringify({envelope_version:1,encryption:{mode:'none'},payload}));
 enableInMemoryStorageForTest();
 try {
  const [obj]=await sql`INSERT INTO v4_storage_objects(owner_npub,created_by_npub,content_type,storage_path,completed_at,size_bytes,sha256_hex)
    VALUES(${npub('owner')},${npub('owner')},'application/vnd.ambulando.chief-of-staff-assignment+json',${randomUUID()},now(),${bytes.length},${createHash('sha256').update(bytes).digest('hex')}) RETURNING *`;
  await writeAuthorizedStorageBytes(obj as any,bytes);
  const file=await createFlightDeckPgFile({workspaceId:w.id,channel:ch as any,actorId:actors.agent.id,storageObjectId:obj.id,metadata:{chief_of_staff}},sql);
  expect((await list()).rows).toEqual([]);
  const grantManager=()=>sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id)
    VALUES(${w.id},'actor',${actors.agent.id},'workspace','workspace.manage',${owner_id}) RETURNING id`;
  const [manager]=await grantManager();
  expect((await list()).rows).toEqual([]);
  const acl=async(id:string,permission:string)=>(await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
    VALUES(${w.id},'actor',${id},'channel',${ch.id},${permission},${owner_id}) RETURNING id`)[0].id;
  for(const permission of ['channel.read','file.read','file.write']) await acl(owner_id,permission);
  const unsafe=await acl(actors.member.id,'channel.manage');
  expect((await list()).rows).toEqual([]);
  await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE id=${unsafe}`;
  expect(await list()).toMatchObject({status:200,rows:[{id:mac}]});
  const draft=(data:any)=>insert('agent_editions',randomUUID(),'agent',data);
  expect(await draft(edition())).toMatchObject({status:404});
  expect(await insert('agent_editions',root,'owner',edition())).toMatchObject({status:200});
  expect(await draft(edition(agent_id,binding_id,root))).toMatchObject({status:200});
  expect(await draft(edition(randomUUID(),binding_id,root))).toMatchObject({status:404});
  expect(await draft(edition(agent_id,binding_id,randomUUID()))).toMatchObject({status:404});
  const offered=randomUUID();
  const offeredRow=randomUUID();
  expect(await insert('agent_machines',offeredRow,'owner',machine(offered,true))).toMatchObject({status:200});
  expect(await draft(edition(agent_id,offered,root))).toMatchObject({status:404});
  expect(await draft(edition(randomUUID(),offered))).toMatchObject({status:200});
  expect((await insert('agent_machines',randomUUID())).status).toBe(404);
  expect((await insert('routine_trigger_consents','no')).status).toBe(404);
  expect((await insert('agent_grants',randomUUID(),'owner',{grantee_id:actors.agent.id,can_read:true,can_write:true})).status).toBe(200);
  expect((await insert('routine_trigger_consents','yes')).status).toBe(200);
  let remote=randomUUID();
  const first=randomUUID(), changes=randomUUID(), second=randomUUID(), approval=randomUUID();
  const spec={machine_binding_id:offered,name:'Scout',model_id:'test',instructions:'Read',working_folder:'/work',
    folders:[{path:'/work',mode:'read_only'}],internet:'off',instructors:[],harness:'codex'};
  const event=(action:string,previous_id:string,revision_no:number,key=randomUUID(),who=action==='propose'?'agent':'owner',reason='')=>
    request(app,`tables/agent_remote_events/rows/${key}`,{client_mutation_id:key,expected_row_version:'0',
      data:{agent_id:remote,owner_id,action,previous_id,revision_no,reason,spec:action==='propose'?spec:null}},who);
  spec.working_folder='/other';
  expect(await event('propose','',1)).toMatchObject({status:422});
  spec.working_folder='/work';
  expect(await event('propose','',1,randomUUID(),'owner')).toMatchObject({status:404});
  expect(await event('propose','',1,first)).toMatchObject({status:200});
  expect(await event('approve',first,1,randomUUID(),'agent')).toMatchObject({status:404});
  expect(await event('request_changes',first,1,changes,'owner','Revise')).toMatchObject({status:200});
  spec.instructions='Read the local docs only';
  expect(await event('propose',changes,2,second)).toMatchObject({status:200});
  expect(await event('approve',first,1)).toMatchObject({status:409});
  expect(await event('approve',second,2,approval)).toMatchObject({status:200});
  expect(await event('approve',second,2)).toMatchObject({status:409});
  expect(await event('approve',second,2,approval)).toMatchObject({status:200,replayed:true});
  const waiting=await request(app,'tables/agent_remote_events/query',{});
  expect(waiting.rows.find((row:any)=>row.id===approval)).toMatchObject({action:'approve',previous_id:second});
  // Same app, owner and signer in a second workspace. Bootstrap with
  // a minimal read profile through 5, then install exact Sol releases 6–9.
  const [other]=await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id)
    VALUES(${npub('tower')},${npub('other-service')},${npub('owner')},${npub(app)},'Second',${owner_id}) RETURNING id`;
  await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${other.id},${owner_id},'member',${owner_id})`;
  await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id)
    VALUES(${other.id},'actor',${owner_id},'workspace','workspace.manage',${owner_id})`;
  const call=(path:string,body:any,method='POST')=>request(app,path,body,'owner',method,other.id,path.startsWith('tables/')?9:undefined);
  expect(await call('registration',{})).toMatchObject({status:200});
  const eight=JSON.parse(readFileSync(new URL('./fixtures/ambulando-routine-step-data-v8.json',import.meta.url),'utf8'));
  const prior={...eight.tables};
  delete prior.routine_step_data;
  const seven={...eight,version:7,tables:prior};
  expect(digest(seven)).toBe('2ab2003e2a4ec6eca74598be63bf9f889925e124aa3c52f420fb3e6860a163f9');
  expect(digest(eight)).toBe('7f490205ddfcfd5a486dda6809de9a965a705f5113cb68ea0e4beefcdaf8dc09');
  const install=async(manifest:any)=>{
    expect(await call('manifest',{expected_manifest_version:manifest.version-1,manifest},'PUT')).toMatchObject({status:200});
    expect(await call('manifest/approve',{manifest_version:manifest.version,manifest_sha256:digest(manifest)})).toMatchObject({status:200,checksum:digest(manifest)});
  };
  const six={...seven,version:6,tables:{...prior}};
  for(const name of ['agent_editions','agent_grants','agent_machines','agent_status','routine_trigger_consents'])delete six.tables[name];
  expect(digest(six)).toBe('687eda7ca74f4dc323fb5510400b199b7c4d39afc58ce043bd33050fa91e724c');
  for(let version=1;version<=5;version++){
    await install({app_slug:'ambulando',version,verbs:six.verbs,tables:{resource_view_states:prior.resource_view_states}});
  }
  await install(six);
  const [device]=await sql`INSERT INTO nstack_app.execution_devices(workspace_id,app_npub,signer_npub,enrollment,manager_id,proof_id)
    VALUES(${other.id},${npub(app)},${npub('device')},'{}',${owner_id},${randomUUID()}) RETURNING id`;
  const discover=(manifest_sha256:string)=>{
    const intent={binding_id:device.id,path:'discover',body:{},nonce:digest(randomUUID()),manifest_sha256};
    const content=digest(['nstack.device.v1',npub('tower'),other.id,npub(app),npub('device'),intent]);
    const proof=finalizeEvent({kind:27236,tags:[],created_at:Math.floor(Date.now()/1000),content},sk('device'));
    return deviceRequest(other.id,npub(app),{intent,proof});
  };
  expect(await discover(digest(six))).toEqual({channel_ids:[]});
  await install(seven);
  expect(await discover(digest(seven))).toEqual({channel_ids:[]});
  await expect(discover(digest(eight))).rejects.toThrow('unavailable');
  expect(executionSubject('ambulando',7,digest(seven),'routine_decisions')?.eligible({state:'paused'},'assign')).toBe(true);
  const nine={...eight,version:9,tables:{...eight.tables,agent_remote_events:tables.agent_remote_events}};
  // Sol agents-channel/release-9.json adds only agent_remote_events to storage 8.
  expect(digest(nine)).toBe('3e9873ce354fb553d1c301665ec2d81e663a3fddb7ed1b9e2ef3022932b970b3');
  expect(await call('manifest',{expected_manifest_version:7,manifest:nine},'PUT'))
    .toMatchObject({status:409,code:'manifest_conflict'});
  for(const [manifest,previous] of [[eight,seven],[nine,eight]]){
    await install(manifest);
    const checksum=digest(manifest);
    expect(await discover(checksum)).toEqual({channel_ids:[]});
    const direct=executionSubject('ambulando',manifest.version,checksum,'routine_decisions');
    expect(direct).toMatchObject({table:'routines',field:'routine_id',versionField:'version_id'});
    expect(direct?.eligible({state:'active'},'assign')).toBe(true);
    expect(direct?.eligible({state:'paused'},'assign')).toBe(true);
    expect(direct?.eligible({state:'archived'},'assign')).toBe(false);
    for(const wrong of [digest(previous),'0'.repeat(64)]){
      await expect(discover(wrong)).rejects.toThrow('unavailable');
      expect(executionSubject('ambulando',manifest.version,wrong,'routine_decisions')).toBeUndefined();
    }
  }
  expect(await call('tables/agent_remote_events/query',{})).toMatchObject({status:200,rows:[]});
  expect(await call('tables/agent_remote_events/rows/'+randomUUID(),{client_mutation_id:randomUUID(),expected_row_version:'0',
    data:{agent_id:remote,owner_id,action:'claim',previous_id:approval,revision_no:2,reason:'',spec:null}})).toMatchObject({status:409,code:'stale_agent_event'});
  const toggle=(offeredFlag:boolean,version:string)=>request(app,`tables/agent_machines/rows/${offeredRow}`,
    {client_mutation_id:randomUUID(),expected_row_version:version,data:{payload:machine(offered,offeredFlag).payload}},'owner','PATCH');
  expect(await toggle(false,'1')).toMatchObject({status:200});
  expect(await event('claim',approval,2)).toMatchObject({status:404});
  expect(await toggle(true,'2')).toMatchObject({status:200});
  const claims=await Promise.all([event('claim',approval,2),event('claim',approval,2)]);
  expect(claims.map(c=>c.status).sort()).toEqual([200,409]);
  expect(await event('provisioned',claims.find(c=>c.status===200).row.id,2,randomUUID(),'owner',npub('new'))).toMatchObject({status:200});
  remote=randomUUID();
  const pending=randomUUID(), approved=randomUUID();
  expect(await event('propose','',1,pending)).toMatchObject({status:200});
  expect(await event('approve',pending,1,approved)).toMatchObject({status:200});
  const sync=await request(app,'sync',{},'agent');
  expect(sync.cursor).toBeTruthy();
  await sql`DELETE FROM flightdeck_pg_permission_grants WHERE id=${manager.id}`;
  expect((await list()).rows).toEqual([]);
  expect(await event('claim',approved,1)).toMatchObject({status:404});
  expect(await event('revoke',approved,1)).toMatchObject({status:200});
  await grantManager();
  expect(await event('claim',approved,1)).toMatchObject({status:409});
  remote=randomUUID();
  const refused=randomUUID();
  expect(await event('propose','',1,refused)).toMatchObject({status:200});
  expect(await event('reject',refused,1)).toMatchObject({status:200});
  expect(await event('approve',refused,1)).toMatchObject({status:409});
  expect((await insert('agent_editions',randomUUID(),'agent',{owner_id:actors.member.id})).status).toBe(404);
  remote=randomUUID();
  const retryDraft=randomUUID(), grant=randomUUID(), claim=randomUUID();
  expect(await event('propose','',1,retryDraft)).toMatchObject({status:200});
  expect(await event('approve',retryDraft,1,grant)).toMatchObject({status:200});
  expect(await event('claim',grant,1,claim)).toMatchObject({status:200});
  expect(await event('claim',grant,1,claim)).toMatchObject({status:200,replayed:true});
  expect(await event('failed',claim,1,randomUUID(),'owner','Path denied')).toMatchObject({status:200});
  expect(await event('claim',grant,1)).toMatchObject({status:409});
  const restored=await request(app,'sync',{},'agent');
  await sql`UPDATE flightdeck_pg_files SET archived_at=now() WHERE id=${file.id}`;
  expect(await request(app,'sync',{cursor:restored.cursor},'agent')).toMatchObject({reset_required:true,rows:[]});
  expect(await request(app,'sync',{cursor:sync.cursor},'agent')).toMatchObject({reset_required:true,rows:[]});
  expect((await list()).rows).toEqual([]);
  expect((await insert('agent_editions',randomUUID())).status).toBe(404);
 } finally {resetInMemoryStorageForTest();}
},120000);
});
