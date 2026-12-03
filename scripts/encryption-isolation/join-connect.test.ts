// Invite recipient opens the workspace through existing controls (no app adoption exists): trust decision, normal
// Connect reopened from the shell, exact-UUID selection, and the composer lock observed only with New thread open.
// Fixtures mirror the web markup the selector contract names; real headless Chrome; no network.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { STEPS, UI, checkSelectors } from './workflow/contract';
import { checkAccessAfterGrant, connect, expectNewThreadComposerLocked, openConnectFromShell, openExactWorkspace, trustInviteForConnect, visible } from './workflow/ui';

const vectors = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/e1-invite-token-v1.json'), 'utf8')) as { encoded: string; token: Record<string, string> };
const link = `https://web.invalid/#e1-invite=${vectors.encoded}`;
const trusted = { workspaceId: vectors.token.workspace_id!, inviterHex: vectors.token.inviter_pubkey!, trustedTowerOrigin: vectors.token.tower_base_url! };

const NPUB = 'npub1recipientfixture';
const WS = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

async function withPage(html: string, body: (profile: never, page: Page) => Promise<void>) {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    await body({ page, npub: NPUB } as never, page);
  } finally { await browser.close(); }
}
const log = (page: Page) => page.evaluate(() => (window as never as { log: string[] }).log);

describe('trustInviteForConnect: explicit host trust decision before any Connect', () => {
  test('accepts the invite only for the run Tower, the created workspace and the inviting holder', () => {
    expect(trustInviteForConnect(link, trusted).workspaceId).toBe(trusted.workspaceId);
  });
  test('declines another Tower, another workspace, another inviter and an origin-less token', () => {
    expect(() => trustInviteForConnect(link, { ...trusted, trustedTowerOrigin: 'http://127.0.0.1:47911' })).toThrow('invite declined before Connect: tower origin differs');
    expect(() => trustInviteForConnect(link, { ...trusted, workspaceId: OTHER })).toThrow('workspace_id differs');
    expect(() => trustInviteForConnect(link, { ...trusted, inviterHex: 'f'.repeat(64) })).toThrow('inviter differs');
    expect(() => trustInviteForConnect('https://web.invalid/#nothing', trusted)).toThrow();
  });
});

// Shell after the invite landing closed Connect: sidebar switcher + "Add workspace...", PG Connect (collapsed BYO form,
// workspace step with identity and rows, footer Create), then the encryption card of the selected workspace.
// Real DOM order (web index.html:720-762 before :948/:959): the dismissed new-user onboarding stays in the DOM, hidden by
// x-show, and its "Connect an existing workspace" button precedes every Connect control.
const connectFixture = (o: { rows?: string[]; identity?: string; connectOpen?: boolean } = {}) => `<!doctype html><body>
  <style>.hidden { display: none }</style>
  <div class="modal-overlay modal-overlay-opaque hidden"><section class="modal new-user-onboarding" role="dialog">
    <button class="new-user-alternate" type="button" onclick="window.log.push('hidden-onboarding')">Connect an existing workspace or another server</button></section></div>
  <div class="sidebar-workspace-shell"><button type="button" class="sidebar-workspace-trigger">Workspace</button>
    <div class="sidebar-workspace-popover hidden" id="menu"><button type="button" class="sidebar-workspace-create">Add workspace...</button></div></div>
  <div class="modal connect-modal ${o.connectOpen ? '' : 'hidden'}" id="cm">
    <div id="step1"><details><summary class="connect-byo-summary">Add an existing NStack</summary>
      <form class="connect-manual-form"><input type="text" /><button type="submit">Connect</button></form></details></div>
    <div id="step2" class="hidden"><p class="connect-workspace-identity" data-testid="connect-pg-session-identity">Signed in as <code>${o.identity ?? NPUB}</code></p>
      <div data-testid="connect-pg-workspace-list" id="rows"></div>
      <footer class="connect-modal-actions"><button type="button" class="connect-primary-action">Create workspace</button></footer></div>
  </div>
  <section id="card" class="hidden" data-testid="e1-access-card">Encryption</section>
  <script>
    window.log = [];
    const $ = (s) => document.querySelector(s);
    $('.sidebar-workspace-trigger').onclick = () => { log.push('switcher'); $('#menu').classList.toggle('hidden'); };
    $('.sidebar-workspace-create').onclick = () => { log.push('add'); $('#menu').classList.add('hidden'); $('#cm').classList.remove('hidden'); };
    $('.connect-byo-summary').addEventListener('click', () => log.push('summary'));
    $('form.connect-manual-form').onsubmit = (e) => { e.preventDefault(); log.push('submit:' + $('form.connect-manual-form input').value);
      $('#step1').classList.add('hidden'); $('#step2').classList.remove('hidden');
      setTimeout(() => { for (const id of ${JSON.stringify(o.rows ?? [OTHER, WS])}) { const b = document.createElement('button'); b.type = 'button';
        b.className = 'connect-workspace-row'; b.dataset.testid = 'connect-pg-workspace-row'; b.setAttribute('data-testid', 'connect-pg-workspace-row'); b.dataset.workspaceId = id; b.textContent = 'Untitled workspace';
        b.onclick = () => { log.push('row:' + id); $('#cm').classList.add('hidden'); const c = $('#card'); c.dataset.workspaceId = id; c.classList.remove('hidden'); };
        $('#rows').appendChild(b); } }, 200); };
  </script></body>`;

