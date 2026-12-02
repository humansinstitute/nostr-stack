#!/usr/bin/env bun
// Real-browser encrypted workflow runner for an isolated egress-v1 run (ENC-12).
//
//   bun scripts/encryption-isolation/workflow/run.ts plan <run>          # read-only: guard, gates, selectors; starts and writes nothing
//   bun scripts/encryption-isolation/workflow/run.ts milestone1 <run> [--headed] [--connect-url tower|origin]
//   bun scripts/encryption-isolation/workflow/run.ts scan <run>          # server-side canary scan only
//   bun scripts/encryption-isolation/workflow/run.ts identities <run>    # read-only F12 durable-identity precondition check
//   bun scripts/encryption-isolation/workflow/run.ts bootstrap-identities <run>  # trusted fixture provisioning of the run's synthetic npubs (gated)
//   bun scripts/encryption-isolation/workflow/run.ts milestone2 <run>    # gate check; bot steps blocked until their contract exists
//
// The stack must already be up (`enc-iso.ts up <run>`); this runner never starts, stops or restarts
// services. Every UI action goes through the selector contract in contract.ts. Private canaries,
// identities, invitation links and backups stay in memory or in the run's 0700 private directory.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { canonicalWebRoot, diffLiveSnapshots, isOwnedProcess, newIdentity, validateRunId, type Identity, type LiveSnapshot, type RunConfig, type RunResources, type RunSecrets } from '../lib';
import { CanaryScanner, canaryRef, generateCanaries, CANARY_IDS, type Canaries, type CanaryHit } from './canaries';
import { STEPS, UI, blockedSteps, checkSelectors, forcedRollProblems, postRevocationDenials, postRevocationLeaks, prerequisiteBlock, protectedIds, streamsUsed, unclassifiedAfterRevocation, type StepStatus, type UiKey } from './contract';
import { fingerprintDrift, guardRun, latestEgressProbeProblem, loadedSourceProblem, milestoneGateProblems, newestSourceMtime, observeFingerprint, parseGateManifest, type Component, type Fingerprint, type GateManifest, type Milestone } from './gates';
import { SIGNER_KIND, dumpProfileLocal, keyMaterialFindings, openProfile, pageSurface, safeScreenshot, scanProfileRequests, writeProfileEvidence, type Profile } from './browser';
import { ownedContainerId, scanServerSide } from './server-scan';
import { bootstrapIdentities, checkDurableIdentities, runSqlInRunPostgres } from './identities';

const HARNESS = resolve(import.meta.dir, '..');
const TOWER_ROOT = resolve(HARNESS, '../..');

type RunFiles = { dir: string; privateDir: string; evidence: string; config: RunConfig; secrets: RunSecrets; state: RunResources };

function loadRun(runId: string): RunFiles {
  const dir = join(TOWER_ROOT, 'tmp/encryption-isolation', validateRunId(runId));
  const read = <T>(path: string) => JSON.parse(readFileSync(join(dir, path), 'utf8')) as T;
  if (!existsSync(join(dir, 'run.json'))) throw new Error(`no run ${runId}`);
  return { dir, privateDir: join(dir, 'private'), evidence: join(dir, 'evidence'), config: read('run.json'), secrets: read('private/secrets.json'), state: read('state.json') };
}

function writePrivateJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Run-private values created on first use and reused, so reruns of a run see the same canaries. */
function runPrivate<T>(run: RunFiles, file: string, create: () => T): T {
  const path = join(run.privateDir, file);
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as T;
  const value = create();
  writePrivateJson(path, value);
  return value;
}

function loadManifest(run: RunFiles): GateManifest | null {
  const path = join(run.privateDir, 'gates.json');
  return existsSync(path) ? parseGateManifest(readFileSync(path, 'utf8')) : null;
}

async function observeGated(manifest: GateManifest | null): Promise<Partial<Record<Component, Fingerprint>>> {
  const observed: Partial<Record<Component, Fingerprint>> = {};
  for (const [name, gate] of Object.entries(manifest?.components ?? {}) as [Component, NonNullable<GateManifest['components'][Component]>][]) {
    observed[name] = await observeFingerprint(gate.repo, gate.paths ?? [], gate.commit);
  }
  return observed;
}

