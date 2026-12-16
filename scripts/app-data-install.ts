import postgres from 'postgres';
import { readFileSync } from 'fs';
// Explicit release operation; never load .env or provision roles at request startup.
const url=process.env.NSTACK_APP_DATA_INSTALL_URL;
if(!url) throw new Error('Set NSTACK_APP_DATA_INSTALL_URL to the reviewed target database');
const sql=postgres(url,{max:1,onnotice:()=>{}});
try {
 await sql.begin(async tx=>{
  await tx.unsafe(`DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='nstack_app_owner') THEN CREATE ROLE nstack_app_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='nstack_app_runtime') THEN CREATE ROLE nstack_app_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF;
  END $$`);
  const [db]=await tx`SELECT current_database() AS name`;
  await tx.unsafe(`GRANT CREATE ON DATABASE "${db.name.replaceAll('"','""')}" TO nstack_app_owner`);
  const [coreMarker]=await tx`SELECT to_regclass('public.nstack_core_installation')::text AS present`;
  const core=Boolean(coreMarker?.present);
  if(core) await tx.unsafe(readFileSync(new URL('../src/app-data/resource-storage.sql',import.meta.url),'utf8'));
  await tx.unsafe(readFileSync(new URL('../src/schema/resource-uploads.sql',import.meta.url),'utf8'));
  const authority=core?['flightdeck_pg_workspaces','flightdeck_pg_actors','flightdeck_pg_workspace_memberships','flightdeck_pg_groups','flightdeck_pg_group_memberships','flightdeck_pg_group_edges','nstack_app_resources','nstack_app_resource_grants']:['flightdeck_pg_workspaces','flightdeck_pg_actors','flightdeck_pg_workspace_memberships','flightdeck_pg_channels','flightdeck_pg_scopes','flightdeck_pg_permission_grants','flightdeck_pg_permission_definitions','flightdeck_pg_groups','flightdeck_pg_group_memberships','flightdeck_pg_group_edges','flightdeck_pg_daily_scope_agent_access','workspace_apps'];
  await tx.unsafe(`GRANT SELECT ON ${authority.join(',')} TO nstack_app_owner,nstack_app_runtime`);
  await tx.unsafe(`GRANT SELECT,INSERT,UPDATE,DELETE ON flightdeck_pg_record_clock,flightdeck_pg_record_journal,flightdeck_pg_record_current,flightdeck_pg_record_heads TO nstack_app_owner`);
  await tx.unsafe(`GRANT SELECT ON flightdeck_pg_record_clock,flightdeck_pg_record_journal,flightdeck_pg_record_current TO nstack_app_runtime`);
  for(const t of ['flightdeck_pg_record_current','flightdeck_pg_record_journal']) {
   await tx.unsafe(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS app_npub text,ADD COLUMN IF NOT EXISTS logical_table text,ADD COLUMN IF NOT EXISTS canonical_key jsonb,ADD COLUMN IF NOT EXISTS acl_context jsonb`);
   await tx.unsafe(`CREATE INDEX IF NOT EXISTS ${t}_app_data ON ${t}(workspace_id,app_npub,${t.endsWith('journal')?'position':'logical_table,id'}) WHERE app_npub IS NOT NULL`);
  }
  await tx.unsafe(`CREATE SCHEMA IF NOT EXISTS nstack_app AUTHORIZATION nstack_app_owner;
   CREATE OR REPLACE FUNCTION nstack_app.standard_execution_workspace(w uuid) RETURNS boolean
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   BEGIN
     IF to_regclass('public.flightdeck_pg_e1_workspace_state') IS NULL THEN RETURN false; END IF;
     RETURN NOT EXISTS (SELECT FROM public.flightdeck_pg_e1_workspace_state WHERE workspace_id=w);
   END $fn$;
   REVOKE ALL ON FUNCTION nstack_app.standard_execution_workspace(uuid) FROM PUBLIC;
   GRANT EXECUTE ON FUNCTION nstack_app.standard_execution_workspace(uuid) TO nstack_app_owner,nstack_app_runtime;
   CREATE OR REPLACE FUNCTION nstack_app.lock_authority() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$ BEGIN LOCK TABLE ${authority.map(t=>'public.'+t).join(',')} IN SHARE MODE; END $fn$;
   REVOKE ALL ON FUNCTION nstack_app.lock_authority() FROM PUBLIC;
   GRANT EXECUTE ON FUNCTION nstack_app.lock_authority() TO nstack_app_owner,nstack_app_runtime`);
  // Delegation changes must advance access_revision like grants so sync clients discard delegated rows.
  if(!core) await tx.unsafe(`DROP TRIGGER IF EXISTS fd_record_reset ON flightdeck_pg_daily_scope_agent_access;
   CREATE TRIGGER fd_record_reset AFTER INSERT OR UPDATE OR DELETE ON flightdeck_pg_daily_scope_agent_access FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_record_reset()`);
  await tx.unsafe(readFileSync(new URL('../src/app-data/schema.sql',import.meta.url),'utf8'));
  await tx.unsafe(readFileSync(new URL('../src/app-data/revision-history.sql',import.meta.url),'utf8'));
  await tx.unsafe(readFileSync(new URL('../src/app-data/manage-policy.sql',import.meta.url),'utf8'));
  await tx.unsafe(readFileSync(new URL('../src/app-data/edit-sessions.sql',import.meta.url),'utf8'));
  await tx.unsafe(readFileSync(new URL('../src/app-data/execution.sql',import.meta.url),'utf8'));
 });
 console.log('App Data schema installed; login credentials and runtime activation are separate operations.');
} finally {await sql.end();}
