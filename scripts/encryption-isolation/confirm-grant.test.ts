// H37: B's single Check access must run only after holder A's "Confirm and share" completed (M1-24: B's grants read was
// answered 14 ms before A's grant existed and Check access never re-ran). Fixtures mirror web index.html:10013-10085 (the
// encryption card: Working…, card error, e1-notice, Refresh, share history, pending rows) with e1Run/confirmE1PendingAccess
// semantics (busy, clear, POST grants, drop the row, Access shared notice; an error keeps the row), and the join banner
// (:320-331) whose Check access reads grants once. One routed origin plays Tower. Real headless Chrome.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { STEPS, UI } from './workflow/contract';
import { ACCESS_SHARED_NOTICE, checkAccessAfterGrant, confirmPendingAccess } from './workflow/ui';

const ORIGIN = 'http://app.invalid';
const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const B_NPUB = 'npub1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const C_NPUB = 'npub1cccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const GRANTS = (ws: string) => `/api/v4/flightdeck-pg/workspaces/${ws}/encryption/grants`;

type Server = { delayMs?: number; status?: number; hang?: boolean };
type Holder = { cardWorkspace?: string; postWorkspace?: string; rows?: string[]; skipPost?: boolean; staleError?: string };

const holderHtml = (o: Holder) => `<!doctype html><body>
  <section class="access-card e1-access-card" data-testid="e1-access-card" data-workspace-id="${o.cardWorkspace ?? WS}">
    <p class="access-alert access-alert-error" role="alert" id="security"${o.staleError ? '' : ' hidden'}>${o.staleError ?? ''}</p>
    <p role="status" id="busy" hidden>Working…</p>
    <p class="access-alert access-alert-error" role="alert" id="card-error" hidden></p>
    <p class="access-alert access-alert-success" role="status" data-testid="e1-notice" id="notice" hidden></p>
    <div class="e1-pending-access"><strong>Waiting for confirmation</strong>
      <button type="button" data-testid="e1-refresh-pending">Refresh</button>
      <label class="access-label"><input type="checkbox" data-testid="e1-share-history" checked /> Share earlier messages, tasks and documents</label>
      <ul class="access-member-list" id="list"></ul></div></section>
  <script>
    const o = ${JSON.stringify(o)};
    const $ = (s) => document.querySelector(s);
    let busy = false;
    const setBusy = (b) => { busy = b; $('#busy').hidden = !b; for (const el of document.querySelectorAll('.e1-access-card button')) el.disabled = b; };
    const render = (items) => {
      $('#list').replaceChildren(...items.map((item) => {
        const li = document.createElement('li');
        li.className = 'access-member-row'; li.dataset.testid = 'e1-pending-item'; li.dataset.recipientNpub = item.npub;
        const b = document.createElement('button');
        b.type = 'button'; b.dataset.testid = 'e1-confirm-access'; b.textContent = 'Confirm and share';
        b.onclick = () => confirm(item);
        li.append(b); return li;
      }));
    };
    let items = (o.rows || ['${B_NPUB}', '${C_NPUB}']).map((npub, i) => ({ npub, id: 'inv-' + i }));
    async function confirm(item) {
      if (busy) return;
      setBusy(true); $('#card-error').hidden = true; $('#notice').hidden = true; $('#notice').textContent = '';
      try {
        if (!o.skipPost) {
          const r = await fetch(${JSON.stringify(ORIGIN)} + '/api/v4/flightdeck-pg/workspaces/' + (o.postWorkspace || ${JSON.stringify(WS)}) + '/encryption/grants', { method: 'POST', body: JSON.stringify({ recipient: item.npub, history: $('[data-testid=e1-share-history]').checked }) });
          if (!r.ok) throw new Error((await r.json()).error || 'Share access failed.');
        }
        items = items.filter((e) => e.id !== item.id); render(items);
        $('#notice').textContent = ${JSON.stringify(ACCESS_SHARED_NOTICE)}; $('#notice').hidden = false;
      } catch (e) { $('#card-error').textContent = e.message; $('#card-error').hidden = false; }
      finally { setBusy(false); }
    }
    render(items);
  </script></body>`;

const recipientHtml = `<!doctype html><body>
  <style>.sync-progress-modal-overlay { position: fixed; inset: 0 }</style>
  <section class="e1-join-banner" data-testid="e1-join-banner"><p>Waiting for the person who invited you to confirm.</p>
    <p class="access-alert access-alert-error" role="alert" id="banner-error" hidden></p>
    <button type="button" data-testid="e1-check-access">Check access</button></section>
  <div class="sync-progress-modal-overlay" id="manual" hidden><div class="sync-progress-modal"><div class="sync-progress-modal-header">
    <div><h2>Full workspace sync</h2></div><button type="button" class="modal-close" id="x" hidden>&times;</button></div>
    <p class="sync-progress-modal-copy">Preparing full sync…</p></div></div>
  <script>
    const $ = (s) => document.querySelector(s);
    $('#x').onclick = () => { $('#manual').hidden = true; };
    // Single-shot like the product: one grants read per click, no re-check.
    $('[data-testid=e1-check-access]').onclick = async () => {
      const r = await fetch(${JSON.stringify(ORIGIN)} + '/api/v4/flightdeck-pg/workspaces/${WS}/encryption/grants?recipient=${B_NPUB}');
      if (!(await r.json()).present) return;
      $('.e1-join-banner').hidden = true; $('#manual').hidden = false;
      setTimeout(() => { $('.sync-progress-modal-copy').textContent = 'Full sync complete.'; $('#x').hidden = false; }, 100);
    };
  </script></body>`;

