// Regenerates docs/contract/fixtures/workspace-sync-encryption-v1-vectors.json.
// Fixed inputs only; the nonces here are for vectors and MUST NOT be reused in production.
import { getPublicKey, nip19 } from 'nostr-tools';
import {
  b64urlEncode, canonicalEnvelopeJson, envelopeDigest, sealBlob, syncAad, syncEncryptWithNonce,
  syncSignedBody, wrapWorkspaceKey, unwrapWorkspaceKey, deriveSyncInviteKeys, signSyncInviteProof, type SyncEncType, type SyncEnvelope,
} from '../src/crypto/sync-encryption';
import { writeFileSync } from 'node:fs';

const hex = (n: number) => Buffer.alloc(32, n);
const aliceSk = hex(0x11), bobSk = hex(0x22);
const alice = nip19.npubEncode(getPublicKey(aliceSk));
const bob = nip19.npubEncode(getPublicKey(bobSk));
const workspaceId = '6f1f7c2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f';
const channelId = '11111111-2222-4333-8444-555555555555';
const messageId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const objectId = '99999999-8888-4777-8666-555555555555';
const key = hex(0x42);
const nonce = Buffer.alloc(12, 0x07);
const wrapNonce = Buffer.alloc(32, 0x09);

const plaintext = JSON.stringify({ v: 1, body: 'VECTOR-MARKER hello é 🙂', metadata: {} });
const aad = syncAad({ workspaceId, epoch: 1, type: 'message', context: `${channelId}:${messageId}` });
const { ct } = syncEncryptWithNonce(key, Buffer.from(plaintext, 'utf8'), aad, nonce);
const envelope: SyncEnvelope = { v: 1, alg: 'A256GCM', epoch: 1, nonce: b64urlEncode(nonce), ct: b64urlEncode(ct) };

const blobAad = { workspaceId, objectId };
const blobPlain = Buffer.from('VECTOR-FILE-MARKER bytes', 'utf8');
// sealBlob uses a random nonce; build the deterministic blob explicitly.
const blobEpoch = 1;
const blobHeader = Buffer.alloc(4); blobHeader.writeUInt32BE(blobEpoch);
const blobCt = syncEncryptWithNonce(key, blobPlain, syncAad({ workspaceId, epoch: blobEpoch, type: 'file', context: objectId }), nonce);
const blob = Buffer.concat([Buffer.from('NSSYNC1\0', 'latin1'), blobHeader, nonce, blobCt.ct]);
void sealBlob;

const wrapped = wrapWorkspaceKey({ wrapperSecretKey: aliceSk, recipientNpub: bob, workspaceId, epoch: 1, key, nonce: wrapNonce });
const roundtrip = unwrapWorkspaceKey({ recipientSecretKey: bobSk, wrapperNpub: alice, workspaceId, epoch: 1, wrappedKey: wrapped });
if (!roundtrip.equals(key)) throw new Error('wrap roundtrip failed');

// Additional record types (same fixed key and nonce; every type has its own AAD so ct differs).
const taskId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', commentId = 'cccccccc-dddd-4eee-8fff-000000000000';
const actorId = 'dddddddd-eeee-4fff-8000-111111111111', reactionId = 'eeeeeeee-ffff-4000-8111-222222222222';
const typed = (type: SyncEncType, context: string, plain: object) => {
  const plaintext_utf8 = JSON.stringify(plain);
  const typedAad = syncAad({ workspaceId, epoch: 1, type, context });
  const sealed = syncEncryptWithNonce(key, Buffer.from(plaintext_utf8, 'utf8'), typedAad, nonce);
  const env: SyncEnvelope = { v: 1, alg: 'A256GCM', epoch: 1, nonce: b64urlEncode(nonce), ct: b64urlEncode(sealed.ct) };
  return { type, epoch: 1, context, aad_utf8: typedAad.toString('utf8'), plaintext_utf8, envelope: env };
};
const inviteSecret = hex(0x33);
const inviteId = 'ffffffff-0000-4111-8222-333333333333';
const inviteKeys = deriveSyncInviteKeys(inviteSecret, workspaceId, inviteId);
const proof = signSyncInviteProof({ proofSecret: inviteKeys.proofSecret, workspaceId, inviteId, actorNpub: bob, createdAt: 1790000000 });

