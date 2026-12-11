// Normal-UI helpers and the step machinery shared by every milestone. All actions go through the
// selector contract; page.evaluate is used only for read-only storage inspection (browser.ts).
import { nip19 } from 'nostr-tools';
import { CANARY_IDS, type Canaries, type CanaryHit, type CanaryScanner } from './canaries';
import { STEPS, UI, prerequisiteBlock, type StepStatus, type UiKey } from './contract';
import type { Locator, Request, Response } from 'playwright';
import { dumpProfileLocal, pageSurface, type Profile } from './browser';
import { parseInviteToken, tokenFromInviteLink, tokenMismatches, type InviteToken } from './bot';

// ---------- step machinery ----------
export type StepResult = { id: string; title: string; status: StepStatus; detail: string; at: string };

export class Session {
  readonly results = new Map<string, StepStatus>();
  readonly rows: StepResult[] = [];
  readonly secretsInMemory: string[] = [];
  /** Called before a failing step is recorded (visible-state capture while the pages are still open). */
  onFailure: ((id: string) => Promise<void>) | null = null;
  /** Opt-in: after the first failure, later steps are recorded 'blocked' without running their bodies (unless { always: true }). */
  haltOnFailure = false;
  private haltedBy: string | null = null;

  constructor(readonly canaries: Canaries, readonly missing: readonly UiKey[]) {}

  /** Never let a canary, invitation link or backup reach evidence through an error message. */
  scrub(text: string): string {
    let out = text;
    for (const id of CANARY_IDS) out = out.split(this.canaries[id]).join(`<canary:${id}>`);
    for (const secret of this.secretsInMemory) if (secret) out = out.split(secret).join('<secret>');
    return out.slice(0, 600);
  }

  /** H67: a step that cannot be exercised in the recorded mode: recorded 'untested' with the reason, body never run, no halt (never a pass). */
  notApplicable(id: string, reason: string) {
    if (!STEPS.some((s) => s.id === id)) throw new Error(`unknown step ${id}`);
    if (this.results.has(id)) throw new Error(`step ${id} already recorded`);
    this.results.set(id, 'untested');
    this.rows.push({ id, title: STEPS.find((s) => s.id === id)!.title, status: 'untested', detail: reason, at: new Date().toISOString() });
  }

  async step(id: string, body: () => Promise<string | void>, options: { always?: boolean } = {}) {
    const spec = STEPS.find((s) => s.id === id);
    if (!spec) throw new Error(`unknown step ${id}`);
    const at = new Date().toISOString();
    const record = (status: StepStatus, detail: string) => {
      this.results.set(id, status);
      this.rows.push({ id, title: spec.title, status, detail: this.scrub(detail), at });
      console.log(`[workflow] ${status.toUpperCase().padEnd(8)} ${id} ${spec.title}${detail ? ` — ${this.scrub(detail)}` : ''}`);
    };
    const missing = spec.needs.filter((key) => this.missing.includes(key));
    if (missing.length) return record('blocked', `missing UI selectors: ${missing.join(', ')}`);
    if (this.haltOnFailure && this.haltedBy && !options.always) return record('blocked', `halted after first failure (${this.haltedBy}); body not run`);
    const prerequisite = prerequisiteBlock(spec, this.results);
    if (prerequisite) return record('blocked', prerequisite);
    try {
      record('pass', (await body()) ?? '');
    } catch (error) {
      if (this.onFailure) await this.onFailure(id).catch(() => {});
      record('fail', (error as Error).message);
      if (this.haltOnFailure && !this.haltedBy && !options.always) this.haltedBy = id;
    }
  }
}

/** Visible problem text only (alerts, error bars, composer statuses, open dialog headings); hidden sections never count. Full strings: callers scrub before truncating. */
export async function visibleProblems(profile: Profile): Promise<string[]> {
  return profile.page.evaluate(() => {
    const shown = (e: Element) => { const r = (e as HTMLElement).getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden'; };
    const selectors = ['[role="alert"]', '.error-bar-message', '.error-text', '.auth-error', '.thread-composer-status', '[role="dialog"] h2', '.modal h2'];
    const seen = new Set<string>();
    for (const el of document.querySelectorAll(selectors.join(','))) {
      if (!shown(el)) continue;
      const text = (el as HTMLElement).innerText.replace(/\s+/g, ' ').trim();
      if (text) seen.add(text);
      if (seen.size >= 12) break;
    }
    return [...seen];
  });
}

export const $ = (profile: Profile, key: UiKey) => profile.page.locator(UI[key].selector);
/** First VISIBLE match of a locator union. The web keeps hidden controls in the DOM (x-show), e.g. the onboarding
 *  "Connect an existing workspace" button before Connect's own controls; a plain .first() would pick that hidden one. */
export const firstVisible = (locator: Locator) => locator.filter({ visible: true }).first();
export const STATUS_TEXT = { unlocked: 'Key held on this device', locked: 'Locked on this device', waiting: 'No key on this device' } as const;

export async function visible(profile: Profile, key: UiKey, timeout = 30_000) { await $(profile, key).first().waitFor({ state: 'visible', timeout }); }

/** Signs in through the normal extension button when the sign-in screen is showing; no-op when already signed in. */
/** The app's own persisted sign-in record (public key + method only), read as an oracle; nothing is written. */
export const AUTO_LOGIN_KEYS = { method: 'nostr_auto_login_method', pubkey: 'nostr_auto_login_pubkey' } as const;
export const LOGIN_SETTLE_MS = 1_000;

/**
 * Normal NIP-07 sign-in, stable against the app's boot-time session restore. The sign-in panel renders until init's
 * stored-session restore finishes, so a visible button is not yet a decision: wait until the button has been hidden
 * (signed in) or visible-and-enabled (signed out) for LOGIN_SETTLE_MS; click only when settled signed out, with a short
 * bound, and if the button vanished under the click the app restored the session itself (observed, not retried). In
 * every path the signed-in identity must then be exactly the profile's current npub via the extension method.
 */
export async function login(profile: Profile, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  const left = () => Math.max(1, deadline - Date.now());
  const button = $(profile, 'loginExtension').first();
  const read = async () => (!(await button.isVisible()) ? 'signed-in' : (await button.isEnabled()) ? 'signed-out' : 'busy');
  let state = await read();
  let since = Date.now();
  while (state === 'busy' || Date.now() - since < LOGIN_SETTLE_MS) {
    if (Date.now() >= deadline) throw new Error(`sign-in state did not settle within ${timeout} ms (last: ${state})`);
    await profile.page.waitForTimeout(100);
    const next = await read();
    if (next !== state) { state = next; since = Date.now(); }
  }
  if (state === 'signed-out') {
    const clicked = await button.click({ timeout: Math.min(left(), 5_000) }).then(() => true, () => false);
    if (!clicked && (await button.isVisible())) throw new Error('sign-in button stayed visible but could not be clicked');
    await button.waitFor({ state: 'hidden', timeout: left() });
  }
  await expectSignedInAs(profile, profile.npub, left());
}

/** The app's persisted sign-in is the extension method for exactly `npub` (polled until the app has written it). */
export async function expectSignedInAs(profile: Profile, npub: string, timeout = 10_000) {
  const expected = (nip19.decode(npub).data as string).toLowerCase();
  const deadline = Date.now() + timeout;
  let seen: { method: string | null; pubkey: string | null } = { method: null, pubkey: null };
  for (;;) {
    seen = await profile.page.evaluate((k) => ({ method: localStorage.getItem(k.method), pubkey: localStorage.getItem(k.pubkey) }), AUTO_LOGIN_KEYS);
    if (seen.method === 'extension' && seen.pubkey?.toLowerCase() === expected) return;
    if (seen.pubkey && seen.pubkey.toLowerCase() !== expected) break;
    if (Date.now() >= deadline) break;
    await profile.page.waitForTimeout(100);
  }
  throw new Error(`signed in as ${seen.pubkey ? `${seen.method ?? 'unknown'}:${seen.pubkey.slice(0, 12)}…` : 'nobody'}, expected extension:${expected.slice(0, 12)}… (${npub.slice(0, 16)}…)`);
}

/**
 * Invite landing for a signed-in identity without workspaces: the app reopens its opaque new-user onboarding over the
 * join banner. Leave it only through normal controls, each at most once: onboarding's "Connect an existing workspace"
 * escape (the app persists its own 'dismissed' choice; no paid/public setup), then the × of the Connect modal it opens.
 * An overlay that reappears after its single close fails. Done when Accept invite passes Playwright's actionability
 * checks (visible, enabled, receives the click: not covered) via a trial click, which performs no action.
 */
export async function revealInviteLanding(profile: Profile, timeout = 60_000, workspaceId?: string) {
  const deadline = Date.now() + timeout;
  const left = () => Math.max(1, deadline - Date.now());
  const onboarding = profile.page.locator(`${UI.newUserOnboarding.selector}:visible`);
  const close = profile.page.locator(`${UI.connectClose.selector}:visible`);
  const accept = $(profile, 'acceptInvite').first();
  const done = { onboarding: false, connect: false };
  for (;;) {
    if (workspaceId && await $(profile, 'accessGate').filter({ visible: true }).count()) {
      await passAccessGate(profile, 0, workspaceId);
      continue;
    }
    if (await onboarding.count()) {
      if (done.onboarding) throw new Error('new-user onboarding reopened over the invite landing after its Connect-existing escape');
      done.onboarding = true;
      await profile.page.locator(`${UI.newUserOnboarding.selector}:visible ${UI.connectExisting.selector}`).first().click({ timeout: left() });
      await onboarding.first().waitFor({ state: 'hidden', timeout: left() });
      continue;
    }
    if (await close.count()) {
      if (done.connect) throw new Error('Connect modal reopened over the invite landing after its close');
      done.connect = true;
      await close.first().click({ timeout: left() });
      await close.first().waitFor({ state: 'hidden', timeout: left() });
      continue;
    }
    if (await accept.click({ trial: true, timeout: Math.min(left(), 500) }).then(() => true, () => false)) return { ...done };
    if (Date.now() >= deadline) throw new Error(`invite landing not actionable within ${timeout} ms (onboarding escaped: ${done.onboarding}, connect closed: ${done.connect})`);
  }
}

export async function connect(profile: Profile, url: string) {
  // New-user onboarding hides Connect behind "Connect an existing workspace…"; PG mode collapses the URL
  // form inside "Add an existing NStack". Open each only when the URL field is not already visible.
  const urlField = $(profile, 'connectUrl');
  if (!(await urlField.isVisible())) {
    await firstVisible($(profile, 'connectExisting').or($(profile, 'connectByoSummary'))).waitFor({ state: 'visible', timeout: 30_000 });
    if (await $(profile, 'connectExisting').isVisible()) await $(profile, 'connectExisting').click();
    if (!(await urlField.isVisible())) await $(profile, 'connectByoSummary').click();
  }
  await urlField.fill(url);
  await $(profile, 'connectSubmit').click();
  const confirm = $(profile, 'connectConfirm');
  await firstVisible(confirm.or($(profile, 'createSubmit')).or($(profile, 'workspaceRow'))).waitFor({ state: 'visible', timeout: 30_000 });
  if (await confirm.isVisible()) await confirm.click();
}

/**
 * Explicit host trust decision for an invite, made BEFORE any Connect: the token must name the run's own trusted Tower
 * origin, the exact created workspace and the inviting holder. The driver never connects to the token's host; it
 * connects only to its configured Tower URL. Any mismatch declines (throws) with the reasons and touches no control.
 */
export function trustInviteForConnect(link: string, expected: { workspaceId: string; inviterHex: string; trustedTowerOrigin: string }): InviteToken {
  const token = parseInviteToken(tokenFromInviteLink(link));
  const problems = tokenMismatches(token, { workspaceId: expected.workspaceId, inviterHex: expected.inviterHex, towerOrigin: expected.trustedTowerOrigin });
  if (token.towerBaseUrl === '') problems.push('invite names no Tower origin');
  if (problems.length) throw new Error(`invite declined before Connect: ${problems.join('; ')}`);
  return token;
}

/**
 * Connect for a signed-in identity whose invite landing closed it: reuse a Connect that is already showing its
 * URL form, else the sidebar workspace switcher's "Add workspace..." (the normal explicit opener). No other opener.
 */
export async function openConnectFromShell(profile: Profile, timeout = 30_000) {
  const form = firstVisible($(profile, 'connectUrl').or($(profile, 'connectByoSummary')).or($(profile, 'connectExisting')));
  if (await form.isVisible()) return;
  const add = profile.page.locator(`${UI.addWorkspace.selector}:visible`).first();
  if (!(await add.count())) {
    await $(profile, 'workspaceSwitcher').first().click({ timeout });
    await add.waitFor({ state: 'visible', timeout });
  }
  await add.click({ timeout });
  await form.waitFor({ state: 'visible', timeout }).catch(() => { throw new Error('"Add workspace..." did not open Connect'); });
}

/**
 * Fresh profile, existing workspace: the access gate's exact row when the gate is shown, otherwise the trusted Tower
 * through normal Connect (reopened from the shell when closed), the signed-in identity checked on the workspace step,
 * then the single row with the exact UUID; finally the encryption card must name that UUID. Never the visual first row.
 */
/**
 * Harness 46: a RETURNING member (signed out, signed in again on this device; no workspace selected) reaches a workspace only through the workspace
 * access gate: after sign-in the app lists the member's Tower workspaces (loadRemoteWorkspaces) and, with no selection, opens the gate
 * (prepareWorkspaceAccessGate sets showWorkspaceAccessGate and hides Connect; web be922b7 shell-state.js ~1425–1450, workspace-manager.js ~2195–2427).
 * A Connect surface may show briefly before that list returns, so this helper never takes a Connect fallback: it waits (bounded) for the visible
 * gate, picks the EXACT workspace row + normal Continue (passAccessGate), then opens the Encryption card and requires its data-workspace-id to equal
 * the expected UUID. No gate within the bound, a gate error, or another workspace in the card fails. No sleep-then-trust, force or retry.
 */
export async function openReturningMemberWorkspace(profile: Profile, workspaceId: string, timeout = 30_000) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workspaceId)) throw new Error('openReturningMemberWorkspace needs the workspace UUID');
  const gate = profile.page.locator(`${UI.accessGate.selector}:visible`).first();
  await gate.waitFor({ state: 'visible', timeout }).catch(async () => {
    const connect = await firstVisible($(profile, 'connectUrl').or($(profile, 'connectExisting')).or($(profile, 'connectByoSummary'))).isVisible().catch(() => false);
    throw new Error(`returning member: no workspace access gate within ${timeout} ms (Connect visible: ${connect})`);
  });
  await passAccessGate(profile, 0, workspaceId);
  await openPanel(profile);
  const shown = await $(profile, 'accessCard').getAttribute('data-workspace-id');
  if (shown !== workspaceId) throw new Error(`encryption card shows workspace ${shown ?? 'none'}, expected ${workspaceId}`);
}

