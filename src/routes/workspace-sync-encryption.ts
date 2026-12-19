import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getEffectiveRequestUrl, requireNip98AuthResolved } from '../auth';
import { config } from '../config';
import { getDb } from '../db';
import { SYNC_ENC_CAPABILITY, SyncEncError } from '../crypto/sync-encryption';
import {
  buildFlightDeckPgIdentity,
  resolveFlightDeckPgRequestContext,
} from '../services/flightdeck-pg-api';
import { authorizeFlightDeckPgOperation } from '../services/flightdeck-pg-authorization';
import {
  createSyncEncryptedWorkspace,
  getSyncEncryptionStateFor,
  parseEpoch,
  parseKeyList,
  publishSyncEncryptionKeys,
  rejectSyncPlaintextFields,
  requireSyncEnvelope,
  resolveSyncEncState,
  rotateSyncEncryption,
  serializeSyncEncSummary,
  validateSyncNeutralName,
} from '../services/workspace-sync-encryption';
import { matchSyncContentRule, rewriteSyncContentBody, SYNC_STRUCTURAL_WRITES, type SyncRewrite } from '../services/sync-enc-content';
import { assertSyncEncWriteAllowed } from '../services/workspace-sync-encryption';
import { createSyncInvite, listSyncProfiles, putSyncProfile, redeemSyncInvite, revokeSyncInvite } from '../services/workspace-sync-members';
import type { FlightDeckPgPermission } from '../types';

// Routes and fail-closed guard for workspace sync encryption v1.
// Contract: docs/contract/workspace-sync-encryption-v1.md. Independent of the frozen E1 routes.

export const workspaceSyncEncryptionRouter = new Hono();

/** Context key under which the guard stores the validated rewrite for the typed handler (see readJsonBody). */
export const SYNC_REWRITE_KEY = 'syncRewrite';
export function getSyncRewrite(c: Context): SyncRewrite | null {
  return ((c as unknown as { get: (key: string) => unknown }).get(SYNC_REWRITE_KEY) as SyncRewrite | undefined) ?? null;
}

const UUID_ANY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readJsonBody(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await c.req.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function syncEncErrorBody(error: unknown, identity?: unknown) {
  if (error instanceof SyncEncError) {
    return { status: error.status, body: { error: error.message, code: error.code, status: error.status, ...(identity ? { identity } : {}), ...error.extra } };
  }
  return null;
}

function respondError(c: Context, error: unknown, identity?: unknown) {
  const mapped = syncEncErrorBody(error, identity);
  if (mapped) return c.json(mapped.body, mapped.status as 400);
  console.error('[workspace-sync-encryption] unhandled error:', error instanceof Error ? error.message : String(error));
  return c.json({ error: 'Internal error', code: 'internal_error', status: 500 }, 500);
}

async function requireMember(c: Context, actorNpub: string) {
  const workspaceId = c.req.param('workspaceId') ?? '';
  if (!UUID_ANY_RE.test(workspaceId)) {
    return { response: c.json({ error: 'Invalid workspace UUID', code: 'validation_error', status: 400 }, 400) };
  }
  const ctx = await resolveFlightDeckPgRequestContext({ workspaceId, actorNpub });
  const identity = buildFlightDeckPgIdentity(ctx.workspace, ctx.workspace?.app_npub ?? config.flightDeck.appNpub);
  if (!ctx.workspace) return { response: c.json({ error: 'Flight Deck PG workspace not found', code: 'workspace_not_found', status: 404, identity }, 404) };
  if (!ctx.actor || !ctx.membership) {
    return { response: c.json({ error: 'Actor is not a member of this Flight Deck PG workspace', code: 'workspace_membership_required', status: 403, identity }, 403) };
  }
  return { workspace: ctx.workspace, actor: ctx.actor, identity };
}

async function requirePermission(c: Context, workspace: { id: string; app_npub: string }, actorNpub: string, permission: FlightDeckPgPermission, identity: unknown) {
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub,
    appNpub: workspace.app_npub,
    workspaceId: workspace.id,
    permission,
    resource: { type: 'workspace' },
  });
  if (decision.allowed) return null;
  return c.json({ error: 'Actor does not have the required Flight Deck PG permission', code: 'permission_denied', status: 403, identity, reason: decision.reason, required_permission: permission }, 403);
}

