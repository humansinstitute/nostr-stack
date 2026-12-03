// A successful Check access starts the manual full sync (syncE1Access -> syncNow -> openSyncProgressModal); its "Full workspace
// sync" modal stays open after completion and intercepts every click (M1-18 probes 3/4). Fixtures mirror web
// index.html:236-271 (label, × shown at idle/done/error, family rows, sync error) and :275-286 (the hidden Scope Crypto
// overlay sharing the class), the join banner (:320-331) and the encryption card (:10011-10027). Real headless Chrome.
import { describe, expect, test } from 'bun:test';
import { chromium, type Page } from 'playwright';
import { STEPS, UI, checkSelectors } from './workflow/contract';
import { checkAccessAfterGrant, clickSyncControl, finishManualSync, syncAndAwaitState } from './workflow/ui';

type Terminal = 'done' | 'error' | 'quarantined' | 'idle' | 'never';
type Fixture = { outcome?: 'current' | 'error' | 'waiting'; modal?: boolean; openAfterMs?: number; runMs?: number; terminal?: Terminal; closeWorks?: boolean };
const NOTICE: Record<string, string> = { current: 'This device holds the current workspace key.', waiting: 'Still waiting for a key holder to confirm your access.' };

const fixture = (o: Fixture = {}) => `<!doctype html><body>
  <style>.hidden { display: none } .sync-progress-modal-overlay { position: fixed; inset: 0; background: rgba(0,0,0,.4); z-index: 10 }</style>
  <ul class="sidebar-nav"><li><button type="button" class="sol-nav-button" aria-label="Deck">Deck</button></li></ul>
  <section class="e1-join-banner" data-testid="e1-join-banner"><p class="access-alert access-alert-error hidden" role="alert" id="banner-error"></p>
    <button type="button" class="btn-secondary btn-compact" data-testid="e1-check-access">Check access</button></section>
  <section class="access-card e1-access-card" data-testid="e1-access-card" data-workspace-id="11111111-1111-4111-8111-111111111111">Encryption
    <p class="access-alert access-alert-error hidden" role="alert" id="card-error"></p>
    <p class="access-alert access-alert-success hidden" role="status" data-testid="e1-notice" id="notice"></p>
    <button type="button" class="btn-secondary btn-compact" data-testid="e1-sync">Check access</button></section>
  <div class="sync-progress-modal-overlay hidden" id="manual"><div class="sync-progress-modal"><div class="sync-progress-modal-header">
    <div><p class="sync-progress-modal-eyebrow">Manual Sync</p><h2>Full workspace sync</h2></div>
    <button type="button" class="modal-close hidden" id="x">&times;</button></div>
    <p class="sync-progress-modal-copy">Preparing full sync…</p>
    <div class="sync-progress-family-list"><div class="sync-progress-family-row" data-status="active" id="family"><span class="sync-progress-family-label">Workspace changes</span></div></div>
    <p class="sync-error-text hidden" id="sync-error"></p></div></div>
  <div class="sync-progress-modal-overlay hidden" id="scope"><div class="sync-progress-modal"><div class="sync-progress-modal-header">
    <div><p class="sync-progress-modal-eyebrow">Scope Crypto</p><h2>Reapply group crypto</h2></div><button type="button" class="modal-close">&times;</button></div></div></div>
  <script>
    window.log = [];
    const $ = (s) => document.querySelector(s);
    const o = ${JSON.stringify(o)};
    let phase = 'idle';
    const terminal = () => {
      const t = o.terminal || 'done';
      if (t === 'never') return;
      phase = t === 'idle' ? 'idle' : t === 'error' ? 'error' : 'done';
      $('.sync-progress-modal-copy').textContent = t === 'done' ? 'Full sync complete.' : t === 'quarantined' ? '1 pulled record need sync repair.' : t === 'error' ? 'Sync failed' : '';
      $('#family').dataset.status = t === 'error' ? 'error' : 'done';
      if (t === 'error') { $('#sync-error').textContent = 'Tower sync failed'; $('#sync-error').classList.remove('hidden'); }
      $('#x').classList.remove('hidden');
    };
    const check = (source) => {
      log.push(source);
      window.stateResponse && window.stateResponse();
      const outcome = o.outcome || 'current';
      setTimeout(() => {
        if (outcome === 'error') {
          for (const id of ['#banner-error', '#card-error']) { $(id).textContent = 'Tower refused the request.'; $(id).classList.remove('hidden'); }
          return;
        }
        $('#notice').textContent = ${JSON.stringify(NOTICE)}[outcome]; $('#notice').classList.remove('hidden');
        if (outcome !== 'current') return;
        $('.e1-join-banner').classList.add('hidden');
        if (o.modal === false) return;
        setTimeout(() => { phase = 'checking'; $('#manual').classList.remove('hidden'); setTimeout(terminal, o.runMs ?? 300); }, o.openAfterMs ?? 100);
      }, 50);
    };
    $('[data-testid=e1-check-access]').onclick = () => check('check-access');
    $('[data-testid=e1-sync]').onclick = () => check('sync');
    $('#x').onclick = () => { log.push('close'); if (o.closeWorks !== false && ['idle', 'done', 'error'].includes(phase)) $('#manual').classList.add('hidden'); };
    $('[aria-label=Deck]').onclick = () => log.push('deck');
  </script></body>`;

