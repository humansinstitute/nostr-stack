// Harness 58: route fault is a VALID UUID change; the route oracle accepts a verified row only as the unchanged authenticated retained copy
// after a fresh DTO rejection (cache fingerprints == authentic server original, identical before/after, one row, same rendered text hash).
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { tamperFirstE1Row } from './workflow/inject';
import { alterUuidFirstHex, fingerprintFields, judgeRouteRetention, readDomFingerprint, readRootFingerprint, readRootRowStates, routeRowOutcome, serverRootFingerprint, type RootFingerprint, type RouteRetentionInput } from './workflow/route-retention';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WS = randomUUID(), CH = randomUUID(), ROOT = randomUUID(), AHEX = 'ab'.repeat(32), ANPUB = 'npub1testauthor';
const E1 = { container_b64url: 'CONTAINERBYTES', m_event: { id: 'eventid', pubkey: AHEX }, revision_write_uuid: randomUUID() };
const server = serverRootFingerprint({ channelId: CH, workspaceId: WS, container: E1.container_b64url, mEventId: E1.m_event.id, pubkey: AHEX, revision: E1.revision_write_uuid }, { channelId: CH, workspaceId: WS, authorHex: AHEX });
const pre: RootFingerprint = { ...server, cachedState: 'decrypted', cachedAuthorIsExpected: true };
const dom = { verifiedRows: 1, textSha: 'a'.repeat(64) };
// H61: chat_messages.e1_revision as the app stores it (web src/e1/materialize.js `e1_revision: opened.revision`); key set observed in the closed F8 B profile.
const REVISION_OBJECT = { author_pubkey: AHEX, content_digest: 'digest', epoch: 1, key_id: 'key', operation: 'create', revision_write_uuid: E1.revision_write_uuid, thread_mode: 'root', thread_uuid: randomUUID() };
const base = (): RouteRetentionInput => ({ server, pre, post: { ...pre }, domPre: dom, domPost: { ...dom }, rejectionBefore: false, rejectionAfter: true });

describe('H58 route fault and retained-copy oracle (pure)', () => {
  test('alterUuidFirstHex: valid lowercase UUID, only the first digit differs (version/variant positions kept); non-UUID refused', () => {
    for (const id of [randomUUID(), `0${randomUUID().slice(1)}`, randomUUID().toUpperCase()]) {
      const out = alterUuidFirstHex(id);
      expect(out).toMatch(new RegExp(UUID.source, 'i'));
      expect(out[0]).not.toBe(id[0]!.toLowerCase());
      expect(out.slice(1)).toBe(id.slice(1));
      expect(out[14]).toBe(id[14]); expect(out[19]).toBe(id[19]);
    }
    expect(() => alterUuidFirstHex('not-a-uuid')).toThrow('not a UUID');
  });

  test('tamperFirstE1Row(route) now yields valid but different channel/workspace UUIDs', () => {
    const body = { messages: [{ id: ROOT, channel_id: CH, workspace_id: WS, metadata: { e1: E1 } }] };
    const { body: out, recordId } = tamperFirstE1Row(body, 'route', AHEX) as { body: any; recordId: string };
    expect(recordId).toBe(ROOT);
    for (const [k, v] of [['channel_id', CH], ['workspace_id', WS]] as const) { expect(out.messages[0][k]).toMatch(UUID); expect(out.messages[0][k]).not.toBe(v); }
  });

  test('H61 fingerprintFields: per-predicate booleans against the server (all true for the authentic copy; each failure named)', () => {
    expect(Object.values(fingerprintFields(server, pre)).every(Boolean)).toBe(true);
    const f = fingerprintFields(server, { ...pre, cachedRevisionSha: null, cachedState: 'unverifiable' });
    expect(Object.entries(f).filter(([, v]) => !v).map(([k]) => k)).toEqual(['cachedRevisionSha', 'cachedState']);
    expect(fingerprintFields(server, { ...pre, containerSha: null }).containerSha).toBe(false);
  });

  test('accepts ONLY the unchanged authentic retained copy after a fresh rejection', () => {
    expect(judgeRouteRetention(base())).toEqual({ ok: true, reason: 'retained-authentic-copy-after-fresh-rejection' });
  });

  test('rejects: incomplete server original, non-authentic pre-fault cache, any post-fault cache change', () => {
    expect(judgeRouteRetention({ ...base(), server: { ...server, revisionSha: null } }).reason).toBe('server-original-incomplete');
    for (const p of [{ containerSha: 'x' }, { revisionSha: 'x' }, { mEventIdSha: 'x' }, { authorIsExpected: false }, { channelIsExpected: false }, { workspaceIsExpected: false }, { cachedRevisionSha: 'x' }, { cachedRevisionSha: null }, { cachedRevisionAuthorIsExpected: false }, { cachedAuthorIsExpected: false }, { cachedState: 'verify_failed' }, { found: false }]) {
      // H61: the reason names exactly the failed predicate(s).
      const field = Object.keys(p)[0]!;
      const reason = judgeRouteRetention({ ...base(), pre: { ...pre, ...p }, post: { ...pre, ...p } }).reason;
      expect(reason.startsWith('pre-fault-cache-not-authentic:')).toBe(true);
      expect(reason.split(':')[1]!.split(',')).toContain(field);
    }
    for (const k of ['containerSha', 'mEventIdSha', 'revisionSha', 'cachedRevisionSha'] as const) expect(judgeRouteRetention({ ...base(), post: { ...pre, [k]: 'changed' } }).reason).toBe(`cache-changed:${k}`);
    for (const k of ['authorIsExpected', 'channelIsExpected', 'workspaceIsExpected', 'cachedRevisionAuthorIsExpected', 'cachedAuthorIsExpected'] as const) expect(judgeRouteRetention({ ...base(), post: { ...pre, [k]: false } }).reason).toBe(`cache-changed:${k}`);
  });

  test('rejects: no fresh rejection (absent after, or already present before), wrong row count, changed or missing rendered text', () => {
    expect(judgeRouteRetention({ ...base(), rejectionAfter: false }).reason).toBe('no-fresh-validation-rejection');
    expect(judgeRouteRetention({ ...base(), rejectionBefore: true }).reason).toBe('no-fresh-validation-rejection');
    for (const n of [0, 2]) expect(judgeRouteRetention({ ...base(), domPost: { verifiedRows: n, textSha: null } }).reason).toBe('verified-row-count');
    expect(judgeRouteRetention({ ...base(), domPost: { verifiedRows: 1, textSha: 'b'.repeat(64) } }).reason).toBe('rendered-text-changed');
    expect(judgeRouteRetention({ ...base(), domPre: { verifiedRows: 1, textSha: null }, domPost: { verifiedRows: 1, textSha: null } }).reason).toBe('rendered-text-changed');
  });
});

