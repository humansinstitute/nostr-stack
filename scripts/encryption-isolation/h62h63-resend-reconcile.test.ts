// Harness 62 (F.2 manual Resend of an accepted write whose response was lost) and 63 (F.3 pending-change Retry after a crash). Pure oracles with
// real-shaped signed events (nostr-tools), headless fixtures for the exact-row Resend and the read-only failed-row command check, and static
// wiring checks on run.ts. Playwright-driving refusals use plain await + catch (bun .rejects stalls Playwright).
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { chromium } from 'playwright';
import { judgeLostWriteFinal, judgePolicyRetry, judgeResendReplay, parseEncryptionState, parseHeldPolicy, parseLostMessageWrite, readFailedRowCommand, sha256Hex, type PolicyRetryInput } from './workflow/lost-write';
import { expectExactRowFailed, resendExactRow } from './workflow/ui';

const sk = generateSecretKey(); const AHEX = getPublicKey(sk);
const other = generateSecretKey();
const WS = randomUUID(), REC = randomUUID(), REV = randomUUID(), OP = randomUUID(), CH = randomUUID(), TH = randomUUID();
const header = (o: Partial<Record<number, string>> = {}) => {
  const h = ['nstack-content', '1', 'suite', WS, 'flightdeck', 'message', REC, REV, 'content', '1', randomUUID(), '1', CH, TH, 'c2FsdA', 'bm9uY2U', '', '', '', 'root'];
  for (const [k, v] of Object.entries(o)) h[Number(k)] = v!;
  return h;
};
const manifest = (o: { h?: string[]; author?: string; op?: string; opUuid?: string; len?: number } = {}) => {
  const arr: unknown[] = ['nstack-write', '1', o.h ?? header(), 'ab'.repeat(32), o.author ?? AHEX, '', '', o.op ?? 'create', o.opUuid ?? OP, [], []];
  return JSON.stringify(o.len ? arr.slice(0, o.len) : arr);
};
const mEvent = (o: { key?: Uint8Array; kind?: number; tag?: string; content?: string } = {}) =>
  finalizeEvent({ kind: o.kind ?? 9338, created_at: 1_800_000_000, tags: [['protocol', o.tag ?? 'nstack-write-v1']], content: o.content ?? manifest() }, o.key ?? sk);
const body = (m: unknown = mEvent()) => Buffer.from(JSON.stringify({ create_thread: true, expected_policy_generation: 1, e1: { m_event: m, container_b64url: 'CIPHERTEXT' } }));
// One fixed signed request (header() draws a fresh key_id, so every body() call is a different M).
const LOST_BYTES = body();
const lostOk = () => parseLostMessageWrite(LOST_BYTES, { workspaceId: WS, authorHex: AHEX });
const err = (fn: () => unknown) => { try { fn(); return ''; } catch (e) { return (e as Error).message; } };

describe('H62 parseLostMessageWrite (signed request DTO; M verified)', () => {
  test('returns the exact record id, M id, operation and revision from the real manifest layout; hashes the exact bytes', () => {
    const b = body(); const m = JSON.parse(b.toString()).e1.m_event;
    expect(parseLostMessageWrite(b, { workspaceId: WS, authorHex: AHEX })).toEqual({ recordId: REC, mEventId: m.id, operationUuid: OP, revisionWriteUuid: REV, bodySha: sha256Hex(b)!, channelId: CH, threadMode: 'root', threadUuid: TH });
  });
  test('refuses: no m_event, other kind/tag, bad signature, other signer/author, other workspace, other family, update, short manifest, bad uuid', () => {
    const tampered = { ...mEvent(), content: manifest({ h: header({ 6: randomUUID() }) }) };
    const cases: [Buffer | null, RegExp][] = [
      [null, /no e1.m_event/], [Buffer.from('not json'), /no e1.m_event/],
      [body(mEvent({ kind: 9340 })), /not an nstack-write-v1/], [body(mEvent({ tag: 'nstack-policy-v1' })), /not an nstack-write-v1/],
      [body(tampered), /signature/], [body(mEvent({ key: other })), /expected author/],
      [body(mEvent({ content: manifest({ author: getPublicKey(other) }) })), /manifest author/],
      [body(mEvent({ content: manifest({ h: header({ 3: randomUUID() }) }) })), /workspace/],
      [body(mEvent({ content: manifest({ h: header({ 5: 'task' }) }) })), /family/],
      [body(mEvent({ content: manifest({ op: 'update' }) })), /create/],
      [body(mEvent({ content: manifest({ len: 10 }) })), /11/],
      [body(mEvent({ content: manifest({ h: header({ 6: 'not-a-uuid' }) }) })), /uuid/],
    ];
    for (const [b, re] of cases) expect(err(() => parseLostMessageWrite(b, { workspaceId: WS, authorHex: AHEX }))).toMatch(re);
  });
});