export async function openExactWorkspace(profile: Profile, connectUrl: string, workspaceId: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workspaceId)) throw new Error('openExactWorkspace needs the workspace UUID');
  await firstVisible(profile.page.locator(UI.accessGate.selector).or($(profile, 'connectUrl')).or($(profile, 'connectExisting')).or($(profile, 'connectByoSummary')))
    .waitFor({ state: 'visible', timeout: 30_000 }).catch(() => {});
  if (await profile.page.locator(`${UI.accessGate.selector}:visible`).count()) {
    await passAccessGate(profile, 0, workspaceId);
  } else {
    await openConnectFromShell(profile);
    await connect(profile, connectUrl);
    const identity = ((await $(profile, 'connectSessionIdentity').first().innerText({ timeout: 30_000 }).catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
    if (!identity.includes(profile.npub)) throw new Error(`Connect workspace step is signed in as "${identity || 'unknown'}", expected ${profile.npub}`);
    const rows = profile.page.locator(`${UI.workspaceRow.selector}[data-workspace-id="${workspaceId}"]`);
    await rows.first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => {});
    const exact = await rows.count();
    if (exact !== 1) throw new Error(`Connect lists ${exact} rows for workspace ${workspaceId} (${await $(profile, 'workspaceRow').count()} rows in total); the driver never picks another`);
    await rows.click();
    await passAccessGate(profile, 30_000, workspaceId);
  }
  await openPanel(profile);
  const shown = await $(profile, 'accessCard').getAttribute('data-workspace-id');
  if (shown !== workspaceId) throw new Error(`encryption card shows workspace ${shown ?? 'none'}, expected ${workspaceId}`);
}

/**
 * The composer lock, observed only with the real New thread composer open: Deck > New thread (single scope/channel
 * chooser when shown), then inside the open create panel the lock status must be visible and the thread composer
 * not editable. Leaves through the panel's normal close.
 */
export async function expectNewThreadComposerLocked(profile: Profile, timeout = 30_000) {
  await backToWorkspace(profile);
  await $(profile, 'newThread').first().click({ timeout });
  const panel = profile.page.locator(`${UI.threadCreatePanel.selector}:visible`).first();
  const context = profile.page.locator(`${UI.writeContext.selector}:visible`).first();
  await panel.or(context).waitFor({ state: 'visible', timeout }).catch(() => { throw new Error('New thread opened neither its composer nor the location chooser'); });
  if (!(await panel.count()) && await context.count()) await chooseOnlyWriteContext(profile);
  await panel.waitFor({ state: 'visible', timeout }).catch(() => { throw new Error('the New thread composer panel did not open'); });
  const composer = panel.locator(UI.threadCreateComposer.selector).first();
  await composer.waitFor({ state: 'attached', timeout });
  await panel.locator(UI.composerLocked.selector).first().waitFor({ state: 'visible', timeout }).catch(() => { throw new Error('composer-locked status not shown in the open New thread composer'); });
  const editable = await composer.getAttribute('contenteditable');
  if (editable !== 'false') throw new Error(`thread composer is editable (contenteditable=${editable}) while locked`);
  // The workspace composer attachment control: the reply attachment input of THIS open composer (inside its menu popover,
  // so it is read, not opened). Exactly one, and disabled. Unrelated file inputs elsewhere (QR scan, personal WApp image,
  // workspace avatar) are deliberately not counted.
  const attachment = panel.locator(UI.threadAttachmentInput.selector);
  const attachments = await attachment.count();
  if (attachments !== 1) throw new Error(`composer attachment input: expected exactly one in the open New thread composer, found ${attachments}`);
  if (!(await attachment.isDisabled())) throw new Error('composer attachment input is enabled while locked');
  await closeOpenThread(profile);
}

/** The app's own result after a holder confirms a recipient (web e1-workspace-manager confirmE1PendingAccess). */
export const ACCESS_SHARED_NOTICE = 'Access shared. They can open the workspace after their device verifies it.';

/**
 * The holder's normal "Confirm and share" for exactly one pending recipient of exactly this workspace, awaited to the app's
 * own completion (M1-24: a recipient Check access sent right after the click ran before the grant existed). Done only when
 * the recipient's row is gone, the card shows the Access shared notice, the panel is no longer busy (Refresh enabled) and
 * this holder saw Tower answer this workspace's grant POST with 2xx after the click. A visible card error fails at once,
 * leaving the row for evidence; nothing is retried. Only then may the recipient run its single Check access.
 */
export async function confirmPendingAccess(holder: Profile, recipientNpub: string, workspaceId: string, timeout = 60_000): Promise<string> {
  const card = $(holder, 'accessCard').first();
  const shown = await card.getAttribute('data-workspace-id');
  if (shown !== workspaceId) throw new Error(`encryption card shows workspace ${shown ?? 'none'}, expected ${workspaceId}`);
  const row = card.locator(`${UI.pendingItem.selector}[data-recipient-npub="${recipientNpub}"]`)
    .filter({ has: holder.page.locator(`${UI.confirmAccess.selector}:visible`) });
  const rows = await row.count();
  if (rows !== 1) throw new Error(`pending access: expected exactly one row for ${recipientNpub.slice(0, 16)}…, found ${rows}`);
  const before = await visibleAccessError(card);
  if (before) throw new Error(`encryption card shows an error before confirming: ${before}`);
  const notice = card.locator(UI.notice.selector);
  const refresh = card.locator(UI.refreshPending.selector);
  const clickedAt = new Date().toISOString();
  await row.locator(UI.confirmAccess.selector).click();
  let error = '';
  await waitUntil(async () => {
    error = await visibleAccessError(card);
    if (error) return true;
    if ((await row.count()) !== 0 || !(await notice.isVisible())) return false;
    return ((await notice.textContent()) ?? '').trim() === ACCESS_SHARED_NOTICE && (await refresh.isEnabled());
  }, timeout, `the holder confirmation for ${recipientNpub.slice(0, 16)}…`)
    .catch(() => { throw new Error('holder confirmation did not complete within the bound (row, notice or busy state unchanged)'); });
  if (error) throw new Error(`holder confirmation reported: ${error}`);
  const path = `/api/v4/flightdeck-pg/workspaces/${workspaceId}/encryption/grants`;
  const grants = holder.responses.filter((r) => r.at >= clickedAt && r.method === 'POST' && new URL(r.url).pathname === path);
  if (!grants.length || grants.some((r) => r.status < 200 || r.status >= 300)) {
    throw new Error(`holder confirmation was not acknowledged by Tower (grant POST statuses: ${grants.map((r) => r.status).join(',') || 'none'})`);
  }
  return `holder confirmed ${recipientNpub.slice(0, 16)}… (${grants.length} grant POST 2xx)`;
}

/**
 * After a holder confirms: the join banner's Check access while it is still shown (pending invite in this tab),
 * otherwise Settings > Encryption Check access for the selected workspace. Both are normal controls.
 */
export async function checkAccessAfterGrant(profile: Profile): Promise<'banner' | 'settings'> {
  const banner = profile.page.locator(`${UI.checkAccess.selector}:visible`).first();
  if (await banner.count()) {
    // The banner hides only when access is current (the pending invite is cleared); an error stays in the banner.
    await banner.click();
    const joinBanner = $(profile, 'joinBanner').first();
    await waitUntil(async () => !(await joinBanner.isVisible()) || Boolean(await visibleAccessError(joinBanner)), 30_000, `the banner Check access result for ${profile.name}`)
      .catch(() => { throw new Error('banner Check access: access did not become current within the bound (still waiting)'); });
    const error = await visibleAccessError(joinBanner);
    if (error) throw new Error(`Check access reported: ${error}`);
    await finishManualSync(profile, { required: true });
    return 'banner';
  }
  await syncAndAwaitState(profile);
  return 'settings';
}

/** Opens an avatar-menu entry: the menu is opened first when the entry is hidden. */
async function clickAvatarEntry(profile: Profile, key: UiKey) {
  const entry = profile.page.locator(`${UI[key].selector}:visible`).first();
  if (!(await entry.count())) await $(profile, 'avatarMenu').first().click();
  await profile.page.locator(`${UI[key].selector}:visible`).first().click();
}

/**
 * Harness 44: the Connect modal (e.g. 'Choose or create a workspace' shown to C after the M1.7 account switch, M1-32) is opaque and covers the avatar
 * menu. When it is visible, close it through its normal × (connectClose -> closeConnectModal), the same control revealInviteLanding uses: ONE click,
 * then it must be hidden within the bound and must not be visible again right after. No retry, force, unhide or state write; a modal the app keeps
 * open (closeConnectModal is a no-op while connecting/listing/creating) or reopens fails with that reason.
 */
export async function closeConnectModalIfShown(profile: Profile, timeout = 15_000): Promise<boolean> {
  const close = profile.page.locator(`${UI.connectClose.selector}:visible`);
  if (!(await close.count())) return false;
  await close.first().click({ timeout });
  await close.first().waitFor({ state: 'hidden', timeout }).catch(() => { throw new Error('Connect modal stayed open after its normal close'); });
  if (await close.count()) throw new Error('Connect modal visible again right after its normal close');
  return true;
}

/**
 * Log out through the avatar menu, its only normal control (M1-28: the hidden menu entry was clicked directly and timed out). Leaves an open
 * thread and a visible Connect modal first (both cover the avatar), then waits for the app's signed-out state, not the click alone: the sign-in
 * button visible and enabled AND the persisted auto-login cleared. Bounded, no retry. An opaque workspace access gate covering the avatar is not
 * handled here (pass it first, normally).
 */
export async function logout(profile: Profile, timeout = 30_000) {
  await closeOpenThread(profile);
  await closeConnectModalIfShown(profile);
  await clickAvatarEntry(profile, 'logout');
  const button = $(profile, 'loginExtension').first();
  let last = { button: 'hidden', persisted: true };
  for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
    const shown = await button.isVisible().catch(() => false);
    const enabled = shown && await button.isEnabled().catch(() => false);
    const persisted = await profile.page.evaluate((k) => localStorage.getItem(k.method) !== null || localStorage.getItem(k.pubkey) !== null, AUTO_LOGIN_KEYS).catch(() => true);
    last = { button: !shown ? 'hidden' : enabled ? 'enabled' : 'disabled', persisted };
    if (enabled && !persisted) return;
    await profile.page.waitForTimeout(100);
  }
  throw new Error(`logout did not reach the signed-out state within ${timeout} ms: ${JSON.stringify(last)}`);
}

/** Manage Workspace through whichever normal opener is visible (sidebar option or avatar menu). */
export async function openManageWorkspace(profile: Profile) {
  await clickAvatarEntry(profile, 'manageWorkspace');
}