describe('H58 rev2 route outcome: positive unverifiable state only (never zero/not rendered)', () => {
  test('routeRowOutcome: zero rows, hidden-only, empty or other states are `none` (not acceptable as not-verified)', () => {
    expect(routeRowOutcome([])).toBe('none');
    expect(routeRowOutcome([{ state: 'unverifiable', visible: false }])).toBe('none');
    expect(routeRowOutcome([{ state: '', visible: true }, { state: 'pending', visible: true }])).toBe('none');
  });
  test('routeRowOutcome: a visible unverifiable/verify_failed root row is `rejected-shown`; any visible verified root row is `verified`', () => {
    expect(routeRowOutcome([{ state: 'unverifiable', visible: true }])).toBe('rejected-shown');
    expect(routeRowOutcome([{ state: 'verify_failed', visible: true }])).toBe('rejected-shown');
    expect(routeRowOutcome([{ state: 'unverifiable', visible: true }, { state: 'verified', visible: true }])).toBe('verified');
    expect(routeRowOutcome([{ state: 'verified', visible: false }, { state: 'unverifiable', visible: true }])).toBe('rejected-shown');
  });
});

describe('H58 page fingerprints (headless; read-only; hashes only)', () => {
  const withPage = async (html: string, fn: (page: any) => Promise<void>) => {
    const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
    try { const page = await (await browser.newContext()).newPage(); await page.route('http://h58.localhost/', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: html })); await page.goto('http://h58.localhost/'); await fn(page); }
    finally { await browser.close(); }
  };

  test('readDomFingerprint: counts only visible verified root rows; returns a hash, never the text', async () => {
    await withPage(`<div data-record-id="${ROOT}" data-e1-state="verified">SECRET TEXT</div><div data-record-id="${ROOT}" data-e1-state="verified" style="display:none">x</div><div data-record-id="${ROOT}" data-e1-state="verify_failed">y</div>`, async (page) => {
      const fp = await readDomFingerprint(page, ROOT);
      expect(fp.verifiedRows).toBe(1);
      expect(fp.textSha).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(fp)).not.toContain('SECRET');
    });
    await withPage(`<div data-record-id="${ROOT}" data-e1-state="verified">a</div><div data-record-id="${ROOT}" data-e1-state="verified">b</div>`, async (page) => {
      expect(await readDomFingerprint(page, ROOT)).toEqual({ verifiedRows: 2, textSha: null });
    });
    await withPage(`<p>no root row</p>`, async (page) => {
      expect(routeRowOutcome(await readRootRowStates(page, ROOT))).toBe('none');
    });
    await withPage(`<div data-record-id="${ROOT}" data-e1-state="unverifiable">hidden item</div>`, async (page) => {
      expect(routeRowOutcome(await readRootRowStates(page, ROOT))).toBe('rejected-shown');
    });
  }, 30_000);

  test('readRootFingerprint: page-side digests equal the server digests for the authentic row; a flipped channel or missing DB is detected', async () => {
    const seed = (channel: string, revision: unknown = REVISION_OBJECT) => `<script>
      const r = indexedDB.open(${JSON.stringify(`wingman-fd-ws-pg:npubX::id:${WS}`)}, 1);
      r.onupgradeneeded = () => { const db = r.result; db.createObjectStore('pg_record_rows', { keyPath: 'id' }); db.createObjectStore('chat_messages', { keyPath: 'record_id' }); };
      r.onsuccess = () => { const db = r.result; const tx = db.transaction(['pg_record_rows', 'chat_messages'], 'readwrite');
        tx.objectStore('pg_record_rows').put({ id: ${JSON.stringify(ROOT)}, channel_id: ${JSON.stringify(channel)}, family: 'messages', generation: 1, key: 'k', operation: 'upsert', parent_id: null, scope_id: null, source_message_id: null, version: 1, workspace_id: ${JSON.stringify(WS)},
          row: { id: ${JSON.stringify(ROOT)}, channel_id: ${JSON.stringify(channel)}, workspace_id: ${JSON.stringify(WS)}, thread_id: null, body: '', metadata: { e1: ${JSON.stringify(E1)} } } });
        tx.objectStore('chat_messages').put({ record_id: ${JSON.stringify(ROOT)}, channel_id: ${JSON.stringify(channel)}, e1_revision: ${JSON.stringify(revision)}, e1_author_npub: ${JSON.stringify(ANPUB)}, e1_state: 'decrypted', e1_reader: {}, body: 'SECRET' });
        tx.oncomplete = () => { db.close(); window.seeded = true; }; };
    </script>`;
    const input = { workspaceId: WS, rootRecordId: ROOT, channelId: CH, authorHex: AHEX, authorNpub: ANPUB };
    await withPage(seed(CH), async (page) => {
      await page.waitForFunction(() => (window as any).seeded === true);
      const fp = await readRootFingerprint(page, input);
      expect(fp).toMatchObject({ found: true, containerSha: server.containerSha, mEventIdSha: server.mEventIdSha, revisionSha: server.revisionSha, cachedRevisionSha: server.revisionSha, cachedRevisionAuthorIsExpected: true, authorIsExpected: true, channelIsExpected: true, workspaceIsExpected: true, cachedAuthorIsExpected: true, cachedState: 'decrypted' });
      expect(JSON.stringify(fp)).not.toContain('SECRET');
      expect(judgeRouteRetention({ ...base(), pre: fp, post: fp }).ok).toBe(true);
    });
    await withPage(seed(alterUuidFirstHex(CH)), async (page) => {
      await page.waitForFunction(() => (window as any).seeded === true);
      expect((await readRootFingerprint(page, input)).channelIsExpected).toBe(false);
    });
    // H61: legacy bare-string revision is a positive (author still bound by e1_author_npub + raw M author).
    await withPage(seed(CH, E1.revision_write_uuid), async (page) => {
      await page.waitForFunction(() => (window as any).seeded === true);
      const fp = await readRootFingerprint(page, input);
      expect(fp).toMatchObject({ cachedRevisionSha: server.revisionSha, cachedRevisionAuthorIsExpected: true });
      expect(judgeRouteRetention({ ...base(), pre: fp, post: fp }).ok).toBe(true);
    });
    // H61: negatives on the real shape — other uuid / author, malformed objects, null, array: all fail closed with the named predicate.
    const { author_pubkey: _a, ...noAuthor } = REVISION_OBJECT;
    const { revision_write_uuid: _u, ...noUuid } = REVISION_OBJECT;
    const cases: [unknown, string][] = [
      [{ ...REVISION_OBJECT, revision_write_uuid: alterUuidFirstHex(E1.revision_write_uuid) }, 'cachedRevisionSha'],
      [{ ...REVISION_OBJECT, author_pubkey: 'cd'.repeat(32) }, 'cachedRevisionAuthorIsExpected'],
      [noAuthor, 'cachedRevisionAuthorIsExpected'],
      [noUuid, 'cachedRevisionSha'],
      [{ ...REVISION_OBJECT, revision_write_uuid: 42 }, 'cachedRevisionSha'],
      [{ ...REVISION_OBJECT, revision_write_uuid: '' }, 'cachedRevisionSha'],
      [[E1.revision_write_uuid], 'cachedRevisionSha'],
      ['', 'cachedRevisionSha'],
      [null, 'cachedRevisionSha'],
    ];
    for (const [revision, field] of cases) {
      await withPage(seed(CH, revision), async (page) => {
        await page.waitForFunction(() => (window as any).seeded === true);
        const fp = await readRootFingerprint(page, input);
        const reason = judgeRouteRetention({ ...base(), pre: fp, post: fp }).reason;
        expect(reason.startsWith('pre-fault-cache-not-authentic:')).toBe(true);
        expect(reason.split(':')[1]!.split(',')).toContain(field);
      });
    }
    await withPage('<p>empty</p>', async (page) => { expect((await readRootFingerprint(page, input)).found).toBe(false); });
  }, 60_000);
});
