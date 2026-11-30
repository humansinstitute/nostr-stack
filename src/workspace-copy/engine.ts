import { createHash } from 'node:crypto';
import { nip19 } from 'nostr-tools';
import type postgres from 'postgres';
import { buildStorageKey } from '../services/storage';
import {
  CHILD_TABLES, COPIED_GLOBAL_PARENTS, COPIED_TABLES, GUARANTEED_PARENTS, NO_REMAP_TEXT_COLUMNS, SIGNED_ROW_MARKER, VERBATIM_TABLES,
  REWRITE_CONTENT_TYPES, exclusionFor, isCopied,
} from './policy';

type Sql = ReturnType<typeof postgres>;
type Tx = postgres.TransactionSql<{}>;

/** Object bytes are copied (never shared) so deleting in one workspace can never remove the other's file. */
export interface BlobStore {
  stat(path: string): Promise<{ size: number } | null>;
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  delete(path: string): Promise<void>;
}

export interface CopyOptions {
  sourceWorkspaceId: string;
  destName: string;
  /** Real owner of the destination. Defaults to the source workspace owner. */
  destOwnerNpub?: string;
  /**
   * Who receives a membership. Default `all`: access parity with the source (no one gains or loses access, and nothing that
   * depends on a member is dropped). `listed` keeps only the owner and `includeMemberNpubs`; dependants are removed and reported.
   */
  members?: 'all' | 'listed';
  includeMemberNpubs?: string[];
  /** Where object bytes are read from, and where the destination's own copies are written. */
  sourceBlobs: BlobStore;
  targetBlobs: BlobStore;
  /** Run every step, then roll the destination transaction back. Blob writes are skipped. */
  dryRun?: boolean;
  /** Copied tables that are generic-authoritative in the destination (e.g. migrated to App Data): never copied typed, so there is one writable source. */
  excludeTables?: string[];
  /**
   * Keep every copied row id unchanged (only the workspace id is new). For an independent, otherwise empty destination database and
   * object store: embedded references in immutable signed history (mentions, attention keys, ids inside signed bodies) then stay valid
   * in the copy without rewriting a signature. Refused when the destination already holds any other workspace.
   */
  preserveEntityIds?: boolean;
  /** The destination instance's own service npub, when it is a different NStack from the source (workspace routing identity). */
  destTowerServiceNpub?: string;
  /** Tables the destination schema may lack (reported, never silent). */
  allowMissingDestinationTables?: string[];
  log?: (message: string) => void;
}

export interface TableReport {
  table: string;
  source_rows: number;
  staged_rows: number;
  already_present: number;
  inserted: number;
  removed_by_closure: number;
  destination_rows: number;
  verified_rows: number;
  mismatched_rows: number;
  missing_rows: number;
  verbatim_signed_rows: number;
}

export interface CopyReport {
  run_id: string;
  source_workspace_id: string;
  destination_workspace_id: string;
  destination_name: string;
  dry_run: boolean;
  repeat: boolean;
  tables: TableReport[];
  excluded: Array<{ table: string; reason: string; source_rows: number }>;
  skipped_missing_destination: string[];
  excluded_members: Array<{ npub: string; kind: string; display_name: string | null }>;
  included_members: string[];
  actors_copied: number;
  storage: {
    objects: number; bytes: number; copied: number; reused: number; missing: string[]; mismatched: string[];
    blobs_rewritten: number; blobs_verbatim_with_source_references: number;
  };
  record_projection: Array<{ family: string; emitted: number }>;
  references_to_excluded_records: Array<{ table: string; column: string; rows: number }>;
  unmapped_source_references: Array<{ table: string; column: string; rows: number }>;
  ownership: { workspace_owner_npub: string; owner_membership_role: string | null; owner_in_admins: boolean; owner_actor_id: string };
  /** Destination-schema accommodations made so historical source data is preserved rather than rewritten. */
  schema_adaptations: string[];
  /** Source columns the destination schema no longer has; each must be empty in the copied data. */
  dropped_empty_source_columns: string[];
  failures: string[];
}

const UUID_RE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUID_ONLY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const q = (id: string) => `"${id.replaceAll('"', '""')}"`;
const full = (table: string) => table.split('.').map(q).join('.');

