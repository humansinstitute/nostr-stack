import { describe, expect, test } from 'bun:test';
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
});
