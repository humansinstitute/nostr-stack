import { test, expect } from 'bun:test';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import postgres from 'postgres';
import { generateSecretKey, getPublicKey, nip19, finalizeEvent } from 'nostr-tools';
import { appDataUrl, loadCaproverAppData, setupCaproverAppData } from '../src/installation/caprover-app-data-setup';
import release from '../src/installation/ambulando-app-data.release.v5.2.json';
import fixtureRelease from './fixtures/ambulando-app-data.release.v5.2.json';

test('fresh setup uses the reviewed release and removes privileged URL options', () => {
  expect(release).toEqual(fixtureRelease);
  const url = new URL(appDataUrl('postgres://admin:secret@localhost/db?options=-crole%3Dpostgres', 'nstack_app_runtime', 'new'));
  expect(url.username).toBe('nstack_app_runtime');
  expect(url.search).toBe('');
});

const target = process.env.APP_DATA_FRESH_FIXTURE_URL;
if (target && (!['127.0.0.1', 'localhost'].includes(new URL(target).hostname)
  || new URL(target).pathname !== '/app_data_fresh_fixture')) throw new Error('Only task-owned local fresh fixture allowed');

test.skipIf(!target)('fresh setup: native/compatible writes, isolated roles, revoked operator and repeat startup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nstack-fresh-app-data-'));
  const sql = postgres(target!, { max: 2, onnotice: () => {} });
  const npub = () => nip19.npubEncode(getPublicKey(generateSecretKey()));
  const operatorSecret = generateSecretKey();
  const owner = npub(), operator = nip19.npubEncode(getPublicKey(operatorSecret)), app = npub();
  let runtime: ReturnType<typeof postgres> | undefined;
  try {
    const { setDb } = await import('../src/db');
    setDb(sql);
    const { setupFlightDeckPgDevWorkspace } = await import('../src/services/flightdeck-pg-setup');
    await setupFlightDeckPgDevWorkspace({ workspaceOwnerNpub: owner, creatorNpub: owner,
      creatorDisplayName: 'Fixture owner', workspaceServiceNpub: npub(), towerServiceNpub: npub(), appNpub: app,
      workspaceName: 'Fresh native fixture', channelNames: ['Fixture'], smokeChannelName: 'Fixture',
      secondActorNpub: operator, secondActorDisplayName: 'Fixture agent', secondActorKind: 'agent', secondActorRole: 'agent', secondActorGroupName: 'Agents' });
    for (const boundary of ['staged', 'approved', 'activated', 'revoked']) {
      await expect(setupCaproverAppData(directory, target!, owner, app, operator, async step => {
        if (step === boundary) throw new Error('Simulated process interruption at ' + boundary);
      })).rejects.toThrow('Simulated process interruption');
      const saved = JSON.parse(await readFile(join(directory, 'app-data-credentials.json'), 'utf8'));
      expect((await sql`SELECT revoked_at FROM flightdeck_pg_permission_grants WHERE id=${saved.grantId}`)[0]!.revoked_at).toBeTruthy();
    }
    const credentials = await setupCaproverAppData(directory, target!, owner, app, operator);
    expect((await stat(join(directory, 'app-data-credentials.json'))).mode & 0o777).toBe(0o600);
    const [w] = await sql`SELECT * FROM flightdeck_pg_workspaces`;
    const [actor] = await sql`SELECT id FROM flightdeck_pg_actors WHERE npub=${operator}`;
    const [channel] = await sql`SELECT * FROM flightdeck_pg_channels WHERE workspace_id=${w!.id} LIMIT 1`;
    const { authorizeFlightDeckPgOperation } = await import('../src/services/flightdeck-pg-authorization');
    expect((await authorizeFlightDeckPgOperation({ actorNpub: operator, appNpub: app, workspaceId: w!.id,
      permission: 'workspace.manage', resource: { type: 'workspace' } }, sql)).allowed).toBe(false);
    const { resolveGenericFamilyAuthority, markGenericViewed, viewStateRowId, readGenericViewedVersion } = await import('../src/services/generic-family-compat');
    const authority = (await resolveGenericFamilyAuthority(sql as never, w!.id))!;
    expect(authority.appNpub).toBe(app);
    const [task] = await sql`INSERT INTO flightdeck_pg_tasks(workspace_id,scope_id,channel_id,title,created_by_actor_id,updated_by_actor_id)
      VALUES(${w!.id},${channel!.scope_id},${channel!.id},'Read-position fixture',${actor!.id},${actor!.id}) RETURNING id`;
    await sql`UPDATE flightdeck_pg_tasks SET activity_version=4 WHERE id=${task!.id}`;
    for (const permission of ['channel.read', 'task.read']) await sql`INSERT INTO flightdeck_pg_permission_grants
      (workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
      VALUES(${w!.id},'actor',${actor!.id},'channel',${channel!.id},${permission},${actor!.id})`;
    const resource = { resource_type: 'task' as const, resource_id: task!.id, scope_id: channel!.scope_id, channel_id: channel!.id };
    const { closeAppData } = await import('../src/app-data/connections');
    const service = await import('../src/app-data/service');
    const ctx = { workspace: w!.id, app, actor: operator };
    await service.mutate(ctx, 'resource_view_states', viewStateRowId('task', resource.resource_id), {
      client_mutation_id: randomUUID(), expected_row_version: '0', data: { ...resource, viewed_activity_version: '1' },
    }, 'insert');
    expect(await readGenericViewedVersion(sql as never, authority, actor!.id, 'task', resource.resource_id)).toBe(1);
    await markGenericViewed(sql as never, authority, { actorId: actor!.id, resource, viewedActivityVersion: 2 });
    const native: any = await service.read(ctx, 'resource_view_states', viewStateRowId('task', resource.resource_id));
    expect(String(native.row.viewed_activity_version)).toBe('2');
    const snapshot: any = await service.sync(ctx, { limit: 200 });
    expect(snapshot.rows.some((r: any) => r.row.viewed_activity_version === '2')).toBe(true);
    const { createApp } = await import('../src/server');
    const http = createApp();
    const request = async (path: string, method = 'GET', input?: unknown) => {
      const url = 'http://localhost' + path;
      const body = input === undefined ? undefined : JSON.stringify(input);
      const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now()/1000), content: '', tags: [
        ['u', url], ['method', method], ...(body ? [['payload', createHash('sha256').update(body).digest('hex')]] : []),
      ] }, operatorSecret);
      const response = await http.request(url, { method, body, headers: { 'content-type': 'application/json',
        'x-flightdeck-pg-app-npub': app, authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64') } });
      return { status: response.status, data: await response.json() as any };
    };
    const nativePath = `/api/v5/workspaces/${w!.id}/apps/${app}/tables/resource_view_states/rows/${viewStateRowId('task', resource.resource_id)}`;
    const signedNative = await request(nativePath, 'PATCH', { client_mutation_id: randomUUID(), expected_row_version: native.row.row_version,
      data: { viewed_activity_version: '3' } });
    expect(signedNative.status, JSON.stringify(signedNative)).toBe(200);
    const signedSnapshot = await request(`/api/v5/workspaces/${w!.id}/apps/${app}/sync`, 'POST', { limit: 200 });
    expect(signedSnapshot.status).toBe(200);
    expect(signedSnapshot.data.rows.some((r: any) => r.row.viewed_activity_version === '3')).toBe(true);
    await expect(service.read({ ...ctx, actor: owner }, 'resource_view_states', viewStateRowId('task', resource.resource_id))).rejects.toThrow();
    const compatible = await request(`/api/v4/flightdeck-pg/workspaces/${w!.id}/resource-view-states/task/${resource.resource_id}`,
      'PUT', { viewed_activity_version: 4 });
    expect(compatible.status, JSON.stringify(compatible)).toBe(200);
    expect(compatible.data.changed).toBe(true);
    expect(String((await request(nativePath)).data.row.viewed_activity_version)).toBe('4');
    const compatibleSnapshot = await request(`/api/v4/flightdeck-pg/workspaces/${w!.id}/record-sync?protocol_version=1`);
    expect(compatibleSnapshot.status, JSON.stringify(compatibleSnapshot)).toBe(200);
    expect(compatibleSnapshot.data.changes.some((r: any) => r.family === 'task' && r.id === resource.resource_id)).toBe(true);
    expect(compatibleSnapshot.data.changes.some((r: any) => r.family.startsWith('app:'))).toBe(false);
    expect((await sql`SELECT count(*)::int AS n FROM flightdeck_pg_resource_view_states WHERE workspace_id=${w!.id}`)[0]!.n).toBe(0);
    await closeAppData();
    runtime = postgres(credentials.NSTACK_APP_DATA_RUNTIME_URL, { max: 1, onnotice: () => {} });
    await expect(runtime`UPDATE flightdeck_pg_workspaces SET name='unsafe'`).rejects.toThrow();
    await expect(runtime.unsafe(`SET ROLE nstack_app_owner`)).rejects.toThrow();
    await expect(runtime.unsafe(`CREATE TABLE public.unsafe(id int)`)).rejects.toThrow();
    await sql`UPDATE flightdeck_pg_workspaces SET name='Preserved edit'`;
    await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id)
      VALUES(${npub()},${npub()},${owner},${app},'Additional workspace',${w!.created_by_actor_id})`;
    expect(await setupCaproverAppData(directory, target!, owner, app, operator)).toEqual(credentials);
    expect((await sql`SELECT name FROM flightdeck_pg_workspaces WHERE id=${w!.id}`)[0]!.name).toBe('Preserved edit');
    expect(await readGenericViewedVersion(sql as never, authority, actor!.id, 'task', resource.resource_id)).toBe(4);
    await sql`ALTER ROLE nstack_app_runtime CREATEDB`;
    await expect(setupCaproverAppData(directory, target!, owner, app, operator)).rejects.toThrow('Unsafe App Data role');
    await sql`ALTER ROLE nstack_app_runtime NOCREATEDB`;
    await expect(setupCaproverAppData(directory, target!, npub(), app, operator)).rejects.toThrow();
    await expect(loadCaproverAppData(directory, target!.replace('/app_data_fresh_fixture', '/wrong'))).rejects.toThrow();
    const saved = JSON.parse(await readFile(join(directory, 'app-data-credentials.json'), 'utf8'));
    expect((await sql`SELECT revoked_at FROM flightdeck_pg_permission_grants WHERE id=${saved.grantId}`)[0]!.revoked_at).toBeTruthy();
  } finally {
    const { closeAppData } = await import('../src/app-data/connections');
    await closeAppData();
    await runtime?.end();
    await sql.end();
    await rm(directory, { recursive: true, force: true });
  }
}, 120000);