export function derivedUuid(seed: string): string {
  const b = createHash('sha256').update(seed).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function derivedWorkspaceServiceNpub(sourceWorkspaceId: string, name: string): string {
  return nip19.npubEncode(createHash('sha256').update(`nstack-workspace-copy-v1|service|${sourceWorkspaceId}|${name}`).digest('hex'));
}

interface Column { name: string; type: string; generated: boolean; notNull: boolean }
interface Fk { cols: string[]; parent: string; parentCols: string[] }
interface TableInfo { table: string; columns: Column[]; pk: string[]; fks: Fk[]; hasWorkspaceId: boolean }

class RollbackWithReport extends Error {
  constructor(public report: CopyReport) { super('rollback'); }
}

const isTextual = (c: Column) => c.type === 'jsonb' || c.type === 'text' || c.type.startsWith('character varying');

/** Value expression for one column of a staged source row `alias`, remapped into the destination's id space. */
function mapExpr(c: Column, alias: string, table: string, hasMetadata: boolean): string {
  const ref = `${alias}.${q(c.name)}`;
  if (c.type === 'uuid') return `pg_temp.wc_m(${ref})`;
  if (c.type === 'uuid[]') return `pg_temp.wc_ma(${ref})`;
  if (!isTextual(c) || NO_REMAP_TEXT_COLUMNS.has(c.name) || VERBATIM_TABLES.has(table)) return ref;
  const mapped = c.type === 'jsonb' ? `pg_temp.wc_tj(${ref})` : `pg_temp.wc_t(${ref}::text)${c.type === 'text' ? '' : '::' + c.type}`;
  // A row carrying a signed instruction is immutable: its body and metadata stay byte-identical (inert in the copy).
  return hasMetadata ? `CASE WHEN ${alias}.metadata ? '${SIGNED_ROW_MARKER}' THEN ${ref} ELSE ${mapped} END` : mapped;
}

async function tableInfo(tx: Tx, table: string): Promise<TableInfo | null> {
  const [schema, name] = table.split('.');
  const cols = await tx`
    SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attgenerated <> '' AS generated, a.attnotnull AS not_null
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = ${name} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`;
  if (!cols.length) return null;
  const pk = await tx`
    SELECT a.attname AS name FROM pg_constraint p JOIN pg_class c ON c.oid = p.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL unnest(p.conkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_attribute a ON a.attrelid = p.conrelid AND a.attnum = k.attnum
    WHERE p.contype = 'p' AND n.nspname = ${schema} AND c.relname = ${name} ORDER BY k.ord`;
  const fks = await tx`
    SELECT (SELECT array_agg(a.attname ORDER BY k.ord) FROM unnest(f.conkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = k.attnum) AS cols,
      pn.nspname || '.' || pc.relname AS parent,
      (SELECT array_agg(a.attname ORDER BY k.ord) FROM unnest(f.confkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = f.confrelid AND a.attnum = k.attnum) AS parent_cols
    FROM pg_constraint f JOIN pg_class c ON c.oid = f.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_class pc ON pc.oid = f.confrelid JOIN pg_namespace pn ON pn.oid = pc.relnamespace
    WHERE f.contype = 'f' AND n.nspname = ${schema} AND c.relname = ${name}`;
  return {
    table,
    columns: cols.map((c) => ({ name: c.name, type: c.type, generated: c.generated, notNull: c.not_null })),
    pk: pk.map((p) => p.name),
    fks: fks.map((f) => ({ cols: f.cols, parent: f.parent, parentCols: f.parent_cols })),
    hasWorkspaceId: cols.some((c) => c.name === 'workspace_id'),
  };
}

async function discover(tx: Tx): Promise<TableInfo[]> {
  const names = await tx`
    SELECT n.nspname || '.' || c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND (n.nspname = 'public' OR n.nspname LIKE 'wapp\_%') ORDER BY 1`;
  const result: TableInfo[] = [];
  for (const { table } of names) {
    const info = await tableInfo(tx, table);
    if (info) result.push(info);
  }
  return result;
}

/**
 * Streams the rows of a read-only source query into a destination temp table. Rows travel as exact json text (never parsed in
 * JavaScript, so bigint/timestamp values are untouched) and are re-typed by the destination table's own column types.
 */
async function streamRows(src: Tx, dst: Tx, query: string, stage: string): Promise<void> {
  const json = `SELECT to_jsonb(r)::text AS j FROM (${query}) r`;
  for await (const batch of src.unsafe(json).cursor(500)) {
    if (!batch.length) continue;
    await dst.unsafe(`INSERT INTO ${stage} SELECT * FROM jsonb_populate_recordset(NULL::${stage}, $1::text::jsonb)`, ['[' + batch.map((r) => r.j).join(',') + ']']);
  }
}

/** Rows as exact json text from the read-only source (timestamps keep microseconds; nothing is re-typed in JavaScript). */
async function jsonRows(src: Tx, query: string, params: unknown[] = []): Promise<Array<Record<string, any>>> {
  const rows = await src.unsafe(`SELECT to_jsonb(r)::text AS j FROM (${query}) r`, params as never[]);
  return rows.map((r) => JSON.parse(r.j));
}

/** Inserts json rows through the destination table's own column types; unknown keys are ignored. */
async function insertJsonRows(dst: Tx, table: string, rows: Array<Record<string, any>>, columns?: string): Promise<number> {
  if (!rows.length) return 0;
  const res = await dst.unsafe(`INSERT INTO ${full(table)} ${columns ? `(${columns})` : ''}
    SELECT ${columns ?? '*'} FROM jsonb_populate_recordset(NULL::${full(table)}, $1::text::jsonb) ON CONFLICT DO NOTHING`, [JSON.stringify(rows)]);
  return res.count ?? 0;
}

/** Json rows may only drop a key when the destination lacks that column AND the value is empty everywhere. */
function assertNoLostColumns(table: string, rows: Array<Record<string, any>>, info: TableInfo | undefined, dropped: string[], failures: string[]) {
  if (!info || !rows.length) return;
  const known = new Set(info.columns.map((c) => c.name));
  for (const key of new Set(rows.flatMap((r) => Object.keys(r)))) {
    if (known.has(key)) continue;
    const populated = rows.filter((r) => { const v = r[key]; return v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0) && v !== '' && !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0); });
    if (populated.length) failures.push(`${table}.${key}: destination lacks this column and ${populated.length} source rows hold data in it`);
    else dropped.push(`${table}.${key}`);
  }
}

const SINGLE_UUID_ID = (info: TableInfo) =>
  info.pk.length === 1 && info.pk[0] === 'id' && info.columns.find((c) => c.name === 'id')?.type === 'uuid';

/**
 * Copies one workspace from `source` (read-only snapshot, never written) into a new workspace in `dest`, which may be a
 * different database. Everything is verified before commit; any failure rolls the destination back.
 */
export async function copyWorkspace(source: Sql, dest: Sql, options: CopyOptions): Promise<CopyReport> {
  const log = options.log ?? (() => {});
  return source.begin('isolation level repeatable read read only', async (srcRaw) => {
    const src = srcRaw as Tx;
    return dest.begin(async (dstRaw) => runCopy(src, dstRaw as Tx, options, log));
  }).catch((error) => {
    if (error instanceof RollbackWithReport) return error.report;
    throw error;
  });
}

