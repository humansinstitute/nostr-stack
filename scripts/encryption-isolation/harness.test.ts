import { describe, expect, test } from 'bun:test';
import {
  LIVE_PORTS, PORT_RANGE, PORT_ROLES, RUN_LABEL, allocatePorts, assertNoForbiddenEnv, buildRunConfig, checkOwnedContainers,
  diffLiveSnapshots, emptyResources, envFileText, generateSecrets, isLiveName, isOwnedContainer, isOwnedName, isOwnedProcess,
  ownedDockerNames, ownerMarker, parseDockerPs, parseLabels, parseLsofPorts, runNames, towerEnv, validateRunId, type LiveSnapshot,
  egressPlan, formatForwardRule, parseForwardRule, providerEgressRule, LOCAL_MODEL, modelRunArgs, assessModelSmoke, classifyRequiredAdversarial,
} from './lib';
import { writeVerifiedStream } from './model-fetch';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const sources = { tower: '/t', towerRevision: 'a', autopilot: '/a', autopilotRevision: 'b', web: '/w', webRevision: 'c' };
const paths = { home: '/tmp/home', path: '/usr/bin' };

describe('run naming', () => {
  test('rejects ids that could escape the prefix', () => {
    for (const bad of ['', 'ab', 'Upper', '-lead', 'a/b', 'x'.repeat(25), 'wingman tower']) expect(() => validateRunId(bad)).toThrow();
    expect(validateRunId('rn1-dec02')).toBe('rn1-dec02');
  });
  test('owned Docker names are an exact generated set that never matches live patterns', () => {
    const names = ownedDockerNames('rn1');
    expect(names).toEqual(['enc-iso-rn1-net', 'enc-iso-rn1-int', 'enc-iso-rn1-egress', 'enc-iso-rn1-model-int', 'enc-iso-rn1-pg', 'enc-iso-rn1-s3',
      'enc-iso-rn1-relay', 'enc-iso-rn1-egress-broker', 'enc-iso-rn1-ap', 'enc-iso-rn1-ap-fwd', 'enc-iso-rn1-netadmin-probe', 'enc-iso-rn1-model', 'enc-iso-rn1-model-probe', 'enc-iso-rn1-model-hold', 'enc-iso-rn1-uid-probe', 'enc-iso-rn1-ap-data',
      'enc-iso-rn1-ap-autopilot-1', 'enc-iso-rn1-ap_runtime-data']);
    for (const value of names) { expect(isOwnedName('rn1', value)).toBe(true); expect(isLiveName(value)).toBe(false); }
    expect(runNames('rn1').autopilotImage).toBe('autopilot-two-user-runtime:enc-iso-rn1');
  });
  test('a similarly prefixed sibling run is never owned (abc vs abc-def)', () => {
    for (const name of ownedDockerNames('abc-def')) expect(isOwnedName('abc', name)).toBe(false);
    for (const name of ownedDockerNames('abc')) expect(isOwnedName('abc-def', name)).toBe(false);
    expect(isOwnedName('abc', 'enc-iso-abc')).toBe(false);
    expect(isOwnedName('abc', 'enc-iso-abc-extra')).toBe(false);
  });
  test('live and other-run names are not owned', () => {
    for (const name of ['wingman-tower-b3', 'wingman-tower-postgres', 'enc-iso-rn10-pg', 'enc-iso-rn', 'immich_server']) expect(isOwnedName('rn1', name)).toBe(false);
    expect(isLiveName('wingman-tower-b3')).toBe(true);
    expect(isLiveName('nstack-setup')).toBe(true);
  });
});