// POST /workspaces/sync-encrypted: fresh workspace only. Creator key is wrapped client-side (self-wrap).
workspaceSyncEncryptionRouter.post('/workspaces/sync-encrypted', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400 }, 400);
  try {
    rejectSyncPlaintextFields(body, ['workspace_id', 'name', 'initial_scope_name', 'initial_channel_name', 'keys']);
    const result = await createSyncEncryptedWorkspace({
      workspaceId: String(body.workspace_id || ''),
      name: body.name,
      initialScopeName: body.initial_scope_name,
      initialChannelName: body.initial_channel_name,
      creatorNpub: auth.userNpub,
      keys: parseKeyList(body.keys),
      towerBaseUrl: getEffectiveRequestUrl(c.req.raw).origin,
    });
    const identity = buildFlightDeckPgIdentity(result.workspace, result.workspace.app_npub);
    const encryption = serializeSyncEncSummary(result.state);
    return c.json({
      identity,
      workspace_id: result.workspace.id,
      descriptor: {
        ...result.descriptor,
        capabilities: result.descriptor.capabilities.includes(SYNC_ENC_CAPABILITY as never)
          ? result.descriptor.capabilities
          : [...result.descriptor.capabilities, SYNC_ENC_CAPABILITY],
        encryption,
      },
      encryption,
      groups: result.groups,
      initial_scope_id: result.initial_scope_id,
      initial_channel_id: result.initial_channel_id,
      created: result.created,
      replayed: result.replayed,
    }, result.created ? 201 : 200);
  } catch (error) {
    return respondError(c, error);
  }
});

workspaceSyncEncryptionRouter.get('/workspaces/:workspaceId/sync-encryption', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const member = await requireMember(c, auth.userNpub);
  if ('response' in member) return member.response;
  c.header('Cache-Control', 'private, no-store');
  return c.json({ identity: member.identity, ...(await getSyncEncryptionStateFor(member.workspace.id, member.actor.id)) });
});

workspaceSyncEncryptionRouter.post('/workspaces/:workspaceId/sync-encryption/keys', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const member = await requireMember(c, auth.userNpub);
  if ('response' in member) return member.response;
  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400, identity: member.identity }, 400);
  try {
    rejectSyncPlaintextFields(body, ['epoch', 'keys']);
    const epoch = parseEpoch(body.epoch, 'epoch');
    const keys = parseKeyList(body.keys);
    // Wrapping only for yourself needs no permission; wrapping for others is the invite capability.
    const selfOnly = keys.every((key) => key.npub === auth.userNpub);
    if (!selfOnly) {
      const denied = await requirePermission(c, member.workspace, auth.userNpub, 'workspace.invite', member.identity);
      if (denied) return denied;
    }
    const stored = await publishSyncEncryptionKeys({ workspaceId: member.workspace.id, wrapperNpub: auth.userNpub, epoch, keys });
    return c.json({ identity: member.identity, epoch, stored });
  } catch (error) {
    return respondError(c, error, member.identity);
  }
});

workspaceSyncEncryptionRouter.post('/workspaces/:workspaceId/sync-encryption/rotate', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const member = await requireMember(c, auth.userNpub);
  if ('response' in member) return member.response;
  const denied = await requirePermission(c, member.workspace, auth.userNpub, 'workspace.manage', member.identity);
  if (denied) return denied;
  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400, identity: member.identity }, 400);
  try {
    rejectSyncPlaintextFields(body, ['expected_epoch', 'epoch', 'keys']);
    const state = await rotateSyncEncryption({
      workspaceId: member.workspace.id,
      wrapperNpub: auth.userNpub,
      expectedEpoch: parseEpoch(body.expected_epoch, 'expected_epoch'),
      epoch: parseEpoch(body.epoch, 'epoch'),
      keys: parseKeyList(body.keys),
    });
    return c.json({ identity: member.identity, encryption: serializeSyncEncSummary(state) });
  } catch (error) {
    return respondError(c, error, member.identity);
  }
});


// ---------------------------------------------------------------------------
// Encrypted member display names (per workspace; the global actor display name is never written)
// ---------------------------------------------------------------------------

