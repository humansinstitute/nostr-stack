import { getPublicKey, type Event } from 'nostr-tools';
import {
  E1_ERROR_CODES,
  E1_MAX_EPOCHS_PER_GRANT,
  E1Error,
  aes256GcmOpen,
  aes256GcmSeal,
  assertHex64,
  buildEpochManifestJ,
  buildInviteAnchorJ,
  buildPolicyManifestJ,
  buildRecipientProofJ,
  computeEpochPrevKeyProof,
  computeInviteBindingMac,
  computeKeyCommitment,
  computePolicyActiveKeyProof,
  constantTimeEqual,
  createKeyGrantEvent,
  decodeBase64Url,
  decryptE1Content,
  e1SignerPubkey,
  encodeBase64Url,
  encodeJ,
  encodeJBytes,
  encryptE1Content,
  parseEpochManifestEvent,
  parseInstructionEvent,
  parseJ,
  parsePolicyManifestEvent,
  randomBytes,
  randomUuidV4,
  signE1Event,
  signE1EventWith,
  unwrapAndVerifyKeyGrant,
  verifyEpochManifestEvent,
  verifyInstructionForExecution as verifyInstructionForExecutionWithKey,
  verifyInviteAnchorEvent,
  verifyKeyGrantOuterEvent,
  verifyPolicyManifestEvent,
  verifyWriteManifestEvent,
  verifyRecipientProofAgainstAnchor,
  type E1AnchorMode,
  type E1BindingMode,
  type E1ContentHeader,
  type E1EpochChainLink,
  type E1EpochManifest,
  type E1ExecutionDecision,
  type E1ExecutionInput,
  type E1ExpectedContentContext,
  type E1GrantTrust,
  type E1HistoryGrantMode,
  type E1IdentityProvider,
  type E1InviteAnchor,
  type E1PolicyBootstrapTrust,
  type E1PolicyHeadPin,
  type E1PolicyManifest,
  type E1RecipientProof,
  type E1Signer,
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
  /** Non-secret id of the uncommitted prepared policy change, if any (persist it before posting). */
  pending_candidate_id: string | null;
};

export type E1OobInviteToken = {
  inviter_pubkey: string;
  anchor_event_id: string;
  epoch_manifest_digest: string;
  key_commitment: string;
  invite_secret: Uint8Array | null;
};

/**
 * A signed but not yet committed policy change (frozen bytes for posting, retry and reconcile).
 * New key material stays private inside the keyring; the committed head is unchanged until
 * `commitPreparedPolicyChange` is called with the server-accepted policy event id.
 */
export type E1PreparedPolicyChange = Readonly<{
  kind: 'genesis' | 'epoch_roll' | 'compromise_fence';
  workspace_uuid: string;
  candidate_id: string;
  base_policy_event_id: string | null;
  /**
   * Committed policy generation the candidate extends (0 for genesis); the candidate is base + 1.
   * Transport sends it as `expected_policy_generation` on the policy POST.
   */
  base_policy_generation: number;
  /**
   * Membership revision the roll recipients were checked against (`expected_membership_revision`);
   * null for genesis and fences, or when the caller supplied none.
   */
  membership_revision: number | null;
  policyEvent: Event;
  epochEvent: Event | null;
  grantEvents: readonly Event[];
}>;

/** App-supplied protection for persisted keyring state (e.g. a non-extractable WebCrypto key). */
export interface E1StateProtector {
  protect(plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  unprotect(ciphertext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
}

/** Principal/device context bound into the protected-state AAD. */
export type E1StateBinding = { principal_pubkey: string; device_id: string };

type PendingChange = {
  descriptor: E1PreparedPolicyChange;
  /** New epoch key for genesis/roll; null for a fence. */
  newKey: HeldEpochRecord | null;
};

export type E1GenesisInput = {
  workspace_uuid: string;
  issuerSecretKey?: Uint8Array;
  issuerIdentity?: E1IdentityProvider;
  capability_set_digest: string;
  history_grant_mode?: E1HistoryGrantMode;
  /** Forbidden (Opus C1 / ENC-13): standard -> encrypted conversion is blocked. */
  previousPolicyEvent?: never;
  createdAt?: number;
};

export type E1RotationInput = {
  workspace_uuid: string;
  issuerSecretKey?: Uint8Array;
  issuerIdentity?: E1IdentityProvider;
  recipientPubkeys: string[];
  /**
   * Verified current-membership snapshot supplied by transport (the server CAS rechecks it).
   * Every roll recipient must be a client-verified holder AND a current member.
   */
  currentMemberPubkeys: readonly string[];
  /**
   * Revision of that membership snapshot (`current_member_pubkeys` and `membership_revision` come
   * from the same atomic server read). Recorded and persisted on the prepared roll; live transport
   * supplies it because the server requires `expected_membership_revision` on an epoch advance.
   */
  membershipRevision?: number;
  capability_set_digest?: string;
  advanceMinContentGeneration?: boolean;
  compromiseRecovery?: boolean;
  createdAt?: number;
};

export type E1FenceInput = {
  workspace_uuid: string;
  issuerSecretKey?: Uint8Array;
  issuerIdentity?: E1IdentityProvider;
  createdAt?: number;
};

export type E1InviteAnchorInput = {
  workspace_uuid: string;
  anchor_mode: E1AnchorMode;
  binding_mode: E1BindingMode;
  recipient_pubkey?: string;
  ttlSeconds?: number;
  createdAt?: number;
};

export type E1InviteAnchorResult = {
  invitation_uuid: string;
  anchorEvent: Event;
  inviteSecret: Uint8Array | null;
  recipientChallenge: string;
  oobToken: E1OobInviteToken;
};

const BACKUP_MAGIC = 'nstack-keyring-backup';
const BACKUP_VERSION = '1';
const BACKUP_PBKDF2_ITERATIONS = 210_000;
const STATE_MAGIC = 'nstack-keyring-state';
const STATE_VERSION = '1';
const SNAPSHOT_VERSION = 2;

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

function assertBackupPassphrase(passphrase: string): void {
  if (!passphrase || passphrase.length < 12) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Recovery backup passphrase must be at least 12 characters');
  }
}

/** The existing PBKDF2-SHA256(210k) + AES-256-GCM backup protection as a state protector. */
export function passphraseStateProtector(passphrase: string): E1StateProtector {
  assertBackupPassphrase(passphrase);
  return {
    async protect(plaintext, aad) {
      const salt = randomBytes(32);
      const nonce = randomBytes(12);
      const key = await deriveBackupKey(passphrase, salt);
      try {
        const ct = await aes256GcmSeal(key, nonce, plaintext, aad);
        const out = new Uint8Array(44 + ct.length);
        out.set(salt, 0);
        out.set(nonce, 32);
        out.set(ct, 44);
        return out;
      } finally {
        key.fill(0);
      }
    },
    async unprotect(ciphertext, aad) {
      if (ciphertext.length < 44 + 16) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Protected state is malformed');
      }
      const key = await deriveBackupKey(passphrase, ciphertext.subarray(0, 32));
      try {
        return await aes256GcmOpen(key, ciphertext.subarray(32, 44), ciphertext.subarray(44), aad);
      } finally {
        key.fill(0);
      }
    },
  };
}

