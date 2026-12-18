import { nip19 } from 'nostr-tools';
import { config } from '../config';
import { getDb } from '../db';
import {
  SYNC_ENC_PROTOCOL,
  SyncEncError,
  assertNip44V2Payload,
  isLowerUuid,
  parseSyncEnvelope,
  type SyncEnvelope,
} from '../crypto/sync-encryption';
import type { FlightDeckPgPermission } from '../types';
import { resolveOrCreateFlightDeckPgActor, type FlightDeckPgWorkspace } from './flightdeck-pg-authorization';
import {
  flightDeckPgContributePermissions,
  flightDeckPgManagePermissions,
  flightDeckPgViewPermissions,
  serializeFlightDeckPgWorkspaceDescriptor,
} from './flightdeck-pg-api';
import { generatedFlightDeckPgWorkspaceServiceNpub } from './flightdeck-pg-setup';
import { ensureWorkspaceAppRegistration } from './workspace-apps';
import { isSyncEncryptedWorkspace, resolveSyncEncState, type SyncEncState } from './workspace-sync-presence';

// Server side of workspace sync encryption v1 (docs/contract/workspace-sync-encryption-v1.md).
// The server stores structure and opaque ciphertext. It never holds, derives or sees a workspace key.

type DbClient = ReturnType<typeof getDb>;
type DbJsonValue = Parameters<DbClient['json']>[0];
const asDbJson = (value: unknown) => value as DbJsonValue;

export const SYNC_ENC_WORKSPACE_APP_NAME = 'Ambulando';
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NEUTRAL_WORKSPACE_NAME_RE = /^((Encrypted )?Workspace( #?[1-9][0-9]{0,3})?|ws-[0-9a-f]{4,36})$/;
const NEUTRAL_SCOPE_NAME_RE = /^(General|Workspace|Scope [1-9][0-9]{0,3}|scope-[0-9a-f]{4,36})$/;
const NEUTRAL_CHANNEL_NAME_RE = /^(general|Channel [1-9][0-9]{0,3}|channel-[1-9][0-9]{0,3}|channel-[0-9a-f]{4,36}|dm-[0-9a-f]{4,36})$/;
const MAX_KEYS_PER_REQUEST = 512;

export type { SyncEncState };

export function serializeSyncEncSummary(state: SyncEncState | null) {
  return state
    ? { enabled: true, protocol: SYNC_ENC_PROTOCOL, epoch: state.epoch, rotation_required: state.rotation_required }
    : { enabled: false, protocol: null, epoch: null, rotation_required: false };
}

export { resolveSyncEncState, isSyncEncryptedWorkspace };

/**
 * Transaction-scoped write fence. Takes a shared row lock so a concurrent rotation or member
 * removal serialises with the write, then rejects stale epochs and pending rotations.
 * Returns the locked state. Throws SyncEncError (409) when the write must not proceed.
 */
export async function assertSyncEncWriteAllowed(workspaceId: string, envelopeEpoch: number, sql: DbClient): Promise<SyncEncState> {
  const [row] = await sql<{ epoch: number | null; rotation_required: boolean }[]>`
    SELECT encryption_epoch AS epoch, encryption_rotation_required AS rotation_required
    FROM flightdeck_pg_workspaces WHERE id = ${workspaceId} FOR SHARE
  `;
  if (!row || row.epoch === null) throw new SyncEncError(409, 'unsupported_crypto_capability', 'workspace is not sync-encrypted');
  const state = { epoch: Number(row.epoch), rotation_required: row.rotation_required };
  if (state.rotation_required) {
    throw new SyncEncError(409, 'encryption_rotation_required', 'a member was removed; rotate the workspace key before writing', { current_epoch: state.epoch });
  }
  if (envelopeEpoch !== state.epoch) {
    throw new SyncEncError(409, 'stale_encryption_epoch', 'envelope epoch is not the current workspace epoch', { current_epoch: state.epoch });
  }
  return state;
}

/** Structural plaintext-rejection: only the listed keys may appear. */
export function rejectSyncPlaintextFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).filter((key) => !allowed.includes(key));
  if (extra.length) {
    throw new SyncEncError(422, 'plaintext_write_rejected', `encrypted workspaces reject plaintext/unknown fields: ${extra.sort().join(', ')}`);
  }
}

