import { test, expect } from 'bun:test';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caproverIdentity } from '../src/installation/caprover-runtime';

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