describe('port allocation', () => {
  test('stays in range, avoids live and busy ports, is unique', () => {
    const busy = new Set([PORT_RANGE.min, PORT_RANGE.min + 1, 47500]);
    const ports = allocatePorts('rn1', (port) => busy.has(port));
    const values = Object.values(ports);
    expect(Object.keys(ports).sort()).toEqual([...PORT_ROLES].sort());
    expect(new Set(values).size).toBe(values.length);
    for (const port of values) {
      expect(port).toBeGreaterThanOrEqual(PORT_RANGE.min);
      expect(port).toBeLessThanOrEqual(PORT_RANGE.max);
      expect(LIVE_PORTS).not.toContain(port);
      expect(busy.has(port)).toBe(false);
    }
  });
  test('fails closed when the range is exhausted', () => {
    expect(() => allocatePorts('rn1', () => true)).toThrow(/no free port/);
  });
});

describe('generated environment', () => {
  const secrets = generateSecrets();
  const config = buildRunConfig({ runId: 'rn1', ports: allocatePorts('rn1', () => false), secrets, createdAt: 'now', sources });
  const env = towerEnv(config, secrets, paths);

  test('tower env is an explicit loopback-only allowlist with fresh identities', () => {
    expect(() => assertNoForbiddenEnv(env)).not.toThrow();
    expect(env.SUPERBASED_SERVICE_NSEC.startsWith('nsec1')).toBe(true);
    expect(env.DB_HOST).toBe('127.0.0.1');
    expect(env.NOTIF_ALERTS).toBe('off');
    expect(env.NSTACK_RELAY_ENABLED).toBe('false');
    for (const value of Object.values(env)) expect(value).not.toMatch(/:(3100|9010|7777|3002|3256)(\/|$)/);
    expect(Object.keys(env).filter((key) => !/^[A-Z][A-Z0-9_]*$/.test(key))).toEqual([]);
  });
  test('identities are distinct per role and per run', () => {
    const ids = Object.values(secrets.identities).map((identity) => identity.npub);
    expect(new Set(ids).size).toBe(ids.length);
    expect(generateSecrets().identities.towerService.npub).not.toBe(secrets.identities.towerService.npub);
  });
  test('forbidden production keys are rejected', () => {
    for (const key of ['APNS_KEY_ID', 'GIT_OIDC_CLIENT_SECRET', 'NSTACK_APP_DATA_RUNTIME_URL', 'COWORKER_APP_NSEC', 'OPENROUTER_TEAM_RUNTIME_KEY', 'NSTACK_SETUP_DIRECTORY']) {
      expect(() => assertNoForbiddenEnv({ ...env, [key]: 'x' })).toThrow(key);
    }
  });
  test('env files refuse multi-line values', () => {
    expect(envFileText({ A: '1' })).toBe('A=1\n');
    expect(() => envFileText({ A: 'x\ny' })).toThrow();
  });
});

