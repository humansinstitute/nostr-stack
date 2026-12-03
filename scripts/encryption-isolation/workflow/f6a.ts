// Harness 56: F.6a oracle for an offline-composed agent question after another device of the same identity rolls the key.
// Tower (69c879a) refuses the old-generation write with 409 authority_changed and never records it; Tower's instruction_stale
// is time expiry only. Web 2811 (WEB44) reconciles the old operation by receipt, re-seals the content under the new key
// on its next retry with NO instruction, shows a local "withheld" notice, and only an explicit Ask again sends one deferred
// initial instruction (empty parent) for the accepted message. Pure SQL, parsers and judges; ids/counts/statuses only.
import type { CapturedRequest, CapturedResponse } from './browser';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const COUNT = /^(0|[1-9][0-9]{0,8})$/;

/** Every message revision the author wrote anywhere in the workspace since t0 (Tower clock), oldest first. */
export const AUTHOR_MESSAGE_REVISIONS_SQL = `SELECT record_id, revision_write_uuid, m_event_id, operation, policy_generation, epoch, channel_id, thread_id, created_at
  FROM flightdeck_pg_e1_record_revisions
  WHERE workspace_id = :'ws'::uuid AND family = 'message' AND author_pubkey = :'author' AND created_at >= :'t0'::timestamptz
  ORDER BY created_at, record_id, revision_write_uuid`;

/** Every instruction the author has in the workspace since t0, oldest first (no DISTINCT; a duplicate stays visible). */
export const AUTHOR_INSTRUCTIONS_SQL = `SELECT instruction_uuid, m_event_id, coalesce(parent_instruction_uuid::text, ''), status, created_at
  FROM flightdeck_pg_e1_instructions
  WHERE workspace_id = :'ws'::uuid AND author_pubkey = :'author' AND created_at >= :'t0'::timestamptz
  ORDER BY created_at, instruction_uuid`;

export type AuthorRevision = {
  record_id: string; revision_write_uuid: string; m_event_id: string; operation: 'create' | 'update';
  policy_generation: number; epoch: number; channel_id: string; thread_id: string; created_at: string;
};
export type AuthorInstruction = { instruction_uuid: string; m_event_id: string; parent_instruction_uuid: string; status: 'admitted' | 'instruction_stale'; created_at: string };

/** Rows of AUTHOR_MESSAGE_REVISIONS_SQL; a malformed row fails closed (never read as zero). */
export function parseAuthorRevisions(rows: readonly (readonly string[])[]): AuthorRevision[] {
  return rows.map((row, index) => {
    const [recordId = '', revision = '', mEventId = '', operation = '', generation = '', epoch = '', channelId = '', threadId = '', createdAt = ''] = row;
    if (row.length !== 9 || !UUID.test(recordId) || !UUID.test(revision) || !HEX64.test(mEventId) || (operation !== 'create' && operation !== 'update')
      || !COUNT.test(generation) || !COUNT.test(epoch) || !UUID.test(channelId) || !(threadId === '' || UUID.test(threadId)) || !createdAt) {
      throw new Error(`F.6a oracle: malformed author revision row ${index}`);
    }
    return { record_id: recordId, revision_write_uuid: revision, m_event_id: mEventId, operation, policy_generation: Number(generation), epoch: Number(epoch), channel_id: channelId, thread_id: threadId, created_at: createdAt };
  });
}

/** Rows of AUTHOR_INSTRUCTIONS_SQL; a malformed row fails closed. */
export function parseAuthorInstructions(rows: readonly (readonly string[])[]): AuthorInstruction[] {
  return rows.map((row, index) => {
    const [instructionUuid = '', mEventId = '', parent = '', status = '', createdAt = ''] = row;
    if (row.length !== 5 || !UUID.test(instructionUuid) || !HEX64.test(mEventId) || !(parent === '' || UUID.test(parent))
      || (status !== 'admitted' && status !== 'instruction_stale') || !createdAt) {
      throw new Error(`F.6a oracle: malformed author instruction row ${index}`);
    }
    return { instruction_uuid: instructionUuid, m_event_id: mEventId, parent_instruction_uuid: parent, status, created_at: createdAt };
  });
}

/**
 * Before Ask again: the offline question is stored exactly once, as a create in thread T under the NEW generation and epoch
 * (so the old-key write was never admitted), and the author has NO instruction since t0 (no automatic instruction, and no
 * Tower instruction_stale, which would be the wrong mechanism).
 */