/** Settings > Encryption, reached through the normal Manage Workspace path. */
/** Visible access-gate state only (hidden sections never count). */
async function accessGateState(profile: Profile): Promise<{ step: 'none' | 'review' | 'loading' | 'error'; heading: string; detail: string; choices: number }> {
  const gate = `${UI.accessGate.selector}:visible`;
  if (!(await profile.page.locator(gate).count())) return { step: 'none', heading: '', detail: '', choices: 0 };
  const text = async (selector: string) => ((await profile.page.locator(selector).first().innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
  const choices = await profile.page.locator(`${gate} ${UI.accessGateChoice.selector}:visible`).count();
  if (await profile.page.locator(`${gate} ${UI.accessGateErrorConnect.selector}:visible`).count()) {
    return { step: 'error', heading: await text(`${gate} section:visible h2`), detail: await text(`${gate} section:visible .workspace-access-top p:not(.connect-modal-eyebrow)`), choices };
  }
  if (await profile.page.locator(`${gate} ${UI.accessGateContinue.selector}:visible`).count()) return { step: 'review', heading: await text(`${gate} section:visible h2`), detail: '', choices };
  return { step: 'loading', heading: '', detail: '', choices };
}

/**
 * The normal access gate. With `workspaceId` (restore) it chooses that exact row, then Continue. Without it, Continue
 * only when the gate lists exactly one workspace; several -> fail (never picks one). A visible error step fails with its text.
 */
export async function passAccessGate(profile: Profile, appearTimeout = 0, workspaceId?: string) {
  const gate = profile.page.locator(`${UI.accessGate.selector}:visible`);
  if (appearTimeout) await gate.first().waitFor({ state: 'visible', timeout: appearTimeout }).catch(() => {});
  let state = await accessGateState(profile);
  if (state.step === 'none') return;
  if (state.step === 'review') {
    if (workspaceId) {
      const row = profile.page.locator(`${UI.accessGate.selector}:visible ${UI.accessGateChoice.selector}[data-workspace-id="${workspaceId}"]`);
      if ((await row.count()) !== 1) throw new Error(`access gate: no single row for workspace ${workspaceId} (${state.choices} listed)`);
      await row.click();
    } else if (state.choices !== 1) {
      throw new Error(`access gate lists ${state.choices} workspaces and no exact workspace was requested ("${state.heading}")`);
    }
    await profile.page.locator(`${UI.accessGate.selector}:visible ${UI.accessGateContinue.selector}`).click();
  }
  for (const deadline = Date.now() + 120_000; Date.now() < deadline;) {
    state = await accessGateState(profile);
    if (state.step === 'none') return;
    if (state.step === 'error') throw new Error(`access gate error: ${state.heading}${state.detail ? ` — ${state.detail}` : ''}`);
    await profile.page.waitForTimeout(500);
  }
  throw new Error(`access gate did not close (visible step ${state.step})`);
}

export async function openPanel(profile: Profile) {
  await passAccessGate(profile);
  // An open thread view (e.g. after a thread mention) covers the shell and the avatar menu: leave it normally first.
  await closeOpenThread(profile);
  if (!(await $(profile, 'accessCard').isVisible())) {
    if (!(await $(profile, 'settingsTabEncryption').isVisible())) await openManageWorkspace(profile);
    await $(profile, 'settingsTabEncryption').click();
  }
  await visible(profile, 'accessCard');
}


/** Deck home (where New thread lives): passes the access gate, then the Deck nav (Chat nav is often disabled). */
export async function backToWorkspace(profile: Profile) {
  await passAccessGate(profile);
  if (await $(profile, 'newThread').first().isVisible()) return;
  await $(profile, 'navDeck').first().click();
  await $(profile, 'newThread').first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => {
    throw new Error('the Deck (New thread) did not appear after the Deck nav button');
  });
}

/** A new-thread send opens the thread view over the shell; leave it through its normal close button before navigating. */
async function closeOpenThread(profile: Profile) {
  const close = profile.page.locator(`${UI.threadClose.selector}:visible`).first();
  if (!(await close.count())) return;
  await close.click();
  await profile.page.locator('.chat-thread-modal-backdrop:visible').first().waitFor({ state: 'hidden', timeout: 15_000 });
}

/** Tasks view (task create bar and task rows). */
export async function goTasks(profile: Profile) {
  await passAccessGate(profile);
  await closeOpenThread(profile);
  // An open task detail hides the board and its create bar: leave it through the detail's own Back button
  // (returnFromTaskDetail: history-back to its origin route, else Tasks), then continue with the normal Tasks nav.
  if (await profile.page.locator(`${UI.taskBack.selector}:visible`).count()) await leaveTaskDetail(profile);
  if (await $(profile, 'newTask').first().isVisible()) return expandCollapsedTaskLanes(profile);
  await $(profile, 'navTasks').first().click();
  await $(profile, 'newTask').first().waitFor({ state: 'visible', timeout: 30_000 });
  await expandCollapsedTaskLanes(profile);
}

/**
 * Leaves an open task detail through its normal Back control (returnFromTaskDetail -> closeTaskDetail, which also clears
 * the app's task selection) and requires the detail to be gone. A detail left open, or merely hidden by switching section,
 * keeps the selection and the app re-opens that detail over the board on the next Tasks visit.
 */
export async function leaveTaskDetail(profile: Profile, timeout = 30_000) {
  const back = profile.page.locator(`${UI.taskBack.selector}:visible`).first();
  await back.waitFor({ state: 'visible', timeout }).catch(() => { throw new Error('task detail: no visible Back control to leave it'); });
  await back.click({ timeout });
  await profile.page.locator('.task-detail-panel').filter({ visible: true }).first().waitFor({ state: 'hidden', timeout })
    .catch(() => { throw new Error('task detail stayed open after its Back control'); });
}

/** Kanban lanes may be collapsed (new tasks land in Backlog): open each through its header so task rows are visible. */
export async function expandCollapsedTaskLanes(profile: Profile) {
  for (let i = 0; i < 8; i += 1) {
    const title = profile.page.locator(`${UI.taskLaneCollapsedTitle.selector}:visible`).first();
    if (!(await title.count())) return;
    await title.click().catch(async (error: Error) => {
      // Diagnostic only (no retry): a task detail that re-opened over the board removes the lanes mid-click.
      if (await profile.page.locator('.task-detail-panel').filter({ visible: true }).count()) {
        throw new Error('task lanes: a task detail re-opened over the board during lane expansion (leftover task selection)');
      }
      throw error;
    });
  }
  throw new Error('task lanes stayed collapsed after their header toggles');
}

/** Artefacts view (documents). */
export async function goDocs(profile: Profile) {
  await passAccessGate(profile);
  await closeOpenThread(profile);
  if (await $(profile, 'newDocument').first().isVisible()) return;
  await $(profile, 'navDocs').first().click();
  await $(profile, 'newDocument').first().waitFor({ state: 'visible', timeout: 30_000 });
}

/** Bounded wait on an observable condition (never a fixed sleep on a race window). */
export async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    if (await condition()) return;
    await Bun.sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * The manual full sync that a SUCCESSFUL Check access starts (syncE1Access -> syncNow) shows the "Full workspace sync" modal,
 * which stays open after completion and intercepts every click. Close it through its normal × only after a clean completion:
 * the visible label reads "Full sync complete.", no visible sync error and no family row in error. An error or any other
 * terminal state fails WITHOUT closing (the modal stays for evidence); a busy modal is waited on (bounded), never hidden.
 * `required`: the caller knows access succeeded, so the modal must appear; otherwise its absence returns 'none'.
 */
export async function finishManualSync(profile: Profile, options: { required?: boolean; appearTimeout?: number; doneTimeout?: number } = {}): Promise<'closed' | 'none'> {
  const { required = false, appearTimeout = 10_000, doneTimeout = 120_000 } = options;
  const overlay = profile.page.locator(UI.syncModal.selector).filter({ visible: true }).first();
  if (!(await overlay.waitFor({ state: 'visible', timeout: appearTimeout }).then(() => true, () => false))) {
    if (required) throw new Error('Check access succeeded but the manual sync modal did not appear within the bound');
    return 'none';
  }
  const close = profile.page.locator(UI.syncModalClose.selector).filter({ visible: true }).first();
  await close.waitFor({ state: 'visible', timeout: doneTimeout }).catch(() => { throw new Error('manual sync did not reach a terminal phase within the bound'); });
  const label = ((await overlay.locator('.sync-progress-modal-copy').first().textContent().catch(() => '')) ?? '').trim();
  const errorShown = (await overlay.locator('.sync-error-text').filter({ visible: true }).count()) > 0;
  const failedFamilies = await overlay.locator('.sync-progress-family-row[data-status="error"]').count();
  if (label !== 'Full sync complete.' || errorShown || failedFamilies) {
    throw new Error(`manual sync did not complete cleanly (label "${label || 'none'}", ${errorShown ? 'sync error shown' : 'no sync error'}, ${failedFamilies} failed families); modal left open`);
  }
  await close.click();
  await overlay.waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => { throw new Error('manual sync modal stayed open after its close'); });
  return 'closed';
}

/** Visible encryption error text in a container (app copy only: e1PanelError / e1SecurityAlert). */
async function visibleAccessError(scope: Locator): Promise<string> {
  const alert = scope.locator('p.access-alert-error[role="alert"]').filter({ visible: true }).first();
  return (await alert.count()) ? ((await alert.textContent().catch(() => '')) ?? '').trim() : '';
}

/**
 * A normal Check access click whose outcome is not asserted (e.g. a removed member's denied re-check): when a manual sync
 * does start it must still finish cleanly and is closed; when none starts, nothing else happens.
 */
export async function clickSyncControl(profile: Profile, key: 'sync' | 'checkAccess') {
  await $(profile, key).first().click();
  return finishManualSync(profile);
}

export const CURRENT_KEY_NOTICE = 'This device holds the current workspace key.';

/**
 * Settings > Encryption Check access, then a fresh encryption-state response (policy generation evidence) and the card's
 * result: an error is reported verbatim; "holds the current workspace key" means syncNow started the manual sync, which must
 * finish cleanly and is closed; any other result returns without a modal (no success path).
 */
export async function syncAndAwaitState(profile: Profile): Promise<string> {
  const before = profile.stateBodies.length;
  await openPanel(profile);
  await $(profile, 'sync').click();
  await waitUntil(() => profile.stateBodies.length > before, 30_000, `a fresh encryption state response for ${profile.name}`);
  const card = $(profile, 'accessCard').first();
  const notice = $(profile, 'notice').filter({ visible: true }).first();
  await waitUntil(async () => Boolean(await visibleAccessError(card)) || (await notice.count()) > 0, 30_000, `a Check access result for ${profile.name}`);
  const error = await visibleAccessError(card);
  if (error) throw new Error(`Check access reported: ${error}`);
  const result = ((await notice.textContent().catch(() => '')) ?? '').trim();
  if (result === CURRENT_KEY_NOTICE) await finishManualSync(profile, { required: true });
  return result;
}

/** Members list (admins): Manage Workspace -> Groups & Members -> members sub-tab. */
export async function openMembers(profile: Profile) {
  await passAccessGate(profile);
  await closeOpenThread(profile);
  if (!(await $(profile, 'membersTab').isVisible())) {
    if (!(await $(profile, 'groupsMembersTab').isVisible())) await openManageWorkspace(profile);
    await $(profile, 'groupsMembersTab').click();
  }
  await $(profile, 'membersTab').click();
}

/** Normal removal flow: Remove -> Preview removal -> type the member's full npub -> confirm; waits until the row is gone. */
export async function removeMember(profile: Profile, memberNpub: string) {
  await openMembers(profile);
  const row = profile.page.locator(`${UI.memberRemove.selector}[data-member-npub="${memberNpub}"]`);
  await row.click();
  await visible(profile, 'memberAdmin');
  await $(profile, 'memberRemovePreview').click();
  await $(profile, 'memberRemoveNpub').fill(memberNpub);
  const clickedAt = new Date().toISOString();
  await $(profile, 'memberRemoveConfirm').click();
  await row.waitFor({ state: 'detached', timeout: 60_000 });
  // The removal must have been confirmed by Tower, not just hidden in the UI.
  if (!profile.responses.some((r) => r.at >= clickedAt && r.method === 'POST' && /\/members\/[^/]+\/remove(\?|$)/.test(new URL(r.url).pathname) && r.status >= 200 && r.status < 300)) {
    throw new Error('member removal was not confirmed by a successful Tower response');
  }
  return clickedAt;
}

/** Task description as rendered in the task detail (opened through the task row). */
export async function expectTaskBody(profile: Profile, taskTitle: string, text: string, timeout = 60_000) {
  await goTasks(profile);
  await visibleVerifiedRecord(profile, taskTitle).first().click();
  await profile.page.locator('.task-description-section').filter({ hasText: text }).first().waitFor({ state: 'visible', timeout });
  await leaveTaskDetail(profile); // a read helper never leaves the task selected
}