describe('teardown ownership', () => {
  const state = { ...emptyResources(), containers: { 'enc-iso-abc-pg': 'a'.repeat(64), 'enc-iso-abc-ap-autopilot-1': 'b'.repeat(64) } };
  const row = (name: string, id: string, labels: string) => ({ name, id, labels });

  test('requires exact name, recorded id and exact run label', () => {
    expect(isOwnedContainer('abc', state, row('enc-iso-abc-pg', 'a'.repeat(64), `${RUN_LABEL}=abc`))).toBe(true);
    expect(isOwnedContainer('abc', state, row('enc-iso-abc-pg', 'c'.repeat(64), `${RUN_LABEL}=abc`))).toBe(false);
    expect(isOwnedContainer('abc', state, row('enc-iso-abc-pg', 'a'.repeat(64), `${RUN_LABEL}=abc-def`))).toBe(false);
    expect(isOwnedContainer('abc', state, row('enc-iso-abc-pg', 'a'.repeat(64), ''))).toBe(false);
    expect(isOwnedContainer('abc', state, row('enc-iso-abc-s3', 'a'.repeat(64), `${RUN_LABEL}=abc`))).toBe(false);
  });
  test('sibling run containers with their own records stay untouched', () => {
    const sibling = { ...emptyResources(), containers: { 'enc-iso-abc-def-pg': 'd'.repeat(64) } };
    expect(isOwnedContainer('abc', state, row('enc-iso-abc-def-pg', 'd'.repeat(64), `${RUN_LABEL}=abc-def`))).toBe(false);
    expect(isOwnedContainer('abc-def', sibling, row('enc-iso-abc-pg', 'a'.repeat(64), `${RUN_LABEL}=abc`))).toBe(false);
  });
  test('autopilot container is owned only through its exact compose project', () => {
    const name = 'enc-iso-abc-ap-autopilot-1';
    expect(isOwnedContainer('abc', state, row(name, 'b'.repeat(64), 'com.docker.compose.project=enc-iso-abc-ap'))).toBe(true);
    expect(isOwnedContainer('abc', state, row(name, 'b'.repeat(64), 'com.docker.compose.project=enc-iso-abc-def-ap'))).toBe(false);
  });
  test('recycled PIDs and sibling-run processes are never owned', () => {
    const marker = ownerMarker('/x/tmp/encryption-isolation/abc');
    const record = { pid: 4242, startedAt: 'Wed Dec  2 19:30:00 2026', marker };
    expect(isOwnedProcess(record, { startedAt: record.startedAt, command: `bun /h/run-env.ts /e /h/tower-launcher.ts ${marker}` })).toBe(true);
    // Same PID reused by an unrelated process later.
    expect(isOwnedProcess(record, { startedAt: 'Wed Dec  2 21:00:00 2026', command: `bun /h/run-env.ts /e /h/tower-launcher.ts ${marker}` })).toBe(false);
    expect(isOwnedProcess(record, { startedAt: record.startedAt, command: 'bun /h/run-env.ts /e /h/tower-launcher.ts' })).toBe(false);
    // Sibling run directory shares the prefix but not the exact token.
    expect(isOwnedProcess(record, { startedAt: record.startedAt, command: `bun x ${ownerMarker('/x/tmp/encryption-isolation/abc-def')}` })).toBe(false);
    expect(isOwnedProcess(record, null)).toBe(false);
    expect(() => ownerMarker('relative/dir')).toThrow();
  });
  test('parses docker label lists', () => {
    expect(parseLabels(`a=1,${RUN_LABEL}=abc,b=x=y`)).toEqual({ a: '1', [RUN_LABEL]: 'abc', b: 'x=y' });
  });
});

describe('live snapshot guard', () => {
  const ps = (rows: string[][]) => parseDockerPs(rows.map((row) => row.join('\t')).join('\n'));
  const snap = (rows: string[][]): LiveSnapshot => ({ takenAt: 't', containers: ps(rows), listeners: [] });

  test('ignores owned containers, detects removed or replaced live ones', () => {
    const before = snap([['wingman-tower-b3', 'id1', 'img1'], ['enc-iso-rn1-pg', 'x', 'pg'], ['enc-iso-rn1-extra', 'y', 'z']]);
    expect(diffLiveSnapshots('rn1', before, snap([['wingman-tower-b3', 'id1', 'img1'], ['enc-iso-rn1-extra', 'y', 'z']])).ok).toBe(true);
    // A prefixed but non-generated container is treated as foreign and must survive.
    expect(diffLiveSnapshots('rn1', before, snap([['wingman-tower-b3', 'id1', 'img1']])).missing).toEqual(['enc-iso-rn1-extra']);
    expect(diffLiveSnapshots('rn1', before, snap([])).missing).toEqual(['wingman-tower-b3', 'enc-iso-rn1-extra']);
    expect(diffLiveSnapshots('rn1', before, snap([['wingman-tower-b3', 'id2', 'img1']])).changed).toEqual(['wingman-tower-b3']);
  });
  test('flags labelled containers outside the run prefix', () => {
    const rows = ps([['wingman-tower-b3', 'i', 'm', '', `${RUN_LABEL}=rn1`], ['enc-iso-rn1-pg', 'i', 'm', '', `${RUN_LABEL}=rn1`]]);
    expect(checkOwnedContainers('rn1', rows)).toEqual(['labelled container without run prefix: wingman-tower-b3']);
  });
  test('parses lsof listeners', () => {
    expect(parseLsofPorts('bun 1 u 3u IPv4 0t0 TCP *:3256 (LISTEN)\nx 2 u 4u IPv4 0t0 TCP 127.0.0.1:47101 (LISTEN)')).toEqual([3256, 47101]);
  });
});