export function requireSyncEnvelope(body: Record<string, unknown>): SyncEnvelope {
  if (body.enc === undefined || body.enc === null) {
    throw new SyncEncError(422, 'plaintext_write_rejected', 'encrypted workspaces require an enc envelope');
  }
  return parseSyncEnvelope(body.enc);
}

export function validateSyncNeutralName(kind: 'workspace' | 'scope' | 'channel', raw: unknown): string | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') return kind === 'workspace' ? 'Encrypted Workspace' : null;
  const value = String(raw).trim();
  const re = kind === 'workspace' ? NEUTRAL_WORKSPACE_NAME_RE : kind === 'scope' ? NEUTRAL_SCOPE_NAME_RE : NEUTRAL_CHANNEL_NAME_RE;
  if (!re.test(value)) {
    throw new SyncEncError(422, 'plaintext_write_rejected', `encrypted workspaces require a neutral structural ${kind} name; arbitrary clear names are rejected`);
  }
  return value;
}

export function parseKeyList(value: unknown): Array<{ npub: string; wrapped_key: string }> {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_KEYS_PER_REQUEST) {
    throw new SyncEncError(422, 'validation_error', `keys must be a non-empty array of at most ${MAX_KEYS_PER_REQUEST} entries`);
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new SyncEncError(422, 'validation_error', `keys[${index}] must be an object`);
    const record = entry as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'npub,wrapped_key') throw new SyncEncError(422, 'validation_error', `keys[${index}] must contain exactly npub and wrapped_key`);
    const npub = String(record.npub ?? '');
    try {
      const decoded = nip19.decode(npub);
      if (decoded.type !== 'npub' || nip19.npubEncode(decoded.data) !== npub) throw new Error('npub');
    } catch {
      throw new SyncEncError(422, 'validation_error', `keys[${index}].npub must be a canonical npub`);
    }
    if (seen.has(npub)) throw new SyncEncError(422, 'validation_error', `keys[${index}].npub is duplicated`);
    seen.add(npub);
    return { npub, wrapped_key: assertNip44V2Payload(record.wrapped_key, `keys[${index}].wrapped_key`) };
  });
}

export function parseEpoch(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw new SyncEncError(422, 'validation_error', `${label} must be a positive integer`);
  }
  return value;
}

export async function listWorkspaceMemberNpubs(workspaceId: string, sql: DbClient = getDb()): Promise<Array<{ actor_id: string; npub: string }>> {
  return sql<{ actor_id: string; npub: string }[]>`
    SELECT a.id AS actor_id, a.npub
    FROM flightdeck_pg_workspace_memberships m
    JOIN flightdeck_pg_actors a ON a.id = m.actor_id
    WHERE m.workspace_id = ${workspaceId}
    ORDER BY a.npub
  `;
}

export async function getSyncEncryptionStateFor(workspaceId: string, actorId: string, sql: DbClient = getDb()) {
  const state = await resolveSyncEncState(workspaceId, sql);
  if (!state) return serializeSyncEncSummary(null);
  const keys = await sql<{ epoch: number; wrapper_npub: string; wrapped_key: string; created_at: Date }[]>`
    SELECT epoch, wrapper_npub, wrapped_key, created_at
    FROM flightdeck_pg_sync_enc_keys
    WHERE workspace_id = ${workspaceId} AND recipient_actor_id = ${actorId}
    ORDER BY epoch ASC
  `;
  const missing = await sql<{ npub: string }[]>`
    SELECT a.npub
    FROM flightdeck_pg_workspace_memberships m
    JOIN flightdeck_pg_actors a ON a.id = m.actor_id
    WHERE m.workspace_id = ${workspaceId}
      AND NOT EXISTS (
        SELECT 1 FROM flightdeck_pg_sync_enc_keys k
        WHERE k.workspace_id = m.workspace_id AND k.recipient_actor_id = m.actor_id AND k.epoch = ${state.epoch}
      )
    ORDER BY a.npub
  `;
  return {
    ...serializeSyncEncSummary(state),
    members_missing_key: missing.map((row) => row.npub),
    my_keys: keys.map((row) => ({
      epoch: Number(row.epoch),
      wrapper_npub: row.wrapper_npub,
      wrapped_key: row.wrapped_key,
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    })),
  };
}

