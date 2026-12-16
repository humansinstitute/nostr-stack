import { createHash } from 'crypto';
import type { getDb } from '../db';
import { ident, type Manifest, type Table } from '../app-data/manifest';
import { verifyBinding } from '../app-data/service';

/**
 * Compatibility gate for a typed Flight Deck family whose authority moved to App Data in one workspace.
 *
 * The typed API keeps its URLs, payloads, counters and events. For a workspace that carries an activation record
 * (flightdeck_pg_family_authority) every typed read and write of the family is served from the single App Data row
 * store, in the caller's own transaction, through the engine's fixed `nstack_app.write_row`. Without a record nothing
 * here runs and the typed path is byte-for-byte what it was.
 *
 * Authority is never inferred from a table name, a client hint or a request. It is the operator activation record,
 * re-verified on every use against the live binding and the latest approved manifest. When verification fails the
 * answer is a neutral 503 (`generic_family_unavailable`); a typed fallback would create a second writable store.
 */
type Sql = ReturnType<typeof getDb>;

export type GenericFamily = 'resource_view_state';

export interface GenericFamilyAuthority {
  family: GenericFamily;
  workspaceId: string;
  appNpub: string;
  logicalTable: string;
  schema: string;
  table: string;
  /** Schema-qualified identifier, validated by `ident`, for dotted `sql(...)` interpolation (postgres.js quotes each part). */
  qualified: string;
  manifestVersion: number;
  /** Table definition from the latest approved manifest. */
  definition: Table;
  fileAuthority?: GenericFamilyAuthority;
}