type Run = { events: string[]; posts: { ws: string; recipient: string }[]; A: never; B: never; pageA: Page; pageB: Page };

/** One fake Tower shared by both pages; A's grant POST commits after delayMs (or never), B reads it with GET. */
async function withPair(holder: Holder, server: Server, body: (r: Run) => Promise<void>) {
  const browser: Browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  const grants = new Set<string>();
  const events: string[] = [];
  const posts: Run['posts'] = [];
  try {
    const open = async (name: string, html: string) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const profile = { name, page, context, npub: name === 'B' ? B_NPUB : 'npub1holder', requests: [], responses: [] as { at: string; method: string; url: string; status: number }[], stateBodies: [] };
      page.on('response', (r) => { profile.responses.push({ at: new Date().toISOString(), method: r.request().method(), url: r.url(), status: r.status() }); });
      await context.route(`${ORIGIN}/**`, async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
        const ws = url.pathname.split('/')[5] ?? '';
        if (req.method() === 'POST' && url.pathname.endsWith('/encryption/grants')) {
          const { recipient } = JSON.parse(req.postData() || '{}');
          posts.push({ ws, recipient });
          events.push(`grant-post:${recipient === B_NPUB ? 'B' : 'C'}`);
          if (server.hang) return; // never answered within the bound
          await Bun.sleep(server.delayMs ?? 0);
          if ((server.status ?? 201) >= 300) return route.fulfill({ status: server.status, contentType: 'application/json', body: JSON.stringify({ error: 'The membership changed. Refresh and confirm again.' }) });
          grants.add(`${ws}:${recipient}`);
          events.push(`grant-commit:${recipient === B_NPUB ? 'B' : 'C'}`);
          return route.fulfill({ status: 201, contentType: 'application/json', body: '{}' });
        }
        if (req.method() === 'GET' && url.pathname.endsWith('/encryption/grants')) {
          const present = grants.has(`${ws}:${url.searchParams.get('recipient')}`);
          events.push(`grants-read:B:${present}`);
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ present }) });
        }
        return route.fulfill({ status: 404, body: '' });
      });
      await page.goto(`${ORIGIN}/`);
      return { profile, page };
    };
    const a = await open('A', holderHtml(holder));
    const b = await open('B', recipientHtml);
    await body({ events, posts, A: a.profile as never, B: b.profile as never, pageA: a.page, pageB: b.page });
  } finally { await browser.close(); }
}

const fails = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);
const bRow = (page: Page) => page.locator(`${UI.pendingItem.selector}[data-recipient-npub="${B_NPUB}"]`);
const reads = (events: string[]) => events.filter((e) => e.startsWith('grants-read'));
/** The H37 sequence used by run.ts M1.4: holder confirmation completes first, then B's single Check access. */
const h37 = async (r: Run, timeout?: number) => { await confirmPendingAccess(r.A, B_NPUB, WS, timeout); return checkAccessAfterGrant(r.B); };