/** Publishes wrapped keys for existing members. Re-publishing replaces the earlier wrap. */
export async function publishSyncEncryptionKeys(input: {
  workspaceId: string;
  wrapperNpub: string;
  epoch: number;
  keys: Array<{ npub: string; wrapped_key: string }>;
}, sql: DbClient = getDb()): Promise<string[]> {
  return sql.begin(async (txRaw) => {
    const tx = txRaw as unknown as DbClient;
    const [ws] = await tx<{ epoch: number | null }[]>`
      SELECT encryption_epoch AS epoch FROM flightdeck_pg_workspaces WHERE id = ${input.workspaceId} FOR SHARE
    `;
    if (!ws || ws.epoch === null) throw new SyncEncError(409, 'unsupported_crypto_capability', 'workspace is not sync-encrypted');
    if (input.epoch > Number(ws.epoch)) throw new SyncEncError(409, 'stale_encryption_epoch', 'epoch is newer than the current workspace epoch', { current_epoch: Number(ws.epoch) });
    const stored: string[] = [];
    for (const key of input.keys) {
      const [recipient] = await tx<{ actor_id: string }[]>`
        SELECT a.id AS actor_id
        FROM flightdeck_pg_actors a
        JOIN flightdeck_pg_workspace_memberships m ON m.actor_id = a.id AND m.workspace_id = ${input.workspaceId}
        WHERE a.npub = ${key.npub}
      `;
      if (!recipient) throw new SyncEncError(422, 'recipient_not_member', 'keys can only be published for current workspace members', { npub: key.npub });
      await tx`
        INSERT INTO flightdeck_pg_sync_enc_keys (workspace_id, epoch, recipient_actor_id, recipient_npub, wrapper_npub, wrapped_key)
        VALUES (${input.workspaceId}, ${input.epoch}, ${recipient.actor_id}, ${key.npub}, ${input.wrapperNpub}, ${key.wrapped_key})
        ON CONFLICT (workspace_id, epoch, recipient_actor_id)
        DO UPDATE SET wrapper_npub = EXCLUDED.wrapper_npub, wrapped_key = EXCLUDED.wrapped_key, updated_at = NOW()
      `;
      stored.push(key.npub);
    }
    return stored;
  });
}