export class GenericFamilyUnavailableError extends Error {
  readonly status = 503;
  constructor(readonly reason: string) { super(`generic_family_unavailable:${reason}`); }
  getResponse() {
    return new Response(JSON.stringify({ error: 'Generic family unavailable', code: 'generic_family_unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } });
  }
}

/** A revoked or missing grant must read as "authority unavailable" (503), never as an internal error or a reason to go typed. */
const privilegeError = (error: unknown) => ['42501', '42P01', '3F000'].includes((error as { code?: string })?.code ?? '');
export const mapPrivilege = (error: unknown): unknown => (privilegeError(error) ? new GenericFamilyUnavailableError('platform_role_privilege') : error);

const WRITE_ROW = 'nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean)';

/** What the adapter relies on. A manifest that does not declare exactly this cannot be the family's authority. */
const FAMILIES: Record<GenericFamily, { logicalTable: string; typedTable: string; problem: (t: Table | undefined) => string | null }> = {
  resource_view_state: {
    logicalTable: 'resource_view_states',
    typedTable: 'flightdeck_pg_resource_view_states',
    problem(t) {
      if (!t) return 'table_missing';
      const c = t.columns;
      if (t.profile !== 'MR' || t.key_scope !== 'actor' || t.policy?.mode !== 'owner_only') return 'policy_or_key_scope';
      if (c.id?.type !== 'uuid' || c.resource_id?.type !== 'uuid' || !c.resource_id.immutable) return 'identity_columns';
      if (c.resource_type?.type !== 'text' || !c.resource_type.immutable || !['thread', 'task', 'document'].every((v) => c.resource_type.enum?.includes(v))) return 'resource_type';
      if (c.scope_id?.type !== 'uuid' || c.channel_id?.type !== 'uuid' || c.scope_id.nullable || c.channel_id.nullable) return 'scope_columns';
      if (c.viewed_activity_version?.type !== 'bigint' || c.viewed_activity_version.monotonic !== 'increase') return 'watermark_not_monotonic';
      const natural = ['created_by_actor_id', 'resource_type', 'resource_id'];
      if (!(t.unique ?? []).some((u) => u.length === natural.length && natural.every((n) => u.includes(n)))) return 'natural_key_not_unique';
      const known = ['id', 'resource_type', 'resource_id', 'scope_id', 'channel_id', 'viewed_activity_version'];
      if (Object.entries(c).some(([name, def]) => !known.includes(name) && !def.nullable && !('default' in def))) return 'unknown_required_column';
      return null;
    },
  },
};

export const genericFamilyTypedTable = (family: GenericFamily) => FAMILIES[family].typedTable;

/** The authority for `family` in this workspace, or null when the family is typed here. Throws when it cannot be verified. */
export async function resolveGenericFamilyAuthority(sql: Sql, workspaceId: string, family: GenericFamily = 'resource_view_state'): Promise<GenericFamilyAuthority | null> {
  const [record] = await sql<{ app_npub: string; logical_table: string; manifest_version: number; manifest_checksum: string }[]>`
    SELECT app_npub, logical_table, manifest_version, manifest_checksum FROM flightdeck_pg_family_authority
    WHERE workspace_id = ${workspaceId} AND family = ${family}`;
  if (!record) return null;
  try {
    return await verifyAuthority(sql, workspaceId, family, record);
  } catch (error) {
    throw mapPrivilege(error);
  }
}

async function verifyAuthority(sql: Sql, workspaceId: string, family: GenericFamily, record: { app_npub: string; logical_table: string; manifest_version: number; manifest_checksum: string }): Promise<GenericFamilyAuthority> {
  const spec = FAMILIES[family];
  if (record.logical_table !== spec.logicalTable) throw new GenericFamilyUnavailableError('logical_table');
  const [installed] = await sql<{ present: string | null }[]>`SELECT to_regclass('nstack_app.bindings')::text AS present`;
  if (!installed?.present) throw new GenericFamilyUnavailableError('app_data_not_installed');
  const [binding] = await sql<{ schema_name: string; physical_table: string; state: string; key_scope: string; profile: string }[]>`
    SELECT schema_name, physical_table, state, key_scope, profile FROM nstack_app.bindings
    WHERE workspace_id = ${workspaceId} AND app_npub = ${record.app_npub} AND logical_table = ${record.logical_table}`;
  if (!binding || binding.state !== 'active' || binding.key_scope !== 'actor' || binding.profile !== 'MR') throw new GenericFamilyUnavailableError('binding');
  // The checksum recorded at activation must still be an approved version, and the latest approved manifest must still declare the table.
  const [pinned] = await sql<{ checksum: string }[]>`
    SELECT checksum FROM nstack_app.manifests WHERE workspace_id = ${workspaceId} AND app_npub = ${record.app_npub} AND version = ${record.manifest_version} AND approved`;
  if (!pinned || pinned.checksum !== record.manifest_checksum) throw new GenericFamilyUnavailableError('manifest_pin');
  const [latest] = await sql<{ version: number; manifest: Manifest }[]>`
    SELECT version, manifest FROM nstack_app.manifests WHERE workspace_id = ${workspaceId} AND app_npub = ${record.app_npub} AND approved ORDER BY version DESC LIMIT 1`;
  const definition = latest?.manifest?.tables?.[record.logical_table];
  const problem = spec.problem(definition);
  if (problem) throw new GenericFamilyUnavailableError(problem);
  try {
    await verifyBinding(sql as never, { workspace: workspaceId, app: record.app_npub, actor: '' }, { manifest: latest!.manifest }, record.logical_table);
  } catch {
    throw new GenericFamilyUnavailableError('binding_guard');
  }
  const authority: GenericFamilyAuthority = {
    family, workspaceId, appNpub: record.app_npub, logicalTable: record.logical_table,
    schema: binding.schema_name, table: binding.physical_table, qualified: (ident(binding.schema_name), ident(binding.physical_table), `${binding.schema_name}.${binding.physical_table}`),
    manifestVersion: Number(latest!.version), definition: definition!,
  };
  const files = latest?.manifest.tables.file_resource_view_states;
  if (files) {
    const problem = spec.problem({ ...files, columns: { ...files.columns, resource_type: { ...files.columns.resource_type, enum: ['thread','task','document'] } } });
    if (problem || files.columns.resource_type.enum?.join(',') !== 'file') throw new GenericFamilyUnavailableError('file_partition_schema');
    const [b] = await sql<{ schema_name:string;physical_table:string;state:string;key_scope:string;profile:string }[]>`SELECT schema_name,physical_table,state,key_scope,profile FROM nstack_app.bindings WHERE workspace_id=${workspaceId} AND app_npub=${record.app_npub} AND logical_table='file_resource_view_states'`;
    if (!b || b.state !== 'active' || b.key_scope !== 'actor' || b.profile !== 'MR') throw new GenericFamilyUnavailableError('file_partition_binding');
    try { await verifyBinding(sql as never,{workspace:workspaceId,app:record.app_npub,actor:''},{ manifest: latest!.manifest },'file_resource_view_states'); }
    catch { throw new GenericFamilyUnavailableError('file_partition_guard'); }
    authority.fileAuthority = { ...authority, logicalTable:'file_resource_view_states', schema:b.schema_name,table:b.physical_table,
      qualified:(ident(b.schema_name),ident(b.physical_table),`${b.schema_name}.${b.physical_table}`),definition:files };
    if (!hasGenericInbox(authority.fileAuthority)) throw new GenericFamilyUnavailableError('file_partition_inbox');
  }
  return authority;
}

function authorityForType(authority:GenericFamilyAuthority,resourceType:string) {
  if(resourceType !== 'file' || authority.logicalTable === 'file_resource_view_states')return authority;
  if(!authority.fileAuthority)throw new GenericFamilyUnavailableError('file_manifest_upgrade_required');
  return authority.fileAuthority;
}

// ---------------------------------------------------------------------------------------------------------------
// resource_view_state
// ---------------------------------------------------------------------------------------------------------------
export type ViewStateResource = { resource_type: 'thread' | 'task' | 'document' | 'file'; resource_id: string; scope_id: string; channel_id: string };
export type ViewStateRecord = {
  workspace_id: string; viewer_actor_id: string; resource_type: ViewStateResource['resource_type']; resource_id: string;
  scope_id: string; channel_id: string; viewed_activity_version: number; inbox_version?: number; inbox_dismissed_activity_version?: number | null; inbox_unread_activity_version?: number | null; row_version: number; created_at: Date; updated_at: Date;
};

/** Same derivation native clients use for the first row of a natural key, so an adapter row and a client row never differ in id. */
export function viewStateRowId(resourceType: string, resourceId: string): string {
  const bytes = createHash('sha256').update(JSON.stringify(['resource_view_state', resourceType, resourceId])).digest();
  const hex = bytes.subarray(0, 16).toString('hex').split('');
  hex[12] = '5';
  hex[16] = '89ab'[bytes[8] & 3]!;
  const h = hex.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

type GenericRow = Record<string, any>;
const toRecord = (workspaceId: string, row: GenericRow): ViewStateRecord => ({
  workspace_id: workspaceId, viewer_actor_id: row.created_by_actor_id, resource_type: row.resource_type, resource_id: row.resource_id,
  scope_id: row.scope_id, channel_id: row.channel_id, viewed_activity_version: Number(row.viewed_activity_version),
  inbox_version: Number(row.inbox_version ?? 0), inbox_dismissed_activity_version: row.inbox_dismissed_activity_version == null ? null : Number(row.inbox_dismissed_activity_version),
  inbox_unread_activity_version: row.inbox_unread_activity_version == null ? null : Number(row.inbox_unread_activity_version),
  row_version: Number(row.row_version), created_at: new Date(row.created_at), updated_at: new Date(row.updated_at),
});

/** The viewer's rows shaped like the typed table, for the LEFT JOIN in the typed list. */
export function genericViewStateSource(sql: Sql, authority: GenericFamilyAuthority, workspaceId: string, actorId: string) {
  if(authority.fileAuthority) return sql`(${genericViewStateSource(sql,{...authority,fileAuthority:undefined},workspaceId,actorId)} UNION ALL ${genericViewStateSource(sql,authority.fileAuthority,workspaceId,actorId)})`;
  return sql`(
    SELECT ${workspaceId}::uuid AS workspace_id, g.created_by_actor_id AS viewer_actor_id, g.resource_type, g.resource_id,
      g.viewed_activity_version, g.row_version::int AS row_version, g.created_at, g.updated_at,
      ${(hasGenericInbox(authority) ? sql`g.inbox_dismissed_activity_version` : sql`NULL::bigint`)} AS inbox_dismissed_activity_version,
      ${(hasGenericInbox(authority) ? sql`g.inbox_unread_activity_version` : sql`NULL::bigint`)} AS inbox_unread_activity_version,
      ${(hasGenericInbox(authority) ? sql`g.inbox_version` : sql`0`)} AS inbox_version
    FROM ${sql(authority.qualified)} g
    WHERE g.workspace_id = ${workspaceId} AND g.created_by_actor_id = ${actorId} AND g.deleted_at IS NULL
  )`;
}

async function readRow(sql: Sql, authority: GenericFamilyAuthority, actorId: string, resourceType: string, resourceId: string): Promise<GenericRow | undefined> {
  authority=authorityForType(authority,resourceType);
  try {
    const [result] = await sql<{ row: GenericRow }[]>`SELECT to_jsonb(g) AS row FROM ${sql(authority.qualified)} g WHERE workspace_id = ${authority.workspaceId} AND created_by_actor_id = ${actorId}
      AND resource_type = ${resourceType} AND resource_id = ${resourceId} AND deleted_at IS NULL`;
    return result?.row;
  } catch (error) {
    throw mapPrivilege(error);
  }
}

/** The viewer's live row for one resource in the authority's partition, shaped like the typed state, or null. */
export async function readGenericViewState(sql: Sql, authority: GenericFamilyAuthority, actorId: string, resourceType: ViewStateResource['resource_type'], resourceId: string): Promise<ViewStateRecord | null> {
  const row = await readRow(sql, authority, actorId, resourceType, resourceId);
  return row ? toRecord(authority.workspaceId, row) : null;
}

/** The logical tables that hold this family under `authority` (the file partition only once it is approved). */
export function genericViewStateTables(authority: GenericFamilyAuthority): Map<string, ReadonlyArray<ViewStateResource['resource_type']>> {
  const tables = new Map<string, ReadonlyArray<ViewStateResource['resource_type']>>([[authority.logicalTable, ['thread', 'task', 'document']]]);
  if (authority.fileAuthority) tables.set(authority.fileAuthority.logicalTable, ['file']);
  return tables;
}

/** The viewer's stored watermark, or null when they have no row (the same "unknown" the typed read returned). */
export async function readGenericViewedVersion(sql: Sql, authority: GenericFamilyAuthority, actorId: string, resourceType: string, resourceId: string): Promise<number | null> {
  const row = await readRow(sql, authority, actorId, resourceType, resourceId);
  return row ? Number(row.viewed_activity_version) : null;
}

/** Column values for columns the family does not know about, exactly as the engine fills them (default or null). */
function remainingColumns(definition: Table, data: GenericRow) {
  for (const [name, def] of Object.entries(definition.columns)) {
    if (name in data) continue;
    if ('default' in def) data[name] = def.default;
    else if (def.nullable) data[name] = null;
  }
}

async function writeRow(sql: Sql, authority: GenericFamilyAuthority, key: string, data: GenericRow, expectedVersion: string, rowOwner: string): Promise<GenericRow> {
  const [written] = await sql<{ row: GenericRow }[]>`
    SELECT nstack_app.write_row(${authority.workspaceId}::uuid, ${authority.appNpub}, ${authority.logicalTable}, ${key}, ${sql.json(data as never)},
      ${expectedVersion}::bigint, ${rowOwner}::uuid, NULL::uuid, false) AS row`;
  return written!.row;
}

/** Savepoint when the handle is a transaction, so a lost insert race cannot abort the caller's transaction. */
async function guarded<T>(sql: Sql, fn: (sql: Sql) => Promise<T>): Promise<T> {
  const tx = sql as unknown as { savepoint?: (fn: (sp: Sql) => Promise<T>) => Promise<T> };
  return typeof tx.savepoint === 'function' ? tx.savepoint((sp) => fn(sp)) : fn(sql);
}

/** A concurrent writer won the row: a lost insert (unique) or a lost compare-and-swap. Retried from a fresh read. */
const lostRace = (error: unknown) => (error as { code?: string }).code === '23505' || /app_data_cas_conflict/.test(String((error as Error)?.message));
const ATTEMPTS = 4;

/**
 * Monotonic, idempotent watermark write in the caller's transaction; the same rule the typed path applied with GREATEST.
 * The platform connection needs only SELECT on the compiled table, so no row lock is taken: the engine's compare-and-swap
 * is the arbiter, and a lost race is retried from a fresh read inside a savepoint so it cannot abort the caller.
 */
export async function markGenericViewed(
  sql: Sql, authority: GenericFamilyAuthority,
  input: { actorId: string; resource: ViewStateResource; viewedActivityVersion: number },
): Promise<{ state: ViewStateRecord; changed: boolean }> {
  const { actorId, resource, viewedActivityVersion } = input;
  authority=authorityForType(authority,resource.resource_type);
  const ws = authority.workspaceId;
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`generic-view-state:${ws}:${actorId}:${resource.resource_type}:${resource.resource_id}`}, 0))`;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const current = await readRow(sql, authority, actorId, resource.resource_type, resource.resource_id);
    const clearsOverride = current?.inbox_unread_activity_version != null && viewedActivityVersion >= Number(current.inbox_unread_activity_version);
    if (current && Number(current.viewed_activity_version) >= viewedActivityVersion && !clearsOverride) return { state: toRecord(ws, current), changed: false };
    const now = new Date().toISOString();
    try {
      const row = await guarded(sql, (s) => {
        if (current) {
          return writeRow(s, authority, current.id, {
            row_version: String(BigInt(current.row_version) + 1n), viewed_activity_version: String(Math.max(Number(current.viewed_activity_version), viewedActivityVersion)),
            ...(clearsOverride ? { inbox_unread_activity_version: null, inbox_version: Number(current.inbox_version ?? 0) + 1 } : {}),
            scope_id: resource.scope_id, channel_id: resource.channel_id, updated_at: now, updated_by_actor_id: actorId, deleted_at: null,
          }, String(current.row_version), actorId);
        }
        const data: GenericRow = {
          id: viewStateRowId(resource.resource_type, resource.resource_id), workspace_id: ws, container_id: null, row_version: '1',
          created_at: now, created_by_actor_id: actorId, updated_at: now, updated_by_actor_id: actorId, deleted_at: null,
          resource_type: resource.resource_type, resource_id: resource.resource_id, scope_id: resource.scope_id, channel_id: resource.channel_id,
          viewed_activity_version: String(viewedActivityVersion),
        };
        remainingColumns(authority.definition, data);
        return writeRow(s, authority, data.id, data, '0', actorId);
      });
      return { state: toRecord(ws, row), changed: true };
    } catch (error) {
      if (!lostRace(error)) throw mapPrivilege(error);
    }
  }
  throw new GenericFamilyUnavailableError('write_contention');
}

/** Additive app-owned manifest evolution; old watermarks remain readable before approval. */
export function hasGenericInbox(authority: GenericFamilyAuthority): boolean {
  const c = authority.definition.columns;
  return c.inbox_version?.type === 'int' && c.inbox_version.default === 0
    && c.inbox_dismissed_activity_version?.type === 'bigint' && c.inbox_dismissed_activity_version.nullable === true
    && c.inbox_unread_activity_version?.type === 'bigint' && c.inbox_unread_activity_version.nullable === true;
}

/** Engine CAS, including insert races and native-client writes; never touches the inert typed store. */
export async function mutateGenericInbox(sql: Sql, authority: GenericFamilyAuthority,
  input: { actorId: string; resource: ViewStateResource & { activity_version: number }; expectedInboxVersion: number;
    dismissedActivityVersion?: number | null; unread?: boolean; viewedActivityVersion?: number },
): Promise<{ status: 'ok' | 'conflict'; state: ViewStateRecord; changed: boolean }> {
  authority=authorityForType(authority,input.resource.resource_type);
  if (!hasGenericInbox(authority)) throw new GenericFamilyUnavailableError('inbox_manifest_upgrade_required');
  const { resource, actorId } = input;
  const ws = authority.workspaceId;
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`generic-view-state:${ws}:${actorId}:${resource.resource_type}:${resource.resource_id}`}, 0))`;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const current = await readRow(sql, authority, actorId, resource.resource_type, resource.resource_id);
    const now = new Date().toISOString();
    const row: GenericRow = current ?? {
      id: viewStateRowId(resource.resource_type, resource.resource_id), workspace_id: ws, container_id: null, row_version: '0',
      created_at: now, created_by_actor_id: actorId, updated_at: now, updated_by_actor_id: actorId, deleted_at: null,
      resource_type: resource.resource_type, resource_id: resource.resource_id, scope_id: resource.scope_id, channel_id: resource.channel_id,
      viewed_activity_version: '0', inbox_version: 0, inbox_dismissed_activity_version: null, inbox_unread_activity_version: null,
    };
    if (Number(row.inbox_version ?? 0) !== input.expectedInboxVersion) return { status: 'conflict', state: toRecord(ws, row), changed: false };
    const state = toRecord(ws, row);
    let viewed = state.viewed_activity_version, dismissed = state.inbox_dismissed_activity_version ?? null, unread = state.inbox_unread_activity_version ?? null;
    if (input.dismissedActivityVersion !== undefined) dismissed = input.dismissedActivityVersion === null ? null : Math.max(dismissed ?? 0, input.dismissedActivityVersion);
    if (input.unread === true) { unread = Number(resource.activity_version); dismissed = null; }
    if (input.unread === false) {
      viewed = Math.max(viewed, input.viewedActivityVersion!);
      if (unread !== null && input.viewedActivityVersion! >= unread) unread = null;
    }
    if (viewed === state.viewed_activity_version && dismissed === state.inbox_dismissed_activity_version && unread === state.inbox_unread_activity_version)
      return { status: 'ok', state, changed: false };
    const data = { ...row, row_version: String(BigInt(row.row_version) + 1n), scope_id: resource.scope_id, channel_id: resource.channel_id,
      viewed_activity_version: String(viewed), inbox_dismissed_activity_version: dismissed === null ? null : String(dismissed),
      inbox_unread_activity_version: unread === null ? null : String(unread), inbox_version: input.expectedInboxVersion + 1,
      updated_at: now, updated_by_actor_id: actorId };
    remainingColumns(authority.definition, data);
    try {
      const written = await guarded(sql, (s) => writeRow(s, authority, row.id, data, String(row.row_version), actorId));
      return { status: 'ok', state: toRecord(ws, written), changed: true };
    } catch (error) { if (!lostRace(error)) throw mapPrivilege(error); }
  }
  throw new GenericFamilyUnavailableError('write_contention');
}