async function runCopy(src: Tx, dst: Tx, options: CopyOptions, log: (m: string) => void): Promise<CopyReport> {
  const srcId = options.sourceWorkspaceId;
  if (!UUID_ONLY.test(srcId)) throw new Error('source workspace id must be a uuid');
  const failures: string[] = [];
  const droppedEmpty: string[] = [];
  const [{ is_super }] = await dst`SELECT current_setting('is_superuser') = 'on' AS is_super`;
  if (!is_super) throw new Error('workspace copy needs a destination role that may set session_replication_role (operator provisioning only)');

  const [sourceWs] = await src`SELECT * FROM flightdeck_pg_workspaces WHERE id = ${srcId}`;
  if (!sourceWs) throw new Error(`source workspace ${srcId} not found`);
  const ownerNpub = options.destOwnerNpub ?? sourceWs.workspace_owner_npub;
  const [sourceOwner] = await src`SELECT * FROM flightdeck_pg_actors WHERE npub = ${ownerNpub}`;
  if (!sourceOwner) throw new Error('destination owner has no actor row in the source; refusing to invent an owner');
  const destId = derivedUuid(`nstack-workspace-copy-v1|workspace|${srcId}|${options.destName}`);
  const serviceNpub = derivedWorkspaceServiceNpub(srcId, options.destName);
  await dst`SELECT pg_advisory_xact_lock(hashtextextended(${'workspace-copy:' + destId}, 0))`;

  /** Updates/deletes must be scoped to the destination workspace; inserts only add rows. */
  const write = async (statement: string, params: unknown[] = []) => {
    if (/^\s*(WITH\s.*?)?(UPDATE|DELETE FROM)\s/is.test(statement) && !statement.includes(destId)) {
      throw new Error(`refusing a modification that is not scoped to the destination workspace: ${statement.slice(0, 120)}`);
    }
    return dst.unsafe(statement, params as never[]);
  };

  await dst.unsafe(`CREATE TABLE IF NOT EXISTS workspace_copy_runs (
    run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_workspace_id uuid NOT NULL, dest_workspace_id uuid NOT NULL,
    dest_name text NOT NULL, status text NOT NULL, started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
    options jsonb NOT NULL DEFAULT '{}', report jsonb)`);
  await dst.unsafe(`CREATE TABLE IF NOT EXISTS workspace_copy_id_map (
    dest_workspace_id uuid NOT NULL, source_id uuid NOT NULL, dest_id uuid NOT NULL, entity text NOT NULL,
    PRIMARY KEY (dest_workspace_id, source_id))`);
  const [existingDest] = await dst`SELECT id, metadata FROM flightdeck_pg_workspaces WHERE id = ${destId}`;
  const repeat = Boolean(existingDest);
  if (existingDest && existingDest.metadata?.copy_provenance?.source_workspace_id !== srcId) {
    throw new Error('destination workspace id exists but was not created by a copy of this source; refusing');
  }
  if (existingDest && Boolean(existingDest.metadata?.copy_provenance?.preserve_entity_ids) !== Boolean(options.preserveEntityIds)) {
    // A repeat in the other id mode would insert a second, differently addressed copy of every entity beside the first.
    throw new Error('the destination copy was made in the other entity-id mode; roll it back before switching --preserve-entity-ids');
  }
  if (options.preserveEntityIds) {
    // Unchanged ids would collide with, or silently alias, anything else living in the destination database.
    const [{ others }] = await dst`SELECT count(*)::int AS others FROM flightdeck_pg_workspaces WHERE id <> ${destId}`;
    if (others) throw new Error(`preserveEntityIds needs an otherwise empty destination database, but ${others} other workspace(s) exist; refusing`);
  }
  const [{ run_id }] = await dst`
    INSERT INTO workspace_copy_runs (source_workspace_id, dest_workspace_id, dest_name, status, options)
    VALUES (${srcId}, ${destId}, ${options.destName}, 'running',
      ${dst.json({ dry_run: Boolean(options.dryRun), owner_npub: ownerNpub, include_members: options.includeMemberNpubs ?? [], members: options.members ?? 'all',
        preserve_entity_ids: Boolean(options.preserveEntityIds), excluded_tables: options.excludeTables ?? [] })})
    RETURNING run_id`;
  await dst`SET LOCAL session_replication_role = replica`;

  // ---- catalogs (source decides what exists; destination decides what can be written) ----
  const srcTables = await discover(src);
  const dstTables = await discover(dst);
  const dstByName = new Map(dstTables.map((t) => [t.table, t]));
  const sourceCounts = new Map<string, number>();
  for (const info of srcTables.filter((t) => t.hasWorkspaceId)) {
    const [{ n }] = await src.unsafe(`SELECT count(*)::int AS n FROM ${full(info.table)} WHERE workspace_id = $1`, [srcId]);
    sourceCounts.set(info.table, n);
  }
  const unclassified = srcTables.filter((t) => t.hasWorkspaceId && !isCopied(t.table) && !exclusionFor(t.table) && (sourceCounts.get(t.table) ?? 0) > 0);
  if (unclassified.length) throw new Error(`unclassified workspace tables hold rows; classify them in policy.ts: ${unclassified.map((t) => t.table).join(', ')}`);
  const optionExcluded = new Set(options.excludeTables ?? []);
  for (const t of optionExcluded) if (!isCopied(t)) throw new Error(`--exclude-table ${t} is not a copied table`);
  const copiedSrc = srcTables.filter((t) => t.hasWorkspaceId && isCopied(t.table) && !optionExcluded.has(t.table));
  const skippedMissing: string[] = [];
  const copied: TableInfo[] = [];
  for (const info of copiedSrc) {
    if (dstByName.has(info.table)) { copied.push(dstByName.get(info.table)!); continue; }
    if (!(options.allowMissingDestinationTables ?? []).includes(info.table) && (sourceCounts.get(info.table) ?? 0) > 0) {
      throw new Error(`destination lacks ${info.table}; install its schema or pass it in allowMissingDestinationTables`);
    }
    skippedMissing.push(info.table);
  }
  for (const name of COPIED_TABLES) if (!srcTables.some((t) => t.table === name)) log(`policy names a table absent from the source: ${name}`);

  // ---- members: owner plus explicit includes only ----
  const sourceMembers = await src`
    SELECT a.id, a.npub, a.kind, a.display_name FROM flightdeck_pg_workspace_memberships m
    JOIN flightdeck_pg_actors a ON a.id = m.actor_id WHERE m.workspace_id = ${srcId}`;
  const includeNpubs = options.members === 'listed' ? [...new Set([ownerNpub, ...(options.includeMemberNpubs ?? [])])] : sourceMembers.map((m) => m.npub);
  const includedActors = sourceMembers.filter((m) => includeNpubs.includes(m.npub));
  const excludedMembers = sourceMembers.filter((m) => !includeNpubs.includes(m.npub));
  if (!includedActors.some((m) => m.npub === ownerNpub)) throw new Error('destination owner is not a member of the source workspace; refusing to fabricate membership');
  for (const a of includedActors) if (!UUID_ONLY.test(a.id)) throw new Error('unexpected actor id');
  const includedLiteral = `ARRAY[${includedActors.map((a) => `'${a.id}'`).join(',')}]::uuid[]`;

  // ---- stage the source rows (raw, unmapped) in destination temp tables; the source session only ever reads ----
  const staged = new Map<string, { stage: string; mapped: string; info: TableInfo; cols: Column[]; count: number }>();
  let n = 0;
  const stageTable = async (info: TableInfo, where: string) => {
    const srcInfo = srcTables.find((t) => t.table === info.table)!;
    const cols = info.columns.filter((c) => !c.generated && srcInfo.columns.some((s) => s.name === c.name));
    for (const c of info.columns) {
      if (!c.generated && c.notNull && !srcInfo.columns.some((s) => s.name === c.name) && c.name !== 'workspace_id') {
        failures.push(`${info.table}: destination column ${c.name} is required but absent from the source`);
      }
    }
    for (const sc of srcInfo.columns) {
      if (sc.generated || info.columns.some((c) => c.name === sc.name)) continue;
      // A source column the destination schema no longer has may only be dropped when it carries no information: every
      // copied row is empty/null or still equals the column's own default.
      const [def] = await src.unsafe(`SELECT pg_get_expr(d.adbin, d.adrelid) AS expr FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
        WHERE d.adrelid = $1::regclass AND a.attname = $2`, [full(info.table), sc.name]);
      const isDefault = def?.expr && !/\b(now|random|gen_random_uuid|nextval|clock_timestamp)\b|\(/.test(def.expr.replace(/::[a-z ]+/gi, '')) ? ` AND s.${q(sc.name)} IS DISTINCT FROM (${def.expr})` : '';
      const [{ c }] = await src.unsafe(`SELECT count(*)::int AS c FROM ${full(info.table)} s WHERE ${where} AND s.${q(sc.name)} IS NOT NULL
        AND s.${q(sc.name)}::text NOT IN ('', '{}', '[]', 'false')${isDefault}`);
      if (c) failures.push(`${info.table}.${sc.name}: destination lacks this column and ${c} source rows hold non-default data in it`);
      else droppedEmpty.push(`${info.table}.${sc.name}`);
    }
    n += 1;
    const stage = `wc_s${n}`;
    const list = cols.map((c) => q(c.name)).join(', ');
    await dst.unsafe(`CREATE TEMP TABLE ${stage} ON COMMIT DROP AS SELECT ${list} FROM ${full(info.table)} WITH NO DATA`);
    await streamRows(src, dst, `SELECT ${list} FROM ${full(info.table)} s WHERE ${where}`, stage);
    const [{ c }] = await dst.unsafe(`SELECT count(*)::int AS c FROM ${stage}`);
    staged.set(info.table, { stage, mapped: `wc_m${n}`, info, cols, count: c });
    return c;
  };
  for (const info of copied) {
    const extra = info.table === 'public.flightdeck_pg_workspace_memberships' ? ` AND s.actor_id = ANY(${includedLiteral})` : '';
    await stageTable(info, `s.workspace_id = '${srcId}'${extra}`);
  }
  for (const child of CHILD_TABLES) {
    const info = dstByName.get(child.table);
    if (!info || !srcTables.some((t) => t.table === child.table)) continue;
    await stageTable(info, `s.${q(child.fk)} IN (SELECT id FROM ${full(child.parent)} WHERE workspace_id = '${srcId}')`);
  }
  log(`staged ${staged.size} tables`);

  // ---- id map ----
  await dst.unsafe(`CREATE TEMP TABLE wc_idmap (old uuid PRIMARY KEY, new uuid NOT NULL, entity text NOT NULL) ON COMMIT DROP`);
  await dst.unsafe(options.preserveEntityIds
    ? `CREATE OR REPLACE FUNCTION pg_temp.wc_new(o uuid) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT o $f$`
    : `CREATE OR REPLACE FUNCTION pg_temp.wc_new(o uuid) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$
    SELECT encode(set_byte(set_byte(b, 6, (get_byte(b, 6) & 15) | 80), 8, (get_byte(b, 8) & 63) | 128), 'hex')::uuid
    FROM (SELECT substring(sha256(convert_to('nstack-workspace-copy-v1|id|${destId}|' || o::text, 'UTF8')) from 1 for 16) AS b) s $f$`);
  await dst.unsafe(`CREATE OR REPLACE FUNCTION pg_temp.wc_m(u uuid) RETURNS uuid LANGUAGE sql STABLE AS $f$
    SELECT coalesce((SELECT new FROM pg_temp.wc_idmap WHERE old = u), u) $f$`);
  await dst.unsafe(`CREATE OR REPLACE FUNCTION pg_temp.wc_ma(u uuid[]) RETURNS uuid[] LANGUAGE sql STABLE AS $f$
    SELECT CASE WHEN u IS NULL THEN NULL ELSE coalesce((SELECT array_agg(pg_temp.wc_m(x) ORDER BY ord) FROM unnest(u) WITH ORDINALITY AS t(x, ord)), '{}') END $f$`);
  await dst.unsafe(`CREATE OR REPLACE FUNCTION pg_temp.wc_t(t text) RETURNS text LANGUAGE plpgsql STABLE AS $f$
    DECLARE r text := t; m text[]; n uuid;
    BEGIN
      IF t IS NULL OR t !~ '${UUID_RE}' THEN RETURN t; END IF;
      FOR m IN SELECT DISTINCT regexp_matches(t, '(${UUID_RE})', 'g') LOOP
        SELECT new INTO n FROM pg_temp.wc_idmap WHERE old = lower(m[1])::uuid;
        IF n IS NOT NULL THEN r := replace(r, m[1], n::text); END IF;
      END LOOP;
      RETURN r;
    END $f$`);
  // Signed Nostr events embedded in json are immutable evidence: they are copied verbatim, never re-addressed.
  await dst.unsafe(`CREATE OR REPLACE FUNCTION pg_temp.wc_tj(j jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE AS $f$
    DECLARE r jsonb; k text; v jsonb;
    BEGIN
      IF j IS NULL THEN RETURN NULL; END IF;
      CASE jsonb_typeof(j)
        WHEN 'string' THEN RETURN to_jsonb(pg_temp.wc_t(j #>> '{}'));
        WHEN 'object' THEN
          IF j ? 'sig' AND j ? 'pubkey' AND j ? 'kind' AND j ? 'id' THEN RETURN j; END IF;
          r := '{}'::jsonb;
          FOR k, v IN SELECT * FROM jsonb_each(j) LOOP r := r || jsonb_build_object(pg_temp.wc_t(k), pg_temp.wc_tj(v)); END LOOP;
          RETURN r;
        WHEN 'array' THEN
          SELECT coalesce(jsonb_agg(pg_temp.wc_tj(e) ORDER BY ord), '[]'::jsonb) INTO r FROM jsonb_array_elements(j) WITH ORDINALITY t(e, ord);
          RETURN r;
        ELSE RETURN j;
      END CASE;
    END $f$`);
  await dst.unsafe(`INSERT INTO wc_idmap VALUES ($1, $2, 'workspace')`, [srcId, destId]);
  for (const s of staged.values()) {
    if (SINGLE_UUID_ID(s.info)) {
      await dst.unsafe(`INSERT INTO wc_idmap SELECT id, pg_temp.wc_new(id), $1 FROM ${s.stage} ON CONFLICT DO NOTHING`, [s.info.table]);
    }
  }

  // ---- storage objects and actors referenced by the staged rows ----
  const tokenSet = new Set<string>();
  const addTokens = async (sqlText: string) => { for (const r of await dst.unsafe(sqlText)) tokenSet.add(r.t); };
  const objectRefs = new Set<string>();
  for (const s of staged.values()) {
    for (const fk of s.info.fks) {
      if (fk.parent !== 'public.v4_storage_objects' || fk.cols.length !== 1 || !s.cols.some((c) => c.name === fk.cols[0])) continue;
      for (const r of await dst.unsafe(`SELECT DISTINCT ${q(fk.cols[0])}::text AS t FROM ${s.stage} WHERE ${q(fk.cols[0])} IS NOT NULL`)) objectRefs.add(r.t);
    }
    for (const c of s.cols.filter((x) => isTextual(x) && !NO_REMAP_TEXT_COLUMNS.has(x.name))) {
      await addTokens(`SELECT DISTINCT lower(m[1]) AS t FROM ${s.stage} x CROSS JOIN LATERAL regexp_matches(x.${q(c.name)}::text, '(${UUID_RE})', 'g') m`);
    }
    for (const c of s.cols.filter((x) => x.type === 'uuid' && x.name !== 'id' && x.name !== 'workspace_id')) {
      await addTokens(`SELECT DISTINCT ${q(c.name)}::text AS t FROM ${s.stage} WHERE ${q(c.name)} IS NOT NULL`);
    }
  }
  const candidateIds = [...new Set([...tokenSet, ...objectRefs])].filter((t) => UUID_ONLY.test(t));
  const objectRows = await jsonRows(src, `SELECT * FROM v4_storage_objects WHERE id = ANY($1::uuid[])
    AND (id = ANY($2::uuid[]) OR pg_workspace_id IS NULL OR pg_workspace_id = $3) ORDER BY id`, [candidateIds, [...objectRefs], srcId]);
  const actorRows = await jsonRows(src, `SELECT * FROM flightdeck_pg_actors WHERE id = ANY($1::uuid[])`, [candidateIds]);
  if (objectRows.length) {
    await dst.unsafe(`INSERT INTO wc_idmap SELECT x, pg_temp.wc_new(x), 'storage_object' FROM unnest($1::uuid[]) x ON CONFLICT DO NOTHING`, [objectRows.map((r: any) => r.id)]);
  }

  // ---- destination workspace row, registration, actors ----
  const provenance = {
    source_workspace_id: srcId, run_id, source_name: sourceWs.name, copied_at: new Date().toISOString(), preserve_entity_ids: Boolean(options.preserveEntityIds),
    note: 'test copy; the original workspace is never written by this workspace',
  };
  const [ownerJson] = await jsonRows(src, `SELECT * FROM flightdeck_pg_actors WHERE id = $1`, [sourceOwner.id]);
  const allActors = actorRows.some((a) => a.id === sourceOwner.id) ? actorRows : [...actorRows, ownerJson];
  assertNoLostColumns('public.flightdeck_pg_actors', allActors, dstByName.get('public.flightdeck_pg_actors'), droppedEmpty, failures);
  // An actor is its npub: the same npub under a different id (or an id under a different npub) in the destination would
  // silently attribute content to the wrong person, so it aborts instead of being skipped by conflict handling.
  const known = await dst.unsafe(`SELECT id::text, npub FROM flightdeck_pg_actors WHERE id = ANY($1::uuid[]) OR npub = ANY($2::text[])`, [allActors.map((a) => a.id), allActors.map((a) => a.npub)]);
  for (const a of allActors) {
    const clash = known.find((k) => (k.id === a.id) !== (k.npub === a.npub));
    if (clash) throw new Error(`actor ${a.npub} exists in the destination with a different id/npub pairing; refusing to map authorship by guess`);
  }
  await insertJsonRows(dst, 'public.flightdeck_pg_actors', allActors);
  // Global permission registry rows the source has registered (e.g. lazily by feature modules) must exist for the grants.
  await insertJsonRows(dst, 'public.flightdeck_pg_permission_definitions', await jsonRows(src, `SELECT * FROM flightdeck_pg_permission_definitions`));
  const [destOwner] = await dst`SELECT id FROM flightdeck_pg_actors WHERE npub = ${ownerNpub}`;
  if (destOwner.id !== sourceOwner.id) throw new Error('destination already knows the owner under a different actor id; refusing to guess');
  await write(`INSERT INTO flightdeck_pg_workspaces
    (id, tower_service_npub, workspace_service_npub, workspace_owner_npub, app_npub, name, description, v4_workspace_id,
     created_by_actor_id, slug, avatar_url, metadata)
    VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9, $10, $11::text::jsonb) ON CONFLICT (id) DO NOTHING`,
    [destId, options.destTowerServiceNpub ?? sourceWs.tower_service_npub, serviceNpub, ownerNpub, sourceWs.app_npub, options.destName,
      `Test copy of ${sourceWs.name} (${new Date().toISOString().slice(0, 10)})`, destOwner.id,
      options.destName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), sourceWs.avatar_url,
      JSON.stringify({ copy_provenance: provenance })]);
  const registration = await jsonRows(src, `SELECT * FROM workspace_apps WHERE workspace_owner_npub = $1 AND app_npub = $2`, [ownerNpub, sourceWs.app_npub]);
  await insertJsonRows(dst, 'public.workspace_apps', registration);

  // ---- storage object rows and bytes (hash-verified on every run) ----
  const storage = { objects: 0, bytes: 0, copied: 0, reused: 0, missing: [] as string[], mismatched: [] as string[], blobs_rewritten: 0, blobs_verbatim_with_source_references: 0 };
  const idMap = new Map<string, string>((await dst.unsafe(`SELECT old::text AS o, new::text AS n FROM wc_idmap`)).map((r) => [r.o, r.n]));
  const mappedIds = new Set(idMap.keys());
  const objectsToInsert: Array<Record<string, any>> = [];
  for (const row of objectRows) {
    const newId = idMap.get(row.id)!;
    const groupId = row.owner_group_id ? (idMap.get(row.owner_group_id) ?? row.owner_group_id) : null;
    const newPath = buildStorageKey(newId, row.owner_npub, groupId, row.file_name);
    objectsToInsert.push({ ...row, id: newId, storage_path: newPath, owner_group_id: groupId, pg_workspace_id: destId, is_public: false,
      sha256_verified_etag: null, registered_app_npub: null,
      access_group_ids: (row.access_group_ids ?? []).map((g: string) => idMap.get(g) ?? g) });
  }
  assertNoLostColumns('public.v4_storage_objects', objectsToInsert, dstByName.get('public.v4_storage_objects'), droppedEmpty, failures);
  await insertJsonRows(dst, 'public.v4_storage_objects', objectsToInsert);
  // Bodies bound by hash to recovery rows stay byte-identical.
  const recovery = staged.get('public.flightdeck_pg_doc_recovery_versions');
  const protectedObjects = new Set<string>();
  if (recovery) {
    for (const col of ['storage_object_id', 'head_storage_object_id']) {
      if (!recovery.cols.some((c) => c.name === col)) continue;
      for (const r of await dst.unsafe(`SELECT DISTINCT ${q(col)}::text AS t FROM ${recovery.stage} WHERE ${q(col)} IS NOT NULL`)) protectedObjects.add(r.t);
    }
  }
  const uuidPattern = new RegExp(UUID_RE, 'g');
  for (const row of objectRows) {
    const target = objectsToInsert.find((o) => o.id === idMap.get(row.id))!;
    const newPath = target.storage_path as string;
    storage.objects += 1;
    storage.bytes += Number(row.size_bytes);
    if (!row.completed_at) continue;
    const sourceStat = await options.sourceBlobs.stat(row.storage_path);
    if (!sourceStat) { storage.missing.push(row.id); continue; }
    if (options.dryRun) continue;
    const bytes = await options.sourceBlobs.read(row.storage_path);
    if (!bytes) { storage.missing.push(row.id); continue; }
    const sourceSha = createHash('sha256').update(bytes).digest('hex');
    if (bytes.byteLength !== Number(row.size_bytes) || (row.sha256_hex && row.sha256_hex.toLowerCase() !== sourceSha)) { storage.mismatched.push(row.id); continue; }
    let content = bytes;
    const textual = /json|text|markdown|html/i.test(row.content_type || '');
    if (textual && REWRITE_CONTENT_TYPES.some((re) => re.test(row.content_type || '')) && !protectedObjects.has(row.id)) {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      let changed = false;
      const rewritten = text.replace(uuidPattern, (m) => { const n = idMap.get(m.toLowerCase()); if (n && n !== m.toLowerCase()) { changed = true; return n; } return m; });
      if (changed && !rewritten.includes('\uFFFD')) { content = new TextEncoder().encode(rewritten); storage.blobs_rewritten += 1; }
    } else if (textual && referencesMappedIds(bytes, mappedIds)) storage.blobs_verbatim_with_source_references += 1;
    const sha = createHash('sha256').update(content).digest('hex');
    if (sha !== sourceSha) {
      await write(`UPDATE v4_storage_objects SET sha256_hex = $2, size_bytes = $3 WHERE id = $1 AND pg_workspace_id = '${destId}'`, [target.id, sha, content.byteLength]);
    }
    const existing = await options.targetBlobs.read(newPath);
    if (existing && createHash('sha256').update(existing).digest('hex') === sha) { storage.reused += 1; continue; }
    await options.targetBlobs.write(newPath, content, row.content_type || 'application/octet-stream');
    const back = await options.targetBlobs.read(newPath);
    if (!back || createHash('sha256').update(back).digest('hex') !== sha) { storage.mismatched.push(row.id); continue; }
    storage.copied += 1;
  }

  // ---- owner-keyed parents referenced by copied rows (e.g. the app-db namespace registration) ----
  for (const s of orderedStagedEarly(staged)) {
    for (const fk of s.info.fks) {
      if (!COPIED_GLOBAL_PARENTS.has(fk.parent) || !fk.cols.every((c) => s.cols.some((x) => x.name === c))) continue;
      const tuples = await dst.unsafe(`SELECT DISTINCT ${fk.cols.map((c) => `${q(c)}::text`).join(', ')} FROM ${s.stage}`);
      for (const t of tuples) {
        const values = fk.cols.map((c) => t[c]);
        const where = fk.parentCols.map((c, i) => `${q(c)}::text = $${i + 1}`).join(' AND ');
        await insertJsonRows(dst, fk.parent, await jsonRows(src, `SELECT * FROM ${full(fk.parent)} WHERE ${where}`, values));
      }
    }
  }

  // ---- destination invariants the source predates ----
  // main's task_single_assignee_v1 migration installs its partial unique index only where history has no ambiguity and
  // preserves ambiguous tasks as documented exceptions. The copy preserves them identically instead of choosing an assignee.
  const adaptations: string[] = [];
  const assignments = staged.get('public.flightdeck_pg_task_assignments');
  if (assignments) {
    const [{ n: ambiguous }] = await dst.unsafe(`SELECT count(*)::int AS n FROM (SELECT task_id FROM ${assignments.stage}
      WHERE deleted_at IS NULL GROUP BY task_id HAVING count(*) > 1) x`);
    const [{ present }] = await dst`SELECT to_regclass('public.idx_fd_task_single_assignee') IS NOT NULL AS present`;
    if (ambiguous > 0 && present) {
      await dst.unsafe(`DROP INDEX public.idx_fd_task_single_assignee`);
      adaptations.push(`dropped idx_fd_task_single_assignee: ${ambiguous} source tasks keep multiple active assignment rows without an explicit primary (documented unresolved history; guard trigger still blocks new ones)`);
    }
  }

  // ---- map, then insert only absent primary keys ----
  const reportTables = new Map<string, TableReport>();
  const orderedStaged = [...staged.values()];
  for (const s of orderedStaged) {
    const hasMetadata = s.cols.some((c) => c.name === 'metadata' && c.type === 'jsonb');
    const exprs = s.cols.map((c) => `${mapExpr(c, 's', s.info.table, hasMetadata)} AS ${q(c.name)}`);
    await dst.unsafe(`CREATE TEMP TABLE ${s.mapped} ON COMMIT DROP AS SELECT ${exprs.join(', ')} FROM ${s.stage} s`);
    if (s.info.pk.length && s.info.pk.every((p) => s.cols.some((c) => c.name === p))) {
      await dst.unsafe(`CREATE UNIQUE INDEX ON ${s.mapped} (${s.info.pk.map(q).join(', ')})`);
    }
    const signed = hasMetadata ? (await dst.unsafe(`SELECT count(*)::int AS c FROM ${s.stage} WHERE metadata ? '${SIGNED_ROW_MARKER}'`))[0].c : 0;
    const pkJoin = (a: string, b: string) => s.info.pk.map((p) => `${a}.${q(p)} = ${b}.${q(p)}`).join(' AND ');
    const rowText = (alias: string) => `ROW(${s.cols.map((c) => `${alias}.${q(c.name)}`).join(', ')})::text`;
    const present = s.info.pk.length ? pkJoin('d', 'm') : `${rowText('d')} = ${rowText('m')}`;
    const [{ pre }] = await dst.unsafe(`SELECT count(*)::int AS pre FROM ${s.mapped} m WHERE EXISTS (SELECT 1 FROM ${full(s.info.table)} d WHERE ${present})`);
    const list = s.cols.map((c) => q(c.name)).join(', ');
    const res = await write(`INSERT INTO ${full(s.info.table)} (${list}) OVERRIDING SYSTEM VALUE
      SELECT ${s.cols.map((c) => `m.${q(c.name)}`).join(', ')} FROM ${s.mapped} m
      WHERE NOT EXISTS (SELECT 1 FROM ${full(s.info.table)} d WHERE ${present})`);
    reportTables.set(s.info.table, {
      table: s.info.table, source_rows: sourceCounts.get(s.info.table) ?? s.count, staged_rows: s.count, already_present: pre,
      inserted: res.count ?? 0, removed_by_closure: 0, destination_rows: 0, verified_rows: 0, mismatched_rows: 0, missing_rows: 0,
      verbatim_signed_rows: signed,
    });
    if ((res.count ?? 0) + pre !== s.count) failures.push(`${s.info.table}: staged ${s.count} but inserted ${res.count} with ${pre} already present`);
    log(`copied ${s.info.table}: ${res.count} new, ${pre} present, ${s.count} staged`);
  }
  for (const s of orderedStaged) {
    const tr = reportTables.get(s.info.table)!;
    const filtered = s.info.table === 'public.flightdeck_pg_workspace_memberships' || CHILD_TABLES.some((c) => c.table === s.info.table);
    if (!filtered && tr.staged_rows !== tr.source_rows) failures.push(`${s.info.table}: source has ${tr.source_rows} rows but ${tr.staged_rows} were staged`);
  }

  // ---- referential closure over the destination: rows whose parent is not in the copy do not stay ----
  await dst.unsafe(`CREATE TEMP TABLE wc_removed (tbl text NOT NULL, k text NOT NULL) ON COMMIT DROP`);
  for (let pass = 0; pass < 25; pass += 1) {
    let changed = 0;
    for (const s of orderedStaged) {
      if (!s.info.hasWorkspaceId) continue;
      for (const fk of s.info.fks) {
        const parent = dstByName.get(fk.parent);
        if (!parent || GUARANTEED_PARENTS.has(fk.parent)) continue;
        if (!fk.cols.every((c) => s.cols.some((x) => x.name === c))) continue;
        const parentScope = parent.hasWorkspaceId ? ` AND p.workspace_id = '${destId}'` : '';
        const join = fk.cols.map((c, i) => `p.${q(fk.parentCols[i])} = c.${q(c)}`).join(' AND ');
        const nonNull = fk.cols.map((c) => `c.${q(c)} IS NOT NULL`).join(' AND ');
        const key = s.info.pk.length ? `ROW(${s.info.pk.map((p) => `c.${q(p)}`).join(', ')})::text` : `c::text`;
        // Never null a reference to keep a row: a row whose parent is not in the copy is not part of the copy.
        const res = await write(`WITH gone AS (DELETE FROM ${full(s.info.table)} c WHERE c.workspace_id = '${destId}' AND ${nonNull}
          AND NOT EXISTS (SELECT 1 FROM ${full(fk.parent)} p WHERE ${join}${parentScope}) RETURNING ${key} AS k)
          INSERT INTO wc_removed SELECT '${s.info.table}', k FROM gone`);
        const removed = res.count ?? 0;
        reportTables.get(s.info.table)!.removed_by_closure += removed;
        changed += removed;
      }
    }
    if (!changed) break;
    if (pass === 24) failures.push('referential closure did not converge');
  }

  // ---- record projection (triggers are off for this session; use the server's own emit function) ----
  const projection = await rebuildRecordProjection(dst, destId, copied.map((t) => t.table), write);

  // ---- exact verification: every staged row is present with identical content or accounted for as removed ----
  for (const s of orderedStaged) {
    const tr = reportTables.get(s.info.table)!;
    const hasWs = s.info.hasWorkspaceId;
    const rowText = (alias: string) => `ROW(${s.cols.map((c) => `${alias}.${q(c.name)}`).join(', ')})::text`;
    if (s.info.pk.length) {
      const pkJoin = s.info.pk.map((p) => `d.${q(p)} = m.${q(p)}`).join(' AND ');
      const first = q(s.info.pk[0]);
      const [v] = await dst.unsafe(`SELECT
        count(*) FILTER (WHERE d.${first} IS NOT NULL)::int AS verified,
        count(*) FILTER (WHERE d.${first} IS NOT NULL AND ${rowText('d')} IS DISTINCT FROM ${rowText('m')})::int AS mismatched,
        count(*) FILTER (WHERE d.${first} IS NULL AND NOT EXISTS (SELECT 1 FROM wc_removed r WHERE r.tbl = '${s.info.table}' AND r.k = ROW(${s.info.pk.map((p) => `m.${q(p)}`).join(', ')})::text))::int AS missing
        FROM ${s.mapped} m LEFT JOIN ${full(s.info.table)} d ON ${pkJoin}`);
      tr.verified_rows = v.verified; tr.mismatched_rows = v.mismatched; tr.missing_rows = v.missing;
    } else {
      const [v] = await dst.unsafe(`SELECT count(*) FILTER (WHERE EXISTS (SELECT 1 FROM ${full(s.info.table)} d WHERE ${rowText('d')} = ${rowText('m')}))::int AS verified FROM ${s.mapped} m`);
      tr.verified_rows = v.verified;
      tr.missing_rows = Math.max(0, tr.staged_rows - v.verified - tr.removed_by_closure);
    }
    tr.destination_rows = hasWs ? (await dst.unsafe(`SELECT count(*)::int AS n FROM ${full(s.info.table)} WHERE workspace_id = '${destId}'`))[0].n : tr.verified_rows;
    // Rows that predate this run (repeat) may legitimately diverge from the source; a first run may not.
    const tolerated = repeat ? tr.already_present : 0;
    if (tr.mismatched_rows > tolerated) failures.push(`${s.info.table}: ${tr.mismatched_rows} rows differ from the remapped source`);
    if (tr.missing_rows) failures.push(`${s.info.table}: ${tr.missing_rows} staged rows are neither present nor accounted for`);
    if (!repeat && hasWs && tr.destination_rows !== tr.staged_rows - tr.removed_by_closure) {
      failures.push(`${s.info.table}: destination has ${tr.destination_rows} rows, expected ${tr.staged_rows - tr.removed_by_closure}`);
    }
  }

  // ---- reference audits ----
  await dst.unsafe(`CREATE TEMP TABLE wc_srcids (id uuid PRIMARY KEY, tbl text NOT NULL) ON COMMIT DROP`);
  await dst.unsafe(`CREATE TEMP TABLE wc_ids_in (id uuid) ON COMMIT DROP`);
  await dst.unsafe(`INSERT INTO wc_srcids VALUES ($1, 'public.flightdeck_pg_workspaces') ON CONFLICT DO NOTHING`, [srcId]);
  for (const info of srcTables) {
    if (!info.hasWorkspaceId || !SINGLE_UUID_ID(info)) continue;
    await streamRows(src, dst, `SELECT id FROM ${full(info.table)} WHERE workspace_id = '${srcId}'`, 'wc_ids_in');
    await dst.unsafe(`INSERT INTO wc_srcids SELECT id, $1 FROM wc_ids_in ON CONFLICT DO NOTHING`, [info.table]);
    await dst.unsafe(`TRUNCATE wc_ids_in`);
  }
  const { toExcluded, unmapped } = await auditReferences(dst, copied, destId);
  for (const u of unmapped) failures.push(`${u.table}.${u.column}: ${u.rows} rows still contain a source id that should have been remapped`);

  // ---- relationship check: no destination foreign key may dangle ----
  for (const info of copied) {
    if (!info.hasWorkspaceId) continue;
    for (const fk of info.fks) {
      const parent = dstByName.get(fk.parent);
      const parentScoped = parent?.hasWorkspaceId && fk.parent !== 'public.flightdeck_pg_workspaces';
      const join = fk.cols.map((c, i) => `p.${q(fk.parentCols[i])} = c.${q(c)}`).join(' AND ');
      const nonNull = fk.cols.map((c) => `c.${q(c)} IS NOT NULL`).join(' AND ');
      const [{ c }] = await dst.unsafe(`SELECT count(*)::int AS c FROM ${full(info.table)} c WHERE c.workspace_id = $1 AND ${nonNull}
        AND NOT EXISTS (SELECT 1 FROM ${full(fk.parent)} p WHERE ${join} ${parentScoped ? `AND p.workspace_id = '${destId}'` : ''})`, [destId]);
      if (c) failures.push(`${info.table}: ${c} dangling references to ${fk.parent}`);
    }
  }

  // ---- ownership readback ----
  const [destWs] = await dst`SELECT workspace_owner_npub FROM flightdeck_pg_workspaces WHERE id = ${destId}`;
  const [ownerMember] = await dst`SELECT role FROM flightdeck_pg_workspace_memberships WHERE workspace_id = ${destId} AND actor_id = ${destOwner.id}`;
  const [admins] = await dst`
    SELECT count(*)::int AS n FROM flightdeck_pg_group_memberships gm JOIN flightdeck_pg_groups g ON g.id = gm.group_id
    WHERE gm.workspace_id = ${destId} AND gm.actor_id = ${destOwner.id} AND g.name = 'Admins'`;
  const ownership = {
    workspace_owner_npub: destWs.workspace_owner_npub, owner_membership_role: ownerMember?.role ?? null,
    owner_in_admins: admins.n > 0, owner_actor_id: destOwner.id,
  };
  if (ownership.workspace_owner_npub !== ownerNpub) failures.push('destination workspace owner is not the requested owner');
  if (ownership.owner_membership_role !== 'owner') failures.push('owner does not hold the owner membership role');
  if (!ownership.owner_in_admins) failures.push('owner is not in the Admins group');
  if (storage.missing.length) failures.push(`${storage.missing.length} source objects have no bytes`);
  if (storage.mismatched.length) failures.push(`${storage.mismatched.length} object copies failed verification`);

  // ---- provenance ----
  await write(`INSERT INTO workspace_copy_id_map (dest_workspace_id, source_id, dest_id, entity)
    SELECT '${destId}', old, new, entity FROM wc_idmap ON CONFLICT DO NOTHING`);
  const excluded = srcTables.filter((t) => t.hasWorkspaceId && (exclusionFor(t.table) || optionExcluded.has(t.table))).map((t) => ({
    table: t.table, reason: exclusionFor(t.table) ?? 'generic-authoritative in the destination (excluded by option; imported through App Data)',
    source_rows: sourceCounts.get(t.table) ?? 0,
  }));
  const result: CopyReport = {
    run_id, source_workspace_id: srcId, destination_workspace_id: destId, destination_name: options.destName,
    dry_run: Boolean(options.dryRun), repeat, tables: [...reportTables.values()], excluded, skipped_missing_destination: skippedMissing,
    excluded_members: excludedMembers.map((m) => ({ npub: m.npub, kind: m.kind, display_name: m.display_name })),
    included_members: includedActors.map((m) => m.npub), actors_copied: allActors.length, storage, record_projection: projection,
    references_to_excluded_records: toExcluded, unmapped_source_references: unmapped, ownership, schema_adaptations: adaptations, dropped_empty_source_columns: droppedEmpty, failures,
  };
  await write(`UPDATE workspace_copy_runs SET status = $2, finished_at = now(), report = $3::text::jsonb WHERE run_id = $1 AND dest_workspace_id = '${destId}'`,
    [run_id, failures.length ? 'failed' : options.dryRun ? 'dry_run' : 'complete', JSON.stringify(result)]);
  if (failures.length || options.dryRun) throw new RollbackWithReport(result);
  return result;
}

