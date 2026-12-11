// Server-visible canary scan for one run. Read-only against run-owned resources only:
//   - Postgres: pg_dump and the raw PGDATA directory (dead tuples survive in pages) of the run container;
//   - storage: every object read back through the S3 API with the run's app credentials (SeaweedFS may
//     compress on disk, so the API view is authoritative), plus the raw volume as a second view;
//   - relay database, run container logs and host-side run logs (Tower, migrations, web servers);
//   - milestone 2 only: Autopilot data/temp directories, broker/sidecar/model logs and the model
//     filesystem (verified read-only, or recorded not_scanned).
// A container is touched only when its recorded ID, exact name and run label all match.
//
// Truthfulness: every expected source is listed with a status. A required source that could not be
// read (missing container, non-zero exit, timeout) makes the scan incomplete, and callers must fail.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { S3Client } from 'bun';
import { RUN_LABEL, type RunConfig, type RunResources, type RunSecrets } from '../lib';
import { encodedForms, type CanaryHit, type CanaryScanner } from './canaries';

type Exec = { code: number; out: Uint8Array; err: string; timedOut: boolean };
async function exec(cmd: string[], timeoutMs = 300_000): Promise<Exec> {
  const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill('SIGTERM'); }, timeoutMs);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { code, out: new Uint8Array(out), err, timedOut };
}

export async function ownedContainerId(runId: string, state: RunResources, name: string): Promise<string | null> {
  const id = state.containers[name];
  if (!id) return null;
  const inspect = await exec(['docker', 'inspect', '--format', `{{.Id}}\t{{.Name}}\t{{index .Config.Labels "${RUN_LABEL}"}}`, id], 30_000);
  if (inspect.code !== 0) return null;
  const [liveId, liveName, label] = Buffer.from(inspect.out).toString().trim().split('\t');
  return liveId === id && liveName === `/${name}` && label === runId ? id : null;
}

export type SourceStatus = 'ok' | 'failed' | 'not_applicable' | 'not_scanned';
export type SourceRow = { source: string; required: boolean; status: SourceStatus; bytes: number; note?: string };
export type ScanReport = {
  at: string;
  milestone: 1 | 2;
  sources: SourceRow[];
  /** Server-visible or persistent sinks: any hit fails the run. */
  hits: CanaryHit[];
  /** Hits on a verified tmpfs path agreed as the milestone-2 executor scratch area; reported, not failed. */
  transientHits: CanaryHit[];
  /** Required sources that were not read successfully. Non-empty means the scan proves nothing about them. */
  incompleteRequired: string[];
  /** Plaintext key-bag / recovery markers found server-side (must be empty). */
  markerHits: { marker: string; source: string }[];
};

/** Markers of plaintext key material or recovery payloads; none may appear in any server-visible store. */
export const KEY_MARKERS: readonly string[] = ['nstack-key-bag', 'key_b64url', 'nstack-recovery-v1'];

// Same encodings as the canary scanner: raw/JSON/URL/hex (case-insensitive) and base64/base64url at all
// three byte alignments, so a marker inside a larger encoded payload (e.g. base64 JSON) is still found.
const MARKER_FORMS = KEY_MARKERS.map((marker) => ({ marker, forms: encodedForms(marker) }));

export function keyMarkerHits(source: string, content: string | Uint8Array): { marker: string; source: string }[] {
  const text = typeof content === 'string' ? content : Buffer.from(content).toString('latin1');
  const lower = text.toLowerCase();
  return MARKER_FORMS.filter(({ forms }) => forms.some((f) => (f.base64 ? text : lower).includes(f.text))).map(({ marker }) => ({ marker, source }));
}

/** Pure: required sources that did not end `ok`. */
export function incompleteRequired(rows: readonly SourceRow[]): string[] {
  return rows.filter((row) => row.required && row.status !== 'ok').map((row) => `${row.source} (${row.status}${row.note ? `: ${row.note}` : ''})`);
}

/** Pure: a hit is transient only in milestone 2, on an agreed executor path that docker reports as tmpfs. */
export function isTransientHit(source: string, milestone: 1 | 2, agreed: readonly { container: string; path: string }[], verifiedTmpfs: ReadonlySet<string>): boolean {
  if (milestone !== 2) return false;
  return agreed.some(({ container, path }) => source === `${container}:${path}` && verifiedTmpfs.has(`${container}:${path}`));
}

