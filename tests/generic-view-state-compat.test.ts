import { beforeAll, afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { splitSqlStatements } from '../src/schema/sql-statements';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { createApp } from '../src/server';
import { setDb } from '../src/db';
import { closeAppData } from '../src/app-data/connections';
import { approve, mutate, read, registration, stage } from '../src/app-data/service';
import { importRows } from '../src/app-data/import';
import { digest } from '../src/app-data/manifest';
import { resolveOrCreateFlightDeckPgActor } from '../src/services/flightdeck-pg-authorization';
import { activateGenericFamily, GenericFamilyActivationError, viewStateRowId } from '../src/services/generic-family-compat';
import { createFlightDeckPgFile, replaceFlightDeckPgFileContent, advanceFlightDeckPgResourceActivity, moveFlightDeckPgDoc, moveFlightDeckPgTask, resolveFlightDeckPgResourceActivity } from '../src/services/flightdeck-pg-api';
import { readFlightDeckRecordPage } from '../src/services/flightdeck-record-delta';
import { encodeFlightDeckPgEventCursor } from '../src/services/flightdeck-pg-api';
import { publishGenericViewStateWrites } from '../src/services/generic-view-state-events';
import { getCounts, sweepRecipient } from '../src/services/notification-inbox';
import { markGenericViewed, readGenericViewedVersion, resolveGenericFamilyAuthority, relocateGenericViewStates } from '../src/services/generic-family-compat';
import { processIntakeBatch } from '../src/services/notification-projector';

/**
 * Compatibility gate for the one approved generic family, resource_view_state. Needs an explicit disposable database:
 * APP_DATA_FIXTURE_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/app_data_fixture_<name>
 */
const url = process.env.APP_DATA_FIXTURE_DATABASE_URL;
if (url && (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname) || !new URL(url).pathname.startsWith('/app_data_fixture'))) throw new Error('Only explicit task-owned local app_data_fixture database allowed');

