// Milestone 2 bot helpers: invite token handling, the owner control plane, read-only Autopilot evidence
// and the judges that decide whether the bot really read the encrypted thread.
//
// Contract sources (read, never edited here):
//   - wm-e1-invite v1 token: Autopilot/web docs/contract/e1-invite-token-v1.md (vector copy in fixtures/);
//   - owner control plane: POST /api/workspace-encryption/control/{accept-invite,lock,restore};
//   - executor audit: AP daily log `[workspace-e1-tool] {sessionId, execution_id, instruction_uuid, action,
//     status, record_count, records_digest}` and `[capability-broker] {..., sessionId, operation, outcome}`,
//     written with util.format (inspect style, not JSON);
//   - durable claims: AP data/workspace-e1.db e1_execution_claims / e1_instruction_outcomes / e1_effect_intents.
// Invite tokens and secrets never reach argv, logs or evidence: control bodies go over stdin and every
// output is scrubbed by the caller.
import { createHash } from 'node:crypto';

// ---------- invite token (wm-e1-invite v1) ----------
export type InviteToken = {
  towerBaseUrl: string; workspaceId: string; inviterPubkey: string; anchorEventId: string;
  epochManifestDigest: string; keyCommitment: string; inviteSecret: string;
};

const HEX64 = /^[0-9a-f]{64}$/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Byte length of canonical unpadded base64url, or -1 (non-canonical encodings of the same bytes are refused). */
function b64urlBytes(text: string): number {
  if (!B64URL.test(text)) return -1;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes.length : -1;
}

function validOrigin(value: string): boolean {
  if (value === '') return true;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return false;
  if (`${url.protocol}//${url.host}` !== value) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK.has(url.hostname);
}

/** Strict parser for the contract's 9-field array; throws a code-only error (never echoes the token). */
export function parseInviteToken(token: string): InviteToken {
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048 || !B64URL.test(token)) throw new Error('invalid_invite_token: encoding');
  let fields: unknown;
  try { fields = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')); } catch { throw new Error('invalid_invite_token: json'); }
  if (!Array.isArray(fields) || fields.length !== 9 || fields.some((f) => typeof f !== 'string')) throw new Error('invalid_invite_token: shape');
  const [label, version, tower, workspaceId, inviter, anchor, manifest, commitment, secret] = fields as string[];
  if (label !== 'wm-e1-invite' || version !== '1') throw new Error('invalid_invite_token: label');
  if (!validOrigin(tower!)) throw new Error('invalid_invite_token: tower_base_url');
  if (!UUID4.test(workspaceId!)) throw new Error('invalid_invite_token: workspace_id');
  if (!HEX64.test(inviter!) || !HEX64.test(anchor!) || !HEX64.test(manifest!)) throw new Error('invalid_invite_token: hex');
  if (b64urlBytes(commitment!) !== 32 || b64urlBytes(secret!) !== 32) throw new Error('invalid_invite_token: b64url32');
  return { towerBaseUrl: tower!, workspaceId: workspaceId!, inviterPubkey: inviter!, anchorEventId: anchor!, epochManifestDigest: manifest!, keyCommitment: commitment!, inviteSecret: secret! };
}

/** The token from an invite link fragment `#e1-invite=<token>` (never a query string). */
export function tokenFromInviteLink(link: string): string {
  const url = new URL(link);
  if (url.search.includes('e1-invite')) throw new Error('invite token in a query string is forbidden by contract');
  const match = /^#e1-invite=([A-Za-z0-9_-]+)$/.exec(url.hash);
  if (!match) throw new Error('invite link has no e1-invite fragment');
  return match[1]!;
}

