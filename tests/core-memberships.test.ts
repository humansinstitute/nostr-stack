import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { Hono } from 'hono';
import { setDb } from '../src/db';
import { ensureCoreSchema } from '../src/schema/core-schema';
import { createCoreWorkspace } from '../src/services/core-workspaces';
import { coreMembershipsRouter } from '../src/routes/core-memberships';
import { corePermission, createCoreResource, lockCoreAuthority, replaceCoreResourceGrants } from '../src/app-data/core-authority';
import { validateCoreAuthorityChange } from '../src/services/core-memberships';

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
if (fixture && (!['localhost', '127.0.0.1'].includes(new URL(fixture).hostname) || !new URL(fixture).pathname.startsWith('/core_fixture'))) throw Error('Only explicit disposable localhost core_fixture database permitted');
test('core authority change grammar permits no implicit owner escalation or open operations', () => {
  const valid = { expected_revision: '0', client_mutation_id: randomUUID(), ops: [{ kind: 'create_group', group_id: randomUUID(), name: 'Team' }] };
  expect(validateCoreAuthorityChange(valid)).toEqual(valid);
  for (const bad of [{ ...valid, expected_revision: 0 }, { ...valid, ops: [] }, { ...valid, ops: Array(101).fill(valid.ops[0]) }, { ...valid, ops: [{ ...valid.ops[0], sql: 'SELECT 1' }] }, { ...valid, ops: [{ kind: 'set_owner', npub: 'anything' }] }]) expect(() => validateCoreAuthorityChange(bad)).toThrow();
});
describe.skipIf(!fixture)('app-neutral core membership and group API', () => {
  const name = 'core_fixture_members_' + randomUUID().replaceAll('-', '');
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const database = new URL(base); database.pathname = '/' + name;
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const sql = postgres(database.toString(), { max: 5, onnotice: () => {} });
  const secret = (label: string) => new Uint8Array(createHash('sha256').update('core-members-fixture:' + label).digest());
  const npub = (label: string) => nip19.npubEncode(getPublicKey(secret(label)));
  const workspace = randomUUID(), foreign = randomUUID(), group = randomUUID(), foreignGroup = randomUUID(), resource = randomUUID();
  const app = new Hono().route('/api/v5/workspaces', coreMembershipsRouter);
  const request = async (tail: string, body?: object, actor = 'owner', target = workspace, signBody = body) => {
    const url = `http://localhost/api/v5/workspaces/${target}/${tail}`;
    const method = body === undefined ? 'GET' : 'POST', raw = body === undefined ? undefined : JSON.stringify(body);
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', method], ...(signBody ? [['payload', createHash('sha256').update(JSON.stringify(signBody)).digest('hex')]] : [])] }, secret(actor));
    const response = await app.request(url, { method, headers: { authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'), 'content-type': 'application/json' }, body: raw });
    return { status: response.status, body: await response.json() as any };
  };
  const change = async (ops: object[], actor = 'owner', expected?: string) => {
    const current = expected === undefined ? await request('authority') : undefined;
    return request('authority-change', { expected_revision: expected ?? current!.body.revision, client_mutation_id: randomUUID(), ops }, actor);
  };
  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${name}"`); await ensureCoreSchema(sql);
    await sql.unsafe(readFileSync(new URL('../src/schema/core-memberships.sql', import.meta.url), 'utf8'));
    await createCoreWorkspace(npub('owner'), npub('service'), { workspace_id: workspace, name: 'Core authority' }, sql);
    await createCoreWorkspace(npub('foreign_owner'), npub('service'), { workspace_id: foreign, name: 'Foreign authority' }, sql);
    await sql`INSERT INTO flightdeck_pg_groups(id,workspace_id,name,kind) VALUES(${foreignGroup},${foreign},'Foreign group','custom')`;
    setDb(sql);
  });
  afterAll(async () => { await sql.end(); await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`); await admin.end(); });
  test('owner creates team and agent membership without any app registration', async () => {
    const initial = await request('authority'); expect(initial.status).toBe(200);
    const [engine] = await sql`SELECT to_regnamespace('nstack_app')::text AS present`;
    expect(engine.present).toBeNull();
    expect(initial.body.members).toHaveLength(1); expect(initial.body.groups).toEqual([]);
    expect((await request('authority', undefined, 'outsider')).status).toBe(404);
    const input = { expected_revision: initial.body.revision, client_mutation_id: randomUUID(), ops: [
      { kind: 'add_member', npub: npub('member'), actor_kind: 'human' },
      { kind: 'add_member', npub: npub('agent'), actor_kind: 'agent' },
      { kind: 'create_group', group_id: group, name: 'Reviewers' },
      { kind: 'add_group_member', group_id: group, npub: npub('member') },
    ] };
    expect((await request('authority-change', input, 'outsider')).status).toBe(404);
    expect((await request('authority-change', input, 'owner', workspace, { ...input, expected_revision: '0' })).status).toBe(401);
    const committed = await request('authority-change', input); expect(committed.status, JSON.stringify(committed.body)).toBe(200);
    expect(BigInt(committed.body.revision)).toBeGreaterThan(BigInt(initial.body.revision));
    expect(await request('authority-change', input)).toMatchObject({ status: 200, body: { ...committed.body, replayed: true } });
    expect((await request('authority-change', { ...input, ops: input.ops.slice(0, 1) })).status).toBe(409);
    expect((await request('authority-change', input, 'member')).status).toBe(404);
    const visible = await request('authority', undefined, 'member'); expect(visible.status).toBe(200);
    expect(visible.body.members.find((m: any) => m.npub === npub('agent'))).toMatchObject({ kind: 'agent', role: 'member' });
    expect(visible.body.group_memberships).toHaveLength(1);
    expect(await sql`SELECT * FROM workspace_apps`).toHaveLength(0);
  });
  test('stale changes, owner removal, role escalation and foreign groups fail without mutation', async () => {
    const before = await request('authority');
    expect((await change([{ kind: 'add_member', npub: npub('stale'), actor_kind: 'human' }], 'owner', '0')).status).toBe(409);
    expect((await change([{ kind: 'remove_member', npub: npub('owner') }])).body.code).toBe('workspace_owner_removal_forbidden');
    expect((await change([{ kind: 'add_member', npub: npub('member'), actor_kind: 'agent' }])).body.code).toBe('actor_kind_conflict');
    expect((await change([{ kind: 'add_member', npub: npub('outsider'), actor_kind: 'human', role: 'owner' }])).status).toBe(400);
    expect((await change([{ kind: 'add_group_member', group_id: foreignGroup, npub: npub('member') }])).status).toBe(404);
    expect((await request('authority', undefined, 'member', foreign)).status).toBe(404);
    expect(await request('authority')).toEqual(before);
  });
  test('failed atomic batch rolls back new identity, memberships, groups and authority revision', async () => {
    const before = await request('authority');
    const result = await change([{ kind: 'add_member', npub: npub('rolled_back'), actor_kind: 'human' }, { kind: 'create_group', group_id: randomUUID(), name: 'Reviewers' }]);
    expect(result.status).toBe(409);
    expect(await request('authority')).toEqual(before);
    expect(await sql`SELECT * FROM flightdeck_pg_actors WHERE npub=${npub('rolled_back')}`).toHaveLength(0);
  });
  test('concurrent exact retries commit once and source-table changes invalidate old CAS', async () => {
    const before = await request('authority');
    const input = { expected_revision: before.body.revision, client_mutation_id: randomUUID(), ops: [{ kind: 'add_member', npub: npub('parallel'), actor_kind: 'human' }] };
    const results = await Promise.all([request('authority-change', input), request('authority-change', input)]);
    expect(results.map(r => r.status)).toEqual([200, 200]); expect(results.map(r => r.body.replayed).sort()).toEqual([false, true]);
    const current = await request('authority');
    await sql`UPDATE flightdeck_pg_groups SET name='Changed outside the batch' WHERE id=${group}`;
    expect((await change([{ kind: 'remove_member', npub: npub('parallel') }], 'owner', current.body.revision)).status).toBe(409);
  });
  test('membership revocation closes resource access and preserves canonical actor identity for later recovery', async () => {
    const [actor] = await sql`SELECT id FROM flightdeck_pg_actors WHERE npub=${npub('member')}`;
    const installed = Bun.spawnSync(['bun', 'scripts/app-data-install.ts'], { env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: database.toString() }, stdout: 'pipe', stderr: 'pipe' });
    expect(installed.exitCode, installed.stderr.toString()).toBe(0);
    await sql`INSERT INTO nstack_app.registrations(workspace_id,app_npub,schema_name) VALUES(${workspace},${npub('inventory')},'fixture')`;
    const context = { workspace, app: npub('inventory'), actor: npub('owner') };
    await createCoreResource(context, resource, { expected_revision: '0' }, sql);
    await replaceCoreResourceGrants(context, resource, { expected_revision: '1', grants: [{ principal_type: 'group', principal_id: group, read: true, write: false, manage: false }] }, sql);
    const allowed = () => sql.begin(async tx => { await lockCoreAuthority(tx as any); return corePermission(tx as any, { ...context, actor: npub('member') }, 'resource.read', resource); });
    expect(await allowed()).toBe(true);
    expect((await change([{ kind: 'remove_member', npub: npub('member') }])).status).toBe(200);
    expect((await request('authority', undefined, 'member')).status).toBe(404); expect(await allowed()).toBe(false);
    expect(await sql`SELECT * FROM flightdeck_pg_group_memberships WHERE workspace_id=${workspace} AND actor_id=${actor.id}`).toHaveLength(0);
    expect((await change([{ kind: 'add_member', npub: npub('member'), actor_kind: 'human' }])).status).toBe(200);
    const [restored] = await sql`SELECT id FROM flightdeck_pg_actors WHERE npub=${npub('member')}`;
    expect(restored.id).toBe(actor.id); expect(await allowed()).toBe(false);
  });
  test('member changes wait for admitted restricted-role engine access after engine installation', async () => {
    const current = await request('authority');
    const input = { expected_revision: current.body.revision, client_mutation_id: randomUUID(), ops: [{ kind: 'create_group', group_id: randomUUID(), name: 'After engine install' }] };
    let entered!: () => void, release!: () => void;
    const admitted = new Promise<void>(resolve => { entered = resolve; });
    const done = new Promise<void>(resolve => { release = resolve; });
    const reader = sql.begin(async tx => { await tx`SET LOCAL ROLE nstack_app_runtime`; await tx`SELECT nstack_app.lock_authority()`; entered(); await done; });
    await admitted;
    const changing = request('authority-change', input);
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const rows = await sql`SELECT 1 FROM pg_stat_activity WHERE datname=${name} AND wait_event_type='Lock' AND query LIKE '%LOCK TABLE flightdeck_pg_workspaces%SHARE ROW EXCLUSIVE%'`;
        if (rows.length) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    } finally { release(); await reader; }
    expect((await changing).status).toBe(200);
  });

});