export function withheldContentProblems(input: {
  revisions: readonly AuthorRevision[]; instructions: readonly AuthorInstruction[];
  thread: { channelId: string; threadId: string }; generationAfter: number; epochAfter: number;
}): string[] {
  const problems: string[] = [];
  const { revisions, instructions } = input;
  if (revisions.length !== 1) problems.push(`expected exactly one message revision by the author since t0, Tower has ${revisions.length}`);
  const rev = revisions[0];
  if (rev) {
    if (rev.operation !== 'create') problems.push('the stored question is not a create');
    if (rev.channel_id !== input.thread.channelId || rev.thread_id !== input.thread.threadId) problems.push('the stored question is not in thread T');
    if (rev.policy_generation !== input.generationAfter) problems.push(`the stored question is at policy generation ${rev.policy_generation}, expected the rolled generation ${input.generationAfter}`);
    if (rev.epoch !== input.epochAfter) problems.push(`the stored question is at epoch ${rev.epoch}, expected the new active epoch ${input.epochAfter}`);
  }
  if (instructions.some((i) => i.status === 'instruction_stale')) problems.push('Tower holds an instruction_stale for this compose (wrong mechanism: stale is time expiry, a roll is never admitted)');
  if (instructions.length) problems.push(`an instruction by the author exists before Ask again (${instructions.length}): the request was not withheld`);
  return problems;
}

/** The withheld notice in thread T: exactly one, on the author's verified row for the stored record, and no server stale notice. */
export function withheldNoticeProblems(input: {
  visibleNotices: number; rowRecordId: string | null; rowAuthorIsAuthor: boolean; visibleStaleNotices: number; storedRecordId: string | null;
}): string[] {
  const problems: string[] = [];
  if (input.visibleNotices !== 1) problems.push(`expected exactly one visible withheld notice in thread T, found ${input.visibleNotices}`);
  if (input.visibleNotices >= 1) {
    if (!input.rowRecordId || input.rowRecordId !== input.storedRecordId) problems.push('the withheld notice is not on the row of the stored question');
    if (!input.rowAuthorIsAuthor) problems.push('the withheld notice row is not verified as authored by this account');
  }
  if (input.visibleStaleNotices) problems.push(`a server stale-instruction notice is visible (${input.visibleStaleNotices})`);
  return problems;
}

const MESSAGES_PATH = /\/channels\/[0-9a-f-]{36}\/messages$/;
const RECEIPT_PATH = /\/encryption\/receipts\/[0-9a-f-]{36}$/;
const pathOf = (url: string) => { try { return new URL(url).pathname; } catch { return ''; } };
const isMessagePost = (entry: { method: string; url: string }) => entry.method === 'POST' && MESSAGES_PATH.test(pathOf(entry.url));
const isReceiptGet = (entry: { method: string; url: string }) => entry.method === 'GET' && RECEIPT_PATH.test(pathOf(entry.url));

/**
 * Lost-ack safety and content-only re-seal on the author's own capture (metadata only; bodies are parsed in memory for key
 * presence and public fences, never logged): after going online a message POST is refused 409 authority_changed; the
 * client asks the author receipt store (404: not accepted) BEFORE its next message POST; exactly one later message POST
 * is accepted, fenced at the rolled generation, in thread T, and carries no instruction.
 */