async function readiness(run: RunFiles, milestone: Milestone) {
  const manifest = loadManifest(run);
  const runProblems = guardRun({ config: run.config, manifest, canonicalWebRoot: canonicalWebRoot(TOWER_ROOT) });
  const observed = await observeGated(manifest);
  const egressProblem = milestone === 'milestone2' ? latestEgressProbeProblem(run.evidence, true, await autopilotStartedAt(run)) : null;
  const gateProblems = milestoneGateProblems(milestone, manifest, observed, { modelRun: Boolean(run.config.model), egressProblem });
  const apiGate = manifest?.components.api;
  if (apiGate) {
    const loaded = loadedSourceProblem(await towerProcessStartMs(run), await newestSourceMtime(apiGate.repo, apiGate.paths ?? []));
    if (loaded) gateProblems.push(`api: ${loaded}`);
  }
  if (milestone === 'milestone2') {
    const image = await autopilotImageProblem(run);
    if (image) gateProblems.push(`ap: ${image}`);
  }
  const indexPath = join(run.config.sources.web, 'index.html');
  const selectors = existsSync(indexPath) ? checkSelectors(readFileSync(indexPath, 'utf8')) : { present: [] as UiKey[], missing: Object.keys(UI) as UiKey[] };
  return { manifest, observed, runProblems, gateProblems, selectors };
}

/** Start time of the recorded, still-owned run Tower process (PID, start time and owner marker all match). */
async function towerProcessStartMs(run: RunFiles): Promise<number | null> {
  const record = run.state.processes?.tower?.at(-1);
  if (!record) return null;
  const ps = async (field: string) => {
    const proc = Bun.spawn(['ps', '-ww', '-o', `${field}=`, '-p', String(record.pid)], { stdout: 'pipe', stderr: 'ignore' });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? out.trim() : '';
  };
  const observed = { startedAt: await ps('lstart'), command: await ps('command') };
  if (!observed.startedAt || !isOwnedProcess(record, observed)) return null;
  const ms = Date.parse(observed.startedAt);
  return Number.isFinite(ms) ? ms : null;
}

/** The running Autopilot container must use the image the run built and recorded. */
async function autopilotImageProblem(run: RunFiles): Promise<string | null> {
  const id = await ownedContainerId(run.config.runId, run.state, run.config.names.autopilot);
  if (!id) return 'run Autopilot container not running or not owned';
  const recorded = run.state.image;
  if (!recorded || recorded.tag !== run.config.names.autopilotImage) return 'no recorded run Autopilot image';
  const proc = Bun.spawn(['docker', 'inspect', '--format', '{{.Image}}', id], { stdout: 'pipe', stderr: 'ignore' });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) return 'docker inspect failed';
  return out.trim() === recorded.id ? null : 'running Autopilot image is not the recorded run image';
}

/** Start time of the exact run-owned Autopilot container (egress evidence must be newer). */
async function autopilotStartedAt(run: RunFiles): Promise<string | null> {
  const id = await ownedContainerId(run.config.runId, run.state, run.config.names.autopilot);
  if (!id) return null;
  const proc = Bun.spawn(['docker', 'inspect', '--format', '{{.State.StartedAt}}', id], { stdout: 'pipe', stderr: 'ignore' });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return code === 0 ? out.trim() : null;
}

function stamp() { return new Date().toISOString().replace(/[:.]/g, '-'); }

// ---------- plan (read-only) ----------
async function plan(runId: string) {
  const run = loadRun(runId);
  const out: Record<string, unknown> = { run: runId, topology: run.config.topology ?? 'compose-v0 (legacy)', web: run.config.sources.web, model: run.config.model?.id ?? null, ports: run.config.ports };
  for (const milestone of ['milestone1', 'milestone2'] as const) {
    const r = await readiness(run, milestone);
    out[milestone] = { ready: r.runProblems.length === 0 && r.gateProblems.length === 0, runProblems: r.runProblems, gateProblems: r.gateProblems };
    out.selectors = { present: r.selectors.present.length, missing: r.selectors.missing, blockedSteps: blockedSteps(r.selectors.missing) };
    out.observedFingerprints = Object.fromEntries(Object.entries(r.observed).map(([k, fp]) => [k, { commit: fp.commit, branch: fp.branch, diffSha256: fp.diffSha256, untracked: Object.keys(fp.untracked).length }]));
  }
  // Read-only: plan never writes into the target run (it may be refused or owned by someone else).
  console.log(JSON.stringify(out, null, 2));
}

