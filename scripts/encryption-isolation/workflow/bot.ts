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

function b64urlBytes(text: string): number {
  if (!B64URL.test(text)) return -1;
  return Buffer.from(text, 'base64url').length;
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
} as const;

export function acceptInviteBody(botNpub: string, inviteToken: string): string {
  return JSON.stringify({ botNpub, inviteToken });
}
export function lockBody(botNpub: string): string {
  return JSON.stringify({ botNpub });
}
export function restoreBody(botNpub: string, workspaceId: string): string {
  return JSON.stringify({ botNpub, workspaceId });
}

// ---------- AP daily log parsing (util.format / inspect style) ----------
export type ToolAudit = {
  sessionId: string; execution_id: string | null; instruction_uuid: string | null; action: string;
  status: number | null; record_count: number | null; records_digest: string | null;
};
export type BrokerAudit = { sessionId: string; operation: string; outcome: string };

const INSPECT_VALUE = /([A-Za-z_][A-Za-z0-9_]*): ('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|null|true|false|-?\d+(?:\.\d+)?)/g;

function inspectObjects(text: string, tag: string): Record<string, string | number | boolean | null>[] {
  const out: Record<string, string | number | boolean | null>[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf(tag, from);
    if (at < 0) break;
    const open = text.indexOf('{', at + tag.length);
    const close = open < 0 ? -1 : text.indexOf('}', open);
    from = at + tag.length;
    if (open < 0 || close < 0 || text.slice(at + tag.length, open).trim() !== '') continue;
    const body = text.slice(open + 1, close);
    const entry: Record<string, string | number | boolean | null> = {};
    for (const match of body.matchAll(INSPECT_VALUE)) {
      const raw = match[2]!;
      entry[match[1]!] = raw === 'null' ? null : raw === 'true' ? true : raw === 'false' ? false
        : /^['"]/.test(raw) ? raw.slice(1, -1).replace(/\\(.)/g, '$1') : Number(raw);
    }
    out.push(entry);
    from = close + 1;
  }
  return out;
}

export function parseToolAudits(text: string): ToolAudit[] {
  return inspectObjects(text, '[workspace-e1-tool]')
    .filter((e) => typeof e.sessionId === 'string' && typeof e.action === 'string')
    .map((e) => ({
      sessionId: e.sessionId as string, execution_id: (e.execution_id as string | null) ?? null, instruction_uuid: (e.instruction_uuid as string | null) ?? null,
      action: e.action as string, status: typeof e.status === 'number' ? e.status : null,
      record_count: typeof e.record_count === 'number' ? e.record_count : null, records_digest: (e.records_digest as string | null) ?? null,
    }));
}

export function parseBrokerAudits(text: string): BrokerAudit[] {
  return inspectObjects(text, '[capability-broker]')
    .filter((e) => typeof e.sessionId === 'string' && typeof e.operation === 'string')
    .map((e) => ({ sessionId: e.sessionId as string, operation: e.operation as string, outcome: String(e.outcome ?? '') }));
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

// ---------- the M2.2 binding judge ----------
export type BindingInput = {
  before: ApSnapshot; after: ApSnapshot;
  /** Audit and broker lines that appeared during the window (new lines only). */
  toolAudits: ToolAudit[]; brokerAudits: BrokerAudit[];
  /** Harness recomputation from Tower rows: digest of thread T's M ids visible at release. */
  expectedDigest: string;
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
  const execSessions = [...new Set([...input.toolAudits.map((a) => a.sessionId), ...input.brokerAudits.map((b) => b.sessionId)].filter((s) => s.startsWith('e1-exec-')))];
  if (execSessions.length !== 1) problems.push(`expected exactly one executor session in the window, saw ${execSessions.length}`);
  const sessionId = execSessions.length === 1 ? execSessions[0]! : null;
  const audits = input.toolAudits.filter((a) => a.sessionId === sessionId);
  if (claim) {
    const unbound = audits.filter((a) => a.execution_id !== claim.execution_id || a.instruction_uuid !== claim.instruction_uuid);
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
  if (counts.botNotificationItems !== 0) problems.push(`bot triggered ${counts.botNotificationItems} notification item(s)/deliveries`);
  if (counts.agentNotifications !== 0) problems.push(`${counts.agentNotifications} agent notification(s) in an encrypted workspace`);
  return problems;
}
