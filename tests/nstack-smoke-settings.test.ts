import { describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { generateSecretKey, nip19 } from 'nostr-tools';
import { readSmokeSettings } from '../scripts/nstack-smoke-settings';

const repo = resolve(import.meta.dir, '..');
const nsec = nip19.nsecEncode(generateSecretKey());
const valid = {
  NSTACK_SMOKE_TOWER_ORIGIN: 'http://127.0.0.1:3100',
  NSTACK_SMOKE_RELAY_ORIGIN: 'ws://127.0.0.1:7777',
  NSTACK_SMOKE_BLOSSOM_ORIGIN: 'http://127.0.0.1:3002',
  NSTACK_SMOKE_NSEC: nsec,
};

function withCredentials(href: string, username: string, password: string) {
  const url = new URL(href);
  url.username = username;
  url.password = password;
  return url.href;
}

function problems(env: Record<string, string>) {
  const result = readSmokeSettings(env);
  if (result.ok) throw new Error('expected problems');
  return result.problems;
}

async function runSmoke(extra: Record<string, string>) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith('NSTACK_SMOKE_')) env[key] = value;
  const child = Bun.spawn([process.execPath, join(repo, 'scripts', 'nstack-smoke.ts')], { cwd: repo, env: { ...env, ...extra }, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

describe('nstack:smoke settings', () => {
  test('valid settings resolve, with expected endpoints falling back to the origins', () => {
    const result = readSmokeSettings(valid);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.settings.expectedTowerEndpoint).toBe('http://127.0.0.1:3100');
    expect(result.settings.expectedRelayEndpoint).toBe('ws://127.0.0.1:7777');
    expect(result.settings.expectedBlossomEndpoint).toBe('http://127.0.0.1:3002');
    const explicit = readSmokeSettings({ ...valid, NSTACK_SMOKE_EXPECTED_RELAY_ENDPOINT: 'wss://relay.example.com', NSTACK_SMOKE_EXPECTED_TOWER_ENDPOINT: '  ' });
    expect(explicit.ok && explicit.settings.expectedRelayEndpoint).toBe('wss://relay.example.com');
    expect(explicit.ok && explicit.settings.expectedTowerEndpoint).toBe('http://127.0.0.1:3100');
  });

  test('every absent required setting is named', () => {
    const found = problems({});
    for (const name of ['NSTACK_SMOKE_TOWER_ORIGIN', 'NSTACK_SMOKE_RELAY_ORIGIN', 'NSTACK_SMOKE_BLOSSOM_ORIGIN', 'NSTACK_SMOKE_NSEC']) {
      expect(found.some((problem) => problem.startsWith(`${name} is not set`))).toBe(true);
    }
    expect(found.some((problem) => problem.includes('EXPECTED'))).toBe(false);
  });

  test('malformed values are named without echoing them', () => {
    const found = problems({
      NSTACK_SMOKE_TOWER_ORIGIN: 'not a url secret-a',
      NSTACK_SMOKE_RELAY_ORIGIN: 'http://127.0.0.1:7777',
      NSTACK_SMOKE_BLOSSOM_ORIGIN: withCredentials('http://127.0.0.1:3002', 'user', 'secret-b'),
      NSTACK_SMOKE_EXPECTED_BLOSSOM_ENDPOINT: 'https://blossom.example.com/path?secret-c',
      NSTACK_SMOKE_NSEC: 'nsec1secretd',
    });
    expect(found).toEqual([
      'NSTACK_SMOKE_TOWER_ORIGIN is not a valid URL: expected a root http: or https: origin',
      'NSTACK_SMOKE_RELAY_ORIGIN must be a root ws: or wss: origin without credentials, path, query or fragment',
      'NSTACK_SMOKE_BLOSSOM_ORIGIN must be a root http: or https: origin without credentials, path, query or fragment',
      'NSTACK_SMOKE_EXPECTED_BLOSSOM_ENDPOINT must be a root http: or https: origin without credentials, path, query or fragment',
      'NSTACK_SMOKE_NSEC is not a valid nsec',
    ]);
    expect(problems({ ...valid, NSTACK_SMOKE_NSEC: nip19.npubEncode('0'.repeat(63) + '1') })).toEqual(['NSTACK_SMOKE_NSEC is not a valid nsec']);
  });

  test('the script exits with named diagnostics, no TypeError, no secrets and no network', async () => {
    let requests = 0;
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => { requests += 1; return new Response('{}'); } });
    try {
      const absent = await runSmoke({});
      expect(absent.code).toBe(1);
      expect(absent.stderr).toContain('NSTACK_SMOKE_RELAY_ORIGIN is not set');
      expect(absent.stderr).toContain('NSTACK_SMOKE_NSEC is not set');
      expect(absent.stderr).toContain('GET <origin>/health');
      expect(absent.stderr).not.toContain('TypeError');

      const malformed = await runSmoke({ ...valid, NSTACK_SMOKE_TOWER_ORIGIN: `http://127.0.0.1:${server.port}`, NSTACK_SMOKE_RELAY_ORIGIN: withCredentials('ws://127.0.0.1:7777', 'user', 'secret-relay') });
      expect(malformed.code).toBe(1);
      expect(malformed.stderr).toContain('NSTACK_SMOKE_RELAY_ORIGIN must be a root ws: or wss: origin');
      expect(malformed.stderr + malformed.stdout).not.toContain('secret-relay');
      expect(malformed.stderr + malformed.stdout).not.toContain(nsec);
      expect(malformed.stderr).not.toContain('TypeError');
      expect(requests).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});
