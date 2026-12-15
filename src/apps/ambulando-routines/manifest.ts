/**
 * Ambulando Routines: app-owned declarative schema for NStack App Data v5.
 *
 * This module is DATA plus pure builders. It registers no route, runs no migration and is never imported by
 * the server. The manifest is installed through the existing signed core installation API (preview, then exact
 * approval by the workspace owner). See docs/contract/ambulando-routines-v1.md.
 *
 * Authority model (all server enforced by the generic engine):
 *  - container tables are scoped to a routine resource (`routines.id` is the resource UUID);
 *  - `ambulando.routine_read|write` alias `resource.read|write`; agents authoring proposals need only write;
 *  - approvals are inserted/revoked only with `resource.manage` (`ambulando.routine_approve`), so an author
 *    cannot approve its own proposal unless the owner deliberately also granted manage;
 *  - state machines, immutability, monotonic fences, unique dedup keys and single-column foreign keys are
 *    declarative engine rules; compare-and-swap on row_version provides atomic claims and fencing.
 */
import type { Column, Manifest, Table } from '../../app-data/manifest';

export const ROUTINES_APP_SLUG = 'ambulando';
export const ROUTINES_MANIFEST_VERSION = 1;

export const VERBS = {
  read: 'ambulando.routine_read',
  write: 'ambulando.routine_write',
  approve: 'ambulando.routine_approve',
} as const;

const uuid = (extra: Partial<Column> = {}): Column => ({ type: 'uuid', ...extra });
const text = (max_len: number, extra: Partial<Column> = {}): Column => ({ type: 'text', max_len, ...extra });
const enumText = (values: string[], extra: Partial<Column> = {}): Column => ({ type: 'text', max_len: Math.max(...values.map(v => v.length)), enum: values, ...extra });
const ts = (extra: Partial<Column> = {}): Column => ({ type: 'timestamptz', ...extra });
const strings = (maxItems: number, maxLength: number): Pick<Column, 'type' | 'max_bytes' | 'schema'> => ({
  type: 'json', max_bytes: Math.min(65536, maxItems * (maxLength + 4) + 2),
  schema: { type: 'array', maxItems, items: { type: 'string', maxLength } },
});

