import { Hono, type Context } from 'hono';
import { getEffectiveRequestUrl, requireNip98AuthResolved } from '../auth';
import { config } from '../config';
import { getDb } from '../db';
import {
  buildFlightDeckPgIdentity,
  resolveFlightDeckPgDoc,
  resolveFlightDeckPgMessage,
  resolveFlightDeckPgRequestContext,
  resolveFlightDeckPgTask,
} from '../services/flightdeck-pg-api';
import { authorizeFlightDeckPgOperation } from '../services/flightdeck-pg-authorization';
import {
  E1_CAPABILITY_TOKEN,
  E1HttpError,
  admitStandaloneE1Instruction,
  admitWorkspaceE1Policy,
  createEncryptedFlightDeckPgWorkspace,
  isUuid,
  listAdmittedE1InstructionsForRecipient,
  listE1RecordRevisions,
  listWorkspaceE1AnchorsForActor,
  listWorkspaceE1Governance,
  listWorkspaceE1GrantsByIssuer,
  listWorkspaceE1GrantsForRecipient,
  lockWorkspaceE1,
  listWorkspaceE1ProofsForInviter,
  lookupE1Receipts,
  npubToHex,
  parseExpectedIntField,
  resolveWorkspaceE1AnchorForActor,
  resolveWorkspaceE1MembershipSnapshot,
  resolveWorkspaceE1State,
  serializeWorkspaceE1Summary,
  storeWorkspaceE1Grant,
  storeWorkspaceE1InviteAnchor,
  storeWorkspaceE1RecipientProof,
  type E1Family,
  rejectE1PlaintextFields,
} from '../services/workspace-e1-store';
import type { FlightDeckPgIdentity, FlightDeckPgPermission } from '../types';

type DbClient = ReturnType<typeof getDb>;
const asDbClient = (tx: unknown) => tx as DbClient;

export const flightDeckPgE1Router = new Hono();

async function readJsonBody(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function e1ErrorResponse(c: Context, error: unknown, identity: FlightDeckPgIdentity | null = null) {
  if (error instanceof E1HttpError) {
    return c.json({
      error: error.message,
      code: error.code,
      status: error.status,
      ...(identity ? { identity } : {}),
      ...error.extra,
    }, error.status);
  }
  console.error('[flightdeck-pg-e1] unhandled error:', error instanceof Error ? error.message : String(error));
  return c.json({
    error: 'Internal E1 error',
    code: 'internal_error',
    status: 500,
    ...(identity ? { identity } : {}),
  }, 500);
}

async function requireMemberContext(c: Context, actorNpub: string) {
  const workspaceId = c.req.param('workspaceId') ?? '';
  if (!isUuid(workspaceId)) {
    const identity = buildFlightDeckPgIdentity(null, config.flightDeck.appNpub);
    return { response: c.json({ error: 'Invalid workspace UUID', code: 'validation_error', status: 400, identity }, 400) };
  }
  const ctx = await resolveFlightDeckPgRequestContext({ workspaceId, actorNpub });
  const identity = buildFlightDeckPgIdentity(ctx.workspace, ctx.workspace?.app_npub ?? config.flightDeck.appNpub);
  if (!ctx.workspace) {
    return { response: c.json({ error: 'Flight Deck PG workspace not found', code: 'workspace_not_found', status: 404, identity }, 404) };
  }
  if (!ctx.actor || !ctx.membership) {
    return {
      response: c.json({
        error: 'Actor is not a member of this Flight Deck PG workspace',
        code: 'workspace_membership_required',
        status: 403,
        identity,
      }, 403),
    };
  }
  return {
    context: {
      workspace: ctx.workspace,
      actor: ctx.actor,
      membership: ctx.membership,
      groupIds: ctx.groupIds,
    },
    identity,
  };
}

async function requireWorkspacePermission(
  c: Context,
  input: { actorNpub: string; appNpub: string; workspaceId: string; permission: FlightDeckPgPermission; identity: FlightDeckPgIdentity },
  sql: DbClient = getDb(),
) {
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: input.actorNpub,
    appNpub: input.appNpub,
    workspaceId: input.workspaceId,
    permission: input.permission,
    resource: { type: 'workspace' },
  }, sql);
  if (!decision.allowed) {
    return c.json({
      error: 'Actor does not have the required Flight Deck PG permission',
      code: 'permission_denied',
      status: 403,
      identity: input.identity,
      reason: decision.reason,
      required_permission: input.permission,
    }, 403);
  }
  return null;
}

