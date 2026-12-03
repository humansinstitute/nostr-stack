// Harness 47: rotateKey completion fence. M1-34 M1.8 asserted the policy POST 24 ms before the app sent it: the old helper's only wait was the status
// badge, which already read 'Key held' before the rotation. Bounded headless-Chrome fixture with the app's Encryption-card shape (same testids and
// x-show attributes as web index.html e1-access-card): Rotate key -> preview -> Rotate now -> busy 'Working…' -> POST /workspaces/<ws>/encryption/policy
// -> on 2xx preview cleared + success notice, then busy ends; on refusal panel error, preview kept. Static: the new selectors' markers and the success
// notice exist in the pinned web source (ENC_ISO_WEB_SOURCE checkout; skipped when unset or absent). No runtime, no AP imports.
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Profile } from './workflow/browser';
import { UI } from './workflow/contract';
import { $, expectStatus, openPanel, ROTATION_NOTICE, rotateKey, STATUS_TEXT, visible } from './workflow/ui';

const WS = randomUUID();
const OTHER_WS = randomUUID();
const ORIGIN = 'http://h47-fixture.localhost';

// stuckBusy: the POST is accepted (preview cleared, success notice) but the panel never leaves 'Working…'.
type Fixture = { postDelayMs: number; status: number | null; responseDelayMs: number; postWorkspace?: string; settleMs?: number; stuckBusy?: boolean };

function fixture(f: Fixture): string {
  const cfg = JSON.stringify({ postDelayMs: f.postDelayMs, postWorkspace: f.postWorkspace ?? WS, settleMs: f.settleMs ?? 300, stuckBusy: f.stuckBusy ?? false, notice: ROTATION_NOTICE });
  return `<!doctype html><body>
  <section class="access-card e1-access-card" aria-label="Encryption" data-testid="e1-access-card" data-workspace-id="${WS}">
    <span class="access-badge access-badge-info" data-testid="e1-status">Key held on this device</span>
    <p class="access-alert access-alert-error" role="alert" x-show="$store.chat.e1SecurityAlert" x-text="$store.chat.e1SecurityAlert" hidden></p>
    <p role="status" x-show="$store.chat.e1PanelBusy" hidden>Working…</p>
    <p class="access-alert" role="status" data-testid="e1-pending-change" hidden>A key change was not confirmed by the server.</p>
    <p class="access-alert access-alert-error" role="alert" x-show="$store.chat.e1PanelError" x-text="$store.chat.e1PanelError" hidden></p>
    <p class="access-alert access-alert-success" role="status" data-testid="e1-notice" hidden></p>
    <button type="button" data-testid="e1-sync">Check access</button>
    <button type="button" data-testid="e1-rotate" id="rotate">Rotate key…</button>
    <button type="button" data-testid="e1-retry" hidden>Retry unconfirmed change</button>
    <div class="e1-rotation-preview" data-testid="e1-rotation-preview" hidden>
      <button type="button" data-testid="e1-rotate-confirm" id="confirm">Rotate now</button>
    </div>
  </section>
  <script>
    const cfg = ${cfg};
    const q = (s) => document.querySelector(s);
    const busy = q('[x-show="$store.chat.e1PanelBusy"]'), err = q('[x-show="$store.chat.e1PanelError"]'), notice = q('[data-testid="e1-notice"]');
    const preview = q('[data-testid="e1-rotation-preview"]'), confirm = q('#confirm');
    q('#rotate').onclick = () => { preview.hidden = false; };
    confirm.onclick = () => {
      if (!busy.hidden) return;
      window.confirms = (window.confirms || 0) + 1;
      busy.hidden = false; confirm.disabled = true; err.hidden = true; notice.hidden = true; notice.textContent = '';
      setTimeout(async () => {
        const res = await fetch('/api/v4/flightdeck-pg/workspaces/' + cfg.postWorkspace + '/encryption/policy', { method: 'POST', body: '{}' }).catch(() => null);
        if (res && res.ok) {
          preview.hidden = true; notice.textContent = cfg.notice + ' 1 member(s) were not verified by this device.'; notice.hidden = false;
          if (!cfg.stuckBusy) setTimeout(() => { busy.hidden = true; confirm.disabled = false; }, cfg.settleMs);
        } else {
          err.textContent = 'Rotate key failed.'; err.hidden = false; busy.hidden = true; confirm.disabled = false;
        }
      }, cfg.postDelayMs);
    };
  </script></body>`;
}

async function withPage(f: Fixture, fn: (profile: Profile, policy: { responses: number[] }) => Promise<void>) {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(10_000);
    const policy = { responses: [] as number[] };
    await page.route('**/encryption/policy', async (route) => {
      if (f.status === null) return; // never answered: the app stays busy
      await new Promise((r) => setTimeout(r, f.responseDelayMs));
      await route.fulfill({ status: f.status, contentType: 'application/json', body: '{}' }).catch(() => {});
    });
    page.on('response', (r) => { if (r.url().endsWith('/encryption/policy')) policy.responses.push(r.status()); });
    await page.route(`${ORIGIN}/`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: fixture(f) }));
    await page.goto(`${ORIGIN}/`);
    await fn({ name: 'A', page } as unknown as Profile, policy);
  } finally {
    await browser.close();
  }
}

// The 797c9f3 helper, verbatim, as the negative control.
async function rotateKeyOld(profile: Profile) {
  await openPanel(profile);
  await $(profile, 'rotate').click();
  await visible(profile, 'rotationPreview');
  await $(profile, 'rotateConfirm').click();
  await expectStatus(profile, STATUS_TEXT.unlocked);
}