workspaceSyncEncryptionRouter.get('/workspaces/:workspaceId/sync-encryption/profiles', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const member = await requireMember(c, auth.userNpub);
  if ('response' in member) return member.response;
  if (!await resolveSyncEncState(member.workspace.id)) return c.json({ error: 'workspace is not sync-encrypted', code: 'unsupported_crypto_capability', status: 409, identity: member.identity }, 409);
  c.header('Cache-Control', 'private, no-store');
  const profiles = await listSyncProfiles(member.workspace.id);
  return c.json({ identity: member.identity, profiles: profiles.map((row) => ({ actor_id: row.actor_id, npub: row.npub, enc: row.enc, row_version: row.row_version, updated_at: row.updated_at })) });
});

workspaceSyncEncryptionRouter.put('/workspaces/:workspaceId/sync-encryption/profiles/:actorId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const member = await requireMember(c, auth.userNpub);
  if ('response' in member) return member.response;
  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400, identity: member.identity }, 400);
  try {
    if (!await resolveSyncEncState(member.workspace.id)) throw new SyncEncError(409, 'unsupported_crypto_capability', 'workspace is not sync-encrypted');
    rejectSyncPlaintextFields(body, ['enc', 'row_version', 'expected_row_version']);
    const targetActorId = c.req.param('actorId') ?? '';
    if (!UUID_ANY_RE.test(targetActorId)) throw new SyncEncError(404, 'workspace_member_not_found', 'Workspace member not found');
    if (targetActorId !== member.actor.id) {
      const denied = await requirePermission(c, member.workspace, auth.userNpub, 'workspace.manage', member.identity);
      if (denied) return denied;
    }
    if (body.row_version !== undefined && body.expected_row_version !== undefined && body.row_version !== body.expected_row_version) {
      throw new SyncEncError(422, 'validation_error', 'row_version and expected_row_version must match when both are sent');
    }
    const rv = body.row_version ?? body.expected_row_version;
    if (rv !== undefined && (typeof rv !== 'number' || !Number.isInteger(rv) || rv < 1)) throw new SyncEncError(422, 'validation_error', 'row_version must be a positive integer');
    const row = await putSyncProfile({
      workspaceId: member.workspace.id, targetActorId, writerActorId: member.actor.id,
      envelope: requireSyncEnvelope(body), expectedRowVersion: (rv as number | undefined) ?? null,
    });
    return c.json({ identity: member.identity, profile: { actor_id: row.actor_id, npub: row.npub, enc: row.enc, row_version: row.row_version } });
  } catch (error) {
    return respondError(c, error, member.identity);
  }
});

// ---------------------------------------------------------------------------
// Confidential out-of-band invitation bindings (the invite secret never reaches the server)
// ---------------------------------------------------------------------------

workspaceSyncEncryptionRouter.post('/workspaces/:workspaceId/sync-encryption/invites', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const member = await requireMember(c, auth.userNpub);
  if ('response' in member) return member.response;
  const denied = await requirePermission(c, member.workspace, auth.userNpub, 'workspace.invite', member.identity);
  if (denied) return denied;
  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400, identity: member.identity }, 400);
  try {
    rejectSyncPlaintextFields(body, ['invite_id', 'wrap_pubkey', 'proof_pubkey', 'wraps', 'expires_at']);
    const created = await createSyncInvite({
      workspaceId: member.workspace.id, issuerActorId: member.actor.id, issuerNpub: auth.userNpub,
      inviteId: body.invite_id, wrapPubkey: body.wrap_pubkey, proofPubkey: body.proof_pubkey, wraps: body.wraps, expiresAt: body.expires_at,
    });
    return c.json({ identity: member.identity, invite: created }, 201);
  } catch (error) {
    return respondError(c, error, member.identity);
  }
});

workspaceSyncEncryptionRouter.post('/workspaces/:workspaceId/sync-encryption/invites/:inviteId/revoke', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const member = await requireMember(c, auth.userNpub);
  if ('response' in member) return member.response;
  try {
    const manage = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub, appNpub: member.workspace.app_npub, workspaceId: member.workspace.id, permission: 'workspace.manage', resource: { type: 'workspace' },
    });
    const result = await revokeSyncInvite({ workspaceId: member.workspace.id, inviteId: c.req.param('inviteId') ?? '', actorId: member.actor.id, canManage: manage.allowed });
    return c.json({ identity: member.identity, ...result });
  } catch (error) {
    return respondError(c, error, member.identity);
  }
});

