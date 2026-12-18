// Regenerates docs/contract/fixtures/workspace-sync-encryption-v1-vectors.json.
// Fixed inputs only; the nonces here are for vectors and MUST NOT be reused in production.
import { getPublicKey, nip19 } from 'nostr-tools';
import {
  b64urlEncode, canonicalEnvelopeJson, envelopeDigest, sealBlob, syncAad, syncEncryptWithNonce,
  syncSignedBody, wrapWorkspaceKey, unwrapWorkspaceKey, type SyncEnvelope,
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
  negative: {
    wrong_epoch_aad_hex: syncAad({ workspaceId, epoch: 2, type: 'message', context: `${channelId}:${messageId}` }).toString('hex'),
    wrong_type_aad_hex: syncAad({ workspaceId, epoch: 1, type: 'doc', context: `${channelId}:${messageId}` }).toString('hex'),
    note: 'Decrypting the message envelope with either AAD above MUST fail authentication.',
  },
};
writeFileSync(new URL('../docs/contract/fixtures/workspace-sync-encryption-v1-vectors.json', import.meta.url), JSON.stringify(out, null, 2) + '\n');
console.log('ok');
