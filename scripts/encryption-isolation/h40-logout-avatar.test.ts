// Harness 40: Log out exists only inside the avatar menu (web index.html #profile-avatar-menu, x-show showAvatarMenu). M1-28 clicked the hidden
// entry directly after openPanel/lock and timed out. logout() uses the normal avatar path (clickAvatarEntry) and then waits for the app's
// signed-out state (sign-in button visible+enabled AND persisted auto-login cleared). In M1.7, C may land on the opaque workspace access gate that
// covers the avatar; it is left through its normal exact-workspace Continue before logging out. Bounded: static checks and one headless page per
// case. No runtime, no AP imports.
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Profile } from './workflow/browser';
import { AUTO_LOGIN_KEYS, logout, passAccessGate } from './workflow/ui';

const RUN_SOURCE = readFileSync(join(import.meta.dir, 'workflow', 'run.ts'), 'utf8');
const WS = randomUUID();
const OTHER_WS = randomUUID();

type Fixture = { signOutDelayMs?: number; clearsSession?: boolean; showsLogin?: boolean; gate?: boolean };

// Same selectors/shape as the app: avatar toggles the menu; Log out (last entry) signs out asynchronously (clears the persisted auto-login and shows
// the sign-in button); optionally the opaque access gate (review step, two workspace rows, Continue) covers everything.
function fixture(f: Fixture): string {
  return `<!doctype html><body style="margin:0">
  <button class="auth-extension" id="login" hidden>Sign in with extension</button>
  <button aria-controls="profile-avatar-menu" id="avatar" onclick="const m = document.getElementById('profile-avatar-menu'); m.hidden = !m.hidden">UP</button>
  <div id="profile-avatar-menu" hidden>
    <button data-testid="manage-workspace-open">Manage Workspace</button>
    <button type="button" id="logout">Log out</button>
  </div>
  <div id="gate" class="modal-overlay modal-overlay-opaque" style="position:fixed;inset:0;background:#fff;z-index:10" ${f.gate ? '' : 'hidden'}>
    <div class="modal workspace-access-modal"><section><h2>You've been added to Ambulando</h2>
      <button data-testid="workspace-access-choice" data-workspace-id="${OTHER_WS}" onclick="window.chosen='${OTHER_WS}'">Other</button>
      <button data-testid="workspace-access-choice" data-workspace-id="${WS}" onclick="window.chosen='${WS}'">This</button>
      <button data-testid="workspace-access-continue" onclick="window.continued = window.chosen; document.getElementById('gate').hidden = true">Continue</button>
    </section></div></div>
  <script>
    localStorage.setItem(${JSON.stringify(AUTO_LOGIN_KEYS.method)}, 'extension'); localStorage.setItem(${JSON.stringify(AUTO_LOGIN_KEYS.pubkey)}, 'ab'.repeat(32));
    document.getElementById('logout').onclick = () => {
      window.logouts = (window.logouts || 0) + 1; document.getElementById('profile-avatar-menu').hidden = true;
      setTimeout(() => {
        if (${f.clearsSession !== false}) { localStorage.removeItem(${JSON.stringify(AUTO_LOGIN_KEYS.method)}); localStorage.removeItem(${JSON.stringify(AUTO_LOGIN_KEYS.pubkey)}); }
        if (${f.showsLogin !== false}) document.getElementById('login').hidden = false;
      }, ${f.signOutDelayMs ?? 600});
    };
  </script></body>`;
}

async function withPage(f: Fixture, fn: (profile: Profile) => Promise<void>) {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    // 15 s: Playwright's post-click wait for scheduled navigations must not expire before logout()'s own bound (7e8 rev2 qualification).
    page.setDefaultTimeout(15_000);
    await page.route('http://127.0.0.1:47921/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: fixture(f) }));
    await page.goto('http://127.0.0.1:47921/'); // real origin so localStorage is available
    await fn({ name: 'B', page } as unknown as Profile);
  } finally {
    await browser.close();
  }
}
const read = (profile: Profile) => profile.page.evaluate((k) => ({
  logouts: (window as unknown as { logouts?: number }).logouts ?? 0, continued: (window as unknown as { continued?: string }).continued ?? '',
  persisted: localStorage.getItem(k.method) !== null || localStorage.getItem(k.pubkey) !== null,
}), AUTO_LOGIN_KEYS);