function resolveSigner(secret: Uint8Array | undefined, identity: E1IdentityProvider | undefined, label: string): E1Signer {
  if ((secret === undefined) === (identity === undefined)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Exactly one of ${label}SecretKey or ${label}Identity is required`);
  }
  return secret ?? identity!;
}

/** Snapshot CAS fields must already be JSON numbers; strings, booleans and arrays are never coerced. */
function strictNumber(value: unknown): number {
  if (typeof value !== 'number') {
    throw stateFailure('has a non-numeric prepared-change field');
  }
  return value;
}

function assertMembershipRevision(revision: number | undefined): number | null {
  if (revision === undefined) return null;
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'membershipRevision must be a non-negative integer');
  }
  return revision;
}

function freezeDescriptor(d: E1PreparedPolicyChange): E1PreparedPolicyChange {
  const copy = structuredClone({ ...d, grantEvents: [...d.grantEvents] });
  for (const ev of [copy.policyEvent, copy.epochEvent, ...copy.grantEvents]) {
    if (ev) {
      for (const t of ev.tags) Object.freeze(t);
      Object.freeze(ev.tags);
      Object.freeze(ev);
    }
  }
  Object.freeze(copy.grantEvents);
  return Object.freeze(copy);
}

function stateFailure(what: string, code: (typeof E1_ERROR_CODES)[keyof typeof E1_ERROR_CODES] = E1_ERROR_CODES.INVALID_E1_ENVELOPE, status?: number): E1Error {
  return new E1Error(code, `Keyring state ${what}`, status);
}

/** Parse untrusted decrypted JSON without letting parser messages echo its contents. */
function parseSnapshotJson(bytes: Uint8Array): Record<string, unknown> {
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('shape');
    return data as Record<string, unknown>;
  } catch {
    throw stateFailure('payload is malformed');
  }
}

function assertMinimumGeneration(value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw stateFailure('minimumPolicyGeneration must be a non-negative integer');
  }
}

function assertBinding(binding: E1StateBinding): void {
  if (!binding || typeof binding !== 'object') {
    throw stateFailure('binding is required');
  }
  assertHex64(binding.principal_pubkey, 'binding.principal_pubkey');
  if (typeof binding.device_id !== 'string' || binding.device_id === '' || binding.device_id.length > 128) {
    throw stateFailure('binding.device_id must be a non-empty string of at most 128 characters');
  }
}

/**
 * Shared JS/TS E1 Key Custody & Keyring Manager (ENC-02).
 *
 * Security invariants (aligned fail-closed with Opus B1-B7 & M2-M6):
 * - Internal state lives in private fields; status/JSON/inspect output never includes key bytes.
 * - `lock()` zeros all in-memory epoch key material (held and prepared) immediately.
 * - Producers accept a direct secret key or an external identity provider; every provider result
 *   is validated before any keyring state changes, so failures leave state unchanged.
 * - `issueInviteKeyGrants()` enforces Opus N1/B4 recipient authorization and M6
 *   atomic single-use challenge consumption.
 * - `installKeyGrant()` enforces Opus B3 recipient-side OOB/anchor/roll trust pins,
 *   M2 epoch equivocation rejection, and B1/B2/B5 fail-closed policy verification.
 * - Rolls wrap only to client-verified holders that are also in the transport-supplied current
 *   member snapshot (never server-asserted membership alone, never removed former holders).
 * - Live transport uses prepare/commit: the committed head advances only after the caller supplies
 *   the server-accepted policy event id.
 * - `decryptForWorkspace()` requires mandatory `expectedContentDigest` (B5).
 */
export class E1WorkspaceKeyring {
  #locked = false;
  #workspaces = new Map<string, WorkspaceKeyringState>();
  #pending = new Map<string, PendingChange>();
  /** Custody lifecycle generation; every lock() and unlock() advances it. */
  #custody = 0;
  /** Workspaces with a prepare/commit in flight (one policy-change operation at a time). */
  #busy = new Set<string>();
  /** Non-secret ids of candidates discarded or proven dead in this session (survive lock()). */
  #discarded = new Map<string, Set<string>>();

  isLocked(): boolean {
    return this.#locked;
  }

  lock(): void {
    this.#custody += 1;
    for (const ws of this.#workspaces.values()) {
      for (const rec of ws.keys_by_epoch.values()) {
        rec.keyBytes.fill(0);
      }
      ws.keys_by_epoch.clear();
    }
    for (const pending of this.#pending.values()) {
      pending.newKey?.keyBytes.fill(0);
    }
    this.#pending.clear();
    this.#locked = true;
  }

  unlock(): void {
    this.#custody += 1;
    this.#locked = false;
  }

  /** Capture the custody generation before asynchronous work. */
  #beginCustody(): number {
    this.#assertUnlocked();
    return this.#custody;
  }

  /** Fail closed if the keyring was locked (or locked and unlocked) since `token` was captured. */
  #assertCustody(token: number): void {
    if (this.#locked || this.#custody !== token) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Keyring custody changed during the operation', 409);
    }
  }

  #acquire(workspaceUuid: string): void {
    if (this.#busy.has(workspaceUuid)) {
      throw new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'Another policy change operation is in flight for this workspace', 409);
    }
    this.#busy.add(workspaceUuid);
  }

  #markDiscarded(workspaceUuid: string, candidateId: string): void {
    let set = this.#discarded.get(workspaceUuid);
    if (!set) {
      set = new Set();
      this.#discarded.set(workspaceUuid, set);
    }
    set.add(candidateId);
  }

  /**
   * After the committed head moved, settle a pending candidate: adopt it if its epoch is now in the
   * committed lineage, otherwise drop it as provably dead (its base is no longer the head) and zero
   * its key. A candidate that still extends the head is kept.
   */
  #reconcilePending(workspaceUuid: string): void {
    const pending = this.#pending.get(workspaceUuid);
    const ws = this.#workspaces.get(workspaceUuid);
    if (!pending || !ws?.latest_policy_event) return;
    const d = pending.descriptor;
    if (d.kind !== 'genesis' && d.base_policy_event_id === ws.latest_policy_event.id) return;
    const key = pending.newKey;
    if (key && d.epochEvent && ws.epoch_events.get(key.epoch)?.id === d.epochEvent.id && !ws.keys_by_epoch.has(key.epoch)) {
      ws.keys_by_epoch.set(key.epoch, { ...key, keyBytes: new Uint8Array(key.keyBytes) });
    } else if (d.candidate_id !== ws.latest_policy_event.id) {
      this.#markDiscarded(workspaceUuid, d.candidate_id);
    }
    key?.keyBytes.fill(0);
    this.#pending.delete(workspaceUuid);
  }

  /** Safe non-secret summary; NEVER includes key bytes. */
  getWorkspaceStatus(workspaceUuid: string): WorkspaceKeyringPublicStatus {
    const ws = this.#workspaces.get(workspaceUuid);
    if (!ws) {
      return {
        workspace_uuid: workspaceUuid,
        lock_state: this.#locked ? 'locked' : 'key_pending',
        mode: 'uninitialized',
        compromise_fence: 'none',
        policy_generation: 0,
        minimum_content_generation: 0,
        active_epoch: 0,
        active_key_id: '',
        held_epochs: [],
        pending_candidate_id: this.#pending.get(workspaceUuid)?.descriptor.candidate_id ?? null,
      };
    }
    const heldEpochs = [...ws.keys_by_epoch.keys()].sort((a, b) => Number(a) - Number(b));
    const hasActiveKey = ws.active_epoch > 0 && ws.keys_by_epoch.has(String(ws.active_epoch));
    return {
      workspace_uuid: workspaceUuid,
      lock_state: this.#locked ? 'locked' : (hasActiveKey ? 'unlocked' : 'key_pending'),
      mode: ws.mode,
      compromise_fence: ws.compromise_fence,
      policy_generation: ws.highest_policy_generation,
      minimum_content_generation: ws.minimum_content_generation,
      active_epoch: ws.active_epoch,
      active_key_id: ws.active_key_id,
      held_epochs: heldEpochs,
      pending_candidate_id: this.#pending.get(workspaceUuid)?.descriptor.candidate_id ?? null,
    };
  }

  /** Prevent accidental key leakage via JSON.stringify(keyring). */
  toJSON(): Record<string, WorkspaceKeyringPublicStatus> {
    const out: Record<string, WorkspaceKeyringPublicStatus> = {};
    for (const wsId of this.#workspaces.keys()) {
      out[wsId] = this.getWorkspaceStatus(wsId);
    }
    return out;
  }

  /** Node/Bun inspect hook: public status only. */
  [Symbol.for('nodejs.util.inspect.custom')](): Record<string, WorkspaceKeyringPublicStatus> {
    return this.toJSON();
  }

  #assertUnlocked(): void {
    if (this.#locked) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace keyring is locked', 409);
    }
  }

  #newWorkspaceState(workspaceUuid: string): WorkspaceKeyringState {
    return {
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
  }

  #getOrCreateWorkspace(workspaceUuid: string): WorkspaceKeyringState {
    let ws = this.#workspaces.get(workspaceUuid);
    if (!ws) {
      ws = this.#newWorkspaceState(workspaceUuid);
      this.#workspaces.set(workspaceUuid, ws);
    }
    return ws;
  }

  #getPinnedEpochIds(ws: WorkspaceKeyringState): Map<string, string> {
    const pins = new Map<string, string>();
    for (const [ep, ev] of ws.epoch_events) {
      pins.set(ep, ev.id);
    }
    return pins;
  }

  #getPinnedPolicyHead(ws: WorkspaceKeyringState): E1PolicyHeadPin | null {
    if (!ws.latest_policy_event || ws.highest_policy_generation < 1) return null;
    return { generation: String(ws.highest_policy_generation), id: ws.latest_policy_event.id };
  }

  #requireEpochKey(workspaceUuid: string, epoch: string): HeldEpochRecord {
    this.#assertUnlocked();
    const ws = this.#workspaces.get(workspaceUuid);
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

  /** Conflict if another operation committed while this one awaited a provider or verifier. */
  #assertHeadUnchanged(workspaceUuid: string, expectedHeadId: string | null): void {
    const current = this.#workspaces.get(workspaceUuid)?.latest_policy_event?.id ?? null;
    if (current !== expectedHeadId) {
      throw new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'Workspace policy head changed during the operation; retry', 409);
    }
  }

  /**
   * B4: Extend the local client-verified holder set transitively from a signed invite grant G
   * issued by an already-verified holder in this workspace. Server membership lists MUST NEVER
   * be used to populate `trusted_holders`.
   */
  registerVerifiedHolderFromGrant(input: { workspace_uuid: string; grantEvent: Event }): string {
    this.#assertUnlocked();
    const ws = this.#workspaces.get(input.workspace_uuid);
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
    const ws = this.#workspaces.get(workspaceUuid);
    return ws ? [...ws.trusted_holders].sort() : [];
  }

  getActiveEpochInfo(workspaceUuid: string): {
    epoch: string;
    key_id: string;
    policy_generation: string;
    latest_policy_event: Event | null;
    latest_epoch_event: Event | null;
  } {
    this.#assertUnlocked();
    const ws = this.#workspaces.get(workspaceUuid);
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

  // --------------------------------------------------------------------------
  // Prepared policy changes (genesis, roll, fence): prepare -> post -> commit/discard
  // --------------------------------------------------------------------------

  #assertNoPending(workspaceUuid: string): void {
    if (this.#pending.has(workspaceUuid)) {
      throw new E1Error(
        E1_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        'A prepared policy change is already pending for this workspace; commit or discard it first',
        409,
      );
    }
  }

  #storePending(pending: PendingChange, token: number): E1PreparedPolicyChange {
    this.#assertCustody(token);
    this.#assertNoPending(pending.descriptor.workspace_uuid);
    this.#assertHeadUnchanged(pending.descriptor.workspace_uuid, pending.descriptor.base_policy_event_id);
    this.#pending.set(pending.descriptor.workspace_uuid, pending);
    return freezeDescriptor(pending.descriptor);
  }

  /**
   * Greenfield encrypted genesis, prepared but not committed (Opus C1 / ENC-13). Fresh workspace
   * policy creation NEVER converts legacy plaintext data; emptiness is a server admission gate.
   */
  async prepareEncryptedWorkspaceGenesis(input: E1GenesisInput): Promise<E1PreparedPolicyChange> {
    const token = this.#beginCustody();
    this.#acquire(input.workspace_uuid);
    try {
      return await this.#prepareGenesis(input, token);
    } finally {
      this.#busy.delete(input.workspace_uuid);
    }
  }

  async #prepareGenesis(input: E1GenesisInput, token: number): Promise<E1PreparedPolicyChange> {
    if ('previousPolicyEvent' in input && (input as { previousPolicyEvent?: unknown }).previousPolicyEvent !== undefined) {
      throw new E1Error(
        E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
        'Conversion from a standard policy is blocked (ENC-13); start greenfield encrypted workspaces directly at encrypted genesis (generation 1)',
        409,
      );
    }
    const existingWs = this.#workspaces.get(input.workspace_uuid);
    if (existingWs && (existingWs.latest_policy_event !== null || existingWs.highest_policy_generation > 0)) {
      throw new E1Error(
        E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
        'Workspace already has a pinned policy; existing-workspace conversion or re-initialization is blocked (ENC-13)',
        409,
      );
    }
    this.#assertNoPending(input.workspace_uuid);
    const signer = resolveSigner(input.issuerSecretKey, input.issuerIdentity, 'issuer');
    const issuerPubkey = e1SignerPubkey(signer);
    const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
    const keyBytes = randomBytes(32);
    try {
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
      const epochEvent = await signE1EventWith(signer, 'nstack-epoch-v1', buildEpochManifestJ(eManifest), createdAt, { expectedPubkey: issuerPubkey });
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
        history_grant_mode: input.history_grant_mode ?? 'all_retained',
        compromise_fence: 'none' as const,
        issuer_pubkey: issuerPubkey,
        operation_uuid: randomUuidV4(),
      };
      const activeProof = await computePolicyActiveKeyProof({ boundEpochKey: keyBytes, policy: pPartial });
      const policyEvent = await signE1EventWith(
        signer,
        'nstack-policy-v1',
        buildPolicyManifestJ({ ...pPartial, active_key_proof: activeProof }),
        createdAt,
        { expectedPubkey: issuerPubkey },
      );
      const pending: PendingChange = {
        descriptor: {
          kind: 'genesis',
          workspace_uuid: input.workspace_uuid,
          candidate_id: policyEvent.id,
          base_policy_event_id: null,
          base_policy_generation: 0,
          membership_revision: null,
          policyEvent,
          epochEvent,
          grantEvents: [],
        },
        newKey: {
          epoch: '1',
          key_id: keyId,
          key_commitment: keyCommitment,
          epoch_manifest_digest: epochEvent.id,
          epoch_event: epochEvent,
          keyBytes,
        },
      };
      this.#assertCustody(token);
      await this.#verifyPendingAgainst(this.#workspaces.get(input.workspace_uuid) ?? null, pending);
      return this.#storePending(pending, token);
    } catch (e) {
      keyBytes.fill(0);
      throw e;
    }
  }

  /**
   * Epoch rotation (or compromise recovery roll), prepared but not committed. Recipients must be
   * client-verified holders AND in the verified current-member snapshot; a removed former holder
   * is refused, never silently skipped.
   */
  async prepareEpochRotation(input: E1RotationInput): Promise<E1PreparedPolicyChange> {
    const token = this.#beginCustody();
    this.#acquire(input.workspace_uuid);
    try {
      return await this.#prepareRotation(input, token);
    } finally {
      this.#busy.delete(input.workspace_uuid);
    }
  }

  async #prepareRotation(input: E1RotationInput, token: number): Promise<E1PreparedPolicyChange> {
    const ws = this.#workspaces.get(input.workspace_uuid);
    if (!ws || !ws.latest_policy_event || !ws.latest_epoch_event) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace not initialized for rotation', 409);
    }
    this.#assertNoPending(input.workspace_uuid);
    if (!Array.isArray(input.currentMemberPubkeys)) {
      throw new E1Error(
        E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
        'epoch_roll requires the verified current-member snapshot (currentMemberPubkeys)',
        409,
      );
    }
    const membershipRevision = assertMembershipRevision(input.membershipRevision);
    const signer = resolveSigner(input.issuerSecretKey, input.issuerIdentity, 'issuer');
    const issuerPubkey = e1SignerPubkey(signer);
    const currentMembers = new Set(input.currentMemberPubkeys);
    if (!ws.trusted_holders.has(issuerPubkey) || !currentMembers.has(issuerPubkey)) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'epoch_roll issuer must be a verified holder and a current member', 409);
    }
    const eligible = new Set([...ws.trusted_holders].filter((pk) => currentMembers.has(pk)));
    // Every roll also grants the new key to the issuer's own identity (exactly once, last), so the issuer's other
    // devices of that identity can install it; the issuer is already checked as a verified holder and current member.
    const recipientPubkeys = [...new Set([...input.recipientPubkeys.filter((pk) => pk !== issuerPubkey), issuerPubkey])];
    for (const recipientPubkey of recipientPubkeys) {
      if (!ws.trusted_holders.has(recipientPubkey)) {
        throw new E1Error(
          E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
          `epoch_roll recipient ${recipientPubkey} is not in client-verified holder set`,
          409,
        );
      }
      if (!currentMembers.has(recipientPubkey)) {
        throw new E1Error(
          E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
          `epoch_roll recipient ${recipientPubkey} is not a current workspace member`,
          409,
        );
      }
    }
    const baseHeadId = ws.latest_policy_event.id;
    const prevRec = this.#requireEpochKey(input.workspace_uuid, String(ws.active_epoch));
    const prevPolicy = parsePolicyManifestEvent(ws.latest_policy_event);
    const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
    const newEpochStr = String(ws.active_epoch + 1);
    const newKeyBytes = randomBytes(32);
    // Private copy: lock() may zero the held record while providers are awaited.
    const prevKeyBytes = new Uint8Array(prevRec.keyBytes);
    try {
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
        previousEpochKey: prevKeyBytes,
        previousKeyId: prevRec.key_id,
        manifest: ePartial,
      });
      const epochEvent = await signE1EventWith(
        signer,
        'nstack-epoch-v1',
        buildEpochManifestJ({ ...ePartial, prev_key_proof: prevKeyProof }),
        createdAt,
        { expectedPubkey: issuerPubkey },
      );
      const newGen = ws.highest_policy_generation + 1;
      const newMinGen = (input.compromiseRecovery || input.advanceMinContentGeneration)
        ? newGen
        : ws.minimum_content_generation;
      const pPartial = {
        workspace_uuid: input.workspace_uuid,
        generation: String(newGen),
        previous_policy_digest: baseHeadId,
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
      const policyEvent = await signE1EventWith(
        signer,
        'nstack-policy-v1',
        buildPolicyManifestJ({ ...pPartial, active_key_proof: activeProof }),
        createdAt,
        { expectedPubkey: issuerPubkey },
      );
      const grantEvents: Event[] = [];
      for (const recipientPubkey of recipientPubkeys) {
        const grantBase = {
          workspace_uuid: input.workspace_uuid,
          recipient_pubkey: recipientPubkey,
          grant_uuid: randomUuidV4(),
          invitation_uuid: '',
          recipient_proof_event_id: '',
          grant_reason: 'epoch_roll' as const,
          policy_generation: String(newGen),
          created_seconds: createdAt,
          keys: [{ epoch: newEpochStr, key_id: newKeyId, epoch_manifest_digest: epochEvent.id, keyBytes: newKeyBytes }],
          recipientAuthorization: { kind: 'verified_holder' as const, verifiedHolderPubkeys: eligible },
        };
        const g = signer instanceof Uint8Array
          ? await createKeyGrantEvent({ ...grantBase, issuerSecretKey: signer })
          : await createKeyGrantEvent({ ...grantBase, issuerIdentity: signer });
        grantEvents.push(g.event);
      }
      const pending: PendingChange = {
        descriptor: {
          kind: 'epoch_roll',
          workspace_uuid: input.workspace_uuid,
          candidate_id: policyEvent.id,
          base_policy_event_id: baseHeadId,
          base_policy_generation: newGen - 1,
          membership_revision: membershipRevision,
          policyEvent,
          epochEvent,
          grantEvents,
        },
        newKey: {
          epoch: newEpochStr,
          key_id: newKeyId,
          key_commitment: newCommitment,
          epoch_manifest_digest: epochEvent.id,
          epoch_event: epochEvent,
          keyBytes: newKeyBytes,
        },
      };
      this.#assertCustody(token);
      this.#assertHeadUnchanged(input.workspace_uuid, baseHeadId);
      await this.#verifyPendingAgainst(ws, pending);
      return this.#storePending(pending, token);
    } catch (e) {
      newKeyBytes.fill(0);
      throw e;
    } finally {
      prevKeyBytes.fill(0);
    }
  }

  /** Known-compromise fence (step 1), prepared but not committed. */
  async prepareCompromiseFence(input: E1FenceInput): Promise<E1PreparedPolicyChange> {
    const token = this.#beginCustody();
    this.#acquire(input.workspace_uuid);
    try {
      return await this.#prepareFence(input, token);
    } finally {
      this.#busy.delete(input.workspace_uuid);
    }
  }

  async #prepareFence(input: E1FenceInput, token: number): Promise<E1PreparedPolicyChange> {
    const ws = this.#workspaces.get(input.workspace_uuid);
    if (!ws || !ws.latest_policy_event || !ws.latest_epoch_event) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace not initialized', 409);
    }
    this.#assertNoPending(input.workspace_uuid);
    const signer = resolveSigner(input.issuerSecretKey, input.issuerIdentity, 'issuer');
    const issuerPubkey = e1SignerPubkey(signer);
    if (!ws.trusted_holders.has(issuerPubkey)) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'compromise fence issuer must be a verified holder', 409);
    }
    const baseHeadId = ws.latest_policy_event.id;
    const activeRec = this.#requireEpochKey(input.workspace_uuid, String(ws.active_epoch));
    const prevPolicy = parsePolicyManifestEvent(ws.latest_policy_event);
    const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
    const newGen = ws.highest_policy_generation + 1;
    const pPartial = {
      workspace_uuid: input.workspace_uuid,
      generation: String(newGen),
      previous_policy_digest: baseHeadId,
      mode: 'encrypted_paused' as const,
      active_epoch: String(ws.active_epoch),
      key_id: activeRec.key_id,
      epoch_manifest_digest: ws.latest_epoch_event.id,
      capability_set_digest: prevPolicy.capability_set_digest,
      minimum_content_generation: String(newGen),
      history_grant_mode: ws.history_grant_mode,
      compromise_fence: 'fenced' as const,
      issuer_pubkey: issuerPubkey,
      operation_uuid: randomUuidV4(),
    };
    const activeKeyBytes = new Uint8Array(activeRec.keyBytes);
    let activeProof: string;
    try {
      activeProof = await computePolicyActiveKeyProof({ boundEpochKey: activeKeyBytes, policy: pPartial });
    } finally {
      activeKeyBytes.fill(0);
    }
    const policyEvent = await signE1EventWith(
      signer,
      'nstack-policy-v1',
      buildPolicyManifestJ({ ...pPartial, active_key_proof: activeProof }),
      createdAt,
      { expectedPubkey: issuerPubkey },
    );
    const pending: PendingChange = {
      descriptor: {
        kind: 'compromise_fence',
        workspace_uuid: input.workspace_uuid,
        candidate_id: policyEvent.id,
        base_policy_event_id: baseHeadId,
        base_policy_generation: newGen - 1,
        membership_revision: null,
        policyEvent,
        epochEvent: null,
        grantEvents: [],
      },
      newKey: null,
    };
    this.#assertCustody(token);
    this.#assertHeadUnchanged(input.workspace_uuid, baseHeadId);
    await this.#verifyPendingAgainst(ws, pending);
    return this.#storePending(pending, token);
  }

  /** The pending prepared change for retry/reconciliation (same frozen bytes), or null. */
  getPreparedPolicyChange(workspaceUuid: string): E1PreparedPolicyChange | null {
    const pending = this.#pending.get(workspaceUuid);
    return pending ? freezeDescriptor(pending.descriptor) : null;
  }

  /**
   * Commit a prepared change after the server accepted exactly this policy event. The committed
   * head must still equal the prepared base (CAS); the change is re-verified against the pins and
   * applied once. On conflict the pending change is kept for reconciliation.
   */
  async commitPreparedPolicyChange(input: {
    workspace_uuid: string;
    candidate_id: string;
    acceptedPolicyEventId: string;
  }): Promise<WorkspaceKeyringPublicStatus> {
    const token = this.#beginCustody();
    this.#acquire(input.workspace_uuid);
    try {
      const pending = this.#pending.get(input.workspace_uuid);
      if (!pending || pending.descriptor.candidate_id !== input.candidate_id) {
        throw new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'No matching prepared policy change', 409);
      }
      if (input.acceptedPolicyEventId !== pending.descriptor.candidate_id) {
        throw new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'Accepted policy event is not the prepared candidate', 409);
      }
      this.#assertHeadUnchanged(input.workspace_uuid, pending.descriptor.base_policy_event_id);
      await this.#verifyPendingAgainst(this.#workspaces.get(input.workspace_uuid) ?? null, pending);
      this.#assertCustody(token);
      this.#assertHeadUnchanged(input.workspace_uuid, pending.descriptor.base_policy_event_id);
      if (this.#pending.get(input.workspace_uuid) !== pending) {
        throw new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'Prepared policy change was replaced during commit', 409);
      }
      this.#applyPending(pending);
      this.#pending.delete(input.workspace_uuid);
      return this.getWorkspaceStatus(input.workspace_uuid);
    } finally {
      this.#busy.delete(input.workspace_uuid);
    }
  }

  /**
   * Discard a prepared change after a definitive rejection or signer failure; zeroes its key.
   * Callers must re-export (overwrite) durable protected state afterwards: a blob exported before
   * the discard still carries the candidate, and the discard record is session-local.
   */
  discardPreparedPolicyChange(input: { workspace_uuid: string; candidate_id: string }): void {
    if (this.#busy.has(input.workspace_uuid)) {
      throw new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'A policy change operation is in flight for this workspace', 409);
    }
    const pending = this.#pending.get(input.workspace_uuid);
    if (!pending || pending.descriptor.candidate_id !== input.candidate_id) {
      throw new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'No matching prepared policy change', 409);
    }
    pending.newKey?.keyBytes.fill(0);
    this.#pending.delete(input.workspace_uuid);
    this.#markDiscarded(input.workspace_uuid, input.candidate_id);
  }

  /** Verify a prepared change against a committed state (or null for genesis) via the SDK verifiers. */
  async #verifyPendingAgainst(ws: WorkspaceKeyringState | null, pending: PendingChange): Promise<void> {
    const d = pending.descriptor;
    const p = parsePolicyManifestEvent(d.policyEvent);
    if (p.workspace_uuid !== d.workspace_uuid || d.policyEvent.id !== d.candidate_id) {
      throw stateFailure('prepared change does not match its workspace or candidate id');
    }
    if (!Number.isSafeInteger(d.base_policy_generation) || Number(p.generation) !== d.base_policy_generation + 1) {
      throw stateFailure('prepared change generation does not extend its base generation');
    }
    if (d.membership_revision !== null && (!Number.isSafeInteger(d.membership_revision) || d.membership_revision < 0 || d.kind !== 'epoch_roll')) {
      throw stateFailure('prepared change has an invalid membership revision');
    }
    // Exact kind bindings: epoch-carrying kinds bind the key to the epoch manifest and its issuer.
    if (d.epochEvent && pending.newKey) {
      const e = parseEpochManifestEvent(d.epochEvent);
      if (
        e.workspace_uuid !== d.workspace_uuid || e.issuer_pubkey !== p.issuer_pubkey || e.epoch !== pending.newKey.epoch
        || e.key_id !== pending.newKey.key_id || e.key_commitment !== pending.newKey.key_commitment || p.active_epoch !== e.epoch
      ) {
        throw stateFailure('prepared change key, epoch and policy are not bound together');
      }
    }
    const kindOk = d.kind === 'genesis'
      ? p.mode === 'encrypted_active' && p.compromise_fence === 'none' && p.generation === '1' && d.grantEvents.length === 0
      : d.kind === 'compromise_fence'
        ? p.mode === 'encrypted_paused' && p.compromise_fence === 'fenced' && d.grantEvents.length === 0
        : p.mode === 'encrypted_active';
    if (!kindOk) {
      throw stateFailure('prepared change fields do not match its kind');
    }
    if (d.kind === 'genesis') {
      if ((ws?.latest_policy_event ?? null) !== null || d.base_policy_event_id !== null || !d.epochEvent || !pending.newKey) {
        throw stateFailure('prepared genesis is not applicable to this workspace', E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 409);
      }
      await verifyEpochManifestEvent(d.epochEvent, { epochKey: pending.newKey.keyBytes });
      // The genesis ids were created locally by this keyring: explicit_pin bootstrap.
      await verifyPolicyManifestEvent(d.policyEvent, {
        pinnedEpochEventIds: new Map(),
        pinnedPolicyHead: null,
        bootstrap: { kind: 'explicit_pin', policyEventId: d.policyEvent.id, epochEventId: d.epochEvent.id },
        boundEpochEvent: d.epochEvent,
        boundEpochKey: pending.newKey.keyBytes,
      });
      return;
    }
    if (
      !ws?.latest_policy_event || !ws.latest_epoch_event || ws.latest_policy_event.id !== d.base_policy_event_id
      || ws.highest_policy_generation !== d.base_policy_generation
    ) {
      throw stateFailure('prepared change does not extend the committed head', E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 409);
    }
    const prevPolicy = parsePolicyManifestEvent(ws.latest_policy_event);
    const prevKey = ws.keys_by_epoch.get(prevPolicy.active_epoch)?.keyBytes;
    const prevEpochEvent = ws.epoch_events.get(prevPolicy.active_epoch);
    if (!prevKey || !prevEpochEvent) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Committed active epoch key is not held', 409);
    }
    const common = {
      pinnedEpochEventIds: this.#getPinnedEpochIds(ws),
      pinnedPolicyHead: this.#getPinnedPolicyHead(ws),
      previousPolicyEvent: ws.latest_policy_event,
      highestVerifiedEpoch: ws.active_epoch,
    };
    if (d.kind === 'epoch_roll') {
      if (!d.epochEvent || !pending.newKey) {
        throw stateFailure('prepared roll is missing its epoch');
      }
      await verifyEpochManifestEvent(d.epochEvent, {
        previousEpochEvent: prevEpochEvent,
        previousEpochKey: prevKey,
        epochKey: pending.newKey.keyBytes,
      });
      await verifyPolicyManifestEvent(d.policyEvent, {
        ...common,
        boundEpochEvent: d.epochEvent,
        boundEpochKey: pending.newKey.keyBytes,
        previousEpochEvent: prevEpochEvent,
        previousEpochKey: prevKey,
      });
      const recipients = new Set<string>();
      for (const g of d.grantEvents) {
        const grant = verifyKeyGrantOuterEvent(g);
        if (
          grant.workspace_uuid !== d.workspace_uuid
          || grant.grant_reason !== 'epoch_roll'
          || grant.epoch_entries.length !== 1
          || grant.epoch_entries[0]![3] !== d.epochEvent.id
          || grant.policy_generation !== p.generation
          || grant.issuer_pubkey !== p.issuer_pubkey
          || recipients.has(grant.recipient_pubkey)
        ) {
          throw stateFailure('prepared roll grant does not match the prepared epoch');
        }
        recipients.add(grant.recipient_pubkey);
      }
      return;
    }
    if (d.epochEvent || pending.newKey) {
      throw stateFailure('prepared fence must not carry an epoch');
    }
    await verifyPolicyManifestEvent(d.policyEvent, {
      ...common,
      boundEpochEvent: prevEpochEvent,
      boundEpochKey: prevKey,
    });
  }

  /** Apply a verified prepared change to committed state (no awaits; single synchronous step). */
  #applyPending(pending: PendingChange): void {
    const d = pending.descriptor;
    const p = parsePolicyManifestEvent(d.policyEvent);
    const ws = this.#getOrCreateWorkspace(d.workspace_uuid);
    ws.highest_policy_generation = Number(p.generation);
    ws.minimum_content_generation = Number(p.minimum_content_generation);
    ws.active_epoch = Number(p.active_epoch);
    ws.active_key_id = p.key_id;
    ws.mode = p.mode;
    ws.compromise_fence = p.compromise_fence;
    ws.history_grant_mode = p.history_grant_mode;
    ws.latest_policy_event = d.policyEvent;
    if (d.epochEvent && pending.newKey) {
      ws.latest_epoch_event = d.epochEvent;
      ws.epoch_events.set(pending.newKey.epoch, d.epochEvent);
      ws.keys_by_epoch.set(pending.newKey.epoch, { ...pending.newKey, keyBytes: new Uint8Array(pending.newKey.keyBytes) });
      pending.newKey.keyBytes.fill(0);
    }
    if (d.kind === 'genesis') {
      ws.trusted_holders.add(p.issuer_pubkey);
    }
  }

  async #prepareAndCommit(prepared: Promise<E1PreparedPolicyChange>): Promise<E1PreparedPolicyChange> {
    const d = await prepared;
    try {
      await this.commitPreparedPolicyChange({ workspace_uuid: d.workspace_uuid, candidate_id: d.candidate_id, acceptedPolicyEventId: d.candidate_id });
    } catch (e) {
      if (this.#pending.get(d.workspace_uuid)?.descriptor.candidate_id === d.candidate_id) {
        this.discardPreparedPolicyChange({ workspace_uuid: d.workspace_uuid, candidate_id: d.candidate_id });
      }
      throw e;
    }
    return d;
  }

  /**
   * Greenfield encrypted genesis, committed immediately (offline/local use). Live transport must
   * use prepareEncryptedWorkspaceGenesis + commitPreparedPolicyChange.
   */
  async initializeEncryptedWorkspace(input: E1GenesisInput): Promise<{
    epochEvent: Event;
    policyEvent: Event;
    key_id: string;
    key_commitment: string;
  }> {
    const d = await this.#prepareAndCommit(this.prepareEncryptedWorkspaceGenesis(input));
    const e = parseEpochManifestEvent(d.epochEvent!);
    return { epochEvent: d.epochEvent!, policyEvent: d.policyEvent, key_id: e.key_id, key_commitment: e.key_commitment };
  }

  /** Epoch rotation committed immediately (offline/local use); live transport uses prepareEpochRotation. */
  async manualRotateEpoch(input: E1RotationInput): Promise<{
    epochEvent: Event;
    policyEvent: Event;
    grantEvents: Event[];
    newEpoch: string;
    newKeyId: string;
  }> {
    const d = await this.#prepareAndCommit(this.prepareEpochRotation(input));
    const e = parseEpochManifestEvent(d.epochEvent!);
    return { epochEvent: d.epochEvent!, policyEvent: d.policyEvent, grantEvents: [...d.grantEvents], newEpoch: e.epoch, newKeyId: e.key_id };
  }

  /** Compromise fence committed immediately (offline/local use); live transport uses prepareCompromiseFence. */
  async fenceCompromise(input: E1FenceInput): Promise<{ policyEvent: Event; generation: number }> {
    const d = await this.#prepareAndCommit(this.prepareCompromiseFence(input));
    return { policyEvent: d.policyEvent, generation: Number(parsePolicyManifestEvent(d.policyEvent).generation) };
  }

  /**
   * Re-wrap the ACTIVE epoch only to one existing verified holder who is also in the current member
   * snapshot (the server accepts an `epoch_roll` grant for the active epoch). Pilot scope:
   * - Recovers roll grants lost between policy acceptance and `POST /grants`, and a holder who
   *   missed exactly one roll (they forward-verify the active epoch from their held predecessor).
   * - Never discloses older epochs: `fromEpoch` below the active epoch is refused regardless of
   *   `history_grant_mode`. History reaches new members only through IA/RP invitation.
   * - A holder who missed several rolls cannot recover through this helper (their keyring refuses
   *   the gap rather than skip the verified chain); that multi-gap recovery is unsupported here.
   * - This is a deliberate action by an existing holder. Server membership alone never authorizes a
   *   recipient: a removed-then-relisted former holder is re-admitted only when a holder chooses to.
   * Changes no keyring state. The issuer must itself be a verified holder and current member.
   * Echoes the CAS inputs for the grant POST.
   */
  async issueEpochRollGrant(input: {
    workspace_uuid: string;
    issuerSecretKey?: Uint8Array;
    issuerIdentity?: E1IdentityProvider;
    recipientPubkey: string;
    currentMemberPubkeys: readonly string[];
    membershipRevision?: number;
    fromEpoch?: string;
    createdAt?: number;
  }): Promise<{ grantEvent: Event; epochs: string[]; policy_generation: number; membership_revision: number | null }> {
    const token = this.#beginCustody();
    const ws = this.#workspaces.get(input.workspace_uuid);
    if (!ws || !ws.latest_policy_event || ws.active_epoch < 1) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace not initialized', 409);
    }
    if (!Array.isArray(input.currentMemberPubkeys)) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'epoch_roll requires the verified current-member snapshot (currentMemberPubkeys)', 409);
    }
    const membershipRevision = assertMembershipRevision(input.membershipRevision);
    const signer = resolveSigner(input.issuerSecretKey, input.issuerIdentity, 'issuer');
    const issuerPubkey = e1SignerPubkey(signer);
    assertHex64(input.recipientPubkey, 'recipientPubkey');
    const currentMembers = new Set(input.currentMemberPubkeys);
    if (!ws.trusted_holders.has(issuerPubkey) || !currentMembers.has(issuerPubkey)) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'epoch_roll issuer must be a verified holder and a current member', 409);
    }
    if (input.recipientPubkey === issuerPubkey || !ws.trusted_holders.has(input.recipientPubkey) || !currentMembers.has(input.recipientPubkey)) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'epoch_roll recipient must be another verified holder who is a current member', 409);
    }
    if (input.fromEpoch !== undefined && input.fromEpoch !== String(ws.active_epoch)) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'epoch_roll re-wrap is limited to the active epoch');
    }
    const from = ws.active_epoch;
    const baseHeadId = ws.latest_policy_event.id;
    const policyGeneration = ws.highest_policy_generation;
    // Private copies: lock() may zero held records in place while providers are awaited.
    const keys: { epoch: string; key_id: string; epoch_manifest_digest: string; keyBytes: Uint8Array }[] = [];
    try {
      for (let ep = from; ep <= ws.active_epoch; ep++) {
        const rec = this.#requireEpochKey(input.workspace_uuid, String(ep));
        keys.push({ epoch: rec.epoch, key_id: rec.key_id, epoch_manifest_digest: rec.epoch_manifest_digest, keyBytes: new Uint8Array(rec.keyBytes) });
      }
      const grantBase = {
        workspace_uuid: input.workspace_uuid,
        recipient_pubkey: input.recipientPubkey,
        grant_uuid: randomUuidV4(),
        invitation_uuid: '',
        recipient_proof_event_id: '',
        grant_reason: 'epoch_roll' as const,
        policy_generation: String(policyGeneration),
        created_seconds: input.createdAt ?? Math.floor(Date.now() / 1000),
        keys,
        recipientAuthorization: {
          kind: 'verified_holder' as const,
          verifiedHolderPubkeys: new Set([...ws.trusted_holders].filter((pk) => currentMembers.has(pk))),
        },
      };
      const g = signer instanceof Uint8Array
        ? await createKeyGrantEvent({ ...grantBase, issuerSecretKey: signer })
        : await createKeyGrantEvent({ ...grantBase, issuerIdentity: signer });
      this.#assertCustody(token);
      this.#assertHeadUnchanged(input.workspace_uuid, baseHeadId);
      return { grantEvent: g.event, epochs: keys.map((k) => k.epoch), policy_generation: policyGeneration, membership_revision: membershipRevision };
    } finally {
      for (const k of keys) k.keyBytes.fill(0);
    }
  }

  // --------------------------------------------------------------------------
  // Invitations and grants
  // --------------------------------------------------------------------------

  #inviteAnchorDraft(input: E1InviteAnchorInput, inviterPubkey: string) {
    this.#assertUnlocked();
    const ws = this.#workspaces.get(input.workspace_uuid);
    if (!ws || !ws.latest_policy_event || !ws.latest_epoch_event) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace encryption policy/epoch not initialized', 409);
    }
    const activeRec = this.#requireEpochKey(input.workspace_uuid, String(ws.active_epoch));
    const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
    const ttl = input.ttlSeconds ?? 3600;
    const inviteSecret = input.binding_mode === 'oob_secret_hmac' ? randomBytes(32) : null;
    const ia: E1InviteAnchor = {
      workspace_uuid: input.workspace_uuid,
      invitation_uuid: randomUuidV4(),
      inviter_pubkey: inviterPubkey,
      recipient_pubkey: input.anchor_mode === 'known_recipient' ? (input.recipient_pubkey ?? '') : '',
      anchor_mode: input.anchor_mode,
      binding_mode: input.binding_mode,
      policy_digest: ws.latest_policy_event.id,
      epoch_manifest_digest: ws.latest_epoch_event.id,
      key_commitment: activeRec.key_commitment,
      expires_seconds: String(createdAt + ttl),
      recipient_challenge: encodeBase64Url(randomBytes(32)),
    };
    const finish = (anchorEvent: Event): E1InviteAnchorResult => ({
      invitation_uuid: ia.invitation_uuid,
      anchorEvent,
      inviteSecret,
      recipientChallenge: ia.recipient_challenge,
      oobToken: {
        inviter_pubkey: inviterPubkey,
        anchor_event_id: anchorEvent.id,
        epoch_manifest_digest: ia.epoch_manifest_digest,
        key_commitment: ia.key_commitment,
        invite_secret: inviteSecret,
      },
    });
    return { payload: buildInviteAnchorJ(ia), createdAt, finish };
  }

  /**
   * Create a signed Invite Anchor IA and two-way OOB token (Opus N1/B3, Neon R-3).
   * In `oob_secret_hmac` mode, `oobToken` MUST travel over an operator-independent channel
   * (copy-link fragment, QR, or existing E2E channel — NEVER host-sent email).
   */
  createInviteAnchor(input: E1InviteAnchorInput & { inviterSecretKey: Uint8Array }): E1InviteAnchorResult {
    const draft = this.#inviteAnchorDraft(input, getPublicKey(input.inviterSecretKey));
    return draft.finish(signE1Event('nstack-invite-anchor-v1', draft.payload, input.inviterSecretKey, draft.createdAt));
  }

  /** `createInviteAnchor` signed by an external identity provider. */
  async createInviteAnchorWith(input: E1InviteAnchorInput & { inviterIdentity: E1IdentityProvider }): Promise<E1InviteAnchorResult> {
    const token = this.#beginCustody();
    const inviterPubkey = e1SignerPubkey(input.inviterIdentity);
    const draft = this.#inviteAnchorDraft(input, inviterPubkey);
    const anchorEvent = await signE1EventWith(input.inviterIdentity, 'nstack-invite-anchor-v1', draft.payload, draft.createdAt, { expectedPubkey: inviterPubkey });
    this.#assertCustody(token);
    return draft.finish(anchorEvent);
  }

  /** Recipient signs RP proving key possession + OOB invite_secret HMAC if required (Opus N1/N3). */
  async signRecipientProof(input: {
    anchorEvent: Event;
    recipientSecretKey?: Uint8Array;
    recipientIdentity?: E1IdentityProvider;
    inviteSecret?: Uint8Array;
    createdAt?: number;
  }): Promise<Event> {
    const signer = resolveSigner(input.recipientSecretKey, input.recipientIdentity, 'recipient');
    const anchor = verifyInviteAnchorEvent(input.anchorEvent);
    const recipientPubkey = e1SignerPubkey(signer);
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
    return signE1EventWith(signer, 'nstack-recipient-proof-v1', buildRecipientProofJ(rp), createdAt, { expectedPubkey: recipientPubkey });
  }

  #consumedChallengeResult(
    ws: WorkspaceKeyringState,
    challengeKey: string,
    recipientProofEventId: string,
    recipientPubkey: string,
  ): { grantEvents: Event[]; recipient_pubkey: string; epochsGranted: string[] } | null {
    const existing = ws.consumed_invite_challenges.get(challengeKey);
    if (!existing) return null;
    if (existing.recipient_proof_event_id === recipientProofEventId && existing.recipient_pubkey === recipientPubkey) {
      // Callers get copies; the stored receipt is never exposed for mutation.
      return {
        grantEvents: existing.grantEvents.map((g) => structuredClone(g)),
        recipient_pubkey: existing.recipient_pubkey,
        epochsGranted: [...existing.epochsGranted],
      };
    }
    throw new E1Error(
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
      'Invite recipient_challenge already consumed by a different proof or recipient',
      409,
    );
  }

  /**
   * Issue bounded multi-epoch Key Grant(s) G for a verified invitee (Opus N1/B4/M6).
   * Refuses unconditionally with `recipient_unverified` if recipient identity binding fails
   * or if `(invitation_uuid, recipient_challenge)` was already consumed by a different RP/recipient.
   * A retry with the same RP returns the same frozen grant events.
   */
  async issueInviteKeyGrants(input: {
    workspace_uuid: string;
    inviterSecretKey?: Uint8Array;
    inviterIdentity?: E1IdentityProvider;
    anchorEvent: Event;
    recipientProofEvent: Event;
    inviteSecret?: Uint8Array;
    confirmedRecipientPubkey?: string;
    historyGrantMode?: E1HistoryGrantMode;
    selectedEpochs?: string[];
    nowSeconds?: number;
  }): Promise<{ grantEvents: Event[]; recipient_pubkey: string; epochsGranted: string[] }> {
    const token = this.#beginCustody();
    const signer = resolveSigner(input.inviterSecretKey, input.inviterIdentity, 'inviter');
    const inviterPubkey = e1SignerPubkey(signer);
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
    this.#assertCustody(token);
    const ws = this.#workspaces.get(input.workspace_uuid);
    if (!ws || !ws.latest_policy_event) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace keys not held by inviter', 409);
    }
    if (!ws.trusted_holders.has(inviterPubkey)) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Invite grant issuer must be a verified holder', 409);
    }
    const baseHeadId = ws.latest_policy_event.id;

    // M6: atomic single-use challenge consumption on the inviter side
    const challengeKey = `${anchor.invitation_uuid}:${anchor.recipient_challenge}`;
    const replay = this.#consumedChallengeResult(ws, challengeKey, input.recipientProofEvent.id, proof.recipient_pubkey);
    if (replay) return replay;

    const mode: E1HistoryGrantMode = input.historyGrantMode ?? ws.history_grant_mode ?? 'all_retained';
    const allHeld = [...ws.keys_by_epoch.values()].sort((a, b) => Number(a.epoch) - Number(b.epoch));
    let targetKeys: HeldEpochRecord[];
    if (mode === 'all_retained') {
      targetKeys = allHeld;
    } else if (mode === 'current_only') {
      targetKeys = [this.#requireEpochKey(input.workspace_uuid, String(ws.active_epoch))];
    } else {
      const wanted = new Set(input.selectedEpochs ?? []);
      targetKeys = allHeld.filter((k) => wanted.has(k.epoch));
    }
    if (targetKeys.length === 0) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'No epoch keys available to grant', 409);
    }

    const createdSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
    const grantEvents: Event[] = [];
    // Private copies: lock() may zero held records in place while providers are awaited.
    const keyCopies = targetKeys.map((k) => ({ epoch: k.epoch, key_id: k.key_id, epoch_manifest_digest: k.epoch_manifest_digest, keyBytes: new Uint8Array(k.keyBytes) }));
    try {
      for (let i = 0; i < keyCopies.length; i += E1_MAX_EPOCHS_PER_GRANT) {
        const batch = keyCopies.slice(i, i + E1_MAX_EPOCHS_PER_GRANT);
        const grantBase = {
          workspace_uuid: input.workspace_uuid,
          recipient_pubkey: proof.recipient_pubkey,
          grant_uuid: randomUuidV4(),
          invitation_uuid: anchor.invitation_uuid,
          recipient_proof_event_id: input.recipientProofEvent.id,
          grant_reason: 'invite' as const,
          policy_generation: String(ws.highest_policy_generation),
          created_seconds: createdSeconds,
          keys: batch,
          recipientAuthorization: {
            kind: 'invite' as const,
            anchorEvent: input.anchorEvent,
            recipientProofEvent: input.recipientProofEvent,
            inviteSecret: input.inviteSecret,
            confirmedRecipientPubkey: input.confirmedRecipientPubkey,
            nowSeconds: input.nowSeconds,
          },
        };
        const created = signer instanceof Uint8Array
          ? await createKeyGrantEvent({ ...grantBase, issuerSecretKey: signer })
          : await createKeyGrantEvent({ ...grantBase, issuerIdentity: signer });
        grantEvents.push(created.event);
      }
    } finally {
      for (const k of keyCopies) k.keyBytes.fill(0);
    }

    // Re-check after provider awaits: custody, the committed head (a fence/roll may have landed)
    // and a concurrent issuance for the same challenge, before consuming it.
    this.#assertCustody(token);
    this.#assertHeadUnchanged(input.workspace_uuid, baseHeadId);
    const raced = this.#consumedChallengeResult(ws, challengeKey, input.recipientProofEvent.id, proof.recipient_pubkey);
    if (raced) return raced;
    const epochsGranted = targetKeys.map((k) => k.epoch);
    ws.consumed_invite_challenges.set(challengeKey, {
      recipient_proof_event_id: input.recipientProofEvent.id,
      recipient_pubkey: proof.recipient_pubkey,
      grantEvents: grantEvents.map((g) => structuredClone(g)),
      epochsGranted: [...epochsGranted],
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
   * Exactly one of `recipientSecretKey`, `decryptNip44` or `recipientIdentity` is required.
   */
  async installKeyGrant(input: {
    grantEvent: Event;
    recipientSecretKey?: Uint8Array;
    decryptNip44?: (issuerPubkeyHex: string, ciphertext: string) => Promise<string> | string;
    recipientIdentity?: E1IdentityProvider;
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
    const token = this.#beginCustody();
    const unwrapInputs = [input.recipientSecretKey, input.decryptNip44, input.recipientIdentity].filter((v) => v !== undefined);
    if (unwrapInputs.length !== 1) {
      throw new E1Error(
        E1_ERROR_CODES.INVALID_E1_ENVELOPE,
        'installKeyGrant requires exactly one of recipientSecretKey, decryptNip44 or recipientIdentity',
      );
    }
    let decryptNip44 = input.decryptNip44;
    if (input.recipientIdentity) {
      const identity = input.recipientIdentity;
      const identityPubkey = e1SignerPubkey(identity);
      if (identityPubkey !== input.expectedRecipientPubkey) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'recipientIdentity does not match expectedRecipientPubkey');
      }
      decryptNip44 = async (issuerPubkeyHex, ciphertext) => {
        let plaintext: unknown;
        try {
          plaintext = await identity.nip44Decrypt(issuerPubkeyHex, ciphertext);
        } catch {
          throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Identity provider failed to decrypt the grant');
        }
        if (typeof plaintext !== 'string' || e1SignerPubkey(identity) !== identityPubkey) {
          throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Identity provider returned an invalid grant decryption');
        }
        return plaintext;
      };
    }
    const outerGrant = verifyKeyGrantOuterEvent(input.grantEvent);
    const existingWs = this.#workspaces.get(outerGrant.workspace_uuid);
    const baseHeadId = existingWs?.latest_policy_event?.id ?? null;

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
      const heldKey = this.#requireEpochKey(outerGrant.workspace_uuid, String(existingWs.active_epoch));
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
      decryptNip44,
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

    const pinnedEpochEventIds = existingWs ? this.#getPinnedEpochIds(existingWs) : new Map<string, string>();
    const pinnedPolicyHead = existingWs ? this.#getPinnedPolicyHead(existingWs) : null;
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
    this.#assertCustody(token);
    this.#assertHeadUnchanged(outerGrant.workspace_uuid, baseHeadId);
    const ws = this.#getOrCreateWorkspace(outerGrant.workspace_uuid);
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
    this.#reconcilePending(outerGrant.workspace_uuid);

    return {
      workspace_uuid: grant.workspace_uuid,
      epochs_installed: installedKeys.map((k) => k.epoch),
      key_ids: installedKeys.map((k) => k.key_id),
      status: 'installed',
    };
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
    const token = this.#beginCustody();
    const ws = this.#workspaces.get(input.workspace_uuid);
    if (!ws || !ws.latest_policy_event) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'No pinned workspace baseline', 409);
    }
    // The remote head is this keyring's own prepared candidate: commit it (adopting its key).
    const pending = this.#pending.get(input.workspace_uuid);
    if (pending && pending.descriptor.candidate_id === input.policyEvent.id) {
      await this.commitPreparedPolicyChange({
        workspace_uuid: input.workspace_uuid,
        candidate_id: input.policyEvent.id,
        acceptedPolicyEventId: input.policyEvent.id,
      });
      return parsePolicyManifestEvent(input.policyEvent);
    }
    const baseHeadId = ws.latest_policy_event.id;
    const parsedCandidate = parsePolicyManifestEvent(input.policyEvent);
    if (parsedCandidate.workspace_uuid !== input.workspace_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Policy workspace mismatch');
    }

    const prevPolicy = parsePolicyManifestEvent(ws.latest_policy_event);
    const pinnedEpochEventIds = this.#getPinnedEpochIds(ws);
    const pinnedPolicyHead = this.#getPinnedPolicyHead(ws);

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

    this.#assertCustody(token);
    this.#assertHeadUnchanged(input.workspace_uuid, baseHeadId);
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
    this.#reconcilePending(input.workspace_uuid);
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
    const rec = this.#requireEpochKey(input.workspace_uuid, active.epoch);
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
    const rec = this.#requireEpochKey(input.workspace_uuid, input.epoch);
    return decryptE1Content({
      epochKey: rec.keyBytes,
      containerBytes: input.containerBytes,
      expectedContext: input.expectedContext,
      expectedContentDigest: input.expectedContentDigest,
    });
  }

  /**
   * Receiver execution checks without exposing epoch keys: the held key for the signed
   * instruction's epoch (I[18]) and key_id (I[19]) is copied privately and passed to the single
   * shared SDK verifier, which performs every check and invokes the runtime's addressing,
   * authority and claim callbacks. Before any callback the keyring enforces its own verified policy:
   * the workspace must be `encrypted_active` and unfenced, the signed content generation must meet
   * the verified minimum, and resend windows use the verified head generation (the caller's
   * `currentPolicyGeneration` is ignored). Each callback runs only while custody is unchanged, so a lock
   * before the claim means no claim is recorded. If custody changes after the claim, any plaintext
   * is wiped and the call fails; the runtime's durable claim then yields `resume` on the next
   * delivery. The same applies if the verified head changes (a fence or roll lands) while the claim
   * is awaited: plaintext is wiped and the call fails, and the durable claim may resume only on a
   * later delivery that passes all checks again. Freshness of external effects after a claim
   * (per-effect authority rechecks) remains the runtime's obligation. The key copy is wiped on
   * every path.
   */
  async verifyInstructionForExecution(input: Omit<E1ExecutionInput, 'epochKey'>): Promise<E1ExecutionDecision> {
    const token = this.#beginCustody();
    if ((input as { epochKey?: unknown }).epochKey !== undefined) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'epochKey must not be supplied; the keyring resolves the held key');
    }
    if (
      typeof input.verifyAddressing !== 'function' || typeof input.checkCurrentAuthority !== 'function'
      || typeof input.claimExecution !== 'function'
    ) {
      throw new E1Error(
        E1_ERROR_CODES.INVALID_E1_ENVELOPE,
        'verifyInstructionForExecution requires verifyAddressing, checkCurrentAuthority and claimExecution',
      );
    }
    const inst = parseInstructionEvent(input.instructionEvent);
    const ws = this.#workspaces.get(inst.workspace_uuid);
    const rec = ws?.keys_by_epoch.get(inst.epoch);
    if (!ws?.latest_policy_event || !rec || rec.key_id !== inst.key_id) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, `No held key for instruction epoch ${inst.epoch}`, 409);
    }
    // The keyring's verified policy, not runtime callbacks, decides whether execution is allowed.
    if (ws.mode !== 'encrypted_active' || ws.compromise_fence === 'fenced') {
      throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, 'Workspace policy is paused or fenced; execution refused', 409);
    }
    const contentGeneration = Number(verifyWriteManifestEvent(input.writeEvent).header.policy_generation);
    if (contentGeneration < ws.minimum_content_generation || Number(inst.policy_generation) < ws.minimum_content_generation) {
      throw new E1Error(E1_ERROR_CODES.STALE_EPOCH, 'Instruction content is below the verified minimum content generation', 409);
    }
    const headId = ws.latest_policy_event.id;
    // Each runtime callback runs only while custody and the verified head are unchanged, so no claim
    // is recorded after a lock or after a fence/roll lands mid-verification.
    const fenced = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
      this.#assertCustody(token);
      this.#assertHeadUnchanged(inst.workspace_uuid, headId);
      return fn(...args);
    };
    const epochKey = new Uint8Array(rec.keyBytes);
    try {
      const decision = await verifyInstructionForExecutionWithKey({
        ...input,
        // Resend windows use the verified head generation, never a caller-supplied value.
        currentPolicyGeneration: String(ws.highest_policy_generation),
        epochKey,
        verifyAddressing: fenced(input.verifyAddressing),
        checkCurrentAuthority: fenced(input.checkCurrentAuthority),
        claimExecution: fenced(input.claimExecution),
      });
      try {
        this.#assertCustody(token);
        // A fence/roll applied while the claim callback was awaited must not release plaintext.
        this.#assertHeadUnchanged(inst.workspace_uuid, headId);
      } catch (e) {
        if (decision.disposition !== 'completed') decision.plaintext.fill(0);
        throw e;
      }
      return decision;
    } finally {
      epochKey.fill(0);
    }
  }

  // --------------------------------------------------------------------------
  // Persistence: shared serialize/restore core for protected state and offline backup
  //
  // Trust model: the protector (or passphrase) is trusted custody. It sees every plaintext key,
  // so holder lineage and consumed challenges are authenticated by it rather than re-derived;
  // the parser still enforces minimal structural invariants. Restores never weaken an existing
  // pinned workspace: a newer snapshot over a pinned head is refused (its ancestry cannot be
  // verified), an older or forked one is refused, and an equal-head snapshot only merges
  // monotonically. A fresh keyring cannot detect history newer than the snapshot it is given;
  // callers keep `minimumPolicyGeneration` in separate durable storage for that.
  // --------------------------------------------------------------------------

  #serializeWorkspace(workspaceUuid: string): Uint8Array {
    this.#assertUnlocked();
    const committed = this.#workspaces.get(workspaceUuid);
    const pending = this.#pending.get(workspaceUuid);
    const hasCommitted = !!committed && committed.keys_by_epoch.size > 0 && !!committed.latest_policy_event;
    // A prepared genesis is persisted on its own so an uncertain first receipt cannot lose K(1).
    if (!hasCommitted && pending?.descriptor.kind !== 'genesis') {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'No workspace keys to back up', 409);
    }
    if (pending && (hasCommitted ? pending.descriptor.base_policy_event_id !== committed!.latest_policy_event!.id : pending.descriptor.kind !== 'genesis')) {
      throw stateFailure('has a prepared change that does not extend the committed head; reconcile it before exporting', E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 409);
    }
    const ws = hasCommitted ? committed! : this.#newWorkspaceState(workspaceUuid);
    const payload = {
      snapshot_version: SNAPSHOT_VERSION,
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
      epoch_events: [...ws.epoch_events.values()],
      trusted_holders: [...ws.trusted_holders].sort(),
      consumed_invite_challenges: [...ws.consumed_invite_challenges.entries()].map(([challenge_key, r]) => ({
        challenge_key,
        recipient_proof_event_id: r.recipient_proof_event_id,
        recipient_pubkey: r.recipient_pubkey,
        grantEvents: r.grantEvents,
        epochsGranted: r.epochsGranted,
      })),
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
      pending_change: pending
        ? {
          ...pending.descriptor,
          grantEvents: [...pending.descriptor.grantEvents],
          new_key: pending.newKey
            ? {
              epoch: pending.newKey.epoch,
              key_id: pending.newKey.key_id,
              key_commitment: pending.newKey.key_commitment,
              key_b64url: encodeBase64Url(pending.newKey.keyBytes),
            }
            : null,
        }
        : null,
    };
    return new TextEncoder().encode(JSON.stringify(payload));
  }

  #zeroStaged(staged: { ws: WorkspaceKeyringState; pending: PendingChange | null }): void {
    for (const rec of staged.ws.keys_by_epoch.values()) rec.keyBytes.fill(0);
    staged.pending?.newKey?.keyBytes.fill(0);
  }

  /** Refuse to hand out a snapshot that would not restore (a bricked backup loses keys). */
  async #assertRestorable(plaintext: Uint8Array, workspaceUuid: string): Promise<void> {
    let staged: { ws: WorkspaceKeyringState; pending: PendingChange | null };
    try {
      staged = await this.#stageWorkspace(parseSnapshotJson(plaintext), workspaceUuid);
    } catch {
      throw stateFailure('export would not restore; refused');
    }
    this.#zeroStaged(staged);
  }

  /**
   * Verify an authenticated snapshot payload and stage a complete workspace state (plus optional
   * pending change) without touching the live keyring. Commitments, E chains, head P pins,
   * consumed-challenge grants and the pending change are all re-verified. Staged keys are zeroed
   * if verification fails.
   */
  async #stageWorkspace(data: Record<string, unknown>, workspaceUuid: string): Promise<{ ws: WorkspaceKeyringState; pending: PendingChange | null }> {
    if (data.workspace_uuid !== workspaceUuid) {
      throw stateFailure('workspace mismatch');
    }
    const staged: { ws: WorkspaceKeyringState; pending: PendingChange | null } = { ws: this.#newWorkspaceState(workspaceUuid), pending: null };
    try {
      await this.#stageInto(data, workspaceUuid, staged);
      return staged;
    } catch (e) {
      this.#zeroStaged(staged);
      throw e;
    }
  }

  async #stageInto(data: Record<string, unknown>, workspaceUuid: string, staged: { ws: WorkspaceKeyringState; pending: PendingChange | null }): Promise<void> {
    const ws = staged.ws;
    if (!data.latest_policy_event) {
      const pc = data.pending_change as Record<string, unknown> | null | undefined;
      if (!pc || pc.kind !== 'genesis') {
        throw stateFailure('has no policy head');
      }
      staged.pending = this.#parsePendingChange(pc, workspaceUuid);
      await this.#verifyPendingAgainst(null, staged.pending);
      return;
    }
    const entries = Array.isArray(data.epochs) ? (data.epochs as Record<string, unknown>[]) : null;
    if (!entries || entries.length === 0) {
      throw stateFailure('has no epoch keys');
    }
    // Pinned epoch events: snapshot v2 lists them all; v1 backups carried them per key entry.
    const epochEventList = Array.isArray(data.epoch_events)
      ? (data.epoch_events as Event[])
      : entries.map((e) => e.epoch_event as Event | null).filter((e): e is Event => !!e);
    const manifests = new Map<string, E1EpochManifest>();
    for (const ev of epochEventList) {
      const m = parseEpochManifestEvent(ev);
      if (m.workspace_uuid !== workspaceUuid || manifests.has(m.epoch)) {
        throw stateFailure('contains an invalid or duplicate epoch event');
      }
      manifests.set(m.epoch, m);
      ws.epoch_events.set(m.epoch, ev);
    }
    for (const entry of entries) {
      const epoch = String(entry.epoch);
      const keyBytes = decodeBase64Url(String(entry.key_b64url), { exactLength: 32, fieldName: 'state.key' });
      const m = manifests.get(epoch);
      const ev = ws.epoch_events.get(epoch);
      if (!m || !ev || m.key_id !== entry.key_id || m.key_commitment !== entry.key_commitment || ev.id !== entry.epoch_manifest_digest || ws.keys_by_epoch.has(epoch)) {
        keyBytes.fill(0);
        throw stateFailure(`key for epoch ${epoch} does not match its pinned epoch event`);
      }
      ws.keys_by_epoch.set(epoch, {
        epoch,
        key_id: m.key_id,
        key_commitment: m.key_commitment,
        epoch_manifest_digest: ev.id,
        epoch_event: ev,
        keyBytes,
      });
      const recomputed = await computeKeyCommitment(keyBytes, workspaceUuid, epoch, m.key_id);
      if (recomputed !== m.key_commitment) {
        throw stateFailure(`key commitment mismatch at epoch ${epoch}`);
      }
    }
    // Contiguous E continuity wherever the predecessor key is held.
    const sortedEpochs = [...ws.epoch_events.keys()].sort((a, b) => Number(a) - Number(b));
    for (const epoch of sortedEpochs) {
      const prevEpoch = String(Number(epoch) - 1);
      const prevEv = ws.epoch_events.get(prevEpoch);
      const prevKey = ws.keys_by_epoch.get(prevEpoch)?.keyBytes;
      const ev = ws.epoch_events.get(epoch)!;
      if (prevEv && prevKey) {
        await verifyEpochManifestEvent(ev, { previousEpochEvent: prevEv, previousEpochKey: prevKey, epochKey: ws.keys_by_epoch.get(epoch)?.keyBytes });
      } else {
        await verifyEpochManifestEvent(ev, { pinnedEpochEventId: ev.id, epochKey: ws.keys_by_epoch.get(epoch)?.keyBytes });
      }
    }

    const head = data.latest_policy_event as Event;
    const pol = parsePolicyManifestEvent(head);
    if (pol.mode !== 'encrypted_active' && pol.mode !== 'encrypted_paused') {
      throw new E1Error(
        E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
        'Offline encrypted keyring backup cannot restore a standard or converting policy (ENC-13)',
        409,
      );
    }
    const activeEv = ws.epoch_events.get(pol.active_epoch);
    const activeKey = ws.keys_by_epoch.get(pol.active_epoch)?.keyBytes;
    if (!activeEv || !activeKey) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Backup missing active epoch event or key for latest policy', 409);
    }
    await verifyPolicyManifestEvent(head, {
      pinnedEpochEventIds: this.#getPinnedEpochIds(ws),
      pinnedPolicyHead: { generation: pol.generation, id: head.id },
      boundEpochEvent: activeEv,
      boundEpochKey: activeKey,
    });
    ws.highest_policy_generation = Number(pol.generation);
    ws.minimum_content_generation = Number(pol.minimum_content_generation);
    ws.active_epoch = Number(pol.active_epoch);
    ws.active_key_id = pol.key_id;
    ws.mode = pol.mode;
    ws.compromise_fence = pol.compromise_fence;
    ws.history_grant_mode = pol.history_grant_mode;
    ws.latest_policy_event = head;
    ws.latest_epoch_event = activeEv;

    // Holder lineage is authenticated by the trusted protector; only structure is checked here.
    const holders = Array.isArray(data.trusted_holders) ? data.trusted_holders : [];
    for (const pk of holders) {
      if (typeof pk !== 'string') throw stateFailure('has an invalid holder');
      assertHex64(pk, 'state.trusted_holder');
      ws.trusted_holders.add(pk);
    }
    const consumed = Array.isArray(data.consumed_invite_challenges) ? (data.consumed_invite_challenges as Record<string, unknown>[]) : [];
    for (const c of consumed) {
      const recipient = String(c.recipient_pubkey);
      const rpId = String(c.recipient_proof_event_id);
      assertHex64(recipient, 'state.consumed.recipient_pubkey');
      assertHex64(rpId, 'state.consumed.recipient_proof_event_id');
      const grantEvents = Array.isArray(c.grantEvents) ? (c.grantEvents as Event[]) : [];
      const epochsGranted = Array.isArray(c.epochsGranted) ? c.epochsGranted.map(String) : [];
      if (typeof c.challenge_key !== 'string' || ws.consumed_invite_challenges.has(c.challenge_key) || grantEvents.length === 0) {
        throw stateFailure('has an invalid consumed invite challenge');
      }
      const grantedEpochs: string[] = [];
      for (const g of grantEvents) {
        const grant = verifyKeyGrantOuterEvent(g);
        if (
          grant.workspace_uuid !== workspaceUuid || grant.recipient_pubkey !== recipient || grant.recipient_proof_event_id !== rpId
          || grant.grant_reason !== 'invite' || !c.challenge_key.startsWith(`${grant.invitation_uuid}:`)
          || !ws.trusted_holders.has(grant.issuer_pubkey)
        ) {
          throw stateFailure('consumed invite challenge does not match its grants');
        }
        grantedEpochs.push(...grant.epoch_entries.map((e) => e[0]));
      }
      if (grantedEpochs.join(',') !== epochsGranted.join(',')) {
        throw stateFailure('consumed invite challenge epochs do not match its grants');
      }
      ws.consumed_invite_challenges.set(c.challenge_key, { recipient_proof_event_id: rpId, recipient_pubkey: recipient, grantEvents, epochsGranted });
    }

    const pc = data.pending_change as Record<string, unknown> | null | undefined;
    if (pc) {
      if (pc.kind === 'genesis') {
        throw stateFailure('has a genesis pending change on a committed workspace');
      }
      staged.pending = this.#parsePendingChange(pc, workspaceUuid);
      await this.#verifyPendingAgainst(ws, staged.pending);
    }
  }

  #parsePendingChange(pc: Record<string, unknown>, workspaceUuid: string): PendingChange {
    const kind = pc.kind;
    if (kind !== 'genesis' && kind !== 'epoch_roll' && kind !== 'compromise_fence') {
      throw stateFailure('has an unsupported pending change');
    }
    const epochEvent = (pc.epochEvent as Event | null) ?? null;
    const nk = pc.new_key as Record<string, unknown> | null;
    let newKey: HeldEpochRecord | null = null;
    if (nk) {
      if (!epochEvent) throw stateFailure('pending change key has no epoch event');
      const m = parseEpochManifestEvent(epochEvent);
      if (m.epoch !== String(nk.epoch) || m.key_id !== nk.key_id || m.key_commitment !== nk.key_commitment) {
        throw stateFailure('pending change key does not match its epoch event');
      }
      newKey = {
        epoch: m.epoch,
        key_id: m.key_id,
        key_commitment: m.key_commitment,
        epoch_manifest_digest: epochEvent.id,
        epoch_event: epochEvent,
        keyBytes: decodeBase64Url(String(nk.key_b64url), { exactLength: 32, fieldName: 'state.pending.key' }),
      };
    }
    return {
      descriptor: {
        kind,
        workspace_uuid: workspaceUuid,
        candidate_id: String(pc.candidate_id),
        base_policy_event_id: typeof pc.base_policy_event_id === 'string' ? pc.base_policy_event_id : null,
        // Snapshots written before these fields existed: the base is the candidate's predecessor.
        base_policy_generation: pc.base_policy_generation === undefined
          ? Number(parsePolicyManifestEvent(pc.policyEvent as Event).generation) - 1
          : strictNumber(pc.base_policy_generation),
        membership_revision: pc.membership_revision === undefined || pc.membership_revision === null ? null : strictNumber(pc.membership_revision),
        policyEvent: pc.policyEvent as Event,
        epochEvent,
        grantEvents: Array.isArray(pc.grantEvents) ? (pc.grantEvents as Event[]) : [],
      },
      newKey,
    };
  }

  /**
   * Install a verified staged snapshot. Over an existing pinned workspace only the exact same head
   * is accepted, merged monotonically (pins, keys, holders and consumed challenges only grow; any
   * conflict fails closed). Newer, older and forked heads are refused. Synchronous: no partial state.
   */
  #commitStaged(workspaceUuid: string, staged: { ws: WorkspaceKeyringState; pending: PendingChange | null }, minimumPolicyGeneration?: number): void {
    const next = staged.ws;
    const snapGen = next.highest_policy_generation;
    if (minimumPolicyGeneration !== undefined && snapGen < minimumPolicyGeneration) {
      throw stateFailure('is older than the required minimum policy generation', E1_ERROR_CODES.STALE_EPOCH, 409);
    }
    if (this.#pending.has(workspaceUuid)) {
      throw stateFailure('cannot be imported while a prepared change is pending', E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 409);
    }
    const discarded = this.#discarded.get(workspaceUuid);
    const pending = staged.pending && !discarded?.has(staged.pending.descriptor.candidate_id) ? staged.pending : null;
    const current = this.#workspaces.get(workspaceUuid);
    if (!current?.latest_policy_event) {
      if (staged.pending && !pending) staged.pending.newKey?.keyBytes.fill(0);
      if (next.latest_policy_event) this.#workspaces.set(workspaceUuid, next);
      if (pending) this.#pending.set(workspaceUuid, pending);
      return;
    }
    if (snapGen < current.highest_policy_generation) {
      throw stateFailure('is older than the in-memory policy head', E1_ERROR_CODES.STALE_EPOCH, 409);
    }
    if (snapGen > current.highest_policy_generation) {
      throw stateFailure('is newer than the pinned policy head and its ancestry cannot be verified; refused');
    }
    if (current.latest_policy_event.id !== next.latest_policy_event?.id) {
      throw stateFailure('forks the in-memory policy head (equivocation)');
    }
    if (next.active_epoch < current.active_epoch || next.minimum_content_generation < current.minimum_content_generation) {
      throw stateFailure('would lower the active epoch or content generation floor', E1_ERROR_CODES.STALE_EPOCH, 409);
    }
    // Validate the whole merge before changing anything.
    for (const [epoch, ev] of next.epoch_events) {
      const pinned = current.epoch_events.get(epoch);
      if (pinned && pinned.id !== ev.id) throw stateFailure(`conflicts with the pinned epoch ${epoch} (equivocation)`);
    }
    for (const [epoch, rec] of next.keys_by_epoch) {
      const held = current.keys_by_epoch.get(epoch);
      if (held && !constantTimeEqual(held.keyBytes, rec.keyBytes)) throw stateFailure(`conflicts with the held key for epoch ${epoch}`);
    }
    for (const [key, r] of next.consumed_invite_challenges) {
      const have = current.consumed_invite_challenges.get(key);
      if (
        have && (
          have.recipient_proof_event_id !== r.recipient_proof_event_id || have.recipient_pubkey !== r.recipient_pubkey
          || have.epochsGranted.join(',') !== r.epochsGranted.join(',')
          || have.grantEvents.map((g) => g.id).join(',') !== r.grantEvents.map((g) => g.id).join(',')
        )
      ) {
        throw stateFailure('conflicts with a consumed invite challenge');
      }
    }
    // Merge in place so in-flight operations holding `current` keep writing to live state.
    for (const [epoch, ev] of next.epoch_events) if (!current.epoch_events.has(epoch)) current.epoch_events.set(epoch, ev);
    for (const [epoch, rec] of next.keys_by_epoch) {
      if (current.keys_by_epoch.has(epoch)) rec.keyBytes.fill(0);
      else current.keys_by_epoch.set(epoch, rec);
    }
    for (const pk of next.trusted_holders) current.trusted_holders.add(pk);
    for (const [key, r] of next.consumed_invite_challenges) if (!current.consumed_invite_challenges.has(key)) current.consumed_invite_challenges.set(key, r);
    if (staged.pending && !pending) staged.pending.newKey?.keyBytes.fill(0);
    if (pending) this.#pending.set(workspaceUuid, pending);
  }

  #stateHeader(workspaceUuid: string, binding: E1StateBinding, generation: string, headId: string): string[] {
    return [STATE_MAGIC, STATE_VERSION, workspaceUuid, binding.principal_pubkey, binding.device_id, generation, headId];
  }

  /**
   * Export protected keyring state for one workspace. The blob is opaque ciphertext produced by the
   * caller's protector, with workspace, principal/device and head bound into the AAD. The export is
   * proven restorable before it is returned, and is refused if custody changed meanwhile. Live
   * transport persists this blob durably BEFORE posting a prepared change.
   */
  async exportProtectedState(input: { workspace_uuid: string; protector: E1StateProtector; binding: E1StateBinding }): Promise<string> {
    const token = this.#beginCustody();
    assertBinding(input.binding);
    const ws = this.#workspaces.get(input.workspace_uuid);
    const header = this.#stateHeader(
      input.workspace_uuid,
      input.binding,
      String(ws?.highest_policy_generation ?? 0),
      ws?.latest_policy_event?.id ?? '',
    );
    const plaintext = this.#serializeWorkspace(input.workspace_uuid);
    try {
      await this.#assertRestorable(plaintext, input.workspace_uuid);
      const aad = encodeJBytes(['nstack-keyring-state-aad', '1', header]);
      let ct: unknown;
      try {
        ct = await input.protector.protect(plaintext, aad);
      } catch {
        throw stateFailure('protector failed to protect');
      }
      if (!(ct instanceof Uint8Array) || ct.length === 0) {
        throw stateFailure('protector returned invalid ciphertext');
      }
      this.#assertCustody(token);
      return encodeJ([header, encodeBase64Url(ct)]);
    } finally {
      plaintext.fill(0);
    }
  }

  /**
   * Import protected keyring state. The header must match the expected workspace and binding before
   * unprotect; the payload is fully re-verified, rollback/forks/unverifiable newer heads are refused,
   * and the import is atomic. Staged keys are zeroed on every failure.
   */
  async importProtectedState(input: {
    blob: string;
    workspace_uuid: string;
    protector: E1StateProtector;
    binding: E1StateBinding;
    minimumPolicyGeneration?: number;
  }): Promise<WorkspaceKeyringPublicStatus> {
    const token = this.#beginCustody();
    assertMinimumGeneration(input.minimumPolicyGeneration);
    assertBinding(input.binding);
    let header: string[];
    let ct: Uint8Array;
    try {
      const parsed = parseJ(input.blob);
      if (parsed.length !== 2 || !Array.isArray(parsed[0]) || typeof parsed[1] !== 'string') throw new Error('shape');
      header = parsed[0].map((v) => {
        if (typeof v !== 'string') throw new Error('shape');
        return v;
      });
      ct = decodeBase64Url(parsed[1], { minLength: 1, fieldName: 'state.ct' });
    } catch {
      throw stateFailure('blob is malformed');
    }
    if (
      header.length !== 7 || header[0] !== STATE_MAGIC || header[1] !== STATE_VERSION
      || header[2] !== input.workspace_uuid || header[3] !== input.binding.principal_pubkey || header[4] !== input.binding.device_id
    ) {
      throw stateFailure('blob is not bound to this workspace, principal and device');
    }
    const aad = encodeJBytes(['nstack-keyring-state-aad', '1', header]);
    let plaintext: unknown;
    try {
      plaintext = await input.protector.unprotect(ct, aad);
    } catch {
      throw stateFailure('could not be unprotected');
    }
    if (!(plaintext instanceof Uint8Array)) {
      throw stateFailure('protector returned invalid plaintext');
    }
    try {
      const staged = await this.#stageWorkspace(parseSnapshotJson(plaintext), input.workspace_uuid);
      try {
        if (String(staged.ws.highest_policy_generation) !== header[5] || (staged.ws.latest_policy_event?.id ?? '') !== header[6]) {
          throw stateFailure('header does not match its payload');
        }
        this.#assertCustody(token);
        this.#commitStaged(input.workspace_uuid, staged, input.minimumPolicyGeneration);
      } catch (e) {
        this.#zeroStaged(staged);
        throw e;
      }
    } finally {
      plaintext.fill(0);
    }
    return this.getWorkspaceStatus(input.workspace_uuid);
  }

  /**
   * Export an independently passphrase-protected offline recovery backup of all historical
   * epoch keys, verified E/P trust anchors, holder lineage and consumed invite challenges.
   */
  async exportOfflineRecoveryBackup(passphrase: string, workspaceUuid: string): Promise<string> {
    const token = this.#beginCustody();
    assertBackupPassphrase(passphrase);
    const payload = this.#serializeWorkspace(workspaceUuid);
    let backupKey: Uint8Array | null = null;
    try {
      await this.#assertRestorable(payload, workspaceUuid);
      const salt = randomBytes(32);
      const nonce = randomBytes(12);
      backupKey = await deriveBackupKey(passphrase, salt);
      const header = [BACKUP_MAGIC, BACKUP_VERSION, workspaceUuid, encodeBase64Url(salt), encodeBase64Url(nonce)];
      const aad = encodeJBytes(['nstack-keyring-backup-aad', '1', header]);
      const ct = await aes256GcmSeal(backupKey, nonce, payload, aad);
      this.#assertCustody(token);
      return encodeJ([header, encodeBase64Url(ct)]);
    } finally {
      backupKey?.fill(0);
      payload.fill(0);
    }
  }

  /**
   * Restore from an independently protected offline backup, verifying commit(K), contiguous E
   * lineage, the pinned policy head and consumed challenges, then importing atomically under the
   * same monotonic rules as protected state.
   */
  async importOfflineRecoveryBackup(backupBlob: string, passphrase: string): Promise<WorkspaceKeyringPublicStatus> {
    const token = this.#beginCustody();
    let header: string[];
    let ct: Uint8Array;
    try {
      const parsed = parseJ(backupBlob);
      if (parsed.length !== 2 || !Array.isArray(parsed[0]) || typeof parsed[1] !== 'string') throw new Error('shape');
      header = parsed[0].map((v) => {
        if (typeof v !== 'string') throw new Error('shape');
        return v;
      });
      ct = decodeBase64Url(parsed[1], { minLength: 16, fieldName: 'backup.ct' });
    } catch {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Malformed offline recovery backup');
    }
    if (header.length !== 5 || header[0] !== BACKUP_MAGIC || header[1] !== BACKUP_VERSION) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Unsupported offline recovery backup header');
    }
    const workspaceUuid = header[2]!;
    const salt = decodeBase64Url(header[3]!, { exactLength: 32, fieldName: 'backup.salt' });
    const nonce = decodeBase64Url(header[4]!, { exactLength: 12, fieldName: 'backup.nonce' });
    const aad = encodeJBytes(['nstack-keyring-backup-aad', '1', header]);
    const backupKey = await deriveBackupKey(passphrase, salt);
    let plainBytes: Uint8Array;
    try {
      plainBytes = await aes256GcmOpen(backupKey, nonce, ct, aad);
    } finally {
      backupKey.fill(0);
    }
    try {
      const staged = await this.#stageWorkspace(parseSnapshotJson(plainBytes), workspaceUuid);
      try {
        this.#assertCustody(token);
        this.#commitStaged(workspaceUuid, staged);
      } catch (e) {
        this.#zeroStaged(staged);
        throw e;
      }
    } finally {
      plainBytes.fill(0);
    }
    return this.getWorkspaceStatus(workspaceUuid);
  }
}