describe('H62 judgeResendReplay (one identical retry; 200 replayed original receipt)', () => {
  const lost = lostOk();
  const ok = () => ({ status: 200, json: { replayed: true, created: false, message: { id: REC }, e1_receipts: { content: { status: 'accepted', replayed: true, m_event_id: lost.mEventId, record_uuid: REC, operation_uuid: OP, revision_write_uuid: REV } } } });
  const exactBytes = Buffer.from(LOST_BYTES); // identical bytes as the lost POST
  test('accepts exactly one byte-identical retry answered 200 replayed:true with the original receipt', () => {
    expect(judgeResendReplay(lost, [exactBytes], ok())).toMatchObject({ ok: true });
  });
  test('refuses: zero/two retries, changed bytes, 201 new commit, replayed false, no response, any receipt field mismatch, 409', () => {
    expect(judgeResendReplay(lost, [], ok()).reason).toMatch(/exactly one retry POST, saw 0/);
    expect(judgeResendReplay(lost, [exactBytes, exactBytes], ok()).reason).toMatch(/saw 2/);
    expect(judgeResendReplay(lost, [body(mEvent())], ok()).reason).toMatch(/bodyIdentical/);
    const r = ok();
    expect(judgeResendReplay(lost, [exactBytes], { ...r, status: 201, json: { ...r.json, created: true, replayed: false } }).reason).toMatch(/status200,replayed,notCreated/);
    expect(judgeResendReplay(lost, [exactBytes], null).ok).toBe(false);
    expect(judgeResendReplay(lost, [exactBytes], { status: 409, json: { code: 'record_id_conflict' } }).ok).toBe(false);
    for (const [k, v] of [['status', 'pending'], ['replayed', false], ['m_event_id', 'x'], ['record_uuid', randomUUID()], ['operation_uuid', randomUUID()], ['revision_write_uuid', randomUUID()]] as const) {
      const bad = ok(); (bad.json.e1_receipts.content as any)[k] = v;
      expect(judgeResendReplay(lost, [exactBytes], bad).ok).toBe(false);
    }
    const otherMsg = ok(); otherMsg.json.message.id = randomUUID();
    expect(judgeResendReplay(lost, [exactBytes], otherMsg).reason).toMatch(/messageIdIsRecord/);
  });
});

describe('H62 judgeLostWriteFinal (after the window)', () => {
  const good = { revisionsSince: 1, verifiedRecordIds: [REC, REC], visibleVerifiedRows: 1, failedRows: 0, cacheFailed: false, messagePostsSince: 2 };
  test('one revision, one verified record (same id on two surfaces), no failed row, lost + one retry POST', () => expect(judgeLostWriteFinal(good, REC).ok).toBe(true));
  test('refuses duplicates, other record, a remaining failed row/cache, extra POSTs', () => {
    expect(judgeLostWriteFinal({ ...good, revisionsSince: 2 }, REC).reason).toMatch(/2 server revision/);
    expect(judgeLostWriteFinal({ ...good, verifiedRecordIds: [REC, randomUUID()] }, REC).reason).toMatch(/2 verified record/);
    expect(judgeLostWriteFinal({ ...good, verifiedRecordIds: [randomUUID()] }, REC).reason).toMatch(/not the lost record/);
    expect(judgeLostWriteFinal({ ...good, verifiedRecordIds: [] }, REC).ok).toBe(false);
    expect(judgeLostWriteFinal({ ...good, failedRows: 1 }, REC).reason).toMatch(/failed row/);
    expect(judgeLostWriteFinal({ ...good, cacheFailed: true }, REC).reason).toMatch(/failed row/);
    expect(judgeLostWriteFinal({ ...good, messagePostsSince: 3 }, REC).reason).toMatch(/3 message POST/);
    for (const n of [0, 2]) expect(judgeLostWriteFinal({ ...good, visibleVerifiedRows: n }, REC).reason).toMatch(new RegExp(`${n} visible verified row`));
  });
});

