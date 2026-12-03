// Harness 60 rev2: FAILURES-7 route failed because H58's clean pre-fault open loaded the thread and the tampered reopen inside the app's 15 s
// thread freshness made no request. Fix: capture the route pre-fault state BEFORE the per-variant reload; the normal reload resets the app's
// in-memory freshness (familyFreshAt), so the tampered identity open must issue a real pull. rejectionBefore is read AFTER the reload.
// Each clean restore also reloads (after the window, tamper removed) so its required fresh native 200 does not depend on 20 s > 15 s.
// No timing wait, no forced refresh/full sync. Static order checks on run.ts + a browser fixture proving the reset premise.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

const src = readFileSync(join(import.meta.dir, 'workflow/run.ts'), 'utf8');
const loopStart = src.indexOf('for (const variant of TAMPER_VARIANTS)');
const loopEnd = src.indexOf('sync.stop();', loopStart);
const loop = src.slice(loopStart, loopEnd);
const at = (needle: string, from = 0) => { const i = loop.indexOf(needle, from); expect(i, needle).toBeGreaterThanOrEqual(0); return i; };

describe('H60 rev2 F.1 order: route pre-capture -> reload reset -> fresh rejection baseline -> fault -> identity open', () => {
  test('the F.1 loop slice is found once', () => {
    expect(loopStart).toBeGreaterThan(0);
    expect(loopEnd).toBeGreaterThan(loopStart);
    expect(src.indexOf('for (const variant of TAMPER_VARIANTS)', loopStart + 1)).toBe(-1);
  });

  test('route clean open + IDB/DOM capture happen before the per-variant reload', () => {
    const route = at("if (variant === 'route') {");
    const open = at('await openConversationByIdentity(B, identity);', route);
    const rendered = at('await expectRecordRendered(B, messageId, canaries.message, A.npub, 60_000);', open);
    const fp = at('readRootFingerprint(B.page, fpInput)', rendered);
    const dom = at('readDomFingerprint(B.page, messageId)', fp);
    const reload = at("await B.page.reload({ waitUntil: 'domcontentloaded' });");
    expect(dom).toBeLessThan(reload);
    expect(loop.match(/await B\.page\.reload\(/g) ?? []).toHaveLength(2); // variant reload + restore reload
  });

  test('rejectionBefore is read only after the reload and return; pre-capture holds a fail-closed placeholder', () => {
    const reload = at("await B.page.reload({ waitUntil: 'domcontentloaded' });");
    const returned = at('returns.push(await returnAfterReload(B, workspaceId));', reload);
    const assigned = at('routePre.rejectionBefore = await rejectionVisible();', returned);
    expect(assigned).toBeGreaterThan(returned);
    const preSlice = loop.slice(0, reload);
    expect(preSlice).not.toContain('rejectionVisible()');
    expect(preSlice).toContain('rejectionBefore: true'); // if never re-read, judgeRouteRetention fails 'no-fresh-validation-rejection'
    const recorded = at('step.routePre = {', assigned);
    expect(recorded).toBeGreaterThan(assigned);
  });

  test('fault installs after the baseline; the tampered identity open must observe a pulled row (the exact original id)', () => {
    const assigned = at('routePre.rejectionBefore = await rejectionVisible();');
    const install = at('const stop = await tamperPulls(B.context,', assigned);
    const open = at('await openConversationByIdentity(B, identity);', install);
    const pulled = at('`a pulled E1 row to tamper (${variant})`', open);
    at('if (seen[0] !== messageId) throw', pulled);
    // judge still consumes the post-reload baseline
    at('rejectionBefore: routePre!.rejectionBefore, rejectionAfter: rejectionSeenAfterFault');
  });

  test('strict 20 s write window preserved; restore = tamper removed -> normal reload/return -> restoreSince -> identity open -> fresh native 200', () => {
    expect(src).toContain('const DUPLICATE_WINDOW_MS = 20_000;');
    const observe = at('const until = Date.now() + DUPLICATE_WINDOW_MS;');
    const windowFail = at('B wrote after a tampered pull', observe);
    const stop = at('await stop();', windowFail);
    const writesFrom = at('const restoreStart = B.requests.length;', stop);
    const reload2 = at("await B.page.reload({ waitUntil: 'domcontentloaded' });", stop);
    expect(writesFrom).toBeLessThan(reload2); // reload/return writes are logged with restore writes
    const returned2 = at('returns.push(await returnAfterReload(B, workspaceId));', reload2);
    const since = at('const restoreSince = new Date().toISOString();', returned2);
    const open = at('await openConversationByIdentity(B, identity);', since);
    at('nativeTranscript200Since(restoreSince) > 0', open);
    at('no fresh native transcript 200 on reopen', open);
    at('the original row was not verified again after a clean pull', open);
    expect(loop.indexOf('const restoreSince', since + 1)).toBe(-1);
  });

  test('no freshness timing wait, forced refresh, manual full sync or force/unhide in the loop', () => {
    const code = loop.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n'); // executable lines only (comments cite the web constants)
    expect(code).not.toMatch(/15_?000|FRESH_MS|familyFreshAt|setTimeout|sleep\(/);
    expect(code).not.toMatch(/refreshAppData|thread-refresh|Refresh thread|manual ?sync/i);
    expect(code).not.toContain('force: true');
    expect(code.match(/waitForTimeout\(/g) ?? []).toHaveLength(1); // only the 500 ms observation-window poll
    expect(code).toContain('await B.page.waitForTimeout(500)');
  });
});

describe('H60 premise: an in-memory freshness map skips a reopen inside the window and a normal reload resets it', () => {
  test('fixture app: open, immediate reopen = no request (FAILURES-7); reload, reopen = one request', async () => {
    const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      const ORIGIN = 'http://fixture.invalid';
      let pulls = 0;
      // Mirrors tower-sync-service: familyFreshAt = new Map() in the constructor; ensureLoaded returns fresh without a request inside the window.
      const html = `<!doctype html><script>
        const familyFreshAt = new Map(); const FRESH_MS = 15000;
        window.openThread = async (id) => { const t = familyFreshAt.get(id); if (t && Date.now() - t < FRESH_MS) return 'fresh';
          await fetch('/messages?thread=' + id); familyFreshAt.set(id, Date.now()); return 'pulled'; };
      </script>`;
      await page.route('**/*', (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/messages') { pulls++; return r.fulfill({ status: 200, body: '[]' }); }
        return r.fulfill({ status: 200, contentType: 'text/html', body: html });
      });
      await page.goto(`${ORIGIN}/`);
      expect(await page.evaluate(() => (window as any).openThread('root'))).toBe('pulled'); // H58 clean pre-capture open
      expect(await page.evaluate(() => (window as any).openThread('root'))).toBe('fresh'); // old order: tampered open made no request
      expect(pulls).toBe(1);
      await page.reload({ waitUntil: 'domcontentloaded' }); // H60 order: per-variant reload after the capture
      expect(await page.evaluate(() => (window as any).openThread('root'))).toBe('pulled');
      expect(pulls).toBe(2);
    } finally {
      await browser.close();
    }
  }, 30_000);

  const WEB = process.env.ENC_ISO_WEB_SOURCE;
  test.skipIf(!WEB || !existsSync(join(WEB ?? '', 'src/tower-sync-service.js')))('web source (optional, read-only): freshness map is constructor-local, not persisted', () => {
    const s = readFileSync(join(WEB!, 'src/tower-sync-service.js'), 'utf8');
    expect(s).toContain('this.familyFreshAt = new Map()');
    expect(s).not.toMatch(/(localStorage|sessionStorage|indexedDB)[^\n]*familyFreshAt|familyFreshAt[^\n]*(localStorage|sessionStorage|indexedDB)/);
  });
});
