// Harness 62/63: oracles for an accepted write whose response is lost (F.2, manual Resend contract) and for a policy roll whose response is lost
// before a browser crash (F.3, pending-change Retry). Every field location is taken from the product/server source, not guessed:
//   message request body  web src/e1/pg-writes.js buildE1MessageCommand / e1MessageRequestBody ({ create_thread|thread_id, expected_policy_generation, e1 })
//   M (kind 9338)         web src/e1/vendor/workspace-e1.ts buildWriteManifestJ: [label, version, H, content_digest, author, prev, base, operation,
//                         operation_uuid, attachment_refs, notify]; H (headerToJ) [3] workspace_uuid, [5] family, [6] record_uuid, [7] revision_write_uuid
//   message replay        Tower routes/flightdeck-pg.ts (E1 create): 200 { replayed: true, created: false, message, e1_receipts: { content } };
//                         content receipt services/workspace-e1-store.ts { status, operation_uuid, m_event_id, record_uuid, revision_write_uuid, replayed }
//   policy request body   web src/e1/governance.js retryPendingE1Change/submitPolicy ({ expected_policy_generation, policy_event, epoch_event? })
//   policy POST response  Tower routes/flightdeck-pg-e1.ts { accepted_policy_event_id, policy_generation, created, replayed } (201 create / 200 replay)
//   P (kind 9340)         vendor parsePolicyManifestEvent: 16 strings, [2] workspace_uuid, [3] generation
//   encryption state      Tower routes/flightdeck-pg-e1.ts GET …/encryption/state: top-level policy_event_id, policy_generation, policies[] (signed P events)
// Evidence leaving these helpers is booleans, counts, states and hashes; never a body, key, token, container or canary value.
import { createHash } from 'node:crypto';
import { verifyEvent } from 'nostr-tools';
import type { Page } from 'playwright';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/;
export const WRITE_MANIFEST_KIND = 9338;
export const POLICY_KIND = 9340; // web vendor workspace-e1.ts E1_PROTOCOLS['nstack-policy-v1']
export const sha256Hex = (b: Buffer | null | undefined) => (b && b.length ? createHash('sha256').update(b).digest('hex') : null);

const json = (b: Buffer | null | undefined): any => { try { return b && b.length ? JSON.parse(b.toString('utf8')) : null; } catch { return null; } };

export type LostMessageWrite = { recordId: string; mEventId: string; operationUuid: string; revisionWriteUuid: string; bodySha: string; channelId: string; threadMode: string; threadUuid: string };

/** The exact record identity of the accepted-but-unacknowledged message, from its signed request DTO (M verified; author/workspace/family/create). */
export function parseLostMessageWrite(body: Buffer | null, expected: { workspaceId: string; authorHex: string }): LostMessageWrite {
  const fail = (why: string): never => { throw new Error(`lost write: ${why}`); };
  const payload = json(body);
  const m = payload?.e1?.m_event;
  if (!m || typeof m !== 'object') fail('request body has no e1.m_event');
  if (m.kind !== WRITE_MANIFEST_KIND || !Array.isArray(m.tags) || m.tags.length !== 1 || m.tags[0]?.[0] !== 'protocol' || m.tags[0]?.[1] !== 'nstack-write-v1') fail('m_event is not an nstack-write-v1 manifest');
  if (String(m.pubkey ?? '').toLowerCase() !== expected.authorHex.toLowerCase()) fail('m_event is not signed by the expected author');
  if (!verifyEvent(m)) fail('m_event signature/id does not verify');
  let arr: unknown;
  try { arr = JSON.parse(String(m.content)); } catch { arr = null; }
  if (!Array.isArray(arr) || arr.length !== 11 || arr[0] !== 'nstack-write' || arr[1] !== '1') fail('manifest is not [nstack-write, 1, …11]');
  const a = arr as unknown[]; const h = a[2];
  if (!Array.isArray(h) || h.length !== 20 || !h.every((v) => typeof v === 'string')) fail('manifest header is not 20 strings');
  const H = h as string[];
  if (H[3] !== expected.workspaceId) fail('manifest workspace is not the run workspace');
  if (H[5] !== 'message') fail('manifest family is not message');
  if (!UUID.test(H[6]!) || !UUID.test(H[7]!)) fail('manifest record/revision uuid invalid');
  if (String(a[4]).toLowerCase() !== expected.authorHex.toLowerCase()) fail('manifest author is not the expected author');
  if (a[7] !== 'create' || typeof a[8] !== 'string' || !UUID.test(a[8])) fail('manifest is not a create with an operation uuid');
  // H65: H[12] channel_uuid, H[13] thread_uuid, H[19] thread_mode ('root' = a new Deck thread).
  return { recordId: H[6]!, mEventId: String(m.id), operationUuid: a[8] as string, revisionWriteUuid: H[7]!, bodySha: sha256Hex(body)!, channelId: H[12]!, threadMode: H[19]!, threadUuid: H[13]! };
}

