// Run with Bun and PostgreSQL 16 binaries on PATH. Never accepts a DB URL.
// Pass the native TypedInbox directory as argument 1 to include the signed Routine tests.
// ROUTINE_STORAGE_VERSION selects the final approved storage release (6–9, default 6).
// Exercise service checks and signed execution requests with disposable identities.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID as id, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { nip19, generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools';
import vector from '../tests/fixtures/execution-p256-v2.json' with { type: 'json' };
import first from '../tests/fixtures/ambulando-app-data.release.v5.2.json' with { type: 'json' };
import second from '../tests/fixtures/ambulando-app-data.release.v5.3.json' with { type: 'json' };

import postgres from 'postgres';
const root = resolve('.');
const tower = path => import(resolve(root, path));
Object.assign(process.env, {
  ADMIN_NPUB: nip19.npubEncode(randomBytes(32).toString('hex')),
  SUPERBASED_DIRECT_HTTPS_URL: 'https://127.0.0.1:1', STORAGE_S3_ENDPOINT_PUBLIC: 'http://127.0.0.1:1',
  STORAGE_S3_ACCESS_KEY: 'fixture', STORAGE_S3_SECRET_KEY: 'fixture', DB_USER: 'fixture', DB_PASSWORD: 'fixture', GRAPH_ENABLED: 'false',
});
const testPort=process.env.EXECUTION_TEST_PORT;
let fixtureS3;
if(testPort) {
  assert(/^[0-9]{4,5}$/.test(testPort));
  const endpoint='127.0.0.1:'+testPort;
  Object.assign(process.env,{
    STORAGE_PROVIDER:'seaweedfs', STORAGE_S3_ENDPOINT:'http://'+endpoint,
    STORAGE_S3_ENDPOINT_PUBLIC:'https://'+endpoint, STORAGE_S3_BUCKET:'execution-test',
    STORAGE_S3_FORCE_PATH_STYLE:'true', NSTACK_MULTIPART_PROVIDER:'seaweedfs-4.55-sha256-v1',
  });
  const {S3Client,CreateBucketCommand}=await import('@aws-sdk/client-s3');
  const s3=new S3Client({endpoint:'http://'+endpoint,region:'us-east-1',forcePathStyle:true,
    credentials:{accessKeyId:'fixture',secretAccessKey:'fixture'},maxAttempts:1});
  for(let i=0;;i++) {
    try { await s3.send(new CreateBucketCommand({Bucket:'execution-test'})); break; }
    catch(e) { if(i>=60) throw e; await Bun.sleep(500); }
  }
  fixtureS3=s3;
  const {PutBucketVersioningCommand}=await import('@aws-sdk/client-s3');
  await s3.send(new PutBucketVersioningCommand({Bucket:'execution-test',VersioningConfiguration:{Status:'Enabled'}}));
  process.env.NSTACK_EXECUTION_STAGING='versioned-v1';
}
const { ensureRuntimeSchema } = await tower('src/schema/ensure-runtime-schema.ts');
const { closeAppData } = await tower('src/app-data/connections.ts');
const service = await tower('src/app-data/service.ts');

const { digest, validateManifest } = await tower('src/app-data/manifest.ts');
const { requireReadPair } = await tower('src/app-data/read-profile.ts');
mkdirSync('tmp/docs/handoffs', { recursive: true });
const directory = mkdtempSync(resolve('tmp/docs/handoffs/channel-approval-'));
const port = 50000 + Math.floor(Math.random() * 10000);
const password = randomBytes(24).toString('hex');
const admin = 'postgres://postgres:' + password + '@127.0.0.1:' + port + '/postgres';
const control = (...args) => execFileSync('pg_ctl', ['-D', directory + '/data', '-w', ...args], { stdio: 'inherit' });
let running = false;
try {
  const pwfile = directory + '/fixture-password';
  const data = directory + '/data';
  writeFileSync(pwfile, password + '\n', { mode: 0o600 });
  execFileSync('initdb', ['-D', data, '-U', 'postgres', '--auth=scram-sha-256', '--pwfile', pwfile, '--locale=C', '-E', 'UTF8']);
  try { control('-o', '-p ' + port + " -h 127.0.0.1 -k ''", '-l', directory + '/postgres.log', 'start'); } catch(e) { console.error(await Bun.file(directory+'/postgres.log').text()); throw e; }
  running = true;
  await fixture();
} finally {
  if (running) control('stop', '-m', 'fast');
  rmSync(directory, { recursive: true });
}