function referencesMappedIds(bytes: Uint8Array, ids: Set<string>): boolean {
  const text = Buffer.from(bytes).toString('utf8');
  for (const m of text.matchAll(new RegExp(UUID_RE, 'g'))) if (ids.has(m[0].toLowerCase())) return true;
  return false;
}

/** Reproduces what the capture triggers would have emitted for the copied rows, using the server's own emit function. */
function orderedStagedEarly<T>(staged: Map<string, T>): T[] { return [...staged.values()]; }

async function rebuildRecordProjection(
  tx: Tx, dest: string, copiedTables: string[], write: (s: string, p?: unknown[]) => Promise<any>,
): Promise<Array<{ family: string; emitted: number }>> {
  const triggers = await tx`
    SELECT c.relname AS table, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND t.tgname LIKE 'fd_record_%' AND t.tgname <> 'fd_record_reset'`;
  const out: Array<{ family: string; emitted: number }> = [];
  for (const trigger of triggers) {
    const table = `public.${trigger.table}`;
    if (!copiedTables.includes(table)) continue;
    const capture = /flightdeck_pg_record_capture\('([a-z_]+)'\)/.exec(trigger.def);
    let family: string; let rowExpr = 'to_jsonb(t)';
    if (capture) family = capture[1];
    else if (/flightdeck_pg_scope_order_capture/.test(trigger.def)) { family = 'scope_order'; rowExpr = `to_jsonb(t) || jsonb_build_object('id', t.actor_id::text)`; }
    else if (/flightdeck_pg_thread_pin_capture/.test(trigger.def)) family = 'personal_pin';
    else continue;
    const res = await write(`SELECT flightdeck_pg_record_emit('${dest}'::uuid, '${family}', ${rowExpr}, 'upsert') FROM ${full(table)} t
      WHERE t.workspace_id = '${dest}' AND to_jsonb(t)->>'deleted_at' IS NULL AND to_jsonb(t)->>'archived_at' IS NULL
      AND NOT EXISTS (SELECT 1 FROM flightdeck_pg_record_current rc WHERE rc.workspace_id = '${dest}' AND rc.family = '${family}'
        AND rc.id = flightdeck_pg_record_identity('${family}', ${rowExpr})) ORDER BY t.ctid`);
    out.push({ family, emitted: res.count ?? 0 });
  }
  return out;
}

