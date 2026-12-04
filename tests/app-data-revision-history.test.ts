import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ensureCoreSchema } from '../src/schema/core-schema';
import { readRevisionHistory, validateRevisionHistoryInput, verifyRevisionHistoryEngine } from '../src/app-data/revision-history';

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
if (fixture && (!['localhost', '127.0.0.1'].includes(new URL(fixture).hostname) || !new URL(fixture).pathname.startsWith('/core_fixture'))) throw Error('Only disposable local core_fixture database permitted');
test('history paging refuses unbounded or ambiguous inputs', () => {
  expect(validateRevisionHistoryInput({})).toEqual({ after_version: '0', limit: 50 });
  for (const bad of [{ limit: 101 }, { limit: 0 }, { after_version: 1 }, { after_version: '01' }, { after_version: '9223372036854775808' }, { sql: 'SELECT 1' }]) expect(() => validateRevisionHistoryInput(bad)).toThrow();
});
describe.skipIf(!fixture)('mandatory generic revision capture in actual write engine', () => {
  const name = 'core_fixture_history_' + randomUUID().replaceAll('-', '');
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const url = new URL(base); url.pathname = '/' + name;
  const sql = postgres(url.toString(), { max: 2, onnotice: () => {} });
  const workspace = randomUUID(), actor = randomUUID();
  const ctx = { workspace, app: 'fixture-app', actor: 'fixture-actor' };
  const manifest = (version: number, enabled = true) => ({ version, app_slug: 'fixture', verbs: {}, tables: {
    records: { profile: 'MR', revision_history: enabled, columns: { id: { type: 'text', max_len: 128 }, title: { type: 'text', max_len: 128 }, quantity: { type: 'bigint' } }, indexes: [], policy: { mode: 'owner_only' } },
  } });
  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    await ensureCoreSchema(sql);
    const child = Bun.spawnSync(['bun', 'scripts/app-data-install.ts'], { env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: url.toString() }, stdout: 'pipe', stderr: 'pipe' });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    await sql.unsafe(readFileSync(new URL('../src/app-data/revision-history.sql', import.meta.url), 'utf8'));
    await sql`INSERT INTO flightdeck_pg_actors(id,npub,kind) VALUES(${actor},'fixture-actor','human')`;
    await sql`INSERT INTO flightdeck_pg_workspaces(id,tower_service_npub,workspace_service_npub,workspace_owner_npub,name,created_by_actor_id)
      VALUES(${workspace},'fixture-service','fixture-namespace','fixture-actor','History fixture',${actor})`;
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace},${actor},'owner')`;
    await sql`INSERT INTO nstack_app.registrations(workspace_id,app_npub,schema_name) VALUES(${workspace},${ctx.app},'app_fixture_history')`;
    await sql`INSERT INTO nstack_app.manifests(workspace_id,app_npub,version,checksum,manifest,approved) VALUES(${workspace},${ctx.app},1,'fixture',${sql.json(manifest(1) as any)},true)`;
    await sql`INSERT INTO nstack_app.bindings(workspace_id,app_npub,logical_table,schema_name,physical_table,state,profile,key_scope)
      VALUES(${workspace},${ctx.app},'records','app_fixture_history','records','active','MR','global')`;
    await sql.unsafe(`SET ROLE nstack_app_owner;
      CREATE SCHEMA app_fixture_history AUTHORIZATION nstack_app_owner;
      CREATE TABLE app_fixture_history.records(id text PRIMARY KEY,workspace_id uuid NOT NULL,container_id uuid,row_version bigint NOT NULL,
        created_by_actor_id uuid NOT NULL,created_at timestamptz NOT NULL,updated_by_actor_id uuid NOT NULL,updated_at timestamptz NOT NULL,deleted_at timestamptz,title text NOT NULL,quantity bigint NOT NULL);
      CREATE TRIGGER app_data_guard BEFORE INSERT OR UPDATE OR DELETE ON app_fixture_history.records FOR EACH ROW EXECUTE FUNCTION nstack_app.guard();
      ALTER TABLE app_fixture_history.records ENABLE ALWAYS TRIGGER app_data_guard;
      CREATE TRIGGER app_data_capture AFTER INSERT OR UPDATE ON app_fixture_history.records FOR EACH ROW EXECUTE FUNCTION nstack_app.capture('owner_only');
      ALTER TABLE app_fixture_history.records ENABLE ALWAYS TRIGGER app_data_capture;
      GRANT SELECT ON app_fixture_history.records TO nstack_app_runtime;
      GRANT USAGE ON SCHEMA app_fixture_history TO nstack_app_runtime;
      RESET ROLE;`);
  }, 30000);
  afterAll(async () => { await sql.end(); await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`); await admin.end(); });
  const write = async (key: string, expected: number, title: string, tx = sql, remove = false) => {
    const now = new Date().toISOString();
    const data = expected === 0 ? { id: key, workspace_id: workspace, container_id: null, row_version: '1', created_by_actor_id: actor, created_at: now, updated_by_actor_id: actor, updated_at: now, deleted_at: null, title, quantity: '9007199254740993' }
      : { row_version: String(expected + 1), updated_by_actor_id: actor, updated_at: now, deleted_at: remove ? now : null, title };
    const [row] = await tx`SELECT nstack_app.write_row(${workspace},${ctx.app},'records',${key},${tx.json(data)},${expected}::bigint,${actor},NULL,${remove}) AS row`;
    return row.row;
  };
  test('every mutation captures immutable exact row versions, decimal values and tombstones', async () => {
    await write('document', 0, 'First'); await write('document', 1, 'Second'); await write('document', 2, 'Second', sql, true);
    const page = await readRevisionHistory(sql, ctx, 'records', 'document', undefined, { limit: 2 });
    expect(page.revisions.map(r => r.row_version)).toEqual(['1', '2']);
    expect(page.revisions[0].row.quantity).toBe('9007199254740993');
    expect(page.has_more).toBe(true); expect(page.next_after_version).toBe('2');
    const tail = await readRevisionHistory(sql, ctx, 'records', 'document', undefined, { after_version: '2' });
    expect(tail.revisions).toHaveLength(1); expect(tail.revisions[0].row.deleted_at).toBeTruthy();
    expect(tail.revisions[0].capture_kind).toBe('mutation');
    expect((await readRevisionHistory(sql, { ...ctx, app: 'foreign' }, 'records', 'document', undefined, {})).revisions).toEqual([]);
    await expect(sql`UPDATE nstack_app.row_revisions SET actor_id=${randomUUID()} WHERE workspace_id=${workspace}`).rejects.toMatchObject({ code: 'P0001' });
    await expect(sql`DELETE FROM nstack_app.row_revisions WHERE workspace_id=${workspace}`).rejects.toMatchObject({ code: 'P0001' });
  });
  test('runtime cannot forge history or call the capture helper', async () => {
    await sql.begin(async tx => { await tx`SET LOCAL ROLE nstack_app_runtime`; await verifyRevisionHistoryEngine(tx as any); });
    await expect(sql.begin(async tx => { await tx`SET LOCAL ROLE nstack_app_runtime`; await tx`DELETE FROM nstack_app.row_revisions`; })).rejects.toMatchObject({ code: '42501' });
    await expect(sql.begin(async tx => { await tx`SET LOCAL ROLE nstack_app_runtime`; await tx`SELECT nstack_app.capture_revision(${workspace},${ctx.app},'records',NULL,'{}'::jsonb)`; })).rejects.toMatchObject({ code: '42501' });
    // The normal runtime engine path still captures without a second app request.
    await sql.begin(async tx => { await tx`SET LOCAL ROLE nstack_app_runtime`; await write('inventory', 0, 'Stock added', tx as any); });
    expect((await readRevisionHistory(sql, ctx, 'records', 'inventory', undefined, {})).revisions).toHaveLength(1);
  });
  test('feature negotiation rejects a disabled immutable-history guard', async () => {
    await sql.unsafe('ALTER TABLE nstack_app.row_revisions DISABLE TRIGGER app_data_revision_history_immutable');
    try { await expect(verifyRevisionHistoryEngine(sql)).rejects.toMatchObject({ code: 'revision_history_unavailable' }); }
    finally { await sql.unsafe('ALTER TABLE nstack_app.row_revisions ENABLE ALWAYS TRIGGER app_data_revision_history_immutable'); }
    await verifyRevisionHistoryEngine(sql);
  });
  test('failed multi-row transaction rolls back its row and mandatory history together', async () => {
    await expect(sql.begin(async tx => { await write('rolled_back', 0, 'Never committed', tx as any); throw Error('fixture_abort'); })).rejects.toThrow('fixture_abort');
    expect((await readRevisionHistory(sql, ctx, 'records', 'rolled_back', undefined, {})).revisions).toEqual([]);
    expect(await sql`SELECT * FROM app_fixture_history.records WHERE id='rolled_back'`).toHaveLength(0);
  });
  test('enabling history on existing rows captures an explicit baseline, without inventing earlier versions', async () => {
    await sql`UPDATE nstack_app.manifests SET manifest=${sql.json(manifest(1, false) as any)} WHERE workspace_id=${workspace}`;
    await write('existing', 0, 'Before recording'); await write('existing', 1, 'Unrecorded edit');
    expect((await readRevisionHistory(sql, ctx, 'records', 'existing', undefined, {})).revisions).toEqual([]);
    await sql`INSERT INTO nstack_app.manifests(workspace_id,app_npub,version,checksum,manifest,approved) VALUES(${workspace},${ctx.app},2,'fixture-v2',${sql.json(manifest(2) as any)},true)`;
    await write('existing', 2, 'After recording');
    const result = await readRevisionHistory(sql, ctx, 'records', 'existing', undefined, {});
    expect(result.revisions.map(r => [r.row_version, r.capture_kind])).toEqual([['2', 'baseline'], ['3', 'mutation']]);
  });
});
