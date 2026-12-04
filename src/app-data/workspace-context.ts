import { AppDbError } from '../services/app-db';

/** PostgreSQL UUID identity is case-insensitive. Internal lock, receipt and schema
 * keys must share that identity. This runs after HTTP authentication and never
 * rewrites the request URL or the NIP-98 event being verified. */
export function canonicalWorkspaceId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)) {
    throw new AppDbError('bad_workspace', 400, 'bad_workspace');
  }
  return value.toLowerCase();
}
/** Keep the request-scoped context shared with transaction callbacks canonical. */
export function normalizeWorkspaceContext(ctx: {workspace: string}): void {
  ctx.workspace = canonicalWorkspaceId(ctx.workspace);
}