async function auditReferences(tx: Tx, copied: TableInfo[], dest: string) {
  const toExcluded: Array<{ table: string; column: string; rows: number }> = [];
  const unmapped: Array<{ table: string; column: string; rows: number }> = [];
  for (const info of copied) {
    for (const col of info.columns.filter((c) => isTextual(c) && !NO_REMAP_TEXT_COLUMNS.has(c.name))) {
      const rows = await tx.unsafe(`SELECT x.tbl, count(DISTINCT s.ctid)::int AS n,
          CASE WHEN EXISTS (SELECT 1 FROM wc_idmap i WHERE i.old = x.id AND i.new <> i.old) THEN 'unmapped'
               WHEN EXISTS (SELECT 1 FROM wc_idmap i WHERE i.old = x.id) THEN 'kept' ELSE 'excluded' END AS state
        FROM ${full(info.table)} s CROSS JOIN LATERAL regexp_matches(s.${q(col.name)}::text, '(${UUID_RE})', 'g') m
        JOIN wc_srcids x ON x.id = lower(m[1])::uuid WHERE s.workspace_id = $1
        ${info.columns.some((c) => c.name === 'metadata' && c.type === 'jsonb') ? `AND NOT (s.metadata ? '${SIGNED_ROW_MARKER}')` : ''} GROUP BY x.tbl, 3`, [dest]);
      for (const r of rows) {
        if (r.state === 'kept') continue; // preserved entity id: the destination holds that same entity, the reference is valid
        // Signed rows and immutable tables intentionally keep their original references; they are reported, not failed.
        const intentional = VERBATIM_TABLES.has(info.table) || col.name === 'metadata' || col.name === 'body';
        (r.state === 'unmapped' && !intentional ? unmapped : toExcluded)
          .push({ table: info.table, column: `${col.name} -> ${r.tbl.replace('public.flightdeck_pg_', '')}`, rows: r.n });
      }
    }
  }
  return { toExcluded, unmapped };
}