/** First-request baseline: every visible resource without a row is stored as viewed at its current activity version. */
export async function baselineGenericViewStates(
  sql: Sql, authority: GenericFamilyAuthority,
  input: { actorId: string; resources: Array<ViewStateResource & { activity_version: number | string }> },
): Promise<number> {
  try {
    const regular=input.resources.filter(r=>r.resource_type!=='file'),files=input.resources.filter(r=>r.resource_type==='file');
    return await baselineRows(sql, authority, {...input,resources:regular}) + (files.length && authority.fileAuthority ? await baselineRows(sql,authority.fileAuthority,{...input,resources:files}):0);
  } catch (error) {
    throw mapPrivilege(error);
  }
}

async function baselineRows(
  sql: Sql, authority: GenericFamilyAuthority,
  input: { actorId: string; resources: Array<ViewStateResource & { activity_version: number | string }> },
): Promise<number> {
  const ws = authority.workspaceId;
  const now = new Date().toISOString();
  let inserted = 0;
  for (let i = 0; i < input.resources.length; i += 500) {
    const rows = input.resources.slice(i, i + 500).map((r) => {
      const data: GenericRow = {
        id: viewStateRowId(r.resource_type, r.resource_id), workspace_id: ws, container_id: null, row_version: '1',
        created_at: now, created_by_actor_id: input.actorId, updated_at: now, updated_by_actor_id: input.actorId, deleted_at: null,
        resource_type: r.resource_type, resource_id: r.resource_id, scope_id: r.scope_id, channel_id: r.channel_id,
        viewed_activity_version: String(r.activity_version),
      };
      remainingColumns(authority.definition, data);
      return data;
    });
    // One statement per chunk; rows a native client already wrote are skipped, never overwritten.
    const written = await sql<{ n: number }[]>`
      SELECT count(nstack_app.write_row(${ws}::uuid, ${authority.appNpub}, ${authority.logicalTable}, r->>'id', r, 0::bigint, ${input.actorId}::uuid, NULL::uuid, false))::int AS n
      FROM jsonb_array_elements(${sql.json(rows as never)}::jsonb) r
      WHERE NOT EXISTS (
        SELECT 1 FROM ${sql(authority.qualified)} g WHERE g.workspace_id = ${ws} AND g.created_by_actor_id = ${input.actorId}
          AND g.resource_type = r->>'resource_type' AND g.resource_id = (r->>'resource_id')::uuid)`;
    inserted += written[0]?.n ?? 0;
  }
  return inserted;
}

