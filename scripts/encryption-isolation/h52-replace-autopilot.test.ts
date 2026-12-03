// H52 replace-autopilot: pure guards and static ordering (no Docker, no run state, no network).
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertExpectedOverlayFiles, assertReplacementImage, autopilotContainerArgs, autopilotOverlayDockerfile, autopilotOverlayFiles, replaceAutopilotMode,
  replacementIpCheck, runNames, type AutopilotImageFacts,
} from './lib';

const B6C = 'sha256:b6c10cd9a9151b758f24094e461ddde7536687398edd80d4afd200e78358fd8d';
const R = '1cbc616674e416ea66bed983feff25554336d44f';
const KEY = '/run-dir/private/model/api.key';
const config = {
  topology: 'egress-v1' as const, model: { id: 'qwen2.5-1.5b-instruct-q4_k_m' }, e1Executor: true,
  names: runNames('enc12i'),
  ports: { postgres: 47915, s3: 47916, relay: 47917, tower: 47918, autopilot: 47919, webA: 47920, webB: 47921, model: 47922 },
  urls: { tower: 'http://127.0.0.1:47918', s3: 'http://127.0.0.1:47916', relay: 'ws://127.0.0.1:47917', autopilot: 'http://127.0.0.1:47919', webA: '', webB: '' },
};

describe('autopilotContainerArgs (shared by up and replace-autopilot)', () => {
  test('reproduces the running enc12i Autopilot configuration exactly, with only the image swapped', () => {
    const args = autopilotContainerArgs({ config, modelKeyPath: KEY, runtimeUser: { uid: 1001, gid: 1001 }, image: 'sha256:new' });
    expect(args).toEqual([
      '--network', 'enc-iso-enc12i-int', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--dns', '127.0.0.1',
      '-v', 'enc-iso-enc12i-ap-data:/app/data',
      '-e', 'WINGMAN_ISOLATED_TEST_RUNTIME=1', '-e', 'WAPP_TOWER_URL=http://127.0.0.1:47918',
      '-e', 'CONNECT_RELAYS=ws://127.0.0.1:47917', '-e', 'WINGMAN_BASE_URL=http://127.0.0.1:47919',
      '-e', 'ENC_ISO_MODEL_BASE_URL=http://127.0.0.1:47922/v1', '-e', 'ENC_ISO_MODEL_ID=qwen2.5-1.5b-instruct-q4_k_m',
      '-e', 'ENC_ISO_MODEL_KEY_FILE=/run/secrets/enc-iso-model.key', '-v', `${KEY}:/run/secrets/enc-iso-model.key:ro`,
      '-e', 'WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1',
      '--tmpfs', '/app/data/workspace-e1-executor:rw,noexec,nosuid,nodev,size=16m,mode=0700,uid=1001,gid=1001',
      '--memory', '4g', '--memory-swap', '4g', 'sha256:new',
    ]);
  });
  test('a root or unknown runtime user is refused for the restricted executor', () => {
    expect(() => autopilotContainerArgs({ config, modelKeyPath: KEY, runtimeUser: { uid: 0, gid: 0 }, image: 'x' })).toThrow('non-root');
    expect(() => autopilotContainerArgs({ config, modelKeyPath: KEY, runtimeUser: null, image: 'x' })).toThrow('non-root');
  });
});

