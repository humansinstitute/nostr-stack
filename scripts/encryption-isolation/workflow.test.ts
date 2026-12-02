// Unit tests for the real-browser workflow runner's safety rules. These exercise the decisions that
// keep a run honest: privacy scanning, gate refusal, run guard, step blocking and the injected signer.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey, getPublicKey, nip44, verifyEvent } from 'nostr-tools';
import { gzipSync } from 'node:zlib';
import { newIdentity, parseWebDefines } from './lib';
import { CanaryScanner, answerCarriesFact, assertQuestionExcludesFact, canaryRef, encodedForms, generateCanaries } from './workflow/canaries';
import { SENSITIVE_SELECTORS, STEPS, UI, blockedSteps, checkSelectors, forcedRollProblems, postRevocationDenials, postRevocationLeaks, prerequisiteBlock, protectedIds, streamsUsed, unclassifiedAfterRevocation } from './workflow/contract';
import { incompleteRequired, isTransientHit } from './workflow/server-scan';
import { EMPTY_SHA256, compareFingerprint, fingerprintDrift, guardRun, loadedSourceProblem, judgeEgressProbe, latestEgressProbeProblem, milestoneGateProblems, observeFingerprint, parseGateManifest, type ComponentGate, type Fingerprint } from './workflow/gates';
import { keyMaterialFindings } from './workflow/browser';
import { assertNpub, bootstrapIdentities, bootstrapSql, durableIdentityQuery, parseBootstrapOutput, parseDurableRows } from './workflow/identities';
import { e1ExecutorEnv } from './lib';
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

  test('a step is blocked unless every prerequisite passed', () => {
    const m14 = STEPS.find((s) => s.id === 'M1.4')!;
    expect(prerequisiteBlock(m14, new Map([['M1.3', 'pass']]))).toBeNull();
    expect(prerequisiteBlock(m14, new Map([['M1.3', 'blocked']]))).toContain('M1.3=blocked');
    expect(prerequisiteBlock(m14, new Map())).toContain('not run');
  });

  test('revocation judge (M2): every protected id counts, public paths do not, denials are required', () => {
    const ws = '2e5caefd-dd65-45d2-b747-ee874e8e5fc9';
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
  test('only the mode flag, and only for egress-v1 model runs', () => {
    expect(e1ExecutorEnv({ topology: 'egress-v1', model: { id: 'm' } })).toEqual([]);
    expect(e1ExecutorEnv({ topology: 'egress-v1', model: { id: 'm' }, e1Executor: true })).toEqual(['-e', 'WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1']);
    expect(() => e1ExecutorEnv({ topology: 'egress-v1', e1Executor: true })).toThrow();
    expect(() => e1ExecutorEnv({ model: { id: 'm' }, e1Executor: true })).toThrow();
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
