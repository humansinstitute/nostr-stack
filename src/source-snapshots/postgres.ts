import { verifyReadProfile } from '../app-data/manifest';
import { readFile } from 'node:fs/promises';
import { authorizeFlightDeckPgStorageRead } from '../services/flightdeck-pg-storage-access';
import type { FlightDeckPgStorageEntityType } from '../types';
import { descriptorDigest, reject, type CompiledProvider } from './descriptor';
import { inspectSource, verifyInstallation, type Sql } from './install';
import type { Parent, Reader, Revision, SourceReader, SourceCut } from './engine';

/** Pin the existing evaluator implementation and its authorization dependency.
 * This is installation code identity, not an app-selectable function URL. */
export async function evaluatorFingerprint() {
  const files = ['../services/flightdeck-pg-storage-access.ts','../services/flightdeck-pg-authorization.ts','../services/flightdeck-pg-api.ts'];
  return descriptorDigest(await Promise.all(files.map(path => readFile(new URL(path, import.meta.url),'utf8'))));
}

/** Reject elevated readers, role escalation, source writes, witness tamper,
 * PUBLIC security-definer escapes and schema-creation authority. A constrained
 * deployment must provision this separate role explicitly. */
export async function verifySourceRole(sql: Sql) {
  const [r] = await sql`SELECT current_user AS name,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolreplication
    FROM pg_roles WHERE rolname=current_user`;
  if (!r || r.name !== 'nstack_source_reader' || r.rolsuper || r.rolbypassrls || r.rolcreaterole || r.rolcreatedb || r.rolreplication) reject('source_role_unsafe');
  const [membership] = await sql`SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user) LIMIT 1`;
  const [writer] = await sql`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND c.relkind IN ('r','p','v','m','f','S') AND
    (c.relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) OR
      CASE WHEN c.relkind='S' THEN has_sequence_privilege(current_user,c.oid,'UPDATE,USAGE')
      ELSE has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') OR
        has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE') END) LIMIT 1`;
  const [creator] = await sql`SELECT 1 FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND has_schema_privilege(current_user,oid,'CREATE') LIMIT 1`;
  const [escape] = await sql`SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog','information_schema')
      AND p.prorettype<>'trigger'::regtype AND has_function_privilege(current_user,p.oid,'EXECUTE') LIMIT 1`;
  const [database] = await sql`SELECT has_database_privilege(current_user,current_database(),'CREATE,TEMP') AS can_create`;
  if (membership || writer || creator || escape || database?.can_create) reject('source_role_unsafe');
}

/** One generic execution lane; physical relations/columns come only from the
 * compiled installation entry. Source writes and snapshot writes never share a
 * database connection. No caller SQL or custom evaluator is accepted. */
