import { getPublicKey, type Event } from 'nostr-tools';
import {
  E1_ERROR_CODES,
  E1_MAX_EPOCHS_PER_GRANT,
  E1Error,
  aes256GcmOpen,
  aes256GcmSeal,
  buildEpochManifestJ,
  buildInviteAnchorJ,
  buildPolicyManifestJ,
  buildRecipientProofJ,
  computeEpochPrevKeyProof,
  computeInviteBindingMac,
  computeKeyCommitment,
  computePolicyActiveKeyProof,
  createKeyGrantEvent,
  decodeBase64Url,
  decryptE1Content,
  encodeBase64Url,
  encodeJ,
  encodeJBytes,
  encryptE1Content,
  parseEpochManifestEvent,
  parseJ,
  parsePolicyManifestEvent,
  randomBytes,
  randomUuidV4,
  signE1Event,
  unwrapAndVerifyKeyGrant,
  verifyEpochManifestEvent,
  verifyInviteAnchorEvent,
  verifyKeyGrantOuterEvent,
  verifyPolicyManifestEvent,
  verifyRecipientProofAgainstAnchor,
  type E1AnchorMode,
  type E1BindingMode,
  type E1ContentHeader,
  type E1EpochChainLink,
  type E1EpochManifest,
  type E1ExpectedContentContext,
  type E1GrantTrust,
  type E1HistoryGrantMode,
  type E1InviteAnchor,
  type E1PolicyBootstrapTrust,
  type E1PolicyHeadPin,
  type E1PolicyManifest,
  type E1RecipientProof,
} from './workspace-e1.ts';

export type WorkspaceKeyringLockState = 'locked' | 'unlocked' | 'key_pending';

export type HeldEpochRecord = {
  epoch: string;
  key_id: string;
  key_commitment: string;
  epoch_manifest_digest: string;
  epoch_event?: Event;
  keyBytes: Uint8Array;
};

type ConsumedChallengeReceipt = {
  recipient_proof_event_id: string;
  recipient_pubkey: string;
  grantEvents: Event[];
  epochsGranted: string[];
};

export type WorkspaceKeyringState = {
  workspace_uuid: string;
  highest_policy_generation: number;
  minimum_content_generation: number;
  active_epoch: number;
  active_key_id: string;
  mode: E1PolicyManifest['mode'];
  compromise_fence: E1PolicyManifest['compromise_fence'];
  history_grant_mode: E1HistoryGrantMode;
  latest_policy_event: Event | null;
  latest_epoch_event: Event | null;
  epoch_events: Map<string, Event>;
  /** Keys held in memory; zeroed on lock(). */
  keys_by_epoch: Map<string, HeldEpochRecord>;
  /** Client-verified key-holder pubkeys backed by verified invite/grant lineage (never server membership). */
  trusted_holders: Set<string>;
  /** M6: atomic single-use consumption of (invitation_uuid:recipient_challenge) on inviter side. */
  consumed_invite_challenges: Map<string, ConsumedChallengeReceipt>;
};

export type WorkspaceKeyringPublicStatus = {
  workspace_uuid: string;
  lock_state: WorkspaceKeyringLockState;
  mode: E1PolicyManifest['mode'] | 'uninitialized';
  compromise_fence: E1PolicyManifest['compromise_fence'] | 'none';
  policy_generation: number;
  minimum_content_generation: number;
  active_epoch: number;
  active_key_id: string;
  held_epochs: string[];
};

export type E1OobInviteToken = {
  inviter_pubkey: string;
  anchor_event_id: string;
  epoch_manifest_digest: string;
  key_commitment: string;
  invite_secret: Uint8Array | null;
};

const BACKUP_MAGIC = 'nstack-keyring-backup';
const BACKUP_VERSION = '1';
const BACKUP_PBKDF2_ITERATIONS = 210_000;

async function deriveBackupKey(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
  const utf8 = new TextEncoder().encode(passphrase);
  const keyMat = await crypto.subtle.importKey('raw', utf8, 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(salt), iterations: BACKUP_PBKDF2_ITERATIONS },
    keyMat,
    256,
  );
  return new Uint8Array(bits);
}

/**
 * Shared JS/TS E1 Key Custody & Keyring Manager (ENC-02).
 *
 * Security invariants (aligned fail-closed with Opus B1-B7 & M2-M6):
 * - Keys are never returned in public status summaries or JSON stringification.
 * - `lock()` zeros all in-memory epoch key material immediately.
 * - `issueInviteKeyGrants()` enforces Opus N1/B4 recipient authorization and M6
 *   atomic single-use challenge consumption.
 * - `installKeyGrant()` enforces Opus B3 recipient-side OOB/anchor/roll trust pins,
 *   M2 epoch equivocation rejection, and B1/B2/B5 fail-closed policy verification.
 * - `manualRotateEpoch()` restricts `epoch_roll` wrapping strictly to `trusted_holders`
 *   (B4 client-verified holder set, never server-asserted membership).
 * - `decryptForWorkspace()` requires mandatory `expectedContentDigest` (B5).
 */
export class E1WorkspaceKeyring {
  private locked = false;
  private workspaces = new Map<string, WorkspaceKeyringState>();

  isLocked(): boolean {
    return this.locked;
  }

  lock(): void {
    for (const ws of this.workspaces.values()) {
      for (const rec of ws.keys_by_epoch.values()) {
        rec.keyBytes.fill(0);
      }
      ws.keys_by_epoch.clear();
    }
    this.locked = true;
  }

  unlock(): void {
    this.locked = false;
  }

  /** Safe non-secret summary; NEVER includes key bytes. */
  getWorkspaceStatus(workspaceUuid: string): WorkspaceKeyringPublicStatus {
    const ws = this.workspaces.get(workspaceUuid);
    if (!ws) {
      return {
        workspace_uuid: workspaceUuid,
        lock_state: this.locked ? 'locked' : 'key_pending',
        mode: 'uninitialized',
        compromise_fence: 'none',
        policy_generation: 0,
        minimum_content_generation: 0,
        active_epoch: 0,
        active_key_id: '',
        held_epochs: [],
      };
    }
    const heldEpochs = [...ws.keys_by_epoch.keys()].sort((a, b) => Number(a) - Number(b));
    const hasActiveKey = ws.active_epoch > 0 && ws.keys_by_epoch.has(String(ws.active_epoch));
    return {
      workspace_uuid: workspaceUuid,
      lock_state: this.locked ? 'locked' : (hasActiveKey ? 'unlocked' : 'key_pending'),
      mode: ws.mode,
      compromise_fence: ws.compromise_fence,
      policy_generation: ws.highest_policy_generation,
      minimum_content_generation: ws.minimum_content_generation,
      active_epoch: ws.active_epoch,
      active_key_id: ws.active_key_id,
      held_epochs: heldEpochs,
    };
  }

  /** Prevent accidental key leakage via JSON.stringify(keyring). */
  toJSON(): Record<string, WorkspaceKeyringPublicStatus> {
    const out: Record<string, WorkspaceKeyringPublicStatus> = {};
    for (const wsId of this.workspaces.keys()) {
      out[wsId] = this.getWorkspaceStatus(wsId);
    }
    return out;
  }

