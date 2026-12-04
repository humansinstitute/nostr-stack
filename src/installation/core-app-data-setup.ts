import postgres from 'postgres';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeOnce } from './bootstrap';
import { isLegacyDomainInstalled } from '../schema/core-schema';
import { verifyRole } from '../app-data/connections';

const filename = 'core-app-data-credentials.json';
const roles = ['nstack_app_owner', 'nstack_app_runtime'] as const;
type Db = ReturnType<typeof postgres>;
interface Credentials { version: 1; target: string; operation: string; ownerPassword: string; runtimePassword: string }
export interface CoreAppDataEnvironment { NSTACK_APP_DATA_PROVISIONER_URL: string; NSTACK_APP_DATA_RUNTIME_URL: string }
function targetUrl(value: string) {
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname === '/') throw new Error('PostgreSQL target required');
  // Configuration may not smuggle a privileged startup role into either login.
  url.search = ''; url.hash = '';
  return url;
}
function binding(url: URL) { return url.host + url.pathname; }
function roleUrl(target: string, role: string, password: string) {
  const url = targetUrl(target); url.username = role; url.password = password;
  return url.toString();
}
async function privateDirectory(directory: string) {
  if (!isAbsolute(directory) || directory === '/') throw new Error('Private absolute setup directory required');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error('Setup directory must be private');
}
async function readCredentials(directory: string, target: string): Promise<Credentials | null> {
  const path = join(directory, filename);
  let info;
  try { info = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.size > 4096) throw new Error('Invalid protected core App Data credentials');
  let saved: Credentials;
  try { saved = JSON.parse(await readFile(path, 'utf8')); } catch { throw new Error('Invalid protected core App Data credentials'); }
  if (!saved || Object.keys(saved).sort().join(',') !== 'operation,ownerPassword,runtimePassword,target,version'
    || saved.version !== 1 || saved.target !== binding(targetUrl(target))
    || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(saved.operation)
    || !/^[a-f0-9]{64}$/.test(saved.ownerPassword) || !/^[a-f0-9]{64}$/.test(saved.runtimePassword)
    || saved.ownerPassword === saved.runtimePassword) throw new Error('Core App Data credential binding mismatch; refusing regeneration');
  return saved;
}
function environment(target: string, saved: Credentials): CoreAppDataEnvironment {
  return { NSTACK_APP_DATA_PROVISIONER_URL: roleUrl(target, 'nstack_app_owner', saved.ownerPassword),
    NSTACK_APP_DATA_RUNTIME_URL: roleUrl(target, 'nstack_app_runtime', saved.runtimePassword) };
}
/** Read protected credentials without changing roles, grants or schema. */
export async function loadCoreAppData(directory: string, target: string): Promise<CoreAppDataEnvironment> {
  await privateDirectory(directory);
  const saved = await readCredentials(directory, target);
  if (!saved) throw new Error('Core App Data credentials are absent');
  return environment(target, saved);
}
function ownership(saved: Credentials) { return JSON.stringify({ contract: 'nstack-core-app-data-v1', target: saved.target, operation: saved.operation }); }
async function validateRoles(sql: Db, saved: Credentials, allowMissing = false) {
  for (const role of roles) {
    const [row] = await sql`SELECT oid,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolinherit,rolreplication,rolcanlogin,shobj_description(oid,'pg_authid') AS owner FROM pg_roles WHERE rolname=${role}`;
    if (!row && allowMissing) continue;
    if (!row || row.owner !== ownership(saved) || !row.rolcanlogin || row.rolsuper || row.rolcreatedb || row.rolcreaterole || row.rolbypassrls || row.rolinherit || row.rolreplication) throw new Error('Unsafe or unowned core App Data role; refusing repair');
    const [membership] = await sql`SELECT 1 FROM pg_auth_members WHERE member=${row.oid}`;
    const allowed = role === 'nstack_app_owner' ? ['flightdeck_pg_record_clock','flightdeck_pg_record_current','flightdeck_pg_record_journal','flightdeck_pg_record_heads'] : [];
    const [writer] = await sql`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p') AND NOT c.relname=ANY(${allowed}::text[])
        AND has_table_privilege(${role},c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') LIMIT 1`;
    if (membership || writer) throw new Error('Unsafe core App Data privileges; refusing repair');
  }
}
/** Fresh core infrastructure only. No app identity, registration, manifest or
 * release bundle is loaded. Existing legacy installations use their own recovery.
 * Credentials and role ownership survive interruptions; existing unowned roles
 * are never adopted, reconfigured or given new passwords. */
