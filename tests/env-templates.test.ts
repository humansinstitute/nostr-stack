import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '..');

async function settings(file: string) {
  const values = new Map<string, string>();
  for (const line of (await Bun.file(join(repo, file)).text()).split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match) values.set(match[1]!, match[2]!);
  }
  return values;
}

describe('copyable environment templates', () => {
  test('local and prod templates ship no administrator, app or signup-site identity', async () => {
    for (const file of ['.env.example', '.env.prod.example']) {
      const values = await settings(file);
      for (const name of ['ADMIN_NPUB', 'FLIGHT_DECK_PG_APP_NPUB', 'FLIGHT_DECK_HOSTED_SIGNUP_SITE_NPUBS']) expect([file, name, values.get(name)]).toEqual([file, name, '']);
    }
  });

  test('the CapRover template uses an explicit admin placeholder', async () => {
    expect((await settings('caprover/tower-api.env.example')).get('ADMIN_NPUB')).toBe('REPLACE_WITH_ADMIN_NPUB');
  });

  test('a copied .env.example fails startup loudly until ADMIN_NPUB is set', async () => {
    const env: Record<string, string> = { PATH: process.env.PATH || '' };
    for (const [name, value] of await settings('.env.example')) env[name] = value;
    const child = Bun.spawn([process.execPath, '-e', "await import('./src/config.ts')"], { cwd: repo, env, stdout: 'pipe', stderr: 'pipe' });
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(code).not.toBe(0);
    expect(stderr).toContain("ADMIN_NPUB must be set to the administrator's public npub");
  });

  test('the bun test preload fills only unset identities and keeps explicit values', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'test-identities-'));
    try {
      const probe = join(dir, 'probe.test.ts');
      await writeFile(probe, "import { test } from 'bun:test';\ntest('probe', () => { console.log('IDS ' + JSON.stringify([process.env.ADMIN_NPUB, process.env.FLIGHT_DECK_PG_APP_NPUB])); });\n");
      const ids = async (extra: Record<string, string>) => {
        const env: Record<string, string> = { PATH: process.env.PATH || '', HOME: process.env.HOME || '', ...extra };
        const child = Bun.spawn([process.execPath, 'test', probe], { cwd: repo, env, stdout: 'pipe', stderr: 'pipe' });
        const output = (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])).slice(0, 2).join('');
        const line = output.split('\n').find((value) => value.startsWith('IDS '));
        return line ? JSON.parse(line.slice(4)) as string[] : null;
      };
      const generated = await ids({ ADMIN_NPUB: '' });
      expect(generated?.every((value) => value.startsWith('npub1'))).toBe(true);
      expect(generated?.[0]).not.toBe(generated?.[1]);
      expect(await ids({ ADMIN_NPUB: 'not-an-npub', FLIGHT_DECK_PG_APP_NPUB: 'npub1explicit' })).toEqual(['not-an-npub', 'npub1explicit']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