describe('autopilotOverlayFiles', () => {
  test('the integrated ENC04 diff overlays exactly the one runtime file (the new test is not copied)', () => {
    expect(autopilotOverlayFiles([
      { status: 'M', path: 'src/agent-chat/workspace-e1-nstack-client.ts' },
      { status: 'A', path: 'src/agent-chat/workspace-e1-stale-instruction.test.ts' },
    ])).toEqual(['src/agent-chat/workspace-e1-nstack-client.ts']);
  });
  test('docs and tests are ignored; an added runtime module is carried', () => {
    expect(autopilotOverlayFiles([{ status: 'A', path: 'src/x/new.ts' }, { status: 'M', path: 'docs/a.md' }, { status: 'M', path: 'README.md' },
      { status: 'M', path: 'src/x/__tests__/y.ts' }, { status: 'M', path: 'src/x/z.test-helper.ts' }])).toEqual(['src/x/new.ts']);
  });
  for (const [label, change] of [
    ['dependencies', { status: 'M', path: 'package.json' }], ['lockfile', { status: 'M', path: 'bun.lock' }],
    ['patches', { status: 'A', path: 'patches/p.patch' }], ['image recipe', { status: 'M', path: 'scripts/isolated-test/Dockerfile' }],
    ['scripts', { status: 'M', path: 'scripts/isolated-test/entrypoint.ts' }], ['clis', { status: 'M', path: 'clis/x.ts' }],
    ['config', { status: 'M', path: 'config/x.json' }], ['vendor', { status: 'M', path: 'vendor/agentapi/x.patch' }],
    ['a deleted runtime file', { status: 'D', path: 'src/a.ts' }], ['a rename', { status: 'R100', path: 'src/a.ts' }],
    ['non-code under src', { status: 'M', path: 'src/data.json' }], ['path traversal', { status: 'M', path: 'src/../x.ts' }],
  ] as const) {
    test(`${label} needs a full build and is refused`, () => {
      expect(() => autopilotOverlayFiles([{ status: 'M', path: 'src/ok.ts' }, change])).toThrow('full Autopilot image build');
    });
  }
  test('no runtime change is refused', () => {
    expect(() => autopilotOverlayFiles([{ status: 'A', path: 'src/a.test.ts' }])).toThrow('no runtime source change');
  });
});

describe('autopilotOverlayDockerfile', () => {
  test('FROM the exact run image, one COPY per runtime file, revision and run labels, no RUN', () => {
    const text = autopilotOverlayDockerfile({ baseImageId: B6C, files: ['src/agent-chat/workspace-e1-nstack-client.ts'], revision: R, runId: 'enc12i' });
    expect(text.split('\n').filter((line) => line && !line.startsWith('#'))).toEqual([
      `FROM ${B6C}`,
      'COPY src/agent-chat/workspace-e1-nstack-client.ts /app/src/agent-chat/workspace-e1-nstack-client.ts',
      `LABEL org.opencontainers.image.revision=${R} io.nstack.enc-iso.run=enc12i`,
    ]);
    expect(text).not.toMatch(/^(RUN|USER|ENTRYPOINT|CMD|ENV|HEALTHCHECK)\b/m);
  });
  test('refuses a tag base, a short revision, unsafe paths and an empty file list', () => {
    expect(() => autopilotOverlayDockerfile({ baseImageId: 'autopilot:latest', files: ['src/a.ts'], revision: R, runId: 'enc12i' })).toThrow('exact image id');
    expect(() => autopilotOverlayDockerfile({ baseImageId: B6C, files: ['src/a.ts'], revision: '1cbc616', runId: 'enc12i' })).toThrow('40-hex');
    expect(() => autopilotOverlayDockerfile({ baseImageId: B6C, files: ['src/../etc/x.ts'], revision: R, runId: 'enc12i' })).toThrow('unsafe');
    expect(() => autopilotOverlayDockerfile({ baseImageId: B6C, files: ['scripts/x.ts'], revision: R, runId: 'enc12i' })).toThrow('unsafe');
    expect(() => autopilotOverlayDockerfile({ baseImageId: B6C, files: [], revision: R, runId: 'enc12i' })).toThrow('at least one');
  });
});

