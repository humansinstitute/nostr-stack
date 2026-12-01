import { test, expect } from 'bun:test';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caproverIdentity, caproverMaintenanceResponse } from '../src/installation/caprover-runtime';

test('maintenance health requires an explicit nonce and responds unavailable', async () => {
  expect(() => caproverMaintenanceResponse('', '/health')).toThrow();
  const response = caproverMaintenanceResponse('fixture_nonce_123456', '/health');
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ status: 'maintenance', maintenance_hold: true, nonce: 'fixture_nonce_123456' });
});

test('maintenance starts with no database, owner or storage configuration', async () => {
  const runtime = new URL('../src/installation/caprover-runtime.ts', import.meta.url).pathname;
  const child = Bun.spawn([process.execPath, '--eval', `const { startCaproverApi } = await import(${JSON.stringify(runtime)});
    const server = await startCaproverApi(); console.log(server.port);`], {
    env: { NSTACK_MAINTENANCE_HOLD: 'true', NSTACK_MAINTENANCE_NONCE: 'fixture_nonce_123456', PORT: '0' },
    stdout: 'pipe', stderr: 'ignore',
  });
  try {
    const reader = child.stdout.getReader();
    const first = await reader.read();
    const port = Number(new TextDecoder().decode(first.value).trim());
    expect(port).toBeGreaterThan(0);
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'maintenance', maintenance_hold: true, nonce: 'fixture_nonce_123456' });
    expect((await fetch(`http://127.0.0.1:${port}/api/v5/workspaces`)).status).toBe(503);
    reader.releaseLock();
  } finally { child.kill(); await child.exited; }
});

test('fresh identity is private, durable and stable across concurrent starts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nstack-caprover-'));
  try {
    const identities = await Promise.all(Array.from({ length: 8 }, () => caproverIdentity(directory)));
    expect(new Set(identities.map(value => value.npub)).size).toBe(1);
    expect((await stat(join(directory, 'identity.json'))).mode & 0o777).toBe(0o600);
    expect((await caproverIdentity(directory)).npub).toBe(identities[0]!.npub);
    await writeFile(join(directory, 'identity.json'), '{"version":0}');
    await expect(caproverIdentity(directory)).rejects.toThrow('refusing regeneration');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