/** Advances to epoch+1. Requires a wrap for exactly every current member (people and agents). */
export async function rotateSyncEncryption(input: {
  workspaceId: string;
  wrapperNpub: string;
  expectedEpoch: number;
  epoch: number;
  keys: Array<{ npub: string; wrapped_key: string }>;
}, sql: DbClient = getDb()): Promise<SyncEncState> {
  if (input.epoch !== input.expectedEpoch + 1) throw new SyncEncError(422, 'validation_error', 'epoch must equal expected_epoch + 1');
  return sql.begin(async (txRaw) => {
    const tx = txRaw as unknown as DbClient;
    const [ws] = await tx<{ epoch: number | null }[]>`
      SELECT encryption_epoch AS epoch FROM flightdeck_pg_workspaces WHERE id = ${input.workspaceId} FOR UPDATE
    `;
    if (!ws || ws.epoch === null) throw new SyncEncError(409, 'unsupported_crypto_capability', 'workspace is not sync-encrypted');
    if (Number(ws.epoch) !== input.expectedEpoch) throw new SyncEncError(409, 'rotation_conflict', 'expected_epoch does not match the current epoch', { current_epoch: Number(ws.epoch) });
    const members = await listWorkspaceMemberNpubs(input.workspaceId, tx);
    const memberSet = new Set(members.map((m) => m.npub));
    const keySet = new Set(input.keys.map((k) => k.npub));
    const missing = [...memberSet].filter((n) => !keySet.has(n));
    const extra = [...keySet].filter((n) => !memberSet.has(n));
    if (missing.length || extra.length) {
      throw new SyncEncError(422, 'rotation_incomplete', 'keys must cover exactly the current workspace members', { missing, extra });
    }
    await tx`UPDATE flightdeck_pg_workspaces SET encryption_epoch = ${input.epoch}, encryption_rotation_required = FALSE, updated_at = NOW() WHERE id = ${input.workspaceId}`;
    for (const key of input.keys) {
      const member = members.find((m) => m.npub === key.npub)!;
      await tx`
        INSERT INTO flightdeck_pg_sync_enc_keys (workspace_id, epoch, recipient_actor_id, recipient_npub, wrapper_npub, wrapped_key)
        VALUES (${input.workspaceId}, ${input.epoch}, ${member.actor_id}, ${key.npub}, ${input.wrapperNpub}, ${key.wrapped_key})
      `;
    }
    return { epoch: input.epoch, rotation_required: false };
  });
}

// ---------------------------------------------------------------------------
// Fresh encrypted workspace creation
// ---------------------------------------------------------------------------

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
  Admins: ['channel.create'], Agents: [], People: [], Workspace: [],
};
const GROUP_CHANNEL_PERMISSIONS: Record<DefaultGroupName, readonly FlightDeckPgPermission[]> = {
  Admins: flightDeckPgManagePermissions,
  Agents: flightDeckPgContributePermissions,
  People: flightDeckPgContributePermissions,
  Workspace: flightDeckPgViewPermissions,
};
const CREATOR_PLACEHOLDER = 'Flight Deck PG Creator';

function isWorkspaceIdentityConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; table_name?: unknown };
  return e.code === '23505' && e.table_name === 'flightdeck_pg_workspaces';
}