/** Removes a destination created by copyWorkspace: rows, provenance and copied object bytes. Never touches the source. */
export async function rollbackWorkspaceCopy(dest: Sql, destWorkspaceId: string, blobs: BlobStore): Promise<{ tables: Record<string, number>; objects: number }> {
  return dest.begin(async (txRaw) => {
    const tx = txRaw as Tx;
    const [ws] = await tx`SELECT metadata FROM flightdeck_pg_workspaces WHERE id = ${destWorkspaceId}`;
    if (!ws?.metadata?.copy_provenance?.source_workspace_id) throw new Error('refusing to remove a workspace that is not a workspace copy');
    await tx`SET LOCAL session_replication_role = replica`;
    const tables = await discover(tx);
    const removed: Record<string, number> = {};
    for (const child of CHILD_TABLES) {
      const res = await tx.unsafe(`DELETE FROM ${full(child.table)} WHERE ${q(child.fk)} IN (
        SELECT dest_id FROM workspace_copy_id_map WHERE dest_workspace_id = $1 AND entity = $2) /* ${destWorkspaceId} */`,
        [destWorkspaceId, child.parent]);
      if (res.count) removed[child.table] = res.count;
    }
    for (const info of tables) {
      if (!info.hasWorkspaceId || info.table === 'public.flightdeck_pg_workspaces') continue;
      const res = await tx.unsafe(`DELETE FROM ${full(info.table)} WHERE workspace_id = $1`, [destWorkspaceId]);
      if (res.count) removed[info.table] = res.count;
    }
    const objects = await tx`SELECT id, storage_path FROM v4_storage_objects WHERE pg_workspace_id = ${destWorkspaceId}`;
    await tx`DELETE FROM v4_storage_objects WHERE pg_workspace_id = ${destWorkspaceId}`;
    await tx`DELETE FROM workspace_copy_id_map WHERE dest_workspace_id = ${destWorkspaceId}`;
    await tx`UPDATE workspace_copy_runs SET status = 'rolled_back', finished_at = now() WHERE dest_workspace_id = ${destWorkspaceId}`;
    await tx`DELETE FROM flightdeck_pg_workspaces WHERE id = ${destWorkspaceId}`;
    for (const object of objects) await blobs.delete(object.storage_path).catch(() => {});
    return { tables: removed, objects: objects.length };
  });
}
