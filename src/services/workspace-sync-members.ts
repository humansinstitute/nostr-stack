import { getDb } from '../db';
import {
  SyncEncError,
  assertNip44V2Payload,
  isLowerUuid,
  verifySyncInviteProof,
  type SyncEnvelope,
} from '../crypto/sync-encryption';
import { authorizeFlightDeckPgOperation } from './flightdeck-pg-authorization';
import { createFlightDeckPgActorProfileOutboxEvent } from './flightdeck-pg-api';
import { createFlightDeckPgEnrollmentOutbox, enrollFlightDeckPgGroupMember } from './flightdeck-pg-enrollment';
import { assertSyncEncWriteAllowed } from './workspace-sync-encryption';

// Encrypted display names and confidential out-of-band invitation bindings for sync-encrypted workspaces.
// Contract: docs/contract/workspace-sync-encryption-v1.md sections 4.8 and 4.10.

type DbClient = ReturnType<typeof getDb>;
const HEX64 = /^[0-9a-f]{64}$/;
const INVITE_MAX_TTL_MS = 14 * 24 * 3600 * 1000;
const INVITE_DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000;

export type SyncProfileRow = { actor_id: string; npub: string; enc: SyncEnvelope; row_version: number; updated_at: Date };

export async function listSyncProfiles(workspaceId: string, sql: DbClient = getDb()): Promise<SyncProfileRow[]> {
  return sql<SyncProfileRow[]>`
    SELECT p.actor_id, a.npub, p.enc, p.row_version, p.updated_at
    FROM flightdeck_pg_sync_enc_profiles p
    JOIN flightdeck_pg_actors a ON a.id = p.actor_id
    JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id = p.workspace_id AND m.actor_id = p.actor_id
    WHERE p.workspace_id = ${workspaceId}
    ORDER BY a.npub
  `;
}

/** Compare-and-set upsert of one member's encrypted display name. The global actor display_name is never touched. */
export async function putSyncProfile(input: {
  workspaceId: string; targetActorId: string; writerActorId: string; envelope: SyncEnvelope; expectedRowVersion: number | null;
}): Promise<SyncProfileRow> {
  return getDb().begin(async (txRaw) => {
    const tx = txRaw as unknown as DbClient;
    await assertSyncEncWriteAllowed(input.workspaceId, input.envelope.epoch, tx);
    const [target] = await tx<{ npub: string }[]>`
      SELECT a.npub FROM flightdeck_pg_workspace_memberships m JOIN flightdeck_pg_actors a ON a.id = m.actor_id
      WHERE m.workspace_id = ${input.workspaceId} AND m.actor_id = ${input.targetActorId}
    `;
    if (!target) throw new SyncEncError(404, 'workspace_member_not_found', 'Workspace member not found');
    const [existing] = await tx<{ row_version: number }[]>`
      SELECT row_version FROM flightdeck_pg_sync_enc_profiles WHERE workspace_id = ${input.workspaceId} AND actor_id = ${input.targetActorId} FOR UPDATE
    `;
    let rowVersion: number;
    if (existing) {
      if (input.expectedRowVersion !== existing.row_version) {
        throw new SyncEncError(409, 'stale_row_version', 'profile row_version is stale', { current_row_version: existing.row_version });
      }
      const [row] = await tx<{ row_version: number }[]>`
        UPDATE flightdeck_pg_sync_enc_profiles
        SET enc = ${tx.json(input.envelope as unknown as Parameters<DbClient['json']>[0])}, row_version = row_version + 1,
            updated_by_actor_id = ${input.writerActorId}, updated_at = NOW()
        WHERE workspace_id = ${input.workspaceId} AND actor_id = ${input.targetActorId}
        RETURNING row_version
      `;
      rowVersion = row!.row_version;
    } else {
      if (input.expectedRowVersion !== null) {
        throw new SyncEncError(409, 'stale_row_version', 'profile does not exist yet; omit row_version to create it', { current_row_version: 0 });
      }
      await tx`
        INSERT INTO flightdeck_pg_sync_enc_profiles (workspace_id, actor_id, enc, updated_by_actor_id)
        VALUES (${input.workspaceId}, ${input.targetActorId}, ${tx.json(input.envelope as unknown as Parameters<DbClient['json']>[0])}, ${input.writerActorId})
      `;
      rowVersion = 1;
    }
    await createFlightDeckPgActorProfileOutboxEvent({
      workspaceId: input.workspaceId, changedActorId: input.targetActorId, actorId: input.writerActorId, displayName: '[encrypted]', actorNpub: target.npub,
    }, tx);
    return { actor_id: input.targetActorId, npub: target.npub, enc: input.envelope, row_version: rowVersion, updated_at: new Date() };
  });
}