export async function setupCoreAppData(directory: string, target: string): Promise<CoreAppDataEnvironment> {
  await privateDirectory(directory);
  const url = targetUrl(target);
  const sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
  let provisioner: Db | undefined, runtime: Db | undefined;
  try {
    await sql`SELECT pg_advisory_lock(hashtextextended('nstack:core-app-data-setup:v1', 0))`;
    const [marker] = await sql`SELECT to_regclass('public.nstack_core_installation')::text AS present`;
    if (!marker?.present || await isLegacyDomainInstalled(sql)) throw new Error('Core App Data setup requires a verified core installation');
    let saved = await readCredentials(directory, target);
    if (!saved) {
      const [existing] = await sql`SELECT 1 FROM pg_roles WHERE rolname=ANY(${[...roles]}::text[])`;
      const [schema] = await sql`SELECT 1 FROM pg_namespace WHERE nspname='nstack_app'`;
      if (existing || schema) throw new Error('Existing App Data infrastructure cannot be adopted by core setup');
      await writeOnce(join(directory, filename), JSON.stringify({ version: 1, target: binding(url), operation: randomUUID(),
        ownerPassword: randomBytes(32).toString('hex'), runtimePassword: randomBytes(32).toString('hex') }));
      saved = await readCredentials(directory, target);
      if (!saved) throw new Error('Core App Data credentials were not persisted');
    }
    await validateRoles(sql, saved, true);
    const owned = saved;
    // Transactional CREATE ROLE + ownership evidence. A crash cannot leave a role
    // without its marker; a repeat never ALTERs existing role attributes/passwords.
    await sql.begin(async tx => {
      for (const role of roles) {
        const [existing] = await tx`SELECT 1 FROM pg_roles WHERE rolname=${role}`;
        if (existing) continue;
        const password = role === 'nstack_app_owner' ? owned.ownerPassword : owned.runtimePassword;
        await tx.unsafe(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION PASSWORD '${password}'`);
        await tx.unsafe(`COMMENT ON ROLE ${role} IS '${ownership(owned).replaceAll("'", "''")}'`);
      }
    });
    await validateRoles(sql, saved);
    const [schemaOwner] = await sql`SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname='nstack_app'`;
    if (schemaOwner && schemaOwner.owner !== 'nstack_app_owner') throw new Error('Unowned App Data schema; refusing repair');
    const child = Bun.spawn([process.execPath, fileURLToPath(new URL('../../scripts/app-data-install.ts', import.meta.url))], {
      env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: url.toString() }, stdout: 'ignore', stderr: 'ignore',
    });
    if (await child.exited !== 0) throw new Error('Core App Data infrastructure installation failed; retained credentials allow recovery');
    await validateRoles(sql, saved);
    const result = environment(target, saved);
    provisioner = postgres(result.NSTACK_APP_DATA_PROVISIONER_URL, { max: 1, onnotice: () => {} });
    runtime = postgres(result.NSTACK_APP_DATA_RUNTIME_URL, { max: 1, onnotice: () => {} });
    try { await verifyRole(provisioner, true); await verifyRole(runtime); }
    catch { throw new Error('Core App Data role login verification failed; refusing credential rotation'); }
    return result;
  } finally {
    await provisioner?.end(); await runtime?.end(); await sql.end();
  }
}