/** A moved resource keeps every viewer's row in step with its new scope/channel, as the typed move did. */
export async function relocateGenericViewStates(
  sql: Sql, input: { workspaceId: string; actorId: string; resourceType: ViewStateResource['resource_type']; resourceId: string; scopeId: string; channelId: string },
): Promise<number> {
  let authority = await resolveGenericFamilyAuthority(sql, input.workspaceId);
  if (!authority) return 0;
  authority=authorityForType(authority,input.resourceType);
  const rows = await sql<{ id: string; created_by_actor_id: string }[]>`
    SELECT id, created_by_actor_id FROM ${sql(authority.qualified)}
    WHERE workspace_id = ${input.workspaceId} AND resource_type = ${input.resourceType} AND resource_id = ${input.resourceId} AND deleted_at IS NULL
      AND (scope_id IS DISTINCT FROM ${input.scopeId} OR channel_id IS DISTINCT FROM ${input.channelId})
    ORDER BY created_by_actor_id`.catch((error) => { throw mapPrivilege(error); });
  let moved = 0;
  for (const row of rows) {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const [fresh] = await sql<{ row_version: string; scope_id: string; channel_id: string }[]>`
        SELECT row_version::text AS row_version, scope_id, channel_id FROM ${sql(authority.qualified)} WHERE workspace_id = ${input.workspaceId} AND id = ${row.id} AND created_by_actor_id = ${row.created_by_actor_id}`;
      if (!fresh || (fresh.scope_id === input.scopeId && fresh.channel_id === input.channelId)) break;
      try {
        await guarded(sql, (s) => writeRow(s, authority, row.id, {
          row_version: String(BigInt(fresh.row_version) + 1n), scope_id: input.scopeId, channel_id: input.channelId, updated_at: new Date().toISOString(), updated_by_actor_id: input.actorId,
        }, fresh.row_version, row.created_by_actor_id));
        moved++;
        break;
      } catch (error) {
        if (!lostRace(error) || attempt === ATTEMPTS - 1) throw mapPrivilege(error);
      }
    }
  }
  return moved;
}