describe('H63 policy retry oracle (identical replay OR zero-POST reconciled commit; positive head required)', () => {
  // P content as the vendor builds it: 16 strings, [2] workspace_uuid, [3] generation.
  const pContent = (o: { ws?: string; gen?: string; len?: number } = {}) => JSON.stringify(['nstack-policy', '1', o.ws ?? WS, o.gen ?? '4', 'd'.repeat(64), 'encrypted', '2', randomUUID(), 'e'.repeat(64), 'f'.repeat(64), '1', 'none', 'none', AHEX, randomUUID(), 'a'.repeat(64)].slice(0, o.len ?? 16));
  const policy = (o: { key?: Uint8Array; kind?: number; tag?: string; content?: string } = {}) => finalizeEvent({ kind: o.kind ?? 9340, created_at: 1_800_000_000, tags: [['protocol', o.tag ?? 'nstack-policy-v1']], content: o.content ?? pContent() }, o.key ?? sk);
  const heldBytes = (ev: unknown = policy(), g: unknown = 3) => Buffer.from(JSON.stringify({ expected_policy_generation: g, policy_event: ev, epoch_event: { id: 'e' } }));
  const heldEvent = policy(); const hb = heldBytes(heldEvent); const held = parseHeldPolicy(hb, { authorHex: AHEX, workspaceId: WS });
  const stateAfter = () => ({ policyEventId: held.policyEventId, policyGeneration: 4, policies: [{ id: 'b'.repeat(64), generation: 3 }, { id: held.policyEventId, generation: 4 }] });
  const base = (): PolicyRetryInput => ({ held, before: 3, postsBeforeRetry: 0, retryPosts: [], stateAfter: stateAfter(), serverCommits: 1, pendingCleared: true, sharingCleared: true, currentKey: true });
  test('parseHeldPolicy: signed policy event id + base generation; refuses other kind/tag, signer, bad signature, missing generation', () => {
    const ex = { authorHex: AHEX, workspaceId: WS };
    expect(held).toEqual({ policyEventId: heldEvent.id, expectedGeneration: 3, policyGeneration: 4, bodySha: sha256Hex(hb)! });
    expect(err(() => parseHeldPolicy(heldBytes(policy({ kind: 9338 })), ex))).toMatch(/nstack-policy-v1/);
    expect(err(() => parseHeldPolicy(heldBytes(policy({ tag: 'nstack-write-v1' })), ex))).toMatch(/nstack-policy-v1/);
    expect(err(() => parseHeldPolicy(heldBytes(policy({ key: other })), ex))).toMatch(/expected author/);
    expect(err(() => parseHeldPolicy(heldBytes({ ...policy(), content: pContent({ gen: '5' }) }), ex))).toMatch(/signature/);
    expect(err(() => parseHeldPolicy(heldBytes(policy(), null), ex))).toMatch(/expected_policy_generation/);
    expect(err(() => parseHeldPolicy(null, ex))).toMatch(/no signed policy_event/);
    expect(err(() => parseHeldPolicy(heldBytes(policy({ content: pContent({ ws: randomUUID() }) })), ex))).toMatch(/run workspace/);
    expect(err(() => parseHeldPolicy(heldBytes(policy({ content: pContent({ len: 15 }) })), ex))).toMatch(/run workspace/);
    expect(err(() => parseHeldPolicy(heldBytes(policy({ content: pContent({ gen: '5' }) })), ex))).toMatch(/\+ 1/);
  });
  test('parseEncryptionState reads the top-level DTO fields only', () => {
    expect(parseEncryptionState(JSON.stringify({ policy_event_id: 'p', policy_generation: 4, encryption: { policy_generation: 9 }, policies: [heldEvent, { id: 'q', content: 'bad' }] })))
      .toEqual({ policyEventId: 'p', policyGeneration: 4, policies: [{ id: heldEvent.id, generation: 4 }, { id: 'q', generation: NaN }] });
    expect(Number.isNaN(parseEncryptionState('{"policy_generation":"4"}').policyGeneration)).toBe(true);
    expect(parseEncryptionState('nope')).toEqual({ policyEventId: null, policyGeneration: NaN, policies: [] });
  });
  test('accepts the zero-POST reconciled commit and the identical 2xx replay, each only with the positive head', () => {
    expect(judgePolicyRetry(base())).toMatchObject({ ok: true, branch: 'reconciled-commit' });
    expect(judgePolicyRetry({ ...base(), retryPosts: [{ sha: held.bodySha, status: 200, acceptedIsHeld: true }] })).toMatchObject({ ok: true, branch: 'identical-replay' });
    expect(judgePolicyRetry({ ...base(), retryPosts: [{ sha: held.bodySha, status: 201, acceptedIsHeld: true }] }).ok).toBe(true);
  });
  test('refuses generation-only or generic disappearance, other head, +2, 0/2 commits, extra/changed/failed POSTs, pending kept, key not held', () => {
    const cases: [Partial<PolicyRetryInput>, RegExp][] = [
      [{ stateAfter: { ...stateAfter(), policyEventId: 'f'.repeat(64) } }, /head policy_event_id/],
      [{ stateAfter: { ...stateAfter(), policyEventId: null } }, /head policy_event_id/],
      [{ stateAfter: { ...stateAfter(), policyGeneration: 5 } }, /exactly \+1/],
      [{ stateAfter: { ...stateAfter(), policyGeneration: NaN } }, /exactly \+1/],
      [{ stateAfter: { ...stateAfter(), policies: [{ id: 'b'.repeat(64), generation: 3 }] } }, /0 time\(s\) in policies/],
      [{ stateAfter: { ...stateAfter(), policies: [...stateAfter().policies, { id: held.policyEventId, generation: 4 }] } }, /2 time\(s\) in policies/],
      [{ stateAfter: { ...stateAfter(), policies: [...stateAfter().policies, { id: 'c'.repeat(64), generation: 4 }] } }, /2 policies at generation 4/],
      [{ serverCommits: 0 }, /0 server commit/], [{ serverCommits: 2 }, /2 server commit/],
      [{ retryPosts: [{ sha: held.bodySha, status: 200, acceptedIsHeld: true }, { sha: held.bodySha, status: 200, acceptedIsHeld: true }] }, /2 policy POSTs/],
      [{ retryPosts: [{ sha: 'x', status: 200, acceptedIsHeld: true }] }, /identical frozen bytes/],
      [{ retryPosts: [{ sha: held.bodySha, status: 200, acceptedIsHeld: false }] }, /accepted_policy_event_id/],
      [{ retryPosts: [{ sha: held.bodySha, status: 409, acceptedIsHeld: true }] }, /not 2xx/], [{ retryPosts: [{ sha: held.bodySha, status: null, acceptedIsHeld: false }] }, /not 2xx/],
      [{ postsBeforeRetry: 1 }, /before Retry/], [{ pendingCleared: false }, /pending/], [{ sharingCleared: false }, /roll grants/], [{ currentKey: false }, /current key/],
      [{ before: 2 }, /pre-rotation generation/],
    ];
    for (const [o, re] of cases) expect(judgePolicyRetry({ ...base(), ...o }).reason).toMatch(re);
  });
});

