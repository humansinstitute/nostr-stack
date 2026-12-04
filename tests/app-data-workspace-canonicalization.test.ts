import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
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

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
if (fixture && (!['localhost', '127.0.0.1'].includes(new URL(fixture).hostname) || !new URL(fixture).pathname.startsWith('/core_fixture'))) throw Error('Only an explicit task-owned localhost core_fixture database is permitted');

describe.skipIf(!fixture)('canonical workspace identity behind exact signed URLs', () => {
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const name = 'core_fixture_uuid_' + randomUUID().replaceAll('-', '');
  const database = new URL(base); database.pathname = '/' + name;
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const sql = postgres(database.toString(), { max: 8, onnotice: () => {} });
  // Hex letters ensure every regression actually exercises a distinct URL spelling.
  const workspace = 'abcdef12-3456-4789-abcd-123456789abc';
  const upper = workspace.toUpperCase(), resource = randomUUID();
  const secret = (label: string) => new Uint8Array(createHash('sha256').update('workspace-case-fixture:' + label).digest());
  const npub = (label: string) => nip19.npubEncode(getPublicKey(secret(label)));
  const oldAdmin = config.adminNpub, oldService = config.service.npub;
  const oldRuntime = process.env.NSTACK_APP_DATA_RUNTIME_URL, oldProvisioner = process.env.NSTACK_APP_DATA_PROVISIONER_URL;
  let app: ReturnType<typeof createApp>, schema: string;
  const manifest = { version: 1, app_slug: 'casecheck', verbs: { 'casecheck.read': 'resource.read', 'casecheck.write': 'resource.write' }, tables: {
    parents: { profile: 'MR', key_scope: 'actor', columns: { id: { type: 'text', max_len: 128 }, title: { type: 'text', max_len: 128 } }, indexes: [], policy: { mode: 'owner_only' } },
    children: { profile: 'MR', key_scope: 'actor', columns: { id: { type: 'text', max_len: 128 }, parent_id: { type: 'text', max_len: 128 } }, indexes: [['parent_id']], foreign_keys: [{ columns: ['parent_id'], table: 'parents', references: ['id'], on_delete: 'restrict' }], policy: { mode: 'owner_only' } },
    shared: { profile: 'MR', columns: { id: { type: 'text', max_len: 128 }, title: { type: 'text', max_len: 128 } }, indexes: [], policy: { mode: 'container', read: 'casecheck.read', insert: 'casecheck.write', update_own: 'casecheck.write', update_any: 'casecheck.write', delete_own: 'casecheck.write', delete_any: 'casecheck.write' } },
  } };
  const approval = { manifest, manifest_sha256: digest(manifest), expected_version: 0, expected_sha256: null };
  const url = (suffix: string, w = workspace) => `http://localhost/api/v5/workspaces/${w}/apps/${npub('app')}/${suffix}`;
  const request = async (suffix: string, body?: any, method = body === undefined ? 'GET' : 'POST', w = workspace, signedWorkspace = w) => {
    const target = url(suffix, w), bytes = body === undefined ? undefined : JSON.stringify(body);
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url(suffix, signedWorkspace)], ['method', method], ...(bytes ? [['payload', createHash('sha256').update(bytes).digest('hex')]] : [])] }, secret('owner'));
    const response = await app.request(target, { method, headers: { authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'), 'content-type': 'application/json' }, body: bytes });
    return { status: response.status, body: await response.json() as any };
  };
  const mutation = (data: any, version = '0', id = randomUUID()) => ({ client_mutation_id: id, expected_row_version: version, data });
  const waitFor = async <T>(read: () => Promise<T[]>, message: string): Promise<T> => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const rows = await read(); if (rows.length) return rows[0];
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(message);
  };
  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    await ensureRuntimeSchema(sql); setDb(sql);
    config.adminNpub = npub('owner'); config.service.npub = npub('service');
    await createCoreWorkspace(npub('owner'), npub('service'), { workspace_id: workspace, name: 'Workspace case regression' }, sql);
    const child = Bun.spawnSync(['bun', 'scripts/app-data-install.ts'], { env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: database.toString() }, stdout: 'pipe', stderr: 'pipe' });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD 'app_data_fixture_owner'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD 'app_data_fixture_runtime'`);
    const provisioner = new URL(database); provisioner.username = 'nstack_app_owner'; provisioner.password = 'app_data_fixture_owner';
    const runtime = new URL(database); runtime.username = 'nstack_app_runtime'; runtime.password = 'app_data_fixture_runtime';
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = provisioner.toString(); process.env.NSTACK_APP_DATA_RUNTIME_URL = runtime.toString();
    app = createApp({ legacyDomainInstalled: false, agentCeiling: unclassifiedFixtureCeiling });
  }, 30_000);
  afterAll(async () => {
    await closeAppData(); config.adminNpub = oldAdmin; config.service.npub = oldService;
    if (oldRuntime === undefined) delete process.env.NSTACK_APP_DATA_RUNTIME_URL; else process.env.NSTACK_APP_DATA_RUNTIME_URL = oldRuntime;
    if (oldProvisioner === undefined) delete process.env.NSTACK_APP_DATA_PROVISIONER_URL; else process.env.NSTACK_APP_DATA_PROVISIONER_URL = oldProvisioner;
    await closeDb(); await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`); await admin.end();
  });

  test('URL signatures remain case exact while first installation and receipts use one canonical namespace', async () => {
    expect((await request('installation', approval, 'POST', upper, workspace)).status).toBe(401);
    expect(await request('installation', approval, 'POST', upper)).toMatchObject({ status: 200, body: { approved: true, replayed: false } });
    expect(await request('installation', approval, 'POST', workspace)).toMatchObject({ status: 200, body: { approved: true, replayed: true } });
    const registrations = await sql`SELECT schema_name FROM nstack_app.registrations WHERE workspace_id=${workspace} AND app_npub=${npub('app')}`;
    expect(registrations).toHaveLength(1);
    schema = registrations[0].schema_name;
    expect(schema).toBe('app_' + digest([workspace, npub('app')]).slice(0, 40));
    const body = mutation({ title: 'Single canonical mutation' });
    expect((await request('tables/parents/rows/replay', body, 'POST', upper)).status).toBe(200);
    expect(await request('tables/parents/rows/replay', body, 'POST', workspace)).toMatchObject({ status: 200, body: { replayed: true } });
    expect(await sql`SELECT * FROM nstack_app.receipts WHERE client_mutation_id=${body.client_mutation_id}`).toHaveLength(1);
  });

  test('storage and resource coordinator retries share canonical workspace request identity', async () => {
    const graph = await request('resources/graph');
    const body = { client_mutation_id: randomUUID(), expected_access_revision: graph.body.access_revision, ops: [
      { kind: 'resource_create', resource_id: resource, parent_resource_id: null, inherit_permissions: [] },
      { kind: 'row_insert', table: 'shared', key: 'object-parent', container_id: resource, expected_row_version: '0', data: { title: 'Bound record' } },
    ] };
    expect(await request('resources/transaction', body, 'POST', upper)).toMatchObject({ status: 200, body: { replayed: false } });
    expect(await request('resources/transaction', body, 'POST', workspace)).toMatchObject({ status: 200, body: { replayed: true } });
    const prepare = { client_mutation_id: randomUUID(), sha256_hex: createHash('sha256').update('bytes').digest('hex'), size_bytes: 5, file_name: 'case.txt', content_type: 'text/plain' };
    const first = await request('tables/shared/rows/object-parent/objects', prepare, 'POST', upper);
    expect(first.status).toBe(200);
    const replay = await request('tables/shared/rows/object-parent/objects', prepare, 'POST', workspace);
    expect(replay).toMatchObject({ status: 200, body: { object_id: first.body.object_id, replayed: true } });
    expect(await sql`SELECT * FROM nstack_app_resource_objects WHERE mutation_id=${prepare.client_mutation_id}`).toHaveLength(1);
  });

  for (const [label, deleteWorkspace, insertWorkspace] of [['lower delete / upper insert', workspace, upper], ['upper delete / lower insert', upper, workspace]]) {
    test(`${label}: parent tombstone and child insert share the actual advisory lock`, async () => {
      const parent = 'parent-' + randomUUID(), child = 'child-' + randomUUID();
      expect((await request('tables/parents/rows/' + parent, mutation({ title: label }))).status).toBe(200);
      let entered!: () => void, release!: () => void;
      const held = new Promise<void>(resolve => { entered = resolve; });
      const finish = new Promise<void>(resolve => { release = resolve; });
      const barrier = sql.begin(async tx => { await tx`SELECT position FROM flightdeck_pg_record_clock WHERE workspace_id=${workspace} FOR UPDATE`; entered(); await finish; });
      await held;
      const deleting = request('tables/parents/rows/' + parent, { client_mutation_id: randomUUID(), expected_row_version: '1' }, 'DELETE', deleteWorkspace);
      let inserting: ReturnType<typeof request> | undefined;
      try {
        const writer = await waitFor(() => sql<{ pid: number }[]>`SELECT pid FROM pg_stat_activity WHERE datname=${name} AND usename='nstack_app_runtime' AND wait_event_type='Lock' AND query LIKE '%nstack_app.write_row%'`, 'Parent delete never reached the held clock after checking child absence');
        inserting = request('tables/children/rows/' + child, mutation({ parent_id: parent }), 'POST', insertWorkspace);
        const lock = await waitFor(() => sql<{ owner_pid: number; waiter_pid: number }[]>`
          SELECT granted.pid AS owner_pid,waiting.pid AS waiter_pid FROM pg_locks waiting
          JOIN pg_locks granted ON granted.locktype=waiting.locktype AND granted.database=waiting.database
            AND granted.classid=waiting.classid AND granted.objid=waiting.objid AND granted.objsubid=waiting.objsubid
          JOIN pg_stat_activity activity ON activity.pid=waiting.pid
          WHERE waiting.locktype='advisory' AND NOT waiting.granted AND granted.granted
            AND granted.pid=${writer.pid} AND waiting.pid<>granted.pid AND activity.datname=${name}`,
          'Mixed-case insert did not wait on the same workspace/app advisory lock as the parent delete');
        expect(lock.owner_pid).toBe(writer.pid); expect(lock.waiter_pid).not.toBe(writer.pid);
      } finally {
        release(); await barrier;
        // Always let in-flight server work finish before the fixture database is removed.
        await Promise.allSettled([deleting, ...(inserting ? [inserting] : [])]);
      }
      expect(await deleting).toMatchObject({ status: 200 });
      expect(await inserting!).toMatchObject({ status: 422, body: { code: 'foreign_key_unavailable' } });
      const invalid = await sql.unsafe(`SELECT c.id FROM "${schema}".children c JOIN "${schema}".parents p ON p.id=c.parent_id AND p.created_by_actor_id=c.created_by_actor_id WHERE c.deleted_at IS NULL AND p.deleted_at IS NOT NULL`);
      expect(invalid).toHaveLength(0);
      const [parentRow] = await sql.unsafe(`SELECT deleted_at FROM "${schema}".parents WHERE id=$1`, [parent]);
      expect(parentRow.deleted_at).not.toBeNull();
    }, 15_000);
  }
});