/** Marks a viewer's unread inbox items read when the App Data watermark already covers them (writers with no trigger to fire). */
export async function reconcileGenericViewedNotifications(sql: Sql, recipient: { workspaceId: string; actorId: string }): Promise<number> {
  const authority = await resolveGenericFamilyAuthority(sql, recipient.workspaceId);
  if (!authority) return 0;
  const covered = await sql<{ resource_type: string; resource_id: string; viewed: string }[]>`
    SELECT DISTINCT i.resource_type, i.resource_id, g.viewed_activity_version::text AS viewed
    FROM flightdeck_pg_notification_items i
    JOIN ${sql(authority.qualified)} g ON g.workspace_id = i.workspace_id AND g.created_by_actor_id = i.recipient_actor_id
      AND g.resource_type = i.resource_type AND g.resource_id = i.resource_id AND g.deleted_at IS NULL
    WHERE i.workspace_id = ${recipient.workspaceId} AND i.recipient_actor_id = ${recipient.actorId}
      AND i.removed_at IS NULL AND i.status = 'active' AND i.read_at IS NULL
      AND i.subject_activity_version IS NOT NULL AND i.subject_activity_version <= g.viewed_activity_version`;
  if (!covered.length) return 0;
  const run = async (tx: Sql) => {
    for (const c of covered) await tx`SELECT flightdeck_pg_notification_subject_viewed(${recipient.workspaceId}::uuid, ${recipient.actorId}::uuid, ${c.resource_type}, ${c.resource_id}::uuid, ${c.viewed}::bigint)`;
  };
  const maybeTx = sql as unknown as { savepoint?: unknown; begin: (fn: (tx: Sql) => Promise<void>) => Promise<void> };
  if (typeof maybeTx.savepoint === 'function') await run(sql); else await maybeTx.begin((tx) => run(tx as unknown as Sql));
  return covered.length;
}

