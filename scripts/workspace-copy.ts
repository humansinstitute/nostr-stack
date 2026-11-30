/**
 * Operator tool: copy a Flight Deck PG workspace into a new, separately owned workspace (test copy / migration rehearsal).
 *
 *   bun scripts/workspace-copy.ts dry-run  --source <uuid> --name Winns [--owner <npub>] [--owner-only [--include-member <npub>]...] [--report <file>]
 *   bun scripts/workspace-copy.ts run      (same arguments; commits)
 *   bun scripts/workspace-copy.ts rollback --dest <uuid>
 *
 * Reads the source in one repeatable-read snapshot, writes only destination rows, copies object bytes (never shares them),
 * and rolls everything back on any verification failure. Requires a database role that may set session_replication_role.
 */
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import postgres from 'postgres';
import { getStorageBucket } from '../src/services/storage';
import { copyWorkspace, rollbackWorkspaceCopy, type BlobStore } from '../src/workspace-copy/engine';

function args(name: string): string[] {
  const out: string[] = [];
  Bun.argv.forEach((arg, i) => {
    if (arg === `--${name}` && Bun.argv[i + 1]) out.push(Bun.argv[i + 1]);
    else if (arg.startsWith(`--${name}=`)) out.push(arg.slice(name.length + 3));
  });
  return out;
}

/** Directory-backed target for rehearsals, so no bytes are written to shared object storage. */
export function dirBlobStore(root: string): BlobStore {
  const file = (path: string) => join(root, path.replaceAll('..', '_'));
  return {
    async stat(path) { try { return { size: statSync(file(path)).size }; } catch { return null; } },
    async read(path) { try { return new Uint8Array(readFileSync(file(path))); } catch { return null; } },
    async write(path, bytes) { mkdirSync(dirname(file(path)), { recursive: true }); writeFileSync(file(path), bytes); },
    async delete(path) { rmSync(file(path), { force: true }); },
  };
}

/**
 * Object storage for one side. `WORKSPACE_COPY_<SIDE>_S3_{ENDPOINT,ACCESS_KEY,SECRET_KEY,BUCKET,REGION}` select an explicit store
 * (needed when source and destination are different NStack instances); otherwise the process's own STORAGE_S3_* store is used.
 */
export function s3BlobStore(side: 'SOURCE' | 'DEST' = 'SOURCE'): BlobStore {
  const prefix = `WORKSPACE_COPY_${side}_S3_`;
  const bucket = process.env[`${prefix}ENDPOINT`]
    ? new Bun.S3Client({
      accessKeyId: process.env[`${prefix}ACCESS_KEY`], secretAccessKey: process.env[`${prefix}SECRET_KEY`],
      bucket: process.env[`${prefix}BUCKET`] || 'superbased-storage', region: process.env[`${prefix}REGION`] || 'us-east-1',
      endpoint: process.env[`${prefix}ENDPOINT`], virtualHostedStyle: false,
    })
    : getStorageBucket();
  return {
    async stat(path) {
      try { const s = await bucket.file(path).stat(); return { size: s.size }; } catch { return null; }
    },
    async read(path) {
      try { return new Uint8Array(await bucket.file(path).arrayBuffer()); } catch { return null; }
    },
    async write(path, bytes, contentType) { await bucket.file(path).write(bytes, { type: contentType }); },
    async delete(path) { await bucket.file(path).delete(); },
  };
}

const command = Bun.argv[2];
const targetDir = args('blob-target-dir')[0];
const targetBlobs = () => (targetDir ? dirBlobStore(targetDir) : s3BlobStore('DEST'));

/** Source and destination are explicit URLs so a rehearsal can never be pointed at the wrong database by ambient env. */
function connect(name: 'source' | 'dest') {
  const url = process.env[name === 'source' ? 'WORKSPACE_COPY_SOURCE_URL' : 'WORKSPACE_COPY_DEST_URL'];
  if (!url) throw new Error(`set WORKSPACE_COPY_${name === 'source' ? 'SOURCE' : 'DEST'}_URL`);
  return postgres(url, { max: 2, onnotice: () => {} });
}

const sourceDb = command === 'rollback' ? null : connect('source');
const destDb = connect('dest');
try {
  if (command === 'rollback') {
    const dest = args('dest')[0];
    if (!dest) throw new Error('--dest required');
    console.log(JSON.stringify(await rollbackWorkspaceCopy(destDb, dest, targetBlobs()), null, 2));
  } else if (command === 'dry-run' || command === 'run') {
    const source = args('source')[0];
    const name = args('name')[0];
    if (!source || !name) throw new Error('--source and --name required');
    if (Bun.argv.includes('--preserve-entity-ids')) {
      // Preserved ids rebuild the same object keys: they must never land in (and later be rolled back from) the source's own store.
      const side = (n: string) => `${process.env[`WORKSPACE_COPY_${n}_S3_ENDPOINT`] ?? ''}|${process.env[`WORKSPACE_COPY_${n}_S3_BUCKET`] ?? ''}`;
      if (!targetDir && (!process.env.WORKSPACE_COPY_DEST_S3_ENDPOINT || side('SOURCE') === side('DEST'))) {
        throw new Error('--preserve-entity-ids needs a destination object store (WORKSPACE_COPY_DEST_S3_*) different from the source store');
      }
    }
    const report = await copyWorkspace(sourceDb!, destDb, {
      sourceWorkspaceId: source, destName: name, destOwnerNpub: args('owner')[0],
      members: Bun.argv.includes('--owner-only') ? 'listed' : 'all', includeMemberNpubs: args('include-member'), sourceBlobs: s3BlobStore('SOURCE'), targetBlobs: targetBlobs(),
      preserveEntityIds: Bun.argv.includes('--preserve-entity-ids'), destTowerServiceNpub: process.env.WORKSPACE_COPY_DEST_TOWER_SERVICE_NPUB || undefined,
      dryRun: command === 'dry-run', allowMissingDestinationTables: args('allow-missing-table'), excludeTables: args('exclude-table'),
      log: (m) => console.error(m),
    });
    const file = args('report')[0];
    if (file) writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, tables: report.tables.map((t) => `${t.table.replace('public.flightdeck_pg_', '')}: staged ${t.staged_rows} → ${t.destination_rows} (verified ${t.verified_rows}, mismatched ${t.mismatched_rows}, missing ${t.missing_rows}, closure -${t.removed_by_closure})`) }, null, 2));
    if (report.failures.length) process.exitCode = 2;
  } else {
    throw new Error('usage: workspace-copy.ts dry-run|run|rollback ...');
  }
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
} finally {
  await sourceDb?.end();
  await destDb.end();
}
