import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { config } from '../src/config';
import { closeDb, setDb } from '../src/db';
import { closeAppData } from '../src/app-data/connections';
import { digest } from '../src/app-data/manifest';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { createCoreWorkspace } from '../src/services/core-workspaces';
import { createApp } from '../src/server';
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';
import { canAccessStorageObject, completeStorageObject, enableInMemoryStorageForTest, getStorageDownloadUrl, getStorageUploadOwner, getStorageUploadUrl, resetInMemoryStorageForTest, writeAuthorizedStorageBytes, writeStorageObject } from '../src/services/storage';
import { inspectPrivateObjectStorage } from '../src/app-data/resource-storage';
import { lockCoreAuthority } from '../src/app-data/core-authority';

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
if (fixture && (!['localhost', '127.0.0.1'].includes(new URL(fixture).hostname) || !new URL(fixture).pathname.startsWith('/core_fixture'))) throw Error('Only explicit disposable localhost core_fixture database permitted');
describe.skipIf(!fixture)('app-record-bound private object transport', () => {
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const name = 'core_fixture_objects_' + randomUUID().replaceAll('-', '');
  const database = new URL(base); database.pathname = '/' + name;
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const sql = postgres(database.toString(), { max: 6, onnotice: () => {} });
  const secret = (label: string) => new Uint8Array(createHash('sha256').update('resource-storage-fixture:' + label).digest());
  const npub = (label: string) => nip19.npubEncode(getPublicKey(secret(label)));
  const workspace = randomUUID(), foreignWorkspace = randomUUID(), resourceId = randomUUID();
  const actors: Record<string, string> = {};
  const oldRuntime = process.env.NSTACK_APP_DATA_RUNTIME_URL, oldProvisioner = process.env.NSTACK_APP_DATA_PROVISIONER_URL;
  const oldAdmin = config.adminNpub, oldService = config.service.npub;
  let app: ReturnType<typeof createApp>, objectId: string;
  let server:ReturnType<typeof Bun.serve>;
  const bytes = new TextEncoder().encode('Private bytes: current generic resource grants only.');
  const checksum = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  const manifest = (slug: string) => ({ version: 1, app_slug: slug, verbs: { [slug + '.read']: 'resource.read', [slug + '.write']: 'resource.write' }, tables: {
    shared: { profile: 'MR', columns: { id: { type: 'text', max_len: 128 }, title: { type: 'text', max_len: 128 } }, indexes: [['title']], policy: { mode: 'container', read: slug + '.read', insert: slug + '.write', update_own: slug + '.write', update_any: slug + '.write', delete_own: slug + '.write', delete_any: slug + '.write' } },
    staging: { profile:'MR', key_scope:'actor', columns:{id:{type:'text',max_len:128}}, indexes:[],policy:{mode:'owner_only'} },
    heads: {profile:'MR',edit_session_required:true,revision_history:true,columns:{id:{type:'text',max_len:128},title:{type:'text',max_len:128}},indexes:[],policy:{mode:'container',read:slug+'.read',insert:slug+'.write',update_own:slug+'.write',update_any:slug+'.write',delete_own:slug+'.write',delete_any:slug+'.write'}},
    private_rows: { profile: 'MR', columns: { id: { type: 'text', max_len: 128 } }, indexes: [], policy: { mode: 'owner_only' } },
  } });
  const path = (tail: string, label = 'inventory', w = workspace) => `/api/v5/workspaces/${w}/apps/${npub(label)}/${tail}`;
  const objects = (id?: string, key = 'canonical', table = 'shared') => `tables/${table}/rows/${key}/objects${id ? '/' + id : ''}`;
  const signed = async (route: string, method: string, body?: object | Uint8Array, actor = 'owner', signedBody?: Uint8Array) => {
    const url = server.url.origin + route;
    const raw = body === undefined ? undefined : body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body));
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', method], ...(raw ? [['payload', checksum(signedBody ?? raw)]] : [])] }, secret(actor));
    return fetch(url, { method, headers: { authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'), 'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json' }, body: raw as BodyInit|undefined });
  };
  const json = async (tail: string, method = 'POST', body?: object, actor = 'owner', label = 'inventory', w = workspace) => {
    const response = await signed(path(tail, label, w), method, body, actor);
    return { status: response.status, body: await response.json() as any };
  };
  const prepare = (id = randomUUID()) => ({ client_mutation_id: id, sha256_hex: checksum(bytes), size_bytes: bytes.length, file_name: 'private.txt', content_type: 'text/plain' });
  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${name}"`); await ensureRuntimeSchema(sql); setDb(sql);
    config.adminNpub = npub('owner'); config.service.npub = npub('service');
    await createCoreWorkspace(npub('owner'), npub('service'), { workspace_id: workspace, name: 'Object fixture' }, sql);
    await createCoreWorkspace(npub('owner'), npub('service'), { workspace_id: foreignWorkspace, name: 'Other workspace' }, sql);
    for (const label of ['owner', 'member', 'outsider']) {
      const [actor] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${npub(label)},'human') ON CONFLICT(npub) DO UPDATE SET npub=EXCLUDED.npub RETURNING id`;
      actors[label] = actor.id;
    }
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace},${actors.member},'member')`;
    const child = Bun.spawnSync(['bun', 'scripts/app-data-install.ts'], { env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: database.toString() }, stdout: 'pipe', stderr: 'pipe' });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD 'app_data_fixture_owner'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD 'app_data_fixture_runtime'`);
    const owner = new URL(database); owner.username = 'nstack_app_owner'; owner.password = 'app_data_fixture_owner';
    const runtime = new URL(database); runtime.username = 'nstack_app_runtime'; runtime.password = 'app_data_fixture_runtime';
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = owner.toString(); process.env.NSTACK_APP_DATA_RUNTIME_URL = runtime.toString();
    enableInMemoryStorageForTest(); app = createApp({ legacyDomainInstalled: false, agentCeiling: unclassifiedFixtureCeiling });
    server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:app.fetch});
    for (const label of ['inventory', 'notes','cad']) {
      const m = manifest(label);
      expect((await json('installation', 'POST', { manifest: m, manifest_sha256: digest(m), expected_version: 0, expected_sha256: null }, 'owner', label)).status).toBe(200);
      expect((await json('resources/' + resourceId, 'PUT', { expected_revision: '0' }, 'owner', label)).status).toBe(200);
      for (const key of ['canonical', 'other']) expect((await json('tables/shared/rows/' + key, 'POST', { client_mutation_id: randomUUID(), expected_row_version: '0', container_id: resourceId, data: { title: key } }, 'owner', label)).status).toBe(200);
    }
  }, 30000);
  afterAll(async () => {
    server?.stop(true); resetInMemoryStorageForTest(); await closeAppData(); config.adminNpub = oldAdmin; config.service.npub = oldService;
    if (oldRuntime === undefined) delete process.env.NSTACK_APP_DATA_RUNTIME_URL; else process.env.NSTACK_APP_DATA_RUNTIME_URL = oldRuntime;
    if (oldProvisioner === undefined) delete process.env.NSTACK_APP_DATA_PROVISIONER_URL; else process.env.NSTACK_APP_DATA_PROVISIONER_URL = oldProvisioner;
    await closeDb(); await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`); await admin.end();
  });
  test.skipIf(!process.env.MP_PORT)('private multipart completion and ACL on isolated SeaweedFS',async()=>{
    const endpoint='127.0.0.1:'+Number(process.env.MP_PORT);
    expect(config.storage.s3Endpoint).toBe('http://'+endpoint);
    expect(config.storage.s3PublicEndpoint).toBe('https://'+endpoint);
    expect(config.storage.s3Bucket).toBe('transfer-test');
    resetInMemoryStorageForTest();
    try{
      const base=objects()+'/multipart',input=prepare();
      const create=await json(base,'POST',input);
      expect(create.status,JSON.stringify(create.body)).toBe(200);
      const id=create.body.object_id,session=base+'/'+id;
      expect((await json(base,'POST',input)).body.object_id).toBe(id);
      expect((await json(objects(),'POST',input)).status).toBe(409);
      expect((await json(session,'GET',undefined,'member')).status).toBe(404);
      expect((await signed(path(objects(id)),'GET')).status).toBe(404);
      const identity={size_bytes:bytes.length,sha256_hex:checksum(bytes)};
      const part=await json(session+'/parts','POST',{...identity,part_number:1});
      expect(part.status).toBe(200);
      expect(new URL(part.body.url).host).toBe(endpoint);
      expect((await fetch(part.body.url.replace('https://','http://'),{method:'PUT',headers:part.body.headers,body:bytes})).status).toBe(200);
      expect((await json(session,'GET')).body.parts).toHaveLength(1);
      expect((await json(session+'/complete','POST',identity)).body.state).toBe('completed');
      expect((await json(session+'/complete','POST',identity)).body.state).toBe('completed');
      expect((await signed(path(objects(id)),'GET',undefined,'member')).status).toBe(404);
      expect(await (await signed(path(objects(id)),'GET')).text()).toBe(new TextDecoder().decode(bytes));
      expect(await canAccessStorageObject(id,npub('owner'))).toBeNull();
    }finally{enableInMemoryStorageForTest()}
  });
  test('prepare reserves exact record/resource identity; retry and changed intent are distinct', async () => {
    const input = prepare();
    expect((await json(objects(), 'POST', input, 'member')).status).toBe(404);
    const result = await json(objects(), 'POST', input);
    expect(result.status, JSON.stringify(result.body)).toBe(200); objectId = result.body.object_id;
    expect(result.body).toMatchObject({ resource_id: resourceId, logical_table: 'shared', row_key: 'canonical', sha256_hex: checksum(bytes), completed_at: null, replayed: false });
    expect(await json(objects(), 'POST', input)).toMatchObject({ status: 200, body: { object_id: objectId, replayed: true } });
    expect(await json(objects(), 'POST', { ...input, file_name: 'changed.txt' })).toMatchObject({ status: 409, body: { code: 'storage_mutation_reused' } });
    expect((await signed(path(objects(objectId)), 'GET')).status).toBe(404);
    const [row] = await sql`SELECT * FROM v4_storage_objects WHERE id=${objectId}`;
    expect(row.is_public).toBe(false); expect(row.core_resource_bound).toBe(true);
    expect(await canAccessStorageObject(objectId, npub('owner'))).toBeNull();
    expect(await writeStorageObject(objectId, bytes, npub('owner'))).toBeNull();
    expect(await completeStorageObject(objectId, {}, npub('owner'))).toBeNull();
    expect(await getStorageUploadUrl(objectId)).toBeNull();
    expect(await getStorageUploadOwner(objectId, npub('owner'))).toBeNull();
    expect(await getStorageDownloadUrl(objectId)).toBeNull();
  });
  test('upload hashes exact signed bytes, completes once and serves no transferable URL', async () => {
    const mismatch = new TextEncoder().encode('different');
    expect((await signed(path(objects(objectId)), 'PUT', mismatch)).status).toBe(422);
    expect((await signed(path(objects(objectId)), 'PUT', bytes, 'owner', mismatch)).status).toBe(401);
    const uploaded = await signed(path(objects(objectId)), 'PUT', bytes);
    expect(uploaded.status, await uploaded.clone().text()).toBe(200);
    expect((await uploaded.json() as any).replayed).toBe(false);
    const replay = await signed(path(objects(objectId)), 'PUT', bytes);
    expect((await replay.json() as any).replayed).toBe(true);
    const content = await signed(path(objects(objectId)), 'GET');
    expect(content.status).toBe(200); expect(new Uint8Array(await content.arrayBuffer())).toEqual(bytes);
    expect(content.headers.get('cache-control')).toBe('no-store'); expect(content.headers.get('content-disposition')).toBe('attachment');
    expect(content.headers.has('location')).toBe(false);
  });
  test('same object ID cannot cross row, table, app, workspace, or uploader legacy routes', async () => {
    for (const route of [path(objects(objectId, 'other')), path(objects(objectId, 'canonical', 'private_rows')), path(objects(objectId), 'notes'), path(objects(objectId), 'inventory', foreignWorkspace)]) {
      expect((await signed(route, 'GET')).status).toBe(404);
      expect((await signed(route, 'PUT', bytes)).status).toBe(404);
    }
    for (const [method, tail, body] of [['GET', '/content'], ['GET', ''], ['PUT', '', bytes], ['POST', '/complete', {}], ['POST', '/download-url', {}], ['POST', '/upload-url', {}]] as const) {
      expect((await signed('/api/v4/storage/' + objectId + tail, method, body as any)).status).toBe(404);
    }
    expect((await signed(path(objects(objectId)), 'GET', undefined, 'outsider')).status).toBe(404);
  });
  test('current resource grants permit reads but no upload and revocation immediately denies bytes', async () => {
    const body = { expected_revision: '1', grants: [{ principal_type: 'actor', principal_id: actors.member, read: true, write: false, manage: false }] };
    expect((await json('resources/' + resourceId + '/grants', 'POST', body)).status).toBe(200);
    const readable = await signed(path(objects(objectId)), 'GET', undefined, 'member');
    expect(readable.status).toBe(200); expect(new Uint8Array(await readable.arrayBuffer())).toEqual(bytes);
    expect((await signed(path(objects(objectId)), 'PUT', bytes, 'member')).status).toBe(404);
    expect((await json('resources/' + resourceId + '/grants', 'POST', { expected_revision: '2', grants: [] })).status).toBe(200);
    expect((await signed(path(objects(objectId)), 'GET', undefined, 'member')).status).toBe(404);
  });
  test('revocation waits for an actual admitted download and later downloads are denied', async () => {
    const state = await json('resources/' + resourceId, 'GET');
    const before = state.body.resource.revision;
    expect((await json('resources/' + resourceId + '/grants', 'POST', { expected_revision: before, grants: [{ principal_type: 'actor', principal_id: actors.member, read: true, write: false, manage: false }] })).status).toBe(200);
    let held!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { held = resolve; });
    const finish = new Promise<void>(resolve => { release = resolve; });
    const objectLock = sql.begin(async tx => { await tx`SELECT id FROM v4_storage_objects WHERE id=${objectId} FOR UPDATE`; held(); await finish; });
    await entered;
    const downloading = signed(path(objects(objectId)), 'GET', undefined, 'member');
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const rows = await sql`SELECT 1 FROM pg_stat_activity WHERE datname=${name} AND wait_event_type='Lock' AND query LIKE '%v4_storage_objects%FOR UPDATE%'`;
        if (rows.length) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await expect(sql.begin(async tx => { await tx`SET LOCAL lock_timeout='100ms'`; await lockCoreAuthority(tx as any, true); })).rejects.toMatchObject({ code: '55P03' });
    } finally { release(); await objectLock; }
    const admitted = await downloading;
    expect(admitted.status).toBe(200); expect(new Uint8Array(await admitted.arrayBuffer())).toEqual(bytes);
    expect((await json('resources/' + resourceId + '/grants', 'POST', { expected_revision: String(BigInt(before) + 1n), grants: [] })).status).toBe(200);
    expect((await signed(path(objects(objectId)), 'GET', undefined, 'member')).status).toBe(404);
  });
  test('exact signed PNG and arbitrary CAD bytes survive prepare/upload/readback; changed binary bytes fail auth',async()=>{
    const png=new Uint8Array(readFileSync(new URL('./fixtures/note-to-self/sanitized.png',import.meta.url)));
    const cad=Uint8Array.from({length:256},(_,i)=>i);
    for(const [body,file_name,content_type] of [[png,'diagram.png','image/png'],[cad,'design.bin','application/octet-stream']] as const){
      const prepared=await json(objects(),'POST',{client_mutation_id:randomUUID(),sha256_hex:checksum(body),size_bytes:body.length,file_name,content_type});
      expect(prepared.status).toBe(200);
      const target=path(objects(prepared.body.object_id));
      const changed=body.slice();changed[changed.length-1]^=1;
      expect((await signed(target,'PUT',changed,'owner',body)).status).toBe(401);
      expect((await signed(target,'PUT',body)).status).toBe(200);
      const read=await signed(target,'GET');expect(read.status).toBe(200);
      expect(new Uint8Array(await read.arrayBuffer())).toEqual(body);
    }
  });

  const transact=async(ops:any[],label='inventory',input?:any)=>{
    const graph=await json('resources/graph','GET',undefined,'owner',label);
    return json('resources/transaction','POST',input??{client_mutation_id:randomUUID(),expected_access_revision:graph.body.access_revision,ops},'owner',label);
  };
  const publication=(id:string,table='heads',key='head')=>({kind:'object_publish',source_table:'staging',source_key:'same',object_id:id,table,key});
  const mutate=(version='1',table='heads',key='head')=>({kind:'row_update',table,key,expected_row_version:version,data:{title:'Published'}});
  let privateId:string, lease:any, receipt:any;
  const assertion=()=>({kind:'edit_session_assert',table:'heads',key:'head',lease_id:lease.id,lease_token:lease.lease_token,editor_session_id:lease.editor_session_id});
  test('capabilities verify installed private-binding enforcement and drift fails closed',async()=>{
    const response=await signed('/api/v5/workspaces/'+workspace+'/capabilities','GET');
    expect(response.status).toBe(200);
    const body=await response.json() as any;
    if(process.env.MP_PORT)expect(body.features.find((f:any)=>f.id==='app-resource-multipart.v1')).toMatchObject({ready:true,part_bytes:8388608});
    expect(body.features).toContainEqual({id:'app-owner-storage.v1',version:1,ready:true});
    expect(body.features).toContainEqual({id:'app-object-publication.v1',version:1,ready:true});
    // Existing completed resource objects survive a repeated additive install.
    const reinstall=Bun.spawnSync(['bun','scripts/app-data-install.ts'],{env:{...process.env,NSTACK_APP_DATA_INSTALL_URL:database.toString()},stdout:'pipe',stderr:'pipe'});
    expect(reinstall.exitCode,reinstall.stderr.toString()).toBe(0);
    expect((await signed(path(objects(objectId)),'GET')).status).toBe(200);
    await sql.begin(async tx0=>{
      const tx=tx0 as unknown as typeof sql;
      await tx`ALTER TABLE nstack_app_resource_objects DROP CONSTRAINT core_object_private_binding`;
      expect(await inspectPrivateObjectStorage(tx as any)).toEqual({owner:false,publication:false});
      // Force rollback to retain installed constraint.
      throw Error('fixture rollback');
    }).catch(e=>{expect(e.message).toBe('fixture rollback');});
  });
  test('owner-only equal actor keys isolate prepared/completed bytes, retries and known GUIDs',async()=>{
    for(const actor of ['owner','member']) expect((await json('tables/staging/rows/same','POST',{client_mutation_id:randomUUID(),expected_row_version:'0',data:{}},actor)).status).toBe(200);
    const prepared=await json(objects(undefined,'same','staging'),'POST',prepare());
    expect(prepared.status,JSON.stringify(prepared.body)).toBe(200);privateId=prepared.body.object_id;
    expect(prepared.body.resource_id).toBeNull();
    const target=path(objects(privateId,'same','staging'));
    expect((await signed(target,'PUT',bytes)).status).toBe(200);
    const other=await json(objects(undefined,'same','staging'),'POST',prepare(),'member');expect(other.status).toBe(200);
    expect((await signed(path(objects(other.body.object_id,'same','staging')),'PUT',bytes,'member')).status).toBe(200);
    for(const method of ['GET','PUT']) {
      expect((await signed(target,method,method==='PUT'?bytes:undefined,'member')).status).toBe(404);
      expect((await signed(path(objects(other.body.object_id,'same','staging')),method,method==='PUT'?bytes:undefined)).status).toBe(404);
    }
    expect((await signed(target,'GET')).status).toBe(200);
    for(const route of [path(objects(privateId)),path(objects(privateId,'same','staging'),'notes'),path(objects(privateId,'same','staging'),'inventory',foreignWorkspace),'/api/v4/storage/'+privateId+'/content']){
      expect((await signed(route,'GET')).status).toBe(404);
    }
    await sql`UPDATE v4_storage_objects SET sha256_verified_etag='fixture-etag' WHERE id=${privateId}`;
    for(const actor of ['owner','member'])expect((await signed('/'+checksum(bytes),'GET',undefined,actor)).status).toBe(404);
    expect([401,404]).toContain((await fetch(server.url.origin+'/'+checksum(bytes))).status);
    expect(await canAccessStorageObject(privateId,npub('owner'))).toBeNull();
    expect(await getStorageDownloadUrl(privateId)).toBeNull();
    expect((await json('tables/heads/rows/head','POST',{client_mutation_id:randomUUID(),expected_row_version:'0',container_id:resourceId,data:{title:'Before'}})).status).toBe(200);
    const resource=await json('resources/'+resourceId,'GET');
    expect((await json('resources/'+resourceId+'/grants','POST',{expected_revision:resource.body.resource.revision,grants:[{principal_type:'actor',principal_id:actors.member,read:true,write:false,manage:false}]})).status).toBe(200);
    // Even a current shared reader knowing the UUID cannot read unpublished bytes.
    expect((await signed(path(objects(privateId,'head','heads')),'GET',undefined,'member')).status).toBe(404);
    const acquired=await json('tables/heads/rows/head/edit-sessions/acquire','POST',{client_mutation_id:randomUUID(),editor_session_id:'owner-editor',mode:'exclusive'});
    expect(acquired.status,JSON.stringify(acquired.body)).toBe(200);lease=acquired.body.session;
  });
  test('publication requires exact successful target mutation and protected-head fence; all failures stay private',async()=>{
    expect(await transact([publication(privateId)])).toMatchObject({status:409,body:{code:'publication_requires_target_mutation'}});
    expect((await transact([publication(privateId),mutate()])).status).toBe(409);
    expect((await transact([{...assertion(),lease_token:'invalid'},publication(privateId),mutate()])).status).toBe(409);
    await sql`UPDATE nstack_app.edit_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${lease.id}`;
    expect((await transact([assertion(),publication(privateId),mutate()])).status).toBe(409);
    // Test-owned clock fixture restored; real assertion/writer still checks server time.
    await sql`UPDATE nstack_app.edit_sessions SET expires_at=clock_timestamp()+interval '5 minutes' WHERE id=${lease.id}`;
    expect(await transact([assertion(),publication(privateId),mutate('999')])).toMatchObject({status:409,body:{code:'row_conflict'}});
    expect((await transact([assertion(),publication(privateId),mutate(),{kind:'row_update',table:'shared',key:'absent',expected_row_version:'1',data:{title:'Fail'}}])).status).not.toBe(200);
    expect((await sql`SELECT * FROM nstack_app_object_publications WHERE object_id=${privateId}`).length).toBe(0);
    expect((await signed(path(objects(privateId,'head','heads')),'GET',undefined,'member')).status).toBe(404);
    expect((await json('tables/heads/rows/head','GET')).body.row.row_version).toBe('1');
    // Completed identity is required; a failed finalize also rolls the target mutation back.
    const pending=await json(objects(undefined,'same','staging'),'POST',prepare());
    expect(await transact([assertion(),mutate(),publication(pending.body.object_id)])).toMatchObject({status:409,body:{code:'object_incomplete'}});
    expect((await json('tables/heads/rows/head','GET')).body.row.row_version).toBe('1');
    // Provider tampering cannot convert a completed reservation into publication.
    const stored=await signed(path(objects(pending.body.object_id,'same','staging')),'PUT',bytes);expect(stored.status).toBe(200);
    const [object]=await sql`SELECT * FROM v4_storage_objects WHERE id=${pending.body.object_id}`;
    await writeAuthorizedStorageBytes(object as any,new Uint8Array(bytes.length));
    expect((await signed(path(objects(pending.body.object_id,'same','staging')),'GET')).status).toBe(503);
    expect(await transact([assertion(),mutate(),publication(pending.body.object_id)])).toMatchObject({status:503,body:{code:'storage_integrity_unavailable'}});
    expect((await json('tables/heads/rows/head','GET')).body.row.row_version).toBe('1');
    expect((await sql`SELECT * FROM nstack_app_object_publications WHERE object_id=${pending.body.object_id}`).length).toBe(0);
  });
  test('successful publication shares only exact canonical reference; lost-response replay reauthorizes',async()=>{
    const graph=await json('resources/graph','GET');
    receipt={client_mutation_id:randomUUID(),expected_access_revision:graph.body.access_revision,ops:[assertion(),publication(privateId),mutate()]};
    const result=await transact([],'inventory',receipt);expect(result.status,JSON.stringify(result.body)).toBe(200);
    expect(result.body.results.find((r:any)=>r.kind==='object_publish')).toMatchObject({object_id:privateId,table:'heads',key:'head',resource_id:resourceId});
    const read=await signed(path(objects(privateId,'head','heads')),'GET',undefined,'member');
    expect(read.status).toBe(200);expect(new Uint8Array(await read.arrayBuffer())).toEqual(bytes);
    expect((await signed(path(objects(privateId,'same','staging')),'GET',undefined,'member')).status).toBe(404);
    expect((await signed(path(objects(privateId,'head','heads')),'PUT',bytes)).status).toBe(404);
    expect((await signed(path(objects(privateId,'other')),'GET',undefined,'member')).status).toBe(404);
    expect((await transact([],'inventory',receipt)).body.replayed).toBe(true);
    expect((await transact([],'inventory',{...receipt,ops:[...receipt.ops,publication(privateId,'shared','other')]})).status).toBe(409);
    // A later head value does not discard historical publication authority.
    expect((await transact([assertion(),mutate('2')])).status).toBe(200);
    expect((await signed(path(objects(privateId,'head','heads')),'GET',undefined,'member')).status).toBe(200);
    expect((await transact([mutate('1','shared','other'),publication(privateId,'shared','other')])).status).toBe(200);
    expect((await signed(path(objects(privateId,'other')),'GET',undefined,'member')).status).toBe(200);
    // Canonical reads depend on the target, never continued source-owner membership.
    const resource=await json('resources/'+resourceId,'GET');
    expect((await json('resources/'+resourceId+'/grants','POST',{expected_revision:resource.body.resource.revision,grants:[]})).status).toBe(200);
    expect((await signed(path(objects(privateId,'head','heads')),'GET',undefined,'member')).status).toBe(404);
    expect((await signed(path(objects(privateId,'same','staging')),'GET')).status).toBe(200);
  });
  test('membership and deletion deny origin retry/read and canonical replay without uploader fallback',async()=>{
    const prepared=await json(objects(undefined,'same','staging'),'POST',prepare(),'member');expect(prepared.status).toBe(200);
    await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspace} AND actor_id=${actors.member}`;
    expect((await signed(path(objects(prepared.body.object_id,'same','staging')),'PUT',bytes,'member')).status).toBe(404);
    expect((await json(objects(undefined,'same','staging'),'POST',prepare(),'member')).status).toBe(404);
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace},${actors.member},'member')`;
    // Source deletion does not revoke an explicitly published canonical reference.
    expect((await json('tables/staging/rows/same','DELETE',{client_mutation_id:randomUUID(),expected_row_version:'1'})).status).toBe(200);
    expect((await signed(path(objects(privateId,'head','heads')),'GET')).status).toBe(200);
    expect((await transact([],'inventory',receipt)).status).toBe(404); // replay must still reauthorize the source
    expect((await json('tables/heads/rows/head','DELETE',{client_mutation_id:randomUUID(),expected_row_version:'3',edit_session:{lease_id:lease.id,lease_token:lease.lease_token,editor_session_id:lease.editor_session_id}})).status).toBe(200);
    expect((await signed(path(objects(privateId,'head','heads')),'GET')).status).toBe(404);
    expect((await transact([],'inventory',receipt)).status).toBe(404);
    expect((await signed(path(objects(privateId,'same','staging')),'GET')).status).toBe(404);
    expect((await signed(path(objects(privateId,'same','staging')),'PUT',bytes)).status).toBe(404);
  });
  test('independent CAD export stages privately and publishes through identical generic contract',async()=>{
    expect((await json('tables/staging/rows/same','POST',{client_mutation_id:randomUUID(),expected_row_version:'0',data:{}},'owner','cad')).status).toBe(200);
    const body=Uint8Array.from({length:256},(_,i)=>i);
    const prepared=await json(objects(undefined,'same','staging'),'POST',{...prepare(),sha256_hex:checksum(body),size_bytes:body.length,file_name:'export.cad',content_type:'application/octet-stream'},'owner','cad');
    expect(prepared.status).toBe(200);
    expect((await signed(path(objects(prepared.body.object_id,'same','staging'),'cad'),'PUT',body)).status).toBe(200);
    const publish=publication(prepared.body.object_id,'shared','canonical');
    // Platform service DML login is distinct from restricted app runtime/owner.
    await sql.unsafe(`DROP ROLE IF EXISTS private_object_coordinator;CREATE ROLE private_object_coordinator LOGIN PASSWORD 'private_object_fixture_coordinator' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO private_object_coordinator;
      GRANT UPDATE ON nstack_app.registrations TO private_object_coordinator;
      GRANT USAGE ON SCHEMA nstack_app TO private_object_coordinator;
      GRANT SELECT ON nstack_app.bindings,nstack_app.manifests,nstack_app.registrations,nstack_app.row_revisions TO private_object_coordinator;
      GRANT EXECUTE ON FUNCTION nstack_app.serialize(uuid,text,text,jsonb),nstack_app.assert_edit_session(uuid,text,text,text,uuid,jsonb),nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean,jsonb),nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean) TO private_object_coordinator`);
    for(const s of await sql`SELECT schema_name FROM nstack_app.registrations`)await sql.unsafe(`GRANT USAGE ON SCHEMA "${s.schema_name}" TO private_object_coordinator;GRANT SELECT ON ALL TABLES IN SCHEMA "${s.schema_name}" TO private_object_coordinator`);
    const url=new URL(database);url.username='private_object_coordinator';url.password='private_object_fixture_coordinator';
    const platform=postgres(url.toString(),{max:2,onnotice:()=>{}});
    try {
      const [identity]=await platform`SELECT rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=current_user`;
      expect(Object.values(identity).every(v=>v===false)).toBe(true);setDb(platform);
      const result=await transact([mutate('1','shared','canonical'),publish],'cad');expect(result.status,JSON.stringify(result.body)).toBe(200);
    }finally{setDb(sql);await platform.end();}

    const read=await signed(path(objects(prepared.body.object_id),'cad'),'GET');expect(read.status).toBe(200);
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(body);
    const runtime=postgres(process.env.NSTACK_APP_DATA_RUNTIME_URL!,{max:1});
    try{
      await expect(runtime`SELECT * FROM nstack_app_resource_objects`).rejects.toThrow();
      await expect(runtime`INSERT INTO nstack_app_object_publications SELECT * FROM nstack_app_object_publications`).rejects.toThrow();
    }finally{await runtime.end();}
  });

  test('canonical reads survive non-owner source publisher membership revocation',async()=>{
    const resource=await json('resources/'+resourceId,'GET',undefined,'owner','cad');
    expect((await json('resources/'+resourceId+'/grants','POST',{expected_revision:resource.body.resource.revision,grants:[{principal_type:'actor',principal_id:actors.member,read:true,write:true,manage:false}]},'owner','cad')).status).toBe(200);
    expect((await json('tables/staging/rows/same','POST',{client_mutation_id:randomUUID(),expected_row_version:'0',data:{}},'member','cad')).status).toBe(200);
    const prepared=await json(objects(undefined,'same','staging'),'POST',prepare(),'member','cad');
    expect(prepared.status).toBe(200);
    expect((await signed(path(objects(prepared.body.object_id,'same','staging'),'cad'),'PUT',bytes,'member')).status).toBe(200);
    const graph=await json('resources/graph','GET',undefined,'member','cad');
    expect((await json('resources/transaction','POST',{client_mutation_id:randomUUID(),expected_access_revision:graph.body.access_revision,ops:[mutate('1','shared','other'),publication(prepared.body.object_id,'shared','other')]},'member','cad')).status).toBe(200);
    await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspace} AND actor_id=${actors.member}`;
    expect((await signed(path(objects(prepared.body.object_id,'other'),'cad'),'GET')).status).toBe(200);
    expect((await signed(path(objects(prepared.body.object_id,'same','staging'),'cad'),'GET',undefined,'member')).status).toBe(404);
  });

});
