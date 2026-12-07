import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '..');
const launcher = join(repo, 'scripts', 'tower-run.ts');
const roots: string[] = [];
afterAll(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });

const probeSource = `console.log('PROBE ' + JSON.stringify({ port: process.env.PORT, name: process.env.SUPERBASED_TOWER_NAME, inject: process.env.INJECT }));\nprocess.exit(Number(process.env.PROBE_EXIT || 0));\n`;

async function fixture(dotenv: string) {
  const dir = await mkdtemp(join(tmpdir(), 'tower-run-'));
  roots.push(dir);
  await writeFile(join(dir, '.env'), dotenv);
  await writeFile(join(dir, 'probe.ts'), probeSource);
  return dir;
}

function baseEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !['PORT', 'COWORKER_BE_PORT', 'SUPERBASED_TOWER_NAME', 'INJECT', 'PROBE_EXIT'].includes(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

async function run(dir: string, env = baseEnv()) {
  const child = Bun.spawn([process.execPath, launcher, join(dir, 'probe.ts')], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const line = stdout.split('\n').find((value) => value.startsWith('PROBE '));
  return { code, stderr, probe: line ? JSON.parse(line.slice(6)) : null };
}

describe('dev/start launcher', () => {
  test('package scripts use the Bun launcher instead of shell-sourcing .env', async () => {
    const { scripts } = await Bun.file(join(repo, 'package.json')).json();
    expect(scripts.start).toBe('bun scripts/tower-run.ts');
    expect(scripts.dev).toBe('bun scripts/tower-run.ts --watch');
    for (const script of [scripts.start, scripts.dev]) expect(script).not.toContain('.env');
  });

  test('unquoted spaces stay literal and shell syntax is never executed', async () => {
    const dir = await fixture('SUPERBASED_TOWER_NAME=My Tower\nINJECT=$(touch executed)\nCOWORKER_BE_PORT=4123\n');
    const result = await run(dir);
    expect(result.code).toBe(0);
    expect(result.probe).toEqual({ port: '4123', name: 'My Tower', inject: '$(touch executed)' });
    expect(existsSync(join(dir, 'executed'))).toBe(false);
  });

  test('PORT comes from COWORKER_BE_PORT, else 3100, ignoring an inherited or .env PORT', async () => {
    const dir = await fixture('PORT=9999\n');
    expect((await run(dir, baseEnv({ PORT: '8888' }))).probe.port).toBe('3100');
    const empty = await fixture('PORT=9999\nCOWORKER_BE_PORT=\n');
    expect((await run(empty)).probe.port).toBe('3100');
  });

  test('a COWORKER_BE_PORT set by the caller overrides .env', async () => {
    const dir = await fixture('COWORKER_BE_PORT=4123\n');
    expect((await run(dir, baseEnv({ COWORKER_BE_PORT: '5123' }))).probe.port).toBe('5123');
  });

  test('the child exit status is propagated', async () => {
    const dir = await fixture('PROBE_EXIT=7\n');
    expect((await run(dir)).code).toBe(7);
  });

  test('--watch reruns the entry when it changes', async () => {
    const dir = await fixture('COWORKER_BE_PORT=4123\n');
    await writeFile(join(dir, 'probe.ts'), `console.log('PROBE first ' + process.env.PORT);\nsetInterval(() => {}, 1000);\n`);
    const child = Bun.spawn([process.execPath, launcher, '--watch', join(dir, 'probe.ts')], { cwd: dir, env: baseEnv(), stdout: 'pipe', stderr: 'pipe' });
    const reader = child.stdout.getReader();
    let output = '';
    const waitFor = async (text: string) => {
      const deadline = Date.now() + 8000;
      while (!output.includes(text)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${text}; saw ${output}`);
        const next = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => null)]);
        if (next && !next.done) output += new TextDecoder().decode(next.value);
      }
    };
    try {
      await waitFor('PROBE first 4123');
      await writeFile(join(dir, 'probe.ts'), `console.log('PROBE second ' + process.env.PORT);\nsetInterval(() => {}, 1000);\n`);
      await waitFor('PROBE second 4123');
    } finally {
      child.kill('SIGTERM');
      await child.exited;
    }
  }, 20000);
});