describe.skipIf(!url)('resource_view_state compatibility gate (typed API over App Data authority)', () => {
  const release = JSON.parse(readFileSync(new URL('./fixtures/ambulando-app-data.release.v5.2.json', import.meta.url), 'utf8'));
  const sql = postgres(url ?? 'postgres://localhost:1/app_data_fixture', { max: 8, onnotice: () => {} });
  const sk = (label: string) => new Uint8Array(createHash('sha256').update('view-state-compat:' + label).digest());
  const npub = (label: string) => nip19.npubEncode(getPublicKey(sk(label)));
  const app = createApp();
  const ACTORS = ['owner', 'alice', 'bob', 'carol', 'outsider'] as const;
  const actors: Record<string, any> = {};
  type Ws = { id: string; scope: string; channel: string; other: string };
  let win: Ws, home: Ws, trap: Ws;
  let ownerSql: ReturnType<typeof postgres>, runtimeSql: ReturnType<typeof postgres>;
  let seeded: any, history: any;
  const appNpub = npub('ambulando-app');
  const ctx = (ws: Ws, who: string) => ({ workspace: ws.id, app: appNpub, actor: npub(who) });
  const base = (ws: Ws) => `/api/v4/flightdeck-pg/workspaces/${ws.id}`;

  async function http(path: string, method = 'GET', body?: unknown, who = 'owner', readVersion?:number) {
    const raw = body === undefined ? '' : JSON.stringify(body), tags = [['u', `http://localhost${path}`], ['method', method]];
    if (body !== undefined) tags.push(['payload', createHash('sha256').update(raw).digest('hex')]);
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags }, sk(who));
    const response = await app.request(path, { method, headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`, 'content-type': 'application/json', ...(readVersion===undefined?{}:{'x-nstack-app-data-manifest-version':String(readVersion)}) }, ...(body === undefined ? {} : { body: raw }) });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as any };
  }
  async function createDoc(ws: Ws, who: string) {
    const [storage] = await sql`INSERT INTO v4_storage_objects(owner_npub,created_by_npub,file_name,content_type,storage_path) VALUES(${npub('owner')},${npub('owner')},'doc','text/plain',${randomUUID()}) RETURNING id`;
    const [d] = await sql`INSERT INTO flightdeck_pg_docs(workspace_id,scope_id,channel_id,storage_object_id,title,activity_version,created_by_actor_id,updated_by_actor_id)
      VALUES(${ws.id},${ws.scope},${ws.channel},${storage!.id},'Doc',1,${actors[who].id},${actors[who].id}) RETURNING id`;
    return d!.id as string;
  }
  const list = async (ws: Ws, who: string, query = '') => (await http(`${base(ws)}/resource-view-states${query}`, 'GET', undefined, who));
  const mark = (ws: Ws, who: string, type: string, id: string, version: number) =>
    http(`${base(ws)}/resource-view-states/${type}/${id}`, 'PUT', { viewed_activity_version: version }, who);
  /** An unassigned task has no attention activity yet; the author's first comment is its first activity (version 1). */
  const createTask = async (ws: Ws, who: string, title = 'Task') => {
    const task = (await http(`${base(ws)}/channels/${ws.channel}/tasks`, 'POST', { title }, who)).body.task;
    expect((await http(`${base(ws)}/tasks/${task.id}/comments`, 'POST', { body: 'First' }, who)).status).toBeLessThan(300);
    return { ...task, activity_version: 1 };
  };
  const comment = (ws: Ws, who: string, taskId: string) => http(`${base(ws)}/tasks/${taskId}/comments`, 'POST', { body: 'More' }, who);
  const stateFor = async (ws: Ws, who: string, id: string) => (await list(ws, who)).body.states.find((s: any) => s.resource_id === id);
  const genericTable = async (ws: Ws) => {
    const [b] = await sql`SELECT schema_name,physical_table FROM nstack_app.bindings WHERE workspace_id=${ws.id} AND app_npub=${appNpub} AND logical_table='resource_view_states'`;
    return `${b!.schema_name}.${b!.physical_table}`;
  };
  const genericRows = async (ws: Ws, actorLabel?: string) => {
    const table = await genericTable(ws);
    return sql.unsafe(`SELECT * FROM ${table} WHERE workspace_id=$1${actorLabel ? ' AND created_by_actor_id=$2' : ''} ORDER BY resource_id,created_by_actor_id`, actorLabel ? [ws.id, actors[actorLabel].id] : [ws.id]) as unknown as any[];
  };
  const typedRows = (ws: Ws) => sql`SELECT * FROM flightdeck_pg_resource_view_states WHERE workspace_id=${ws.id} ORDER BY resource_id,viewer_actor_id`;

  const item = async (ws: Ws, who: string, resourceId: string, version: number) => {
    const [i] = await sql`INSERT INTO flightdeck_pg_notification_items(workspace_id,recipient_actor_id,source_app_id,category,reasons,first_event_id,last_event_id,subject,presentation,resource_type,resource_id,subject_activity_version,occurred_at,change_seq)
      VALUES(${ws.id},${actors[who].id},'flightdeck.core','mention',ARRAY['mention'],${randomUUID()},${randomUUID()},${sql.json({ kind: 'task' })},${sql.json({ title: 'x' })},'task',${resourceId},${version},now(),${Math.floor(Math.random() * 1e9)}) RETURNING id`;
    return i!.id as string;
  };
  const readAt = async (id: string) => (await sql`SELECT read_at,read_reason FROM flightdeck_pg_notification_items WHERE id=${id}`)[0]!;


  async function makeWorkspace(name: string, members: string[]): Promise<Ws> {
    const [w] = await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id)
      VALUES(${npub('tower')},${npub('service-' + name)},${npub('owner')},${npub('routing')},${name},${actors.owner.id}) RETURNING id`;
    for (const who of ['owner', ...members]) await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${w!.id},${actors[who].id},'member',${actors.owner.id})`;
    const [scope] = await sql`INSERT INTO flightdeck_pg_scopes(workspace_id,name,kind,created_by_actor_id) VALUES(${w!.id},${name},'project',${actors.owner.id}) RETURNING id`;
    const channels: string[] = [];
    for (const n of ['General', 'Other']) {
      const [c] = await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id) VALUES(${w!.id},${scope!.id},${n},'channel',${actors.owner.id}) RETURNING id`;
      channels.push(c!.id);
    }
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id) VALUES(${w!.id},'actor',${actors.owner.id},'workspace','workspace.manage',${actors.owner.id})`;
    for (const who of ['owner', ...members]) for (const channel of channels) for (const permission of ['channel.read', 'channel.write', 'task.read', 'task.create', 'task.update', 'task.comment', 'doc.read', 'doc.write'])
      await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id) VALUES(${w!.id},'actor',${actors[who].id},'channel',${channel},${permission},${actors.owner.id})`;
    await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${npub('owner')},${appNpub},'ambulando',${npub('owner')}) ON CONFLICT DO NOTHING`;
    return { id: w!.id, scope: scope!.id, channel: channels[0]!, other: channels[1]! };
  }
  /** Registration, staging and approval of the app-owned release manifest, exactly as an operator would. */
  async function installManifest(ws: Ws) {
    expect((await registration(ctx(ws, 'owner'))).registration.workspace_id).toBe(ws.id);
    expect(await stage(ctx(ws, 'owner'), { expected_manifest_version: 0, manifest: release.manifest })).toMatchObject({ approved: false, checksum: release.checksum });
    expect(await approve(ctx(ws, 'owner'), { manifest_version: 1 })).toMatchObject({ approved: true });
  }
  async function importTyped(ws: Ws) {
    const typed = await typedRows(ws);
    const images = typed.map((r: any) => ({
      id: viewStateRowId(r.resource_type, r.resource_id), resource_type: r.resource_type, resource_id: r.resource_id, scope_id: r.scope_id, channel_id: r.channel_id,
      viewed_activity_version: String(r.viewed_activity_version), row_version: String(r.row_version),
      created_at: r.created_at.toISOString(), created_by_actor_id: r.viewer_actor_id, updated_at: r.updated_at.toISOString(), updated_by_actor_id: r.viewer_actor_id,
    }));
    if (!images.length) return 0;
    await ownerSql.begin((tx: any) => importRows(tx, { workspace_id: ws.id, app_npub: appNpub, logical_table: 'resource_view_states', migration_id: randomUUID() }, images));
    return images.length;
  }
  const activate = (ws: Ws, extra: Record<string, unknown> = {}) => activateGenericFamily(sql as never, { workspaceId: ws.id, appNpub, expectedManifestChecksum: release.checksum, activatedBy: 'operator@test', expectedImportedRows: 2, ...extra });
  const failure = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { return e as any; } throw new Error('expected failure'); };

  beforeAll(async () => {
    setDb(sql as never);
    for (const stmt of splitSqlStatements(readFileSync(new URL('../src/schema/001_init.sql', import.meta.url), 'utf8'))) await sql.unsafe(stmt);
    await sql.unsafe(readFileSync(new URL('../src/schema/app-db-native-v1.sql', import.meta.url), 'utf8'));
    await ensureRuntimeSchema(sql as never);
    const installed = Bun.spawnSync(['bun', 'scripts/app-data-install.ts'], { env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: url }, stdout: 'pipe', stderr: 'pipe' });
    expect(installed.exitCode, installed.stderr.toString()).toBe(0);
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD 'vs_compat_owner'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD 'vs_compat_runtime'`);
    const runtimeUrl = new URL(url!); runtimeUrl.username = 'nstack_app_runtime'; runtimeUrl.password = 'vs_compat_runtime';
    const ownerUrl = new URL(url!); ownerUrl.username = 'nstack_app_owner'; ownerUrl.password = 'vs_compat_owner';
    process.env.NSTACK_APP_DATA_RUNTIME_URL = runtimeUrl.toString(); process.env.NSTACK_APP_DATA_PROVISIONER_URL = ownerUrl.toString();
    ownerSql = postgres(ownerUrl.toString(), { max: 2, onnotice: () => {} });
    runtimeSql = postgres(runtimeUrl.toString(), { max: 2, onnotice: () => {} });
    for (const who of ACTORS) actors[who] = await resolveOrCreateFlightDeckPgActor(npub(who), 'human', { sql: sql as never });
    win = await makeWorkspace('Winns', ['alice', 'bob']);
    home = await makeWorkspace('Home', ['alice', 'bob']);
    trap = await makeWorkspace('Trap', ['alice', 'bob']);
  }, 120000);
  afterAll(async () => { await ownerSql?.end(); await runtimeSql?.end(); await closeAppData(); await sql.end(); });

  test('the pinned release manifest declares only resource_view_states and its checksum is the engine digest', () => {
    expect(release.families.map((f: any) => f.family)).toEqual(['resource_view_state']);
    expect(Object.keys(release.manifest.tables)).toEqual(['resource_view_states']);
    expect(digest(release.manifest)).toBe(release.checksum);
    expect(release.checksum).toBe('2aa33c758776e0cbf3c77a102ea17495b07646085f37901ce30e0a67aec9fe91');
  });

  test('a generic table that merely exists is never authority: the same approved manifest in another workspace leaves the typed path untouched', async () => {
    await installManifest(trap);
    expect((await list(trap, 'alice')).body.baseline_created).toBe(true);
    const task = await createTask(trap, 'bob');
    expect((await mark(trap, 'alice', 'task', task.id, 1)).body).toMatchObject({ changed: true });
    expect(await typedRows(trap)).toHaveLength(2); // bob's own create + alice's mark, typed
    expect(await genericRows(trap)).toHaveLength(0);
    expect(await sql`SELECT 1 FROM flightdeck_pg_family_authority WHERE workspace_id=${trap.id}`).toHaveLength(0);
  });

  describe('selected workspace (Winns): typed history, import, activation', () => {
    test('before activation the typed path is unchanged and writes typed rows', async () => {
      expect((await list(win, 'alice')).body.baseline_created).toBe(true);
      seeded = await createTask(win, 'bob', 'Before activation');
      expect(seeded.activity_version).toBe(1);
      const typed = await typedRows(win);
      expect(typed.map((r: any) => [r.viewer_actor_id, Number(r.viewed_activity_version)])).toEqual([[actors.bob.id, 1]]);
      expect((await mark(win, 'alice', 'task', seeded.id, 1)).body).toMatchObject({ changed: true, state: { viewed_activity_version: 1, row_version: 1 } });
      history = await typedRows(win);
      expect(history).toHaveLength(2);
    });

    test('activation is operator-only, ordered and verified: no manifest, no import, no privilege, no pass', async () => {
      expect((await failure(() => activate(win)))).toBeInstanceOf(Error);
      await installManifest(win);
      const notImported = await failure(() => activate(win));
      expect(notImported).toBeInstanceOf(GenericFamilyActivationError);
      expect(notImported.code).toBe('typed_rows_not_imported');
      expect(await sql`SELECT 1 FROM flightdeck_pg_family_authority WHERE workspace_id=${win.id}`).toHaveLength(0);
      expect((await failure(() => activate(win, { expectedManifestChecksum: 'f'.repeat(64) }))).code).toBe('manifest_checksum_not_approved');
      expect(await importTyped(win)).toBe(2);
      // Parity is against the import ledger and the operator's stated expectation, never against "typed looks fine".
      expect((await failure(() => activate(win, { expectedImportedRows: 3 }))).code).toBe('import_ledger_mismatch');
      expect((await failure(() => activate(win, { expectedImportedRows: 0 }))).code).toBe('import_ledger_mismatch');
      expect((await failure(() => activate(win, { expectedImportedRows: undefined }))).code).toBe('expected_imported_rows_required');
      // A dry run reports and rolls back: nothing is recorded, the fence is not armed.
      expect(await activate(win, { dryRun: true })).toMatchObject({ dry_run: true, typed_rows_covered: 2, typed_sync_rows_retired: 2 });
      expect(await sql`SELECT 1 FROM flightdeck_pg_family_authority WHERE workspace_id=${win.id}`).toHaveLength(0);
      expect(await sql`SELECT 1 FROM flightdeck_pg_record_current WHERE workspace_id=${win.id} AND family='resource_view_state'`).toHaveLength(2);
      // Typed rows are still the only authority until the record exists.
      expect((await mark(win, 'alice', 'task', seeded.id, 1)).body.changed).toBe(false);
      const typedSync = () => sql`SELECT 1 FROM flightdeck_pg_record_current WHERE workspace_id=${win.id} AND family='resource_view_state'`;
      expect(await typedSync()).toHaveLength(2);
      const report = await activate(win);
      expect(report).toMatchObject({ already_active: false, generic_rows: 2, typed_rows: 2, typed_rows_covered: 2, typed_sync_rows_retired: 2, import_ledger_rows: 2, typed_rows_retired: 0, manifest_checksum: release.checksum });
      expect(await typedSync()).toHaveLength(0);
      expect((await activate(win)).already_active).toBe(true);
      expect((await failure(() => activate(win, { appNpub: npub('other-app') }))).code).toBeDefined();
    });

    test('imported provenance is exact and typed rows are retained, inert and fenced', async () => {
      const generic = await genericRows(win);
      expect(generic).toHaveLength(2);
      for (const typed of history) {
        const row = generic.find((g: any) => g.created_by_actor_id === typed.viewer_actor_id);
        expect(row.id).toBe(viewStateRowId('task', seeded.id));
        expect(row.created_at.toISOString()).toBe(typed.created_at.toISOString());
        expect(String(row.row_version)).toBe(String(typed.row_version));
        expect(String(row.viewed_activity_version)).toBe(String(typed.viewed_activity_version));
      }
      expect(await typedRows(win)).toHaveLength(2);
      const row = (await typedRows(win))[0]!;
      for (const statement of [
        () => sql`UPDATE flightdeck_pg_resource_view_states SET viewed_activity_version=viewed_activity_version+1 WHERE workspace_id=${win.id} AND viewer_actor_id=${row.viewer_actor_id} AND resource_id=${row.resource_id}`,
        () => sql`UPDATE flightdeck_pg_resource_view_states SET channel_id=${win.other} WHERE workspace_id=${win.id} AND viewer_actor_id=${row.viewer_actor_id} AND resource_id=${row.resource_id}`,
        () => sql`INSERT INTO flightdeck_pg_resource_view_states(workspace_id,viewer_actor_id,resource_type,resource_id,scope_id,channel_id,viewed_activity_version) VALUES(${win.id},${actors.carol.id},'task',${seeded.id},${win.scope},${win.channel},0)`,
      ]) expect((await failure(statement)).message).toContain('generic_authoritative_family');
      // Derived-only refreshes by the attention triggers stay legal, so ordinary activity never trips the fence.
      await sql`UPDATE flightdeck_pg_resource_view_states SET activity_version=activity_version WHERE workspace_id=${win.id}`;
      expect(await typedRows(win)).toEqual([...history].map((h: any) => expect.objectContaining({ viewer_actor_id: h.viewer_actor_id, viewed_activity_version: h.viewed_activity_version, row_version: h.row_version })));
    });
  });

  describe('ordinary flow on the migrated workspace', () => {
    let task: any;
    test('creating a task writes the author watermark to the single generic store, atomically and without typed rows', async () => {
      const typedBefore = (await typedRows(win)).length;
      task = await createTask(win, 'bob', 'After activation');
      expect(task.activity_version).toBe(1);
      const bob = (await genericRows(win, 'bob')).find((r: any) => r.resource_id === task.id);
      expect(bob).toMatchObject({ resource_type: 'task', scope_id: win.scope, channel_id: win.channel, deleted_at: null });
      expect(String(bob.viewed_activity_version)).toBe('1');
      expect(String(bob.row_version)).toBe('1');
      expect(bob.id).toBe(viewStateRowId('task', task.id));
      expect((await typedRows(win)).length).toBe(typedBefore);
      const author = await stateFor(win, 'bob', task.id);
      expect(author).toMatchObject({ activity_version: 1, viewed_activity_version: 1, unread: false, row_version: 1 });
    });

    test('typed GET keeps its payload shape and counters, and overlays the generic watermark', async () => {
      const page = (await list(win, 'alice')).body;
      expect(page.baseline_created).toBe(false);
      const unread = page.states.find((s: any) => s.resource_id === task.id);
      expect(unread).toMatchObject({ resource_type: 'task', activity_version: 1, viewed_activity_version: 0, unread: true, row_version: 0, attention_policy_version: 1, attention_unread: false });
      for (const key of ['workspace_id', 'viewer_actor_id', 'scope_id', 'channel_id', 'attention_activity_version', 'mention_activity_version', 'channel_mentions_only', 'created_at', 'updated_at']) expect(unread).toHaveProperty(key);
      // The same shape as the typed-only Home workspace.
      const homeTask = await createTask(home, 'bob');
      const homeState = await stateFor(home, 'alice', homeTask.id);
      expect(Object.keys(homeState).sort()).toEqual(Object.keys(unread).sort());
    });

    test('typed PUT is monotonic and idempotent against the generic row, with the contract errors preserved', async () => {
      expect((await mark(win, 'alice', 'task', task.id, 5)).status).toBe(409);
      const first = await mark(win, 'alice', 'task', task.id, 1);
      expect(first.body).toMatchObject({ changed: true, state: { viewed_activity_version: 1, row_version: 1, unread: false }, outbox: { id: expect.any(String) } });
      const again = await mark(win, 'alice', 'task', task.id, 1);
      expect(again.body).toMatchObject({ changed: false, outbox: null, state: { row_version: 1 } });
      expect((await comment(win, 'bob', task.id)).status).toBeLessThan(300);
      expect((await mark(win, 'alice', 'task', task.id, 1)).body.changed).toBe(false);
      expect((await stateFor(win, 'alice', task.id))).toMatchObject({ activity_version: 2, viewed_activity_version: 1, unread: true });
      const rows = (await genericRows(win, 'alice')).filter((r: any) => r.resource_id === task.id);
      expect(rows).toHaveLength(1);
      expect(String(rows[0].viewed_activity_version)).toBe('1');
    });

    test('a generic (native) write is visible to the typed read and counters, and typed PUT then treats it as already viewed', async () => {
      const key = viewStateRowId('task', task.id);
      const current = (await read(ctx(win, 'alice'), 'resource_view_states', key)).row;
      expect(current.viewed_activity_version).toBe('1');
      const written: any = await mutate(ctx(win, 'alice'), 'resource_view_states', key, { client_mutation_id: 'native-' + randomUUID(), expected_row_version: current.row_version, data: { viewed_activity_version: '2' } }, 'update');
      expect(written.status).toBe('committed');
      expect(await stateFor(win, 'alice', task.id)).toMatchObject({ activity_version: 2, viewed_activity_version: 2, unread: false, attention_unread: false, row_version: 2 });
      expect((await mark(win, 'alice', 'task', task.id, 2)).body.changed).toBe(false);
      // The engine still refuses to move the watermark backwards.
      const backwards = await failure(() => mutate(ctx(win, 'alice'), 'resource_view_states', key, { client_mutation_id: 'native-' + randomUUID(), expected_row_version: '2', data: { viewed_activity_version: '1' } }, 'update'));
      expect(backwards.message).toContain('monotonic_violation');
      expect((await genericRows(win, 'alice')).filter((r: any) => r.resource_id === task.id)).toHaveLength(1);
    });

    test('a typed write after a native write advances the same row (one row per natural key, CAS preserved)', async () => {
      expect((await comment(win, 'bob', task.id)).status).toBeLessThan(300);
      const result = await mark(win, 'alice', 'task', task.id, 3);
      expect(result.body).toMatchObject({ changed: true, state: { viewed_activity_version: 3, row_version: 3 } });
      const rows = (await genericRows(win, 'alice')).filter((r: any) => r.resource_id === task.id);
      expect(rows).toHaveLength(1);
      expect(String(rows[0].row_version)).toBe('3');
      const stale = await mutate(ctx(win, 'alice'), 'resource_view_states', viewStateRowId('task', task.id), { client_mutation_id: 'native-' + randomUUID(), expected_row_version: '2', data: { viewed_activity_version: '3' } }, 'update');
      expect(stale).toMatchObject({ conflict: true, row_version: '3' });
    });

    test('concurrent typed marks and a native insert of the same natural key converge on one row at the maximum', async () => {
      const t = await createTask(win, 'bob', 'Concurrency');
      for (let i = 0; i < 4; i++) await comment(win, 'bob', t.id);
      const results = await Promise.all([1, 3, 5, 2, 5, 4].map((v) => mark(win, 'alice', 'task', t.id, v)));
      for (const r of results) expect(r.status).toBe(200);
      const rows = (await genericRows(win, 'alice')).filter((r: any) => r.resource_id === t.id);
      expect(rows).toHaveLength(1);
      expect(String(rows[0].viewed_activity_version)).toBe('5');
      expect(results.filter((r) => r.body.changed).length).toBeLessThanOrEqual(5);
      const native: any = await mutate(ctx(win, 'carol' as never), 'resource_view_states', randomUUID(), { client_mutation_id: 'x', expected_row_version: '0', data: {} }, 'insert').catch((e) => e);
      expect(native).toBeInstanceOf(Error); // carol is not a member of Winns
    });

    test('a failed typed transaction takes the generic watermark and the activity bump with it', async () => {
      const t = await createTask(win, 'bob', 'Rollback');
      const before = await genericRows(win, 'alice');
      await failure(() => sql.begin(async (tx) => {
        await advanceFlightDeckPgResourceActivity({ workspaceId: win.id, actorId: actors.alice.id, resourceType: 'task', resourceId: t.id }, tx as never);
        throw new Error('route failed after activity');
      }));
      expect(await genericRows(win, 'alice')).toEqual(before);
      expect(Number((await resolveFlightDeckPgResourceActivity(win.id, 'task', t.id, sql as never))!.activity_version)).toBe(1);
    });

    test('a new member is baselined into the generic store, once, without overwriting native rows', async () => {
      await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${win.id},${actors.carol.id},'member',${actors.owner.id})`;
      for (const channel of [win.channel, win.other]) for (const permission of ['channel.read', 'task.read'])
        await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id) VALUES(${win.id},'actor',${actors.carol.id},'channel',${channel},${permission},${actors.owner.id})`;
      const first = (await list(win, 'carol')).body;
      expect(first.baseline_created).toBe(true);
      const visibleTasks = first.states.filter((s: any) => s.resource_type === 'task');
      expect(visibleTasks.length).toBeGreaterThanOrEqual(3);
      for (const s of visibleTasks) expect(s).toMatchObject({ unread: false, row_version: 1 });
      expect((await genericRows(win, 'carol')).length).toBe(first.states.length);
      expect((await typedRows(win)).filter((r: any) => r.viewer_actor_id === actors.carol.id)).toHaveLength(0);
      const second = (await list(win, 'carol')).body;
      expect(second.baseline_created).toBe(false);
      expect((await genericRows(win, 'carol')).length).toBe(first.states.length);
    });

    test('moving a task keeps every viewer\'s generic row in step and never touches the typed table', async () => {
      const t = seeded; // still has retained, inert typed rows: the typed move must leave them alone
      expect((await typedRows(win)).filter((r: any) => r.resource_id === t.id)).toHaveLength(2);
      const typedBefore = await typedRows(win);
      const [destination] = await sql`SELECT * FROM flightdeck_pg_channels WHERE id=${win.other}`;
      await moveFlightDeckPgTask({ workspaceId: win.id, taskId: t.id, destinationChannel: destination as never, actorId: actors.owner.id }, sql as never);
      const moved = (await genericRows(win)).filter((r: any) => r.resource_id === t.id);
      expect(moved.map((r: any) => r.created_by_actor_id)).toEqual(expect.arrayContaining([actors.alice.id, actors.bob.id]));
      for (const r of moved) expect(r).toMatchObject({ channel_id: win.other, scope_id: win.scope, updated_by_actor_id: actors.owner.id });
      expect(await typedRows(win)).toEqual(typedBefore);
      expect((await stateFor(win, 'alice', t.id)).channel_id).toBe(win.other);
    });

    test('moving a document follows the same rule in both authorities', async () => {
      for (const [ws, generic] of [[win, true], [home, false]] as const) {
        const id = await createDoc(ws, 'bob');
        expect((await mark(ws, 'alice', 'document', id, 1)).body.changed).toBe(true);
        const typedBefore = await typedRows(ws);
        const [destination] = await sql`SELECT * FROM flightdeck_pg_channels WHERE id=${ws.other}`;
        await moveFlightDeckPgDoc({ workspaceId: ws.id, docId: id, destinationChannel: destination as never, actorId: actors.owner.id }, sql as never);
        expect((await stateFor(ws, 'alice', id)).channel_id).toBe(ws.other);
        if (generic) {
          expect(await typedRows(ws)).toEqual(typedBefore);
          expect((await genericRows(ws, 'alice')).find((r: any) => r.resource_id === id)).toMatchObject({ channel_id: ws.other, resource_type: 'document' });
        } else {
          expect((await typedRows(ws)).find((r: any) => r.resource_id === id && r.viewer_actor_id === actors.alice.id)).toMatchObject({ channel_id: ws.other, row_version: 2 });
        }
      }
    });

    test('moving a task in the typed-only workspace still updates the typed rows exactly as before', async () => {
      const t = await createTask(home, 'bob', 'Home mover');
      await mark(home, 'alice', 'task', t.id, 1);
      const [destination] = await sql`SELECT * FROM flightdeck_pg_channels WHERE id=${home.other}`;
      await moveFlightDeckPgTask({ workspaceId: home.id, taskId: t.id, destinationChannel: destination as never, actorId: actors.owner.id }, sql as never);
      const rows = (await typedRows(home)).filter((r: any) => r.resource_id === t.id);
      expect(rows).toHaveLength(2);
      for (const r of rows) expect(r).toMatchObject({ channel_id: home.other, row_version: 2 });
    });
  });

  describe('internal consumers', () => {
    test('a typed mark on the generic store marks covered inbox items read, as the typed view bridge did; later versions stay unread', async () => {
      const t = await createTask(win, 'bob', 'Notify');
      await comment(win, 'bob', t.id);
      const covered = await item(win, 'alice', t.id, 1), later = await item(win, 'alice', t.id, 2);
      await mark(win, 'alice', 'task', t.id, 1);
      expect((await readAt(covered)).read_reason).toBe('subject_viewed');
      expect((await readAt(later)).read_at).toBeNull();
    });

    test('a native watermark fires no trigger, so the inbox read path reconciles it', async () => {
      const t = await createTask(win, 'bob', 'Notify native');
      await mark(win, 'alice', 'task', t.id, 1);
      await comment(win, 'bob', t.id);
      const pending = await item(win, 'alice', t.id, 2);
      const key = viewStateRowId('task', t.id);
      const current = (await read(ctx(win, 'alice'), 'resource_view_states', key)).row;
      await mutate(ctx(win, 'alice'), 'resource_view_states', key, { client_mutation_id: 'native-' + randomUUID(), expected_row_version: current.row_version, data: { viewed_activity_version: '2' } }, 'update');
      expect((await readAt(pending)).read_at).toBeNull();
      await sweepRecipient(sql as never, { workspaceId: win.id, actorId: actors.alice.id });
      expect((await readAt(pending)).read_reason).toBe('subject_viewed');
    });

    test('the projector reads the generic watermark: an item whose activity the viewer already covered is born read, newer activity is not', async () => {
      const drain = async () => { for (let i = 0; i < 20; i++) if ((await processIntakeBatch({ sql: sql as never, limit: 50 })).claimed === 0) return; };
      await drain();
      const t = await createTask(win, 'bob', 'Projection');
      await drain();
      const mention = [{ type: 'person', actor_id: actors.alice.id, npub: npub('alice') }];
      const said = await http(`${base(win)}/tasks/${t.id}/comments`, 'POST', { body: 'Look @alice', mentions: mention }, 'bob');
      expect(said.status).toBeLessThan(300);
      const covered = (await resolveFlightDeckPgResourceActivity(win.id, 'task', t.id, sql as never))!.activity_version;
      expect((await mark(win, 'alice', 'task', t.id, Number(covered))).body.changed).toBe(true); // before the projector runs
      await drain();
      const items = () => sql`SELECT read_at,read_reason,subject_activity_version FROM flightdeck_pg_notification_items WHERE workspace_id=${win.id} AND recipient_actor_id=${actors.alice.id} AND resource_id=${t.id} AND category='comment_tag' ORDER BY subject_activity_version`;
      expect(await items()).toEqual([expect.objectContaining({ read_reason: 'already_viewed', subject_activity_version: covered })]);
      expect((await http(`${base(win)}/tasks/${t.id}/comments`, 'POST', { body: 'Again @alice', mentions: mention }, 'bob')).status).toBeLessThan(300);
      await drain();
      const after = await items();
      expect(after.some((i: any) => i.read_at === null)).toBe(true);
    });

    test('the typed record projection stays silent for the family while the generic stream carries the rows', async () => {
      // Restoring a parent re-emits its dependents' typed rows; with App Data authority that stays silent.
      await sql`UPDATE flightdeck_pg_tasks SET deleted_at=now() WHERE id=${seeded.id}`;
      await sql`UPDATE flightdeck_pg_tasks SET deleted_at=NULL WHERE id=${seeded.id}`;
      const typedFamily = await sql`SELECT 1 FROM flightdeck_pg_record_current WHERE workspace_id=${win.id} AND family='resource_view_state'`;
      expect(typedFamily).toHaveLength(0);
      const homeFamily = await sql`SELECT 1 FROM flightdeck_pg_record_current WHERE workspace_id=${home.id} AND family='resource_view_state'`;
      expect(homeFamily.length).toBeGreaterThan(0);
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let i = 0; i < 20; i++) {
        const page: any = await readFlightDeckRecordPage({ workspaceId: win.id, actorId: actors.alice.id, cursor }, sql as never);
        for (const c of page.changes) seen.add(c.family);
        if (!page.has_more) break;
        cursor = page.next_cursor;
      }
      expect(seen.has('task')).toBe(true);
      expect(seen.has('resource_view_state')).toBe(false);
      const [generic] = await sql`SELECT count(*)::int AS n FROM flightdeck_pg_record_current WHERE workspace_id=${win.id} AND app_npub=${appNpub} AND logical_table='resource_view_states'`;
      expect(generic!.n).toBeGreaterThan(0);
    });
  });

  describe('activation parity and staged typed rows', () => {
    test('an empty typed table is not proof: a copy that excluded the family still needs the ledger to match the stated count', async () => {
      const fresh = await makeWorkspace('Fresh', ['alice']);
      await installManifest(fresh);
      expect(await typedRows(fresh)).toHaveLength(0);
      expect((await failure(() => activate(fresh, { expectedImportedRows: 7 }))).code).toBe('import_ledger_mismatch');
      expect(await sql`SELECT 1 FROM flightdeck_pg_family_authority WHERE workspace_id=${fresh.id}`).toHaveLength(0);
      // An import the operator did not account for is equally refused.
      const unrelated = { id: randomUUID(), resource_type: 'task', resource_id: randomUUID(), scope_id: fresh.scope, channel_id: fresh.channel, viewed_activity_version: '1', row_version: '1',
        created_at: '2025-01-01T00:00:00.000Z', created_by_actor_id: actors.alice.id, updated_at: '2025-01-01T00:00:00.000Z', updated_by_actor_id: actors.alice.id };
      await ownerSql.begin((tx: any) => importRows(tx, { workspace_id: fresh.id, app_npub: appNpub, logical_table: 'resource_view_states', migration_id: randomUUID() }, [unrelated]));
      expect((await failure(() => activate(fresh, { expectedImportedRows: 0 }))).code).toBe('import_ledger_mismatch');
      expect(await activate(fresh, { expectedImportedRows: 1 })).toMatchObject({ import_ledger_rows: 1, typed_rows: 0, generic_rows: 1 });
    });

    test('staged typed rows can be retired atomically with activation after parity is proven', async () => {
      const staged = await makeWorkspace('Staged', ['alice', 'bob']);
      await installManifest(staged);
      expect((await list(staged, 'alice')).body.baseline_created).toBe(true);
      const t = await createTask(staged, 'bob', 'Staged');
      await mark(staged, 'alice', 'task', t.id, 1);
      expect(await typedRows(staged)).toHaveLength(2);
      const refused = await failure(() => activate(staged, { retireTypedRows: true }));
      expect(refused.code).toBe('typed_rows_not_imported');
      expect(await typedRows(staged)).toHaveLength(2); // parity failure retired nothing
      expect(await importTyped(staged)).toBe(2);
      expect(await activate(staged, { retireTypedRows: true })).toMatchObject({ typed_rows: 2, typed_rows_retired: 2, generic_rows: 2 });
      expect(await typedRows(staged)).toHaveLength(0);
      expect(await sql`SELECT 1 FROM flightdeck_pg_record_current WHERE workspace_id=${staged.id} AND family='resource_view_state'`).toHaveLength(0);
      expect(await stateFor(staged, 'alice', t.id)).toMatchObject({ viewed_activity_version: 1, unread: false });
      expect((await comment(staged, 'bob', t.id)).status).toBeLessThan(300);
      expect(await stateFor(staged, 'alice', t.id)).toMatchObject({ activity_version: 2, unread: true });
    });
  });

  describe('startup, least privilege and chat flow on the migrated workspace', () => {
    test('re-running the whole schema bootstrap cannot undo authority, fence, typed silence or any row', async () => {
      const snapshot = async () => ({
        authority: await sql`SELECT * FROM flightdeck_pg_family_authority WHERE workspace_id=${win.id}`,
        typed: await typedRows(win), generic: await genericRows(win),
        typedSync: await sql`SELECT 1 FROM flightdeck_pg_record_current WHERE workspace_id=${win.id} AND family='resource_view_state'`,
      });
      const before = await snapshot();
      expect(before.authority).toHaveLength(1);
      for (const stmt of splitSqlStatements(readFileSync(new URL('../src/schema/001_init.sql', import.meta.url), 'utf8'))) await sql.unsafe(stmt);
      await ensureRuntimeSchema(sql as never);
      await ensureRuntimeSchema(sql as never);
      const after = await snapshot();
      expect(after.authority).toEqual(before.authority);
      expect(after.typed).toEqual(before.typed);
      expect(after.generic).toEqual(before.generic);
      expect(after.typedSync).toHaveLength(0);
      const row = after.typed[0]!;
      expect((await failure(() => sql`UPDATE flightdeck_pg_resource_view_states SET viewed_activity_version=viewed_activity_version+1 WHERE workspace_id=${win.id} AND viewer_actor_id=${row.viewer_actor_id} AND resource_id=${row.resource_id}`)).message).toContain('generic_authoritative_family');
      expect(await sql`SELECT tgname FROM pg_trigger WHERE tgname='fd_resource_view_state_fence' AND tgenabled='O'`).toHaveLength(1);
      expect((await list(win, 'alice')).status).toBe(200);
    });

    test('the adapter needs no superuser or BYPASSRLS: exact SELECT/EXECUTE grants on the compiled table and write_row suffice and nothing wider is implied', async () => {
      const table = await genericTable(win), [schema] = table.split('.');
      await sql.unsafe(`DROP ROLE IF EXISTS view_state_legacy`);
      await sql.unsafe(`CREATE ROLE view_state_legacy NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      await sql.unsafe(`GRANT SELECT ON flightdeck_pg_family_authority TO view_state_legacy;
        GRANT USAGE ON SCHEMA nstack_app, ${schema} TO view_state_legacy;
        GRANT SELECT ON nstack_app.bindings, nstack_app.manifests TO view_state_legacy;
        GRANT SELECT ON ${table} TO view_state_legacy;
        GRANT EXECUTE ON FUNCTION nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean) TO view_state_legacy`);
      const t = await createTask(win, 'bob', 'Least privilege');
      await comment(win, 'bob', t.id);
      const resource = { resource_type: 'task' as const, resource_id: t.id, scope_id: win.scope, channel_id: win.channel };
      const asRole = (fn: (tx: any) => Promise<any>) => sql.begin(async (tx) => { await tx.unsafe('SET LOCAL ROLE view_state_legacy'); return fn(tx); });
      const marked = await asRole(async (tx) => {
        const authority = (await resolveGenericFamilyAuthority(tx, win.id))!;
        const first = await markGenericViewed(tx, authority, { actorId: actors.alice.id, resource, viewedActivityVersion: 1 });
        const again = await markGenericViewed(tx, authority, { actorId: actors.alice.id, resource, viewedActivityVersion: 1 });
        const higher = await markGenericViewed(tx, authority, { actorId: actors.alice.id, resource, viewedActivityVersion: 2 });
        expect(await readGenericViewedVersion(tx, authority, actors.alice.id, 'task', t.id)).toBe(2);
        return { first, again, higher };
      });
      expect(marked.first.changed).toBe(true);
      expect(marked.again.changed).toBe(false);
      expect(marked.higher).toMatchObject({ changed: true, state: { row_version: 2, viewed_activity_version: 2 } });
      const moved = await asRole((tx) => relocateGenericViewStates(tx, { workspaceId: win.id, actorId: actors.owner.id, resourceType: 'task', resourceId: t.id, scopeId: win.scope, channelId: win.other }));
      expect(moved).toBe(2);
      // The role gained no way around the engine.
      const row = (await genericRows(win, 'alice')).find((r: any) => r.resource_id === t.id);
      for (const statement of [
        `UPDATE ${table} SET viewed_activity_version=99 WHERE id='${row.id}'`,
        `DELETE FROM ${table} WHERE id='${row.id}'`,
        `INSERT INTO ${table}(id) VALUES('${randomUUID()}')`,
        `SELECT nstack_app.save_receipt('${win.id}','x','${actors.alice.id}','k','h','{}'::jsonb)`,
        `SELECT nstack_app.lock_authority()`,
      ]) await expect(asRole((tx) => tx.unsafe(statement)), statement).rejects.toThrow();
      expect(await sql`SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname='view_state_legacy'`).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      await sql.unsafe(`REVOKE ALL ON ${table} FROM view_state_legacy; REVOKE ALL ON FUNCTION nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean) FROM view_state_legacy`);
      // Once the grants are gone the family reads as unavailable (503 through the API), not as an internal error or a typed fallback.
      const fresh = await createTask(win, 'bob', 'Revoked grants');
      await expect(asRole(async (tx) => markGenericViewed(tx, (await resolveGenericFamilyAuthority(tx, win.id))!, { actorId: actors.alice.id, resource: { ...resource, resource_id: fresh.id }, viewedActivityVersion: 1 })))
        .rejects.toMatchObject({ status: 503, reason: 'platform_role_privilege' });
      await sql.unsafe(`REVOKE SELECT ON nstack_app.bindings FROM view_state_legacy`);
      await expect(asRole((tx) => resolveGenericFamilyAuthority(tx, win.id))).rejects.toMatchObject({ status: 503, reason: 'platform_role_privilege' });
      await sql.unsafe(`DROP OWNED BY view_state_legacy; DROP ROLE view_state_legacy`);
    });

    test('a lost compare-and-swap against a concurrent native commit is retried from a fresh read without aborting the caller', async () => {
      const t = await createTask(win, 'bob', 'CAS race');
      await comment(win, 'bob', t.id); await comment(win, 'bob', t.id);
      expect((await mark(win, 'alice', 'task', t.id, 1)).body.state.row_version).toBe(1);
      const row = (await genericRows(win, 'alice')).find((r: any) => r.resource_id === t.id);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const now = new Date().toISOString();
      const holder = sql.begin(async (tx) => {
        await tx`SELECT nstack_app.write_row(${win.id}::uuid, ${appNpub}, 'resource_view_states', ${row.id}, ${tx.json({ row_version: '2', viewed_activity_version: '2', updated_at: now, updated_by_actor_id: actors.alice.id } as never)}, 1::bigint, ${actors.alice.id}::uuid, NULL::uuid, false)`;
        await gate;
      });
      await new Promise((r) => setTimeout(r, 150));
      const racing = sql.begin(async (tx) => markGenericViewed(tx as never, (await resolveGenericFamilyAuthority(tx as never, win.id))!, {
        actorId: actors.alice.id, resource: { resource_type: 'task', resource_id: t.id, scope_id: win.scope, channel_id: win.channel }, viewedActivityVersion: 3 }));
      await new Promise((r) => setTimeout(r, 300));
      release();
      await holder;
      expect(await racing).toMatchObject({ changed: true, state: { viewed_activity_version: 3, row_version: 3 } });
      expect((await genericRows(win, 'alice')).filter((r: any) => r.resource_id === t.id)).toHaveLength(1);
    });

    test('chat: posting a thread message advances the author\'s generic watermark and never touches the typed table', async () => {
      const typedBefore = await typedRows(win);
      const text = 'Hello from chat', hash = createHash('sha256').update(text).digest('hex');
      const message_signature = { version: 1, signer_npub: npub('bob'), body_sha256: hash, nostr_event: finalizeEvent({ kind: 33358, created_at: Math.floor(Date.now() / 1000),
        tags: [['protocol', 'flightdeck_pg_message_instruction'], ['body_sha256', hash], ['workspace_id', win.id], ['channel_id', win.channel]], content: text }, sk('bob')) };
      const posted = await http(`${base(win)}/channels/${win.channel}/messages`, 'POST', { body: text, create_thread: true, mentions: [], message_signature }, 'bob');
      expect(posted.status, JSON.stringify(posted.body)).toBeLessThan(300);
      const threadId = posted.body.thread?.id ?? posted.body.message?.thread_id;
      expect(threadId).toBeDefined();
      const bob = (await genericRows(win, 'bob')).find((r: any) => r.resource_id === threadId);
      expect(bob).toMatchObject({ resource_type: 'thread', channel_id: win.channel });
      expect(Number(bob.viewed_activity_version)).toBeGreaterThanOrEqual(1);
      expect(await stateFor(win, 'bob', threadId)).toMatchObject({ resource_type: 'thread', unread: false });
      expect(await typedRows(win)).toEqual(typedBefore);
    });

    test('convergence bound: a watermark written natively is reflected in the unread count at the next inbox read of that recipient', async () => {
      const recipient = { workspaceId: win.id, actorId: actors.alice.id };
      const t = await createTask(win, 'bob', 'Convergence');
      await mark(win, 'alice', 'task', t.id, 1);
      await comment(win, 'bob', t.id);
      const pending = await item(win, 'alice', t.id, 2);
      const key = viewStateRowId('task', t.id);
      const current = (await read(ctx(win, 'alice'), 'resource_view_states', key)).row;
      await mutate(ctx(win, 'alice'), 'resource_view_states', key, { client_mutation_id: 'native-' + randomUUID(), expected_row_version: current.row_version, data: { viewed_activity_version: '2' } }, 'update');
      expect((await readAt(pending)).read_at).toBeNull(); // no inbox read has happened yet: this is the whole lag
      const unreadBefore = Number((await sql`SELECT count(*)::int AS n FROM flightdeck_pg_notification_items WHERE workspace_id=${win.id} AND recipient_actor_id=${actors.alice.id} AND read_at IS NULL AND removed_at IS NULL`)[0]!.n);
      const counts = await getCounts(sql as never, recipient);
      expect((await readAt(pending)).read_reason).toBe('subject_viewed');
      const unreadAfter = Number((await sql`SELECT count(*)::int AS n FROM flightdeck_pg_notification_items WHERE workspace_id=${win.id} AND recipient_actor_id=${actors.alice.id} AND read_at IS NULL AND removed_at IS NULL`)[0]!.n);
      expect(unreadAfter).toBe(unreadBefore - 1);
      expect(counts.unread_total).toBeLessThanOrEqual(unreadAfter);
    });
  });

  describe('access and the restricted runtime', () => {
    test('outsiders and revoked members get neutral denial; revoked channels vanish from the list and refuse a mark', async () => {
      const t = await createTask(win, 'bob', 'Revocation');
      expect((await list(win, 'outsider')).status).toBeGreaterThanOrEqual(403);
      expect((await mark(win, 'outsider', 'task', t.id, 1)).status).toBeGreaterThanOrEqual(403);
      expect((await stateFor(win, 'alice', t.id))).toBeDefined();
      await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${win.id} AND principal_actor_id=${actors.alice.id} AND resource_channel_id=${win.channel} AND revoked_at IS NULL`;
      expect(await stateFor(win, 'alice', t.id)).toBeUndefined();
      expect([403, 404]).toContain((await mark(win, 'alice', 'task', t.id, 1)).status);
      // Another viewer's rows are never reachable through the engine either.
      const bobKey = viewStateRowId('task', t.id);
      expect((await failure(() => read(ctx(win, 'outsider'), 'resource_view_states', bobKey))).message).toBeDefined();
      await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=NULL WHERE workspace_id=${win.id} AND principal_actor_id=${actors.alice.id} AND resource_channel_id=${win.channel}`;
      expect(await stateFor(win, 'alice', t.id)).toBeDefined();
    });

    test('no role can write the compiled table directly: runtime role, platform connection and owner without the engine are refused', async () => {
      const table = await genericTable(win);
      const row = (await genericRows(win, 'alice'))[0];
      await expect(runtimeSql.unsafe(`UPDATE ${table} SET viewed_activity_version=99 WHERE id=$1`, [row.id])).rejects.toThrow();
      await expect(sql.unsafe(`UPDATE ${table} SET viewed_activity_version=99 WHERE id=$1`, [row.id])).rejects.toThrow(/app_data_engine_required/);
      await expect(ownerSql.unsafe(`DELETE FROM ${table} WHERE id=$1`, [row.id])).rejects.toThrow();
      expect(String((await genericRows(win, 'alice')).find((r: any) => r.id === row.id).viewed_activity_version)).not.toBe('99');
    });
  });

  describe('fail closed', () => {
    const readout = async () => [await typedRows(win), await genericRows(win)];
    test.each([
      ['fenced binding', () => sql`UPDATE nstack_app.bindings SET state='fenced' WHERE workspace_id=${win.id} AND logical_table='resource_view_states'`, () => sql`UPDATE nstack_app.bindings SET state='active' WHERE workspace_id=${win.id} AND logical_table='resource_view_states'`],
      ['changed manifest pin', () => sql`UPDATE flightdeck_pg_family_authority SET manifest_checksum=${'a'.repeat(64)} WHERE workspace_id=${win.id}`, () => sql`UPDATE flightdeck_pg_family_authority SET manifest_checksum=${release.checksum} WHERE workspace_id=${win.id}`],
      ['disabled capture trigger', async () => { await sql.unsafe(`ALTER TABLE ${await genericTable(win)} DISABLE TRIGGER app_data_capture`); }, async () => { await sql.unsafe(`ALTER TABLE ${await genericTable(win)} ENABLE ALWAYS TRIGGER app_data_capture`); }],
    ])('%s: every typed read and activity-advancing write answers a neutral 503 and falls back to nothing', async (_name, break_, restore) => {
      const taskId = (await sql`SELECT id FROM flightdeck_pg_tasks WHERE workspace_id=${win.id} ORDER BY created_at LIMIT 1`)[0]!.id;
      const before = await readout();
      await break_();
      try {
        const t = (await list(win, 'alice'));
        expect(t.status).toBe(503);
        expect(t.body.code).toBe('generic_family_unavailable');
        expect((await mark(win, 'alice', 'task', taskId, 1)).status).toBe(503);
        expect((await http(`${base(win)}/tasks/${taskId}/comments`, 'POST', { body: 'Must not exist' }, 'bob')).status).toBe(503);
      } finally { await restore(); }
      expect(await readout()).toEqual(before);
      expect(await sql`SELECT 1 FROM flightdeck_pg_task_comments WHERE workspace_id=${win.id} AND body='Must not exist'`).toHaveLength(0);
      expect((await list(win, 'alice')).status).toBe(200);
    });
  });

  describe('personal Deck inbox state under both authorities', () => {
    const inboxPut = (ws: Ws, who: string, type: string, id: string, body: unknown) => http(`${base(ws)}/resource-view-states/${type}/${id}/inbox`, 'PUT', body, who);
    const inboxFields = ['attention_activity_version', 'attention_unread', 'inbox_unread', 'inbox_dismissed', 'inbox_version', 'inbox_dismissed_activity_version', 'inbox_unread_activity_version', 'mention_activity_version', 'channel_mentions_only'];
    const pick = (state: any) => Object.fromEntries(inboxFields.map((key) => [key, state[key]]));
    const authorityCount = (ws: Ws) => sql`SELECT 1 FROM flightdeck_pg_family_authority WHERE workspace_id=${ws.id}`;

    test('typed authority (Home): dismiss, mark unread, CAS and the same fields on every surface', async () => {
      const t = await createTask(home, 'bob', 'Inbox typed');
      const before = await stateFor(home, 'alice', t.id);
      const dismissed = await inboxPut(home, 'alice', 'task', t.id, { expected_inbox_version: 0, dismissed_activity_version: before.activity_version });
      expect(dismissed.status).toBe(200);
      expect(dismissed.body.state).toMatchObject({ inbox_dismissed: true, inbox_version: 1, viewed_activity_version: 0 });
      expect((await inboxPut(home, 'alice', 'task', t.id, { expected_inbox_version: 0, unread: true })).status).toBe(409);
      const unread = await inboxPut(home, 'alice', 'task', t.id, { expected_inbox_version: 1, unread: true });
      expect(unread.body.state).toMatchObject({ inbox_unread: true, inbox_dismissed: false, inbox_version: 2 });
      expect(pick(unread.body.state)).toEqual(pick(await stateFor(home, 'alice', t.id)));
      // A newer comment resurfaces a dismissal; the global unread counters are untouched by dismissal.
      await inboxPut(home, 'alice', 'task', t.id, { expected_inbox_version: 2, dismissed_activity_version: before.activity_version });
      expect((await comment(home, 'bob', t.id)).status).toBeLessThan(300);
      expect(await stateFor(home, 'alice', t.id)).toMatchObject({ inbox_dismissed: false, unread: true });
    });

    test('app-data authority (Winns): hydration reads no dismissal or override and never takes them from the inert typed row', async () => {
      const t = await createTask(win, 'bob', 'Inbox generic');
      await mark(win, 'alice', 'task', t.id, 1);
      const state = await stateFor(win, 'alice', t.id);
      expect(state).toMatchObject({ inbox_version: 0, inbox_dismissed_activity_version: null, inbox_unread_activity_version: null, inbox_dismissed: false, inbox_unread: state.attention_unread });
      // Every legacy surface carries the same fields as the list, with no attention/inbox gap.
      const put = await mark(win, 'alice', 'task', t.id, 1);
      expect(pick(put.body.state)).toEqual(pick(state));
      const bulk = await http(`${base(win)}/resource-view-states/mark-viewed`, 'POST', { resources: [{ resource_type: 'task', resource_id: t.id }] }, 'alice');
      expect(pick(bulk.body.states[0])).toEqual(pick(state));
    });

    test('app-data authority (Winns): the inbox write is refused with the neutral 503 and writes nothing anywhere', async () => {
      const t = await createTask(win, 'bob', 'Inbox refused');
      await mark(win, 'alice', 'task', t.id, 1);
      const snapshot = async () => ({
        generic: JSON.stringify(await genericRows(win)), typed: JSON.stringify(await typedRows(win)),
        outbox: (await sql`SELECT count(*)::int AS n FROM flightdeck_pg_outbox_events WHERE workspace_id=${win.id} AND event_type='flightdeck_pg.resource_view_state.updated'`)[0]!.n,
        sync: (await sql`SELECT count(*)::int AS n FROM flightdeck_pg_record_current WHERE workspace_id=${win.id} AND family='resource_view_state'`)[0]!.n,
      });
      const before = await snapshot();
      for (const body of [{ expected_inbox_version: 0, dismissed_activity_version: 1 }, { expected_inbox_version: 0, unread: true }, { expected_inbox_version: 0, unread: false, viewed_activity_version: 1 }]) {
        const response = await inboxPut(win, 'alice', 'task', t.id, body);
        expect(response.status).toBe(503);
        expect(response.body.code).toBe('generic_family_unavailable');
      }
      expect(await snapshot()).toEqual(before);
      // Validation and authorization still precede the authority answer: no information leaks past ACLs.
      expect((await inboxPut(win, 'outsider', 'task', t.id, { expected_inbox_version: 0, unread: true })).status).not.toBe(503);
      expect((await inboxPut(win, 'alice', 'task', randomUUID(), { expected_inbox_version: 0, unread: true })).status).toBe(404);
    });

    test('app-data authority: the fence refuses a direct typed write of the inbox columns, so the inert row cannot fork state', async () => {
      const rows = await typedRows(win);
      const row = rows[0]!;
      for (const set of [sql`inbox_dismissed_activity_version=1`, sql`inbox_unread_activity_version=1`, sql`inbox_version=inbox_version+1`]) {
        expect((await failure(() => sql`UPDATE flightdeck_pg_resource_view_states SET ${set} WHERE workspace_id=${win.id} AND viewer_actor_id=${row.viewer_actor_id} AND resource_id=${row.resource_id}`)).message).toContain('generic_authoritative_family');
      }
      expect(JSON.stringify(await typedRows(win))).toBe(JSON.stringify(rows));
    });

    test('activation refuses to strand typed inbox state, and afterwards the workspace reads and refuses like Winns', async () => {
      const guard = await makeWorkspace('Guard', ['alice']);
      await installManifest(guard);
      expect((await list(guard, 'alice')).body.baseline_created).toBe(true);
      const t = await createTask(guard, 'owner', 'Guarded');
      const dismissed = await inboxPut(guard, 'alice', 'task', t.id, { expected_inbox_version: 0, dismissed_activity_version: 1 });
      expect(dismissed.status).toBe(200);
      expect(dismissed.body.state.inbox_dismissed).toBe(true);
      const count = await importTyped(guard);
      const refusal = await failure(() => activate(guard, { expectedImportedRows: count }));
      expect(refusal).toBeInstanceOf(GenericFamilyActivationError);
      expect(refusal.code).toBe('typed_inbox_state_not_migrated');
      expect(await authorityCount(guard)).toHaveLength(0);
      // Still typed and still working after the refused activation.
      expect((await inboxPut(guard, 'alice', 'task', t.id, { expected_inbox_version: 1, dismissed_activity_version: null })).status).toBe(200);
      await sql`UPDATE flightdeck_pg_resource_view_states SET inbox_dismissed_activity_version=NULL, inbox_unread_activity_version=NULL WHERE workspace_id=${guard.id}`;
      expect(await activate(guard, { expectedImportedRows: count })).toMatchObject({ already_active: false });
      expect((await inboxPut(guard, 'alice', 'task', t.id, { expected_inbox_version: 0, unread: true })).status).toBe(503);
      expect(await stateFor(guard, 'alice', t.id)).toMatchObject({ inbox_version: 0, inbox_unread_activity_version: null, inbox_dismissed: false });
    });
  });

  describe('canonical inbox manifest upgrade and files', () => {
    const upgraded = JSON.parse(readFileSync(new URL('./fixtures/ambulando-app-data.release.v5.3.json', import.meta.url), 'utf8'));
    const put = (ws: Ws, who: string, type: string, id: string, body: unknown) => http(`${base(ws)}/resource-view-states/${type}/${id}/inbox`, 'PUT', body, who);
    test('approved additive evolution preserves watermarks, owners, row IDs and the original authority pin', async () => {
      const before = await genericRows(win);
      const pin = await sql`SELECT * FROM flightdeck_pg_family_authority WHERE workspace_id=${win.id}`;
      expect(digest(upgraded.manifest)).toBe(upgraded.checksum);
      expect(await stage(ctx(win, 'owner'), { expected_manifest_version: 1, manifest: upgraded.manifest })).toMatchObject({ approved: false });
      expect(await approve(ctx(win, 'owner'), { manifest_version: 2 })).toMatchObject({ approved: true });
      const after = await genericRows(win);
      expect(after.map(r => [r.id,r.created_by_actor_id,r.viewed_activity_version,r.row_version])).toEqual(before.map(r => [r.id,r.created_by_actor_id,r.viewed_activity_version,r.row_version]));
      expect(await sql`SELECT * FROM flightdeck_pg_family_authority WHERE workspace_id=${win.id}`).toEqual(pin);
      expect((await resolveGenericFamilyAuthority(sql as never, win.id))!.manifestVersion).toBe(2);
    });
    test('generic inbox is actor isolated, CAS guarded, recoverable and clears explicit unread without lowering viewed', async () => {
      const t = await createTask(win, 'bob', 'Canonical inbox');
      await mark(win, 'alice', 'task', t.id, 1);
      const typed = JSON.stringify(await typedRows(win));
      const dismissed = await put(win, 'alice', 'task', t.id, { expected_inbox_version: 0, dismissed_activity_version: 1 });
      expect(dismissed.status).toBe(200);
      expect(dismissed.body.state).toMatchObject({ inbox_version: 1, inbox_dismissed: true });
      expect((await stateFor(win, 'bob', t.id)).inbox_dismissed).toBe(false);
      expect((await put(win, 'alice', 'task', t.id, { expected_inbox_version: 0, unread: true })).status).toBe(409);
      expect((await put(win, 'alice', 'task', t.id, { expected_inbox_version: 1, dismissed_activity_version: 999 })).status).toBe(409);
      const restored = await put(win, 'alice', 'task', t.id, { expected_inbox_version: 1, dismissed_activity_version: null });
      expect(restored.body.state).toMatchObject({ inbox_version: 2, inbox_dismissed: false });
      const unread = await put(win, 'alice', 'task', t.id, { expected_inbox_version: 2, unread: true });
      expect(unread.body.state).toMatchObject({ inbox_version: 3, inbox_unread: true, viewed_activity_version: 1 });
      const viewed = await mark(win, 'alice', 'task', t.id, 1);
      expect(viewed.body.state).toMatchObject({ inbox_version: 4, inbox_unread: false, viewed_activity_version: 1 });
      expect((await stateFor(win, 'alice', t.id)).inbox_unread).toBe(false);
      expect(JSON.stringify(await typedRows(win))).toBe(typed);
      await put(win, 'alice', 'task', t.id, { expected_inbox_version: 4, dismissed_activity_version: 1 });
      await comment(win, 'bob', t.id);
      expect(await stateFor(win, 'alice', t.id)).toMatchObject({ inbox_dismissed: false, activity_version: 2 });
      expect((await put(win, 'outsider', 'task', t.id, { expected_inbox_version: 0, unread: true })).status).toBe(403);
      const [event] = await sql`SELECT payload FROM flightdeck_pg_outbox_events WHERE workspace_id=${win.id} AND event_type='flightdeck_pg.resource_view_state.updated' AND payload->>'resource_id'=${t.id} AND payload->>'viewer_actor_id'=${actors.alice.id} ORDER BY created_at DESC LIMIT 1`;
      expect(event!.payload).toMatchObject({ viewer_actor_id: actors.alice.id, inbox_dismissed_activity_version: 1 });
    });
    test('concurrent generic inbox CAS admits one writer and preserves native watermark-only changes', async () => {
      const t = await createTask(win, 'bob', 'Inbox race');
      const outcomes = await Promise.all([
        put(win, 'alice', 'task', t.id, { expected_inbox_version: 0, unread: true }),
        put(win, 'alice', 'task', t.id, { expected_inbox_version: 0, dismissed_activity_version: 1 }),
      ]);
      expect(outcomes.map(r=>r.status).sort()).toEqual([200,409]);
      const current = (await read(ctx(win, 'alice'), 'resource_view_states', viewStateRowId('task',t.id))).row;
      const native = await mutate(ctx(win, 'alice'), 'resource_view_states', current.id, { client_mutation_id: randomUUID(), expected_row_version: current.row_version, data: { viewed_activity_version: '1' } }, 'update');
      expect(native.conflict).not.toBe(true);
      const updated = await put(win, 'alice', 'task', t.id, { expected_inbox_version: 1, unread: true });
      const nextVersion=outcomes.find(r=>r.status===200)!.body.state.inbox_unread?1:2; // repeating mark-unread is a no-op when it won the race
      expect(updated.body.state).toMatchObject({ inbox_version: nextVersion, viewed_activity_version: 1, inbox_dismissed: false, inbox_unread: true });
      const bulk = await http(`${base(win)}/resource-view-states/mark-viewed`, 'POST', { resources: [{ resource_type:'task', resource_id:t.id }] }, 'alice');
      expect(bulk.body.states[0]).toMatchObject({ inbox_version:nextVersion+1, inbox_unread:false, viewed_activity_version:1 });
    });
    for (const mode of ['typed', 'generic']) test(`${mode} file uses existing revisions, ACL, restore and resurfacing`, async () => {
      const ws = mode === 'typed' ? home : win;
      const [storage] = await sql`INSERT INTO v4_storage_objects(owner_npub,created_by_npub,file_name,content_type,storage_path) VALUES(${npub('owner')},${npub('owner')},'inbox.txt','text/plain',${randomUUID()}) RETURNING id`;
      const file = await sql.begin(async tx => createFlightDeckPgFile({ workspaceId: ws.id, channel: { id: ws.channel, scope_id: ws.scope } as any, storageObjectId: storage!.id, actorId: actors.bob.id }, tx as never));
      // channel.read is sufficient, as on canonical File reads.
      const before = await stateFor(ws, 'alice', file.id);
      expect(before).toMatchObject({ resource_type: 'file', activity_version: 1 });
      const dismissed = await put(ws, 'alice', 'file', file.id, { expected_inbox_version: 0, dismissed_activity_version: 1 });
      expect(dismissed.status).toBe(200);
      expect(dismissed.body.state.inbox_dismissed).toBe(true);
      const unread = await put(ws, 'alice', 'file', file.id, { expected_inbox_version: 1, unread: true });
      expect(unread.body.state).toMatchObject({ inbox_dismissed: false, inbox_unread: true });
      await put(ws, 'alice', 'file', file.id, { expected_inbox_version: 2, dismissed_activity_version: 1 });
      await sql.begin(async tx => replaceFlightDeckPgFileContent({ workspaceId: ws.id, fileId: file.id, actorId: actors.bob.id, baseVersionId: file.current_version_id!, storageObjectId: storage!.id }, tx as never));
      expect(await stateFor(ws, 'alice', file.id)).toMatchObject({ inbox_dismissed: false, activity_version: 2 });
      await put(ws, 'alice', 'file', file.id, { expected_inbox_version: 3, dismissed_activity_version: 2 });
      const [fc] = await sql`INSERT INTO flightdeck_pg_file_comments(workspace_id,scope_id,channel_id,file_id,file_version_id,body,created_by_actor_id,updated_by_actor_id)
        VALUES(${ws.id},${ws.scope},${ws.channel},${file.id},${file.current_version_id!},'File activity',${actors.bob.id},${actors.bob.id}) RETURNING id`;
      expect(await stateFor(ws, 'alice', file.id)).toMatchObject({ inbox_dismissed: false, activity_version: 3 });
      await sql`UPDATE flightdeck_pg_file_comments SET row_version=row_version+1,deleted_at=now() WHERE id=${fc!.id}`;
      expect(await stateFor(ws, 'alice', file.id)).toMatchObject({ activity_version: 4 });
      expect((await put(ws, 'outsider', 'file', file.id, { expected_inbox_version: 0, unread: true })).status).toBe(403);
      const bob = await stateFor(ws, 'bob', file.id);
      expect(bob.inbox_dismissed).toBe(false);
      await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${ws.id} AND principal_actor_id=${actors.alice.id} AND resource_channel_id=${ws.channel} AND permission IN ('file.read','channel.read')`;
      expect((await list(ws, 'alice')).body.states.some((r:any) => r.resource_id===file.id)).toBe(false);
      expect((await put(ws, 'alice', 'file', file.id, { expected_inbox_version: 3, unread: true })).status).toBe(403);
      await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=NULL WHERE workspace_id=${ws.id} AND principal_actor_id=${actors.alice.id} AND resource_channel_id=${ws.channel} AND permission IN ('file.read','channel.read')`;
    });
  });

  describe('unchanged legacy protocol against latest canonical storage', () => {
    const v5=()=>`/api/v5/workspaces/${win.id}/apps/${appNpub}`;
    test('legacy Mac strict manifest1 and legacy Android enum decoding continue unchanged', async () => {
      const cap=await http(v5()+'/capabilities','GET',undefined,'alice');
      expect(cap.status).toBe(200);
      expect(cap.body).toMatchObject({manifest_version:'1',manifest_sha256:release.checksum,storage_manifest_version:'2',read_profile:{version:'1',verified:true}});
      expect(cap.body.tables.map((t:any)=>t.name)).toEqual(['resource_view_states']);
      const list=await http(v5()+'/tables/resource_view_states/query','POST',{limit:200},'alice');
      expect(list.status).toBe(200);
      for(const row of list.body.rows) {
        expect(['task','document','thread']).toContain(row.resource_type);
        expect('inbox_version' in row).toBe(false);
      }
      const denied=await http(v5()+'/tables/file_resource_view_states/query','POST',{},'alice');
      expect(denied.status).toBe(404);
      const latest=await http(v5()+'/capabilities','GET',undefined,'alice',2);
      expect(latest.body).toMatchObject({manifest_version:'2',manifest_sha256:JSON.parse(readFileSync(new URL('./fixtures/ambulando-app-data.release.v5.3.json',import.meta.url),'utf8')).checksum});
      expect(latest.body.tables.map((t:any)=>t.name)).toContain('file_resource_view_states');
      expect((await http(v5()+'/capabilities','GET',undefined,'alice',42)).status).toBe(409);
      const before=`/api/v5/workspaces/${trap.id}/apps/${appNpub}/capabilities`;
      const discovery=await http(before,'GET',undefined,'alice');
      expect(discovery.body).toMatchObject({manifest_version:'1',storage_manifest_version:'1',read_profile:{verified:true}});
      const unavailable=await http(before,'GET',undefined,'alice',2);
      expect(unavailable.status).toBe(409);expect(unavailable.body.code).toBe('unsupported_read_profile');

      expect((await http(v5()+'/capabilities','GET',undefined,'outsider')).status).toBe(404);
    });
    test('legacy read/write and replay preserve inbox fields and emit only the selected schema', async () => {
      const t=await createTask(win,'bob','Legacy interleaved');
      const inbox=await http(`${base(win)}/resource-view-states/task/${t.id}/inbox`,'PUT',{expected_inbox_version:0,unread:true},'alice');
      expect(inbox.status).toBe(200);
      const path=v5()+'/tables/resource_view_states/rows/'+viewStateRowId('task',t.id);
      const current=await http(path,'GET',undefined,'alice');
      expect('inbox_version' in current.body.row).toBe(false);
      const mutation={client_mutation_id:randomUUID(),expected_row_version:current.body.row.row_version,data:{viewed_activity_version:'1'}};
      const marked=await http(path,'PATCH',mutation,'alice');
      expect(marked.status).toBe(200);
      expect('inbox_version' in marked.body.row).toBe(false);
      const latest=await http(path,'GET',undefined,'alice',2);
      expect(latest.body.row).toMatchObject({inbox_version:1,inbox_unread_activity_version:'1',viewed_activity_version:'1'});
      expect((await http(path,'PATCH',mutation,'alice')).body.replayed).toBe(true);
      const hidden=await http(path,'PATCH',{...mutation,client_mutation_id:randomUUID(),expected_row_version:marked.body.row.row_version,data:{inbox_version:9}},'alice');
      expect(hidden.status).toBe(400);
    });
    test('unsafe profile reinterpretation is refused before staging', async () => {
      const m=JSON.parse(readFileSync(new URL('./fixtures/ambulando-app-data.release.v5.3.json',import.meta.url),'utf8')).manifest;
      m.version=3;m.tables.resource_view_states.columns.resource_type.enum.push('new_kind');
      const rejected=await failure(()=>stage(ctx(win,'owner'),{expected_manifest_version:2,manifest:m}));
      expect(rejected.code).toBe('unsafe_read_profile');
      expect(await sql`SELECT 1 FROM nstack_app.manifests WHERE workspace_id=${win.id} AND version=3`).toHaveLength(0);
    });
    test('sync hides the file partition, advances safely and binds cursors to the reader profile', async () => {
      const first=await http(v5()+'/sync','POST',{limit:200},'alice');
      expect(first.status).toBe(200);
      expect(first.body.rows.every((r:any)=>r.logical_table==='resource_view_states'&&!('inbox_version' in r.row))).toBe(true);
      expect((await http(v5()+'/sync','POST',{cursor:first.body.cursor,limit:200},'alice',2)).status).toBe(409);
      // Writes hidden from profile1 still advance its delta cursor without emitting a poison row.
      const [file]=await sql`SELECT id FROM flightdeck_pg_files WHERE workspace_id=${win.id} LIMIT 1`;
      const fs=await stateFor(win,'alice',file!.id);
      expect((await http(`${base(win)}/resource-view-states/file/${file!.id}/inbox`,'PUT',{expected_inbox_version:fs.inbox_version,unread:true},'alice')).status).toBe(200);
      const delta=await http(v5()+'/sync','POST',{cursor:first.body.cursor,limit:200},'alice');
      expect(delta.status).toBe(200);expect(delta.body.rows).toHaveLength(0);
      expect(delta.body.cursor).not.toBe(first.body.cursor);
      const latest=await http(v5()+'/sync','POST',{limit:200},'alice',2);
      expect(latest.body.rows.some((r:any)=>r.logical_table==='file_resource_view_states')).toBe(true);
      expect((await http(v5()+'/sync','POST',{cursor:latest.body.cursor,limit:200},'alice')).status).toBe(409);
      const q=await http(v5()+'/tables/resource_view_states/query','POST',{limit:1},'alice');
      expect(q.body.after).toBeTruthy();
      expect((await http(v5()+'/tables/resource_view_states/query','POST',{limit:1,after:q.body.after},'alice',2)).status).toBe(409);
    });
  });

  describe('native App Data read state notifies the viewer\'s other devices', () => {
    const v5 = (ws: Ws) => `/api/v5/workspaces/${ws.id}/apps/${appNpub}`;
    const rowPath = (ws: Ws, table: string, type: string, id: string) => `${v5(ws)}/tables/${table}/rows/${viewStateRowId(type, id)}`;
    const tableFor = (type: string) => type === 'file' ? 'file_resource_view_states' : 'resource_view_states';
    const headVersion = async () => Number((await sql`SELECT COALESCE(max(row_version),0)::bigint AS v FROM flightdeck_pg_outbox_events`)[0]!.v);
    /** The live feed a connected client polls, as that actor sees it. */
    const feed = async (ws: Ws, who: string, after: number) => {
      const response = await http(`${base(ws)}/events?cursor=${encodeFlightDeckPgEventCursor(after)}&limit=200`, 'GET', undefined, who);
      expect(response.status).toBe(200);
      return (response.body.events as any[]).filter((e) => e.entity_type === 'resource_view_state');
    };
    /** Mac (LiveEvents.swift) applies a targeted delta only when every one of these holds; otherwise it drops to a refresh. */
    const macDelta = (e: any) => {
      const p = e.payload ?? {}, n = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
      return e.operation === 'updated' && typeof e.cursor === 'string' && !!e.channel_id && p.resource_id === e.entity_id
        && e.entity_row_version > 0 && p.row_version === e.entity_row_version && ['thread', 'task', 'document', 'file'].includes(p.resource_type)
        && n(p.activity_version) && n(p.viewed_activity_version) && n(p.attention_activity_version) && n(p.inbox_version)
        && ['inbox_dismissed_activity_version', 'inbox_unread_activity_version'].every((k) => p[k] === null || n(p[k]))
        && typeof p.inbox_dismissed === 'boolean' && typeof p.inbox_unread === 'boolean'
        && e.actor_id === p.viewer_actor_id && typeof e.created_at === 'string';
    };
    const nativeWrite = async (ws: Ws, who: string, type: string, id: string, data: Record<string, unknown>, profile?: number) => {
      const path = rowPath(ws, tableFor(type), type, id);
      const current = await http(path, 'GET', undefined, who, profile);
      const mutation = current.status === 200
        ? { client_mutation_id: randomUUID(), expected_row_version: current.body.row.row_version, data }
        : { client_mutation_id: randomUUID(), expected_row_version: '0', data: { resource_type: type, resource_id: id, scope_id: ws.scope, channel_id: ws.channel, ...data } };
      const method = current.status === 200 ? 'PATCH' : 'POST';
      const response = await http(path, method, mutation, who, profile);
      return { ...response, mutation, path, method };
    };

    test('legacy-profile mark read (Android/Mac manifest 1) reaches only the viewer, once, in both client shapes', async () => {
      const t = await createTask(win, 'bob', 'Native read');
      await comment(win, 'bob', t.id);
      const after = await headVersion();
      const read = await nativeWrite(win, 'alice', 'task', t.id, { viewed_activity_version: '2' });
      expect(read.status).toBe(200);
      const mine = await feed(win, 'alice', after);
      expect(mine).toHaveLength(1);
      const [event] = mine;
      expect(event).toMatchObject({ event_type: 'flightdeck_pg.resource_view_state.updated', entity_id: t.id, operation: 'updated', actor_id: actors.alice.id, scope_id: win.scope, channel_id: win.channel });
      expect(event.payload).toMatchObject({ viewer_actor_id: actors.alice.id, resource_type: 'task', resource_id: t.id, viewed_activity_version: 2, activity_version: 2, row_version: Number(read.body.row.row_version) });
      expect(macDelta(event)).toBe(true); // Mac: targeted delta; Android: any resource_view_state event refreshes its inbox.
      // Private to the viewer: another member and the author see nothing.
      expect(await feed(win, 'bob', after)).toHaveLength(0);
      // A receipt replay commits nothing new and announces nothing new.
      expect((await http(read.path, read.method, read.mutation, 'alice')).body.replayed).toBe(true);
      expect(await feed(win, 'alice', after)).toHaveLength(1);
      // A stale CAS conflicts and announces nothing.
      expect((await http(read.path, read.method, { ...read.mutation, client_mutation_id: randomUUID() }, 'alice')).status).toBe(409);
      expect(await feed(win, 'alice', after)).toHaveLength(1);
    });

    test('latest-profile manual unread and read again each emit the inbox projection the typed route would', async () => {
      const t = await createTask(win, 'bob', 'Native unread');
      await mark(win, 'alice', 'task', t.id, 1);
      const after = await headVersion();
      const current = await http(rowPath(win, 'resource_view_states', 'task', t.id), 'GET', undefined, 'alice', 2);
      const unread = await nativeWrite(win, 'alice', 'task', t.id, { inbox_unread_activity_version: '1', inbox_version: Number(current.body.row.inbox_version) + 1 }, 2);
      expect(unread.status).toBe(200);
      let mine = await feed(win, 'alice', after);
      expect(mine).toHaveLength(1);
      expect(mine[0].payload).toMatchObject({ inbox_unread: true, inbox_unread_activity_version: 1, viewed_activity_version: 1 });
      expect(macDelta(mine[0])).toBe(true);
      // The typed list agrees with what the event told the other device.
      expect(await stateFor(win, 'alice', t.id)).toMatchObject({ inbox_unread: true, row_version: mine[0].payload.row_version });
      const reread = await nativeWrite(win, 'alice', 'task', t.id, { inbox_unread_activity_version: null, inbox_version: Number(current.body.row.inbox_version) + 2 }, 2);
      expect(reread.status).toBe(200);
      mine = await feed(win, 'alice', after);
      expect(mine.map((e) => e.payload.inbox_unread)).toEqual([true, false]);
      expect(mine.map((e) => e.payload.row_version)).toEqual([mine[0].payload.row_version, mine[0].payload.row_version + 1]);
      expect(await feed(win, 'bob', after)).toHaveLength(0);
    });

    test('file partition writes notify the viewer with resource_type file', async () => {
      const [storage] = await sql`INSERT INTO v4_storage_objects(owner_npub,created_by_npub,file_name,content_type,storage_path) VALUES(${npub('owner')},${npub('owner')},'native.txt','text/plain',${randomUUID()}) RETURNING id`;
      const file = await sql.begin(async tx => createFlightDeckPgFile({ workspaceId: win.id, channel: { id: win.channel, scope_id: win.scope } as any, storageObjectId: storage!.id, actorId: actors.bob.id }, tx as never));
      const after = await headVersion();
      const read = await nativeWrite(win, 'alice', 'file', file.id, { viewed_activity_version: '1' }, 2);
      expect(read.status).toBe(200);
      const mine = await feed(win, 'alice', after);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ entity_id: file.id, channel_id: win.channel, payload: { resource_type: 'file', viewer_actor_id: actors.alice.id, viewed_activity_version: 1 } });
      expect(macDelta(mine[0])).toBe(true);
      expect(await feed(win, 'bob', after)).toHaveLength(0);
    });

    test('batch writes announce each committed row; a conflicting batch announces none', async () => {
      const a = await createTask(win, 'bob', 'Batch A'), b = await createTask(win, 'bob', 'Batch B');
      const after = await headVersion();
      const op = (id: string) => ({ table: 'resource_view_states', key: viewStateRowId('task', id), kind: 'insert', expected_row_version: '0', data: { resource_type: 'task', resource_id: id, scope_id: win.scope, channel_id: win.channel, viewed_activity_version: '1' } });
      // Alice has no rows yet for fresh tasks only if no baseline wrote them; use update when one exists.
      const ops = [];
      for (const t of [a, b]) {
        const existing = await http(rowPath(win, 'resource_view_states', 'task', t.id), 'GET', undefined, 'alice');
        ops.push(existing.status === 200 ? { ...op(t.id), kind: 'update', expected_row_version: existing.body.row.row_version, data: { viewed_activity_version: '1' } } : op(t.id));
      }
      const conflicting = await http(`${v5(win)}/batch`, 'POST', { client_mutation_id: randomUUID(), ops: [ops[0], { ...ops[1], expected_row_version: '99' }] }, 'alice');
      expect(conflicting.body.conflict).toBe(true);
      expect(await feed(win, 'alice', after)).toHaveLength(0);
      const committed = await http(`${v5(win)}/batch`, 'POST', { client_mutation_id: randomUUID(), ops }, 'alice');
      expect(committed.status).toBe(200);
      const mine = await feed(win, 'alice', after);
      expect(mine.map((e) => e.entity_id).sort()).toEqual([a.id, b.id].sort());
      expect(mine.every(macDelta)).toBe(true);
    });

    test('no forged, unrelated or leaking events: missing resource, unreadable channel, forged location, other app, typed workspace, stale image', async () => {
      const after = await headVersion();
      // A row naming no live resource is stored (App Data is schema-light) but announces nothing.
      expect((await nativeWrite(win, 'alice', 'task', randomUUID(), { viewed_activity_version: '1' })).status).toBe(200);
      expect(await feed(win, 'alice', after)).toHaveLength(0);
      // Location columns are client-written; the event carries the resource's real scope and channel.
      const t = await createTask(win, 'bob', 'Forged location');
      const forged = await nativeWrite(win, 'alice', 'task', t.id, { viewed_activity_version: '1', scope_id: randomUUID(), channel_id: win.other });
      expect(forged.status).toBe(200);
      const [located] = await feed(win, 'alice', after);
      expect(located).toMatchObject({ entity_id: t.id, scope_id: win.scope, channel_id: win.channel });
      // A viewer who can no longer read the resource learns nothing about its activity.
      const hidden = await createTask(win, 'bob', 'Revoked');
      await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${win.id} AND principal_actor_id=${actors.alice.id} AND resource_channel_id=${win.channel}`;
      try {
        const before = (await feed(win, 'alice', after)).length;
        const w = await nativeWrite(win, 'alice', 'task', hidden.id, { viewed_activity_version: '1' });
        expect(w.status).toBe(200);
        expect(await sql`SELECT 1 FROM flightdeck_pg_outbox_events WHERE entity_id=${hidden.id} AND event_type='flightdeck_pg.resource_view_state.updated' AND payload->>'viewer_actor_id'=${actors.alice.id}`).toHaveLength(0);
        expect((await feed(win, 'alice', after)).length).toBe(before);
      } finally {
        await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=NULL WHERE workspace_id=${win.id} AND principal_actor_id=${actors.alice.id} AND resource_channel_id=${win.channel}`;
      }
      // Only the activation record's app, only its family tables, only owner rows and never devices.
      const row = (await http(rowPath(win, 'resource_view_states', 'task', t.id), 'GET', undefined, 'alice')).body.row;
      const committed = [{ table: 'resource_view_states', key: row.id, row: { ...row, created_by_actor_id: actors.alice.id } }];
      expect(await publishGenericViewStateWrites({ workspace: win.id, app: npub('other-app') }, { id: actors.alice.id }, committed)).toBe(0);
      expect(await publishGenericViewStateWrites({ workspace: win.id, app: appNpub }, { id: actors.alice.id, kind: 'device' }, committed)).toBe(0);
      expect(await publishGenericViewStateWrites({ workspace: win.id, app: appNpub }, { id: actors.bob.id }, committed)).toBe(0);
      expect(await publishGenericViewStateWrites({ workspace: win.id, app: appNpub }, { id: actors.alice.id }, [{ ...committed[0]!, table: 'private_preferences' }])).toBe(0);
      // The current image was already announced; a superseded (stale) image is never announced.
      expect(await publishGenericViewStateWrites({ workspace: win.id, app: appNpub }, { id: actors.alice.id }, committed)).toBe(0);
      const stale = [{ ...committed[0]!, row: { ...committed[0]!.row, row_version: String(Number(row.row_version) - 1) } }];
      expect(await publishGenericViewStateWrites({ workspace: win.id, app: appNpub }, { id: actors.alice.id }, stale)).toBe(0);
      // A workspace with the manifest but no activation record stays purely typed: native writes announce nothing.
      const trapTask = await createTask(trap, 'bob', 'Trap native');
      const trapAfter = await headVersion();
      expect((await nativeWrite(trap, 'alice', 'task', trapTask.id, { viewed_activity_version: '1' })).status).toBe(200);
      expect(await feed(trap, 'alice', trapAfter)).toHaveLength(0);
    });
  });

  describe('Home (no activation record)', () => {
    test('writes, reads and events are exactly the typed behaviour, with no App Data involvement', async () => {
      const t = await createTask(home, 'bob', 'Home task');
      const typed = (await typedRows(home)).filter((r: any) => r.resource_id === t.id);
      expect(typed.map((r: any) => r.viewer_actor_id)).toEqual([actors.bob.id]);
      const first = await mark(home, 'alice', 'task', t.id, 1);
      expect(first.body).toMatchObject({ changed: true, state: { viewed_activity_version: 1, row_version: 1 } });
      expect((await mark(home, 'alice', 'task', t.id, 1)).body.changed).toBe(false);
      expect((await mark(home, 'alice', 'task', t.id, 9)).status).toBe(409);
      expect((await typedRows(home)).filter((r: any) => r.resource_id === t.id)).toHaveLength(2);
      expect(await sql`SELECT 1 FROM flightdeck_pg_outbox_events WHERE workspace_id=${home.id} AND event_type='flightdeck_pg.resource_view_state.updated'`).not.toHaveLength(0);
      expect(await sql`SELECT 1 FROM flightdeck_pg_family_authority WHERE workspace_id=${home.id}`).toHaveLength(0);
      const homeSync = await sql`SELECT count(*)::int AS n FROM flightdeck_pg_record_current WHERE workspace_id=${home.id} AND family='resource_view_state'`;
      expect(homeSync[0]!.n).toBeGreaterThan(0);
      // Activation in one workspace changed nothing about this one's typed row triggers.
      expect(await sql`SELECT 1 FROM flightdeck_pg_resource_view_states WHERE workspace_id=${home.id}`).not.toHaveLength(0);
    });
  });
});
