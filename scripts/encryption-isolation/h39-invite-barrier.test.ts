// Harness 39: the owner's Encryption card keeps showing the PREVIOUS invite link while a new invite is generated, so the old helper navigated C
// to B's M1.3 link in M1-27 (read before A's invite for C existed). These fixtures drive the real invite() against a minimal page with the app's
// selectors and the app's handler shape (e1Run: busy on, notice/error cleared; member POST; anchor POST; then link + cleared input + success
// notice, busy off; on failure the error is shown and the OLD link stays). Assertions compare links inside the test only; nothing is printed.
// Bounded: one headless page pair per case. No runtime, no AP imports.
import { describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nip19 } from 'nostr-tools';
import { chromium, type Page } from 'playwright';
import type { Profile } from './workflow/browser';
import { invite } from './workflow/ui';

const UI_SOURCE = readFileSync(join(import.meta.dir, 'workflow', 'ui.ts'), 'utf8');
const hex = () => randomBytes(32).toString('hex');
const TOWER = 'http://127.0.0.1:47918';
const WEB_A = 'http://127.0.0.1:47920';
const WEB_C = 'http://127.0.0.1:47921';
const tokenFor = (workspaceId: string, inviterHex: string, anchorId: string) => Buffer.from(JSON.stringify([
  'wm-e1-invite', '1', TOWER, workspaceId, inviterHex, anchorId, hex(), randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url'),
])).toString('base64url');
const anchorOf = (link: string) => JSON.parse(Buffer.from(new URL(link).hash.replace('#e1-invite=', ''), 'base64url').toString('utf8'))[5] as string;

type Case = { delayMs?: number; anchorStatus?: number; appError?: boolean; boundToOther?: boolean; recipientOnlyElsewhere?: boolean; otherWorkspaceInAnchor?: boolean; otherWorkspaceInLink?: boolean; cardWorkspace?: 'same' | 'other' };

// The anchor request mirrors the real IA content (SDK verifyInviteAnchorEvent: 13 strings; IA[2] workspace, IA[4] inviter, IA[5] recipient, IA[6] mode).
function page(workspaceId: string, cardWorkspaceId: string, oldLink: string, newLink: string, newAnchorId: string, ia: string[], inviterHex: string, c: Case): string {
  return `<!doctype html><body>
  <section data-testid="e1-access-card" data-workspace-id="${cardWorkspaceId}">
    <p role="status" id="busy" hidden>Working…</p>
    <p class="access-alert access-alert-error" role="alert" id="err" hidden></p>
    <p class="access-alert access-alert-success" role="status" data-testid="e1-notice" id="notice" hidden></p>
    <button data-testid="e1-refresh-pending" id="refresh">Refresh</button>
    <label><input type="radio" data-testid="e1-invite-kind-person" id="kp" checked> Person</label>
    <label><input type="radio" data-testid="e1-invite-kind-agent" id="ka"> Agent</label>
    <input data-testid="e1-invite-npub" id="npub" value="">
    <button data-testid="e1-invite-submit" id="submit">Create invite link</button>
    <div id="linkrow"><input data-testid="e1-invite-link" id="link" readonly value="${oldLink}"></div>
  </section>
  <script>
    const $ = (id) => document.getElementById(id);
    const busy = (on) => { for (const id of ['refresh', 'kp', 'ka', 'submit', 'npub']) $(id).disabled = on; $('busy').hidden = !on; };
    $('submit').onclick = async () => {
      busy(true); $('notice').hidden = true; $('notice').textContent = ''; $('err').hidden = true;
      await new Promise((r) => setTimeout(r, ${c.delayMs ?? 1500}));
      try {
        if (${Boolean(c.appError)}) throw new Error('Invite failed.');
        const base = ${JSON.stringify(`${TOWER}/api/v4/flightdeck-pg/workspaces/${workspaceId}`)};
        const m = await fetch(base + '/members', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
        if (!m.ok) throw new Error('Invite failed.');
        const body = JSON.stringify({ anchor_event: { id: ${JSON.stringify(newAnchorId)}, pubkey: ${JSON.stringify(inviterHex)}, kind: 9340, content: ${JSON.stringify(JSON.stringify(ia))}, tags: [['protocol', 'nstack-invite-anchor-v1']], created_at: 0, sig: '' } });
        const a = await fetch(base + '/encryption/invite-anchors', { method: 'POST', headers: { 'content-type': 'text/plain' }, body });
        if (!a.ok) throw new Error('Invite failed.');
        $('link').value = ${JSON.stringify(newLink)}; $('npub').value = '';
        $('notice').textContent = 'Send this link to them privately (not by email through this server). They open it while signed in, then you confirm them here.';
        $('notice').hidden = false;
      } catch (error) { $('err').textContent = error.message; $('err').hidden = false; }
      finally { busy(false); }
    };
  </script></body>`;
}

