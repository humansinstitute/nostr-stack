// Harness 57: narrow classification of the app's routine record-sync acknowledgement inside F.1's strict no-write window.
// Contract (Tower src/routes/flightdeck-pg.ts record-sync routes, src/services/flightdeck-record-delta.ts, flightdeck-record-checkpoints.ts;
// web src/pg-record-delta.js:603): a protocol-v2 page GET /record-sync?protocol_version=2&client_id=<c> returns next_cursor (UUID) and
// checkpoint_revision; the client then POSTs /record-sync/clients/<c>/ack?protocol_version=2 with exactly {cursor: next_cursor,
// expected_revision: checkpoint_revision}. An ack is excluded ONLY if it echoes an observed, untampered, earlier 200 page of the same
// client in the same workspace. Pure judgement; the page observer keeps cursor/revision values in memory only (never logged).
import type { BrowserContext, Response } from 'playwright';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REVISION = /^(0|[1-9][0-9]{0,18})$/;

/** One observed record-sync page (in memory). */
export type SyncPage = { at: string; workspaceId: string; clientId: string; status: number; nextCursor: string; checkpointRevision: string; itemCount: number; originalRecordDelivered: boolean; tampered: boolean };
export type SyncWrite = { at: string; method: string; url: string; body: string | null };
export type AckContext = { workspaceId: string; clientsSeenBeforeWindow: ReadonlySet<string>; forbiddenIds: ReadonlySet<string>; pages: readonly SyncPage[] };
export type AckJudgement = { excluded: boolean; reason: string };

export const recordSyncPagePath = (workspaceId: string) => `/api/v4/flightdeck-pg/workspaces/${workspaceId}/record-sync`;

/** Excludes a write only if it is the exact routine ack of an observed untampered page; anything else is not excluded (fails the window). */
export function classifySyncAck(write: SyncWrite, ctx: AckContext): AckJudgement {
  if (write.method !== 'POST') return { excluded: false, reason: 'not-post' };
  let url: URL;
  try { url = new URL(write.url); } catch { return { excluded: false, reason: 'unparseable-url' }; }
  const m = new RegExp(`^${recordSyncPagePath(ctx.workspaceId)}/clients/([^/]+)/ack$`).exec(url.pathname);
  if (!m) return { excluded: false, reason: 'not-record-sync-ack-of-this-workspace' };
  const clientId = m[1]!;
  if (!UUID.test(clientId) || !ctx.clientsSeenBeforeWindow.has(clientId)) return { excluded: false, reason: 'unknown-client' };
  if ([...url.searchParams].length !== 1 || url.searchParams.get('protocol_version') !== '2') return { excluded: false, reason: 'unexpected-query' };
  let body: unknown;
  try { body = JSON.parse(write.body ?? ''); } catch { return { excluded: false, reason: 'body-not-json' }; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { excluded: false, reason: 'body-not-object' };
  const keys = Object.keys(body).sort();
  if (keys.length !== 2 || keys[0] !== 'cursor' || keys[1] !== 'expected_revision') return { excluded: false, reason: 'body-keys' };
  const { cursor, expected_revision: revision } = body as { cursor: unknown; expected_revision: unknown };
  if (typeof cursor !== 'string' || !UUID.test(cursor) || ctx.forbiddenIds.has(cursor.toLowerCase())) return { excluded: false, reason: 'cursor-shape' };
  if (typeof revision !== 'string' || !REVISION.test(revision) || Number(revision) > Number.MAX_SAFE_INTEGER) return { excluded: false, reason: 'revision-shape' };
  const parent = ctx.pages.find((p) => p.status === 200 && !p.tampered && p.workspaceId === ctx.workspaceId && p.clientId === clientId && p.at <= write.at && p.nextCursor === cursor);
  if (!parent) return { excluded: false, reason: 'no-observed-untampered-parent-page' };
  if (parent.checkpointRevision !== revision) return { excluded: false, reason: 'revision-mismatch' };
  return { excluded: true, reason: 'routine-ack-of-observed-untampered-page' };
}

/**
 * Observes record-sync page responses of one workspace on a browser context. Keeps only metadata in memory (cursor/revision for matching,
 * item count, whether the given record id was delivered). drain() awaits pending body parses before any judgement (no async race).
 */
export function observeSyncPages(context: BrowserContext, workspaceId: string, recordId: string, isTampered: (url: string) => boolean) {
  const pages: SyncPage[] = [];
  const pending = new Set<Promise<void>>();
  const path = recordSyncPagePath(workspaceId);
  const handler = (response: Response) => {
    const request = response.request();
    let url: URL;
    try { url = new URL(response.url()); } catch { return; }
    if (request.method() !== 'GET' || url.pathname !== path) return;
    const at = new Date().toISOString();
    const job = response.json().then((page: any) => {
      const changes: any[] = Array.isArray(page?.changes) ? page.changes : [];
      pages.push({ at, workspaceId, clientId: String(url.searchParams.get('client_id') ?? ''), status: response.status(),
        nextCursor: String(page?.next_cursor ?? ''), checkpointRevision: String(page?.checkpoint_revision ?? ''), itemCount: changes.length,
        originalRecordDelivered: changes.some((c) => String(c?.id ?? '') === recordId), tampered: isTampered(response.url()) });
    }, () => {
      pages.push({ at, workspaceId, clientId: String(url.searchParams.get('client_id') ?? ''), status: response.status(), nextCursor: '', checkpointRevision: '', itemCount: 0, originalRecordDelivered: false, tampered: isTampered(response.url()) });
    }).finally(() => { pending.delete(job); });
    pending.add(job);
  };
  context.on('response', handler);
  return {
    pages,
    drain: async () => { while (pending.size) await Promise.allSettled([...pending]); },
    stop: () => { context.off('response', handler); },
  };
}
