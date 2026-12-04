import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { Hono } from 'hono';
import { ensureCoreSchema } from '../src/schema/core-schema';
import { setDb } from '../src/db';
import { appResourcesRouter } from '../src/routes/app-resources';
import { inspectWorkspaceResourcePrincipal, allowedCoreContainers, coreManage, corePermission, createCoreResource, lockCoreAuthority, readCoreResource, replaceCoreResourceGrants } from '../src/app-data/core-authority';

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
if (fixture && (!['localhost', '127.0.0.1'].includes(new URL(fixture).hostname) || !new URL(fixture).pathname.startsWith('/core_fixture'))) throw Error('Only explicit disposable local core_fixture database allowed');
describe.skipIf(!fixture)('app-neutral resource authority', () => {
  const name = 'core_fixture_resource_' + randomUUID().replaceAll('-', '');
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const target = new URL(base); target.pathname = '/' + name;
  const sql = postgres(target.toString(), { max: 6, onnotice: () => {} });
  const secret = (label: string) => new Uint8Array(createHash('sha256').update('resource-fixture:' + label).digest());
  const npub = (label: string) => nip19.npubEncode(getPublicKey(secret(label)));
  const w = randomUUID(), other = randomUUID(), id = randomUUID(), group = randomUUID();
  const ctx = (actor = 'owner', workspace = w, app = 'inventory') => ({ workspace, app: npub(app), actor: npub(actor) });
  const actors: Record<string, string> = {};
  const app = new Hono().route('/api/v5/workspaces', appResourcesRouter);
  const request = async (actor: string, method: string, path: string, body?: object) => {
    const url = 'http://localhost/api/v5/workspaces/' + w + '/apps/' + npub('inventory') + '/resources/' + path;
    const bytes = body ? JSON.stringify(body) : undefined;
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', method], ...(bytes ? [['payload', createHash('sha256').update(bytes).digest('hex')]] : [])] }, secret(actor));
    const r = await app.request(url, { method, headers: { authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'), 'content-type': 'application/json' }, body: bytes });
    return { status: r.status, body: await r.json() as any };
  };
  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    await ensureCoreSchema(sql);
    // The authority contract shares the generic cursor clock. The standalone
    // fixture declares its minimum shape when the engine migration is separate.
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS flightdeck_pg_record_clock(workspace_id uuid PRIMARY KEY, access_revision bigint NOT NULL DEFAULT 1)`);
    await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS nstack_app; CREATE TABLE IF NOT EXISTS nstack_app.registrations(workspace_id uuid NOT NULL,app_npub text NOT NULL,schema_name text NOT NULL,PRIMARY KEY(workspace_id,app_npub))`);
    await sql.unsafe(readFileSync(new URL('../src/app-data/core-authority.sql', import.meta.url), 'utf8'));
    for (const label of ['owner', 'member', 'outsider']) {
      const [a] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${npub(label)},'human') RETURNING id`;
      actors[label] = a.id;
    }
    for (const workspace of [w, other]) {
      await sql`INSERT INTO flightdeck_pg_workspaces(id,tower_service_npub,workspace_service_npub,workspace_owner_npub,name,created_by_actor_id)
        VALUES(${workspace},${npub('tower')},${npub(workspace)},${npub('owner')},'Fixture',${actors.owner})`;
      for (const label of ['owner', 'member']) await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace},${actors[label]},${label === 'owner' ? 'owner' : 'member'})`;
      for (const label of ['inventory', 'notes']) await sql`INSERT INTO nstack_app.registrations(workspace_id,app_npub,schema_name) VALUES(${workspace},${npub(label)},${workspace + label})`;
    }
    await sql`INSERT INTO flightdeck_pg_groups(id,workspace_id,name,kind) VALUES(${group},${w},'Direct readers','custom')`;
    await sql`INSERT INTO flightdeck_pg_group_memberships(workspace_id,group_id,actor_id) VALUES(${w},${group},${actors.member})`;
    setDb(sql);
  });
  afterAll(async () => { await sql.end(); await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`); await admin.end(); });
  const permission = (actor: string, verb: string, resource = id, workspace = w, label = 'inventory') => sql.begin(async tx => {
    await lockCoreAuthority(tx as any);
    return corePermission(tx as any, ctx(actor, workspace, label), verb, resource);
  });
  test('exact namespace, current membership and workspace owner are separate from resource permission', async () => {
    expect(await coreManage(sql, ctx('owner', w, 'not_registered'))).toBe(true);
    expect(await coreManage(sql, ctx('member'))).toBe(false);
    await expect(createCoreResource(ctx('outsider'), id, { expected_revision: '0' }, sql)).rejects.toMatchObject({ code: 'unavailable' });
    expect((await createCoreResource(ctx(), id, { expected_revision: '0' }, sql)).resource.revision).toBe('1');
    expect((await createCoreResource(ctx(), id, { expected_revision: '0' }, sql)).replayed).toBe(true);
    expect(await permission('owner', 'resource.read')).toBe(true);
    expect(await permission('member', 'resource.read')).toBe(false);
    expect(await permission('outsider', 'resource.read')).toBe(false);
    expect(await permission('owner', 'resource.read', id, other)).toBe(false);
    expect(await permission('owner', 'resource.read', id, w, 'notes')).toBe(false);
    expect(await permission('owner', 'unknown.permission')).toBe(false);
    await expect(readCoreResource(ctx('member'), id, sql)).rejects.toMatchObject({ code: 'unavailable' });
  });
  test('full grant CAS, immediate retry, group access and revocation bump cursor authority', async () => {
    const [before] = await sql`SELECT access_revision::text AS v FROM flightdeck_pg_record_clock WHERE workspace_id=${w}`;
    const body = { expected_revision: '1', grants: [{ principal_type: 'group', principal_id: group, read: true, write: false, manage: false }] };
    expect((await replaceCoreResourceGrants(ctx(), id, body, sql)).resource.revision).toBe('2');
    expect((await replaceCoreResourceGrants(ctx(), id, body, sql)).replayed).toBe(true);
    expect(await permission('member', 'resource.read')).toBe(true);
    expect(await permission('member', 'resource.write')).toBe(false);
    expect((await readCoreResource(ctx('member'),id,sql)).resource.effective_permissions).toEqual({read:true,write:false,manage:false});
    expect(await permission('member', 'workspace.manage')).toBe(false);
    const visible = await sql.begin(async tx => { await lockCoreAuthority(tx as any); return allowedCoreContainers(tx as any, ctx('member'), 'resource.read'); });
    expect(visible).toEqual([id]);
    await expect(replaceCoreResourceGrants(ctx(), id, { ...body, grants: [] }, sql)).rejects.toMatchObject({ code: 'resource_conflict' });
    await sql`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id=${w} AND group_id=${group} AND actor_id=${actors.member}`;
    expect(await permission('member', 'resource.read')).toBe(false);
    const [after] = await sql`SELECT access_revision::text AS v FROM flightdeck_pg_record_clock WHERE workspace_id=${w}`;
    expect(BigInt(after.v)).toBeGreaterThan(BigInt(before.v));
  });
  test('signed routes bind owner/body and reject foreign principals and unbounded fields', async () => {
    const fresh = randomUUID();
    expect((await request('outsider', 'PUT', fresh, { expected_revision: '0' })).status).toBe(404);
    expect((await request('owner', 'PUT', fresh, { expected_revision: '0', sql: 'DROP TABLE x' })).status).toBe(400);
    expect((await request('owner', 'PUT', fresh, { expected_revision: '0' })).status).toBe(200);
    expect((await request('member', 'GET', fresh)).status).toBe(404);
    const denial = await request('owner', 'POST', fresh + '/grants', { expected_revision: '1', grants: [{ principal_type: 'actor', principal_id: actors.outsider, read: true, write: true, manage: false }] });
    expect(denial.status).toBe(404);
    const grant = { expected_revision: '1', grants: [{ principal_type: 'actor', principal_id: actors.member, read: true, write: false, manage: false }] };
    expect((await request('owner', 'POST', fresh + '/grants', grant)).status).toBe(200);
    expect((await request('member', 'GET', fresh)).body.resource.id).toBe(fresh);
    expect((await request('owner', 'GET', fresh + '/grants')).body.grants).toEqual(grant.grants);
    expect((await request('member', 'GET', fresh + '/grants')).status).toBe(404);
    expect((await request('member', 'POST', fresh + '/grants', { expected_revision: '2', grants: [] })).status).toBe(404);
  });
  test('workspace-principal negotiation requires the installed validated namespace constraint',async()=>{
    expect(await inspectWorkspaceResourcePrincipal(sql)).toBe(true);
    const [scope]=await sql`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='nstack_app_resource_grants'::regclass AND conname='core_resource_principal_scope'`;
    await sql.unsafe('ALTER TABLE nstack_app_resource_grants DROP CONSTRAINT core_resource_principal_scope');
    try{expect(await inspectWorkspaceResourcePrincipal(sql)).toBe(false);}finally{await sql.unsafe('ALTER TABLE nstack_app_resource_grants ADD CONSTRAINT core_resource_principal_scope '+scope.definition);}
    expect(await inspectWorkspaceResourcePrincipal(sql)).toBe(true);
  });
  test('revocation mutation cannot pass an admitted resource read transaction', async () => {
    let admitted!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { admitted = resolve; });
    const finish = new Promise<void>(resolve => { release = resolve; });
    const reader = sql.begin(async tx => { await lockCoreAuthority(tx as any); admitted(); await finish; });
    await entered;
    try {
      await expect(sql.begin(async tx => { await tx`SET LOCAL lock_timeout='100ms'`; await lockCoreAuthority(tx as any, true); })).rejects.toMatchObject({ code: '55P03' });
    } finally { release(); await reader; }
    const changed = await replaceCoreResourceGrants(ctx(), id, { expected_revision: '2', grants: [] }, sql);
    expect(changed.resource.revision).toBe('3');
  });
});