/** Document body as rendered in the open document (viewer or editor), opened through the document row. */
/**
 * Documents carry their E1 markers on the open document's header (.doc-editor-header), while the title is the separate
 * visible H1 and list rows carry no markers. Verified-rendered = a VISIBLE verified header by the author with the EXPECTED
 * record id (when given) AND the exact visible title. Returns the header's record id (captured by the creator).
 */
export async function expectDocRendered(profile: Profile, docTitle: string, npub?: string, timeout = 60_000, expectedDocId?: string): Promise<string> {
  const author = npub ? `[data-author-npub="${npub}"]` : '';
  const id = expectedDocId ? `[data-record-id="${expectedDocId}"]` : '';
  const header = profile.page.locator(`${UI.docHeader.selector}[data-e1-state="verified"]${author}${id}`).filter({ visible: true }).first();
  await header.waitFor({ state: 'visible', timeout });
  const escaped = docTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await profile.page.locator(UI.docTitleDisplay.selector).filter({ visible: true }).filter({ hasText: new RegExp(`^\\s*${escaped}\\s*$`) }).first().waitFor({ state: 'visible', timeout });
  const recordId = (await header.getAttribute('data-record-id')) ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(recordId)) throw new Error('verified document header exposes no record id');
  return recordId;
}

/**
 * Opens the document through its Docs list row (normal click), THEN verifies the header id/author, the exact title and body.
 * With a known document id the row is selected by its public identity (type document + exact record id): an encrypted
 * document's list title is decrypted only once it is opened, so it cannot be the selector. The list row is never trusted for
 * content; only the opened, verified header, title and body count. Without an id, the single row with the exact title.
 */
export async function expectDocBody(profile: Profile, docTitle: string, text: string, timeout = 60_000, expectedDocId?: string, npub?: string) {
  await goDocs(profile);
  let rows;
  if (expectedDocId) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(expectedDocId)) throw new Error('expectDocBody needs the document UUID');
    rows = profile.page.locator(`${UI.docListRow.selector}[data-doc-row-id="${expectedDocId}"]`).filter({ visible: true });
    await rows.first().waitFor({ state: 'visible', timeout }).catch(async () => {
      throw new Error(`document list: no visible document row ${expectedDocId} (${await profile.page.locator(UI.docListRow.selector).filter({ visible: true }).count()} document rows visible)`);
    });
  } else {
    rows = profile.page.locator(`${UI.docListItem.selector}:visible`).filter({ hasText: docTitle });
    await rows.first().waitFor({ state: 'visible', timeout });
  }
  const count = await rows.count();
  if (count !== 1) throw new Error(`document list: expected exactly one visible row for the ${expectedDocId ? `document ${expectedDocId}` : 'title'}, found ${count}`);
  await rows.first().click();
  await expectDocRendered(profile, docTitle, npub, timeout, expectedDocId);
  await profile.page.locator('[data-testid="doc-body-input"], .doc-preview-surface, .doc-rich-editor').filter({ hasText: text }).first().waitFor({ state: 'visible', timeout });
}

export async function sendMessage(profile: Profile, text: string) {
  await backToWorkspace(profile);
  // A message is a new Deck thread unless a composer is already open.
  if (!(await $(profile, 'composer').first().isVisible())) {
    await $(profile, 'newThread').first().click();
    const context = profile.page.locator(`${UI.writeContext.selector}:visible`);
    await $(profile, 'composer').first().or(context.first()).waitFor({ state: 'visible', timeout: 30_000 });
    if (await context.count()) await chooseOnlyWriteContext(profile);
    await $(profile, 'composer').first().waitFor({ state: 'visible', timeout: 30_000 });
  }
  await $(profile, 'composer').first().fill(text);
  await $(profile, 'composer').first().press('Enter');
}

/** The single real option of a thread-location select; zero or several fail with the count (the driver never guesses). */
export function onlyWriteContextOption(values: readonly string[], what: string): string {
  const real = values.filter((value) => value !== '');
  if (real.length !== 1) throw new Error(`thread location: expected exactly one ${what}, found ${real.length}`);
  return real[0]!;
}

/** The thread-location modal: picks the single scope and its single writable channel; any other count fails (never guesses). */
async function chooseOnlyWriteContext(profile: Profile) {
  const pick = async (key: 'writeContextScope' | 'writeContextChannel', what: string) => {
    const select = $(profile, key).first();
    const options = select.locator('option:not([value=""])');
    await options.first().waitFor({ state: 'attached', timeout: 15_000 }).catch(() => {});
    await select.selectOption(onlyWriteContextOption(await options.evaluateAll((els) => els.map((el) => (el as HTMLOptionElement).value)), what));
  };
  // The scope field is shown only for Deck threads; tasks/documents ask for the channel alone.
  if (await $(profile, 'writeContextScope').first().isVisible()) await pick('writeContextScope', 'scope');
  await pick('writeContextChannel', 'writable channel');
  await $(profile, 'writeContextContinue').click();
  await profile.page.locator(`${UI.writeContext.selector}:visible`).first().waitFor({ state: 'hidden', timeout: 30_000 });
}

/** After a create action: complete the normal "Choose where to create" chooser when it appears (single option only). */
export async function completeWriteContextIfShown(profile: Profile, appearTimeout = 5_000) {
  const context = profile.page.locator(`${UI.writeContext.selector}:visible`).first();
  await context.waitFor({ state: 'visible', timeout: appearTimeout }).catch(() => {});
  if (await context.count()) await chooseOnlyWriteContext(profile);
}

/**
 * New-document modal: Submit stays disabled until title, scope and (PG) channel are set. When it is disabled, choose the
 * single real option in each visible combobox (open via its toggle, select via the option's normal mousedown); several
 * or none -> fail with the count. Then Submit must be enabled.
 */
export async function completeNewDocContextIfNeeded(profile: Profile) {
  const submit = $(profile, 'newDocSubmit');
  if (await submit.isEnabled()) return;
  for (const [key, what] of [['newDocScopeToggle', 'scope'], ['newDocChannelToggle', 'channel']] as const) {
    const toggle = profile.page.locator(`${UI[key].selector}:visible`).first();
    if (!(await toggle.count())) continue;
    await toggle.click();
    const options = profile.page.locator(`.new-doc-combobox:has(${UI[key].selector}) ${UI.newDocOption.selector}:visible`);
    await options.first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
    const count = await options.count();
    if (count !== 1) throw new Error(`new document: expected exactly one ${what} option, found ${count}`);
    await options.first().click();
  }
  await profile.page.waitForFunction((sel) => !(document.querySelector(sel) as HTMLButtonElement | null)?.disabled, UI.newDocSubmit.selector, { timeout: 10_000 })
    .catch(() => { throw new Error('new document: Submit still disabled after choosing scope and channel'); });
}

/** Task description: Edit description -> type -> Save (no blur/Enter commit). */
/** Read-only view of the app's task editor model (Alpine store 'chat'; web app.js editTaskDescription / mountTaskRichDescriptionEditor). Never written. */
type TaskEditorModel = { editingId: string | null; richRecordId: string | null; loadState: string | null; entryPending: boolean; descriptionEditing: boolean; detailEditing: boolean; description: string | null; dirty: boolean };
const taskEditorModel = (profile: Profile): Promise<TaskEditorModel> => profile.page.evaluate(() => {
  const c: any = (window as any).Alpine?.store?.('chat');
  return {
    editingId: c?.editingTask?.record_id ?? null, richRecordId: c?.taskRichDescriptionRecordId ?? null, loadState: c?.taskRichDescriptionLoadState ?? null,
    entryPending: Boolean(c?.taskDescriptionEntryPending), descriptionEditing: Boolean(c?.taskDescriptionEditing),
    detailEditing: Boolean(typeof c?.isTaskDetailEditing === 'function' && c.isTaskDetailEditing()), description: typeof c?.editingTask?.description === 'string' ? c.editingTask.description : null,
    dirty: Boolean(c?.taskDraftDirty),
  };
});

/**
 * Task description edit pinned to the chosen row (harness 41; M1-29 symptom: Save never appeared after the fill; per the c872 audit the cause is a
 * product late create-ack reset (WEB42), which this does NOT fix or hide: the post-fill checks fail instead). The record id comes from the
 * chosen visible verified row; ONE Edit description click; ONE fill only after the app's editor is ready FOR THAT RECORD (editingTask and
 * the rich editor bound to it, load 'ready', entry finished, description and detail editing, one visible contenteditable editor). After the
 * fill the app must have registered it (editingTask.description = the text, draft dirty, Save visible and enabled) before the ONE Save;
 * otherwise it fails bounded, never refilling or clicking a hidden Save. Errors carry guard booleans/states only, never text.
 */
export async function editTaskDescription(profile: Profile, taskTitle: string, text: string, timeout = 30_000) {
  await goTasks(profile);
  const row = visibleVerifiedRecord(profile, taskTitle).first();
  const recordId = await row.getAttribute('data-record-id', { timeout });
  if (!recordId || !/^[0-9a-f-]{36}$/i.test(recordId)) throw new Error('task edit: the chosen task row has no record id');
  await row.click();
  let model = await taskEditorModel(profile);
  await waitUntil(async () => (model = await taskEditorModel(profile)).editingId === recordId, timeout, 'the chosen task detail')
    .catch(() => { throw new Error(`task edit: the open detail is not the chosen record (detail open: ${model.editingId !== null})`); });
  await $(profile, 'taskDescriptionEdit').filter({ visible: true }).first().click({ timeout });
  const editor = $(profile, 'taskDescriptionEditor').filter({ visible: true });
  let guards: Record<string, boolean> = {};
  await waitUntil(async () => {
    model = await taskEditorModel(profile);
    if (model.editingId !== recordId) throw new Error('task edit: the detail switched away from the chosen record before the editor was ready');
    if (model.loadState === 'error') throw new Error('task edit: the description editor failed to load');
    const editors = await editor.count();
    guards = {
      recordBound: model.richRecordId === recordId, loaded: model.loadState === 'ready', entryDone: !model.entryPending,
      editing: model.descriptionEditing && model.detailEditing, oneEditor: editors === 1,
      editable: editors === 1 && (await editor.first().getAttribute('contenteditable')) === 'true',
    };
    return Object.values(guards).every(Boolean);
  }, timeout, 'the task description editor').catch((error: Error) => {
    if (error.message.startsWith('task edit:')) throw error;
    throw new Error(`task edit: description editor not ready ${JSON.stringify(guards)}`);
  });
  await editor.first().fill(text);
  const save = $(profile, 'taskSave').filter({ visible: true });
  let registered: Record<string, boolean> = {};
  await waitUntil(async () => {
    model = await taskEditorModel(profile);
    const saves = await save.count();
    registered = {
      sameRecord: model.editingId === recordId, descriptionMatches: (model.description ?? '').trim() === text.trim(), dirty: model.dirty,
      saveVisible: saves === 1, saveEnabled: saves === 1 && (await save.first().isEnabled()),
    };
    return Object.values(registered).every(Boolean);
  }, timeout, 'the task description input').catch(() => { throw new Error(`task edit: description input not registered ${JSON.stringify(registered)}`); });
  await save.first().click();
  await $(profile, 'taskSave').waitFor({ state: 'hidden', timeout: 30_000 });
  await leaveTaskDetail(profile); // after the save completed: clear the selection through the normal Back
}

/** Document body: mode chip (enter edit, takes the lease) -> type -> mode chip (save and exit). */
/**
 * Document body edit through the normal mode chip, state-aware: wait for a terminal access state (never decide while
 * 'acquiring'); the chip is clicked only from 'ready' (a new or resumed document is already editing, and a chip click
 * there would save and exit). Then wait for the held
 * edit state AND an editable mode ('rich' or 'block'; the 'preview' surface and its placeholder are not ready).
 * Rich: fill the editor. Block: the "Start writing…" placeholder (empty doc) or its single existing block (several ->
 * fail), type into the block textarea and commit (Ctrl+Enter). Then the chip saves and exits.
 */
