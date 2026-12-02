import { createHash } from 'crypto';
import { nip19, type Event } from 'nostr-tools';
import { config } from '../config';
import { getDb } from '../db';
import {
  E1Error,
  E1_ERROR_CODES,
  E1_MAX_INLINE_PLAINTEXT_BYTES,
  computeContentRequestDigest,
  computeInstructionRecipientDelta,
  computeInstructionRequestDigest,
  decodeBase64Url,
  encodeBase64Url,
  encodeJ,
  headerToJ,
  parseE1Container,
  parseEpochManifestEvent,
  parseInstructionEvent,
  parsePolicyManifestEvent,
  parseRecipientProofEvent,
  verifyInstructionEvent,
  verifyInviteAnchorEvent,
  verifyKeyGrantOuterEvent,
  verifyWriteManifestEvent,
  type E1ContentHeader,
  type E1InstructionManifest,
  type E1InstructionRecipient,
  type E1Purpose,
  type E1WriteManifest,
} from '../crypto/workspace-e1';
import type { FlightDeckPgPermission } from '../types';
import {
  authorizeFlightDeckPgOperation,
  resolveFlightDeckPgActorByNpub,
  resolveOrCreateFlightDeckPgActor,
  type FlightDeckPgWorkspace,
} from './flightdeck-pg-authorization';
import {
  flightDeckPgContributePermissions,
  flightDeckPgManagePermissions,
  flightDeckPgViewPermissions,
  serializeFlightDeckPgWorkspaceDescriptor,
} from './flightdeck-pg-api';
import { generatedFlightDeckPgWorkspaceServiceNpub } from './flightdeck-pg-setup';
import { getStorageObjectContent } from './storage';
import { ensureWorkspaceAppRegistration } from './workspace-apps';

type DbClient = ReturnType<typeof getDb>;
type DbJsonValue = Parameters<DbClient['json']>[0];
const asDbJson = (value: unknown) => value as DbJsonValue;

/**
 * Fixed, non-secret server placeholder stored in legacy NOT NULL text columns
 * (message body, thread title/latest, doc/task title) for encrypted records. Legacy
 * readers show it instead of interpreting ciphertext; upgraded readers use `metadata.e1`.
 */
export const E1_PLACEHOLDER = '[encrypted]';
export const E1_APP_NAMESPACE = 'flightdeck';
export const E1_CAPABILITY_TOKEN = 'workspace_e1_v1';
/** Inline containers are capped before any parsing (256 KiB plaintext + base64/header overhead). */
const E1_MAX_INLINE_CONTAINER_BYTES = Math.ceil((E1_MAX_INLINE_PLAINTEXT_BYTES + 16) * 4 / 3) + 4_096 + 64;
const E1_STORAGE_FILE_NAME = 'nstack-e1.bin';
const E1_STORAGE_CONTENT_TYPE = 'application/octet-stream';
const E1_BINARY_MAGIC = new Uint8Array([0x4e, 0x53, 0x54, 0x4b, 0x45, 0x31, 0x42, 0x21]); // "NSTKE1B!"

const NEUTRAL_WORKSPACE_NAME_RE = /^((Encrypted )?Workspace( #?[1-9][0-9]{0,3})?|ws-[0-9a-f]{4,36})$/;
const NEUTRAL_SCOPE_NAME_RE = /^(General|Workspace|Scope [1-9][0-9]{0,3}|scope-[0-9a-f]{4,36})$/;
const NEUTRAL_CHANNEL_NAME_RE = /^(general|Channel [1-9][0-9]{0,3}|channel-[1-9][0-9]{0,3}|channel-[0-9a-f]{4,36}|dm-[0-9a-f]{4,36})$/;

export function validateE1NeutralWorkspaceName(raw: string | null | undefined): string {
  const value = raw === undefined || raw === null || String(raw).trim() === ''
    ? 'Encrypted Workspace'
    : String(raw).trim();
  if (!NEUTRAL_WORKSPACE_NAME_RE.test(value)) {
    throw new E1HttpError(
      422,
      E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED,
      'encrypted workspaces require a neutral structural name ("Workspace", "Workspace N", "Encrypted Workspace", "Encrypted Workspace #N", or "ws-<hex>"); arbitrary clear names are rejected in this pilot',
    );
  }
  return value;
}

export function validateE1NeutralScopeName(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  if (!value) return null;
  if (!NEUTRAL_SCOPE_NAME_RE.test(value)) {
    throw new E1HttpError(
      422,
      E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED,
      'encrypted workspaces require a neutral structural scope name ("General", "Workspace", "Scope N", or "scope-<hex>"); arbitrary clear names are rejected in this pilot',
    );
  }
  return value;
}

export function validateE1NeutralChannelName(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  if (!value) return null;
  if (!NEUTRAL_CHANNEL_NAME_RE.test(value)) {
    throw new E1HttpError(
      422,
      E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED,
      'encrypted workspaces require a neutral structural channel name ("general", "Channel N", "channel-N", "channel-<hex>", or "dm-<hex>"); arbitrary clear names are rejected in this pilot',
    );
  }
  return value;
}

/**
 * Verifies actual binary E1 container bytes before writing or finalizing a storage object
 * in an encrypted workspace: checks NSTKE1B! magic, canonical J(H) header syntax, AEAD tag
 * length, and exact workspace/app/family/purpose binding. Never trusts filename markers alone.
 */
export function verifyE1BinaryStorageBytes(workspaceId: string, bytes: Uint8Array): E1ContentHeader {
  if (bytes.byteLength < E1_BINARY_MAGIC.byteLength) {
    throw new E1HttpError(422, E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED, 'encrypted workspace storage requires valid NSTKE1B! binary container bytes');
  }
  for (let i = 0; i < E1_BINARY_MAGIC.byteLength; i++) {
    if (bytes[i] !== E1_BINARY_MAGIC[i]) {
      throw new E1HttpError(422, E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED, 'encrypted workspace storage rejects non-E1 plaintext/binary payloads (missing NSTKE1B! magic)');
    }
  }
  let parsed;
  try {
    parsed = parseE1Container(bytes, 'doc-body');
  } catch (error) {
    fromE1Error(error);
  }
  const h = parsed.header;
  if (h.workspace_uuid !== workspaceId || h.app_namespace !== E1_APP_NAMESPACE || h.family !== 'document' || h.purpose !== 'doc-body') {
    throw new E1HttpError(
      422,
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'E1 storage container header must bind this workspace, app_namespace=flightdeck, family=document, and purpose=doc-body',
    );
  }
  return h;
}

export type E1Family = 'message' | 'document' | 'task';

/** Route-facing error: maps directly to the normative E1 machine codes. */
export class E1HttpError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function fromE1Error(error: unknown): never {
  if (error instanceof E1HttpError) throw error;
  if (error instanceof E1Error) {
    throw new E1HttpError(error.httpStatus === 409 ? 409 : 422, error.code, error.message);
  }
  throw error;
}

export function isUuidV4(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

export function npubToHex(npub: string): string {
  try {
    const decoded = nip19.decode(npub);
    if (decoded.type !== 'npub' || typeof decoded.data !== 'string') {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'actor is not an npub');
    }
    return decoded.data;
  } catch (error) {
    if (error instanceof E1HttpError) throw error;
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'actor is not a valid npub');
  }
}

export function hexToNpub(hex: string): string {
  return nip19.npubEncode(hex);
}

export type WorkspaceE1State = {
  generation: number;
  mode: 'encrypted_active' | 'encrypted_paused';
  active_epoch: number;
  key_id: string;
  epoch_event_id: string;
  min_generation: number;
  policy_event_id: string;
  policy_event: Event;
  epoch_event: Event | null;
  membership_revision: number;
};

/** Latest policy, or null when encryption was never enabled (standard workspace). */
export async function resolveWorkspaceE1State(
  workspaceId: string,
  sql: DbClient = getDb(),
): Promise<WorkspaceE1State | null> {
  const [row] = await sql<{
    ordinal: number;
    policy_mode: WorkspaceE1State['mode'];
    policy_active_epoch: number;
    policy_key_id: string;
    policy_epoch_event_id: string;
    policy_min_generation: number;
    event_id: string;
    event: Event;
  }[]>`
    SELECT ordinal, policy_mode, policy_active_epoch, policy_key_id, policy_epoch_event_id, policy_min_generation, event_id, event
    FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${workspaceId} AND protocol = 'nstack-policy-v1'
    ORDER BY ordinal DESC
    LIMIT 1
  `;
  if (!row) return null;
  const [[epochRow], [metaRow]] = await Promise.all([
    sql<{ event: Event }[]>`
      SELECT event FROM flightdeck_pg_e1_governance_events
      WHERE workspace_id = ${workspaceId} AND protocol = 'nstack-epoch-v1' AND event_id = ${row.policy_epoch_event_id}
      LIMIT 1
    `,
    sql<{ membership_revision: string | number }[]>`
      SELECT membership_revision FROM flightdeck_pg_e1_workspace_state
      WHERE workspace_id = ${workspaceId}
      LIMIT 1
    `,
  ]);
  return {
    generation: Number(row.ordinal),
    mode: row.policy_mode,
    active_epoch: Number(row.policy_active_epoch),
    key_id: row.policy_key_id,
    epoch_event_id: row.policy_epoch_event_id,
    min_generation: Number(row.policy_min_generation),
    policy_event_id: row.event_id,
    policy_event: row.event,
    epoch_event: epochRow?.event ?? null,
    membership_revision: metaRow ? Number(metaRow.membership_revision) : 1,
  };
}

export function serializeWorkspaceE1Summary(state: WorkspaceE1State | null) {
  if (!state) {
    return {
      mode: 'standard' as const,
      policy_generation: 0,
      generation: 0,
      active_epoch: null,
      key_id: null,
      epoch_event_id: null,
      min_generation: 0,
      policy_event_id: null,
      membership_revision: 0,
    };
  }
  return {
    mode: state.mode,
    policy_generation: state.generation,
    generation: state.generation,
    active_epoch: state.active_epoch,
    key_id: state.key_id,
    epoch_event_id: state.epoch_event_id,
    min_generation: state.min_generation,
    policy_event_id: state.policy_event_id,
    membership_revision: state.membership_revision,
  };
}

/**
 * Atomic snapshot of (membership_revision, sorted unique current_member_pubkeys) for a workspace.
 * Clients use this verified snapshot as the exact CAS input for epoch rolls and key grants.
 */
export async function resolveWorkspaceE1MembershipSnapshot(
  workspaceId: string,
  sql: DbClient = getDb(),
): Promise<{ membership_revision: number; current_member_pubkeys: string[] }> {
  const [metaRow] = await sql<{ membership_revision: string | number }[]>`
    SELECT membership_revision FROM flightdeck_pg_e1_workspace_state
    WHERE workspace_id = ${workspaceId}
    LIMIT 1
  `;
  const memberRows = await sql<{ npub: string }[]>`
    SELECT a.npub
    FROM flightdeck_pg_workspace_memberships m
    JOIN flightdeck_pg_actors a ON a.id = m.actor_id
    WHERE m.workspace_id = ${workspaceId}
    ORDER BY a.npub ASC
  `;
  const pubkeys = [...new Set(
    memberRows
      .map((r) => {
        try { return npubToHex(r.npub); } catch { return null; }
      })
      .filter((v): v is string => Boolean(v)),
  )].sort();
  return {
    membership_revision: metaRow ? Number(metaRow.membership_revision) : 1,
    current_member_pubkeys: pubkeys,
  };
}

const FLIGHT_DECK_PG_GENESIS_CREATOR_PLACEHOLDER = 'Flight Deck PG Creator';

/**
 * Exact genesis replay: the stored generation-1 policy and epoch-1 manifest must be the
 * same signed events by the same author, and the neutral names must match the request.
 * Later policy generations do not break replay of a lost genesis acknowledgement.
 */
async function isExactE1GenesisReplay(tx: DbClient, input: {
  workspace: FlightDeckPgWorkspace;
  policyEventId: string;
  epochEventId: string;
  actorPubkey: string;
  name: string;
  initialScopeName: string | null;
  initialChannelName: string | null;
}): Promise<boolean> {
  const [genesis] = await tx<{ policy_event_id: string; policy_author: string; epoch_event_id: string | null }[]>`
    SELECT p.event_id AS policy_event_id, p.author_pubkey AS policy_author, e.event_id AS epoch_event_id
    FROM flightdeck_pg_e1_governance_events p
    LEFT JOIN flightdeck_pg_e1_governance_events e
      ON e.workspace_id = p.workspace_id AND e.protocol = 'nstack-epoch-v1' AND e.ordinal = 1
    WHERE p.workspace_id = ${input.workspace.id} AND p.protocol = 'nstack-policy-v1' AND p.ordinal = 1
    LIMIT 1
  `;
  if (!genesis || genesis.policy_event_id !== input.policyEventId || genesis.epoch_event_id !== input.epochEventId
    || genesis.policy_author !== input.actorPubkey || input.workspace.name !== input.name) {
    return false;
  }
  const [scope] = await tx<{ name: string; channel_name: string | null }[]>`
    SELECT s.name, c.name AS channel_name
    FROM flightdeck_pg_scopes s
    LEFT JOIN flightdeck_pg_channels c ON c.id = s.default_channel_id
    WHERE s.workspace_id = ${input.workspace.id}
    ORDER BY s.created_at ASC
    LIMIT 1
  `;
  return (scope?.name ?? null) === input.initialScopeName
    && (scope?.channel_name ?? null) === input.initialChannelName;
}

const E1_WORKSPACE_APP_NAME = 'Ambulando';

/**
 * The workspace's own app registration (the row GET /app-registration reports). Standard setup
 * creates it through its v4-linked seam; greenfield E1 workspaces have no such link, so genesis
 * ensures it here with fixed server metadata. Insert-only: an existing row (another workspace of the
 * same owner, an operator, a disabled registration) is never modified or re-enabled.
 */
async function ensureE1WorkspaceAppRegistration(tx: DbClient, workspace: FlightDeckPgWorkspace, creatorNpub: string, actorId: string | null) {
  const { app, created } = await ensureWorkspaceAppRegistration(workspace.workspace_owner_npub, workspace.app_npub, {
    appName: E1_WORKSPACE_APP_NAME,
    capabilities: [],
    createdByNpub: creatorNpub,
  }, tx);
  if (!created) return;
  await tx`
    INSERT INTO flightdeck_pg_audit_events (workspace_id, actor_id, action, resource_type, resource_id, metadata)
    VALUES (${workspace.id}, ${actorId}, 'workspace_app_registration.create', 'workspace_app', ${app.id},
            ${tx.json(asDbJson({ app_npub: workspace.app_npub, app_name: E1_WORKSPACE_APP_NAME, capabilities: [], origin: 'e1_genesis' }))})
  `;
}

/** Unique violation on the workspace row itself (id or tower/service/app identity), not on child rows. */
function isWorkspaceIdentityConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; table_name?: unknown };
  return e.code === '23505' && e.table_name === 'flightdeck_pg_workspaces';
}

