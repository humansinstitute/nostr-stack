// Docker-side access for milestone 2 and the failure scenarios. Every call targets the exact recorded,
// owned container (ownedContainerId). Reads are read-only: sqlite opened readonly in the Autopilot,
// Postgres queries inside BEGIN TRANSACTION READ ONLY ... ROLLBACK. Control-plane bodies (which may
// carry an invite token) travel only over stdin to the image's isolated owner client, never argv.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { E1_DET_HOLD_PATH, E1_DETERMINISTIC_REASONER, e1ReasonerOf, type RunConfig, type RunResources } from '../lib';
import { ownedContainerId } from './server-scan';
import { AUTHOR_INSTRUCTIONS_SQL, AUTHOR_MESSAGE_REVISIONS_SQL, parseAuthorInstructions, parseAuthorRevisions, type AuthorInstruction, type AuthorRevision } from './f6a';
import { parseHoldStatus, type HoldStatus } from './bot';
import { AP_SNAPSHOT_SCRIPT, BOT_REPLY_REVISIONS_SQL, ROOT_THREAD_SQL, parseBotReplyRevisions, parseBrokerAudits, parseRootThread, parseToolAudits, recordsDigest, splitEmissionQueries, windowText, type ApSnapshot, type BotReplyRevision, type BrokerAudit, type EmissionCounts, type ToolAudit } from './bot';

export type RunRef = { config: RunConfig; state: RunResources };

