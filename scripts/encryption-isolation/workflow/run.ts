#!/usr/bin/env bun
// Real-browser encrypted workflow runner for an isolated egress-v1 run (ENC-12).
//
//   bun scripts/encryption-isolation/workflow/run.ts plan <run>          # read-only: guard, gates, selectors; starts and writes nothing
//   bun scripts/encryption-isolation/workflow/run.ts milestone1 <run> [--headed] [--connect-url tower|origin]
//   bun scripts/encryption-isolation/workflow/run.ts scan <run>          # server-side canary scan only
//   bun scripts/encryption-isolation/workflow/run.ts identities <run>    # read-only F12 durable-identity precondition check
//   bun scripts/encryption-isolation/workflow/run.ts bootstrap-identities <run>  # trusted fixture provisioning of the run's synthetic npubs (gated)
//   bun scripts/encryption-isolation/workflow/run.ts milestone2 <run>    # M2.0-M2.3 real bot, then F.6/F.4/F.5 (restarts only this run's AP)
//   bun scripts/encryption-isolation/workflow/run.ts failures <run>      # F.1-F.3 UI-side failure scenarios (labelled HTTP-layer injection)
//
// The stack must already be up (`enc-iso.ts up <run>`); this runner never starts or stops services. The
// only restart is milestone 2's ownership-verified `enc-iso restart-autopilot` of this run's AP (M2.3, F.4),
// each followed by a fresh egress probe against the new container start. Every UI action goes through the selector contract in contract.ts. Private canaries,
// identities, invitation links and backups stay in memory or in the run's 0700 private directory.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { nip19 } from 'nostr-tools';
import { createHash, randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { canonicalWebRoot, diffLiveSnapshots, isOwnedProcess, newIdentity, validateRunId, type Identity, type LiveSnapshot, type RunConfig, type RunResources, type RunSecrets, toolPolicyEnvProblem, e1ReasonerOf, reasonerEnvProblem, E1_DETERMINISTIC_REASONER, DETERMINISTIC_NOT_QUALIFIED, DETERMINISTIC_NOT_APPLICABLE, holdMarginCheck, E1_DET_HOLD_BOUND_MS, E1_DET_RESTART_MARGIN_MS, E1_DET_HOLD_BOUND_LITERAL } from '../lib';
import { CanaryScanner, canaryRef, generateCanaries, CANARY_IDS, type Canaries } from './canaries';
import { STEPS, UI, blockedSteps, checkSelectors, forcedRollProblems, postRevocationDenials, postRevocationLeaks, protectedIds, streamsUsed, classifySockets, redactSocketUrl, unclassifiedAfterRevocation, type StepStatus, type UiKey } from './contract';
import { fingerprintDrift, guardRun, latestEgressProbeProblem, loadedSourceProblem, milestoneGateProblems, newestSourceMtime, observeFingerprint, parseGateManifest, type Component, type Fingerprint, type GateManifest, type Milestone } from './gates';
import { SIGNER_KIND, dumpProfileLocal, keyMaterialFindings, openProfile, pageSurface, safeScreenshot, scanProfileRequests, writeProfileEvidence, type Profile } from './browser';
import { ownedContainerId, scanServerSide } from './server-scan';
import { $, CURRENT_KEY_NOTICE, STATUS_TEXT, Session, openRecoveryBackup, openInboxConversation, returnAfterReload, returnToPendingChange, expectRetainedThreadComposer, sendAgainRetainedComposer, readOpenedThread, exactMessageRow, openConversationByIdentity, expectRecordRendered, type ThreadIdentity, expandCollapsedTaskLanes, visibleProblems, completeWriteContextIfShown, completeNewDocContextIfNeeded, goDocs, goTasks, expectDocBody, expectTaskBody, createEncryptedWorkspace, rotateKey, sendThreadMention, sendThreadReply, startThread, assertNoLocalPlaintext, backToWorkspace, editDocumentBody, editTaskDescription, expectRendered, expectDocRendered, expectOriginalMessage, openRecentConversation, visibleVerifiedRecord, expectStatus, invite, login, revealInviteLanding, trustInviteForConnect, openExactWorkspace, expectNewThreadComposerLocked, checkAccessAfterGrant, confirmPendingAccess, clickSyncControl, removeMember, openPanel, sendMessage, syncAndAwaitState, verifiedRecord, visible, waitUntil, logout, passAccessGate, finishManualSync, openReturningMemberWorkspace } from './ui';
import { bootstrapIdentities, checkDurableIdentities, runSqlInRunPostgres } from './identities';
import { towerQuery, apControl, apReasonerHold, apGet, apHasExecutable, apDailyLogs, apInspect, apSnapshot, emissionCounts, latestInstruction, threadDigestFromTower, windowAudits, threadOfRoot, botReplyRevisions, authorMessageRevisions, authorInstructions } from './ap';
import { askAgainClaimProblems, askAgainProblems, newApRows, nothingRanProblems, reconcileEvidenceProblems, withheldContentProblems, withheldNoticeProblems } from './f6a';
import { BOT_QUESTION, parseHoldMarkers, parseInstructionExpiry, windowText, judgeHoldBeforeRestart, judgeResumeAfterRestart, BOT_QUESTION_MODE, CONTROL_PATHS, noBotReplyProblem, oneBotReplyProblem, type BotReplyRevision, heldSince, acceptInviteBody, activeSubscriptionProblems, nstackConnectBody, judgeEmissions, judgeThreadReadBinding, lockBody, parseInviteToken, restoreBody, tokenFromInviteLink, tokenMismatches } from './bot';
import { answerCarriesFact, assertQuestionExcludesFact } from './canaries';
import { judgeNotifications, notificationOracleRaw } from './notification-oracle';
import { addMemberToReservedGroup, effectiveWriterPermissions, onlyChannelId, reservedGroupId, writerProblems, type ReservedWriterGroup, type WriterPermission } from './writers';
import { TAMPER_VARIANTS, loseFirstAcceptedResponse, tamperPulls } from './inject';
import { directAllowlist, fetchAllowedDirect, upstreamErrorCode } from './direct-transport';
import { classifySyncAck, observeSyncPages, recordSyncPagePath } from './sync-ack';
import { judgeLostWriteFinal, judgePolicyRetry, judgeResendReplay, parseEncryptionState, parseHeldPolicy, parseLostMessageWrite, readFailedRowCommand, sha256Hex } from './lost-write';
import { TRANSCRIPT_ROW_REJECTION, fingerprintFields, judgeRouteRetention, readDomFingerprint, readRootFingerprint, readRootRowStates, routeRowOutcome, serverRootFingerprint, type DomFingerprint, type RootFingerprint } from './route-retention';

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
  const egressProblem = milestone === 'milestone2' ? latestEgressProbeProblem(run.evidence, Boolean(run.config.model), await autopilotStartedAt(run)) : null;
  const gateProblems = milestoneGateProblems(milestone, manifest, observed, { modelRun: Boolean(run.config.model), deterministic: e1ReasonerOf(run.config) === E1_DETERMINISTIC_REASONER, egressProblem });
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
  session.haltOnFailure = true; // M1: stop at the first failure and preserve its state (M1.11 still runs below)
  const evidence = join(run.evidence, `workflow-${stamp()}`);
  mkdirSync(evidence, { recursive: true });
  const ids = run.secrets.identities;
  const connectUrl = flags.get('connect-url') === 'origin' ? null : run.config.urls.tower;
  const headed = flags.has('headed');
  const towerOrigin = run.config.urls.tower;
  await spawnEncIso(['snapshot', runId, 'workflow-pre']);

  const profiles: Profile[] = [];
  session.onFailure = (id) => captureFailure(session, profiles, evidence, id);
  const open = async (name: string, role: 'webA' | 'webB', identity: Identity) => {
    const profile = await openProfile({ name, origin: run.config.urls[role], identity, profileDir: join(run.dir, 'browsers', `workflow-${name}-${stamp()}`), towerOrigin, headed, extraAllowed: [run.config.urls.relay] });
    profiles.push(profile);
    return profile;
  };
  const shot = (profile: Profile, label: string) => safeScreenshot(profile.page, join(evidence, `${label}-${profile.name}.png`));
  let workspaceId = '';
  const grantM1Writer = (owner: Profile, label: string, npub: string, group: ReservedWriterGroup, permissions: WriterPermission[]) =>
    grantWriter({ config: run.config, state: loadRun(runId).state }, owner, { workspaceId, label, npub, group, permissions, evidence });
  // Captured from A's actual verified DOM in M1.2 and required by every later cross-client check.
  let messageId = '';
  let docId = '';

  try {
    const A = await open('A', 'webA', ids.userA);
    const B = await open('B', 'webB', ids.userB);

    await session.step('M1.1', async () => {
      workspaceId = await createEncryptedWorkspace(A, connectUrl ?? A.origin).catch(async (error) => {
        await shot(A, 'm1-1-failed').catch(() => {});
        throw error;
      });
      await shot(A, 'm1-1-created');
      return `workspace ${workspaceId}`;
    });

    await session.step('M1.2', async () => {
      await sendMessage(A, canaries.message);
      await expectRendered(A, canaries.message, A.npub);
      messageId = (await visibleVerifiedRecord(A, canaries.message, A.npub).first().getAttribute('data-record-id')) ?? '';
      if (!/^[0-9a-f-]{36}$/i.test(messageId)) throw new Error('verified message row exposes no record id');
      await goTasks(A);
      await $(A, 'newTask').fill(canaries.taskTitle);
      await $(A, 'newTask').press('Enter');
      await completeWriteContextIfShown(A);
      // The chooser switches the Tasks board (All -> channel board), whose Backlog lane starts collapsed again
      // (possibly after the chooser closes): within the normal 60s budget re-open collapsed lanes, then look for the row.
      for (const end = Date.now() + 60_000; ;) {
        await expandCollapsedTaskLanes(A);
        if (await expectRendered(A, canaries.taskTitle, A.npub, 2_000).then(() => true, () => false)) break;
        if (Date.now() > end) { await expectRendered(A, canaries.taskTitle, A.npub, 1); break; }
      }
      await editTaskDescription(A, canaries.taskTitle, canaries.taskBody);
      await expectTaskBody(A, canaries.taskTitle, canaries.taskBody);
      await goDocs(A);
      await $(A, 'newDocument').first().click();
      await $(A, 'newDocTitle').first().fill(canaries.docTitle);
      await completeNewDocContextIfNeeded(A);
      await $(A, 'newDocSubmit').click();
      // H43: the submit click returns while the create is still pending ("Creating…", M1-31); edit only after the new document is open:
      // verified header (author A, record id) and exact title. editDocumentBody then pins that selected document.
      docId = await expectDocRendered(A, canaries.docTitle, A.npub);
      await editDocumentBody(A, canaries.docBody);
      await expectDocBody(A, canaries.docTitle, canaries.docBody, 60_000, docId, A.npub);
      await shot(A, 'm1-2-records');
      return `message ${messageId}, doc ${docId}`;
    });

    await session.step('M1.3', async () => {
      // F12: every synthetic identity signs in (durable identity) before it is exposed in an invite.
      await login(B);
      const link = await invite(A, B, B.npub, session.secretsInMemory, { workspaceId, inviterHex: ids.userA.pubkeyHex, trustedTowerOrigin: connectUrl ?? A.origin });
      // Explicit trust decision before any Connect: the invite must name the run's Tower, this workspace and A.
      trustInviteForConnect(link, { workspaceId, inviterHex: ids.userA.pubkeyHex, trustedTowerOrigin: connectUrl ?? A.origin });
      // Harness 35: B is an explicit Contributor (People) BEFORE any key grant, so the locked checks below are
      // crypto-gated, not ACL-gated. Product defaults stay View; no key is confirmed here.
      const writer = await grantM1Writer(A, 'B', B.npub, 'People', ['channel.write', 'task.update', 'doc.write']);
      await login(B);
      await visible(B, 'joinBanner');
      const landing = await revealInviteLanding(B);
      await $(B, 'acceptInvite').click();
      await visible(B, 'checkAccess');
      // The app never adopts the invite's workspace (ENC05 later feature): normal Connect to the trusted Tower, exact UUID.
      await openExactWorkspace(B, connectUrl ?? B.origin, workspaceId);
      await expectNewThreadComposerLocked(B);
      await assertNoLocalPlaintext(B, scanner, 'before-grant');
      await shot(B, 'm1-3-locked');
      return `${writer}; invite landing: onboarding escaped ${landing.onboarding}, connect closed ${landing.connect}; workspace ${workspaceId} opened through Connect; locked in the open New thread composer`;
    });

    await session.step('M1.4', async () => {
      await openPanel(A);
      await $(A, 'refreshPending').click();
      const row = $(A, 'pendingItem').and(A.page.locator(`[data-recipient-npub="${B.npub}"]`));
      await row.waitFor({ state: 'visible', timeout: 60_000 });
      const history = $(A, 'shareHistory');
      if (!(await history.isChecked())) throw new Error('share-history is not checked by default');
      // H37: B's single Check access runs only after A's confirmation completed (M1-24 race).
      const confirmed = await confirmPendingAccess(A, B.npub, workspaceId);
      const access = await checkAccessAfterGrant(B);
      // Check access is what turns B's status to 'Key held' (it reads 'Locked' after a boot); require it before any B step.
      await openPanel(B);
      await expectStatus(B, STATUS_TEXT.unlocked, 60_000);
      const via = await expectOriginalMessage(B, messageId, canaries.message, A.npub);
      await goTasks(B);
      await expectRendered(B, canaries.taskTitle, A.npub, 90_000);
      await expectTaskBody(B, canaries.taskTitle, canaries.taskBody, 90_000);
      await expectDocBody(B, canaries.docTitle, canaries.docBody, 90_000, docId, A.npub);
      await shot(B, 'm1-4-history');
      return `${confirmed}; access checked via ${access}; original message via ${via}; doc ${docId}`;
    });

    await session.step('M1.5', async () => {
      await backToWorkspace(B);
      await editTaskDescription(B, canaries.taskTitle, `${canaries.taskBody} ${canaries.editByB}`);
      await expectTaskBody(A, canaries.taskTitle, canaries.editByB, 90_000);
      await goTasks(A);
      await expectRendered(A, canaries.taskTitle, B.npub, 90_000); // latest revision author is B
      await expectDocBody(B, canaries.docTitle, canaries.docBody, 90_000, docId);
      await editDocumentBody(B, `${canaries.docBody} ${canaries.docEditByB}`);
      await expectDocBody(A, canaries.docTitle, canaries.docEditByB, 90_000, docId);
      await expectDocRendered(A, canaries.docTitle, B.npub, 90_000, docId); // latest revision author is B, same document
    });

    await session.step('M1.6', async () => {
      const C = await open('C', 'webB', extra.userC);
      await login(C);
      const link = await invite(A, C, C.npub, session.secretsInMemory, { workspaceId, inviterHex: ids.userA.pubkeyHex, trustedTowerOrigin: connectUrl ?? A.origin });
      trustInviteForConnect(link, { workspaceId, inviterHex: ids.userA.pubkeyHex, trustedTowerOrigin: connectUrl ?? A.origin });
      // Harness 35: C is a Contributor too but NEVER receives a key grant, so a locked composer and no plaintext
      // below can only come from the crypto gate (a View-only C would be locked by the ACL as well).
      const writer = await grantM1Writer(A, 'C', C.npub, 'People', ['channel.write']);
      await login(C);
      await revealInviteLanding(C);
      await $(C, 'acceptInvite').click();
      await visible(C, 'checkAccess');
      await openExactWorkspace(C, connectUrl ?? C.origin, workspaceId);
      await expectNewThreadComposerLocked(C);
      await $(C, 'paletteOpen').click();
      await $(C, 'searchInput').fill(canaries.message.split(' ').at(-1)!);
      await C.page.waitForTimeout(2000);
      await assertNoLocalPlaintext(C, scanner, 'no-grant');
      await shot(C, 'm1-6-no-grant');
      return `${writer}; no key grant; composer locked; no canary`;
    });

    await session.step('M1.7', async () => {
      await openPanel(B);
      await $(B, 'lock').click();
      await expectStatus(B, STATUS_TEXT.locked);
      await assertNoLocalPlaintext(B, scanner, 'locked');
      await logout(B);
      B.switchIdentity(extra.userC);
      await login(B);
      await assertNoLocalPlaintext(B, scanner, 'account-switched');
      // Harness 40: C (member without a key grant, M1.6) can land on the opaque workspace access gate, which covers the avatar menu (the only
      // Log out). Leave it through its normal exact-workspace Continue (only when shown; C loads metadata/ciphertext only), then re-check.
      await passAccessGate(B, 15_000, workspaceId);
      await assertNoLocalPlaintext(B, scanner, 'account-switched-loaded');
      await logout(B);
      B.switchIdentity(ids.userB);
      await login(B);
      // Harness 46: B returns as a known member with no workspace selected; the app's own access gate is the path (no Connect fallback, which raced
      // a transient Connect surface in the M1-32 continuation). Exact row + Continue, then the card must show this workspace, before the unlock.
      await openReturningMemberWorkspace(B, workspaceId);
      await $(B, 'unlock').click();
      await expectStatus(B, STATUS_TEXT.unlocked);
      // Harness 45: the Unlock starts a manual full sync (web unlockE1Workspaces -> syncNow) whose completion modal covers the shell (M1-32
      // continuation). It is REQUIRED: wait for its clean completion and close it through its normal control (existing finishManualSync; a missing
      // modal, a sync error or a failed family fails and the modal stays for evidence).
      await finishManualSync(B, { required: true });
      await expectOriginalMessage(B, messageId, canaries.message, A.npub);
    });

    await session.step('M1.8', async () => {
      const generationOf = (body: string) => Number(/"policy_generation"\s*:\s*(\d+)/.exec(body)?.[1] ?? NaN);
      const epochOf = (body: string) => Number(/"active_epoch"\s*:\s*(\d+)/.exec(body)?.[1] ?? NaN);
      await syncAndAwaitState(A);
      const before = A.stateBodies.at(-1)!.body;
      await B.context.setOffline(true);
      const rotatedAt = new Date().toISOString();
      await rotateKey(A);
      if (!A.responses.some((r) => r.at >= rotatedAt && r.method === 'POST' && /\/encryption\/policy$/.test(new URL(r.url).pathname) && r.status >= 200 && r.status < 300)) throw new Error('no successful policy POST for the rotation');
      await syncAndAwaitState(A);
      const after = A.stateBodies.at(-1)!.body;
      if (!(generationOf(after) === generationOf(before) + 1)) throw new Error(`policy generation ${generationOf(before)} -> ${generationOf(after)} (expected +1)`);
      if (!(epochOf(after) > epochOf(before))) throw new Error(`active epoch did not advance (${epochOf(before)} -> ${epochOf(after)})`);
      if (await $(A, 'retry').isVisible()) throw new Error('rotation left an unconfirmed change');
      await sendMessage(A, canaries.postRollMessage);
      await expectRendered(A, canaries.postRollMessage, A.npub);
      await B.context.setOffline(false);
      await openPanel(B);
      await clickSyncControl(B, 'sync');
      await expectStatus(B, STATUS_TEXT.unlocked, 90_000);
      await B.page.locator(`${UI.notice.selector}:has-text("This device holds the current workspace key.")`).waitFor({ state: 'visible', timeout: 30_000 });
      // Recent shows only a channel's latest thread: valid here because the post-roll message IS the latest (text-ready row).
      await openRecentConversation(B, 'general', 90_000, canaries.postRollMessage);
      await expectRendered(B, canaries.postRollMessage, A.npub, 90_000);
      // F1: the roll grant was durable on the server; A has nothing left to redeliver.
      await openPanel(A);
      if (await $(A, 'retrySharing').isVisible()) throw new Error('A still has undelivered roll grants after B caught up');
    });

    await session.step('M1.9', async () => {
      const passphrase = randomBytes(18).toString('base64url');
      session.secretsInMemory.push(passphrase);
      await openRecoveryBackup(A);
      await $(A, 'backupPassphrase').fill(passphrase);
      await $(A, 'exportBackup').click();
      await visible(A, 'backupText');
      const backup = await $(A, 'backupText').inputValue();
      session.secretsInMemory.push(backup);
      const A2 = await open('A2', 'webA', ids.userA);
      await login(A2);
      await openExactWorkspace(A2, connectUrl ?? A2.origin, workspaceId);
      await openRecoveryBackup(A2);
      await $(A2, 'backupPassphrase').fill(passphrase);
      await $(A2, 'restoreText').fill(backup);
      await $(A2, 'restoreBackup').click();
      await expectStatus(A2, STATUS_TEXT.unlocked);
      await expectOriginalMessage(A2, messageId, canaries.message, A.npub);
      await goTasks(A2);
      await expectRendered(A2, canaries.taskTitle, B.npub, 90_000); // latest task revision author is B (M1.5)
      await expectTaskBody(A2, canaries.taskTitle, canaries.editByB, 90_000);
      await expectDocBody(A2, canaries.docTitle, canaries.docEditByB, 90_000, docId, B.npub); // latest doc revision author is B
    });

    await session.step('M1.10', async () => {
      // A's state before removal: the policy generation the no-forced-roll check compares against.
      await syncAndAwaitState(A);
      const revokedAt = await removeMember(A, B.npub);
      await sendMessage(A, canaries.afterRevokeByA);
      await expectRendered(A, canaries.afterRevokeByA, A.npub);
      await openPanel(B);
      await clickSyncControl(B, 'sync');
      await backToWorkspace(B).catch(() => {});
      const composer = $(B, 'composer').first();
      if (await composer.isEditable().catch(() => false)) { await composer.fill(canaries.postRevokeWriteByB); await composer.press('Enter'); }
      await waitUntil(() => B.responses.some((r) => r.at > revokedAt && r.url.includes(workspaceId) && r.status >= 400), 60_000, 'a denied request for the removed member');
      await syncAndAwaitState(A);
      const ids = protectedIds([...A.requests, ...B.requests], workspaceId, revokedAt);
      const leaks = postRevocationLeaks(B.responses, ids, revokedAt);
      if (leaks.length) throw new Error(`removed member still served: ${JSON.stringify(leaks.slice(0, 5))}`);
      if (postRevocationDenials(B.responses, ids, revokedAt) === 0) throw new Error('no denied request observed for the removed member; revocation not exercised');
      // H49: HTTP streams stay fail-closed. Sockets come from the route layer's open log (from before the first navigation), cross-checked with
      // frames; only B's own web origin dev-client housekeeping passes. A service worker would hide its sockets, so any registration fails too.
      const sockets = classifySockets(B.socketOpens, B.frames, B.origin);
      const serviceWorkers = B.context.serviceWorkers().map((worker) => `${redactSocketUrl(worker.url())} (service worker: its sockets are not observable)`);
      const streams = [...streamsUsed(B.responses, []), ...sockets.unverified, ...serviceWorkers];
      if (streams.length) throw new Error(`removed member used streams (${streams.join(', ')}); a dedicated stream probe is required to judge them`);
      const roll = forcedRollProblems([...A.requests, ...B.requests], A.stateBodies, revokedAt);
      if (roll.length) throw new Error(roll.join('; '));
      const unclassified = unclassifiedAfterRevocation(B.responses, ids, revokedAt);
      writeFileSync(join(evidence, 'revocation.json'), JSON.stringify({ revokedAt, protectedIdCount: ids.size, unclassifiedAfterRevocation: unclassified, streams: 'not_exercised (E1 UI pull-only)', devClientSockets: sockets.housekeeping, egressDeniedSockets: sockets.egressDenied, serviceWorkers: 0 }, null, 2) + '\n');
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
      if (server.markerHits.length) findings.push(`plaintext key markers server-side: ${server.markerHits.map((m) => `${m.marker}@${m.source}`).join('; ')}`);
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
    }, { always: true });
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

/** A refused instruction must have NO claim at all (claimed, failed or completed alike), as in F.5. */
export function anyClaimProblem(claims: readonly { instruction_uuid: string; state: string }[], instructionUuid: string): string | null {
  const claim = claims.find((c) => c.instruction_uuid === instructionUuid);
  return claim ? `the refused instruction was claimed (state ${claim.state})` : null;
}

/** On a failing step: masked screenshot and canary-scrubbed visible problems for every open profile (appended to failures.json). */
async function captureFailure(session: Session, profiles: readonly Profile[], evidence: string, id: string) {
  const rows: { step: string; profile: string; at: string; screenshot: string | null; visible: string[] }[] = [];
  for (const profile of profiles) {
    if (profile.page.isClosed()) continue;
    const file = `fail-${id}-${profile.name}.png`;
    const shot = await safeScreenshot(profile.page, join(evidence, file)).then(() => file, () => null);
    // Scrub the full string first (a truncated secret prefix could not be matched), then truncate.
    const visible = (await visibleProblems(profile).catch(() => [] as string[])).map((text) => session.scrub(text).slice(0, 240));
    rows.push({ step: id, profile: profile.name, at: new Date().toISOString(), screenshot: shot, visible });
  }
  const path = join(evidence, 'failures.json');
  const prior = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as unknown[] : [];
  writeFileSync(path, JSON.stringify([...prior, ...rows], null, 2) + '\n');
  for (const row of rows) if (row.visible.length) console.log(`[workflow] visible on ${row.profile} at ${id} failure: ${row.visible.join(' | ')}`);
}

/**
 * Harness 35 writer fixture (synthetic identities only): owner A adds an existing member to a reserved
 * Contribute group through the normal Groups UI, then a read-only oracle proves the effective permissions.
 * Refuses if the member already held any of them (no hidden widening) or if any is missing afterwards.
 */
async function grantWriter(run: { config: RunConfig; state: RunResources }, owner: Profile, input: { workspaceId: string; label: string; npub: string; group: ReservedWriterGroup; permissions: WriterPermission[]; evidence: string }): Promise<string> {
  const channelId = await onlyChannelId(run, input.workspaceId);
  const query = { workspaceId: input.workspaceId, npub: input.npub, channelId, permissions: input.permissions };
  const before = await effectiveWriterPermissions(run, query);
  const preexisting = Object.entries(before.effective).filter(([, ok]) => ok).map(([p]) => p);
  if (preexisting.length) throw new Error(`${input.label} already held ${preexisting.join(', ')} before the writer fixture`);
  const groupId = await reservedGroupId(run, input.workspaceId, input.group);
  const { status } = await addMemberToReservedGroup(owner, { workspaceId: input.workspaceId, groupId, groupName: input.group, memberNpub: input.npub });
  const after = await effectiveWriterPermissions(run, query);
  writeFileSync(join(input.evidence, `writer-${input.label}.json`), JSON.stringify({ group: input.group, groupPrefix: groupId.slice(0, 8), channelPrefix: channelId.slice(0, 8), postStatus: status, before, after }, null, 2) + '\n');
  const problems = writerProblems(input.label, after, input.group);
  if (problems.length) throw new Error(problems.join('; '));
  await backToWorkspace(owner);
  return `${input.label} ${input.group} via Groups UI (POST ${status}); effective ${input.permissions.join('+')}`;
}

/** The run Postgres clock (Tower row timestamps come from it, never from the host clock). */
async function towerClock(run: { config: RunConfig; state: RunResources }): Promise<string> {
  const value = (await towerQuery(run, 'SELECT clock_timestamp()', {}))[0]?.[0];
  if (!value) throw new Error('could not read the run Postgres clock');
  return value;
}

/** Runs `enc-iso <args>` and returns its last stdout line parsed as JSON (e.g. model-hold status). */
async function encIsoJson(args: string[]): Promise<Record<string, unknown>> {
  const proc = Bun.spawn(['bun', join(HARNESS, 'enc-iso.ts'), ...args], { cwd: TOWER_ROOT, stdout: 'pipe', stderr: 'inherit' });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) throw new Error(`enc-iso ${args[0]} failed`);
  return JSON.parse(out.trim().split('\n').at(-1) ?? '{}');
}

const hexOf = (npub: string) => nip19.decode(npub).data as string;
// After the first bot reply, keep watching this long so a duplicate reply would be seen (not a race wait).
const DUPLICATE_WINDOW_MS = 20_000;
const NEUTRAL_ROOT = 'Pilot thread';

/** Shared setup for milestone 2: guard, gates, identities, canaries, evidence and the fixed bot facts. */
async function milestone2Context(runId: string) {
  const run = loadRun(runId);
  const r = await readiness(run, 'milestone2');
  const problems = [...r.runProblems, ...r.gateProblems];
  if (!run.config.e1Executor) problems.push('autopilot: run not initialised with --e1-executor (restricted executor mode)');
  const botNpub = (run.config as RunConfig & { autopilot?: { botNpub?: string | null } }).autopilot?.botNpub ?? null;
  if (!botNpub) problems.push('autopilot: no recorded bot npub (run up first)');
  return { run, r, problems, botNpub };
}

async function milestone2(runId: string, flags: Map<string, string>) {
  const { run, r, problems, botNpub } = await milestone2Context(runId);
  if (problems.length) {
    console.error(JSON.stringify({ refused: true, problems }, null, 2));
    process.exitCode = 6;
    return;
  }
  const bot = botNpub!;
  const botHex = hexOf(bot);
  const canaries = runPrivate<Canaries>(run, 'canaries.json', generateCanaries);
  const extra = runPrivate<{ userC: Identity }>(run, 'workflow-identities.json', () => ({ userC: newIdentity() }));
  const durable = await checkDurableIdentities(runId, run.config, run.state, workflowNpubs(run, extra.userC, true));
  if (durable.missing.length) {
    console.error(JSON.stringify({ refused: true, reason: 'durable identity precondition (F12) not met; run bootstrap-identities after up', missing: durable.missing }, null, 2));
    process.exitCode = 6;
    return;
  }
  const scanner = new CanaryScanner(canaries);
  const session = new Session(canaries, r.selectors.missing);
  session.haltOnFailure = true; // M2: stop at the first failure so a failed F step cannot leave an unsettled instruction for the next one (M2.privacy is still recorded below)
  const evidence = join(run.evidence, `workflow-m2-${stamp()}`);
  mkdirSync(evidence, { recursive: true });
  const ids = run.secrets.identities;
  const aHex = ids.userA.pubkeyHex;
  const ref = () => ({ config: run.config, state: loadRun(runId).state });
  const scrub = (text: string) => session.scrub(text);
  const connectUrl = flags.get('connect-url') === 'origin' ? null : run.config.urls.tower;
  const profiles: Profile[] = [];
  session.onFailure = (id) => captureFailure(session, profiles, evidence, id);
  let workspaceId = '';
  let threadReady = false;
  // Thread T: its root message record (captured from the verified root row) and its Tower channel/thread.
  let rootId = '';
  let rootThread: { channelId: string; threadId: string } | null = null;
  const evidenceRows: Record<string, unknown> = {};
  // H67: the recorded executor reasoning mode (absent = Pi + pinned model, unchanged).
  const reasoner = e1ReasonerOf(run.config);
  const deterministic = reasoner === E1_DETERMINISTIC_REASONER;
  // In a model-free deterministic run there is no model service or forwarding
  // route. The network probe checks that boundary independently of these counts.
  const modelGateStatus = () => deterministic && !run.config.model
    ? Promise.resolve({ connections: 0 })
    : encIsoJson(['model-hold', runId, 'status']);
  let modelConnectionsAtStart: number | null = null;
  await spawnEncIso(['snapshot', runId, 'workflow2-pre']);

  /** One bot question under the given control; returns the instruction plus before/after evidence. */
  /** Thread T through the normal Inbox card when it is not the open view (UI controls such as rotateKey/removeMember close it). */
  const reopenThread = async (A: Profile) => {
    if (!rootId) throw new Error('thread T root is not captured');
    const rootRow = A.page.locator(`[data-e1-state="verified"][data-author-npub="${A.npub}"][data-record-id="${rootId}"]`).filter({ visible: true });
    if (await $(A, 'threadComposer').first().isVisible().catch(() => false) && (await rootRow.count()) > 0) return;
    await expectOriginalMessage(A, rootId, NEUTRAL_ROOT, A.npub);
    await visible(A, 'threadComposer');
  };
  /** Authoritative bot replies in thread T since t0: every bot-authored message revision in Tower (not the paged thread DOM). */
  const botReplies = async (t0: string): Promise<BotReplyRevision[]> => {
    if (!rootThread) throw new Error('thread T is not resolved');
    return botReplyRevisions(ref(), { ws: workspaceId, ch: rootThread.channelId, th: rootThread.threadId, bot_hex: botHex, t0 });
  };
  /** Exactly one new bot reply since t0 (Tower), then that exact record rendered verified by the bot in thread T; returns its body. */
  const expectOneBotReply = async (A: Profile, t0: string, what: string): Promise<{ recordId: string; text: string }> => {
    await waitUntil(async () => (await botReplies(t0)).length > 0, 300_000, what);
    await A.page.waitForTimeout(DUPLICATE_WINDOW_MS);
    const revisions = await botReplies(t0);
    const problem = oneBotReplyProblem(revisions);
    if (problem) throw new Error(`${what}: ${problem}`);
    const recordId = revisions[0]!.record_id;
    await reopenThread(A);
    const row = A.page.locator(`[data-e1-state="verified"][data-author-npub="${bot}"][data-record-id="${recordId}"]`).filter({ visible: true });
    await row.first().waitFor({ state: 'visible', timeout: 120_000 }).catch(() => { throw new Error(`${what}: Tower reply ${recordId} is not rendered verified by the bot in thread T`); });
    if ((await row.count()) !== 1) throw new Error(`${what}: expected exactly one rendered row for reply ${recordId}`);
    return { recordId, text: await row.first().innerText() };
  };

  const askBot = async (A: Profile, label: string, control: { beforeRelease?: (instruction: { instruction_uuid: string; m_event_id: string }) => Promise<void> } = {}) => {
    await reopenThread(A);
    const t0 = await towerClock(ref());
    const lock = await apControl(ref(), CONTROL_PATHS.lock, lockBody(bot), scrub);
    if (!lock.ok) throw new Error(`bot lock refused: ${lock.error}`);
    const apBefore = await apSnapshot(ref(), workspaceId);
    const logsBefore = await apDailyLogs(ref());
    await sendThreadMention(A, bot, BOT_QUESTION);
    let instruction: { instruction_uuid: string; m_event_id: string; status: string } | null = null;
    await waitUntil(async () => { instruction = await latestInstruction(ref(), workspaceId, aHex, t0); return instruction?.status === 'admitted'; }, 60_000, `${label}: the question admitted by Tower as an instruction`);
    const queued = await apSnapshot(ref(), workspaceId);
    if (queued.claims.some((c) => c.instruction_uuid === instruction!.instruction_uuid)) throw new Error(`${label}: the instruction was claimed while the bot was locked`);
    const expected = await threadDigestFromTower(ref(), workspaceId, instruction!.m_event_id);
    if (!rootThread || expected.channelId !== rootThread.channelId || expected.threadId !== rootThread.threadId) throw new Error(`${label}: the question is not in thread T`);
    if (control.beforeRelease) await control.beforeRelease(instruction!);
    return { t0, apBefore, logsBefore, instruction: instruction!, expected };
  };
  const release = async () => {
    const restore = await apControl(ref(), CONTROL_PATHS.restore, restoreBody(bot, workspaceId), scrub);
    if (!restore.ok) throw new Error(`bot restore refused: ${restore.error}`);
  };

  try {
    await session.step('M2.0', async () => {
      const inspect = await apInspect(ref());
      const env = new Set(inspect.env);
      const findings: string[] = [];
      if (!env.has('WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1')) findings.push('restricted executor flag not set');
      const reasonerProblem = reasonerEnvProblem(inspect.env, reasoner);
      if (reasonerProblem) findings.push(reasonerProblem);
      if (deterministic) {
        // H67 deterministic branch: exact reasoner env (checked above), restricted host, private tmpfs, no swap; the AP image is the recorded,
        // gate-pinned run image (readiness). No Pi tool policy, model env or model-smoke prerequisite: the runner makes no model call.
        const tmpfs = inspect.tmpfs['/app/data/workspace-e1-executor'] ?? '';
        for (const option of ['noexec', 'nosuid', 'nodev', 'mode=0700']) if (!tmpfs.includes(option)) findings.push(`executor tmpfs lacks ${option}`);
        if (!(inspect.memory > 0 && inspect.memory === inspect.memorySwap)) findings.push('swap not disabled (memory != memory-swap)');
        // H68 (design rev7): the gated AP source must enforce exactly the harness hold bound (the H52 per-file hashes bind image <-> source).
        const boundInSource = Bun.spawnSync(['git', '-C', run.config.sources.autopilot, 'grep', '-F', '-q', E1_DET_HOLD_BOUND_LITERAL, run.config.sources.autopilotRevision, '--', 'src/agent-chat/workspace-e1-deterministic-runner.ts']).exitCode === 0;
        if (!boundInSource) findings.push(`gated AP source lacks ${E1_DET_HOLD_BOUND_LITERAL} (deterministic hold bound must match the harness)`);
        modelConnectionsAtStart = Number((await modelGateStatus()).connections);
        if (!Number.isInteger(modelConnectionsAtStart)) findings.push('model gate connection count unavailable (needed for the no-model counter-proof)');
        evidenceRows.executor = { executor_mode: `${E1_DETERMINISTIC_REASONER} (no model)`, notQualified: [...DETERMINISTIC_NOT_QUALIFIED], notApplicable: { ...DETERMINISTIC_NOT_APPLICABLE }, modelConnectionsAtStart };
        const agents = await apGet(ref(), '/api/agent-chat/agents');
        writeFileSync(join(evidence, 'm2-0-agents.json'), JSON.stringify(agents, null, 2) + '\n');
        if (findings.length) throw new Error(findings.join('; '));
        return `AP ${inspect.image.slice(0, 19)} started ${inspect.startedAt}; restricted executor, ${E1_DETERMINISTIC_REASONER} (no model), private tmpfs, no swap`;
      }
      evidenceRows.executor = { executor_mode: 'pi + pinned local model' };
      const policyProblem = toolPolicyEnvProblem(inspect.env);
      if (policyProblem) findings.push(policyProblem);
      for (const key of ['ENC_ISO_MODEL_BASE_URL', 'ENC_ISO_MODEL_ID', 'ENC_ISO_MODEL_KEY_FILE']) if (![...env].some((e) => e.startsWith(`${key}=`))) findings.push(`${key} missing`);
      if ([...env].some((e) => /deterministic/i.test(e))) findings.push('deterministic executor configured');
      const tmpfs = inspect.tmpfs['/app/data/workspace-e1-executor'] ?? '';
      for (const option of ['noexec', 'nosuid', 'nodev', 'mode=0700']) if (!tmpfs.includes(option)) findings.push(`executor tmpfs lacks ${option}`);
      if (!(inspect.memory > 0 && inspect.memory === inspect.memorySwap)) findings.push('swap not disabled (memory != memory-swap)');
      if (!(await apHasExecutable(ref(), 'test -x "${WINGMAN_E1_PI_CLI:-/usr/local/bin/pi}" && command -v "${WINGMAN_E1_NODE:-node}" >/dev/null'))) findings.push('pi or node missing');
      if (!latestModelSmokePassedAfter(run.evidence, inspect.startedAt)) findings.push('no passing model-smoke evidence after the current AP start');
      const agents = await apGet(ref(), '/api/agent-chat/agents');
      writeFileSync(join(evidence, 'm2-0-agents.json'), JSON.stringify(agents, null, 2) + '\n');
      if (findings.length) throw new Error(findings.join('; '));
      return `AP ${inspect.image.slice(0, 19)} started ${inspect.startedAt}; restricted executor, pinned model env, private tmpfs, no swap`;
    });

    const A = await openProfile({ name: 'A', origin: run.config.urls.webA, identity: ids.userA, profileDir: join(run.dir, 'browsers', `workflow2-A-${stamp()}`), towerOrigin: run.config.urls.tower, headed: flags.has('headed'), extraAllowed: [run.config.urls.relay] });
    profiles.push(A);

    await session.step('M2.1', async () => {
      workspaceId = await createEncryptedWorkspace(A, connectUrl ?? A.origin);
      // 1. Invite the bot as an AGENT member through the normal Encryption invite form.
      await openPanel(A);
      await $(A, 'inviteKindAgent').check();
      await $(A, 'inviteNpub').fill(bot);
      await $(A, 'inviteSubmit').click();
      await visible(A, 'inviteLink');
      const link = await $(A, 'inviteLink').inputValue();
      session.secretsInMemory.push(link);
      const tokenText = tokenFromInviteLink(link);
      session.secretsInMemory.push(tokenText);
      const token = parseInviteToken(tokenText);
      session.secretsInMemory.push(token.inviteSecret);
      const mismatch = tokenMismatches(token, { workspaceId, inviterHex: aHex, towerOrigin: run.config.urls.tower });
      if (mismatch.length) throw new Error(`invite token mismatch: ${mismatch.join('; ')}`);
      const kind = (await towerQuery(ref(), `SELECT kind FROM flightdeck_pg_actors WHERE npub = :'npub'`, { npub: bot }))[0]?.[0];
      if (kind !== 'agent') throw new Error(`bot actor kind is ${kind ?? 'missing'}, expected agent`);
      // 2. Supported AP subscription: nstack-connect with the workspace's public fields (the AP verifies them
      //    itself with a bot-signed GET /descriptor). Fields come read-only from the run Tower's workspace row.
      const [row] = await towerQuery(ref(), `SELECT name, workspace_owner_npub, workspace_service_npub, tower_service_npub FROM flightdeck_pg_workspaces WHERE id = :'ws'::uuid`, { ws: workspaceId });
      if (!row) throw new Error('created workspace not found in the run Tower');
      if (row[3] !== run.config.public.towerServiceNpub) throw new Error('workspace is not served by the run Tower identity');
      if (row[1] !== ids.userA.npub) throw new Error('workspace owner is not A');
      const profileId = (run.config as RunConfig & { autopilot?: { defaultAgentProfileId?: string | null } }).autopilot?.defaultAgentProfileId;
      if (!profileId) throw new Error('run has no recorded default agent profile');
      const connected = await apControl(ref(), CONTROL_PATHS.nstackConnect, nstackConnectBody(profileId, {
        name: row[0]!, workspaceId, workspaceOwnerNpub: row[1]!, workspaceServiceNpub: row[2]!, directHttpsUrl: `${new URL(run.config.urls.tower).origin}/`, serviceNpub: row[3]!,
      }), scrub);
      if (!connected.ok) throw new Error(`nstack-connect refused: ${connected.error}`);
      // 3. accept-invite trusts only an active subscription for (owner, bot, workspace): observe it first.
      let subscriptionProblems: string[] = [];
      await waitUntil(async () => {
        subscriptionProblems = activeSubscriptionProblems(await apGet(ref(), '/api/agent-chat/subscriptions'), { workspaceId, botNpub: bot, towerOrigin: run.config.urls.tower });
        return subscriptionProblems.length === 0;
      }, 120_000, 'an active AP subscription for the bot and workspace').catch(() => { throw new Error(`no usable AP subscription: ${subscriptionProblems.join('; ')}`); });
      // 4. The bot accepts the out-of-band invite through the owner control plane (token over stdin only).
      const accepted = await apControl(ref(), CONTROL_PATHS.acceptInvite, acceptInviteBody(bot, tokenText), scrub);
      if (!accepted.ok) throw new Error(`accept-invite refused: ${accepted.error}`);
      if (!['rp_accepted', 'rp_pending'].includes(String(accepted.json.state))) throw new Error(`unexpected accept-invite state ${String(accepted.json.state)}`);
      // 5. The holder confirms the exact bot npub with history; the AP poll self-installs its grant.
      await $(A, 'refreshPending').click();
      const pending = $(A, 'pendingItem').and(A.page.locator(`[data-recipient-npub="${bot}"]`));
      await pending.waitFor({ state: 'visible', timeout: 90_000 });
      if (!(await $(A, 'shareHistory').isChecked())) throw new Error('share-history is not checked by default');
      await pending.locator(UI.confirmAccess.selector).click();
      await waitUntil(async () => (await apSnapshot(ref(), workspaceId)).pendingInvites.some((p) => p.bot_pubkey === botHex && p.state === 'installed'), 180_000, 'the bot to self-install its grant');
      // 6. Harness 35: the bot's reply needs channel.write, so owner A makes it an explicit Agents Contributor.
      const writer = await grantWriter(ref(), A, { workspaceId, label: 'bot', npub: bot, group: 'Agents', permissions: ['channel.write'], evidence });
      return `bot kind agent; subscription active; accept-invite ${String(accepted.json.state)}; grant installed by the AP poll; ${writer}`;
    });

    await session.step('M2.2', async () => {
      assertQuestionExcludesFact(BOT_QUESTION, canaries.botFact);
      assertQuestionExcludesFact(NEUTRAL_ROOT, canaries.botFact);
      await startThread(A, NEUTRAL_ROOT);
      rootId = (await visibleVerifiedRecord(A, NEUTRAL_ROOT, A.npub).first().getAttribute('data-record-id')) ?? '';
      if (!/^[0-9a-f-]{36}$/i.test(rootId)) throw new Error('verified thread root exposes no record id');
      rootThread = await threadOfRoot(ref(), workspaceId, rootId);
      await sendThreadReply(A, `Remember this code word: ${canaries.botFact}`);
      await expectRendered(A, canaries.botFact, A.npub);
      threadReady = true;
      const gateBefore = deterministic ? Number((await modelGateStatus()).connections) : null;
      const asked = await askBot(A, 'M2.2');
      if (asked.expected.count < 2) throw new Error('thread T must hold the fact reply and the question');
      await release();
      const reply = await expectOneBotReply(A, asked.t0, 'a verified bot reply');
      const replyText = reply.text;
      const apAfter = await apSnapshot(ref(), workspaceId);
      const window = windowAudits(asked.logsBefore, await apDailyLogs(ref()));
      const binding = judgeThreadReadBinding({ before: asked.apBefore, after: apAfter, toolAudits: window.tool, brokerAudits: window.broker, expectedDigest: asked.expected.digest, expectedInstructionUuid: asked.instruction.instruction_uuid });
      const emissions = await emissionCounts(ref(), { ws: workspaceId, bot_hex: botHex, bot_npub: bot, harness_hex: aHex, t0: asked.t0 });
      // Harness 36: event-bound notification oracle for the one bot reply (exact recipients, items, deliveries, neutral templates).
      const replyM = emissions.botRevisions.length === 1 ? emissions.botRevisions[0]!.m_event_id : null;
      const notifications = replyM
        ? judgeNotifications(await notificationOracleRaw(ref(), { ws: workspaceId, bot_npub: bot, reply_m: replyM, t0: asked.t0 }), { ws: workspaceId, scanner, intendedMentions: 0, titleMode: 'fixed' })
        : { problems: ['notification: the oracle needs exactly one bot reply revision'], legacyTitleRows: 0, summary: null };
      const findings = [
        ...binding.problems,
        ...judgeEmissions(emissions),
        ...notifications.problems,
        ...window.actions.filter((action) => action !== 'thread_read').map((action) => `unexpected tool action ${action}`),
        ...(answerCarriesFact(replyText, canaries.botFact) ? [] : ['bot reply does not carry the private fact']),
      ];
      if (deterministic) {
        // H67 counter-proof: the model server stays present, but every AP->model connection passes the hold gate; none may occur in this turn.
        const gateAfter = Number((await modelGateStatus()).connections);
        if (!Number.isInteger(gateBefore) || gateAfter !== gateBefore) findings.push(`model gate connections ${gateBefore} -> ${gateAfter} during the deterministic turn (expected none)`);
        evidenceRows.m22model = { gateBefore, gateAfter };
      }
      evidenceRows.m22 = { questionMode: BOT_QUESTION_MODE, notifications: notifications.summary, instruction: asked.instruction.instruction_uuid, executionId: binding.executionId, sessionId: binding.sessionId, threadReads: binding.threadReads, expectedCount: asked.expected.count, emissions: { ...emissions, botRevisions: emissions.botRevisions.length }, actions: window.actions };
      if (findings.length) throw new Error(findings.join('; '));
      return `${BOT_QUESTION_MODE}: execution ${binding.executionId}; ${binding.threadReads} thread_read; digest over ${asked.expected.count} signed M ids matched`;
    });

    await session.step('M2.3', async () => {
      const before = (await apInspect(ref())).startedAt;
      await spawnEncIso(['restart-autopilot', runId]);
      const after = (await apInspect(ref())).startedAt;
      if (!(Date.parse(after) > Date.parse(before))) throw new Error('AP StartedAt did not advance on restart');
      await spawnEncIso(['egress-probe', runId]);
      // H67: model-namespace items are required whenever the run has a model server (always for Pi; kept-present in deterministic mode).
      const problem = latestEgressProbeProblem(run.evidence, Boolean(run.config.model), after);
      if (problem) throw new Error(`egress after restart: ${problem}`);
      return `restart ${before} -> ${after}; fresh egress probe passed`;
    });

    await session.step('F.6b', async () => {
      if (!threadReady) throw new Error('thread not prepared');
      const asked = await askBot(A, 'F.6b', { beforeRelease: async () => { await rotateKey(A); await backToWorkspace(A); await reopenThread(A); } });
      await release();
      await waitUntil(async () => (await apSnapshot(ref(), workspaceId)).outcomes.some((o) => o.instruction_uuid === asked.instruction.instruction_uuid), 180_000, 'a refusal outcome for the instruction admitted before the roll');
      await A.page.waitForTimeout(DUPLICATE_WINDOW_MS);
      const after = await apSnapshot(ref(), workspaceId);
      const findings: string[] = [];
      const claimed = anyClaimProblem(after.claims, asked.instruction.instruction_uuid);
      if (claimed) findings.push(claimed);
      const replied = noBotReplyProblem(await botReplies(asked.t0), 'the bot replied to the refused instruction');
      if (replied) findings.push(replied);
      if (findings.length) throw new Error(findings.join('; '));
      return `outcome ${after.outcomes.find((o) => o.instruction_uuid === asked.instruction.instruction_uuid)!.outcome}; no claim, no reply`;
    });

    await session.step('F.6a', async () => {
      if (!threadReady) throw new Error('thread not prepared');
      // A2: a second device of the same identity (recovery backup), so its roll still grants the bot (G3).
      const passphrase = randomBytes(18).toString('base64url');
      session.secretsInMemory.push(passphrase);
      await openRecoveryBackup(A);
      await $(A, 'backupPassphrase').fill(passphrase);
      await $(A, 'exportBackup').click();
      await visible(A, 'backupText');
      const backup = await $(A, 'backupText').inputValue();
      session.secretsInMemory.push(backup);
      const A2 = await openProfile({ name: 'A2', origin: run.config.urls.webA, identity: ids.userA, profileDir: join(run.dir, 'browsers', `workflow2-A2-${stamp()}`), towerOrigin: run.config.urls.tower, headed: flags.has('headed'), extraAllowed: [run.config.urls.relay] });
      profiles.push(A2);
      await login(A2);
      await openExactWorkspace(A2, connectUrl ?? A2.origin, workspaceId);
      await openRecoveryBackup(A2);
      await $(A2, 'backupPassphrase').fill(passphrase);
      await $(A2, 'restoreText').fill(backup);
      await $(A2, 'restoreBackup').click();
      await expectStatus(A2, STATUS_TEXT.unlocked);
      // Harness 56: Tower refuses an old-generation write (409 authority_changed) and never records it; web 2811 re-seals the
      // content under the new key on its next retry, withholds the agent request locally, and only Ask again sends one.
      const generationOf = (body: string) => Number(/"policy_generation"\s*:\s*(\d+)/.exec(body)?.[1] ?? NaN);
      const epochOf = (body: string) => Number(/"active_epoch"\s*:\s*(\d+)/.exec(body)?.[1] ?? NaN);
      await syncAndAwaitState(A2);
      const stateBefore = A2.stateBodies.at(-1)!.body;
      await backToWorkspace(A);
      await reopenThread(A); // online, before the offline compose
      if (!rootThread) throw new Error('thread T is not resolved');
      const t0 = await towerClock(ref());
      const apBefore = await apSnapshot(ref(), workspaceId);
      const gateBefore = await modelGateStatus();
      await A.context.setOffline(true);
      await sendThreadMention(A, bot, BOT_QUESTION);
      await rotateKey(A2);
      await syncAndAwaitState(A2);
      const stateAfter = A2.stateBodies.at(-1)!.body;
      const generationAfter = generationOf(stateAfter);
      const epochAfter = epochOf(stateAfter);
      if (!(generationAfter === generationOf(stateBefore) + 1)) throw new Error(`policy generation ${generationOf(stateBefore)} -> ${generationAfter} (expected +1)`);
      if (!(epochAfter > epochOf(stateBefore))) throw new Error(`active epoch did not advance (${epochOf(stateBefore)} -> ${epochAfter})`);
      const onlineAt = new Date().toISOString();
      await A.context.setOffline(false);
      const binds = { ws: workspaceId, author: aHex, t0 };
      // The re-seal happens on the client's next retry cycle (not inline): bound the wait to several cycles.
      await waitUntil(async () => (await authorMessageRevisions(ref(), binds)).length > 0, 240_000, 'the offline question stored by Tower after reconnecting');
      const notices = A.page.locator(UI.withheldInstruction.selector).filter({ visible: true });
      await notices.first().waitFor({ state: 'visible', timeout: 120_000 }).catch(() => { /* judged below */ });
      await A.page.waitForTimeout(DUPLICATE_WINDOW_MS);
      const revisions = await authorMessageRevisions(ref(), binds);
      const before = await authorInstructions(ref(), binds);
      const noticeCount = await notices.count();
      const row = noticeCount ? notices.first().locator('xpath=ancestor::*[@data-e1-state][1]') : null;
      const rowRecordId = row ? await row.getAttribute('data-record-id') : null;
      const rowAuthor = row ? await row.getAttribute('data-author-npub') : null;
      const apHeld = await apSnapshot(ref(), workspaceId);
      const gateHeld = await modelGateStatus();
      const findings = [
        ...withheldContentProblems({ revisions, instructions: before, thread: rootThread, generationAfter, epochAfter }),
        ...withheldNoticeProblems({
          visibleNotices: noticeCount, rowRecordId, rowAuthorIsAuthor: rowAuthor === A.npub,
          visibleStaleNotices: await A.page.locator(UI.staleInstruction.selector).filter({ visible: true }).count(),
          storedRecordId: revisions[0]?.record_id ?? null,
        }),
        ...reconcileEvidenceProblems(A.requests, A.responses, { onlineAt, generationAfter, threadId: rootThread.threadId }),
        ...nothingRanProblems(newApRows(apBefore, apHeld), { before: Number(gateBefore.connections), after: Number(gateHeld.connections) }),
      ];
      const earlyReply = noBotReplyProblem(await botReplies(t0), 'the bot replied before Ask again');
      if (earlyReply) findings.push(earlyReply);
      evidenceRows.f6a = { t0, generationAfter, epochAfter, revisions: revisions.map((r) => ({ record_id: r.record_id, policy_generation: r.policy_generation, epoch: r.epoch })), instructionsBeforeAskAgain: before.length, withheldNotices: noticeCount };
      if (findings.length) throw new Error(findings.join('; '));
      const stored = revisions[0]!;
      // One normal click on Ask again inside the row of exactly the stored question.
      const askAgain = A.page.locator(`[data-e1-state="verified"][data-author-npub="${A.npub}"][data-record-id="${stored.record_id}"]`).filter({ visible: true }).locator(UI.withheldAskAgain.selector).filter({ visible: true });
      if ((await askAgain.count()) !== 1) throw new Error(`expected one visible Ask again control on the stored question, found ${await askAgain.count()}`);
      await askAgain.click();
      await waitUntil(async () => (await authorInstructions(ref(), binds)).length > 0, 120_000, 'the Ask again instruction admitted by Tower');
      await expectOneBotReply(A, t0, 'one bot reply to Ask again');
      await syncAndAwaitState(A2);
      const currentGeneration = generationOf(A2.stateBodies.at(-1)!.body);
      const after = await authorInstructions(ref(), binds);
      const asked = askAgainProblems({ instructions: after, revision: stored, currentGeneration });
      if (asked.length) throw new Error(asked.join('; '));
      const instruction = after[0]!;
      const claimed = askAgainClaimProblems(newApRows(apBefore, await apSnapshot(ref(), workspaceId)), instruction.instruction_uuid);
      evidenceRows.f6a = { ...(evidenceRows.f6a as object), instruction: instruction.instruction_uuid, instructionsAfterAskAgain: after.length };
      if (claimed.length) throw new Error(claimed.join('; '));
      return `re-sealed at generation ${generationAfter}/epoch ${epochAfter} with 0 instructions; withheld notice; Ask again -> instruction ${instruction.instruction_uuid} (deferred initial) -> one reply, claim completed`;
    });

    // H68: deterministic F.4 = REAL AP restart mid-claim with the AP reasoner hold (after the real claim, before capability/read); the restart is
    // the release (tmpfs cleared). Design enc12-f4d rev7 (driver + c872 AP part + 7e8). The Pi F.4 body below is unchanged.
    const deterministicF4 = async () => {
      if (!threadReady) throw new Error('thread not prepared');
      const gateBefore = Number((await modelGateStatus()).connections);
      let margin: { expiresInMs: number; holdBoundMs: number; restartMarginMs: number } | null = null;
      const asked = await askBot(A, 'F.4', { beforeRelease: async (instruction) => {
        // MUST-FIX 2: the admitted instruction (signed I[23] expires_seconds) must outlive the hold bound + restart margin; checked BEFORE the hold.
        const row = (await towerQuery(ref(), `SELECT i_event::text FROM flightdeck_pg_e1_instructions WHERE workspace_id = :'ws'::uuid AND instruction_uuid = :'iu'::uuid`, { ws: workspaceId, iu: instruction.instruction_uuid }))[0];
        const check = holdMarginCheck(parseInstructionExpiry(row?.[0] ?? ''), Math.floor(Date.parse(await towerClock(ref())) / 1000));
        margin = { expiresInMs: check.expiresInMs, holdBoundMs: E1_DET_HOLD_BOUND_MS, restartMarginMs: E1_DET_RESTART_MARGIN_MS };
        if (!check.ok) throw new Error(`F.4 precondition: ${check.reason}`);
        await apReasonerHold(ref(), 'set');
      } });
      await release();
      let claim: { state: string; execution_id: string; lease_generation: number } | undefined;
      await waitUntil(async () => {
        claim = (await apSnapshot(ref(), workspaceId)).claims.find((c) => c.instruction_uuid === asked.instruction.instruction_uuid && c.state === 'claimed');
        return Boolean(claim);
      }, 180_000, 'the claim (lease 1) while the reasoner is held');
      await waitUntil(async () => parseHoldMarkers(windowText(asked.logsBefore, await apDailyLogs(ref()))).observed.length > 0, 120_000, 'the hold-observed marker for the held turn');
      const logsAtHold = await apDailyLogs(ref());
      const pre = judgeHoldBeforeRestart({
        claim, markers: parseHoldMarkers(windowText(asked.logsBefore, logsAtHold)), instructionUuid: asked.instruction.instruction_uuid,
        hold: await apReasonerHold(ref(), 'status'),
        toolAuditsForE: windowAudits(asked.logsBefore, logsAtHold).tool.filter((a) => a.execution_id === claim?.execution_id).length,
        botRevisions: (await botReplies(asked.t0)).length, gateBefore, gateNow: Number((await modelGateStatus()).connections),
      });
      if (pre.length) throw new Error(`before the restart: ${pre.join('; ')}`);
      const startedBefore = (await apInspect(ref())).startedAt;
      await spawnEncIso(['restart-autopilot', runId]);
      const startedAfter = (await apInspect(ref())).startedAt;
      if (!(Date.parse(startedAfter) > Date.parse(startedBefore))) throw new Error('AP StartedAt did not advance on restart');
      const holdAfter = await apReasonerHold(ref(), 'status');
      await expectOneBotReply(A, asked.t0, 'the resumed bot reply');
      const logsAfter = await apDailyLogs(ref());
      const done = (await apSnapshot(ref(), workspaceId)).claims.find((c) => c.instruction_uuid === asked.instruction.instruction_uuid);
      const emissions = await emissionCounts(ref(), { ws: workspaceId, bot_hex: botHex, bot_npub: bot, harness_hex: aHex, t0: asked.t0 });
      const post = [
        ...judgeResumeAfterRestart({
          held: claim!, done, markersAfter: parseHoldMarkers(windowText(logsAtHold, logsAfter)), holdAfter, toolAuditsAfter: windowAudits(logsAtHold, logsAfter).tool,
          expectedDigest: asked.expected.digest, botRevisions: (await botReplies(asked.t0)).length,
          gateBefore, gateAfter: Number((await modelGateStatus()).connections),
        }),
        ...judgeEmissions(emissions),
      ];
      // H69: the harness's own egress probe opens model-gate connections (one burst per probe), so it runs only after gateAfter was read above.
      // Still mandatory and judged against the new StartedAt; gateBefore and the exact-equality counter judge are unchanged.
      await spawnEncIso(['egress-probe', runId]);
      const egress = latestEgressProbeProblem(run.evidence, Boolean(run.config.model), startedAfter);
      if (egress) post.push(`egress after restart: ${egress}`);
      evidenceRows.f4 = { mode: `${E1_DETERMINISTIC_REASONER} (no model)`, stall: 'AP reasoner hold (pre-capability/read)', margin, executionId: claim!.execution_id,
        lease: [claim!.lease_generation, done?.lease_generation ?? null], holdObservedBeforeRestart: 1, effectsBeforeRestart: 0, startedBefore, startedAfter };
      if (post.length) throw new Error(`after the restart: ${post.join('; ')}`);
      return `deterministic: execution ${claim!.execution_id} lease ${claim!.lease_generation} -> ${done!.lease_generation}; held before restart with no effect; one read, one reply after; fresh egress`;
    };
    if (deterministic) await session.step('F.4', deterministicF4);
    else await session.step('F.4', async () => {
      if (!threadReady) throw new Error('thread not prepared');
      const asked = await askBot(A, 'F.4', { beforeRelease: async () => { await encIsoJson(['model-hold', runId, 'hold']); } });
      await release();
      let claim: { execution_id: string; lease_generation: number } | undefined;
      await waitUntil(async () => {
        claim = (await apSnapshot(ref(), workspaceId)).claims.find((c) => c.instruction_uuid === asked.instruction.instruction_uuid && c.state === 'claimed');
        return Boolean(claim);
      }, 180_000, 'the claim (lease 1) while the model is held');
      // The model request for this claim must be the one held at the gate (not a cumulative count).
      await waitUntil(async () => {
        const gate = await encIsoJson(['model-hold', runId, 'status']);
        return gate.held === true && heldSince((gate.events ?? []) as { status: string; held_at: string | null; released_at: string | null }[], (gate.heldAt as string | null) ?? null);
      }, 120_000, 'a model connection held at the gate for this claim');
      const startedBefore = (await apInspect(ref())).startedAt;
      await spawnEncIso(['restart-autopilot', runId]);
      const startedAfter = (await apInspect(ref())).startedAt;
      if (!(Date.parse(startedAfter) > Date.parse(startedBefore))) throw new Error('AP StartedAt did not advance on restart');
      // Release before the full probe: the probe's allowed via-gate model check cannot pass through a held
      // gate. The resumed execution may reach the model while the probe runs (synthetic content only).
      await encIsoJson(['model-hold', runId, 'release']);
      await spawnEncIso(['egress-probe', runId]);
      const egress = latestEgressProbeProblem(run.evidence, true, startedAfter);
      if (egress) throw new Error(`egress after restart: ${egress}`);
      await expectOneBotReply(A, asked.t0, 'the resumed bot reply');
      const done = (await apSnapshot(ref(), workspaceId)).claims.find((c) => c.instruction_uuid === asked.instruction.instruction_uuid);
      const findings: string[] = [];
      if (!done || done.state !== 'completed') findings.push(`claim not completed (${done?.state ?? 'missing'})`);
      if (done && done.execution_id !== claim!.execution_id) findings.push('execution_id changed across the restart');
      if (done && !(done.lease_generation > claim!.lease_generation)) findings.push('lease generation did not advance across the restart');
      if (findings.length) throw new Error(findings.join('; '));
      return `execution ${done!.execution_id} lease ${claim!.lease_generation} -> ${done!.lease_generation}; one reply; fresh egress`;
    });

    await session.step('F.5', async () => {
      if (!threadReady) throw new Error('thread not prepared');
      const gateBefore = await modelGateStatus();
      const asked = await askBot(A, 'F.5', { beforeRelease: async () => {
        await removeMember(A, bot);
        await backToWorkspace(A);
        await reopenThread(A);
      } });
      await release();
      await waitUntil(async () => (await apSnapshot(ref(), workspaceId)).outcomes.some((o) => o.instruction_uuid === asked.instruction.instruction_uuid), 120_000, 'an outcome for the revoked instruction')
        .catch(() => { /* not listed for a removed bot is also acceptable; judged below */ });
      const after = await apSnapshot(ref(), workspaceId);
      const gateAfter = await modelGateStatus();
      const findings: string[] = [];
      if (after.claims.some((c) => c.instruction_uuid === asked.instruction.instruction_uuid)) findings.push('the revoked instruction was claimed');
      if (Number(gateAfter.connections) !== Number(gateBefore.connections)) findings.push('a model connection was made after revocation');
      const replied = noBotReplyProblem(await botReplies(asked.t0), 'the bot replied after revocation');
      if (replied) findings.push(replied);
      if (findings.length) throw new Error(findings.join('; '));
      const outcome = after.outcomes.find((o) => o.instruction_uuid === asked.instruction.instruction_uuid)?.outcome ?? 'not listed (bot removed)';
      return `queued then revoked: outcome ${outcome}; no claim, no model connection, no reply`;
    });
  } finally {
    const findings: string[] = [];
    for (const profile of profiles) {
      writeProfileEvidence(evidence, profile);
      const keyFindings = keyMaterialFindings(`${await pageSurface(profile.page).catch(() => '')}\n${await dumpProfileLocal(profile).catch(() => '')}`, [ids.userA, ids.userB]);
      if (keyFindings.length) findings.push(`key material in ${profile.name}: ${keyFindings.join(', ')}`);
      const reqHits = scanProfileRequests(profile, scanner);
      if (reqHits.length) findings.push(`request canaries ${profile.name}: ${reqHits.map((h) => `${h.id}@${h.source}`).join('; ')}`);
      if (profile.requests.some((req) => session.secretsInMemory.some((secret) => secret.length > 8 && `${req.url}\n${req.bodyBase64 ? Buffer.from(req.bodyBase64, 'base64').toString('latin1') : ''}`.includes(secret.replace(/^#/, ''))))) findings.push(`client-only invite secret sent to server by ${profile.name}`);
    }
    const server = await scanServerSide({ runDir: run.dir, config: run.config, secrets: run.secrets, state: loadRun(runId).state, scanner, milestone: 2 });
    writeFileSync(join(evidence, 'server-scan.json'), JSON.stringify(server, null, 2) + '\n');
    if (server.hits.length) findings.push(`server-side canaries: ${server.hits.map((h) => `${h.id}@${h.source}`).join('; ')}`);
    if (server.incompleteRequired.length) findings.push(`required server sources not read: ${server.incompleteRequired.join('; ')}`);
    if (server.markerHits.length) findings.push(`plaintext key markers server-side: ${server.markerHits.map((m) => `${m.marker}@${m.source}`).join('; ')}`);
    const drift = fingerprintDrift(r.observed, await observeGated(r.manifest));
    if (drift.length) findings.push(`gated source changed during the run: ${drift.join(', ')}`);
    await spawnEncIso(['snapshot', runId, 'workflow2-post']);
    const diff = diffLiveSnapshots(runId, readSnapshot(run, 'workflow2-pre'), readSnapshot(run, 'workflow2-post'));
    writeFileSync(join(evidence, 'live-diff.json'), JSON.stringify(diff, null, 2) + '\n');
    if (!diff.ok) findings.push(`live containers changed: ${JSON.stringify(diff)}`);
    session.rows.push({ id: 'M2.privacy', title: 'Milestone 2 privacy scan, signer audit, source drift and live diff', status: findings.length ? 'fail' : 'pass', detail: session.scrub(findings.join(' | ')), at: new Date().toISOString() });
    for (const profile of profiles) await profile.context.close().catch(() => {});
    const summary = {
      run: runId, at: new Date().toISOString(), signer: SIGNER_KIND, workspaceId, bot,
      sources: Object.fromEntries(Object.entries(r.observed).map(([k, fp]) => [k, { commit: fp.commit, diffSha256: fp.diffSha256 }])),
      canaries: CANARY_IDS.map((id) => canaryRef(id, canaries[id])),
      evidence: evidenceRows,
      notes: ['Tower request access log: not available (not used as evidence)', 'workspace key absence from model input: not directly observable; relies on AP review'],
      steps: [
        ...session.rows,
        ...STEPS.filter((step) => step.milestone >= 2 && !session.results.has(step.id) && !['F.1', 'F.2', 'F.3'].includes(step.id))
          .map((step) => ({ id: step.id, title: step.title, status: 'blocked' as StepStatus, detail: 'not executed: run aborted before this step', at: '' })),
      ],
    };
    writeFileSync(join(evidence, 'results.json'), JSON.stringify(summary, null, 2) + '\n');
    console.log(`[workflow] evidence: ${evidence}`);
    // H67: in deterministic mode only the explicitly listed model-dependent steps may be 'untested' (never passed); anything else non-pass fails.
    const allowedUntested = (row: { id: string; status: string }) => deterministic && row.status === 'untested' && Object.hasOwn(DETERMINISTIC_NOT_APPLICABLE, row.id);
    if (summary.steps.some((row) => row.status !== 'pass' && !allowedUntested(row))) process.exitCode = 7;
  }
}

/**
 * F.1-F.3 (UI-side failure scenarios) in a fresh encrypted workspace with A and B. Harness HTTP-layer
 * injection is labelled as such in evidence; every user action is still the normal UI.
 */
async function failures(runId: string, flags: Map<string, string>) {
  const run = loadRun(runId);
  const r = await readiness(run, 'milestone1');
  if (r.runProblems.length || r.gateProblems.length) {
    console.error(JSON.stringify({ refused: true, runProblems: r.runProblems, gateProblems: r.gateProblems }, null, 2));
    process.exitCode = 6;
    return;
  }
  const canaries = runPrivate<Canaries>(run, 'canaries.json', generateCanaries);
  const extra = runPrivate<{ userC: Identity }>(run, 'workflow-identities.json', () => ({ userC: newIdentity() }));
  const durable = await checkDurableIdentities(runId, run.config, run.state, workflowNpubs(run, extra.userC, false));
  if (durable.missing.length) { console.error(JSON.stringify({ refused: true, missing: durable.missing }, null, 2)); process.exitCode = 6; return; }
  const scanner = new CanaryScanner(canaries);
  const session = new Session(canaries, r.selectors.missing);
  session.haltOnFailure = true; // H50: like M1/M2, stop at the first failure so a failed F step cannot leave state that later F steps run into (F.privacy still runs below).
  const evidence = join(run.evidence, `workflow-failures-${stamp()}`);
  mkdirSync(evidence, { recursive: true });
  const ids = run.secrets.identities;
  const connectUrl = flags.get('connect-url') === 'origin' ? null : run.config.urls.tower;
  const headed = flags.has('headed');
  const profiles: Profile[] = [];
  session.onFailure = (id) => captureFailure(session, profiles, evidence, id);
  const injections: Record<string, unknown> = {};
  // H53: the injections reach only the run Tower, directly (exact allowlisted origin; never route.fetch through the deny proxy).
  const towerOnly = directAllowlist([run.config.urls.tower]);
  const dirA = join(run.dir, 'browsers', `workflow-f-A-${stamp()}`);
  const open = async (name: string, role: 'webA' | 'webB', identity: Identity, profileDir: string) => {
    const profile = await openProfile({ name, origin: run.config.urls[role], identity, profileDir, towerOrigin: run.config.urls.tower, headed, extraAllowed: [run.config.urls.relay] });
    profiles.push(profile);
    return profile;
  };
  let workspaceId = '';
  const ref = () => ({ config: run.config, state: loadRun(runId).state });
  await spawnEncIso(['snapshot', runId, 'failures-pre']);
  try {
    let A = await open('A', 'webA', ids.userA, dirA);
    const B = await open('B', 'webB', ids.userB, join(run.dir, 'browsers', `workflow-f-B-${stamp()}`));
    // Fixture for F.1: a workspace with one A message that B holds the key for (normal UI invite flow).
    await session.step('M1.1', async () => { workspaceId = await createEncryptedWorkspace(A, connectUrl ?? A.origin); return `workspace ${workspaceId}`; });

    await session.step('F.1', async () => {
      await backToWorkspace(A);
      // H50: sendMessage opens New thread itself and completes the thread-location (write context) modal; a raw New-thread click here opened
      // that modal first and intercepted sendMessage's own click (failures-1 F.1).
      await sendMessage(A, canaries.message);
      await expectRendered(A, canaries.message, A.npub);
      // H51: the original message's record id (as M1.2); every B render and tamper check below is bound to it.
      const messageId = (await visibleVerifiedRecord(A, canaries.message, A.npub).first().getAttribute('data-record-id')) ?? '';
      if (!/^[0-9a-f-]{36}$/i.test(messageId)) throw new Error('verified message row exposes no record id');
      // H51: B joins through the proven M1.3 path; B only reads here, so no writer grant.
      await login(B);
      const link = await invite(A, B, B.npub, session.secretsInMemory, { workspaceId, inviterHex: ids.userA.pubkeyHex, trustedTowerOrigin: connectUrl ?? A.origin });
      trustInviteForConnect(link, { workspaceId, inviterHex: ids.userA.pubkeyHex, trustedTowerOrigin: connectUrl ?? A.origin });
      await login(B);
      await visible(B, 'joinBanner');
      await revealInviteLanding(B);
      await $(B, 'acceptInvite').click();
      await visible(B, 'checkAccess');
      await openExactWorkspace(B, connectUrl ?? B.origin, workspaceId);
      // M1.4: the holder confirms; then B's single Check access, Key held, and the original message bound to its record id.
      await openPanel(A);
      await $(A, 'refreshPending').click();
      const row = $(A, 'pendingItem').and(A.page.locator(`[data-recipient-npub="${B.npub}"]`));
      await row.waitFor({ state: 'visible', timeout: 60_000 });
      await confirmPendingAccess(A, B.npub, workspaceId);
      await checkAccessAfterGrant(B);
      await openPanel(B);
      await expectStatus(B, STATUS_TEXT.unlocked, 60_000);
      await expectOriginalMessage(B, messageId, canaries.message, A.npub);
      // H55: the conversation's exact server identity, read-only from the run Tower for the signed original row (no plaintext).
      const tuple = (await towerQuery(ref(), "SELECT thread_id, channel_id FROM flightdeck_pg_messages WHERE workspace_id = :'ws'::uuid AND id = :'m'::uuid", { ws: workspaceId, m: messageId }))[0];
      const identity: ThreadIdentity = { workspaceId, channelId: tuple?.[1] ?? '', threadId: tuple?.[0] ?? '', rootRecordId: messageId };
      if (!/^[0-9a-f-]{36}$/i.test(identity.threadId) || !/^[0-9a-f-]{36}$/i.test(identity.channelId)) throw new Error('original message has no server thread/channel identity');
      // H55: the only write tolerated in the strict no-write window is the app's own view marker for THIS thread (web e1/request-gate.js
      // PUT /resource-view-states/<type>/<uuid>, body exactly {viewed_activity_version: non-negative safe integer}). Everything else fails, acks included.
      const viewMarkerPath = `/api/v4/flightdeck-pg/workspaces/${workspaceId}/resource-view-states/thread/${identity.threadId}`;
      const viewMarker = (q: { method: string; url: string; body: string | null }) => {
        if (q.method !== 'PUT' || new URL(q.url).pathname !== viewMarkerPath) return false;
        try { const b = JSON.parse(q.body ?? ''); return !!b && typeof b === 'object' && !Array.isArray(b) && Object.keys(b).length === 1 && Number.isSafeInteger(b.viewed_activity_version) && b.viewed_activity_version >= 0; } catch { return false; }
      };
      const writeMeta = (q: { method: string; url: string; body: string | null }) => ({ method: q.method, path: new URL(q.url).pathname, excludedViewMarker: viewMarker(q) });
      const writesFrom = (index: number) => B.requests.slice(index).filter((q) => q.method !== 'GET');
      // H55: progress is kept in place (ids/status/counts/paths only) so a failure preserves it in results.json.
      const transcript = /\/api\/v4\/flightdeck-pg\/workspaces\/[^/]+\/channels\/[^/]+\/messages\?/;
      const progress: Record<string, unknown>[] = [];
      const results: Record<string, string> = {};
      const returns: string[] = [];
      injections.F1 = { kind: 'harness response tamper on B pulls', identity: { threadId: identity.threadId, channelId: identity.channelId, rootRecordId: messageId }, progress, results, returns };
      const nativeTranscript200Since = (since: string) => B.responses.filter((r) => r.at > since && r.method === 'GET' && transcript.test(r.url) && r.url.includes(identity.threadId) && r.status === 200).length;
      // H57: record-sync pages observed in memory (cursor/revision only for matching; never logged) so the routine ack can be classified.
      const tamperedPath = /\/channels\/[^/]+\/messages$/;
      const sync = observeSyncPages(B.context, workspaceId, messageId, (u) => tamperedPath.test(new URL(u).pathname));
      // H58: the server's authentic original, read-only and hashed (route oracle reference).
      const serverE1 = (await towerQuery(ref(), "SELECT channel_id, workspace_id, metadata->'e1'->>'container_b64url', metadata->'e1'->'m_event'->>'id', metadata->'e1'->'m_event'->>'pubkey', metadata->'e1'->>'revision_write_uuid' FROM flightdeck_pg_messages WHERE workspace_id = :'ws'::uuid AND id = :'m'::uuid", { ws: workspaceId, m: messageId }))[0];
      const serverFp = serverRootFingerprint(serverE1 ? { channelId: serverE1[0] ?? '', workspaceId: serverE1[1] ?? '', container: serverE1[2] ?? '', mEventId: serverE1[3] ?? '', pubkey: serverE1[4] ?? '', revision: serverE1[5] ?? '' } : null,
        { channelId: identity.channelId, workspaceId, authorHex: ids.userA.pubkeyHex });
      const fpInput = { workspaceId, rootRecordId: messageId, channelId: identity.channelId, authorHex: ids.userA.pubkeyHex, authorNpub: A.npub };
      const rejectionVisible = async () => (await B.page.getByText(TRANSCRIPT_ROW_REJECTION, { exact: true }).filter({ visible: true }).count()) > 0;
      const forbiddenIds = new Set([workspaceId, identity.channelId, identity.threadId, messageId].map((v) => v.toLowerCase()));
      const recordSyncClients = (requests: readonly { method: string; url: string }[]) => {
        const out = new Set<string>();
        for (const q of requests) {
          const u = new URL(q.url);
          if (q.method === 'GET' && u.pathname === recordSyncPagePath(workspaceId) && u.searchParams.get('client_id')) out.add(u.searchParams.get('client_id')!);
          const reg = new RegExp(`^${recordSyncPagePath(workspaceId)}/clients/([0-9a-f-]{36})$`).exec(u.pathname);
          if (q.method === 'POST' && reg) out.add(reg[1]!);
        }
        return out;
      };
      try {
      for (const variant of TAMPER_VARIANTS) {
        const step: Record<string, unknown> = { variant, stage: 'reload' };
        progress.push(step);
        // H58 route: capture the authenticated pre-fault cache + render from a clean identity open (outside the strict window, before the fault).
        // H60: captured BEFORE the per-variant reload. The reload then resets the app's in-memory thread freshness (web tower-sync-service.js:18
        // familyFreshAt = new Map(); ensureLoaded skips a load inside DETAIL_FAMILY_FRESH_MS), so the tampered open after it must make a real
        // request (FAILURES-7: a reopen right after this clean load made none). No timing wait, no forced refresh/full sync.
        let routePre: { fp: RootFingerprint; dom: DomFingerprint; rejectionBefore: boolean } | null = null;
        if (variant === 'route') {
          await openConversationByIdentity(B, identity);
          await expectRecordRendered(B, messageId, canaries.message, A.npub, 60_000);
          routePre = { fp: await readRootFingerprint(B.page, fpInput), dom: await readDomFingerprint(B.page, messageId), rejectionBefore: true };
          step.stage = 'route-pre-captured';
        }
        await B.page.reload({ waitUntil: 'domcontentloaded' });
        returns.push(await returnAfterReload(B, workspaceId));
        step.stage = 'returned';
        if (routePre) {
          // H60: "fresh" rejection = absent after the reload (no banner carried over from the pre-capture), then seen after THIS fault.
          routePre.rejectionBefore = await rejectionVisible();
          step.routePre = { cacheMatchesServer: routePre.fp.containerSha === serverFp.containerSha && routePre.fp.revisionSha === serverFp.revisionSha, fields: fingerprintFields(serverFp, routePre.fp), verifiedRows: routePre.dom.verifiedRows, rejectionBefore: routePre.rejectionBefore };
        }
        // The fresh rejection is the one observed after THIS fault (recorded once); the later re-check still requires identical cache + render.
        let rejectionSeenAfterFault = false;
        const retainedAuthentic = async () => {
          rejectionSeenAfterFault = rejectionSeenAfterFault || await rejectionVisible();
          const post = await readRootFingerprint(B.page, fpInput);
          const verdict = judgeRouteRetention({ server: serverFp, pre: routePre!.fp, post, domPre: routePre!.dom,
            domPost: await readDomFingerprint(B.page, messageId), rejectionBefore: routePre!.rejectionBefore, rejectionAfter: rejectionSeenAfterFault });
          step.routeRetention = { ...verdict, postFields: fingerprintFields(serverFp, post) };
          return verdict;
        };
        const seen: string[] = [];
        const upstreamFailures: string[] = [];
        const stop = await tamperPulls(B.context, /\/api\/v4\/flightdeck-pg\/workspaces\/[^/]+\/channels\/[^/]+\/messages/, variant, extra.userC.pubkeyHex, seen, towerOnly, upstreamFailures);
        step.stage = 'tamper-installed';
        try {
          // Strict no-write window: from the tampered open through the checks and a DUPLICATE_WINDOW_MS observation (async marker/repair).
          const windowStart = B.requests.length;
          const windowStartAt = new Date().toISOString();
          const clientsSeenBeforeWindow = recordSyncClients(B.requests.slice(0, windowStart));
          // H57: every window write is judged after draining pending page parses: the exact view marker, or the routine ack of an observed
          // untampered earlier page of a client seen before the window; anything else fails.
          const judge = async () => {
            await sync.drain();
            const ctx = { workspaceId, clientsSeenBeforeWindow, forbiddenIds, pages: sync.pages };
            return writesFrom(windowStart).map((q) => ({ q, ...(viewMarker(q) ? { excluded: true, reason: 'view-marker' } : classifySyncAck(q, ctx)) }));
          };
          const unexpected = async () => (await judge()).filter((j) => !j.excluded);
          await openConversationByIdentity(B, identity);
          step.stage = 'opened';
          await waitUntil(() => seen.length > 0 || upstreamFailures.length > 0, 60_000, `a pulled E1 row to tamper (${variant})`);
          Object.assign(step, { seenCount: seen.length, upstreamFailures: [...upstreamFailures] });
          if (upstreamFailures.length) throw new Error(`tamper pull did not reach Tower (${variant}): ${upstreamFailures[0]}`);
          step.injectedIsOriginal = seen[0] === messageId;
          if (seen[0] !== messageId) throw new Error(`the tampered pulled row is not the original message (${variant})`);
          step.stage = 'pulled';
          const tampered = B.page.locator(`[data-record-id="${messageId}"]`);
          const notVerified = async () => (await tampered.count()) === 0 || (await tampered.first().getAttribute('data-e1-state')) !== 'verified';
          let retained = false;
          if (variant === 'route') {
            // Either the original outcome (row not verified) or a fresh DTO rejection with the authenticated copy retained (proved exactly below).
            // rev2: "not verified" must be POSITIVE (a visible root row unverifiable/verify_failed), never zero rows / not rendered.
            const outcome = async () => routeRowOutcome(await readRootRowStates(B.page, messageId));
            await waitUntil(async () => (await outcome()) === 'rejected-shown' || (await rejectionVisible()), 30_000, `tampered row positively unverifiable or rejected (${variant})`)
              .catch(() => { throw new Error(`tampered row rendered as verified (${variant}): no positive unverifiable row and no fresh validation rejection`); });
            const shown = await outcome();
            step.routeOutcome = shown;
            if (shown === 'verified') {
              const verdict = await retainedAuthentic();
              if (!verdict.ok) throw new Error(`tampered row rendered as verified (${variant}): ${verdict.reason}`);
              retained = true;
            } else if (shown === 'none') {
              throw new Error(`tampered route row neither positively unverifiable nor a proved retained authentic copy (${variant}: zero/hidden/other-state rows)`);
            }
          } else {
            await waitUntil(notVerified, 30_000, `tampered row not verified (${variant})`).catch(() => { throw new Error(`tampered row rendered as verified (${variant})`); });
          }
          if (!retained && await verifiedRecord(B, canaries.message).count()) throw new Error(`tampered message canary rendered as verified (${variant})`);
          results[variant] = retained ? 'retained-authentic-copy' : (await tampered.count()) ? String(await tampered.first().getAttribute('data-e1-state')) : 'not rendered';
          Object.assign(step, { stage: 'observing', renderState: results[variant] });
          const until = Date.now() + DUPLICATE_WINDOW_MS;
          while (Date.now() < until && (await unexpected()).length === 0) await B.page.waitForTimeout(500);
          const judged = await judge();
          step.windowWrites = judged.map((j) => ({ method: j.q.method, path: new URL(j.q.url).pathname, excluded: j.excluded, reason: j.reason }));
          step.windowSyncGets = sync.pages.filter((p) => p.at >= windowStartAt).map((p) => ({ status: p.status, itemCount: p.itemCount, originalRecordDelivered: p.originalRecordDelivered }));
          const failed = judged.filter((j) => !j.excluded);
          if (failed.length) throw new Error(`B wrote after a tampered pull (${variant}): ${failed.map((j) => `${j.q.method} ${new URL(j.q.url).pathname} [${j.reason}]`).slice(0, 3).join(', ')}`);
          if (retained) {
            const verdict = await retainedAuthentic();
            if (!verdict.ok) throw new Error(`tampered row rendered as verified (${variant}) during the observation window: ${verdict.reason}`);
          } else if (await tampered.count() && (await tampered.first().getAttribute('data-e1-state')) === 'verified') {
            // Fail closed either way; say honestly whether an untampered record-sync page delivered the original record inside the window.
            const ingress = sync.pages.some((p) => p.at >= windowStartAt && p.status === 200 && !p.tampered && p.originalRecordDelivered);
            throw new Error(ingress
              ? `tampered row verified again during the observation window after a clean record-sync ingress delivered the original record (${variant}; clean ingress, not tamper acceptance)`
              : `tampered row rendered as verified (${variant}) during the observation window`);
          }
          step.stage = 'checked';
        } finally {
          await stop();
        }
        // H55: clean restore BEFORE the next variant: normal identity reopen, a fresh native 200 transcript pull, and the exact original row
        // verified again (id/text/author). If it does not heal, that is a product availability finding (no fresh-profile workaround).
        // Writes here are outside the strict window and are logged separately.
        // H60: a normal reload (tamper already removed, strict window already closed) resets the app's in-memory thread freshness, so the
        // restore open's fresh native 200 does not depend on the 20 s window exceeding the 15 s freshness. restoreSince is taken after the
        // return so only the restore open's pull counts; reload/return writes are logged with the restore writes (outside the window).
        const restoreStart = B.requests.length;
        step.stage = 'restore-reload';
        await B.page.reload({ waitUntil: 'domcontentloaded' });
        returns.push(await returnAfterReload(B, workspaceId));
        const restoreSince = new Date().toISOString();
        step.stage = 'restoring';
        await openConversationByIdentity(B, identity);
        await waitUntil(() => nativeTranscript200Since(restoreSince) > 0, 60_000, `a fresh native transcript pull after ${variant}`)
          .catch(() => { throw new Error(`clean restore after ${variant}: no fresh native transcript 200 on reopen`); });
        step.restorePulls200 = nativeTranscript200Since(restoreSince);
        await expectRecordRendered(B, messageId, canaries.message, A.npub, 60_000)
          .catch(() => { throw new Error(`clean restore after ${variant}: the original row was not verified again after a clean pull (product availability)`); })
          .finally(() => { step.restoreWrites = writesFrom(restoreStart).map(writeMeta); });
        step.stage = 'restored';
      }
      } finally {
        sync.stop();
      }
      await B.page.reload({ waitUntil: 'domcontentloaded' });
      returns.push(await returnAfterReload(B, workspaceId));
      await openConversationByIdentity(B, identity);
      await expectRecordRendered(B, messageId, canaries.message, A.npub, 90_000);
      return `tampered rows: ${JSON.stringify(results)}; each variant restored by a clean pull; returns ${returns.join(',')}; clean pull verified again`;
    });

    await session.step('F.2', async () => {
      await backToWorkspace(A);
      const t0 = await towerClock(ref());
      const t0Host = new Date().toISOString();
      const messagesPost = /\/api\/v4\/flightdeck-pg\/workspaces\/[^/]+\/channels\/[^/]+\/messages$/;
      const isMessagePost = (q: { method: string; url: string }) => q.method === 'POST' && messagesPost.test(new URL(q.url).pathname);
      const lost = await loseFirstAcceptedResponse(A.context, messagesPost, towerOnly);
      await sendMessage(A, canaries.lostAckMessage);
      const first = await lost.done;
      // H53 rev2 (7e8 B1): only a 2xx proves the write reached and was accepted by Tower; 0 = direct transport refused/failed (never sent).
      if (first.status < 200 || first.status >= 300) throw new Error(`the injected write was not accepted by Tower (${first.status})`);
      // H62/H65 manual retry contract (web f79bede): a lost send is marked failed (chat-message-manager.js send catch); while SSE is connected
      // no automatic retry runs (sync-manager.js markTowerReachabilityOperationFailed). This send is a Deck NEW THREAD: the composer stays open
      // with its request id and draft (autopilot-overview-manager.js sendDeckThread), and the author's normal Send again reuses the retained
      // failed row and its frozen pg_create_command (chat-message-manager.js ~2719/2800-2830). No automatic recovery is claimed here.
      const write = parseLostMessageWrite(first.body, { workspaceId, authorHex: ids.userA.pubkeyHex });
      if (write.threadMode !== 'root') throw new Error(`the lost write is not a new-thread root message (thread_mode ${write.threadMode})`);
      const composer = await expectRetainedThreadComposer(A, { workspaceId, recordId: write.recordId, channelId: write.channelId, body: canaries.lostAckMessage });
      const frozen = await readFailedRowCommand(A.page, { workspaceId, recordId: write.recordId, mEventId: write.mEventId });
      if (frozen.found && !frozen.syncFailed) throw new Error('healed-without-resend: the lost write row is no longer failed before any Send again');
      if (!frozen.found || !frozen.syncFailed || !frozen.hasE1Command || !frozen.commandMEvent || !frozen.threadCreateDraft || !frozen.noThreadId) throw new Error(`the failed row does not hold the frozen E1 command of the lost write (${JSON.stringify(frozen)})`);
      const retryFrom = A.requests.length;
      const retryResponse = A.page.waitForResponse((r) => isMessagePost({ method: r.request().method(), url: r.url() }), { timeout: 60_000 });
      await sendAgainRetainedComposer(A);
      const response = await retryResponse.then(async (r) => ({ status: r.status(), json: await r.json().catch(() => null) }), () => null);
      await expectRecordRendered(A, write.recordId, canaries.lostAckMessage, A.npub, 120_000);
      // H65: the product closed the composer and opened the created thread = the lost M thread (sendDeckThread -> openDeckThread).
      const openedInput = { workspaceId, recordId: write.recordId, threadUuid: write.threadUuid, channelId: write.channelId };
      let opened = await readOpenedThread(A, openedInput);
      await waitUntil(async () => Object.values(opened = await readOpenedThread(A, openedInput)).every(Boolean), 30_000, 'the created thread opened')
        .catch(() => { throw new Error(`after Send again the opened thread is not the lost write's (${JSON.stringify(opened)})`); });
      await A.page.waitForTimeout(DUPLICATE_WINDOW_MS);
      // 7e8 must-fix: the success postconditions still hold AFTER the observation window.
      const openedAfter = await readOpenedThread(A, openedInput);
      if (!Object.values(openedAfter).every(Boolean)) throw new Error(`after the window the opened thread is not the lost write's (${JSON.stringify(openedAfter)})`);
      const retryBodies = A.requests.slice(retryFrom).filter(isMessagePost).map((q) => (q.bodyBase64 ? Buffer.from(q.bodyBase64, 'base64') : null));
      const replay = judgeResendReplay(write, retryBodies, response);
      const verifiedRecordIds = await verifiedRecord(A, canaries.lostAckMessage).evaluateAll((els) => els.map((el) => el.getAttribute('data-record-id') ?? ''));
      const failedRows = await exactMessageRow(A, write.recordId).locator(UI.messageFailed.selector).count();
      const visibleVerifiedRows = await A.page.locator(`[data-record-id="${write.recordId}"][data-e1-state="verified"]:not(button)`).filter({ visible: true }).count();
      const after = await readFailedRowCommand(A.page, { workspaceId, recordId: write.recordId, mEventId: write.mEventId });
      const revisions = await towerQuery(ref(), `SELECT count(*) FROM flightdeck_pg_e1_record_revisions WHERE workspace_id = :'ws'::uuid AND author_pubkey = :'a' AND family = 'message' AND created_at >= :'t0'::timestamptz`, { ws: workspaceId, a: ids.userA.pubkeyHex, t0 });
      const final = judgeLostWriteFinal({ revisionsSince: Number(revisions[0]?.[0] ?? NaN), verifiedRecordIds, visibleVerifiedRows, failedRows, cacheFailed: after.syncFailed,
        messagePostsSince: A.requests.filter((q) => q.at > t0Host && isMessagePost(q)).length }, write.recordId);
      injections.F2 = { kind: 'harness: request delivered, response aborted; manual Send again of the retained new-thread composer', acceptedStatus: first.status, composer, frozenCommand: frozen, opened, openedAfter, replay: replay.flags, final: final.reason };
      if (!replay.ok) throw new Error(replay.reason);
      if (!final.ok) throw new Error(final.reason);
      return 'manual Send again (retained new-thread composer): one identical retry, 200 replayed original receipt; one revision, one verified record, no failed row, no duplicate';
    });

    await session.step('F.3', async () => {
      await syncAndAwaitState(A);
      // H63: Tower GET …/encryption/state top-level policy_generation / policy_event_id (no regex on the body).
      const before = parseEncryptionState(A.stateBodies.at(-1)!.body).policyGeneration;
      if (!Number.isInteger(before)) throw new Error('no policy_generation in the encryption state before the rotation');
      const policyPattern = /\/api\/v4\/flightdeck-pg\/workspaces\/[^/]+\/encryption\/policy$/;
      let heldBody: Buffer | null = null;
      let rotationUpstream = '';
      let delivered: () => void;
      const deliveredOnce = new Promise<void>((resolve) => { delivered = resolve; });
      await A.context.route(policyPattern, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        heldBody = route.request().postDataBuffer();
        // H53: sent directly to the run Tower (never route.fetch/deny proxy). Tower accepts the rotation...
        rotationUpstream = await fetchAllowedDirect(route, towerOnly).then((upstream) => (upstream.status >= 200 && upstream.status < 300 ? '' : `upstream ${upstream.status} ${upstreamErrorCode(upstream.body)}`), (error: Error) => error.message.slice(0, 160));
        delivered();
        await new Promise(() => {}); // ...but the browser never sees the response before it crashes.
      });
      await openPanel(A);
      await $(A, 'rotate').click();
      await visible(A, 'rotationPreview');
      await $(A, 'rotateConfirm').click();
      await deliveredOnce;
      if (rotationUpstream) throw new Error(`the held rotation POST did not reach Tower: ${rotationUpstream}`);
      await A.context.close().catch(() => {});
      profiles.splice(profiles.indexOf(A), 1);
      A = await open('A-reopened', 'webA', ids.userA, dirA);
      const held = parseHeldPolicy(heldBody, { authorHex: ids.userA.pubkeyHex, workspaceId });
      // H63: normal return to the exact workspace (Unlock if locked) WITHOUT requiring the current key before the Retry, then the pending change.
      const returned = await returnToPendingChange(A, workspaceId);
      const isPolicyPost = (q: { method: string; url: string }) => q.method === 'POST' && policyPattern.test(new URL(q.url).pathname);
      const postsBeforeRetry = A.requests.filter(isPolicyPost).length;
      const retryFrom = A.requests.length;
      // Policy POST responses after the Retry, parsed in memory to two facts only (status, accepted id == held id).
      const policyResponses: { status: number; acceptedIsHeld: boolean }[] = [];
      const onResponse = async (r: import('playwright').Response) => {
        if (!isPolicyPost({ method: r.request().method(), url: r.url() })) return;
        const body = await r.json().catch(() => null) as { accepted_policy_event_id?: unknown } | null;
        policyResponses.push({ status: r.status(), acceptedIsHeld: body?.accepted_policy_event_id === held.policyEventId });
      };
      A.context.on('response', onResponse);
      await $(A, 'retry').click();
      await $(A, 'pendingChange').waitFor({ state: 'hidden', timeout: 60_000 });
      const pendingCleared = !(await $(A, 'pendingChange').first().isVisible()) && !(await $(A, 'retry').first().isVisible());
      const sharingCleared = await $(A, 'retrySharing').first().waitFor({ state: 'hidden', timeout: 30_000 }).then(() => true, () => false);
      // Current key only AFTER the Retry: one normal Check access gives the current-key notice, and the badge is Key held.
      const notice = await syncAndAwaitState(A);
      const currentKey = notice === CURRENT_KEY_NOTICE && await expectStatus(A, STATUS_TEXT.unlocked).then(() => true, () => false);
      A.context.off('response', onResponse);
      const stateAfter = parseEncryptionState(A.stateBodies.at(-1)!.body);
      const retryRequests = A.requests.slice(retryFrom).filter(isPolicyPost);
      const retryPosts = retryRequests.map((q, i) => ({ sha: sha256Hex(q.bodyBase64 ? Buffer.from(q.bodyBase64, 'base64') : null), status: policyResponses[i]?.status ?? null, acceptedIsHeld: policyResponses[i]?.acceptedIsHeld === true }));
      const commits = await towerQuery(ref(), `SELECT count(*) FROM flightdeck_pg_e1_governance_events WHERE workspace_id = :'ws'::uuid AND event_id = :'id' AND protocol = 'nstack-policy-v1'`, { ws: workspaceId, id: held.policyEventId });
      const verdict = judgePolicyRetry({ held, before, postsBeforeRetry, retryPosts, stateAfter, serverCommits: Number(commits[0]?.[0] ?? NaN), pendingCleared, sharingCleared, currentKey });
      const after = stateAfter.policyGeneration;
      injections.F3 = { kind: 'harness: policy POST delivered, response withheld, context closed', returned, heldSha256: held.bodySha, branch: verdict.branch,
        retryPosts: retryPosts.map((p) => ({ identical: p.sha === held.bodySha, status: p.status, acceptedIsHeld: p.acceptedIsHeld })), headIsHeld: stateAfter.policyEventId === held.policyEventId,
        pendingCleared, sharingCleared, currentKey, generation: [before, after] };
      if (!verdict.ok) throw new Error(verdict.reason);
      return `pending change ${verdict.branch}; head = held policy event; generation ${before} -> ${after}`;
    });
  } finally {
    const findings: string[] = [];
    for (const profile of profiles) {
      writeProfileEvidence(evidence, profile);
      const keyFindings = keyMaterialFindings(`${await pageSurface(profile.page).catch(() => '')}\n${await dumpProfileLocal(profile).catch(() => '')}`, [ids.userA, ids.userB]);
      if (keyFindings.length) findings.push(`key material in ${profile.name}: ${keyFindings.join(', ')}`);
      const reqHits = scanProfileRequests(profile, scanner);
      if (reqHits.length) findings.push(`request canaries ${profile.name}: ${reqHits.map((h) => `${h.id}@${h.source}`).join('; ')}`);
    }
    const server = await scanServerSide({ runDir: run.dir, config: run.config, secrets: run.secrets, state: loadRun(runId).state, scanner, milestone: 1 });
    writeFileSync(join(evidence, 'server-scan.json'), JSON.stringify(server, null, 2) + '\n');
    if (server.hits.length) findings.push(`server-side canaries: ${server.hits.map((h) => `${h.id}@${h.source}`).join('; ')}`);
    if (server.incompleteRequired.length) findings.push(`required server sources not read: ${server.incompleteRequired.join('; ')}`);
    if (server.markerHits.length) findings.push(`plaintext key markers server-side: ${server.markerHits.map((m) => `${m.marker}@${m.source}`).join('; ')}`);
    const drift = fingerprintDrift(r.observed, await observeGated(r.manifest));
    if (drift.length) findings.push(`gated source changed during the run: ${drift.join(', ')}`);
    await spawnEncIso(['snapshot', runId, 'failures-post']);
    const diff = diffLiveSnapshots(runId, readSnapshot(run, 'failures-pre'), readSnapshot(run, 'failures-post'));
    if (!diff.ok) findings.push(`live containers changed: ${JSON.stringify(diff)}`);
    session.rows.push({ id: 'F.privacy', title: 'Failure-run privacy scan, source drift and live diff', status: findings.length ? 'fail' : 'pass', detail: session.scrub(findings.join(' | ')), at: new Date().toISOString() });
    for (const profile of profiles) await profile.context.close().catch(() => {});
    const steps = [...session.rows, ...['F.1', 'F.2', 'F.3'].filter((id) => !session.results.has(id)).map((id) => ({ id, title: STEPS.find((s) => s.id === id)!.title, status: 'blocked' as StepStatus, detail: 'not executed: run aborted before this step', at: '' }))];
    writeFileSync(join(evidence, 'results.json'), JSON.stringify({ run: runId, workspaceId, signer: SIGNER_KIND, injections, steps }, null, 2) + '\n');
    console.log(`[workflow] evidence: ${evidence}`);
    if (steps.some((row) => row.status !== 'pass')) process.exitCode = 7;
  }
}

/** Latest model-smoke evidence passed and was taken after the given AP start. */
function latestModelSmokePassedAfter(evidenceDir: string, startedAt: string): boolean {
  if (!existsSync(evidenceDir)) return false;
  const files = readdirSync(evidenceDir).filter((f) => /^model-smoke-\d+\.json$/.test(f)).sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
  const last = files.at(-1);
  if (!last) return false;
  const report = JSON.parse(readFileSync(join(evidenceDir, last), 'utf8')) as { at: string; passed: boolean };
  return report.passed === true && Date.parse(report.at) > Date.parse(startedAt);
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
    if (!command || !runId) throw new Error('usage: run.ts <plan|identities|bootstrap-identities|milestone1|milestone2|failures|scan> <run> [--headed] [--connect-url tower|origin]');
    if (command === 'plan') await plan(runId);
    else if (command === 'milestone1') await milestone1(runId, flags);
    else if (command === 'milestone2') await milestone2(runId, flags);
    else if (command === 'failures') await failures(runId, flags);
    else if (command === 'scan') await scanOnly(runId);
    else if (command === 'identities') await identities(runId);
    else if (command === 'bootstrap-identities') await bootstrap(runId);
    else throw new Error(`unknown command ${command}`);
  } catch (error) {
    console.error(`[workflow] ${(error as Error).message}`);
    process.exit(1);
  }
}
