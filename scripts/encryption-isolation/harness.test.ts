import { describe, expect, test } from 'bun:test';
import {
  LIVE_PORTS, PORT_RANGE, PORT_ROLES, RUN_LABEL, allocatePorts, assertNoForbiddenEnv, buildRunConfig, checkOwnedContainers,
  diffLiveSnapshots, emptyResources, envFileText, generateSecrets, isLiveName, isOwnedContainer, isOwnedName, isOwnedProcess,
  ownedDockerNames, ownerMarker, parseDockerPs, parseLabels, parseLsofPorts, runNames, towerEnv, validateRunId, type LiveSnapshot,
  egressPlan, formatForwardRule, parseForwardRule, providerEgressRule,
} from './lib';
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
    expect(names).toEqual(['enc-iso-rn1-net', 'enc-iso-rn1-int', 'enc-iso-rn1-egress', 'enc-iso-rn1-pg', 'enc-iso-rn1-s3',
      'enc-iso-rn1-relay', 'enc-iso-rn1-egress-broker', 'enc-iso-rn1-ap', 'enc-iso-rn1-ap-fwd', 'enc-iso-rn1-netadmin-probe', 'enc-iso-rn1-ap-data',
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