// The redeemer is authenticated by NIP-98 but is usually not a member yet, so no membership is required here.
workspaceSyncEncryptionRouter.post('/workspaces/:workspaceId/sync-encryption/invites/:inviteId/redeem', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const workspaceId = c.req.param('workspaceId') ?? '';
  const generic = c.json({ error: 'invite not found or no longer valid', code: 'invite_not_found', status: 404 }, 404);
  if (!UUID_ANY_RE.test(workspaceId)) return generic;
  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400 }, 400);
  try {
    rejectSyncPlaintextFields(body, ['proof']);
    const ctx = await resolveFlightDeckPgRequestContext({ workspaceId, actorNpub: auth.userNpub });
    if (!ctx.workspace || !await resolveSyncEncState(ctx.workspace.id)) return generic;
    const [everyone] = await getDb()<{ id: string }[]>`SELECT id FROM flightdeck_pg_groups WHERE workspace_id = ${ctx.workspace.id} AND kind = 'system' AND name = 'Workspace' LIMIT 1`;
    const redeemed = await redeemSyncInvite({
      workspaceId: ctx.workspace.id, appNpub: ctx.workspace.app_npub, inviteId: c.req.param('inviteId') ?? '', redeemerNpub: auth.userNpub,
      proof: body.proof, workspaceGroupId: everyone?.id ?? null,
    });
    c.header('Cache-Control', 'private, no-store');
    return c.json({ identity: buildFlightDeckPgIdentity(ctx.workspace, ctx.workspace.app_npub), workspace_id: ctx.workspace.id, redemption: redeemed });
  } catch (error) {
    if (error instanceof SyncEncError && error.code === 'invalid_invite_proof') return generic;
    return respondError(c, error);
  }
});

// ---------------------------------------------------------------------------
// Fail-closed guard
// ---------------------------------------------------------------------------

const ID = '[^/]+';
const FLIGHT_DECK_SYNC_WRITE_ALLOWLIST: ReadonlyArray<readonly [string, RegExp]> = [
  // Content: handlers require an enc envelope and reject plaintext (body-checked below as well)
  ['POST', new RegExp(`^/channels/${ID}/messages$`)],
  ['PATCH', new RegExp(`^/messages/${ID}$`)],
  // Strict NIP-98 inbox operations. Content hydration remains unavailable.
  ['PUT', /^\/agent-notifications\/access-profile$/],
  ['DELETE', /^\/agent-notifications\/access-profile$/],
  ['POST', /^\/agent-notifications\/subscriptions$/],
  ['DELETE', new RegExp(`^/agent-notifications/subscriptions/${ID}$`)],
  ['POST', new RegExp(`^/agent-notifications/${ID}/ack$`)],
  // Key management
  ['POST', /^\/sync-encryption\/(keys|rotate|invites)$/],
  ['POST', new RegExp(`^/sync-encryption/invites/${ID}/(revoke|redeem)$`)],
  ['PUT', new RegExp(`^/sync-encryption/profiles/${ID}$`)],
  // Opaque blobs: exact neutral metadata enforced by the handler and storage routes
  ['POST', /^\/storage\/prepare$/],
  // Structure with neutral names (body-checked below)
  ['POST', /^\/scopes$/],
  ['POST', new RegExp(`^/scopes/${ID}/channels$`)],
  // Membership and access control (ids, roles, permissions)
  ['POST', /^\/members$/],
  ['POST', /^\/invites$/],
  ['POST', new RegExp(`^/members/${ID}/(removal-preview|remove)$`)],
  ['PUT', new RegExp(`^/members/${ID}/agent-manager$`)],
  ['POST', new RegExp(`^/groups/${ID}/members$`)],
  ['DELETE', new RegExp(`^/groups/${ID}/members/${ID}$`)],
  ['POST', new RegExp(`^/channels/${ID}/grants$`)],
  ['PUT', new RegExp(`^/channels/${ID}/grants/${ID}/${ID}$`)],
  ['PUT', new RegExp(`^/scopes/${ID}/grants$`)],
  ['POST', new RegExp(`^/agents/${ID}/rotate-identity$`)],
  // Record-sync checkpoint metadata and read markers (ids and versions only)
  ['POST', new RegExp(`^/record-sync/clients/${ID}$`)],
  ['DELETE', new RegExp(`^/record-sync/clients/${ID}$`)],
  ['POST', new RegExp(`^/record-sync/clients/${ID}/(ack|adoption)$`)],
  ['POST', /^\/record-sync\/repair$/],
  ['PUT', new RegExp(`^/resource-view-states/${ID}/${ID}(/inbox)?$`)],
  ['POST', /^\/resource-view-states\/mark-viewed$/],
];
const FLIGHT_DECK_SYNC_READ_DENYLIST: ReadonlyArray<RegExp> = [/^\/search$/];
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MESSAGE_CREATE_KEYS = ['id', 'enc', 'message_signature', 'thread_id', 'create_thread', 'mentions', 'attachments', 'client_request_id', 'origin_notification_id'];
const MESSAGE_PATCH_KEYS = ['enc', 'row_version', 'message_signature', 'mentions', 'attachments', 'origin_notification_id'];

