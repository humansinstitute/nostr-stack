// Unit tests for the real-browser workflow runner's safety rules. These exercise the decisions that
// keep a run honest: privacy scanning, gate refusal, run guard, step blocking and the injected signer.
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { format } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey, getPublicKey, nip19, nip44, verifyEvent } from 'nostr-tools';
import { gzipSync } from 'node:zlib';
import { webEnvText, LOCAL_MODEL, MODEL_HOLD_PORT, allocatePorts, e1ExecutorLaunchArgs, egressPlan, formatForwardRule, modelHoldRunArgs, newIdentity, ownedDockerNames, parseHoldLog, parseWebDefines, runNames } from './lib';
import { CanaryScanner, answerCarriesFact, assertQuestionExcludesFact, canaryRef, encodedForms, generateCanaries } from './workflow/canaries';
import { SENSITIVE_SELECTORS, STEPS, UI, blockedSteps, checkSelectors, forcedRollProblems, postRevocationDenials, postRevocationLeaks, prerequisiteBlock, protectedIds, streamsUsed, unclassifiedAfterRevocation } from './workflow/contract';
import { incompleteRequired, isTransientHit, keyMarkerHits } from './workflow/server-scan';
import { OWNER_POST_PATHS, windowAudits } from './workflow/ap';
import { API_LOADED_PATHS, EMPTY_SHA256, apiGateCoverageProblems, compareFingerprint, fingerprintDrift, guardRun, loadedSourceProblem, judgeEgressProbe, latestEgressProbeProblem, milestoneGateProblems, observeFingerprint, parseGateManifest, type ComponentGate, type Fingerprint } from './workflow/gates';
import { keyMaterialFindings } from './workflow/browser';
import { TAMPER_VARIANTS, tamperFirstE1Row } from './workflow/inject';
import { anyClaimProblem } from './workflow/run';
import { LOGIN_SETTLE_MS, Session, expectDocRendered, expectSignedInAs, login, revealInviteLanding, expectOriginalMessage, expectRecordRendered, expectRendered, onlyWriteContextOption, resolveThreadLink, verifiedRecord, visibleVerifiedRecord } from './workflow/ui';
import { chromium } from 'playwright';
import { heldSince, acceptInviteBody, activeSubscriptionProblems, nstackConnectBody, judgeEmissions, judgeThreadReadBinding, lockBody, parseBrokerAudits, parseInviteToken, parseToolAudits, recordsDigest, restoreBody, splitEmissionQueries, tokenFromInviteLink, tokenMismatches, type ClaimRow, type ToolAudit } from './workflow/bot';
import { assertNpub, bootstrapIdentities, bootstrapSql, durableIdentityQuery, parseBootstrapOutput, parseDurableRows } from './workflow/identities';
import { e1ExecutorEnv, toolPolicyEnvProblem } from './lib';
import { attachSigner, secretOf } from './web-contexts';

const COMMIT = 'a'.repeat(40);

describe('canary scanner', () => {
  const canaries = generateCanaries();
  const scanner = new CanaryScanner(canaries);
  const ids = (hits: { id: string }[]) => hits.map((h) => h.id);

  test('finds raw, JSON-escaped and URL-encoded plaintext', () => {
    expect(ids(scanner.scan('raw', `prefix ${canaries.message} suffix`))).toContain('message');
    expect(ids(scanner.scan('json', JSON.stringify({ body: `a "quote" then ${canaries.taskBody}` })))).toContain('taskBody');
    expect(ids(scanner.scan('url', `/search?q=${encodeURIComponent(canaries.docTitle)}&x=1`))).toContain('docTitle');
  });

  test('finds base64 plaintext at every byte alignment inside a larger encoded body', () => {
    for (let offset = 0; offset < 6; offset += 1) {
      const payload = Buffer.from(`${'x'.repeat(offset)}{"text":"${canaries.docBody}","n":1}`).toString('base64');
      const wire = JSON.stringify({ body: { base64_data: payload } });
      expect(ids(scanner.scan(`b64@${offset}`, wire))).toContain('docBody');
      const url = Buffer.from(`${'y'.repeat(offset)}${canaries.docBody}`).toString('base64url');
      expect(ids(scanner.scan(`b64url@${offset}`, url))).toContain('docBody');
    }
  });

  test('finds hex in either case and plaintext in binary buffers', () => {
    expect(ids(scanner.scan('hex', Buffer.from(canaries.editByB).toString('hex').toUpperCase()))).toContain('editByB');
    const binary = Buffer.concat([Buffer.from([0, 255, 3]), Buffer.from(canaries.botFact), Buffer.from([7])]);
    expect(ids(scanner.scan('bin', new Uint8Array(binary)))).toContain('botFact');
  });

  test('does not flag real NIP-44 ciphertext of the canary', () => {
    const key = nip44.getConversationKey(generateSecretKey(), getPublicKey(generateSecretKey()));
    const wire = JSON.stringify({ content: nip44.encrypt(JSON.stringify({ text: canaries.message, title: canaries.taskTitle }), key) });
    expect(scanner.scan('ciphertext', wire)).toEqual([]);
  });

  test('H2: partial, normalised and transformed leaks are found', () => {
    const value = canaries.docBody;
    const suffix = value.split(' ').at(-1)!;
    const id = (content: string | Uint8Array) => ids(scanner.scan('probe', content)).includes('docBody');
    expect(id(`'enciso':1 'docbodi':2 '${suffix}':3`)).toBe(true); // tsvector lexemes
    expect(id(`ref=${suffix}`)).toBe(true); // suffix alone
    expect(id(`preview: ${value.slice(0, 20)}…`)).toBe(true); // truncated preview
    expect(id(`x${suffix.slice(0, 18)}`)).toBe(true); // truncated suffix
    expect(id(`"${suffix.slice(-16)}"`)).toBe(true); // tail of suffix
    for (let k = 0; k < 3; k += 1) {
      expect(id(Buffer.from(`${'p'.repeat(k)}${suffix}`).toString('base64'))).toBe(true);
      expect(id(Buffer.from(`${'p'.repeat(k)}${suffix}`).toString('base64url'))).toBe(true);
    }
    expect(id(value.toUpperCase())).toBe(true);
    const gz = gzipSync(Buffer.from(JSON.stringify({ text: value })));
    expect(id(new Uint8Array(Buffer.concat([Buffer.from('HDR'), gz, Buffer.from('TRAILER')])))).toBe(true);
    expect(id(new Uint8Array(Buffer.concat([Buffer.from('HDR'), gz.subarray(0, gz.length - 8)])))).toBe(true); // truncated member
    expect(id(value.replace(/ /g, '&nbsp;'))).toBe(true);
    expect(id(value.split('').map((c) => `&#x${c.charCodeAt(0).toString(16)};`).join(''))).toBe(true);
    expect(id(value.split('').map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''))).toBe(true);
    expect(id(value.replace(/ /g, '\u00a0'))).toBe(true);
    expect(id(new Uint8Array(Buffer.concat([Buffer.from([0x41]), Buffer.from(value, 'utf16le')])))).toBe(true);
    expect(id(new Uint8Array(Buffer.from(value, 'utf16le')))).toBe(true);
  });

  test('H2: unrelated text, other labels and other random hex do not match', () => {
    expect(scanner.scan('noise', `enciso unrelated ${'0'.repeat(24)} enc-iso docbody ${Buffer.from('random').toString('hex')}`)).toEqual([]);
    expect(scanner.scan('noise-gzip', new Uint8Array(gzipSync(Buffer.from('hello world'.repeat(100)))))).toEqual([]);
  });

  test('evidence references never contain the canary', () => {
    const ref = canaryRef('message', canaries.message);
    expect(JSON.stringify(ref)).not.toContain(canaries.message.split(' ').at(-1)!);
    expect(encodedForms(canaries.message).length).toBeGreaterThan(5);
  });

  test('bot question must exclude the fact; answer must carry its unguessable suffix', () => {
    const fact = canaries.botFact;
    expect(() => assertQuestionExcludesFact('What code word did Alice mention earlier in this thread?', fact)).not.toThrow();
    expect(() => assertQuestionExcludesFact(`Is it ${fact.split(' ').at(-1)}?`, fact)).toThrow();
    expect(answerCarriesFact(`The code word is ${fact.split(' ').at(-1)!.toUpperCase()}.`, fact)).toBe(true);
    expect(answerCarriesFact('I could not find a code word.', fact)).toBe(false);
  });
});