type StoredWrap = { epoch: number; wrapped_key: string };

export function parseInviteWraps(value: unknown, currentEpoch: number): StoredWrap[] {
  if (!Array.isArray(value) || value.length !== currentEpoch) {
    throw new SyncEncError(422, 'validation_error', `wraps must contain exactly one entry for each retained epoch 1..${currentEpoch}`);
  }
  const seen = new Set<number>();
  const wraps = value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).sort().join(',') !== 'epoch,wrapped_key') {
      throw new SyncEncError(422, 'validation_error', `wraps[${index}] must contain exactly epoch and wrapped_key`);
    }
    const epoch = (entry as Record<string, unknown>).epoch;
    if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1 || epoch > currentEpoch || seen.has(epoch)) {
      throw new SyncEncError(422, 'validation_error', `wraps[${index}].epoch must be a unique retained epoch`);
    }
    seen.add(epoch);
    return { epoch, wrapped_key: assertNip44V2Payload((entry as Record<string, unknown>).wrapped_key, `wraps[${index}].wrapped_key`) };
  });
  return wraps.sort((a, b) => a.epoch - b.epoch);
}

export async function createSyncInvite(input: {
  workspaceId: string; issuerActorId: string; issuerNpub: string; inviteId: unknown; wrapPubkey: unknown; proofPubkey: unknown;
  wraps: unknown; expiresAt?: unknown;
}) {
  const inviteId = input.inviteId;
  if (!isLowerUuid(inviteId)) throw new SyncEncError(422, 'validation_error', 'invite_id must be a client-allocated lowercase UUID');
  const wrapPubkey = input.wrapPubkey;
  const proofPubkey = input.proofPubkey;
  if (typeof input.wrapPubkey !== 'string' || !HEX64.test(input.wrapPubkey)) throw new SyncEncError(422, 'validation_error', 'wrap_pubkey must be 64 lowercase hex characters');
  if (typeof input.proofPubkey !== 'string' || !HEX64.test(input.proofPubkey)) throw new SyncEncError(422, 'validation_error', 'proof_pubkey must be 64 lowercase hex characters');
  if (typeof wrapPubkey !== 'string' || typeof proofPubkey !== 'string') throw new SyncEncError(422, 'validation_error', 'public keys are required');
  if (wrapPubkey === proofPubkey) throw new SyncEncError(422, 'validation_error', 'wrap and proof keys must be independent');
  let expiresAt = new Date(Date.now() + INVITE_DEFAULT_TTL_MS);
  if (input.expiresAt !== undefined) {
    const parsed = typeof input.expiresAt === 'string' ? new Date(input.expiresAt) : null;
    if (!parsed || Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now() || parsed.getTime() > Date.now() + INVITE_MAX_TTL_MS) {
      throw new SyncEncError(422, 'validation_error', 'expires_at must be a future ISO time within 14 days');
    }
    expiresAt = parsed;
  }
  return getDb().begin(async (txRaw) => {
    const tx = txRaw as unknown as DbClient;
    const [ws] = await tx<{ epoch: number | null; rotation_required: boolean }[]>`
      SELECT encryption_epoch AS epoch, encryption_rotation_required AS rotation_required FROM flightdeck_pg_workspaces WHERE id = ${input.workspaceId} FOR SHARE
    `;
    if (!ws || ws.epoch === null) throw new SyncEncError(409, 'unsupported_crypto_capability', 'workspace is not sync-encrypted');
    if (ws.rotation_required) throw new SyncEncError(409, 'encryption_rotation_required', 'a member was removed; rotate the workspace key before inviting', { current_epoch: Number(ws.epoch) });
    const wraps = parseInviteWraps(input.wraps, Number(ws.epoch));
    const inserted = await tx`
      INSERT INTO flightdeck_pg_sync_enc_invites (workspace_id, invite_id, issuer_actor_id, issuer_npub, wrap_pubkey, proof_pubkey, wraps, expires_at)
      VALUES (${input.workspaceId}, ${inviteId}, ${input.issuerActorId}, ${input.issuerNpub}, ${wrapPubkey}, ${proofPubkey},
              ${tx.json(wraps as unknown as Parameters<DbClient['json']>[0])}, ${expiresAt})
      ON CONFLICT (workspace_id, invite_id) DO NOTHING
      RETURNING invite_id
    `;
    if (!inserted.length) throw new SyncEncError(409, 'invite_id_conflict', 'invite_id already exists');
    return { invite_id: inviteId, expires_at: expiresAt.toISOString(), epochs: wraps.map((wrap) => wrap.epoch) };
  });
}

