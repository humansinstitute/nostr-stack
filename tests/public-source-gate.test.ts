import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const scanner = resolve(import.meta.dir, '../scripts/check-public-files.py');
test('publication scanner handles binary bytes and spaced filenames without disclosing matches', () => {
  const root = mkdtempSync(join(tmpdir(), 'nstack-privacy-'));
  const run = (...cmd: string[]) => Bun.spawnSync(cmd, { cwd: root });
  try {
    expect(run('git', 'init', '--quiet').exitCode).toBe(0);
    const sensitive = 'nsec' + '1' + 'q'.repeat(58);
    writeFileSync(join(root, 'asset with spaces.bin'), Buffer.concat([Buffer.from([0, 255]), Buffer.from(sensitive)]));
    expect(run('git', 'add', '.').exitCode).toBe(0);
    const rejected = run('python3', scanner);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr.toString()).toContain('nostr-secret');
    expect(rejected.stderr.toString()).not.toContain(sensitive);
    writeFileSync(join(root, 'asset with spaces.bin'), 'person@example.com\nhttps://example.test\n');
    expect(run('python3', scanner).exitCode).toBe(0);
    writeFileSync(join(root, '.public-source-denylist'), 'private-fixture-marker');
    writeFileSync(join(root, 'asset with spaces.bin'), 'private-fixture-marker');
    expect(run('python3', scanner).exitCode).toBe(1);
    writeFileSync(join(root, 'asset with spaces.bin'), 'safe fixture');
    writeFileSync(join(root, '.env'), 'SETTING=fixture');
    expect(run('git', 'add', '-f', '.env').exitCode).toBe(0);
    expect(run('python3', scanner).exitCode).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