describe('component gates', () => {
  const gate: ComponentGate = { qualified: true, repo: '/r', commit: COMMIT, reviewer: 'rev', diffSha256: 'd'.repeat(64), untracked: { 'src/new.ts': 'e'.repeat(64) } };
  const fp: Fingerprint = { commit: COMMIT, branch: 'main', diffSha256: 'd'.repeat(64), untracked: { 'src/new.ts': 'e'.repeat(64) } };

  test('accepts the exact qualified snapshot only', () => {
    expect(compareFingerprint(gate, fp)).toEqual([]);
    expect(compareFingerprint({ ...gate, qualified: false }, fp)).toContain('not qualified');
    expect(compareFingerprint(gate, { ...fp, commit: 'b'.repeat(40) }).join()).toContain('HEAD');
    expect(compareFingerprint(gate, { ...fp, diffSha256: 'f'.repeat(64) }).join()).toContain('tracked diff');
    expect(compareFingerprint(gate, { ...fp, untracked: { ...fp.untracked, 'src/extra.ts': '1'.repeat(64) } }).join()).toContain('unreviewed untracked file: src/extra.ts');
    expect(compareFingerprint(gate, { ...fp, untracked: { 'src/new.ts': '2'.repeat(64) } }).join()).toContain('untracked file changed');
    expect(compareFingerprint({ ...gate, branch: 'enc/x' }, fp).join()).toContain('branch');
    expect(compareFingerprint({ ...gate, diffSha256: undefined, untracked: undefined }, { ...fp, diffSha256: EMPTY_SHA256, untracked: {} })).toEqual([]);
  });

  test('manifest parsing rejects ambiguous gates', () => {
    expect(() => parseGateManifest(JSON.stringify({ version: 1, components: { api: { ...gate, commit: 'abc' } } }))).toThrow();
    expect(() => parseGateManifest(JSON.stringify({ version: 1, components: { other: gate } }))).toThrow();
    expect(() => parseGateManifest(JSON.stringify({ version: 1, components: { api: { ...gate, paths: ['--output=x'] } } }))).toThrow();
    expect(parseGateManifest(JSON.stringify({ version: 1, components: { api: { ...gate, paths: ['src'] } } })).components.api?.paths).toEqual(['src']);
  });

  test('observed fingerprints change on any edit and respect pathspecs', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'enc-iso-gate-'));
    try {
      const sh = async (...cmd: string[]) => { const p = Bun.spawn(cmd, { cwd: repo, stdout: 'ignore', stderr: 'ignore' }); expect(await p.exited).toBe(0); };
      await sh('git', 'init', '-q', '-b', 'main');
      mkdirSync(join(repo, 'src')); mkdirSync(join(repo, 'docs'));
      writeFileSync(join(repo, 'src/a.ts'), 'one\n'); writeFileSync(join(repo, 'docs/x.md'), 'doc\n');
      await sh('git', 'add', '.');
      await sh('git', '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
      const clean = await observeFingerprint(repo, ['src']);
      expect(clean.diffSha256).toBe(EMPTY_SHA256);
      writeFileSync(join(repo, 'docs/x.md'), 'doc changed\n');
      expect((await observeFingerprint(repo, ['src'])).diffSha256).toBe(EMPTY_SHA256);
      expect((await observeFingerprint(repo)).diffSha256).not.toBe(EMPTY_SHA256);
      writeFileSync(join(repo, 'src/a.ts'), 'two\n');
      writeFileSync(join(repo, 'src/new.ts'), 'new\n');
      const edited = await observeFingerprint(repo, ['src']);
      expect(edited.diffSha256).not.toBe(EMPTY_SHA256);
      expect(Object.keys(edited.untracked)).toEqual(['src/new.ts']);
      const qualified: ComponentGate = { qualified: true, repo, commit: edited.commit, reviewer: 'r', diffSha256: edited.diffSha256, untracked: edited.untracked, paths: ['src'] };
      expect(compareFingerprint(qualified, await observeFingerprint(repo, ['src'], edited.commit))).toEqual([]);
      expect(compareFingerprint(qualified, edited).join()).toContain('relation to the qualified commit not observed');
      writeFileSync(join(repo, 'src/new.ts'), 'new but changed after review\n');
      expect(compareFingerprint(qualified, await observeFingerprint(repo, ['src'], edited.commit))).toContain('untracked file changed: src/new.ts');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('path-scoped gate tolerates unrelated commits but not scoped commits, non-ancestors or scoped worktree edits', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'enc-iso-drift-'));
    try {
      const sh = async (...cmd: string[]) => { const p = Bun.spawn(cmd, { cwd: repo, stdout: 'ignore', stderr: 'ignore' }); expect(await p.exited).toBe(0); };
      const commit = async (msg: string) => sh('git', '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', msg);
      await sh('git', 'init', '-q', '-b', 'main');
      mkdirSync(join(repo, 'src')); mkdirSync(join(repo, 'scripts'));
      writeFileSync(join(repo, 'src/api.ts'), 'v1\n'); writeFileSync(join(repo, 'scripts/h.ts'), 'h1\n');
      await sh('git', 'add', '.'); await commit('base');
      const qualifiedCommit = (await observeFingerprint(repo)).commit;
      const gate: ComponentGate = { qualified: true, repo, commit: qualifiedCommit, reviewer: 'r', paths: ['src'] };
      const check = async () => compareFingerprint(gate, await observeFingerprint(repo, ['src'], qualifiedCommit));
      expect(await check()).toEqual([]);
      writeFileSync(join(repo, 'scripts/h.ts'), 'h2\n'); await commit('unrelated harness commit');
      expect(await check()).toEqual([]); // HEAD moved, gated paths unchanged
      expect(compareFingerprint({ ...gate, paths: undefined }, await observeFingerprint(repo)).join()).toContain('HEAD'); // unscoped stays exact
      writeFileSync(join(repo, 'src/api.ts'), 'v1 edited\n');
      expect((await check()).join()).toContain('tracked diff'); // scoped worktree edit
      await commit('scoped commit');
      expect((await check()).join()).toContain('gated paths changed in commits since');
      await sh('git', 'checkout', '-q', qualifiedCommit);
      await sh('git', 'checkout', '-q', '-b', 'side');
      writeFileSync(join(repo, 'scripts/h.ts'), 'side\n'); await commit('side');
      const sideHead = (await observeFingerprint(repo)).commit;
      const sideGate: ComponentGate = { ...gate, commit: sideHead };
      await sh('git', 'checkout', '-q', 'main');
      expect(compareFingerprint(sideGate, await observeFingerprint(repo, ['src'], sideHead)).join()).toContain('not an ancestor');
      const unknown = 'e'.repeat(40);
      expect(compareFingerprint({ ...gate, commit: unknown }, await observeFingerprint(repo, ['src'], unknown)).join()).toContain('not an ancestor');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('loaded-source binding: Tower must have started after the newest gated source change', () => {
    expect(loadedSourceProblem(2_000, 1_000)).toBeNull();
    expect(loadedSourceProblem(2_000, 2_000)).toContain('restart');
    expect(loadedSourceProblem(2_000, 3_000)).toContain('restart');
    expect(loadedSourceProblem(null, 1_000)).toContain('not running');
    expect(loadedSourceProblem(2_000, null)).toContain('could not be read');
  });

  test('milestone 2 additionally needs ap, model run and fresh egress evidence', () => {
    const manifest = { version: 1 as const, components: { api: gate, web: gate } };
    const observed = { api: fp, web: fp };
    expect(milestoneGateProblems('milestone1', manifest, observed, { modelRun: false, egressProblem: null })).toEqual([]);
    const m2 = milestoneGateProblems('milestone2', manifest, observed, { modelRun: false, egressProblem: 'no egress-probe evidence' });
    expect(m2).toEqual(expect.arrayContaining(['ap: no gate', 'model: no gate', 'model: run was not initialised with --with-model', 'egress: no egress-probe evidence']));
  });

  test('egress evidence (L3): complete, failure-free and newer than the exact Autopilot start', () => {
    const full = { at: '2026-01-01T00:10:00.000Z', failures: 0, checked: 120, agentUser: 'bun',
      results: ['bun', 'root-after-route-attempt', 'net-admin-probe-after-route-rewrite', 'model-container-namespace'].map((identity) => ({ identity })) };
    expect(judgeEgressProbe(full, true, '2026-01-01T00:05:00.000Z')).toBeNull();
    expect(judgeEgressProbe(full, true, '2026-01-01T00:15:00.000Z')).toContain('predates');
    expect(judgeEgressProbe(full, true, null)).toContain('start time unknown');
    expect(judgeEgressProbe({ ...full, failures: 1 }, true, '2026-01-01T00:05:00.000Z')).toContain('failures');
    expect(judgeEgressProbe({ ...full, results: full.results.filter((r) => r.identity !== 'model-container-namespace') }, true, '2026-01-01T00:05:00.000Z')).toContain('model-container-namespace');
    expect(judgeEgressProbe({ ...full, checked: 1, results: [{ identity: 'bun' }] }, false, '2026-01-01T00:05:00.000Z')).toContain('missing');
    const dir = mkdtempSync(join(tmpdir(), 'enc-iso-ev-'));
    try {
      writeFileSync(join(dir, 'egress-probe-900.json'), JSON.stringify(full));
      writeFileSync(join(dir, 'egress-probe-1000.json'), JSON.stringify({ ...full, failures: 2 })); // newer and failing; lexically smaller
      expect(latestEgressProbeProblem(dir, true, '2026-01-01T00:05:00.000Z')).toContain('failures');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fingerprint drift (M3): any change between start and end of a run is reported', () => {
    expect(fingerprintDrift({ web: fp }, { web: fp })).toEqual([]);
    expect(fingerprintDrift({ web: fp }, { web: { ...fp, diffSha256: 'f'.repeat(64) } })).toEqual(['web']);
    expect(fingerprintDrift({ web: fp, api: fp }, { web: fp })).toEqual(['api']);
  });
});

describe('run guard', () => {
  const root = mkdtempSync(join(tmpdir(), 'enc-iso-guard-'));
  const canonical = join(root, 'sol');
  const pilot = join(root, 'sol-enc-pilot');
  mkdirSync(canonical); mkdirSync(pilot);
  symlinkSync(canonical, join(root, 'alias'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const webGate: ComponentGate = { qualified: true, repo: pilot, commit: COMMIT, reviewer: 'r', branch: 'enc/pilot' };
  const manifest = { version: 1 as const, components: { web: webGate } };
  const config = (web: string, topology?: 'egress-v1') => ({ runId: 'r1', topology, sources: { tower: root, towerRevision: '', autopilot: root, autopilotRevision: '', web, webRevision: '' } });

  test('accepts an egress-v1 run on the gated isolated checkout', () => {
    expect(guardRun({ config: config(pilot, 'egress-v1'), manifest, canonicalWebRoot: canonical })).toEqual([]);
  });
  test('refuses legacy runs without enforced egress', () => {
    expect(guardRun({ config: config(pilot), manifest, canonicalWebRoot: canonical }).join()).toContain('not egress-v1');
  });
  test('refuses the canonical checkout, including through a symlink', () => {
    expect(guardRun({ config: config(join(root, 'alias'), 'egress-v1'), manifest: { version: 1, components: { web: { ...webGate, repo: join(root, 'alias') } } }, canonicalWebRoot: canonical }).join()).toContain('canonical');
  });
  test('refuses a web source other than the gated one, or no web gate', () => {
    expect(guardRun({ config: config(canonical, 'egress-v1'), manifest, canonicalWebRoot: join(root, 'elsewhere') }).join()).toContain('not the gated web checkout');
    expect(guardRun({ config: config(pilot, 'egress-v1'), manifest: null, canonicalWebRoot: canonical }).join()).toContain('no web component');
  });
  test('M3: web gate must pin a branch; ap and model gates must be the run sources', () => {
    expect(guardRun({ config: config(pilot, 'egress-v1'), manifest: { version: 1, components: { web: { ...webGate, branch: undefined } } }, canonicalWebRoot: canonical }).join()).toContain('pin the isolated branch');
    const elsewhere = { ...webGate, repo: join(root, 'elsewhere') };
    const problems = guardRun({ config: config(pilot, 'egress-v1'), manifest: { version: 1, components: { web: webGate, ap: elsewhere, model: elsewhere } }, canonicalWebRoot: canonical }).join();
    expect(problems).toContain('gated ap repo');
    expect(problems).toContain('gated model repo');
    const apGate = { ...webGate, repo: root };
    const withRevision = (rev: string) => ({ ...config(pilot, 'egress-v1'), sources: { ...config(pilot, 'egress-v1').sources, autopilotRevision: rev } });
    expect(guardRun({ config: withRevision(COMMIT), manifest: { version: 1, components: { web: webGate, ap: apGate, model: { ...webGate, repo: root } } }, canonicalWebRoot: canonical })).toEqual([]);
    expect(guardRun({ config: withRevision('b'.repeat(40)), manifest: { version: 1, components: { web: webGate, ap: apGate } }, canonicalWebRoot: canonical }).join()).toContain('Autopilot image revision');
  });
});

describe('selector contract and step logic', () => {
  test('B6: a unique marker that occurs twice is ambiguous and blocks its steps', () => {
    const marker = UI.memberRemoveNpub.marker;
    expect(checkSelectors(`${marker}`).present).toContain('memberRemoveNpub');
    expect(checkSelectors(`${marker} ${marker}`).missing).toContain('memberRemoveNpub');
    expect(blockedSteps(checkSelectors(`${marker} ${marker}`).missing).find((b) => b.id === 'M1.10')?.missing).toContain('memberRemoveNpub');
  });

  test('static selector check reports missing UI exactly and blocks dependent steps', () => {
    const html = `<button class="auth-option auth-extension">x</button><div data-testid="e1-status"></div>`;
    const { present, missing } = checkSelectors(html);
    expect(present).toEqual(expect.arrayContaining(['loginExtension', 'status']));
    expect(missing).toContain('inviteNpub');
    const blocked = blockedSteps(missing);
    expect(blocked.find((b) => b.id === 'M1.3')?.missing).toContain('inviteNpub');
    expect(blocked.find((b) => b.id === 'M1.11')).toBeUndefined();
  });

  test('every step selector exists in the contract, and secrets are always masked', () => {
    for (const step of STEPS) for (const key of step.needs) expect(UI[key]).toBeDefined();
    expect(SENSITIVE_SELECTORS).toEqual(expect.arrayContaining([UI.inviteLink.selector, UI.backupText.selector, UI.restoreText.selector, UI.backupPassphrase.selector]));
  });

  test('thread location: M1.2 needs the normal scope/channel chooser; the driver picks only a single real option', () => {
    const chooser = ['writeContext', 'writeContextScope', 'writeContextChannel', 'writeContextContinue'] as const;
    for (const key of chooser) expect(STEPS.find((s) => s.id === 'M1.2')!.needs).toContain(key);
    const html = '<div class="doc-modal-card write-context-modal"><select x-model="$store.chat.writeContextScopeId"></select><select x-ref="writeContextChannelSelect"></select><button @click="$store.chat.confirmWriteContextModal()"></button></div>';
    for (const key of chooser) expect(checkSelectors(html).present).toContain(key);
    expect(onlyWriteContextOption(['', 'scope-1'], 'scope')).toBe('scope-1');
    expect(() => onlyWriteContextOption([''], 'scope')).toThrow('expected exactly one scope, found 0');
    expect(() => onlyWriteContextOption(['', 'a', 'b'], 'writable channel')).toThrow('expected exactly one writable channel, found 2');
  });

  test('access gate: new create needs the Connect/create escapes; restores need the exact gate row; markers are the supported test ids', () => {
    for (const key of ['accessGateConnect', 'accessGateErrorConnect'] as const) expect(STEPS.find((s) => s.id === 'M1.1')!.needs).toContain(key);
    expect(STEPS.find((s) => s.id === 'M1.1')!.needs).not.toContain('accessGateChoice');
    for (const id of ['M1.9', 'F.6a']) expect(STEPS.find((s) => s.id === id)!.needs).toContain('accessGateChoice');
    const html = '<div class="modal workspace-access-modal"><button data-testid="workspace-access-choice"></button><button data-testid="workspace-access-continue"></button><button data-testid="workspace-access-connect"></button><button data-testid="workspace-access-error-connect"></button></div>';
    for (const key of ['accessGate', 'accessGateChoice', 'accessGateContinue', 'accessGateConnect', 'accessGateErrorConnect'] as const) expect(checkSelectors(html).present).toContain(key);
    expect(checkSelectors('<div class="workspace-access-modal"></div>').missing).toEqual(expect.arrayContaining(['accessGateConnect', 'accessGateErrorConnect', 'accessGateChoice']));
  });

  test('failure observability: a failing step calls onFailure (pages still open) before it is recorded; passing steps do not', async () => {
    const session = new Session(generateCanaries(), []);
    const seen: string[] = [];
    session.onFailure = async (id) => { seen.push(`${id}:${session.results.get(id) ?? 'unrecorded'}`); };
    await session.step('M1.1', async () => 'ok');
    await session.step('M1.2', async () => { throw new Error('boom'); });
    expect(seen).toEqual(['M1.2:unrecorded']);
    expect(session.results.get('M1.2')).toBe('fail');
  });

  test('task/doc create chooser: channel-only chooser still needs exactly one real channel option', () => {
    expect(onlyWriteContextOption(['', 'general-id'], 'writable channel')).toBe('general-id');
    expect(() => onlyWriteContextOption(['', 'a', 'b'], 'writable channel')).toThrow('found 2');
  });

  test('new-document modal combobox controls are contract keys M1.2 needs, with unique-enough markers', () => {
    for (const key of ['newDocScopeToggle', 'newDocChannelToggle', 'newDocOption'] as const) expect(STEPS.find((s) => s.id === 'M1.2')!.needs).toContain(key);
    const html = '<button class="new-doc-combobox-toggle" aria-label="Show scope options"></button><button class="new-doc-combobox-toggle" aria-label="Show channel options"></button><button type="button" class="new-doc-combobox-option"></button>';
    for (const key of ['newDocScopeToggle', 'newDocChannelToggle', 'newDocOption'] as const) expect(checkSelectors(html).present).toContain(key);
  });

  test('collapsed kanban lane title is a contract key M1.2 needs', () => {
    expect(STEPS.find((s) => s.id === 'M1.2')!.needs).toContain('taskLaneCollapsedTitle');
    expect(checkSelectors('<div class="kanban-column" :class="{ \'kanban-column-collapsed\': x }"></div>').present).toContain('taskLaneCollapsedTitle');
  });

  test('task detail Back is a unique contract key M1.2 needs', () => {
    expect(STEPS.find((s) => s.id === 'M1.2')!.needs).toContain('taskBack');
    expect(checkSelectors('<button type="button" class="task-back-btn" aria-label="Back"></button>').present).toContain('taskBack');
    expect(checkSelectors('<button class="task-back-btn"></button><button class="task-back-btn"></button>').missing).toContain('taskBack');
  });

  test('document block editor controls are contract keys for the doc-writing steps', () => {
    for (const id of ['M1.2', 'M1.5']) for (const key of ['docBlockPlaceholder', 'docBlock', 'docBlockEditor'] as const) expect(STEPS.find((s) => s.id === id)!.needs).toContain(key);
    const html = '<div class="doc-block doc-block-placeholder"></div><div class="doc-block-row"></div><textarea class="doc-block-editor"></textarea>';
    for (const key of ['docBlockPlaceholder', 'docBlock', 'docBlockEditor'] as const) expect(checkSelectors(html).present).toContain(key);
  });

  test('document edit entry never decides while acquiring (chip click would wait for enable and save/exit)', () => {
    const src = readFileSync(new URL('./workflow/ui.ts', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('export async function editDocumentBody'), src.indexOf('export async function expectStatus'));
    expect(fn.indexOf("!== 'acquiring'")).toBeGreaterThan(-1);
    expect(fn.indexOf("!== 'acquiring'")).toBeLessThan(fn.indexOf("$(profile, 'docModeChip').first().click()"));
    expect(fn).toContain("first.access === 'ready'");
    // rich input only after actual mount readiness
    expect(fn.indexOf("docRichEditorLoadState === 'ready'")).toBeGreaterThan(-1);
    expect(fn.indexOf("docRichEditorLoadState === 'ready'")).toBeLessThan(fn.indexOf('rich.fill(text)'));
  });

  test('thread view close: M1.2 needs it and its marker is the thread close button class', () => {
    expect(STEPS.find((s) => s.id === 'M1.2')!.needs).toContain('threadClose');
    expect(checkSelectors('<button class="thread-close-btn"></button>').present).toContain('threadClose');
    expect(checkSelectors('<button class="thread-close"></button>').missing).toContain('threadClose');
  });

  test('a step is blocked unless every prerequisite passed', () => {
    const m14 = STEPS.find((s) => s.id === 'M1.4')!;
    expect(prerequisiteBlock(m14, new Map([['M1.3', 'pass']]))).toBeNull();
    expect(prerequisiteBlock(m14, new Map([['M1.3', 'blocked']]))).toContain('M1.3=blocked');
    expect(prerequisiteBlock(m14, new Map())).toContain('not run');
  });

  test('revocation judge (M2): every protected id counts, public paths do not, denials are required', () => {
    const ws = '10000000-0000-4000-8000-000000000001';
    const rec = '11111111-2222-4333-8444-555555555555';
    const obj = 'a'.repeat(64);
    const revokedAt = '2026-01-01T00:00:01.000Z';
    const seen = [
      { at: '2026-01-01T00:00:00.000Z', url: `http://h/api/v4/flightdeck-pg/workspaces/${ws}/records/${rec}` },
      { at: '2026-01-01T00:00:00.500Z', url: `http://h/api/v4/flightdeck-pg/workspaces/${ws}/storage/${obj}` },
      { at: '2026-01-01T00:00:02.000Z', url: `http://h/api/v4/flightdeck-pg/workspaces/${ws}/records/99999999-2222-4333-8444-555555555555` },
    ];
    const ids = protectedIds(seen, ws, revokedAt);
    expect(ids.has(rec) && ids.has(obj) && ids.has(ws)).toBe(true);
    expect(ids.has('99999999-2222-4333-8444-555555555555')).toBe(false); // seen only after removal
    const responses = [
      { at: '2026-01-01T00:00:00.000Z', url: `http://h/api/v4/flightdeck-pg/records/${rec}`, status: 200 }, // before removal: retained copy
      { at: '2026-01-01T00:00:02.000Z', url: `http://h/api/v4/flightdeck-pg/records/${rec}`, status: 200 }, // no ws UUID in URL: still a leak
      { at: '2026-01-01T00:00:03.000Z', url: `http://h/storage/objects/${obj}/content`, status: 206 },
      { at: '2026-01-01T00:00:04.000Z', url: `http://h/api/v4/flightdeck-pg/workspaces/${ws}/records`, status: 403 },
      { at: '2026-01-01T00:00:05.000Z', url: 'http://h/health', status: 200 },
      { at: '2026-01-01T00:00:06.000Z', url: 'http://h/api/v4/user/devices', status: 200 },
    ];
    expect(postRevocationLeaks(responses, ids, revokedAt).map((l) => l.url)).toEqual([`/api/v4/flightdeck-pg/records/${rec}`, `/storage/objects/${obj}/content`]);
    expect(postRevocationDenials(responses, ids, revokedAt)).toBe(1);
    expect(unclassifiedAfterRevocation(responses, ids, revokedAt)).toEqual(['/api/v4/user/devices']);
    expect(streamsUsed(responses, [])).toEqual([]);
    expect(streamsUsed([{ at: revokedAt, url: `http://h/api/v4/flightdeck-pg/workspaces/${ws}/events?x=1` }], [])).toHaveLength(1);
  });

  test('no forced roll (M2): policy POST or a generation change after removal fails; evidence must exist on both sides', () => {
    const revokedAt = '2026-01-01T00:00:01.000Z';
    const state = (at: string, gen: number) => ({ at, url: 'http://h/x/encryption/state', body: JSON.stringify({ policy_generation: gen }) });
    expect(forcedRollProblems([], [state('2026-01-01T00:00:00.000Z', 3), state('2026-01-01T00:00:02.000Z', 3)], revokedAt)).toEqual([]);
    expect(forcedRollProblems([], [state('2026-01-01T00:00:00.000Z', 3), state('2026-01-01T00:00:02.000Z', 4)], revokedAt).join()).toContain('3 -> 4');
    expect(forcedRollProblems([], [state('2026-01-01T00:00:00.000Z', 3)], revokedAt).join()).toContain('not observed');
    expect(forcedRollProblems([{ at: '2026-01-01T00:00:02.000Z', url: 'http://h/api/v4/flightdeck-pg/workspaces/w/encryption/policy', method: 'POST' }],
      [state('2026-01-01T00:00:00.000Z', 3), state('2026-01-01T00:00:02.000Z', 3)], revokedAt).join()).toContain('forced roll');
  });

  test('server scan truthfulness (H1) and transient exemption (M1)', () => {
    const rows = [
      { source: 'postgres:pg_dump', required: true, status: 'ok' as const, bytes: 1 },
      { source: 'logs:enc-iso-r-pg', required: true, status: 'failed' as const, bytes: 0, note: 'exit 1: boom' },
      { source: 's3:api-objects', required: true, status: 'not_scanned' as const, bytes: 0 },
      { source: 'enc-iso-r-ap:/tmp', required: false, status: 'not_applicable' as const, bytes: 0 },
    ];
    expect(incompleteRequired(rows)).toEqual(['logs:enc-iso-r-pg (failed: exit 1: boom)', 's3:api-objects (not_scanned)']);
    const agreed = [{ container: 'enc-iso-r-ap', path: '/tmp' }];
    const verified = new Set(['enc-iso-r-ap:/tmp']);
    expect(isTransientHit('enc-iso-r-ap:/tmp', 1, agreed, verified)).toBe(false);
    expect(isTransientHit('enc-iso-r-ap:/tmp', 2, agreed, new Set())).toBe(false);
    expect(isTransientHit('enc-iso-r-ap:/tmp', 2, [], verified)).toBe(false);
    expect(isTransientHit('enc-iso-r-ap:/app/data', 2, agreed, verified)).toBe(false);
    expect(isTransientHit('enc-iso-r-ap:/tmp', 2, agreed, verified)).toBe(true);
  });
});

describe('injected signer', () => {
  test('signs only for its own origin and audits every call without key material', async () => {
    const secret = generateSecretKey();
    let binding: ((source: { frame: { url(): string } }, op: string, ...args: unknown[]) => Promise<unknown>) | null = null;
    const audit: { op: string; kind?: number; allowed: boolean }[] = [];
    const fakeContext = { exposeBinding: async (_n: string, fn: typeof binding) => { binding = fn; }, addInitScript: async () => {} };
    await attachSigner(fakeContext as never, () => secret, 'http://127.0.0.1:47500', (e) => audit.push(e));
    const event = { kind: 27235, created_at: 1, tags: [], content: '' };
    await expect(binding!({ frame: { url: () => 'http://127.0.0.1:47501/x' } }, 'signEvent', event)).rejects.toThrow('foreign origin');
    const signed = await binding!({ frame: { url: () => 'http://127.0.0.1:47500/app' } }, 'signEvent', event) as Parameters<typeof verifyEvent>[0];
    expect(verifyEvent(signed)).toBe(true);
    expect(signed.pubkey).toBe(getPublicKey(secret));
    expect(audit).toEqual([{ op: 'signEvent', kind: 27235, allowed: false }, { op: 'signEvent', kind: 27235, allowed: true }]);
    expect(JSON.stringify(audit)).not.toContain(Buffer.from(secret).toString('hex'));
  });

  test('key material scan finds nsec and hex secrets in page surfaces', () => {
    const identity = newIdentity();
    const hex = Buffer.from(secretOf(identity.nsec)).toString('hex').toUpperCase();
    expect(keyMaterialFindings(`<div>${identity.nsec}</div>`, [identity])).toHaveLength(1);
    expect(keyMaterialFindings(`{"k":"${hex}"}`, [identity])).toHaveLength(1);
    expect(keyMaterialFindings(`<div>${identity.npub}</div>`, [identity])).toEqual([]);
  });
});

describe('web defines', () => {
  test('only public VITE_* flags with plain values reach the run web env', () => {
    expect(parseWebDefines('VITE_E1_PILOT=1')).toEqual({ VITE_E1_PILOT: '1' });
    for (const bad of ['FLIGHT_DECK_PG_APP_NPUB=x', 'VITE_X=a b', 'VITE_X=', '=1', 'VITE_X=$(id)', 'VITE_X']) expect(() => parseWebDefines(bad)).toThrow();
  });
});

describe('durable identity precondition', () => {
  const a = newIdentity().npub;
  const b = newIdentity().npub;
  test('query accepts only canonical npubs (no injection through labels or values)', () => {
    expect(durableIdentityQuery([a, b])).toContain(`'${a}'`);
    for (const bad of [`${a}'; DROP TABLE x; --`, 'npub1short', a.toUpperCase(), newIdentity().nsec]) expect(() => assertNpub(bad)).toThrow();
  });
  test('an identity is durable through either a profile or an actor row; absent rows are missing', () => {
    const status = parseDurableRows([a, b], `actor|${a}\nprofile|npub1unrelated\n`);
    expect(status[a]).toEqual({ profile: false, actor: true, durable: true });
    expect(status[b]).toEqual({ profile: false, actor: false, durable: false });
  });
});

describe('restricted executor env', () => {
  test('the mode flag and the isolated tool policy (H64), only for egress-v1 model runs', () => {
    expect(e1ExecutorEnv({ topology: 'egress-v1', model: { id: 'm' } })).toEqual([]);
    expect(e1ExecutorEnv({ topology: 'egress-v1', model: { id: 'm' }, e1Executor: true })).toEqual(['-e', 'WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1', '-e', 'ENC_ISO_PI_TOOL_POLICY=first_request_required']);
    expect(() => e1ExecutorEnv({ topology: 'egress-v1', e1Executor: true })).toThrow();
    expect(() => e1ExecutorEnv({ model: { id: 'm' }, e1Executor: true })).toThrow();
  });
  test('H64 M2.0 gate: exactly one ENC_ISO_PI_TOOL_POLICY entry with the expected value', () => {
    const base = ['WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1', 'ENC_ISO_MODEL_ID=m'];
    expect(toolPolicyEnvProblem([...base, 'ENC_ISO_PI_TOOL_POLICY=first_request_required'])).toBeNull();
    expect(toolPolicyEnvProblem(base)).toContain('found 0'); // stale / non-recreated AP: default tool mode
    expect(toolPolicyEnvProblem([...base, 'ENC_ISO_PI_TOOL_POLICY=first_required'])).toContain('unexpected value');
    expect(toolPolicyEnvProblem([...base, 'ENC_ISO_PI_TOOL_POLICY=first_request_required', 'ENC_ISO_PI_TOOL_POLICY=first_request_required'])).toContain('found 2');
    expect(toolPolicyEnvProblem([...base, 'ENC_ISO_PI_TOOL_POLICY='])).toContain('unexpected value');
    // The env the harness gives e1Executor containers passes the gate.
    const flags = e1ExecutorEnv({ topology: 'egress-v1', model: { id: 'm' }, e1Executor: true }).filter((_, i) => i % 2 === 1);
    expect(toolPolicyEnvProblem(flags)).toBeNull();
  });
});

describe('trusted identity bootstrap (fixture provisioning)', () => {
  const ids = { A: newIdentity().npub, B: newIdentity().npub, C: newIdentity().npub };
  const durable = { profile: true, actor: false, durable: true };

  test('SQL mirrors ensureUserProfile: insert-if-absent only, pre-claim check first, one transaction', () => {
    const sql = bootstrapSql(Object.values(ids));
    expect(sql.startsWith('BEGIN;') && sql.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(sql.indexOf('ws_key_npub IN')).toBeLessThan(sql.indexOf('INSERT INTO user_profiles'));
    expect(sql).toContain('ON CONFLICT (user_npub) DO NOTHING');
    expect(sql).not.toMatch(/\bUPDATE\b|\bDELETE\b|INSERT INTO flightdeck_pg_actors|nsec/i);
    expect(sql).toContain('WHERE NOT EXISTS (SELECT 1 FROM flightdeck_pg_actors a WHERE a.npub = t.npub)');
    expect(sql.indexOf("SELECT 'actor|'")).toBeLessThan(sql.indexOf('INSERT INTO user_profiles'));
    expect(() => bootstrapSql([`${ids.A}'); DROP TABLE user_profiles; --`])).toThrow();
    expect(() => bootstrapSql([])).toThrow();
    expect(parseBootstrapOutput(`actor|${ids.B}\ninserted|${ids.A}\nnoise\n`)).toEqual({ inserted: [ids.A], existingActors: [ids.B] });
  });

  test('guard problems refuse before any SQL is executed', async () => {
    let calls = 0;
    await expect(bootstrapIdentities({
      guardProblems: async () => ['run r1 is not egress-v1'], identities: ids,
      runSql: async () => { calls += 1; return ''; }, verify: async () => ({ status: {}, missing: [] }),
    })).rejects.toThrow('refused before any write');
    expect(calls).toBe(0);
    await expect(bootstrapIdentities({
      guardProblems: async () => [], identities: { A: ids.A, B: ids.A },
      runSql: async () => { calls += 1; return ''; }, verify: async () => ({ status: {}, missing: [] }),
    })).rejects.toThrow('duplicate');
    expect(calls).toBe(0);
  });

  test('reports inserted versus already present, and fails on unexpected inserts or failed verification', async () => {
    const report = await bootstrapIdentities({
      guardProblems: async () => [], identities: ids, runSql: async () => `inserted|${ids.A}\ninserted|${ids.C}\n`,
      verify: async () => ({ status: { A: durable, B: durable, C: durable }, missing: [] }),
    });
    expect(report.inserted).toEqual(['A', 'C']);
    expect(report.alreadyPresent).toEqual(['B']);
    expect(report.skippedExistingActor).toEqual([]);
    expect(report.provenance).toContain('not a PoP fix');
    await expect(bootstrapIdentities({ guardProblems: async () => [], identities: ids, runSql: async () => `inserted|${newIdentity().npub}`, verify: async () => ({ status: {}, missing: [] }) })).rejects.toThrow('unexpected');
    await expect(bootstrapIdentities({ guardProblems: async () => [], identities: ids, runSql: async () => `actor|${ids.B}\ninserted|${ids.B}`, verify: async () => ({ status: {}, missing: [] }) })).rejects.toThrow('existing actor');
    await expect(bootstrapIdentities({ guardProblems: async () => [], identities: ids, runSql: async () => '', verify: async () => ({ status: {}, missing: ['B'] }) })).rejects.toThrow('verification failed: B');
  });
});

describe('B1: bootstrap never gives an existing actor a second kind', () => {
  test('an npub with an actor row (e.g. the bot agent actor) is skipped and reported, not inserted', async () => {
    const ids = { A: newIdentity().npub, bot: newIdentity().npub };
    const actor = { profile: false, actor: true, durable: true };
    const human = { profile: true, actor: false, durable: true };
    const report = await bootstrapIdentities({
      guardProblems: async () => [], identities: ids, runSql: async () => `actor|${ids.bot}\ninserted|${ids.A}\n`,
      verify: async () => ({ status: { A: human, bot: actor }, missing: [] }),
    });
    expect(report.inserted).toEqual(['A']);
    expect(report.skippedExistingActor).toEqual(['bot']);
    expect(report.alreadyPresent).toEqual([]);
  });
});

describe('model hold gate (real sockets, loopback only)', () => {
  test('holds new and keep-alive requests until release, forwards bytes unchanged, logs no body', async () => {
    const received: string[] = [];
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (req) => { received.push(await req.text()); return new Response('pong'); } });
    const port = 47000 + Math.floor(Math.random() * 900);
    const gate = Bun.spawn(['bun', join(import.meta.dir, 'model-hold.ts'), String(port), '127.0.0.1', String(upstream.port), '127.0.0.1'], { stdout: 'pipe', stderr: 'pipe' });
    const reader = gate.stdout.getReader();
    let log = '';
    const waitLog = async (needle: string) => {
      for (const deadline = Date.now() + 5000; !log.includes(needle) && Date.now() < deadline;) {
        const chunk = await Promise.race([reader.read(), Bun.sleep(100).then(() => null)]);
        if (chunk && !chunk.done) log += new TextDecoder().decode(chunk.value);
      }
      expect(log).toContain(needle);
    };
    try {
      await waitLog('"listening"');
      const url = `http://127.0.0.1:${port}/v1/chat`;
      expect(await (await fetch(url, { method: 'POST', body: 'first-body-marker' })).text()).toBe('pong');
      gate.kill('SIGUSR1');
      await waitLog('"held":true');
      const pending = fetch(url, { method: 'POST', body: 'second-body-marker' }).then((r) => r.text());
      await Bun.sleep(500);
      expect(received).toEqual(['first-body-marker']); // nothing reached the model while held
      gate.kill('SIGUSR2');
      expect(await pending).toBe('pong');
      expect(received).toEqual(['first-body-marker', 'second-body-marker']);
      await waitLog('"released"');
      expect(log).not.toContain('body-marker'); // no bodies in the gate log
      const parsed = parseHoldLog(log);
      expect(parsed.held).toBe(false);
      expect(parsed.events.some((e) => e.released_at !== null)).toBe(true);
    } finally {
      gate.kill();
      upstream.stop(true);
    }
  }, 20_000);
});

describe('model hold gate and executor launch wiring', () => {
  test('gate container: internal network only, no published port, read-only, non-root, IPv4 target', () => {
    const args = modelHoldRunArgs({ internalNetwork: 'enc-iso-r-int', scriptPath: '/abs/model-hold.ts', modelIp: '10.9.0.5', bunImage: 'oven/bun:1' });
    expect(args).toEqual(expect.arrayContaining(['--network', 'enc-iso-r-int', '--read-only', '--cap-drop', 'ALL', '--user', '65534:65534']));
    for (const forbidden of ['-p', '--publish', '-e', '--env', '--privileged']) expect(args).not.toContain(forbidden);
    expect(args.slice(-3)).toEqual([String(MODEL_HOLD_PORT), '10.9.0.5', String(LOCAL_MODEL.containerPort)]);
    expect(() => modelHoldRunArgs({ internalNetwork: 'x', scriptPath: '/abs/h.ts', modelIp: 'model.local', bunImage: 'b' })).toThrow(/IPv4/);
    expect(() => modelHoldRunArgs({ internalNetwork: 'x', scriptPath: 'rel.ts', modelIp: '10.0.0.1', bunImage: 'b' })).toThrow();
  });
  test('sidecar maps the canonical model port to the gate, never to a broker or host route', () => {
    const ports = allocatePorts('hold', () => false);
    const plan = egressPlan({ ports }, '10.9.0.2', '10.9.0.7', MODEL_HOLD_PORT);
    expect(plan.sidecar('10.9.0.3').map(formatForwardRule)).toContain(`127.0.0.1:${ports.model}=10.9.0.7:${MODEL_HOLD_PORT}`);
    expect(plan.broker.map((r) => r.listen)).not.toContain(ports.model);
  });
  test('gate and uid probe are exact owned names (teardown covers them)', () => {
    const n = runNames('rn9');
    expect(ownedDockerNames('rn9')).toEqual(expect.arrayContaining([n.modelHold, n.uidProbe]));
  });
  test('restricted executor: private noexec tmpfs owned by the image user, no swap; refuses root or unknown uid', () => {
    expect(e1ExecutorLaunchArgs({}, null)).toEqual([]);
    const args = e1ExecutorLaunchArgs({ e1Executor: true }, { uid: 1001, gid: 1001 });
    expect(args).toContain('/app/data/workspace-e1-executor:rw,noexec,nosuid,nodev,size=16m,mode=0700,uid=1001,gid=1001');
    expect(args[args.indexOf('--memory') + 1]).toBe(args[args.indexOf('--memory-swap') + 1]);
    expect(() => e1ExecutorLaunchArgs({ e1Executor: true }, { uid: 0, gid: 0 })).toThrow();
    expect(() => e1ExecutorLaunchArgs({ e1Executor: true }, null)).toThrow();
  });
  test('hold log parsing: latest gate state, one record per connection, released time kept', () => {
    const log = [
      '{"type":"gate","held":false,"listening":8090}', '{"type":"conn","seq":1,"received_at":"t1","status":"forwarded"}',
      '{"type":"gate","held":true,"at":"h1"}', '{"type":"conn","seq":2,"received_at":"t2","status":"held"}',
      '{"type":"gate","held":false}', '{"type":"conn","seq":2,"released_at":"t3","status":"released"}', 'garbage', '{"type":"conn","seq":2,"released_at":"t3","status":"client_closed"}',
    ].join('\n');
    const state = parseHoldLog(log);
    expect(state.held).toBe(false);
    expect(state.events).toEqual([{ seq: 1, received_at: 't1', held_at: null, released_at: null, status: 'forwarded' }, { seq: 2, received_at: 't2', held_at: null, released_at: 't3', status: 'client_closed' }]);
  });
});

describe('M2 bot helpers', () => {
  // fixtures/e1-invite-token-v1.json is a verbatim copy of the shared contract vectors (Autopilot
  // src/signing/__fixtures__/, web tests/fixtures/). The drift test below fails if the copies diverge.
  const vectors = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/e1-invite-token-v1.json'), 'utf8')) as {
    encoded: string; fragment: string; token: Record<string, string>; named_negatives: Record<string, string>;
  };

  test('parses the shared vector exactly and refuses every named negative', () => {
    const token = parseInviteToken(vectors.encoded);
    expect(token).toEqual({
      towerBaseUrl: vectors.token.tower_base_url, workspaceId: vectors.token.workspace_id, inviterPubkey: vectors.token.inviter_pubkey,
      anchorEventId: vectors.token.anchor_event_id, epochManifestDigest: vectors.token.epoch_manifest_digest,
      keyCommitment: vectors.token.key_commitment, inviteSecret: vectors.token.invite_secret_b64url,
    });
    for (const [name, bad] of Object.entries(vectors.named_negatives)) {
      expect(() => parseInviteToken(bad), name).toThrow('invalid_invite_token');
    }
  });

  test('refusal messages never echo the token or its secret', () => {
    for (const bad of Object.values(vectors.named_negatives)) {
      try { parseInviteToken(bad); } catch (error) { expect((error as Error).message).not.toContain(bad.slice(0, 24)); }
    }
  });

  test('token comes only from the URL fragment, never a query string', () => {
    expect(tokenFromInviteLink(`http://127.0.0.1:47101/${vectors.fragment}`)).toBe(vectors.encoded);
    expect(() => tokenFromInviteLink(`http://127.0.0.1:47101/?e1-invite=${vectors.encoded}`)).toThrow('query string');
    expect(() => tokenFromInviteLink('http://127.0.0.1:47101/#other=1')).toThrow('no e1-invite fragment');
  });

  test('token must name the run workspace, inviter and Tower origin', () => {
    const token = parseInviteToken(vectors.encoded);
    const ok = { workspaceId: token.workspaceId, inviterHex: token.inviterPubkey, towerOrigin: 'https://tower.example/' };
    expect(tokenMismatches(token, ok)).toEqual([]);
    expect(tokenMismatches(token, { ...ok, workspaceId: '00000000-0000-4000-8000-000000000000' })).toHaveLength(1);
    expect(tokenMismatches(token, { ...ok, inviterHex: 'f'.repeat(64) })).toHaveLength(1);
    expect(tokenMismatches(token, { ...ok, towerOrigin: 'http://127.0.0.1:47911' })).toHaveLength(1);
    expect(tokenMismatches({ ...token, towerBaseUrl: '' }, { ...ok, towerOrigin: 'http://127.0.0.1:47911' })).toEqual([]);
  });

  test('control bodies carry exactly the contract keys (no grant, trust or policy)', () => {
    expect(Object.keys(JSON.parse(acceptInviteBody('npub1x', 'tok')))).toEqual(['botNpub', 'inviteToken']);
    expect(Object.keys(JSON.parse(lockBody('npub1x')))).toEqual(['botNpub']);
    expect(Object.keys(JSON.parse(restoreBody('npub1x', 'w')))).toEqual(['botNpub', 'workspaceId']);
  });

  const tool = { sessionId: 'e1-exec-11111111-2222-4333-8444-555555555555', execution_id: 'exec-abc', instruction_uuid: '0f8e4c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b', action: 'thread_read', status: 200, record_count: 3, records_digest: 'a'.repeat(64) };
  const broker = { capabilityId: 'cap-1', sessionId: tool.sessionId, botNpub: 'npub1bot', profileId: null, operation: 'identity.read', outcome: 'allowed', at: '2026-12-02T17:00:00.001Z' };
  // Exactly the AP DailyLogWriter line: `${ISO} [LEVEL] ${util.format(...args)}`.
  const daily = (tag: string, entry: unknown, iso = '2026-12-02T17:00:00.000Z') => `${iso} [INFO] ${format(tag, entry)}`;

  test('parses daily-log audit records as written by the AP (inline and multi-line util.format)', () => {
    const text = [daily('[workspace-e1-tool]', tool), daily('[capability-broker]', broker), daily('[workspace-e1-tool]', { ...tool, records_digest: null, record_count: 0, status: 404 }),
      '2026-12-02T17:00:00.003Z [INFO] [capability-broker] migrated stable agent identity npub1…'].join('\n');
    expect(format('[workspace-e1-tool]', tool).split('\n').length).toBeGreaterThan(1); // really multi-line
    expect(parseToolAudits(text)).toEqual([tool, { ...tool, records_digest: null, record_count: 0, status: 404 }]);
    expect(parseBrokerAudits(text)).toEqual([{ sessionId: tool.sessionId, operation: 'identity.read', outcome: 'allowed' }]);
  });

  test('B2: forged records are ignored (mid-line tags, container stdout, extra/missing keys, denied entries)', () => {
    const forged = [
      `2026-12-02T17:00:01.000Z [INFO] user text ${format('[workspace-e1-tool]', tool)} ${format('[capability-broker]', broker)}`,
      format('[workspace-e1-tool]', tool), // container stdout: no timestamp/level prefix
      daily('[workspace-e1-tool]', { ...tool, extra: 'x' }),
      daily('[workspace-e1-tool]', { sessionId: tool.sessionId, action: 'thread_read' }),
      daily('[capability-broker]', { ...broker, outcome: 'denied', reason: 'nope' }),
      daily('[capability-broker]', { ...broker, rateLimit: { currentCount: 1, limit: 1, windowMs: 1, retryAfterMs: 1, windowResetsAt: 'x' } }),
      `2026-12-02T17:00:02.000Z [WARN] ${format('[workspace-e1-tool]', tool)}`,
      `2026-12-02T17:00:03.000Z [INFO] user text 2026-12-02T17:00:03.000Z [INFO] ${format('[workspace-e1-tool]', tool)}`,
      `x 2026-12-02T17:00:04.000Z [INFO] ${format('[capability-broker]', broker)}`,
    ].join('\n');
    expect(parseToolAudits(forged)).toEqual([]);
    expect(parseBrokerAudits(forged)).toEqual([]);
  });

  test('B4: windowAudits keeps every appended multi-line record (positional, no dedupe) and ignores earlier bytes', () => {
    const before = new Map([['server-2026-12-02.log', `${daily('[workspace-e1-tool]', tool)}\n${daily('[capability-broker]', broker)}\n`]]);
    const appended = [daily('[workspace-e1-tool]', tool), daily('[capability-broker]', broker), daily('[workspace-e1-tool]', tool), daily('[capability-broker]', broker)].join('\n');
    const after = new Map([['server-2026-12-02.log', `${before.get('server-2026-12-02.log')}${appended}\n`], ['server-2026-12-03.log', `${daily('[capability-broker]', broker)}\n`]]);
    const window = windowAudits(before, after);
    expect(window.tool).toHaveLength(2);
    expect(window.broker).toHaveLength(3);
    expect(window.actions).toEqual(['thread_read']);
    const one = windowAudits(new Map(), new Map([['server-2026-12-02.log', `${daily('[workspace-e1-tool]', tool)}\n${daily('[capability-broker]', broker)}\n`]]));
    expect([one.tool.length, one.broker.length]).toEqual([1, 1]);
  });

  test('records digest matches the AP gateway definition (ASCII sort, newline join, no trailing newline)', () => {
    const ids = ['c'.repeat(64), 'a'.repeat(64), 'b'.repeat(64)];
    expect(recordsDigest(ids)).toBe(createHash('sha256').update(`${'a'.repeat(64)}\n${'b'.repeat(64)}\n${'c'.repeat(64)}`, 'utf8').digest('hex'));
    expect(() => recordsDigest(['ABC'])).toThrow();
  });

  const claim = (state: string, extra: Partial<ClaimRow> = {}): ClaimRow => ({ instruction_uuid: 'i-1', execution_id: 'x-1', state, lease_generation: 1, result_ref: null, ...extra });
  const session = 'e1-exec-aaaa';
  const audit = (extra: Partial<ToolAudit> = {}): ToolAudit => ({ sessionId: session, execution_id: 'x-1', instruction_uuid: 'i-1', action: 'thread_read', status: 200, record_count: 2, records_digest: 'd'.repeat(64), ...extra });
  const allowed = { sessionId: session, operation: 'identity.read', outcome: 'allowed' };
  const base = { before: { claims: [], outcomes: [] }, after: { claims: [claim('completed', { result_ref: 'r' })], outcomes: [] }, toolAudits: [audit()], brokerAudits: [allowed], expectedDigest: 'd'.repeat(64), expectedInstructionUuid: 'i-1' };

  test('binding judge: passes only for one completed claim, one session, bound audit, matching digest and count', () => {
    expect(judgeThreadReadBinding(base)).toEqual({ problems: [], executionId: 'x-1', sessionId: session, threadReads: 1 });
  });

  test('binding judge rejects every ambiguity', () => {
    const cases: [string, Partial<typeof base>][] = [
      ['two completed claims', { after: { claims: [claim('completed'), claim('completed', { instruction_uuid: 'i-2', execution_id: 'x-2' })], outcomes: [] } }],
      ['no completed claim', { after: { claims: [claim('claimed')], outcomes: [] } }],
      ['two sessions', { brokerAudits: [allowed, { ...allowed, sessionId: 'e1-exec-bbbb' }] }],
      ['audit bound to another claim', { toolAudits: [audit({ execution_id: 'x-9' })] }],
      ['digest mismatch', { toolAudits: [audit({ records_digest: 'e'.repeat(64) })] }],
      ['no successful read', { toolAudits: [audit({ status: 404, record_count: 0, records_digest: null })] }],
      ['broker count differs', { brokerAudits: [allowed, allowed] }],
      ['answer without any tool call', { toolAudits: [], brokerAudits: [] }],
      ['completed claim for another instruction (B3)', { expectedInstructionUuid: 'i-asked' }],
    ];
    for (const [name, change] of cases) expect(judgeThreadReadBinding({ ...base, ...change }).problems.length, name).toBeGreaterThan(0);
    expect(judgeThreadReadBinding({ ...base, expectedInstructionUuid: 'i-asked' }).problems).toContain('the completed claim is not for the asked instruction');
  });

  test('emission queries split from the vendored 293 SQL and the judge flags every unexpected emission', () => {
    const queries = splitEmissionQueries(readFileSync(join(import.meta.dir, 'workflow/sql/m2-bot-emission-counts.sql'), 'utf8'));
    expect(Object.keys(queries)).toEqual(['Q1', 'Q2', 'Q3', 'Q4', 'Q5']);
    for (const sql of Object.values(queries)) expect(sql).toMatch(/^SELECT/);
    for (const sql of Object.values(queries)) expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
    const clean = { botInstructionsAfterT0: 0, foreignAuthorInstructions: 0, botRevisions: [{ m_event_id: 'm', notify_count: 0 }], botNotificationItems: 0, agentNotifications: 0 };
    expect(judgeEmissions(clean)).toEqual([]);
    expect(judgeEmissions({ ...clean, botInstructionsAfterT0: 1 })).toHaveLength(1);
    expect(judgeEmissions({ ...clean, botRevisions: [] })).toHaveLength(1);
    expect(judgeEmissions({ ...clean, botRevisions: [...clean.botRevisions, { m_event_id: 'm2', notify_count: 0 }] })).toHaveLength(1);
    expect(judgeEmissions({ ...clean, botRevisions: [{ m_event_id: 'm', notify_count: 1 }] })).toHaveLength(1);
    // Harness 36: human notification rows are judged by the event-bound notification oracle, not by the category-blind Q4 count.
    expect(judgeEmissions({ ...clean, botNotificationItems: 2, agentNotifications: 1 })).toEqual(['1 agent notification(s) in an encrypted workspace']);
  });

  test('vendored token vectors equal the Autopilot copy when that checkout is present', () => {
    const apCopy = join(import.meta.dir, '../../../autopilot/src/signing/__fixtures__/e1-invite-token-v1.json');
    if (!existsSync(apCopy)) return; // drift is checked wherever the sibling checkout exists
    expect(readFileSync(join(import.meta.dir, 'fixtures/e1-invite-token-v1.json'), 'utf8')).toBe(readFileSync(apCopy, 'utf8'));
  });
});

describe('api gate covers everything the run Tower loads', () => {
  test('path-scoped api gates must include src, package.json, bun.lock, bunfig.toml and tsconfig.json', () => {
    expect(apiGateCoverageProblems({ paths: [...API_LOADED_PATHS] })).toEqual([]);
    expect(apiGateCoverageProblems({ paths: ['.'] })).toEqual([]);
    expect(apiGateCoverageProblems(undefined)).toEqual([]);
    expect(apiGateCoverageProblems({ paths: undefined })).toEqual([]);
    expect(apiGateCoverageProblems({ paths: ['src'] })).toEqual(['package.json', 'bun.lock', 'bunfig.toml', 'tsconfig.json'].map((p) => `api gate paths do not cover loaded ${p}`));
    expect(apiGateCoverageProblems({ paths: ['src/routes', 'package.json', 'bun.lock', 'bunfig.toml', 'tsconfig.json'] })).toEqual(['api gate paths do not cover loaded src']);
  });
});

describe('F.1 tamper transform (harness injection)', () => {
  const pulled = () => ({
    messages: [
      { id: 'plain-1', body: 'standard row', metadata: {} },
      { id: 'rec-1', workspace_id: '0f8e4c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b', channel_id: '11111111-2222-4333-8444-555555555555',
        metadata: { e1: { family: 'message', container_b64url: 'AAAAQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo', m_event: { id: 'e'.repeat(64), pubkey: 'a'.repeat(64), sig: 's' } } } },
      { id: 'rec-2', metadata: { e1: { container_b64url: 'ZZZZ', m_event: { pubkey: 'b'.repeat(64) } } } },
    ],
    next_cursor: null,
  });

  test('each variant changes exactly its field on the first E1 row and nothing else', () => {
    const original = pulled();
    const ciphertext = tamperFirstE1Row(original, 'ciphertext', 'c'.repeat(64));
    expect(ciphertext.recordId).toBe('rec-1');
    const row = (ciphertext.body as any).messages[1];
    expect(row.metadata.e1.container_b64url).not.toBe(original.messages[1]!.metadata.e1!.container_b64url);
    expect(row.metadata.e1.container_b64url.length).toBe(original.messages[1]!.metadata.e1!.container_b64url.length);
    expect((ciphertext.body as any).messages[2]).toEqual(original.messages[2]);
    expect((ciphertext.body as any).messages[0]).toEqual(original.messages[0]);
    expect((tamperFirstE1Row(pulled(), 'author', 'c'.repeat(64)).body as any).messages[1].metadata.e1.m_event.pubkey).toBe('c'.repeat(64));
    const route = (tamperFirstE1Row(pulled(), 'route', 'c'.repeat(64)).body as any).messages[1];
    expect(route.channel_id).not.toBe(original.messages[1]!.channel_id);
    expect(route.workspace_id).not.toBe(original.messages[1]!.workspace_id);
    expect((tamperFirstE1Row(pulled(), 'metadata', 'c'.repeat(64)).body as any).messages[1].metadata.e1).toBeUndefined();
    expect(original).toEqual(pulled()); // input never mutated
  });

  test('bodies without E1 rows are returned unchanged with no tampered record', () => {
    const body = { messages: [{ id: 'x', metadata: {} }] };
    expect(tamperFirstE1Row(body, 'ciphertext', 'c'.repeat(64))).toEqual({ body, recordId: null });
    expect(TAMPER_VARIANTS).toEqual(['ciphertext', 'author', 'route', 'metadata']);
  });
});

describe('Neon cross-check fixes (2b supported subscription, 5d markers)', () => {
  const ws = '0f8e4c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b';
  const conn = { name: 'Workspace 1', workspaceId: ws, workspaceOwnerNpub: 'npub1owner', workspaceServiceNpub: 'npub1wss', directHttpsUrl: 'http://127.0.0.1:47918/', serviceNpub: 'npub1tower' };
  test('nstack-connect body carries only the public connection fields and the profile id', () => {
    const body = JSON.parse(nstackConnectBody('agent-1', conn));
    expect(Object.keys(body)).toEqual(['agentProfileId', 'workspaces']);
    expect(Object.keys(body.workspaces[0])).toEqual(['name', 'workspaceId', 'workspaceOwnerNpub', 'workspaceServiceNpub', 'directHttpsUrl', 'serviceNpub']);
    expect(JSON.stringify(body)).not.toMatch(/nsec|token|secret/i);
  });
  test('accept-invite precondition: exactly one active subscription for bot+workspace, owned, on the run Tower', () => {
    const sub = (extra: Record<string, unknown> = {}) => ({ workspaceId: ws, botNpub: 'npub1bot', managedByNpub: 'npub1apowner', backendBaseUrl: 'http://127.0.0.1:47918/', ...extra });
    const expected = { workspaceId: ws, botNpub: 'npub1bot', towerOrigin: 'http://127.0.0.1:47918' };
    expect(activeSubscriptionProblems({ subscriptions: [sub()] }, expected)).toEqual([]);
    expect(activeSubscriptionProblems({ subscriptions: [] }, expected)).toHaveLength(1);
    expect(activeSubscriptionProblems({ subscriptions: [sub(), sub()] }, expected)).toHaveLength(1);
    expect(activeSubscriptionProblems({ subscriptions: [sub({ lifecycleStatus: 'paused' })] }, expected)).toHaveLength(1);
    expect(activeSubscriptionProblems({ subscriptions: [sub({ backendBaseUrl: 'http://127.0.0.1:3100/' })] }, expected)).toEqual(['subscription backend is not the run Tower']);
    expect(activeSubscriptionProblems({ subscriptions: [sub({ managedByNpub: '' })] }, expected)).toEqual(['subscription has no managing owner']);
    expect(activeSubscriptionProblems(null, expected)).toHaveLength(1);
  });
  test('harness owner POSTs are allowlisted (control plane + nstack-connect only)', () => {
    expect(OWNER_POST_PATHS.some((re) => re.test('/api/agent-chat/nstack-connect'))).toBe(true);
    for (const path of ['/api/workspace-encryption/control/accept-invite', '/api/workspace-encryption/control/lock', '/api/workspace-encryption/control/restore']) expect(OWNER_POST_PATHS.some((re) => re.test(path))).toBe(true);
    for (const path of ['/api/workspace-encryption/control/install-grant', '/api/agent-chat/agent-connect/import', '/api/agent-chat/nstack-connect/discover', '/api/admin/x']) expect(OWNER_POST_PATHS.some((re) => re.test(path))).toBe(false);
  });
  test('server key-marker scan finds plaintext key bags and recovery payloads (raw and base64)', () => {
    expect(keyMarkerHits('s', '{"nstack-key-bag":1}').map((h) => h.marker)).toEqual(['nstack-key-bag']);
    expect(keyMarkerHits('s', `..${Buffer.from('key_b64url').toString('base64').replace(/=+$/, '')}..`).map((h) => h.marker)).toEqual(['key_b64url']);
    expect(keyMarkerHits('s', new Uint8Array(Buffer.from('nstack-recovery-v1')))).toHaveLength(1);
    expect(keyMarkerHits('s', 'ordinary ciphertext AAAABBBB')).toEqual([]);
  });
  test('browser key-material scan flags plaintext key-bag markers', () => {
    const identity = newIdentity();
    expect(keyMaterialFindings('{"type":"nstack-key-bag","key_b64url":"x"}', [identity])).toEqual(['plaintext key-bag marker nstack-key-bag', 'plaintext key-bag marker key_b64url']);
    expect(keyMaterialFindings('{"protected":"AAAA"}', [identity])).toEqual([]);
  });
});

describe('run-risk hardening (r2, m1) and B1 network', () => {
  test('r2: only a connection held at or after the gate hold time and not yet released counts', () => {
    const events = (e: Partial<{ status: string; held_at: string | null; released_at: string | null }>) => [{ status: 'held', held_at: '2026-01-01T00:00:05.000Z', released_at: null, ...e }];
    expect(heldSince(events({}), '2026-01-01T00:00:04.000Z')).toBe(true);
    expect(heldSince(events({ held_at: '2026-01-01T00:00:03.000Z' }), '2026-01-01T00:00:04.000Z')).toBe(false);
    expect(heldSince(events({ released_at: '2026-01-01T00:00:06.000Z' }), '2026-01-01T00:00:04.000Z')).toBe(false);
    expect(heldSince(events({ status: 'forwarded' }), '2026-01-01T00:00:04.000Z')).toBe(false);
    expect(heldSince(events({}), null)).toBe(false);
    const log = ['{"type":"gate","held":true,"at":"2026-01-01T00:00:04.000Z"}', '{"type":"conn","seq":7,"received_at":"2026-01-01T00:00:01.000Z","status":"forwarded"}', '{"type":"conn","seq":7,"held_at":"2026-01-01T00:00:05.000Z","released_at":null,"status":"held"}'].join('\n');
    const parsed = parseHoldLog(log);
    expect(parsed.heldAt).toBe('2026-01-01T00:00:04.000Z');
    expect(heldSince(parsed.events, parsed.heldAt)).toBe(true); // keep-alive connection held after the hold
  });
  test('m1: a non-canonical base64url secret (same 32 bytes) is refused', () => {
    const vectors = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/e1-invite-token-v1.json'), 'utf8')) as { json: string };
    const fields = JSON.parse(vectors.json) as string[];
    const secret = fields[8]!;
    const last = secret.at(-1)!;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const twin = alphabet[alphabet.indexOf(last) ^ 1]!; // flips only padding bits of the final sextet
    const variant = `${secret.slice(0, -1)}${twin}`;
    expect(Buffer.from(variant, 'base64url').equals(Buffer.from(secret, 'base64url'))).toBe(true);
    const token = Buffer.from(JSON.stringify([...fields.slice(0, 8), variant])).toString('base64url');
    expect(() => parseInviteToken(token)).toThrow('invalid_invite_token');
  });
  test('B1: the model-only network is an owned run name', () => {
    expect(ownedDockerNames('rn9')).toContain(runNames('rn9').modelNetwork);
  });
});

describe('root freeze9 findings: any claim refuses; key markers at every base64 alignment', () => {
  test('a refused instruction with any claim state fails (claimed, failed, completed); other instructions do not', () => {
    for (const state of ['claimed', 'failed', 'completed']) expect(anyClaimProblem([{ instruction_uuid: 'i-1', state }], 'i-1')).toContain(state);
    expect(anyClaimProblem([{ instruction_uuid: 'i-2', state: 'completed' }], 'i-1')).toBeNull();
    expect(anyClaimProblem([], 'i-1')).toBeNull();
  });
  test('key markers are found inside base64 JSON at byte offsets 0, 1 and 2 (and base64url)', () => {
    const bag = JSON.stringify(['nstack-key-bag', { key_b64url: 'x' }]);
    for (const prefix of ['', 'a', 'ab']) {
      expect(keyMarkerHits('s', Buffer.from(prefix + bag).toString('base64')).map((h) => h.marker).sort()).toEqual(['key_b64url', 'nstack-key-bag']);
      expect(keyMarkerHits('s', Buffer.from(prefix + bag).toString('base64url')).map((h) => h.marker).sort()).toEqual(['key_b64url', 'nstack-key-bag']);
    }
    expect(keyMarkerHits('s', Buffer.from('["ordinary","payload"]').toString('base64'))).toEqual([]);
  });
});

describe('run web env file (init writes, preflight compares byte-for-byte)', () => {
  test('synthetic app npub plus only recorded public VITE_* defines; anything else is refused', () => {
    const pub = { appNpub: 'npub1app' } as never;
    expect(webEnvText({ public: pub })).toBe('FLIGHT_DECK_PG_APP_NPUB=npub1app\n');
    expect(webEnvText({ public: pub, webDefines: { VITE_E1_PILOT: '1' } })).toBe('VITE_E1_PILOT=1\nFLIGHT_DECK_PG_APP_NPUB=npub1app\n');
    expect(() => webEnvText({ public: pub, webDefines: { SECRET_KEY: 'x' } })).toThrow();
    expect(() => webEnvText({ public: pub, webDefines: { VITE_X: 'a b' } })).toThrow();
  });
});

describe('verified-record visibility (DOM-only, setContent; no network, no app)', () => {
  const A = 'npub1aaaa';
  const X = 'npub1forged';
  const CANARY = 'enciso message canary-123';
  const hiddenA = `<article data-e1-state="verified" data-author-npub="${A}" style="display:none">${CANARY}</article>`;
  const cases: [string, string, boolean][] = [
    ['hidden verified A first + visible verified A second', `${hiddenA}<div data-e1-state="verified" data-author-npub="${A}">${CANARY}</div>`, true],
    ['hidden verified A first + visible pending row', `${hiddenA}<div data-e1-state="unverifiable">Decrypting…</div>`, false],
    ['hidden verified A first + visible verified forged author', `${hiddenA}<div data-e1-state="verified" data-author-npub="${X}">${CANARY}</div>`, false],
    ['visible unverifiable row containing the canary', `<div data-e1-state="unverifiable" data-author-npub="${A}">${CANARY}</div>`, false],
    ['single visible verified A', `<div data-e1-state="verified" data-author-npub="${A}">${CANARY}</div>`, true],
  ];
  test('expectRendered matches only a VISIBLE verified record by the author; verifiedRecord keeps all matches; clicks hit the visible match', async () => {
    const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      const profile = { page } as never;
      for (const [name, html, passes] of cases) {
        await page.setContent(`<body>${html}</body>`);
        const result = await expectRendered(profile, CANARY, A, 1_000).then(() => true, () => false);
        expect([name, result]).toEqual([name, passes]);
      }
      // global all-matches semantics unchanged: the hidden duplicate still counts
      await page.setContent(`<body>${cases[0]![1]}</body>`);
      expect(await verifiedRecord(profile, CANARY, A).count()).toBe(2);
      expect(await visibleVerifiedRecord(profile, CANARY, A).count()).toBe(1);
      // visible click control: the click lands on the visible match, not the hidden first one
      await page.setContent(`<body><article data-e1-state="verified" data-author-npub="${A}" style="display:none" onclick="window.hit='hidden'">${CANARY}</article><div data-e1-state="verified" data-author-npub="${A}" onclick="window.hit='visible'">${CANARY}</div></body>`);
      await visibleVerifiedRecord(profile, CANARY, A).first().click({ timeout: 1_000 });
      expect(await page.evaluate(() => (window as any).hit)).toBe('visible');
    } finally {
      await browser.close();
    }
  }, 30_000);
});

describe('record-bound message and document checks (DOM-only, setContent; no network, no app)', () => {
  const A = 'npub1aaaa';
  const B = 'npub1bbbb';
  const MSG = '11111111-1111-4111-8111-111111111111';
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const DOC = '33333333-3333-4333-8333-333333333333';
  const TEXT = 'enciso message canary-xyz';
  const TITLE = 'enciso doctitle abc123';
  const row = (id: string, state: string, author: string, text: string, style = '') => `<div data-record-id="${id}" data-e1-state="${state}" data-author-npub="${author}" style="${style}">${text}</div>`;
  const doc = (header: string, title: string) => `<div class="doc-editor-header" ${header}><button>Back</button></div><div class="doc-title-block"><h1 class="doc-title-display">${title}</h1></div>`;
  test('expectRecordRendered accepts only the exact record id, verified, by the author, visible, with the text', async () => {
    const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      const profile = { page } as never;
      const cases: [string, string, boolean][] = [
        ['exact id verified A visible', row(MSG, 'verified', A, TEXT), true],
        ['latest OTHER record with the same text (never accepted)', row(OTHER, 'verified', A, TEXT), false],
        ['exact id but pending/unverifiable', row(MSG, 'unverifiable', A, TEXT), false],
        ['exact id verified but forged author', row(MSG, 'verified', B, TEXT), false],
        ['exact id verified A but hidden', row(MSG, 'verified', A, TEXT, 'display:none'), false],
        ['exact id verified A but different text', row(MSG, 'verified', A, 'other text'), false],
        ['hidden exact + visible other record', `${row(MSG, 'verified', A, TEXT, 'display:none')}${row(OTHER, 'verified', A, TEXT)}`, false],
      ];
      for (const [name, html, passes] of cases) {
        await page.setContent(`<body>${html}</body>`);
        expect([name, await expectRecordRendered(profile, MSG, TEXT, A, 600).then(() => true, () => false)]).toEqual([name, passes]);
      }
    } finally { await browser.close(); }
  }, 30_000);
  test('expectDocRendered: visible verified header by the author with the expected id, plus the exact separate title; returns the id', async () => {
    const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      const profile = { page } as never;
      const hdr = (state: string, author: string, id = DOC, style = '') => `data-record-id="${id}" data-e1-state="${state}" data-author-npub="${author}" style="${style}"`;
      const cases: [string, string, string | undefined, boolean][] = [
        ['verified A header, expected id, exact title', doc(hdr('verified', A), TITLE), DOC, true],
        ['verified A header, no expected id, exact title', doc(hdr('verified', A), TITLE), undefined, true],
        ['verified A header but DIFFERENT document id', doc(hdr('verified', A, OTHER), TITLE), DOC, false],
        ['unverifiable header', doc(hdr('unverifiable', A), TITLE), DOC, false],
        ['forged author header', doc(hdr('verified', B), TITLE), DOC, false],
        ['prefix-only title', doc(hdr('verified', A), `${TITLE} extra`), DOC, false],
        ['hidden header', doc(hdr('verified', A, DOC, 'display:none'), TITLE), DOC, false],
      ];
      for (const [name, html, expected, passes] of cases) {
        await page.setContent(`<body>${html}</body>`);
        expect([name, await expectDocRendered(profile, TITLE, A, 600, expected).then(() => true, () => false)]).toEqual([name, passes]);
      }
      await page.setContent(`<body>${doc(hdr('verified', A), TITLE)}</body>`);
      expect(await expectDocRendered(profile, TITLE, A, 600)).toBe(DOC);
    } finally { await browser.close(); }
  }, 30_000);
  test('contract: Inbox chat card (original message), recent-channel row (latest only) and document selectors are needed by the steps that use them', () => {
    for (const id of ['M1.4', 'M1.7', 'M1.9']) expect(STEPS.find((s) => s.id === id)!.needs).toContain('inboxChatCard');
    expect(STEPS.find((s) => s.id === 'M1.8')!.needs).toContain('recentChannelRow');
    for (const id of ['M1.2', 'M1.4', 'M1.5', 'M1.9']) for (const key of ['docHeader', 'docTitleDisplay', 'docListItem'] as const) expect(STEPS.find((s) => s.id === id)!.needs).toContain(key);
    const html = '<button type="button" class="deck-recent-channel-row"></button><div class="doc-editor-header"></div><h1 class="doc-title-display"></h1><li class="doc-item"></li>';
    for (const key of ['recentChannelRow', 'docHeader', 'docTitleDisplay', 'docListItem'] as const) expect(checkSelectors(html).present).toContain(key);
  });
});