async function fixture() {
  const {authenticate}=await tower('src/app-data/execution.ts');
  const {ctx,tower:serviceKey,intent,proof,enrollment,message,sha256}=vector;
  assert.equal(createHash('sha256').update(message).digest('hex'),sha256);
  assert.deepEqual(authenticate(ctx,serviceKey,{intent,proof},enrollment),
    {id:vector.id,created_at:proof.created_at});
  for(const device_suite of [null,undefined,'unknown']) {
    assert.throws(()=>authenticate(ctx,serviceKey,{intent,proof},{...enrollment,device_suite}),/unavailable/);
  }
  const mode = 'channel';
  const url = admin.replace(/postgres$/, mode);
  execFileSync('createdb', ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', mode], { env: { ...process.env, PGPASSWORD: password } });
  const sql = postgres(url, { max: 8, onnotice() {} });
  try {
    const [server] = await sql`SHOW data_directory`;
    assert.equal(server.data_directory, directory + '/data');
    {
      const { splitSqlStatements } = await tower('src/schema/sql-statements.ts');
      const schema = file => Bun.file(resolve(root, 'src/schema', file)).text();
      for (const stmt of splitSqlStatements(await schema('001_init.sql'))) await sql.unsafe(stmt);
      await sql.unsafe(await schema('app-db-native-v1.sql'));
    }
    await ensureRuntimeSchema(sql);
    // Exercise upgrade, idempotent reinstall and transactional rollback on the fixture only.
    const migration=await Bun.file(resolve(root,'src/schema/resource-uploads.sql')).text();
    await sql`ALTER TABLE nstack_resource_uploads DROP COLUMN prepared_id,
      DROP COLUMN prepared_version, DROP COLUMN prepared_etag`;
    await assert.rejects(sql.begin(async tx=>{
      await tx.unsafe(migration);
      await tx`SELECT prepared_id FROM nstack_resource_uploads`;
      throw Error('rollback migration');
    }),/rollback migration/);
    await assert.rejects(sql`SELECT prepared_id FROM nstack_resource_uploads`,/does not exist/);
    await sql.unsafe(migration);
    await sql.unsafe(migration);
    for(let install=0;install<2;install++) execFileSync('bun', ['--no-env-file', 'scripts/app-data-install.ts'], {
      cwd: root, env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: url },
    });
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD '${password}'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD '${password}'`);
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = url.replace('//postgres:', '//nstack_app_owner:');
    process.env.NSTACK_APP_DATA_RUNTIME_URL = url.replace('//postgres:', '//nstack_app_runtime:');
    (await tower('src/db.ts')).setDb(sql);
    await exercise(sql);
  } finally {
    await closeAppData();
    await sql.end();
  }
}

async function exercise(sql) {
  const actors = {}, secrets = {};
  for (const label of ['owner', 'writer', 'approver', 'reader', 'service', 'app', 'routing', 'tower']) {
    const key = nip19.npubEncode(getPublicKey(secrets[label]=generateSecretKey()));
    [actors[label]] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${key},'human') RETURNING id,npub`;
  }
  const key = label => actors[label].npub;
  process.env.SUPERBASED_SERVICE_NSEC=nip19.nsecEncode(secrets.tower);
  await sql`UPDATE flightdeck_pg_actors SET kind='service' WHERE id=${actors.tower.id}`;
  const app = key('app');
  const [legacy] = await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id)
      VALUES(${key('tower')},${key('service')},${key('owner')},${key('routing')},'Channel fixture',${actors.owner.id}) RETURNING id`;
  for (const role of ['owner', 'writer', 'approver', 'reader']) {
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id)
      VALUES(${legacy.id},${actors[role].id},'member',${actors.owner.id}) ON CONFLICT DO NOTHING`;
  }
  await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${key('owner')},${app},'fixture',${key('owner')})`;
  const owner = actors.owner.id;
  const [scope] = await sql`INSERT INTO flightdeck_pg_scopes(workspace_id,name,kind,created_by_actor_id) VALUES(${legacy.id},'Test','project',${owner}) RETURNING id`;
  const [channel] = await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id) VALUES(${legacy.id},${scope.id},'Test','channel',${owner}) RETURNING id,scope_id`;
  await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id)
    VALUES(${legacy.id},'actor',${owner},'workspace','workspace.manage',${owner})`;
  const [other] = await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id) VALUES(${legacy.id},${scope.id},'Other','channel',${owner}) RETURNING id`;
  for (const c of [channel,other]) {
    for (const [role, permission] of [['owner','channel.grants.manage'],['writer','channel.write'],
      ...['owner','writer','reader','approver'].map(role=>[role,'channel.read'])]) {
      await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
        VALUES(${legacy.id},'actor',${actors[role].id},'channel',${c.id},${permission},${owner})`;
    }
  }
  const workspace = legacy.id;
  const ctx = (role, readVersion, namespace=app) => ({actor:key(role),workspace,app:namespace,readVersion});
  const admin = ctx('owner');
  await service.registration(admin);
  const pin = item => ({version:item.manifest.version,sha256:item.checksum ?? item.manifest_sha256});
  const publish = async item => {
    const {version,sha256} = pin(item);
    assert.equal(digest(item.manifest),sha256);
    const stage = await service.stage(admin,{manifest:item.manifest,expected_manifest_version:version-1});
    assert.equal(stage.checksum,sha256);
    await service.approve(admin,{manifest_version:version,manifest_sha256:sha256});
  };
  await publish(first);
  await publish(second);
  const table = 'resource_view_states';
  const row = id();
  const body = {client_mutation_id:id(), expected_row_version:'0',data:{
    resource_type:'task', resource_id:id(),scope_id:scope.id,channel_id:channel.id,viewed_activity_version:'1'}};
  const retry = () => service.mutate(ctx('writer',2),table,row,body,'insert');
  assert.equal((await retry()).replayed,false);
  const legacyRow = id();
  const legacyBody = {...body,client_mutation_id:id(),data:{...body.data,resource_id:id()}};
  const retryLegacy = () => service.mutate(ctx('writer',0),table,legacyRow,legacyBody,'insert');
  assert.equal((await retryLegacy()).replayed,false);
  const [typed, draft, sol] = process.argv.slice(2);
  let storage = second;
  if (typed) {
    const load = path => Bun.file(resolve(typed,path)).json();
    const inbox = await load('Resources/ambulando-typed-inbox-v1.json');
    const chief = await load('ChiefOfStaff/Resources/ambulando-typed-chief-of-staff-v1.json');
    for (const item of [...inbox.profiles,...chief.profiles]) {
      assert.deepEqual(item.install_from,[{manifest_version:pin(storage).version,manifest_sha256:pin(storage).sha256}]);
      assert.equal(item.manifest_version,item.manifest.version);
      await publish(item);
      storage = item;
    }
    assert.equal(pin(storage).version,5);
    for (const profile of [inbox.profiles[0],storage]) {
      const caps = await service.capabilities(ctx('writer',profile.manifest_version));
      requireReadPair(caps,'ambulando',pin(profile),pin(storage));
    }
    await assert.rejects(service.capabilities(ctx('writer',4)),/unsafe_read_profile/);
    for (const path of [draft,sol].filter(Boolean)) {
      const {manifest,checksum} = await Bun.file(path).json();
      if (checksum) assert.equal(digest(manifest),checksum);
      assert.notEqual(digest(manifest),pin(inbox.profiles[0]).sha256);
      assert.equal(manifest.version,3);
      await assert.rejects(service.stage(admin,{manifest,expected_manifest_version:2}),path===draft ? /invalid_fields/ : /manifest_version_reused/);
    }
  }
  for (const [header,read] of [[0,first],[1,first],[2,second]]) {
    const caps = await service.capabilities(ctx('writer',header));
    requireReadPair(caps,'ambulando',pin(read),pin(storage));
    for (const field of ['manifest_sha256','storage_manifest_sha256']) {
      assert.throws(()=>requireReadPair({...caps,[field]:'0'.repeat(64)},'ambulando',pin(read),pin(storage)));
    }
  }
  assert.equal((await retryLegacy()).replayed,true);
  await assert.rejects(service.mutate(ctx('writer',2),table,row,{...body,data:{...body.data,viewed_activity_version:'5'}},'insert'),/mutation_id_reused/);
  const update = (profile,version,n) => service.mutate(ctx('writer',profile),table,row,
    {client_mutation_id:id(),expected_row_version:version,data:{viewed_activity_version:String(n)}},'update');
  assert.equal((await update(0,'1',2)).status,'committed');
  assert.equal((await retry()).replayed,true);
  assert.equal((await update(2,'1',3)).conflict,true);
  assert.equal((await service.read(ctx('writer',2),table,row)).row.viewed_activity_version,'2');
  const corrupt = async version => {
    const [before] = await sql`SELECT checksum FROM nstack_app.manifests WHERE version=${version}`;
    await sql`UPDATE nstack_app.manifests SET checksum='broken' WHERE version=${version}`;
    await assert.rejects(retry(),/manifest_identity_mismatch/);
    await sql`UPDATE nstack_app.manifests SET checksum=${before.checksum} WHERE version=${version}`;
  };
  await corrupt(2);
  await corrupt(pin(storage).version);
  console.log('Read 1 / read 2 replay, stale CAS and digest checks passed on storage',pin(storage).version);

  const target=Number(process.env.ROUTINE_STORAGE_VERSION ?? 6);
  assert([6,7,8,9].includes(target) && (typed || !process.env.ROUTINE_STORAGE_VERSION),
    'ROUTINE_STORAGE_VERSION requires TypedInbox and a supported release');
  if(typed) {
    const manifest=await Bun.file(resolve(typed,'Resources/ambulando-routines-v6.json')).json();
    await publish({manifest,checksum:'687eda7ca74f4dc323fb5510400b199b7c4d39afc58ce043bd33050fa91e724c'});
    if(target>=7){
      const eight=await Bun.file(resolve('tests/fixtures/ambulando-routine-step-data-v8.json')).json();
      const {routine_step_data,...tables}=eight.tables;
      await publish({manifest:{...eight,version:7,tables},checksum:'2ab2003e2a4ec6eca74598be63bf9f889925e124aa3c52f420fb3e6860a163f9'});
      if(target>=8) await publish({manifest:eight,checksum:'7f490205ddfcfd5a486dda6809de9a965a705f5113cb68ea0e4beefcdaf8dc09'});
      if(target===9){
        const agent_remote_events=await Bun.file(resolve('docs/contract/agent_remote_events.json')).json();
        await publish({manifest:{...eight,version:9,tables:{...eight.tables,agent_remote_events}},
          checksum:'3e9873ce354fb553d1c301665ec2d81e663a3fddb7ed1b9e2ef3022932b970b3'});
      }
    }
    await checkExecution({sql,as:role=>ctx(role,target),actors,secrets,channel,other,field:'routine'});
  }

  // Two independent apps reuse the policy with different immutable payload schemas.
  const build = (slug,field) => {
    const read = slug+'.view', write = slug+'.author';
    const uuid = {type:'uuid'}, ref = {...uuid,immutable:true};
    const foreign = (column,table) => ({columns:[column],table,references:['id'],on_delete:'restrict'});
    const list={type:'array',maxItems:10,items:{type:'object',additionalProperties:false,
      properties:{trigger_key:{type:'string'},kind:{type:'string'},config_json:{type:'string'}}}};
    const policy = approval => ({mode:'container',read,approval});
    return {app_slug:slug,version:1,verbs:{[read]:'channel.read',[write]:'channel.write'},tables:{
      private_data:{profile:'MR',columns:{id:uuid,note:{type:'text',max_len:100}},indexes:[['id']],policy:{mode:'owner_only'}},
      editions:{profile:'IH',columns:{id:uuid,payload:{type:'json',max_bytes:4096,schema:{
        type:'object',additionalProperties:false,required:[field],properties:{[field]:{type:'string'},subject_id:{type:'string'},assigned_device_id:{type:'string'},triggers:list,steps:list}}}},
        indexes:[['id']],policy:{mode:'container',read,insert:write}},
      assignments:{profile:'MR',columns:{id:uuid,grantee_id:ref},indexes:[['grantee_id']],
        policy:policy({kind:'grant',decisions:'decisions'})},
      decisions:{profile:'MR',columns:{id:uuid,grant_id:ref,version_id:ref,
        payload_sha256:{type:'text',immutable:true,max_len:64}},indexes:[['version_id']],unique:[['version_id']],
        foreign_keys:[foreign('grant_id','assignments'),foreign('version_id','editions')],
        policy:policy({kind:'decision',grants:'assignments',versions:'editions'})},
    }};
  };
  const apps = [];
  for (const [slug,field] of [['publishing','article'],['expenses','invoice'],['reports','report']]) {
    const namespace = nip19.npubEncode(randomBytes(32).toString('hex'));
    await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub)
      VALUES(${key('owner')},${namespace},${slug},${key('owner')})`;
    const as = role => ctx(role,1,namespace);
    const manager = as('owner');
    const manifest = build(slug,field);
    validateManifest(manifest);
    for (const weaken of [
      m=>m.tables.decisions.policy.insert=slug+'.author',
      m=>m.tables.assignments.policy.update_any=slug+'.author',
      m=>m.tables.editions.profile='MR',
      m=>m.tables.decisions.columns.payload_sha256.immutable=false,
      m=>m.tables.decisions.foreign_keys.pop(),
    ]) {
      const bad = structuredClone(manifest);
      weaken(bad);
      assert.throws(()=>validateManifest(bad));
    }
    await service.registration(manager);
    await service.stage(manager,{expected_manifest_version:0,manifest});
    for (const input of [{manifest_version:1},{manifest_version:1,manifest_sha256:'0'.repeat(64)}])
      await assert.rejects(service.approve(manager,input),/manifest_digest_mismatch/);
    await service.approve(manager,{manifest_version:1,manifest_sha256:digest(manifest)});
    const [{schema_name}] = await sql`SELECT schema_name FROM nstack_app.registrations WHERE workspace_id=${workspace} AND app_npub=${namespace}`;
    const runtime = postgres(process.env.NSTACK_APP_DATA_RUNTIME_URL,{max:1});
    try {
      await assert.rejects(runtime`INSERT INTO nstack_app.execution_events DEFAULT VALUES`,{code:'42501'});
      for (const table of ['assignments','decisions']) {
        await assert.rejects(runtime`INSERT INTO ${runtime(schema_name)}.${runtime(table)} DEFAULT VALUES`,{code:'42501'});
      }
    } finally {
      await runtime.end();
    }
    assert.ok((await service.capabilities(manager)).features.includes('channel_approval_v1'));
    const insert = (role,table,key,data,c=channel.id,mutation=id()) => service.mutate(as(role),table,key,
      {client_mutation_id:mutation,expected_row_version:'0',container_id:c,data},'insert');
    const revoke = (role,table,key,version='1') => service.mutate(as(role),table,key,
      {client_mutation_id:id(),expected_row_version:version},'delete');
    const proposal = {[field]:'A'};
    const grantee = {grantee_id:actors.approver.id};
    const grant = id(), version = id(), decision = id(), mutation = id();
    const data = {grant_id:grant,version_id:version,payload_sha256:digest(proposal)};
    const approve = (role,values=data,c=channel.id) => insert(role,'decisions',decision,values,c,mutation);
    await insert('writer','editions',version,{payload:proposal});
    await assert.rejects(insert('approver','editions',id(),{payload:proposal}),/unavailable/);
    await assert.rejects(insert('writer','assignments',grant,{grantee_id:actors.writer.id}),/unavailable/);
    await assert.rejects(insert('approver','assignments',grant,grantee),/unavailable/);
    await assert.rejects(insert('owner','assignments',grant,{grantee_id:owner.toUpperCase()}),/self_grant/);
    await assert.rejects(approve('approver'),/unavailable/);
    if (apps.length) {
      const previous = apps[0];
      await insert('writer','editions',previous.version_id,{payload:proposal});
      await assert.rejects(approve('approver',{...data,grant_id:previous.grant_id,version_id:previous.version_id}),/unavailable/);
    }
    await insert('owner','assignments',grant,grantee);
    await assert.rejects(insert('owner','assignments',id(),grantee),/active_grant_exists/);
    await assert.rejects(service.read({...manager,workspace:id()},'assignments',grant),/unavailable/);
    for (const role of ['writer','reader','owner']) await assert.rejects(approve(role),/unavailable/);
    const self = id();
    await insert('owner','assignments',self,{grantee_id:actors.writer.id});
    await assert.rejects(approve('writer',{...data,grant_id:self}),/unavailable/);
    await assert.rejects(approve('approver',data,other.id),/unavailable/);
    const foreignGrant = id();
    await insert('owner','assignments',foreignGrant,grantee,other.id);
    await assert.rejects(approve('approver',{...data,grant_id:foreignGrant},other.id),/unavailable/);
    await assert.rejects(approve('approver',{...data,payload_sha256:digest({[field]:'B'})}),/approval_digest_mismatch/);
    const next = id();
    await insert('writer','editions',next,{payload:{[field]:'B'}});
    await assert.rejects(approve('approver',{...data,version_id:next}),/approval_digest_mismatch/);
    const op = {kind:'insert',table:'decisions',key:decision,data,expected_row_version:'0',container_id:channel.id};
    await assert.rejects(service.batch(as('approver'),{client_mutation_id:id(),ops:[op,
      {...op,table:'assignments',key:id(),data:grantee}]}),/unavailable/);
    await assert.rejects(service.read(manager,'decisions',decision),/unavailable/);
    const attempts = await Promise.all([approve('approver'),approve('approver')]);
    assert.deepEqual(attempts.map(x=>x.replayed).sort(),[false,true]);
    await assert.rejects(approve('approver',{...data,version_id:next}),/mutation_id_reused/);
    await assert.rejects(service.mutate(as('approver'),'decisions',decision,
      {client_mutation_id:id(),expected_row_version:'1',data:{version_id:next}},'update'),/unavailable/);
    await assert.rejects(service.mutate(manager,'assignments',grant,
      {client_mutation_id:id(),expected_row_version:'1',data:{grantee_id:actors.writer.id}},'update'),/unavailable/);
    await assert.rejects(insert('writer','editions',id(),{payload:proposal,active_approval_id:decision}),/invalid_fields/);
    for (const [table,key,patch] of [['editions',version,{payload:{[field]:'B'}}],['decisions',decision,{version_id:next}],
      ['assignments',grant,{grantee_id:actors.writer.id}]]) {
      await assert.rejects(service.mutate(as('writer'),table,key,{client_mutation_id:id(),expected_row_version:'1',data:patch},'update'),/unavailable/);
    }
    await assert.rejects(revoke('writer','editions',version),/unavailable/);
    assert.equal((await revoke('approver','decisions',decision,'0')).conflict,true);
    await assert.rejects(revoke('writer','decisions',decision),/unavailable/);
    const checkGrantLoss = await checkExecution({sql,as,actors,secrets,channel,other,field,grant,insert,revoke});
    await revoke('approver','decisions',decision);
    const replay = await approve('approver');
    assert.equal(replay.replayed,true);
    assert.equal(replay.unavailable,true);
    await assert.rejects(insert('approver','decisions',id(),data),{code:'23505'});
    await assert.rejects(service.read(manager,'decisions',decision),/unavailable/);
    await assert.rejects(revoke('approver','assignments',grant),/unavailable/);
    await revoke('owner','assignments',grant);
    await checkGrantLoss();
    await assert.rejects(insert('approver','decisions',id(),{...data,version_id:next,payload_sha256:digest({[field]:'B'})}),/unavailable/);
    const replacement = id();
    await insert('owner','assignments',replacement,grantee);
    const fresh = {...data,version_id:next,payload_sha256:digest({[field]:'B'})};
    await assert.rejects(insert('approver','decisions',id(),fresh),/unavailable/);
    const race = await Promise.allSettled([id(),id()].map(key =>
      insert('approver','decisions',key,{...fresh,grant_id:replacement})));
    assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(race.find(x=>x.status==='rejected').reason.code,'23505');
    apps.push({...data,grant_id:replacement});
    console.log(slug,'scoped channel checks passed');
  }
}