async function withPage(html: string, body: (profile: never, page: Page) => Promise<void>) {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const profile = { page, name: 'B', stateBodies: [] as { body: string }[] };
    await page.exposeFunction('stateResponse', () => { profile.stateBodies.push({ body: '{}' }); });
    await page.setContent(html);
    await body(profile as never, page);
  } finally { await browser.close(); }
}
const log = (page: Page) => page.evaluate(() => (window as never as { log: string[] }).log);
const deck = (page: Page) => page.locator(UI.navDeck.selector).click({ timeout: 1_500 }).then(() => null, (e: Error) => e.message);
const fails = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);
const modalVisible = (page: Page) => page.locator('#manual').isVisible();

describe('manual sync after a successful Check access', () => {
  test('RED: the completed modal intercepts the Deck click until its normal close (probe-3 call log)', async () => {
    await withPage(fixture(), async (_profile, page) => {
      await page.locator(UI.checkAccess.selector).click();
      await page.locator('#x').waitFor({ state: 'visible', timeout: 5_000 });
      expect(await deck(page)).toContain('intercepts pointer events');
      expect(await log(page)).toEqual(['check-access']);
    });
  }, 30_000);
  test('banner Check access, busy then done: waits, sees "Full sync complete." and no errors, closes once; the Deck click lands', async () => {
    await withPage(fixture({ runMs: 800 }), async (profile, page) => {
      expect(await checkAccessAfterGrant(profile)).toBe('banner');
      expect(await modalVisible(page)).toBe(false);
      expect(await deck(page)).toBeNull();
      expect(await log(page)).toEqual(['check-access', 'close', 'deck']);
    });
  }, 30_000);
  test('Settings Check access (syncAndAwaitState): current notice -> required clean completion -> closed once', async () => {
    await withPage(fixture(), async (profile, page) => {
      expect(await syncAndAwaitState(profile)).toBe(NOTICE.current);
      expect(await log(page)).toEqual(['sync', 'close']);
    });
  }, 30_000);
  for (const [terminal, label] of [['error', 'Sync failed'], ['quarantined', '1 pulled record need sync repair.'], ['idle', 'none']] as const) {
    test(`terminal ${terminal}: fails WITHOUT closing; the modal stays open`, async () => {
      await withPage(fixture({ terminal }), async (profile, page) => {
        const err = await fails(checkAccessAfterGrant(profile));
        expect(err).toContain(`manual sync did not complete cleanly (label "${label}"`);
        if (terminal === 'error') expect(err).toContain('sync error shown, 1 failed families');
        expect(err).toContain('modal left open');
        expect(await modalVisible(page)).toBe(true);
        expect(await log(page)).toEqual(['check-access']);
      });
    }, 30_000);
  }
  test('busy that never terminates: bounded failure, never closed or hidden', async () => {
    await withPage(fixture({ terminal: 'never' }), async (profile, page) => {
      await page.locator(UI.sync.selector).click();
      expect(await fails(finishManualSync(profile, { required: true, appearTimeout: 2_000, doneTimeout: 1_500 }))).toContain('did not reach a terminal phase');
      expect(await modalVisible(page)).toBe(true);
      expect(await log(page)).toEqual(['sync']);
    });
  }, 30_000);
  test('a close that does not close: fails after a single click', async () => {
    await withPage(fixture({ closeWorks: false }), async (profile, page) => {
      expect(await fails(checkAccessAfterGrant(profile))).toContain('stayed open after its close');
      expect(await log(page)).toEqual(['check-access', 'close']);
    });
  }, 40_000);
  test('access succeeded but no modal appeared: the required finish fails; an unasserted click returns none', async () => {
    await withPage(fixture({ modal: false }), async (profile) => {
      expect(await fails(checkAccessAfterGrant(profile))).toContain('the manual sync modal did not appear');
    });
    await withPage(fixture({ modal: false }), async (profile, page) => {
      await page.locator(UI.sync.selector).click();
      expect(await finishManualSync(profile, { appearTimeout: 1_000 })).toBe('none');
    });
  }, 40_000);
  test('Check access error (banner or card): reported verbatim, no modal handling, nothing closed', async () => {
    await withPage(fixture({ outcome: 'error' }), async (profile, page) => {
      expect(await fails(checkAccessAfterGrant(profile))).toBe('Check access reported: Tower refused the request.');
      expect(await log(page)).toEqual(['check-access']);
    });
    await withPage(fixture({ outcome: 'error' }), async (profile) => {
      expect(await fails(syncAndAwaitState(profile))).toBe('Check access reported: Tower refused the request.');
    });
  }, 40_000);
  test('access not current: Settings returns the result without waiting for a modal', async () => {
    await withPage(fixture({ outcome: 'waiting' }), async (profile, page) => {
      expect(await syncAndAwaitState(profile)).toBe(NOTICE.waiting);
      expect(await log(page)).toEqual(['sync']);
    });
  }, 30_000);
  test('unasserted clickSyncControl: a started sync must still finish cleanly; the hidden Scope Crypto overlay is never targeted', async () => {
    await withPage(fixture(), async (profile, page) => {
      expect(await clickSyncControl(profile, 'sync')).toBe('closed');
      await page.evaluate(() => document.getElementById('scope')!.classList.remove('hidden'));
      expect(await finishManualSync(profile, { appearTimeout: 800 })).toBe('none');
    });
  }, 30_000);
});

describe('contract', () => {
  test('modal keys use the "Full workspace sync" heading (unique) and are needed by every step that clicks Check access/sync', () => {
    const html = '<h2>Full workspace sync</h2>' + `x-show="['idle', 'done', 'error'].includes($store.chat.syncSession.phase)"`;
    expect(checkSelectors(html).present).toEqual(expect.arrayContaining(['syncModal', 'syncModalClose']));
    expect(checkSelectors(html + html).missing).toEqual(expect.arrayContaining(['syncModal', 'syncModalClose']));
    expect(UI.syncModal.selector).toContain('h2:text-is("Full workspace sync")');
    for (const id of ['M1.4', 'M1.8', 'M1.10', 'F.1', 'F.3']) expect(STEPS.find((s) => s.id === id)!.needs).toEqual(expect.arrayContaining(['syncModal', 'syncModalClose']));
  });
});