describe('M1 halts at the first failure; cleanup still runs', () => {
  const run = async (halt: boolean) => {
    const session = new Session(generateCanaries(), []);
    session.haltOnFailure = halt;
    const called: string[] = [];
    for (const id of ['M1.1', 'M1.2', 'M1.3', 'M1.4']) await session.step(id, async () => { called.push(id); });
    await session.step('M1.5', async () => { called.push('M1.5'); throw new Error('first failure'); });
    // M1.6 and M1.9 depend only on M1.2 (passed), so prerequisites alone would NOT block them.
    await session.step('M1.6', async () => { called.push('M1.6'); });
    await session.step('M1.9', async () => { called.push('M1.9'); });
    await session.step('M1.11', async () => { called.push('M1.11'); }, { always: true });
    return { called, session };
  };
  test('with haltOnFailure: after M1.5 fails, independent M1.6/M1.9 bodies are NOT called (blocked); M1.11 always runs', async () => {
    const { called, session } = await run(true);
    expect(called).toEqual(['M1.1', 'M1.2', 'M1.3', 'M1.4', 'M1.5', 'M1.11']);
    expect(session.results.get('M1.5')).toBe('fail');
    expect(session.results.get('M1.6')).toBe('blocked');
    expect(session.results.get('M1.9')).toBe('blocked');
    expect(session.results.get('M1.11')).toBe('pass');
  });
  test('negative baseline without the halt: the same independent M1.6/M1.9 bodies ARE called', async () => {
    const { called } = await run(false);
    expect(called).toEqual(['M1.1', 'M1.2', 'M1.3', 'M1.4', 'M1.5', 'M1.6', 'M1.9', 'M1.11']);
  });
  test('default sessions (M2/failures) are unchanged: no halting', async () => {
    const session = new Session(generateCanaries(), []);
    const called: string[] = [];
    await session.step('M1.1', async () => { called.push('a'); throw new Error('x'); });
    await session.step('M1.11', async () => { called.push('b'); });
    expect(called).toEqual(['a', 'b']);
  });
});