describe('hidden onboarding button first in the DOM (root audit): unions use the first VISIBLE control', () => {
  test('Connect already open: recognised within 1 s, no opener clicked', async () => {
    await withPage(connectFixture({ connectOpen: true }), async (profile, page) => {
      await openConnectFromShell(profile, 1_000);
      expect(await log(page)).toEqual([]);
    });
  }, 30_000);
  test('Connect closed: switcher -> Add workspace, and the opened Connect is recognised within 1 s', async () => {
    await withPage(connectFixture(), async (profile, page) => {
      await openConnectFromShell(profile, 1_000);
      expect(await log(page)).toEqual(['switcher', 'add']);
    });
  }, 30_000);
  test('connect(): collapsed PG form behind the hidden onboarding button -> summary, URL, submit', async () => {
    await withPage(connectFixture({ connectOpen: true }), async (profile, page) => {
      await connect(profile, 'http://127.0.0.1:47910');
      expect(await log(page)).toEqual(['summary', 'submit:http://127.0.0.1:47910']);
    });
  }, 60_000);
});

describe('openExactWorkspace: normal Connect reopened from the shell, exact UUID only', () => {
  test('closed Connect: switcher -> Add workspace -> trusted URL -> identity checked -> the exact row (not the first)', async () => {
    await withPage(connectFixture(), async (profile, page) => {
      await openExactWorkspace(profile, 'http://127.0.0.1:47910', WS);
      expect(await log(page)).toEqual(['switcher', 'add', 'summary', 'submit:http://127.0.0.1:47910', `row:${WS}`]);
    });
  }, 120_000);
  test('Connect already open: no shell opener is used', async () => {
    await withPage(connectFixture({ connectOpen: true }), async (profile, page) => {
      await openConnectFromShell(profile);
      expect(await log(page)).toEqual([]);
    });
  }, 30_000);
  test('wrong UUID only: fails with the count, selects nothing (no sole-row or first-row fallback)', async () => {
    await withPage(connectFixture({ rows: [OTHER] }), async (profile, page) => {
      const err = await openExactWorkspace(profile, 'http://127.0.0.1:47910', WS).then(() => null, (e: Error) => e.message);
      expect(err).toContain(`Connect lists 0 rows for workspace ${WS} (1 rows in total)`);
      expect((await log(page)).filter((entry) => entry.startsWith('row:'))).toEqual([]);
    });
  }, 120_000);
  test('duplicate exact rows: fails, selects nothing', async () => {
    await withPage(connectFixture({ rows: [WS, WS] }), async (profile, page) => {
      expect(await openExactWorkspace(profile, 'http://127.0.0.1:47910', WS).then(() => null, (e: Error) => e.message)).toContain('Connect lists 2 rows');
      expect((await log(page)).filter((entry) => entry.startsWith('row:'))).toEqual([]);
    });
  }, 120_000);
  test('workspace step signed in as another npub: fails before any row click', async () => {
    await withPage(connectFixture({ identity: 'npub1someoneelse' }), async (profile, page) => {
      expect(await openExactWorkspace(profile, 'http://127.0.0.1:47910', WS).then(() => null, (e: Error) => e.message)).toContain('expected npub1recipientfixture');
      expect((await log(page)).filter((entry) => entry.startsWith('row:'))).toEqual([]);
    });
  }, 120_000);
  test('not a UUID: refused before touching any control', async () => {
    await withPage(connectFixture(), async (profile, page) => {
      expect(await openExactWorkspace(profile, 'http://127.0.0.1:47910', 'first').then(() => null, (e: Error) => e.message)).toContain('needs the workspace UUID');
      expect(await log(page)).toEqual([]);
    });
  }, 30_000);
});