export async function createSyncEncryptedWorkspace(input: {
  workspaceId: string;
  name: unknown;
  initialScopeName: unknown;
  initialChannelName: unknown;
  creatorNpub: string;
  keys: Array<{ npub: string; wrapped_key: string }>;
  towerBaseUrl: string;
}, sql: DbClient = getDb()) {
  const workspaceId = String(input.workspaceId || '').trim();
  if (!UUID_V4_RE.test(workspaceId)) {
    throw new SyncEncError(422, 'validation_error', 'workspace_id must be a client-allocated lowercase UUIDv4');
  }
  const name = validateSyncNeutralName('workspace', input.name)!;
  const scopeName = validateSyncNeutralName('scope', input.initialScopeName);
  const channelName = validateSyncNeutralName('channel', input.initialChannelName);
  if (channelName && !scopeName) throw new SyncEncError(422, 'validation_error', 'initial_channel_name requires initial_scope_name');
  if (input.keys.length !== 1 || input.keys[0]!.npub !== input.creatorNpub) {
    throw new SyncEncError(422, 'validation_error', 'keys must contain exactly the creator at workspace creation; publish other members afterwards');
  }
  const towerServiceNpub = config.service.npub || generatedFlightDeckPgWorkspaceServiceNpub('nstack-tower-local');
  const appNpub = config.flightDeck.appNpub;
  // Derived from the workspace id so client input can never collide with a standard workspace identity.
  const workspaceServiceNpub = generatedFlightDeckPgWorkspaceServiceNpub(`sync-enc:${workspaceId}`);

  try {
    return await sql.begin(async (txRaw) => {
      const tx = txRaw as unknown as DbClient;
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${towerServiceNpub}:${workspaceServiceNpub}:${appNpub}:fd-workspace-identity`}, 0))`;
      const [existing] = await tx<FlightDeckPgWorkspace[]>`
        SELECT id, tower_service_npub, workspace_service_npub, workspace_owner_npub, app_npub,
               name, slug, description, avatar_url, metadata, v4_workspace_id, created_by_actor_id, created_at, updated_at,
               encryption_epoch
        FROM flightdeck_pg_workspaces WHERE id = ${workspaceId} LIMIT 1
      ` as unknown as Array<FlightDeckPgWorkspace & { encryption_epoch: number | null }>;
      if (existing) {
        const isReplay = (existing as unknown as { encryption_epoch: number | null }).encryption_epoch !== null
          && existing.workspace_owner_npub === input.creatorNpub
          && existing.name === name;
        if (!isReplay) throw new SyncEncError(409, 'record_id_conflict', 'workspace_id already exists');
        const groupsRows = await tx<{ id: string; name: string }[]>`SELECT id, name FROM flightdeck_pg_groups WHERE workspace_id = ${workspaceId}`;
        const [scope] = await tx<{ id: string; default_channel_id: string | null }[]>`
          SELECT id, default_channel_id FROM flightdeck_pg_scopes WHERE workspace_id = ${workspaceId} ORDER BY created_at ASC LIMIT 1
        `;
        return {
          workspace: existing,
          descriptor: serializeFlightDeckPgWorkspaceDescriptor(existing, { towerBaseUrl: input.towerBaseUrl }),
          groups: Object.fromEntries(groupsRows.map((g) => [g.name, g.id])) as Record<string, string>,
          initial_scope_id: scope?.id ?? null,
          initial_channel_id: scope?.default_channel_id ?? null,
          state: (await resolveSyncEncState(workspaceId, tx))!,
          created: false,
          replayed: true,
        };
      }

      const creator = await resolveOrCreateFlightDeckPgActor(input.creatorNpub, 'human', { displayName: CREATOR_PLACEHOLDER, sql: tx });
      const [workspace] = await tx<FlightDeckPgWorkspace[]>`
        INSERT INTO flightdeck_pg_workspaces (
          id, tower_service_npub, workspace_service_npub, workspace_owner_npub, app_npub,
          name, description, metadata, created_by_actor_id, encryption_epoch
        ) VALUES (
          ${workspaceId}, ${towerServiceNpub}, ${workspaceServiceNpub}, ${input.creatorNpub}, ${appNpub},
          ${name}, NULL, ${tx.json(asDbJson({ encryption: { protocol: SYNC_ENC_PROTOCOL } }))},
          ${creator.id}, 1
        )
        RETURNING id, tower_service_npub, workspace_service_npub, workspace_owner_npub, app_npub,
                  name, slug, description, avatar_url, metadata, v4_workspace_id, created_by_actor_id, created_at, updated_at
      `;
      await tx`
        INSERT INTO flightdeck_pg_workspace_memberships (workspace_id, actor_id, role, created_by_actor_id)
        VALUES (${workspaceId}, ${creator.id}, 'owner', ${creator.id})
      `;
      await tx`
        INSERT INTO flightdeck_pg_sync_enc_keys (workspace_id, epoch, recipient_actor_id, recipient_npub, wrapper_npub, wrapped_key)
        VALUES (${workspaceId}, 1, ${creator.id}, ${input.creatorNpub}, ${input.creatorNpub}, ${input.keys[0]!.wrapped_key})
      `;

      const groups = {} as Record<DefaultGroupName, string>;
      for (const groupName of DEFAULT_GROUP_NAMES) {
        const [g] = await tx<{ id: string }[]>`
          INSERT INTO flightdeck_pg_groups (workspace_id, name, kind, created_by_actor_id)
          VALUES (${workspaceId}, ${groupName}, 'system', ${creator.id})
          ON CONFLICT (workspace_id, name) DO UPDATE SET kind = EXCLUDED.kind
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
            INSERT INTO flightdeck_pg_permission_grants (workspace_id, principal_type, principal_group_id, resource_type, permission, created_by_actor_id)
            VALUES (${workspaceId}, 'group', ${groups[groupName]}, 'workspace', ${permission}, ${creator.id})
          `;
        }
      }

      let initialScopeId: string | null = null;
      let initialChannelId: string | null = null;
      if (scopeName) {
        const [scope] = await tx<{ id: string }[]>`
          INSERT INTO flightdeck_pg_scopes (workspace_id, name, description, kind, owner_group_id, created_by_actor_id)
          VALUES (${workspaceId}, ${scopeName}, NULL, 'project', ${groups.Admins}, ${creator.id})
          RETURNING id
        `;
        initialScopeId = scope!.id;
        for (const groupName of DEFAULT_GROUP_NAMES) {
          for (const permission of GROUP_SCOPE_PERMISSIONS[groupName]) {
            await tx`
              INSERT INTO flightdeck_pg_permission_grants (workspace_id, principal_type, principal_group_id, resource_type, resource_scope_id, permission, created_by_actor_id)
              VALUES (${workspaceId}, 'group', ${groups[groupName]}, 'scope', ${initialScopeId}, ${permission}, ${creator.id})
            `;
          }
        }
        if (channelName) {
          const [channel] = await tx<{ id: string }[]>`
            INSERT INTO flightdeck_pg_channels (workspace_id, scope_id, name, description, kind, created_by_actor_id)
            VALUES (${workspaceId}, ${initialScopeId}, ${channelName}, NULL, 'channel', ${creator.id})
            RETURNING id
          `;
          initialChannelId = channel!.id;
          await tx`UPDATE flightdeck_pg_scopes SET default_channel_id = ${initialChannelId}, updated_at = NOW() WHERE workspace_id = ${workspaceId} AND id = ${initialScopeId}`;
          for (const groupName of DEFAULT_GROUP_NAMES) {
            for (const permission of GROUP_CHANNEL_PERMISSIONS[groupName]) {
              await tx`
                INSERT INTO flightdeck_pg_permission_grants (workspace_id, principal_type, principal_group_id, resource_type, resource_channel_id, permission, created_by_actor_id)
                VALUES (${workspaceId}, 'group', ${groups[groupName]}, 'channel', ${initialChannelId}, ${permission}, ${creator.id})
              `;
            }
          }
        }
      }
      const { app, created } = await ensureWorkspaceAppRegistration(workspace!.workspace_owner_npub, workspace!.app_npub, {
        appName: SYNC_ENC_WORKSPACE_APP_NAME,
        capabilities: [],
        createdByNpub: input.creatorNpub,
      }, tx);
      if (created) {
        await tx`
          INSERT INTO flightdeck_pg_audit_events (workspace_id, actor_id, action, resource_type, resource_id, metadata)
          VALUES (${workspaceId}, ${creator.id}, 'workspace_app_registration.create', 'workspace_app', ${app.id},
                  ${tx.json(asDbJson({ app_npub: workspace!.app_npub, app_name: SYNC_ENC_WORKSPACE_APP_NAME, capabilities: [], origin: 'sync_encryption_genesis' }))})
        `;
      }
      return {
        workspace: workspace!,
        descriptor: serializeFlightDeckPgWorkspaceDescriptor(workspace!, { towerBaseUrl: input.towerBaseUrl }),
        groups: groups as Record<string, string>,
        initial_scope_id: initialScopeId,
        initial_channel_id: initialChannelId,
        state: { epoch: 1, rotation_required: false } as SyncEncState,
        created: true,
        replayed: false,
      };
    });
  } catch (error) {
    if (isWorkspaceIdentityConflict(error)) throw new SyncEncError(409, 'record_id_conflict', 'workspace_id or workspace identity already exists');
    throw error;
  }
}

export { isLowerUuid };