export type ResendFlags = {
  retryPosts: number; bodyIdentical: boolean; status200: boolean; replayed: boolean; notCreated: boolean; messageIdIsRecord: boolean;
  receiptAccepted: boolean; receiptReplayed: boolean; receiptMEvent: boolean; receiptRecord: boolean; receiptOperation: boolean; receiptRevision: boolean;
};

/** Pure: the ONE Resend replayed the frozen command and Tower returned its ORIGINAL receipt (no new commit). */
export function judgeResendReplay(lost: LostMessageWrite, retryBodies: readonly (Buffer | null)[], response: { status: number; json: unknown } | null): { ok: boolean; reason: string; flags: ResendFlags } {
  const r: any = response?.json ?? null; const c: any = r?.e1_receipts?.content ?? null;
  const flags: ResendFlags = {
    retryPosts: retryBodies.length, bodyIdentical: retryBodies.length === 1 && sha256Hex(retryBodies[0]) === lost.bodySha,
    status200: response?.status === 200, replayed: r?.replayed === true, notCreated: r?.created === false, messageIdIsRecord: r?.message?.id === lost.recordId,
    receiptAccepted: c?.status === 'accepted', receiptReplayed: c?.replayed === true, receiptMEvent: c?.m_event_id === lost.mEventId,
    receiptRecord: c?.record_uuid === lost.recordId, receiptOperation: c?.operation_uuid === lost.operationUuid, receiptRevision: c?.revision_write_uuid === lost.revisionWriteUuid,
  };
  if (flags.retryPosts !== 1) return { ok: false, reason: `expected exactly one retry POST, saw ${flags.retryPosts}`, flags };
  const failed = Object.entries(flags).filter(([k, v]) => k !== 'retryPosts' && v !== true).map(([k]) => k);
  return failed.length ? { ok: false, reason: `resend was not the original-receipt replay: ${failed.join(',')}`, flags } : { ok: true, reason: 'one identical resend; 200 replayed original receipt', flags };
}

/** Pure: after the observation window, exactly one server revision, one verified record (this id), no failed row, and only lost + one retry POST. */
export function judgeLostWriteFinal(x: { revisionsSince: number; verifiedRecordIds: readonly string[]; visibleVerifiedRows: number; failedRows: number; cacheFailed: boolean; messagePostsSince: number }, recordId: string): { ok: boolean; reason: string } {
  const ids = [...new Set(x.verifiedRecordIds)];
  const why: string[] = [];
  if (x.revisionsSince !== 1) why.push(`${x.revisionsSince} server revision(s)`);
  if (x.visibleVerifiedRows !== 1) why.push(`${x.visibleVerifiedRows} visible verified row(s) with the record id`);
  if (ids.length !== 1 || ids[0] !== recordId) why.push(`${ids.length} verified record(s)${ids.length === 1 ? ' (not the lost record)' : ''}`);
  if (x.failedRows !== 0 || x.cacheFailed) why.push('a failed row remains');
  if (x.messagePostsSince !== 2) why.push(`${x.messagePostsSince} message POST(s) (expected the lost one + one retry)`);
  return why.length ? { ok: false, reason: why.join('; ') } : { ok: true, reason: 'one revision, one verified record, no failed row, no duplicate' };
}

