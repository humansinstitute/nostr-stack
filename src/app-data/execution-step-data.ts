import { createHash } from 'node:crypto';
import { executionSubject } from '../apps/execution-profiles';
import { AppDbError } from '../services/app-db';
import { nativeCanonicalJson } from '../services/app-db-native';
import type { Db } from './connections';
import { workspaceBinding } from './device-authority';
import { checkDecision, requireLiveFence, supportsAdmission } from './execution';
import { checkAdmission } from './execution-admission';
import { digest, fail, fields } from './manifest';
import { active, permission, transaction, type Context } from './service';

type Scope = { channel_id: string; subject_id: string; occurrence_id: string };
export type ExecutionStepDataRequest = Scope & (
  | { action: 'open_attempt'; step_key: string; agent_npub: string; upstream_steps: string[]; repair_only?: boolean }
  | { action: 'close_attempt'; step_key: string; attempt_id: string; state: 'succeeded' | 'failed' }
  | { action: 'write'; step_key: string; attempt_id: string; expected_revision: number; data: unknown }
  | { action: 'read'; step_key: string; attempt_id?: string; include_history?: boolean }
  | { action: 'list'; attempt_id?: string; include_data?: boolean }
);

export const STEP_DATA_MAX_BYTES = 524_288;
const STEP_DATA_MAX_DEPTH = 32;
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const STEP_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const NPUB_RE = /^npub1[023456789acdefghjklmnpqrstuvwxyz]{58}$/;

const deny = (): never => fail('unavailable', 404);
const conflict = (code = 'step_data_conflict', details?: Record<string, unknown>): never => {
  const err = new AppDbError(code, 409, code);
  if (details) (err as any).details = details;
  throw err;
};

export function boundedStepData(value: unknown): { canonical: string; sha256: string; sizeBytes: number } {
  if (value === undefined) fail('invalid_step_data');
  function valid(item: unknown, depth: number): boolean {
    if (depth > STEP_DATA_MAX_DEPTH) return false;
    if (item === null || typeof item === 'boolean') return true;
    if (typeof item === 'string') return !item.includes('\0');
    if (typeof item === 'number') {
      return Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item));
    }
    if (Array.isArray(item)) return item.every(child => valid(child, depth + 1));
    if (typeof item === 'object') {
      for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
        if (k.includes('\0') || v === undefined || !valid(v, depth + 1)) return false;
      }
      return true;
    }
    return false;
  }
  if (!valid(value, 0)) fail('invalid_step_data');
  let canonical: string;
  try {
    canonical = nativeCanonicalJson(value);
  } catch {
    fail('invalid_step_data');
  }
  const sizeBytes = Buffer.byteLength(canonical, 'utf8');
  if (sizeBytes < 1 || sizeBytes > STEP_DATA_MAX_BYTES) fail('invalid_step_data');
  const sha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return { canonical, sha256, sizeBytes };
}

function validateScope(d: any): asserts d is Scope & { action: string } {
  if (!d || typeof d !== 'object' || Array.isArray(d)) fail('invalid_step_data_request');
  if (!UUID_RE.test(d.channel_id ?? '') || !UUID_RE.test(d.subject_id ?? '') || !UUID_RE.test(d.occurrence_id ?? '')) {
    fail('invalid_step_data_request');
  }
}

function validateStepKey(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !STEP_KEY_RE.test(value)) fail('invalid_step_data_request');
}