// ============================================================================
// Atomic Greenfield Encrypted Workspace Initialization
// ============================================================================

const ENCRYPTED_GENESIS_FIELDS = [
  'workspace_id', 'name', 'description', 'initial_scope_name', 'initial_channel_name', 'epoch_event', 'policy_event',
] as const;

flightDeckPgE1Router.post('/workspaces/encrypted', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const body = await readJsonBody(c);
  if (!body) {
    return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400 }, 400);
  }

  if (body.app_npub !== undefined || body.workspace_service_npub !== undefined) {
    return c.json({
      error: 'app_npub and workspace_service_npub are derived by the server for encrypted workspaces',
      code: 'validation_error',
      status: 400,
    }, 400);
  }

  try {
    rejectE1PlaintextFields(body, ENCRYPTED_GENESIS_FIELDS);
    const towerBaseUrl = getEffectiveRequestUrl(c.req.raw).origin;
    const result = await createEncryptedFlightDeckPgWorkspace({
      workspaceId: String(body.workspace_id || ''),
      name: String(body.name || ''),
      description: body.description === undefined ? null : (body.description === null ? null : String(body.description)),
      initialScopeName: body.initial_scope_name === undefined || body.initial_scope_name === null ? null : String(body.initial_scope_name),
      initialChannelName: body.initial_channel_name === undefined || body.initial_channel_name === null ? null : String(body.initial_channel_name),
      creatorNpub: auth.userNpub,
      epochEvent: body.epoch_event as any,
      policyEvent: body.policy_event as any,
      towerBaseUrl,
    });
    const identity = buildFlightDeckPgIdentity(result.workspace, result.workspace.app_npub);
    const e1Summary = serializeWorkspaceE1Summary(result.encryption);
    const descriptorCapabilities = result.descriptor.capabilities.includes(E1_CAPABILITY_TOKEN)
      ? result.descriptor.capabilities
      : [...result.descriptor.capabilities, E1_CAPABILITY_TOKEN];
    return c.json({
      identity,
      workspace_id: result.workspace.id,
      accepted_policy_event_id: result.encryption.policy_event_id,
      descriptor: {
        ...result.descriptor,
        capabilities: descriptorCapabilities,
        e1: e1Summary,
        encryption: e1Summary,
      },
      e1: e1Summary,
      encryption: result.encryption,
      groups: result.groups,
      initial_scope_id: result.initial_scope_id,
      initial_channel_id: result.initial_channel_id,
      created: result.created,
      replayed: result.replayed,
    }, result.created ? 201 : 200);
  } catch (error) {
    return e1ErrorResponse(c, error);
  }
});

// ============================================================================
// Governance Namespace: /workspaces/:workspaceId/encryption/*
// ============================================================================

flightDeckPgE1Router.get('/workspaces/:workspaceId/encryption/state', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  const denied = await requireWorkspacePermission(c, {
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.read',
    identity,
  });
  if (denied) return denied;

  const rawFromGeneration = c.req.query('from_generation')?.trim();
  let fromGeneration: number | null = null;
  if (rawFromGeneration !== undefined && rawFromGeneration !== '') {
    const parsed = Number(rawFromGeneration);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return c.json({ error: 'from_generation must be a positive integer', code: 'validation_error', status: 400, identity }, 400);
    }
    fromGeneration = parsed;
  }

  // Snapshot state, governance chain, and current member pubkeys atomically in one transaction
  const { state, gov, membership } = await getDb().begin(async (txRaw) => {
    const sql = asDbClient(txRaw);
    const s = await resolveWorkspaceE1State(context.workspace.id, sql);
    const g = await listWorkspaceE1Governance(context.workspace.id, { fromGeneration }, sql);
    const m = await resolveWorkspaceE1MembershipSnapshot(context.workspace.id, sql);
    return { state: s, gov: g, membership: m };
  });

  if (!state) {
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      mode: 'standard',
      policy_generation: 0,
      generation: 0,
      active_epoch: null,
      key_id: null,
      epoch_event_id: null,
      min_generation: 0,
      policy_event_id: null,
      policy_event: null,
      epoch_event: null,
      membership_revision: 0,
      current_member_pubkeys: membership.current_member_pubkeys,
      epochs: [],
      policies: [],
    });
  }

  return c.json({
    identity,
    workspace_id: context.workspace.id,
    mode: state.mode,
    policy_generation: state.generation,
    generation: state.generation,
    active_epoch: state.active_epoch,
    key_id: state.key_id,
    epoch_event_id: state.epoch_event_id,
    min_generation: state.min_generation,
    policy_event_id: state.policy_event_id,
    policy_event: state.policy_event,
    epoch_event: state.epoch_event,
    membership_revision: membership.membership_revision,
    current_member_pubkeys: membership.current_member_pubkeys,
    epochs: gov.epochs,
    policies: gov.policies,
  });
});

