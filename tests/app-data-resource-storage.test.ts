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
import { canAccessStorageObject, completeStorageObject, enableInMemoryStorageForTest, getStorageDownloadUrl, getStorageUploadOwner, getStorageUploadUrl, resetInMemoryStorageForTest, writeStorageObject } from '../src/services/storage';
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
  const bytes = new TextEncoder().encode('Private bytes: current generic resource grants only.');
  const checksum = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  const manifest = (slug: string) => ({ version: 1, app_slug: slug, verbs: { [slug + '.read']: 'resource.read', [slug + '.write']: 'resource.write' }, tables: {
    shared: { profile: 'MR', columns: { id: { type: 'text', max_len: 128 }, title: { type: 'text', max_len: 128 } }, indexes: [['title']], policy: { mode: 'container', read: slug + '.read', insert: slug + '.write', update_own: slug + '.write', update_any: slug + '.write', delete_own: slug + '.write', delete_any: slug + '.write' } },
    private_rows: { profile: 'MR', columns: { id: { type: 'text', max_len: 128 } }, indexes: [], policy: { mode: 'owner_only' } },
  } });
  const path = (tail: string, label = 'inventory', w = workspace) => `/api/v5/workspaces/${w}/apps/${npub(label)}/${tail}`;
  const objects = (id?: string, key = 'canonical', table = 'shared') => `tables/${table}/rows/${key}/objects${id ? '/' + id : ''}`;
  const signed = async (route: string, method: string, body?: object | Uint8Array, actor = 'owner', signedBody?: Uint8Array) => {
    const url = 'http://localhost' + route;
    const raw = body === undefined ? undefined : body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body));
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', method], ...(raw ? [['payload', checksum(signedBody ?? raw)]] : [])] }, secret(actor));
    return app.request(url, { method, headers: { authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'), 'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json' }, body: raw });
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
    for (const label of ['inventory', 'notes']) {
      const m = manifest(label);
      expect((await json('installation', 'POST', { manifest: m, manifest_sha256: digest(m), expected_version: 0, expected_sha256: null }, 'owner', label)).status).toBe(200);
      expect((await json('resources/' + resourceId, 'PUT', { expected_revision: '0' }, 'owner', label)).status).toBe(200);
      for (const key of ['canonical', 'other']) expect((await json('tables/shared/rows/' + key, 'POST', { client_mutation_id: randomUUID(), expected_row_version: '0', container_id: resourceId, data: { title: key } }, 'owner', label)).status).toBe(200);
    }
  }, 30000);
  afterAll(async () => {
    resetInMemoryStorageForTest(); await closeAppData(); config.adminNpub = oldAdmin; config.service.npub = oldService;
    if (oldRuntime === undefined) delete process.env.NSTACK_APP_DATA_RUNTIME_URL; else process.env.NSTACK_APP_DATA_RUNTIME_URL = oldRuntime;
    if (oldProvisioner === undefined) delete process.env.NSTACK_APP_DATA_PROVISIONER_URL; else process.env.NSTACK_APP_DATA_PROVISIONER_URL = oldProvisioner;
    await closeDb(); await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`); await admin.end();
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

});