export async function editDocumentBody(profile: Profile, text: string) {
  const docState = () => profile.page.evaluate(() => { const c: any = (window as any).Alpine?.store?.('chat'); return { access: c?.docEditAccessState ?? null, mode: c?.docEditorMode ?? null }; });
  // Harness 42: the open document is pinned before any chip click; every later wait requires the same selected document.
  const docId = await selectedDocId(profile);
  if (!docId) throw new Error('document edit: no selected document id');
  // Decide only on a TERMINAL access state: the chip is disabled while 'acquiring' and Playwright's click waits for it to
  // enable, so clicking during an in-flight acquire would land in the 'editing' branch (save and exit).
  await profile.page.waitForFunction(() => (window as any).Alpine?.store?.('chat')?.docEditAccessState !== 'acquiring', null, { timeout: 30_000 })
    .catch(() => { throw new Error('document edit access still acquiring after 30s'); });
  const first = await docState();
  const alreadyEditable = first.access === 'editing' && (first.mode === 'rich' || first.mode === 'block');
  if (!alreadyEditable) {
    if (first.access === 'editing') { /* editing but still preview: wait below for the mode, never click (would save and exit) */ }
    else if (first.access === 'ready') await $(profile, 'docModeChip').first().click();
    else throw new Error(`document not editable from access state ${first.access} (mode ${first.mode})`);
  }
  await profile.page.waitForFunction(() => { const c: any = (window as any).Alpine?.store?.('chat');
    return c?.docEditAccessState === 'editing' && (c?.docEditorMode === 'rich' || c?.docEditorMode === 'block'); }, null, { timeout: 30_000 })
    .catch(async () => { const st = await docState().catch(() => null); throw new Error(`document not editable (edit lease not held or editor not ready): ${JSON.stringify(st)}`); });
  const { mode } = await docState();
  if (mode === 'rich') {
    // Actual rich mount readiness: still editing, rich load state 'ready', visible editable ProseMirror (not a mounting/preview surface).
    await profile.page.waitForFunction(() => { const c: any = (window as any).Alpine?.store?.('chat'); const pm = document.querySelector('[data-testid="doc-body-input"] .ProseMirror') as HTMLElement | null;
      return c?.docEditAccessState === 'editing' && c?.docEditorMode === 'rich' && c?.docRichEditorLoadState === 'ready' && !!pm && pm.getBoundingClientRect().height > 0 && pm.getAttribute('contenteditable') === 'true'; }, null, { timeout: 30_000 })
      .catch(async () => { const st = await docState().catch(() => null); throw new Error(`rich editor not ready for input: ${JSON.stringify(st)}`); });
    const rich = profile.page.locator(`${UI.docEditor.selector}:visible`).first();
    await rich.fill(text);
  } else {
    const placeholder = profile.page.locator(`${UI.docBlockPlaceholder.selector}:visible`).first();
    const blocks = profile.page.locator(`${UI.docBlock.selector}:visible`);
    await placeholder.or(blocks.first()).waitFor({ state: 'visible', timeout: 30_000 });
    if (await placeholder.count()) await placeholder.click();
    else {
      const count = await blocks.count();
      if (count !== 1) throw new Error(`document body: expected exactly one existing block, found ${count}`);
      await blocks.first().click();
    }
    const editor = profile.page.locator(`${UI.docBlockEditor.selector}:visible`).first();
    await editor.waitFor({ state: 'visible', timeout: 15_000 });
    await editor.fill(text);
    await editor.press('Control+Enter');
    await editor.waitFor({ state: 'hidden', timeout: 15_000 });
  }
  await awaitDocInputRegistered(profile, docId, mode, text);
  const clickedAt = new Date().toISOString();
  await $(profile, 'docModeChip').first().click();
  await awaitDocSaveExit(profile, docId, clickedAt);
}

const selectedDocId = async (profile: Profile): Promise<string | null> => {
  const id = await profile.page.evaluate(() => (window as any).Alpine?.store?.('chat')?.selectedDocId ?? null);
  return typeof id === 'string' && UUID_RE.test(id) ? id : null;
};

/** Read-only document save state (Alpine store 'chat'; web be922b7 docs-manager saveAndExitSelectedDocEditMode). Enums/booleans only, never content. */
type DocSaveModel = { docId: string | null; access: string | null; autosave: string | null; localDraft: boolean; dirty: boolean; draftChoice: boolean; readSaved: boolean; recovery: boolean; error: boolean; accessMessage: boolean };
const docSaveModel = (profile: Profile): Promise<DocSaveModel> => profile.page.evaluate(() => {
  const c: any = (window as any).Alpine?.store?.('chat');
  const en = (v: unknown) => (typeof v === 'string' && /^[a-z_:-]{0,32}$/i.test(v) ? v : null);
  return { docId: typeof c?.selectedDocId === 'string' ? c.selectedDocId : null, access: en(c?.docEditAccessState), autosave: en(c?.docAutosaveState),
    localDraft: Boolean(c?.docLocalDraft), dirty: Boolean(c?.docEditDraftDirty), draftChoice: Boolean(c?.docDraftChoice), readSaved: Boolean(c?.docDraftReadSaved),
    recovery: Boolean(c?.docRecovery), error: Boolean(c?.error), accessMessage: Boolean(c?.docEditAccessMessage) };
});

/**
 * Before the save chip: the typed body must be registered by the app for the pinned document (draft dirty; rich: the visible editor holds
 * exactly the text; block: a visible block holds it). Bounded; booleans only in the error.
 */
async function awaitDocInputRegistered(profile: Profile, docId: string, mode: string | null, text: string, timeout = 15_000) {
  let guards: Record<string, boolean> = {};
  await waitUntil(async () => {
    const m = await docSaveModel(profile);
    const shown = mode === 'rich'
      ? ((await profile.page.locator(`${UI.docEditor.selector}:visible`).first().textContent().catch(() => '')) ?? '').trim() === text.trim()
      : (await profile.page.locator(`${UI.docBlock.selector}:visible`).filter({ hasText: text }).count()) === 1;
    guards = { sameDoc: m.docId === docId, editing: m.access === 'editing', dirty: m.dirty, textShown: shown };
    return Object.values(guards).every(Boolean);
  }, timeout, 'the document input').catch(() => { throw new Error(`document edit: input not registered before save ${JSON.stringify(guards)}`); });
}

/**
 * The save chip's click returns before saveAndExitSelectedDocEditMode finishes (persist draft -> save/PATCH -> release lease -> access 'ready').
 * M1-30: the caller navigated while that was pending. Settled (bounded 15 s, as the warm rev3 probe) only when, after the click: a 2xx PATCH of
 * exactly this document, then a 2xx lease release in this workspace at/after that PATCH, the same document still selected, access 'ready',
 * autosave 'saved', no local draft, not dirty, no draft choice / read-saved / recovery, and the chip visible and enabled. Fails at once on any
 * non-2xx for this document, storage or edit leases, a store error, autosave 'error', recovery, a draft choice, a blocked/conflict/recovery/
 * offline access state, an access message, or another document selected. No retry, force, state write or draft dismissal.
 */
export async function awaitDocSaveExit(profile: Profile, docId: string, clickedAt: string, timeout = 15_000) {
  const ok = (r: { status: number }) => r.status >= 200 && r.status < 300;
  const path = (r: { url: string }) => new URL(r.url).pathname;
  const isDocPatch = (r: { method: string; url: string }) => r.method === 'PATCH' && path(r).endsWith(`/docs/${docId}`);
  const relevant = (r: { url: string }) => path(r).includes(`/docs/${docId}`) || path(r).includes('/storage/') || path(r).includes('/edit-leases');
  const redact = (r: { url: string }) => path(r).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id').replace(/^.*\/workspaces\/:id/, '');
  const chip = $(profile, 'docModeChip').filter({ visible: true });
  const deadline = Date.now() + timeout;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const after = profile.responses.filter((r) => r.at >= clickedAt);
    const bad = after.filter((r) => relevant(r) && !ok(r));
    if (bad.length) throw new Error(`document save failed: ${bad.map((r) => `${r.status} ${r.method} ${redact(r)}`).join(', ')}`);
    const m = await docSaveModel(profile);
    if (m.docId !== docId) throw new Error('document save: another document was selected before the save completed');
    if (m.draftChoice || m.readSaved) throw new Error('document save: a local draft choice is shown (the body was not saved)');
    if (m.error || m.autosave === 'error' || m.recovery) throw new Error('document save: save error or recovery state shown');
    if (['blocked', 'conflict', 'recovery', 'recovery_available', 'offline'].includes(m.access ?? '')) throw new Error(`document save: edit access ${m.access}`);
    if (m.accessMessage) throw new Error('document save: edit access message shown (blocked or unsaved)');
    const patch = after.find((r) => isDocPatch(r) && ok(r));
    const workspace = patch ? path(patch).split('/docs/')[0] : null;
    const release = patch ? after.find((r) => r.at >= patch.at && r.method === 'POST' && ok(r) && path(r).startsWith(`${workspace}/edit-leases/`) && path(r).endsWith('/release')) : undefined;
    const chipReady = (await chip.count()) === 1 && (await chip.first().isEnabled().catch(() => false));
    last = { patch: Boolean(patch), release: Boolean(release), access: m.access, autosave: m.autosave, localDraft: m.localDraft, dirty: m.dirty, chipReady };
    if (patch && release && m.access === 'ready' && m.autosave === 'saved' && !m.localDraft && !m.dirty && chipReady) return;
    await profile.page.waitForTimeout(250);
  }
  throw new Error(`document save-and-exit did not complete within ${Math.round(timeout / 1000)}s ${JSON.stringify(last)}`);
}

export async function expectStatus(profile: Profile, text: string, timeout = 60_000) {
  await profile.page.locator(`${UI.status.selector}:text-is("${text}")`).waitFor({ state: 'visible', timeout });
}

/** A record the UI rendered as verified, authored by `npub`, containing `text`. */
export function verifiedRecord(profile: Profile, text: string, npub?: string) {
  const author = npub ? `[data-author-npub="${npub}"]` : '';
  return profile.page.locator(`[data-e1-state="verified"]${author}`).filter({ hasText: text });
}

/** The visible subset of verifiedRecord (a hidden duplicate, e.g. a feed card behind a modal, must not mask a visible match). */
export function visibleVerifiedRecord(profile: Profile, text: string, npub?: string) {
  return verifiedRecord(profile, text, npub).filter({ visible: true });
}

/** A visible verified row with this exact record id, by the author, containing the text (never a different/latest record). */
export async function expectRecordRendered(profile: Profile, recordId: string, text: string, npub: string, timeout = 60_000) {
  if (!/^[0-9a-f-]{36}$/i.test(recordId)) throw new Error('expectRecordRendered needs the record UUID');
  await profile.page.locator(`[data-record-id="${recordId}"][data-e1-state="verified"][data-author-npub="${npub}"]`).filter({ visible: true }).filter({ hasText: text }).first().waitFor({ state: 'visible', timeout });
}

/**
 * The single visible '# <channel>' Deck Recent channels row (normal click: the app opens the chat view, channel and its
 * thread). Every local action uses the remaining budget; only an actually shown access gate (passAccessGate) keeps its own
 * bounded wait, so this phase is bounded by `timeout` plus, at most, that gate's own bound.
 */
export async function openRecentConversation(profile: Profile, channelLabel = 'general', timeout = 90_000, expectedText?: string) {
  const deadline = Date.now() + timeout;
  const left = () => Math.max(1, deadline - Date.now());
  const close = profile.page.locator(`${UI.threadClose.selector}:visible`).first();
  if (await close.count()) {
    await close.click({ timeout: left() });
    await profile.page.locator('.chat-thread-modal-backdrop:visible').first().waitFor({ state: 'hidden', timeout: left() });
  }
  await passAccessGate(profile);
  // With expectedText, the row is ready only once it SHOWS that text (decrypted latest thread); a click before that no-ops.
  const labelled = profile.page.locator(`${UI.recentChannelRow.selector}:visible`).filter({ hasText: `# ${channelLabel}` });
  const rows = expectedText ? labelled.filter({ hasText: expectedText }) : labelled;
  if (!(await labelled.count())) await $(profile, 'navDeck').first().click({ timeout: left() });
  await rows.first().waitFor({ state: 'visible', timeout: left() }).catch(() => {
    throw new Error(`Recent channels: no visible '# ${channelLabel}' row${expectedText ? ' showing the expected text' : ''} within the budget`);
  });
  const count = await rows.count();
  if (count !== 1) throw new Error(`Recent channels: expected exactly one visible '# ${channelLabel}' row, found ${count}`);
  await rows.first().click({ timeout: left() });
  await profile.page.locator('.chat-thread-modal-backdrop:visible').first().waitFor({ state: 'visible', timeout: Math.min(left(), 30_000) }).catch(() => {});
}

/** The creator's captured thread link resolved on THIS profile's origin; any link pointing elsewhere is refused. */
export function resolveThreadLink(threadPath: string, profileOrigin: string): string {
  const base = new URL(profileOrigin);
  const url = new URL(threadPath, base);
  if (url.origin !== base.origin) throw new Error(`thread link resolves to ${url.origin}, not this profile's origin ${base.origin}`);
  return url.toString();
}