// ---------- step machinery ----------
type StepResult = { id: string; title: string; status: StepStatus; detail: string; at: string };

class Session {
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

const $ = (profile: Profile, key: UiKey) => profile.page.locator(UI[key].selector);
const STATUS_TEXT = { unlocked: 'Key held on this device', locked: 'Locked on this device', waiting: 'No key on this device' } as const;

async function visible(profile: Profile, key: UiKey, timeout = 30_000) { await $(profile, key).first().waitFor({ state: 'visible', timeout }); }

/** Signs in through the normal extension button when the sign-in screen is showing; no-op when already signed in. */
async function login(profile: Profile) {
  const button = $(profile, 'loginExtension');
  if (await button.isVisible()) await button.click();
}

async function connect(profile: Profile, url: string) {
  await $(profile, 'connectUrl').fill(url);
  await $(profile, 'connectSubmit').click();
  const confirm = $(profile, 'connectConfirm');
  await confirm.or($(profile, 'createSubmit')).or($(profile, 'workspaceRow')).first().waitFor({ state: 'visible', timeout: 30_000 });
  if (await confirm.isVisible()) await confirm.click();
}

async function openPanel(profile: Profile) {
  if (!(await $(profile, 'accessCard').isVisible())) await $(profile, 'openAccessPanel').click();
  await visible(profile, 'accessCard');
}

async function expectStatus(profile: Profile, text: string, timeout = 60_000) {
  await profile.page.locator(`${UI.status.selector}:text-is("${text}")`).waitFor({ state: 'visible', timeout });
}

/** A record the UI rendered as verified, authored by `npub`, containing `text`. */
function verifiedRecord(profile: Profile, text: string, npub?: string) {
  const author = npub ? `[data-author-npub="${npub}"]` : '';
  return profile.page.locator(`[data-e1-state="verified"]${author}`).filter({ hasText: text });
}

async function expectRendered(profile: Profile, text: string, npub?: string, timeout = 60_000) {
  await verifiedRecord(profile, text, npub).first().waitFor({ state: 'visible', timeout });
}

function hitsIn(scanner: CanaryScanner, source: string, content: string): CanaryHit[] { return scanner.scan(source, content); }

async function assertNoLocalPlaintext(profile: Profile, scanner: CanaryScanner, label: string, ids: readonly string[] = CANARY_IDS) {
  const found = [
    ...hitsIn(scanner, `${profile.name}:${label}:storage`, await dumpProfileLocal(profile)),
    ...hitsIn(scanner, `${profile.name}:${label}:dom`, await pageSurface(profile.page)),
  ].filter((hit) => ids.includes(hit.id));
  if (found.length) throw new Error(`plaintext canaries present: ${found.map((h) => `${h.id}@${h.source}`).join(', ')}`);
}

async function invite(owner: Profile, recipient: Profile, recipientNpub: string, session: Session): Promise<void> {
  await openPanel(owner);
  await $(owner, 'inviteNpub').fill(recipientNpub);
  await $(owner, 'inviteSubmit').click();
  await visible(owner, 'inviteLink');
  const link = await $(owner, 'inviteLink').inputValue();
  session.secretsInMemory.push(link, new URL(link).hash);
  // Same application on the recipient's own origin; path and secret fragment are unchanged.
  const target = new URL(link);
  const local = new URL(recipient.origin);
  target.protocol = local.protocol; target.host = local.host;
  await recipient.page.goto(target.toString(), { waitUntil: 'domcontentloaded' });
}

// ---------- milestone 1 ----------
async function milestone1(runId: string, flags: Map<string, string>) {
  const run = loadRun(runId);
  const r = await readiness(run, 'milestone1');
  if (r.runProblems.length || r.gateProblems.length) {
    console.error(JSON.stringify({ refused: true, runProblems: r.runProblems, gateProblems: r.gateProblems }, null, 2));
    process.exitCode = 6;
    return;
  }
  for (const url of [run.config.urls.tower, run.config.urls.webA, run.config.urls.webB]) {
    const ok = await fetch(url, { signal: AbortSignal.timeout(5000) }).then((res) => res.status < 500).catch(() => false);
    if (!ok) throw new Error(`run service not reachable at ${url}; start the stack with enc-iso.ts up first`);
  }
  const canaries = runPrivate<Canaries>(run, 'canaries.json', generateCanaries);
  const extra = runPrivate<{ userC: Identity }>(run, 'workflow-identities.json', () => ({ userC: newIdentity() }));
  const durable = await checkDurableIdentities(runId, run.config, run.state, workflowNpubs(run, extra.userC, false));
  if (durable.missing.length) {
    console.error(JSON.stringify({ refused: true, reason: 'durable identity precondition (F12) not met; run the agreed trusted bootstrap first', missing: durable.missing, status: durable.status }, null, 2));
    process.exitCode = 6;
    return;
  }
  const scanner = new CanaryScanner(canaries);
  const session = new Session(canaries, r.selectors.missing);
  const evidence = join(run.evidence, `workflow-${stamp()}`);
  mkdirSync(evidence, { recursive: true });
  const ids = run.secrets.identities;
  const connectUrl = flags.get('connect-url') === 'origin' ? null : run.config.urls.tower;
  const headed = flags.has('headed');
  const towerOrigin = run.config.urls.tower;
  await spawnEncIso(['snapshot', runId, 'workflow-pre']);

  const profiles: Profile[] = [];
  const open = async (name: string, role: 'webA' | 'webB', identity: Identity) => {
    const profile = await openProfile({ name, origin: run.config.urls[role], identity, profileDir: join(run.dir, 'browsers', `workflow-${name}-${stamp()}`), towerOrigin, headed });
    profiles.push(profile);
    return profile;
  };
  const shot = (profile: Profile, label: string) => safeScreenshot(profile.page, join(evidence, `${label}-${profile.name}.png`));
  let workspaceId = '';

  try {
    const A = await open('A', 'webA', ids.userA);
    const B = await open('B', 'webB', ids.userB);

    await session.step('M1.1', async () => {
      await login(A);
      await connect(A, connectUrl ?? A.origin);
      await $(A, 'createEncrypted').locator('input[type="checkbox"]').check();
      await $(A, 'createSubmit').click();
      await openPanel(A);
      await expectStatus(A, STATUS_TEXT.unlocked);
      workspaceId = (await $(A, 'accessCard').getAttribute('data-workspace-id')) ?? '';
      if (!/^[0-9a-f-]{36}$/.test(workspaceId)) throw new Error('access card exposes no workspace UUID');
      await shot(A, 'm1-1-created');
      return `workspace ${workspaceId}`;
    });

    await session.step('M1.2', async () => {
      await $(A, 'newThread').first().click();
      await $(A, 'composer').first().fill(canaries.message);
      await $(A, 'composer').first().press('Enter');
      await expectRendered(A, canaries.message, A.npub);
      await $(A, 'newTask').fill(canaries.taskTitle);
      await $(A, 'newTask').press('Enter');
      await expectRendered(A, canaries.taskTitle, A.npub);
      await verifiedRecord(A, canaries.taskTitle).first().click();
      await $(A, 'taskDescription').fill(canaries.taskBody);
      await $(A, 'taskDescription').press('Tab');
      await $(A, 'newDocument').first().click();
      await $(A, 'docTitleInput').fill(canaries.docTitle);
      await $(A, 'docCreateSubmit').click();
      await $(A, 'docEditor').first().fill(canaries.docBody);
      await expectRendered(A, canaries.docTitle, A.npub);
      await shot(A, 'm1-2-records');
    });

    await session.step('M1.3', async () => {
      // F12: every synthetic identity signs in (durable identity) before it is exposed in an invite.
      await login(B);
      await invite(A, B, B.npub, session);
      await login(B);
      await visible(B, 'joinBanner');
      await $(B, 'acceptInvite').click();
      await visible(B, 'checkAccess');
      await visible(B, 'composerLocked');
      await assertNoLocalPlaintext(B, scanner, 'before-grant');
      await shot(B, 'm1-3-locked');
    });

    await session.step('M1.4', async () => {
      await openPanel(A);
      await $(A, 'refreshPending').click();
      const row = $(A, 'pendingItem').and(A.page.locator(`[data-recipient-npub="${B.npub}"]`));
      await row.waitFor({ state: 'visible', timeout: 60_000 });
      const history = $(A, 'shareHistory');
      if (!(await history.isChecked())) throw new Error('share-history is not checked by default');
      await row.locator(UI.confirmAccess.selector).click();
      await $(B, 'checkAccess').click();
      for (const text of [canaries.message, canaries.taskTitle, canaries.docTitle]) await expectRendered(B, text, A.npub, 90_000);
      await shot(B, 'm1-4-history');
    });

    await session.step('M1.5', async () => {
      await verifiedRecord(B, canaries.taskTitle).first().click();
      await $(B, 'taskDescription').fill(`${canaries.taskBody} ${canaries.editByB}`);
      await $(B, 'taskDescription').press('Tab');
      await expectRendered(A, canaries.editByB, B.npub, 90_000);
    });

    await session.step('M1.6', async () => {
      const C = await open('C', 'webB', extra.userC);
      await login(C);
      await invite(A, C, C.npub, session);
      await login(C);
      await $(C, 'acceptInvite').click();
      await visible(C, 'composerLocked');
      if (await C.page.locator('input[type="file"]:enabled').count()) throw new Error('an enabled file input is available to a member without a grant');
      await $(C, 'searchInput').fill(canaries.message.split(' ').at(-1)!);
      await C.page.waitForTimeout(2000);
      await assertNoLocalPlaintext(C, scanner, 'no-grant');
      await shot(C, 'm1-6-no-grant');
    });

    await session.step('M1.7', async () => {
      await openPanel(B);
      await $(B, 'lock').click();
      await expectStatus(B, STATUS_TEXT.locked);
      await assertNoLocalPlaintext(B, scanner, 'locked');
      await $(B, 'logout').first().click();
      B.switchIdentity(extra.userC);
      await login(B);
      await assertNoLocalPlaintext(B, scanner, 'account-switched');
      await $(B, 'logout').first().click();
      B.switchIdentity(ids.userB);
      await login(B);
      await openPanel(B);
      await $(B, 'unlock').click();
      await expectStatus(B, STATUS_TEXT.unlocked);
      await expectRendered(B, canaries.message, A.npub, 90_000);
    });

    await session.step('M1.8', async () => {
      await B.context.setOffline(true);
      await openPanel(A);
      await $(A, 'rotate').click();
      await expectStatus(A, STATUS_TEXT.unlocked);
      if (await $(A, 'retry').isVisible()) throw new Error('rotation left an unconfirmed change');
      await $(A, 'composer').first().fill(canaries.postRollMessage);
      await $(A, 'composer').first().press('Enter');
      await expectRendered(A, canaries.postRollMessage, A.npub);
      await B.context.setOffline(false);
      await openPanel(B);
      await $(B, 'sync').click();
      await expectRendered(B, canaries.postRollMessage, A.npub, 90_000);
    });

    await session.step('M1.9', async () => {
      const passphrase = randomBytes(18).toString('base64url');
      session.secretsInMemory.push(passphrase);
      await openPanel(A);
      await $(A, 'backupPassphrase').fill(passphrase);
      await $(A, 'exportBackup').click();
      await visible(A, 'backupText');
      const backup = await $(A, 'backupText').inputValue();
      session.secretsInMemory.push(backup);
      const A2 = await open('A2', 'webA', ids.userA);
      await login(A2);
      await connect(A2, connectUrl ?? A2.origin);
      await $(A2, 'workspaceRow').first().click();
      await openPanel(A2);
      await $(A2, 'backupPassphrase').fill(passphrase);
      await $(A2, 'restoreText').fill(backup);
      await $(A2, 'restoreBackup').click();
      await expectStatus(A2, STATUS_TEXT.unlocked);
      for (const text of [canaries.message, canaries.taskTitle]) await expectRendered(A2, text, A.npub, 90_000);
    });

    await session.step('M1.10', async () => {
      // A's state before removal: the policy generation the no-forced-roll check compares against.
      await openPanel(A);
      await $(A, 'sync').click();
      await A.page.waitForTimeout(3000);
      await $(A, 'memberAdmin').waitFor({ state: 'visible', timeout: 30_000 }).catch(async () => { await openPanel(A); });
      await A.page.locator(`${UI.memberRemove.selector}[data-member-npub="${B.npub}"]`).click();
      const revokedAt = new Date().toISOString();
      await $(A, 'composer').first().fill(canaries.afterRevokeByA);
      await $(A, 'composer').first().press('Enter');
      await expectRendered(A, canaries.afterRevokeByA, A.npub);
      await openPanel(B);
      await $(B, 'sync').click();
      const composer = $(B, 'composer').first();
      if (await composer.isEditable().catch(() => false)) { await composer.fill(canaries.postRevokeWriteByB); await composer.press('Enter'); }
      await B.page.waitForTimeout(10_000);
      await openPanel(A);
      await $(A, 'sync').click();
      await A.page.waitForTimeout(3000);
      const ids = protectedIds([...A.requests, ...B.requests], workspaceId, revokedAt);
      const leaks = postRevocationLeaks(B.responses, ids, revokedAt);
      if (leaks.length) throw new Error(`removed member still served: ${JSON.stringify(leaks.slice(0, 5))}`);
      if (postRevocationDenials(B.responses, ids, revokedAt) === 0) throw new Error('no denied request observed for the removed member; revocation not exercised');
      const streams = streamsUsed(B.responses, B.frames.map((f) => new URL(f.url).pathname));
      if (streams.length) throw new Error(`removed member used streams (${streams.join(', ')}); a dedicated stream probe is required to judge them`);
      const roll = forcedRollProblems([...A.requests, ...B.requests], A.stateBodies, revokedAt);
      if (roll.length) throw new Error(roll.join('; '));
      const unclassified = unclassifiedAfterRevocation(B.responses, ids, revokedAt);
      writeFileSync(join(evidence, 'revocation.json'), JSON.stringify({ revokedAt, protectedIdCount: ids.size, unclassifiedAfterRevocation: unclassified, streams: 'not_exercised (E1 UI pull-only)' }, null, 2) + '\n');
      if (await verifiedRecord(B, canaries.afterRevokeByA).count()) throw new Error('removed member rendered content written after removal');
      if (await verifiedRecord(A, canaries.postRevokeWriteByB).count()) throw new Error('write by removed member reached A');
      const retained = await verifiedRecord(B, canaries.message).count();
      return `retained earlier DOM copies on B: ${retained} (accepted semantics)`;
    });
  } finally {
    // M1.11 always runs: server scan, request scan, key material, signer audit, live diff.
    await session.step('M1.11', async () => {
      const findings: string[] = [];
      for (const profile of profiles) {
        writeProfileEvidence(evidence, profile);
        const reqHits = scanProfileRequests(profile, scanner);
        if (reqHits.length) findings.push(`request canaries ${profile.name}: ${reqHits.map((h) => `${h.id}@${h.source}`).join('; ')}`);
        // Invitation fragments, backups and passphrases are client-only; none may reach any server request.
        const leakedSecret = profile.requests.some((req) => session.secretsInMemory.some((secret) => secret.length > 8 && `${req.url}\n${req.bodyBase64 ? Buffer.from(req.bodyBase64, 'base64').toString('latin1') : ''}`.includes(secret.replace(/^#/, ''))));
        if (leakedSecret) findings.push(`client-only invite/backup secret sent to server by ${profile.name}`);
        const surface = `${await pageSurface(profile.page).catch(() => '')}\n${await dumpProfileLocal(profile).catch(() => '')}`;
        const keys = keyMaterialFindings(surface, [ids.userA, ids.userB, extra.userC]);
        if (keys.length) findings.push(`key material in ${profile.name}: ${keys.join(', ')}`);
        if (profile.signerCalls.some((call) => !call.allowed)) findings.push(`signer denied a foreign-origin call in ${profile.name}`);
      }
      const server = await scanServerSide({ runDir: run.dir, config: run.config, secrets: run.secrets, state: loadRun(runId).state, scanner, milestone: 1 });
      writeFileSync(join(evidence, 'server-scan.json'), JSON.stringify(server, null, 2) + '\n');
      if (server.hits.length) findings.push(`server-side canaries: ${server.hits.map((h) => `${h.id}@${h.source}`).join('; ')}`);
      if (server.incompleteRequired.length) findings.push(`required server sources not read: ${server.incompleteRequired.join('; ')}`);
      // Served source must be the gated source for the whole run (the pilot web is served live from its checkout).
      const drift = fingerprintDrift(r.observed, await observeGated(r.manifest));
      if (drift.length) findings.push(`gated source changed during the run: ${drift.join(', ')}`);
      await spawnEncIso(['snapshot', runId, 'workflow-post']);
      const diff = diffLiveSnapshots(runId, readSnapshot(run, 'workflow-pre'), readSnapshot(run, 'workflow-post'));
      writeFileSync(join(evidence, 'live-diff.json'), JSON.stringify(diff, null, 2) + '\n');
      if (!diff.ok) findings.push(`live containers changed: ${JSON.stringify(diff)}`);
      if (findings.length) throw new Error(findings.join(' | '));
      const notApplicable = server.sources.filter((row) => row.status === 'not_applicable').map((row) => row.source);
      return `${server.sources.filter((row) => row.status === 'ok').length} server sources read, all required read; not_applicable: ${notApplicable.join(', ') || 'none'}; gated sources unchanged; live diff ok`;
    });
    for (const profile of profiles) await profile.context.close().catch(() => {});
    const summary = {
      run: runId, at: new Date().toISOString(), signer: SIGNER_KIND, workspaceId,
      sources: Object.fromEntries(Object.entries(r.observed).map(([k, fp]) => [k, { commit: fp.commit, diffSha256: fp.diffSha256 }])),
      canaries: CANARY_IDS.map((id) => canaryRef(id, canaries[id])),
      steps: [
        ...session.rows,
        ...STEPS.filter((step) => !session.results.has(step.id)).map((step) => ({
          id: step.id, title: step.title, status: (step.milestone === 1 ? 'blocked' : 'untested') as StepStatus,
          detail: step.milestone === 1 ? 'not executed: run aborted before this step' : 'not part of milestone 1 (not implemented or gated)', at: '',
        })),
      ],
    };
    writeFileSync(join(evidence, 'results.json'), JSON.stringify(summary, null, 2) + '\n');
    console.log(`[workflow] evidence: ${evidence}`);
    if (session.rows.some((row) => row.status !== 'pass')) process.exitCode = 7;
  }
}

/** Synthetic npubs the workflow exposes. The bot npub comes from the run's Autopilot record (milestone 2). */
function workflowNpubs(run: RunFiles, userC: Identity, withBot: boolean): Record<string, string> {
  const out: Record<string, string> = { A: run.secrets.identities.userA.npub, B: run.secrets.identities.userB.npub, C: userC.npub };
  if (withBot) {
    const bot = (run.config as RunConfig & { autopilot?: { botNpub?: string | null } }).autopilot?.botNpub;
    if (!bot) throw new Error('run has no recorded Autopilot bot npub');
    out.bot = bot;
  }
  return out;
}

/**
 * Trusted fixture provisioning of the run's own synthetic identities (approved harness-only exception).
 * Refuses before any write unless the run guard and milestone-1 component gates pass (manager-cleared
 * run start), the Postgres container is the exact owned one and no npub is pre-claimed.
 */
async function bootstrap(runId: string) {
  const run = loadRun(runId);
  const extra = runPrivate<{ userC: Identity }>(run, 'workflow-identities.json', () => ({ userC: newIdentity() }));
  const withBot = Boolean((run.config as RunConfig & { autopilot?: { botNpub?: string | null } }).autopilot?.botNpub);
  const labelled = workflowNpubs(run, extra.userC, withBot);
  const report = await bootstrapIdentities({
    guardProblems: async () => { const r = await readiness(run, 'milestone1'); return [...r.runProblems, ...r.gateProblems]; },
    identities: labelled,
    runSql: (sql) => runSqlInRunPostgres(runId, run.config, run.state, sql),
    verify: (ids) => checkDurableIdentities(runId, run.config, run.state, ids),
  });
  mkdirSync(run.evidence, { recursive: true });
  writeFileSync(join(run.evidence, `identity-bootstrap-${stamp()}.json`), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ inserted: report.inserted, skippedExistingActor: report.skippedExistingActor, alreadyPresent: report.alreadyPresent, bot: withBot ? 'included' : 'not yet recorded (rerun after Autopilot is up)', provenance: report.provenance }, null, 2));
}

async function identities(runId: string) {
  const run = loadRun(runId);
  const extra = runPrivate<{ userC: Identity }>(run, 'workflow-identities.json', () => ({ userC: newIdentity() }));
  const withBot = Boolean((run.config as RunConfig & { autopilot?: { botNpub?: string | null } }).autopilot?.botNpub);
  const result = await checkDurableIdentities(runId, run.config, run.state, workflowNpubs(run, extra.userC, withBot));
  console.log(JSON.stringify({ ...result, npubs: workflowNpubs(run, extra.userC, withBot) }, null, 2));
  if (result.missing.length) process.exitCode = 6;
}

function readSnapshot(run: RunFiles, label: string): LiveSnapshot {
  return JSON.parse(readFileSync(join(run.evidence, `snapshot-${label}.json`), 'utf8')) as LiveSnapshot;
}

async function spawnEncIso(args: string[]) {
  const proc = Bun.spawn(['bun', join(HARNESS, 'enc-iso.ts'), ...args], { cwd: TOWER_ROOT, stdout: 'inherit', stderr: 'inherit' });
  if ((await proc.exited) !== 0) throw new Error(`enc-iso ${args[0]} failed`);
}

async function scanOnly(runId: string) {
  const run = loadRun(runId);
  const canariesPath = join(run.privateDir, 'canaries.json');
  if (!existsSync(canariesPath)) throw new Error('no canaries for this run yet; run milestone1 first');
  const scanner = new CanaryScanner(JSON.parse(readFileSync(canariesPath, 'utf8')) as Canaries);
  const report = await scanServerSide({ runDir: run.dir, config: run.config, secrets: run.secrets, state: run.state, scanner, milestone: run.config.e1Executor ? 2 : 1 });
  mkdirSync(run.evidence, { recursive: true });
  writeFileSync(join(run.evidence, `server-scan-${stamp()}.json`), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ sources: report.sources.length, incompleteRequired: report.incompleteRequired, hits: report.hits }, null, 2));
  if (report.hits.length) process.exitCode = 8;
  else if (report.incompleteRequired.length) process.exitCode = 9;
}

async function milestone2(runId: string) {
  const run = loadRun(runId);
  const r = await readiness(run, 'milestone2');
  const problems = [...r.runProblems, ...r.gateProblems];
  if (!run.config.e1Executor) problems.push('autopilot: run not initialised with --e1-executor (restricted executor mode)');
  // The bot join (shared OOB invite token + Autopilot fetching its own grants) has no agreed contract
  // yet; the runner refuses to improvise one. See the handoff PATH.md, question Q2.
  problems.push('bot join contract (OOB invite token format and Autopilot self-fetch of grants) not agreed');
  console.log(JSON.stringify({ milestone2: 'blocked', problems }, null, 2));
  process.exitCode = 6;
}

if (import.meta.main) {
  const [command, runId, ...rest] = Bun.argv.slice(2);
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    if (!rest[i]!.startsWith('--')) continue;
    const next = rest[i + 1];
    if (next && !next.startsWith('--')) { flags.set(rest[i]!.slice(2), next); i += 1; } else flags.set(rest[i]!.slice(2), '');
  }
  try {
    if (!command || !runId) throw new Error('usage: run.ts <plan|identities|bootstrap-identities|milestone1|milestone2|scan> <run> [--headed] [--connect-url tower|origin]');
    if (command === 'plan') await plan(runId);
    else if (command === 'milestone1') await milestone1(runId, flags);
    else if (command === 'milestone2') await milestone2(runId);
    else if (command === 'scan') await scanOnly(runId);
    else if (command === 'identities') await identities(runId);
    else if (command === 'bootstrap-identities') await bootstrap(runId);
    else throw new Error(`unknown command ${command}`);
  } catch (error) {
    console.error(`[workflow] ${(error as Error).message}`);
    process.exit(1);
  }
}
