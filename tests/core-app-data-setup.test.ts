import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setupCoreAppData, loadCoreAppData } from '../src/installation/core-app-data-setup';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';

const fixture = process.env.CORE_APP_DATA_SETUP_FIXTURE_URL;
if (fixture) {
  const url = new URL(fixture);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/core_setup_fixture') throw new Error('Core setup tests require a separate task-owned local core_setup_fixture cluster');
}

describe.skipIf(!fixture)('generic App Data infrastructure setup on fresh core', () => {
  const sql = postgres(fixture ?? 'postgres://localhost:1/core_setup_fixture', { max: 3, onnotice: () => {} });
  const directories: string[] = [];
  let directory: string;
  let ownsRoles = false;
  const filename = 'core-app-data-credentials.json';
  const freshDirectory = async () => { const path = await mkdtemp(join(tmpdir(), 'nstack-core-setup-test-')); directories.push(path); return path; };
  const roleState = async () => sql`SELECT rolname,rolpassword,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolcanlogin FROM pg_authid WHERE rolname IN ('nstack_app_owner','nstack_app_runtime') ORDER BY rolname`;
  beforeAll(async () => {
    if ((await roleState()).length) throw new Error('Separate core setup fixture must start without App Data roles');
    ownsRoles = true;
    await ensureRuntimeSchema(sql); directory = await freshDirectory();
  });
  afterAll(async () => {
    if (ownsRoles) {
      for (const role of ['nstack_app_runtime', 'nstack_app_owner']) {
        const [present] = await sql`SELECT 1 FROM pg_roles WHERE rolname=${role}`;
        if (present) { await sql.unsafe(`DROP OWNED BY ${role} CASCADE`); await sql.unsafe(`DROP ROLE ${role}`); }
      }
    }
    await sql.end(); for (const path of directories) await rm(path, { recursive: true, force: true });
  });

  test('unowned existing roles are refused before credentials or another role are created', async () => {
    await sql.unsafe('CREATE ROLE nstack_app_owner NOLOGIN');
    await expect(setupCoreAppData(directory, fixture!)).rejects.toThrow('cannot be adopted');
    expect(await sql`SELECT 1 FROM pg_roles WHERE rolname='nstack_app_runtime'`).toHaveLength(0);
    await expect(readFile(join(directory, filename))).rejects.toThrow();
    await sql.unsafe('DROP ROLE nstack_app_owner');
  });

  test('creates only generic restricted roles and schemas with durable private credentials', async () => {
    const result = await setupCoreAppData(directory, fixture!);
    expect((await stat(join(directory, filename))).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await readFile(join(directory, filename), 'utf8'));
    expect(saved.version).toBe(1); expect(saved.ownerPassword).not.toBe(saved.runtimePassword);
    for (const [name, value] of Object.entries(result)) {
      const url = new URL(value);
      expect(url.username).toBe(name.includes('PROVISIONER') ? 'nstack_app_owner' : 'nstack_app_runtime');
      expect(url.password).toBe(name.includes('PROVISIONER') ? saved.ownerPassword : saved.runtimePassword);
      expect(url.search).toBe(''); expect(url.hash).toBe('');
    }
    const roles = await roleState(); expect(roles).toHaveLength(2);
    for (const role of roles) {
      expect(role.rolcanlogin).toBe(true);
      expect(role.rolsuper || role.rolbypassrls || role.rolcreatedb || role.rolcreaterole || role.rolinherit || role.rolreplication).toBe(false);
    }
    expect(await sql`SELECT * FROM workspace_apps`).toHaveLength(0);
    expect(await sql`SELECT * FROM nstack_app.registrations`).toHaveLength(0);
    expect(await sql`SELECT * FROM nstack_app.manifests`).toHaveLength(0);
    for (const name of ['flightdeck_pg_scopes','flightdeck_pg_channels','flightdeck_pg_messages','flightdeck_pg_tasks','flightdeck_pg_docs','flightdeck_pg_files']) {
      const [table] = await sql`SELECT to_regclass(${name})::text AS present`; expect(table.present).toBeNull();
    }
  }, 30_000);

  test('repeat and concurrent starts restore exact credentials without password rotation or app installation', async () => {
    const before = await readFile(join(directory, filename), 'utf8'), roles = await roleState();
    const loaded = await loadCoreAppData(directory, fixture!);
    const [a, b] = await Promise.all([setupCoreAppData(directory, fixture!), setupCoreAppData(directory, fixture!)]);
    expect(a).toEqual(loaded); expect(b).toEqual(loaded);
    expect(await readFile(join(directory, filename), 'utf8')).toBe(before);
    const after = await roleState(); expect(after.every((role, index) => role.rolpassword === roles[index]!.rolpassword)).toBe(true);
    expect(await sql`SELECT * FROM nstack_app.registrations`).toHaveLength(0);
  }, 30_000);

  test('interrupted infrastructure schema installation resumes with the existing owned roles and credentials', async () => {
    const before = await readFile(join(directory, filename), 'utf8'), roles = await roleState();
    expect(await sql`SELECT * FROM nstack_app.registrations`).toHaveLength(0);
    // Disposable fixture only: recreate the boundary after roles committed but
    // before the generic schema installer committed. No application exists.
    await sql.unsafe('DROP SCHEMA nstack_app CASCADE');
    await setupCoreAppData(directory, fixture!);
    expect(await readFile(join(directory, filename), 'utf8')).toBe(before);
    const after = await roleState(); expect(after.every((role, index) => role.rolpassword === roles[index]!.rolpassword)).toBe(true);
    expect(await sql`SELECT * FROM nstack_app.registrations`).toHaveLength(0);
    expect(await sql`SELECT * FROM nstack_app.manifests`).toHaveLength(0);
  }, 30_000);

  test('URL options are not forwarded to role connections and a different target cannot reuse credentials', async () => {
    const result = await loadCoreAppData(directory, fixture! + '?options=-crole%3Dpostgres');
    expect(new URL(result.NSTACK_APP_DATA_RUNTIME_URL).search).toBe('');
    const before = await readFile(join(directory, filename), 'utf8');
    const otherTarget = new URL(fixture!); otherTarget.pathname = '/other_core_setup_fixture';
    await expect(loadCoreAppData(directory, otherTarget.toString())).rejects.toThrow('binding mismatch');
    expect(await readFile(join(directory, filename), 'utf8')).toBe(before);
  });

  test('corrupt or replaced credentials fail closed without regeneration or role repair', async () => {
    const path = join(directory, filename), original = await readFile(path, 'utf8'), roles = await roleState();
    try {
      await writeFile(path, '{broken', { mode: 0o600 });
      await expect(setupCoreAppData(directory, fixture!)).rejects.toThrow('Invalid protected');
      expect(await readFile(path, 'utf8')).toBe('{broken');
      const replaced = { ...JSON.parse(original), runtimePassword: randomBytes(32).toString('hex') };
      await writeFile(path, JSON.stringify(replaced), { mode: 0o600 });
      await expect(setupCoreAppData(directory, fixture!)).rejects.toThrow('refusing credential rotation');
      const after = await roleState(); expect(after.every((role, index) => role.rolpassword === roles[index]!.rolpassword)).toBe(true);
    } finally { await writeFile(path, original, { mode: 0o600 }); }
  }, 30_000);

  test('unsafe existing roles are refused without downgrading privileges or changing passwords', async () => {
    const before = await roleState();
    try {
      await sql.unsafe('ALTER ROLE nstack_app_runtime SUPERUSER');
      await expect(setupCoreAppData(directory, fixture!)).rejects.toThrow('Unsafe or unowned');
      const [runtime] = await sql`SELECT rolsuper FROM pg_roles WHERE rolname='nstack_app_runtime'`; expect(runtime.rolsuper).toBe(true);
      const after = await roleState(); expect(after.every((role, index) => role.rolpassword === before[index]!.rolpassword)).toBe(true);
    } finally { await sql.unsafe('ALTER ROLE nstack_app_runtime NOSUPERUSER'); }
  });

  test('lost protected directory does not authorize adoption of existing engine roles', async () => {
    const replacement = await freshDirectory(), before = await roleState();
    await expect(setupCoreAppData(replacement, fixture!)).rejects.toThrow('cannot be adopted');
    await expect(readFile(join(replacement, filename))).rejects.toThrow();
    const after = await roleState(); expect(after.every((role, index) => role.rolpassword === before[index]!.rolpassword)).toBe(true);
  });

  test('legacy or partial installations are refused before credentials are created', async () => {
    const blocked = await freshDirectory();
    try {
      await sql`CREATE TABLE flightdeck_pg_threads(id uuid PRIMARY KEY)`;
      await expect(setupCoreAppData(blocked, fixture!)).rejects.toThrow('core_legacy_schema_conflict');
      await expect(readFile(join(blocked, filename))).rejects.toThrow();
    } finally { await sql`DROP TABLE flightdeck_pg_threads`; }
  });
});