/** Read-only page IndexedDB check of the exact failed own row: failed, and its frozen create command is E1 and carries the lost M (booleans only). */
export async function readFailedRowCommand(page: Page, input: { workspaceId: string; recordId: string; mEventId: string }): Promise<{ found: boolean; syncFailed: boolean; hasE1Command: boolean; commandMEvent: boolean; threadCreateDraft: boolean; noThreadId: boolean }> {
  return page.evaluate(async (i) => {
    const none = { found: false, syncFailed: false, hasE1Command: false, commandMEvent: false, threadCreateDraft: false, noThreadId: false };
    const name = (await indexedDB.databases()).map((d) => d.name ?? '').find((n) => n.startsWith('wingman-fd-ws-pg:') && n.endsWith(`::id:${i.workspaceId}`));
    if (!name) return none;
    const db: IDBDatabase | null = await new Promise((res) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => res(null); r.onupgradeneeded = () => { r.transaction?.abort(); res(null); }; });
    if (!db) return none;
    const row: any = await new Promise((res) => {
      if (![...db.objectStoreNames].includes('chat_messages')) return res(null);
      const q = db.transaction('chat_messages', 'readonly').objectStore('chat_messages').get(i.recordId);
      q.onsuccess = () => res(q.result ?? null); q.onerror = () => res(null);
    });
    db.close();
    if (!row) return none;
    const cmd = row.pg_create_command;
    let mId = '';
    try { mId = String(JSON.parse(String(cmd?.json ?? ''))?.e1?.m_event?.id ?? ''); } catch { mId = ''; }
    // H65: a Deck new-thread draft keeps a non-empty pg_thread_create_draft snapshot (string) and has no server thread id yet.
    return { found: true, syncFailed: row.sync_status === 'failed', hasE1Command: !!cmd && typeof cmd === 'object' && !!cmd.e1, commandMEvent: !!mId && mId === i.mEventId,
      threadCreateDraft: typeof row.pg_thread_create_draft === 'string' && row.pg_thread_create_draft.length > 0, noThreadId: !row.pg_thread_id };
  }, input);
}

export type HeldPolicy = { policyEventId: string; expectedGeneration: number; policyGeneration: number; bodySha: string };

/** The held rotation POST (exact bytes): its signed policy_event id and the base generation it was prepared against. */
export function parseHeldPolicy(body: Buffer | null, expected: { authorHex: string; workspaceId: string }): HeldPolicy {
  const fail = (why: string): never => { throw new Error(`held policy: ${why}`); };
  const payload = json(body);
  const ev = payload?.policy_event;
  if (!ev || typeof ev !== 'object' || !HEX64.test(String(ev.id ?? ''))) fail('request body has no signed policy_event id');
  if (ev.kind !== POLICY_KIND || !Array.isArray(ev.tags) || ev.tags.length !== 1 || ev.tags[0]?.[0] !== 'protocol' || ev.tags[0]?.[1] !== 'nstack-policy-v1') fail('policy_event is not an nstack-policy-v1 event');
  if (String(ev.pubkey ?? '').toLowerCase() !== expected.authorHex.toLowerCase()) fail('policy_event is not signed by the expected author');
  if (!verifyEvent(ev)) fail('policy_event signature/id does not verify');
  const g = payload.expected_policy_generation;
  if (!Number.isInteger(g) || g < 1) fail('expected_policy_generation is not a positive integer');
  const p = policyContent(ev);
  if (!p || p.workspace !== expected.workspaceId) fail('policy content is not a P for the run workspace');
  if (p!.generation !== g + 1) fail('policy generation is not expected_policy_generation + 1');
  return { policyEventId: String(ev.id), expectedGeneration: g, policyGeneration: p!.generation, bodySha: sha256Hex(body)! };
}

/** P content (vendor parsePolicyManifestEvent): 16 strings; [2] workspace_uuid, [3] generation. */
function policyContent(ev: any): { workspace: string; generation: number } | null {
  let a: unknown;
  try { a = JSON.parse(String(ev?.content ?? '')); } catch { return null; }
  if (!Array.isArray(a) || a.length !== 16 || !a.every((v) => typeof v === 'string') || a[0] !== 'nstack-policy' || a[1] !== '1' || !/^[1-9][0-9]*$/.test(a[3])) return null;
  return { workspace: a[2], generation: Number(a[3]) };
}