async function runCase(c: Case) {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const workspaceId = randomUUID(); const inviterHex = hex(); const recipientHex = hex();
    const oldLink = `${WEB_A}/#e1-invite=${tokenFor(workspaceId, inviterHex, hex())}`; // B's earlier invite, still shown
    const newAnchorId = hex();
    const newLink = `${WEB_A}/#e1-invite=${tokenFor(c.otherWorkspaceInLink ? randomUUID() : workspaceId, inviterHex, newAnchorId)}`;
    const ownerPage = await browser.newPage(); ownerPage.setDefaultTimeout(5_000);
    const recipientPage = await browser.newPage();
    const owner = { name: 'A', origin: WEB_A, page: ownerPage, requests: [], responses: [] } as unknown as Profile;
    const recipient = { name: 'C', origin: WEB_C, page: recipientPage } as unknown as Profile;
    const posts: string[] = []; const navigations: string[] = [];
    await ownerPage.route(`${TOWER}/**`, (route) => {
      const status = route.request().url().endsWith('/encryption/invite-anchors') ? (c.anchorStatus ?? 201) : 201;
      return route.fulfill({ status, headers: { 'access-control-allow-origin': '*' }, body: '{}' });
    });
    ownerPage.on('request', (r) => { if (r.url().startsWith(TOWER)) { posts.push(r.url()); owner.requests.push({ at: new Date().toISOString(), method: r.method(), url: r.url(), body: r.postData(), bodyBase64: null } as never); } });
    ownerPage.on('response', (r) => { if (r.url().startsWith(TOWER)) owner.responses.push({ at: new Date().toISOString(), method: r.request().method(), url: r.url(), status: r.status() } as never); });
    await recipientPage.route('**/*', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>landing</title>' }));
    // Main-frame URLs keep the #e1-invite fragment (request URLs do not).
    recipientPage.on('framenavigated', (frame) => { if (frame === recipientPage.mainFrame() && frame.url() !== 'about:blank') navigations.push(frame.url()); });
    const other = hex();
    const ia = ['nstack-invite-anchor', '1', c.otherWorkspaceInAnchor ? randomUUID() : workspaceId, randomUUID(), inviterHex,
      c.boundToOther || c.recipientOnlyElsewhere ? other : recipientHex, 'known_recipient', 'oob_secret_hmac',
      c.recipientOnlyElsewhere ? recipientHex : hex(), hex(), randomBytes(32).toString('base64url'), String(Math.floor(Date.now() / 1000) + 3600), randomBytes(32).toString('base64url')];
    await ownerPage.setContent(page(workspaceId, c.cardWorkspace === 'other' ? randomUUID() : workspaceId, oldLink, newLink, newAnchorId, ia, inviterHex, c));
    const recipientNpub = nip19.npubEncode(recipientHex);
    const started = Date.now();
    const outcome = await invite(owner, recipient, recipientNpub, [], { workspaceId, inviterHex, trustedTowerOrigin: TOWER })
      .then((link) => ({ link }), (error: Error) => ({ error: error.message }));
    return {
      outcome, elapsed: Date.now() - started, posts: posts.length,
      returnedNew: 'link' in outcome && outcome.link === newLink,
      navigatedOnce: navigations.length === 1, navigatedToNew: navigations.length === 1 && anchorOf(navigations[0]!) === newAnchorId,
      navigatedToOld: navigations.some((u) => u.includes('#') && anchorOf(u) === anchorOf(oldLink)), navigations: navigations.length,
      errorLeaksLink: 'error' in outcome && (outcome.error.includes('e1-invite=') || outcome.error.includes(newAnchorId)),
    };
  } finally {
    await browser.close();
  }
}