export const STEP_KINDS = ['agent', 'function', 'decision', 'parallel', 'human_approval', 'document', 'html_artefact', 'napplet', 'file_data', 'trigger_routine'];
export const TRIGGER_KINDS = ['schedule', 'manual', 'nstack_event', 'api', 'routine'];
export const JOB_STATES = ['queued', 'claimed', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'abandoned'];
export const RUN_STATES = ['queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'abandoned'];
export const SIDE_EFFECT_STATES = ['none', 'pending', 'confirmed', 'reconcile_required'];

const container = (extra: Partial<Table['policy']> = {}): Table['policy'] => ({
  mode: 'container', read: VERBS.read, insert: VERBS.write, update_own: VERBS.write, update_any: VERBS.write, ...extra,
});
const insertOnly = (insert: string, extra: Partial<Table['policy']> = {}): Table['policy'] => ({ mode: 'container', read: VERBS.read, insert, ...extra });

/** Table declarations for the Routines families, keyed by logical table name. */
export function routinesTables(): Record<string, Table> {
  return {
    routines: {
      profile: 'MR', resource_key: true,
      columns: {
        id: uuid(),
        name: text(200),
        description: text(4000, { default: '' }),
        state: enumText(['active', 'paused', 'archived'], { default: 'active', initial: ['active', 'paused'], transitions: { active: ['paused', 'archived'], paused: ['active', 'archived'], archived: ['paused'] } }),
        assigned_device_id: uuid({ nullable: true }),
        active_approval_id: uuid({ nullable: true }),
        max_concurrent_runs: { type: 'int', default: 1 },
        missed_schedule: enumText(['catch_up_once', 'skip', 'catch_up_all'], { default: 'catch_up_once' }),
      },
      indexes: [['state'], ['assigned_device_id']],
      foreign_keys: [{ columns: ['active_approval_id'], table: 'routine_approvals', references: ['id'], on_delete: 'restrict' }],
      policy: container(),
    },
    routine_versions: {
      profile: 'MR',
      columns: {
        id: uuid(),
        routine_id: uuid({ immutable: true }),
        version_no: { type: 'int', immutable: true },
        supersedes_version_id: uuid({ nullable: true, immutable: true }),
        summary: text(4000, { immutable: true }),
        assigned_device_id: uuid({ immutable: true }),
        definition_sha256: text(64, { immutable: true }),
        permissions_sha256: text(64, { immutable: true }),
        step_count: { type: 'int', immutable: true },
        trigger_count: { type: 'int', immutable: true },
        inputs_json: text(16384, { immutable: true, default: '[]' }),
        outputs_json: text(16384, { immutable: true, default: '[]' }),
        state: enumText(['draft', 'proposed', 'withdrawn', 'superseded'], { default: 'draft', initial: ['draft', 'proposed'], transitions: { draft: ['proposed', 'withdrawn'], proposed: ['withdrawn', 'superseded'], withdrawn: [], superseded: [] } }),
      },
      indexes: [['routine_id', 'version_no'], ['routine_id', 'state']],
      unique: [['routine_id', 'version_no']],
      foreign_keys: [
        { columns: ['routine_id'], table: 'routines', references: ['id'], on_delete: 'restrict' },
        { columns: ['supersedes_version_id'], table: 'routine_versions', references: ['id'], on_delete: 'restrict' },
      ],
      policy: container(),
    },
    routine_steps: {
      profile: 'MR',
      columns: {
        id: uuid(),
        version_id: uuid({ immutable: true }),
        step_key: text(64, { immutable: true }),
        kind: enumText(STEP_KINDS, { immutable: true }),
        title: text(200, { immutable: true }),
        depends_on: { ...strings(100, 64), immutable: true },
        permissions: { ...strings(100, 128), immutable: true },
        config_json: text(32768, { immutable: true, default: '{}' }),
        function_source: text(32768, { immutable: true, nullable: true }),
      },
      indexes: [['version_id']],
      unique: [['version_id', 'step_key']],
      foreign_keys: [{ columns: ['version_id'], table: 'routine_versions', references: ['id'], on_delete: 'restrict' }],
      policy: container(),
    },
    routine_triggers: {
      profile: 'MR',
      columns: {
        id: uuid(),
        version_id: uuid({ immutable: true }),
        trigger_key: text(64, { immutable: true }),
        kind: enumText(TRIGGER_KINDS, { immutable: true }),
        config_json: text(8192, { immutable: true, default: '{}' }),
      },
      indexes: [['version_id']],
      unique: [['version_id', 'trigger_key']],
      foreign_keys: [{ columns: ['version_id'], table: 'routine_versions', references: ['id'], on_delete: 'restrict' }],
      policy: container(),
    },
    /** One immutable approval per exact version. Insert and revoke require resource.manage. */
    routine_approvals: {
      profile: 'MR',
      columns: {
        id: uuid(),
        version_id: uuid({ immutable: true }),
        definition_sha256: text(64, { immutable: true }),
        permissions_sha256: text(64, { immutable: true }),
        device_id: uuid({ immutable: true }),
        note: text(2000, { immutable: true, nullable: true }),
      },
      indexes: [['version_id']],
      unique: [['version_id']],
      foreign_keys: [{ columns: ['version_id'], table: 'routine_versions', references: ['id'], on_delete: 'restrict' }],
      policy: insertOnly(VERBS.approve, { delete_any: VERBS.approve }),
    },
    /** One row per Ambulando installation of the signed-in user; actor keyed, never shared with other users. */
    devices: {
      profile: 'MR', key_scope: 'actor',
      columns: {
        id: uuid(),
        name: text(128),
        platform: text(32),
        app_version: text(64, { nullable: true }),
        status: enumText(['online', 'sleeping', 'offline'], { default: 'online' }),
        last_seen_at: ts({ nullable: true, monotonic: 'increase' }),
        max_agent_jobs: { type: 'int', default: 10 },
        max_function_jobs: { type: 'int', default: 5 },
        reserved_interactive: { type: 'int', default: 2 },
        max_queued_jobs: { type: 'int', default: 500 },
        max_runs_per_routine: { type: 'int', default: 1 },
        missed_schedule: enumText(['catch_up_once', 'skip', 'catch_up_all'], { default: 'catch_up_once' }),
      },
      indexes: [['status']],
      policy: { mode: 'owner_only' },
    },
    /** Trigger de-duplication ledger: one row per (routine, trigger, occurrence), independent of version. */
    trigger_occurrences: {
      profile: 'MR',
      columns: {
        id: uuid(),
        routine_id: uuid({ immutable: true }),
        trigger_key: text(64, { immutable: true }),
        trigger_kind: enumText(TRIGGER_KINDS, { immutable: true }),
        occurrence_key: text(256, { immutable: true }),
        occurred_at: ts({ immutable: true }),
      },
      indexes: [['routine_id'], ['routine_id', 'occurred_at']],
      unique: [['routine_id', 'trigger_key', 'occurrence_key']],
      foreign_keys: [{ columns: ['routine_id'], table: 'routines', references: ['id'], on_delete: 'restrict' }],
      policy: container(),
    },
    routine_runs: {
      profile: 'MR',
      columns: {
        id: uuid(),
        routine_id: uuid({ immutable: true }),
        version_id: uuid({ immutable: true }),
        approval_id: uuid({ immutable: true }),
        occurrence_id: uuid({ nullable: true, immutable: true }),
        device_id: uuid({ immutable: true }),
        trigger_kind: enumText(TRIGGER_KINDS, { immutable: true }),
        state: enumText(RUN_STATES, { default: 'queued', initial: ['queued'], transitions: {
          queued: ['running', 'waiting', 'cancelled', 'abandoned'], running: ['waiting', 'succeeded', 'failed', 'cancelled', 'abandoned'],
          waiting: ['running', 'cancelled', 'failed', 'abandoned'], succeeded: [], failed: [], cancelled: [], abandoned: [] } }),
        queued_at: ts({ immutable: true }),
        started_at: ts({ nullable: true }),
        finished_at: ts({ nullable: true }),
        summary: text(4000, { nullable: true }),
        inputs_json: text(16384, { immutable: true, default: '{}' }),
      },
      indexes: [['routine_id'], ['routine_id', 'queued_at'], ['device_id', 'state'], ['state', 'queued_at']],
      unique: [['occurrence_id']],
      foreign_keys: [
        { columns: ['routine_id'], table: 'routines', references: ['id'], on_delete: 'restrict' },
        { columns: ['version_id'], table: 'routine_versions', references: ['id'], on_delete: 'restrict' },
        { columns: ['approval_id'], table: 'routine_approvals', references: ['id'], on_delete: 'restrict' },
        { columns: ['occurrence_id'], table: 'trigger_occurrences', references: ['id'], on_delete: 'restrict' },
      ],
      policy: container(),
    },
    /** The queue. Claims are CAS updates; `fence` records the claim epoch and every worker write is fenced by CAS. */
    run_jobs: {
      profile: 'MR',
      columns: {
        id: uuid(),
        run_id: uuid({ immutable: true }),
        step_key: text(64, { immutable: true }),
        attempt: { type: 'int', immutable: true, default: 1 },
        kind: enumText(['agent', 'function', 'interactive'], { immutable: true }),
        device_id: uuid({ immutable: true }),
        priority: { type: 'int', immutable: true, default: 0 },
        enqueued_at: ts({ immutable: true }),
        available_at: ts(),
        state: enumText(JOB_STATES, { default: 'queued', initial: ['queued'], transitions: {
          queued: ['claimed', 'cancelled'],
          claimed: ['running', 'queued', 'succeeded', 'failed', 'cancelled', 'abandoned'],
          running: ['waiting', 'queued', 'succeeded', 'failed', 'cancelled', 'abandoned'],
          waiting: ['running', 'queued', 'cancelled', 'abandoned'],
          succeeded: [], failed: [], cancelled: [], abandoned: [] } }),
        fence: { type: 'bigint', default: '0', monotonic: 'increase' },
        claimed_by: text(128, { nullable: true }),
        claimed_at: ts({ nullable: true }),
        lease_expires_at: ts({ nullable: true }),
        heartbeat_at: ts({ nullable: true }),
        side_effect: enumText(SIDE_EFFECT_STATES, { default: 'none', transitions: {
          none: ['pending'], pending: ['confirmed', 'reconcile_required', 'none'], reconcile_required: ['confirmed', 'none'], confirmed: [] } }),
        error_code: text(64, { nullable: true }),
      },
      indexes: [['device_id', 'state', 'priority'], ['device_id', 'state', 'enqueued_at'], ['run_id'], ['state', 'lease_expires_at']],
      unique: [['run_id', 'step_key', 'attempt']],
      foreign_keys: [{ columns: ['run_id'], table: 'routine_runs', references: ['id'], on_delete: 'restrict' }],
      policy: container(),
    },
    step_results: {
      profile: 'MR',
      columns: {
        id: uuid(),
        run_id: uuid({ immutable: true }),
        job_id: uuid({ immutable: true }),
        step_key: text(64, { immutable: true }),
        attempt: { type: 'int', immutable: true },
        fence: { type: 'bigint', immutable: true },
        state: enumText(['succeeded', 'failed', 'cancelled', 'skipped'], { immutable: true }),
        result: text(32768, { immutable: true }),
        data_json: text(32768, { immutable: true, nullable: true }),
        dir_ref_id: uuid({ nullable: true, immutable: true }),
        started_at: ts({ nullable: true, immutable: true }),
        finished_at: ts({ immutable: true }),
      },
      indexes: [['run_id'], ['run_id', 'step_key']],
      unique: [['job_id'], ['run_id', 'step_key', 'attempt']],
      foreign_keys: [
        { columns: ['run_id'], table: 'routine_runs', references: ['id'], on_delete: 'restrict' },
        { columns: ['job_id'], table: 'run_jobs', references: ['id'], on_delete: 'restrict' },
        { columns: ['dir_ref_id'], table: 'artifact_refs', references: ['id'], on_delete: 'restrict' },
      ],
      policy: insertOnly(VERBS.write),
    },
    /** Metadata for private S3 bytes; bytes bind to this row through the record-bound object API. */
    artifact_refs: {
      profile: 'MR',
      columns: {
        id: uuid(),
        run_id: uuid({ immutable: true }),
        producer_job_id: uuid({ immutable: true }),
        producer_fence: { type: 'bigint', immutable: true },
        parent_ref_id: uuid({ nullable: true, immutable: true }),
        kind: enumText(['file', 'dir'], { immutable: true }),
        rel_path: text(1024, { immutable: true }),
        content_type: text(128, { nullable: true, immutable: true }),
        size_bytes: { type: 'bigint', nullable: true, immutable: true },
        sha256_hex: text(64, { nullable: true, immutable: true }),
        object_id: uuid({ nullable: true }),
        state: enumText(['pending', 'stored', 'failed'], { default: 'pending', initial: ['pending'], transitions: { pending: ['stored', 'failed'], failed: ['pending'], stored: [] } }),
      },
      indexes: [['run_id'], ['producer_job_id']],
      unique: [['producer_job_id', 'rel_path']],
      foreign_keys: [
        { columns: ['run_id'], table: 'routine_runs', references: ['id'], on_delete: 'restrict' },
        { columns: ['producer_job_id'], table: 'run_jobs', references: ['id'], on_delete: 'restrict' },
        { columns: ['parent_ref_id'], table: 'artifact_refs', references: ['id'], on_delete: 'restrict' },
      ],
      policy: container(),
    },
    /** Append-only execution log and history. */
    run_events: {
      profile: 'IH',
      columns: {
        id: uuid(),
        run_id: uuid(),
        job_id: uuid({ nullable: true }),
        step_key: text(64, { nullable: true }),
        seq: { type: 'bigint' },
        level: enumText(['debug', 'info', 'warn', 'error']),
        kind: text(32),
        message: text(4096),
        occurred_at: ts(),
      },
      indexes: [['run_id', 'seq']],
      unique: [['run_id', 'seq']],
      foreign_keys: [{ columns: ['run_id'], table: 'routine_runs', references: ['id'], on_delete: 'restrict' }],
      policy: insertOnly(VERBS.write),
    },
  };
}

/** Standalone first manifest for a fresh/core workspace namespace. */
export function routinesManifest(version = ROUTINES_MANIFEST_VERSION): Manifest {
  return {
    version, app_slug: ROUTINES_APP_SLUG,
    verbs: { [VERBS.read]: 'resource.read', [VERBS.write]: 'resource.write', [VERBS.approve]: 'resource.manage' },
    tables: routinesTables(),
  };
}

/**
 * Additive successor of an existing Ambulando manifest: keeps every existing table/verb byte-identical, adds the
 * Routines tables and verbs, and declares the base as the legacy read profile so older clients keep their view.
 */
export function routinesSuccessor(base: Manifest): Manifest {
  const next: Manifest = {
    ...structuredClone(base), version: base.version + 1, legacy_read_version: base.version,
    verbs: { ...base.verbs, ...routinesManifest().verbs },
    tables: { ...structuredClone(base.tables), ...routinesTables() },
  };
  for (const name of Object.keys(routinesTables())) if (name in base.tables) throw new Error(`table_name_collision:${name}`);
  return next;
}