function stepGraphInfo(payload: any, stepKey: string): { configuredAgent: string; ancestors: Set<string> } | null {
  if (!Array.isArray(payload?.steps)) return null;
  const byKey = new Map<string, any>();
  for (const step of payload.steps) {
    if (step && typeof step.step_key === 'string') byKey.set(step.step_key, step);
  }
  const target = byKey.get(stepKey);
  if (!target || target.kind !== 'agent' || typeof target.config_json !== 'string') return null;
  let config: any;
  try {
    config = JSON.parse(target.config_json);
  } catch {
    return null;
  }
  if (!config || typeof config !== 'object' || config.provider === 'apple_on_device' || typeof config.agent !== 'string' || !NPUB_RE.test(config.agent)) {
    return null;
  }
  const ancestors = new Set<string>();
  const stack = Array.isArray(target.depends_on) ? [...target.depends_on] : [];
  while (stack.length) {
    const dep = stack.pop();
    if (typeof dep !== 'string' || ancestors.has(dep) || dep === stepKey) continue;
    const node = byKey.get(dep);
    if (!node) continue;
    ancestors.add(dep);
    if (Array.isArray(node.depends_on)) {
      for (const parent of node.depends_on) {
        if (typeof parent === 'string' && !ancestors.has(parent)) stack.push(parent);
      }
    }
  }
  return { configuredAgent: config.agent, ancestors };
}

async function occurrenceState(sql: Db, ctx: Context, d: Scope) {
  const [admission] = await sql`SELECT * FROM nstack_app.execution_admissions
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
      AND subject_id=${d.subject_id} AND occurrence_id=${d.occurrence_id}`;
  if (!admission) return deny();
  const [claim] = await sql`SELECT id, actor_id, binding_id, intent, recorded_at FROM nstack_app.execution_events
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
      AND subject_id=${d.subject_id} AND action='claim' AND intent->>'occurrence_id'=${d.occurrence_id}
    ORDER BY seq DESC LIMIT 1`;
  const [start] = await sql`SELECT id, actor_id, binding_id, intent, recorded_at FROM nstack_app.execution_events
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
      AND subject_id=${d.subject_id} AND action IN ('claim','renew') AND intent->>'occurrence_id'=${d.occurrence_id}
    ORDER BY seq DESC LIMIT 1`;
  const [completion] = await sql`SELECT id, recorded_at FROM nstack_app.execution_events
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
      AND subject_id=${d.subject_id} AND action='complete' AND intent->>'occurrence_id'=${d.occurrence_id}
    ORDER BY seq DESC LIMIT 1`;
  return { admission, claim, start, completion };
}

async function activeClaimed(sql: Db, ctx: Context, w: any, d: Scope,
  knownState?: Awaited<ReturnType<typeof occurrenceState>>) {
  const state = knownState ?? await occurrenceState(sql, ctx, d);
  if (!state.claim || !state.start) return conflict('occurrence_not_claimed');
  if (state.completion) return conflict('occurrence_completed');
  const [head] = await sql`SELECT id, intent FROM nstack_app.execution_events
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
      AND subject_id=${d.subject_id} ORDER BY seq DESC LIMIT 1`;
  if (!head || head.intent.action === 'cancel') return deny();
  const [legacy] = await sql`SELECT intent FROM nstack_app.execution_events
    WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
      AND id=${head.intent.binding_id} AND action='enroll'
      AND NOT EXISTS (SELECT FROM nstack_app.execution_events WHERE action='revoke' AND binding_id=${head.intent.binding_id})`;
  const binding = legacy ?? await workspaceBinding(sql, ctx, w, head.intent.binding_id, d.channel_id);
  if (!binding || !supportsAdmission(binding.intent.device_suite)) return deny();
  const payload = await checkDecision(sql, ctx, w, head.intent, 'complete');
  if (head.intent.decision_id !== state.admission.decision_id ||
      head.intent.version_id !== state.admission.version_id ||
      state.claim.intent.decision_id !== state.admission.decision_id ||
      state.claim.intent.binding_id !== head.intent.binding_id) {
    return conflict('assignment_changed');
  }
  const { manifest } = await active(sql, ctx);
  const bound = !!executionSubject(manifest.app_slug, manifest.version, digest(manifest), head.intent.family);
  if (!bound) await requireLiveFence(sql, state.start.id);
  const admissionCtx = !legacy && !ctx.device
    ? { ...ctx, device: { id: binding.intent.executor_id as string, grants: new Map() } }
    : ctx;
  await checkAdmission(sql, admissionCtx, w, {
    channel_id: d.channel_id,
    subject_id: d.subject_id,
    occurrence_id: d.occurrence_id,
    decision_id: state.admission.decision_id,
  });
  return { ...state, head, payload, executor: binding.intent.executor_id as string, bound };
}