type Exec = { code: number; out: string; err: string };
async function exec(cmd: string[], options: { stdin?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<Exec> {
  const proc = Bun.spawn(cmd, { stdin: options.stdin === undefined ? 'ignore' : 'pipe', stdout: 'pipe', stderr: 'pipe', env: options.env ? { ...process.env, ...options.env } : undefined });
  if (options.stdin !== undefined && proc.stdin) { proc.stdin.write(options.stdin); await proc.stdin.end(); }
  const timer = setTimeout(() => proc.kill('SIGTERM'), options.timeoutMs ?? 120_000);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { code, out, err };
}

async function apId(run: RunRef): Promise<string> {
  const id = await ownedContainerId(run.config.runId, run.state, run.config.names.autopilot);
  if (!id) throw new Error('run Autopilot container not running or not owned');
  return id;
}

/** Owner POST routes the harness may use: the E1 control plane and the supported NStack connect route. */
export const OWNER_POST_PATHS = [/^\/api\/workspace-encryption\/control\/(accept-invite|lock|restore)$/, /^\/api\/agent-chat\/nstack-connect$/];

/** Owner POST through the isolated owner client; the JSON body goes over stdin only. */
export async function apControl(run: RunRef, path: string, body: string, scrub: (text: string) => string): Promise<{ ok: true; json: Record<string, unknown> } | { ok: false; error: string }> {
  if (!OWNER_POST_PATHS.some((re) => re.test(path))) throw new Error('owner POST path not allowed for the harness');
  const result = await exec(['docker', 'exec', '-i', await apId(run), 'bun', 'scripts/isolated-test/api.ts', 'POST', path], { stdin: body, timeoutMs: 60_000 });
  if (result.code !== 0) return { ok: false, error: scrub(`${result.err}${result.out}`.trim()).slice(0, 400) };
  try { return { ok: true, json: JSON.parse(result.out.trim().split('\n').at(-1) ?? '{}') }; }
  catch { return { ok: false, error: 'control plane returned non-JSON' }; }
}

/** Read-only owner API GET (e.g. agent profile listing). */
export async function apGet(run: RunRef, path: string): Promise<unknown> {
  if (!path.startsWith('/api/')) throw new Error('GET path must be an /api/ path');
  const result = await exec(['docker', 'exec', await apId(run), 'bun', 'scripts/isolated-test/api.ts', 'GET', path], { timeoutMs: 60_000 });
  if (result.code !== 0) throw new Error(`AP GET ${path} failed`);
  return JSON.parse(result.out.trim().split('\n').at(-1) ?? 'null');
}

export type ApFullSnapshot = ApSnapshot & { pendingInvites: { bot_pubkey: string; anchor_event_id: string; state: string; refusal_code: string | null }[] };

// Unknown is not zero: a missing table or failed read fails the snapshot instead of reading as "no invites".
const PENDING_SCRIPT = `
const pending = db.query('SELECT bot_pubkey, anchor_event_id, state, refusal_code FROM e1_pending_invites WHERE workspace_uuid = ?').all(ws);
`;
const SNAPSHOT_PRINT = "console.log(JSON.stringify({ claims, outcomes }));";

/** Opaque durable rows for one workspace (claims, outcomes, pending invite states). */
export async function apSnapshot(run: RunRef, workspaceId: string): Promise<ApFullSnapshot> {
  if (!AP_SNAPSHOT_SCRIPT.includes(SNAPSHOT_PRINT)) throw new Error('AP snapshot script layout changed; pending-invite query not spliced');
  const script = AP_SNAPSHOT_SCRIPT.replace(SNAPSHOT_PRINT, `${PENDING_SCRIPT}\nconsole.log(JSON.stringify({ claims, outcomes, pendingInvites: pending }));`);
  const id = await apId(run);
  const result = await exec(['docker', 'exec', '-e', `ENC_ISO_WS=${workspaceId}`, id, 'bun', '-e', script], { timeoutMs: 60_000 });
  if (result.code !== 0) throw new Error(`AP snapshot failed: ${result.err.trim().slice(0, 200)}`);
  return JSON.parse(result.out.trim().split('\n').at(-1)!);
}

/**
 * The AP daily log files (data/logs/server-*.log) keyed by file name. Container stdout is deliberately
 * excluded: every console.* line lands there and in the daily log, and only daily-log records are trusted.
 */
export async function apDailyLogs(run: RunRef): Promise<Map<string, string>> {
  const id = await apId(run);
  const list = await exec(['docker', 'exec', id, 'sh', '-c', 'ls -1 /app/data/logs/ 2>/dev/null | grep -E "^server-[0-9]{4}-[0-9]{2}-[0-9]{2}\\.log$" || true'], { timeoutMs: 30_000 });
  if (list.code !== 0) throw new Error('could not list AP daily logs');
  const files = new Map<string, string>();
  for (const name of list.out.split('\n').filter(Boolean)) {
    const body = await exec(['docker', 'exec', id, 'cat', `/app/data/logs/${name}`], { timeoutMs: 60_000 });
    if (body.code !== 0) throw new Error(`could not read AP daily log ${name}`);
    files.set(name, body.out);
  }
  return files;
}

/** Audit records appended to the daily logs between two snapshots (positional; no dedupe). */
export function windowAudits(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): { tool: ToolAudit[]; broker: BrokerAudit[]; actions: string[] } {
  const fresh = windowText(before, after);
  const tool = parseToolAudits(fresh);
  return { tool, broker: parseBrokerAudits(fresh), actions: [...new Set(tool.map((t) => t.action))] };
}

export async function apInspect(run: RunRef): Promise<{ env: string[]; tmpfs: Record<string, string>; memory: number; memorySwap: number; startedAt: string; image: string }> {
  const result = await exec(['docker', 'inspect', await apId(run)], { timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error('docker inspect failed for the Autopilot');
  const info = (JSON.parse(result.out) as Record<string, any>[])[0]!;
  return {
    env: info.Config?.Env ?? [], tmpfs: info.HostConfig?.Tmpfs ?? {}, memory: info.HostConfig?.Memory ?? 0,
    memorySwap: info.HostConfig?.MemorySwap ?? 0, startedAt: info.State?.StartedAt ?? '', image: info.Image ?? '',
  };
}

/**
 * H68: the AP reasoner hold on the owned run AP (deterministic mode only), as the AP process user (docker exec default user). `set` creates the
 * empty file with umask 077 and noclobber (refuses if it exists); `status` prints the process uid and the hold's stat (or absent); `clear` exists
 * ONLY for root's quiesced recovery (deterministic F.4 never calls it; the real restart clears the tmpfs). No DB, crypto or auth surface.
 */
export async function apReasonerHold(run: RunRef, action: 'set' | 'status' | 'clear'): Promise<HoldStatus> {
  if (e1ReasonerOf(run.config) !== E1_DETERMINISTIC_REASONER) throw new Error('the reasoner hold is available only in deterministic mode');
  const id = await apId(run);
  const P = E1_DET_HOLD_PATH;
  if (action === 'set' && (await exec(['docker', 'exec', id, 'sh', '-c', `umask 077 && set -C && : > ${P}`], { timeoutMs: 30_000 })).code !== 0) throw new Error('reasoner hold set refused (already present or not writable)');
  if (action === 'clear' && (await exec(['docker', 'exec', id, 'sh', '-c', `rm -f ${P}`], { timeoutMs: 30_000 })).code !== 0) throw new Error('reasoner hold clear failed');
  const st = await exec(['docker', 'exec', id, 'sh', '-c', `id -u; if [ -e ${P} ] || [ -L ${P} ]; then stat -c '%F|%u|%a|%s' ${P}; else echo absent; fi`], { timeoutMs: 30_000 });
  if (st.code !== 0) throw new Error('reasoner hold status failed');
  return parseHoldStatus(st.out);
}

export async function apHasExecutable(run: RunRef, check: string): Promise<boolean> {
  return (await exec(['docker', 'exec', await apId(run), 'sh', '-c', check], { timeoutMs: 30_000 })).code === 0;
}

// ---------- Tower Postgres (read-only) ----------
const BIND = /^[A-Za-z0-9:._+\- -]{1,80}$/;
const BIND_NAME = /^[a-z_][a-z0-9_]{0,31}$/;

/** One read-only query in the run Postgres with psql -v binds (public values only). Rows are '|' separated. */
export async function towerQuery(run: RunRef, sql: string, binds: Record<string, string>): Promise<string[][]> {
  // Checked before anything is executed. Names: a lowercase psql variable identifier (letter or _, then letters, digits
  // or _; at most 32), e.g. t0, ws, bot_hex. Values: the public BIND alphabet above (unchanged).
  for (const [key, value] of Object.entries(binds)) if (!BIND_NAME.test(key) || !BIND.test(value)) throw new Error(`unsafe bind ${key}`);
  const pg = await ownedContainerId(run.config.runId, run.state, run.config.names.postgres);
  if (!pg) throw new Error('run postgres container not found or not owned');
  const args = Object.entries(binds).flatMap(([key, value]) => ['-v', `${key}=${value}`]);
  const db = run.config.names.database;
  const result = await exec(['docker', 'exec', '-i', pg, 'psql', '-U', db, '-d', db, '-q', '-At', '-F', '|', '-v', 'ON_ERROR_STOP=1', ...args],
    { stdin: `BEGIN TRANSACTION READ ONLY;\n${sql.trim().replace(/;\s*$/, '')};\nROLLBACK;\n`, timeoutMs: 60_000 });
  if (result.code !== 0) throw new Error(`read-only query failed: ${result.err.trim().slice(0, 200)}`);
  return result.out.split('\n').filter(Boolean).map((line) => line.split('|'));
}

const EMISSION_SQL = join(import.meta.dir, 'sql/m2-bot-emission-counts.sql');

export async function emissionCounts(run: RunRef, binds: { ws: string; bot_hex: string; bot_npub: string; harness_hex: string; t0: string }): Promise<EmissionCounts> {
  const q = splitEmissionQueries(readFileSync(EMISSION_SQL, 'utf8'));
  const [q1] = await towerQuery(run, q.Q1!, binds);
  const q2 = await towerQuery(run, q.Q2!, binds);
  const q3 = await towerQuery(run, q.Q3!, binds);
  const q4 = await towerQuery(run, q.Q4!, binds);
  const [q5] = await towerQuery(run, q.Q5!, binds);
  return {
    botInstructionsAfterT0: Number(q1?.[0] ?? NaN),
    foreignAuthorInstructions: q2.filter((row) => row[1] !== 't').reduce((sum, row) => sum + Number(row[4] ?? 0), 0),
    botRevisions: q3.map((row) => ({ m_event_id: row[2]!, notify_count: Number(row[4] ?? 0) })),
    botNotificationItems: q4.reduce((sum, row) => sum + Number(row[2] ?? 0), 0),
    agentNotifications: Number(q5?.[1] ?? NaN),
  };
}

/** Thread T (channel, thread) from its root message record (exact root revision). */
export async function threadOfRoot(run: RunRef, ws: string, rootRecordId: string): Promise<{ channelId: string; threadId: string }> {
  return parseRootThread(await towerQuery(run, ROOT_THREAD_SQL, { ws, root: rootRecordId }));
}

/** Authoritative bot reply revisions in thread T since the Tower clock t0 (read-only; errors fail closed). */
export async function botReplyRevisions(run: RunRef, binds: { ws: string; ch: string; th: string; bot_hex: string; t0: string }): Promise<BotReplyRevision[]> {
  return parseBotReplyRevisions(await towerQuery(run, BOT_REPLY_REVISIONS_SQL, binds));
}

/** Harness 56: every message revision by the author since t0 (read-only; malformed rows fail closed). */
export async function authorMessageRevisions(run: RunRef, binds: { ws: string; author: string; t0: string }): Promise<AuthorRevision[]> {
  return parseAuthorRevisions(await towerQuery(run, AUTHOR_MESSAGE_REVISIONS_SQL, binds));
}

/** Harness 56: every instruction by the author since t0 (read-only; malformed rows fail closed). */
export async function authorInstructions(run: RunRef, binds: { ws: string; author: string; t0: string }): Promise<AuthorInstruction[]> {
  return parseAuthorInstructions(await towerQuery(run, AUTHOR_INSTRUCTIONS_SQL, binds));
}

/** The harness author's newest instruction since t0 (the question), as admitted by Tower. */
export async function latestInstruction(run: RunRef, ws: string, authorHex: string, t0: string): Promise<{ instruction_uuid: string; m_event_id: string; status: string } | null> {
  const rows = await towerQuery(run, `SELECT instruction_uuid, m_event_id, status FROM flightdeck_pg_e1_instructions
    WHERE workspace_id = :'ws'::uuid AND author_pubkey = :'author' AND created_at >= :'t0'::timestamptz ORDER BY created_at DESC LIMIT 1`, { ws, author: authorHex, t0 });
  return rows[0] ? { instruction_uuid: rows[0][0]!, m_event_id: rows[0][1]!, status: rows[0][2]! } : null;
}

/**
 * Digest of what thread_read returns for the question's thread: the latest signed M of every message
 * in that channel/thread now (call while the bot is locked, i.e. before its reply exists).
 */
export async function threadDigestFromTower(run: RunRef, ws: string, questionMEventId: string): Promise<{ digest: string; count: number; channelId: string; threadId: string }> {
  const [ctx] = await towerQuery(run, `SELECT channel_id, thread_id FROM flightdeck_pg_e1_record_revisions
    WHERE workspace_id = :'ws'::uuid AND m_event_id = :'m'`, { ws, m: questionMEventId });
  if (!ctx?.[0] || !ctx[1]) throw new Error('question revision has no channel/thread (it must be a reply inside a thread)');
  const rows = await towerQuery(run, `SELECT DISTINCT ON (record_id) m_event_id FROM flightdeck_pg_e1_record_revisions
    WHERE workspace_id = :'ws'::uuid AND family = 'message' AND channel_id = :'ch'::uuid AND thread_id = :'th'::uuid
    ORDER BY record_id, record_row_version DESC`, { ws, ch: ctx[0], th: ctx[1] });
  const ids = rows.map((row) => row[0]!);
  return { digest: recordsDigest(ids), count: ids.length, channelId: ctx[0], threadId: ctx[1] };
}