describe('invite() fence (static)', () => {
  test('exact workspace + recipient before ONE submit; recipient navigated only after awaitNewInviteLink', () => {
    const start = UI_SOURCE.indexOf('export async function invite(owner: Profile');
    const body = UI_SOURCE.slice(start, UI_SOURCE.indexOf('\n}\n', start));
    const order = ["getAttribute('data-workspace-id')", 'const previous = await currentInviteLink(owner);', ".inputValue()) !== recipientNpub", "await $(owner, 'inviteSubmit').click();",
      'const link = await awaitNewInviteLink(owner,', 'await recipient.page.goto('].map((needle) => body.indexOf(needle));
    for (const index of order) expect(index).toBeGreaterThan(-1);
    for (let i = 1; i < order.length; i += 1) expect(order[i]!).toBeGreaterThan(order[i - 1]!);
    expect(body.split("$(owner, 'inviteSubmit').click()").length).toBe(2); // exactly one submit
  });
});

describe('invite() against the app handler shape (headless fixture)', () => {
  test('old B link visible + delayed new C invite: returns and navigates ONLY to the new link (baseline helper navigates to the old one)', async () => {
    const r = await runCase({ delayMs: 1_500 });
    expect('link' in r.outcome).toBe(true);
    expect(r.returnedNew).toBe(true);
    expect(r.navigatedOnce).toBe(true);
    expect(r.navigatedToNew).toBe(true);
    expect(r.navigatedToOld).toBe(false);
  }, 60_000);

  test('failed new invite (anchor 409, app shows its error, old link stays): fails immediately, recipient never navigated', async () => {
    const r = await runCase({ delayMs: 300, anchorStatus: 409 });
    expect('error' in r.outcome && r.outcome.error).toMatch(/invite request failed: POST|invite failed in the Encryption card/);
    expect(r.navigations).toBe(0);
    expect(r.elapsed).toBeLessThan(10_000);
    expect(r.errorLeaksLink).toBe(false);
  }, 60_000);

  test('app error before any request: fails immediately with the card error, old link never used', async () => {
    const r = await runCase({ delayMs: 300, appError: true });
    expect('error' in r.outcome && r.outcome.error).toContain('invite failed in the Encryption card: Invite failed.');
    expect(r.navigations).toBe(0);
    expect(r.elapsed).toBeLessThan(10_000);
  }, 60_000);

  test('new link naming another workspace: refused at once, not navigated, link not echoed', async () => {
    const r = await runCase({ delayMs: 300, otherWorkspaceInLink: true });
    expect('error' in r.outcome && r.outcome.error).toContain('the new link names a different context');
    expect(r.navigations).toBe(0);
    expect(r.errorLeaksLink).toBe(false);
  }, 60_000);

  test('accepted anchor whose IA[5] recipient is another pubkey: never accepted (bound), not navigated', async () => {
    const r = await runCase({ delayMs: 300, boundToOther: true });
    expect('error' in r.outcome && r.outcome.error).toContain('"anchorBound":false');
    expect(r.navigations).toBe(0);
  }, 60_000);

  test('recipient pubkey present only in ANOTHER IA field (IA[5] is someone else): not accepted (exact field, not substring)', async () => {
    const r = await runCase({ delayMs: 300, recipientOnlyElsewhere: true });
    expect('error' in r.outcome && r.outcome.error).toContain('"anchorBound":false');
    expect(r.navigations).toBe(0);
  }, 60_000);

  test('accepted anchor naming another workspace in IA[2] (link and path correct): not accepted, not navigated', async () => {
    const r = await runCase({ delayMs: 300, otherWorkspaceInAnchor: true });
    expect('error' in r.outcome && r.outcome.error).toContain('"anchorBound":false');
    expect(r.navigations).toBe(0);
  }, 60_000);

  test('Encryption card showing another workspace: stops before the submit (no request sent)', async () => {
    const r = await runCase({ cardWorkspace: 'other' });
    expect('error' in r.outcome && r.outcome.error).toContain('invite: Encryption panel shows workspace');
    expect(r.posts).toBe(0);
    expect(r.navigations).toBe(0);
  }, 60_000);
});
