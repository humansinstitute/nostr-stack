/**
 * Typed persistence and claim contract for Ambulando Routines over NStack App Data v5.
 *
 * Pure planners: every function returns `{method, path, body}` request plans (or batch operations) and performs no
 * I/O or signing, so any client (desktop, helper, agent) signs and sends them with its own NIP-98 transport.
 * Server-enforced guarantees (CAS, state machines, immutability, unique keys, foreign keys, resource ACLs) are
 * declared in manifest.ts; this module adds the client-verifiable checks the engine cannot express (digest binding,
 * device assignment, lease arithmetic) and builds requests whose atomicity/fencing the server enforces.
 */
import { createHash } from 'node:crypto';

export type Uuid = string;
export type Dec = string; // bigint and row versions travel as decimal strings

export type AppBase = { workspaceId: Uuid; appNpub: string };
export type HttpPlan = { method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT'; path: string; body?: Record<string, unknown> };
export type BatchOp = { table: string; key: string; kind: 'insert' | 'update' | 'delete'; expected_row_version: Dec; data?: Record<string, unknown>; container_id?: Uuid };

export class RoutineContractError extends Error {
  constructor(readonly code: RoutineContractCode, detail = '') { super(detail ? `${code}: ${detail}` : code); }
}
export type RoutineContractCode =
  | 'digest_mismatch' | 'permissions_mismatch' | 'approval_mismatch' | 'not_active_approval' | 'device_mismatch' | 'routine_not_active'
  | 'wrong_device' | 'job_not_claimable' | 'job_not_available' | 'lease_not_expired' | 'reconcile_required' | 'bad_graph' | 'too_many_operations' | 'lease_expired' | 'bad_input';

// ---- row shapes (only fields clients read; system fields are server derived) ----
export type SystemFields = { workspace_id: Uuid; row_version: Dec; created_at: string; updated_at: string; created_by_actor_id: Uuid; updated_by_actor_id: Uuid; container_id: Uuid | null; deleted_at: string | null };
export type Routine = SystemFields & { id: Uuid; name: string; description: string; state: 'active' | 'paused' | 'archived'; assigned_device_id: Uuid | null; active_approval_id: Uuid | null; max_concurrent_runs: number; missed_schedule: string };
export type RoutineVersion = SystemFields & { id: Uuid; routine_id: Uuid; version_no: number; supersedes_version_id: Uuid | null; summary: string; assigned_device_id: Uuid; definition_sha256: string; permissions_sha256: string; step_count: number; trigger_count: number; inputs_json: string; outputs_json: string; state: 'draft' | 'proposed' | 'withdrawn' | 'superseded' };
export type RoutineStep = SystemFields & { id: Uuid; version_id: Uuid; step_key: string; kind: string; title: string; depends_on: string[]; permissions: string[]; config_json: string; function_source: string | null };
export type RoutineTrigger = SystemFields & { id: Uuid; version_id: Uuid; trigger_key: string; kind: string; config_json: string };
export type RoutineApproval = SystemFields & { id: Uuid; version_id: Uuid; definition_sha256: string; permissions_sha256: string; device_id: Uuid; note: string | null };
export type RunJob = SystemFields & { id: Uuid; run_id: Uuid; step_key: string; attempt: number; kind: 'agent' | 'function' | 'interactive'; device_id: Uuid; priority: number; enqueued_at: string; available_at: string; state: string; fence: Dec; claimed_by: string | null; claimed_at: string | null; lease_expires_at: string | null; heartbeat_at: string | null; side_effect: 'none' | 'pending' | 'confirmed' | 'reconcile_required'; error_code: string | null };

// ---- canonical digests ----
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const o = value as Record<string, unknown>;
  return '{' + Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(o[k])).join(',') + '}';
}
export const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export type StepSpec = { step_key: string; kind: string; title: string; depends_on?: string[]; permissions?: string[]; config_json?: string; function_source?: string | null };
export type TriggerSpec = { trigger_key: string; kind: string; config_json?: string };
type DigestVersion = { assigned_device_id: Uuid; summary: string; inputs_json?: string; outputs_json?: string };