/** Marks inbox items read for an adapter write, the equivalent of the typed view-bridge trigger. */
export async function notifySubjectViewed(sql: Sql, state: ViewStateRecord): Promise<void> {
  await sql`SELECT flightdeck_pg_notification_subject_viewed(${state.workspace_id}::uuid, ${state.viewer_actor_id}::uuid, ${state.resource_type}, ${state.resource_id}::uuid, ${state.viewed_activity_version}::bigint)`;
}

// ---------------------------------------------------------------------------------------------------------------
// Operator activation
// ---------------------------------------------------------------------------------------------------------------
export class GenericFamilyActivationError extends Error {
  constructor(readonly code: string, readonly detail?: unknown) { super(code); }
}

export type ActivationInput = {
  workspaceId: string;
  appNpub: string;
  family?: GenericFamily;
  /** Checksum of the approved manifest the operator reviewed (the release artefact's `checksum`). */
  expectedManifestChecksum: string;
  activatedBy: string;
  /**
   * Rows the operator expects the release import to have placed in this workspace (the source/typed count from the copy or
   * migration report). Required and never inferred: an empty typed table is not evidence that nothing needed importing.
   */
  expectedImportedRows: number;
  /** After parity is proven, delete the retained typed rows in the same transaction instead of keeping them inert. */
  retireTypedRows?: boolean;
  /** Record a rollout baseline for every viewer that already holds App Data rows but has none, so the first request cannot re-baseline them. */
  seedMissingRollouts?: boolean;
  /** Run every check and step, report, then roll the transaction back. */
  dryRun?: boolean;
};

