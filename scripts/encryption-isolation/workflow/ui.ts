// Normal-UI helpers and the step machinery shared by every milestone. All actions go through the
// selector contract; page.evaluate is used only for read-only storage inspection (browser.ts).
import { CANARY_IDS, type Canaries, type CanaryHit, type CanaryScanner } from './canaries';
import { STEPS, UI, prerequisiteBlock, type StepStatus, type UiKey } from './contract';
import { dumpProfileLocal, pageSurface, type Profile } from './browser';
import { parseInviteToken, tokenFromInviteLink } from './bot';

// ---------- step machinery ----------
export type StepResult = { id: string; title: string; status: StepStatus; detail: string; at: string };

export class Session {
  readonly results = new Map<string, StepStatus>();
  readonly rows: StepResult[] = [];
  readonly secretsInMemory: string[] = [];

  constructor(readonly canaries: Canaries, readonly missing: readonly UiKey[]) {}

  /** Never let a canary, invitation link or backup reach evidence through an error message. */
  scrub(text: string): string {
    let out = text;
    for (const id of CANARY_IDS) out = out.split(this.canaries[id]).join(`<canary:${id}>`);
    for (const secret of this.secretsInMemory) if (secret) out = out.split(secret).join('<secret>');
    return out.slice(0, 600);
  }

  async step(id: string, body: () => Promise<string | void>) {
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
    const prerequisite = prerequisiteBlock(spec, this.results);
    if (prerequisite) return record('blocked', prerequisite);
    try {
      record('pass', (await body()) ?? '');
    } catch (error) {
      record('fail', (error as Error).message);
    }
  }
}

export const $ = (profile: Profile, key: UiKey) => profile.page.locator(UI[key].selector);
export const STATUS_TEXT = { unlocked: 'Key held on this device', locked: 'Locked on this device', waiting: 'No key on this device' } as const;

export async function visible(profile: Profile, key: UiKey, timeout = 30_000) { await $(profile, key).first().waitFor({ state: 'visible', timeout }); }

/** Signs in through the normal extension button when the sign-in screen is showing; no-op when already signed in. */
export async function login(profile: Profile) {
  const button = $(profile, 'loginExtension');
  if (await button.isVisible()) await button.click();
}

export async function connect(profile: Profile, url: string) {
  // New-user onboarding hides Connect behind "Connect an existing workspace…"; PG mode collapses the URL
  // form inside "Add an existing NStack". Open each only when the URL field is not already visible.
  const urlField = $(profile, 'connectUrl');
  if (!(await urlField.isVisible())) {
    await $(profile, 'connectExisting').or($(profile, 'connectByoSummary')).first().waitFor({ state: 'visible', timeout: 30_000 });
    if (await $(profile, 'connectExisting').isVisible()) await $(profile, 'connectExisting').click();
    if (!(await urlField.isVisible())) await $(profile, 'connectByoSummary').click();
  }
  await urlField.fill(url);
  await $(profile, 'connectSubmit').click();
  const confirm = $(profile, 'connectConfirm');
  await confirm.or($(profile, 'createSubmit')).or($(profile, 'workspaceRow')).first().waitFor({ state: 'visible', timeout: 30_000 });
  if (await confirm.isVisible()) await confirm.click();
}

/** Opens an avatar-menu entry: the menu is opened first when the entry is hidden. */
async function clickAvatarEntry(profile: Profile, key: UiKey) {
  const entry = profile.page.locator(`${UI[key].selector}:visible`).first();
  if (!(await entry.count())) await $(profile, 'avatarMenu').first().click();
  await profile.page.locator(`${UI[key].selector}:visible`).first().click();
}

/** Manage Workspace through whichever normal opener is visible (sidebar option or avatar menu). */
export async function openManageWorkspace(profile: Profile) {
  await clickAvatarEntry(profile, 'manageWorkspace');
}

/** Settings > Encryption, reached through the normal Manage Workspace path. */
/**
 * The normal post-create/join gate ("You've been added… Continue to load the workspace data"): click
 * Continue and wait until it closes. Its error step ("could not be loaded") fails clearly instead of retrying.
 */