export function reconcileEvidenceProblems(requests: readonly CapturedRequest[], responses: readonly CapturedResponse[], input: { onlineAt: string; generationAfter: number; threadId: string }): string[] {
  const refused = responses.find((r) => isMessagePost(r) && r.at >= input.onlineAt && r.status === 409);
  if (!refused) return ['no message POST was refused (409) after going online'];
  const problems: string[] = [];
  if (refused.code !== 'authority_changed') problems.push(`the refusal code is ${refused.code ?? 'not captured'}, expected authority_changed`);
  const receipt = requests.find((r) => isReceiptGet(r) && r.at >= refused.at);
  const nextPost = requests.find((r) => isMessagePost(r) && r.at >= refused.at);
  if (!receipt || (nextPost && nextPost.at < receipt.at)) problems.push('the client did not check the author receipt before its next message POST');
  const receiptAnswer = receipt ? responses.find((r) => isReceiptGet(r) && r.url === receipt.url && r.at >= receipt.at) : undefined;
  if (receipt && receiptAnswer?.status !== 404) problems.push(`the receipt check answered ${receiptAnswer?.status ?? 'nothing'}, expected 404 (not accepted)`);
  const accepted = responses.filter((r) => isMessagePost(r) && r.at >= refused.at && r.status >= 200 && r.status < 300);
  if (accepted.length !== 1) return [...problems, `expected exactly one accepted message POST after the refusal, found ${accepted.length}`];
  const sent = requests.filter((r) => isMessagePost(r) && r.at <= accepted[0]!.at).at(-1);
  let body: { expected_policy_generation?: unknown; thread_id?: unknown; e1?: Record<string, unknown> } | null = null;
  try { body = sent?.body ? JSON.parse(sent.body) : null; } catch { body = null; }
  if (!body || typeof body.e1 !== 'object' || body.e1 === null) return [...problems, 'the accepted message POST has no encrypted envelope'];
  if (body.expected_policy_generation !== input.generationAfter) problems.push(`the accepted message POST is fenced at generation ${String(body.expected_policy_generation)}, expected ${input.generationAfter}`);
  if (body.thread_id !== input.threadId) problems.push('the accepted message POST is not a reply in thread T');
  if ('i_event' in body.e1) problems.push('the accepted message POST carries an instruction (it must be withheld)');
  return problems;
}

/** After Ask again: exactly one admitted, current, deferred initial instruction (empty parent) for the accepted message. */
export function askAgainProblems(input: { instructions: readonly AuthorInstruction[]; revision: AuthorRevision; currentGeneration: number }): string[] {
  const { instructions, revision } = input;
  if (instructions.length !== 1) return [`expected exactly one instruction by the author after Ask again, Tower has ${instructions.length}`];
  const instruction = instructions[0]!;
  const problems: string[] = [];
  if (instruction.status !== 'admitted') problems.push(`the Ask again instruction is ${instruction.status}, expected admitted`);
  if (instruction.parent_instruction_uuid !== '') problems.push('the Ask again instruction has a parent (expected a deferred initial instruction)');
  if (instruction.m_event_id !== revision.m_event_id) problems.push('the Ask again instruction is not bound to the accepted message');
  if (revision.policy_generation !== input.currentGeneration) problems.push(`the accepted message generation ${revision.policy_generation} is not the current generation ${input.currentGeneration}`);
  return problems;
}

type Claim = { instruction_uuid: string; state: string };
type Outcome = { instruction_uuid: string; outcome: string };

/** AP rows that appeared since a snapshot (by instruction). */
export function newApRows(before: { claims: readonly Claim[]; outcomes: readonly Outcome[] }, after: { claims: readonly Claim[]; outcomes: readonly Outcome[] }) {
  const seenClaims = new Set(before.claims.map((c) => c.instruction_uuid));
  const seenOutcomes = new Set(before.outcomes.map((o) => o.instruction_uuid));
  return { claims: after.claims.filter((c) => !seenClaims.has(c.instruction_uuid)), outcomes: after.outcomes.filter((o) => !seenOutcomes.has(o.instruction_uuid)) };
}

/** Before Ask again nothing may run: no new claim or outcome, no model connection. */
export function nothingRanProblems(fresh: ReturnType<typeof newApRows>, connections: { before: number; after: number }): string[] {
  const problems: string[] = [];
  if (fresh.claims.length) problems.push(`the AP claimed ${fresh.claims.length} instruction(s) before Ask again`);
  if (fresh.outcomes.length) problems.push(`the AP recorded ${fresh.outcomes.length} outcome(s) before Ask again`);
  if (connections.after !== connections.before) problems.push('a model connection was made before Ask again');
  return problems;
}

/** After the reply: the Ask again instruction's claim completed with no outcome, and no other new claim. */
export function askAgainClaimProblems(fresh: ReturnType<typeof newApRows>, instructionUuid: string): string[] {
  const problems: string[] = [];
  const claim = fresh.claims.find((c) => c.instruction_uuid === instructionUuid);
  if (!claim || claim.state !== 'completed') problems.push(`the Ask again claim is ${claim?.state ?? 'missing'}, expected completed`);
  if (fresh.claims.some((c) => c.instruction_uuid !== instructionUuid)) problems.push('another instruction was claimed');
  if (fresh.outcomes.some((o) => o.instruction_uuid === instructionUuid)) problems.push('the Ask again instruction has a refusal outcome');
  return problems;
}