describe('H62 headless fixtures (exact row, one Resend, read-only failed-row command)', () => {
  const withPage = async (html: string, fn: (page: any) => Promise<void>) => {
    const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
    try { const page = await (await browser.newContext()).newPage(); await page.route('http://h62.localhost/', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: html })); await page.goto('http://h62.localhost/'); await fn(page); }
    finally { await browser.close(); }
  };
  // Mirrors index.html: row element with data-record-id, status dot, actions toggle, popover holding "Get it done" (also data-record-id) and Resend.
  const row = (tag: string, id: string, dot: string, offerResend = true) => `<${tag} class="${tag === 'article' ? 'chat-post' : 'thread-message'}" data-record-id="${id}">
    <span class="${dot}"></span><div class="chat-msg-actions-menu"><button type="button" class="chat-msg-actions-toggle" onclick="this.nextElementSibling.style.display='block'">⋮</button>
    <div class="chat-msg-actions-popover" style="display:none"><button type="button" data-record-id="${id}">Get it done</button>
    <button type="button" style="${offerResend ? '' : 'display:none'}" onclick="window.resends=(window.resends||0)+1">Resend</button></div></div><p>text</p></${tag}>`;
  const profile = (page: any) => ({ page }) as any;
  const refusal = (p: Promise<unknown>) => p.then(() => '', (e: Error) => e.message);

  test('exact failed row: one visible row, failed dot, ONE Resend click (main feed or thread parent)', async () => {
    for (const tag of ['article', 'div']) {
      await withPage(row(tag, REC, tag === 'article' ? 'chat-status-dot-failed' : 'thread-status-dot-failed') + row('article', randomUUID(), 'chat-status-dot-failed'), async (page) => {
        await expectExactRowFailed(profile(page), REC, 5_000);
        await resendExactRow(profile(page), REC);
        expect(await page.evaluate(() => (window as any).resends)).toBe(1);
      });
    }
  }, 60_000);

  test('refuses: row not failed, row absent, two visible rows of the record, Resend not offered', async () => {
    await withPage(row('article', REC, 'chat-status-dot-synced'), async (page) => { expect(await refusal(expectExactRowFailed(profile(page), REC, 1_500))).toMatch(/healed-without-resend/); });
    // A Resend on ANOTHER record's row is never used (no global Resend): the exact row is absent, nothing is clicked.
    await withPage(row('article', randomUUID(), 'chat-status-dot-failed'), async (page) => {
      expect(await refusal(resendExactRow(profile(page), REC))).toMatch(/found 0/);
      expect(await page.evaluate(() => (window as any).resends ?? 0)).toBe(0);
    });
    await withPage('<p>none</p>', async (page) => { expect(await refusal(expectExactRowFailed(profile(page), REC, 1_500))).toMatch(/0 visible row/); });
    await withPage(row('article', REC, 'chat-status-dot-failed') + row('div', REC, 'thread-status-dot-failed'), async (page) => {
      expect(await refusal(expectExactRowFailed(profile(page), REC, 1_500))).toMatch(/exactly one visible row/);
      expect(await refusal(resendExactRow(profile(page), REC))).toMatch(/exactly one visible row/);
    });
    await withPage(row('article', REC, 'chat-status-dot-failed', false), async (page) => {
      expect(await refusal(resendExactRow(profile(page), REC))).toMatch(/not offered/);
      expect(await page.evaluate(() => (window as any).resends ?? 0)).toBe(0);
    });
  }, 90_000);

  test('readFailedRowCommand: booleans from the real store/keyPath; E1 command carrying the lost M; negatives', async () => {
    const lost = lostOk(); const json = LOST_BYTES.toString();
    const seed = (rowValue: unknown) => `<script>
      const r = indexedDB.open(${JSON.stringify(`wingman-fd-ws-pg:npubX::id:${WS}`)}, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('chat_messages', { keyPath: 'record_id' });
      r.onsuccess = () => { const db = r.result; const tx = db.transaction('chat_messages', 'readwrite'); tx.objectStore('chat_messages').put(${JSON.stringify(rowValue)});
        tx.oncomplete = () => { db.close(); window.seeded = true; }; };</script>`;
    const input = { workspaceId: WS, recordId: REC, mEventId: lost.mEventId };
    const cases: [unknown, Record<string, boolean>][] = [
      [{ record_id: REC, sync_status: 'failed', body: 'SECRET', pg_thread_create_draft: '{"body":"SECRET"}', pg_create_command: { version: 1, json, e1: { record_uuid: REC } } }, { found: true, syncFailed: true, hasE1Command: true, commandMEvent: true, threadCreateDraft: true, noThreadId: true }],
      [{ record_id: REC, sync_status: 'failed', pg_create_command: { version: 1, json } }, { found: true, syncFailed: true, hasE1Command: false, commandMEvent: true, threadCreateDraft: false, noThreadId: true }],
      [{ record_id: REC, sync_status: 'failed', pg_thread_create_draft: true, pg_thread_id: TH, pg_create_command: null }, { found: true, syncFailed: true, hasE1Command: false, commandMEvent: false, threadCreateDraft: false, noThreadId: false }],
      [{ record_id: REC, sync_status: 'synced', pg_thread_create_draft: '', pg_create_command: { version: 1, json: '{"e1":{"m_event":{"id":"other"}}}', e1: {} } }, { found: true, syncFailed: false, hasE1Command: true, commandMEvent: false, threadCreateDraft: false, noThreadId: true }],
      [{ record_id: randomUUID(), sync_status: 'failed' }, { found: false, syncFailed: false, hasE1Command: false, commandMEvent: false, threadCreateDraft: false, noThreadId: false }],
    ];
    for (const [value, want] of cases) {
      await withPage(seed(value), async (page) => {
        await page.waitForFunction(() => (window as any).seeded === true);
        const got = await readFailedRowCommand(page, input);
        expect(got).toEqual(want as any);
        expect(JSON.stringify(got)).not.toContain('SECRET');
      });
    }
  }, 90_000);
});