/** GET …/encryption/state fields (Tower top-level policy_event_id / policy_generation). */
export type EncryptionStateView = { policyEventId: string | null; policyGeneration: number; policies: { id: string; generation: number }[] };
export function parseEncryptionState(body: string): EncryptionStateView {
  let s: any = null;
  try { s = JSON.parse(body); } catch { s = null; }
  const policies = Array.isArray(s?.policies) ? s.policies.map((ev: any) => ({ id: typeof ev?.id === 'string' ? ev.id : '', generation: policyContent(ev)?.generation ?? NaN })) : [];
  return { policyEventId: typeof s?.policy_event_id === 'string' ? s.policy_event_id : null, policyGeneration: Number.isInteger(s?.policy_generation) ? s.policy_generation : NaN, policies };
}

export type PolicyRetryInput = {
  held: HeldPolicy; before: number; postsBeforeRetry: number; retryPosts: readonly { sha: string | null; status: number | null; acceptedIsHeld: boolean }[];
  stateAfter: EncryptionStateView; serverCommits: number;
  /** e1-pending-change and e1-retry hidden after the Retry. */
  pendingCleared: boolean;
  /** e1-retry-sharing hidden (no undelivered roll grants). */
  sharingCleared: boolean;
  /** AFTER the Retry only: Check access notice "This device holds the current workspace key." and the Key held badge. */
  currentKey: boolean;
};

/**
 * Pure (H63): ONE Retry of the pending change either replayed the identical frozen policy bytes (2xx) or reconciled the server's commit with zero
 * policy POSTs (web retryPendingE1Change: getState policy_event_id === prepared candidate). Both branches REQUIRE the positive head (policy_event_id
 * == the held signed event id), generation exactly +1, exactly one server commit of that id, pending cleared and the current key held afterwards.
 */
export function judgePolicyRetry(x: PolicyRetryInput): { ok: boolean; reason: string; branch: 'identical-replay' | 'reconciled-commit' | 'none' } {
  const why: string[] = [];
  let branch: 'identical-replay' | 'reconciled-commit' | 'none' = 'none';
  if (x.held.expectedGeneration !== x.before) why.push('held rotation was not prepared against the pre-rotation generation');
  if (x.postsBeforeRetry !== 0) why.push(`${x.postsBeforeRetry} policy POST(s) before Retry`);
  if (x.retryPosts.length === 0) branch = 'reconciled-commit';
  else if (x.retryPosts.length === 1) {
    branch = 'identical-replay';
    const p = x.retryPosts[0]!;
    if (p.sha !== x.held.bodySha) why.push('retry did not replay the identical frozen bytes');
    if (!(typeof p.status === 'number' && p.status >= 200 && p.status < 300)) why.push(`retry policy POST not 2xx (${p.status ?? 'no response'})`);
    if (!p.acceptedIsHeld) why.push('retry response accepted_policy_event_id is not the held policy event');
  } else why.push(`${x.retryPosts.length} policy POSTs after Retry`);
  if (x.stateAfter.policyEventId !== x.held.policyEventId) why.push('server head policy_event_id is not the held signed policy event');
  if (x.stateAfter.policyGeneration !== x.before + 1) why.push(`policy generation ${x.before} -> ${x.stateAfter.policyGeneration} (expected exactly +1)`);
  if (x.held.policyGeneration !== x.before + 1) why.push('held policy is not the next generation');
  const heldInPolicies = x.stateAfter.policies.filter((p) => p.id === x.held.policyEventId).length;
  const atNext = x.stateAfter.policies.filter((p) => p.generation === x.before + 1).length;
  if (heldInPolicies !== 1) why.push(`held policy event ${heldInPolicies} time(s) in policies[]`);
  if (atNext !== 1) why.push(`${atNext} policies at generation ${x.before + 1}`);
  if (x.serverCommits !== 1) why.push(`${x.serverCommits} server commit(s) of the held policy event`);
  if (!x.pendingCleared) why.push('pending change not cleared');
  if (!x.sharingCleared) why.push('undelivered roll grants remain');
  if (!x.currentKey) why.push('current key not confirmed after Retry');
  return why.length ? { ok: false, reason: why.join('; '), branch } : { ok: true, reason: `${branch}: head = held policy event, generation +1, one commit`, branch };
}