async function checkExecution({sql,as,actors,secrets,channel,other,field,grant,insert,revoke}) {
  const {appDataRouter} = await tower('src/routes/app-data.ts');
  const {executionDigest} = await tower('src/app-data/execution.ts');
  const now = () => Math.floor(Date.now()/1000);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const v2 = field==='invoice';
  const suite = 'p256-sha256-v2';
  const deviceSuite = v2?suite:['report','routine'].includes(field)?'nostr-v1':undefined;
  const order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
  const scalar = n=>n.toString(16).padStart(64,'0');
  const generate = ()=>v2?generateKeyPairSync('ec',{namedCurve:'prime256v1'}):generateSecretKey();
  const publicHex = key=>v2?key.publicKey.export({format:'der',type:'spki'}).subarray(-65).toString('hex'):getPublicKey(key);
  const device = generate(), wrong = generate();
  function signMessage(message,key=device) {
    const bytes=sign('sha256',message,{key:key.privateKey,dsaEncoding:'ieee-p1363'}).toString('hex');
    const s=BigInt('0x'+bytes.slice(64));
    return bytes.slice(0,64)+scalar(s>order/2n?order-s:s);
  }
  function challenge(role,intent,key,proof) {
    const {workspace,app,actor}=as(role);
    return ['nstack.execution.v2',suite,actors.tower.npub,workspace,app,actor,
      hash(Buffer.from(publicHex(key),'hex')),proof.created_at,proof.nonce,
      Object.fromEntries(Object.entries(intent).sort(([a],[b])=>a<b?-1:a>b?1:0))];
  }
  const channel_id = channel.id, subject_id = id();
  function signed(role,intent,key,age=0) {
    if(v2) {
      const proof={device_suite:suite,created_at:now()-age,nonce:randomBytes(32).toString('hex')};
      proof.sig=signMessage(Buffer.from(JSON.stringify(challenge(role,intent,key,proof))),key);
      return {intent,proof};
    }
    const content = executionDigest(as(role),actors.tower.npub,intent);
    return {intent,proof:finalizeEvent({kind:27236,created_at:now()-age,tags:[],content},key)};
  }
  async function post(role,body,status=200,ctx=as(role),tamper=false,tail='') {
    const admission=body.action==='history' || body.action==='pending' || (body.action && body.subject_id);
    const url = 'https://fixture.invalid/'+ctx.workspace+'/apps/'+ctx.app+'/execution'+tail+(admission?'/admission':body.action?'/storage':'');
    const raw = JSON.stringify(body);
    const event = finalizeEvent({kind:27235,created_at:now(),content:'',
      tags:[['u',url],['method','POST'],['payload',hash(raw)],['nonce',id()]]},secrets[role]);
    const response = await appDataRouter.request(url,{method:'POST',body:raw+(tamper?' ':''),
      headers:{authorization:'Nostr '+Buffer.from(JSON.stringify(event)).toString('base64'),'content-type':'application/json'}});
    if(!admission&&body.action==='read'&&response.ok) {
      assert.equal(status,200);
      assert.equal(response.headers.get('cache-control'),'no-store');
      return Buffer.from(await response.arrayBuffer());
    }
    const result = await response.json();
    if(status) assert.equal(response.status,status,(body.action??body.intent.action)+' '+JSON.stringify(result));
    return {...result,status:response.status};
  }
  const enrollment = key => ({channel_id,action:'enroll',executor_id:actors.reader.id,
    ...(deviceSuite?{device_suite:deviceSuite}:{}),public_key:publicHex(key),verified_fingerprint:hash(Buffer.from(publicHex(key),'hex'))});
  const enroll = signed('owner',enrollment(device),device);
  await post('owner',enroll,401,as('owner'),true);
  await post('reader',signed('reader',enrollment(device),device),404);
  await post('owner',signed('owner',{...enrollment(device),executor_id:actors.owner.id},device),404);
  await post('owner',signed('owner',enrollment(device),wrong),404);
  await post('owner',signed('owner',{...enrollment(device),verified_fingerprint:'0'.repeat(64)},device),404);
  for(const device_suite of [null,'unknown']) await post('owner',{...enroll,intent:{...enroll.intent,device_suite}},400);
  if(v2) {
    const {device_suite,...stripped}=enroll.intent;
    await post('owner',{...enroll,intent:stripped},400);
    for(const public_key of ['04'+'00'.repeat(64),'04'+'ff'.repeat(64)]) {
      await post('owner',{...enroll,intent:{...enroll.intent,public_key,
        verified_fingerprint:hash(Buffer.from(public_key,'hex'))}},404);
    }
  } else await post('owner',{...enroll,proof:{...enroll.proof,device_suite:suite}},404);
  if(!v2) {
    const {device_suite,...base}=enroll.intent;
    await post('owner',{...enroll,intent:device_suite?base:{...base,device_suite:'nostr-v1'}},404);
  }
  const {id:binding_id} = await post('owner',enroll);
  await post('owner',enroll,422);
  const lookup = {intent:{channel_id,action:'binding',binding_id}};
  const binding=await post('approver',lookup);
  assert.equal(binding.public_key,publicHex(device));
  assert.equal(binding.device_suite,deviceSuite);
  await post('approver',{intent:{...lookup.intent,channel_id:other.id}},404);
  if(field==='routine') {
    const {workspace}=as('owner'); const routine={channel_id,subject_id};
    const [permission]=await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
      VALUES(${workspace},'actor',${actors.reader.id},'channel',${channel_id},'channel.write',${actors.owner.id}) RETURNING id`;
    const mutate=(table,key,data,version='0')=>service.mutate(as('writer'),table,key,{
      client_mutation_id:id(),expected_row_version:version,...(version==='0'?{container_id:channel_id}:{}),data
    },version==='0'?'insert':'update');
    const state=(state,version)=>mutate('routines',subject_id,{state},String(version));
    const name='Security Review';
    await mutate('routines',subject_id,{name,state:'paused'});
    const edition=async version_no=>{
      const version_id=id();
      const payload={version_id,version_no,routine_id:subject_id,assigned_device_id:binding_id,name,
        summary:'',permissions:[],inputs_json:'{}',outputs_json:'{}',steps:[{step_key:'end',title:'End',depends_on:[],permissions:[],kind:'agent',config_json:JSON.stringify({agent:actors.writer.npub}),function_source:''}],max_concurrent_runs:1,
        missed_schedule:'skip',triggers:[{kind:'manual',trigger_key:'manual',config_json:JSON.stringify({
          scope_id:channel.scope_id,channel_id,...(version_no===1?{post_to_chat:false}:{})})},{kind:'schedule',trigger_key:'tick',config_json:'{}'}]};
      await mutate('routine_editions',version_id,{payload});
      return {...routine,binding_id,version_id,grant_id:version_id,decision_id:id(),
        family:'routine_decisions',subject_field:'routine_id',payload_sha256:digest(payload)};
    };
    const pending=await edition(1);
    const tick=pin=>({...routine,action:'admit',version_id:pin.version_id,source_id:id(),trigger_key:'tick',inputs:{}});
    await post('reader',tick(pending),404);
    const assign={...pending,action:'assign',previous_id:null};
    await post('writer',{intent:assign},404);
    for(const patch of [{payload_sha256:'0'.repeat(64)},{grant_id:id()},{subject_id:id()},{channel_id:other.id}])
      await post('owner',{intent:{...assign,...patch}},404);
    const first=await post('owner',{intent:assign});
    await post('reader',tick(pending),404);
    await state('active',1);
    const claim=async(pin,previous_id)=>signed('reader',{...pin,action:'claim',start_mode:'bound-v1',previous_id,
      occurrence_id:(await post('reader',tick(pin))).occurrence_id},device);
    await assert.rejects(service.mutate(as('writer'),'routines',subject_id,{
      client_mutation_id:id(),expected_row_version:'2',container_id:other.id,data:{name,state:'paused'}
    },'update'),/cancel_assignment_before_move/);
    const manual={...tick(pending),trigger_key:'manual'};
    const silent=await post('reader',manual);
    const readAdmission=async occurrence_id=>(await post('reader',{...routine,action:'read',occurrence_id})).admission;
    assert.equal((await readAdmission(silent.occurrence_id)).post_to_chat,false);
    await post('reader',{...manual,post_to_chat:true},409);
    const explicit=await post('reader',{...manual,source_id:id(),post_to_chat:true});
    assert.equal((await readAdmission(explicit.occurrence_id)).post_to_chat,true);
    const queued=await claim(pending,first.id);
    assert.equal((await readAdmission(queued.intent.occurrence_id)).post_to_chat,false);
    await state('paused',2);
    await post('reader',queued,404);
    await post('reader',tick(pending),404);
    await state('active',3);
    const {start_mode,...legacy}=queued.intent;
    await post('reader',signed('reader',legacy,device),409);
    assert.equal((await post('reader',{...routine,action:'read',occurrence_id:legacy.occurrence_id})).claim_id,null);
    const lease=await post('reader',queued);
    assert.equal(lease.expires_at,null);
    await post('reader',signed('reader',{...legacy,action:'renew',previous_id:lease.id},device),409);
    const interrupted=await claim(pending,lease.id);
    const orphan=await post('reader',interrupted);
    assert.equal(orphan.expires_at,null);
    await sql`UPDATE nstack_app.execution_events SET expires_at=now()-interval '1 day' WHERE id=${lease.id}`;
    await state('paused',4);
    const running={...legacy,previous_id:lease.id};
    await post('reader',signed('reader',{...running,action:'renew'},device),409);
    const answer='Final @agent'+'x'.repeat(6930);
    const result={state:'succeeded',post_to_chat:true,scope_id:channel.scope_id,output_step_id:'end',steps:{end:{state:'succeeded',agent:actors.writer.npub,result:answer}},delivery:{scope_id:channel.scope_id,body:answer}};
    const done=await post('reader',{...signed('reader',{...running,action:'complete',result_sha256:digest(result)},device),result});
    await sql`UPDATE flightdeck_pg_actors SET kind='agent' WHERE id=${actors.writer.id}`;
    const edit=await edition(2);
    await sql`UPDATE flightdeck_pg_actors SET kind='human' WHERE id=${actors.writer.id}`;
    await state('active',5);
    const old=await claim(pending,done.id);
    const abandoned=await post('reader',old);
    await sql`UPDATE nstack_app.execution_events SET expires_at=now()+interval '1 day' WHERE id=${abandoned.id}`;
    const next=await post('owner',{intent:{...edit,action:'assign',previous_id:abandoned.id}});
    await post('reader',signed('reader',{...pending,occurrence_id:old.intent.occurrence_id,previous_id:abandoned.id,action:'complete',result_sha256:digest(result)},device),409);
    await state('paused',6);
    await post('reader',tick(edit),404);
    await state('active',7);
    await post('reader',tick(pending),404);
    const edited=await claim(edit,next.id);
    const started=await post('reader',edited);
    const finished=await post('reader',{...signed('reader',{...edit,occurrence_id:edited.intent.occurrence_id,previous_id:started.id,
      action:'complete',result_sha256:digest(result)},device),result});
    const deliver={...routine,action:'deliver',occurrence_id:edited.intent.occurrence_id};
    await post('writer',deliver,404);
    await post('reader',{...deliver,channel_id:other.id},404);
    const admitted=await readAdmission(deliver.occurrence_id);
    assert.equal(admitted.post_to_chat,true);
    assert.equal(admitted.scope_id,channel.scope_id);
    const {ensureWorkspaceGeneral}=await tower('src/services/flightdeck-pg-general.ts');
    const checkAccess=async()=>{
      const general=await ensureWorkspaceGeneral(workspace,actors.owner.npub);
      const {authorizeFlightDeckPgOperation}=await tower('src/services/flightdeck-pg-authorization.ts');
      for(const channelId of [channel.id,general.channel.id]) {
        for(const permission of ['channel.read','channel.write']) {
          const decision=await authorizeFlightDeckPgOperation({workspaceId:workspace,
            actorNpub:actors.tower.npub,appNpub:actors.routing.npub,permission,
            resource:{type:'channel',channelId}},sql);
          assert.equal(decision.allowed,false);
        }
      }
      const [access]=await sql`SELECT
        (SELECT count(*) FROM flightdeck_pg_workspace_memberships WHERE actor_id=${actors.tower.id}) AS members,
        (SELECT count(*) FROM flightdeck_pg_group_memberships WHERE actor_id=${actors.tower.id}) AS groups,
        (SELECT count(*) FROM flightdeck_pg_permission_grants WHERE principal_actor_id=${actors.tower.id}
          OR principal_group_id IN (SELECT group_id FROM flightdeck_pg_group_memberships WHERE actor_id=${actors.tower.id})) AS grants`;
      assert.deepEqual({...access},{members:'0',groups:'0',grants:'0'});
    };
    await checkAccess();
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE id=${permission.id}`;
    await post('reader',deliver,404);
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=NULL WHERE id=${permission.id}`;
    await sql`UPDATE flightdeck_pg_actors SET kind='human' WHERE id=${actors.tower.id}`;
    await post('reader',deliver,409);
    await sql`UPDATE flightdeck_pg_actors SET kind='service' WHERE id=${actors.tower.id}`;
    await assert.rejects(sql.begin(async tx=>{
      await tx`SET LOCAL ROLE nstack_app_runtime`;
      await tx`DELETE FROM nstack_app.execution_deliveries`;
    }),/permission denied/);
    const signer=process.env.SUPERBASED_SERVICE_NSEC;
    process.env.SUPERBASED_SERVICE_NSEC=nip19.nsecEncode(generateSecretKey());
    await post('reader',deliver,409);
    process.env.SUPERBASED_SERVICE_NSEC=signer;
    assert.equal((await sql`SELECT id FROM flightdeck_pg_threads WHERE workspace_id=${workspace}`).length,0);
    await post('reader',{...deliver,occurrence_id:legacy.occurrence_id},404);
    const {send,signedPost,signatures}=await chatTools();
    const publish=async (run_id,routine_id,version_id)=>{
      const run={app_npub:as('reader').app,workspace_id:workspace,channel_id,scope_id:channel.scope_id,
        routine_id,version_id,run_id};
      const tags=['scope_id','routine_id','version_id','run_id'].map(k=>[k,run[k]]);
      const input={...signedPost('writer',answer,null,tags),client_request_id:run_id,routine_run:run,mentions:[]};
      // A human with the same channel grants cannot post on behalf of the configured agent.
      assert.equal((await send('writer','messages',input)).status,404);
      await sql`UPDATE flightdeck_pg_actors SET kind='agent' WHERE id=${actors.writer.id}`;
      try {
        const forged={...input,...signedPost('writer',answer+'!',null,tags),client_request_id:run_id};
        assert.equal((await send('writer','messages',forged)).status,409);
        const wrongScope={...input,routine_run:{...run,scope_id:id()}};
        assert.equal((await send('writer','messages',wrongScope)).status,409);
        assert.equal((await sql`SELECT 1 FROM nstack_app.execution_deliveries WHERE occurrence_id=${run_id}`).length,0);
        const attempts=await Promise.all([send('writer','messages',input),send('writer','messages',input)]);
        assert.deepEqual(attempts.map(a=>a.status).sort(),[200,201],JSON.stringify(attempts.map(a=>a.code??a.status)));
        assert.equal(attempts[0].message.id,attempts[1].message.id);
        return attempts[0].message.id;
      } finally {
        await sql`UPDATE flightdeck_pg_actors SET kind='human' WHERE id=${actors.writer.id}`;
      }
    };
    assert.equal((await post('reader',{...deliver,action:'prepare_chat'})).message_id,null);
    const delivered=await publish(deliver.occurrence_id,subject_id,edit.version_id);
    const messages=await sql`SELECT * FROM flightdeck_pg_messages WHERE workspace_id=${workspace}`;
    assert.equal(messages.length,1);
    const [message]=messages;
    await checkAccess();
    const events=await sql`SELECT * FROM flightdeck_pg_outbox_events WHERE entity_id=${message.id}
      AND event_type='flightdeck_pg.message.created'`;
    assert.equal(events.length,1);
    const {deriveAgentNotifications}=await tower('src/services/agent-notification-projector.ts');
    assert.deepEqual(await deriveAgentNotifications(sql,events[0]),{skip:'routine_postback'});
    assert.deepEqual(events[0].payload.mentions,[]);
    assert.equal(events[0].payload.actor_npub,actors.writer.npub);
    for(const marker of [null,actors.tower.id]) {
      await assert.rejects(sql`INSERT INTO flightdeck_pg_messages
        (workspace_id,scope_id,channel_id,body,created_by_actor_id,updated_by_actor_id,routine_author_id)
        VALUES(${workspace},${channel.scope_id},${channel.id},'forged',${actors.tower.id},${actors.tower.id},${marker})`,/foreign key/);
    }
    assert.equal(message.body,result.delivery.body);
    console.log('Routine delivery passed with double install, zero service access, revoked ACL, spoof rejection, one refresh and no agent dispatch');
    assert.equal(message.created_by_actor_id,actors.writer.id);
    assert.deepEqual(message.metadata.mentions,[]);
    assert.equal(message.metadata.routine_run.run_id,deliver.occurrence_id);
    assert.ok((await import('nostr-tools')).verifyEvent(message.metadata.agent_instruction_signature.nostr_event));
    const api=await tower('src/services/flightdeck-pg-api.ts');
    const list={workspaceId:workspace,channelId:channel_id,limit:10};
    const checkRoot=async (threadId,sourceId,legacy=false)=>{
      const threads=await api.listFlightDeckPgChannelThreads(list,sql);
      const roots=threads.filter(t=>t.source_message_id===sourceId);
      assert.equal(roots.length,1);
      assert.equal(roots[0].id,threadId);
      assert.equal(roots[0].source_message_body,answer);
      assert.equal(roots[0].created_by_actor_id,legacy?actors.reader.id:actors.writer.id);
      const [root]=await api.listFlightDeckPgChannelMessages({...list,threadId},sql);
      assert.equal(root.thread_source_message_id,sourceId);
      assert.equal(root.id,sourceId);
      assert.equal(root.updated_by_actor_id,legacy?actors.tower.id:actors.writer.id);
      const link=root.metadata.routine_run;
      const admission=await readAdmission(link.run_id);
      assert.deepEqual(link,{...(legacy?{}:{app_npub:as("reader").app}),workspace_id:workspace,channel_id,scope_id:admission.scope_id,
        version_id:admission.version_id,routine_id:admission.subject_id,run_id:admission.occurrence_id});
      assert.equal(root.mention_activity_version,roots[0].activity_version);
      assert.ok(Number(root.mention_activity_version)>0);
      assert.equal((await sql`SELECT 1 FROM flightdeck_pg_resource_view_states
        WHERE resource_id=${threadId}`).length,legacy?0:1);
      assert.equal((await sql`SELECT id FROM flightdeck_pg_outbox_events WHERE entity_id=${threadId}
        AND event_type='flightdeck_pg.thread.created'`).length,1);
      return root;
    };
    await checkRoot(message.thread_id,message.id);
    assert.equal(events[0].payload.thread_id,message.thread_id);
    assert.equal((await post('reader',deliver)).message_id,delivered);

    const seedLegacy=async (source,occurrence_id)=>{
      const metadata=structuredClone(source.metadata);
      metadata.routine_run.run_id=occurrence_id;
      const signature=metadata.agent_instruction_signature;
      delete metadata.routine_run.app_npub;
      signature.signer_npub=actors.tower.npub;
      const {kind,content,created_at}=signature.nostr_event;
      const tags=[['protocol',signatures.AGENT_INSTRUCTION_SIGNATURE_PROTOCOL],['body_sha256',hash(content)],
        ...['workspace_id','channel_id','scope_id','routine_id','version_id','run_id'].map(k=>[k,metadata.routine_run[k]]),
        ['mentions_sha256',signatures.canonicalMentionsSha256([])]];
      signature.nostr_event=finalizeEvent({kind,content,created_at,tags},nip19.decode(signer).data);
      const messageId=id();
      const author=actors.tower.id;
      await sql.begin(async tx=>{
        await tx`INSERT INTO flightdeck_pg_messages
          (id,workspace_id,scope_id,channel_id,body,created_by_actor_id,updated_by_actor_id,client_request_id,metadata,routine_author_id)
          VALUES(${messageId},${workspace},${channel.scope_id},${channel_id},${answer},${author},${author},
          ${'execution:'+occurrence_id},${tx.json(metadata)},${author})`;
        await tx`INSERT INTO nstack_app.execution_deliveries(occurrence_id,message_id,service_actor_id)
          VALUES(${occurrence_id},${messageId},${author})`;
      });
      return {metadata,messageId};
    };
    const {repairRoutineThread}=await tower('scripts/repair-routine-thread.ts');
    // Seed a second completed occurrence exactly as the unthreaded publisher did.
    const end=await (async()=>{
      const previous=await claim(edit,finished.id);
      const start=await post('reader',previous);
      const occurrence_id=previous.intent.occurrence_id;
      const completed=await post('reader',{...signed('reader',{...edit,occurrence_id,previous_id:start.id,
        action:'complete',result_sha256:digest(result)},device),result});
      const {metadata,messageId}=await seedLegacy(message,occurrence_id);
      const {executionAdmission}=await tower('src/app-data/execution-admission.ts');
      const repair=(patch={},role='reader')=>executionAdmission(as(role),{...deliver,occurrence_id},
        {messageId,bytes:6942,apply:true,...patch});
      await assert.rejects(repair({messageId:id()}),/repair_conflict/);
      await assert.rejects(repair({},'writer'),/unavailable/);
      assert.equal((await repair({apply:false})).ready,true);
      await assert.rejects(repair({bytes:6941}),/repair_conflict/);
      await sql`UPDATE flightdeck_pg_messages SET row_version=2 WHERE id=${messageId}`;
      await assert.rejects(repair(),/repair_conflict/);
      await sql`UPDATE flightdeck_pg_messages SET row_version=1,
        metadata=jsonb_set(metadata,'{agent_instruction_signature,nostr_event,sig}','"invalid"')
        WHERE id=${messageId}`;
      await assert.rejects(repair(),/repair_conflict/);
      await sql`UPDATE flightdeck_pg_messages SET metadata=${sql.json(metadata)} WHERE id=${messageId}`;
      await sql`ALTER TABLE flightdeck_pg_outbox_events ADD CONSTRAINT fail_repair
        CHECK (event_type<>'flightdeck_pg.message.updated') NOT VALID`;
      await assert.rejects(repair(),/fail_repair/);
      await sql`ALTER TABLE flightdeck_pg_outbox_events DROP CONSTRAINT fail_repair`;
      assert.equal((await repair({apply:false})).ready,true);
      const repaired=await Promise.all([repair(),repair()]);
      assert.deepEqual(repaired.map(r=>r.replayed).sort(),[false,true]);
      const threadId=repaired[0].thread_id;
      assert.equal(repaired[1].thread_id,threadId);
      const repairedRoot=await checkRoot(threadId,messageId,true);
      assert.deepEqual(repairedRoot.metadata,JSON.parse(JSON.stringify(metadata)));
      assert.equal(Number(repairedRoot.row_version),2);
      assert.equal((await post('reader',{...deliver,occurrence_id})).message_id,messageId);
      const mentions=[{type:'agent',actor_id:actors.writer.id,npub:actors.writer.npub}];
      await sql.begin(async tx=>{
        const reply=await api.createFlightDeckPgMessage({workspaceId:workspace,channel,threadId,
          actorId:actors.reader.id,body:'@Writer Reply',metadata:{mentions}},tx);
        await api.touchFlightDeckPgThreadAfterMessage({workspaceId:workspace,threadId,
          actorId:actors.reader.id,latest:reply.body},tx);
      });
      const replies=await api.listFlightDeckPgChannelMessages({...list,threadId},sql);
      assert.equal(replies.length,2);
      assert.deepEqual(replies[1].metadata.mentions,mentions);
      assert.equal((await repair()).replayed,true);
      console.log('Routine linked roots, repair rollback, concurrent adoption, reply and reload passed');
      return completed;
    })();
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE id=${permission.id}`;
    await post('reader',deliver,404);
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=NULL WHERE id=${permission.id}`;
    const beforeCancel=await claim(edit,end.id);
    const cancelled=await post('owner',{intent:{...routine,action:'cancel',previous_id:end.id}});
    await post('reader',tick(edit),404);
    const resumed={...edit,decision_id:id()};
    const restored=await post('owner',{intent:{...resumed,action:'assign',previous_id:cancelled.id}});
    assert.deepEqual((await post('reader',{...routine,action:'pending'})).pending,[]);
    await post('reader',signed('reader',{...resumed,action:'claim',start_mode:'bound-v1',previous_id:restored.id,
      occurrence_id:beforeCancel.intent.occurrence_id},device),404);
    const waiting=await claim(resumed,restored.id);
    const activeRun=await claim(resumed,restored.id);
    const startEvent=await post('reader',activeRun);
    const archive=version=>({client_mutation_id:id(),ops:[{table:'routines',key:subject_id,
      kind:'update',expected_row_version:version,data:{state:'archived'}}]});
    await assert.rejects(service.batch(as('approver'),archive('8')),/unavailable/);
    assert.equal((await service.batch(as('writer'),archive('7'))).conflict,true);
    const deletion=archive('8');
    assert.equal((await service.batch(as('writer'),deletion)).results[0].row.state,'archived');
    assert.equal((await service.batch(as('writer'),deletion)).replayed,true);
    assert.equal((await state('paused',8)).conflict,true);
    assert.equal((await service.read(as('reader'),'routines',subject_id)).row.state,'archived');
    await post('reader',tick(resumed),404);
    await post('reader',signed('reader',{...waiting.intent,previous_id:startEvent.id},device),404);
    const lastRun=await post('reader',{...signed('reader',{...resumed,action:'complete',
      occurrence_id:activeRun.intent.occurrence_id,previous_id:startEvent.id,result_sha256:digest(result)},device),result});
    await post('owner',{intent:{...routine,action:'cancel',previous_id:lastRun.id}});
    await post('reader',tick(edit),404);
    assert.deepEqual((await post('reader',{channel_id,action:'history'})).items.find(x=>x.completion===done.id).result,result);
    const move={client_mutation_id:id(),ops:[{table:'routines',key:subject_id,kind:'update',
      expected_row_version:'9',container_id:other.id,data:{name,state:'paused'}}]};
    await assert.rejects(service.batch(as('reader'),move),/unavailable/);
    const [destination]=await sql`INSERT INTO flightdeck_pg_scopes(workspace_id,name,kind,created_by_actor_id)
      VALUES(${workspace},'Separate','project',${actors.owner.id}) RETURNING id`;
    await sql`UPDATE flightdeck_pg_channels SET scope_id=${destination.id} WHERE id=${other.id}`;
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE resource_channel_id=${other.id}
      AND principal_actor_id=${actors.writer.id} AND permission='channel.write'`;
    await assert.rejects(service.batch(as('writer'),move),/unavailable/);
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=NULL WHERE resource_channel_id=${other.id}
      AND principal_actor_id=${actors.writer.id} AND permission='channel.write'`;
    const oldPayload=(await service.read(as('writer'),'routine_editions',edit.version_id)).row.payload;
    const newVersion=id();
    move.ops.push({table:'routine_editions',kind:'insert',key:newVersion,container_id:other.id,
      expected_row_version:'0',data:{payload:{...oldPayload,version_id:newVersion,version_no:3,
        triggers:[{kind:'manual',trigger_key:'manual',config_json:JSON.stringify({channel_id:other.id,scope_id:destination.id})}]}}});
    await service.batch(as('writer'),move);
    assert.equal((await service.read(as('writer'),'routine_editions',newVersion)).row.container_id,other.id);
    assert.equal((await service.read(as('writer'),'routines',subject_id)).row.container_id,other.id);
    assert.equal((await service.read(as('writer'),'routine_editions',edit.version_id)).row.container_id,channel_id);
    await post('reader',deliver,404);
    await sql`DELETE FROM flightdeck_pg_permission_grants WHERE id=${permission.id}`;
    // An offline workspace device receives a manual request once. The
    // requesting human cannot sign the start or turn a preview into a post.
    const manageDevice=intent=>post('owner',{intent},200,as('owner'),false,'/devices');
    const {nonce}=await manageDevice({action:'challenge'});
    const fingerprint=enroll.intent.verified_fingerprint;
    const registration={action:'enroll',device_suite:'nostr-v1',public_key:publicHex(device),
      verified_fingerprint:fingerprint,name:'Assigned Mac',nonce};
    const {devices}=await post('owner',signed('owner',registration,device),200,as('owner'),false,'/devices');
    const key=devices[0].binding_id;
    const [group]=await sql`INSERT INTO flightdeck_pg_groups(workspace_id,name,kind)
      VALUES(${workspace},'Routine hosts','custom') RETURNING id`;
    await manageDevice({action:'add_group',binding_id:key,group_id:group.id});
    for(const verb of ['channel.read','channel.write']) await sql`INSERT INTO flightdeck_pg_permission_grants
      (workspace_id,principal_type,principal_group_id,resource_type,resource_channel_id,permission)
      VALUES(${workspace},'group',${group.id},'channel',${channel_id},${verb})`;
    const subject=id(), version=id();
    await mutate('routines',subject,{name:'Remote fixture',state:'active'});
    const payload={...oldPayload,routine_id:subject,assigned_device_id:key,version_id:version,version_no:1,
      triggers:[{kind:'manual',trigger_key:'manual',config_json:JSON.stringify({channel_id,scope_id:channel.scope_id,post_to_chat:true})}]};
    await mutate('routine_editions',version,{payload});
    const pins={...edit,subject_id:subject,binding_id:key,version_id:version,grant_id:version,decision_id:id(),payload_sha256:digest(payload)};
    // Assignment is the edition's approval and stays human-only: an agent with the same grants is refused.
    await sql`UPDATE flightdeck_pg_actors SET kind='agent' WHERE id=${actors.owner.id}`;
    await post('owner',{intent:{...pins,action:'assign',previous_id:null}},404);
    await sql`UPDATE flightdeck_pg_actors SET kind='human' WHERE id=${actors.owner.id}`;
    const assigned=await post('owner',{intent:{...pins,action:'assign',previous_id:null}});
    const request={...manual,subject_id:subject,version_id:version,source_id:id(),post_to_chat:false};
    await post('writer',request,404);
    const {occurrence_id}=await post('owner',request);
    assert.equal((await post('owner',request)).occurrence_id,occurrence_id);
    await post('owner',{...request,post_to_chat:true},404);
    const inbox={action:'pending',fingerprint};
    assert.equal((await post('owner',{...inbox,fingerprint:'0'.repeat(64)})).pending.length,0);
    assert.equal((await post('owner',inbox)).pending[0].occurrence_id,occurrence_id);
    const intent={...pins,action:'claim',start_mode:'bound-v1',occurrence_id,previous_id:assigned.id};
    await post('owner',signed('owner',intent,device),404);
    const ctx={...as('owner'),actor:nip19.npubEncode(publicHex(device))};
    const [{checksum}]=await sql`SELECT checksum FROM nstack_app.manifests WHERE workspace_id=${workspace}
      AND app_npub=${ctx.app} AND approved ORDER BY version DESC LIMIT 1`;
    const proof=content=>finalizeEvent({kind:27236,created_at:now(),tags:[],content},device);
    const start=async (status,requestIntent=intent,output,path='execution')=>{
      const envelope={binding_id:key,manifest_sha256:checksum,path,
        body:path==='execution/admission'?requestIntent:{result:output,intent:requestIntent,proof:proof(executionDigest(ctx,actors.tower.npub,requestIntent))},nonce:randomBytes(32).toString('hex')};
      const url='https://fixture.invalid/'+workspace+'/apps/'+ctx.app+'/execution/device';
      const response=await appDataRouter.request(url,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({intent:envelope,proof:proof(digest(['nstack.device.v1',actors.tower.npub,workspace,ctx.app,ctx.actor,envelope]))})});
      const text=await response.text();
      assert.equal(response.status,status,text);
      return JSON.parse(text);
    };
    const {start_mode:mode,...oldStart}=intent;
    await start(409,oldStart);
    assert.equal((await post('owner',inbox)).pending[0].occurrence_id,occurrence_id);
    const claimed=await start(200);
    await start(409);
    const complete=(run,previous_id)=>start(200,{...pins,action:'complete',occurrence_id:run,previous_id,
      result_sha256:digest(result)},result);
    const privateEnd=await complete(occurrence_id,claimed.id);
    const deliverDevice=(run,status)=>start(status,{action:'deliver',channel_id,subject_id:subject,
      occurrence_id:run},undefined,'execution/admission');
    await deliverDevice(occurrence_id,404);
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
      VALUES(${workspace},'actor',${actors.owner.id},'channel',${channel_id},'channel.write',${actors.owner.id})`;
    await deliverDevice(occurrence_id,409);
    const shared=await post('owner',{...request,source_id:id(),post_to_chat:true});
    const sharedClaim=await start(200,{...intent,occurrence_id:shared.occurrence_id,previous_id:privateEnd.id});
    const sharedEnd=await complete(shared.occurrence_id,sharedClaim.id);
    const prepared=await start(200,{action:'prepare_chat',channel_id,subject_id:subject,
      occurrence_id:shared.occurrence_id},undefined,'execution/admission');
    assert.equal(prepared.message_id,null);
    await publish(shared.occurrence_id,subject,version);
    const receipt=await deliverDevice(shared.occurrence_id,200);
    const [deviceRoot]=await sql`SELECT * FROM flightdeck_pg_threads WHERE source_message_id=${receipt.message_id}`;
    assert.equal(deviceRoot.created_by_actor_id,actors.writer.id);
    const [deviceMessage]=await sql`SELECT * FROM flightdeck_pg_messages WHERE id=${receipt.message_id}`;
    assert.equal((await sql`SELECT 1 FROM flightdeck_pg_resource_view_states WHERE resource_id=${deviceRoot.id}`).length,1);
    const admitDevice=()=>start(200,{...request,source_id:id(),post_to_chat:true},undefined,'execution/admission');
    const local=await admitDevice();
    const localClaim=await start(200,{...intent,occurrence_id:local.occurrence_id,previous_id:sharedEnd.id});
    await complete(local.occurrence_id,localClaim.id);
    const seeded=await seedLegacy(deviceMessage,local.occurrence_id);
    const adopt=(apply=false)=>repairRoutineThread(workspace,channel_id,local.occurrence_id,seeded.messageId,6942,apply);
    assert.equal((await adopt()).ready,true);
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now()
      WHERE principal_actor_id=${actors.owner.id} AND resource_channel_id=${channel_id} AND permission='channel.write'`;
    await assert.rejects(adopt(true),/unavailable/);
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=NULL
      WHERE principal_actor_id=${actors.owner.id} AND resource_channel_id=${channel_id} AND permission='channel.write'`;
    const adopted=await adopt(true);
    assert.equal((await adopt(true)).thread_id,adopted.thread_id);
    const [audit]=await sql`SELECT actor_id,metadata,session_user AS operator FROM flightdeck_pg_audit_events
      WHERE resource_id=${adopted.thread_id} AND action='thread.source_adopt'`;
    assert.equal(audit.actor_id,actors.owner.id);
    assert.equal(audit.metadata.repair_db_operator,audit.operator);
    assert.equal(audit.metadata.executor_id,key);
    assert.equal((await sql`SELECT 1 FROM flightdeck_pg_resource_view_states WHERE resource_id=${adopted.thread_id}`).length,0);
    assert.equal((await deliverDevice(local.occurrence_id,200)).message_id,seeded.messageId);
    console.log('Signed device delivery, private denial, unread state and legacy device repair passed');
    assert.deepEqual((await post('owner',inbox)).pending,[]);
    console.log('Routine direct assignment, paused and archived fences, agent edit and history passed');
    await checkInteractiveThreads();
    return;
  }
  async function chatTools() {
    const {flightDeckPgRouter}=await tower('src/routes/flightdeck-pg.ts');
    const signatures=await tower('src/services/flightdeck-pg-message-signatures.ts');
    const {workspace}=as('writer');
    async function send(role,path,input) {
      const url='https://fixture.invalid/workspaces/'+workspace+'/'+
        (path.startsWith('workrooms/')?'':'channels/'+channel_id+'/')+path;
      const raw=JSON.stringify(input);
      const event=finalizeEvent({kind:27235,created_at:now(),content:'',
        tags:[['u',url],['method','POST'],['payload',hash(raw)],['nonce',id()]]},secrets[role]);
      const response=await flightDeckPgRouter.request(url,{method:'POST',body:raw,
        headers:{authorization:'Nostr '+Buffer.from(JSON.stringify(event)).toString('base64'),'content-type':'application/json'}});
      if(response.status===500) return {status:500,detail:await response.text()};
      return {...await response.json(),status:response.status};
    }
    function signedPost(role,body,threadId=null,extra=[]) {
      const tags=[['protocol',signatures.AGENT_INSTRUCTION_SIGNATURE_PROTOCOL],['body_sha256',hash(body)],
        ['workspace_id',workspace],['channel_id',channel_id],['mentions_sha256',signatures.canonicalMentionsSha256([])]];
      tags.push(...extra);
      if(threadId) tags.push(['thread_id',threadId]);
      const nostr_event=finalizeEvent({kind:signatures.AGENT_INSTRUCTION_SIGNATURE_KIND,
        created_at:now(),content:body,tags},secrets[role]);
      return {body,client_request_id:id(),...(threadId?{thread_id:threadId}:{create_thread:true}),
        message_signature:{version:1,signer_npub:actors[role].npub,nostr_event,body_sha256:hash(body)}};
    }
    return {send,signedPost,signatures,workspace};
  }
  async function checkInteractiveThreads() {
    const {send,signedPost,signatures,workspace}=await chatTools();
    const denied=signedPost('approver','Denied');
    assert.equal((await send('approver','messages',denied)).status,403);
    assert.equal((await sql`SELECT id FROM flightdeck_pg_messages WHERE client_request_id=${denied.client_request_id}`).length,0);
    // A failure in the final thread event must roll back the root, activity,
    // audit and all earlier message events, leaving the request key reusable.
    const rollback=signedPost('writer','Rollback root');
    const counts=async()=> (await sql`SELECT
      (SELECT count(*) FROM flightdeck_pg_threads) AS threads,
      (SELECT count(*) FROM flightdeck_pg_messages) AS messages,
      (SELECT count(*) FROM flightdeck_pg_resource_view_states) AS views,
      (SELECT count(*) FROM flightdeck_pg_audit_events) AS audits,
      (SELECT count(*) FROM flightdeck_pg_outbox_events) AS events`)[0];
    const before=await counts();
    await sql`ALTER TABLE flightdeck_pg_outbox_events ADD CONSTRAINT fail_thread_event
      CHECK(event_type <> 'flightdeck_pg.thread.created') NOT VALID`;
    const failure=await send('writer','messages',rollback);
    assert.equal(failure.status,500);
    await sql`ALTER TABLE flightdeck_pg_outbox_events DROP CONSTRAINT fail_thread_event`;
    assert.deepEqual(await counts(),before);
    assert.equal((await send('writer','messages',rollback)).status,201);
    for(const kind of ['human','agent']) {
      await sql`UPDATE flightdeck_pg_actors SET kind=${kind} WHERE id=${actors.writer.id}`;
      const input=signedPost('writer','Root '+kind);
      const attempts=await Promise.all([send('writer','messages',input),send('writer','messages',input)]);
      assert.deepEqual(attempts.map(r=>r.status).sort(),[200,201],JSON.stringify(attempts.map(r=>r.error??r.code)));
      const created=attempts.find(r=>r.created);
      const {thread,message}=created;
      assert.ok(created.view_state_outbox && created.thread_outbox && created.audit);
      assert.equal(thread.source_message_id,message.id);
      assert.equal(message.thread_id,thread.id);
      assert.equal(message.created_by_actor_npub,actors.writer.npub);
      assert.equal(message.metadata.agent_instruction_signature.nostr_event.id,input.message_signature.nostr_event.id);
      assert.ok(attempts.every(r=>r.message.id===message.id && r.thread.id===thread.id));
      assert.equal((await sql`SELECT id FROM flightdeck_pg_outbox_events WHERE entity_id=${thread.id}
        AND event_type='flightdeck_pg.thread.created'`).length,1);
      assert.equal((await sql`SELECT 1 FROM flightdeck_pg_resource_view_states WHERE resource_id=${thread.id}
        AND viewer_actor_id=${actors.writer.id}`).length,1);
      const reply=await send('writer','messages',signedPost('writer','Reply',thread.id));
      assert.equal(reply.status,201);
      assert.equal(reply.thread.source_message_id,message.id);
      assert.equal(reply.thread_operation,'thread.update');
    }
    await sql`UPDATE flightdeck_pg_actors SET kind='human' WHERE id=${actors.writer.id}`;
    const standalone=await send('writer','threads',{title:'Standalone'});
    assert.equal(standalone.status,201);
    assert.equal(standalone.thread.source_message_id,null);
    assert.ok(standalone.audit && standalone.outbox);
    const {createFlightDeckPgWorkroom}=await tower('src/services/flightdeck-pg-api.ts');
    const room=await createFlightDeckPgWorkroom({workspaceId:workspace,channel,
      actorId:actors.writer.id,title:'Fixture',goal:'Verify announcement'},sql);
    const started=await send('writer','workrooms/'+room.id+'/start',{row_version:Number(room.row_version)});
    assert.equal(started.status,200);
    assert.equal(started.announcement_thread.source_message_id,started.announcement_message.id);
    assert.equal(started.announcement_message.thread_id,started.workroom.thread_id);
    assert.ok(started.thread_outbox && started.outbox);
    console.log('Signed human and agent roots, retries, denial, rollback, replies, standalone threads and workrooms passed');
  }
  async function assignmentIntent(binding_id,previous_id,subject=subject_id,extra={}) {
    const payload = {[field]:'Reviewed',assigned_device_id:binding_id,subject_id:subject,...extra};
    const version_id = id(), decision_id = id();
    const data = {version_id,grant_id:grant,payload_sha256:digest(payload)};
    await insert('writer','editions',version_id,{payload});
    await insert('approver','decisions',decision_id,data);
    const pin = {channel_id,subject_id:subject,binding_id,family:'decisions',subject_field:'subject_id',decision_id,...data};
    const intent = {...pin,action:'assign',previous_id};
    await post('writer',{intent},404);
    return intent;
  }
  async function assign(...args) {
    const intent = await assignmentIntent(...args);
    const assigned = await post('owner',{intent});
    return {...intent,action:'claim',previous_id:assigned.id,occurrence_id:id()};
  }
  const claim = await assign(binding_id,null);
  const worker = (intent,key=device,age=0) => signed('reader',intent,key,age);
  if(!deviceSuite) {
    const legacy = await assign(binding_id,null,id(),{triggers:[{kind:'api',trigger_key:'api',
      config_json:JSON.stringify({actor_id:actors.writer.id})}]});
    await post('writer',{action:'admit',channel_id,subject_id:legacy.subject_id,version_id:legacy.version_id,
      trigger_key:'api',source_id:id(),inputs:{}},404);
    await post('reader',worker(legacy),404);
  } else {
    const parent=id(), child=id(), listener=id();
    const trigger=(kind,config)=>({kind,trigger_key:kind,config_json:JSON.stringify(config)});
    const b=await assign(binding_id,null,child,{triggers:[trigger('routine',{subject_id:parent})]});
    const a=await assign(binding_id,null,parent,{triggers:[trigger('api',{actor_id:actors.writer.id})],
      steps:[{kind:'trigger_routine',config_json:JSON.stringify({child_subject_id:child,child_version_id:b.version_id})}]});
    const input={action:'admit',channel_id,subject_id:parent,version_id:a.version_id,
      trigger_key:'api',source_id:id(),inputs:{example:1}};
    await post('reader',worker(a),404);
    await post('reader',input,404);
    await post('writer',{...input,version_id:id()},404);
    await post('writer',{...input,channel_id:other.id},404);
    const [one,two]=await Promise.all([post('writer',input),post('writer',input)]);
    assert.ok(one.occurrence_id);
    assert.equal(one.occurrence_id,two.occurrence_id);
    await post('writer',{...input,inputs:{example:2}},409);
    const pending={action:'pending',channel_id,subject_id:parent};
    await post('writer',pending,404);
    assert.equal((await post('reader',pending)).pending.length,1);
    a.occurrence_id=one.occurrence_id;
    const start=await post('reader',worker(a));
    assert.equal((await post('reader',pending)).pending.length,0);
    const handoff={...input,subject_id:child,version_id:b.version_id,trigger_key:'routine',source_id:start.id};
    await post('writer',handoff,404);
    await post('reader',{...handoff,source_id:id()},404);
    b.occurrence_id=(await post('reader',handoff)).occurrence_id;
    const renewParent=await post('reader',worker({...a,action:'renew',previous_id:start.id}));
    const childHead=await post('reader',worker(b));
    const result={result:'ok',data:{example:2},files:[],dir:null};
    const finish=worker({...b,action:'complete',previous_id:childHead.id,result_sha256:digest(result)});
    await post('reader',{...finish,result:{}},400);
    const event=await post('reader',{...finish,result});
    const read={action:'read',channel_id,subject_id:child,occurrence_id:b.occurrence_id};
    await post('reader',{...read,channel_id:other.id},404);
    assert.deepEqual((await post('writer',read)).result,result);
    const history={action:'history',channel_id,limit:1};
    await post('reader',{...history,limit:21},400);
    const page=await post('reader',history);
    assert.equal(page.next_cursor,b.occurrence_id);
    assert.equal(page.items[0].claim_id,childHead.id);
    assert.equal(page.items[0].parent_occurrence_id,a.occurrence_id);
    assert.equal(page.items[0].completion,event.id);
    assert.deepEqual(page.items[0].result,result);
    await post('reader',{...history,channel_id:other.id,cursor:page.next_cursor},404);
    const last=await post('reader',{...history,cursor:page.next_cursor});
    assert.equal(last.items[0].admission.occurrence_id,a.occurrence_id);
    assert.equal(last.next_cursor,null);
    const c=await assign(binding_id,null,listener,{triggers:[trigger('nstack_event',{subject_id:child,version_id:b.version_id})]});
    const notification={...input,subject_id:listener,version_id:c.version_id,trigger_key:'nstack_event',inputs:{}};
    await post('reader',notification,404);
    await post('reader',{...notification,source_id:event.id});
    await post('reader',{...notification,source_id:event.id,inputs:{forged:true}},404);
    await post('writer',{...input,inputs:{oversized:'x'.repeat(65537)}},400);
    const secondInput={...input,source_id:id()};
    const parentDone=await post('reader',worker({...a,action:'complete',previous_id:renewParent.id,result_sha256:digest(result)}));
    const nextParent=await post('reader',worker({...a,previous_id:parentDone.id,
      occurrence_id:(await post('writer',secondInput)).occurrence_id}));
    const nextChild={...b,previous_id:event.id,
      occurrence_id:(await post('reader',{...handoff,source_id:nextParent.id})).occurrence_id};
    const activeChild=await post('reader',worker(nextChild));
    await post('owner',{intent:{action:'cancel',channel_id,subject_id:parent,previous_id:nextParent.id}});
    await post('reader',worker({...nextChild,action:'renew',previous_id:activeChild.id}),404);
    await post('reader',worker({...nextChild,action:'complete',previous_id:activeChild.id,result_sha256:digest(result)}),404);
    await post('reader',handoff,404);
    // A new edition of the parent cannot feed on its own child's historical output.
    const cancelledHead=(await post('reader',{intent:{action:'inspect',subject_id:parent,channel_id}})).head;
    const cyclic=await assign(binding_id,cancelledHead.id,parent,
      {triggers:[trigger('nstack_event',{subject_id:child,version_id:b.version_id})]});
    await post('reader',{...notification,subject_id:parent,version_id:cyclic.version_id,source_id:event.id},404);
    if(deviceSuite==='nostr-v1') {
      const scheduled=await assign(binding_id,null,id(),{triggers:[trigger('schedule',{})]});
      const tick={...input,subject_id:scheduled.subject_id,version_id:scheduled.version_id,
        trigger_key:'schedule',source_id:id(),inputs:{}};
      await post('writer',tick,404);
      const {occurrence_id}=await post('reader',tick);
      assert.equal((await post('reader',tick)).occurrence_id,occurrence_id);
      const intent={...scheduled,occurrence_id};
      await post('reader',worker(intent,wrong),404);
      const attempts=await Promise.all([intent,intent].map(d=>post('reader',worker(d),0)));
      assert.deepEqual(attempts.map(x=>x.status).sort(),[200,409]);
      const previous_id=attempts.find(x=>x.status===200).id;
      await post('reader',{...worker({...intent,previous_id,action:'complete',result_sha256:digest(result)}),result});
      assert.deepEqual((await post('reader',history)).items[0].result,result);
    }
    console.log(deviceSuite,'admission, deduplication, parent renewal, child output and scoped event checks passed');
  }
  if(deviceSuite==='nostr-v1') {
    const {createApp}=await tower('src/server.ts');
    const api=createApp();
    const ctx={...as('owner'),actor:nip19.npubEncode(publicHex(device))};
    const manage=(intent,status=200,role='owner',proof)=>post(role,{intent,proof},status,as(role),false,'/devices');
    const enrollDevice=async()=>{
      const {nonce}=await manage({action:'challenge'});
      const intent={action:'enroll',device_suite:'nostr-v1',public_key:publicHex(device),
        verified_fingerprint:enroll.intent.verified_fingerprint,name:'Fixture Mac',nonce};
      await manage(intent,404,'owner',signed('owner',intent,wrong).proof);
      await manage(intent,404,'owner',signed('owner',intent,device,90).proof);
      const bad={...intent,verified_fingerprint:'0'.repeat(64)};
      await manage(bad,404,'owner',signed('owner',bad,device).proof);
      const shared={...intent,public_key:publicHex(secrets.reader),verified_fingerprint:hash(Buffer.from(publicHex(secrets.reader),'hex'))};
      await manage(shared,404,'owner',signed('owner',shared,secrets.reader).proof);
      const expired={...intent,...await manage({action:'challenge'})};
      const expiredIntent={...intent,nonce:expired.nonce};
      await sql`UPDATE nstack_app.device_nonces SET expires_at=now() WHERE nonce=${expired.nonce}`;
      await manage(expiredIntent,404,'owner',signed('owner',expiredIntent,device).proof);
      const proof=signed('owner',intent,device).proof;
      const response=await manage(intent,200,'owner',proof);
      await manage(intent,404,'owner',proof);
      return response.devices[0].binding_id;
    };
    await manage({action:'challenge'},404,'reader');
    const key=await enrollDevice();
    const [{checksum}]=await sql`SELECT checksum FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved`;
    const signIntent=(intent,secret=device)=>({intent,proof:finalizeEvent({kind:27236,created_at:now(),tags:[],
      content:intent.path?digest(['nstack.device.v1',actors.tower.npub,ctx.workspace,ctx.app,ctx.actor,intent]):executionDigest(ctx,actors.tower.npub,intent)},secret)});
    const envelope=(path,body={},secret=device)=>signIntent({binding_id:key,manifest_sha256:checksum,path,body,nonce:randomBytes(32).toString('hex')},secret);
    const send=async(payload,status=200,workspace=ctx.workspace)=>{
      const url='https://fixture.invalid/api/v5/workspaces/'+workspace+'/apps/'+ctx.app+'/execution/device';
      const response=await api.request(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
      const result=await response.json();
      assert.equal(response.status,status,payload.intent.path+' '+JSON.stringify(result));
      return result;
    };
    const call=(path,body,status)=>send(envelope(path,body),status);
    // Machine-signed model identifiers on the existing directory record.
    {
      const listed=async(role='owner')=>(await manage({action:'list'},200,role)).devices.find(d=>d.binding_id===key);
      let entry=await listed();
      assert.equal(entry.model_ids,null);
      assert.equal(entry.models_reported_at,null);
      const report=await call('models',{model_ids:['claude-opus-5-5','gpt-5.5']});
      assert.deepEqual(report.model_ids,['claude-opus-5-5','gpt-5.5']);
      assert.equal(report.binding_id,key);
      const {MAX_MODEL_IDS}=await tower('src/app-data/execution-devices.ts');
      for(const model_ids of [['a','a'],['has space'],'claude',Array.from({length:MAX_MODEL_IDS+1},(_,i)=>'m'+i)])
        await call('models',{model_ids},422);
      await call('models',{model_ids:['x'],provider:'secret'},400);
      await send(envelope('models',{model_ids:['forged']},wrong),404);
      const once=envelope('models',{model_ids:['claude-sonnet-5-5']});
      await send(once);
      await send(once,404);
      entry=await listed();
      assert.deepEqual(entry.model_ids,['claude-sonnet-5-5']);
      assert.ok(Date.parse(entry.models_reported_at)>=Date.parse(report.models_reported_at));
      assert.deepEqual((await listed('reader'))?.model_ids,['claude-sonnet-5-5']);
      await call('models',{model_ids:[]});
      assert.deepEqual((await listed()).model_ids,[]);
      // Unchanged lists append nothing, even when reported concurrently.
      const firstEmpty=(await listed()).models_reported_at;
      assert.equal((await call('models',{model_ids:[]})).models_reported_at,firstEmpty);
      await Promise.all([1,2,3].map(()=>call('models',{model_ids:[]})));
      assert.equal((await listed()).models_reported_at,firstEmpty);
      const [models]=await sql`SELECT count(*)::int AS n FROM nstack_app.device_changes WHERE device_id=${key} AND action='models'`;
      assert.equal(models.n,3);
      await assert.rejects(sql`INSERT INTO nstack_app.device_changes(device_id,manager_id,action,request_id,model_ids)
        VALUES(${key},${actors.owner.id},'models',${id()},'[]')`,{code:'23514'});
      await assert.rejects(sql`INSERT INTO nstack_app.device_changes(device_id,action,request_id)
        VALUES(${key},'models',${id()})`,{code:'23514'});
      await assert.rejects(sql`INSERT INTO nstack_app.device_changes(device_id,action,request_id)
        VALUES(${key},'revoke',${id()})`,{code:'23514'});
      console.log('Machine model reports: signed, replay-safe, bounded, append-only, deduplicated and listed');
    }
    // A second, empty workspace has no channel ledger and reuses the same installation key.
    const [secondWorkspace]=await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,
      workspace_owner_npub,app_npub,name,created_by_actor_id)
      SELECT tower_service_npub,${nip19.npubEncode(getPublicKey(generateSecretKey()))},workspace_owner_npub,app_npub,'Second',created_by_actor_id
      FROM flightdeck_pg_workspaces WHERE id=${ctx.workspace} RETURNING id`;
    const ws=secondWorkspace.id, owner=actors.owner.id;
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role)
      VALUES(${ws},${owner},'member') ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission)
      VALUES(${ws},'actor',${owner},'workspace','workspace.manage')`;
    const manager={...as('owner'),workspace:ws};
    const [{manifest}]=await sql`SELECT manifest FROM nstack_app.manifests WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND approved`;
    await service.registration(manager);
    await service.stage(manager,{expected_manifest_version:0,manifest});
    await service.approve(manager,{manifest_version:1,manifest_sha256:checksum});
    const secondPost=(body,status=200)=>post('owner',body,status,manager,false,'/devices');
    const challenge=await secondPost({intent:{action:'challenge'}});
    const enrollIntent={action:'enroll',nonce:challenge.nonce,name:'Mac',device_suite:'nostr-v1',
      public_key:publicHex(device),verified_fingerprint:enroll.intent.verified_fingerprint};
    const secondProof=finalizeEvent({kind:27236,created_at:now(),tags:[],
      content:executionDigest(manager,actors.tower.npub,enrollIntent)},device);
    const secondKey=(await secondPost({intent:enrollIntent,proof:secondProof})).devices[0].binding_id;
    assert.notEqual(secondKey,key);
    const discoverSecond=()=>{
      const intent={...envelope('discover').intent,binding_id:secondKey};
      const proof=finalizeEvent({kind:27236,created_at:now(),tags:[],
        content:digest(['nstack.device.v1',actors.tower.npub,ws,ctx.app,ctx.actor,intent])},device);
      return send({intent,proof},200,ws);
    };
    await discoverSecond();
    await send(envelope('discover'),404,ws);
    await send(signIntent({...envelope('discover').intent,manifest_sha256:'0'.repeat(64)}),404);
    const discover=envelope('discover');
    assert.deepEqual((await send(discover)).channel_ids,[]);
    await send(discover,404);
    await send(envelope('discover',{},wrong),404);
    await send(envelope('discover'),404,id());
    await call('batch',{},404);
    const [group]=await sql`INSERT INTO flightdeck_pg_groups(workspace_id,name,kind)
      VALUES(${ctx.workspace},'Devices','custom') RETURNING id`;
    const [child]=await sql`INSERT INTO flightdeck_pg_groups(workspace_id,name,kind)
      VALUES(${ctx.workspace},'Child','custom') RETURNING id`;
    await sql`INSERT INTO flightdeck_pg_group_edges(workspace_id,parent_group_id,child_group_id)
      VALUES(${ctx.workspace},${group.id},${child.id})`;
    const membership={binding_id:key,group_id:child.id};
    await secondPost({intent:{...membership,binding_id:secondKey,action:'add_group'}},404);
    const add=()=>manage({...membership,action:'add_group'});
    await add();
    const grantPermission=permission=>sql`INSERT INTO flightdeck_pg_permission_grants
      (workspace_id,principal_type,principal_group_id,resource_type,resource_channel_id,permission)
      VALUES(${ctx.workspace},'group',${group.id},'channel',${channel_id},${permission})`;
    await grantPermission('channel.read');
    assert.deepEqual((await call('discover',{})).channel_ids,[channel_id]);
    await sql`UPDATE flightdeck_pg_channels SET archived_at=now() WHERE id=${channel_id}`;
    assert.deepEqual((await call('discover',{})).channel_ids,[]);
    await sql`UPDATE flightdeck_pg_channels SET archived_at=NULL WHERE id=${channel_id}`;
    const privateId=id();
    await service.mutate(as('owner'),'private_data',privateId,{client_mutation_id:id(),expected_row_version:'0',data:{note:'private'}},'insert');
    await call('tables/private_data/rows/'+privateId,{},404);
    assert.deepEqual((await call('tables/private_data/query',{})).rows,[]);
    const storage=await tower('src/services/storage.ts');
    storage.enableInMemoryStorageForTest();
    try {
      for(const path of ['doc','file']) {
        const bytes=Buffer.from('Authorised input');
        const [object]=await sql`INSERT INTO v4_storage_objects(owner_npub,created_by_npub,content_type,size_bytes,sha256_hex,storage_path,completed_at)
          VALUES(${actors.owner.npub},${actors.owner.npub},'text/plain',${bytes.length},${hash(bytes)},${id()},now()) RETURNING *`;
        await storage.writeAuthorizedStorageBytes(object,bytes);
        const [entity]=await sql`INSERT INTO ${sql('flightdeck_pg_'+path+'s')}
          (workspace_id,scope_id,channel_id,storage_object_id,${sql(path==='doc'?'title':'display_name')},created_by_actor_id,updated_by_actor_id)
          VALUES(${ctx.workspace},${channel.scope_id},${channel_id},${object.id},'Input',${owner},${owner}) RETURNING id`;
        await sql`INSERT INTO flightdeck_pg_storage_links(workspace_id,scope_id,channel_id,entity_type,entity_id,storage_object_id,created_by_actor_id)
          VALUES(${ctx.workspace},${channel.scope_id},${channel_id},${path},${entity.id},${object.id},${owner})`;
        const pin={channel_id,id:entity.id,revision:'1'};
        await call(path,pin,404);
        await grantPermission(path+'.read');
        await call(path,{...pin,revision:'2'},404);
        await call(path,{...pin,channel_id:other.id},404);
        assert.equal((await call(path,pin))[path==='doc'?'body':'object'].base64_data,bytes.toString('base64'));
      }
    } finally { storage.resetInMemoryStorageForTest(); }
    const bindingRequest={intent:{channel_id,action:'binding',binding_id:key}};
    assert.equal((await post('owner',bindingRequest)).executor_id,key);
    await call('execution',{intent:{...bindingRequest.intent,channel_id:other.id}},404);
    await call('execution',{intent:{action:'revoke',channel_id,binding_id:key}},404);
    const scheduled=await assign(key,null,id(),{triggers:[{kind:'schedule',trigger_key:'tick',config_json:'{}'}]});
    const tick={action:'admit',subject_id:scheduled.subject_id,channel_id,version_id:scheduled.version_id,
      source_id:id(),trigger_key:'tick',inputs:{}};
    await call('execution/admission',tick,404);
    await grantPermission('channel.write');
    const {occurrence_id}=await call('execution/admission',tick);
    const intent={...scheduled,occurrence_id};
    await call('execution',signIntent(intent,wrong),404);
    const lease=await call('execution',signIntent(intent));
    const renew={...intent,action:'renew',previous_id:lease.id};
    const snapshot=await call('sync',{limit:1});
    await manage({...membership,action:'remove_group'});
    assert.equal((await call('sync',{limit:1,cursor:snapshot.cursor})).reset_required,true);
    await call('execution',signIntent({...renew,action:'complete',result_sha256:hash('result')}),404);
    await call('execution',signIntent(renew),404);
    await add();
    await closeAppData();
    const next=await call('execution',signIntent(renew));
    const result={steps:['agent','fx']};
    const done={...intent,action:'complete',previous_id:next.id,result_sha256:digest(result)};
    await call('execution',{...signIntent(done),result});
    assert.deepEqual((await call('execution/admission',{action:'history',channel_id})).items[0].result,result);
    const second=await call('execution/admission',{...tick,source_id:id()});
    const latest=(await call('execution',{intent:{action:'inspect',channel_id,subject_id:intent.subject_id}})).head;
    let active={...intent,previous_id:latest.id,occurrence_id:second.occurrence_id};
    let running=await call('execution',signIntent(active));
    if(testPort) {
      const bytes=randomBytes(8388609);
      const pins={...active,action:'complete',previous_id:running.id,result_sha256:hash(bytes),size_bytes:bytes.length};
      const storageCall=(body,status)=>call('execution/storage',body,status);
      const {object_id}=await storageCall({action:'create',intent:pins,input:{file_name:'device.bin',
        content_type:'application/octet-stream',client_mutation_id:id()}});
      const target={...pins,object_id};
      for(const [i,part] of [bytes.subarray(0,8388608),bytes.subarray(8388608)].entries()) {
        const {url,headers}=await storageCall({action:'sign',intent:target,input:{
          part_number:i+1,sha256_hex:hash(part),size_bytes:part.length}});
        assert.equal(new URL(url).host,'127.0.0.1:'+testPort);
        assert.equal((await fetch(url.replace('https://','http://'),{method:'PUT',headers,body:part,redirect:'error'})).status,200);
      }
      const finish={action:'complete',...signIntent(target)};
      assert.equal((await storageCall(finish)).state,'completed');
      await manage({...membership,action:'remove_group'});
      await storageCall(finish,404);
      await add();
      assert.equal((await storageCall(finish)).state,'completed');
      const {head}=await call('execution',{intent:{action:'inspect',channel_id,subject_id:intent.subject_id}});
      const nextTick=await call('execution/admission',{...tick,source_id:id()});
      active={...intent,previous_id:head.id,occurrence_id:nextTick.occurrence_id};
      running=await call('execution',signIntent(active));
      console.log('Device multipart receipt replay checks passed');
    }
    await manage({action:'revoke',binding_id:key});
    await call('execution',signIntent({...active,action:'renew',previous_id:running.id}),404);
    await call('discover',{},404);
    await discoverSecond();
    await call('execution',signIntent({...active,action:'complete',previous_id:running.id,result_sha256:hash('result')}),404);
    await call('execution/storage',{action:'status',intent:{...active,action:'complete',previous_id:running.id,
      result_sha256:hash('result'),size_bytes:8388609,object_id:id()}},404);
    assert.notEqual(await enrollDevice(),key);
    await post('owner',bindingRequest,404);
    await post('owner',lookup);
    console.log('Workspace device enrolment, ACL, schedule, restart, history, revoke and reenrol passed');
  }
  const request = worker(claim);
  await post('reader',{intent:claim},404);
  await post('reader',worker(claim,device,-62),409);
  await post('reader',worker(claim,device,61),409);
  await post('reader',{...request,intent:{...claim,device_suite:suite}},400);
  if(v2) {
    const p=request.proof;
    const r=p.sig.slice(0,64), s=p.sig.slice(64);
    const m=challenge('reader',claim,device,p);
    const bytes=Buffer.from(JSON.stringify(m));
    for(const patch of [{id:'forged'},{device_suite:undefined},{device_suite:null},{device_suite:'legacy'},
      {nonce:undefined},{nonce:'A'.repeat(64)},{nonce:randomBytes(32).toString('hex')},
      {created_at:p.created_at+1},{created_at:0.5},{sig:r+scalar(order-BigInt('0x'+s))},
      {sig:scalar(0n)+s},{sig:scalar(order)+s},{sig:r+scalar(0n)},
      {sig:sign('sha256',bytes,device.privateKey).toString('hex')},
      {sig:signMessage(Buffer.from(hash(bytes),'hex'))}])
      await post('reader',{intent:claim,proof:{...p,...patch}},404);
    for(const index of [2,3,4,5,6,9]) {
      const altered=m.slice();
      altered[index]=index===9?{...m[9],action:'renew'}:id();
      await post('reader',{intent:claim,proof:{...p,sig:signMessage(Buffer.from(JSON.stringify(altered)))}},404);
    }
  }
  await post('reader',worker(claim,wrong),404);
  await post('writer',signed('writer',claim,device),404);
  await post('reader',worker(claim,device,120),409);
  if(v2) {
    const legacy=generateSecretKey();
    const content=executionDigest(as('reader'),actors.tower.npub,claim);
    await post('reader',{intent:claim,proof:finalizeEvent({kind:27236,created_at:now(),tags:[],content},legacy)},404);
  }
  await post('reader',request,404,{...as('reader'),workspace:id()});
  await post('reader',request,409,{...as('reader'),app:actors.app.npub});
  await post('reader',worker({...claim,channel_id:other.id}),409);
  await post('reader',{...request,intent:{...claim,occurrence_id:id()}},404);
  for(const field of ['version_id','decision_id','grant_id','binding_id','payload_sha256'])
    await post('reader',worker({...claim,[field]:field==='payload_sha256'?'0'.repeat(64):id()}),404);
  const race = await Promise.all([request,request].map(body=>post('reader',body,0)));
  assert.deepEqual(race.map(x=>x.status).sort(),[200,409]);
  const winner = race.find(x=>x.status===200);
  assert.equal(Date.parse(winner.expires_at)-Date.parse(winner.recorded_at),120000);
  if(v2) {
    const bytes=Buffer.from(JSON.stringify(challenge('reader',claim,device,request.proof)));
    const [row]=await sql`SELECT proof_id FROM nstack_app.execution_events WHERE id=${winner.id}`;
    assert.equal(row.proof_id,'p256-v2.'+hash(bytes));
    await post('reader',{intent:claim,proof:{...request.proof,sig:signMessage(bytes)}},409);
  }
  // A fast client may already think the deadline passed. Use the exact current head.
  const replacement = await assignmentIntent(binding_id,winner.id);
  await post('owner',{intent:replacement},409);
  const renew = {...claim,action:'renew',previous_id:winner.id};
  await post('reader',worker(renew,wrong),404);
  const renewed = await post('reader',worker(renew));
  await post('owner',{intent:replacement},409);
  await post('owner',{intent:{...replacement,previous_id:renewed.id}},409);
  await post('reader',worker(renew),409);
  const complete = {...renew,action:'complete',result_sha256:hash('result'),previous_id:renewed.id};
  await post('reader',worker(complete,wrong),404);
  const {execution} = await tower('src/app-data/execution.ts');
  let published = false;
  const publish = async () => { published = true; throw Error('rollback publication'); };
  await assert.rejects(execution(as('reader'),worker({...complete,previous_id:winner.id}),publish),/execution_conflict/);
  assert.equal(published,false);
  await assert.rejects(execution(as('reader'),worker(complete),publish),/rollback publication/);
  assert.equal(published,true);
  await assert.rejects(execution(as('reader'),worker(complete),async tx=>{
    // Verify a publication inside the same transaction sees the current fence.
    const [event] = await tx`SELECT action FROM nstack_app.execution_events WHERE previous_id=${renewed.id}`;
    assert.equal(event.action,'complete');
    throw Error('rolled back together');
  }),/rolled back together/);
  function resign({intent,proof}) {
    const message=JSON.stringify(challenge('reader',intent,device,proof));
    return {...proof,sig:signMessage(Buffer.from(message))};
  }
  const done = testPort
    ? await checkStorage({sql,worker,resign,post,as,actors,complete,other,hash,field})
    : await post('reader',worker(complete));
  await post('reader',worker(complete),409);
  await post('reader',worker({...claim,previous_id:done.id}),422);
  const another = {...claim,previous_id:done.id,occurrence_id:id()};
  const lease = await post('reader',worker(another));
  if(testPort) await done.recover();
  // Only the disposable cluster administrator can force the deadline into the past.
  await sql`UPDATE nstack_app.execution_events SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${lease.id}`;
  const expired = {...another,action:'renew',previous_id:lease.id};
  await post('reader',worker(expired),409);
  await post('reader',worker({...expired,action:'complete',result_sha256:hash('result')}),409);
  await post('reader',worker({...another,previous_id:lease.id}),409);
  const second = (await post('owner',signed('owner',enrollment(wrong),wrong))).id;
  const moved = await assign(second,lease.id);
  await post('reader',worker(expired),409);
  await post('reader',worker({...moved,occurrence_id:another.occurrence_id},wrong),422);
  await post('reader',worker(moved),404);
  const active = await post('reader',worker(moved,wrong));
  const pending = worker({...moved,action:'renew',previous_id:active.id},wrong);
  const [,concurrent] = await Promise.all([
    post('owner',{intent:{action:'revoke',channel_id,binding_id:second}}),
    post('reader',pending,0)]);
  assert.ok([200,404].includes(concurrent.status));
  await post('approver',{intent:{...lookup.intent,binding_id:second}},404);
  const previous_id = concurrent.id??active.id;
  await post('reader',worker({...moved,previous_id,action:'complete',result_sha256:hash('result')},wrong),404);
  const afterRevoke = await assign(binding_id,previous_id);
  const fresh = await post('reader',worker(afterRevoke));
  const extended = await post('reader',worker({...afterRevoke,action:'renew',previous_id:fresh.id}));
  const retry = await assignmentIntent(binding_id,extended.id);
  await post('owner',{intent:retry},409);
  await sql`UPDATE nstack_app.execution_events SET expires_at=clock_timestamp() WHERE id=${extended.id}`;
  const reassigned = await post('owner',{intent:retry});
  const beforeCancel = await assign(binding_id,reassigned.id);
  const running = await post('reader',worker(beforeCancel));
  const cancelled = await post('owner',{intent:{action:'cancel',channel_id,subject_id,previous_id:running.id}});
  await post('reader',worker({...beforeCancel,action:'renew',previous_id:running.id}),409);
  const final = await assign(binding_id,cancelled.id);
  await revoke('approver','decisions',final.decision_id);
  await post('reader',worker(final),404);
  assert.equal((await post('reader',{intent:{channel_id,subject_id,action:'inspect'}})).head.id,final.previous_id);
  const live = await assign(binding_id,final.previous_id);
  const held = await post('reader',worker(live));
  const stage={action:'create',intent:{...live,action:'complete',previous_id:held.id,
    result_sha256:hash('test'),size_bytes:8388609},input:{file_name:'test',content_type:'text/plain',client_mutation_id:id()}};
  const staged=testPort?await post('reader',stage):null;
  return async () => {
    if(staged) await post('reader',{action:'complete',...worker({...stage.intent,object_id:staged.object_id})},404);
    await post('reader',worker({...live,previous_id:held.id,action:'renew'}),404);
    await post('reader',worker({...live,previous_id:held.id,action:'complete',result_sha256:hash('result')}),404);
    if(staged) {
      await post('owner',{intent:{action:'revoke',channel_id,binding_id}});
      await done.recover();
    }
  };
}