describe('assertReplacementImage', () => {
  const current: AutopilotImageFacts = {
    id: B6C, user: 'bun', uid: 1001, gid: 1001, revision: '41a72e730bcfb6f17a751079d5fdcd0761e4a518', pi: '0.83.0', node: 'v22.23.4',
    cmd: '["bun","run","scripts/isolated-test/entrypoint.ts"]', entrypoint: '["docker-entrypoint.sh"]', healthcheck: '{"Test":["CMD"]}',
    workdir: '/app', env: '["PORT=3600"]',
  };
  const candidate: AutopilotImageFacts = { ...current, id: 'sha256:' + 'c'.repeat(64), revision: R };
  test('same user/uid/gid/Pi/Node/command/health/workdir/env and the expected revision passes', () => {
    expect(() => assertReplacementImage(current, candidate, R)).not.toThrow();
  });
  for (const [label, change, message] of [
    ['the running image itself', { id: B6C }, 'running image'], ['another revision label', { revision: current.revision }, 'revision label'],
    ['another user', { user: 'root' }, 'user differs'], ['root uid', { uid: 0 }, 'root'], ['another gid', { gid: 1002 }, 'gid differs'],
    ['another Pi', { pi: '0.84.0' }, 'pi differs'], ['missing node', { node: '' }, 'pi or node missing'],
    ['another command', { cmd: '["sh"]' }, 'cmd differs'], ['another health check', { healthcheck: 'null' }, 'healthcheck differs'],
    ['another env', { env: '["PORT=1"]' }, 'env differs'],
  ] as const) {
    test(`${label} is refused`, () => {
      expect(() => assertReplacementImage(current, { ...candidate, ...change } as AutopilotImageFacts, R)).toThrow(message);
    });
  }
});

describe('replacementIpCheck', () => {
  test('only the recorded internal IP is accepted (the broker forwards to it)', () => {
    expect(replacementIpCheck('192.168.128.3', '192.168.128.3')).toEqual({ ok: true });
    expect(replacementIpCheck('192.168.128.3', '192.168.128.5').ok).toBe(false);
    expect(replacementIpCheck('', '192.168.128.3').ok).toBe(false);
  });
});

describe('replaceAutopilotMode (B1: a failed activation has a scripted recovery)', () => {
  const recorded = B6C;
  const candidate = 'sha256:' + 'c'.repeat(64);
  test('another prepared/backup image replaces; the recorded image needs explicit --recover', () => {
    expect(replaceAutopilotMode({ image: candidate, recorded, known: [candidate], recover: false })).toBe('replace');
    expect(() => replaceAutopilotMode({ image: recorded, recorded, known: [candidate], recover: false })).toThrow('--recover');
    expect(replaceAutopilotMode({ image: recorded, recorded, known: [candidate], recover: true })).toBe('recover');
  });
  test('--recover restores only the recorded image; unknown images and non-ids are refused', () => {
    expect(() => replaceAutopilotMode({ image: candidate, recorded, known: [candidate], recover: true })).toThrow('only the recorded');
    expect(() => replaceAutopilotMode({ image: 'sha256:' + 'd'.repeat(64), recorded, known: [candidate], recover: false })).toThrow('not a prepared');
    expect(() => replaceAutopilotMode({ image: 'autopilot:latest', recorded, known: [], recover: true })).toThrow('exact image id');
  });
});

describe('assertExpectedOverlayFiles (S4)', () => {
  test('required exact reviewed file set: an unexpected runtime file or a missing expectation is refused', () => {
    expect(() => assertExpectedOverlayFiles(['src/agent-chat/workspace-e1-nstack-client.ts'], ['src/agent-chat/workspace-e1-nstack-client.ts'])).not.toThrow();
    expect(() => assertExpectedOverlayFiles(['src/agent-chat/workspace-e1-nstack-client.ts', 'src/b.ts'], ['src/agent-chat/workspace-e1-nstack-client.ts'])).toThrow('differ from the expected');
    expect(() => assertExpectedOverlayFiles(['src/a.ts'], null)).toThrow('requires --expect-files');
    expect(() => assertExpectedOverlayFiles(['src/a.ts'], [])).toThrow('requires --expect-files');
  });
});

