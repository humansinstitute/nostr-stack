import type { Context, MiddlewareHandler } from 'hono';
import { requireNip98AuthResolved } from '../auth';
import { config } from '../config';
import { getDb } from '../db';
import { buildFlightDeckPgIdentity, resolveFlightDeckPgRequestContext } from '../services/flightdeck-pg-api';
import { isE1EncryptedWorkspace } from '../services/workspace-e1-presence';

// Fail-closed route policy for E1 encrypted workspaces.
//
// Registered at app level ahead of every router that takes a workspace id, so no
// sub-router can serve an encrypted workspace before this check. The workspace id is
// canonicalised through the same `uuid` cast handlers use: upper-case, braced or
// unhyphenated spellings resolve to the same workspace and get the same policy.
//
// Encrypted workspaces accept only the mutating routes listed here. Every other
// mutating route, including routes added later, is refused with 409
// unsupported_crypto_capability. Reads stay available except server-side search.

type DbClient = ReturnType<typeof getDb>;

const ID = '[^/]+';
const FLIGHT_DECK_PG_E1_WRITE_ALLOWLIST: ReadonlyArray<readonly [string, RegExp]> = [
  // E1 content writes (signed M + ciphertext; plaintext fields rejected by the handlers)
  ['POST', new RegExp(`^/channels/${ID}/(messages|docs|tasks)$`)],
  ['PATCH', new RegExp(`^/(messages|docs|tasks)/${ID}$`)],
  // E1 governance and instructions
  ['POST', /^\/encryption\/(policy|invite-anchors|recipient-proofs|grants|instructions)$/],
  // Binary E1 document body upload (exact neutral metadata enforced by the handler)
  ['POST', /^\/storage\/prepare$/],
  // Structure with neutral names enforced by the handlers
  ['POST', /^\/scopes$/],
  ['POST', new RegExp(`^/scopes/${ID}/channels$`)],
  // Document edit leases (entity ids and protocol only)
  ['POST', /^\/edit-leases\/acquire$/],
  ['POST', new RegExp(`^/edit-leases/${ID}/(renew|release)$`)],
  // Membership and access control (ids, roles and permissions)
  ['POST', /^\/members$/],
  ['POST', new RegExp(`^/members/${ID}/(removal-preview|remove)$`)],
  ['PUT', new RegExp(`^/members/${ID}/agent-manager$`)],
  ['POST', new RegExp(`^/groups/${ID}/members$`)],
  ['DELETE', new RegExp(`^/groups/${ID}/members/${ID}$`)],
  ['POST', new RegExp(`^/channels/${ID}/grants$`)],
  ['PUT', new RegExp(`^/channels/${ID}/grants/${ID}/${ID}$`)],
  ['PUT', new RegExp(`^/scopes/${ID}/grants$`)],
  ['POST', new RegExp(`^/agents/${ID}/rotate-identity$`)],
  // Record-sync checkpoint metadata (handlers: UUID client/cursor, decimal revisions, family enum;
  // nothing client-supplied is stored verbatim). Exact routes only.
  ['POST', new RegExp(`^/record-sync/clients/${ID}$`)],
  ['DELETE', new RegExp(`^/record-sync/clients/${ID}$`)],
  ['POST', new RegExp(`^/record-sync/clients/${ID}/(ack|adoption)$`)],
  ['POST', /^\/record-sync\/repair$/],
  // Read markers (versions only)
  ['PUT', new RegExp(`^/resource-view-states/${ID}/${ID}(/inbox)?$`)],
  ['POST', /^\/resource-view-states\/mark-viewed$/],
];

const FLIGHT_DECK_PG_E1_READ_DENYLIST: ReadonlyArray<RegExp> = [/^\/search$/];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export type E1RouteSurface = 'flightdeck-pg' | 'other';