describe('M1.7 account switch (static)', () => {
  test('both calls use logout(B); C passes the exact-workspace gate after the first no-plaintext check; B reopens the exact workspace before unlock', () => {
    const start = RUN_SOURCE.indexOf("await session.step('M1.7'");
    const body = RUN_SOURCE.slice(start, RUN_SOURCE.indexOf("await session.step('M1.8'", start));
    expect(body.split('await logout(B);').length - 1).toBe(2);
    expect(RUN_SOURCE).not.toContain("$(B, 'logout')");
    const order = ["$(B, 'lock').click()", 'expectStatus(B, STATUS_TEXT.locked)', "assertNoLocalPlaintext(B, scanner, 'locked')", 'await logout(B);',
      'B.switchIdentity(extra.userC)', 'await login(B);', "assertNoLocalPlaintext(B, scanner, 'account-switched')", 'await passAccessGate(B, 15_000, workspaceId);',
      "assertNoLocalPlaintext(B, scanner, 'account-switched-loaded')", 'B.switchIdentity(ids.userB)', 'await openExactWorkspace(B, connectUrl ?? B.origin, workspaceId);',
      "$(B, 'unlock').click()"].map((n) => body.indexOf(n));
    for (const i of order) expect(i).toBeGreaterThan(-1);
    for (let k = 1; k < order.length; k += 1) expect(order[k]!).toBeGreaterThan(order[k - 1]!);
    expect(body.indexOf('await logout(B);', order[8]!)).toBeGreaterThan(order[8]!); // second logout after the gate + re-check
  });
});

describe('logout() against the avatar-menu shape (headless fixture)', () => {
  test('negative control: the raw Log out locator is hidden with the menu closed and cannot be clicked (the M1-28 failure)', async () => {
    await withPage({}, async (profile) => {
      await expect(profile.page.locator('button:text-is("Log out")').first().click({ timeout: 1_500 })).rejects.toThrow();
      expect((await read(profile)).logouts).toBe(0);
    });
  }, 60_000);

  test('menu closed: opens the avatar menu, clicks Log out once, returns only after the async signed-out state (button + session cleared)', async () => {
    await withPage({ signOutDelayMs: 800 }, async (profile) => {
      await logout(profile, 5_000);
      const r = await read(profile);
      expect(r.logouts).toBe(1);
      expect(r.persisted).toBe(false);
      expect(await profile.page.locator('button.auth-extension').isVisible()).toBe(true);
    });
  }, 60_000);

  test('menu already open: not toggled closed, one Log out', async () => {
    await withPage({}, async (profile) => {
      await profile.page.click('#avatar');
      await logout(profile, 5_000);
      expect((await read(profile)).logouts).toBe(1);
    });
  }, 60_000);

  test('sign-out never completes (session stays persisted): fails at the bound, no retry', async () => {
    await withPage({ clearsSession: false }, async (profile) => {
      await expect(logout(profile, 2_000)).rejects.toThrow('logout did not reach the signed-out state');
      expect((await read(profile)).logouts).toBe(1);
    });
  }, 60_000);

  test('session cleared but sign-in button never shown: fails at the bound', async () => {
    await withPage({ showsLogin: false }, async (profile) => {
      await expect(logout(profile, 2_000)).rejects.toThrow('"button":"hidden"');
    });
  }, 60_000);

  test('opaque access gate covers the avatar: logout alone cannot reach it; the exact-workspace gate Continue first, then logout works', async () => {
    await withPage({ gate: true }, async (profile) => {
      await expect(logout(profile, 2_000)).rejects.toThrow();
      expect((await read(profile)).logouts).toBe(0);
      await passAccessGate(profile, 1_000, WS);
      expect((await read(profile)).continued).toBe(WS); // the exact row, never the other workspace
      await logout(profile, 5_000);
      expect((await read(profile)).logouts).toBe(1);
    });
  }, 60_000);
});
