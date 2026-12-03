// Harness 38: (1) openPanel leaves an open thread view through its normal close button before global navigation (M2-5: the thread
// modal opened by askBot's thread mention covered the avatar menu, so F.6b/F.6a/F.5 timed out); (2) milestone 2 stops at the first
// failure so a failed F step cannot leave an unsettled instruction for the next step (M2-5: F.6b's unrefused question was claimed on F.4's
// release). Bounded: static order checks, one headless modal fixture, one Session sequence. No runtime.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Profile } from './workflow/browser';
import { generateCanaries } from './workflow/canaries';
import { Session, openPanel } from './workflow/ui';

const UI_SOURCE = readFileSync(join(import.meta.dir, 'workflow', 'ui.ts'), 'utf8');
const RUN_SOURCE = readFileSync(join(import.meta.dir, 'workflow', 'run.ts'), 'utf8');
const bodyOf = (source: string, signature: string) => {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf('\n}\n', start));
};

describe('openPanel closes an open thread view before global navigation', () => {
  test('static order: access gate -> closeOpenThread -> Manage Workspace / Encryption tab', () => {
    const body = bodyOf(UI_SOURCE, 'export async function openPanel(profile: Profile) {');
    const gate = body.indexOf('await passAccessGate(profile);');
    const close = body.indexOf('await closeOpenThread(profile);');
    const manage = body.indexOf('await openManageWorkspace(profile);');
    expect(gate).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(gate);
    expect(manage).toBeGreaterThan(close);
  });

  // A minimal page with the same selectors: a full-screen thread backdrop (close button inside) over the avatar menu, and the normal
  // avatar -> Manage Workspace -> Encryption tab -> access card path behind it.
  const FIXTURE = `<!doctype html><body style="margin:0">
    <button aria-controls="profile-avatar-menu" onclick="document.getElementById('menu').hidden=false" style="position:absolute;top:10px;right:10px">Avatar</button>
    <div id="menu" hidden><button data-testid="manage-workspace-open" onclick="document.getElementById('settings').hidden=false">Manage</button></div>
    <div id="settings" hidden><button data-testid="settings-tab-encryption" onclick="document.getElementById('card').hidden=false">Encryption</button></div>
    <div id="card" data-testid="e1-access-card" hidden>card</div>
    <div class="chat-thread-modal-backdrop" style="position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:10">
      <div class="chat-thread-panel" style="background:#fff;margin:40px;padding:20px">
        <button class="thread-close-btn" onclick="this.closest('.chat-thread-modal-backdrop').style.display='none'">Close</button>
      </div>
    </div></body>`;

  test('fixture: the open thread backdrop really intercepts the avatar menu, and openPanel closes it normally and reaches the access card', async () => {
    const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(3_000);
      await page.setContent(FIXTURE);
      // Negative control: with the thread open, the avatar button cannot be clicked (pointer events intercepted).
      await expect(page.locator('[aria-controls="profile-avatar-menu"]').click({ timeout: 1_500 })).rejects.toThrow();
      await openPanel({ name: 'A', page } as unknown as Profile);
      expect(await page.locator('.chat-thread-modal-backdrop').isVisible()).toBe(false);
      expect(await page.locator('[data-testid="e1-access-card"]').isVisible()).toBe(true);
    } finally {
      await browser.close();
    }
  }, 30_000);
});

describe('milestone 2 stops at the first failure; M2.privacy is still recorded', () => {
  test('static: the milestone2 Session sets haltOnFailure before its first step, and M2.privacy is pushed outside session.step', () => {
    const body = bodyOf(RUN_SOURCE, 'async function milestone2(runId: string, flags: Map<string, string>) {');
    const created = body.indexOf('const session = new Session(canaries, r.selectors.missing);');
    const halt = body.indexOf('session.haltOnFailure = true;');
    const firstStep = body.indexOf("await session.step('M2.0'");
    expect(created).toBeGreaterThan(-1);
    expect(halt).toBeGreaterThan(created);
    expect(firstStep).toBeGreaterThan(halt);
    expect(body).toContain("session.rows.push({ id: 'M2.privacy'");
    expect(body).not.toMatch(/session\.step\('M2\.privacy'/);
  });

  test('sequence: after F.6b fails, F.6a / F.4 / F.5 bodies are NOT run (blocked); strict F assertions stay in their bodies', async () => {
    const session = new Session(generateCanaries(), []);
    session.haltOnFailure = true;
    const called: string[] = [];
    for (const id of ['M2.0', 'M2.1', 'M2.2', 'M2.3']) await session.step(id, async () => { called.push(id); });
    await session.step('F.6b', async () => { called.push('F.6b'); throw new Error('avatar menu covered'); });
    for (const id of ['F.6a', 'F.4', 'F.5']) await session.step(id, async () => { called.push(id); });
    expect(called).toEqual(['M2.0', 'M2.1', 'M2.2', 'M2.3', 'F.6b']);
    expect(session.results.get('F.6b')).toBe('fail');
    for (const id of ['F.6a', 'F.4', 'F.5']) expect(session.results.get(id)).toBe('blocked');
    // The strict F judgements are unchanged in run.ts.
    for (const kept of ['the bot replied to the refused instruction', "'the claim (lease 1) while the model is held'", 'AP StartedAt did not advance on restart']) expect(RUN_SOURCE).toContain(kept);
  });
});
