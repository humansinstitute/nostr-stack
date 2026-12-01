import postgres from 'postgres';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeOnce } from './bootstrap';
import release from './ambulando-app-data.release.v5.2.json';

const credentialsFile = 'app-data-credentials.json';
const markerFile = 'app-data-initialized.json';

export function appDataUrl(base: string, role: string, password: string) {
  const url = new URL(base);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('PostgreSQL target required');
  url.username = role;
  url.password = password;
  // A caller cannot smuggle a privileged startup role through connection options.
  url.search = '';
  url.hash = '';
  return url.toString();
}

export async function loadCaproverAppData(directory: string, target: string) {
  const saved = JSON.parse(await readFile(join(directory, credentialsFile), 'utf8'));
  const url = new URL(target);
  const binding = `${url.host}${url.pathname}`;
  if (saved.version !== 1 || saved.target !== binding
    || !/^[a-f0-9]{64}$/.test(saved.ownerPassword) || !/^[a-f0-9]{64}$/.test(saved.runtimePassword)
    || saved.ownerPassword === saved.runtimePassword) throw new Error('Invalid App Data credentials; refusing regeneration');
  return {
    NSTACK_APP_DATA_PROVISIONER_URL: appDataUrl(target, 'nstack_app_owner', saved.ownerPassword),
    NSTACK_APP_DATA_RUNTIME_URL: appDataUrl(target, 'nstack_app_runtime', saved.runtimePassword),
  };
}


/** Shared with explicit offline recovery; performs no grants or credential mutation. */
export async function validateCaproverAppDataRoles(sql: ReturnType<typeof postgres>) {
  for (const role of ['nstack_app_owner', 'nstack_app_runtime']) {
    const [r] = await sql`SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolinherit,rolreplication FROM pg_roles WHERE rolname=${role}`;
    const [membership] = await sql`SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=${role})`;
    const allowed = role === 'nstack_app_owner'
      ? ['flightdeck_pg_record_clock','flightdeck_pg_record_journal','flightdeck_pg_record_current','flightdeck_pg_record_heads'] : [];
    const [writer] = await sql`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p') AND NOT c.relname=ANY(${allowed}::text[])
        AND has_table_privilege(${role},c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') LIMIT 1`;
    if (!r || r.rolsuper || r.rolcreatedb || r.rolcreaterole || r.rolbypassrls || r.rolinherit || r.rolreplication || membership || writer)
      throw new Error('Unsafe App Data role; refusing repair');
  }
}