export type ActivationReport = {
  workspace_id: string; family: GenericFamily; app_npub: string; manifest_version: number; manifest_checksum: string;
  already_active: boolean; generic_rows: number; typed_rows: number; typed_rows_covered: number; viewers_without_rollout: number; rollouts_seeded: number; typed_sync_rows_retired: number; import_ledger_rows: number; import_migrations: string[]; typed_rows_retired: number; dry_run: boolean;
};

/**
 * Switches a workspace's family authority to App Data. Run by the operator, in one transaction, after the manifest is
 * approved and the typed rows were imported through `importRows`:
 *   approve manifest -> import rows -> activate (this) -> clients may use the generic path.
 * Refuses when any typed row is not covered by an equal-or-newer generic watermark, when the manifest differs from the
 * reviewed checksum, or when the legacy connection cannot reach the compiled table. It never deletes typed rows.
 */
class DryRunRollback extends Error { constructor(readonly report: ActivationReport) { super('dry_run'); } }

export async function activateGenericFamily(sql: Sql, input: ActivationInput): Promise<ActivationReport> {
  try {
    return await activateInTransaction(sql, input);
  } catch (error) {
    if (error instanceof DryRunRollback) return error.report;
    throw error;
  }
}

async function activateInTransaction(sql: Sql, input: ActivationInput): Promise<ActivationReport> {
  const family = input.family ?? 'resource_view_state';
  const spec = FAMILIES[family];
  return sql.begin(async (txRaw) => {
    const tx = txRaw as unknown as Sql;
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`generic-family:${input.workspaceId}:${family}`}, 7))`;
    // New typed writers wait here; one that already decided "typed" is stopped by the fence trigger once the record commits.
    await tx.unsafe(`LOCK TABLE ${spec.typedTable} IN SHARE ROW EXCLUSIVE MODE`);
    const [existing] = await tx<{ app_npub: string; manifest_checksum: string }[]>`
      SELECT app_npub, manifest_checksum FROM flightdeck_pg_family_authority WHERE workspace_id = ${input.workspaceId} AND family = ${family}`;
    if (existing && (existing.app_npub !== input.appNpub || existing.manifest_checksum !== input.expectedManifestChecksum)) throw new GenericFamilyActivationError('authority_already_recorded_differently');
    const [approved] = await tx<{ version: number; checksum: string }[]>`
      SELECT version, checksum FROM nstack_app.manifests WHERE workspace_id = ${input.workspaceId} AND app_npub = ${input.appNpub} AND approved AND checksum = ${input.expectedManifestChecksum}
      ORDER BY version DESC LIMIT 1`.catch(() => { throw new GenericFamilyActivationError('app_data_not_installed'); });
    if (!approved) throw new GenericFamilyActivationError('manifest_checksum_not_approved');
    const authority = await verifyAuthority(tx, input.workspaceId, family, { app_npub: input.appNpub, logical_table: spec.logicalTable, manifest_version: approved.version, manifest_checksum: approved.checksum })
      .catch((error) => { throw error instanceof GenericFamilyUnavailableError ? new GenericFamilyActivationError('binding_or_manifest_unverified', error.reason) : error; });
    const [privileges] = await tx<{ table_read: boolean; schema_usage: boolean; engine_usage: boolean; write_row: boolean }[]>`
      SELECT has_table_privilege(current_user, ${authority.qualified}, 'SELECT') AS table_read,
        has_schema_privilege(current_user, ${authority.schema}, 'USAGE') AS schema_usage,
        has_schema_privilege(current_user, 'nstack_app', 'USAGE') AS engine_usage,
        has_function_privilege(current_user, ${WRITE_ROW}, 'EXECUTE') AS write_row`;
    if (!privileges?.table_read || !privileges.schema_usage || !privileges.engine_usage || !privileges.write_row) throw new GenericFamilyActivationError('legacy_role_lacks_privilege', privileges);
    const [counts] = await tx<{ generic: number; typed: number; covered: number }[]>`
      SELECT (SELECT count(*)::int FROM ${tx(authority.qualified)} WHERE workspace_id = ${input.workspaceId} AND deleted_at IS NULL) AS generic,
        (SELECT count(*)::int FROM flightdeck_pg_resource_view_states WHERE workspace_id = ${input.workspaceId}) AS typed,
        (SELECT count(*)::int FROM flightdeck_pg_resource_view_states t WHERE t.workspace_id = ${input.workspaceId} AND EXISTS (
          SELECT 1 FROM ${tx(authority.qualified)} g WHERE g.workspace_id = t.workspace_id AND g.created_by_actor_id = t.viewer_actor_id
            AND g.resource_type = t.resource_type AND g.resource_id = t.resource_id AND g.deleted_at IS NULL AND g.viewed_activity_version >= t.viewed_activity_version)) AS covered`;
    if (counts!.covered !== counts!.typed) throw new GenericFamilyActivationError('typed_rows_not_imported', { typed: counts!.typed, covered: counts!.covered });
    // Deck inbox state (dismissals, explicit unread) exists only on the typed row and has no App Data column. Activating over
    // it would silently drop the viewer's state, so it must be empty (or deliberately cleared) first.
    const [inbox] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM flightdeck_pg_resource_view_states
      WHERE workspace_id = ${input.workspaceId} AND (inbox_dismissed_activity_version IS NOT NULL OR inbox_unread_activity_version IS NOT NULL)`;
    if (inbox!.n > 0) throw new GenericFamilyActivationError('typed_inbox_state_not_migrated', { typed_rows_with_inbox_state: inbox!.n });
    // Parity against the release-import ledger: the operator's expected count must equal the ledger, and every ledgered key must
    // still be a live App Data row. Typed emptiness (a copy that excluded the family) is never accepted as proof of anything.
    if (!Number.isSafeInteger(input.expectedImportedRows) || input.expectedImportedRows < 0) throw new GenericFamilyActivationError('expected_imported_rows_required');
    const [ledger] = await tx<{ n: number; missing: number; migrations: string[] | null }[]>`
      SELECT count(*)::int AS n,
        count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM ${tx(authority.qualified)} g WHERE g.workspace_id = i.workspace_id AND (g.created_by_actor_id::text || '/' || g.id::text) = i.row_key))::int AS missing,
        array_agg(DISTINCT i.migration_id::text) AS migrations
      FROM nstack_app.imports i WHERE i.workspace_id = ${input.workspaceId} AND i.app_npub = ${input.appNpub} AND i.logical_table = ${spec.logicalTable}`;
    if (ledger!.n !== input.expectedImportedRows || ledger!.missing !== 0) throw new GenericFamilyActivationError('import_ledger_mismatch', { expected: input.expectedImportedRows, ledger: ledger!.n, ledgered_rows_missing: ledger!.missing });
    const [rollouts] = await tx<{ missing: number }[]>`
      SELECT count(DISTINCT g.created_by_actor_id)::int AS missing FROM ${tx(authority.qualified)} g
      WHERE g.workspace_id = ${input.workspaceId} AND g.deleted_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM flightdeck_pg_resource_view_state_rollouts r WHERE r.workspace_id = g.workspace_id AND r.viewer_actor_id = g.created_by_actor_id)`;
    let seeded = 0;
    if (input.seedMissingRollouts && rollouts!.missing) {
      const inserted = await tx`
        INSERT INTO flightdeck_pg_resource_view_state_rollouts (workspace_id, viewer_actor_id)
        SELECT DISTINCT g.workspace_id, g.created_by_actor_id FROM ${tx(authority.qualified)} g
        JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id = g.workspace_id AND m.actor_id = g.created_by_actor_id
        WHERE g.workspace_id = ${input.workspaceId} AND g.deleted_at IS NULL
        ON CONFLICT DO NOTHING RETURNING viewer_actor_id`;
      seeded = inserted.length;
    }
    // Typed sync rows of the family are retired (delete operations still pass the emit gate) so clients stop seeing a second stream.
    const typedSync = await tx<{ row: Record<string, unknown> }[]>`
      SELECT row FROM flightdeck_pg_record_current WHERE workspace_id = ${input.workspaceId} AND family = ${family} AND app_npub IS NULL ORDER BY id`;
    for (const entry of typedSync) await tx`SELECT flightdeck_pg_record_emit(${input.workspaceId}::uuid, ${family}, ${tx.json(entry.row as never)}::jsonb, 'delete')`;
    let typedRetired = 0;
    if (input.retireTypedRows) {
      typedRetired = (await tx`DELETE FROM flightdeck_pg_resource_view_states WHERE workspace_id = ${input.workspaceId} RETURNING 1`).length;
    }
    if (!existing) {
      await tx`
        INSERT INTO flightdeck_pg_family_authority (workspace_id, family, app_npub, logical_table, manifest_version, manifest_checksum, activated_by)
        VALUES (${input.workspaceId}, ${family}, ${input.appNpub}, ${spec.logicalTable}, ${approved.version}, ${approved.checksum}, ${input.activatedBy})`;
    }
    const report: ActivationReport = {
      workspace_id: input.workspaceId, family, app_npub: input.appNpub, manifest_version: approved.version, manifest_checksum: approved.checksum,
      already_active: !!existing, generic_rows: counts!.generic, typed_rows: counts!.typed, typed_rows_covered: counts!.covered,
      viewers_without_rollout: rollouts!.missing - seeded, rollouts_seeded: seeded, typed_sync_rows_retired: typedSync.length, import_ledger_rows: ledger!.n, import_migrations: ledger!.migrations ?? [], typed_rows_retired: typedRetired, dry_run: input.dryRun === true,
    };
    if (input.dryRun) throw new DryRunRollback(report);
    return report;
  }) as Promise<ActivationReport>;
}
