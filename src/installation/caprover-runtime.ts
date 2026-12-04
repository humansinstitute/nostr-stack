import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { writeOnce } from './bootstrap';

/** A single fresh API replica owns this private named volume. Never mount an existing installation. */
export async function caproverIdentity(directory: string) {
  if (!directory.startsWith('/') || directory === '/') throw new Error('Private absolute identity directory required');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const secret = generateSecretKey();
  await writeOnce(join(directory, 'identity.json'), JSON.stringify({ version: 1, nsec: nip19.nsecEncode(secret) }));
  const saved = JSON.parse(await readFile(join(directory, 'identity.json'), 'utf8'));
  if (saved.version !== 1 || typeof saved.nsec !== 'string') throw new Error('Invalid persisted identity; refusing regeneration');
  const decoded = nip19.decode(saved.nsec as string);
  if (decoded.type !== 'nsec') throw new Error('Invalid persisted identity; refusing regeneration');
  const pubkey = getPublicKey(decoded.data);
  return { nsec: saved.nsec as string, pubkey, npub: nip19.npubEncode(pubkey) };
}

async function command(args: string[]) {
  const child = Bun.spawn(args, { env: process.env, stdout: 'inherit', stderr: 'inherit' });
  const stop = () => child.kill('SIGTERM');
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    if (await child.exited !== 0) throw new Error('Fresh installation command failed');
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

export function caproverMaintenanceResponse(nonce: string, path: string) {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) throw new Error('Explicit maintenance nonce required');
  return Response.json(path === '/health'
    ? { status: 'maintenance', maintenance_hold: true, nonce }
    : { status: 'maintenance', maintenance_hold: true }, { status: 503 });
}

export async function startCaproverApi() {
  // A fixed offline backup barrier. Do not initialize identity, database, storage or background runners.
  if (process.env.NSTACK_MAINTENANCE_HOLD === 'true') {
    const nonce = process.env.NSTACK_MAINTENANCE_NONCE || '';
    caproverMaintenanceResponse(nonce, '/health');
    return Bun.serve({ port: Number(process.env.PORT || 3100),
      fetch: request => caproverMaintenanceResponse(nonce, new URL(request.url).pathname) });
  }
  if (process.env.SUPERBASED_SERVICE_NSEC) throw new Error('Fresh runtime refuses an externally supplied service identity');
  if (!process.env.ADMIN_NPUB || !process.env.FD_PG_CREATOR_NPUB
    || process.env.ADMIN_NPUB !== process.env.FD_PG_CREATOR_NPUB) {
    throw new Error('Fresh installation administrator must equal workspace creator');
  }
  const identity = await caproverIdentity('/run/nstack');
  process.env.SUPERBASED_SERVICE_NSEC = identity.nsec;
  process.env.SUPERBASED_SERVICE_NPUB = identity.npub;
  process.env.SUPERBASED_SERVICE_PUBKEY_HEX = identity.pubkey;
  process.env.FD_PG_TOWER_SERVICE_NPUB = identity.npub;
  let initialized = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    const child = Bun.spawn(['bun', 'run', 'db:init'], { env: process.env, stdout: 'ignore', stderr: 'ignore' });
    const status = await child.exited;
    if (status === 0) { initialized = true; break; }
    if (status === 42) throw new Error('Storage migration guard blocks startup');
    await Bun.sleep(3000);
  }
  if (!initialized) throw new Error('Fresh database initialization failed; details withheld');
  await command(['bun', 'run', 'src/scripts/storage-init.ts']);
  for (const key of ['STORAGE_INIT_ACCESS_KEY', 'STORAGE_INIT_SECRET_KEY', 'SEAWEEDFS_ADMIN_ACCESS_KEY', 'SEAWEEDFS_ADMIN_SECRET_KEY']) {
    delete process.env[key];
  }
  const { getDb, closeDb } = await import('../db');
  const { isLegacyDomainInstalled } = await import('../schema/core-schema');
  let legacy: boolean;
  try { legacy = await isLegacyDomainInstalled(getDb()); }
  finally { await closeDb(); }
  if (!legacy) {
    const { setupCoreAppData } = await import('./core-app-data-setup');
    const { config } = await import('../config');
    const target = new URL('postgres://localhost');
    target.hostname=config.db.host; target.port=String(config.db.port); target.pathname='/'+config.db.database;
    target.username=config.db.user; target.password=config.db.password;
    Object.assign(process.env,await setupCoreAppData('/run/nstack',target.toString()));
    // The generic installer creates no application registration, release manifest
    // or domain defaults. Its durable UUID makes an interrupted create retryable.
    const marker = '/run/nstack/core-workspace-initialized.json';
    await writeOnce(marker, JSON.stringify({ version: 1, workspace_id: crypto.randomUUID(), owner: process.env.ADMIN_NPUB }));
    const saved = JSON.parse(await readFile(marker, 'utf8'));
    if (saved.version !== 1 || saved.owner !== process.env.ADMIN_NPUB || typeof saved.workspace_id !== 'string') {
      throw new Error('Core workspace configuration changed; explicit recovery required');
    }
    await command(['bun', 'run', 'src/scripts/setup-core-workspace.ts', saved.workspace_id]);
  } else {
  const marker = '/run/nstack/workspace-initialized.json';
  const expected = JSON.stringify({ owner: process.env.ADMIN_NPUB, app: process.env.FD_PG_APP_NPUB });
  let prior: string | null = null;
  try { prior = await readFile(marker, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (prior !== null && prior !== expected) throw new Error('Fresh workspace configuration changed; explicit adoption required');
  if (prior === null) {
    await command(['bun', 'run', 'src/scripts/setup-flightdeck-pg-workspace.ts']);
    await writeOnce(marker, expected);
  }
  if (process.env.NSTACK_FRESH_APP_DATA === 'true') {
    await command(['bun', 'run', 'src/installation/caprover-app-data-setup.ts']);
    const { loadCaproverAppData, caproverPlatformUrl } = await import('./caprover-app-data-setup');
    Object.assign(process.env, await loadCaproverAppData('/run/nstack', caproverPlatformUrl()));
  }
  }
  // index sees the provided in-process identity and never writes /app/.env.
  await command(['bun', 'run', 'src/index.ts']);
}

if (import.meta.main) await startCaproverApi();