// Plain await, not expect(promise).rejects: under bun 1.4.4 the latter stalled every Playwright call ~1 s (refusal case took ~20 s).
const rejection = (p: Promise<unknown>) => p.then(() => { throw new Error('rotateKey resolved; expected a rejection'); }, (e: unknown) => (e instanceof Error ? e.message : String(e)));
const shown = (profile: Profile, key: 'rotationPreview' | 'panelBusy' | 'notice') => $(profile, key).first().isVisible();
const confirms = (profile: Profile) => profile.page.evaluate(() => (window as unknown as { confirms?: number }).confirms ?? 0);

describe('rotateKey completion fence (headless Chrome fixture)', () => {
  test('negative control: the old helper returns before the delayed policy POST is answered (the M1-34 failure)', async () => {
    await withPage({ postDelayMs: 300, status: 201, responseDelayMs: 1_500 }, async (profile, policy) => {
      await rotateKeyOld(profile);
      expect(policy.responses).toEqual([]);
      expect(await shown(profile, 'rotationPreview')).toBe(true);
    });
  }, 60_000);

  test('accepted but delayed: returns only after the exact-workspace 2xx POST and the settled panel (preview closed, notice, not busy)', async () => {
    await withPage({ postDelayMs: 300, status: 201, responseDelayMs: 1_500 }, async (profile, policy) => {
      const t0 = Date.now();
      const result = await rotateKey(profile, 10_000);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1_700);
      expect(result).toMatchObject({ workspaceId: WS, policyStatus: 201, policyResponses: 1 });
      expect(policy.responses).toEqual([201]);
      expect(await shown(profile, 'rotationPreview')).toBe(false);
      expect(await shown(profile, 'panelBusy')).toBe(false);
      expect(((await $(profile, 'notice').first().textContent()) ?? '').startsWith(ROTATION_NOTICE)).toBe(true);
      expect(await confirms(profile)).toBe(1);
    });
  }, 60_000);

  test('policy refusal (409): fails fast with the status; preview and panel error left; one click, no retry', async () => {
    await withPage({ postDelayMs: 100, status: 409, responseDelayMs: 200 }, async (profile) => {
      const t0 = Date.now();
      expect(await rejection(rotateKey(profile, 10_000))).toContain('rotation not accepted: policy POST 409 (responses 409)');
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(await shown(profile, 'rotationPreview')).toBe(true);
      expect(await confirms(profile)).toBe(1);
    });
  }, 60_000);

  test('POST never answered: still busy -> fails at the bound, preview still open', async () => {
    await withPage({ postDelayMs: 100, status: null, responseDelayMs: 0 }, async (profile) => {
      expect(await rejection(rotateKey(profile, 2_500))).toContain('rotation did not complete within 2500 ms');
      expect(await shown(profile, 'panelBusy')).toBe(true);
      expect(await shown(profile, 'rotationPreview')).toBe(true);
      expect(await confirms(profile)).toBe(1);
    });
  }, 60_000);

  test('accepted 2xx but the panel stays busy: fails at the bound even though preview closed and the notice shows', async () => {
    await withPage({ postDelayMs: 100, status: 201, responseDelayMs: 100, stuckBusy: true }, async (profile, policy) => {
      expect(await rejection(rotateKey(profile, 2_500))).toContain('"policy_responses":"201","busy":true,"preview":false,"success_notice":true,"status_unlocked":true,"same_workspace":true');
      expect(policy.responses).toEqual([201]);
      expect(await shown(profile, 'panelBusy')).toBe(true);
      expect(await confirms(profile)).toBe(1);
    });
  }, 60_000);

  test('a 2xx policy POST for a different workspace does not count: fails at the bound', async () => {
    await withPage({ postDelayMs: 100, status: 201, responseDelayMs: 100, postWorkspace: OTHER_WS }, async (profile, policy) => {
      expect(await rejection(rotateKey(profile, 2_500))).toContain('"policy_requests":0');
      expect(policy.responses).toEqual([201]);
    });
  }, 60_000);
});

const WEB_SOURCE = process.env.ENC_ISO_WEB_SOURCE ?? '';
const WEB_INDEX = WEB_SOURCE ? join(WEB_SOURCE, 'index.html') : '';
const WEB_E1MGR = WEB_SOURCE ? join(WEB_SOURCE, 'src', 'e1', 'e1-workspace-manager.js') : '';

describe('pinned web source (static)', () => {
  test.skipIf(!WEB_INDEX || !existsSync(WEB_INDEX) || !existsSync(WEB_E1MGR))('new selectors exist in index.html and the success notice is the app string', () => {
    const index = readFileSync(WEB_INDEX, 'utf8');
    const count = (marker: string) => index.split(marker).length - 1;
    expect(count(UI.panelBusy.marker)).toBe(1);
    expect(count(UI.securityAlert.marker)).toBe(1);
    expect(count(UI.panelError.marker)).toBeGreaterThanOrEqual(1);
    const card = index.slice(index.indexOf('data-testid="e1-access-card"'), index.indexOf('data-testid="e1-rotation-preview"'));
    for (const marker of [UI.panelBusy.marker, UI.panelError.marker, UI.securityAlert.marker]) expect(card).toContain(marker);
    expect(readFileSync(WEB_E1MGR, 'utf8')).toContain(`'${ROTATION_NOTICE}'`);
  });
});