export async function revokeSyncInvite(input: { workspaceId: string; inviteId: string; actorId: string; canManage: boolean }) {
  if (!isLowerUuid(input.inviteId)) throw new SyncEncError(404, 'invite_not_found', 'invite not found');
  const rows = await getDb()`
    UPDATE flightdeck_pg_sync_enc_invites SET revoked_at = NOW()
    WHERE workspace_id = ${input.workspaceId} AND invite_id = ${input.inviteId} AND revoked_at IS NULL
      AND (issuer_actor_id = ${input.actorId} OR ${input.canManage})
    RETURNING invite_id
  `;
  if (!rows.length) throw new SyncEncError(404, 'invite_not_found', 'invite not found, already revoked, or not yours to revoke');
  return { invite_id: input.inviteId, revoked: true };
}

/**
 * Redeems a binding. Possession of the invite secret is proved by a signature from the derived proof key over
 * this exact actor. Membership is created under the issuer's CURRENT invite authority and the default Workspace
 * group; scope and channel grants still decide effective access. The wrapped keys are returned only here.
 */
export async function redeemSyncInvite(input: {
  workspaceId: string; appNpub: string; inviteId: string; redeemerNpub: string; proof: unknown; workspaceGroupId: string | null;
}) {
  if (!isLowerUuid(input.inviteId)) throw new SyncEncError(404, 'invite_not_found', 'invite not found');
  return getDb().begin(async (txRaw) => {
    const tx = txRaw as unknown as DbClient;
    const [invite] = await tx<{
      issuer_actor_id: string; issuer_npub: string; wrap_pubkey: string; proof_pubkey: string; wraps: StoredWrap[];
      expires_at: Date; redeemed_by_npub: string | null; revoked_at: Date | null;
    }[]>`
      SELECT * FROM flightdeck_pg_sync_enc_invites WHERE workspace_id = ${input.workspaceId} AND invite_id = ${input.inviteId} FOR UPDATE
    `;
    // Unknown, expired, revoked and spent invites are indistinguishable from outside.
    const gone = () => new SyncEncError(404, 'invite_not_found', 'invite not found or no longer valid');
    if (!invite || invite.revoked_at || new Date(invite.expires_at).getTime() <= Date.now()) throw gone();
    if (invite.redeemed_by_npub && invite.redeemed_by_npub !== input.redeemerNpub) throw gone();
    verifySyncInviteProof(input.proof, {
      proofPubkey: invite.proof_pubkey, workspaceId: input.workspaceId, inviteId: input.inviteId,
      actorNpub: input.redeemerNpub, nowSeconds: Math.floor(Date.now() / 1000),
    });
    const [ws] = await tx<{ epoch: number; rotation_required: boolean }[]>`
      SELECT encryption_epoch AS epoch, encryption_rotation_required AS rotation_required FROM flightdeck_pg_workspaces WHERE id = ${input.workspaceId} FOR SHARE
    `;
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: invite.issuer_npub, appNpub: input.appNpub, workspaceId: input.workspaceId, permission: 'workspace.invite', resource: { type: 'workspace' },
    }, tx);
    if (!decision.allowed) throw gone();
    if (ws?.rotation_required) throw new SyncEncError(409, 'encryption_rotation_required', 'a member was removed; the workspace key must be rotated before new members join', { current_epoch: Number(ws.epoch) });
    if (!input.workspaceGroupId) throw new SyncEncError(409, 'unsupported_crypto_capability', 'workspace has no Workspace group to enroll into');
    const enrolled = await enrollFlightDeckPgGroupMember({
      workspaceId: input.workspaceId, groupId: input.workspaceGroupId, memberNpub: input.redeemerNpub, kind: 'human', createdByActorId: invite.issuer_actor_id,
    }, tx);
    if (enrolled.workspaceMemberCreated || enrolled.groupMemberCreated) {
      await createFlightDeckPgEnrollmentOutbox({ workspaceId: input.workspaceId, actorId: invite.issuer_actor_id, changedActorId: enrolled.actor.id }, tx);
    }
    await tx`
      UPDATE flightdeck_pg_sync_enc_invites SET redeemed_by_npub = ${input.redeemerNpub}, redeemed_at = COALESCE(redeemed_at, NOW())
      WHERE workspace_id = ${input.workspaceId} AND invite_id = ${input.inviteId}
    `;
    return {
      invite_id: input.inviteId,
      wrapper_npub: invite.issuer_npub,
      wrap_pubkey: invite.wrap_pubkey,
      wraps: invite.wraps,
      member_created: enrolled.workspaceMemberCreated,
      actor_id: enrolled.actor.id,
    };
  });
}