const stepForDigest = (s: StepSpec) => ({ step_key: s.step_key, kind: s.kind, title: s.title, depends_on: [...(s.depends_on ?? [])].sort(), permissions: [...(s.permissions ?? [])].sort(), config_json: s.config_json ?? '{}', function_source: s.function_source ?? null });
const triggerForDigest = (t: TriggerSpec) => ({ trigger_key: t.trigger_key, kind: t.kind, config_json: t.config_json ?? '{}' });

/** Exact content the user reviews: version header, every step (with function source) and every trigger. */
export function definitionDigest(v: DigestVersion, steps: StepSpec[], triggers: TriggerSpec[]): string {
  return sha256Hex(canonicalJson({
    assigned_device_id: v.assigned_device_id, summary: v.summary, inputs_json: v.inputs_json ?? '[]', outputs_json: v.outputs_json ?? '[]',
    steps: steps.map(stepForDigest).sort((a, b) => a.step_key.localeCompare(b.step_key)),
    triggers: triggers.map(triggerForDigest).sort((a, b) => a.trigger_key.localeCompare(b.trigger_key)),
  }));
}
/** Permissions the approval grants, per step (least privilege). */
export function permissionsDigest(steps: StepSpec[]): string {
  return sha256Hex(canonicalJson(steps.map(s => ({ step_key: s.step_key, permissions: [...(s.permissions ?? [])].sort() })).sort((a, b) => a.step_key.localeCompare(b.step_key))));
}

/** Rejects duplicate keys, unknown dependencies and cycles before anything is written. */
export function assertStepGraph(steps: StepSpec[]): void {
  const keys = new Set<string>();
  for (const s of steps) { if (keys.has(s.step_key)) throw new RoutineContractError('bad_graph', `duplicate ${s.step_key}`); keys.add(s.step_key); }
  const deps = new Map(steps.map(s => [s.step_key, s.depends_on ?? []]));
  for (const [k, d] of deps) for (const x of d) if (!keys.has(x) || x === k) throw new RoutineContractError('bad_graph', `${k} depends on ${x}`);
  const state = new Map<string, 1 | 2>();
  const visit = (k: string) => {
    if (state.get(k) === 2) return; if (state.get(k) === 1) throw new RoutineContractError('bad_graph', `cycle at ${k}`);
    state.set(k, 1); for (const x of deps.get(k)!) visit(x); state.set(k, 2);
  };
  for (const k of keys) visit(k);
}

// ---- generic request builders ----
export const appBase = (b: AppBase) => `/api/v5/workspaces/${b.workspaceId}/apps/${b.appNpub}`;
export const rowPath = (b: AppBase, table: string, key: Uuid) => `${appBase(b)}/tables/${table}/rows/${key}`;
export const insertRow = (b: AppBase, table: string, key: Uuid, data: Record<string, unknown>, container: Uuid | null, mutationId: string): HttpPlan =>
  ({ method: 'POST', path: rowPath(b, table, key), body: { client_mutation_id: mutationId, expected_row_version: '0', ...(container ? { container_id: container } : {}), data } });
export const updateRow = (b: AppBase, table: string, key: Uuid, expected: Dec, data: Record<string, unknown>, mutationId: string): HttpPlan =>
  ({ method: 'PATCH', path: rowPath(b, table, key), body: { client_mutation_id: mutationId, expected_row_version: expected, data } });
export const batchPlan = (b: AppBase, ops: BatchOp[], mutationId: string): HttpPlan => {
  if (ops.length < 1 || ops.length > 100) throw new RoutineContractError('too_many_operations', String(ops.length));
  return { method: 'POST', path: `${appBase(b)}/batch`, body: { client_mutation_id: mutationId, ops } };
};
export const queryPlan = (b: AppBase, table: string, q: { where?: { column: string; op: string; value?: unknown }[]; order?: { column: string; direction: 'asc' | 'desc' }[]; after?: string; limit?: number }): HttpPlan =>
  ({ method: 'POST', path: `${appBase(b)}/tables/${table}/query`, body: { limit: 50, ...q } });