export async function passAccessGate(profile: Profile, appearTimeout = 0) {
  const gate = profile.page.locator(`${UI.accessGate.selector}:visible`);
  if (appearTimeout) await gate.first().waitFor({ state: 'visible', timeout: appearTimeout }).catch(() => {});
  if (!(await gate.count())) return;
  const error = profile.page.locator(`${UI.accessGate.selector} h2:visible`).filter({ hasText: 'could not be loaded' });
  if (await error.count()) throw new Error('workspace access gate: workspace data could not be loaded');
  const proceed = profile.page.locator(UI.accessGateContinue.selector).first();
  if (await proceed.count()) await proceed.click();
  await gate.first().waitFor({ state: 'hidden', timeout: 120_000 }).catch(async () => {
    if (await error.count()) throw new Error('workspace access gate: workspace data could not be loaded');
    throw new Error('workspace access gate did not close');
  });
}

export async function openPanel(profile: Profile) {
  await passAccessGate(profile);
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

/** Tasks view (task create bar and task rows). */
export async function goTasks(profile: Profile) {
  await passAccessGate(profile);
  if (await $(profile, 'newTask').first().isVisible()) return;
  await $(profile, 'navTasks').first().click();
  await $(profile, 'newTask').first().waitFor({ state: 'visible', timeout: 30_000 });
}

/** Artefacts view (documents). */
export async function goDocs(profile: Profile) {
  await passAccessGate(profile);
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

/** Check access, then wait for a fresh encryption-state response body (policy generation evidence). */
export async function syncAndAwaitState(profile: Profile) {
  const before = profile.stateBodies.length;
  await openPanel(profile);
  await $(profile, 'sync').click();
  await waitUntil(() => profile.stateBodies.length > before, 30_000, `a fresh encryption state response for ${profile.name}`);
}

/** Members list (admins): Manage Workspace -> Groups & Members -> members sub-tab. */
export async function openMembers(profile: Profile) {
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
  await verifiedRecord(profile, taskTitle).first().click();
  await profile.page.locator('.task-description-section').filter({ hasText: text }).first().waitFor({ state: 'visible', timeout });
}

/** Document body as rendered in the open document (viewer or editor), opened through the document row. */
export async function expectDocBody(profile: Profile, docTitle: string, text: string, timeout = 60_000) {
  await goDocs(profile);
  await verifiedRecord(profile, docTitle).first().click();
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
  await pick('writeContextScope', 'scope');
  await pick('writeContextChannel', 'writable channel');
  await $(profile, 'writeContextContinue').click();
  await profile.page.locator(`${UI.writeContext.selector}:visible`).first().waitFor({ state: 'hidden', timeout: 30_000 });
}

/** Task description: Edit description -> type -> Save (no blur/Enter commit). */
export async function editTaskDescription(profile: Profile, taskTitle: string, text: string) {
  await goTasks(profile);
  await verifiedRecord(profile, taskTitle).first().click();
  await $(profile, 'taskDescriptionEdit').click();
  await $(profile, 'taskDescriptionEditor').first().fill(text);
  await $(profile, 'taskSave').click();
  await $(profile, 'taskSave').waitFor({ state: 'hidden', timeout: 30_000 });
}

/** Document body: mode chip (enter edit, takes the lease) -> type -> mode chip (save and exit). */
export async function editDocumentBody(profile: Profile, text: string) {
  await $(profile, 'docModeChip').first().click();
  await $(profile, 'docEditor').first().fill(text);
  await $(profile, 'docModeChip').first().click();
}

export async function expectStatus(profile: Profile, text: string, timeout = 60_000) {
  await profile.page.locator(`${UI.status.selector}:text-is("${text}")`).waitFor({ state: 'visible', timeout });
}

/** A record the UI rendered as verified, authored by `npub`, containing `text`. */
export function verifiedRecord(profile: Profile, text: string, npub?: string) {
  const author = npub ? `[data-author-npub="${npub}"]` : '';
  return profile.page.locator(`[data-e1-state="verified"]${author}`).filter({ hasText: text });
}

export async function expectRendered(profile: Profile, text: string, npub?: string, timeout = 60_000) {
  await verifiedRecord(profile, text, npub).first().waitFor({ state: 'visible', timeout });
}

export function hitsIn(scanner: CanaryScanner, source: string, content: string): CanaryHit[] { return scanner.scan(source, content); }

export async function assertNoLocalPlaintext(profile: Profile, scanner: CanaryScanner, label: string, ids: readonly string[] = CANARY_IDS) {
  const found = [
    ...hitsIn(scanner, `${profile.name}:${label}:storage`, await dumpProfileLocal(profile)),
    ...hitsIn(scanner, `${profile.name}:${label}:dom`, await pageSurface(profile.page)),
  ].filter((hit) => ids.includes(hit.id));
  if (found.length) throw new Error(`plaintext canaries present: ${found.map((h) => `${h.id}@${h.source}`).join(', ')}`);
}

export async function invite(owner: Profile, recipient: Profile, recipientNpub: string, secretsInMemory: string[]): Promise<string> {
  await openPanel(owner);
  await $(owner, 'inviteNpub').fill(recipientNpub);
  await $(owner, 'inviteSubmit').click();
  await visible(owner, 'inviteLink');
  const link = await $(owner, 'inviteLink').inputValue();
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


/** Fresh encrypted workspace through Connect > New workspace > Encrypted; returns its UUID from the access card. */
export async function createEncryptedWorkspace(profile: Profile, connectUrl: string): Promise<string> {
  await login(profile);
  await connect(profile, connectUrl);
  await $(profile, 'createEncrypted').locator('input[type="checkbox"]').check();
  await $(profile, 'createSubmit').click();
  await passAccessGate(profile, 60_000);
  await openPanel(profile);
  await expectStatus(profile, STATUS_TEXT.unlocked);
  const workspaceId = (await $(profile, 'accessCard').getAttribute('data-workspace-id')) ?? '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(workspaceId)) throw new Error('access card exposes no workspace UUID');
  return workspaceId;
}

/** Starts a thread with a root message and opens it (replies then go to the thread composer). */
export async function startThread(profile: Profile, rootText: string) {
  await sendMessage(profile, rootText);
  await expectRendered(profile, rootText, profile.npub);
  await verifiedRecord(profile, rootText).first().click();
  await visible(profile, 'threadComposer');
}

export async function sendThreadReply(profile: Profile, text: string) {
  await $(profile, 'threadComposer').first().fill(text);
  await $(profile, 'threadComposer').first().press('Enter');
}

/**
 * Reply that mentions an agent through the normal picker: typing '@' + query and choosing the result
 * inserts the structured mention and the canonical visible body tag; then the rest of the text is typed.
 */
export async function sendThreadMention(profile: Profile, mentionQuery: string, agentNpub: string, text: string) {
  const composer = $(profile, 'threadComposer').first();
  await composer.click();
  await composer.pressSequentially(`@${mentionQuery}`, { delay: 30 });
  const result = profile.page.locator(UI.mentionResult.selector).filter({ hasText: mentionQuery }).first();
  await result.waitFor({ state: 'visible', timeout: 15_000 });
  await result.click();
  await composer.pressSequentially(` ${text}`, { delay: 10 });
  const tagged = (await composer.innerHTML()).includes(agentNpub) || (await composer.innerText()).includes(mentionQuery);
  if (!tagged) throw new Error('mention picker did not insert the agent mention');
  await composer.press('Enter');
}

/** Manual rotation: Rotate key -> recipient preview -> Confirm. */
export async function rotateKey(profile: Profile) {
  await openPanel(profile);
  await $(profile, 'rotate').click();
  await visible(profile, 'rotationPreview');
  await $(profile, 'rotateConfirm').click();
  await expectStatus(profile, STATUS_TEXT.unlocked);
}

/** Verified rows authored by `npub` (count), e.g. bot replies. */
export async function verifiedCountBy(profile: Profile, npub: string): Promise<number> {
  return profile.page.locator(`[data-e1-state="verified"][data-author-npub="${npub}"]`).count();
}