describe('original message: one Inbox path within one budget; the generic same-origin link resolver is kept', () => {
  test('resolveThreadLink accepts same-origin paths and refuses any other origin', () => {
    expect(resolveThreadLink('/ws/x?thread=1#m', 'http://127.0.0.1:47921')).toBe('http://127.0.0.1:47921/ws/x?thread=1#m');
    expect(() => resolveThreadLink('https://evil.example/ws/x', 'http://127.0.0.1:47921')).toThrow('not this profile');
    expect(() => resolveThreadLink('//evil.example/ws/x', 'http://127.0.0.1:47921')).toThrow('not this profile');
    expect(() => resolveThreadLink('http://127.0.0.1:47920/ws/x', 'http://127.0.0.1:47921')).toThrow('not this profile');
  });
  test('expectOriginalMessage fails within ONE budget when no Inbox chat card shows the text; no reload, no URL (DOM-only)', async () => {
    const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<body><p>no deck, no inbox card</p></body>');
      const profile = { page, origin: 'http://127.0.0.1:47921' } as never;
      const id = '11111111-1111-4111-8111-111111111111';
      const t0 = Date.now();
      const err = await expectOriginalMessage(profile, id, 'text', 'npub1aaaa', 3_000).then(() => 'pass', (e: Error) => e.message);
      expect(err).toContain(`original message ${id}`);
      expect(Date.now() - t0).toBeLessThan(6_000);
      expect(page.url()).toBe('about:blank');
    } finally { await browser.close(); }
  }, 30_000);
});

