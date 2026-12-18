import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { finalizeEvent, getPublicKey, nip19, nip44, verifyEvent, type Event as NostrEvent } from 'nostr-tools';

// Workspace sync encryption v1 (contract: docs/contract/workspace-sync-encryption-v1.md).
//
// NStack never holds a workspace key and never decrypts. This module provides the structural
// validators the server applies to client ciphertext, and the reference primitives clients,
// the CLI and tests use to produce and open it. It is deliberately independent of the frozen
// E1 implementation (src/crypto/workspace-e1.ts).

export const SYNC_ENC_PROTOCOL = 'nstack-sync-v1';
export const SYNC_ENC_ALG = 'A256GCM';
export const SYNC_ENC_CAPABILITY = 'workspace_sync_encryption_v1';
export const SYNC_ENC_PLACEHOLDER = '[encrypted]';
export const SYNC_ENC_STORAGE_FILE_NAME = 'nstack-sync.bin';
export const SYNC_ENC_STORAGE_CONTENT_TYPE = 'application/octet-stream';
export const SYNC_ENC_KEY_BYTES = 32;
export const SYNC_ENC_NONCE_BYTES = 12;
export const SYNC_ENC_TAG_BYTES = 16;
export const SYNC_ENC_MAX_RECORD_CT_BYTES = 1024 * 1024;
export const SYNC_ENC_BLOB_MAGIC = Buffer.from('NSSYNC1\0', 'latin1');
export const SYNC_ENC_BLOB_HEADER_BYTES = SYNC_ENC_BLOB_MAGIC.length + 4 + SYNC_ENC_NONCE_BYTES;
export const SYNC_ENC_MAX_EPOCH = 2147483647;

export type SyncEncType = 'message' | 'doc' | 'task' | 'file' | 'comment' | 'thread' | 'reaction' | 'profile' | 'filemeta' | 'folder';
export const SYNC_ENC_TYPES: readonly SyncEncType[] = ['message', 'doc', 'task', 'file', 'comment', 'thread', 'reaction', 'profile', 'filemeta', 'folder'];

export type SyncEnvelope = { v: 1; alg: typeof SYNC_ENC_ALG; epoch: number; nonce: string; ct: string };

export class SyncEncError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SyncEncError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export function isLowerUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Canonical unpadded base64url: rejects padding, std alphabet, and non-zero trailing bits. */
export function b64urlDecode(value: unknown, label: string): Buffer {
  if (typeof value !== 'string' || !value || !B64URL_RE.test(value) || value.length % 4 === 1) {
    throw new SyncEncError(422, 'invalid_sync_envelope', `${label} must be canonical unpadded base64url`);
  }
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) {
    throw new SyncEncError(422, 'invalid_sync_envelope', `${label} must be canonical unpadded base64url`);
  }
  return bytes;
}