flightDeckPgE1Router.post('/workspaces/:workspaceId/encryption/policy', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400, identity }, 400);

  try {
    const expectedPolicyGeneration = parseExpectedIntField(body.expected_policy_generation, 'expected_policy_generation', true)!;
    const expectedMembershipRevision = parseExpectedIntField(body.expected_membership_revision, 'expected_membership_revision', false);
    const actorPubkey = npubToHex(auth.userNpub);

    const outcome = await getDb().begin(async (txRaw) => {
      const sql = asDbClient(txRaw);
      // Fence first: authorisation below sees any removal serialised ahead of this admission.
      await lockWorkspaceE1(context.workspace.id, sql);
      const decision = await authorizeFlightDeckPgOperation({
        actorNpub: auth.userNpub,
        appNpub: context.workspace.app_npub,
        workspaceId: context.workspace.id,
        permission: 'workspace.manage',
        resource: { type: 'workspace' },
      }, sql);
      if (!decision.allowed) {
        throw new E1HttpError(403, 'permission_denied', 'Actor does not have workspace.manage permission', {
          required_permission: 'workspace.manage',
          reason: decision.reason,
        });
      }
      return admitWorkspaceE1Policy({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        actorPubkey,
        policyEvent: body.policy_event as any,
        epochEvent: body.epoch_event as any,
        expectedPolicyGeneration,
        expectedMembershipRevision,
      }, sql);
    });

    return c.json({
      identity,
      workspace_id: context.workspace.id,
      accepted_policy_event_id: outcome.acceptedPolicyEventId,
      policy_generation: outcome.state.generation,
      encryption: outcome.state,
      created: outcome.created,
      replayed: outcome.replayed,
    }, outcome.created ? 201 : 200);
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});

flightDeckPgE1Router.post('/workspaces/:workspaceId/encryption/invite-anchors', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400, identity }, 400);

  try {
    const actorPubkey = npubToHex(auth.userNpub);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const outcome = await getDb().begin(async (txRaw) => {
      const sql = asDbClient(txRaw);
      // Fence first: authorisation below sees any removal serialised ahead of this admission.
      await lockWorkspaceE1(context.workspace.id, sql);
      const decision = await authorizeFlightDeckPgOperation({
        actorNpub: auth.userNpub,
        appNpub: context.workspace.app_npub,
        workspaceId: context.workspace.id,
        permission: 'workspace.invite',
        resource: { type: 'workspace' },
      }, sql);
      if (!decision.allowed) {
        throw new E1HttpError(403, 'permission_denied', 'Actor does not have workspace.invite permission', {
          required_permission: 'workspace.invite',
          reason: decision.reason,
        });
      }
      return storeWorkspaceE1InviteAnchor({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        actorPubkey,
        anchorEvent: body.anchor_event as any,
        nowSeconds,
      }, sql);
    });
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      anchor_event: outcome.anchorEvent,
      anchor: outcome.anchor,
      created: outcome.created,
      replayed: outcome.replayed,
    }, outcome.created ? 201 : 200);
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});

flightDeckPgE1Router.get('/workspaces/:workspaceId/encryption/invite-anchors', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  try {
    const actorPubkey = npubToHex(auth.userNpub);
    const anchors = await listWorkspaceE1AnchorsForActor(context.workspace.id, actorPubkey);
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      invite_anchors: anchors,
    });
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});

flightDeckPgE1Router.get('/workspaces/:workspaceId/encryption/invite-anchors/:anchorEventId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;
  const anchorEventId = c.req.param('anchorEventId') ?? '';
  if (!/^[0-9a-f]{64}$/.test(anchorEventId)) {
    return c.json({ error: 'invite anchor not found', code: 'invite_anchor_not_found', status: 404, identity }, 404);
  }

  try {
    const actorPubkey = npubToHex(auth.userNpub);
    const anchorEvent = await resolveWorkspaceE1AnchorForActor(context.workspace.id, anchorEventId, actorPubkey);
    if (!anchorEvent) {
      return c.json({ error: 'invite anchor not found', code: 'invite_anchor_not_found', status: 404, identity }, 404);
    }
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      anchor_event: anchorEvent,
    });
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});