/** Serialises every E1 policy, grant, instruction, and content admission in one workspace (same-transaction fence). */
export async function lockWorkspaceE1(workspaceId: string, sql: DbClient): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${workspaceId}:e1-policy`}, 0))`;
}

export async function listWorkspaceE1Governance(
  workspaceId: string,
  options: { fromGeneration?: number | null } = {},
  sql: DbClient = getDb(),
) {
  const fromGen = options.fromGeneration && options.fromGeneration > 1 ? options.fromGeneration : 1;
  const rows = await sql<{ protocol: string; ordinal: number | null; event: Event }[]>`
    SELECT protocol, ordinal, event FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${workspaceId}
      AND (
        protocol = 'nstack-epoch-v1'
        OR (protocol = 'nstack-policy-v1' AND ordinal >= ${fromGen})
      )
    ORDER BY protocol, ordinal ASC
  `;
  return {
    epochs: rows.filter((r) => r.protocol === 'nstack-epoch-v1').map((r) => r.event),
    policies: rows.filter((r) => r.protocol === 'nstack-policy-v1').map((r) => r.event),
  };
}

async function staleEpochExtra(workspaceId: string, sql: DbClient) {
  const state = await resolveWorkspaceE1State(workspaceId, sql);
  if (!state) return {};
  const membership = await resolveWorkspaceE1MembershipSnapshot(workspaceId, sql);
  return {
    mode: state.mode,
    current_policy: state.policy_event,
    current_epoch: state.epoch_event,
    policy_generation: state.generation,
    active_epoch: state.active_epoch,
    membership_revision: membership.membership_revision,
    current_member_pubkeys: membership.current_member_pubkeys,
  };
}

const NOSTR_EVENT_KEYS = ['content', 'created_at', 'id', 'kind', 'pubkey', 'sig', 'tags'] as const;

/**
 * Signed E1 event objects carry exactly the seven NIP-01 fields. Anything else would be stored
 * verbatim next to the ciphertext (a plaintext side channel), so extra keys are refused and the
 * returned object is rebuilt from the seven fields only.
 */