async function checkStorage({sql,worker,resign,post,as,actors,complete,other,hash,field}) {
  const {workspace}=as('reader');
  const {channel_id,subject_id}=complete;
  const {head}=await tower('src/app-data/multipart-provider.ts');
  const {sweepMultipart}=await tower('src/app-data/multipart.ts');
  const bytes=randomBytes(8388608+257);
  const pins={...complete,result_sha256:hash(bytes),size_bytes:bytes.length};
  const create=(intent=pins)=>({action:'create',intent,input:{client_mutation_id:id(),
    file_name:'private.bin',content_type:'application/octet-stream'}});
  const call=(body,status=200)=>post('reader',body,status);
  if(field==='article') {
    await call(create(),404);
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
      VALUES(${workspace},'actor',${actors.reader.id},'channel',${channel_id},'channel.write',${actors.owner.id})`;
  }
  await call(create({...pins,size_bytes:8388608}),400);
  await call(create({...pins,previous_id:id()}),409);
  await call(create({...pins,channel_id:other.id}),404);
  await post('writer',create(),404);
  async function upload(intent) {
    const request=create(intent);
    const {object_id}=await call(request);
    assert.equal((await call(request)).object_id,object_id);
    const target={...intent,object_id};
    for(const [i,part] of [bytes.subarray(0,8388608),bytes.subarray(8388608)].entries()) {
      const {url,headers}=await call({action:'sign',intent:target,
        input:{part_number:i+1,sha256_hex:hash(part),size_bytes:part.length}});
      assert.equal(new URL(url).host,'127.0.0.1:'+testPort);
      const response=await fetch(url.replace('https://','http://'),{method:'PUT',headers,body:part,redirect:'error'});
      assert.equal(response.status,200);
    }
    return {action:'complete',...worker(target)};
  }
  async function stageFile(result_sha256=pins.result_sha256) {
    const intent={...pins,result_sha256};
    const {object_id}=await call({...create(intent),action:'stage'});
    const target={...intent,object_id};
    for(const [i,part] of [bytes.subarray(0,8388608),bytes.subarray(8388608)].entries()) {
      const {url,headers}=await call({action:'sign',staged:true,intent:target,
        input:{part_number:i+1,sha256_hex:hash(part),size_bytes:part.length}});
      assert.equal(new URL(url).host,'127.0.0.1:'+testPort);
      assert.equal((await fetch(url.replace('https://','http://'),{method:'PUT',headers,body:part,redirect:'error'})).status,200);
    }
    return target;
  }
  const wrong=await stageFile(hash('incorrect'));
  await call({action:'prepare',intent:wrong},422);
  const expiredStage=await stageFile();
  const early=await call({action:'prepare',intent:expiredStage});
  await sql`UPDATE nstack_resource_uploads SET expires_at=clock_timestamp() WHERE object_id=${expiredStage.object_id}`;
  await Promise.all([sweepMultipart(),call({action:'complete',...worker({...expiredStage,prepared_id:early.prepared_id})},410)]);
  await sweepMultipart();
  for (const item of [wrong,expiredStage]) {
    const [clean]=await sql`SELECT * FROM nstack_resource_uploads WHERE object_id=${item.object_id}`;
    assert.equal(clean.cleanup_at,null);
    assert.equal(Number(clean.reserved),0);
    assert.equal(await head(clean.storage_path),null);
  }
  const stage={...create(),action:'stage'};
  delete process.env.NSTACK_EXECUTION_STAGING;
  await call(stage,503);
  process.env.NSTACK_EXECUTION_STAGING='versioned-v1';
  const staged=await call(stage);
  const target={...pins,object_id:staged.object_id};
  await call({...stage,input:{...stage.input,file_name:'changed.bin'}},409);
  const status={action:'status',staged:true,intent:target};
  const prepare={action:'prepare',intent:target};
  const readStage={action:'read',channel_id,object_id:target.object_id};
  const renewStage=async()=>{
    const {size_bytes,result_sha256,object_id,...base}=target;
    const latest=await call(worker({...base,action:'renew'}));
    await call(status,409);
    target.previous_id=pins.previous_id=latest.id;
    stage.intent.previous_id=latest.id;
    assert.equal((await call(stage)).object_id,target.object_id);
  };
  const originalDeadline=Date.parse((await call({intent:{action:'inspect',channel_id,subject_id}})).head.expires_at);
  let lastPut;
  for(const [i,part] of [bytes.subarray(0,8388608),bytes.subarray(8388608)].entries()) {
    const input={part_number:i+1,sha256_hex:hash(part),size_bytes:part.length};
    const sign={...status,action:'sign',input};
    const {url,headers,expires_at}=await call(sign);
    assert(Date.parse(expires_at)<=Date.now()+120000);
    await call({...sign,input:{...input,sha256_hex:hash('other')}},409);
    assert.equal(new URL(url).host,'127.0.0.1:'+testPort);
    if(i===1) {
      const bad=await fetch(url.replace('https://','http://'),{
        method:'PUT',headers,body:randomBytes(part.length),redirect:'error'});
      assert(!bad.ok);
    }
    if(process.env.EXECUTION_SLOW_TEST==='1' && field==='article') await Bun.sleep(62000);
    lastPut=()=>fetch(url.replace('https://','http://'),{method:'PUT',headers,body:part,redirect:'error'});
    assert.equal((await lastPut()).status,200);
    await renewStage();
    assert.equal((await call(status)).parts.length,i+1);
  }
  if(process.env.EXECUTION_SLOW_TEST==='1' && field==='article') {
    assert(Date.now()>originalDeadline);
    console.log('Upload crossed original 120s deadline under timely renewals');
  }
  await call(readStage,404);
  await call({...status,intent:{...target,result_sha256:hash('other')}},404);
  await post('writer',status,404);
  // Interpose at the actual provider read, after assembly and admission commit.
  const {S3Client,GetObjectCommand,HeadObjectCommand}=await import('@aws-sdk/client-s3');
  async function duringRead(callback,request,expected,Command=GetObjectCommand) {
    const send=S3Client.prototype.send;
    let fired=false;
    S3Client.prototype.send=async function(command,...args) {
      if(!fired && command instanceof Command) {
        fired=true;
        await callback();
      }
      return send.call(this,command,...args);
    };
    try { return await call(request,expected); }
    finally { S3Client.prototype.send=send; assert(fired); }
  }
  await duringRead(async()=>{
    await sql`UPDATE nstack_resource_uploads SET lease_until=now() WHERE object_id=${target.object_id}`;
  },prepare,503);
  assert(!(await call(status)).prepared_id);
  // Simulate an endpoint which strips version identity despite operator opt-in.
  const originalSend=S3Client.prototype.send;
  S3Client.prototype.send=async function(command,...args) {
    const response=await originalSend.call(this,command,...args);
    if(command instanceof HeadObjectCommand) delete response.VersionId;
    return response;
  };
  try { await call(prepare,503); } finally { S3Client.prototype.send=originalSend; }
  assert(!(await call(status)).prepared_id);
  const ready=[await duringRead(async()=>{
    await renewStage();
    assert(!(await call(prepare)).prepared_id);
    await sweepMultipart();
  },prepare)];
  const abandoned=await stageFile();
  await duringRead(async()=>{
    await call({action:'abort',staged:true,intent:abandoned});
    await sweepMultipart();
  },{action:'prepare',intent:abandoned},409);
  await sweepMultipart();
  const [aborted]=await sql`SELECT * FROM nstack_resource_uploads WHERE object_id=${abandoned.object_id}`;
  assert.equal(aborted.state,'aborted');
  assert.equal(aborted.cleanup_at,null);
  const prepared_id=(await call(prepare)).prepared_id;
  assert(prepared_id&&ready.some(x=>x.prepared_id===prepared_id));
  assert(!(await lastPut()).ok);
  await call(readStage,404);
  const final=()=>({action:'complete',...worker({...target,prepared_id})});
  const staleProof=final();
  await renewStage();
  await call(staleProof,409);
  await call({...final(),...worker({...target,prepared_id:id()})},409);
  await call({...final(),...worker({...target,prepared_id},undefined,65)},409);
  const [rowStage]=await sql`SELECT * FROM nstack_resource_uploads WHERE object_id=${target.object_id}`;
  assert(rowStage.prepared_version);
  const {PutObjectCommand,DeleteObjectCommand}=await import('@aws-sdk/client-s3');
  const key={Bucket:'execution-test',Key:rowStage.storage_path};
  const replacement=await fixtureS3.send(new PutObjectCommand({...key,Body:bytes}));
  await call(final(),422);
  await fixtureS3.send(new DeleteObjectCommand({...key,VersionId:replacement.VersionId}));
  await sql`DELETE FROM flightdeck_pg_permission_grants WHERE workspace_id=${workspace}
    AND resource_channel_id=${channel_id} AND principal_actor_id=${actors.reader.id} AND permission='channel.write'`;
  await call(final(),404);
  await call(status,404);
  await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
    VALUES(${workspace},'actor',${actors.reader.id},'channel',${channel_id},'channel.write',${actors.owner.id})`;
  await duringRead(renewStage,final(),409,HeadObjectCommand);
  await call(readStage,404);
  const publish=final();
  await Promise.all([call(publish),call(publish),sweepMultipart()]);
  assert.equal(hash(await call(readStage)),pins.result_sha256);
  const swapped=await fixtureS3.send(new PutObjectCommand({...key,Body:bytes}));
  await call(readStage,503);
  await fixtureS3.send(new DeleteObjectCommand({...key,VersionId:swapped.VersionId}));
  assert.equal(hash(await call(readStage)),pins.result_sha256);
  const history=(await call({intent:{action:'inspect',channel_id,subject_id}})).head;
  const {result_sha256,size_bytes,...base}=pins;
  pins.occurrence_id=id();
  pins.previous_id=(await call(worker({...base,action:'claim',occurrence_id:pins.occurrence_id,previous_id:history.id}))).id;
  assert.equal((await call(publish)).state,'completed');
  await call({...status,intent:{...pins,object_id:target.object_id}},404);
  console.log(field,'versioned staging passed');
  const corrupt=await upload({...pins,result_sha256:hash('wrong')});
  await call(corrupt,422);
  const [failed]=await sql`SELECT * FROM nstack_resource_uploads WHERE object_id=${corrupt.intent.object_id}`;
  assert.equal(failed.state,'failed');
  await sweepMultipart();
  assert.equal(await head(failed.storage_path),null);
  const losing=await upload(pins);
  const request=await upload(pins);
  const {object_id}=request.intent;
  const read={action:'read',object_id,channel_id};
  await call(read,404);
  await call(worker(request.intent),400);
  await call({...request,proof:corrupt.proof},404);
  await call({action:'complete',...worker({...request.intent,object_id:corrupt.intent.object_id})},404);
  await sql`ALTER TABLE nstack_resource_uploads ADD CONSTRAINT simulate_failure CHECK(state<>'completed') NOT VALID`;
  await call(request,422);
  assert.equal((await sql`SELECT FROM v4_storage_objects WHERE id=${object_id}`).length,0);
  const inspect=async()=> (await call({intent:{action:'inspect',channel_id,subject_id}})).head;
  assert.equal((await inspect()).id,pins.previous_id);
  await sql`ALTER TABLE nstack_resource_uploads DROP CONSTRAINT simulate_failure`;
  // Simulate lease loss during the last metadata update. Even the trigger's
  // change must roll back, allowing a retry with the original proof.
  await sql.unsafe(`CREATE FUNCTION expire_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN UPDATE nstack_app.execution_events SET expires_at=clock_timestamp()-interval '1 second'
      WHERE id='${pins.previous_id}'; RETURN NEW; END $$;
    CREATE TRIGGER lose_fence AFTER UPDATE ON nstack_resource_uploads FOR EACH ROW
      WHEN (NEW.state='completed') EXECUTE FUNCTION expire_at_commit()`);
  await call(request,409);
  assert.equal((await inspect()).id,pins.previous_id);
  assert.equal((await sql`SELECT FROM v4_storage_objects WHERE id=${object_id}`).length,0);
  await sql.unsafe('DROP TRIGGER lose_fence ON nstack_resource_uploads; DROP FUNCTION expire_at_commit()');
  await call({...request,...worker(request.intent,undefined,65)},409);
  const race=await Promise.all([call(request),call(request)]);
  assert(race.some(x=>x.state==='completed'));
  assert.equal((await call(request)).state,'completed');
  await call({...request,proof:{...request.proof,sig:'0'.repeat(128)}},404);
  await call(losing,409);
  const [stale]=await sql`SELECT u.*,e.expires_at AS deadline FROM nstack_resource_uploads u
    JOIN nstack_app.execution_events e ON e.id=${pins.previous_id} WHERE object_id=${losing.intent.object_id}`;
  assert.equal(+stale.expires_at,+stale.deadline);
  await sql`UPDATE nstack_resource_uploads SET expires_at=now() WHERE object_id=${stale.object_id}`;
  await sweepMultipart();
  assert.equal(await head(stale.storage_path),null);
  const [cleaned]=await sql`SELECT * FROM nstack_resource_uploads WHERE object_id=${stale.object_id}`;
  assert.equal(cleaned.state,'expired');
  assert.equal(cleaned.cleanup_at,null);
  const [row]=await sql`SELECT * FROM v4_storage_objects WHERE id=${object_id}`;
  assert(row.core_resource_bound&&!row.is_public&&row.sha256_verified_etag);
  assert.equal(row.sha256_hex,pins.result_sha256);
  assert.equal((await sql`SELECT FROM nstack_app.execution_events WHERE previous_id=${pins.previous_id}`).length,1);
  await call({...read,channel_id:other.id},404);
  await post('reader',read,404,{...as('reader'),app:actors.app.npub});
  await post('reader',read,404,{...as('reader'),workspace:id()});
  assert.equal(hash(await post('approver',read)),pins.result_sha256);
  console.log(field,'verified private multipart passed');
  return {...await inspect(),recover:async()=>{
    // Simulate a lost response, then a delayed retry with expired staging
    // and no remaining publication authority on this predecessor.
    await sql`UPDATE nstack_resource_uploads SET expires_at=now() WHERE object_id=${object_id}`;
    await sql`DELETE FROM flightdeck_pg_permission_grants WHERE workspace_id=${workspace}
      AND resource_channel_id=${channel_id} AND principal_actor_id=${actors.reader.id} AND permission='channel.write'`;
    await call(request,404);
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
      VALUES(${workspace},'actor',${actors.reader.id},'channel',${channel_id},'channel.write',${actors.owner.id})`;
    assert.equal((await call(request)).state,'completed');
    await call({...request,proof:{...request.proof,sig:'0'.repeat(128)}},404);
    await call({...request,intent:{...request.intent,size_bytes:bytes.length+1}},404);
    if(request.proof.device_suite) {
      assert.equal((await call({...request,proof:resign(request)})).state,'completed');
      await call({...request,proof:{...request.proof,id:'forged'}},404);
      await call({...request,...worker(request.intent)},409);
    }
  }};
}