export type SyncRouteSurface = 'flightdeck-pg' | 'other';

export function isSyncAllowedWorkspaceRoute(surface: SyncRouteSurface, method: string, relPath: string): boolean {
  const m = method.toUpperCase();
  if (READ_METHODS.has(m)) {
    return m === 'OPTIONS' || surface !== 'flightdeck-pg' || !FLIGHT_DECK_SYNC_READ_DENYLIST.some((pattern) => pattern.test(relPath));
  }
  if (surface !== 'flightdeck-pg') return false;
  if (FLIGHT_DECK_SYNC_WRITE_ALLOWLIST.some(([allowedMethod, pattern]) => allowedMethod === m && pattern.test(relPath))) return true;
  if (matchSyncContentRule(m, relPath)) return true;
  return SYNC_STRUCTURAL_WRITES.some(([allowedMethod, pattern]) => allowedMethod === m && pattern.test(relPath));
}

function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === ''
    || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length === 0);
}

/** Central plaintext check for structural writes; content routes are also enforced by their handlers. */
export function checkSyncStructuralBody(method: string, relPath: string, body: Record<string, unknown> | null): void {
  const m = method.toUpperCase();
  if (relPath.startsWith('/agent-notifications/')) {
    if (!body && m !== 'DELETE') throw new SyncEncError(400, 'validation_error', 'body must be valid JSON');
    const keys = relPath.endsWith('/access-profile') ? ['profile', 'scope', 'actor_npub']
      : relPath.endsWith('/subscriptions') ? ['consumer_id']
      : m === 'POST' ? ['subscription_id', 'outcome', 'code'] : [];
    if (body) rejectSyncPlaintextFields(body, keys);
    return;
  }
  if (m === 'POST' && /^\/scopes$/.test(relPath)) {
    if (!body) throw new SyncEncError(400, 'validation_error', 'body must be valid JSON');
    rejectSyncPlaintextFields(body, ['name', 'kind']);
    validateSyncNeutralName('scope', body.name);
    return;
  }
  if (m === 'POST' && new RegExp(`^/scopes/${ID}/channels$`).test(relPath)) {
    if (!body) throw new SyncEncError(400, 'validation_error', 'body must be valid JSON');
    rejectSyncPlaintextFields(body, ['name', 'kind', 'participant_npubs', 'participant_npub', 'grants', 'access_grants', 'channel_grants', 'description', 'metadata']);
    if (!isEmptyValue(body.description) || !isEmptyValue(body.metadata)) {
      throw new SyncEncError(422, 'plaintext_write_rejected', 'encrypted workspaces forbid clear channel descriptions and metadata');
    }
    validateSyncNeutralName('channel', body.name);
    return;
  }
  if (m === 'POST' && /^\/(members|invites)$/.test(relPath)) {
    if (body && typeof body.display_name === 'string' && body.display_name.trim()) {
      throw new SyncEncError(422, 'plaintext_write_rejected', 'encrypted workspaces do not accept display_name on membership writes');
    }
    return;
  }
  if (new RegExp(`^/channels/${ID}/messages$`).test(relPath) && m === 'POST') {
    if (!body) throw new SyncEncError(400, 'validation_error', 'body must be valid JSON');
    rejectSyncPlaintextFields(body, MESSAGE_CREATE_KEYS);
    return;
  }
  if (new RegExp(`^/messages/${ID}$`).test(relPath) && m === 'PATCH') {
    if (!body) throw new SyncEncError(400, 'validation_error', 'body must be valid JSON');
    rejectSyncPlaintextFields(body, MESSAGE_PATCH_KEYS);
  }
}

