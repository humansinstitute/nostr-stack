// Run with Bun and PostgreSQL 16 binaries on PATH. Never accepts a DB URL.
// Use the real service layer below HTTP authentication, without signing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID as id, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { nip19 } from 'nostr-tools';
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
  control('-o', '-p ' + port + " -h 127.0.0.1 -k ''", '-l', directory + '/postgres.log', 'start');
  running = true;
  await fixture();
} finally {
  if (running) control('stop', '-m', 'fast');
  rmSync(directory, { recursive: true });
}

async function fixture() {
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
    execFileSync('bun', ['--no-env-file', 'scripts/app-data-install.ts'], {
      cwd: root, env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: url },
    });
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD '${password}'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD '${password}'`);
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = url.replace('//postgres:', '//nstack_app_owner:');
    process.env.NSTACK_APP_DATA_RUNTIME_URL = url.replace('//postgres:', '//nstack_app_runtime:');
    await exercise(sql);
  } finally {
    await closeAppData();
    await sql.end();
  }
}

async function exercise(sql) {
  const actors = {};
  for (const label of ['owner', 'writer', 'approver', 'reader', 'service', 'app', 'routing', 'tower']) {
    const key = nip19.npubEncode(randomBytes(32).toString('hex'));
    [actors[label]] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${key},'human') RETURNING id,npub`;
  }
  const key = label => actors[label].npub;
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
  const [channel] = await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id) VALUES(${legacy.id},${scope.id},'Test','channel',${owner}) RETURNING id`;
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

  // Two independent apps reuse the policy with different immutable payload schemas.
  const build = (slug,field) => {
    const read = slug+'.view', write = slug+'.author';
    const uuid = {type:'uuid'}, ref = {...uuid,immutable:true};
    const foreign = (column,table) => ({columns:[column],table,references:['id'],on_delete:'restrict'});
    const policy = approval => ({mode:'container',read,approval});
    return {app_slug:slug,version:1,verbs:{[read]:'channel.read',[write]:'channel.write'},tables:{
      editions:{profile:'IH',columns:{id:uuid,payload:{type:'json',max_bytes:4096,schema:{
        type:'object',additionalProperties:false,required:[field],properties:{[field]:{type:'string'}}}}},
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
  for (const [slug,field] of [['publishing','article'],['expenses','invoice']]) {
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
    await revoke('approver','decisions',decision);
    const replay = await approve('approver');
    assert.equal(replay.replayed,true);
    assert.equal(replay.unavailable,true);
    await assert.rejects(insert('approver','decisions',id(),data),{code:'23505'});
    await assert.rejects(service.read(manager,'decisions',decision),/unavailable/);
    await assert.rejects(revoke('approver','assignments',grant),/unavailable/);
    await revoke('owner','assignments',grant);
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