describe('enc-iso.ts replace-autopilot wiring (static)', () => {
  const source = readFileSync(join(import.meta.dir, 'enc-iso.ts'), 'utf8');
  const body = (name: string) => { const start = source.indexOf(`async function ${name}(`); return source.slice(start, source.indexOf('\n}\n', start)); };
  test('up and activate both use the shared container args; the inline copy is gone', () => {
    expect(body('upAutopilot')).toContain('autopilotContainerArgs(');
    expect(body('replaceAutopilotActivate')).toContain('autopilotContainerArgs(');
    expect(source).not.toContain("'-e', 'WINGMAN_ISOLATED_TEST_RUNTIME=1'");
  });
  test('activate: backups before the stop; AP removed without -v; IP fail-stop before the sidecar; tag and config only after health', () => {
    const b = body('replaceAutopilotActivate');
    const at = (needle: string) => { const i = b.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };
    expect(at("writePrivate(join(backupDir, 'run.json')")).toBeLessThan(at("'docker', 'stop', '-t', '30'"));
    expect(at("'docker', 'tag', recorded, backupTag")).toBeLessThan(at("'docker', 'stop', '-t', '30'"));
    expect(b).toContain("must(['docker', 'rm', apRow.id])");
    expect(at('replacementIpCheck(')).toBeLessThan(at('startSidecar('));
    expect(at("waitFor('autopilot health'")).toBeLessThan(at("'docker', 'tag', image, n.autopilotImage"));
    expect(at("'docker', 'tag', image, n.autopilotImage")).toBeLessThan(at('saveConfig(runId, saved)'));
    expect(at('next.image = { tag: n.autopilotImage, id: image }')).toBeGreaterThan(at("waitFor('autopilot health'"));
  });
  test('S1/B1: every failure after the replacement starts stops it and names the --recover command', () => {
    const b = body('replaceAutopilotActivate');
    const catchAt = b.indexOf('} catch (error) {');
    expect(catchAt).toBeGreaterThan(b.indexOf('dockerRunOwned('));
    const handler = b.slice(catchAt, b.indexOf('\n  }\n', catchAt));
    expect(handler).toContain("'docker', 'stop', '-t', '10', apId");
    expect(handler).toContain("'docker', 'stop', '-t', '5', sidecarId");
    expect(handler).toContain('recoverHint');
    expect(b).toContain('--recover --confirm-quiesced');
    for (const check of ['replacementIpCheck(', 'startSidecar(', "waitFor('autopilot health'", "waitFor('model health'"]) {
      expect(b.indexOf(check), check).toBeGreaterThan(b.indexOf('  try {'));
      expect(b.indexOf(check), check).toBeLessThan(catchAt);
    }
  });
  test('recover moves nothing: tag, state image, revision and the backup tag happen only in replace mode', () => {
    const b = body('replaceAutopilotActivate');
    const replaceBlock = (needle: string) => { const i = b.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return b.lastIndexOf("if (mode === 'replace') {", i); };
    for (const needle of ["'docker', 'tag', image, n.autopilotImage", 'next.image = { tag: n.autopilotImage, id: image }', 'saved.sources.autopilotRevision = target.revision', "'docker', 'tag', recorded, backupTag"]) {
      const block = replaceBlock(needle);
      expect(block, needle).toBeGreaterThan(-1);
      expect(b.slice(block, b.indexOf(needle)).includes('\n  }\n'), needle).toBe(false);
    }
  });
  test('S6: a modified file must probe its owner/mode in the run image (no masking default)', () => {
    const b = body('replaceAutopilotPrepare');
    expect(b).not.toContain(".catch(() => 'root:root 644')");
    expect(b).toContain("added.has(file) ? 'root:root 644'");
  });
  test('neither command touches networks, volumes, the broker, the model or the gate', () => {
    for (const fn of ['replaceAutopilotPrepare', 'replaceAutopilotActivate']) {
      const b = body(fn);
      for (const forbidden of ["'network'", "'volume'", 'n.broker', 'n.model', 'n.modelHold', "'down'", "'compose'"]) expect(b, `${fn} ${forbidden}`).not.toContain(forbidden);
    }
    expect(body('replaceAutopilotPrepare')).not.toMatch(/'docker', '(run', '-d|stop|rm|tag)'/);
    expect(body('replaceAutopilotPrepare')).toContain("'--network', 'none'");
  });
});
