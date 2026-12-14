import { readFileSync } from 'node:fs';
import { getDb } from '../db';
import { managedAppStorageSql } from './managed-app-storage';

type Db = ReturnType<typeof getDb>;
const legacyTables = ['flightdeck_pg_scopes', 'flightdeck_pg_channels', 'flightdeck_pg_messages',
  'flightdeck_pg_tasks', 'flightdeck_pg_docs', 'flightdeck_pg_files'] as const;

/** Read-only lineage detection. A partial legacy application is never repaired by
 * accidentally running its entire bootstrap against a new core installation. */
export async function isLegacyDomainInstalled(sql: Db = getDb()): Promise<boolean> {
  const [marker] = await sql`SELECT to_regclass('public.nstack_core_installation')::text AS present`;
  const rows = await sql<{ name: string; present: string | null }[]>`
    SELECT name, to_regclass('public.' || name)::text AS present
    FROM unnest(${[...legacyTables]}::text[]) AS t(name)
  `;
  const present = rows.filter(row => row.present).length;
  const coreAuthorityTables = ['flightdeck_pg_actors','flightdeck_pg_actor_identity_rotations','flightdeck_pg_actor_identity_history','flightdeck_pg_workspaces',
    'flightdeck_pg_workspace_memberships','flightdeck_pg_groups','flightdeck_pg_group_memberships','flightdeck_pg_group_edges',
    'flightdeck_pg_permission_definitions','flightdeck_pg_permission_grants','flightdeck_pg_audit_events',
    'flightdeck_pg_record_clock','flightdeck_pg_record_current','flightdeck_pg_record_journal','flightdeck_pg_record_heads'];
  const [otherDomain] = await sql`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p') AND c.relname LIKE 'flightdeck_pg_%'
      AND NOT c.relname=ANY(${coreAuthorityTables}::text[]) LIMIT 1`;
  if (marker?.present) {
    const versions = await sql`SELECT schema_version FROM nstack_core_installation WHERE singleton=true`;
    if (versions.length !== 1 || versions[0]!.schema_version !== 1) throw new Error('unsupported_core_schema');
    if (present || otherDomain) throw new Error('core_legacy_schema_conflict');
    return false;
  }
  if (!present && !otherDomain) return false;
  if (present !== legacyTables.length) throw new Error('partial_legacy_schema_requires_recovery');
  return true;
}

/** Only generic infrastructure. No product release manifest, domain seed or SQL
 * supplied by a client is loaded here. Every startup may safely repeat this. */
export async function ensureCoreSchema(sql: Db = getDb()): Promise<void> {
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended('nstack:core-schema:v1', 0))`;
    if (await isLegacyDomainInstalled(tx as unknown as Db)) throw new Error('legacy_schema_requires_compatibility_migrations');
    await tx.unsafe(readFileSync(new URL('./core-v1.sql', import.meta.url), 'utf8'));
    await tx.unsafe(readFileSync(new URL('./core-record-journal.sql', import.meta.url), 'utf8'));
    await tx.unsafe(readFileSync(new URL('../app-data/core-authority.sql', import.meta.url), 'utf8'));
    await tx.unsafe(readFileSync(new URL('../app-data/core-resource-transactions.sql', import.meta.url), 'utf8'));
    await tx.unsafe(readFileSync(new URL('../app-data/resource-storage.sql', import.meta.url), 'utf8'));
    await tx.unsafe(readFileSync(new URL('./resource-uploads.sql', import.meta.url), 'utf8'));
    await tx.unsafe(readFileSync(new URL('./core-memberships.sql', import.meta.url), 'utf8'));
    await tx.unsafe(managedAppStorageSql);
    for (const path of ['./private-records.sql', './storage-migration-v1.sql', './namespace-permissions-v1.sql', './registered-app-storage-v1.sql']) {
      await tx.unsafe(readFileSync(new URL(path, import.meta.url), 'utf8'));
    }
  });
}