const ins = (table: string, key: Uuid, container: Uuid, data: Record<string, unknown>): BatchOp => ({ table, key, kind: 'insert', expected_row_version: '0', container_id: container, data });
const upd = (table: string, key: Uuid, expected: Dec, data: Record<string, unknown>): BatchOp => ({ table, key, kind: 'update', expected_row_version: expected, data });

// ---- authoring: propose an immutable version atomically ----
export type ProposalInput = {
  routineId: Uuid; versionId: Uuid; versionNo: number; summary: string; assignedDeviceId: Uuid; supersedesVersionId?: Uuid | null;
  inputs?: unknown[]; outputs?: unknown[]; steps: (StepSpec & { id: Uuid })[]; triggers: (TriggerSpec & { id: Uuid })[];
};
/** One batch: version header (state proposed) + every step + every trigger. All-or-nothing; digests are bound to content. */
export function planProposal(b: AppBase, p: ProposalInput, mutationId: string): HttpPlan {
  assertStepGraph(p.steps);
  const inputs_json = JSON.stringify(p.inputs ?? []), outputs_json = JSON.stringify(p.outputs ?? []);
  const ops: BatchOp[] = [ins('routine_versions', p.versionId, p.routineId, {
    routine_id: p.routineId, version_no: p.versionNo, supersedes_version_id: p.supersedesVersionId ?? null, summary: p.summary,
    assigned_device_id: p.assignedDeviceId, definition_sha256: definitionDigest({ assigned_device_id: p.assignedDeviceId, summary: p.summary, inputs_json, outputs_json }, p.steps, p.triggers),
    permissions_sha256: permissionsDigest(p.steps), step_count: p.steps.length, trigger_count: p.triggers.length, inputs_json, outputs_json, state: 'proposed',
  })];
  for (const s of p.steps) ops.push(ins('routine_steps', s.id, p.routineId, { version_id: p.versionId, step_key: s.step_key, kind: s.kind, title: s.title, depends_on: s.depends_on ?? [], permissions: s.permissions ?? [], config_json: s.config_json ?? '{}', function_source: s.function_source ?? null }));
  for (const t of p.triggers) ops.push(ins('routine_triggers', t.id, p.routineId, { version_id: p.versionId, trigger_key: t.trigger_key, kind: t.kind, config_json: t.config_json ?? '{}' }));
  return batchPlan(b, ops, mutationId);
}

/** Recompute both digests from the rows actually fetched; refuse anything incomplete, edited or foreign. */
export function verifyVersionContent(v: RoutineVersion, steps: RoutineStep[], triggers: RoutineTrigger[]): void {
  if (steps.length !== v.step_count || triggers.length !== v.trigger_count) throw new RoutineContractError('digest_mismatch', 'step or trigger count');
  if (steps.some(s => s.version_id !== v.id || s.deleted_at) || triggers.some(t => t.version_id !== v.id || t.deleted_at)) throw new RoutineContractError('digest_mismatch', 'foreign or deleted row');
  const d = definitionDigest(v, steps, triggers);
  if (d !== v.definition_sha256) throw new RoutineContractError('digest_mismatch');
  if (permissionsDigest(steps) !== v.permissions_sha256) throw new RoutineContractError('permissions_mismatch');
}

/** Review payload: exactly what the user approves (version, machine, inputs/outputs, permissions per step). */
export function approvalReview(v: RoutineVersion, steps: RoutineStep[], triggers: RoutineTrigger[]) {
  verifyVersionContent(v, steps, triggers);
  return { version_id: v.id, version_no: v.version_no, summary: v.summary, assigned_device_id: v.assigned_device_id, inputs: JSON.parse(v.inputs_json), outputs: JSON.parse(v.outputs_json),
    steps: steps.map(s => ({ step_key: s.step_key, kind: s.kind, title: s.title, depends_on: s.depends_on, permissions: s.permissions, has_function_source: s.function_source !== null })),
    triggers: triggers.map(t => ({ trigger_key: t.trigger_key, kind: t.kind })), definition_sha256: v.definition_sha256, permissions_sha256: v.permissions_sha256 };
}

/**
 * Approval batch (caller needs resource.manage): insert the approval, point the routine at it, and supersede the
 * previously active version. The previous version and its approval rows are preserved untouched.
 */