function asEvent(value: unknown, path: string): Event {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${path} must be a signed Nostr event object`);
  }
  const keys = Object.keys(value).sort();
  if (keys.length !== NOSTR_EVENT_KEYS.length || keys.some((key, i) => key !== NOSTR_EVENT_KEYS[i])) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${path} must contain exactly the Nostr event fields ${NOSTR_EVENT_KEYS.join(', ')}`);
  }
  const e = value as Record<string, unknown>;
  const hex64 = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  if (!hex64(e.id) || !hex64(e.pubkey) || typeof e.sig !== 'string' || !/^[0-9a-f]{128}$/.test(e.sig)
    || !Number.isSafeInteger(e.created_at) || !Number.isSafeInteger(e.kind) || typeof e.content !== 'string'
    || !Array.isArray(e.tags) || !e.tags.every((tag) => Array.isArray(tag) && tag.every((part) => typeof part === 'string'))) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${path} has malformed Nostr event fields`);
  }
  return {
    id: e.id as string,
    pubkey: e.pubkey as string,
    created_at: e.created_at as number,
    kind: e.kind as number,
    tags: (e.tags as string[][]).map((tag) => [...tag]),
    content: e.content as string,
    sig: e.sig as string,
  };
}

// ============================================================================
// Atomic Greenfield Encrypted Workspace Initialization
// ============================================================================

const DEFAULT_GROUP_NAMES = ['Admins', 'Agents', 'People', 'Workspace'] as const;
type DefaultGroupName = (typeof DEFAULT_GROUP_NAMES)[number];

const GROUP_WORKSPACE_PERMISSIONS: Record<DefaultGroupName, FlightDeckPgPermission[]> = {
  Admins: [
    'org_data.read', 'org_data.write', 'org_data.schema', 'napplet.publish', 'napplet.install',
    'workspace.read', 'workspace.manage', 'workspace.invite', 'event_subscription.manage', 'scope.create',
  ],
  Agents: ['workspace.read'],
  People: ['workspace.read', 'org_data.read'],
  Workspace: ['workspace.read'],
};

const GROUP_SCOPE_PERMISSIONS: Record<DefaultGroupName, FlightDeckPgPermission[]> = {
  Admins: ['channel.create'],
  Agents: [],
  People: [],
  Workspace: [],
};

const GROUP_CHANNEL_PERMISSIONS: Record<DefaultGroupName, readonly FlightDeckPgPermission[]> = {
  Admins: flightDeckPgManagePermissions,
  Agents: flightDeckPgContributePermissions,
  People: flightDeckPgContributePermissions,
  Workspace: flightDeckPgViewPermissions,
};

/**
 * Atomically creates a brand-new greenfield encrypted workspace with a client-allocated
 * UUIDv4 and signed pinned genesis events E(1) + P(1). Never converts an existing standard
 * workspace and never inserts plaintext welcome/sample messages, docs, or tasks.
 */
export async function createEncryptedFlightDeckPgWorkspace(input: {
  workspaceId: string;
  name: string;
  description?: string | null;
  initialScopeName?: string | null;
  initialChannelName?: string | null;
  creatorNpub: string;
  epochEvent: Event;
  policyEvent: Event;
  towerBaseUrl: string;
}, sql: DbClient = getDb()) {
  const workspaceId = String(input.workspaceId || '').trim();
  if (!isUuidV4(workspaceId)) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'workspace_id must be a client-allocated lowercase UUIDv4');
  }
  if (input.description !== undefined && input.description !== null && String(input.description).trim() !== '') {
    throw new E1HttpError(
      422,
      E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED,
      'encrypted workspaces forbid clear workspace descriptions (must be null or omitted)',
    );
  }
  const name = validateE1NeutralWorkspaceName(input.name);
  const description = null;
  const initialScopeName = validateE1NeutralScopeName(input.initialScopeName);
  const initialChannelName = validateE1NeutralChannelName(input.initialChannelName);
  if (initialChannelName && !initialScopeName) {
    throw new E1HttpError(400, 'validation_error', 'initial_channel_name requires initial_scope_name');
  }

  const actorPubkey = npubToHex(input.creatorNpub);
  const epochEvent = asEvent(input.epochEvent, 'epoch_event');
  const policyEvent = asEvent(input.policyEvent, 'policy_event');

  let epoch;
  let policy;
  try {
    epoch = parseEpochManifestEvent(epochEvent);
    policy = parsePolicyManifestEvent(policyEvent);
  } catch (error) {
    fromE1Error(error);
  }

  if (policy.mode === 'converting') {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'converting mode is blocked (ENC-13)');
  }
  if (policy.mode !== 'encrypted_active') {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'greenfield encrypted genesis must start at mode=encrypted_active');
  }
  if (epoch.workspace_uuid !== workspaceId || policy.workspace_uuid !== workspaceId) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'genesis epoch and policy workspace_uuid must match workspace_id');
  }
  if (epoch.issuer_pubkey !== actorPubkey || policy.issuer_pubkey !== actorPubkey) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'genesis epoch and policy issuer_pubkey must match the authenticated durable actor');
  }
  if (epoch.epoch !== '1' || epoch.previous_epoch_digest !== '' || epoch.prev_key_proof !== '') {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'genesis epoch_event must be epoch 1 with empty predecessor and proof');
  }
  if (
    policy.generation !== '1'
    || policy.previous_policy_digest !== ''
    || policy.active_epoch !== '1'
    || policy.key_id !== epoch.key_id
    || policy.epoch_manifest_digest !== epochEvent.id
    || policy.minimum_content_generation !== '1'
    || policy.compromise_fence !== 'none'
    || !policy.active_key_proof
  ) {
    throw new E1HttpError(
      422,
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'genesis policy_event must be generation 1 bound to genesis epoch 1 with compromise_fence=none and active_key_proof',
    );
  }

  const towerServiceNpub = config.service.npub || generatedFlightDeckPgWorkspaceServiceNpub('nstack-tower-local');
  // Service identity is always derived from the workspace UUID. Client-chosen
  // identities could collide with standard setup upserts (side-door conversion).
  const appNpub = config.flightDeck.appNpub;
  const workspaceServiceNpub = generatedFlightDeckPgWorkspaceServiceNpub(`e1:${workspaceId}`);

  try {
  return await sql.begin(async (txRaw) => {
    const tx = txRaw as unknown as DbClient;
    await lockWorkspaceE1(workspaceId, tx);
    // Fence standard setup upserts that target the same (tower, service, app) identity.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${towerServiceNpub}:${workspaceServiceNpub}:${appNpub}:fd-workspace-identity`}, 0))`;

    const [existingWorkspace] = await tx<FlightDeckPgWorkspace[]>`
      SELECT id, tower_service_npub, workspace_service_npub, workspace_owner_npub, app_npub,
             name, slug, description, avatar_url, metadata, v4_workspace_id, created_by_actor_id, created_at, updated_at
      FROM flightdeck_pg_workspaces
      WHERE id = ${workspaceId}
      LIMIT 1
    `;
    if (existingWorkspace) {
      const existingState = await resolveWorkspaceE1State(workspaceId, tx);
      if (existingState && await isExactE1GenesisReplay(tx, {
        workspace: existingWorkspace,
        policyEventId: policyEvent.id,
        epochEventId: epochEvent.id,
        actorPubkey,
        name,
        initialScopeName,
        initialChannelName,
      })) {
        // A lost-ack replay may still lack the registration (e.g. created before this seam existed).
        const [replayActor] = await tx<{ id: string }[]>`SELECT id FROM flightdeck_pg_actors WHERE npub = ${input.creatorNpub}`;
        await ensureE1WorkspaceAppRegistration(tx, existingWorkspace, input.creatorNpub, replayActor?.id ?? null);
        const groupsRows = await tx<{ id: string; name: string }[]>`
          SELECT id, name FROM flightdeck_pg_groups WHERE workspace_id = ${workspaceId}
        `;
        const groups = Object.fromEntries(groupsRows.map((g) => [g.name, g.id])) as Record<string, string>;
        const [scope] = await tx<{ id: string; default_channel_id: string | null }[]>`
          SELECT id, default_channel_id FROM flightdeck_pg_scopes WHERE workspace_id = ${workspaceId} ORDER BY created_at ASC LIMIT 1
        `;
        return {
          workspace: existingWorkspace,
          descriptor: serializeFlightDeckPgWorkspaceDescriptor(existingWorkspace, { towerBaseUrl: input.towerBaseUrl }),
          encryption: existingState,
          groups,
          initial_scope_id: scope?.id ?? null,
          initial_channel_id: scope?.default_channel_id ?? null,
          created: false,
          replayed: true,
        };
      }
      throw new E1HttpError(409, E1_ERROR_CODES.RECORD_ID_CONFLICT, 'workspace_id already exists');
    }

    // Setup placeholder keeps an existing actor's global kind and display name
    // (a bot creating a workspace must stay a bot everywhere).
    const creator = await resolveOrCreateFlightDeckPgActor(input.creatorNpub, 'human', {
      displayName: FLIGHT_DECK_PG_GENESIS_CREATOR_PLACEHOLDER,
      sql: tx,
    });
    const [workspace] = await tx<FlightDeckPgWorkspace[]>`
      INSERT INTO flightdeck_pg_workspaces (
        id, tower_service_npub, workspace_service_npub, workspace_owner_npub, app_npub,
        name, description, metadata, created_by_actor_id
      ) VALUES (
        ${workspaceId}, ${towerServiceNpub}, ${workspaceServiceNpub}, ${input.creatorNpub}, ${appNpub},
        ${name}, ${description}, ${tx.json(asDbJson({ encryption: { protocol: 'workspace-encryption-e1', genesis_policy_event_id: policyEvent.id } }))},
        ${creator.id}
      )
      RETURNING id, tower_service_npub, workspace_service_npub, workspace_owner_npub, app_npub,
                name, slug, description, avatar_url, metadata, v4_workspace_id, created_by_actor_id, created_at, updated_at
    `;

    // Initialize E1 workspace state BEFORE inserting creator membership or set to 1 after creator membership
    await tx`
      INSERT INTO flightdeck_pg_workspace_memberships (workspace_id, actor_id, role, created_by_actor_id)
      VALUES (${workspaceId}, ${creator.id}, 'owner', ${creator.id})
    `;
    await tx`
      INSERT INTO flightdeck_pg_e1_workspace_state (workspace_id, membership_revision)
      VALUES (${workspaceId}, 1)
    `;

    const groups = {} as Record<DefaultGroupName, string>;
    for (const groupName of DEFAULT_GROUP_NAMES) {
      const [g] = await tx<{ id: string }[]>`
        INSERT INTO flightdeck_pg_groups (workspace_id, name, kind, created_by_actor_id)
        VALUES (${workspaceId}, ${groupName}, 'system', ${creator.id})
        ON CONFLICT (workspace_id, name)
        DO UPDATE SET kind = EXCLUDED.kind
        RETURNING id
      `;
      groups[groupName] = g!.id;
    }

    for (const groupName of ['Workspace', 'Admins'] as const) {
      await tx`
        INSERT INTO flightdeck_pg_group_memberships (workspace_id, group_id, actor_id, created_by_actor_id)
        VALUES (${workspaceId}, ${groups[groupName]}, ${creator.id}, ${creator.id})
        ON CONFLICT (workspace_id, group_id, actor_id) DO NOTHING
      `;
    }

    for (const groupName of DEFAULT_GROUP_NAMES) {
      for (const permission of GROUP_WORKSPACE_PERMISSIONS[groupName]) {
        await tx`
          INSERT INTO flightdeck_pg_permission_grants (
            workspace_id, principal_type, principal_group_id, resource_type, permission, created_by_actor_id
          ) VALUES (${workspaceId}, 'group', ${groups[groupName]}, 'workspace', ${permission}, ${creator.id})
          ON CONFLICT (
            workspace_id,
            principal_type,
            COALESCE(principal_actor_id, '00000000-0000-0000-0000-000000000000'::uuid),
            COALESCE(principal_group_id, '00000000-0000-0000-0000-000000000000'::uuid),
            resource_type,
            COALESCE(resource_scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
            COALESCE(resource_channel_id, '00000000-0000-0000-0000-000000000000'::uuid),
            permission
          )
          WHERE revoked_at IS NULL
          DO NOTHING
        `;
      }
    }

    let initialScopeId: string | null = null;
    let initialChannelId: string | null = null;
    if (initialScopeName) {
      const [scope] = await tx<{ id: string }[]>`
        INSERT INTO flightdeck_pg_scopes (workspace_id, name, description, kind, owner_group_id, created_by_actor_id)
        VALUES (${workspaceId}, ${initialScopeName}, NULL, 'project', ${groups.Admins}, ${creator.id})
        RETURNING id
      `;
      initialScopeId = scope!.id;
      for (const groupName of DEFAULT_GROUP_NAMES) {
        for (const permission of GROUP_SCOPE_PERMISSIONS[groupName]) {
          await tx`
            INSERT INTO flightdeck_pg_permission_grants (
              workspace_id, principal_type, principal_group_id, resource_type, resource_scope_id, permission, created_by_actor_id
            ) VALUES (${workspaceId}, 'group', ${groups[groupName]}, 'scope', ${initialScopeId}, ${permission}, ${creator.id})
          `;
        }
      }
      if (initialChannelName) {
        const [channel] = await tx<{ id: string }[]>`
          INSERT INTO flightdeck_pg_channels (workspace_id, scope_id, name, description, kind, created_by_actor_id)
          VALUES (${workspaceId}, ${initialScopeId}, ${initialChannelName}, NULL, 'channel', ${creator.id})
          RETURNING id
        `;
        initialChannelId = channel!.id;
        await tx`
          UPDATE flightdeck_pg_scopes SET default_channel_id = ${initialChannelId}, updated_at = NOW()
          WHERE workspace_id = ${workspaceId} AND id = ${initialScopeId}
        `;
        for (const groupName of DEFAULT_GROUP_NAMES) {
          for (const permission of GROUP_CHANNEL_PERMISSIONS[groupName]) {
            await tx`
              INSERT INTO flightdeck_pg_permission_grants (
                workspace_id, principal_type, principal_group_id, resource_type, resource_channel_id, permission, created_by_actor_id
              ) VALUES (${workspaceId}, 'group', ${groups[groupName]}, 'channel', ${initialChannelId}, ${permission}, ${creator.id})
            `;
          }
        }
      }
    }

    await tx`
      INSERT INTO flightdeck_pg_e1_governance_events (
        workspace_id, event_id, protocol, author_pubkey, ordinal, operation_uuid, event, created_by_actor_id
      ) VALUES (
        ${workspaceId}, ${epochEvent.id}, 'nstack-epoch-v1', ${epoch.issuer_pubkey}, 1,
        ${epoch.operation_uuid}, ${tx.json(asDbJson(epochEvent))}, ${creator.id}
      )
    `;
    await tx`
      INSERT INTO flightdeck_pg_e1_governance_events (
        workspace_id, event_id, protocol, author_pubkey, ordinal, operation_uuid,
        policy_mode, policy_active_epoch, policy_key_id, policy_epoch_event_id, policy_min_generation,
        event, created_by_actor_id
      ) VALUES (
        ${workspaceId}, ${policyEvent.id}, 'nstack-policy-v1', ${policy.issuer_pubkey}, 1, ${policy.operation_uuid},
        ${policy.mode}, 1, ${policy.key_id}, ${policy.epoch_manifest_digest}, 1,
        ${tx.json(asDbJson(policyEvent))}, ${creator.id}
      )
    `;

    // Last step of the genesis transaction: any earlier failure rolls back before registration.
    await ensureE1WorkspaceAppRegistration(tx, workspace!, input.creatorNpub, creator.id);
    const encryption = (await resolveWorkspaceE1State(workspaceId, tx))!;
    return {
      workspace: workspace!,
      descriptor: serializeFlightDeckPgWorkspaceDescriptor(workspace!, { towerBaseUrl: input.towerBaseUrl }),
      encryption,
      groups,
      initial_scope_id: initialScopeId,
      initial_channel_id: initialChannelId,
      created: true,
      replayed: false,
    };
  });
  } catch (error) {
    // A concurrent row with the same id or derived service identity.
    if (isWorkspaceIdentityConflict(error)) {
      throw new E1HttpError(409, E1_ERROR_CODES.RECORD_ID_CONFLICT, 'workspace_id or workspace identity already exists');
    }
    throw error;
  }
}

// ============================================================================
// Governance: policy + epoch (server-side keyless chain checks)
// ============================================================================

/**
 * Admits a policy (and optionally the epoch it introduces) for an ALREADY-encrypted
 * workspace. Existing standard workspaces CANNOT be converted (409 unsupported_crypto_capability,
 * ENC-13). The server cannot verify key proofs (it holds no keys); clients do that with the SDK.
 * The server enforces keyless invariants: authenticated durable issuer, generation +1 over
 * hash-linked predecessor, encrypted modes only (no standard downgrade or converting),
 * non-decreasing active epoch, monotonic minimum_content_generation, compromise_fence rules,
 * epoch chain linkage, and CAS on expected_policy_generation (+ optional expected_membership_revision).
 */
export async function admitWorkspaceE1Policy(input: {
  workspaceId: string;
  actorId: string;
  actorPubkey: string;
  policyEvent: Event;
  epochEvent?: Event | null;
  expectedPolicyGeneration: number;
  expectedMembershipRevision?: number | null;
}, sql: DbClient): Promise<{ state: WorkspaceE1State; acceptedPolicyEventId: string; created: boolean; replayed: boolean }> {
  const policyEvent = asEvent(input.policyEvent, 'policy_event');
  const epochEvent = input.epochEvent != null ? asEvent(input.epochEvent, 'epoch_event') : null;
  let policy;
  let epoch;
  try {
    policy = parsePolicyManifestEvent(policyEvent);
    epoch = epochEvent ? parseEpochManifestEvent(epochEvent) : null;
  } catch (error) {
    fromE1Error(error);
  }
  if (policy.workspace_uuid !== input.workspaceId) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'policy workspace_uuid does not match the route workspace');
  }
  if (policy.issuer_pubkey !== input.actorPubkey) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'policy issuer must be the authenticated durable actor');
  }

  await lockWorkspaceE1(input.workspaceId, sql);
  const current = await resolveWorkspaceE1State(input.workspaceId, sql);

  // Hard block: NO existing standard workspace conversion, even empty!
  if (!current) {
    throw new E1HttpError(
      409,
      E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
      'converting an existing standard workspace to encrypted is blocked (ENC-13); initialize a fresh encrypted workspace via POST /workspaces/encrypted',
    );
  }

  if (policy.mode === 'converting') {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'converting mode is blocked (ENC-13)');
  }
  if (policy.mode === 'standard') {
    throw new E1HttpError(422, E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED, 'downgrading an encrypted workspace to standard is forbidden');
  }
  if (policy.mode !== 'encrypted_active' && policy.mode !== 'encrypted_paused') {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'unsupported E1 policy mode');
  }

  // Exact-event idempotent replay check BEFORE CAS (even after later policy/epoch advances!)
  const [existingByEvent] = await sql<{ event_id: string; operation_uuid: string | null }[]>`
    SELECT event_id, operation_uuid FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-policy-v1' AND event_id = ${policyEvent.id}
  `;
  if (existingByEvent) {
    if (epochEvent) {
      const [existingEpoch] = await sql<{ event_id: string }[]>`
        SELECT event_id FROM flightdeck_pg_e1_governance_events
        WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-epoch-v1' AND event_id = ${epochEvent.id}
      `;
      if (!existingEpoch) {
        throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'replayed policy_event paired with unknown epoch_event');
      }
    }
    return { state: current, acceptedPolicyEventId: existingByEvent.event_id, created: false, replayed: true };
  }

  const [existingByOp] = await sql<{ event_id: string }[]>`
    SELECT event_id FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-policy-v1'
      AND author_pubkey = ${policy.issuer_pubkey} AND operation_uuid = ${policy.operation_uuid}
  `;
  if (existingByOp && existingByOp.event_id !== policyEvent.id) {
    throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'policy operation_uuid was reused with a different event');
  }

  const generation = Number(policy.generation);
  const activeEpoch = Number(policy.active_epoch);
  const minGeneration = Number(policy.minimum_content_generation);
  const isEpochRoll = Boolean(epochEvent) || activeEpoch > current.active_epoch;

  // Epoch roll requires expected_membership_revision CAS (mandatory; prevents silent member-set race)
  if (isEpochRoll && (input.expectedMembershipRevision === undefined || input.expectedMembershipRevision === null)) {
    throw new E1HttpError(400, 'validation_error', 'expected_membership_revision is required for epoch roll policy transitions');
  }
  if (!isEpochRoll && epochEvent) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'epoch_event must be omitted when active_epoch is unchanged');
  }

  if (input.expectedPolicyGeneration !== current.generation) {
    throw new E1HttpError(409, E1_ERROR_CODES.AUTHORITY_CHANGED, 'expected_policy_generation is stale', await staleEpochExtra(input.workspaceId, sql));
  }
  if (
    input.expectedMembershipRevision !== undefined
    && input.expectedMembershipRevision !== null
    && input.expectedMembershipRevision !== current.membership_revision
  ) {
    throw new E1HttpError(409, E1_ERROR_CODES.AUTHORITY_CHANGED, 'expected_membership_revision is stale', await staleEpochExtra(input.workspaceId, sql));
  }

  if (generation !== current.generation + 1) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'policy generation must be exactly current + 1');
  }
  if (policy.previous_policy_digest !== current.policy_event_id) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'previous_policy_digest does not match the current policy');
  }
  if (minGeneration < current.min_generation || minGeneration > generation) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'minimum_content_generation must be in [previous, generation]');
  }
  if (activeEpoch < current.active_epoch) {
    throw new E1HttpError(409, E1_ERROR_CODES.STALE_EPOCH, 'active_epoch cannot decrease (epoch rollback)', await staleEpochExtra(input.workspaceId, sql));
  }
  if (activeEpoch === current.active_epoch && (policy.key_id !== current.key_id || policy.epoch_manifest_digest !== current.epoch_event_id)) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'unchanged active_epoch must keep key_id and epoch manifest');
  }
  if (policy.compromise_fence === 'fenced' && (policy.mode !== 'encrypted_paused' || minGeneration !== generation)) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'compromise_fence=fenced requires mode=encrypted_paused and minimum_content_generation=generation');
  }
  if (policy.compromise_fence === 'rolled' && (policy.mode !== 'encrypted_active' || activeEpoch <= current.active_epoch || minGeneration !== generation)) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'compromise_fence=rolled requires mode=encrypted_active, active_epoch > previous, and minimum_content_generation=generation');
  }

  const [maxEpochRow] = await sql<{ ordinal: number; event_id: string }[]>`
    SELECT ordinal, event_id FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-epoch-v1'
    ORDER BY ordinal DESC LIMIT 1
  `;
  if (epoch && epochEvent) {
    if (epoch.workspace_uuid !== input.workspaceId || epoch.issuer_pubkey !== input.actorPubkey) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'epoch must be issued by the authenticated durable actor for this workspace');
    }
    const [existingEpochByOp] = await sql<{ event_id: string }[]>`
      SELECT event_id FROM flightdeck_pg_e1_governance_events
      WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-epoch-v1'
        AND author_pubkey = ${epoch.issuer_pubkey} AND operation_uuid = ${epoch.operation_uuid}
    `;
    if (existingEpochByOp && existingEpochByOp.event_id !== epochEvent.id) {
      throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'epoch operation_uuid was reused with a different event');
    }
    const expectedEpoch = (maxEpochRow ? Number(maxEpochRow.ordinal) : 0) + 1;
    if (Number(epoch.epoch) !== expectedEpoch) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, `new epoch must be ${expectedEpoch}`);
    }
    if ((maxEpochRow?.event_id ?? '') !== epoch.previous_epoch_digest) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'previous_epoch_digest does not link to the stored epoch chain');
    }
    if (expectedEpoch > 1 && !epoch.prev_key_proof) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'epoch > 1 requires non-empty prev_key_proof');
    }
    await sql`
      INSERT INTO flightdeck_pg_e1_governance_events (
        workspace_id, event_id, protocol, author_pubkey, ordinal, operation_uuid, event, created_by_actor_id
      ) VALUES (
        ${input.workspaceId}, ${epochEvent.id}, 'nstack-epoch-v1', ${epoch.issuer_pubkey}, ${Number(epoch.epoch)},
        ${epoch.operation_uuid}, ${sql.json(asDbJson(epochEvent))}, ${input.actorId}
      )
    `;
  }

  const [bound] = await sql<{ event: Event; ordinal: number }[]>`
    SELECT event, ordinal FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-epoch-v1' AND event_id = ${policy.epoch_manifest_digest}
  `;
  if (!bound || Number(bound.ordinal) !== activeEpoch || parseEpochManifestEvent(bound.event).key_id !== policy.key_id) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'policy must bind a stored epoch manifest (epoch, key_id, digest)');
  }

  await sql`
    INSERT INTO flightdeck_pg_e1_governance_events (
      workspace_id, event_id, protocol, author_pubkey, ordinal, operation_uuid,
      policy_mode, policy_active_epoch, policy_key_id, policy_epoch_event_id, policy_min_generation,
      event, created_by_actor_id
    ) VALUES (
      ${input.workspaceId}, ${policyEvent.id}, 'nstack-policy-v1', ${policy.issuer_pubkey}, ${generation}, ${policy.operation_uuid},
      ${policy.mode}, ${activeEpoch}, ${policy.key_id}, ${policy.epoch_manifest_digest}, ${minGeneration},
      ${sql.json(asDbJson(policyEvent))}, ${input.actorId}
    )
  `;

  return { state: (await resolveWorkspaceE1State(input.workspaceId, sql))!, acceptedPolicyEventId: policyEvent.id, created: true, replayed: false };
}

// ============================================================================
// Governance: invite anchors, recipient proofs, and key grants
// ============================================================================

export async function storeWorkspaceE1InviteAnchor(input: {
  workspaceId: string;
  actorId: string;
  actorPubkey: string;
  anchorEvent: Event;
  nowSeconds: number;
}, sql: DbClient) {
  const anchorEvent = asEvent(input.anchorEvent, 'anchor_event');
  let anchor;
  try {
    anchor = verifyInviteAnchorEvent(anchorEvent);
  } catch (error) {
    fromE1Error(error);
  }
  if (anchor.workspace_uuid !== input.workspaceId || anchor.inviter_pubkey !== input.actorPubkey) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'invite anchor must be issued by the authenticated durable actor for this workspace');
  }

  await lockWorkspaceE1(input.workspaceId, sql);
  const state = await resolveWorkspaceE1State(input.workspaceId, sql);
  if (!state) {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'workspace is not encrypted');
  }

  const [existing] = await sql<{ event_id: string }[]>`
    SELECT event_id FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-invite-anchor-v1'
      AND (event_id = ${anchorEvent.id} OR ref_uuid = ${anchor.invitation_uuid})
    LIMIT 1
  `;
  if (existing) {
    if (existing.event_id === anchorEvent.id) {
      return { anchor, anchorEvent, created: false, replayed: true };
    }
    throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'invitation_uuid was already used for another invite anchor');
  }

  if (Number(anchor.expires_seconds) <= input.nowSeconds) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'invite anchor is already expired');
  }

  const [policyRow] = await sql<{ event_id: string }[]>`
    SELECT event_id FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-policy-v1' AND event_id = ${anchor.policy_digest}
    LIMIT 1
  `;
  if (!policyRow) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'invite anchor policy_digest must reference a stored policy');
  }

  const [epochRow] = await sql<{ event: Event }[]>`
    SELECT event FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-epoch-v1' AND event_id = ${anchor.epoch_manifest_digest}
    LIMIT 1
  `;
  if (!epochRow || parseEpochManifestEvent(epochRow.event).key_commitment !== anchor.key_commitment) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'invite anchor epoch_manifest_digest and key_commitment must match a stored epoch');
  }

  await sql`
    INSERT INTO flightdeck_pg_e1_governance_events (
      workspace_id, event_id, protocol, author_pubkey, recipient_pubkey, ref_uuid, event, created_by_actor_id
    ) VALUES (
      ${input.workspaceId}, ${anchorEvent.id}, 'nstack-invite-anchor-v1', ${anchor.inviter_pubkey},
      ${anchor.recipient_pubkey || null}, ${anchor.invitation_uuid}, ${sql.json(asDbJson(anchorEvent))}, ${input.actorId}
    )
  `;
  return { anchor, anchorEvent, created: true, replayed: false };
}

export async function resolveWorkspaceE1AnchorForActor(
  workspaceId: string,
  anchorEventId: string,
  actorPubkey: string,
  sql: DbClient = getDb(),
): Promise<Event | null> {
  const [row] = await sql<{ author_pubkey: string; recipient_pubkey: string | null; event: Event }[]>`
    SELECT author_pubkey, recipient_pubkey, event FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${workspaceId} AND protocol = 'nstack-invite-anchor-v1' AND event_id = ${anchorEventId}
    LIMIT 1
  `;
  if (!row) return null;
  // Inviter, named known_recipient, or any workspace member presenting the exact open_onboarding anchor ID
  if (row.author_pubkey === actorPubkey || row.recipient_pubkey === actorPubkey || row.recipient_pubkey === null) {
    return row.event;
  }
  return null;
}

export async function listWorkspaceE1AnchorsForActor(
  workspaceId: string,
  actorPubkey: string,
  sql: DbClient = getDb(),
): Promise<Event[]> {
  const rows = await sql<{ event: Event }[]>`
    SELECT event FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${workspaceId} AND protocol = 'nstack-invite-anchor-v1'
      AND (author_pubkey = ${actorPubkey} OR recipient_pubkey = ${actorPubkey})
    ORDER BY created_at ASC, event_id ASC
  `;
  return rows.map((r) => r.event);
}

export async function storeWorkspaceE1RecipientProof(input: {
  workspaceId: string;
  actorId: string;
  actorPubkey: string;
  proofEvent: Event;
  nowSeconds: number;
}, sql: DbClient) {
  const proofEvent = asEvent(input.proofEvent, 'proof_event');
  let proof;
  try {
    proof = parseRecipientProofEvent(proofEvent);
  } catch (error) {
    fromE1Error(error);
  }
  if (proof.workspace_uuid !== input.workspaceId || proof.recipient_pubkey !== input.actorPubkey) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'recipient proof must be signed by the authenticated durable actor for this workspace');
  }

  await lockWorkspaceE1(input.workspaceId, sql);
  // Live membership under the fence, before replay: a removal serialised ahead wins.
  const [member] = await sql<{ ok: number }[]>`
    SELECT 1 AS ok FROM flightdeck_pg_workspace_memberships WHERE workspace_id = ${input.workspaceId} AND actor_id = ${input.actorId}
  `;
  if (!member) {
    throw new E1HttpError(403, 'workspace_membership_required', 'Actor is not a member of this Flight Deck PG workspace');
  }
  const state = await resolveWorkspaceE1State(input.workspaceId, sql);
  if (!state) {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'workspace is not encrypted');
  }

  const [existing] = await sql<{ event_id: string }[]>`
    SELECT event_id FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-recipient-proof-v1' AND event_id = ${proofEvent.id}
    LIMIT 1
  `;
  if (existing) {
    return { proof, proofEvent, created: false, replayed: true };
  }

  const [anchorRow] = await sql<{ event: Event }[]>`
    SELECT event FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-invite-anchor-v1' AND event_id = ${proof.anchor_event_id}
    LIMIT 1
  `;
  if (!anchorRow) throw new E1HttpError(404, 'invite_anchor_not_found', 'invite anchor not found');

  const anchor = verifyInviteAnchorEvent(anchorRow.event);
  if (anchor.anchor_mode === 'known_recipient' && anchor.recipient_pubkey !== proof.recipient_pubkey) {
    throw new E1HttpError(409, E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'recipient does not match the known_recipient anchor');
  }
  if (
    proof.invitation_uuid !== anchor.invitation_uuid
    || proof.inviter_pubkey !== anchor.inviter_pubkey
    || proof.policy_digest !== anchor.policy_digest
    || proof.recipient_challenge !== anchor.recipient_challenge
  ) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'recipient proof does not match the invite anchor');
  }
  if (
    (anchor.binding_mode === 'oob_secret_hmac' && !proof.oob_binding_mac)
    || (anchor.binding_mode === 'interactive_fingerprint' && proof.oob_binding_mac !== '')
  ) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'recipient proof oob_binding_mac does not match anchor binding_mode');
  }
  if (
    Number(proof.expires_seconds) > Number(anchor.expires_seconds)
    || input.nowSeconds > Number(proof.expires_seconds)
    || input.nowSeconds > Number(anchor.expires_seconds)
  ) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'recipient proof or invite anchor is expired');
  }

  await sql`
    INSERT INTO flightdeck_pg_e1_governance_events (
      workspace_id, event_id, protocol, author_pubkey, recipient_pubkey, ref_uuid, event, created_by_actor_id
    ) VALUES (
      ${input.workspaceId}, ${proofEvent.id}, 'nstack-recipient-proof-v1', ${proof.recipient_pubkey},
      ${anchor.inviter_pubkey}, ${proof.invitation_uuid}, ${sql.json(asDbJson(proofEvent))}, ${input.actorId}
    )
  `;
  return { proof, proofEvent, created: true, replayed: false };
}

/** Recipient proofs are delivered strictly to the inviter only (stored with recipient_pubkey = inviter). */
export async function listWorkspaceE1ProofsForInviter(
  workspaceId: string,
  inviterPubkey: string,
  invitationUuid?: string | null,
  sql: DbClient = getDb(),
): Promise<Event[]> {
  const rows = invitationUuid
    ? await sql<{ event: Event }[]>`
        SELECT event FROM flightdeck_pg_e1_governance_events
        WHERE workspace_id = ${workspaceId} AND protocol = 'nstack-recipient-proof-v1'
          AND recipient_pubkey = ${inviterPubkey} AND ref_uuid = ${invitationUuid}
        ORDER BY created_at ASC, event_id ASC
      `
    : await sql<{ event: Event }[]>`
        SELECT event FROM flightdeck_pg_e1_governance_events
        WHERE workspace_id = ${workspaceId} AND protocol = 'nstack-recipient-proof-v1'
          AND recipient_pubkey = ${inviterPubkey}
        ORDER BY created_at ASC, event_id ASC
      `;
  return rows.map((r) => r.event);
}

/**
 * Admits a key grant inside the workspace E1 transaction lock:
 * - Re-checks issuer's live permission (`workspace.invite` for invite, `workspace.manage` for roll/recovery)
 * - Re-checks recipient's current eligible membership in `flightdeck_pg_workspace_memberships`
 * - Enforces optional expected_policy_generation and expected_membership_revision fences
 * - Verifies every epoch tuple matches a stored epoch manifest (ordinal, key_id, key_commitment, event_id)
 * - For grant_reason='invite', verifies stored IA + RP lineage and non-expired anchor
 */
export async function storeWorkspaceE1Grant(input: {
  workspaceId: string;
  appNpub: string;
  actorId: string;
  actorNpub: string;
  actorPubkey: string;
  grantEvent: Event;
  expectedPolicyGeneration?: number | null;
  expectedMembershipRevision?: number | null;
}, sql: DbClient) {
  const grantEvent = asEvent(input.grantEvent, 'grant_event');
  let grant;
  try {
    grant = verifyKeyGrantOuterEvent(grantEvent);
  } catch (error) {
    fromE1Error(error);
  }
  if (grant.workspace_uuid !== input.workspaceId || grant.issuer_pubkey !== input.actorPubkey) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'grant must be issued by the authenticated durable actor for this workspace');
  }

  await lockWorkspaceE1(input.workspaceId, sql);
  const state = await resolveWorkspaceE1State(input.workspaceId, sql);
  if (!state) {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'workspace is not encrypted');
  }

  // Same-transaction permission check (historical trusted holder alone is insufficient)
  const requiredPermission: FlightDeckPgPermission = grant.grant_reason === 'invite' ? 'workspace.invite' : 'workspace.manage';
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: input.actorNpub,
    appNpub: input.appNpub,
    workspaceId: input.workspaceId,
    permission: requiredPermission,
    resource: { type: 'workspace' },
  }, sql);
  if (!decision.allowed) {
    throw new E1HttpError(403, 'permission_denied', `Actor lacks ${requiredPermission} permission for E1 grant`, {
      required_permission: requiredPermission,
      reason: decision.reason,
    });
  }

  // Idempotent replay vs grant_uuid conflict
  const [existing] = await sql<{ event_id: string }[]>`
    SELECT event_id FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-key-grant-v1'
      AND (event_id = ${grantEvent.id} OR ref_uuid = ${grant.grant_uuid})
    LIMIT 1
  `;
  if (existing) {
    if (existing.event_id === grantEvent.id) {
      return { grant, grantEvent, created: false, replayed: true };
    }
    throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'grant_uuid was already used for a different grant event');
  }

  if (
    input.expectedMembershipRevision === undefined
    || input.expectedMembershipRevision === null
  ) {
    throw new E1HttpError(400, 'validation_error', 'expected_membership_revision is required for key grants');
  }
  if (
    input.expectedPolicyGeneration !== undefined
    && input.expectedPolicyGeneration !== null
    && input.expectedPolicyGeneration !== state.generation
  ) {
    throw new E1HttpError(409, E1_ERROR_CODES.AUTHORITY_CHANGED, 'expected_policy_generation is stale', await staleEpochExtra(input.workspaceId, sql));
  }
  if (input.expectedMembershipRevision !== state.membership_revision) {
    throw new E1HttpError(409, E1_ERROR_CODES.AUTHORITY_CHANGED, 'expected_membership_revision is stale', await staleEpochExtra(input.workspaceId, sql));
  }

  // Same-transaction recipient current eligible membership check
  const recipientNpub = hexToNpub(grant.recipient_pubkey);
  const [recipientMember] = await sql<{ actor_id: string }[]>`
    SELECT m.actor_id
    FROM flightdeck_pg_workspace_memberships m
    JOIN flightdeck_pg_actors a ON a.id = m.actor_id
    WHERE m.workspace_id = ${input.workspaceId} AND a.npub = ${recipientNpub}
    LIMIT 1
  `;
  if (!recipientMember) {
    throw new E1HttpError(403, 'recipient_not_workspace_member', 'grant recipient is not a current eligible member of this workspace');
  }

  // Verify every granted epoch tuple matches the stored epoch manifest
  const digests = grant.epoch_entries.map((e) => e[3]);
  const storedEpochs = await sql<{ event_id: string; ordinal: number; event: Event }[]>`
    SELECT event_id, ordinal, event FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-epoch-v1' AND event_id = ANY(${digests})
  `;
  const byDigest = new Map(storedEpochs.map((r) => [r.event_id, { ordinal: Number(r.ordinal), parsed: parseEpochManifestEvent(r.event) }]));
  for (const [epochStr, keyId, keyCommit, epochDigest] of grant.epoch_entries) {
    const stored = byDigest.get(epochDigest);
    if (!stored || String(stored.ordinal) !== epochStr || stored.parsed.key_id !== keyId || stored.parsed.key_commitment !== keyCommit) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'every granted epoch entry must match a stored epoch manifest');
    }
  }

  // For invite grants, verify stored IA + RP match inviter, recipient, and invitation_uuid
  if (grant.grant_reason === 'invite') {
    const [anchorRow] = await sql<{ event_id: string; event: Event }[]>`
      SELECT event_id, event FROM flightdeck_pg_e1_governance_events
      WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-invite-anchor-v1'
        AND ref_uuid = ${grant.invitation_uuid} AND author_pubkey = ${grant.issuer_pubkey}
      LIMIT 1
    `;
    if (!anchorRow) {
      throw new E1HttpError(409, E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'invite grant requires a stored invite anchor issued by this inviter');
    }
    const anchor = verifyInviteAnchorEvent(anchorRow.event);
    if (Number(grant.created_seconds) > Number(anchor.expires_seconds)) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'invite grant created_seconds exceeds invite anchor expiry');
    }
    const [proofRow] = await sql<{ event: Event }[]>`
      SELECT event FROM flightdeck_pg_e1_governance_events
      WHERE workspace_id = ${input.workspaceId} AND protocol = 'nstack-recipient-proof-v1'
        AND event_id = ${grant.recipient_proof_event_id} AND ref_uuid = ${grant.invitation_uuid}
        AND author_pubkey = ${grant.recipient_pubkey} AND recipient_pubkey = ${grant.issuer_pubkey}
      LIMIT 1
    `;
    if (!proofRow) {
      throw new E1HttpError(409, E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'invite grant requires a matching stored recipient proof for this recipient and invitation');
    }
  }

  await sql`
    INSERT INTO flightdeck_pg_e1_governance_events (
      workspace_id, event_id, protocol, author_pubkey, recipient_pubkey, ref_uuid, event, created_by_actor_id
    ) VALUES (
      ${input.workspaceId}, ${grantEvent.id}, 'nstack-key-grant-v1', ${grant.issuer_pubkey},
      ${grant.recipient_pubkey}, ${grant.grant_uuid}, ${sql.json(asDbJson(grantEvent))}, ${input.actorId}
    )
  `;
  return { grant, grantEvent, created: true, replayed: false };
}

export async function listWorkspaceE1GrantsForRecipient(
  workspaceId: string,
  recipientPubkey: string,
  sql: DbClient = getDb(),
): Promise<Event[]> {
  const rows = await sql<{ event: Event }[]>`
    SELECT event FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${workspaceId} AND protocol = 'nstack-key-grant-v1' AND recipient_pubkey = ${recipientPubkey}
    ORDER BY created_at ASC, event_id ASC
  `;
  return rows.map((r) => r.event);
}

export async function listWorkspaceE1GrantsByIssuer(
  workspaceId: string,
  issuerPubkey: string,
  sql: DbClient = getDb(),
): Promise<Event[]> {
  const rows = await sql<{ event: Event }[]>`
    SELECT event FROM flightdeck_pg_e1_governance_events
    WHERE workspace_id = ${workspaceId} AND protocol = 'nstack-key-grant-v1' AND author_pubkey = ${issuerPubkey}
    ORDER BY created_at ASC, event_id ASC
  `;
  return rows.map((r) => r.event);
}

// ============================================================================
// Content admission & split M / I receipts
// ============================================================================

export type E1RouteContext = {
  workspaceId: string;
  family: E1Family;
  channelId: string;
  scopeId: string;
  operation: 'create' | 'update';
  /** Required for update: the route record id. */
  recordId?: string;
  /** Message threading: none | root (create_thread) | reply (existing thread id). */
  threadMode: 'none' | 'root' | 'reply';
  threadId?: string | null;
};

export type E1InstructionAdmission = {
  event: Event;
  manifest: E1InstructionManifest;
  status: 'admitted' | 'instruction_stale';
  requestDigest: string;
};

export type E1Admission = {
  manifest: E1WriteManifest;
  mEvent: Event;
  header: E1ContentHeader;
  container: Uint8Array | null;
  storageObjectId: string | null;
  requestDigest: string;
  instruction: E1InstructionAdmission | null;
  metadataE1: Record<string, unknown>;
};

export type E1ContentReceiptView = {
  status: 'accepted';
  operation_uuid: string;
  request_digest: string;
  m_event_id: string;
  family: E1Family;
  record_uuid: string;
  revision_write_uuid: string;
  record_row_version: number;
  replayed: boolean;
};

export type E1InstructionReceiptView = {
  status: 'admitted' | 'instruction_stale';
  code: 'instruction_stale' | null;
  instruction_uuid: string;
  parent_instruction_uuid: string;
  operation_uuid: string;
  request_digest: string;
  i_event_id: string;
  m_event_id: string;
  admitted_recipients: E1InstructionRecipient[];
  replayed: boolean;
};

export function parseExpectedIntField(value: unknown, field: string, required: boolean): number | null {
  if (value === undefined || value === null) {
    if (required) throw new E1HttpError(400, 'validation_error', `${field} must be a positive integer`);
    return null;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new E1HttpError(400, 'validation_error', `${field} must be a positive integer`);
  }
  return value;
}

/**
 * Stateless admission of one encrypted write: verifies the signed M (and optional I),
 * exact container bytes, and every route/header/parent/revision/digest binding.
 * Database-dependent checks (policy fence, membership_revision, CAS, receipts,
 * recipient ACLs, record id uniqueness) run in the write transaction via `checkE1WriteState`.
 */
export async function verifyE1ContentAdmission(input: {
  e1: Record<string, unknown>;
  route: E1RouteContext;
  actorPubkey: string;
  state: WorkspaceE1State;
  nowSeconds: number;
}): Promise<E1Admission> {
  const { e1, route, state } = input;
  const allowedE1Keys = ['m_event', 'container_b64url', 'storage_object_id', 'i_event'];
  const extraE1 = Object.keys(e1).filter((k) => !allowedE1Keys.includes(k));
  if (extraE1.length) {
    throw new E1HttpError(422, E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED, `e1 envelope contains disallowed fields: ${extraE1.sort().join(', ')}`);
  }

  const mEvent = asEvent(e1.m_event, 'e1.m_event');
  let manifest: E1WriteManifest;
  try {
    manifest = verifyWriteManifestEvent(mEvent);
  } catch (error) {
    fromE1Error(error);
  }
  const h = manifest.header;
  if (manifest.author_pubkey !== input.actorPubkey) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'M author must be the authenticated durable actor');
  }
  const expectedPurpose: E1Purpose = route.family === 'document' ? 'doc-body' : 'record';
  const mismatches: string[] = [];
  if (h.workspace_uuid !== route.workspaceId) mismatches.push('workspace_uuid');
  if (h.app_namespace !== E1_APP_NAMESPACE) mismatches.push('app_namespace');
  if (h.family !== route.family) mismatches.push('family');
  if (h.purpose !== expectedPurpose) mismatches.push('purpose');
  if (h.channel_uuid !== route.channelId) mismatches.push('channel_uuid');
  if (h.scope_uuid !== route.scopeId) mismatches.push('scope_uuid');
  if (h.parent_family !== '' || h.parent_record_uuid !== '') mismatches.push('parent');
  if (h.thread_mode !== route.threadMode) mismatches.push('thread_mode');
  if (route.threadMode === 'none' && h.thread_uuid !== '') mismatches.push('thread_uuid');
  if (route.threadMode === 'reply' && h.thread_uuid !== route.threadId) mismatches.push('thread_uuid');
  if (route.threadMode === 'root' && !isUuidV4(h.thread_uuid)) mismatches.push('thread_uuid');
  if (manifest.operation !== route.operation) mismatches.push('operation');
  if (route.operation === 'create' && !isUuidV4(h.record_uuid)) mismatches.push('record_uuid');
  if (route.operation === 'update' && h.record_uuid !== route.recordId) mismatches.push('record_uuid');
  if (!isUuidV4(h.revision_write_uuid)) mismatches.push('revision_write_uuid');
  if (mismatches.length) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, `E1 header does not match the route: ${mismatches.join(', ')}`);
  }
  if (route.threadMode === 'root' && h.thread_uuid === h.record_uuid) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'thread_uuid must differ from record_uuid');
  }
  if (manifest.attachment_refs.length) {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'encrypted attachments are not enabled (ENC-08)');
  }
  // Note: active_epoch, key_id, policy_generation and mode fences are enforced inside
  // checkE1WriteState AFTER idempotent receipt lookup so lost-ack retries after an
  // epoch roll or pause still return the original stored receipt (200 replayed: true)
  // while caller live ACL is already enforced before reaching this function.
  void state;

  let container: Uint8Array | null = null;
  let storageObjectId: string | null = null;
  let bytes: Uint8Array;
  if (expectedPurpose === 'record') {
    if (typeof e1.container_b64url !== 'string' || e1.storage_object_id !== undefined) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'inline families require e1.container_b64url only');
    }
    if (e1.container_b64url.length > Math.ceil(E1_MAX_INLINE_CONTAINER_BYTES * 4 / 3)) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'container exceeds the inline size limit');
    }
    try {
      bytes = decodeBase64Url(e1.container_b64url, { fieldName: 'e1.container_b64url' });
    } catch (error) {
      fromE1Error(error);
    }
    if (bytes.byteLength > E1_MAX_INLINE_CONTAINER_BYTES) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'container exceeds the inline byte limit');
    }
    container = bytes;
  } else {
    if (typeof e1.storage_object_id !== 'string' || !isUuid(e1.storage_object_id) || e1.container_b64url !== undefined) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'documents require UUID e1.storage_object_id only');
    }
    storageObjectId = e1.storage_object_id;
    const stored = await getStorageObjectContent(storageObjectId).catch(() => null);
    if (!stored || !stored.row.completed_at || stored.row.pg_workspace_id !== route.workspaceId) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'e1.storage_object_id is not a completed object in this workspace');
    }
    if (stored.row.file_name !== E1_STORAGE_FILE_NAME || stored.row.content_type !== E1_STORAGE_CONTENT_TYPE || stored.row.is_public) {
      throw new E1HttpError(
        422,
        E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED,
        `encrypted bodies must be private and use file_name ${E1_STORAGE_FILE_NAME} and ${E1_STORAGE_CONTENT_TYPE}`,
      );
    }
    bytes = stored.bytes;
  }

  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== manifest.content_digest) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'SHA256(container) does not equal M[3]');
  }
  try {
    const parsed = parseE1Container(bytes, expectedPurpose);
    if (encodeJ(headerToJ(parsed.header)) !== encodeJ(headerToJ(h))) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'container header does not equal signed M.H');
    }
  } catch (error) {
    fromE1Error(error);
  }

  const requestDigest = await computeContentRequestDigest({ manifest, mEventId: mEvent.id });
  let instruction: E1InstructionAdmission | null = null;
  if (e1.i_event !== undefined && e1.i_event !== null) {
    const iEvent = asEvent(e1.i_event, 'e1.i_event');
    let parsedI: E1InstructionManifest;
    try {
      parsedI = parseInstructionEvent(iEvent);
    } catch (error) {
      fromE1Error(error);
    }
    // Explicit defense-in-depth scheduled / cross-author block (409 unsupported_crypto_capability)
    if (parsedI.trigger_revision !== '' || parsedI.author_pubkey !== manifest.author_pubkey) {
      throw new E1HttpError(
        409,
        E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
        'scheduled runs and cross-author instructions are blocked until ENC-09',
      );
    }
    if (parsedI.parent_instruction_uuid !== '') {
      throw new E1HttpError(
        422,
        E1_ERROR_CODES.INVALID_E1_ENVELOPE,
        'inline content writes cannot carry parent_instruction_uuid; resend stale I via POST /encryption/instructions',
      );
    }

    let status: 'admitted' | 'instruction_stale' = 'admitted';
    let iManifest: E1InstructionManifest;
    try {
      iManifest = verifyInstructionEvent(iEvent, { writeEvent: mEvent, writeManifest: manifest });
    } catch (error) {
      fromE1Error(error);
    }
    try {
      verifyInstructionEvent(iEvent, { writeEvent: mEvent, writeManifest: manifest, nowSeconds: input.nowSeconds });
    } catch (error) {
      if (error instanceof E1Error && error.code === E1_ERROR_CODES.INSTRUCTION_STALE) {
        status = 'instruction_stale';
      } else {
        fromE1Error(error);
      }
    }
    if (iManifest.recipients.some((r) => r[2] !== 'explicit_mention')) {
      throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'only explicit_mention instruction addressing is enabled in this pilot');
    }
    instruction = {
      event: iEvent,
      manifest: iManifest,
      status,
      requestDigest: await computeInstructionRequestDigest(mEvent.id, iEvent.id),
    };
  }

  const metadataE1: Record<string, unknown> = {
    v: 1,
    family: route.family,
    record_uuid: h.record_uuid,
    revision_write_uuid: h.revision_write_uuid,
    content_digest: manifest.content_digest,
    epoch: h.epoch,
    key_id: h.key_id,
    policy_generation: h.policy_generation,
    m_event: mEvent,
    ...(container ? { container_b64url: encodeBase64Url(container) } : { storage_object_id: storageObjectId }),
    ...(instruction ? { i_event: instruction.event, instruction_status: instruction.status } : {}),
    notify_pubkeys: manifest.notify_pubkeys,
  };

  return { manifest, mEvent, header: h, container, storageObjectId, requestDigest, instruction, metadataE1 };
}

export type E1WriteStateResult =
  | {
      kind: 'fresh';
      dispatchedRecipients: E1InstructionRecipient[];
    }
  | {
      kind: 'replay';
      recordId: string;
      contentReceipt: E1ContentReceiptView;
      instructionReceipt: E1InstructionReceiptView | null;
    };

async function verifyInstructionRecipientsAuthorized(input: {
  workspaceId: string;
  appNpub: string;
  channelId: string;
  family: E1Family;
  recipients: readonly E1InstructionRecipient[];
}, sql: DbClient): Promise<void> {
  const readPerm: FlightDeckPgPermission = input.family === 'document'
    ? 'doc.read'
    : input.family === 'task'
      ? 'task.read'
      : 'channel.read';
  for (const [, recipientHex] of input.recipients) {
    const recipientNpub = hexToNpub(recipientHex);
    const actor = await resolveFlightDeckPgActorByNpub(recipientNpub, sql);
    if (!actor) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'instruction recipient is not a workspace actor');
    }
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: actor.npub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      permission: readPerm,
      resource: { type: 'channel', channelId: input.channelId },
    }, sql);
    if (!decision.allowed) {
      throw new E1HttpError(403, 'permission_denied', 'instruction recipient lacks current read ACL in this channel');
    }
  }
}

/**
 * In-transaction checks under the workspace E1 lock: policy-generation and optional
 * membership-revision fence, receipt idempotency, client record/thread id uniqueness,
 * update CAS against the latest revision, edit-delta computation, and recipient ACLs.
 */
export async function checkE1WriteState(input: {
  workspaceId: string;
  appNpub: string;
  channelId: string;
  admission: E1Admission;
  expectedPolicyGeneration: number;
  expectedMembershipRevision?: number | null;
  currentRowVersion?: number;
  /** Table holding the target row, used for record_id_conflict on create. */
  recordTable: 'flightdeck_pg_messages' | 'flightdeck_pg_docs' | 'flightdeck_pg_tasks';
  threadMustBeNew?: boolean;
}, sql: DbClient): Promise<E1WriteStateResult> {
  const { admission } = input;
  await lockWorkspaceE1(input.workspaceId, sql);
  const state = await resolveWorkspaceE1State(input.workspaceId, sql);
  if (!state) {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'workspace is not encrypted');
  }

  // Idempotent content receipt lookup BEFORE policy/epoch/CAS fences (caller's live membership
  // and channel write ACL were already enforced by the route before entering this transaction).
  // This guarantees a lost-ack retry of the exact same (operation_uuid, request_digest) after an
  // epoch roll or compromise fence returns 200 { replayed: true } with the original receipt.
  const [receipt] = await sql<{
    request_digest: string;
    family: E1Family;
    record_id: string;
    revision_write_uuid: string;
    created_at_exact: string;
  }[]>`
    SELECT request_digest, family, record_id, revision_write_uuid, created_at::text AS created_at_exact
    FROM flightdeck_pg_e1_receipts
    WHERE workspace_id = ${input.workspaceId} AND app_namespace = ${E1_APP_NAMESPACE}
      AND author_pubkey = ${admission.manifest.author_pubkey} AND operation_uuid = ${admission.manifest.operation_uuid}
  `;
  if (receipt) {
    if (receipt.request_digest !== admission.requestDigest) {
      throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'operation_uuid was reused with a different content request');
    }
    const [rev] = await sql<{ record_row_version: number; m_event_id: string; storage_object_id: string | null }[]>`
      SELECT record_row_version, m_event_id, storage_object_id FROM flightdeck_pg_e1_record_revisions
      WHERE workspace_id = ${input.workspaceId} AND record_id = ${receipt.record_id} AND revision_write_uuid = ${receipt.revision_write_uuid}
      LIMIT 1
    `;
    // request_digest covers the signed manifest, not the transport binding: the replayed
    // request must also name the same storage object (identical bytes elsewhere do not count).
    if ((rev?.storage_object_id ?? null) !== (admission.storageObjectId ?? null)) {
      throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'operation_uuid was reused with a different storage object');
    }
    const [storedInst] = rev ? await sql<{
      instruction_uuid: string;
      parent_instruction_uuid: string | null;
      operation_uuid: string;
      request_digest: string;
      i_event_id: string;
      m_event_id: string;
      dispatched_recipients: E1InstructionRecipient[];
      status: 'admitted' | 'instruction_stale';
      created_at_exact: string;
    }[]>`
      SELECT instruction_uuid, parent_instruction_uuid, operation_uuid, request_digest, i_event_id, m_event_id, dispatched_recipients, status,
             created_at::text AS created_at_exact
      FROM flightdeck_pg_e1_instructions
      WHERE workspace_id = ${input.workspaceId} AND m_event_id = ${rev.m_event_id}
      ORDER BY created_at ASC
      LIMIT 1
    ` : [];
    // An inline I was inserted in the same transaction as the receipt (same NOW()). A replay
    // that omits that I is a different request; a later standalone I does not count.
    const storedInlineInst = storedInst && storedInst.created_at_exact === receipt.created_at_exact ? storedInst : null;
    if (!admission.instruction && storedInlineInst) {
      throw new E1HttpError(
        409,
        E1_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        'replayed content operation_uuid must include the original i_event',
      );
    }
    if (admission.instruction) {
      if (!storedInst || storedInst.i_event_id !== admission.instruction.event.id) {
        throw new E1HttpError(
          409,
          E1_ERROR_CODES.IDEMPOTENCY_CONFLICT,
          'replayed content operation_uuid paired with a different i_event; use POST /encryption/instructions for resend',
        );
      }
    }
    return {
      kind: 'replay',
      recordId: receipt.record_id,
      contentReceipt: {
        status: 'accepted',
        operation_uuid: admission.manifest.operation_uuid,
        request_digest: receipt.request_digest,
        m_event_id: rev?.m_event_id ?? admission.mEvent.id,
        family: receipt.family,
        record_uuid: receipt.record_id,
        revision_write_uuid: receipt.revision_write_uuid,
        record_row_version: Number(rev?.record_row_version ?? 1),
        replayed: true,
      },
      instructionReceipt: storedInst
        ? {
            status: storedInst.status,
            code: storedInst.status === 'instruction_stale' ? E1_ERROR_CODES.INSTRUCTION_STALE : null,
            instruction_uuid: storedInst.instruction_uuid,
            parent_instruction_uuid: storedInst.parent_instruction_uuid ?? '',
            operation_uuid: storedInst.operation_uuid,
            request_digest: storedInst.request_digest,
            i_event_id: storedInst.i_event_id,
            m_event_id: storedInst.m_event_id,
            admitted_recipients: storedInst.status === 'admitted' ? (storedInst.dispatched_recipients ?? []) : [],
            replayed: true,
          }
        : null,
    };
  }

  // Fresh write policy, membership, epoch and generation fences
  if (state.mode !== 'encrypted_active' || state.generation !== input.expectedPolicyGeneration) {
    throw new E1HttpError(
      409,
      E1_ERROR_CODES.AUTHORITY_CHANGED,
      'workspace encryption policy changed or writes are paused',
      await staleEpochExtra(input.workspaceId, sql),
    );
  }
  if (
    input.expectedMembershipRevision !== undefined
    && input.expectedMembershipRevision !== null
    && input.expectedMembershipRevision !== state.membership_revision
  ) {
    throw new E1HttpError(
      409,
      E1_ERROR_CODES.AUTHORITY_CHANGED,
      'expected_membership_revision is stale',
      await staleEpochExtra(input.workspaceId, sql),
    );
  }
  if (Number(admission.header.epoch) !== state.active_epoch || admission.header.key_id !== state.key_id) {
    throw new E1HttpError(
      409,
      E1_ERROR_CODES.STALE_EPOCH,
      'write is not under the active epoch',
      await staleEpochExtra(input.workspaceId, sql),
    );
  }
  const gen = Number(admission.header.policy_generation);
  if (gen < state.min_generation || gen > state.generation) {
    throw new E1HttpError(
      409,
      E1_ERROR_CODES.STALE_EPOCH,
      'policy_generation is outside [minimum_content_generation, current]',
      await staleEpochExtra(input.workspaceId, sql),
    );
  }

  const [seenM] = await sql`
    SELECT 1 FROM flightdeck_pg_e1_record_revisions
    WHERE workspace_id = ${input.workspaceId} AND m_event_id = ${admission.mEvent.id}
  `;
  if (seenM) {
    throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'this write manifest was already admitted under another operation');
  }

  const recordId = admission.header.record_uuid;
  let previousRecipients: E1InstructionRecipient[] = [];
  if (admission.manifest.operation === 'create') {
    const [existing] = await sql.unsafe(`SELECT 1 FROM ${input.recordTable} WHERE id = $1`, [recordId]);
    const [existingRevision] = await sql`
      SELECT 1 FROM flightdeck_pg_e1_record_revisions WHERE workspace_id = ${input.workspaceId} AND record_id = ${recordId}
    `;
    if (existing || existingRevision) {
      throw new E1HttpError(409, E1_ERROR_CODES.RECORD_ID_CONFLICT, 'client-allocated record_uuid already exists');
    }
    if (input.threadMustBeNew) {
      const [thread] = await sql`SELECT 1 FROM flightdeck_pg_threads WHERE id = ${admission.header.thread_uuid}`;
      if (thread) throw new E1HttpError(409, E1_ERROR_CODES.RECORD_ID_CONFLICT, 'client-allocated thread_uuid already exists');
    }
  } else {
    const [latest] = await sql<{ revision_write_uuid: string; record_row_version: number; m_event_id: string }[]>`
      SELECT revision_write_uuid, record_row_version, m_event_id
      FROM flightdeck_pg_e1_record_revisions
      WHERE workspace_id = ${input.workspaceId} AND record_id = ${recordId}
      ORDER BY record_row_version DESC LIMIT 1
    `;
    if (!latest) {
      throw new E1HttpError(
        409,
        E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
        'record has no encrypted revision; converting plaintext records is out of scope (ENC-13)',
      );
    }
    if (
      latest.revision_write_uuid !== admission.manifest.previous_revision_id
      || Number(admission.manifest.base_row_version) !== input.currentRowVersion
    ) {
      throw new E1HttpError(409, 'stale_row_version', 'previous_revision_id/base_row_version do not match the current revision', {
        current_revision_write_uuid: latest.revision_write_uuid,
        current_row_version: input.currentRowVersion,
      });
    }
    // Load previous admitted recipients for edit-delta computation (R_new \ R_prev)
    const [prevInst] = await sql<{ recipients: E1InstructionRecipient[] }[]>`
      SELECT recipients FROM flightdeck_pg_e1_instructions
      WHERE workspace_id = ${input.workspaceId} AND record_id = ${recordId} AND status = 'admitted'
      ORDER BY created_at DESC LIMIT 1
    `;
    previousRecipients = prevInst?.recipients ?? [];
  }

  let dispatchedRecipients: E1InstructionRecipient[] = [];
  if (admission.instruction) {
    const [seenI] = await sql<{ i_event_id: string }[]>`
      SELECT i_event_id FROM flightdeck_pg_e1_instructions
      WHERE workspace_id = ${input.workspaceId}
        AND (instruction_uuid = ${admission.instruction.manifest.instruction_uuid}
          OR i_event_id = ${admission.instruction.event.id}
          OR (author_pubkey = ${admission.instruction.manifest.author_pubkey} AND operation_uuid = ${admission.instruction.manifest.operation_uuid}))
      LIMIT 1
    `;
    if (seenI) {
      throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'instruction_uuid, i_event_id, or instruction operation_uuid was already used');
    }
    if (admission.instruction.status === 'admitted') {
      dispatchedRecipients = admission.manifest.operation === 'update'
        ? computeInstructionRecipientDelta(previousRecipients, admission.instruction.manifest.recipients)
        : [...admission.instruction.manifest.recipients];
      await verifyInstructionRecipientsAuthorized({
        workspaceId: input.workspaceId,
        appNpub: input.appNpub,
        channelId: input.channelId,
        family: admission.header.family as E1Family,
        recipients: admission.instruction.manifest.recipients,
      }, sql);
    }
  }

  return { kind: 'fresh', dispatchedRecipients };
}

/** Persists the immutable ciphertext revision, receipt and (optional) instruction admission, returning split receipts. */
export async function persistE1Write(input: {
  workspaceId: string;
  family: E1Family;
  channelId: string;
  scopeId: string;
  threadId: string | null;
  admission: E1Admission;
  recordRowVersion: number;
  actorId: string;
  dispatchedRecipients: E1InstructionRecipient[];
}, sql: DbClient): Promise<{ contentReceipt: E1ContentReceiptView; instructionReceipt: E1InstructionReceiptView | null }> {
  const { admission: a } = input;
  const h = a.header;
  await sql`
    INSERT INTO flightdeck_pg_e1_record_revisions (
      workspace_id, family, record_id, revision_write_uuid, previous_revision_write_uuid, record_row_version,
      operation, purpose, channel_id, scope_id, thread_id, thread_mode, container, storage_object_id,
      content_digest, m_event_id, m_event, author_pubkey, epoch, key_id, policy_generation, operation_uuid, actor_id
    ) VALUES (
      ${input.workspaceId}, ${input.family}, ${h.record_uuid}, ${h.revision_write_uuid}, ${a.manifest.previous_revision_id || null},
      ${input.recordRowVersion}, ${a.manifest.operation}, ${h.purpose}, ${input.channelId}, ${input.scopeId}, ${input.threadId}, ${h.thread_mode},
      ${a.container ? Buffer.from(a.container) : null}, ${a.storageObjectId},
      ${a.manifest.content_digest}, ${a.mEvent.id}, ${sql.json(asDbJson(a.mEvent))}, ${a.manifest.author_pubkey},
      ${Number(h.epoch)}, ${h.key_id}, ${Number(h.policy_generation)}, ${a.manifest.operation_uuid}, ${input.actorId}
    )
  `;
  await sql`
    INSERT INTO flightdeck_pg_e1_receipts (
      workspace_id, app_namespace, author_pubkey, operation_uuid, request_digest, family, record_id, revision_write_uuid
    ) VALUES (
      ${input.workspaceId}, ${E1_APP_NAMESPACE}, ${a.manifest.author_pubkey}, ${a.manifest.operation_uuid}, ${a.requestDigest},
      ${input.family}, ${h.record_uuid}, ${h.revision_write_uuid}
    )
  `;

  let instructionReceipt: E1InstructionReceiptView | null = null;
  if (a.instruction) {
    const admittedList = a.instruction.status === 'admitted' ? input.dispatchedRecipients : [];
    await sql`
      INSERT INTO flightdeck_pg_e1_instructions (
        workspace_id, instruction_uuid, parent_instruction_uuid, i_event_id, i_event, m_event_id, request_digest,
        family, record_id, revision_write_uuid, record_row_version, channel_id, scope_id, thread_id,
        author_pubkey, operation_uuid, recipients, dispatched_recipients, status
      ) VALUES (
        ${input.workspaceId}, ${a.instruction.manifest.instruction_uuid}, NULL, ${a.instruction.event.id},
        ${sql.json(asDbJson(a.instruction.event))}, ${a.mEvent.id}, ${a.instruction.requestDigest},
        ${input.family}, ${h.record_uuid}, ${h.revision_write_uuid}, ${input.recordRowVersion},
        ${input.channelId}, ${input.scopeId}, ${input.threadId},
        ${a.instruction.manifest.author_pubkey}, ${a.instruction.manifest.operation_uuid},
        ${sql.json(asDbJson(a.instruction.manifest.recipients))}, ${sql.json(asDbJson(admittedList))},
        ${a.instruction.status}
      )
    `;
    instructionReceipt = {
      status: a.instruction.status,
      code: a.instruction.status === 'instruction_stale' ? E1_ERROR_CODES.INSTRUCTION_STALE : null,
      instruction_uuid: a.instruction.manifest.instruction_uuid,
      parent_instruction_uuid: '',
      operation_uuid: a.instruction.manifest.operation_uuid,
      request_digest: a.instruction.requestDigest,
      i_event_id: a.instruction.event.id,
      m_event_id: a.mEvent.id,
      admitted_recipients: admittedList,
      replayed: false,
    };
  }

  return {
    contentReceipt: {
      status: 'accepted',
      operation_uuid: a.manifest.operation_uuid,
      request_digest: a.requestDigest,
      m_event_id: a.mEvent.id,
      family: input.family,
      record_uuid: h.record_uuid,
      revision_write_uuid: h.revision_write_uuid,
      record_row_version: input.recordRowVersion,
      replayed: false,
    },
    instructionReceipt,
  };
}

// ============================================================================
// Standalone I Resend / Deferred Local I Signing & Receipt Lookup & Min-Ref Inbox
// ============================================================================

/**
 * Admits a standalone fresh same-author I over an already-accepted M:
 * - Permitted ONLY for: (a) explicit resend referencing a terminal `instruction_stale`
 *   parent_instruction_uuid (linear chain, never over admitted/uncertain/completed), OR
 *   (b) deferred initial I signing where M has zero prior instructions.
 * - Blocks scheduled / cross-author triggers with 409 unsupported_crypto_capability.
 * - Idempotent retry with identical (author_pubkey, operation_uuid, request_digest)
 *   returns the stored receipt without duplicate admission.
 */
export async function admitStandaloneE1Instruction(input: {
  workspaceId: string;
  appNpub: string;
  actorNpub: string;
  actorPubkey: string;
  iEvent: Event;
  expectedPolicyGeneration: number;
  expectedMembershipRevision?: number | null;
  nowSeconds: number;
}, sql: DbClient): Promise<{ instruction: E1InstructionReceiptView; created: boolean; replayed: boolean; staleRejected: boolean }> {
  const iEvent = asEvent(input.iEvent, 'i_event');
  let parsedI: E1InstructionManifest;
  try {
    parsedI = parseInstructionEvent(iEvent);
  } catch (error) {
    fromE1Error(error);
  }
  if (parsedI.workspace_uuid !== input.workspaceId) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'instruction workspace_uuid does not match route workspace');
  }
  if (parsedI.trigger_revision !== '') {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'scheduled runs are blocked until ENC-09');
  }
  if (parsedI.author_pubkey !== input.actorPubkey) {
    throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'instruction author must be the authenticated durable actor');
  }

  await lockWorkspaceE1(input.workspaceId, sql);
  const state = await resolveWorkspaceE1State(input.workspaceId, sql);
  if (!state) {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'workspace is not encrypted');
  }

  const requestDigest = await computeInstructionRequestDigest(parsedI.m_event_id, iEvent.id);

  // 1. Resolve stored M revision and enforce caller's live channel write ACL BEFORE replay lookup
  const [rev] = await sql<{
    family: E1Family;
    record_id: string;
    revision_write_uuid: string;
    record_row_version: number;
    channel_id: string | null;
    scope_id: string | null;
    thread_id: string | null;
    m_event_id: string;
    m_event: Event;
    author_pubkey: string;
  }[]>`
    SELECT family, record_id, revision_write_uuid, record_row_version, channel_id, scope_id, thread_id, m_event_id, m_event, author_pubkey
    FROM flightdeck_pg_e1_record_revisions
    WHERE workspace_id = ${input.workspaceId} AND m_event_id = ${parsedI.m_event_id}
    LIMIT 1
  `;
  if (!rev) {
    throw new E1HttpError(404, 'write_manifest_not_found', 'referenced M event was not found in this workspace');
  }
  if (parsedI.author_pubkey !== rev.author_pubkey) {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'cross-author instructions are blocked until ENC-09');
  }

  const writePerm: FlightDeckPgPermission = rev.family === 'document'
    ? 'doc.write'
    : rev.family === 'task'
      ? 'task.update'
      : 'channel.write';
  // Fail closed: a revision without a channel cannot be authorised.
  if (!rev.channel_id) {
    throw new E1HttpError(403, 'permission_denied', 'record has no channel to authorise against');
  }
  {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: input.actorNpub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      permission: writePerm,
      resource: { type: 'channel', channelId: rev.channel_id },
    }, sql);
    if (!decision.allowed) {
      throw new E1HttpError(403, 'permission_denied', `Actor lacks ${writePerm} permission for this channel`);
    }
  }

  // 2. Idempotency check BEFORE CAS/freshness so lost-ack retries return stored receipt
  const [existingByOp] = await sql<{
    instruction_uuid: string;
    parent_instruction_uuid: string | null;
    operation_uuid: string;
    request_digest: string;
    i_event_id: string;
    m_event_id: string;
    dispatched_recipients: E1InstructionRecipient[];
    status: 'admitted' | 'instruction_stale';
  }[]>`
    SELECT instruction_uuid, parent_instruction_uuid, operation_uuid, request_digest, i_event_id, m_event_id, dispatched_recipients, status
    FROM flightdeck_pg_e1_instructions
    WHERE workspace_id = ${input.workspaceId} AND author_pubkey = ${parsedI.author_pubkey} AND operation_uuid = ${parsedI.operation_uuid}
    LIMIT 1
  `;
  if (existingByOp) {
    if (existingByOp.request_digest !== requestDigest) {
      throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'instruction operation_uuid was reused with a different instruction');
    }
    return {
      instruction: {
        status: existingByOp.status,
        code: existingByOp.status === 'instruction_stale' ? E1_ERROR_CODES.INSTRUCTION_STALE : null,
        instruction_uuid: existingByOp.instruction_uuid,
        parent_instruction_uuid: existingByOp.parent_instruction_uuid ?? '',
        operation_uuid: existingByOp.operation_uuid,
        request_digest: existingByOp.request_digest,
        i_event_id: existingByOp.i_event_id,
        m_event_id: existingByOp.m_event_id,
        admitted_recipients: existingByOp.status === 'admitted' ? (existingByOp.dispatched_recipients ?? []) : [],
        replayed: true,
      },
      created: false,
      replayed: true,
      staleRejected: existingByOp.status === 'instruction_stale',
    };
  }

  // 3. Policy / membership fence
  if (state.mode !== 'encrypted_active' || state.generation !== input.expectedPolicyGeneration) {
    throw new E1HttpError(409, E1_ERROR_CODES.AUTHORITY_CHANGED, 'workspace encryption policy changed or writes are paused', await staleEpochExtra(input.workspaceId, sql));
  }
  if (
    input.expectedMembershipRevision !== undefined
    && input.expectedMembershipRevision !== null
    && input.expectedMembershipRevision !== state.membership_revision
  ) {
    throw new E1HttpError(409, E1_ERROR_CODES.AUTHORITY_CHANGED, 'expected_membership_revision is stale', await staleEpochExtra(input.workspaceId, sql));
  }

  // 5. Verify M is still the latest revision of record_id (not superseded)
  const [latestRev] = await sql<{ m_event_id: string }[]>`
    SELECT m_event_id FROM flightdeck_pg_e1_record_revisions
    WHERE workspace_id = ${input.workspaceId} AND record_id = ${rev.record_id}
    ORDER BY record_row_version DESC LIMIT 1
  `;
  if (!latestRev || latestRev.m_event_id !== rev.m_event_id) {
    throw new E1HttpError(409, E1_ERROR_CODES.AUTHORITY_CHANGED, 'referenced M revision has been superseded by a newer revision');
  }

  // 6. Verify I binds M cryptographically (including same-author resend policy_generation window)
  const writeManifest = verifyWriteManifestEvent(rev.m_event);
  let iManifest: E1InstructionManifest;
  try {
    iManifest = verifyInstructionEvent(iEvent, {
      writeEvent: rev.m_event,
      writeManifest,
      currentPolicyGeneration: String(state.generation),
    });
  } catch (error) {
    fromE1Error(error);
  }
  if (iManifest.recipients.some((r) => r[2] !== 'explicit_mention')) {
    throw new E1HttpError(409, E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'only explicit_mention instruction addressing is enabled in this pilot');
  }

  // 7. Check instruction_uuid / i_event_id uniqueness
  const [seenI] = await sql<{ i_event_id: string }[]>`
    SELECT i_event_id FROM flightdeck_pg_e1_instructions
    WHERE workspace_id = ${input.workspaceId}
      AND (instruction_uuid = ${iManifest.instruction_uuid} OR i_event_id = ${iEvent.id})
    LIMIT 1
  `;
  if (seenI) {
    throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'instruction_uuid or i_event_id was already used');
  }

  // 8. Enforce strict resend rule: fresh same-author I resend ONLY after terminal instruction_stale
  const priorInstructions = await sql<{
    instruction_uuid: string;
    parent_instruction_uuid: string | null;
    author_pubkey: string;
    status: 'admitted' | 'instruction_stale';
  }[]>`
    SELECT instruction_uuid, parent_instruction_uuid, author_pubkey, status
    FROM flightdeck_pg_e1_instructions
    WHERE workspace_id = ${input.workspaceId} AND m_event_id = ${rev.m_event_id}
    ORDER BY created_at ASC
  `;
  if (priorInstructions.some((p) => p.status === 'admitted')) {
    throw new E1HttpError(
      409,
      E1_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      'an instruction for this M was already admitted; resending over admitted/uncertain/completed execution is forbidden',
    );
  }

  if (iManifest.parent_instruction_uuid) {
    const parent = priorInstructions.find((p) => p.instruction_uuid === iManifest.parent_instruction_uuid);
    if (!parent) {
      throw new E1HttpError(422, E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'parent_instruction_uuid does not reference a prior instruction for this M');
    }
    if (parent.status !== 'instruction_stale') {
      throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'fresh resend is allowed only after terminal instruction_stale');
    }
    if (priorInstructions.some((p) => p.parent_instruction_uuid === parent.instruction_uuid)) {
      throw new E1HttpError(409, E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'parent_instruction_uuid was already superseded by another resend');
    }
  } else if (priorInstructions.length > 0) {
    throw new E1HttpError(
      422,
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'resend after terminal instruction_stale must reference parent_instruction_uuid',
    );
  }

  // 9. Freshness check
  let status: 'admitted' | 'instruction_stale' = 'admitted';
  try {
    verifyInstructionEvent(iEvent, {
      writeEvent: rev.m_event,
      writeManifest,
      currentPolicyGeneration: String(state.generation),
      nowSeconds: input.nowSeconds,
    });
  } catch (error) {
    if (error instanceof E1Error && error.code === E1_ERROR_CODES.INSTRUCTION_STALE) {
      status = 'instruction_stale';
    } else {
      fromE1Error(error);
    }
  }

  let dispatchedRecipients: E1InstructionRecipient[] = [];
  if (status === 'admitted') {
    {
      await verifyInstructionRecipientsAuthorized({
        workspaceId: input.workspaceId,
        appNpub: input.appNpub,
        channelId: rev.channel_id,
        family: rev.family,
        recipients: iManifest.recipients,
      }, sql);
    }
    const [prevAdmittedOnRecord] = await sql<{ recipients: E1InstructionRecipient[] }[]>`
      SELECT recipients FROM flightdeck_pg_e1_instructions
      WHERE workspace_id = ${input.workspaceId} AND record_id = ${rev.record_id} AND status = 'admitted'
      ORDER BY created_at DESC LIMIT 1
    `;
    dispatchedRecipients = prevAdmittedOnRecord
      ? computeInstructionRecipientDelta(prevAdmittedOnRecord.recipients, iManifest.recipients)
      : [...iManifest.recipients];
  }

  await sql`
    INSERT INTO flightdeck_pg_e1_instructions (
      workspace_id, instruction_uuid, parent_instruction_uuid, i_event_id, i_event, m_event_id, request_digest,
      family, record_id, revision_write_uuid, record_row_version, channel_id, scope_id, thread_id,
      author_pubkey, operation_uuid, recipients, dispatched_recipients, status
    ) VALUES (
      ${input.workspaceId}, ${iManifest.instruction_uuid}, ${iManifest.parent_instruction_uuid || null}, ${iEvent.id},
      ${sql.json(asDbJson(iEvent))}, ${rev.m_event_id}, ${requestDigest},
      ${rev.family}, ${rev.record_id}, ${rev.revision_write_uuid}, ${rev.record_row_version},
      ${rev.channel_id}, ${rev.scope_id}, ${rev.thread_id},
      ${iManifest.author_pubkey}, ${iManifest.operation_uuid},
      ${sql.json(asDbJson(iManifest.recipients))}, ${sql.json(asDbJson(dispatchedRecipients))},
      ${status}
    )
  `;

  return {
    instruction: {
      status,
      code: status === 'instruction_stale' ? E1_ERROR_CODES.INSTRUCTION_STALE : null,
      instruction_uuid: iManifest.instruction_uuid,
      parent_instruction_uuid: iManifest.parent_instruction_uuid,
      operation_uuid: iManifest.operation_uuid,
      request_digest: requestDigest,
      i_event_id: iEvent.id,
      m_event_id: rev.m_event_id,
      admitted_recipients: dispatchedRecipients,
      replayed: false,
    },
    created: true,
    replayed: false,
    staleRejected: status === 'instruction_stale',
  };
}

export async function lookupE1Receipts(
  workspaceId: string,
  authorPubkey: string,
  operationUuid: string,
  access: { actorNpub: string; appNpub: string },
  sql: DbClient = getDb(),
): Promise<{ content_receipt: E1ContentReceiptView | null; instruction_receipt: E1InstructionReceiptView | null } | null> {
  const [contentRow] = await sql<{
    operation_uuid: string;
    request_digest: string;
    family: E1Family;
    record_id: string;
    revision_write_uuid: string;
    record_row_version: number;
    m_event_id: string;
    channel_id: string | null;
  }[]>`
    SELECT r.operation_uuid, r.request_digest, r.family, r.record_id, r.revision_write_uuid,
           rev.record_row_version, rev.m_event_id, rev.channel_id
    FROM flightdeck_pg_e1_receipts r
    JOIN flightdeck_pg_e1_record_revisions rev
      ON rev.workspace_id = r.workspace_id AND rev.record_id = r.record_id AND rev.revision_write_uuid = r.revision_write_uuid
    WHERE r.workspace_id = ${workspaceId} AND r.app_namespace = ${E1_APP_NAMESPACE}
      AND r.author_pubkey = ${authorPubkey} AND r.operation_uuid = ${operationUuid}
    LIMIT 1
  `;

  let instRow;
  if (contentRow) {
    [instRow] = await sql<{
      instruction_uuid: string;
      parent_instruction_uuid: string | null;
      operation_uuid: string;
      request_digest: string;
      i_event_id: string;
      m_event_id: string;
      dispatched_recipients: E1InstructionRecipient[];
      status: 'admitted' | 'instruction_stale';
      channel_id: string | null;
      family: E1Family;
    }[]>`
      SELECT instruction_uuid, parent_instruction_uuid, operation_uuid, request_digest, i_event_id, m_event_id, dispatched_recipients, status, channel_id, family
      FROM flightdeck_pg_e1_instructions
      WHERE workspace_id = ${workspaceId} AND author_pubkey = ${authorPubkey} AND m_event_id = ${contentRow.m_event_id}
      ORDER BY created_at ASC LIMIT 1
    `;
  } else {
    [instRow] = await sql<{
      instruction_uuid: string;
      parent_instruction_uuid: string | null;
      operation_uuid: string;
      request_digest: string;
      i_event_id: string;
      m_event_id: string;
      dispatched_recipients: E1InstructionRecipient[];
      status: 'admitted' | 'instruction_stale';
      channel_id: string | null;
      family: E1Family;
    }[]>`
      SELECT instruction_uuid, parent_instruction_uuid, operation_uuid, request_digest, i_event_id, m_event_id, dispatched_recipients, status, channel_id, family
      FROM flightdeck_pg_e1_instructions
      WHERE workspace_id = ${workspaceId} AND author_pubkey = ${authorPubkey} AND operation_uuid = ${operationUuid}
      LIMIT 1
    `;
  }

  if (!contentRow && !instRow) return null;
  // Knowing an operation UUID is not authority: the author must still read the channel.
  const channelId = contentRow?.channel_id ?? instRow?.channel_id ?? null;
  if (!channelId) return null;
  // Same family-specific read permission as the revisions route and the inbox.
  const family = contentRow?.family ?? instRow?.family ?? null;
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: access.actorNpub,
    appNpub: access.appNpub,
    workspaceId,
    permission: family === 'document' ? 'doc.read' : family === 'task' ? 'task.read' : 'channel.read',
    resource: { type: 'channel', channelId },
  }, sql);
  if (!decision.allowed) return null;
  return {
    content_receipt: contentRow
      ? {
          status: 'accepted',
          operation_uuid: contentRow.operation_uuid,
          request_digest: contentRow.request_digest,
          m_event_id: contentRow.m_event_id,
          family: contentRow.family,
          record_uuid: contentRow.record_id,
          revision_write_uuid: contentRow.revision_write_uuid,
          record_row_version: Number(contentRow.record_row_version),
          replayed: true,
        }
      : null,
    instruction_receipt: instRow
      ? {
          status: instRow.status,
          code: instRow.status === 'instruction_stale' ? E1_ERROR_CODES.INSTRUCTION_STALE : null,
          instruction_uuid: instRow.instruction_uuid,
          parent_instruction_uuid: instRow.parent_instruction_uuid ?? '',
          operation_uuid: instRow.operation_uuid,
          request_digest: instRow.request_digest,
          i_event_id: instRow.i_event_id,
          m_event_id: instRow.m_event_id,
          admitted_recipients: instRow.status === 'admitted' ? (instRow.dispatched_recipients ?? []) : [],
          replayed: true,
        }
      : null,
  };
}

/**
 * Min-ref admitted E1 instruction query for future Autopilot ENC-04 consumers.
 * Returns ONLY admitted instructions targeting `actorPubkey` whose source record
 * is still accessible to `actorNpub` under live channel ACL. Never hydrates plaintext.
 */
export async function listAdmittedE1InstructionsForRecipient(input: {
  workspaceId: string;
  appNpub: string;
  actorNpub: string;
  actorPubkey: string;
  limit?: number;
  cursor?: string | null;
}, sql: DbClient = getDb()) {
  const limit = Math.max(1, Math.min(100, input.limit ?? 50));
  let after = decodeE1InstructionCursor(input.cursor ?? null);
  const recipientFilter = sql.json([['agent', input.actorPubkey]] as any);
  const out = [];
  let exhausted = false;
  let stoppedEarly = false;
  // Bound the work per request when many rows fail the live ACL check; the cursor resumes.
  const maxScanned = limit * 10;
  let scanned = 0;
  // Recipient filtering happens in SQL (keyset pages), so other recipients' instructions
  // can never crowd this recipient out; live ACL is then checked per row.
  while (out.length < limit && !exhausted) {
  if (scanned >= maxScanned) { stoppedEarly = true; break; }
  const rows = await sql<{
    instruction_uuid: string;
    parent_instruction_uuid: string | null;
    status: 'admitted';
    family: E1Family;
    record_id: string;
    revision_write_uuid: string | null;
    record_row_version: number | null;
    channel_id: string | null;
    scope_id: string | null;
    thread_id: string | null;
    author_pubkey: string;
    m_event_id: string;
    i_event_id: string;
    i_event: Event;
    dispatched_recipients: E1InstructionRecipient[];
    m_event: Event;
    epoch: number;
    key_id: string;
    policy_generation: number;
    content_digest: string;
    storage_object_id: string | null;
    created_at: Date;
    created_at_exact: string;
  }[]>`
    SELECT i.instruction_uuid, i.parent_instruction_uuid, i.status, i.family, i.record_id,
           i.revision_write_uuid, i.record_row_version, i.channel_id, i.scope_id, i.thread_id,
           i.author_pubkey, i.m_event_id, i.i_event_id, i.i_event, i.dispatched_recipients,
           rev.m_event, rev.epoch, rev.key_id, rev.policy_generation, rev.content_digest, rev.storage_object_id,
           i.created_at, i.created_at::text AS created_at_exact
    FROM flightdeck_pg_e1_instructions i
    JOIN flightdeck_pg_e1_record_revisions rev
      ON rev.workspace_id = i.workspace_id AND rev.m_event_id = i.m_event_id
    WHERE i.workspace_id = ${input.workspaceId} AND i.status = 'admitted'
      AND i.dispatched_recipients @> ${recipientFilter}::jsonb
      -- ::text first: a timestamptz-typed parameter would be serialised through a JS Date (ms).
      AND (${after ? after.createdAt : null}::text IS NULL
        OR (i.created_at, i.instruction_uuid) > (${after ? after.createdAt : null}::text::timestamptz, ${after ? after.instructionUuid : null}::uuid))
    ORDER BY i.created_at ASC, i.instruction_uuid ASC
    LIMIT ${limit}
  `;
  if (rows.length < limit) exhausted = true;
  scanned += rows.length;

  for (const row of rows) {
    if (out.length >= limit) { stoppedEarly = true; break; }
    // Exact Postgres timestamp text: a millisecond Date would repeat rows across pages.
    after = { createdAt: row.created_at_exact, instructionUuid: row.instruction_uuid };
    const targets = Array.isArray(row.dispatched_recipients) ? row.dispatched_recipients : [];
    if (!targets.some((entry) => Array.isArray(entry) && entry[0] === 'agent' && entry[1] === input.actorPubkey)) {
      continue;
    }
    // Fail closed: an instruction without a channel cannot be authorised.
    if (!row.channel_id) continue;
    {
      const readPerm: FlightDeckPgPermission = row.family === 'document'
        ? 'doc.read'
        : row.family === 'task'
          ? 'task.read'
          : 'channel.read';
      const decision = await authorizeFlightDeckPgOperation({
        actorNpub: input.actorNpub,
        appNpub: input.appNpub,
        workspaceId: input.workspaceId,
        permission: readPerm,
        resource: { type: 'channel', channelId: row.channel_id },
      }, sql);
      if (!decision.allowed) continue;
    }
    const base = `/api/v4/flightdeck-pg/workspaces/${encodeURIComponent(input.workspaceId)}`;
    out.push({
      instruction_uuid: row.instruction_uuid,
      parent_instruction_uuid: row.parent_instruction_uuid,
      status: row.status,
      family: row.family,
      record_id: row.record_id,
      revision_write_uuid: row.revision_write_uuid,
      record_row_version: row.record_row_version != null ? Number(row.record_row_version) : null,
      channel_id: row.channel_id,
      scope_id: row.scope_id,
      thread_id: row.thread_id,
      epoch: Number(row.epoch),
      key_id: row.key_id,
      policy_generation: Number(row.policy_generation),
      content_digest: row.content_digest,
      m_event_id: row.m_event_id,
      i_event_id: row.i_event_id,
      author_pubkey: row.author_pubkey,
      i_event: row.i_event,
      m_event: row.m_event,
      container_ref: row.storage_object_id
        ? {
            kind: 'storage_object' as const,
            storage_object_id: row.storage_object_id,
            body_url: `${base}/docs/${encodeURIComponent(row.record_id)}/body?revision_write_uuid=${encodeURIComponent(row.revision_write_uuid ?? '')}`,
          }
        : {
            kind: 'inline' as const,
            revisions_url: `${base}/encryption/revisions/${encodeURIComponent(row.family)}/${encodeURIComponent(row.record_id)}`,
          },
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    });
  }
  }
  return {
    instructions: out,
    next_cursor: (stoppedEarly || !exhausted) && after ? encodeE1InstructionCursor(after) : null,
  };
}

type E1InstructionCursor = { createdAt: string; instructionUuid: string };

function encodeE1InstructionCursor(cursor: E1InstructionCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, t: cursor.createdAt, i: cursor.instructionUuid }), 'utf8').toString('base64url');
}

export function decodeE1InstructionCursor(raw: string | null): E1InstructionCursor | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { v?: unknown; t?: unknown; i?: unknown };
    if (parsed.v === 1 && typeof parsed.t === 'string'
      && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)$/.test(parsed.t)
      && typeof parsed.i === 'string' && isUuid(parsed.i)) {
      return { createdAt: parsed.t, instructionUuid: parsed.i };
    }
  } catch { /* invalid cursor */ }
  throw new E1HttpError(400, 'validation_error', 'cursor must be an opaque cursor returned by this endpoint');
}

export async function listE1RecordRevisions(
  workspaceId: string,
  family: E1Family,
  recordId: string,
  sql: DbClient = getDb(),
) {
  const rows = await sql<{
    family: string;
    record_id: string;
    revision_write_uuid: string;
    previous_revision_write_uuid: string | null;
    record_row_version: number;
    operation: string;
    purpose: string;
    channel_id: string | null;
    scope_id: string | null;
    thread_id: string | null;
    container: Uint8Array | null;
    storage_object_id: string | null;
    content_digest: string;
    m_event: Event;
    epoch: number;
    key_id: string;
    policy_generation: number;
    created_at: Date;
  }[]>`
    SELECT family, record_id, revision_write_uuid, previous_revision_write_uuid, record_row_version,
           operation, purpose, channel_id, scope_id, thread_id, container, storage_object_id,
           content_digest, m_event, epoch, key_id, policy_generation, created_at
    FROM flightdeck_pg_e1_record_revisions
    WHERE workspace_id = ${workspaceId} AND family = ${family} AND record_id = ${recordId}
    ORDER BY record_row_version ASC
  `;
  return rows.map((r) => ({
    family: r.family,
    record_id: r.record_id,
    revision_write_uuid: r.revision_write_uuid,
    previous_revision_write_uuid: r.previous_revision_write_uuid,
    record_row_version: Number(r.record_row_version),
    operation: r.operation,
    purpose: r.purpose,
    channel_id: r.channel_id,
    scope_id: r.scope_id,
    thread_id: r.thread_id,
    content_digest: r.content_digest,
    epoch: String(r.epoch),
    key_id: r.key_id,
    policy_generation: String(r.policy_generation),
    m_event: r.m_event,
    ...(r.container ? { container_b64url: encodeBase64Url(new Uint8Array(r.container)) } : { storage_object_id: r.storage_object_id }),
    created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
  }));
}

export async function resolveE1DocRevisionStorageObject(
  workspaceId: string,
  docId: string,
  revisionWriteUuid: string,
  sql: DbClient = getDb(),
) {
  const [row] = await sql<{
    revision_write_uuid: string;
    record_row_version: number;
    storage_object_id: string | null;
    content_digest: string;
    epoch: number;
    key_id: string;
    policy_generation: number;
    m_event: Event;
  }[]>`
    SELECT revision_write_uuid, record_row_version, storage_object_id, content_digest, epoch, key_id, policy_generation, m_event
    FROM flightdeck_pg_e1_record_revisions
    WHERE workspace_id = ${workspaceId} AND family = 'document' AND record_id = ${docId}
      AND revision_write_uuid = ${revisionWriteUuid}
    LIMIT 1
  `;
  return row ?? null;
}

/** Plain-field guard for encrypted writes: only allowlisted structural keys may be present. */
export function rejectE1PlaintextFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length) {
    throw new E1HttpError(422, E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED, `encrypted workspaces reject plaintext/unknown fields: ${extra.sort().join(', ')}`);
  }
}

export function e1StorageObjectAllowed(body: Record<string, unknown> | null): boolean {
  if (!body) return false;
  const metadata = body.metadata;
  return body.file_name === E1_STORAGE_FILE_NAME
    && body.content_type === E1_STORAGE_CONTENT_TYPE
    && body.is_public !== true
    && (metadata === undefined || metadata === null || (typeof metadata === 'object' && !Array.isArray(metadata) && Object.keys(metadata as object).length === 0));
}

export const E1_STORAGE = { fileName: E1_STORAGE_FILE_NAME, contentType: E1_STORAGE_CONTENT_TYPE } as const;
