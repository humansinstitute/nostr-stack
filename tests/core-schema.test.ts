import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { ensureCoreSchema, isLegacyDomainInstalled } from '../src/schema/core-schema';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
if (fixture) {
  const parsed = new URL(fixture);
  if (!['127.0.0.1', 'localhost'].includes(parsed.hostname) || !parsed.pathname.startsWith('/core_fixture')) {
    throw new Error('Core tests require an explicit task-owned local core_fixture database');
  }
}

describe.skipIf(!fixture)('core-only schema on disposable PostgreSQL', () => {
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const name = 'core_fixture_' + randomUUID().replaceAll('-', '');
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const url = new URL(base); url.pathname = '/' + name;
  const sql = postgres(url.toString(), { max: 2, onnotice: () => {} });
  beforeAll(async () => { await admin.unsafe(`CREATE DATABASE "${name}"`); });
  afterAll(async () => {
    await sql.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.end();
  });

  test('fresh bootstrap and repeated runtime reconciliation contain no application domain', async () => {
    expect(await isLegacyDomainInstalled(sql)).toBe(false);
    await ensureRuntimeSchema(sql);
    const [marker] = await sql`SELECT schema_version FROM nstack_core_installation`;
    expect(marker.schema_version).toBe(1);
    expect(await isLegacyDomainInstalled(sql)).toBe(false);
    const [apps] = await sql`SELECT count(*)::int AS count FROM workspace_apps`;
    expect(apps.count).toBe(0);
    for (const table of ['flightdeck_pg_scopes', 'flightdeck_pg_channels', 'flightdeck_pg_messages',
      'flightdeck_pg_threads', 'flightdeck_pg_tasks', 'flightdeck_pg_docs', 'flightdeck_pg_files',
      'flightdeck_pg_file_versions', 'flightdeck_pg_notifications', 'learning_plans']) {
      const [row] = await sql`SELECT to_regclass(${table})::text AS present`;
      expect(row.present).toBeNull();
    }
    const [actor] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES('fixture-owner','human') RETURNING id`;
    const [workspace] = await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,
      workspace_owner_npub,name,created_by_actor_id) VALUES('fixture-service','fixture-workspace','fixture-owner',
      'Independent workspace',${actor.id}) RETURNING *`;
    expect(workspace.app_npub).toBeNull();
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role)
      VALUES(${workspace.id},${actor.id},'owner')`;
    await ensureRuntimeSchema(sql);
    const [retained] = await sql`SELECT * FROM flightdeck_pg_workspaces WHERE id=${workspace.id}`;
    expect(retained.name).toBe('Independent workspace');
    expect(retained.app_npub).toBeNull();
    expect(await sql`SELECT * FROM workspace_apps`).toHaveLength(0);
    expect(await sql`SELECT * FROM flightdeck_pg_groups`).toHaveLength(0);
  });

  test('a domain table cannot silently switch a core database into legacy bootstrap', async () => {
    await sql`CREATE TABLE flightdeck_pg_messages(id uuid PRIMARY KEY)`;
    await expect(ensureRuntimeSchema(sql)).rejects.toThrow('core_legacy_schema_conflict');
    const [row] = await sql`SELECT to_regclass('flightdeck_pg_tasks')::text AS present`;
    expect(row.present).toBeNull();
    await sql`DROP TABLE flightdeck_pg_messages`;
  });

  test('partial legacy schema fails closed rather than installing missing app data', async () => {
    await sql`DROP TABLE nstack_core_installation`;
    await sql`CREATE TABLE flightdeck_pg_messages(id uuid PRIMARY KEY)`;
    await expect(ensureRuntimeSchema(sql)).rejects.toThrow('partial_legacy_schema_requires_recovery');
    for (const table of ['flightdeck_pg_scopes','flightdeck_pg_channels','flightdeck_pg_tasks','flightdeck_pg_docs','flightdeck_pg_files']) {
      await sql.unsafe(`CREATE TABLE ${table}(id uuid PRIMARY KEY)`);
    }
    expect(await isLegacyDomainInstalled(sql)).toBe(true);
  });
});

describe.skipIf(!fixture)('shipped migration command compatibility on disposable PostgreSQL', () => {
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const names: string[] = [];
  const connections: ReturnType<typeof postgres>[] = [];
  const database = async () => {
    const name = 'core_fixture_command_' + randomUUID().replaceAll('-', '');
    await admin.unsafe(`CREATE DATABASE "${name}"`); names.push(name);
    const url = new URL(base); url.pathname = '/' + name;
    const sql = postgres(url.toString(), { max: 2, onnotice: () => {} }); connections.push(sql);
    return { name, sql };
  };
  const migrate = async (name: string) => {
    const child = Bun.spawn(['bun', 'run', 'db:init'], { env: { ...process.env,
      DB_HOST: base.hostname, DB_PORT: base.port, DB_USER: decodeURIComponent(base.username), DB_PASSWORD: decodeURIComponent(base.password), DB_NAME: name,
    }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(status, err + out.slice(-3000)).toBe(0);
    return out;
  };
  afterAll(async () => {
    await Promise.all(connections.map(sql => sql.end()));
    for (const name of names) await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.end();
  });

  test('partial application data outside primary sentinels cannot become a core installation', async () => {
    const { sql } = await database();
    await sql`CREATE TABLE flightdeck_pg_threads(id uuid PRIMARY KEY, body text)`;
    await sql`INSERT INTO flightdeck_pg_threads VALUES(${randomUUID()},'Retain partial installation evidence')`;
    await expect(ensureRuntimeSchema(sql)).rejects.toThrow('partial_legacy_schema_requires_recovery');
    const [marker] = await sql`SELECT to_regclass('public.nstack_core_installation')::text AS present`;
    expect(marker.present).toBeNull();
    expect(await sql`SELECT body FROM flightdeck_pg_threads`).toEqual([{ body: 'Retain partial installation evidence' }]);
  });

  test('default db:init creates core only and repeats without app bootstrap', async () => {
    const { name, sql } = await database();
    expect(await migrate(name)).toContain('NStack core migrations complete; no application installed.');
    expect(await migrate(name)).toContain('NStack core migrations complete; no application installed.');
    const tables = await sql`SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`;
    const names = tables.map(row => row.tablename);
    expect(names).toContain('nstack_core_installation');
    expect(names).toContain('flightdeck_pg_workspaces');
    for (const table of ['flightdeck_pg_scopes','flightdeck_pg_channels','flightdeck_pg_messages','flightdeck_pg_tasks','flightdeck_pg_docs','flightdeck_pg_files']) expect(names).not.toContain(table);
    expect(await sql`SELECT * FROM workspace_apps`).toHaveLength(0);
  }, 30_000);

  test('existing domain installation keeps canonical task and comment rows after db:init', async () => {
    const { name, sql } = await database();
    const { readFileSync } = await import('node:fs');
    const { splitSqlStatements } = await import('../src/schema/sql-statements');
    const source = readFileSync(new URL('../src/schema/001_init.sql', import.meta.url), 'utf8');
    for (const statement of splitSqlStatements(source)) await sql.unsafe(statement);
    await ensureRuntimeSchema(sql);
    const [actor] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES('legacy-fixture-owner','human') RETURNING id`;
    const [workspace] = await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id)
      VALUES('legacy-service','legacy-workspace','legacy-fixture-owner','legacy-app','Preserved workspace',${actor.id}) RETURNING id`;
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace.id},${actor.id},'owner')`;
    const [scope] = await sql`INSERT INTO flightdeck_pg_scopes(workspace_id,name,kind,created_by_actor_id) VALUES(${workspace.id},'Preserved scope','project',${actor.id}) RETURNING id`;
    const [channel] = await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,created_by_actor_id) VALUES(${workspace.id},${scope.id},'Preserved channel',${actor.id}) RETURNING id`;
    const [task] = await sql`INSERT INTO flightdeck_pg_tasks(workspace_id,scope_id,channel_id,title,description,created_by_actor_id,updated_by_actor_id)
      VALUES(${workspace.id},${scope.id},${channel.id},'Canonical task','Keep this body',${actor.id},${actor.id}) RETURNING id`;
    const [comment] = await sql`INSERT INTO flightdeck_pg_task_comments(workspace_id,scope_id,channel_id,task_id,body,created_by_actor_id,updated_by_actor_id)
      VALUES(${workspace.id},${scope.id},${channel.id},${task.id},'Keep the discussion',${actor.id},${actor.id}) RETURNING id`;
    expect(await isLegacyDomainInstalled(sql)).toBe(true);
    expect(await migrate(name)).toContain('Migrations complete.');
    const [preserved] = await sql`SELECT t.id,t.title,t.description,c.id AS comment_id,c.body FROM flightdeck_pg_tasks t JOIN flightdeck_pg_task_comments c ON c.task_id=t.id WHERE t.id=${task.id}`;
    expect(preserved).toMatchObject({ id: task.id, title: 'Canonical task', description: 'Keep this body', comment_id: comment.id, body: 'Keep the discussion' });
    const [marker] = await sql`SELECT to_regclass('public.nstack_core_installation')::text AS present`;
    expect(marker.present).toBeNull();
  }, 90_000);
});