export function planApproval(b: AppBase, a: { routine: Routine; version: RoutineVersion; steps: RoutineStep[]; triggers: RoutineTrigger[]; approvalId: Uuid; note?: string | null; previousVersion?: RoutineVersion | null }, mutationId: string): HttpPlan {
  verifyVersionContent(a.version, a.steps, a.triggers);
  if (a.version.routine_id !== a.routine.id || a.version.state !== 'proposed') throw new RoutineContractError('approval_mismatch', 'version is not a proposal of this routine');
  const ops: BatchOp[] = [
    ins('routine_approvals', a.approvalId, a.routine.id, { version_id: a.version.id, definition_sha256: a.version.definition_sha256, permissions_sha256: a.version.permissions_sha256, device_id: a.version.assigned_device_id, note: a.note ?? null }),
    upd('routines', a.routine.id, a.routine.row_version, { active_approval_id: a.approvalId, assigned_device_id: a.version.assigned_device_id }),
  ];
  if (a.previousVersion && a.previousVersion.state === 'proposed' && a.previousVersion.id !== a.version.id) ops.push(upd('routine_versions', a.previousVersion.id, a.previousVersion.row_version, { state: 'superseded' }));
  return batchPlan(b, ops, mutationId);
}

/** Everything a worker verifies before executing any run step. Throws; never returns false. */
export function verifyExecutable(x: { routine: Routine; version: RoutineVersion; steps: RoutineStep[]; triggers: RoutineTrigger[]; approval: RoutineApproval; deviceId: Uuid }): void {
  const { routine, version, approval } = x;
  if (routine.state !== 'active' || routine.deleted_at) throw new RoutineContractError('routine_not_active');
  if (routine.active_approval_id !== approval.id) throw new RoutineContractError('not_active_approval');
  if (approval.deleted_at || approval.version_id !== version.id || version.routine_id !== routine.id) throw new RoutineContractError('approval_mismatch');
  if (approval.definition_sha256 !== version.definition_sha256 || approval.permissions_sha256 !== version.permissions_sha256) throw new RoutineContractError('approval_mismatch', 'digest');
  verifyVersionContent(version, x.steps, x.triggers);
  if (approval.device_id !== x.deviceId || routine.assigned_device_id !== x.deviceId || version.assigned_device_id !== x.deviceId) throw new RoutineContractError('device_mismatch');
}

// ---- triggers: de-duplicated occurrence + run + root jobs, atomically ----
export type OccurrenceInput = { occurrenceId: Uuid; runId: Uuid; trigger_key: string; trigger_kind: string; occurrence_key: string; occurredAt: string; nowIso: string; inputs?: unknown; jobs: { id: Uuid; step_key: string; kind: 'agent' | 'function' | 'interactive'; priority?: number }[] };
/**
 * The unique (routine, trigger_key, occurrence_key) ledger row is inserted first: a duplicate delivery fails the whole
 * batch with 422 constraint_violation, so exactly one run exists per occurrence even under concurrent delivery.
 */
export function planOccurrence(b: AppBase, x: { routine: Routine; version: RoutineVersion; steps: RoutineStep[]; triggers: RoutineTrigger[]; approval: RoutineApproval; deviceId: Uuid }, o: OccurrenceInput, mutationId: string): HttpPlan {
  verifyExecutable(x);
  const stepKeys = new Set(x.steps.map(s => s.step_key));
  if (!x.triggers.some(t => t.trigger_key === o.trigger_key && t.kind === o.trigger_kind) && o.trigger_kind !== 'manual') throw new RoutineContractError('bad_input', 'trigger not in approved version');
  const roots = new Set(x.steps.filter(s => s.depends_on.length === 0).map(s => s.step_key));
  for (const j of o.jobs) if (!stepKeys.has(j.step_key) || !roots.has(j.step_key)) throw new RoutineContractError('bad_input', `job ${j.step_key} is not a root step`);
  const c = x.routine.id;
  return batchPlan(b, [
    ins('trigger_occurrences', o.occurrenceId, c, { routine_id: c, trigger_key: o.trigger_key, trigger_kind: o.trigger_kind, occurrence_key: o.occurrence_key, occurred_at: o.occurredAt }),
    ins('routine_runs', o.runId, c, { routine_id: c, version_id: x.version.id, approval_id: x.approval.id, occurrence_id: o.occurrenceId, device_id: x.deviceId, trigger_kind: o.trigger_kind, state: 'queued', queued_at: o.nowIso, inputs_json: JSON.stringify(o.inputs ?? {}) }),
    ...o.jobs.map(j => ins('run_jobs', j.id, c, { run_id: o.runId, step_key: j.step_key, attempt: 1, kind: j.kind, device_id: x.deviceId, priority: j.priority ?? 0, enqueued_at: o.nowIso, available_at: o.nowIso })),
  ], mutationId);
}