export type ScanOptions = {
  runDir: string; config: RunConfig; secrets: RunSecrets; state: RunResources; scanner: CanaryScanner;
  milestone: 1 | 2;
  /** Executor scratch paths agreed for milestone 2 (none are agreed yet). */
  transientPaths?: readonly { container: string; path: string }[];
};

export async function scanServerSide(options: ScanOptions): Promise<ScanReport> {
  const { config, secrets, state, scanner, milestone } = options;
  const agreed = options.transientPaths ?? [];
  const n = config.names;
  const report: ScanReport = { at: new Date().toISOString(), milestone, sources: [], hits: [], transientHits: [], incompleteRequired: [], markerHits: [] };
  const verifiedTmpfs = new Set<string>();
  const ok = (source: string, required: boolean, content: Uint8Array | string, note?: string) => {
    report.sources.push({ source, required, status: 'ok', bytes: typeof content === 'string' ? content.length : content.byteLength, note });
    for (const hit of scanner.scan(source, content)) (isTransientHit(source, milestone, agreed, verifiedTmpfs) ? report.transientHits : report.hits).push(hit);
    report.markerHits.push(...keyMarkerHits(source, content));
  };
  const mark = (source: string, required: boolean, status: Exclude<SourceStatus, 'ok'>, note: string) => report.sources.push({ source, required, status, bytes: 0, note });
  const execFailure = (result: Exec) => (result.timedOut ? 'timed out (possibly truncated)' : `exit ${result.code}: ${result.err.trim().slice(0, 160)}`);
  const containerId = async (name: string) => ownedContainerId(config.runId, state, name);

  // ---- Postgres ----
  const pg = await containerId(n.postgres);
  if (!pg) {
    mark('postgres:pg_dump', true, 'failed', 'run container not found or not owned');
    mark('postgres:PGDATA', true, 'failed', 'run container not found or not owned');
  } else {
    const dump = await exec(['docker', 'exec', pg, 'pg_dump', '-U', n.database, '-d', n.database, '--no-owner']);
    if (dump.code === 0 && !dump.timedOut) ok('postgres:pg_dump', true, dump.out); else mark('postgres:pg_dump', true, 'failed', execFailure(dump));
    const pgdata = await exec(['docker', 'cp', `${pg}:/var/lib/postgresql/data`, '-']);
    if (pgdata.code === 0 && !pgdata.timedOut) ok('postgres:PGDATA', true, pgdata.out, 'raw pages incl. dead tuples and WAL'); else mark('postgres:PGDATA', true, 'failed', execFailure(pgdata));
  }

  // ---- Storage through the API ----
  try {
    const s3 = new S3Client({ endpoint: config.urls.s3, bucket: n.bucket, accessKeyId: secrets.s3AppAccessKey, secretAccessKey: secrets.s3AppSecretKey, region: 'us-east-1' });
    let token: string | undefined;
    let objects = 0;
    let bytes = 0;
    do {
      const page = await s3.list({ continuationToken: token, maxKeys: 1000 });
      for (const item of page.contents ?? []) {
        const body = new Uint8Array(await s3.file(item.key).arrayBuffer());
        bytes += body.byteLength;
        for (const hit of scanner.scan(`s3:${item.key}`, body)) report.hits.push(hit);
        report.markerHits.push(...keyMarkerHits(`s3:${item.key}`, body));
        objects += 1;
      }
      token = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (token);
    report.sources.push({ source: 's3:api-objects', required: true, status: 'ok', bytes, note: `${objects} objects` });
  } catch (error) {
    mark('s3:api-objects', true, 'failed', (error as Error).message.slice(0, 200));
  }

  // ---- Container filesystems (uncompressed tar via docker cp) ----
  const dirs: { name: string; path: string; required: boolean; m2Only?: true }[] = [
    { name: n.s3, path: '/data', required: true },
    { name: n.relay, path: '/usr/src/app/db', required: true },
    { name: n.autopilot, path: '/app/data', required: true, m2Only: true },
    { name: n.autopilot, path: '/tmp', required: true, m2Only: true },
  ];
  for (const dir of dirs) {
    const source = `${dir.name}:${dir.path}`;
    if (dir.m2Only && milestone === 1) { mark(source, false, 'not_applicable', 'bot not part of milestone 1'); continue; }
    const id = await containerId(dir.name);
    if (!id) { mark(source, dir.required, 'failed', 'container not running or not owned'); continue; }
    if (agreed.some((a) => a.container === dir.name && a.path === dir.path) && await isTmpfs(id, dir.path)) verifiedTmpfs.add(source);
    const tar = await exec(['docker', 'cp', `${id}:${dir.path}`, '-']);
    if (tar.code === 0 && !tar.timedOut) ok(source, dir.required, tar.out); else mark(source, dir.required, 'failed', execFailure(tar));
  }

  // ---- Container logs ----
  const logs: { name: string; m2Only?: true }[] = [
    { name: n.postgres }, { name: n.s3 }, { name: n.relay },
    { name: n.autopilot, m2Only: true }, { name: n.broker, m2Only: true }, { name: n.forwarder, m2Only: true }, { name: n.model, m2Only: true },
  ];
  for (const entry of logs) {
    const source = `logs:${entry.name}`;
    if (entry.m2Only && milestone === 1) { mark(source, false, 'not_applicable', 'bot not part of milestone 1'); continue; }
    if (entry.name === n.model && !config.model) { mark(source, false, 'not_applicable', 'no model container configured'); continue; }
    const id = await containerId(entry.name);
    if (!id) { mark(source, true, 'failed', 'container not running or not owned'); continue; }
    const result = await exec(['docker', 'logs', id]);
    if (result.code === 0 && !result.timedOut) ok(source, true, `${Buffer.from(result.out).toString('latin1')}\n${result.err}`);
    else mark(source, true, 'failed', execFailure(result));
  }

  // ---- Model filesystem: no persistent writable path may hold prompts or caches ----
  if (milestone === 1 || !config.model) mark('model:filesystem', false, 'not_applicable', 'no model filesystem in this scan');
  else {
    const id = await containerId(n.model);
    const verdict = id ? await modelFilesystemReadOnly(id) : 'model container not running or not owned';
    if (verdict === true) report.sources.push({ source: 'model:filesystem', required: true, status: 'ok', bytes: 0, note: 'read-only rootfs and read-only mounts verified; no persistent prompt or slot cache possible' });
    else mark('model:filesystem', true, 'not_scanned', verdict);
  }

  // ---- Host-side run logs ----
  const hostLogs: { file: string; required: boolean }[] = [
    { file: 'tower.log', required: true }, { file: 'migrations.log', required: true },
    { file: 'webA.log', required: true }, { file: 'webB.log', required: true }, { file: 'storage-init.log', required: false },
  ];
  for (const { file, required } of hostLogs) {
    const path = join(options.runDir, 'logs', file);
    if (existsSync(path) && statSync(path).isFile()) ok(`host-log:${file}`, required, readFileSync(path));
    else mark(`host-log:${file}`, required, 'failed', 'missing');
  }

  report.incompleteRequired = incompleteRequired(report.sources);
  return report;
}

async function inspectJson(id: string): Promise<{ HostConfig?: { ReadonlyRootfs?: boolean; Tmpfs?: Record<string, string> }; Mounts?: { Destination: string; Type: string; RW: boolean }[] } | null> {
  const result = await exec(['docker', 'inspect', id], 30_000);
  if (result.code !== 0) return null;
  return (JSON.parse(Buffer.from(result.out).toString()) as unknown[])[0] as never;
}

async function isTmpfs(id: string, path: string): Promise<boolean> {
  const info = await inspectJson(id);
  if (!info) return false;
  return Boolean(info.HostConfig?.Tmpfs && path in info.HostConfig.Tmpfs) || Boolean(info.Mounts?.some((m) => m.Destination === path && m.Type === 'tmpfs'));
}

/** True when the model container cannot persist anything: read-only rootfs and only read-only non-tmpfs mounts. */
async function modelFilesystemReadOnly(id: string): Promise<true | string> {
  const info = await inspectJson(id);
  if (!info) return 'docker inspect failed';
  if (info.HostConfig?.ReadonlyRootfs !== true) return 'root filesystem is writable; not scanned';
  const writable = (info.Mounts ?? []).filter((m) => m.RW && m.Type !== 'tmpfs').map((m) => m.Destination);
  if (writable.length) return `writable persistent mounts not scanned: ${writable.join(', ')}`;
  return true;
}