const out = {
  contract: 'workspace-sync-encryption-v1',
  note: 'Test-only keys and nonces. Never use these values outside tests.',
  workspace_id: workspaceId, channel_id: channelId, message_id: messageId, object_id: objectId,
  alice: { secret_key_hex: aliceSk.toString('hex'), npub: alice },
  bob: { secret_key_hex: bobSk.toString('hex'), npub: bob },
  workspace_key_epoch_1_hex: key.toString('hex'),
  message: {
    type: 'message', epoch: 1, context: `${channelId}:${messageId}`,
    aad_utf8: aad.toString('utf8'), aad_hex: aad.toString('hex'),
    plaintext_utf8: plaintext, nonce_hex: nonce.toString('hex'),
    envelope, canonical_envelope_json: canonicalEnvelopeJson(envelope),
    envelope_sha256: envelopeDigest(envelope), signed_body: syncSignedBody(envelope),
  },
  file_blob: {
    type: 'file', epoch: 1, context: objectId, plaintext_utf8: blobPlain.toString('utf8'),
    blob_hex: blob.toString('hex'), layout: "magic 8 bytes ASCII NSSYNC1 then 0x00 | epoch u32 big-endian | nonce 12 bytes | ciphertext || 16-byte tag",
  },
  key_wrap: {
    wrapper: 'alice', recipient: 'bob', epoch: 1,
    plaintext_utf8: `nstack-sync-v1-key\n${workspaceId}\n1\n${b64urlEncode(key)}`,
    nip44_nonce_hex: wrapNonce.toString('hex'), wrapped_key: wrapped,
    note: 'Bob decrypts with his secret key and alice npub; the workspace id and epoch inside must match the route.',
  },
  record_types: [
    typed('task', `${channelId}:${taskId}`, { v: 1, title: 'VECTOR-MARKER task', description: 'VECTOR-MARKER description', metadata: {} }),
    typed('comment', `${taskId}:${commentId}`, { v: 1, body: 'VECTOR-MARKER comment', metadata: {} }),
    typed('reaction', `${taskId}:${reactionId}`, { v: 1, emoji: 'party' }),
    typed('profile', `${workspaceId}:${actorId}`, { v: 1, display_name: 'VECTOR-MARKER name' }),
    typed('filemeta', `${channelId}:${taskId}`, { v: 1, display_name: 'VECTOR-MARKER.txt', description: null, mime: 'text/plain', size: 24 }),
    typed('thread', `${channelId}:${commentId}`, { v: 1, title: 'VECTOR-MARKER thread' }),
    typed('folder', `${channelId}:${actorId}`, { v: 1, title: 'VECTOR-MARKER folder' }),
    typed('doc', `${channelId}:${reactionId}`, { v: 1, title: 'VECTOR-MARKER doc' }),
  ],
  invite: {
    note: 'Test-only. secret -> HMAC-SHA256(secret, "nstack-sync-v1-invite-<wrap|proof>\\n<workspace_id>\\n<invite_id>") -> secp256k1 secret keys. The proof event is a kind 33361 event signed by the proof key (Schnorr signatures are randomised per library; verify, do not compare bytes).',
    invite_id: inviteId, secret_hex: inviteSecret.toString('hex'), redeemer_npub: bob,
    wrap_pubkey: inviteKeys.wrapPubkey, proof_pubkey: inviteKeys.proofPubkey,
    proof_event_tags: proof.tags, proof_event_kind: proof.kind,
  },
  negative: {
    wrong_epoch_aad_hex: syncAad({ workspaceId, epoch: 2, type: 'message', context: `${channelId}:${messageId}` }).toString('hex'),
    wrong_type_aad_hex: syncAad({ workspaceId, epoch: 1, type: 'doc', context: `${channelId}:${messageId}` }).toString('hex'),
    note: 'Decrypting the message envelope with either AAD above MUST fail authentication.',
  },
};
writeFileSync(new URL('../docs/contract/fixtures/workspace-sync-encryption-v1-vectors.json', import.meta.url), JSON.stringify(out, null, 2) + '\n');
console.log('ok');