flightDeckPgE1Router.post('/workspaces/:workspaceId/encryption/recipient-proofs', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400, identity }, 400);

  try {
    const actorPubkey = npubToHex(auth.userNpub);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const outcome = await getDb().begin(async (txRaw) => {
      const sql = asDbClient(txRaw);
      return storeWorkspaceE1RecipientProof({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        actorPubkey,
        proofEvent: body.proof_event as any,
        nowSeconds,
      }, sql);
    });
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      proof_event: outcome.proofEvent,
      proof: outcome.proof,
      created: outcome.created,
      replayed: outcome.replayed,
    }, outcome.created ? 201 : 200);
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});

flightDeckPgE1Router.get('/workspaces/:workspaceId/encryption/recipient-proofs', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  const denied = await requireWorkspacePermission(c, {
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.invite',
    identity,
  });
  if (denied) return denied;

  const invitationUuid = c.req.query('invitation_uuid')?.trim() || null;
  if (invitationUuid && !isUuid(invitationUuid)) {
    return c.json({ error: 'invitation_uuid must be a UUID', code: 'validation_error', status: 400, identity }, 400);
  }

  try {
    const actorPubkey = npubToHex(auth.userNpub);
    const proofs = await listWorkspaceE1ProofsForInviter(context.workspace.id, actorPubkey, invitationUuid);
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      recipient_proofs: proofs,
    });
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});

flightDeckPgE1Router.post('/workspaces/:workspaceId/encryption/grants', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400, identity }, 400);

  try {
    const expectedPolicyGeneration = parseExpectedIntField(body.expected_policy_generation, 'expected_policy_generation', false);
    const expectedMembershipRevision = parseExpectedIntField(body.expected_membership_revision, 'expected_membership_revision', false);
    const actorPubkey = npubToHex(auth.userNpub);

    const outcome = await getDb().begin(async (txRaw) => {
      const sql = asDbClient(txRaw);
      return storeWorkspaceE1Grant({
        workspaceId: context.workspace.id,
        appNpub: context.workspace.app_npub,
        actorId: context.actor.id,
        actorNpub: auth.userNpub,
        actorPubkey,
        grantEvent: body.grant_event as any,
        expectedPolicyGeneration,
        expectedMembershipRevision,
      }, sql);
    });
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      grant_event: outcome.grantEvent,
      grant: outcome.grant,
      created: outcome.created,
      replayed: outcome.replayed,
    }, outcome.created ? 201 : 200);
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});

flightDeckPgE1Router.get('/workspaces/:workspaceId/encryption/grants', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  try {
    const actorPubkey = npubToHex(auth.userNpub);
    const requestedRecipient = c.req.query('recipient_pubkey')?.trim();
    if (requestedRecipient && requestedRecipient !== actorPubkey) {
      return c.json({
        error: 'Cannot query key grants for another recipient',
        code: 'permission_denied',
        status: 403,
        identity,
      }, 403);
    }
    const role = (c.req.query('role') || 'recipient').trim();
    if (role !== 'recipient' && role !== 'issued') {
      return c.json({ error: 'role must be recipient or issued', code: 'validation_error', status: 400, identity }, 400);
    }
    const grants = role === 'issued'
      ? await listWorkspaceE1GrantsByIssuer(context.workspace.id, actorPubkey)
      : await listWorkspaceE1GrantsForRecipient(context.workspace.id, actorPubkey);
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      grants,
    });
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});

// ============================================================================
// Historical Revisions, Lost-Ack Receipt Lookup & Standalone I Admission/Inbox
// ============================================================================