function serializeAttempt(row: any) {
  return {
    attempt_id: row.attempt_id as string,
    attempt_no: Number(row.attempt_no),
    step_key: row.step_key as string,
    agent_npub: row.agent_npub as string,
    upstream_steps: Array.isArray(row.upstream_steps) ? row.upstream_steps : [],
    state: row.state as string,
    repair_only: Boolean(row.repair_only),
    opened_at: new Date(row.opened_at).toISOString(),
    closed_at: row.closed_at ? new Date(row.closed_at).toISOString() : null,
  };
}

export async function executionStepData(ctx: Context, d: ExecutionStepDataRequest) {
  validateScope(d);
  switch (d.action) {
    case 'open_attempt':
      fields(d, ['action', 'channel_id', 'subject_id', 'occurrence_id', 'step_key', 'agent_npub', 'upstream_steps', 'repair_only']);
      validateStepKey(d.step_key);
      if (typeof d.agent_npub !== 'string' || !NPUB_RE.test(d.agent_npub)) fail('invalid_step_data_request');
      if (!Array.isArray(d.upstream_steps) || d.upstream_steps.length > 96 ||
          new Set(d.upstream_steps).size !== d.upstream_steps.length ||
          !d.upstream_steps.every(k => typeof k === 'string' && STEP_KEY_RE.test(k) && k !== d.step_key)) {
        fail('invalid_step_data_request');
      }
      if ('repair_only' in d && typeof d.repair_only !== 'boolean') fail('invalid_step_data_request');
      break;
    case 'close_attempt':
      fields(d, ['action', 'channel_id', 'subject_id', 'occurrence_id', 'step_key', 'attempt_id', 'state']);
      validateStepKey(d.step_key);
      if (!UUID_RE.test(d.attempt_id) || (d.state !== 'succeeded' && d.state !== 'failed')) {
        fail('invalid_step_data_request');
      }
      break;
    case 'write':
      fields(d, ['action', 'channel_id', 'subject_id', 'occurrence_id', 'step_key', 'attempt_id', 'expected_revision', 'data']);
      validateStepKey(d.step_key);
      if (!UUID_RE.test(d.attempt_id) || typeof d.expected_revision !== 'number' ||
          !Number.isSafeInteger(d.expected_revision) || d.expected_revision < 0) {
        fail('invalid_step_data_request');
      }
      boundedStepData(d.data);
      break;
    case 'read':
      fields(d, ['action', 'channel_id', 'subject_id', 'occurrence_id', 'step_key', 'attempt_id', 'include_history']);
      validateStepKey(d.step_key);
      if ('attempt_id' in d && d.attempt_id !== undefined && !UUID_RE.test(d.attempt_id)) fail('invalid_step_data_request');
      if ('include_history' in d && typeof d.include_history !== 'boolean') fail('invalid_step_data_request');
      break;
    case 'list':
      fields(d, ['action', 'channel_id', 'subject_id', 'occurrence_id', 'attempt_id', 'include_data']);
      if ('attempt_id' in d && d.attempt_id !== undefined && !UUID_RE.test(d.attempt_id)) fail('invalid_step_data_request');
      if ('include_data' in d && typeof d.include_data !== 'boolean') fail('invalid_step_data_request');
      break;
    default:
      fail('invalid_step_data_request');
  }

  return transaction(ctx, false, async (sql, w, actor) => {
    if (!w.app_npub || !await permission(sql, ctx, w, 'channel.read', d.channel_id)) return deny();

    if (d.action === 'open_attempt') {
      if (!await permission(sql, ctx, w, 'channel.write', d.channel_id)) return deny();
      const claimed = await activeClaimed(sql, ctx, w, d);
      if (actor.id !== claimed.executor) return deny();
      const info = stepGraphInfo(claimed.payload, d.step_key);
      if (!info || info.configuredAgent !== d.agent_npub) return deny();
      for (const up of d.upstream_steps) {
        if (!info.ancestors.has(up)) return deny();
      }
      const [agent] = await sql`SELECT a.id, a.npub FROM flightdeck_pg_actors a
        JOIN flightdeck_pg_workspace_memberships m ON m.actor_id=a.id
        WHERE m.workspace_id=${ctx.workspace} AND a.kind='agent' AND a.npub=${d.agent_npub}`;
      if (!agent || !await permission(sql, { ...ctx, device: undefined, actor: agent.npub }, w, 'channel.read', d.channel_id)) {
        return deny();
      }
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('nstack.step_data:'||${d.occurrence_id}||':'||${d.step_key},0))`;
      await sql`UPDATE nstack_app.execution_step_attempts
        SET state='superseded', closed_at=clock_timestamp()
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
          AND subject_id=${d.subject_id} AND occurrence_id=${d.occurrence_id} AND step_key=${d.step_key} AND state='active'`;
      const [prevAttempt] = await sql`SELECT COALESCE(MAX(attempt_no),0)::int AS max_no
        FROM nstack_app.execution_step_attempts
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
          AND subject_id=${d.subject_id} AND occurrence_id=${d.occurrence_id} AND step_key=${d.step_key}`;
      const [prevRev] = await sql`SELECT COALESCE(MAX(revision),0)::int AS max_rev
        FROM nstack_app.execution_step_data
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
          AND subject_id=${d.subject_id} AND occurrence_id=${d.occurrence_id} AND step_key=${d.step_key}`;
      const attemptNo = Number(prevAttempt.max_no) + 1;
      const [inserted] = await sql`INSERT INTO nstack_app.execution_step_attempts
        (workspace_id, app_npub, channel_id, subject_id, occurrence_id, step_key, attempt_no,
         start_event_id, executor_id, agent_actor_id, agent_npub, upstream_steps, state, repair_only)
        VALUES (${ctx.workspace}, ${ctx.app}, ${d.channel_id}, ${d.subject_id}, ${d.occurrence_id},
         ${d.step_key}, ${attemptNo}, ${claimed.start.id}, ${claimed.executor}, ${agent.id},
         ${agent.npub}, ${d.upstream_steps}::text[], 'active', ${d.repair_only === true})
        RETURNING *`;
      return {
        ...serializeAttempt(inserted),
        occurrence_id: d.occurrence_id,
        current_revision: Number(prevRev.max_rev),
      };
    }

    if (d.action === 'close_attempt') {
      if (!await permission(sql, ctx, w, 'channel.write', d.channel_id)) return deny();
      const claimed = await activeClaimed(sql, ctx, w, d);
      if (actor.id !== claimed.executor) return deny();
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('nstack.step_data:'||${d.occurrence_id}||':'||${d.step_key},0))`;
      const [attempt] = await sql`SELECT * FROM nstack_app.execution_step_attempts
        WHERE attempt_id=${d.attempt_id} AND workspace_id=${ctx.workspace} AND app_npub=${ctx.app}
          AND channel_id=${d.channel_id} AND subject_id=${d.subject_id}
          AND occurrence_id=${d.occurrence_id} AND step_key=${d.step_key}`;
      if (!attempt) return deny();
      if (attempt.state === d.state) {
        return { ...serializeAttempt(attempt), occurrence_id: d.occurrence_id };
      }
      if (attempt.state !== 'active') return conflict('step_data_conflict', { attempt_state: attempt.state });
      const [updated] = await sql`UPDATE nstack_app.execution_step_attempts
        SET state=${d.state}, closed_at=clock_timestamp()
        WHERE attempt_id=${d.attempt_id} RETURNING *`;
      return { ...serializeAttempt(updated), occurrence_id: d.occurrence_id };
    }

    if (d.action === 'write') {
      if (!await permission(sql, ctx, w, 'channel.write', d.channel_id)) return deny();
      const claimed = await activeClaimed(sql, ctx, w, d);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('nstack.step_data:'||${d.occurrence_id}||':'||${d.step_key},0))`;
      const [attempt] = await sql`SELECT * FROM nstack_app.execution_step_attempts
        WHERE attempt_id=${d.attempt_id} AND workspace_id=${ctx.workspace} AND app_npub=${ctx.app}
          AND channel_id=${d.channel_id} AND subject_id=${d.subject_id}
          AND occurrence_id=${d.occurrence_id} AND step_key=${d.step_key}`;
      if (!attempt) return deny();
      const isBoundAgent = actor.id === attempt.agent_actor_id;
      const isClaimedExecutor = actor.id === claimed.executor;
      if (!isBoundAgent && !isClaimedExecutor) return deny();
      if (attempt.state !== 'active') return conflict('step_data_conflict', { attempt_state: attempt.state });
      const [revRow] = await sql`SELECT COALESCE(MAX(revision),0)::int AS current_revision
        FROM nstack_app.execution_step_data
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
          AND subject_id=${d.subject_id} AND occurrence_id=${d.occurrence_id} AND step_key=${d.step_key}`;
      const currentRevision = Number(revRow.current_revision);
      if (currentRevision !== d.expected_revision) {
        return conflict('step_data_conflict', { current_revision: currentRevision });
      }
      const { sha256, sizeBytes } = boundedStepData(d.data);
      const nextRevision = currentRevision + 1;
      const [row] = await sql`INSERT INTO nstack_app.execution_step_data
        (workspace_id, app_npub, channel_id, subject_id, occurrence_id, step_key,
         attempt_id, attempt_no, revision, writer_actor_id, writer_npub, data, data_sha256, size_bytes)
        VALUES (${ctx.workspace}, ${ctx.app}, ${d.channel_id}, ${d.subject_id}, ${d.occurrence_id},
         ${d.step_key}, ${attempt.attempt_id}, ${attempt.attempt_no}, ${nextRevision},
         ${actor.id}, ${ctx.actor}, ${sql.json(d.data as any)}, ${sha256}, ${sizeBytes})
        RETURNING recorded_at`;
      return {
        occurrence_id: d.occurrence_id,
        step_key: d.step_key,
        attempt_id: attempt.attempt_id as string,
        attempt_no: Number(attempt.attempt_no),
        revision: nextRevision,
        writer_npub: ctx.actor,
        data_sha256: sha256,
        size_bytes: sizeBytes,
        recorded_at: new Date(row.recorded_at).toISOString(),
      };
    }

    // Read / List access enforcement
    const state = await occurrenceState(sql, ctx, d);
    const isClaimedExecutor = actor.kind !== 'agent' && actor.id === state.claim?.actor_id;
    const isHuman = actor.kind === 'human';
    let allowedStepKeys: Set<string> | null = null;

    if (d.attempt_id) {
      const [attempt] = await sql`SELECT * FROM nstack_app.execution_step_attempts
        WHERE attempt_id=${d.attempt_id} AND workspace_id=${ctx.workspace} AND app_npub=${ctx.app}
          AND channel_id=${d.channel_id} AND subject_id=${d.subject_id}
          AND occurrence_id=${d.occurrence_id}`;
      if (!attempt) return deny();
      if (!isHuman && actor.id !== attempt.agent_actor_id && !isClaimedExecutor) return deny();
      await activeClaimed(sql, ctx, w, d, state);
      if (attempt.state !== 'active') return conflict('step_data_conflict', { attempt_state: attempt.state });
      allowedStepKeys = new Set<string>([attempt.step_key as string, ...(Array.isArray(attempt.upstream_steps) ? attempt.upstream_steps : [])]);
    } else if (!isHuman && !state.completion) {
      // A legacy agent identity can also be the claimant. Keep it attempt-scoped.
      if (!isClaimedExecutor) return deny();
      await activeClaimed(sql, ctx, w, d, state);
    }

    if (d.action === 'read') {
      if (allowedStepKeys && !allowedStepKeys.has(d.step_key)) return deny();
      const attemptRows = await sql`SELECT * FROM nstack_app.execution_step_attempts
        WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
          AND subject_id=${d.subject_id} AND occurrence_id=${d.occurrence_id} AND step_key=${d.step_key}
        ORDER BY attempt_no ASC`;
      const [latest] = await sql`SELECT d.*, a.state AS attempt_state
        FROM nstack_app.execution_step_data d
        JOIN nstack_app.execution_step_attempts a ON a.attempt_id=d.attempt_id
        WHERE d.occurrence_id=${d.occurrence_id} AND d.step_key=${d.step_key}
        ORDER BY d.revision DESC LIMIT 1`;
      const latestAttempt = attemptRows.length ? attemptRows[attemptRows.length - 1] : null;
      const base = latest
        ? {
            occurrence_id: d.occurrence_id,
            step_key: d.step_key,
            found: true,
            revision: Number(latest.revision),
            attempt_id: latest.attempt_id as string,
            attempt_no: Number(latest.attempt_no),
            attempt_state: latest.attempt_state as string,
            writer_npub: latest.writer_npub as string,
            data: latest.data,
            data_canonical: nativeCanonicalJson(latest.data),
            data_sha256: latest.data_sha256 as string,
            size_bytes: Number(latest.size_bytes),
            recorded_at: new Date(latest.recorded_at).toISOString(),
            attempts: attemptRows.map(serializeAttempt),
          }
        : {
            occurrence_id: d.occurrence_id,
            step_key: d.step_key,
            found: false,
            revision: 0,
            attempt_id: latestAttempt ? (latestAttempt.attempt_id as string) : null,
            attempt_no: latestAttempt ? Number(latestAttempt.attempt_no) : null,
            attempt_state: latestAttempt ? (latestAttempt.state as string) : null,
            writer_npub: null,
            data: null,
            data_canonical: null,
            data_sha256: null,
            size_bytes: 0,
            recorded_at: null,
            attempts: attemptRows.map(serializeAttempt),
          };
      if (d.include_history === true) {
        const histRows = await sql`SELECT d.*, a.state AS attempt_state
          FROM nstack_app.execution_step_data d
          JOIN nstack_app.execution_step_attempts a ON a.attempt_id=d.attempt_id
          WHERE d.occurrence_id=${d.occurrence_id} AND d.step_key=${d.step_key}
          ORDER BY d.revision ASC`;
        return {
          ...base,
          history: histRows.map(r => ({
            revision: Number(r.revision),
            attempt_id: r.attempt_id as string,
            attempt_no: Number(r.attempt_no),
            attempt_state: r.attempt_state as string,
            writer_npub: r.writer_npub as string,
            data: r.data,
            data_sha256: r.data_sha256 as string,
            size_bytes: Number(r.size_bytes),
            recorded_at: new Date(r.recorded_at).toISOString(),
          })),
        };
      }
      return base;
    }

    // action === 'list'
    const includeData = d.include_data !== false;
    const latestRows = await sql`SELECT DISTINCT ON (d.step_key) d.*, a.state AS attempt_state
      FROM nstack_app.execution_step_data d
      JOIN nstack_app.execution_step_attempts a ON a.attempt_id=d.attempt_id
      WHERE d.occurrence_id=${d.occurrence_id}
      ORDER BY d.step_key ASC, d.revision DESC`;
    const attemptRows = await sql`SELECT * FROM nstack_app.execution_step_attempts
      WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND channel_id=${d.channel_id}
          AND subject_id=${d.subject_id} AND occurrence_id=${d.occurrence_id}
      ORDER BY step_key ASC, attempt_no ASC`;
    const steps = latestRows
      .filter(r => !allowedStepKeys || allowedStepKeys.has(r.step_key as string))
      .map(r => ({
        step_key: r.step_key as string,
        revision: Number(r.revision),
        attempt_id: r.attempt_id as string,
        attempt_no: Number(r.attempt_no),
        attempt_state: r.attempt_state as string,
        writer_npub: r.writer_npub as string,
        data_sha256: r.data_sha256 as string,
        size_bytes: Number(r.size_bytes),
        recorded_at: new Date(r.recorded_at).toISOString(),
        ...(includeData ? { data: r.data } : {}),
      }));
    const attempts = attemptRows
      .filter(r => !allowedStepKeys || allowedStepKeys.has(r.step_key as string))
      .map(serializeAttempt);
    return { occurrence_id: d.occurrence_id, steps, attempts };
  });
}