describe('enforced egress plan (egress-v1)', () => {
  const ports = allocatePorts('eg1', () => false);
  const config = { ports };

  test('broker forwards exactly the run tower/s3/relay ports to the host gateway, plus inbound Autopilot API', () => {
    const plan = egressPlan(config, '10.9.0.2');
    expect(plan.broker.map(formatForwardRule)).toEqual([
      `0.0.0.0:${ports.tower}=host.docker.internal:${ports.tower}`,
      `0.0.0.0:${ports.s3}=host.docker.internal:${ports.s3}`,
      `0.0.0.0:${ports.relay}=host.docker.internal:${ports.relay}`,
      `0.0.0.0:${ports.autopilot}=10.9.0.2:3600`,
    ]);
    // Postgres, web origins and every live port are never forwarded.
    const listened = plan.broker.map((rule) => rule.listen);
    for (const port of [ports.postgres, ports.webA, ports.webB, ...LIVE_PORTS]) expect(listened).not.toContain(port);
    expect(plan.sidecar('10.9.0.3').map(formatForwardRule)).toEqual([
      `127.0.0.1:${ports.tower}=10.9.0.3:${ports.tower}`,
      `127.0.0.1:${ports.s3}=10.9.0.3:${ports.s3}`,
      `127.0.0.1:${ports.relay}=10.9.0.3:${ports.relay}`,
      `127.0.0.1:${ports.autopilot}=127.0.0.1:3600`,
    ]);
  });
  test('refuses live, out-of-range or duplicate ports and non-literal addresses', () => {
    expect(() => egressPlan({ ports: { ...ports, tower: 3100 } }, '10.9.0.2')).toThrow(/not a run-owned port/);
    expect(() => egressPlan({ ports: { ...ports, s3: 8080 } }, '10.9.0.2')).toThrow(/not a run-owned port/);
    expect(() => egressPlan({ ports: { ...ports, relay: ports.tower } }, '10.9.0.2')).toThrow(/distinct/);
    expect(() => egressPlan(config, 'evil.example')).toThrow(/IPv4/);
    expect(() => egressPlan(config, '10.9.0.2').sidecar('host.docker.internal')).toThrow(/IPv4/);
  });
  test('provider egress is disabled and fails closed on any configuration', () => {
    expect(providerEgressRule(undefined)).toBeNull();
    expect(providerEgressRule(null)).toBeNull();
    for (const attempt of [{ host: 'api.anthropic.com', port: 443 }, 'https://openrouter.ai', { url: 'http://127.0.0.1:3100' }]) {
      expect(() => providerEgressRule(attempt)).toThrow(/disabled pending a dedicated test key/);
    }
  });
  test('forward rule grammar: fixed host:port only, no schemes, wildcards or proxy syntax', () => {
    expect(parseForwardRule('47101=host.docker.internal:47101')).toEqual({ bind: '127.0.0.1', listen: 47101, host: 'host.docker.internal', port: 47101 });
    expect(parseForwardRule('0.0.0.0:47101=10.0.0.2:3600')).toEqual({ bind: '0.0.0.0', listen: 47101, host: '10.0.0.2', port: 3600 });
    for (const bad of ['47101=http://x:1', '47101=*:443', '47101=x', 'CONNECT x:443', '47101=x:0', '47101=x:70000', '47101= x:1', ':47101=x:1', '47101=-x:1']) {
      expect(() => parseForwardRule(bad)).toThrow();
    }
  });
  test('the forwarder process rejects the same malformed rules before listening', () => {
    const forwarder = resolve(import.meta.dir, 'forwarder.ts');
    for (const bad of ['47101=http://x:1', '47101=*:443', 'CONNECT x:443']) {
      const result = Bun.spawnSync([process.execPath, forwarder, bad], { stdout: 'pipe', stderr: 'pipe' });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain('invalid mapping');
    }
  });
  test('egress-v1 containers are owned only via the exact run label; sibling runs never match', () => {
    const n = runNames('abc');
    const state = { ...emptyResources(), containers: { [n.autopilot]: 'e'.repeat(64), [n.broker]: 'f'.repeat(64) } };
    expect(isOwnedContainer('abc', state, { name: n.autopilot, id: 'e'.repeat(64), labels: `${RUN_LABEL}=abc` })).toBe(true);
    expect(isOwnedContainer('abc', state, { name: n.autopilot, id: 'e'.repeat(64), labels: 'com.docker.compose.project=enc-iso-abc-ap' })).toBe(false);
    expect(isOwnedContainer('abc', state, { name: n.broker, id: 'f'.repeat(64), labels: `${RUN_LABEL}=abc-def` })).toBe(false);
    for (const name of [runNames('abc-def').internalNetwork, runNames('abc-def').broker, runNames('abc-def').autopilotData]) expect(isOwnedName('abc', name)).toBe(false);
    expect(buildRunConfig({ runId: 'abc', ports, secrets: generateSecrets(), createdAt: 'now', sources }).topology).toBe('egress-v1');
  });
});