  private assertUnlocked(): void {
    if (this.locked) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace keyring is locked', 409);
    }
  }

  private getOrCreateWorkspace(workspaceUuid: string): WorkspaceKeyringState {
    let ws = this.workspaces.get(workspaceUuid);
    if (!ws) {
      ws = {
        workspace_uuid: workspaceUuid,
        highest_policy_generation: 0,
        minimum_content_generation: 0,
        active_epoch: 0,
        active_key_id: '',
        mode: 'standard',
        compromise_fence: 'none',
        history_grant_mode: 'all_retained',
        latest_policy_event: null,
        latest_epoch_event: null,
        epoch_events: new Map(),
        keys_by_epoch: new Map(),
        trusted_holders: new Set(),
        consumed_invite_challenges: new Map(),
      };
      this.workspaces.set(workspaceUuid, ws);
    }
    return ws;
  }

  private getPinnedEpochIds(ws: WorkspaceKeyringState): Map<string, string> {
    const pins = new Map<string, string>();
    for (const [ep, ev] of ws.epoch_events) {
      pins.set(ep, ev.id);
    }
    return pins;
  }

  private getPinnedPolicyHead(ws: WorkspaceKeyringState): E1PolicyHeadPin | null {
    if (!ws.latest_policy_event || ws.highest_policy_generation < 1) return null;
    return { generation: String(ws.highest_policy_generation), id: ws.latest_policy_event.id };
  }

  private requireEpochKey(workspaceUuid: string, epoch: string): HeldEpochRecord {
    this.assertUnlocked();
    const ws = this.workspaces.get(workspaceUuid);
    const rec = ws?.keys_by_epoch.get(epoch);
    if (!rec) {
      throw new E1Error(
        E1_ERROR_CODES.MISSING_EPOCH_KEY,
        `Missing epoch ${epoch} key for workspace ${workspaceUuid}`,
        409,
      );
    }
    return rec;
  }

  /**
   * B4: Extend the local client-verified holder set transitively from a signed invite grant G
   * issued by an already-verified holder in this workspace. Server membership lists MUST NEVER
   * be used to populate `trusted_holders`.
   */
  registerVerifiedHolderFromGrant(input: { workspace_uuid: string; grantEvent: Event }): string {
    this.assertUnlocked();
    const ws = this.workspaces.get(input.workspace_uuid);
    if (!ws || ws.keys_by_epoch.size === 0) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace not initialized', 409);
    }
    const grant = verifyKeyGrantOuterEvent(input.grantEvent);
    if (grant.workspace_uuid !== input.workspace_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Grant workspace mismatch');
    }
    if (grant.grant_reason !== 'invite') {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Only invite grants establish new verified holder lineage', 409);
    }
    if (!ws.trusted_holders.has(grant.issuer_pubkey)) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Grant issuer is not in client-verified holder set', 409);
    }
    ws.trusted_holders.add(grant.recipient_pubkey);
    return grant.recipient_pubkey;
  }

  getVerifiedHolders(workspaceUuid: string): string[] {
    const ws = this.workspaces.get(workspaceUuid);
    return ws ? [...ws.trusted_holders].sort() : [];
  }

  getActiveEpochInfo(workspaceUuid: string): {
    epoch: string;
    key_id: string;
    policy_generation: string;
    latest_policy_event: Event | null;
    latest_epoch_event: Event | null;
  } {
    this.assertUnlocked();
    const ws = this.workspaces.get(workspaceUuid);
    if (!ws || ws.active_epoch < 1 || !ws.keys_by_epoch.has(String(ws.active_epoch))) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, `Workspace ${workspaceUuid} has no unlocked active epoch key`, 409);
    }
    return {
      epoch: String(ws.active_epoch),
      key_id: ws.active_key_id,
      policy_generation: String(ws.highest_policy_generation),
      latest_policy_event: ws.latest_policy_event,
      latest_epoch_event: ws.latest_epoch_event,
    };
  }

  /**
   * Greenfield encrypted workspace genesis initialization (Opus C1 / ENC-13):
   * creates Epoch 1 key, signed E(1), and pinned encrypted genesis P(1) with
   * mode=encrypted_active and default history_grant_mode=all_retained.
   *
   * Fresh workspace policy creation NEVER converts legacy plaintext data; enforcing
   * that the workspace is genuinely empty and initialized atomically is a mandatory
   * server admission gate (ENC-03). Any attempt to convert from a previous standard
   * policy fails closed with 409 unsupported_crypto_capability (ENC-13).
   */
  async initializeEncryptedWorkspace(input: {
    workspace_uuid: string;
    issuerSecretKey: Uint8Array;
    capability_set_digest: string;
    history_grant_mode?: E1HistoryGrantMode;
    /** Forbidden (Opus C1 / ENC-13): standard -> encrypted conversion is blocked. */
    previousPolicyEvent?: never;
    createdAt?: number;
  }): Promise<{
    epochEvent: Event;
    policyEvent: Event;
    key_id: string;
    key_commitment: string;
  }> {
    this.assertUnlocked();
    if ('previousPolicyEvent' in input && (input as { previousPolicyEvent?: unknown }).previousPolicyEvent !== undefined) {
      throw new E1Error(
        E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
        'Conversion from a standard policy is blocked (ENC-13); start greenfield encrypted workspaces directly at encrypted genesis (generation 1)',
        409,
      );
    }
    const existingWs = this.workspaces.get(input.workspace_uuid);
    if (existingWs && (existingWs.latest_policy_event !== null || existingWs.highest_policy_generation > 0)) {
      throw new E1Error(
        E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
        'Workspace already has a pinned policy; existing-workspace conversion or re-initialization is blocked (ENC-13)',
        409,
      );
    }

    const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
    const issuerPubkey = getPublicKey(input.issuerSecretKey);
    const keyBytes = randomBytes(32);
    const keyId = randomUuidV4();
    const keyCommitment = await computeKeyCommitment(keyBytes, input.workspace_uuid, '1', keyId);

    const eManifest: E1EpochManifest = {
      workspace_uuid: input.workspace_uuid,
      epoch: '1',
      key_id: keyId,
      key_commitment: keyCommitment,
      previous_epoch_digest: '',
      issuer_pubkey: issuerPubkey,
      operation_uuid: randomUuidV4(),
      prev_key_proof: '',
    };
    const epochEvent = signE1Event('nstack-epoch-v1', buildEpochManifestJ(eManifest), input.issuerSecretKey, createdAt);

    const historyMode: E1HistoryGrantMode = input.history_grant_mode ?? 'all_retained';
    const pPartial = {
      workspace_uuid: input.workspace_uuid,
      generation: '1',
      previous_policy_digest: '',
      mode: 'encrypted_active' as const,
      active_epoch: '1',
      key_id: keyId,
      epoch_manifest_digest: epochEvent.id,
      capability_set_digest: input.capability_set_digest,
      minimum_content_generation: '1',
      history_grant_mode: historyMode,
      compromise_fence: 'none' as const,
      issuer_pubkey: issuerPubkey,
      operation_uuid: randomUuidV4(),
    };
    const activeProof = await computePolicyActiveKeyProof({ boundEpochKey: keyBytes, policy: pPartial });
    const policyEvent = signE1Event(
      'nstack-policy-v1',
      buildPolicyManifestJ({ ...pPartial, active_key_proof: activeProof }),
      input.issuerSecretKey,
      createdAt,
    );

    // Self-verify pinned encrypted genesis fail-closed via explicit_pin bootstrap before committing
    await verifyPolicyManifestEvent(policyEvent, {
      pinnedEpochEventIds: new Map(),
      pinnedPolicyHead: null,
      bootstrap: {
        kind: 'explicit_pin',
        policyEventId: policyEvent.id,
        epochEventId: epochEvent.id,
      },
      boundEpochEvent: epochEvent,
      boundEpochKey: keyBytes,
    });

    const ws = this.getOrCreateWorkspace(input.workspace_uuid);
    ws.highest_policy_generation = 1;
    ws.minimum_content_generation = 1;
    ws.active_epoch = 1;
    ws.active_key_id = keyId;
    ws.mode = 'encrypted_active';
    ws.compromise_fence = 'none';
    ws.history_grant_mode = historyMode;
    ws.latest_policy_event = policyEvent;
    ws.latest_epoch_event = epochEvent;
    ws.epoch_events.set('1', epochEvent);
    ws.keys_by_epoch.set('1', {
      epoch: '1',
      key_id: keyId,
      key_commitment: keyCommitment,
      epoch_manifest_digest: epochEvent.id,
      epoch_event: epochEvent,
      keyBytes,
    });
    ws.trusted_holders.add(issuerPubkey);

    return { epochEvent, policyEvent, key_id: keyId, key_commitment: keyCommitment };
  }

  /**
   * Create a signed Invite Anchor IA and two-way OOB token (Opus N1/B3, Neon R-3).
   * In `oob_secret_hmac` mode, `oobToken` MUST travel over an operator-independent channel
   * (copy-link fragment, QR, or existing E2E channel — NEVER host-sent email).
   */
  createInviteAnchor(input: {
    workspace_uuid: string;
    inviterSecretKey: Uint8Array;
    anchor_mode: E1AnchorMode;
    binding_mode: E1BindingMode;
    recipient_pubkey?: string;
    ttlSeconds?: number;
    createdAt?: number;
  }): {
    invitation_uuid: string;
    anchorEvent: Event;
    inviteSecret: Uint8Array | null;
    recipientChallenge: string;
    oobToken: E1OobInviteToken;
  } {
    this.assertUnlocked();
    const ws = this.workspaces.get(input.workspace_uuid);
    if (!ws || !ws.latest_policy_event || !ws.latest_epoch_event) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace encryption policy/epoch not initialized', 409);
    }
    const activeRec = this.requireEpochKey(input.workspace_uuid, String(ws.active_epoch));
    const inviterPubkey = getPublicKey(input.inviterSecretKey);
    const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
    const ttl = input.ttlSeconds ?? 3600;
    const invitationUuid = randomUuidV4();
    const recipientChallenge = encodeBase64Url(randomBytes(32));
    const inviteSecret = input.binding_mode === 'oob_secret_hmac' ? randomBytes(32) : null;

    const ia: E1InviteAnchor = {
      workspace_uuid: input.workspace_uuid,
      invitation_uuid: invitationUuid,
      inviter_pubkey: inviterPubkey,
      recipient_pubkey: input.anchor_mode === 'known_recipient' ? (input.recipient_pubkey ?? '') : '',
      anchor_mode: input.anchor_mode,
      binding_mode: input.binding_mode,
      policy_digest: ws.latest_policy_event.id,
      epoch_manifest_digest: ws.latest_epoch_event.id,
      key_commitment: activeRec.key_commitment,
      expires_seconds: String(createdAt + ttl),
      recipient_challenge: recipientChallenge,
    };
    const anchorEvent = signE1Event('nstack-invite-anchor-v1', buildInviteAnchorJ(ia), input.inviterSecretKey, createdAt);
    return {
      invitation_uuid: invitationUuid,
      anchorEvent,
      inviteSecret,
      recipientChallenge,
      oobToken: {
        inviter_pubkey: inviterPubkey,
        anchor_event_id: anchorEvent.id,
        epoch_manifest_digest: ws.latest_epoch_event.id,
        key_commitment: activeRec.key_commitment,
        invite_secret: inviteSecret,
      },
    };
  }

  /** Recipient signs RP proving key possession + OOB invite_secret HMAC if required (Opus N1/N3). */
  async signRecipientProof(input: {
    anchorEvent: Event;
    recipientSecretKey: Uint8Array;
    inviteSecret?: Uint8Array;
    createdAt?: number;
  }): Promise<Event> {
    const anchor = verifyInviteAnchorEvent(input.anchorEvent);
    const recipientPubkey = getPublicKey(input.recipientSecretKey);
    const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
    const anchorExpires = Number(anchor.expires_seconds);
    const expires = Math.min(anchorExpires, createdAt + 1800);
    const partial = {
      workspace_uuid: anchor.workspace_uuid,
      invitation_uuid: anchor.invitation_uuid,
      inviter_pubkey: anchor.inviter_pubkey,
      recipient_pubkey: recipientPubkey,
      anchor_event_id: input.anchorEvent.id,
      policy_digest: anchor.policy_digest,
      recipient_challenge: anchor.recipient_challenge,
      expires_seconds: String(expires),
    };
    let oobMac = '';
    if (anchor.binding_mode === 'oob_secret_hmac') {
      if (!input.inviteSecret) {
        throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'inviteSecret required for oob_secret_hmac anchor', 409);
      }
      oobMac = await computeInviteBindingMac({ inviteSecret: input.inviteSecret, proof: partial });
    }
    const rp: E1RecipientProof = { ...partial, oob_binding_mac: oobMac };
    return signE1Event('nstack-recipient-proof-v1', buildRecipientProofJ(rp), input.recipientSecretKey, createdAt);
  }

  /**
   * Issue bounded multi-epoch Key Grant(s) G for a verified invitee (Opus N1/B4/M6).
   * Refuses unconditionally with `recipient_unverified` if recipient identity binding fails
   * or if `(invitation_uuid, recipient_challenge)` was already consumed by a different RP/recipient.
   */
  async issueInviteKeyGrants(input: {
    workspace_uuid: string;
    inviterSecretKey: Uint8Array;
    anchorEvent: Event;
    recipientProofEvent: Event;
    inviteSecret?: Uint8Array;
    confirmedRecipientPubkey?: string;
    historyGrantMode?: E1HistoryGrantMode;
    selectedEpochs?: string[];
    nowSeconds?: number;
  }): Promise<{ grantEvents: Event[]; recipient_pubkey: string; epochsGranted: string[] }> {
    this.assertUnlocked();
    const { anchor, proof } = await verifyRecipientProofAgainstAnchor({
      anchorEvent: input.anchorEvent,
      proofEvent: input.recipientProofEvent,
      inviteSecret: input.inviteSecret,
      confirmedRecipientPubkey: input.confirmedRecipientPubkey,
      nowSeconds: input.nowSeconds,
    });
    if (anchor.workspace_uuid !== input.workspace_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Anchor workspace mismatch');
    }
    const ws = this.workspaces.get(input.workspace_uuid);
    if (!ws) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace keys not held by inviter', 409);
    }

    // M6: atomic single-use challenge consumption on the inviter side
    const challengeKey = `${anchor.invitation_uuid}:${anchor.recipient_challenge}`;
    const existing = ws.consumed_invite_challenges.get(challengeKey);
    if (existing) {
      if (
        existing.recipient_proof_event_id === input.recipientProofEvent.id
        && existing.recipient_pubkey === proof.recipient_pubkey
      ) {
        return {
          grantEvents: existing.grantEvents,
          recipient_pubkey: existing.recipient_pubkey,
          epochsGranted: existing.epochsGranted,
        };
      }
      throw new E1Error(
        E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
        'Invite recipient_challenge already consumed by a different proof or recipient',
        409,
      );
    }

    const mode: E1HistoryGrantMode = input.historyGrantMode ?? ws.history_grant_mode ?? 'all_retained';
    const allHeld = [...ws.keys_by_epoch.values()].sort((a, b) => Number(a.epoch) - Number(b.epoch));
    let targetKeys: HeldEpochRecord[];
    if (mode === 'all_retained') {
      targetKeys = allHeld;
    } else if (mode === 'current_only') {
      targetKeys = [this.requireEpochKey(input.workspace_uuid, String(ws.active_epoch))];
    } else {
      const wanted = new Set(input.selectedEpochs ?? []);
      targetKeys = allHeld.filter((k) => wanted.has(k.epoch));
    }
    if (targetKeys.length === 0) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'No epoch keys available to grant', 409);
    }

    const createdSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
    const grantEvents: Event[] = [];
    for (let i = 0; i < targetKeys.length; i += E1_MAX_EPOCHS_PER_GRANT) {
      const batch = targetKeys.slice(i, i + E1_MAX_EPOCHS_PER_GRANT);
      const created = await createKeyGrantEvent({
        issuerSecretKey: input.inviterSecretKey,
        workspace_uuid: input.workspace_uuid,
        recipient_pubkey: proof.recipient_pubkey,
        grant_uuid: randomUuidV4(),
        invitation_uuid: anchor.invitation_uuid,
        recipient_proof_event_id: input.recipientProofEvent.id,
        grant_reason: 'invite',
        policy_generation: String(ws.highest_policy_generation),
        created_seconds: createdSeconds,
        keys: batch.map((k) => ({
          epoch: k.epoch,
          key_id: k.key_id,
          epoch_manifest_digest: k.epoch_manifest_digest,
          keyBytes: k.keyBytes,
        })),
        recipientAuthorization: {
          kind: 'invite',
          anchorEvent: input.anchorEvent,
          recipientProofEvent: input.recipientProofEvent,
          inviteSecret: input.inviteSecret,
          confirmedRecipientPubkey: input.confirmedRecipientPubkey,
          nowSeconds: input.nowSeconds,
        },
      });
      grantEvents.push(created.event);
    }

    const epochsGranted = targetKeys.map((k) => k.epoch);
    ws.consumed_invite_challenges.set(challengeKey, {
      recipient_proof_event_id: input.recipientProofEvent.id,
      recipient_pubkey: proof.recipient_pubkey,
      grantEvents,
      epochsGranted,
    });
    ws.trusted_holders.add(proof.recipient_pubkey);
    return {
      grantEvents,
      recipient_pubkey: proof.recipient_pubkey,
      epochsGranted,
    };
  }

  /**
   * Unwrap and atomically install keys from a verified Grant G (Opus F2/B3/B5/M2, Neon R-4).
   * - `invite` grants MUST supply `trust: { kind: 'invite', pin, anchorEvent, recipientProofEvent }`
   *   carrying the out-of-band pinned inviter + anchor id.
   * - `epoch_roll` grants forward-verify contiguous epochs from the keyring's currently held epoch
   *   (explicit `trust` optional when this keyring already holds a verified epoch).
   * - `recovery_rewrap` grants MUST supply `trust: { kind: 'recovery_rewrap', pin }` and
   *   `pinnedPolicyEventId` (for bootstrap).
   */
  async installKeyGrant(input: {
    grantEvent: Event;
    recipientSecretKey?: Uint8Array;
    decryptNip44?: (issuerPubkeyHex: string, ciphertext: string) => Promise<string> | string;
    expectedRecipientPubkey: string;
    epochEvents: Event[];
    policyEvent: Event;
    trust?: E1GrantTrust;
    pinnedPolicyEventId?: string;
  }): Promise<{
    workspace_uuid: string;
    epochs_installed: string[];
    key_ids: string[];
    status: 'installed';
  }> {
    this.assertUnlocked();
    const outerGrant = verifyKeyGrantOuterEvent(input.grantEvent);
    const existingWs = this.workspaces.get(outerGrant.workspace_uuid);

    // Build merged epoch map while rejecting M2 equivocation against already-pinned epoch IDs
    const epochMap = new Map<string, Event>(existingWs?.epoch_events ?? []);
    for (const ev of input.epochEvents) {
      const parsed = parseEpochManifestEvent(ev);
      if (parsed.workspace_uuid !== outerGrant.workspace_uuid) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Epoch event workspace mismatch');
      }
      const alreadyPinned = existingWs?.epoch_events.get(parsed.epoch);
      if (alreadyPinned && alreadyPinned.id !== ev.id) {
        throw new E1Error(
          E1_ERROR_CODES.INVALID_E1_ENVELOPE,
          `Epoch ${parsed.epoch} equivocation detected (event id differs from pinned E)`,
        );
      }
      epochMap.set(parsed.epoch, ev);
    }

    // Resolve mandatory B3 trust lineage
    let trust: E1GrantTrust;
    if (input.trust) {
      trust = input.trust;
    } else if (outerGrant.grant_reason === 'epoch_roll' && existingWs?.latest_epoch_event && existingWs.active_epoch >= 1) {
      const heldKey = this.requireEpochKey(outerGrant.workspace_uuid, String(existingWs.active_epoch));
      trust = {
        kind: 'epoch_roll',
        heldEpochEvent: existingWs.latest_epoch_event,
        heldEpochKey: heldKey.keyBytes,
      };
    } else {
      throw new E1Error(
        E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
        'installKeyGrant requires explicit pinned trust lineage (invite/recovery pin or held epoch for roll)',
        409,
      );
    }

    const { grant, installedKeys } = await unwrapAndVerifyKeyGrant({
      grantEvent: input.grantEvent,
      recipientSecretKey: input.recipientSecretKey,
      decryptNip44: input.decryptNip44,
      expectedRecipientPubkey: input.expectedRecipientPubkey,
      verifiedEpochEventsByEpoch: epochMap,
      trust,
    });

    // Fail-closed policy verification composed with client pins (Opus B1/B2/B5/R3/Q1/Q8/M2/C1)
    const policyParsed = parsePolicyManifestEvent(input.policyEvent);
    if (policyParsed.workspace_uuid !== grant.workspace_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Policy workspace mismatch');
    }
    if (existingWs && Number(policyParsed.generation) < existingWs.highest_policy_generation) {
      throw new E1Error(E1_ERROR_CODES.STALE_EPOCH, 'Policy generation rollback rejected', 409);
    }

    const activeKeyFromBag = installedKeys.find((k) => k.epoch === policyParsed.active_epoch);
    const activeKeyBytes = activeKeyFromBag?.keyBytes ?? existingWs?.keys_by_epoch.get(policyParsed.active_epoch)?.keyBytes;
    const activeEpochEv = epochMap.get(policyParsed.active_epoch);
    if (!activeKeyBytes || !activeEpochEv) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Grant does not cover active policy epoch key', 409);
    }

    const pinnedEpochEventIds = existingWs ? this.getPinnedEpochIds(existingWs) : new Map<string, string>();
    const pinnedPolicyHead = existingWs ? this.getPinnedPolicyHead(existingWs) : null;
    let bootstrap: E1PolicyBootstrapTrust | undefined;
    let previousPolicyEvent: Event | undefined;
    let previousEpochEvent: Event | undefined;
    let previousEpochKey: Uint8Array | undefined;
    let intermediateEpochs: E1EpochChainLink[] | undefined;

    if (pinnedPolicyHead === null) {
      // Bootstrap: explicit out-of-band trust only (never implicit genesis trust)
      if (trust.kind === 'invite') {
        bootstrap = {
          kind: 'invite_anchor',
          pin: {
            inviter_pubkey: trust.pin.inviter_pubkey,
            anchor_event_id: trust.pin.anchor_event_id,
          },
          anchorEvent: trust.anchorEvent,
        };
      } else if (trust.kind === 'recovery_rewrap') {
        if (!input.pinnedPolicyEventId) {
          throw new E1Error(
            E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
            'Bootstrap recovery_rewrap requires explicit pinnedPolicyEventId',
            409,
          );
        }
        bootstrap = {
          kind: 'explicit_pin',
          policyEventId: input.pinnedPolicyEventId,
          epochEventId: trust.pin.anchor_epoch_event_id,
        };
      } else {
        throw new E1Error(
          E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
          'Cannot bootstrap policy without explicit invite_anchor or recovery pin',
          409,
        );
      }
    } else if (existingWs?.latest_policy_event && existingWs.latest_policy_event.id !== input.policyEvent.id) {
      // Advance from pinned policy head
      previousPolicyEvent = existingWs.latest_policy_event;
      const prevPol = parsePolicyManifestEvent(existingWs.latest_policy_event);
      if (prevPol.active_epoch !== '' && Number(policyParsed.active_epoch) > Number(prevPol.active_epoch)) {
        const prevEpNum = Number(prevPol.active_epoch);
        const nextEpNum = Number(policyParsed.active_epoch);
        previousEpochEvent = existingWs.epoch_events.get(prevPol.active_epoch);
        previousEpochKey = existingWs.keys_by_epoch.get(prevPol.active_epoch)?.keyBytes;
        if (nextEpNum > prevEpNum + 1) {
          intermediateEpochs = [];
          for (let ep = prevEpNum + 1; ep < nextEpNum; ep++) {
            const epStr = String(ep);
            const ev = epochMap.get(epStr);
            const kBytes = installedKeys.find((k) => k.epoch === epStr)?.keyBytes ?? existingWs.keys_by_epoch.get(epStr)?.keyBytes;
            if (!ev || !kBytes) {
              throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, `Missing intermediate epoch ${epStr} for policy advance`, 409);
            }
            intermediateEpochs.push({ epochEvent: ev, epochKey: kBytes });
          }
        }
      }
    }

    await verifyPolicyManifestEvent(input.policyEvent, {
      pinnedEpochEventIds,
      pinnedPolicyHead,
      bootstrap,
      previousPolicyEvent,
      boundEpochEvent: activeEpochEv,
      boundEpochKey: activeKeyBytes,
      previousEpochEvent,
      previousEpochKey,
      intermediateEpochs,
      highestVerifiedEpoch: existingWs && existingWs.active_epoch > 0 ? existingWs.active_epoch : undefined,
    });

    // Atomic commit into keyring memory (only creates workspace entry after full verification passes)
    const ws = this.getOrCreateWorkspace(outerGrant.workspace_uuid);
    for (const k of installedKeys) {
      const ev = epochMap.get(k.epoch)!;
      ws.epoch_events.set(k.epoch, ev);
      ws.keys_by_epoch.set(k.epoch, {
        epoch: k.epoch,
        key_id: k.key_id,
        key_commitment: k.key_commitment,
        epoch_manifest_digest: k.epoch_manifest_digest,
        epoch_event: ev,
        keyBytes: new Uint8Array(k.keyBytes),
      });
    }
    ws.highest_policy_generation = Number(policyParsed.generation);
    ws.minimum_content_generation = Number(policyParsed.minimum_content_generation);
    ws.active_epoch = Number(policyParsed.active_epoch);
    ws.active_key_id = policyParsed.key_id;
    ws.mode = policyParsed.mode;
    ws.compromise_fence = policyParsed.compromise_fence;
    ws.history_grant_mode = policyParsed.history_grant_mode;
    ws.latest_policy_event = input.policyEvent;
    ws.latest_epoch_event = activeEpochEv;
    ws.trusted_holders.add(grant.issuer_pubkey);
    ws.trusted_holders.add(input.expectedRecipientPubkey);

    return {
      workspace_uuid: grant.workspace_uuid,
      epochs_installed: installedKeys.map((k) => k.epoch),
      key_ids: installedKeys.map((k) => k.key_id),
      status: 'installed',
    };
  }

  /**
   * Manual epoch rotation (or compromise recovery roll).
   * Requires holding the current active epoch key; caller must have `workspace.manage` on NStack.
   * B4: Every recipient MUST be in `ws.trusted_holders` (client-verified holder set).
   */
  async manualRotateEpoch(input: {
    workspace_uuid: string;
    issuerSecretKey: Uint8Array;
    recipientPubkeys: string[];
    capability_set_digest?: string;
    advanceMinContentGeneration?: boolean;
    compromiseRecovery?: boolean;
    createdAt?: number;
  }): Promise<{
    epochEvent: Event;
    policyEvent: Event;
    grantEvents: Event[];
    newEpoch: string;
    newKeyId: string;
  }> {
    this.assertUnlocked();
    const ws = this.workspaces.get(input.workspace_uuid);
    if (!ws || !ws.latest_policy_event || !ws.latest_epoch_event) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace not initialized for rotation', 409);
    }
    const prevRec = this.requireEpochKey(input.workspace_uuid, String(ws.active_epoch));
    const prevPolicy = parsePolicyManifestEvent(ws.latest_policy_event);
    const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
    const issuerPubkey = getPublicKey(input.issuerSecretKey);

    // B4 fail-closed check before mutating local keyring state
    for (const recipientPubkey of input.recipientPubkeys) {
      if (recipientPubkey !== issuerPubkey && !ws.trusted_holders.has(recipientPubkey)) {
        throw new E1Error(
          E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
          `epoch_roll recipient ${recipientPubkey} is not in client-verified holder set`,
          409,
        );
      }
    }

    const newEpochNum = ws.active_epoch + 1;
    const newEpochStr = String(newEpochNum);
    const newKeyBytes = randomBytes(32);
    const newKeyId = randomUuidV4();
    const newCommitment = await computeKeyCommitment(newKeyBytes, input.workspace_uuid, newEpochStr, newKeyId);

    const ePartial = {
      workspace_uuid: input.workspace_uuid,
      epoch: newEpochStr,
      key_id: newKeyId,
      key_commitment: newCommitment,
      previous_epoch_digest: ws.latest_epoch_event.id,
      issuer_pubkey: issuerPubkey,
      operation_uuid: randomUuidV4(),
    };
    const prevKeyProof = await computeEpochPrevKeyProof({
      previousEpochKey: prevRec.keyBytes,
      previousKeyId: prevRec.key_id,
      manifest: ePartial,
    });
    const epochEvent = signE1Event(
      'nstack-epoch-v1',
      buildEpochManifestJ({ ...ePartial, prev_key_proof: prevKeyProof }),
      input.issuerSecretKey,
      createdAt,
    );

    const newGen = ws.highest_policy_generation + 1;
    const newMinGen = (input.compromiseRecovery || input.advanceMinContentGeneration)
      ? newGen
      : ws.minimum_content_generation;
    const pPartial = {
      workspace_uuid: input.workspace_uuid,
      generation: String(newGen),
      previous_policy_digest: ws.latest_policy_event.id,
      mode: 'encrypted_active' as const,
      active_epoch: newEpochStr,
      key_id: newKeyId,
      epoch_manifest_digest: epochEvent.id,
      capability_set_digest: input.capability_set_digest ?? prevPolicy.capability_set_digest,
      minimum_content_generation: String(newMinGen),
      history_grant_mode: ws.history_grant_mode,
      compromise_fence: input.compromiseRecovery ? ('rolled' as const) : ('none' as const),
      issuer_pubkey: issuerPubkey,
      operation_uuid: randomUuidV4(),
    };
    const activeProof = await computePolicyActiveKeyProof({ boundEpochKey: newKeyBytes, policy: pPartial });
    const policyEvent = signE1Event(
      'nstack-policy-v1',
      buildPolicyManifestJ({ ...pPartial, active_key_proof: activeProof }),
      input.issuerSecretKey,
      createdAt,
    );

    // Wrap new epoch key strictly to client-verified holders (B4)
    const grantEvents: Event[] = [];
    for (const recipientPubkey of input.recipientPubkeys) {
      if (recipientPubkey === issuerPubkey) continue;
      const g = await createKeyGrantEvent({
        issuerSecretKey: input.issuerSecretKey,
        workspace_uuid: input.workspace_uuid,
        recipient_pubkey: recipientPubkey,
        grant_uuid: randomUuidV4(),
        invitation_uuid: '',
        recipient_proof_event_id: '',
        grant_reason: 'epoch_roll',
        policy_generation: String(newGen),
        created_seconds: createdAt,
        keys: [{ epoch: newEpochStr, key_id: newKeyId, epoch_manifest_digest: epochEvent.id, keyBytes: newKeyBytes }],
        recipientAuthorization: {
          kind: 'verified_holder',
          verifiedHolderPubkeys: ws.trusted_holders,
        },
      });
      grantEvents.push(g.event);
    }

    ws.highest_policy_generation = newGen;
    ws.minimum_content_generation = newMinGen;
    ws.active_epoch = newEpochNum;
    ws.active_key_id = newKeyId;
    ws.mode = 'encrypted_active';
    ws.compromise_fence = input.compromiseRecovery ? 'rolled' : 'none';
    ws.latest_policy_event = policyEvent;
    ws.latest_epoch_event = epochEvent;
    ws.epoch_events.set(newEpochStr, epochEvent);
    ws.keys_by_epoch.set(newEpochStr, {
      epoch: newEpochStr,
      key_id: newKeyId,
      key_commitment: newCommitment,
      epoch_manifest_digest: epochEvent.id,
      epoch_event: epochEvent,
      keyBytes: newKeyBytes,
    });

    return { epochEvent, policyEvent, grantEvents, newEpoch: newEpochStr, newKeyId };
  }

  /** Known-compromise fence (step 1): pauses writes/admissions and advances minimum_content_generation. */
  async fenceCompromise(input: {
    workspace_uuid: string;
    issuerSecretKey: Uint8Array;
    createdAt?: number;
  }): Promise<{ policyEvent: Event; generation: number }> {
    this.assertUnlocked();
    const ws = this.workspaces.get(input.workspace_uuid);
    if (!ws || !ws.latest_policy_event || !ws.latest_epoch_event) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace not initialized', 409);
    }
    const activeRec = this.requireEpochKey(input.workspace_uuid, String(ws.active_epoch));
    const prevPolicy = parsePolicyManifestEvent(ws.latest_policy_event);
    const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
    const newGen = ws.highest_policy_generation + 1;
    const pPartial = {
      workspace_uuid: input.workspace_uuid,
      generation: String(newGen),
      previous_policy_digest: ws.latest_policy_event.id,
      mode: 'encrypted_paused' as const,
      active_epoch: String(ws.active_epoch),
      key_id: activeRec.key_id,
      epoch_manifest_digest: ws.latest_epoch_event.id,
      capability_set_digest: prevPolicy.capability_set_digest,
      minimum_content_generation: String(newGen),
      history_grant_mode: ws.history_grant_mode,
      compromise_fence: 'fenced' as const,
      issuer_pubkey: getPublicKey(input.issuerSecretKey),
      operation_uuid: randomUuidV4(),
    };
    const activeProof = await computePolicyActiveKeyProof({ boundEpochKey: activeRec.keyBytes, policy: pPartial });
    const policyEvent = signE1Event(
      'nstack-policy-v1',
      buildPolicyManifestJ({ ...pPartial, active_key_proof: activeProof }),
      input.issuerSecretKey,
      createdAt,
    );
    ws.highest_policy_generation = newGen;
    ws.minimum_content_generation = newGen;
    ws.mode = 'encrypted_paused';
    ws.compromise_fence = 'fenced';
    ws.latest_policy_event = policyEvent;
    return { policyEvent, generation: newGen };
  }

  /**
   * Verify and apply a remote policy update (e.g. compromise fence or policy change on a held epoch).
   * Fail-closed (Opus B1/B2/B5/R3/Q1/Q8/M2): enforces pinned epoch & policy heads, verifies
   * outgoing-key epoch continuity on epoch advances, and rejects rollbacks/downgrades/equivocation.
   */
  async verifyAndApplyPolicyUpdate(input: {
    workspace_uuid: string;
    policyEvent: Event;
    epochEvent?: Event;
    boundEpochKey?: Uint8Array;
    intermediateEpochs?: readonly E1EpochChainLink[];
  }): Promise<E1PolicyManifest> {
    this.assertUnlocked();
    const ws = this.workspaces.get(input.workspace_uuid);
    if (!ws || !ws.latest_policy_event) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'No pinned workspace baseline', 409);
    }
    const parsedCandidate = parsePolicyManifestEvent(input.policyEvent);
    if (parsedCandidate.workspace_uuid !== input.workspace_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Policy workspace mismatch');
    }

    const prevPolicy = parsePolicyManifestEvent(ws.latest_policy_event);
    const pinnedEpochEventIds = this.getPinnedEpochIds(ws);
    const pinnedPolicyHead = this.getPinnedPolicyHead(ws);

    const boundEpochEv = input.epochEvent ?? ws.epoch_events.get(parsedCandidate.active_epoch);
    const boundKeyBytes = input.boundEpochKey ?? ws.keys_by_epoch.get(parsedCandidate.active_epoch)?.keyBytes;
    const isSameHead = input.policyEvent.id === ws.latest_policy_event.id;
    // Allow non-genesis standard downgrade / C1 standard->encrypted refusal to surface the exact SDK error
    if (parsedCandidate.mode !== 'standard' && prevPolicy.mode !== 'standard' && (!boundKeyBytes || !boundEpochEv)) {
      throw new E1Error(
        E1_ERROR_CODES.MISSING_EPOCH_KEY,
        'Cannot verify policy active_key_proof without held bound epoch key (install epoch_roll grant first)',
        409,
      );
    }

    const isEpochAdvance = !isSameHead
      && prevPolicy.active_epoch !== ''
      && parsedCandidate.active_epoch !== ''
      && Number(parsedCandidate.active_epoch) > Number(prevPolicy.active_epoch);

    let previousEpochEvent: Event | undefined;
    let previousEpochKey: Uint8Array | undefined;
    // Set only on an epoch advance, after the bound E and key are confirmed present.
    let advanceBoundEpochEvent: Event | null = null;
    if (isEpochAdvance) {
      previousEpochEvent = ws.epoch_events.get(prevPolicy.active_epoch);
      previousEpochKey = ws.keys_by_epoch.get(prevPolicy.active_epoch)?.keyBytes;
      if (!previousEpochEvent || !previousEpochKey) {
        throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Cannot verify epoch advance continuity without pinned previous epoch key', 409);
      }
      if (!boundEpochEv || !boundKeyBytes) {
        throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Epoch advance requires the bound epoch event and key', 409);
      }
      advanceBoundEpochEvent = boundEpochEv;
    }

    const candidate = await verifyPolicyManifestEvent(input.policyEvent, {
      pinnedEpochEventIds,
      pinnedPolicyHead,
      previousPolicyEvent: isSameHead ? undefined : ws.latest_policy_event,
      boundEpochEvent: boundEpochEv,
      boundEpochKey: boundKeyBytes,
      previousEpochEvent,
      previousEpochKey,
      intermediateEpochs: isEpochAdvance ? input.intermediateEpochs : undefined,
      highestVerifiedEpoch: ws.active_epoch,
    });

    if (advanceBoundEpochEvent) {
      for (const link of input.intermediateEpochs ?? []) {
        const lm = parseEpochManifestEvent(link.epochEvent);
        ws.epoch_events.set(lm.epoch, link.epochEvent);
      }
      ws.epoch_events.set(candidate.active_epoch, advanceBoundEpochEvent);
      ws.latest_epoch_event = advanceBoundEpochEvent;
    }
    ws.highest_policy_generation = Number(candidate.generation);
    ws.minimum_content_generation = Number(candidate.minimum_content_generation);
    ws.active_epoch = Number(candidate.active_epoch);
    ws.active_key_id = candidate.key_id;
    ws.mode = candidate.mode;
    ws.compromise_fence = candidate.compromise_fence;
    ws.history_grant_mode = candidate.history_grant_mode;
    ws.latest_policy_event = input.policyEvent;
    return candidate;
  }

  /** Encrypt content using the active epoch key for this workspace. */
  async encryptWithActiveEpoch(input: {
    workspace_uuid: string;
    app_namespace: string;
    family: string;
    record_uuid: string;
    revision_write_uuid: string;
    purpose: E1ContentHeader['purpose'];
    channel_uuid: string;
    thread_uuid: string;
    scope_uuid: string;
    parent_family: string;
    parent_record_uuid: string;
    thread_mode: E1ContentHeader['thread_mode'];
    plaintext: Uint8Array;
  }) {
    const active = this.getActiveEpochInfo(input.workspace_uuid);
    const rec = this.requireEpochKey(input.workspace_uuid, active.epoch);
    return encryptE1Content({
      epochKey: rec.keyBytes,
      header: {
        workspace_uuid: input.workspace_uuid,
        app_namespace: input.app_namespace,
        family: input.family,
        record_uuid: input.record_uuid,
        revision_write_uuid: input.revision_write_uuid,
        purpose: input.purpose,
        epoch: active.epoch,
        key_id: active.key_id,
        policy_generation: active.policy_generation,
        channel_uuid: input.channel_uuid,
        thread_uuid: input.thread_uuid,
        scope_uuid: input.scope_uuid,
        parent_family: input.parent_family,
        parent_record_uuid: input.parent_record_uuid,
        thread_mode: input.thread_mode,
      },
      plaintext: input.plaintext,
    });
  }

  /**
   * Decrypt content using the exact historical or active epoch key referenced in H[9].
   * B5: `expectedContentDigest` (the signed M[3]) is mandatory.
   */
  async decryptForWorkspace(input: {
    workspace_uuid: string;
    epoch: string;
    containerBytes: Uint8Array;
    expectedContext: E1ExpectedContentContext;
    expectedContentDigest: string;
  }) {
    const rec = this.requireEpochKey(input.workspace_uuid, input.epoch);
    return decryptE1Content({
      epochKey: rec.keyBytes,
      containerBytes: input.containerBytes,
      expectedContext: input.expectedContext,
      expectedContentDigest: input.expectedContentDigest,
    });
  }

  /**
   * Export an independently passphrase-protected offline recovery backup of all historical
   * epoch keys and verified E/P trust anchors for one workspace.
   */
  async exportOfflineRecoveryBackup(passphrase: string, workspaceUuid: string): Promise<string> {
    this.assertUnlocked();
    if (!passphrase || passphrase.length < 12) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Recovery backup passphrase must be at least 12 characters');
    }
    const ws = this.workspaces.get(workspaceUuid);
    if (!ws || ws.keys_by_epoch.size === 0 || !ws.latest_policy_event) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'No workspace keys to back up', 409);
    }
    const salt = randomBytes(32);
    const nonce = randomBytes(12);
    const backupKey = await deriveBackupKey(passphrase, salt);
    const saltB64 = encodeBase64Url(salt);
    const nonceB64 = encodeBase64Url(nonce);
    const header = [BACKUP_MAGIC, BACKUP_VERSION, workspaceUuid, saltB64, nonceB64];
    const aad = encodeJBytes(['nstack-keyring-backup-aad', '1', header]);

    const payload = JSON.stringify({
      workspace_uuid: workspaceUuid,
      highest_policy_generation: ws.highest_policy_generation,
      minimum_content_generation: ws.minimum_content_generation,
      active_epoch: ws.active_epoch,
      active_key_id: ws.active_key_id,
      mode: ws.mode,
      compromise_fence: ws.compromise_fence,
      history_grant_mode: ws.history_grant_mode,
      latest_policy_event: ws.latest_policy_event,
      latest_epoch_event: ws.latest_epoch_event,
      trusted_holders: [...ws.trusted_holders],
      epochs: [...ws.keys_by_epoch.values()]
        .sort((a, b) => Number(a.epoch) - Number(b.epoch))
        .map((k) => ({
          epoch: k.epoch,
          key_id: k.key_id,
          key_commitment: k.key_commitment,
          epoch_manifest_digest: k.epoch_manifest_digest,
          epoch_event: k.epoch_event ?? null,
          key_b64url: encodeBase64Url(k.keyBytes),
        })),
    });

    const ct = await aes256GcmSeal(backupKey, nonce, new TextEncoder().encode(payload), aad);
    backupKey.fill(0);
    return encodeJ([header, encodeBase64Url(ct)]);
  }

  /**
   * Restore a workspace keyring (including all historical epoch keys and trust anchors)
   * from an independently protected offline backup, verifying commit(K), contiguous E lineage,
   * and latest P active_key_proof before committing.
   */
  async importOfflineRecoveryBackup(backupBlob: string, passphrase: string): Promise<WorkspaceKeyringPublicStatus> {
    this.assertUnlocked();
    const parsed = parseJ(backupBlob);
    if (parsed.length !== 2 || !Array.isArray(parsed[0]) || typeof parsed[1] !== 'string') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Malformed offline recovery backup');
    }
    const header = parsed[0] as string[];
    if (header.length !== 5 || header[0] !== BACKUP_MAGIC || header[1] !== BACKUP_VERSION) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Unsupported offline recovery backup header');
    }
    const workspaceUuid = header[2]!;
    const salt = decodeBase64Url(header[3]!, { exactLength: 32, fieldName: 'backup.salt' });
    const nonce = decodeBase64Url(header[4]!, { exactLength: 12, fieldName: 'backup.nonce' });
    const ct = decodeBase64Url(parsed[1], { minLength: 16, fieldName: 'backup.ct' });
    const aad = encodeJBytes(['nstack-keyring-backup-aad', '1', header]);
    const backupKey = await deriveBackupKey(passphrase, salt);
    let plainBytes: Uint8Array;
    try {
      plainBytes = await aes256GcmOpen(backupKey, nonce, ct, aad);
    } finally {
      backupKey.fill(0);
    }
    const data = JSON.parse(new TextDecoder().decode(plainBytes));
    if (data.workspace_uuid !== workspaceUuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Backup workspace mismatch');
    }

    const stagedKeys = new Map<string, HeldEpochRecord>();
    const stagedEpochEvents = new Map<string, Event>();
    const sortedEntries = [...data.epochs].sort((a, b) => Number(a.epoch) - Number(b.epoch));
    let prevEv: Event | undefined;
    let prevKey: Uint8Array | undefined;
    let prevEpochNum: number | undefined;
    for (const entry of sortedEntries) {
      const keyBytes = decodeBase64Url(entry.key_b64url, { exactLength: 32, fieldName: 'backup.key' });
      const recomputed = await computeKeyCommitment(keyBytes, workspaceUuid, entry.epoch, entry.key_id);
      if (recomputed !== entry.key_commitment) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Restored key commitment mismatch at epoch ${entry.epoch}`);
      }
      if (entry.epoch_event) {
        const parsedEpoch = parseEpochManifestEvent(entry.epoch_event);
        const curEpochNum = Number(parsedEpoch.epoch);
        if (prevEv && prevKey && prevEpochNum !== undefined && curEpochNum === prevEpochNum + 1) {
          await verifyEpochManifestEvent(entry.epoch_event, {
            previousEpochEvent: prevEv,
            previousEpochKey: prevKey,
            epochKey: keyBytes,
          });
        } else {
          await verifyEpochManifestEvent(entry.epoch_event, {
            pinnedEpochEventId: entry.epoch_event.id,
            epochKey: keyBytes,
          });
        }
        stagedEpochEvents.set(entry.epoch, entry.epoch_event);
        prevEv = entry.epoch_event;
        prevKey = keyBytes;
        prevEpochNum = curEpochNum;
      }
      stagedKeys.set(entry.epoch, {
        epoch: entry.epoch,
        key_id: entry.key_id,
        key_commitment: entry.key_commitment,
        epoch_manifest_digest: entry.epoch_manifest_digest,
        epoch_event: entry.epoch_event ?? undefined,
        keyBytes,
      });
    }

    // Verify restored latest policy against restored pinned epoch & policy head (re-verify mode)
    if (data.latest_policy_event) {
      const pol = parsePolicyManifestEvent(data.latest_policy_event);
      if (pol.mode !== 'encrypted_active' && pol.mode !== 'encrypted_paused') {
        throw new E1Error(
          E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
          'Offline encrypted keyring backup cannot restore a standard or converting policy (ENC-13)',
          409,
        );
      }
      const activeEv = stagedEpochEvents.get(pol.active_epoch);
      const activeKey = stagedKeys.get(pol.active_epoch)?.keyBytes;
      if (!activeEv || !activeKey) {
        throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Backup missing active epoch event or key for latest policy', 409);
      }
      const restoredPins = new Map<string, string>();
      for (const [ep, ev] of stagedEpochEvents) {
        restoredPins.set(ep, ev.id);
      }
      await verifyPolicyManifestEvent(data.latest_policy_event, {
        pinnedEpochEventIds: restoredPins,
        pinnedPolicyHead: { generation: pol.generation, id: data.latest_policy_event.id },
        boundEpochEvent: activeEv,
        boundEpochKey: activeKey,
      });
    }

    const ws = this.getOrCreateWorkspace(workspaceUuid);
    ws.highest_policy_generation = Number(data.highest_policy_generation);
    ws.minimum_content_generation = Number(data.minimum_content_generation);
    ws.active_epoch = Number(data.active_epoch);
    ws.active_key_id = String(data.active_key_id);
    ws.mode = data.mode;
    ws.compromise_fence = data.compromise_fence;
    ws.history_grant_mode = data.history_grant_mode;
    ws.latest_policy_event = data.latest_policy_event;
    ws.latest_epoch_event = data.latest_epoch_event;
    ws.epoch_events = stagedEpochEvents;
    ws.keys_by_epoch = stagedKeys;
    ws.trusted_holders = new Set(data.trusted_holders ?? []);
    return this.getWorkspaceStatus(workspaceUuid);
  }
}
