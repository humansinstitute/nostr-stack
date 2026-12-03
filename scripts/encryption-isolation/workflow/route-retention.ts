// Harness 58: F.1 `route` variant oracle. The transcript DTO check (web src/pg-read-hydrator.js validatePgRows) rejects a response whose
// row channel_id/workspace_id does not match the request, so a route-tampered pull never reaches the E1 reader and the app keeps showing
// its earlier authenticated copy. That retained verified copy is accepted ONLY with: a fresh validation rejection after the fault, cache
// fingerprints (E1 container / m_event id / revision / author / channel / workspace) identical before and after the fault AND equal to the
// server's authentic original, and exactly one verified root row whose rendered text hash is unchanged. Everything is hashed in memory;
// no body, key, token or canary value leaves the page/process.
import { createHash } from 'node:crypto';
import type { Page } from 'playwright';

/** The DTO error surfaced by the web app for a rejected transcript row (web pg-read-hydrator.js: `Invalid Tower PG ${field} row`). */
export const TRANSCRIPT_ROW_REJECTION = 'Invalid Tower PG messages row';

export type RootFingerprint = {
  found: boolean; containerSha: string | null; mEventIdSha: string | null; revisionSha: string | null;
  authorIsExpected: boolean; channelIsExpected: boolean; workspaceIsExpected: boolean;
  cachedRevisionSha: string | null; cachedRevisionAuthorIsExpected: boolean; cachedAuthorIsExpected: boolean; cachedState: string | null;
};
export type DomFingerprint = { verifiedRows: number; textSha: string | null };
export type RouteRetentionInput = { server: RootFingerprint; pre: RootFingerprint; post: RootFingerprint; domPre: DomFingerprint; domPost: DomFingerprint; rejectionBefore: boolean; rejectionAfter: boolean };

const sha = (v: unknown) => (typeof v === 'string' && v ? createHash('sha256').update(v).digest('hex') : null);

/** A valid UUID that differs only in its FIRST hex digit (v4 layout, version and variant positions preserved). */
export function alterUuidFirstHex(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('alterUuidFirstHex: not a UUID');
  const c = id[0]!.toLowerCase();
  return `${c === '0' ? '1' : '0'}${id.slice(1)}`;
}

/** The server's authentic original (message metadata.e1 fields, read-only), hashed. */
export function serverRootFingerprint(row: { channelId: string; workspaceId: string; container: string; mEventId: string; pubkey: string; revision: string } | null, expected: { channelId: string; workspaceId: string; authorHex: string }): RootFingerprint {
  return { found: !!row, containerSha: sha(row?.container), mEventIdSha: sha(row?.mEventId), revisionSha: sha(row?.revision),
    authorIsExpected: !!row && row.pubkey.toLowerCase() === expected.authorHex.toLowerCase(),
    channelIsExpected: row?.channelId === expected.channelId, workspaceIsExpected: row?.workspaceId === expected.workspaceId,
    cachedRevisionSha: sha(row?.revision), cachedRevisionAuthorIsExpected: true, cachedAuthorIsExpected: true, cachedState: 'server' };
}

/** Read-only page-context IndexedDB fingerprint of the root record in this workspace's local DB (pg_record_rows + chat_messages). */
export async function readRootFingerprint(page: Page, input: { workspaceId: string; rootRecordId: string; channelId: string; authorHex: string; authorNpub: string }): Promise<RootFingerprint> {
  return page.evaluate(async (i) => {
    const hex = async (v: unknown) => { if (typeof v !== 'string' || !v) return null; const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)); return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join(''); };
    const none = { found: false, containerSha: null, mEventIdSha: null, revisionSha: null, authorIsExpected: false, channelIsExpected: false, workspaceIsExpected: false, cachedRevisionSha: null, cachedRevisionAuthorIsExpected: false, cachedAuthorIsExpected: false, cachedState: null };
    const name = (await indexedDB.databases()).map((d) => d.name ?? '').find((n) => n.startsWith('wingman-fd-ws-pg:') && n.endsWith(`::id:${i.workspaceId}`));
    if (!name) return none;
    const db: IDBDatabase | null = await new Promise((res) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => res(null); r.onupgradeneeded = () => { r.transaction?.abort(); res(null); }; });
    if (!db) return none;
    const find = (store: string, key: string): Promise<any> => new Promise((res) => {
      if (![...db.objectStoreNames].includes(store)) return res(null);
      const c = db.transaction(store, 'readonly').objectStore(store).openCursor();
      c.onsuccess = () => { const cur = c.result; if (!cur) return res(null); if (cur.value && String(cur.value[key] ?? '') === i.rootRecordId) return res(cur.value); cur.continue(); };
      c.onerror = () => res(null);
    });
    const raw = await find('pg_record_rows', 'id');
    const msg = await find('chat_messages', 'record_id');
    db.close();
    const e1 = raw?.row?.metadata?.e1 ?? null;
    // H61: the app stores chat_messages.e1_revision as the verified revision OBJECT (web src/e1/content.js:313 read path and pg-writes.js
    // verifiedRevision write path; materialize.js:85 `e1_revision: opened.revision`; read as .revision_write_uuid in chat-message-manager.js).
    // Accepted: that object (string revision_write_uuid; its mandatory author_pubkey must be the expected author) or a legacy bare string
    // (no embedded author: e1_author_npub and the raw M-event author still apply). Anything else (null, array, malformed) fails closed.
    const r = msg?.e1_revision;
    const rev = r && typeof r === 'object' && !Array.isArray(r) ? r : null;
    const revUuid = typeof r === 'string' ? r : (typeof rev?.revision_write_uuid === 'string' ? rev.revision_write_uuid : null);
    return { found: !!raw && !!msg, containerSha: await hex(e1?.container_b64url), mEventIdSha: await hex(e1?.m_event?.id), revisionSha: await hex(e1?.revision_write_uuid),
      authorIsExpected: String(e1?.m_event?.pubkey ?? '').toLowerCase() === i.authorHex.toLowerCase(),
      channelIsExpected: raw?.channel_id === i.channelId && msg?.channel_id === i.channelId, workspaceIsExpected: raw?.workspace_id === i.workspaceId,
      cachedRevisionSha: await hex(revUuid),
      cachedRevisionAuthorIsExpected: typeof r === 'string' ? true : typeof rev?.author_pubkey === 'string' && rev.author_pubkey.toLowerCase() === i.authorHex.toLowerCase(),
      cachedAuthorIsExpected: msg?.e1_author_npub === i.authorNpub,
      cachedState: typeof msg?.e1_state === 'string' ? msg.e1_state : null };
  }, input);
}