// Deck home with New thread; the create panel (inside its backdrop) carries the lock status and the thread composer.
const composerFixture = (o: { opens?: boolean; chooser?: boolean; editable?: boolean; lockShown?: boolean; strayLock?: boolean } = {}) => `<!doctype html><body>
  <style>.hidden { display: none }</style>
  <button type="button" class="deck-new-thread-button" aria-label="New thread">+</button>
  ${o.strayLock ? '<p class="thread-composer-status" data-testid="e1-composer-locked" role="status">locked</p>' : ''}
  <div class="modal write-context-modal hidden" id="wc">
    <select x-model="$store.chat.writeContextScopeId"><option value="">Choose</option><option value="scope-1">Scope</option></select>
    <select x-ref="writeContextChannelSelect"><option value="">Choose</option><option value="ch-1">general</option></select>
    <button type="button" class="btn-confirm">Continue</button></div>
  <div class="chat-thread-modal-backdrop hidden" id="bd"><div class="chat-thread-panel thread-create-mode" role="dialog">
    <button class="thread-close-btn" type="button">&times;</button>
    <p class="thread-composer-status ${o.lockShown === false ? 'hidden' : ''}" data-testid="e1-composer-locked" role="status">This encrypted workspace is locked</p>
    <div class="chat-input" data-chat-composer="thread" contenteditable="${o.editable ? 'true' : 'false'}" role="textbox"></div></div></div>
  <script>
    window.log = [];
    const $ = (s) => document.querySelector(s);
    const openPanel = () => $('#bd').classList.remove('hidden');
    $('[aria-label="New thread"]').onclick = () => { log.push('new-thread'); ${o.opens === false ? '' : o.chooser ? "$('#wc').classList.remove('hidden');" : 'openPanel();'} };
    $('.write-context-modal .btn-confirm').onclick = () => { log.push('continue'); $('#wc').classList.add('hidden'); openPanel(); };
    $('.thread-close-btn').onclick = () => { log.push('close'); $('#bd').classList.add('hidden'); };
  </script></body>`;

describe('expectNewThreadComposerLocked: lock asserted only inside the open New thread composer', () => {
  test('RED: a lock status outside an open composer passes the old visible(composerLocked) check, but not this one', async () => {
    await withPage(composerFixture({ opens: false, strayLock: true }), async (profile, page) => {
      await visible(profile, 'composerLocked', 2_000);
      expect(await expectNewThreadComposerLocked(profile, 2_000).then(() => null, (e: Error) => e.message)).toContain('New thread opened neither');
      expect(await log(page)).toEqual(['new-thread']);
    });
  }, 30_000);
  test('open composer, lock shown, composer not editable: passes and closes the panel normally', async () => {
    await withPage(composerFixture(), async (profile, page) => {
      await expectNewThreadComposerLocked(profile, 5_000);
      expect(await log(page)).toEqual(['new-thread', 'close']);
    });
  }, 30_000);
  test('location chooser first: single scope and channel, Continue, then the lock check', async () => {
    await withPage(composerFixture({ chooser: true }), async (profile, page) => {
      await expectNewThreadComposerLocked(profile, 5_000);
      expect(await log(page)).toEqual(['new-thread', 'continue', 'close']);
    });
  }, 30_000);
  test('editable composer while the status shows: fails', async () => {
    await withPage(composerFixture({ editable: true }), async (profile) => {
      expect(await expectNewThreadComposerLocked(profile, 2_000).then(() => null, (e: Error) => e.message)).toContain('editable (contenteditable=true)');
    });
  }, 30_000);
  test('open composer without the lock status: fails', async () => {
    await withPage(composerFixture({ lockShown: false }), async (profile) => {
      expect(await expectNewThreadComposerLocked(profile, 2_000).then(() => null, (e: Error) => e.message)).toContain('composer-locked status not shown');
    });
  }, 30_000);
});

describe('checkAccessAfterGrant', () => {
  test('uses the join banner Check access while it is shown', async () => {
    await withPage(`<!doctype html><body><button type="button" data-testid="e1-check-access" onclick="window.clicked = true">Check access</button></body>`, async (profile, page) => {
      expect(await checkAccessAfterGrant(profile)).toBe('banner');
      expect(await page.evaluate(() => (window as never as { clicked?: boolean }).clicked)).toBe(true);
    });
  }, 30_000);
});

describe('contract', () => {
  test('M1.3 and M1.6 declare the Connect, exact-row and composer selectors; M1.4 the Settings fallback', () => {
    for (const id of ['M1.3', 'M1.6']) {
      for (const key of ['workspaceSwitcher', 'addWorkspace', 'connectUrl', 'connectSubmit', 'connectSessionIdentity', 'workspaceRow', 'accessCard', 'newThread', 'threadCreatePanel', 'threadCreateComposer', 'composerLocked', 'threadClose'] as const) {
        expect(STEPS.find((s) => s.id === id)!.needs).toContain(key);
      }
    }
    for (const key of ['checkAccess', 'sync'] as const) expect(STEPS.find((s) => s.id === 'M1.4')!.needs).toContain(key);
  });
  test('new markers are unique where declared unique', () => {
    const html = [UI.workspaceSwitcher.marker, UI.addWorkspace.marker, UI.connectSessionIdentity.marker, UI.threadCreatePanel.marker, UI.threadCreateComposer.marker].join('\n');
    const { missing } = checkSelectors(html);
    for (const key of ['workspaceSwitcher', 'addWorkspace', 'connectSessionIdentity', 'threadCreatePanel', 'threadCreateComposer'] as const) expect(missing).not.toContain(key);
    expect(checkSelectors(`${UI.addWorkspace.marker}${UI.addWorkspace.marker}`).missing).toContain('addWorkspace');
  });
});
