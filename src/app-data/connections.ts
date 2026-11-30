import postgres from 'postgres';
import { fail } from './manifest';
let runtime:ReturnType<typeof postgres>|undefined,provisioner:ReturnType<typeof postgres>|undefined;
export type Db=ReturnType<typeof postgres>;
export function connection(ddl=false):Db {
  const url=process.env[ddl?'NSTACK_APP_DATA_PROVISIONER_URL':'NSTACK_APP_DATA_RUNTIME_URL'];
  if(!url) fail('app_data_not_configured',503);
  if(ddl) return provisioner??=postgres(url!,{max:3,onnotice:()=>{}});
  return runtime??=postgres(url!,{max:10,onnotice:()=>{}});
}
export async function verifyRole(sql:Db,ddl=false) {
  const [r]=await sql`SELECT current_user AS name,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=current_user`;
  if(!r||r.rolsuper||r.rolbypassrls||r.rolcreaterole||r.rolcreatedb||r.name!==(ddl?'nstack_app_owner':'nstack_app_runtime')) fail('app_data_unsafe_role',503);
  if(!ddl) {
    const [privileges]=await sql`SELECT pg_has_role(current_user,'nstack_app_owner','MEMBER') AS owner_member,has_table_privilege(current_user,'public.flightdeck_pg_workspaces','INSERT,UPDATE,DELETE,TRUNCATE') AS platform_writer`;
    if(privileges.owner_member||privileges.platform_writer) fail('app_data_unsafe_runtime_privileges',503);
    const [bad]=await sql`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND n.nspname NOT IN ('pg_catalog','information_schema') LIMIT 1`;
    if(bad) fail('app_data_runtime_owns_tables',503);
  }
}
export async function closeAppData(){await runtime?.end();await provisioner?.end();runtime=undefined;provisioner=undefined;}