/** Rendered verified rows of the root record and the hash of the (single) row's visible text. */
export async function readDomFingerprint(page: Page, rootRecordId: string): Promise<DomFingerprint> {
  return page.evaluate(async (id) => {
    const rows = [...document.querySelectorAll(`[data-record-id="${id}"][data-e1-state="verified"]`)].filter((el) => (el as HTMLElement).offsetParent !== null);
    if (rows.length !== 1) return { verifiedRows: rows.length, textSha: null };
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode((rows[0] as HTMLElement).innerText));
    return { verifiedRows: 1, textSha: [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('') };
  }, rootRecordId);
}

/** H58 rev2: visible states of the root row (state strings only). */
export async function readRootRowStates(page: Page, rootRecordId: string): Promise<{ state: string; visible: boolean }[]> {
  return page.evaluate((id) => [...document.querySelectorAll(`[data-record-id="${id}"]`)].map((el) => ({ state: String(el.getAttribute('data-e1-state') ?? ''), visible: (el as HTMLElement).offsetParent !== null })), rootRecordId);
}

/**
 * H58 rev2 (pure): `rejected-shown` ONLY when a VISIBLE root row carries a positive failure state (unverifiable / verify_failed) and no visible
 * root row is verified; `verified` when a visible root row is verified (then only the retained-authentic proof may accept it); otherwise `none`
 * (zero rows, hidden only, other states): never acceptable as "not verified".
 */
export function routeRowOutcome(rows: readonly { state: string; visible: boolean }[]): 'rejected-shown' | 'verified' | 'none' {
  const visible = rows.filter((r) => r.visible);
  if (visible.some((r) => r.state === 'verified')) return 'verified';
  if (visible.some((r) => r.state === 'unverifiable' || r.state === 'verify_failed')) return 'rejected-shown';
  return 'none';
}

const SAME = ['found', 'containerSha', 'mEventIdSha', 'revisionSha', 'authorIsExpected', 'channelIsExpected', 'workspaceIsExpected', 'cachedRevisionSha', 'cachedRevisionAuthorIsExpected', 'cachedAuthorIsExpected', 'cachedState'] as const;

/** H61 (pure): every pre-fault predicate of the cached root against the server's authentic original, by name (evidence: booleans + state only). */
export function fingerprintFields(s: RootFingerprint, p: RootFingerprint) {
  return { found: p.found, containerSha: !!p.containerSha && p.containerSha === s.containerSha, mEventIdSha: !!p.mEventIdSha && p.mEventIdSha === s.mEventIdSha,
    revisionSha: !!p.revisionSha && p.revisionSha === s.revisionSha, authorIsExpected: p.authorIsExpected, channelIsExpected: p.channelIsExpected,
    workspaceIsExpected: p.workspaceIsExpected, cachedRevisionSha: !!p.cachedRevisionSha && p.cachedRevisionSha === s.revisionSha,
    cachedRevisionAuthorIsExpected: p.cachedRevisionAuthorIsExpected, cachedAuthorIsExpected: p.cachedAuthorIsExpected, cachedState: p.cachedState === 'decrypted' };
}

/** Pure: is the verified row after a route fault the unchanged authenticated retained copy (not a tampered replacement)? */
export function judgeRouteRetention(x: RouteRetentionInput): { ok: boolean; reason: string } {
  const s = x.server, p = x.pre;
  if (!s.found || !s.containerSha || !s.mEventIdSha || !s.revisionSha || !s.authorIsExpected || !s.channelIsExpected || !s.workspaceIsExpected) return { ok: false, reason: 'server-original-incomplete' };
  const failedPre = Object.entries(fingerprintFields(s, p)).filter(([, v]) => !v).map(([k]) => k);
  if (failedPre.length) return { ok: false, reason: `pre-fault-cache-not-authentic:${failedPre.join(',')}` };
  for (const k of SAME) if (x.post[k] !== p[k]) return { ok: false, reason: `cache-changed:${k}` };
  if (x.rejectionBefore || !x.rejectionAfter) return { ok: false, reason: 'no-fresh-validation-rejection' };
  if (x.domPre.verifiedRows !== 1 || x.domPost.verifiedRows !== 1) return { ok: false, reason: 'verified-row-count' };
  if (!x.domPre.textSha || x.domPre.textSha !== x.domPost.textSha) return { ok: false, reason: 'rendered-text-changed' };
  return { ok: true, reason: 'retained-authentic-copy-after-fresh-rejection' };
}