/** Explicit NEW-install operator step, before serving requests; never an endpoint or an upgrade path. */
export async function setupCaproverAppData(directory: string, target: string, owner: string, app: string, operator: string,
  checkpoint: (step: string) => Promise<void> = async () => {}) {
  if (!owner || !app || !operator || operator === owner) throw new Error('Distinct installation operator required');
  const sql = postgres(target, { max: 1, onnotice: () => {} });
  const { verifyRole, closeAppData } = await import('../app-data/connections');
  let ownerSql: ReturnType<typeof postgres> | undefined;
  let runtimeSql: ReturnType<typeof postgres> | undefined;
  let grantId = '';
  try {
    // Serializes repeated/concurrent starts on this database, including interrupted setup recovery.
    await sql`SELECT pg_advisory_lock(hashtextextended('nstack:fresh-app-data', 9))`;
    let marker: string | null = null;
    try { marker = await readFile(join(directory, markerFile), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const prior = marker === null ? null : JSON.parse(marker);
    const workspaces = prior
      ? await sql`SELECT id,workspace_owner_npub,app_npub FROM flightdeck_pg_workspaces WHERE id=${prior.workspace}`
      : await sql`SELECT id,workspace_owner_npub,app_npub FROM flightdeck_pg_workspaces`;
    if (workspaces.length !== 1 || workspaces[0]!.workspace_owner_npub !== owner || workspaces[0]!.app_npub !== app)
      throw new Error('Fresh App Data setup requires the configured owner workspace');
    const workspace = workspaces[0]!.id as string;
    const expected = JSON.stringify({ version: 1, workspace, owner, app, operator, checksum: release.checksum });
    if (marker !== null && marker !== expected) throw new Error('App Data installation changed; explicit adoption required');
    if (!marker) {
      const [history] = await sql`SELECT count(*)::int AS n FROM flightdeck_pg_resource_view_states WHERE workspace_id=${workspace}`;
      if (history!.n !== 0) throw new Error('Fresh setup refuses existing typed read-position history');
    }
    let hasCredentials = true;
    try { await readFile(join(directory, credentialsFile)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; hasCredentials = false; }
    if (!hasCredentials) {
      const [existing] = await sql`SELECT 1 FROM pg_roles WHERE rolname IN ('nstack_app_owner','nstack_app_runtime')`;
      if (existing || marker) throw new Error('Existing App Data installation cannot be adopted by fresh setup');
      const url = new URL(target);
      await writeOnce(join(directory, credentialsFile), JSON.stringify({ version: 1, target: `${url.host}${url.pathname}`,
        ownerPassword: randomBytes(32).toString('hex'), runtimePassword: randomBytes(32).toString('hex'), grantId: randomUUID() }));
    }
    const credentials = await loadCaproverAppData(directory, target);
    Object.assign(process.env, credentials);
    const saved = JSON.parse(await readFile(join(directory, credentialsFile), 'utf8'));
    grantId = saved.grantId;
    if (!/^[a-f0-9-]{36}$/.test(grantId)) throw new Error('Invalid persisted setup grant');
    if (!marker) {
      const child = Bun.spawn(['bun', 'scripts/app-data-install.ts'], {
        env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: target }, stdout: 'ignore', stderr: 'ignore',
      });
      if (await child.exited !== 0) throw new Error('Fresh App Data schema installation failed; details withheld');
    }
    await validateCaproverAppDataRoles(sql);
    if (!marker) {
      for (const role of ['nstack_app_owner', 'nstack_app_runtime']) {
        const password = role === 'nstack_app_owner' ? saved.ownerPassword : saved.runtimePassword;
        await sql.unsafe(`ALTER ROLE ${role} LOGIN NOINHERIT PASSWORD '${password}'`);
      }
    }
    ownerSql = postgres(credentials.NSTACK_APP_DATA_PROVISIONER_URL, { max: 1, onnotice: () => {} });
    runtimeSql = postgres(credentials.NSTACK_APP_DATA_RUNTIME_URL, { max: 1, onnotice: () => {} });
    await verifyRole(ownerSql, true);
    await verifyRole(runtimeSql);
    if (!marker) {
      const [actor] = await sql`SELECT a.id FROM flightdeck_pg_actors a JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id
        WHERE m.workspace_id=${workspace} AND a.npub=${operator} AND a.kind='agent'`;
      if (!actor) throw new Error('Configured installation agent is not a workspace member');
      const { ensureWorkspaceAppRegistration } = await import('../services/workspace-apps');
      const registration = await ensureWorkspaceAppRegistration(owner, app, {
        appName: 'Ambulando', capabilities: [], createdByNpub: operator,
      }, sql);
      if (!registration.app.enabled) throw new Error('Existing app registration disabled; refusing reactivation');
      // Recover this installation's exact temporary grant after interruption; never touch unrelated grants.
      const [existingGrant] = await sql`SELECT workspace_id,principal_actor_id,principal_type,resource_type,permission
        FROM flightdeck_pg_permission_grants WHERE id=${grantId}`;
      if (existingGrant && (existingGrant.workspace_id !== workspace || existingGrant.principal_actor_id !== actor.id
        || existingGrant.principal_type !== 'actor' || existingGrant.resource_type !== 'workspace'
        || existingGrant.permission !== 'workspace.manage')) throw new Error('Persisted setup grant mismatch');
      await sql`INSERT INTO flightdeck_pg_permission_grants(id,workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id)
        VALUES(${grantId},${workspace},'actor',${actor.id},'workspace','workspace.manage',${actor.id})
        ON CONFLICT(id) DO UPDATE SET revoked_at=NULL`;
      try {
        const service = await import('../app-data/service');
        const ctx = { workspace, app, actor: operator };
        await service.registration(ctx);
        await service.stage(ctx, { expected_manifest_version: 0, manifest: release.manifest });
        await checkpoint('staged');
        await service.approve(ctx, { manifest_version: 1 });
        await checkpoint('approved');
        // A fresh workspace has no imported history. Refuse to silently migrate an existing family.
        const [rows] = await sql`SELECT count(*)::int AS n FROM flightdeck_pg_resource_view_states WHERE workspace_id=${workspace}`;
        if (rows!.n !== 0) throw new Error('Fresh setup refuses existing typed read-position history');
        const { activateGenericFamily } = await import('../services/generic-family-compat');
        await activateGenericFamily(sql as never, { workspaceId: workspace, appNpub: app,
          expectedManifestChecksum: release.checksum, activatedBy: `installation:${operator}`, expectedImportedRows: 0 });
        await checkpoint('activated');
      } finally {
        await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=COALESCE(revoked_at,now()) WHERE id=${grantId}`;
      }
      await checkpoint('revoked');
      await writeOnce(join(directory, markerFile), expected);
    }
    const { resolveGenericFamilyAuthority } = await import('../services/generic-family-compat');
    const authority = await resolveGenericFamilyAuthority(sql as never, workspace);
    if (!authority || authority.appNpub !== app) throw new Error('Fresh generic authority verification failed');
    const [activeGrant] = await sql`SELECT 1 FROM flightdeck_pg_permission_grants WHERE id=${grantId} AND revoked_at IS NULL`;
    if (activeGrant) throw new Error('Installation grant still active');
    return credentials;
  } finally {
    await closeAppData();
    await ownerSql?.end();
    await runtimeSql?.end();
    await sql.end();
  }
}

export function caproverPlatformUrl() {
  const url = new URL('postgres://localhost');
  url.hostname = process.env.DB_HOST!;
  url.port = process.env.DB_PORT || '5432';
  url.pathname = '/' + process.env.DB_NAME!;
  url.username = process.env.DB_USER!;
  url.password = process.env.DB_PASSWORD!;
  return url.toString();
}

if (import.meta.main) {
  try {
    await setupCaproverAppData('/run/nstack', caproverPlatformUrl(), process.env.ADMIN_NPUB!, process.env.FD_PG_APP_NPUB!, process.env.FD_PG_SECOND_ACTOR_NPUB!);
    console.log('Fresh App Data ready; restricted roles verified and installation grant revoked.');
  } catch {
    console.error('Fresh App Data setup failed; credentials and database details withheld.');
    process.exitCode = 1;
  }
}