export function b64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/** Structural validation only. The server cannot check that `ct` authenticates; clients do. */
export function parseSyncEnvelope(value: unknown, label = 'enc'): SyncEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SyncEncError(422, 'invalid_sync_envelope', `${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(',');
  if (keys !== 'alg,ct,epoch,nonce,v') {
    throw new SyncEncError(422, 'invalid_sync_envelope', `${label} must contain exactly v, alg, epoch, nonce, ct`);
  }
  if (record.v !== 1) throw new SyncEncError(422, 'invalid_sync_envelope', `${label}.v must be 1`);
  if (record.alg !== SYNC_ENC_ALG) throw new SyncEncError(422, 'invalid_sync_envelope', `${label}.alg must be ${SYNC_ENC_ALG}`);
  const epoch = record.epoch;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1 || epoch > SYNC_ENC_MAX_EPOCH) {
    throw new SyncEncError(422, 'invalid_sync_envelope', `${label}.epoch must be a positive integer`);
  }
  const nonce = b64urlDecode(record.nonce, `${label}.nonce`);
  if (nonce.length !== SYNC_ENC_NONCE_BYTES) throw new SyncEncError(422, 'invalid_sync_envelope', `${label}.nonce must be 12 bytes`);
  const ct = b64urlDecode(record.ct, `${label}.ct`);
  if (ct.length < SYNC_ENC_TAG_BYTES + 1) throw new SyncEncError(422, 'invalid_sync_envelope', `${label}.ct must carry ciphertext and a 16-byte tag`);
  if (ct.length > SYNC_ENC_MAX_RECORD_CT_BYTES) throw new SyncEncError(413, 'sync_envelope_too_large', `${label}.ct exceeds the record limit`);
  return { v: 1, alg: SYNC_ENC_ALG, epoch, nonce: record.nonce as string, ct: record.ct as string };
}

/** Canonical envelope JSON: fixed key order, no whitespace. Used for the signed-body digest. */
export function canonicalEnvelopeJson(envelope: SyncEnvelope): string {
  return JSON.stringify({ v: envelope.v, alg: envelope.alg, epoch: envelope.epoch, nonce: envelope.nonce, ct: envelope.ct });
}

export function envelopeDigest(envelope: SyncEnvelope): string {
  return createHash('sha256').update(canonicalEnvelopeJson(envelope), 'utf8').digest('hex');
}

/**
 * The string a message instruction signature signs in place of the plaintext body.
 * Binds the signature to exactly this ciphertext without exposing content.
 */
export function syncSignedBody(envelope: SyncEnvelope): string {
  return `${SYNC_ENC_PROTOCOL}:${envelopeDigest(envelope)}`;
}

export function syncAad(input: { workspaceId: string; epoch: number; type: SyncEncType; context: string }): Buffer {
  if (!isLowerUuid(input.workspaceId)) throw new SyncEncError(422, 'invalid_sync_context', 'workspaceId must be a lowercase UUID');
  if (!SYNC_ENC_TYPES.includes(input.type)) throw new SyncEncError(422, 'invalid_sync_context', 'unknown type');
  if (!Number.isInteger(input.epoch) || input.epoch < 1) throw new SyncEncError(422, 'invalid_sync_context', 'epoch must be a positive integer');
  if (!input.context || /[\n\r\0]/.test(input.context)) throw new SyncEncError(422, 'invalid_sync_context', 'context is empty or contains control characters');
  return Buffer.from(`${SYNC_ENC_PROTOCOL}\n${input.workspaceId}\n${input.epoch}\n${input.type}\n${input.context}`, 'utf8');
}

/** Context for records without a channel of their own: comments (parent:comment), reactions (target:reaction), profiles (actor). */
export function syncPairContext(firstId: string, secondId: string): string {
  if (!isLowerUuid(firstId) || !isLowerUuid(secondId)) throw new SyncEncError(422, 'invalid_sync_context', 'ids must be lowercase UUIDs');
  return `${firstId}:${secondId}`;
}

export function syncRecordContext(channelId: string, recordId: string): string {
  if (!isLowerUuid(channelId) || !isLowerUuid(recordId)) throw new SyncEncError(422, 'invalid_sync_context', 'channel and record ids must be lowercase UUIDs');
  return `${channelId}:${recordId}`;
}

export function randomWorkspaceKey(): Buffer {
  return randomBytes(SYNC_ENC_KEY_BYTES);
}

/** Production encryption: nonce is always fresh CSPRNG output. */
export function syncEncrypt(key: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): { nonce: Buffer; ct: Buffer } {
  return syncEncryptWithNonce(key, plaintext, aad, randomBytes(SYNC_ENC_NONCE_BYTES));
}

/** Deterministic nonce is for test vectors only. Never call from production paths. */
export function syncEncryptWithNonce(key: Uint8Array, plaintext: Uint8Array, aad: Uint8Array, nonce: Uint8Array): { nonce: Buffer; ct: Buffer } {
  if (key.length !== SYNC_ENC_KEY_BYTES) throw new SyncEncError(422, 'invalid_sync_key', 'workspace key must be 32 bytes');
  if (nonce.length !== SYNC_ENC_NONCE_BYTES) throw new SyncEncError(422, 'invalid_sync_key', 'nonce must be 12 bytes');
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: SYNC_ENC_TAG_BYTES });
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { nonce: Buffer.from(nonce), ct: Buffer.concat([body, cipher.getAuthTag()]) };
}

export function syncDecrypt(key: Uint8Array, nonce: Uint8Array, ct: Uint8Array, aad: Uint8Array): Buffer {
  if (ct.length < SYNC_ENC_TAG_BYTES) throw new SyncEncError(422, 'sync_decrypt_failed', 'ciphertext too short');
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: SYNC_ENC_TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(ct.subarray(ct.length - SYNC_ENC_TAG_BYTES)));
  try {
    return Buffer.concat([decipher.update(ct.subarray(0, ct.length - SYNC_ENC_TAG_BYTES)), decipher.final()]);
  } catch {
    throw new SyncEncError(422, 'sync_decrypt_failed', 'authentication failed');
  }
}

export function sealEnvelope(key: Uint8Array, epoch: number, plaintext: Uint8Array, aad: { workspaceId: string; type: SyncEncType; context: string }): SyncEnvelope {
  const { nonce, ct } = syncEncrypt(key, plaintext, syncAad({ ...aad, epoch }));
  return { v: 1, alg: SYNC_ENC_ALG, epoch, nonce: b64urlEncode(nonce), ct: b64urlEncode(ct) };
}

export function openEnvelope(key: Uint8Array, envelopeValue: unknown, aad: { workspaceId: string; type: SyncEncType; context: string }): Buffer {
  const envelope = parseSyncEnvelope(envelopeValue);
  return syncDecrypt(key, b64urlDecode(envelope.nonce, 'nonce'), b64urlDecode(envelope.ct, 'ct'), syncAad({ ...aad, epoch: envelope.epoch }));
}

// ---------------------------------------------------------------------------
// Binary blobs (file bytes). Layout: magic(8) | epoch u32be | nonce(12) | ct||tag
// ---------------------------------------------------------------------------

export function sealBlob(key: Uint8Array, epoch: number, bytes: Uint8Array, aad: { workspaceId: string; objectId: string }): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(epoch);
  const { nonce, ct } = syncEncrypt(key, bytes, syncAad({ workspaceId: aad.workspaceId, epoch, type: 'file', context: aad.objectId }));
  return Buffer.concat([SYNC_ENC_BLOB_MAGIC, header, nonce, ct]);
}

export function openBlob(key: Uint8Array, blob: Uint8Array, aad: { workspaceId: string; objectId: string }): { epoch: number; bytes: Buffer } {
  const parsed = parseSyncBlobHeader(blob);
  const nonce = Buffer.from(blob.subarray(SYNC_ENC_BLOB_MAGIC.length + 4, SYNC_ENC_BLOB_HEADER_BYTES));
  const bytes = syncDecrypt(key, nonce, blob.subarray(SYNC_ENC_BLOB_HEADER_BYTES), syncAad({ workspaceId: aad.workspaceId, epoch: parsed.epoch, type: 'file', context: aad.objectId }));
  return { epoch: parsed.epoch, bytes };
}

/** Structural check the server applies to uploaded bytes. Returns the declared epoch. */
export function parseSyncBlobHeader(blob: Uint8Array): { epoch: number } {
  if (blob.length < SYNC_ENC_BLOB_HEADER_BYTES + SYNC_ENC_TAG_BYTES) {
    throw new SyncEncError(422, 'invalid_sync_blob', 'encrypted workspace storage requires an NSSYNC1 container');
  }
  if (!Buffer.from(blob.subarray(0, SYNC_ENC_BLOB_MAGIC.length)).equals(SYNC_ENC_BLOB_MAGIC)) {
    throw new SyncEncError(422, 'invalid_sync_blob', 'encrypted workspace storage requires an NSSYNC1 container');
  }
  const epoch = Buffer.from(blob.subarray(SYNC_ENC_BLOB_MAGIC.length, SYNC_ENC_BLOB_MAGIC.length + 4)).readUInt32BE(0);
  if (epoch < 1 || epoch > SYNC_ENC_MAX_EPOCH) throw new SyncEncError(422, 'invalid_sync_blob', 'blob epoch out of range');
  return { epoch };
}

// ---------------------------------------------------------------------------
// Key wrapping (NIP-44 v2)
// ---------------------------------------------------------------------------

export function wrapKeyPlaintext(workspaceId: string, epoch: number, key: Uint8Array): string {
  return `${SYNC_ENC_PROTOCOL}-key\n${workspaceId}\n${epoch}\n${b64urlEncode(key)}`;
}

export function parseWrappedKeyPlaintext(text: string, expected: { workspaceId: string; epoch: number }): Buffer {
  const parts = text.split('\n');
  if (parts.length !== 4 || parts[0] !== `${SYNC_ENC_PROTOCOL}-key` || parts[1] !== expected.workspaceId || parts[2] !== String(expected.epoch)) {
    throw new SyncEncError(422, 'invalid_wrapped_key', 'wrapped key is bound to a different workspace or epoch');
  }
  const key = b64urlDecode(parts[3], 'key');
  if (key.length !== SYNC_ENC_KEY_BYTES) throw new SyncEncError(422, 'invalid_wrapped_key', 'wrapped key must be 32 bytes');
  return key;
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

export function npubToHex(npub: string): string {
  const decoded = nip19.decode(npub);
  if (decoded.type !== 'npub') throw new SyncEncError(422, 'invalid_npub', 'expected npub');
  return decoded.data;
}

/** Wrap a workspace key for a recipient with the wrapper's secret key (reference/client side). */
export function wrapWorkspaceKey(input: {
  wrapperSecretKey: Uint8Array;
  recipientNpub: string;
  workspaceId: string;
  epoch: number;
  key: Uint8Array;
  nonce?: Uint8Array;
}): string {
  const conversationKey = nip44.v2.utils.getConversationKey(input.wrapperSecretKey, npubToHex(input.recipientNpub));
  return nip44.v2.encrypt(wrapKeyPlaintext(input.workspaceId, input.epoch, input.key), conversationKey, input.nonce);
}

export function unwrapWorkspaceKey(input: {
  recipientSecretKey: Uint8Array;
  wrapperNpub: string;
  workspaceId: string;
  epoch: number;
  wrappedKey: string;
}): Buffer {
  const conversationKey = nip44.v2.utils.getConversationKey(input.recipientSecretKey, npubToHex(input.wrapperNpub));
  let text: string;
  try {
    text = nip44.v2.decrypt(input.wrappedKey, conversationKey);
  } catch {
    throw new SyncEncError(422, 'invalid_wrapped_key', 'wrapped key did not authenticate');
  }
  return parseWrappedKeyPlaintext(text, input);
}

/**
 * Structural check on a NIP-44 v2 payload: standard padded base64, version byte 2,
 * bounded length. The server cannot open it and never learns the key.
 */
export function assertNip44V2Payload(value: unknown, label = 'wrapped_key'): string {
  if (typeof value !== 'string' || value.length < 132 || value.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new SyncEncError(422, 'invalid_wrapped_key', `${label} must be a NIP-44 v2 payload`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value || bytes.length < 99 || bytes[0] !== 2) {
    throw new SyncEncError(422, 'invalid_wrapped_key', `${label} must be a NIP-44 v2 payload`);
  }
  return value;
}

export function hexKeyBytes(hex: string): Uint8Array {
  return hexToBytes(hex);
}


// ---------------------------------------------------------------------------
// Confidential out-of-band invitations
// ---------------------------------------------------------------------------
// The inviter generates a 32 byte random secret and shares it out of band (a private message or a URL
// fragment). Two independent key pairs are derived from it with HMAC-SHA256 under distinct labels: a wrap
// pair (workspace keys are NIP-44 wrapped to its public key) and a proof pair (its signature proves the
// redeemer holds the secret). The server stores only the two public keys and the wrapped keys; it never
// receives the secret, and neither derived key is an account or workspace signer.

export const SYNC_ENC_INVITE_PROOF_KIND = 33361;
export const SYNC_ENC_INVITE_PROOF_PROTOCOL = 'nstack-sync-v1-invite';

export function deriveSyncInviteKeys(secret: Uint8Array, workspaceId: string, inviteId: string) {
  if (secret.length !== 32) throw new SyncEncError(422, 'invalid_invite_secret', 'invite secret must be 32 bytes');
  if (!isLowerUuid(workspaceId) || !isLowerUuid(inviteId)) throw new SyncEncError(422, 'invalid_sync_context', 'workspace and invite ids must be lowercase UUIDs');
  const derive = (label: string) => new Uint8Array(createHmac('sha256', secret).update(`nstack-sync-v1-invite-${label}\n${workspaceId}\n${inviteId}`).digest());
  const wrapSecret = derive('wrap');
  const proofSecret = derive('proof');
  return { wrapSecret, wrapPubkey: getPublicKey(wrapSecret), proofSecret, proofPubkey: getPublicKey(proofSecret) };
}

export function signSyncInviteProof(input: { proofSecret: Uint8Array; workspaceId: string; inviteId: string; actorNpub: string; createdAt?: number }): NostrEvent {
  return finalizeEvent({
    kind: SYNC_ENC_INVITE_PROOF_KIND,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [['protocol', SYNC_ENC_INVITE_PROOF_PROTOCOL], ['workspace_id', input.workspaceId], ['invite_id', input.inviteId], ['actor_npub', input.actorNpub]],
    content: '',
  }, input.proofSecret);
}

/** Server-side check of a redemption proof. Returns normally only when it was signed by the invite proof key for this exact actor. */
export function verifySyncInviteProof(value: unknown, expected: { proofPubkey: string; workspaceId: string; inviteId: string; actorNpub: string; nowSeconds: number }): void {
  const fail = () => { throw new SyncEncError(403, 'invalid_invite_proof', 'invite proof is invalid'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const event = value as NostrEvent;
  let valid = false;
  try { valid = verifyEvent(event); } catch { valid = false; }
  if (!valid || event.kind !== SYNC_ENC_INVITE_PROOF_KIND || event.pubkey !== expected.proofPubkey || event.content !== '') return fail();
  if (Math.abs(expected.nowSeconds - event.created_at) > 600) return fail();
  const tag = (name: string) => event.tags.find((entry) => entry[0] === name)?.[1];
  if (tag('protocol') !== SYNC_ENC_INVITE_PROOF_PROTOCOL || tag('workspace_id') !== expected.workspaceId
    || tag('invite_id') !== expected.inviteId || tag('actor_npub') !== expected.actorNpub) return fail();
}