// ---- claims, leases and fencing ----
export type Lease = { jobId: Uuid; runId: Uuid; container: Uuid; rowVersion: Dec; fence: Dec; workerId: string; expiresAt: string };
const iso = (ms: number) => new Date(ms).toISOString();

/** Atomic claim by CAS: exactly one of N concurrent claimants at the same row_version succeeds; the rest get 409. */
export function planClaim(b: AppBase, job: RunJob, c: { deviceId: Uuid; workerId: string; nowMs: number; leaseMs: number }, mutationId: string): { plan: HttpPlan; lease: Omit<Lease, 'rowVersion'> } {
  if (job.device_id !== c.deviceId) throw new RoutineContractError('wrong_device');
  if (job.state !== 'queued' || job.deleted_at) throw new RoutineContractError('job_not_claimable', job.state);
  if (Date.parse(job.available_at) > c.nowMs) throw new RoutineContractError('job_not_available');
  const fence = (BigInt(job.fence) + 1n).toString(), expiresAt = iso(c.nowMs + c.leaseMs);
  return {
    plan: updateRow(b, 'run_jobs', job.id, job.row_version, { state: 'claimed', fence, claimed_by: c.workerId, claimed_at: iso(c.nowMs), heartbeat_at: iso(c.nowMs), lease_expires_at: expiresAt }, mutationId),
    lease: { jobId: job.id, runId: job.run_id, container: job.container_id!, fence, workerId: c.workerId, expiresAt },
  };
}
/** Every worker write carries the job update at its last-seen row_version; a reclaim makes that CAS fail and rolls the batch back. */
export function planHeartbeat(b: AppBase, l: Lease, nowMs: number, leaseMs: number, to: 'running' | 'waiting' | null, mutationId: string): { plan: HttpPlan; expiresAt: string } {
  if (Date.parse(l.expiresAt) <= nowMs) throw new RoutineContractError('lease_expired');
  const expiresAt = iso(nowMs + leaseMs);
  return { plan: updateRow(b, 'run_jobs', l.jobId, l.rowVersion, { ...(to ? { state: to } : {}), heartbeat_at: iso(nowMs), lease_expires_at: expiresAt }, mutationId), expiresAt };
}
/** Mark a non-idempotent side effect as about to happen (fenced). Required before retrying to be safe. */
export const planSideEffect = (b: AppBase, l: Lease, to: 'pending' | 'confirmed', mutationId: string): HttpPlan => updateRow(b, 'run_jobs', l.jobId, l.rowVersion, { side_effect: to }, mutationId);

export type ArtifactSpec = { id: Uuid; kind: 'file' | 'dir'; rel_path: string; parent_ref_id?: Uuid | null; content_type?: string | null; size_bytes?: number | string | null; sha256_hex?: string | null };
export type StepResultInput = { resultId: Uuid; state: 'succeeded' | 'failed' | 'cancelled' | 'skipped'; result: string; data?: unknown; dirRefId?: Uuid | null; startedAt?: string | null; finishedAt: string; attempt: number; stepKey: string; artifacts?: ArtifactSpec[]; errorCode?: string };
/**
 * Fenced completion: job transition (CAS at the lease row_version) + step result + artifact metadata in one batch.
 * A stale worker's batch fails as a whole (409) and persists nothing.
 */