describe('H62/H63 run.ts wiring (static order; no receipt wait, no regex generation, no force)', () => {
  const src = readFileSync(join(import.meta.dir, 'workflow/run.ts'), 'utf8');
  const slice = (from: string, to: string) => { const a = src.indexOf(from); const b = src.indexOf(to, a + 1); expect(a).toBeGreaterThan(0); expect(b).toBeGreaterThan(a); return src.slice(a, b); };
  const f2 = slice("await session.step('F.2'", "await session.step('F.3'");
  const f3 = slice("await session.step('F.3'", '  } finally {');
  const order = (s: string, ...needles: string[]) => { let at = -1; for (const n of needles) { const i = s.indexOf(n, at + 1); expect(i, n).toBeGreaterThan(at); at = i; } };
  test('F.2 (H65): proved 2xx -> DTO record id -> root thread -> exact retained composer -> frozen E1 command -> ONE Send again -> exact record verified -> window -> judges', () => {
    order(f2, 'loseFirstAcceptedResponse(', 'if (first.status < 200 || first.status >= 300)', 'parseLostMessageWrite(first.body', "if (write.threadMode !== 'root')", 'expectRetainedThreadComposer(A,',
      'readFailedRowCommand(', 'healed-without-resend', 'frozen.threadCreateDraft', 'sendAgainRetainedComposer(A)', 'expectRecordRendered(A, write.recordId', 'readOpenedThread(A', 'waitForTimeout(DUPLICATE_WINDOW_MS)', 'judgeResendReplay(', 'judgeLostWriteFinal(', 'if (!replay.ok)', 'if (!final.ok)');
    expect(f2.match(/sendAgainRetainedComposer\(/g)).toHaveLength(1);
    // H65: the post-check must wait for ALL opened-thread booleans and fail with its named error (not merely read them).
    expect(f2).toContain('Object.values(opened = await readOpenedThread(A, openedInput)).every(Boolean)');
    expect(f2).toContain('channelId: write.channelId };');
    order(f2, 'waitForTimeout(DUPLICATE_WINDOW_MS)', 'const openedAfter = await readOpenedThread(A, openedInput)', 'if (!Object.values(openedAfter).every(Boolean))', 'judgeResendReplay(');
    expect(f2).toContain("after Send again the opened thread is not the lost write's");
    expect(f2).not.toMatch(/resendExactRow|expectExactRowFailed|encryption\\\/receipts|receipt reconciliation|force: true|Alpine|\.store\(|sendMessage\(A, canaries\.lostAckMessage\)[\s\S]*sendMessage\(A/);
  });
  test('Resend is only ever located inside the exact record row (never a global Resend)', () => {
    const ui = readFileSync(join(import.meta.dir, 'workflow/ui.ts'), 'utf8');
    const fn = ui.slice(ui.indexOf('export async function resendExactRow'), ui.indexOf('\n}\n', ui.indexOf('export async function resendExactRow')));
    expect(fn).toContain('row.locator(UI.messageResend.selector)');
    for (const s of [ui, src]) expect(s).not.toMatch(/\$\([^)]*'messageResend'\)|page\.locator\(UI\.messageResend/);
  });
  test('F.3: held crash -> reopen -> parseHeldPolicy -> returnToPendingChange (no Key-held precondition) -> ONE Retry -> judgePolicyRetry with server commit count', () => {
    order(f3, 'parseEncryptionState(A.stateBodies.at(-1)!.body).policyGeneration', "await $(A, 'rotateConfirm').click()", 'await deliveredOnce', 'A.context.close()',
      "open('A-reopened'", 'parseHeldPolicy(heldBody', 'returnToPendingChange(A, workspaceId)', "await $(A, 'retry').click()", "$(A, 'pendingChange').waitFor({ state: 'hidden'",
      "$(A, 'retrySharing')", 'syncAndAwaitState(A)', 'notice === CURRENT_KEY_NOTICE', 'expectStatus(A, STATUS_TEXT.unlocked)', 'parseEncryptionState(', 'flightdeck_pg_e1_governance_events', 'judgePolicyRetry(', 'if (!verdict.ok)');
    expect(f3).toContain('accepted_policy_event_id === held.policyEventId');
    expect(f3.match(/\$\(A, 'retry'\)\.click\(\)/g)).toHaveLength(1);
    expect(f3).not.toMatch(/generationOf|policy_generation"\\s|login\(A\);\s*await openPanel\(A\);\s*await visible\(A, 'pendingChange'|force: true/);
    const reopen = f3.slice(f3.indexOf("open('A-reopened'"), f3.indexOf("await $(A, 'retry').click()"));
    expect(reopen).not.toMatch(/returnAfterReload|expectStatus/); // the current key is not required before the Retry
  });
});