describe('login: settled sign-in against boot-time session restore, exact expected identity', () => {
  const skA = generateSecretKey(); const hexA = getPublicKey(skA); const npubA = nip19.npubEncode(hexA);
  const hexB = getPublicKey(generateSecretKey());
  // Fixture app: the sign-in button (normal markup) renders at boot; `restore` hides it after `restoreMs` (the app's
  // stored-session restore), optionally while animating (unstable). A click signs in as `clickAs` and hides the button.
  const fixture = (o: { stored?: [string, string]; restoreMs?: number; animate?: boolean; clickAs?: string; disabled?: boolean }) => `<!doctype html><body>
    <style>@keyframes j { from { transform: translateX(0) } to { transform: translateX(40px) } } .moving { animation: j 0.2s infinite alternate }</style>
    <section class="auth-panel"><button type="button" class="auth-option auth-extension ${o.animate ? 'moving' : ''}" ${o.disabled ? 'disabled' : ''}>Browser Extension</button></section>
    <script>
      window.clicks = 0;
      const b = document.querySelector('button.auth-extension');
      b.addEventListener('click', () => { window.clicks++; ${o.clickAs ? `localStorage.setItem('nostr_auto_login_method','extension'); localStorage.setItem('nostr_auto_login_pubkey','${o.clickAs}');` : ''} b.closest('section').style.display = 'none'; });
      ${o.stored ? `localStorage.setItem('nostr_auto_login_method','${o.stored[0]}'); localStorage.setItem('nostr_auto_login_pubkey','${o.stored[1]}');` : `localStorage.clear();`}
      ${o.restoreMs !== undefined ? `setTimeout(() => { b.closest('section').style.display = 'none'; }, ${o.restoreMs});` : ''}
    </script></body>`;
  const withPage = async (html: string, body: (profile: never, page: import('playwright').Page) => Promise<void>) => {
    const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      await page.route('http://login.fixture.invalid/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }));
      await page.goto('http://login.fixture.invalid/');
      await body({ page, npub: npubA } as never, page);
    } finally { await browser.close(); }
  };
  // The pre-fix helper, verbatim, for the RED reproduction of M1-15's M1.3 failure.
  const preFixLogin = async (page: import('playwright').Page) => { const button = page.locator(UI.loginExtension.selector); if (await button.isVisible()) await button.click({ timeout: 3_000 }); };

  test('RED: pre-fix login clicks a boot-time button that is unstable then hidden by session restore and times out', async () => {
    await withPage(fixture({ stored: ['extension', hexA], restoreMs: 600, animate: true }), async (_p, page) => {
      const err = await preFixLogin(page).then(() => null, (e: Error) => e.message);
      expect(err).toContain('Timeout');
    });
  }, 30_000);
  test('restored session (unstable then hidden), stored identity is the expected one: passes without clicking', async () => {
    await withPage(fixture({ stored: ['extension', hexA], restoreMs: 600, animate: true }), async (profile, page) => {
      await login(profile, 10_000);
      expect(await page.evaluate(() => (window as never as { clicks: number }).clicks)).toBe(0);
    });
  }, 30_000);
  test('signed out and settled: one normal click, then the app-stored identity must be the expected one', async () => {
    await withPage(fixture({ clickAs: hexA }), async (profile, page) => {
      const t0 = Date.now();
      await login(profile, 10_000);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(LOGIN_SETTLE_MS);
      expect(await page.evaluate(() => (window as never as { clicks: number }).clicks)).toBe(1);
    });
  }, 30_000);
  test('restored session of ANOTHER identity fails (never accepted, never clicked into)', async () => {
    await withPage(fixture({ stored: ['extension', hexB], restoreMs: 300 }), async (profile, page) => {
      const err = await login(profile, 5_000).then(() => null, (e: Error) => e.message);
      expect(err).toContain('signed in as extension:');
      expect(await page.evaluate(() => (window as never as { clicks: number }).clicks)).toBe(0);
    });
  }, 30_000);
  test('click signs in as another identity: fails', async () => {
    await withPage(fixture({ clickAs: hexB }), async (profile) => {
      expect(await login(profile, 5_000).then(() => null, (e: Error) => e.message)).toContain('signed in as extension:');
    });
  }, 30_000);
  test('expected pubkey but a non-extension method (e.g. ephemeral) fails', async () => {
    await withPage(fixture({ stored: ['ephemeral', hexA], restoreMs: 200 }), async (profile) => {
      expect(await login(profile, 3_000).then(() => null, (e: Error) => e.message)).toContain('expected extension:');
    });
  }, 30_000);
  test('hidden button with nothing stored (no sign-in happened) fails', async () => {
    await withPage(fixture({ restoreMs: 0 }), async (profile) => {
      expect(await login(profile, 3_000).then(() => null, (e: Error) => e.message)).toContain('signed in as nobody');
    });
  }, 30_000);
  test('button that never settles (stays disabled/busy) fails within the bound, no click', async () => {
    await withPage(fixture({ disabled: true, clickAs: hexA }), async (profile, page) => {
      const t0 = Date.now();
      expect(await login(profile, 2_000).then(() => null, (e: Error) => e.message)).toContain('did not settle');
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(await page.evaluate(() => (window as never as { clicks: number }).clicks)).toBe(0);
    });
  }, 30_000);
  test('expectSignedInAs reads only the public sign-in record', async () => {
    await withPage(fixture({ stored: ['extension', hexA.toUpperCase()] }), async (profile) => {
      await expectSignedInAs(profile, npubA, 1_000);
    });
  }, 30_000);
});

