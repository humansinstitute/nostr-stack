import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { createHash, randomUUID } from 'node:crypto';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { config } from '../src/config';
import { closeDb, setDb } from '../src/db';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { createApp } from '../src/server';
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
if (fixture) {
  const parsed = new URL(fixture);
  if (!['127.0.0.1', 'localhost'].includes(parsed.hostname) || !parsed.pathname.startsWith('/core_fixture')) {
    throw new Error('Core workspace tests require an explicit task-owned local core_fixture database');
  }
}

describe.skipIf(!fixture)('core workspaces through signed HTTP on disposable PostgreSQL', () => {
  const name = 'core_fixture_workspaces_' + randomUUID().replaceAll('-', '');
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const database = new URL(base); database.pathname = '/' + name;
  const sql = postgres(database.toString(), { max: 4, onnotice: () => {} });
  const ownerKey = new Uint8Array(32).fill(73);
  const otherKey = new Uint8Array(32).fill(74);
  const owner = nip19.npubEncode(getPublicKey(ownerKey));
  const other = nip19.npubEncode(getPublicKey(otherKey));
  const service = nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(75)));
  const oldAdmin = config.adminNpub, oldService = config.service.npub;
  let app: ReturnType<typeof createApp>;
  const id = randomUUID();
  const input = { workspace_id: id, name: 'Independent project', description: 'No application selected' };
  const request = async (path: string, method = 'GET', body?: unknown, key = ownerKey, signedBody = body) => {
    const url = 'http://localhost' + path;
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const tags = [['u', url], ['method', method]];
    if (signedBody !== undefined) tags.push(['payload', createHash('sha256').update(JSON.stringify(signedBody)).digest('hex')]);
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags }, key);
    const response = await app.request(url, { method, headers: { 'content-type': 'application/json', authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64') }, body: raw });
    return { status: response.status, body: await response.json() as any };
  };
  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    await ensureRuntimeSchema(sql);
    setDb(sql);
    config.adminNpub = owner; config.service.npub = service;
    app = createApp({ legacyDomainInstalled: false, agentCeiling: unclassifiedFixtureCeiling });
  });
  afterAll(async () => {
    config.adminNpub = oldAdmin; config.service.npub = oldService;
    await closeDb();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.end();
  });

  test('unsigned requests and another valid signer cannot create workspaces', async () => {
    expect((await app.request('http://localhost/api/v5/workspaces', { method: 'POST', body: JSON.stringify(input) })).status).toBe(401);
    expect(await request('/api/v5/workspaces', 'POST', input, otherKey)).toMatchObject({ status: 403, body: { code: 'platform_admin_required' } });
    expect(await sql`SELECT * FROM flightdeck_pg_workspaces`).toHaveLength(0);
  });

  test('body approval is exact and unexpected app data is rejected', async () => {
    expect((await request('/api/v5/workspaces', 'POST', input, ownerKey, { ...input, name: 'Different approval' })).status).toBe(401);
    expect((await request('/api/v5/workspaces', 'POST', { ...input, app_npub: other })).status).toBe(400);
    expect(await sql`SELECT * FROM flightdeck_pg_workspaces`).toHaveLength(0);
  });

  test('creates owner membership with no app identity, registration or domain defaults', async () => {
    const created = await request('/api/v5/workspaces', 'POST', input);
    expect(created).toMatchObject({ status: 201, body: { replayed: false, workspace: { workspace_id: id, workspace_owner_npub: owner, service_npub: service, name: input.name } } });
    expect(created.body.workspace.app_npub).toBeUndefined();
    const [stored] = await sql`SELECT * FROM flightdeck_pg_workspaces WHERE id=${id}`;
    expect(stored.app_npub).toBeNull();
    expect(await sql`SELECT * FROM workspace_apps`).toHaveLength(0);
    expect(await sql`SELECT * FROM flightdeck_pg_groups`).toHaveLength(0);
    const members = await sql`SELECT a.npub,m.role FROM flightdeck_pg_workspace_memberships m JOIN flightdeck_pg_actors a ON a.id=m.actor_id WHERE m.workspace_id=${id}`;
    expect(members).toHaveLength(1); expect(members[0]).toMatchObject({ npub: owner, role: 'owner' });
  });

  test('lost-response retries preserve IDs and changed requests conflict without mutation', async () => {
    expect(await request('/api/v5/workspaces', 'POST', input)).toMatchObject({ status: 200, body: { replayed: true, workspace: { workspace_id: id } } });
    expect(await request('/api/v5/workspaces', 'POST', { ...input, description: 'Unapproved replacement' })).toMatchObject({ status: 409, body: { code: 'workspace_conflict' } });
    const [stored] = await sql`SELECT name,description FROM flightdeck_pg_workspaces WHERE id=${id}`;
    expect(stored).toMatchObject({ name: input.name, description: input.description });
    expect(await sql`SELECT * FROM flightdeck_pg_workspaces`).toHaveLength(1);
  });

  test('read and list enforce membership and return bounded pages', async () => {
    expect(await request('/api/v5/workspaces/' + id)).toMatchObject({ status: 200, body: { workspace: { workspace_id: id } } });
    const denied = await request('/api/v5/workspaces/' + id, 'GET', undefined, otherKey);
    const missing = await request('/api/v5/workspaces/' + randomUUID(), 'GET', undefined, otherKey);
    expect(denied).toEqual(missing); expect(denied.status).toBe(404);
    expect(await request('/api/v5/workspaces', 'GET', undefined, otherKey)).toMatchObject({ status: 200, body: { workspaces: [], has_more: false } });
    const second = { ...input, workspace_id: randomUUID(), name: 'Second project' };
    expect((await request('/api/v5/workspaces', 'POST', second)).status).toBe(201);
    const first = await request('/api/v5/workspaces?limit=1');
    expect(first.status).toBe(200); expect(first.body.workspaces).toHaveLength(1); expect(first.body.has_more).toBe(true);
    const last = await request('/api/v5/workspaces?limit=1&after=' + first.body.next_after);
    expect(last.body.workspaces).toHaveLength(1); expect(last.body.has_more).toBe(false);
    expect(last.body.workspaces[0].workspace_id).not.toBe(first.body.workspaces[0].workspace_id);
    expect((await request('/api/v5/workspaces?limit=201')).status).toBe(400);
    expect((await request('/api/v5/workspaces?after=unsafe')).status).toBe(400);
    expect((await request('/api/v5/workspaces?app=implicit')).status).toBe(400);
  });

  test('health, app route refusal and repeated runtime leave app tables absent', async () => {
    expect(await (await app.request('http://localhost/health')).json()).toMatchObject({ status: 'ok', installation: { mode: 'core', legacy_domain_installed: false } });
    expect((await request('/api/v4/flightdeck-pg/workspaces/' + id)).body.code).toBe('app_not_installed');
    await ensureRuntimeSchema(sql);
    for (const table of ['flightdeck_pg_scopes','flightdeck_pg_channels','flightdeck_pg_threads','flightdeck_pg_messages','flightdeck_pg_tasks','flightdeck_pg_docs','flightdeck_pg_files']) {
      const [row] = await sql`SELECT to_regclass(${table})::text AS present`;
      expect(row.present).toBeNull();
    }
    expect(await sql`SELECT * FROM workspace_apps`).toHaveLength(0);
  });
});
