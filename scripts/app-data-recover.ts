import postgres from 'postgres';

// Offline operator step after a --no-owner/--no-acl restore. Never run at startup.
// Restores only the engine's documented compiled namespaces, not arbitrary adopted tables.
const url = process.env.NSTACK_APP_DATA_RECOVERY_URL;
if (!url) throw new Error('Set NSTACK_APP_DATA_RECOVERY_URL to the isolated restored database');
const args = process.argv.slice(2);
const option = (name: string) => args[args.indexOf(name) + 1];
const confirm = args.includes('--confirm') ? option('--confirm') : undefined;
const platform = args.includes('--platform-role') ? option('--platform-role') : undefined;
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  const [db] = await sql`SELECT current_database() AS name`;
  if (confirm !== db!.name) throw new Error('--confirm must exactly name the isolated restored database; keep serving processes stopped');
  if (!platform) throw new Error('--platform-role must name the reviewed legacy connection role');
  const [present] = await sql`SELECT to_regclass('nstack_app.registrations') IS NOT NULL AS installed`;
  if (!present!.installed) throw new Error('No restored App Data registry; use app-data-install.ts for a new installation');
  await sql.begin(async tx => {
    await tx.unsafe(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nstack_app_owner') THEN CREATE ROLE nstack_app_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nstack_app_runtime') THEN CREATE ROLE nstack_app_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF;
    END $$`);
    const roles = await tx`SELECT rolname,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname IN ('nstack_app_owner','nstack_app_runtime')`;
    if (roles.some(r => r.rolsuper || r.rolbypassrls || r.rolcreatedb || r.rolcreaterole)) throw new Error('Unsafe existing engine role');
    const [member] = await tx`SELECT pg_has_role('nstack_app_runtime','nstack_app_owner','MEMBER') AS owns`;
    if (member!.owns) throw new Error('Runtime must not inherit engine owner');
    const registrations = await tx`SELECT schema_name FROM nstack_app.registrations`;
    const schemas = registrations.map(r => String(r.schema_name));
    if (schemas.some(s => !/^app_[a-f0-9]{40}$/.test(s))) throw new Error('Unexpected registered namespace; review restore manually');
    const [adopted] = await tx`SELECT 1 FROM nstack_app.bindings b JOIN nstack_app.registrations r USING(workspace_id,app_npub) WHERE b.schema_name<>r.schema_name LIMIT 1`;
    if (adopted) throw new Error('Adopted bindings require a separately reviewed ownership restore');
    for (const schema of ['nstack_app', ...schemas]) {
      await tx.unsafe(`ALTER SCHEMA ${quote(schema)} OWNER TO nstack_app_owner`);
      const tables = await tx`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=${schema} AND c.relkind IN ('r','p')`;
      for (const table of tables) await tx.unsafe(`ALTER TABLE ${quote(schema)}.${quote(table.relname)} OWNER TO nstack_app_owner`);
    }
    const functions = await tx`SELECT p.oid::regprocedure::text AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='nstack_app' AND p.proname<>'lock_authority'`;
    for (const fn of functions) await tx.unsafe(`ALTER FUNCTION ${fn.signature} OWNER TO nstack_app_owner`);
    // lock_authority deliberately retains the platform/admin owner: the restricted owner
    // has SELECT on authority tables and cannot itself take the required SHARE locks.
  });
  const installed = Bun.spawnSync(['bun', new URL('./app-data-install.ts', import.meta.url).pathname], {
    env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: url }, stdout: 'pipe', stderr: 'pipe',
  });
  if (installed.exitCode !== 0) throw new Error('Engine grant/function restoration failed: ' + installed.stderr.toString());
  await sql.begin(async tx => {
    const registrations = await tx`SELECT schema_name FROM nstack_app.registrations`;
    for (const r of registrations) await tx.unsafe(`REVOKE ALL ON ALL TABLES IN SCHEMA ${quote(r.schema_name)} FROM PUBLIC,nstack_app_runtime;
      GRANT USAGE ON SCHEMA ${quote(r.schema_name)} TO nstack_app_runtime,${quote(platform)};
      GRANT SELECT ON ALL TABLES IN SCHEMA ${quote(r.schema_name)} TO nstack_app_runtime,${quote(platform)}`);
    await tx.unsafe(`GRANT USAGE ON SCHEMA nstack_app TO ${quote(platform)};
      GRANT SELECT ON nstack_app.bindings,nstack_app.manifests,nstack_app.imports TO ${quote(platform)};
      GRANT SELECT ON flightdeck_pg_family_authority TO ${quote(platform)};
      GRANT EXECUTE ON FUNCTION nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean) TO ${quote(platform)}`);
  });
  console.log(JSON.stringify({ database: db!.name, recovered: true, login_credentials: 'not changed; configure restricted role credentials separately', authority_and_rows: 'preserved' }));
} finally { await sql.end(); }