describe('revealInviteLanding: normal onboarding escape and Connect close over the invite landing, each at most once', () => {
  // Fixture mirrors web markup: join banner with Accept invite under full-screen opaque overlays (onboarding, Connect).
  const fixture = (o: { onboardingAfterMs?: number; escapeWorks?: boolean; connectReopens?: boolean; connectOnly?: boolean }) => `<!doctype html><body>
    <style>.modal-overlay { position: fixed; inset: 0; background: #fff; z-index: 10; display: none }</style>
    <section class="e1-join-banner" data-testid="e1-join-banner"><button type="button" data-testid="e1-accept-invite">Accept invite</button></section>
    <div class="modal-overlay" id="ob"><section class="modal new-user-onboarding"><button class="new-user-alternate" type="button">Connect an existing workspace or another server</button></section></div>
    <div class="modal-overlay" id="cm"><div class="modal connect-modal"><button class="modal-close" type="button">&times;</button></div></div>
    <script>
      window.clicks = { escape: 0, close: 0, accept: 0 };
      const ob = document.getElementById('ob'), cm = document.getElementById('cm');
      document.querySelector('.new-user-alternate').onclick = () => { clicks.escape++; ${o.escapeWorks === false ? '' : "ob.style.display = 'none'; cm.style.display = 'block';"} };
      document.querySelector('.modal-close').onclick = () => { clicks.close++; cm.style.display = 'none'; ${o.connectReopens ? "setTimeout(() => { cm.style.display = 'block'; }, 100); setTimeout(() => { acc.disabled = false; }, 400);" : ''} };
      const acc = document.querySelector('[data-testid=e1-accept-invite]');
      acc.onclick = () => { clicks.accept++; };
      ${o.connectReopens ? 'acc.disabled = true;' : ''}
      ${o.connectOnly ? "cm.style.display = 'block';" : ''}
      ${o.onboardingAfterMs !== undefined ? `setTimeout(() => { ob.style.display = 'block'; }, ${o.onboardingAfterMs});` : ''}
    </script></body>`;
  const run = async (html: string, body: (profile: never, page: import('playwright').Page) => Promise<void>) => {
    const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
    try { const page = await browser.newPage(); await page.setContent(html); await body({ page } as never, page); } finally { await browser.close(); }
  };
  const clicks = (page: import('playwright').Page) => page.evaluate(() => (window as never as { clicks: Record<string, number> }).clicks);

  test('RED: covered landing passes the old visible(joinBanner) check but Accept invite cannot be clicked', async () => {
    await run(fixture({ onboardingAfterMs: 0 }), async (_p, page) => {
      await page.waitForTimeout(100);
      expect(await page.locator(UI.joinBanner.selector).first().isVisible()).toBe(true);
      const err = await page.locator(UI.acceptInvite.selector).first().click({ timeout: 1_500 }).then(() => null, (e: Error) => e.message);
      expect(err).toContain('intercepts pointer events');
      expect((await clicks(page)).accept).toBe(0);
    });
  }, 30_000);
  test('onboarding appearing late is escaped once, Connect closed once, Accept invite actionable but NOT clicked', async () => {
    await run(fixture({ onboardingAfterMs: 300 }), async (profile, page) => {
      await page.waitForTimeout(350);
      expect(await revealInviteLanding(profile, 10_000)).toEqual({ onboarding: true, connect: true });
      expect(await clicks(page)).toEqual({ escape: 1, close: 1, accept: 0 });
    });
  }, 30_000);
  test('uncovered landing: no overlay clicks', async () => {
    await run(fixture({}), async (profile, page) => {
      expect(await revealInviteLanding(profile, 5_000)).toEqual({ onboarding: false, connect: false });
      expect(await clicks(page)).toEqual({ escape: 0, close: 0, accept: 0 });
    });
  }, 30_000);
  test('Connect alone (no onboarding) is closed once', async () => {
    await run(fixture({ connectOnly: true }), async (profile, page) => {
      expect(await revealInviteLanding(profile, 5_000)).toEqual({ onboarding: false, connect: true });
      expect(await clicks(page)).toEqual({ escape: 0, close: 1, accept: 0 });
    });
  }, 30_000);
  test('onboarding escape that does not dismiss fails within the bound (no second escape)', async () => {
    await run(fixture({ onboardingAfterMs: 0, escapeWorks: false }), async (profile, page) => {
      await page.waitForTimeout(100);
      const t0 = Date.now();
      expect(await revealInviteLanding(profile, 2_000).then(() => null, (e: Error) => e.message)).toBeTruthy();
      expect(Date.now() - t0).toBeLessThan(6_000);
      expect((await clicks(page)).escape).toBe(1);
    });
  }, 30_000);
  test('Connect reopening after its single close fails (no loop)', async () => {
    await run(fixture({ connectOnly: true, connectReopens: true }), async (profile, page) => {
      expect(await revealInviteLanding(profile, 5_000).then(() => null, (e: Error) => e.message)).toContain('Connect modal reopened');
      expect((await clicks(page)).close).toBe(1);
    });
  }, 30_000);
  test('contract: M1.3 and M1.6 declare the landing selectors', () => {
    for (const id of ['M1.3', 'M1.6']) for (const key of ['loginExtension', 'newUserOnboarding', 'connectExisting', 'connectClose', 'joinBanner', 'acceptInvite'] as const) expect(STEPS.find((s) => s.id === id)!.needs).toContain(key);
  });
});