flightDeckPgE1Router.get('/workspaces/:workspaceId/encryption/revisions/:family/:recordId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  const family = c.req.param('family') as E1Family;
  const recordId = c.req.param('recordId') ?? '';
  if (!['message', 'document', 'task'].includes(family) || !isUuid(recordId)) {
    return c.json({ error: 'invalid family or recordId', code: 'validation_error', status: 400, identity }, 400);
  }

  // One snapshot for the record lookup, the live ACL decision and the revision read.
  const revisions = await getDb().begin('isolation level repeatable read', async (txRaw) => {
    const tx = asDbClient(txRaw);
    let channelId: string | null = null;
    let readPerm: FlightDeckPgPermission = 'channel.read';
    if (family === 'message') {
      channelId = (await resolveFlightDeckPgMessage(context.workspace.id, recordId, tx))?.channel_id ?? null;
    } else if (family === 'document') {
      channelId = (await resolveFlightDeckPgDoc(context.workspace.id, recordId, tx))?.channel_id ?? null;
      readPerm = 'doc.read';
    } else {
      channelId = (await resolveFlightDeckPgTask(context.workspace.id, recordId, tx))?.channel_id ?? null;
      readPerm = 'task.read';
    }
    if (!channelId) return null;
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: readPerm,
      resource: { type: 'channel', channelId },
    }, tx);
    if (!decision.allowed) return null;
    return listE1RecordRevisions(context.workspace.id, family, recordId, tx);
  });
  if (!revisions) {
    return c.json({ error: 'record not found', code: 'record_not_found', status: 404, identity }, 404);
  }
  return c.json({
    identity,
    workspace_id: context.workspace.id,
    family,
    record_id: recordId,
    revisions,
  });
});

flightDeckPgE1Router.get('/workspaces/:workspaceId/encryption/receipts/:operationUuid', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;
  const operationUuid = c.req.param('operationUuid') ?? '';
  if (!isUuid(operationUuid)) {
    return c.json({ error: 'operationUuid must be a UUID', code: 'validation_error', status: 400, identity }, 400);
  }

  try {
    const actorPubkey = npubToHex(auth.userNpub);
    const found = await getDb().begin((txRaw) => lookupE1Receipts(
      context.workspace.id,
      actorPubkey,
      operationUuid,
      { actorNpub: auth.userNpub, appNpub: context.workspace.app_npub },
      asDbClient(txRaw),
    ));
    if (!found) {
      return c.json({ error: 'receipt not found', code: 'receipt_not_found', status: 404, identity }, 404);
    }
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      ...found,
    });
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});

flightDeckPgE1Router.post('/workspaces/:workspaceId/encryption/instructions', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  const body = await readJsonBody(c);
  if (!body) return c.json({ error: 'body must be valid JSON', code: 'validation_error', status: 400, identity }, 400);

  try {
    const expectedPolicyGeneration = parseExpectedIntField(body.expected_policy_generation, 'expected_policy_generation', true)!;
    const expectedMembershipRevision = parseExpectedIntField(body.expected_membership_revision, 'expected_membership_revision', false);
    const actorPubkey = npubToHex(auth.userNpub);
    const nowSeconds = Math.floor(Date.now() / 1000);

    const outcome = await getDb().begin(async (txRaw) => {
      const sql = asDbClient(txRaw);
      return admitStandaloneE1Instruction({
        workspaceId: context.workspace.id,
        appNpub: context.workspace.app_npub,
        actorNpub: auth.userNpub,
        actorPubkey,
        iEvent: body.i_event as any,
        expectedPolicyGeneration,
        expectedMembershipRevision,
        nowSeconds,
      }, sql);
    });

    if (outcome.staleRejected) {
      return c.json({
        identity,
        workspace_id: context.workspace.id,
        error: 'instruction failed admission freshness',
        code: 'instruction_stale',
        status: 409,
        instruction: outcome.instruction,
        created: outcome.created,
        replayed: outcome.replayed,
      }, 409);
    }

    return c.json({
      identity,
      workspace_id: context.workspace.id,
      instruction: outcome.instruction,
      created: outcome.created,
      replayed: outcome.replayed,
    }, outcome.created ? 201 : 200);
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});

flightDeckPgE1Router.get('/workspaces/:workspaceId/encryption/instructions', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const res = await requireMemberContext(c, auth.userNpub);
  if ('response' in res) return res.response;
  const { context, identity } = res;

  try {
    const actorPubkey = npubToHex(auth.userNpub);
    const rawLimit = Number(c.req.query('limit') || 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 50;
    const page = await listAdmittedE1InstructionsForRecipient({
      workspaceId: context.workspace.id,
      appNpub: context.workspace.app_npub,
      actorNpub: auth.userNpub,
      actorPubkey,
      limit,
      cursor: c.req.query('cursor') ?? null,
    });
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      instructions: page.instructions,
      next_cursor: page.next_cursor,
    });
  } catch (error) {
    return e1ErrorResponse(c, error, identity);
  }
});