/** Route evidence without content: the path plus query parameter NAMES, with values kept only when they are UUIDs. */
export function routeEvidence(url: string): string {
  try {
    const parsed = new URL(url);
    const query = [...parsed.searchParams.entries()].map(([key, value]) => (UUID_RE.test(value) ? `${key}=${value}` : key));
    return `${parsed.pathname}${query.length ? `?${query.join('&')}` : ''}`;
  } catch { return 'unparseable'; }
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Deck Inbox CHAT card of one thread, opened by a normal click once it is ready: exactly one visible card that SHOWS
 * the expected text (one card per thread, so an older original keeps its own card after newer threads; before decryption
 * the card does not show the text and a click would no-op). Errors carry counts only, never the text.
 */
export async function openInboxConversation(profile: Profile, expectedText: string, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  const left = () => Math.max(1, deadline - Date.now());
  await closeOpenThread(profile);
  await passAccessGate(profile);
  const cards = profile.page.locator(UI.inboxChatCard.selector).filter({ visible: true });
  if (!(await cards.count())) await $(profile, 'navDeck').first().click({ timeout: left() });
  const ready = cards.filter({ hasText: expectedText });
  await ready.first().waitFor({ state: 'visible', timeout: left() }).catch(async () => {
    throw new Error(`Inbox: no visible chat card shows the expected text within the budget (${await cards.count()} chat cards visible)`);
  });
  const count = await ready.count();
  if (count !== 1) throw new Error(`Inbox: expected exactly one visible chat card showing the expected text, found ${count}`);
  await ready.first().click({ timeout: left() });
}

/** Rendered E1 state of one record id (ids and states only): visible/hidden, data-e1-state, whether the author matches. */
async function recordStateEvidence(profile: Profile, recordId: string, npub: string): Promise<string> {
  const rows = profile.page.locator(`[data-record-id="${recordId}"]`);
  const count = await rows.count().catch(() => 0);
  const states: string[] = [];
  for (let i = 0; i < Math.min(count, 5); i += 1) {
    const row = rows.nth(i);
    const visible = await row.isVisible().catch(() => false);
    const state = (await row.getAttribute('data-e1-state').catch(() => null)) ?? 'none';
    const author = await row.getAttribute('data-author-npub').catch(() => null);
    states.push(`${visible ? 'visible' : 'hidden'}:${state}:author-${author ? (author === npub ? 'match' : 'other') : 'none'}`);
  }
  return count ? states.join(',') : 'not rendered';
}

/**
 * The ORIGINAL message (exact record id, verified, by the author) through the normal Deck Inbox CHAT card of its thread.
 * One path, one budget; there is no reload or captured-URL fallback (a Deck send never writes the thread into the route).
 * A failure names the stage, the route (path and UUID values only) and the record's rendered state; no content.
 */
export async function expectOriginalMessage(profile: Profile, recordId: string, text: string, npub: string, timeout = 90_000): Promise<'inbox-card'> {
  if (!UUID_RE.test(recordId)) throw new Error('expectOriginalMessage needs the record UUID');
  const deadline = Date.now() + timeout;
  const left = () => Math.max(1, deadline - Date.now());
  try {
    await openInboxConversation(profile, text, left());
  } catch (error) {
    throw new Error(`original message ${recordId}: ${(error as Error).message.split('\n')[0]} [route ${routeEvidence(profile.page.url())}]`);
  }
  try {
    await expectRecordRendered(profile, recordId, text, npub, left());
  } catch {
    throw new Error(`original message ${recordId}: the opened view has no visible verified row by the author (rendered: ${await recordStateEvidence(profile, recordId, npub)}) [route ${routeEvidence(profile.page.url())}]`);
  }
  return 'inbox-card';
}

export async function expectRendered(profile: Profile, text: string, npub?: string, timeout = 60_000) {
  await visibleVerifiedRecord(profile, text, npub).first().waitFor({ state: 'visible', timeout });
}

export function hitsIn(scanner: CanaryScanner, source: string, content: string): CanaryHit[] { return scanner.scan(source, content); }

export async function assertNoLocalPlaintext(profile: Profile, scanner: CanaryScanner, label: string, ids: readonly string[] = CANARY_IDS) {
  const found = [
    ...hitsIn(scanner, `${profile.name}:${label}:storage`, await dumpProfileLocal(profile)),
    ...hitsIn(scanner, `${profile.name}:${label}:dom`, await pageSurface(profile.page)),
  ].filter((hit) => ids.includes(hit.id));
  if (found.length) throw new Error(`plaintext canaries present: ${found.map((h) => `${h.id}@${h.source}`).join(', ')}`);
}

export async function invite(owner: Profile, recipient: Profile, recipientNpub: string, secretsInMemory: string[], expected: InviteExpectation): Promise<string> {
  await openPanel(owner);
  // Harness 39: the panel keeps showing the PREVIOUS invite link while a new invite is generated (M1-27: C was navigated to B's M1.3 link,
  // read before A's invite for C existed). Fence: exact workspace and recipient before the ONE submit; the previous link is kept only in
  // memory to be refused; the recipient is navigated only after awaitNewInviteLink accepts the new link.
  const shown = await $(owner, 'accessCard').getAttribute('data-workspace-id');
  if (shown !== expected.workspaceId) throw new Error(`invite: Encryption panel shows workspace ${shown ?? 'none'}, expected ${expected.workspaceId}`);
  const previous = await currentInviteLink(owner);
  await $(owner, 'inviteNpub').fill(recipientNpub);
  if ((await $(owner, 'inviteNpub').inputValue()) !== recipientNpub) throw new Error('invite: recipient input does not hold the exact recipient npub');
  const since = new Date().toISOString();
  await $(owner, 'inviteSubmit').click();
  const link = await awaitNewInviteLink(owner, { ...expected, previous, recipientHex: nip19.decode(recipientNpub).data as string, since });
  secretsInMemory.push(link, new URL(link).hash);
  // The bare token and its decoded invite secret are client-only too (scanned for in every request).
  const token = tokenFromInviteLink(link);
  secretsInMemory.push(token, parseInviteToken(token).inviteSecret);
  // Same application on the recipient's own origin; path and secret fragment are unchanged.
  const target = new URL(link);
  const local = new URL(recipient.origin);
  target.protocol = local.protocol; target.host = local.host;
  await recipient.page.goto(target.toString(), { waitUntil: 'domcontentloaded' });
  return link;
}


export type InviteExpectation = { workspaceId: string; inviterHex: string; trustedTowerOrigin: string };

/** The app's own success text set by e1InviteMember once the new link exists (e1Run clears it when the operation starts). */
export const INVITE_SUCCESS_NOTICE = 'Send this link to them privately';

async function currentInviteLink(owner: Profile): Promise<string> {
  const input = $(owner, 'inviteLink').filter({ visible: true });
  return (await input.count()) ? ((await input.first().inputValue().catch(() => '')) ?? '') : '';
}

/** Structured fields of an invite anchor (IA) event as defined by the SDK's verifyInviteAnchorEvent (13 strings). Metadata only: the Tower
 *  already verified and accepted the signed event; this reads its declared fields, it does not re-verify the signature. */
export type InviteAnchorFields = { id: string; pubkey: string; workspace: string; inviter: string; recipient: string; mode: string };
export function inviteAnchorFields(event: unknown): InviteAnchorFields | null {
  if (!event || typeof event !== 'object') return null;
  const e = event as { id?: unknown; pubkey?: unknown; kind?: unknown; tags?: unknown; content?: unknown };
  if (typeof e.id !== 'string' || typeof e.pubkey !== 'string' || e.kind !== 9340 || typeof e.content !== 'string') return null;
  if (JSON.stringify(e.tags) !== JSON.stringify([['protocol', 'nstack-invite-anchor-v1']])) return null;
  let ia: unknown;
  try { ia = JSON.parse(e.content); } catch { return null; }
  if (!Array.isArray(ia) || ia.length !== 13 || !ia.every((v) => typeof v === 'string') || ia[0] !== 'nstack-invite-anchor' || ia[1] !== '1') return null;
  return { id: e.id, pubkey: e.pubkey, workspace: ia[2], inviter: ia[4], recipient: ia[5], mode: ia[6] };
}

/** Owner POST to EXACTLY …/workspaces/<workspaceId>/encryption/invite-anchors sent at/after `since` and answered 2xx, as structured IA fields. */
export function acceptedInviteAnchors(owner: Pick<Profile, 'requests' | 'responses'>, workspaceId: string, since: string): InviteAnchorFields[] {
  const isAnchorPost = (method: string, url: string) => method === 'POST'
    && /^\/api\/v4\/flightdeck-pg\/workspaces\/([0-9a-f-]{36})\/encryption\/invite-anchors$/.exec(new URL(url).pathname)?.[1] === workspaceId;
  return owner.requests.filter((req) => req.at >= since && isAnchorPost(req.method, req.url)).flatMap((req) => {
    const ok = owner.responses.some((res) => res.at >= req.at && res.url === req.url && isAnchorPost(res.method, res.url) && res.status >= 200 && res.status < 300);
    if (!ok || !req.body) return [];
    try { const fields = inviteAnchorFields((JSON.parse(req.body) as { anchor_event?: unknown }).anchor_event); return fields ? [fields] : []; } catch { return []; }
  });
}

/**
 * Completion fence for ONE invite submit (bounded, no retry, no sleep-then-trust). Returns the visible link only when ALL hold:
 *  - it differs from the link shown before the submit and parses as an invite naming the expected workspace, inviter and Tower
 *    (a new link naming anything else fails at once);
 *  - its anchor event id equals the anchor of an owner POST to exactly …/workspaces/<workspaceId>/encryption/invite-anchors answered 2xx
 *    after the submit, whose structured IA fields are exact: IA[2] = the card's workspace (= token workspace), IA[4] = event pubkey = token
 *    inviter = expected inviter, IA[5] = the recipient pubkey, IA[6] = 'known_recipient' (the token itself has no recipient field);
 *  - the app finished the operation: recipient input cleared, the success notice shown, and busy ended (busy-disabled controls enabled).
 * A visible error in the Encryption card, or a non-2xx POST to this workspace's members / invite-anchors, fails immediately. Errors never
 * contain the link or token.
 */
export async function awaitNewInviteLink(owner: Profile, expected: InviteExpectation & { previous: string; recipientHex: string; since: string }, timeoutMs = 30_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const card = $(owner, 'accessCard').filter({ visible: true }).first();
  const wsPath = `/workspaces/${expected.workspaceId}/`;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const cardError = (await card.count()) ? await visibleAccessError(card) : '';
    if (cardError) throw new Error(`invite failed in the Encryption card: ${cardError}`);
    const bad = owner.responses.find((res) => res.at >= expected.since && res.method === 'POST' && new URL(res.url).pathname.includes(wsPath)
      && /\/(members|encryption\/invite-anchors)$/.test(new URL(res.url).pathname) && (res.status < 200 || res.status >= 300));
    if (bad) throw new Error(`invite request failed: POST ${new URL(bad.url).pathname.replace(/[0-9a-f-]{36}/g, ':id')} -> ${bad.status}`);
    const link = await currentInviteLink(owner);
    const changed = Boolean(link) && link !== expected.previous;
    let anchorMatches = false; let anchorBound = false;
    if (changed) {
      let token: InviteToken;
      try { token = parseInviteToken(tokenFromInviteLink(link)); } catch { throw new Error('invite: the new link is not a valid invite link'); }
      const problems = tokenMismatches(token, { workspaceId: expected.workspaceId, inviterHex: expected.inviterHex, towerOrigin: expected.trustedTowerOrigin });
      if (problems.length) throw new Error(`invite: the new link names a different context: ${problems.join('; ')}`);
      const anchor = acceptedInviteAnchors(owner, expected.workspaceId, expected.since).find((a) => a.id === token.anchorEventId);
      anchorMatches = Boolean(anchor);
      anchorBound = Boolean(anchor && anchor.workspace === expected.workspaceId && anchor.workspace === token.workspaceId
        && anchor.inviter === anchor.pubkey && anchor.inviter === token.inviterPubkey && anchor.inviter === expected.inviterHex
        && anchor.recipient === expected.recipientHex && anchor.mode === 'known_recipient');
    }
    const npubInput = $(owner, 'inviteNpub').filter({ visible: true });
    const inputCleared = (await npubInput.count()) === 1 && (await npubInput.first().inputValue().catch(() => 'x')) === '';
    const notice = $(owner, 'notice').filter({ visible: true });
    const noticeShown = (await notice.count()) === 1 && ((await notice.first().innerText().catch(() => '')) ?? '').trim().startsWith(INVITE_SUCCESS_NOTICE);
    const busyEnded = await $(owner, 'inviteKindAgent').first().isEnabled().catch(() => false)
      && (!(await $(owner, 'refreshPending').count()) || await $(owner, 'refreshPending').first().isEnabled().catch(() => false));
    last = { changed, anchorMatches, anchorBound, inputCleared, noticeShown, busyEnded };
    if (changed && anchorMatches && anchorBound && inputCleared && noticeShown && busyEnded) return link;
    await owner.page.waitForTimeout(250);
  }
  throw new Error(`new invite link not ready within ${Math.round(timeoutMs / 1000)}s: ${JSON.stringify(last)}`);
}