describe('holder confirmation barrier before the recipient Check access', () => {
  test('RED baseline (cfaa186 order): click then B Check access reads before the grant exists and stays waiting', async () => {
    await withPair({}, { delayMs: 1_500 }, async (r) => {
      await bRow(r.pageA).locator(UI.confirmAccess.selector).click();
      expect(await fails(checkAccessAfterGrant(r.B))).toBe('banner Check access: access did not become current within the bound (still waiting)');
      expect(reads(r.events)).toEqual(['grants-read:B:false']);
      expect(r.events.indexOf('grants-read:B:false')).toBeLessThan(r.events.indexOf('grant-commit:B'));
      expect(await r.pageB.locator(UI.joinBanner.selector).isVisible()).toBe(true);
    });
  }, 45_000);

  test('delayed confirmation: B checks once, only after the grant committed and A showed Access shared', async () => {
    await withPair({}, { delayMs: 1_500 }, async (r) => {
      const confirmed = confirmPendingAccess(r.A, B_NPUB, WS);
      // While A is still busy, nothing has been committed and B has not been asked to check.
      await r.pageA.locator('#busy').waitFor({ state: 'visible', timeout: 5_000 });
      expect(reads(r.events)).toEqual([]);
      expect(await confirmed).toBe(`holder confirmed ${B_NPUB.slice(0, 16)}… (1 grant POST 2xx)`);
      expect(r.events).toEqual(['grant-post:B', 'grant-commit:B']);
      expect(await bRow(r.pageA).count()).toBe(0);
      expect((await r.pageA.locator(UI.notice.selector).textContent())?.trim()).toBe(ACCESS_SHARED_NOTICE);
      expect(await checkAccessAfterGrant(r.B)).toBe('banner');
      expect(r.events).toEqual(['grant-post:B', 'grant-commit:B', 'grants-read:B:true']);
      expect(r.posts).toEqual([{ ws: WS, recipient: B_NPUB }]);
    });
  }, 30_000);

  test('failed confirmation (Tower 409, card error, row kept): fails verbatim and B never checks', async () => {
    await withPair({}, { status: 409 }, async (r) => {
      expect(await fails(h37(r))).toBe('holder confirmation reported: The membership changed. Refresh and confirm again.');
      expect(reads(r.events)).toEqual([]);
      expect(await bRow(r.pageA).count()).toBe(1);
      expect(await r.pageB.locator(UI.joinBanner.selector).isVisible()).toBe(true);
    });
  }, 30_000);

  test('confirmation that never completes: bounded failure, no retry click, B never checks', async () => {
    await withPair({}, { hang: true }, async (r) => {
      expect(await fails(h37(r, 2_000))).toBe('holder confirmation did not complete within the bound (row, notice or busy state unchanged)');
      expect(r.events).toEqual(['grant-post:B']);
    });
  }, 30_000);

  test('UI success without this workspace\'s 2xx grant POST is not accepted (no POST, or POST to another workspace)', async () => {
    await withPair({ skipPost: true }, {}, async (r) => {
      expect(await fails(h37(r))).toBe('holder confirmation was not acknowledged by Tower (grant POST statuses: none)');
      expect(reads(r.events)).toEqual([]);
    });
    await withPair({ postWorkspace: OTHER_WS }, {}, async (r) => {
      expect(await fails(h37(r))).toBe('holder confirmation was not acknowledged by Tower (grant POST statuses: none)');
      expect(reads(r.events)).toEqual([]);
    });
  }, 30_000);

  test('exact recipient and context guards fail before any click', async () => {
    const cases: [Holder, string][] = [
      [{ cardWorkspace: OTHER_WS }, `encryption card shows workspace ${OTHER_WS}, expected ${WS}`],
      [{ rows: [C_NPUB] }, `pending access: expected exactly one row for ${B_NPUB.slice(0, 16)}…, found 0`],
      [{ rows: [B_NPUB, B_NPUB] }, `pending access: expected exactly one row for ${B_NPUB.slice(0, 16)}…, found 2`],
      [{ staleError: 'Share access failed.' }, 'encryption card shows an error before confirming: Share access failed.'],
    ];
    for (const [holder, message] of cases) {
      await withPair(holder, {}, async (r) => {
        expect(await fails(h37(r))).toBe(message);
        expect(r.events).toEqual([]);
      });
    }
  }, 60_000);

  test('only the exact recipient is confirmed; another pending row stays untouched', async () => {
    await withPair({}, {}, async (r) => {
      expect(await h37(r)).toBe('banner');
      expect(r.posts).toEqual([{ ws: WS, recipient: B_NPUB }]);
      expect(await r.pageA.locator(`${UI.pendingItem.selector}[data-recipient-npub="${C_NPUB}"]`).count()).toBe(1);
    });
  }, 30_000);
});

describe('call sites and contract', () => {
  const run = readFileSync(join(import.meta.dir, 'workflow/run.ts'), 'utf8');
  test('M1.4 and F.1 confirm through the barrier before B checks; no raw confirm click precedes a human Check access', () => {
    const m14 = run.slice(run.indexOf("session.step('M1.4'"), run.indexOf("session.step('M1.5'"));
    expect(m14.indexOf("if (!(await history.isChecked()))")).toBeGreaterThan(-1);
    expect(m14.indexOf('confirmPendingAccess(A, B.npub, workspaceId)')).toBeGreaterThan(m14.indexOf('history.isChecked()'));
    expect(m14.indexOf('checkAccessAfterGrant(B)')).toBeGreaterThan(m14.indexOf('confirmPendingAccess(A, B.npub, workspaceId)'));
    expect(m14.match(/checkAccessAfterGrant\(B\)/g)).toHaveLength(1);
    const f1 = run.slice(run.indexOf("session.step('F.1'"), run.indexOf('for (const variant of TAMPER_VARIANTS)'));
    // H51: F.1 uses the same single Check access as M1.4 (checkAccessAfterGrant) after the barrier.
    expect(f1.indexOf('checkAccessAfterGrant(B)')).toBeGreaterThan(f1.indexOf('confirmPendingAccess(A, B.npub, workspaceId)'));
    expect(f1.match(/checkAccessAfterGrant\(B\)/g)).toHaveLength(1);
    expect(f1).not.toContain("clickSyncControl(B, 'checkAccess')");
    for (const block of [m14, f1]) expect(block).not.toContain('UI.confirmAccess.selector');
  });
  test('steps using the barrier need its selectors', () => {
    for (const id of ['M1.4', 'F.1']) expect(STEPS.find((s) => s.id === id)!.needs).toEqual(expect.arrayContaining(['accessCard', 'refreshPending', 'pendingItem', 'confirmAccess', 'notice']));
  });
});