describe('local model service (pinned llama.cpp + Qwen GGUF)', () => {
  test('pinned identities are exact digests, an exact repository commit and a fixed HTTPS URL', () => {
    expect(LOCAL_MODEL.image).toMatch(/^ghcr\.io\/ggml-org\/llama\.cpp@sha256:[0-9a-f]{64}$/);
    expect(LOCAL_MODEL.imageArm64Manifest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(LOCAL_MODEL.repositoryCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(LOCAL_MODEL.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(LOCAL_MODEL.url).toBe(`https://huggingface.co/${LOCAL_MODEL.repository}/resolve/${LOCAL_MODEL.repositoryCommit}/${LOCAL_MODEL.file}`);
    expect(LOCAL_MODEL.sizeBytes).toBeGreaterThan(1_000_000_000);
  });
  test('container args are hardened, file-keyed and expose no download/router/props/slots/metrics/UI/MCP features', () => {
    const args = modelRunArgs({ internalNetwork: 'enc-iso-rn1-int', weightsPath: '/r/model/weights.gguf', keyPath: '/r/private/model/api.key' });
    const joined = args.join(' ');
    for (const required of ['--read-only', '--cap-drop ALL', 'no-new-privileges:true', '--user 65534:65534', '--dns 127.0.0.1', '--network enc-iso-rn1-int',
      '--memory 3g', '--memory-swap 3g', '--pids-limit 256', '--api-key-file /run/secrets/model.key', '--no-webui', '--no-ui-mcp-proxy', '--no-slots',
      '/r/model/weights.gguf:/models/model.gguf:ro', '/r/private/model/api.key:/run/secrets/model.key:ro', LOCAL_MODEL.image]) {
      expect(joined).toContain(required);
    }
    for (const forbidden of ['--api-key ', '-hf', '--hf-repo', '--model-url', '-mu', '--models-dir', '--props', '--metrics', '--slot-save-path', '--path', '-p ', '--publish', 'LLAMA_ARG', '-e ']) {
      expect(args).not.toContain(forbidden.trim());
    }
    expect(args.some((a) => /^[0-9a-f]{64}$/.test(a))).toBe(false); // no key material
    expect(() => modelRunArgs({ internalNetwork: 'x', weightsPath: 'relative.gguf', keyPath: '/k' })).toThrow();
    expect(() => modelRunArgs({ internalNetwork: 'x', weightsPath: '/a b.gguf', keyPath: '/k' })).toThrow();
  });
  test('egress plan adds only the fixed loopback model rule, never a broker or host route', () => {
    const ports = allocatePorts('mdl', () => false);
    const plan = egressPlan({ ports }, '10.9.0.2', '10.9.0.5');
    expect(plan.broker.map((r) => r.listen)).not.toContain(ports.model);
    expect(plan.sidecar('10.9.0.3').map(formatForwardRule)).toContain(`127.0.0.1:${ports.model}=10.9.0.5:${LOCAL_MODEL.containerPort}`);
    expect(() => egressPlan({ ports }, '10.9.0.2', 'model.local')).toThrow(/IPv4/);
    expect(() => egressPlan({ ports: { ...ports, model: ports.tower } }, '10.9.0.2', '10.9.0.5')).toThrow(/distinct/);
    const { model: _m, ...legacy } = ports;
    expect(() => egressPlan({ ports: legacy as typeof ports }, '10.9.0.2', '10.9.0.5')).toThrow(/no model port/);
  });
});

describe('verified model download (concurrency-safe)', () => {
  const content = new Uint8Array(200_000).map((_, i) => (i * 31) % 251);
  const spec = { sha256: createHash('sha256').update(content).digest('hex'), sizeBytes: content.byteLength };
  async function* chunks(data: Uint8Array, opts: { failAt?: number; delayMs?: number } = {}) {
    for (let i = 0; i < data.byteLength; i += 16_384) {
      if (opts.failAt !== undefined && i >= opts.failAt) throw new Error('simulated network failure');
      if (opts.delayMs) await Bun.sleep(opts.delayMs);
      yield data.subarray(i, i + 16_384);
    }
  }
  const partials = (dir: string) => readdirSync(dir).filter((name) => name.endsWith('.partial'));

  test('concurrent downloads use their own partials; a failing one removes only its own', async () => {
    const dir = mkdtempSync(`${tmpdir()}/enc-iso-dl-`);
    try {
      const dest = `${dir}/weights.gguf`;
      const observed: string[][] = [];
      const watcher = setInterval(() => observed.push(partials(dir)), 2);
      const results = await Promise.allSettled([
        writeVerifiedStream(chunks(content, { delayMs: 3 }), dest, spec),
        writeVerifiedStream(chunks(content, { delayMs: 2 }), dest, spec),
        writeVerifiedStream(chunks(content, { delayMs: 2, failAt: 100_000 }), dest, spec),
      ]);
      clearInterval(watcher);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
      // At some point all three partials coexisted under distinct names: no shared temp path.
      expect(Math.max(...observed.map((list) => list.length))).toBe(3);
      expect(new Set(observed.flat()).size).toBeGreaterThanOrEqual(3);
      expect(createHash('sha256').update(readFileSync(dest)).digest('hex')).toBe(spec.sha256);
      expect(partials(dir)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test('wrong hash, oversize and stream errors never publish and clean up only their own partial', async () => {
    const dir = mkdtempSync(`${tmpdir()}/enc-iso-dl-`);
    try {
      const dest = `${dir}/weights.gguf`;
      const foreign = `${dir}/.weights.gguf.other-run.partial`;
      writeFileSync(foreign, 'another download in progress');
      const tampered = content.slice(); tampered[5] ^= 1;
      await expect(writeVerifiedStream(chunks(tampered), dest, spec)).rejects.toThrow(/verification/);
      await expect(writeVerifiedStream(chunks(new Uint8Array(spec.sizeBytes + 1)), dest, spec)).rejects.toThrow(/exceeded/);
      await expect(writeVerifiedStream(chunks(content, { failAt: 50_000 }), dest, spec)).rejects.toThrow(/network failure/);
      await expect(writeVerifiedStream(chunks(content.subarray(0, 1000)), dest, spec)).rejects.toThrow(/verification/);
      expect(existsSync(dest)).toBe(false);
      expect(partials(dir)).toEqual(['.weights.gguf.other-run.partial']);
      expect(readFileSync(foreign, 'utf8')).toBe('another download in progress');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('standalone model smoke assertions', () => {
  const called = { status: 200, finish: 'tool_calls', content: '', tool_calls: ['get_time'] };
  // Recorded 2026-12-03T23:09:50Z (model-smoke-1796339390292, llama.cpp b12921): pong prompt + tool_choice "required",
  // 64/64 tokens of permitted pre-call text, no call. The same shape came back from root's named-function probe.
  const recordedLength = { status: 200, finish: 'length', content: 'Pong. How can I assist you further? I am not able to call any functions. I am ju', tool_calls: [] as string[] };
  const ok = {
    plain: { status: 200, finish: 'stop', content: 'pong', tool_calls: [] },
    tool: called,
    required: called,
    requiredAdversarial: recordedLength,
  };
  test('passes for the expected outcome; the adversarial no-tool prompt may call or stop at the budget', () => {
    expect(assessModelSmoke(ok)).toEqual([]);
    expect(assessModelSmoke({ ...ok, plain: { ...ok.plain, content: 'Pong.' } })).toEqual([]);
    expect(assessModelSmoke({ ...ok, requiredAdversarial: called })).toEqual([]);
  });
  test('HTTP 200 with wrong content, no tool call or wrong finish fails', () => {
    expect(assessModelSmoke({ ...ok, plain: { ...ok.plain, content: '' } })).toHaveLength(1);
    expect(assessModelSmoke({ ...ok, plain: { ...ok.plain, content: 'ping pong' } })).toHaveLength(1);
    expect(assessModelSmoke({ ...ok, plain: { ...ok.plain, finish: 'length' } })).toHaveLength(1);
    expect(assessModelSmoke({ ...ok, tool: { ...ok.tool, tool_calls: [] } })).toHaveLength(1);
    expect(assessModelSmoke({ ...ok, tool: { ...ok.tool, finish: 'stop', tool_calls: ['other'] } })).toHaveLength(2);
    expect(assessModelSmoke({ plain: { status: 500 }, tool: { status: 401 }, required: { status: 400 }, requiredAdversarial: { status: 400 } }).length).toBeGreaterThanOrEqual(8);
  });
  test('H64 functional: the realistic tool prompt under "required" must return the structured get_time call (no fallback)', () => {
    // The recorded budget stop is NOT a functional pass on the realistic prompt.
    expect(assessModelSmoke({ ...ok, required: recordedLength })).toEqual([
      'required: expected finish_reason tool_calls, got length', 'required: expected a get_time call, got []',
    ]);
    expect(assessModelSmoke({ ...ok, required: { status: 200, finish: 'stop', content: 'It is noon.', tool_calls: [] } })).toEqual([
      'required: expected finish_reason tool_calls, got stop', 'required: expected a get_time call, got []',
    ]);
    expect(assessModelSmoke({ ...ok, required: { status: 400 } })).toContain('required: HTTP 400');
  });
  test('H64 adversarial: only a text-only stop (required not enforced), an error or an odd result fails', () => {
    expect(classifyRequiredAdversarial(recordedLength)).toBe('budget_stop_no_call');
    expect(classifyRequiredAdversarial(called)).toBe('called');
    const textOnly = { status: 200, finish: 'stop', content: 'pong', tool_calls: [] };
    expect(classifyRequiredAdversarial(textOnly)).toBe('text_only_stop');
    expect(assessModelSmoke({ ...ok, requiredAdversarial: textOnly })).toEqual(['requiredAdversarial: text_only_stop (finish stop, HTTP 200)']);
    expect(classifyRequiredAdversarial({ status: 400 })).toBe('http_error');
    expect(classifyRequiredAdversarial(undefined)).toBe('http_error');
    expect(classifyRequiredAdversarial({ status: 200, finish: 'tool_calls', tool_calls: ['other'] })).toBe('other');
    expect(assessModelSmoke({ ...ok, requiredAdversarial: { status: 200, finish: 'tool_calls', tool_calls: ['other'] } })[0]).toContain('requiredAdversarial: other');
  });
});