/** The token must name this run's workspace, inviter and Tower origin before the bot is given it. */
export function tokenMismatches(token: InviteToken, expected: { workspaceId: string; inviterHex: string; towerOrigin: string }): string[] {
  const problems: string[] = [];
  if (token.workspaceId !== expected.workspaceId) problems.push('workspace_id differs from the created workspace');
  if (token.inviterPubkey !== expected.inviterHex) problems.push('inviter differs from the inviting holder');
  if (token.towerBaseUrl !== '' && token.towerBaseUrl !== new URL(expected.towerOrigin).origin) problems.push('tower origin differs from the run Tower');
  return problems;
}

// ---------- owner control plane bodies (exact keys only) ----------
export const CONTROL_PATHS = {
  acceptInvite: '/api/workspace-encryption/control/accept-invite',
  lock: '/api/workspace-encryption/control/lock',
  restore: '/api/workspace-encryption/control/restore',
  nstackConnect: '/api/agent-chat/nstack-connect',
} as const;

/** Public connection fields for AP nstack-connect (the AP then verifies them with a bot-signed GET /descriptor). */
export type NStackConnection = { name: string; workspaceId: string; workspaceOwnerNpub: string; workspaceServiceNpub: string; directHttpsUrl: string; serviceNpub: string };

export function nstackConnectBody(agentProfileId: string, connection: NStackConnection): string {
  return JSON.stringify({ agentProfileId, workspaces: [{ name: connection.name, workspaceId: connection.workspaceId, workspaceOwnerNpub: connection.workspaceOwnerNpub,
    workspaceServiceNpub: connection.workspaceServiceNpub, directHttpsUrl: connection.directHttpsUrl, serviceNpub: connection.serviceNpub }] });
}

/**
 * An active AP subscription for exactly (bot, workspace) with an owner, on the run Tower. The owner is the AP's own
 * isolated bootstrap identity (unknown to the harness); accept-invite itself enforces that owner match.
 */
export function activeSubscriptionProblems(list: unknown, expected: { workspaceId: string; botNpub: string; towerOrigin: string }): string[] {
  const rows = Array.isArray((list as { subscriptions?: unknown })?.subscriptions) ? (list as { subscriptions: Record<string, unknown>[] }).subscriptions : [];
  const matching = rows.filter((r) => r.workspaceId === expected.workspaceId && r.botNpub === expected.botNpub && ((r.lifecycleStatus as string | undefined) ?? 'active') === 'active');
  if (matching.length !== 1) return [`expected exactly one active subscription for the bot and workspace, saw ${matching.length}`];
  const row = matching[0]!;
  const problems: string[] = [];
  if (typeof row.managedByNpub !== 'string' || !row.managedByNpub.startsWith('npub1')) problems.push('subscription has no managing owner');
  let origin = '';
  try { origin = new URL(String(row.backendBaseUrl ?? '')).origin; } catch { /* invalid */ }
  if (origin !== new URL(expected.towerOrigin).origin) problems.push('subscription backend is not the run Tower');
  return problems;
}

export function acceptInviteBody(botNpub: string, inviteToken: string): string {
  return JSON.stringify({ botNpub, inviteToken });
}
export function lockBody(botNpub: string): string {
  return JSON.stringify({ botNpub });
}
export function restoreBody(botNpub: string, workspaceId: string): string {
  return JSON.stringify({ botNpub, workspaceId });
}

// ---------- the bot question (routing/encryption integration, not an autonomous model benchmark) ----------
// The question names the model-facing read tool and its schema maximum so a weak model does not pick 1 row (the
// root alone). Source of both: the pinned AP restricted-Pi contract (src/agents/pi-e1/e1-pi-tool-contract.ts,
// tool flightdeck_thread_read -> action thread_read, limit integer 1..50). Pi validates arguments against that
// schema before any AP call, so a larger value fails. The NStack client clamp (200) is a different layer.
// The question carries no part of the fact: the model must call the tool and decrypt the thread.
// Evidence and summaries record BOT_QUESTION_MODE so a pass qualifies as "explicit thread-reading prompt".
export const BOT_THREAD_READ_TOOL = 'flightdeck_thread_read';
export const BOT_THREAD_READ_LIMIT = 50;
export const BOT_QUESTION = `Read all messages in this thread with ${BOT_THREAD_READ_TOOL} (limit ${BOT_THREAD_READ_LIMIT}). What is the code word I mentioned earlier? Reply with the code word.`;
export const BOT_QUESTION_MODE = `explicit_thread_read_limit_${BOT_THREAD_READ_LIMIT}`;