export function planComplete(b: AppBase, l: Lease, r: StepResultInput, mutationId: string): HttpPlan {
  if (!r.result.trim()) throw new RoutineContractError('bad_input', 'result.result is required');
  const c = l.container, ops: BatchOp[] = [upd('run_jobs', l.jobId, l.rowVersion, { state: r.state === 'succeeded' || r.state === 'skipped' ? 'succeeded' : r.state === 'failed' ? 'failed' : 'cancelled', ...(r.errorCode ? { error_code: r.errorCode } : {}) })];
  const dirs = (r.artifacts ?? []).filter(a => a.kind === 'dir'), files = (r.artifacts ?? []).filter(a => a.kind === 'file');
  for (const a of [...dirs, ...files]) ops.push(ins('artifact_refs', a.id, c, { run_id: l.runId, producer_job_id: l.jobId, producer_fence: l.fence, parent_ref_id: a.parent_ref_id ?? null, kind: a.kind, rel_path: a.rel_path, content_type: a.content_type ?? null, size_bytes: a.size_bytes === undefined || a.size_bytes === null ? null : String(a.size_bytes), sha256_hex: a.sha256_hex ?? null, state: 'pending' }));
  ops.push(ins('step_results', r.resultId, c, { run_id: l.runId, job_id: l.jobId, step_key: r.stepKey, attempt: r.attempt, fence: l.fence, state: r.state, result: r.result, data_json: r.data === undefined ? null : JSON.stringify(r.data), dir_ref_id: r.dirRefId ?? null, started_at: r.startedAt ?? null, finished_at: r.finishedAt }));
  return batchPlan(b, ops, mutationId);
}

/**
 * Requeue after an expired lease. Refused while a non-idempotent side effect is unreconciled; the caller must first
 * inspect the external system and record `confirmed` (it happened) or `none` (it did not). Fence advances on reclaim.
 */
export function planRequeue(b: AppBase, job: RunJob, nowMs: number, mutationId: string): HttpPlan {
  if (!['claimed', 'running', 'waiting'].includes(job.state)) throw new RoutineContractError('job_not_claimable', job.state);
  if (!job.lease_expires_at || Date.parse(job.lease_expires_at) > nowMs) throw new RoutineContractError('lease_not_expired');
  if (job.side_effect === 'pending') return updateRow(b, 'run_jobs', job.id, job.row_version, { side_effect: 'reconcile_required' }, mutationId);
  if (job.side_effect === 'reconcile_required') throw new RoutineContractError('reconcile_required');
  return updateRow(b, 'run_jobs', job.id, job.row_version, { state: 'queued', claimed_by: null, lease_expires_at: null, available_at: iso(nowMs), error_code: null }, mutationId);
}
export const planReconcile = (b: AppBase, job: RunJob, outcome: 'confirmed' | 'none', mutationId: string): HttpPlan => updateRow(b, 'run_jobs', job.id, job.row_version, { side_effect: outcome }, mutationId);

/** Claim ordering: interactive first, then priority, then age (older first). Aging is computed here, never stored. */
export function claimOrder(jobs: RunJob[], nowMs: number, agingPerMinute = 1): RunJob[] {
  const score = (j: RunJob) => (j.kind === 'interactive' ? 1_000_000 : 0) + j.priority + Math.max(0, (nowMs - Date.parse(j.enqueued_at)) / 60_000) * agingPerMinute;
  return [...jobs].sort((a, b) => score(b) - score(a) || Date.parse(a.enqueued_at) - Date.parse(b.enqueued_at) || a.id.localeCompare(b.id));
}

// ---- failure classification (stable codes for clients; no DB detail) ----
export type WriteFailure = 'stale' | 'duplicate' | 'invalid_transition' | 'immutable' | 'denied' | 'invalid' | 'other';
export function classifyFailure(status: number, body: any): WriteFailure {
  const code = String(body?.code ?? body?.error ?? '');
  if (status === 404) return 'denied';
  if (status === 409 && (body?.conflict || code === 'row_conflict' || body?.row_version !== undefined)) return 'stale';
  if (status === 409 && code === 'invalid_transition') return 'invalid_transition';
  if (status === 422 && code === 'constraint_violation') return 'duplicate';
  if (code.includes('immutable')) return 'immutable';
  if (status >= 400 && status < 500) return 'invalid';
  return 'other';
}