export class PostgresSourceReader implements SourceReader {
  constructor(private readonly sql: Sql, private readonly aclFingerprint: string) {}
  async cut<T>(fn: (cut: SourceCut) => Promise<T>): Promise<T> {
    return this.sql.begin('isolation level repeatable read read only', async tx => {
      const sql = tx as unknown as Sql;
      await sql`SET LOCAL statement_timeout='5s'`;
      await sql`SET LOCAL lock_timeout='1s'`;
      await sql`SET LOCAL search_path=pg_catalog,public,pg_temp`;
      await verifySourceRole(sql);
      const evidence = async (p: CompiledProvider, reader: Reader, parentId: string) => {
        if (p.descriptor.acl.evaluator !== 'storage-read-v1' || p.descriptor.acl.fingerprint !== this.aclFingerprint) reject('acl_unsupported');
        const actual = await inspectSource(sql, p);
        await verifyInstallation(sql, p);
        const [installation] = await sql`SELECT descriptor,epoch,baseline FROM nstack_source.installations WHERE checksum=${p.checksum}`;
        if (!installation || descriptorDigest(installation.descriptor) !== p.checksum || installation.baseline !== 'retained_at_install') reject('retention_incomplete');
        const [invalid] = await sql`SELECT 1 FROM nstack_source.invalidations WHERE checksum=${p.checksum} AND workspace_id=${reader.workspace} AND parent_id=${parentId}`;
        return { schemaFingerprint: actual.fingerprint, retainedParentIndex: actual.retainedParentIndex,
          retention: invalid ? 'incomplete' as const : 'complete' as const,
          retentionProvenance: `retained_at_install:${installation.epoch}`, retentionEpoch: installation.epoch as string };
      };
      // Evidence remains scoped to the parent most recently resolved in this cut.
      let current: { reader: Reader; parentId: string } | undefined;
      return fn({
        parent: async (p, reader, parentId) => {
          for (const relation of [p.descriptor.parent,p.descriptor.child]) {
            const allowed = Object.entries(relation).filter(([key]) => key !== 'relation').map(([,value]) => value);
            const [extra] = await sql`SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='public' AND c.relname=${relation.relation} AND a.attnum>0 AND NOT a.attisdropped
                AND NOT(a.attname=ANY(${allowed}::text[])) AND has_column_privilege(current_user,c.oid,a.attnum,'SELECT') LIMIT 1`;
            if (extra) reject('source_projection_unsafe');
          }
          // Acquire relation read locks before catalogue verification so DDL
          // cannot change child shape between fingerprint and projection reads.
          await sql.unsafe(`SELECT "${p.descriptor.child.id}" FROM public."${p.descriptor.child.relation}" WHERE false`);
          current = { reader, parentId };
          const [parent] = await sql.unsafe<Parent[]>(p.parentSql, [reader.workspace,parentId]);
          return parent ?? null;
        },
        evidence: async p => {
          if (!current) reject('source_invalid');
          return evidence(p,current.reader,current.parentId);
        },
        access: async (p, reader, parent) => {
          if (p.descriptor.acl.evaluator !== 'storage-read-v1' || p.descriptor.acl.fingerprint !== this.aclFingerprint) reject('acl_unsupported');
          const [w] = await sql`SELECT w.app_npub FROM public.flightdeck_pg_workspaces w
            JOIN public.workspace_apps a ON a.workspace_owner_npub=w.workspace_owner_npub AND a.app_npub=${reader.app} AND a.enabled
            JOIN public.flightdeck_pg_workspace_memberships m ON m.workspace_id=w.id
            JOIN public.flightdeck_pg_actors actor ON actor.id=m.actor_id AND actor.npub=${reader.actor}
            WHERE w.id=${reader.workspace}`;
          if (!w) return false;
          const [live] = await sql`SELECT 1 FROM public.flightdeck_pg_channels c JOIN public.flightdeck_pg_scopes s ON s.workspace_id=c.workspace_id AND s.id=c.scope_id
            WHERE c.workspace_id=${reader.workspace} AND c.id=${parent.channel_id} AND c.scope_id=${parent.scope_id}
              AND c.archived_at IS NULL AND s.archived_at IS NULL`;
          if (!live) return false;
          // Exact immutable app declaration. Headerless readers retain their old
          // profile; adding providers never changes an approved old manifest.
          const [latest] = await sql`SELECT manifest,version FROM nstack_app.manifests WHERE workspace_id=${reader.workspace} AND app_npub=${reader.app} AND approved ORDER BY version DESC LIMIT 1`;
          if (!latest) return false;
          const version = reader.readVersion;
          if (!Number.isSafeInteger(Number(version)) || Number(version) < 1 || Number(version) > Number(latest.version)) reject('unsupported_read_profile');
          const [profile] = await sql`SELECT manifest FROM nstack_app.manifests WHERE workspace_id=${reader.workspace} AND app_npub=${reader.app} AND approved AND version=${version}`;
          if (!profile) reject('unsupported_read_profile');
          verifyReadProfile(profile.manifest,latest.manifest);
          if (!Object.values(profile.manifest.source_providers ?? {}).some((selection: any) =>
            selection.provider_id === p.descriptor.id && selection.provider_version === p.descriptor.version && selection.checksum === p.checksum)) return false;
          const decision = await authorizeFlightDeckPgStorageRead({ actorNpub: reader.actor, appNpub: w.app_npub,
            workspaceId: reader.workspace, channelId: parent.channel_id, entityType: p.descriptor.acl.entity as FlightDeckPgStorageEntityType }, sql);
          return decision.allowed;
        },
        children: async (p, reader, parentId, limit) => sql.unsafe<Revision[]>(p.childSql,[reader.workspace,parentId,limit]),
      }) as Promise<T>;
    }) as unknown as Promise<T>;
  }
}
