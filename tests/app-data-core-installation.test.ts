import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { createHash, randomUUID } from 'node:crypto';
import { finalizeEvent, getPublicKey, nip19, verifyEvent } from 'nostr-tools';
import { config } from '../src/config';
import { closeDb, setDb } from '../src/db';
import { closeAppData } from '../src/app-data/connections';
import { digest } from '../src/app-data/manifest';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { createCoreWorkspace } from '../src/services/core-workspaces';
import { createApp } from '../src/server';
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
if (fixture) {
  const url = new URL(fixture);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !url.pathname.startsWith('/core_fixture')) throw new Error('Core installation tests require an explicit task-owned local core_fixture database');
}

describe.skipIf(!fixture)('app-owned declarative installation on fresh core', () => {
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const name = 'core_fixture_install_' + randomUUID().replaceAll('-', '');
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const database = new URL(base); database.pathname = '/' + name;
  const sql = postgres(database.toString(), { max: 4, onnotice: () => {} });
  const key = (label: string) => new Uint8Array(createHash('sha256').update('core-install-fixture:' + label).digest());
  const npub = (label: string) => nip19.npubEncode(getPublicKey(key(label)));
  const workspace = randomUUID(), otherWorkspace = randomUUID();
  const actorIds: Record<string, string> = {};
  const oldAdmin = config.adminNpub, oldService = config.service.npub;
  const oldRuntime = process.env.NSTACK_APP_DATA_RUNTIME_URL, oldProvisioner = process.env.NSTACK_APP_DATA_PROVISIONER_URL;
  let app: ReturnType<typeof createApp>;
  let originalBuild: unknown;
  const manifest = (slug: string, version = 1) => ({ version, app_slug: slug,
    verbs: { [slug + '.read']: 'resource.read', [slug + '.write']: 'resource.write' },
    tables: {
      records: { profile: 'MR', columns: { id: { type: 'text', max_len: 128 }, title: { type: 'text', max_len: 128 }, ...(version > 1 ? { extra: { type: 'text', max_len: 128, nullable: true } } : {}) }, indexes: [['title']], policy: { mode: 'owner_only' } },
      shared: { profile: 'MR', columns: { id: { type: 'text', max_len: 128 }, title: { type: 'text', max_len: 128 } }, indexes: [['title']], policy: { mode: 'container', read: slug + '.read', insert: slug + '.write', update_own: slug + '.write', update_any: slug + '.write', delete_own: slug + '.write', delete_any: slug + '.write' } },
    },
  });
  const approve = (m: ReturnType<typeof manifest>, prior?: ReturnType<typeof manifest>) => ({ manifest: m, manifest_sha256: digest(m), expected_version: prior?.version ?? 0, expected_sha256: prior ? digest(prior) : null });
  const request = async (label: string, suffix: string, body?: any, actor = 'owner', method = 'POST', workspaceId = workspace, signedBody = body, extraHeaders: Record<string, string> = {}) => {
    const target = `http://localhost/api/v5/workspaces/${workspaceId}/apps/${npub(label)}/${suffix}`;
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const tags = [['u', target], ['method', method]];
    if (signedBody !== undefined) tags.push(['payload', createHash('sha256').update(JSON.stringify(signedBody)).digest('hex')]);
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags }, key(actor));
    const response = await app.request(target, { method, headers: { 'content-type': 'application/json', authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'), ...extraHeaders }, body: raw });
    return { status: response.status, body: await response.json() as any };
  };
  const mutation = (data: any, revision = '0') => ({ client_mutation_id: randomUUID(), expected_row_version: revision, data });
  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    await ensureRuntimeSchema(sql); setDb(sql);
    config.adminNpub = npub('owner'); config.service.npub = npub('service');
    await createCoreWorkspace(npub('owner'), npub('service'), { workspace_id: workspace, name: 'Fresh app workspace' }, sql);
    await createCoreWorkspace(npub('owner'), npub('service'), { workspace_id: otherWorkspace, name: 'Other workspace' }, sql);
    for (const label of ['owner', 'member', 'outsider']) {
      const [actor] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${npub(label)},'human') ON CONFLICT(npub) DO UPDATE SET npub=EXCLUDED.npub RETURNING id`;
      actorIds[label] = actor.id;
    }
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace},${actorIds.member},'member')`;
    const child = Bun.spawn(['bun', 'scripts/app-data-install.ts'], { env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: database.toString() }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(status, err + out).toBe(0);
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD 'app_data_fixture_owner'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD 'app_data_fixture_runtime'`);
    const provisioner = new URL(database); provisioner.username = 'nstack_app_owner'; provisioner.password = 'app_data_fixture_owner';
    const runtime = new URL(database); runtime.username = 'nstack_app_runtime'; runtime.password = 'app_data_fixture_runtime';
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = provisioner.toString(); process.env.NSTACK_APP_DATA_RUNTIME_URL = runtime.toString();
    app = createApp({ legacyDomainInstalled: false, agentCeiling: unclassifiedFixtureCeiling });
    originalBuild = await (await app.request('http://localhost/version')).json();
  }, 30_000);
  afterAll(async () => {
    await closeAppData(); config.adminNpub = oldAdmin; config.service.npub = oldService;
    if (oldRuntime === undefined) delete process.env.NSTACK_APP_DATA_RUNTIME_URL; else process.env.NSTACK_APP_DATA_RUNTIME_URL = oldRuntime;
    if (oldProvisioner === undefined) delete process.env.NSTACK_APP_DATA_PROVISIONER_URL; else process.env.NSTACK_APP_DATA_PROVISIONER_URL = oldProvisioner;
    await closeDb(); await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`); await admin.end();
  });

  test('authenticated core capabilities negotiate infrastructure before any app registration', async () => {
    const get=async(actor:string)=>{
      const url=`http://localhost/api/v5/workspaces/${workspace}/capabilities`;
      const event=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),content:'',tags:[['u',url],['method','GET']]},key(actor));
      const response=await app.request(url,{headers:{authorization:'Nostr '+Buffer.from(JSON.stringify(event)).toString('base64')}});
      return {status:response.status,body:await response.json() as any};
    };
    const result=await get('owner');
    expect(result).toMatchObject({status:200,body:{contract:'nstack-core-capabilities-v1',workspace_id:workspace,ready:true,private_content_encryption:false}});
    expect(result.body.features).toContainEqual({id:'app-row-history.v1',version:1,ready:true});
    expect(result.body.features).toContainEqual({id:'app-edit-sessions.v1',version:1,ready:true});
    expect(result.body.features).toContainEqual({id:'app-resource-workspace-principal.v1',version:1,ready:true});
    expect(result.body.features).toContainEqual({id:'app-member-resource-create.v1',version:1,ready:true});
    expect(result.body.features).toContainEqual({id:'app-resource-manage-policy.v1',version:1,ready:true});
    expect(result.body.features).toContainEqual({id:'app-creator-bound-references.v1',version:1,ready:true});
    expect(result.body.limits).toMatchObject({resource_count:1000,resources_per_member:100,resources_per_workspace_owner:1000});
    expect((await get('member')).status).toBe(200);
    expect((await get('outsider')).status).toBe(404);
    expect(await sql`SELECT * FROM nstack_app.registrations`).toHaveLength(0);
    await sql.unsafe('ALTER TABLE nstack_app.row_revisions DISABLE TRIGGER app_data_revision_history_immutable');
    try {expect((await get('owner')).body).toMatchObject({ready:false,features:expect.arrayContaining([{id:'app-row-history.v1',version:1,ready:false}])});}
    finally {await sql.unsafe('ALTER TABLE nstack_app.row_revisions ENABLE ALWAYS TRIGGER app_data_revision_history_immutable');}
  });

  test('preview and cancellation create no registration, manifest or application tables', async () => {
    const result = await request('inventory', 'installation/preview', { manifest: manifest('inventory') });
    expect(result).toMatchObject({ status: 200, body: { workspace_id: workspace, app_npub: npub('inventory'), expected_version: 0, expected_sha256: null, manifest_sha256: digest(manifest('inventory')) } });
    expect(result.body.changes).toEqual(expect.arrayContaining([expect.objectContaining({ table: 'records', created: true })]));
    expect(await sql`SELECT * FROM nstack_app.registrations`).toHaveLength(0);
    expect(await sql`SELECT * FROM nstack_app.manifests`).toHaveLength(0);
    expect(await request('inventory', 'installation', undefined, 'owner', 'GET')).toMatchObject({ status: 200, body: { installed: false, manifest_version: 0 } });
    // Cancel means no installation request; the preview itself has no durable effects.
    const schemas = await sql`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'app_%'`;
    expect(schemas).toHaveLength(0);
  });

  test('first-install management needs current owner membership but no app registration; resources still need registration', async () => {
    const label='unregistered_owner', m=manifest(label);
    expect(await sql`SELECT 1 FROM nstack_app.registrations WHERE workspace_id=${workspace} AND app_npub=${npub(label)}`).toHaveLength(0);
    expect((await request(label,'installation/preview',{manifest:m},'member')).status).toBe(404);
    expect((await request(label,'installation',approve(m),'member')).status).toBe(404);
    expect((await request(label,'resources',{resource_id:randomUUID()})).status).toBe(404);
    expect((await request(label,'installation/preview',{manifest:m})).status).toBe(200);
    expect(await sql`SELECT 1 FROM nstack_app.registrations WHERE workspace_id=${workspace} AND app_npub=${npub(label)}`).toHaveLength(0);
    // An owner identity without its live membership is not an installation authority.
    await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${otherWorkspace} AND actor_id=${actorIds.owner}`;
    try {expect((await request(label,'installation/preview',{manifest:m},'owner','POST',otherWorkspace)).status).toBe(404);}
    finally {await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${otherWorkspace},${actorIds.owner},'owner')`;}
    // Other tests assert a single installation receipt; use that same first installation below.
  });

  test('only current owner approval of exact bytes and digest can install', async () => {
    const approval = approve(manifest('inventory'));
    expect((await request('inventory', 'installation', approval, 'member')).status).toBe(404);
    expect((await request('inventory', 'installation', approval, 'outsider')).status).toBe(404);
    expect((await request('inventory', 'installation', approval, 'owner', 'POST', workspace, { ...approval, manifest_sha256: '0'.repeat(64) })).status).toBe(401);
    expect(await request('inventory', 'installation', { ...approval, manifest_sha256: '0'.repeat(64) })).toMatchObject({ status: 409, body: { code: 'manifest_digest_mismatch' } });
    expect(await sql`SELECT * FROM nstack_app.registrations`).toHaveLength(0);
    expect(await request('inventory', 'installation', approval)).toMatchObject({ status: 200, body: { approved: true, replayed: false, manifest_version: 1, checksum: approval.manifest_sha256 } });
    const [receipt] = await sql`SELECT * FROM nstack_app.installation_approvals WHERE workspace_id=${workspace} AND app_npub=${npub('inventory')}`;
    expect(receipt.approved_by_actor_id).toBe(actorIds.owner); expect(receipt.manifest_sha256).toBe(approval.manifest_sha256);
    expect(verifyEvent(receipt.approval_event)).toBe(true);
    expect(receipt.approval_event.pubkey).toBe(getPublicKey(key('owner')));
    expect(receipt.approval_event.tags).toContainEqual(['payload',createHash('sha256').update(JSON.stringify(approval)).digest('hex')]);
    expect(receipt.approval_event.tags).toContainEqual(['u',`http://localhost/api/v5/workspaces/${workspace}/apps/${npub('inventory')}/installation`]);
    expect(await sql`SELECT * FROM workspace_apps`).toHaveLength(0);
  });

  test('lost response retries replay exact approval and reject changed intent', async () => {
    const approval = approve(manifest('inventory'));
    expect(await request('inventory', 'installation', approval)).toMatchObject({ status: 200, body: { approved: true, replayed: true } });
    expect(await request('inventory', 'installation', { ...approval, expected_version: 1, expected_sha256: approval.manifest_sha256 })).toMatchObject({ status: 409, body: { code: 'installation_conflict' } });
    expect(await sql`SELECT * FROM nstack_app.installation_approvals`).toHaveLength(1);
    expect((await request('inventory', 'installation', approval, 'member')).status).toBe(404);
  });

  test('an app upgrades its own table without changing the NStack build and preserves rows', async () => {
    const created = await request('inventory', 'tables/records/rows/item', mutation({ title: 'Canonical row' }));
    expect(created).toMatchObject({ status: 200, body: { row: { id: 'item', title: 'Canonical row', row_version: '1' } } });
    const next = manifest('inventory', 2), approval = approve(next, manifest('inventory'));
    expect(await request('inventory', 'installation/preview', { manifest: next })).toMatchObject({ status: 200, body: { expected_version: 1, expected_sha256: digest(manifest('inventory')) } });
    expect(await request('inventory', 'installation', { ...approval, expected_sha256: '0'.repeat(64) })).toMatchObject({ status: 409, body: { code: 'installation_conflict' } });
    expect(await request('inventory', 'installation', approval)).toMatchObject({ status: 200, body: { manifest_version: 2, approved: true } });
    expect(await request('inventory', 'tables/records/rows/item', undefined, 'owner', 'GET')).toMatchObject({ status: 200, body: { row: { id: 'item', title: 'Canonical row', row_version: '1', extra: null } } });
    expect(await request('inventory', 'tables/records/rows/item', mutation({ title: 'Updated row', extra: 'App field' }, '1'), 'owner', 'PATCH')).toMatchObject({ status: 200, body: { row: { row_version: '2', extra: 'App field' } } });
    expect(await request('inventory', 'installation', approve(manifest('inventory')))).toMatchObject({ status: 409, body: { code: 'installation_conflict' } });
    expect(await (await app.request('http://localhost/version')).json()).toEqual(originalBuild);
    const destructive: any = manifest('inventory', 3); delete destructive.tables.records.columns.title; destructive.tables.records.indexes = [];
    expect(await request('inventory', 'installation', { manifest: destructive, manifest_sha256: digest(destructive), expected_version: 2, expected_sha256: digest(next) })).toMatchObject({ status: 409, body: { code: 'non_additive' } });
  });

  test('core installation cannot bypass exact approval through compatibility registration or version-only routes', async () => {
    expect((await request('inventory', 'manifests?status=staged', undefined, 'owner', 'GET')).status).toBe(404);
    expect(await request('inventory', 'registration', {})).toMatchObject({ status: 409, body: { code: 'exact_approval_required' } });
    expect(await request('inventory', 'manifest', { expected_manifest_version: 2, manifest: manifest('inventory', 3) }, 'owner', 'PUT')).toMatchObject({ status: 409, body: { code: 'exact_approval_required' } });
    expect(await request('inventory', 'manifest/approve', { manifest_version: 2 })).toMatchObject({ status: 409, body: { code: 'exact_approval_required' } });
    expect((await request('inventory', 'installation/preview', { manifest: manifest('inventory', 3) }, 'member')).status).toBe(404);
    expect((await request('inventory', 'installation', undefined, 'outsider', 'GET')).status).toBe(404);
  });

  test('concurrent identical installation requests commit once and replay the exact result', async () => {
    const approval = approve(manifest('parallel'));
    const results = await Promise.all([request('parallel', 'installation', approval), request('parallel', 'installation', approval)]);
    expect(results.map(result => result.status)).toEqual([200, 200]);
    expect(results.map(result => result.body.replayed).sort()).toEqual([false, true]);
    const receipts = await sql`SELECT * FROM nstack_app.installation_approvals WHERE workspace_id=${workspace} AND app_npub=${npub('parallel')}`;
    expect(receipts).toHaveLength(1);
  });

  test('failed schema compilation rolls back registration, physical tables and approval together', async () => {
    const broken: any = manifest('broken');
    broken.tables.shared.columns.parent_id = { type: 'text', max_len: 128 };
    broken.tables.shared.foreign_keys = [{ columns: ['parent_id'], table: 'records', references: ['id'], on_delete: 'restrict' }];
    const result = await request('broken', 'installation', approve(broken));
    expect(result).toMatchObject({ status: 400, body: { code: 'foreign_key_policy_mismatch' } });
    expect(await sql`SELECT * FROM nstack_app.registrations WHERE workspace_id=${workspace} AND app_npub=${npub('broken')}`).toHaveLength(0);
    expect(await sql`SELECT * FROM nstack_app.installation_approvals WHERE workspace_id=${workspace} AND app_npub=${npub('broken')}`).toHaveLength(0);
    const schema = 'app_' + digest([workspace, npub('broken')]).slice(0, 40);
    expect(await sql`SELECT nspname FROM pg_namespace WHERE nspname=${schema}`).toHaveLength(0);
    expect(await request('broken', 'installation', approve(manifest('broken')))).toMatchObject({ status: 200, body: { approved: true, replayed: false } });
  });

  test('signed history reads preserve immutable versions, tombstone authority and selected read-profile fields', async () => {
    const first: any = manifest('history');
    delete first.tables.shared;
    first.tables.records.revision_history = true;
    expect(await request('history', 'installation', approve(first))).toMatchObject({ status: 200, body: { approved: true } });
    const row = 'document-versioned';
    expect(await request('history', 'tables/records/rows/' + row, mutation({ title: 'First version' }))).toMatchObject({ status: 200, body: { row: { row_version: '1' } } });
    expect(await request('history', 'tables/records/rows/' + row, mutation({ title: 'Second version' }, '1'), 'owner', 'PATCH')).toMatchObject({ status: 200, body: { row: { row_version: '2' } } });
    const route = 'tables/records/rows/' + row + '/history';
    const page = await request('history', route + '?limit=1', undefined, 'owner', 'GET');
    expect(page).toMatchObject({ status: 200, body: { has_more: true, next_after_version: '1', revisions: [{ row_version: '1', capture_kind: 'mutation', row: { title: 'First version', row_version: '1' } }] } });
    expect((await request('history', route + '?after_version=1&limit=1', undefined, 'owner', 'GET')).body.revisions.map((r: any) => r.row_version)).toEqual(['2']);
    expect((await request('history', route + '?limit=0', undefined, 'owner', 'GET')).status).toBe(400);
    expect((await request('history', route + '?unexpected=1', undefined, 'owner', 'GET')).status).toBe(400);
    for (const denied of ['member', 'outsider']) expect((await request('history', route, undefined, denied, 'GET')).status).toBe(404);

    const next: any = JSON.parse(JSON.stringify(first));
    next.version = 2; next.legacy_read_version = 1;
    next.tables.records.columns.extra = { type: 'text', max_len: 128, nullable: true };
    expect(await request('history', 'installation', approve(next, first))).toMatchObject({ status: 200, body: { manifest_version: 2, approved: true } });
    const v2 = { 'x-nstack-app-data-manifest-version': '2' };
    const update = mutation({ title: 'Third version', extra: 'Version two field' }, '2');
    expect(await request('history', 'tables/records/rows/' + row, update, 'owner', 'PATCH', workspace, update, v2)).toMatchObject({ status: 200, body: { row: { row_version: '3', extra: 'Version two field' } } });
    const remove = { client_mutation_id: randomUUID(), expected_row_version: '3' };
    expect(await request('history', 'tables/records/rows/' + row, remove, 'owner', 'DELETE', workspace, remove, v2)).toMatchObject({ status: 200, body: { row: { row_version: '4' } } });
    expect((await request('history', 'tables/records/rows/' + row, undefined, 'owner', 'GET')).status).toBe(404);
    const legacy = await request('history', route, undefined, 'owner', 'GET');
    expect(legacy.status).toBe(200);
    expect(legacy.body.revisions.map((r: any) => r.row_version)).toEqual(['1', '2', '3', '4']);
    expect(legacy.body.revisions.every((r: any) => !Object.hasOwn(r.row, 'extra'))).toBe(true);
    expect(legacy.body.revisions[0].row.title).toBe('First version');
    expect(legacy.body.revisions[3].row.deleted_at).toBeTruthy();
    const current = await request('history', route, undefined, 'owner', 'GET', workspace, undefined, v2);
    expect(current.body.revisions[2].row.extra).toBe('Version two field');
    for (const denied of ['member', 'outsider']) expect((await request('history', route, undefined, denied, 'GET')).status).toBe(404);

    await sql.unsafe('ALTER TABLE nstack_app.row_revisions DISABLE TRIGGER app_data_revision_history_immutable');
    try { expect(await request('history', route, undefined, 'owner', 'GET')).toMatchObject({ status: 503, body: { code: 'revision_history_unavailable' } }); }
    finally { await sql.unsafe('ALTER TABLE nstack_app.row_revisions ENABLE ALWAYS TRIGGER app_data_revision_history_immutable'); }
    const configuredRuntime = process.env.NSTACK_APP_DATA_RUNTIME_URL;
    await closeAppData(); delete process.env.NSTACK_APP_DATA_RUNTIME_URL;
    try { expect(await request('history', route, undefined, 'owner', 'GET')).toMatchObject({ status: 503, body: { code: 'app_data_not_configured' } }); }
    finally { process.env.NSTACK_APP_DATA_RUNTIME_URL = configuredRuntime; await closeAppData(); }
  });

  test('app-declared durable signatures bind author, body, workspace, app and record across every row write', async () => {
    const m:any=manifest('signed');
    m.tables.records.columns.proof={type:'text',max_len:8192};m.tables.records.revision_history=true;
    m.tables.records.signed_envelopes=[{event_column:'proof',kind:33358,content_column:'title',tags:{
      workspace:{context:'workspace_id'},application:{context:'app_npub'},record:{context:'record_id'},protocol:{literal:'approved_item'},
    }}];
    expect((await request('signed','installation',approve(m))).status).toBe(200);
    const event=(title:string,who='owner',tags=[['workspace',workspace],['application',npub('signed')],['record','proof'],['protocol','approved_item']])=>
      JSON.stringify(finalizeEvent({kind:33358,created_at:Math.floor(Date.now()/1000),content:title,tags},key(who)));
    const valid=event('Approved');
    expect((await request('signed','tables/records/rows/proof',mutation({title:'Approved',proof:event('Approved','member')}))).status).toBe(422);
    expect((await request('signed','tables/records/rows/proof',mutation({title:'Approved',proof:valid})))).toMatchObject({status:200,body:{row:{row_version:'1'}}});
    expect((await request('signed','tables/records/rows/proof',mutation({title:'Altered'},'1'),'owner','PATCH')).status).toBe(422);
    expect((await request('signed','tables/records/rows/other',mutation({title:'Approved',proof:valid}))).status).toBe(422);
    const duplicate=event('Approved','owner',[['workspace',workspace],['workspace',workspace],['application',npub('signed')],['record','proof'],['protocol','approved_item']]);
    expect((await request('signed','tables/records/rows/proof',mutation({proof:duplicate},'1'),'owner','PATCH')).status).toBe(422);
    const elsewhere=structuredClone(m);expect((await request('signed_other','installation',approve(elsewhere))).status).toBe(200);
    expect((await request('signed_other','tables/records/rows/proof',mutation({title:'Approved',proof:valid}))).status).toBe(422);
    const update=event('Approved again');
    expect((await request('signed','tables/records/rows/proof',mutation({title:'Approved again',proof:update},'1'),'owner','PATCH')).body.row.row_version).toBe('2');
    const narrowed=structuredClone(m);narrowed.version=2;delete narrowed.tables.records.signed_envelopes;
    expect((await request('signed','installation',approve(narrowed,m))).status).toBe(409);
    const read=await request('signed','manifest',undefined,'member','GET');
    expect(read).toMatchObject({status:200,body:{manifest_version:1,manifest_sha256:digest(m),manifest:m}});
    expect((await request('signed','manifest',undefined,'outsider','GET')).status).toBe(404);
  });

  test('different app and workspace namespaces stay isolated and SQL is refused', async () => {
    expect(await request('notes', 'installation', approve(manifest('notes')))).toMatchObject({ status: 200, body: { approved: true } });
    expect((await request('notes', 'tables/records/rows/item', undefined, 'owner', 'GET')).status).toBe(404);
    expect((await request('inventory', 'tables/records/rows/item', undefined, 'owner', 'GET', otherWorkspace)).status).toBe(404);
    const malicious = { ...manifest('notes', 2), sql: 'DROP TABLE flightdeck_pg_workspaces' };
    expect((await request('notes', 'installation', { ...approve(manifest('notes', 2), manifest('notes')), manifest: malicious, manifest_sha256: digest(malicious) })).status).toBe(400);
    for (const table of ['flightdeck_pg_scopes','flightdeck_pg_channels','flightdeck_pg_tasks','flightdeck_pg_messages','flightdeck_pg_docs','flightdeck_pg_files']) {
      const [row] = await sql`SELECT to_regclass(${table})::text AS present`; expect(row.present).toBeNull();
    }
    await ensureRuntimeSchema(sql);
    await closeAppData();
    expect(await request('inventory', 'tables/records/rows/item', undefined, 'owner', 'GET')).toMatchObject({ status: 200, body: { row: { id: 'item', title: 'Updated row', extra: 'App field', row_version: '2' } } });
    expect(await request('inventory', 'installation', undefined, 'owner', 'GET')).toMatchObject({ status: 200, body: { installed: true, manifest_version: 2 } });
  });
});