function workspaceRelativePath(path: string, marker: string): string | null {
  const start = path.indexOf(marker);
  if (start < 0) return null;
  const rest = path.slice(start + marker.length);
  const slash = rest.indexOf('/');
  return slash < 0 ? '' : rest.slice(slash);
}

/** Non-members get exactly the answer the handlers would give, so the workspace mode is not revealed. */
async function nonMemberResponse(c: Context, workspaceId: string): Promise<Response | null> {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const ctx = await resolveFlightDeckPgRequestContext({ workspaceId, actorNpub: auth.userNpub });
  const identity = buildFlightDeckPgIdentity(ctx.workspace, ctx.workspace?.app_npub ?? config.flightDeck.appNpub);
  if (!ctx.workspace) return c.json({ error: 'Flight Deck PG workspace not found', code: 'workspace_not_found', status: 404, identity }, 404);
  if (!ctx.actor || !ctx.membership) {
    return c.json({ error: 'Actor is not a member of this Flight Deck PG workspace', code: 'workspace_membership_required', status: 403, identity }, 403);
  }
  return null;
}

async function refuse(c: Context, workspaceId: string) {
  const denied = await nonMemberResponse(c, workspaceId);
  if (denied) return denied;
  return c.json({
    error: 'This operation is not supported for sync-encrypted workspaces',
    code: 'unsupported_crypto_capability',
    status: 409,
  }, 409);
}

export function syncEncryptionRouteGuard(surface: SyncRouteSurface, marker: string): MiddlewareHandler {
  return async (c, next) => {
    const relPath = workspaceRelativePath(c.req.path, marker);
    if (relPath === null) return next();
    // Reads that are always fine need no lookup.
    const method = c.req.method.toUpperCase();
    const needsLookup = !READ_METHODS.has(method)
      || (surface === 'flightdeck-pg' && FLIGHT_DECK_SYNC_READ_DENYLIST.some((pattern) => pattern.test(relPath)));
    if (!needsLookup) return next();
    const rawId = c.req.param('workspaceId') ?? '';
    const state = await resolveSyncEncState(rawId);
    if (!state) return next();
    const [{ id }] = await getDb()<{ id: string }[]>`SELECT id::text AS id FROM flightdeck_pg_workspaces WHERE id = ${rawId}::uuid`;
    if (!isSyncAllowedWorkspaceRoute(surface, method, relPath)) return refuse(c, id!);
    if (READ_METHODS.has(method)) return next();
    let parsed: Record<string, unknown> | null = null;
    try {
      const text = await c.req.raw.clone().text();
      if (text) {
        const value = JSON.parse(text);
        parsed = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
      }
    } catch {
      parsed = null;
    }
    try {
      checkSyncStructuralBody(method, relPath, parsed);
      const contentRule = matchSyncContentRule(method, relPath);
      if (contentRule) {
        const rewrite = rewriteSyncContentBody(contentRule, parsed);
        // Stale-epoch and rotation checks run before the handler; envelope-bearing writes only.
        if (rewrite.envelope) await assertSyncEncWriteAllowed(id!, rewrite.envelope.epoch, getDb());
        c.set(SYNC_REWRITE_KEY as never, rewrite as never);
      }
    } catch (error) {
      const mapped = syncEncErrorBody(error);
      if (!mapped) throw error;
      const denied = await nonMemberResponse(c, id!);
      if (denied) return denied;
      return c.json(mapped.body, mapped.status as 400);
    }
    return next();
  };
}