/** True when the route may run against an encrypted workspace. `relPath` is relative to the workspace root. */
export function isE1AllowedWorkspaceRoute(surface: E1RouteSurface, method: string, relPath: string): boolean {
  const m = method.toUpperCase();
  if (READ_METHODS.has(m)) {
    if (m === 'OPTIONS') return true;
    return surface !== 'flightdeck-pg' || !FLIGHT_DECK_PG_E1_READ_DENYLIST.some((pattern) => pattern.test(relPath));
  }
  if (surface !== 'flightdeck-pg') return false;
  return FLIGHT_DECK_PG_E1_WRITE_ALLOWLIST.some(([allowedMethod, pattern]) => allowedMethod === m && pattern.test(relPath));
}

/** True when the route can be decided without a database lookup (an allowed read). */
function needsWorkspaceLookup(surface: E1RouteSurface, method: string, relPath: string): boolean {
  const m = method.toUpperCase();
  if (!READ_METHODS.has(m)) return true;
  return surface === 'flightdeck-pg' && FLIGHT_DECK_PG_E1_READ_DENYLIST.some((pattern) => pattern.test(relPath));
}

/**
 * Resolves any spelling Postgres accepts for a workspace UUID to the stored workspace and
 * its encryption mode. Returns null for unknown or non-UUID ids (handlers reject those).
 */
export async function resolveCanonicalE1Workspace(
  rawWorkspaceId: string,
  sql: DbClient = getDb(),
): Promise<{ id: string; encrypted: boolean } | null> {
  if (!rawWorkspaceId || rawWorkspaceId.length > 64) return null;
  try {
    const [row] = await sql<{ id: string }[]>`
      SELECT id::text AS id FROM flightdeck_pg_workspaces WHERE id = ${rawWorkspaceId}::uuid LIMIT 1
    `;
    return row ? { id: row.id, encrypted: await isE1EncryptedWorkspace(row.id, sql) } : null;
  } catch (error) {
    // invalid_text_representation: not a UUID in any accepted spelling
    if (error && typeof error === 'object' && (error as { code?: unknown }).code === '22P02') return null;
    throw error;
  }
}

/** Path below `/workspaces/<id>` split by segment, so percent-encoding or id spelling cannot shift it. */
function workspaceRelativePath(path: string, marker: string): string | null {
  const start = path.indexOf(marker);
  if (start < 0) return null;
  const rest = path.slice(start + marker.length);
  const slash = rest.indexOf('/');
  return slash < 0 ? '' : rest.slice(slash);
}

async function refuse(c: Context, workspaceId: string) {
  // Do not reveal the workspace mode to non-members: answer exactly as the handlers would.
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const context = await resolveFlightDeckPgRequestContext({ workspaceId, actorNpub: auth.userNpub });
  const identity = buildFlightDeckPgIdentity(context.workspace, context.workspace?.app_npub ?? config.flightDeck.appNpub);
  if (!context.workspace) {
    return c.json({ error: 'Flight Deck PG workspace not found', code: 'workspace_not_found', status: 404, identity }, 404);
  }
  if (!context.actor || !context.membership) {
    return c.json({
      error: 'Actor is not a member of this Flight Deck PG workspace',
      code: 'workspace_membership_required',
      status: 403,
      identity,
    }, 403);
  }
  return c.json({
    error: 'This operation is not supported for E1 encrypted workspaces in the current pilot',
    code: 'unsupported_crypto_capability',
    status: 409,
    identity,
  }, 409);
}

export function encryptedWorkspaceRouteGuard(surface: E1RouteSurface, marker: string): MiddlewareHandler {
  return async (c, next) => {
    const relPath = workspaceRelativePath(c.req.path, marker);
    if (relPath === null || !needsWorkspaceLookup(surface, c.req.method, relPath)) return next();
    const workspace = await resolveCanonicalE1Workspace(c.req.param('workspaceId') ?? '');
    if (!workspace || !workspace.encrypted) return next();
    if (isE1AllowedWorkspaceRoute(surface, c.req.method, relPath)) return next();
    return refuse(c, workspace.id);
  };
}