/** Fresh encrypted workspace through Connect > New workspace > Encrypted; returns its UUID from the access card. */
/** A fresh device whose identity already has workspaces gets the access gate first: leave it through its normal Connect/create escape. */
async function escapeAccessGateToConnect(profile: Profile) {
  const gate = profile.page.locator(`${UI.accessGate.selector}:visible`).first();
  await firstVisible(gate.or($(profile, 'connectUrl')).or($(profile, 'connectExisting')).or($(profile, 'connectByoSummary')))
    .waitFor({ state: 'visible', timeout: 30_000 }).catch(() => {});
  const state = await accessGateState(profile);
  if (state.step === 'none') return;
  if (state.step === 'loading') throw new Error('access gate is loading a workspace before Connect (no Continue was clicked by the driver)');
  await profile.page.locator(`${UI.accessGate.selector}:visible ${state.step === 'error' ? UI.accessGateErrorConnect.selector : UI.accessGateConnect.selector}`).click();
  await gate.waitFor({ state: 'hidden', timeout: 30_000 }).catch(() => { throw new Error('access gate stayed open after its Connect/create escape'); });
}

/** After Create: the Connect modal closes (or hands over to the access gate), or its visible error is reported verbatim. */
async function awaitCreateOutcome(profile: Profile) {
  const error = profile.page.locator('.connect-modal .auth-error:visible').first();
  const gate = profile.page.locator(`${UI.accessGate.selector}:visible`).first();
  for (const deadline = Date.now() + 60_000; Date.now() < deadline;) {
    if (await error.count()) throw new Error(`Connect error after Create: ${((await error.textContent()) ?? '').trim()}`);
    if (await gate.count() || !(await profile.page.locator('.connect-modal:visible').count())) return;
    await profile.page.waitForTimeout(500);
  }
  throw new Error('Connect modal still open 60s after Create with no visible error');
}

export async function createEncryptedWorkspace(profile: Profile, connectUrl: string): Promise<string> {
  await login(profile);
  await escapeAccessGateToConnect(profile);
  await connect(profile, connectUrl);
  await $(profile, 'createEncrypted').locator('input[type="checkbox"]').check();
  await $(profile, 'createSubmit').click();
  await awaitCreateOutcome(profile);
  await passAccessGate(profile, 60_000);
  await openPanel(profile);
  await expectStatus(profile, STATUS_TEXT.unlocked);
  const workspaceId = (await $(profile, 'accessCard').getAttribute('data-workspace-id')) ?? '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(workspaceId)) throw new Error('access card exposes no workspace UUID');
  return workspaceId;
}

/**
 * Harness 51: a signed-in member's return after a page reload, through the normal UI only. Sign-in settles (login); the exact workspace's access gate
 * is passed if it appears (bounded appear window); the Encryption card must show that workspace UUID; the custody status must settle to Locked or
 * Key held; Locked -> normal Unlock, Key held, and the Unlock's required manual full sync completes cleanly and is closed (H45). Any other state fails.
 */
export async function returnAfterReload(profile: Profile, workspaceId: string, timeout = 60_000) {
  if (!UUID_RE.test(workspaceId)) throw new Error('returnAfterReload needs the workspace UUID');
  await login(profile);
  await passAccessGate(profile, 10_000, workspaceId);
  await openPanel(profile);
  const shown = await $(profile, 'accessCard').getAttribute('data-workspace-id');
  if (shown !== workspaceId) throw new Error(`after reload: encryption card shows workspace ${shown ?? 'none'}, expected ${workspaceId}`);
  const statusText = async () => ((await $(profile, 'status').first().textContent().catch(() => '')) ?? '').trim();
  let status = '';
  await waitUntil(async () => { status = await statusText(); return status === STATUS_TEXT.locked || status === STATUS_TEXT.unlocked; }, timeout, 'the custody status after reload')
    .catch(() => { throw new Error(`after reload: custody status "${status || 'none'}" is neither Locked nor Key held`); });
  if (status === STATUS_TEXT.locked) {
    await $(profile, 'unlock').click();
    await expectStatus(profile, STATUS_TEXT.unlocked, timeout);
    await finishManualSync(profile, { required: true });
  }
  return status === STATUS_TEXT.locked ? 'unlocked' : 'key-held';
}

/**
 * Harness 63: return to the exact workspace after a crash with an unconfirmed key change kept on this device. Same normal path as
 * returnAfterReload (sign-in, exact workspace gate, Encryption card of that workspace UUID, Locked -> normal Unlock + its required manual
 * sync), but the current key is NOT required before the Retry: the prepared roll may hold the server's new policy key (web
 * governance.js retryPendingE1Change). The pending-change indicator (index.html e1-pending-change, e1CurrentStatus.pending_candidate_id)
 * must then be visible. Paused/verify-failed/unknown states fail.
 */
export async function returnToPendingChange(profile: Profile, workspaceId: string, timeout = 60_000): Promise<'unlocked' | 'open'> {
  if (!UUID_RE.test(workspaceId)) throw new Error('returnToPendingChange needs the workspace UUID');
  await login(profile);
  await passAccessGate(profile, 10_000, workspaceId);
  await openPanel(profile);
  const shown = await $(profile, 'accessCard').getAttribute('data-workspace-id');
  if (shown !== workspaceId) throw new Error(`after reopen: encryption card shows workspace ${shown ?? 'none'}, expected ${workspaceId}`);
  const known: string[] = [STATUS_TEXT.locked, STATUS_TEXT.unlocked, STATUS_TEXT.waiting];
  const statusText = async () => ((await $(profile, 'status').first().textContent().catch(() => '')) ?? '').trim();
  let status = '';
  await waitUntil(async () => { status = await statusText(); return known.includes(status); }, timeout, 'the custody status after reopen')
    .catch(() => { throw new Error(`after reopen: custody status "${status || 'none'}" is not Locked, Key held or No key`); });
  const wasLocked = status === STATUS_TEXT.locked;
  if (wasLocked) {
    await $(profile, 'unlock').click();
    await waitUntil(async () => { status = await statusText(); return status !== STATUS_TEXT.locked && known.includes(status); }, timeout, 'the custody status after Unlock')
      .catch(() => { throw new Error(`after Unlock: custody status "${status || 'none'}"`); });
    await finishManualSync(profile, { required: true });
  }
  await visible(profile, 'pendingChange', timeout);
  await visible(profile, 'retry', timeout);
  return wasLocked ? 'unlocked' : 'open';
}

/**
 * Harness 62: the exact own message row (record id from the signed request DTO), never a text match. Exactly ONE visible row element carrying
 * data-record-id (main-feed card or thread parent; the "Get it done" button also carries the id and is excluded) with its message-actions toggle.
 */
export function exactMessageRow(profile: Profile, recordId: string): Locator {
  if (!UUID_RE.test(recordId)) throw new Error('exactMessageRow needs the record UUID');
  return profile.page.locator(`[data-record-id="${recordId}"]:not(button)`).filter({ has: profile.page.locator(UI.messageActionsToggle.selector), visible: true });
}

/** Harness 62: waits until the exact row is visible and shows the failed indicator; zero or several rows, or not failed, fail. */
export async function expectExactRowFailed(profile: Profile, recordId: string, timeout = 60_000) {
  const rows = exactMessageRow(profile, recordId);
  await waitUntil(async () => (await rows.count()) > 0 && (await rows.first().locator(UI.messageFailed.selector).count()) > 0, timeout, 'the exact own message row shown as failed')
    .catch(async () => {
      const n = await rows.count();
      // Root: no sync-heal branch. A present, non-failed row before the Resend is a failure of the manual contract, named as such.
      if (n > 0 && !(await rows.first().locator(UI.messageFailed.selector).count())) throw new Error('healed-without-resend: the exact own row is present but not failed before any Resend');
      throw new Error(`the exact own message row is not shown as failed (${n} visible row(s))`);
    });
  if ((await rows.count()) !== 1) throw new Error(`expected exactly one visible row of the exact record, found ${await rows.count()}`);
}

/**
 * Harness 65: the retained Deck new-thread composer after a lost thread-create response (web f79bede: sendDeckThread passes
 * clientRequestId = deckThreadCreateRequestId, which resetDeckThreadCreateState clears only on success/close; a second Send reuses the
 * retained failed row and its frozen pg_create_command, chat-message-manager.js ~2719/2800-2830). Read-only Alpine store + DOM booleans:
 * exactly one visible thread composer, composer open, request id == the lost M record_uuid, composer channel == M channel_uuid, current
 * workspace, and the store draft and the composer text both equal the original body. Never returns the body.
 */
export async function readRetainedThreadComposer(profile: Profile, input: { workspaceId: string; recordId: string; channelId: string; body: string }) {
  const composers = profile.page.locator(UI.threadComposer.selector);
  const count = await composers.count();
  const domBodySame = count === 1 && ((await composers.first().innerText().catch(() => '')) ?? '').trim() === input.body.trim();
  const store = await profile.page.evaluate((i) => {
    const s = (window as any).Alpine?.store?.('chat');
    return { composerOpen: s?.deckThreadComposerOpen === true, requestIdIsRecord: String(s?.deckThreadCreateRequestId ?? '') === i.recordId,
      channelIsLost: String(s?.deckThreadComposerChannelId ?? '') === i.channelId, workspace: String(s?.currentWorkspace?.workspaceId ?? '') === i.workspaceId,
      storeBodySame: String(s?.threadInput ?? '').trim() === i.body.trim() };
  }, input);
  const errorShown = (await profile.page.locator(UI.threadCreateError.selector).filter({ visible: true }).count()) > 0;
  return { composers: count, domBodySame, errorShown, ...store };
}

/** Harness 65: waits (bounded) for the exact retained new-thread composer; any missing fact fails with the flags (no fallback composer). */
export async function expectRetainedThreadComposer(profile: Profile, input: { workspaceId: string; recordId: string; channelId: string; body: string }, timeout = 60_000) {
  let flags = await readRetainedThreadComposer(profile, input);
  const ok = (f: typeof flags) => f.composers === 1 && f.domBodySame && f.errorShown && f.composerOpen && f.requestIdIsRecord && f.channelIsLost && f.workspace && f.storeBodySame;
  await waitUntil(async () => ok(flags = await readRetainedThreadComposer(profile, input)), timeout, 'the retained new-thread composer of the lost write')
    .catch(() => { throw new Error(`the retained new-thread composer is not the exact lost write context (${JSON.stringify(flags)})`); });
  return flags;
}

/** Harness 65: after the Send again, the Deck composer is closed and the opened thread is the lost write's (read-only store; booleans). */
export async function readOpenedThread(profile: Profile, input: { workspaceId: string; recordId: string; threadUuid: string; channelId: string }) {
  return profile.page.evaluate((i) => {
    const s = (window as any).Alpine?.store?.('chat');
    return { composerClosed: s?.deckThreadComposerOpen === false && String(s?.deckThreadCreateRequestId ?? '') === '', activeThreadIsRecord: String(s?.activeThreadId ?? '') === i.recordId,
      towerThreadIsM: String(s?.deckThreadTowerId ?? '') === i.threadUuid, channelIsM: String(s?.deckThreadChannelId ?? '') === i.channelId,
      workspace: String(s?.currentWorkspace?.workspaceId ?? '') === i.workspaceId };
  }, input);
}

/** Harness 65: ONE normal Send again: Enter in the single visible thread composer (index.html: sendDeckThread while the Deck composer is open). */
export async function sendAgainRetainedComposer(profile: Profile) {
  const composers = profile.page.locator(UI.threadComposer.selector);
  if ((await composers.count()) !== 1) throw new Error(`Send again: expected exactly one visible thread composer, found ${await composers.count()}`);
  await composers.first().press('Enter');
}

/** Harness 62: ONE normal Resend on the exact failed row: its actions menu, then the visible, enabled "Resend" (no force, no store call). */
export async function resendExactRow(profile: Profile, recordId: string) {
  const row = exactMessageRow(profile, recordId);
  if ((await row.count()) !== 1) throw new Error(`Resend: expected exactly one visible row of the exact record, found ${await row.count()}`);
  await row.locator(UI.messageActionsToggle.selector).first().click();
  const resend = row.locator(UI.messageResend.selector).filter({ visible: true });
  await resend.first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => { throw new Error('Resend is not offered on the exact failed row'); });
  if ((await resend.count()) !== 1) throw new Error(`expected exactly one Resend on the exact row, found ${await resend.count()}`);
  if (!(await resend.isEnabled())) throw new Error('Resend is disabled (a resend is already pending)');
  await resend.click();
}

/** Harness 55: the exact server identity of a conversation (all UUIDs; no plaintext). */
export type ThreadIdentity = { workspaceId: string; channelId: string; threadId: string; rootRecordId: string };