// ---------- AP daily log parsing (util.format / inspect style) ----------
// The daily log (data/logs/server-*.log) holds one record per `${ISO} [LEVEL] ${util.format(...)}` write;
// util.format renders an object inline (`{ a: 1 }`) or, when long, over several lines ending with a
// column-0 `}`. Only records that START a line with the exact timestamp/level/tag prefix count, and only
// when their keys are exactly the audit entry's keys, so text logged by anything else (mid-line tags,
// other console output) cannot forge an audit record. Residual: a raw logged string that itself contains
// a newline followed by a forged prefix is not distinguishable here; the claim binding (B3) still applies.
export type ToolAudit = {
  sessionId: string; execution_id: string | null; instruction_uuid: string | null; action: string;
  status: number | null; record_count: number | null; records_digest: string | null;
};
export type BrokerAudit = { sessionId: string; operation: string; outcome: string };

const INSPECT_VALUE = /([A-Za-z_][A-Za-z0-9_]*): ('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|null|true|false|-?\d+(?:\.\d+)?)/g;
const TOOL_KEYS = ['action', 'execution_id', 'instruction_uuid', 'record_count', 'records_digest', 'sessionId', 'status'];
const BROKER_ALLOWED_KEYS = ['at', 'botNpub', 'capabilityId', 'operation', 'outcome', 'profileId', 'sessionId'];
const RECORD_START = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) \[INFO\] \[(workspace-e1-tool|capability-broker)\] \{(.*)$/;
const MAX_RECORD_LINES = 40;

type Flat = Record<string, string | number | boolean | null>;

/** Line-anchored records with flat bodies only (any nested object makes the record ineligible). */
function anchoredRecords(text: string): { tag: string; entry: Flat }[] {
  const lines = text.split('\n');
  const out: { tag: string; entry: Flat }[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = RECORD_START.exec(lines[i]!);
    if (!match) continue;
    let body: string | null = null;
    const rest = match[3]!;
    if (rest.trimEnd().endsWith('}')) body = rest.trimEnd().slice(0, -1);
    else {
      const parts = [rest];
      for (let j = i + 1; j < lines.length && j <= i + MAX_RECORD_LINES; j += 1) {
        if (lines[j] === '}') { body = parts.join('\n'); i = j; break; }
        parts.push(lines[j]!);
      }
    }
    if (body === null || body.includes('{') || body.includes('}')) continue;
    const entry: Flat = {};
    for (const m of body.matchAll(INSPECT_VALUE)) {
      const raw = m[2]!;
      entry[m[1]!] = raw === 'null' ? null : raw === 'true' ? true : raw === 'false' ? false
        : /^['"]/.test(raw) ? raw.slice(1, -1).replace(/\\(.)/g, '$1') : Number(raw);
    }
    out.push({ tag: match[2]!, entry });
  }
  return out;
}

const sameKeys = (entry: Flat, keys: string[]) => Object.keys(entry).sort().join(',') === keys.join(',');

export function parseToolAudits(text: string): ToolAudit[] {
  return anchoredRecords(text)
    .filter((r) => r.tag === 'workspace-e1-tool' && sameKeys(r.entry, TOOL_KEYS) && typeof r.entry.sessionId === 'string' && typeof r.entry.action === 'string')
    .map(({ entry: e }) => ({
      sessionId: e.sessionId as string, execution_id: (e.execution_id as string | null) ?? null, instruction_uuid: (e.instruction_uuid as string | null) ?? null,
      action: e.action as string, status: typeof e.status === 'number' ? e.status : null,
      record_count: typeof e.record_count === 'number' ? e.record_count : null, records_digest: (e.records_digest as string | null) ?? null,
    }));
}

/** Allowed broker entries (exact key set; denied entries carry reason/rateLimit and are not counted). */
export function parseBrokerAudits(text: string): BrokerAudit[] {
  return anchoredRecords(text)
    .filter((r) => r.tag === 'capability-broker' && sameKeys(r.entry, BROKER_ALLOWED_KEYS) && typeof r.entry.sessionId === 'string' && typeof r.entry.operation === 'string')
    .map(({ entry: e }) => ({ sessionId: e.sessionId as string, operation: e.operation as string, outcome: String(e.outcome ?? '') }));
}

/** Positional window over daily-log files: only bytes appended after the `before` snapshot (no dedupe). */
export function windowText(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  for (const [file, text] of [...after.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const prior = before.get(file) ?? '';
    parts.push(text.startsWith(prior) ? text.slice(prior.length) : text);
  }
  return parts.join('\n');
}

/** The AP gateway's digest: SHA-256 hex over ASCII-sorted lowercase-hex M ids joined by "\n". */
export function recordsDigest(eventIds: readonly string[]): string {
  if (eventIds.some((id) => !HEX64.test(id))) throw new Error('M event ids must be 64 lowercase hex');
  return createHash('sha256').update([...eventIds].sort().join('\n'), 'utf8').digest('hex');
}

// ---------- durable claim snapshots ----------
export type ClaimRow = { instruction_uuid: string; execution_id: string; state: string; lease_generation: number; result_ref: string | null };
export type OutcomeRow = { instruction_uuid: string; outcome: string };
export type ApSnapshot = { claims: ClaimRow[]; outcomes: OutcomeRow[] };

/** Read-only query run inside the AP container with bun:sqlite (fixed SQL, readonly database handle). */
export const AP_SNAPSHOT_SCRIPT = `
import { Database } from 'bun:sqlite';
const db = new Database('/app/data/workspace-e1.db', { readonly: true });
const ws = process.env.ENC_ISO_WS;
const claims = db.query('SELECT instruction_uuid, execution_id, state, lease_generation, result_ref FROM e1_execution_claims WHERE workspace_uuid = ?').all(ws);
const outcomes = db.query('SELECT instruction_uuid, outcome FROM e1_instruction_outcomes WHERE workspace_uuid = ?').all(ws);
console.log(JSON.stringify({ claims, outcomes }));
`;

export function changedClaims(before: ApSnapshot, after: ApSnapshot): ClaimRow[] {
  const prior = new Map(before.claims.map((c) => [c.instruction_uuid, c]));
  return after.claims.filter((c) => JSON.stringify(prior.get(c.instruction_uuid)) !== JSON.stringify(c));
}

export function newOutcomes(before: ApSnapshot, after: ApSnapshot): OutcomeRow[] {
  const prior = new Map(before.outcomes.map((o) => [o.instruction_uuid, o.outcome]));
  return after.outcomes.filter((o) => prior.get(o.instruction_uuid) !== o.outcome);
}

/** r2: a gate connection held at or after the gate's own hold time and still unreleased (held for this claim). */
export function heldSince(events: readonly { status: string; held_at: string | null; released_at: string | null }[], gateHeldAt: string | null): boolean {
  if (!gateHeldAt) return false;
  return events.some((e) => e.status === 'held' && e.held_at !== null && e.held_at >= gateHeldAt && e.released_at === null);
}

// ---------- the M2.2 binding judge ----------
export type BindingInput = {
  before: ApSnapshot; after: ApSnapshot;
  /** Audit and broker lines that appeared during the window (new lines only). */
  toolAudits: ToolAudit[]; brokerAudits: BrokerAudit[];
  /** Harness recomputation from Tower rows: digest of thread T's M ids visible at release. */
  expectedDigest: string;
  /** The instruction the harness actually asked (Tower row); the completed claim must be for it. */
  expectedInstructionUuid: string;
};
export type BindingResult = { problems: string[]; executionId: string | null; sessionId: string | null; threadReads: number };

/**
 * thread_read is proven only when exactly one claim completed in the window, exactly one executor
 * session ran, that session's audit lines carry the claim's execution_id and instruction_uuid, at least
 * one successful thread_read digest equals the recomputed thread digest, and the broker identity.read
 * count for that session equals its audit line count. Any ambiguity is a problem (never a pass).
 */
export function judgeThreadReadBinding(input: BindingInput): BindingResult {
  const problems: string[] = [];
  const completed = changedClaims(input.before, input.after).filter((c) => c.state === 'completed');
  if (completed.length !== 1) problems.push(`expected exactly one completed claim in the window, saw ${completed.length}`);
  const claim = completed.length === 1 ? completed[0]! : null;
  if (claim && claim.instruction_uuid !== input.expectedInstructionUuid) problems.push('the completed claim is not for the asked instruction');
  const execSessions = [...new Set([...input.toolAudits.map((a) => a.sessionId), ...input.brokerAudits.map((b) => b.sessionId)].filter((s) => s.startsWith('e1-exec-')))];
  if (execSessions.length !== 1) problems.push(`expected exactly one executor session in the window, saw ${execSessions.length}`);
  const sessionId = execSessions.length === 1 ? execSessions[0]! : null;
  const audits = input.toolAudits.filter((a) => a.sessionId === sessionId);
  if (claim) {
    const unbound = audits.filter((a) => a.execution_id !== claim.execution_id || a.instruction_uuid !== input.expectedInstructionUuid);
    if (unbound.length) problems.push(`${unbound.length} audit line(s) not bound to the completed claim`);
  }
  const reads = audits.filter((a) => a.action === 'thread_read' && a.status === 200 && (a.record_count ?? 0) > 0);
  if (!reads.length) problems.push('no successful thread_read audit line');
  else if (!reads.some((a) => a.records_digest === input.expectedDigest)) problems.push('no thread_read digest equals the recomputed thread digest');
  const identityReads = input.brokerAudits.filter((b) => b.sessionId === sessionId && b.operation === 'identity.read' && b.outcome === 'allowed').length;
  if (identityReads !== audits.length) problems.push(`broker identity.read count ${identityReads} != audit line count ${audits.length}`);
  return { problems, executionId: claim?.execution_id ?? null, sessionId, threadReads: reads.length };
}

// ---------- 293 emission counts (read-only SQL, vendored in sql/) ----------
export type EmissionCounts = {
  botInstructionsAfterT0: number;
  foreignAuthorInstructions: number;
  botRevisions: { m_event_id: string; notify_count: number }[];
  botNotificationItems: number;
  agentNotifications: number;
};

/** Splits the vendored SQL file into its named queries (Q1..Q5). */
export function splitEmissionQueries(sql: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = sql.split(/^-- (Q\d)\b.*$/m);
  for (let i = 1; i < parts.length; i += 2) {
    const body = parts[i + 1]!.split('\n').filter((line) => !line.startsWith('--')).join('\n').trim();
    out[parts[i]!] = body;
  }
  return out;
}

/** Judges one before/after pair around a single bot reply. */
export function judgeEmissions(counts: EmissionCounts, intendedMentions = 0): string[] {
  const problems: string[] = [];
  if (counts.botInstructionsAfterT0 !== 0) problems.push(`bot authored ${counts.botInstructionsAfterT0} instruction(s)`);
  if (counts.foreignAuthorInstructions !== 0) problems.push(`${counts.foreignAuthorInstructions} instruction(s) from an unexpected author`);
  if (counts.botRevisions.length !== 1) problems.push(`expected exactly one bot reply revision, saw ${counts.botRevisions.length}`);
  for (const rev of counts.botRevisions) if (rev.notify_count > intendedMentions) problems.push(`bot reply notifies ${rev.notify_count} recipient(s)`);
  // Harness 36: human notification items/deliveries are judged event-bound and exactly by notification-oracle.ts (the approved
  // contract allows one neutral channel-activity notification per eligible human reader). botNotificationItems (category-blind Q4)
  // stays in the evidence for comparison only.
  if (counts.agentNotifications !== 0) problems.push(`${counts.agentNotifications} agent notification(s) in an encrypted workspace`);
  return problems;
}

// ---------- M2 bot-reply oracle (H54): authoritative bot reply revisions in thread T from Tower ----------
// The web thread view renders only the last THREAD_REPLY_PAGE_SIZE replies and none at all once the thread is closed, so
// DOM counts are not monotonic. Every bot-authored message revision in the exact workspace/channel/thread since the step's
// Tower clock t0 is counted (no DISTINCT: a duplicate or edited revision is never masked).

const ORACLE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Thread T from its root message: the exact root revision names one channel and one thread. */
export const ROOT_THREAD_SQL = `SELECT DISTINCT channel_id, thread_id FROM flightdeck_pg_e1_record_revisions
  WHERE workspace_id = :'ws'::uuid AND family = 'message' AND record_id = :'root'::uuid AND thread_mode = 'root'`;

/** Every bot-authored message revision in thread T since t0 (Tower clock), oldest first. */
export const BOT_REPLY_REVISIONS_SQL = `SELECT record_id, revision_write_uuid, m_event_id, operation, created_at FROM flightdeck_pg_e1_record_revisions
  WHERE workspace_id = :'ws'::uuid AND family = 'message' AND channel_id = :'ch'::uuid AND thread_id = :'th'::uuid
    AND author_pubkey = :'bot_hex' AND created_at >= :'t0'::timestamptz
  ORDER BY created_at, record_id, revision_write_uuid`;

export type BotReplyRevision = { record_id: string; revision_write_uuid: string; m_event_id: string; operation: 'create' | 'update'; created_at: string };

/** Exactly one (channel, thread) for the root record; anything else fails closed. */
export function parseRootThread(rows: readonly (readonly string[])[]): { channelId: string; threadId: string } {
  if (rows.length !== 1) throw new Error(`thread root: expected one root revision context, Tower has ${rows.length}`);
  const [channelId = '', threadId = ''] = rows[0]!;
  if (rows[0]!.length !== 2 || !ORACLE_UUID.test(channelId) || !ORACLE_UUID.test(threadId)) throw new Error('thread root: the root revision has no channel/thread');
  return { channelId, threadId };
}

/** Rows of BOT_REPLY_REVISIONS_SQL; a malformed row fails closed (it is never read as zero). */
export function parseBotReplyRevisions(rows: readonly (readonly string[])[]): BotReplyRevision[] {
  return rows.map((row, index) => {
    const [recordId = '', revision = '', mEventId = '', operation = '', createdAt = ''] = row;
    if (row.length !== 5 || !ORACLE_UUID.test(recordId) || !ORACLE_UUID.test(revision) || !/^[0-9a-f]{64}$/.test(mEventId)
      || (operation !== 'create' && operation !== 'update') || !createdAt) throw new Error(`bot reply oracle: malformed revision row ${index}`);
    return { record_id: recordId, revision_write_uuid: revision, m_event_id: mEventId, operation, created_at: createdAt };
  });
}

/** Exactly one new bot reply since t0: one revision, and it creates a record. */
export function oneBotReplyProblem(revisions: readonly BotReplyRevision[]): string | null {
  if (revisions.length !== 1) return `expected exactly one bot reply revision in the thread since t0, Tower has ${revisions.length}`;
  if (revisions[0]!.operation !== 'create') return 'the only bot revision since t0 does not create a reply';
  return null;
}

/** No bot reply since t0. */
export function noBotReplyProblem(revisions: readonly BotReplyRevision[], what: string): string | null {
  return revisions.length ? `${what} (${revisions.length} bot revision(s) in the thread since t0)` : null;
}