/**
 * Harness 55: reads ONLY id/rootRecordId/channelId of each visible Inbox chat card from its read-only Alpine scope (index.html 2628 `item`,
 * 2822 `thread`; the scope name is taken from the card's own @click argument). Never the body or the whole item. Pure page read, no writes.
 */
export async function inboxCardIdentities(profile: Profile): Promise<{ id: string; rootRecordId: string; channelId: string }[]> {
  return profile.page.locator(UI.inboxChatCard.selector).filter({ visible: true }).evaluateAll((els) => els.map((el) => {
    const scope = /openAutopilotOverviewThread\((item|thread)\)/.exec(el.getAttribute('@click') ?? '')?.[1];
    const data = scope ? (window as any).Alpine?.$data?.(el)?.[scope] : null;
    return { id: String(data?.id ?? ''), rootRecordId: String(data?.rootRecordId ?? ''), channelId: String(data?.channelId ?? '') };
  }));
}

/**
 * Harness 55: opens a conversation by its exact server identity, not by displayed text (a tampered row is shown as hidden). Exactly ONE visible
 * Inbox chat card must carry id == threadId, rootRecordId == root record and channelId (bounded wait; never a fallback card). One normal click,
 * then the app's read-only state must show that conversation open: activeThreadId == root record (web openAutopilotOverviewThread: rootRecordId || id),
 * deckThreadTowerId == server thread, deckThreadChannelId == channel, current workspace.
 */
export async function openConversationByIdentity(profile: Profile, expected: ThreadIdentity, timeout = 60_000) {
  for (const [k, v] of Object.entries(expected)) if (!UUID_RE.test(v)) throw new Error(`openConversationByIdentity: ${k} is not a UUID`);
  const deadline = Date.now() + timeout;
  const left = () => Math.max(1, deadline - Date.now());
  await closeOpenThread(profile);
  await passAccessGate(profile, 0, expected.workspaceId);
  const cards = profile.page.locator(UI.inboxChatCard.selector).filter({ visible: true });
  if (!(await cards.count())) await $(profile, 'navDeck').first().click({ timeout: left() });
  const matches = async () => (await inboxCardIdentities(profile)).map((c, i) => ({ ...c, i }))
    .filter((c) => c.id === expected.threadId && c.rootRecordId === expected.rootRecordId && c.channelId === expected.channelId);
  let found: { i: number }[] = [];
  await waitUntil(async () => { found = await matches(); return found.length > 0; }, left(), 'the Inbox chat card of the exact conversation identity')
    .catch(async () => { throw new Error(`Inbox: no visible chat card carries the exact conversation identity (${await cards.count()} chat cards visible)`); });
  if (found.length !== 1) throw new Error(`Inbox: expected exactly one chat card with the exact conversation identity, found ${found.length}`);
  await cards.nth(found[0]!.i).click({ timeout: left() });
  let state = { root: false, tower: false, channel: false, workspace: false };
  await waitUntil(async () => {
    state = await profile.page.evaluate((e) => {
      const s = (window as any).Alpine?.store?.('chat');
      return { root: String(s?.activeThreadId ?? '') === e.rootRecordId, tower: String(s?.deckThreadTowerId ?? '') === e.threadId,
        channel: String(s?.deckThreadChannelId ?? '') === e.channelId, workspace: String(s?.currentWorkspace?.workspaceId ?? '') === e.workspaceId };
    }, expected);
    return state.root && state.tower && state.channel && state.workspace;
  }, left(), 'the exact conversation open').catch(() => { throw new Error(`the clicked card did not open the exact conversation (${JSON.stringify(state)})`); });
}

/** Starts a thread with a root message and opens it (replies then go to the thread composer). */
export async function startThread(profile: Profile, rootText: string) {
  await sendMessage(profile, rootText);
  await expectRendered(profile, rootText, profile.npub);
  await visibleVerifiedRecord(profile, rootText).first().click();
  await visible(profile, 'threadComposer');
}

export async function sendThreadReply(profile: Profile, text: string) {
  await $(profile, 'threadComposer').first().fill(text);
  await $(profile, 'threadComposer').first().press('Enter');
}

/** The composer's inserted structured mention (web src/mention-composer.js createMentionPill; created by JS, so not an index.html contract marker). */
export const MENTION_PILL_SELECTOR = 'span.mention-composer-pill[data-mention-token]';
const NPUB_RE = /^npub1[02-9ac-hj-np-z]{58}$/;

/**
 * Reply that mentions an agent through the normal picker, with strict identity on both sides of the click:
 * type '@' + the FULL agent npub; the picker must show exactly ONE visible agent row whose public identity is that npub
 * (data-mention-type="agent", data-mention-id=<npub>); one normal click; then, BEFORE anything is sent, the composer must hold
 * exactly one structured mention pill of type agent for exactly that npub with the canonical token. Any wrong, missing or
 * duplicate row or pill fails without pressing Enter. No label/text matching is trusted for identity.
 */
export async function sendThreadMention(profile: Profile, agentNpub: string, text: string) {
  if (!NPUB_RE.test(agentNpub)) throw new Error('sendThreadMention needs the full agent npub');
  const composer = $(profile, 'threadComposer').first();
  await composer.click();
  await composer.pressSequentially(`@${agentNpub}`, { delay: 5 });
  const rows = profile.page.locator(`${UI.agentMentionRow.selector}[data-mention-id="${agentNpub}"]`).filter({ visible: true });
  await rows.first().waitFor({ state: 'visible', timeout: 15_000 }).catch(async () => {
    throw new Error(`mention picker: no visible agent row for the exact npub (${await profile.page.locator(UI.mentionResult.selector).filter({ visible: true }).count()} results visible)`);
  });
  const count = await rows.count();
  if (count !== 1) throw new Error(`mention picker: expected exactly one visible agent row for the exact npub, found ${count}`);
  await rows.first().click();
  const expectPill = async (stage: string) => {
    const pills = composer.locator(MENTION_PILL_SELECTOR);
    const n = await pills.count();
    if (n !== 1) throw new Error(`mention ${stage}: expected exactly one structured mention in the composer, found ${n}`);
    const pill = pills.first();
    const [type, npub, label, token] = await Promise.all(['data-mention-type', 'data-mention-npub', 'data-mention-label', 'data-mention-token'].map((name) => pill.getAttribute(name)));
    if (type !== 'agent' || npub !== agentNpub || token !== `@[${label ?? ''}](mention:agent:${agentNpub})`) {
      throw new Error(`mention ${stage}: the inserted mention is not the agent ${agentNpub} (type ${type ?? 'none'}, npub ${npub === agentNpub ? 'match' : 'other'}, canonical token ${token === `@[${label ?? ''}](mention:agent:${agentNpub})` ? 'yes' : 'no'})`);
    }
  };
  await expectPill('after selection');
  await composer.pressSequentially(` ${text}`, { delay: 10 });
  await expectPill('before send');
  await composer.press('Enter');
}

/** The app's success notice for a manual rotation (web src/e1/e1-workspace-manager.js rotateE1Key notes[0]; optional unshared/unverified notes follow). */
export const ROTATION_NOTICE = 'Key rotated. New items use the new key; people who were removed cannot read them.';
export type RotationResult = { workspaceId: string; clickedAt: string; policyStatus: number; policyResponses: number };

/**
 * Manual rotation: Rotate key -> recipient preview -> ONE Rotate now click, then a completion fence (Harness 47).
 * The status badge already reads 'Key held' before a rotation, so it cannot show completion (M1-34: the caller's policy check ran 24 ms before the app
 * sent its POST, which was then accepted). The Encryption card's workspace UUID is pinned before the click; only a POST
 * /workspaces/<that UUID>/encryption/policy whose request is issued after the click counts. Completion = that POST answered 2xx AND the normal panel
 * settled: not busy, preview closed (the app clears it only after an accepted rotation), the app's success notice, status 'Key held', card still on the
 * pinned workspace. Fails (bounded, nothing hidden or retried; state left for evidence) on a non-2xx policy POST, a panel error, a security alert, or the
 * unconfirmed-change (recovery) indicator / Retry in the settled panel; refuses to click if a security alert or unconfirmed change is already shown. The callers' acceptance,
 * generation, epoch and roll-grant oracles are unchanged.
 */
export async function rotateKey(profile: Profile, timeout = 30_000): Promise<RotationResult> {
  await openPanel(profile);
  const workspaceId = (await $(profile, 'accessCard').getAttribute('data-workspace-id')) ?? '';
  if (!UUID_RE.test(workspaceId)) throw new Error('rotation: the Encryption card shows no workspace UUID');
  const shownText = async (key: UiKey) => {
    const el = $(profile, key).first();
    return (await el.isVisible().catch(() => false)) ? ((await el.textContent().catch(() => '')) ?? '').trim().slice(0, 200) : '';
  };
  const problems = async () => ({
    panelError: await shownText('panelError'), securityAlert: await shownText('securityAlert'),
    pendingChange: await $(profile, 'pendingChange').first().isVisible().catch(() => false), retry: await $(profile, 'retry').first().isVisible().catch(() => false),
  });
  const before = await problems();
  if (before.securityAlert || before.pendingChange || before.retry) throw new Error(`rotation refused before confirm: ${JSON.stringify(before)}`);
  await $(profile, 'rotate').click();
  await visible(profile, 'rotationPreview');
  const policyPath = `/workspaces/${workspaceId}/encryption/policy`;
  const isPolicyPost = (request: Request) => request.method() === 'POST' && new URL(request.url()).pathname.endsWith(policyPath);
  const issued = new Set<Request>();
  const answered: number[] = [];
  const onRequest = (request: Request) => { if (isPolicyPost(request)) issued.add(request); };
  const onResponse = (response: Response) => { if (issued.has(response.request())) answered.push(response.status()); };
  profile.page.on('request', onRequest);
  profile.page.on('response', onResponse);
  const clickedAt = new Date().toISOString();
  try {
    await $(profile, 'rotateConfirm').click();
    const deadline = Date.now() + timeout;
    let last: Record<string, unknown> = {};
    for (;;) {
      const refused = answered.find((status) => status < 200 || status >= 300);
      // A known server refusal fails at once, before any further UI read (panel and preview are left as they are for evidence).
      if (refused !== undefined) throw new Error(`rotation not accepted: policy POST ${refused} (responses ${answered.join(',')})`);
      const found = await problems();
      const busy = await $(profile, 'panelBusy').first().isVisible().catch(() => false);
      // The prepared change is persisted (pending) while the POST is in flight, so the unconfirmed-change indicator counts only once the panel settled.
      if (found.panelError || found.securityAlert || (!busy && (found.pendingChange || found.retry))) {
        throw new Error(`rotation not accepted: policy POST ${answered.join(',') || 'none'}; busy ${busy}; ${JSON.stringify(found)}`);
      }
      const notice = await shownText('notice');
      last = {
        policy_requests: issued.size, policy_responses: answered.join(',') || 'none',
        busy,
        preview: await $(profile, 'rotationPreview').first().isVisible().catch(() => false),
        success_notice: notice.startsWith(ROTATION_NOTICE), status_unlocked: (await shownText('status')) === STATUS_TEXT.unlocked,
        same_workspace: (await $(profile, 'accessCard').getAttribute('data-workspace-id').catch(() => null)) === workspaceId,
      };
      if (answered.length && !last.busy && !last.preview && last.success_notice && last.status_unlocked && last.same_workspace) {
        return { workspaceId, clickedAt, policyStatus: answered[0]!, policyResponses: answered.length };
      }
      if (Date.now() > deadline) throw new Error(`rotation did not complete within ${timeout} ms: ${JSON.stringify(last)}`);
      await profile.page.waitForTimeout(100);
    }
  } finally {
    profile.page.off('request', onRequest);
    profile.page.off('response', onResponse);
  }
}

/**
 * Recovery backup (Harness 48): opens the Encryption panel normally, then the card's native "Recovery backup" disclosure with ONE summary click only if
 * it is closed (web index.html details.e1-recovery, closed by default), and requires the passphrase input visible. No force, unhide or store writes.
 */
export async function openRecoveryBackup(profile: Profile, timeout = 10_000) {
  await openPanel(profile);
  const summary = $(profile, 'recoveryBackupSummary');
  if ((await summary.count()) !== 1) throw new Error(`recovery backup: expected one Recovery backup disclosure in the Encryption card, found ${await summary.count()}`);
  if (!(await summary.evaluate((el) => (el.parentElement as HTMLDetailsElement).open))) await summary.click();
  await visible(profile, 'backupPassphrase', timeout);
}

/** Verified rows authored by `npub` (count), e.g. bot replies. */
export async function verifiedCountBy(profile: Profile, npub: string): Promise<number> {
  return profile.page.locator(`[data-e1-state="verified"][data-author-npub="${npub}"]`).count();
}
