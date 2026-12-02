import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { finalizeEvent, getPublicKey, nip19, nip44 } from 'nostr-tools';
import {
  buildDeleteManifestJ,
  buildEpochManifestJ,
  buildInstructionManifestJ,
  buildInviteAnchorJ,
  buildKeyGrantJ,
  buildParticipationJ,
  buildPolicyManifestJ,
  buildRecipientProofJ,
  buildWriteManifestJ,
  canonicalizeAttachmentRefs,
  canonicalizeInstructionRecipients,
  canonicalizeNotifyPubkeys,
  computeCapabilitySetDigest,
  computeContentRequestDigest,
  computeEpochPrevKeyProof,
  computeInstructionRequestDigest,
  computeInviteBindingMac,
  computeKeyCommitment,
  computePolicyActiveKeyProof,
  deriveContentKeyAndAad,
  e1DeterministicVectorsOnly,
  encodeBase64Url,
  encodeJ,
  headerToJ,
  hexToBytes,
  bytesToHex,
  sha256Hex,
  signE1Event,
  type E1CapabilityRow,
  type E1ContentHeader,
  type E1DeleteManifest,
  type E1EpochManifest,
  type E1InstructionManifest,
  type E1InviteAnchor,
  type E1KeyGrantOuter,
  type E1ParticipationBinding,
  type E1PolicyManifest,
  type E1RecipientProof,
  type E1WriteManifest,
} from '../src/crypto/workspace-e1.ts';

// Deterministic, non-secret public test-vector constants (NEVER use in production)
const ALICE_SK = hexToBytes('1111111111111111111111111111111111111111111111111111111111111111');
const BOB_SK = hexToBytes('2222222222222222222222222222222222222222222222222222222222222222');
const BOT_SK = hexToBytes('3333333333333333333333333333333333333333333333333333333333333333');
const HOST_EVIL_SK = hexToBytes('4444444444444444444444444444444444444444444444444444444444444444');
const MOD_SK = hexToBytes('5555555555555555555555555555555555555555555555555555555555555555');

const ALICE_PK = getPublicKey(ALICE_SK);
const BOB_PK = getPublicKey(BOB_SK);
const BOT_PK = getPublicKey(BOT_SK);
const BOT_NPUB = nip19.npubEncode(BOT_PK);
const HOST_EVIL_PK = getPublicKey(HOST_EVIL_SK);
const MOD_PK = getPublicKey(MOD_SK);

const WORKSPACE_UUID = '11111111-1111-4111-8111-111111111111';
const STANDARD_WORKSPACE_UUID = '88888888-8888-4888-8888-888888888888';
const OTHER_WORKSPACE_UUID = '99999999-9999-4999-8999-999999999999';
const SCOPE_UUID = '22222222-2222-4222-8222-222222222222';
const CHANNEL_UUID = '33333333-3333-4333-8333-333333333333';
const THREAD_UUID = '44444444-4444-4444-8444-444444444444';
const STANDALONE_THREAD_UUID = '44444444-4444-4444-8444-444444444445';
const MSG_UUID = '55555555-5555-4555-8555-555555555555';
const MSG_WRITE_UUID = '55555555-5555-4555-8555-555555555556';
const MSG_OP_UUID = '55555555-5555-4555-8555-555555555557';
const DOC_UUID = '66666666-6666-4666-8666-666666666666';
const DOC_WRITE_UUID = '66666666-6666-4666-8666-666666666667';
const FILE_UUID_A = '77777777-7777-4777-8777-777777777771';
const FILE_VER_A = '77777777-7777-4777-8777-777777777772';
const FILE_UUID_B = '77777777-7777-4777-8777-777777777773';
const FILE_VER_B = '77777777-7777-4777-8777-777777777774';

const EPOCH_1_KEY = hexToBytes('a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1');
const EPOCH_1_KEY_ID = 'e1000000-0000-4000-8000-000000000001';
const EPOCH_2_KEY = hexToBytes('b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2');
const EPOCH_2_KEY_ID = 'e2000000-0000-4000-8000-000000000002';
const EPOCH_3_KEY = hexToBytes('c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3');
const EPOCH_3_KEY_ID = 'e3000000-0000-4000-8000-000000000003';
const EVIL_EPOCH_KEY = hexToBytes('0707070707070707070707070707070707070707070707070707070707070707');
const EVIL_EPOCH_KEY_ID = 'cc000000-0000-4000-8000-000000000001';
const EVIL_EPOCH_3_KEY = hexToBytes('0808080808080808080808080808080808080808080808080808080808080808');
const EVIL_EPOCH_3_KEY_ID = 'cc000000-0000-4000-8000-000000000009';
const STD_CONV_EVIL_KEY = hexToBytes('0909090909090909090909090909090909090909090909090909090909090909');
const STD_CONV_EVIL_KEY_ID = 'cc000000-0000-4000-8000-000000000020';
const STD_CONV_OWNER_KEY = hexToBytes('0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a');
const STD_CONV_OWNER_KEY_ID = 'cc000000-0000-4000-8000-000000000021';

const SALT_1 = encodeBase64Url(hexToBytes('0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20'));
const NONCE_1 = encodeBase64Url(hexToBytes('2122232425262728292a2b2c'));
const SALT_2 = encodeBase64Url(hexToBytes('3132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f50'));
const NONCE_2 = encodeBase64Url(hexToBytes('5152535455565758595a5b5c'));
const SALT_3 = encodeBase64Url(hexToBytes('6162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f80'));
const NONCE_3 = encodeBase64Url(hexToBytes('8182838485868788898a8b8c'));
const SALT_4 = encodeBase64Url(hexToBytes('9192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0'));
const NONCE_4 = encodeBase64Url(hexToBytes('b1b2b3b4b5b6b7b8b9babbbc'));
const SALT_5 = encodeBase64Url(hexToBytes('a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0'));
const NONCE_5 = encodeBase64Url(hexToBytes('c1c2c3c4c5c6c7c8c9cacbcc'));
const SALT_6 = encodeBase64Url(hexToBytes('d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0'));
const NONCE_6 = encodeBase64Url(hexToBytes('e1e2e3e4e5e6e7e8e9eaebec'));

const INVITE_SECRET = hexToBytes('d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4');
const CHALLENGE_1 = encodeBase64Url(hexToBytes('e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5'));
const CHALLENGE_2 = encodeBase64Url(hexToBytes('f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6'));
const NIP44_NONCE = hexToBytes('7172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f90');

const BASE_TIME = 1_796_200_000;

// Deterministic helper for generating malformed/negative Nostr events with valid BIP-340 Schnorr signatures
function signRawEvent(kind: number, tags: string[][], content: string, sk: Uint8Array, createdAt: number) {
  return finalizeEvent({ kind, tags, content, created_at: createdAt }, sk);
}

async function main() {
  // 1. Capabilities digest (rev 3: truthful first local-pilot matrix with explicit blocked combos)
  const capabilityRows: E1CapabilityRow[] = [
    ['ambulando-web', 'document', '1', '2', '16777216', 'enabled'],
    ['ambulando-web', 'file', '1', '0', '0', 'blocked'],
    ['ambulando-web', 'message', '1', '2', '262144', 'enabled'],
    ['ambulando-web', 'scheduled_run', '0', '0', '0', 'blocked'],
    ['ambulando-web', 'task', '1', '2', '262144', 'enabled'],
    ['ambulando-web', 'thread', '1', '0', '0', 'blocked'],
    ['autopilot-local', 'document', '1', '2', '16777216', 'enabled'],
    ['autopilot-local', 'message', '1', '2', '262144', 'enabled'],
    ['autopilot-local', 'scheduled_run', '0', '0', '0', 'blocked'],
    ['autopilot-local', 'task', '1', '2', '262144', 'enabled'],
    ['native-android', 'message', '0', '0', '0', 'blocked'],
    ['native-ios', 'message', '0', '0', '0', 'blocked'],
    ['wmcloud', 'message', '0', '0', '0', 'blocked'],
  ];
  const capabilitySetDigest = await computeCapabilitySetDigest(capabilityRows);

  // 2. Epochs 1 -> 2 -> 3
  const commit1 = await computeKeyCommitment(EPOCH_1_KEY, WORKSPACE_UUID, '1', EPOCH_1_KEY_ID);
  const e1Manifest: E1EpochManifest = {
    workspace_uuid: WORKSPACE_UUID,
    epoch: '1',
    key_id: EPOCH_1_KEY_ID,
    key_commitment: commit1,
    previous_epoch_digest: '',
    issuer_pubkey: ALICE_PK,
    operation_uuid: 'aa000000-0000-4000-8000-000000000001',
    prev_key_proof: '',
  };
  const e1Event = signE1Event('nstack-epoch-v1', buildEpochManifestJ(e1Manifest), ALICE_SK, BASE_TIME);

  const commit2 = await computeKeyCommitment(EPOCH_2_KEY, WORKSPACE_UUID, '2', EPOCH_2_KEY_ID);
  const e2Partial = {
    workspace_uuid: WORKSPACE_UUID,
    epoch: '2',
    key_id: EPOCH_2_KEY_ID,
    key_commitment: commit2,
    previous_epoch_digest: e1Event.id,
    issuer_pubkey: ALICE_PK,
    operation_uuid: 'aa000000-0000-4000-8000-000000000002',
  };
  const e2Proof = await computeEpochPrevKeyProof({
    previousEpochKey: EPOCH_1_KEY,
    previousKeyId: EPOCH_1_KEY_ID,
    manifest: e2Partial,
  });
  const e2Manifest: E1EpochManifest = { ...e2Partial, prev_key_proof: e2Proof };
  const e2Event = signE1Event('nstack-epoch-v1', buildEpochManifestJ(e2Manifest), ALICE_SK, BASE_TIME + 10);

  // Post-join continuity (Neon R-4): Bob rolls Epoch 2 -> Epoch 3
  const commit3 = await computeKeyCommitment(EPOCH_3_KEY, WORKSPACE_UUID, '3', EPOCH_3_KEY_ID);
  const e3Partial = {
    workspace_uuid: WORKSPACE_UUID,
    epoch: '3',
    key_id: EPOCH_3_KEY_ID,
    key_commitment: commit3,
    previous_epoch_digest: e2Event.id,
    issuer_pubkey: BOB_PK,
    operation_uuid: 'aa000000-0000-4000-8000-000000000003',
  };
  const e3Proof = await computeEpochPrevKeyProof({
    previousEpochKey: EPOCH_2_KEY,
    previousKeyId: EPOCH_2_KEY_ID,
    manifest: e3Partial,
  });
  const e3Manifest: E1EpochManifest = { ...e3Partial, prev_key_proof: e3Proof };
  const e3Event = signE1Event('nstack-epoch-v1', buildEpochManifestJ(e3Manifest), BOB_SK, BASE_TIME + 20);

  // 3. Policies (Opus C1 / ENC-13):
  // - Standalone standard genesis is supported ONLY for standard workspaces (distinct STANDARD_WORKSPACE_UUID).
  // - Greenfield encrypted workspaces start directly at PINNED ENCRYPTED GENESIS (generation 1),
  //   followed by benign same-epoch policy update (2) -> compromise_fence (3) -> compromise_roll (4).
  // - Standard -> encrypted/converting conversion is BLOCKED (409 unsupported_crypto_capability, ENC-13);
  //   covered in named_negatives.neg_policy_standard_to_encrypted_conversion.
  // - Encrypted -> standard downgrade is BLOCKED (Opus B2); covered in named_negatives.neg_policy_forged_downgrade.
  const standaloneStdGenesisManifest: E1PolicyManifest = {
    workspace_uuid: STANDARD_WORKSPACE_UUID,
    generation: '1',
    previous_policy_digest: '',
    mode: 'standard',
    active_epoch: '',
    key_id: '',
    epoch_manifest_digest: '',
    capability_set_digest: capabilitySetDigest,
    minimum_content_generation: '1',
    history_grant_mode: 'all_retained',
    compromise_fence: 'none',
    issuer_pubkey: ALICE_PK,
    operation_uuid: 'bb000000-0000-4000-8000-000000000010',
    active_key_proof: '',
  };
  const standaloneStdGenesisEvent = signE1Event(
    'nstack-policy-v1',
    buildPolicyManifestJ(standaloneStdGenesisManifest),
    ALICE_SK,
    BASE_TIME,
  );

  const p1Partial = {
    workspace_uuid: WORKSPACE_UUID,
    generation: '1',
    previous_policy_digest: '',
    mode: 'encrypted_active' as const,
    active_epoch: '1',
    key_id: EPOCH_1_KEY_ID,
    epoch_manifest_digest: e1Event.id,
    capability_set_digest: capabilitySetDigest,
    minimum_content_generation: '1',
    history_grant_mode: 'all_retained' as const,
    compromise_fence: 'none' as const,
    issuer_pubkey: ALICE_PK,
    operation_uuid: 'bb000000-0000-4000-8000-000000000001',
  };
  const p1Manifest: E1PolicyManifest = {
    ...p1Partial,
    active_key_proof: await computePolicyActiveKeyProof({ boundEpochKey: EPOCH_1_KEY, policy: p1Partial }),
  };
  const p1Event = signE1Event('nstack-policy-v1', buildPolicyManifestJ(p1Manifest), ALICE_SK, BASE_TIME);

  const p2Partial = {
    workspace_uuid: WORKSPACE_UUID,
    generation: '2',
    previous_policy_digest: p1Event.id,
    mode: 'encrypted_active' as const,
    active_epoch: '1',
    key_id: EPOCH_1_KEY_ID,
    epoch_manifest_digest: e1Event.id,
    capability_set_digest: capabilitySetDigest,
    minimum_content_generation: '2',
    history_grant_mode: 'all_retained' as const,
    compromise_fence: 'none' as const,
    issuer_pubkey: ALICE_PK,
    operation_uuid: 'bb000000-0000-4000-8000-000000000002',
  };
  const p2Manifest: E1PolicyManifest = {
    ...p2Partial,
    active_key_proof: await computePolicyActiveKeyProof({ boundEpochKey: EPOCH_1_KEY, policy: p2Partial }),
  };
  const p2Event = signE1Event('nstack-policy-v1', buildPolicyManifestJ(p2Manifest), ALICE_SK, BASE_TIME + 5);

  const p3Partial = {
    workspace_uuid: WORKSPACE_UUID,
    generation: '3',
    previous_policy_digest: p2Event.id,
    mode: 'encrypted_paused' as const,
    active_epoch: '1',
    key_id: EPOCH_1_KEY_ID,
    epoch_manifest_digest: e1Event.id,
    capability_set_digest: capabilitySetDigest,
    minimum_content_generation: '3',
    history_grant_mode: 'all_retained' as const,
    compromise_fence: 'fenced' as const,
    issuer_pubkey: ALICE_PK,
    operation_uuid: 'bb000000-0000-4000-8000-000000000003',
  };
  const p3Manifest: E1PolicyManifest = {
    ...p3Partial,
    active_key_proof: await computePolicyActiveKeyProof({ boundEpochKey: EPOCH_1_KEY, policy: p3Partial }),
  };
  const p3Event = signE1Event('nstack-policy-v1', buildPolicyManifestJ(p3Manifest), ALICE_SK, BASE_TIME + 8);

  const p4Partial = {
    workspace_uuid: WORKSPACE_UUID,
    generation: '4',
    previous_policy_digest: p3Event.id,
    mode: 'encrypted_active' as const,
    active_epoch: '2',
    key_id: EPOCH_2_KEY_ID,
    epoch_manifest_digest: e2Event.id,
    capability_set_digest: capabilitySetDigest,
    minimum_content_generation: '4',
    history_grant_mode: 'all_retained' as const,
    compromise_fence: 'rolled' as const,
    issuer_pubkey: ALICE_PK,
    operation_uuid: 'bb000000-0000-4000-8000-000000000004',
  };
  const p4Manifest: E1PolicyManifest = {
    ...p4Partial,
    active_key_proof: await computePolicyActiveKeyProof({ boundEpochKey: EPOCH_2_KEY, policy: p4Partial }),
  };
  const p4Event = signE1Event('nstack-policy-v1', buildPolicyManifestJ(p4Manifest), ALICE_SK, BASE_TIME + 12);

  // 4. Inline message root + M + I + receipts (rev 3: includes canonical visible agent mention for Q10)
  const msgPlaintextText = `Hello café 🚀 @[Bot](mention:agent:${BOT_NPUB})\r\nLine 2 with "quotes" & \\backslash\\`;
  const msgPlaintextBytes = new TextEncoder().encode(msgPlaintextText);
  const msgHeaderInput: E1ContentHeader = {
    workspace_uuid: WORKSPACE_UUID,
    app_namespace: 'flightdeck',
    family: 'message',
    record_uuid: MSG_UUID,
    revision_write_uuid: MSG_WRITE_UUID,
    purpose: 'record',
    epoch: '2',
    key_id: EPOCH_2_KEY_ID,
    policy_generation: '4',
    channel_uuid: CHANNEL_UUID,
    thread_uuid: THREAD_UUID,
    salt: SALT_1,
    nonce: NONCE_1,
    scope_uuid: SCOPE_UUID,
    parent_family: '',
    parent_record_uuid: '',
    thread_mode: 'root',
  };
  const msgDerived = await deriveContentKeyAndAad(EPOCH_2_KEY, msgHeaderInput);
  const msgEnc = await e1DeterministicVectorsOnly.encryptE1Content({
    epochKey: EPOCH_2_KEY,
    header: msgHeaderInput,
    plaintext: msgPlaintextBytes,
  });

  const attachmentRefs = canonicalizeAttachmentRefs([
    [FILE_UUID_B, FILE_VER_B, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
    [FILE_UUID_A, FILE_VER_A, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
  ]);
  const notifyPubkeys = canonicalizeNotifyPubkeys([BOB_PK]);

  const mWrite: E1WriteManifest = {
    header: msgEnc.header,
    content_digest: msgEnc.contentDigest,
    author_pubkey: ALICE_PK,
    previous_revision_id: '',
    base_row_version: '',
    operation: 'create',
    operation_uuid: MSG_OP_UUID,
    attachment_refs: attachmentRefs,
    notify_pubkeys: notifyPubkeys,
  };
  const mEvent = signE1Event('nstack-write-v1', buildWriteManifestJ(mWrite), ALICE_SK, BASE_TIME + 30);
  const contentRequestDigest = await computeContentRequestDigest({ manifest: mWrite, mEventId: mEvent.id });

  const iManifest: E1InstructionManifest = {
    workspace_uuid: WORKSPACE_UUID,
    app_namespace: 'flightdeck',
    family: 'message',
    record_uuid: MSG_UUID,
    revision_write_uuid: MSG_WRITE_UUID,
    channel_uuid: CHANNEL_UUID,
    thread_uuid: THREAD_UUID,
    scope_uuid: SCOPE_UUID,
    parent_family: '',
    parent_record_uuid: '',
    thread_mode: 'root',
    author_pubkey: ALICE_PK,
    recipients: canonicalizeInstructionRecipients([['agent', BOT_PK, 'explicit_mention', '']]),
    instruction_uuid: '55555555-5555-4555-8555-555555555558',
    operation_uuid: '55555555-5555-4555-8555-555555555559',
    policy_generation: '4',
    epoch: '2',
    key_id: EPOCH_2_KEY_ID,
    content_digest: msgEnc.contentDigest,
    m_event_id: mEvent.id,
    created_seconds: String(BASE_TIME + 30),
    expires_seconds: String(BASE_TIME + 30 + 3600),
    parent_instruction_uuid: '',
    trigger_revision: '',
  };
  const iEvent = signE1Event('nstack-instruction-v2', buildInstructionManifestJ(iManifest), ALICE_SK, BASE_TIME + 30);
  const instructionRequestDigest = await computeInstructionRequestDigest(mEvent.id, iEvent.id);

  // 5. Inline unthreaded empty plaintext message
  const emptyEnc = await e1DeterministicVectorsOnly.encryptE1Content({
    epochKey: EPOCH_2_KEY,
    header: {
      workspace_uuid: WORKSPACE_UUID,
      app_namespace: 'flightdeck',
      family: 'message',
      record_uuid: '55555555-5555-4555-8555-555555555560',
      revision_write_uuid: '55555555-5555-4555-8555-555555555561',
      purpose: 'record',
      epoch: '2',
      key_id: EPOCH_2_KEY_ID,
      policy_generation: '4',
      channel_uuid: CHANNEL_UUID,
      thread_uuid: '',
      salt: SALT_2,
      nonce: NONCE_2,
      scope_uuid: SCOPE_UUID,
      parent_family: '',
      parent_record_uuid: '',
      thread_mode: 'none',
    },
    plaintext: new Uint8Array(0),
  });

  // 6. Standalone thread family M (Opus N2)
  const threadEnc = await e1DeterministicVectorsOnly.encryptE1Content({
    epochKey: EPOCH_2_KEY,
    header: {
      workspace_uuid: WORKSPACE_UUID,
      app_namespace: 'flightdeck',
      family: 'thread',
      record_uuid: STANDALONE_THREAD_UUID,
      revision_write_uuid: '44444444-4444-4444-8444-444444444446',
      purpose: 'record',
      epoch: '2',
      key_id: EPOCH_2_KEY_ID,
      policy_generation: '4',
      channel_uuid: CHANNEL_UUID,
      thread_uuid: STANDALONE_THREAD_UUID,
      salt: SALT_3,
      nonce: NONCE_3,
      scope_uuid: SCOPE_UUID,
      parent_family: 'message',
      parent_record_uuid: MSG_UUID,
      thread_mode: 'root',
    },
    plaintext: new TextEncoder().encode(JSON.stringify({ title: 'Secret Standalone Thread Title' })),
  });
  const threadWrite: E1WriteManifest = {
    header: threadEnc.header,
    content_digest: threadEnc.contentDigest,
    author_pubkey: BOB_PK,
    previous_revision_id: '',
    base_row_version: '',
    operation: 'create',
    operation_uuid: '44444444-4444-4444-8444-444444444447',
    attachment_refs: [],
    notify_pubkeys: [],
  };
  const threadMEvent = signE1Event('nstack-write-v1', buildWriteManifestJ(threadWrite), BOB_SK, BASE_TIME + 35);

  // 7. Binary doc-body container (NSTKE1B!)
  const docPlaintext = new TextEncoder().encode('# Private Doc\n\nBody bytes with UTF-8: π ≈ 3.14159\n');
  const docEnc = await e1DeterministicVectorsOnly.encryptE1Content({
    epochKey: EPOCH_2_KEY,
    header: {
      workspace_uuid: WORKSPACE_UUID,
      app_namespace: 'flightdeck',
      family: 'document',
      record_uuid: DOC_UUID,
      revision_write_uuid: DOC_WRITE_UUID,
      purpose: 'doc-body',
      epoch: '2',
      key_id: EPOCH_2_KEY_ID,
      policy_generation: '4',
      channel_uuid: CHANNEL_UUID,
      thread_uuid: '',
      salt: SALT_4,
      nonce: NONCE_4,
      scope_uuid: SCOPE_UUID,
      parent_family: '',
      parent_record_uuid: '',
      thread_mode: 'none',
    },
    plaintext: docPlaintext,
  });

  // 8. Moderator Delete Manifest D (Opus F7)
  const deleteManifest: E1DeleteManifest = {
    workspace_uuid: WORKSPACE_UUID,
    app_namespace: 'flightdeck',
    family: 'message',
    record_uuid: MSG_UUID,
    target_revision_id: MSG_WRITE_UUID,
    target_content_digest: msgEnc.contentDigest,
    scope_uuid: SCOPE_UUID,
    parent_family: '',
    parent_record_uuid: '',
    channel_uuid: CHANNEL_UUID,
    thread_uuid: THREAD_UUID,
    thread_mode: 'root',
    actor_pubkey: MOD_PK,
    policy_generation: '4',
    active_epoch: '2',
    operation_uuid: 'dd000000-0000-4000-8000-000000000001',
  };
  const deleteEvent = signE1Event('nstack-delete-v1', buildDeleteManifestJ(deleteManifest), MOD_SK, BASE_TIME + 40);

  // 9. Signed Participation Binding PA (Neon R-1)
  const paManifest: E1ParticipationBinding = {
    workspace_uuid: WORKSPACE_UUID,
    participation_uuid: 'cc000000-0000-4000-8000-000000000001',
    binding_kind: 'direct_message',
    target_resource_uuid: CHANNEL_UUID,
    participant_pubkeys: canonicalizeNotifyPubkeys([ALICE_PK, BOT_PK]),
    issuer_pubkey: ALICE_PK,
    policy_generation: '4',
    config_generation: '1',
    created_seconds: String(BASE_TIME + 45),
    expires_seconds: '',
    operation_uuid: 'cc000000-0000-4000-8000-000000000002',
  };
  const paEvent = signE1Event('nstack-participation-v1', buildParticipationJ(paManifest), ALICE_SK, BASE_TIME + 45);

  // 10. Same-author resend control (Opus Q2 / Minor: M.H[11] <= I[17] <= current_policy_generation)
  const sameAuthorResendI: E1InstructionManifest = {
    ...iManifest,
    instruction_uuid: '55555555-5555-4555-8555-555555555570',
    operation_uuid: '55555555-5555-4555-8555-555555555571',
    policy_generation: '5',
    created_seconds: String(BASE_TIME + 4000),
    expires_seconds: String(BASE_TIME + 4000 + 3600),
    parent_instruction_uuid: iManifest.instruction_uuid,
    trigger_revision: '',
  };
  const sameAuthorResendIEvent = signE1Event(
    'nstack-instruction-v2',
    buildInstructionManifestJ(sameAuthorResendI),
    ALICE_SK,
    BASE_TIME + 4000,
  );

  // 10b. Preserved future ENC-09 scheduled-run wire structure (EXPLICITLY BLOCKED in first local pilot!)
  const schedRunI: E1InstructionManifest = {
    ...iManifest,
    author_pubkey: BOT_PK,
    recipients: canonicalizeInstructionRecipients([['agent', BOT_PK, 'direct_message', paEvent.id]]),
    instruction_uuid: '55555555-5555-4555-8555-555555555580',
    operation_uuid: '55555555-5555-4555-8555-555555555581',
    parent_instruction_uuid: iManifest.instruction_uuid,
    trigger_revision: MSG_WRITE_UUID,
  };
  const schedRunIEvent = signE1Event('nstack-instruction-v2', buildInstructionManifestJ(schedRunI), BOT_SK, BASE_TIME + 30);

  // 11. Invite Anchors + Recipient Proofs (Opus N1, Opus B3, Neon R-3)
  const iaKnown: E1InviteAnchor = {
    workspace_uuid: WORKSPACE_UUID,
    invitation_uuid: 'ee000000-0000-4000-8000-000000000001',
    inviter_pubkey: ALICE_PK,
    recipient_pubkey: BOB_PK,
    anchor_mode: 'known_recipient',
    binding_mode: 'oob_secret_hmac',
    policy_digest: p4Event.id,
    epoch_manifest_digest: e2Event.id,
    key_commitment: commit2,
    expires_seconds: String(BASE_TIME + 3600),
    recipient_challenge: CHALLENGE_1,
  };
  const iaKnownEvent = signE1Event('nstack-invite-anchor-v1', buildInviteAnchorJ(iaKnown), ALICE_SK, BASE_TIME + 50);

  const rpKnownPartial = {
    workspace_uuid: WORKSPACE_UUID,
    invitation_uuid: iaKnown.invitation_uuid,
    inviter_pubkey: ALICE_PK,
    recipient_pubkey: BOB_PK,
    anchor_event_id: iaKnownEvent.id,
    policy_digest: p4Event.id,
    recipient_challenge: CHALLENGE_1,
    expires_seconds: String(BASE_TIME + 1800),
  };
  const rpKnownMac = await computeInviteBindingMac({ inviteSecret: INVITE_SECRET, proof: rpKnownPartial });
  const rpKnown: E1RecipientProof = { ...rpKnownPartial, oob_binding_mac: rpKnownMac };
  const rpKnownEvent = signE1Event('nstack-recipient-proof-v1', buildRecipientProofJ(rpKnown), BOB_SK, BASE_TIME + 55);

  const iaOpen: E1InviteAnchor = {
    workspace_uuid: WORKSPACE_UUID,
    invitation_uuid: 'ee000000-0000-4000-8000-000000000002',
    inviter_pubkey: ALICE_PK,
    recipient_pubkey: '',
    anchor_mode: 'open_onboarding',
    binding_mode: 'interactive_fingerprint',
    policy_digest: p4Event.id,
    epoch_manifest_digest: e2Event.id,
    key_commitment: commit2,
    expires_seconds: String(BASE_TIME + 3600),
    recipient_challenge: CHALLENGE_2,
  };
  const iaOpenEvent = signE1Event('nstack-invite-anchor-v1', buildInviteAnchorJ(iaOpen), ALICE_SK, BASE_TIME + 60);
  const rpOpen: E1RecipientProof = {
    workspace_uuid: WORKSPACE_UUID,
    invitation_uuid: iaOpen.invitation_uuid,
    inviter_pubkey: ALICE_PK,
    recipient_pubkey: BOT_PK,
    anchor_event_id: iaOpenEvent.id,
    policy_digest: p4Event.id,
    recipient_challenge: CHALLENGE_2,
    expires_seconds: String(BASE_TIME + 1800),
    oob_binding_mac: '',
  };
  const rpOpenEvent = signE1Event('nstack-recipient-proof-v1', buildRecipientProofJ(rpOpen), BOT_SK, BASE_TIME + 65);

  // 12. Multi-epoch Key Grant G (Epochs 1 & 2 history bag)
  const grantHistory = await e1DeterministicVectorsOnly.createKeyGrantEvent({
    issuerSecretKey: ALICE_SK,
    workspace_uuid: WORKSPACE_UUID,
    recipient_pubkey: BOB_PK,
    grant_uuid: 'ff000000-0000-4000-8000-000000000001',
    invitation_uuid: iaKnown.invitation_uuid,
    recipient_proof_event_id: rpKnownEvent.id,
    grant_reason: 'invite',
    policy_generation: '4',
    created_seconds: BASE_TIME + 70,
    keys: [
      { epoch: '1', key_id: EPOCH_1_KEY_ID, epoch_manifest_digest: e1Event.id, keyBytes: EPOCH_1_KEY },
      { epoch: '2', key_id: EPOCH_2_KEY_ID, epoch_manifest_digest: e2Event.id, keyBytes: EPOCH_2_KEY },
    ],
    recipientAuthorization: {
      kind: 'invite',
      anchorEvent: iaKnownEvent,
      recipientProofEvent: rpKnownEvent,
      inviteSecret: INVITE_SECRET,
      nowSeconds: BASE_TIME + 70,
    },
    nip44Nonce: NIP44_NONCE,
  });

  // 13. Shared Media E1-chunk 2-chunk stream (65,536 + 100 bytes)
  const chunkPlaintext = new Uint8Array(65_536 + 100);
  for (let i = 0; i < chunkPlaintext.length; i++) {
    chunkPlaintext[i] = (i * 31 + 17) & 0xff;
  }
  const chunkEnc = await e1DeterministicVectorsOnly.encryptE1ChunkedStream({
    epochKey: EPOCH_2_KEY,
    workspace_uuid: WORKSPACE_UUID,
    file_uuid: FILE_UUID_A,
    immutable_version_uuid: FILE_VER_A,
    epoch: '2',
    key_id: EPOCH_2_KEY_ID,
    policy_generation: '4',
    plaintext: chunkPlaintext,
    chunkSizeBytes: 65_536,
    fileSalt: SALT_1,
  });

  // ==========================================================================
  // Named Negative Fixtures (Opus B1-B8, M5) — every row in §10 matrix!
  // ==========================================================================

  // neg_wrong_kind (Opus F4): M signed with kind 33358 instead of 9338
  const negWrongKind = signRawEvent(33358, [['protocol', 'nstack-write-v1']], mEvent.content, ALICE_SK, BASE_TIME + 30);

  // neg_extra_tag (Opus F4): M signed with extra tag
  const negExtraTag = signRawEvent(9338, [['protocol', 'nstack-write-v1'], ['extra', '1']], mEvent.content, ALICE_SK, BASE_TIME + 30);

  // neg_label_mismatch (Opus F4): protocol tag says nstack-write-v1, content label says nstack-delete
  const negLabelMismatch = signRawEvent(9338, [['protocol', 'nstack-write-v1']], deleteEvent.content, MOD_SK, BASE_TIME + 40);

  // neg_write_delete_op (Opus F7): M with operation="delete"
  const mDeleteOpArr = JSON.parse(mEvent.content);
  mDeleteOpArr[7] = 'delete';
  const negWriteDeleteOp = signRawEvent(9338, [['protocol', 'nstack-write-v1']], encodeJ(mDeleteOpArr), ALICE_SK, BASE_TIME + 30);

  // neg_thread_mode_mismatch (Opus F5): thread_mode="none" with non-empty thread_uuid
  const mThreadModeArr = JSON.parse(mEvent.content);
  mThreadModeArr[2][19] = 'none';
  const negThreadModeMismatch = signRawEvent(9338, [['protocol', 'nstack-write-v1']], encodeJ(mThreadModeArr), ALICE_SK, BASE_TIME + 30);

  // neg_unsorted_attachment_refs (Neon R-5): attachment_refs in reverse order
  const mUnsortedArr = JSON.parse(mEvent.content);
  mUnsortedArr[9] = [...mUnsortedArr[9]].reverse();
  const negUnsortedAttachmentRefs = signRawEvent(9338, [['protocol', 'nstack-write-v1']], encodeJ(mUnsortedArr), ALICE_SK, BASE_TIME + 30);

  // neg_person_in_instruction (Neon R-1): recipient_type="person" inside executable kind 9339 I
  const iPersonArr = JSON.parse(iEvent.content);
  iPersonArr[14] = [['person', BOB_PK, 'explicit_mention', '']];
  const negPersonInInstruction = signRawEvent(9339, [['protocol', 'nstack-instruction-v2']], encodeJ(iPersonArr), ALICE_SK, BASE_TIME + 30);

  // neg_instruction_policy_gen_mismatch (Opus B7 / P6): I[17]="999" != M.H[11]="4"
  const iPolGenArr = JSON.parse(iEvent.content);
  iPolGenArr[17] = '999';
  const negInstructionPolicyGenMismatch = signRawEvent(9339, [['protocol', 'nstack-instruction-v2']], encodeJ(iPolGenArr), ALICE_SK, BASE_TIME + 30);

  // neg_scheduled_unbound_mismatch (Opus B7.7 / P5): non-author signs I with empty trigger_revision & parent_instruction_uuid
  const iUnboundArr = JSON.parse(iEvent.content);
  iUnboundArr[13] = HOST_EVIL_PK;
  iUnboundArr[24] = '';
  iUnboundArr[25] = '';
  const negScheduledUnboundMismatch = signRawEvent(9339, [['protocol', 'nstack-instruction-v2']], encodeJ(iUnboundArr), HOST_EVIL_SK, BASE_TIME + 30);

  // neg_epoch_bad_prev_proof (Opus F1 / P1): forged E(2) with garbage prev_key_proof
  const eBadProofArr = JSON.parse(e2Event.content);
  eBadProofArr[7] = HOST_EVIL_PK;
  eBadProofArr[9] = encodeBase64Url(new Uint8Array(32));
  const negEpochBadPrevProof = signRawEvent(9340, [['protocol', 'nstack-epoch-v1']], encodeJ(eBadProofArr), HOST_EVIL_SK, BASE_TIME + 11);

  // neg_policy_bad_active_proof (Opus F1): P(2) with wrong active_key_proof
  const pBadProofArr = JSON.parse(p2Event.content);
  pBadProofArr[15] = encodeBase64Url(new Uint8Array(32));
  const negPolicyBadActiveProof = signRawEvent(9340, [['protocol', 'nstack-policy-v1']], encodeJ(pBadProofArr), ALICE_SK, BASE_TIME + 6);

  // neg_policy_epoch_rollback (Opus B1 / P2): P(gen 5) after compromise roll p4 (epoch 2) re-binding epoch 1 with valid K1 proof
  const pRollbackPartial = {
    workspace_uuid: WORKSPACE_UUID,
    generation: '5',
    previous_policy_digest: p4Event.id,
    mode: 'encrypted_active' as const,
    active_epoch: '1',
    key_id: EPOCH_1_KEY_ID,
    epoch_manifest_digest: e1Event.id,
    capability_set_digest: capabilitySetDigest,
    minimum_content_generation: '4',
    history_grant_mode: 'all_retained' as const,
    compromise_fence: 'none' as const,
    issuer_pubkey: HOST_EVIL_PK,
    operation_uuid: 'bb000000-0000-4000-8000-0000000000aa',
  };
  const pRollbackProof = await computePolicyActiveKeyProof({ boundEpochKey: EPOCH_1_KEY, policy: pRollbackPartial });
  const negPolicyEpochRollback = signRawEvent(
    9340,
    [['protocol', 'nstack-policy-v1']],
    encodeJ([
      'nstack-policy', '1', WORKSPACE_UUID, '5', p4Event.id, 'encrypted_active',
      '1', EPOCH_1_KEY_ID, e1Event.id, capabilitySetDigest, '4',
      'all_retained', 'none', HOST_EVIL_PK, 'bb000000-0000-4000-8000-0000000000aa', pRollbackProof,
    ]),
    HOST_EVIL_SK,
    BASE_TIME + 200,
  );

  // neg_policy_forged_downgrade (Opus B2 / P3 / Neon R-2): both empty-proof AND outgoing-key-signed encrypted->standard MUST be rejected!
  const pDowngradeEmptyArr = [
    'nstack-policy', '1', WORKSPACE_UUID, '5', p4Event.id, 'standard',
    '', '', '', capabilitySetDigest, '4',
    'all_retained', 'none', HOST_EVIL_PK, 'bb000000-0000-4000-8000-000000000099', '',
  ];
  const negPolicyDowngradeEmpty = signRawEvent(9340, [['protocol', 'nstack-policy-v1']], encodeJ(pDowngradeEmptyArr), HOST_EVIL_SK, BASE_TIME + 201);

  const pDowngradeOutgoingPartial = {
    workspace_uuid: WORKSPACE_UUID,
    generation: '5',
    previous_policy_digest: p4Event.id,
    mode: 'standard' as const,
    active_epoch: '2',
    key_id: EPOCH_2_KEY_ID,
    epoch_manifest_digest: e2Event.id,
    capability_set_digest: capabilitySetDigest,
    minimum_content_generation: '4',
    history_grant_mode: 'all_retained' as const,
    compromise_fence: 'none' as const,
    issuer_pubkey: HOST_EVIL_PK,
    operation_uuid: 'bb000000-0000-4000-8000-0000000000ab',
  };
  const pDowngradeOutgoingProof = await computePolicyActiveKeyProof({ boundEpochKey: EPOCH_2_KEY, policy: pDowngradeOutgoingPartial });
  const negPolicyDowngradeOutgoingKey = signRawEvent(
    9340,
    [['protocol', 'nstack-policy-v1']],
    encodeJ([
      'nstack-policy', '1', WORKSPACE_UUID, '5', p4Event.id, 'standard',
      '2', EPOCH_2_KEY_ID, e2Event.id, capabilitySetDigest, '4',
      'all_retained', 'none', HOST_EVIL_PK, 'bb000000-0000-4000-8000-0000000000ab', pDowngradeOutgoingProof,
    ]),
    HOST_EVIL_SK,
    BASE_TIME + 202,
  );

  // neg_host_substituted_recipient (Opus N1): evil host signs valid RP over challenge without INVITE_SECRET
  const rpEvilPartial = { ...rpKnownPartial, recipient_pubkey: HOST_EVIL_PK };
  const rpEvilBadMac = await computeInviteBindingMac({
    inviteSecret: hexToBytes('0000000000000000000000000000000000000000000000000000000000000001'),
    proof: rpEvilPartial,
  });
  const negHostSubstitutedProof = signE1Event(
    'nstack-recipient-proof-v1',
    buildRecipientProofJ({ ...rpEvilPartial, oob_binding_mac: rpEvilBadMac }),
    HOST_EVIL_SK,
    BASE_TIME + 56,
  );

  // neg_host_impersonates_inviter (Opus B3 / P4): host creates self-consistent fake E(1) + G for Bob,
  // failing recipient-side inviter/anchor/commitment pin against Alice's OOB token!
  const evilCommit = await computeKeyCommitment(EVIL_EPOCH_KEY, WORKSPACE_UUID, '1', EVIL_EPOCH_KEY_ID);
  const evilFakeE1 = signE1Event(
    'nstack-epoch-v1',
    buildEpochManifestJ({
      workspace_uuid: WORKSPACE_UUID,
      epoch: '1',
      key_id: EVIL_EPOCH_KEY_ID,
      key_commitment: evilCommit,
      previous_epoch_digest: '',
      issuer_pubkey: HOST_EVIL_PK,
      operation_uuid: 'cc000000-0000-4000-8000-000000000002',
      prev_key_proof: '',
    }),
    HOST_EVIL_SK,
    BASE_TIME + 400,
  );
  // Malicious host forges a syntactically valid G bypassing client B4 gates, targeting Bob's real IA/RP
  const evilGrantCreated = BASE_TIME + 401;
  const evilInnerJ = [
    'nstack-key-bag',
    '1',
    WORKSPACE_UUID,
    BOB_PK,
    HOST_EVIL_PK,
    'cc000000-0000-4000-8000-000000000003',
    iaKnown.invitation_uuid,
    rpKnownEvent.id,
    'invite',
    '4',
    String(evilGrantCreated),
    [['1', EVIL_EPOCH_KEY_ID, evilCommit, evilFakeE1.id, encodeBase64Url(EVIL_EPOCH_KEY)]],
  ];
  const evilConvKey = nip44.v2.utils.getConversationKey(HOST_EVIL_SK, BOB_PK);
  const evilNip44Ct = nip44.v2.encrypt(encodeJ(evilInnerJ), evilConvKey, NIP44_NONCE);
  const evilFakeGrantOuter: E1KeyGrantOuter = {
    workspace_uuid: WORKSPACE_UUID,
    recipient_pubkey: BOB_PK,
    issuer_pubkey: HOST_EVIL_PK,
    grant_uuid: 'cc000000-0000-4000-8000-000000000003',
    invitation_uuid: iaKnown.invitation_uuid,
    recipient_proof_event_id: rpKnownEvent.id,
    grant_reason: 'invite',
    policy_generation: '4',
    created_seconds: String(evilGrantCreated),
    epoch_entries: [['1', EVIL_EPOCH_KEY_ID, evilCommit, evilFakeE1.id]],
    nip44_ciphertext: evilNip44Ct,
  };
  const evilFakeG = {
    event: signE1Event('nstack-key-grant-v1', buildKeyGrantJ(evilFakeGrantOuter), HOST_EVIL_SK, evilGrantCreated),
  };

  // neg_grant_key_equivocation (Opus F2): inner key-bag contains wrong key whose commit(K) != E commitment
  const equivInnerArr = JSON.parse(grantHistory.innerPlaintext);
  equivInnerArr[11][0][4] = encodeBase64Url(EPOCH_3_KEY);

  // neg_tampered_ciphertext_bit & neg_trailing_bytes
  const binTampered = new Uint8Array(docEnc.containerBytes);
  binTampered[binTampered.byteLength - 1] ^= 0x01;
  const binTrailing = new Uint8Array(docEnc.containerBytes.byteLength + 1);
  binTrailing.set(docEnc.containerBytes, 0);
  binTrailing[binTrailing.byteLength - 1] = 0x00;

  // ==========================================================================
  // Rev 3 Named Negative Fixtures (Opus independent review Q1, Q8, Q2-blocked, Q10)
  // ==========================================================================

  // 26. neg_policy_unchained_epoch_advance (Opus R3 / Q1):
  // P(gen 5) advances active_epoch from 2 to attacker-keyed E'(3) whose prev_key_proof is NOT under K2,
  // even though P(5).active_key_proof IS valid under K'_3.
  const evilCommit3 = await computeKeyCommitment(EVIL_EPOCH_3_KEY, WORKSPACE_UUID, '3', EVIL_EPOCH_3_KEY_ID);
  const evilE3Partial = {
    workspace_uuid: WORKSPACE_UUID,
    epoch: '3',
    key_id: EVIL_EPOCH_3_KEY_ID,
    key_commitment: evilCommit3,
    previous_epoch_digest: e2Event.id,
    issuer_pubkey: HOST_EVIL_PK,
    operation_uuid: 'cc000000-0000-4000-8000-000000000010',
  };
  const evilE3WrongPrevProof = await computeEpochPrevKeyProof({
    previousEpochKey: EVIL_EPOCH_KEY, // NOT K2!
    previousKeyId: EPOCH_2_KEY_ID,
    manifest: evilE3Partial,
  });
  const evilEpoch3Event = signE1Event(
    'nstack-epoch-v1',
    buildEpochManifestJ({ ...evilE3Partial, prev_key_proof: evilE3WrongPrevProof }),
    HOST_EVIL_SK,
    BASE_TIME + 500,
  );
  const p5UnchainedPartial = {
    workspace_uuid: WORKSPACE_UUID,
    generation: '5',
    previous_policy_digest: p4Event.id,
    mode: 'encrypted_active' as const,
    active_epoch: '3',
    key_id: EVIL_EPOCH_3_KEY_ID,
    epoch_manifest_digest: evilEpoch3Event.id,
    capability_set_digest: capabilitySetDigest,
    minimum_content_generation: '4',
    history_grant_mode: 'all_retained' as const,
    compromise_fence: 'none' as const,
    issuer_pubkey: HOST_EVIL_PK,
    operation_uuid: 'bb000000-0000-4000-8000-000000000051',
  };
  const p5UnchainedProof = await computePolicyActiveKeyProof({
    boundEpochKey: EVIL_EPOCH_3_KEY,
    policy: p5UnchainedPartial,
  });
  const negPolicyUnchainedEpochAdvance = signE1Event(
    'nstack-policy-v1',
    buildPolicyManifestJ({ ...p5UnchainedPartial, active_key_proof: p5UnchainedProof }),
    HOST_EVIL_SK,
    BASE_TIME + 501,
  );

  // 27. neg_policy_competing_genesis_fork (Opus R3 / Q8, M2):
  // Competing encrypted genesis P'(1) bound to attacker E'(1) for the same workspace when client pinned E(1).id.
  const p1CompetingPartial = {
    workspace_uuid: WORKSPACE_UUID,
    generation: '1',
    previous_policy_digest: '',
    mode: 'encrypted_active' as const,
    active_epoch: '1',
    key_id: EVIL_EPOCH_KEY_ID,
    epoch_manifest_digest: evilFakeE1.id,
    capability_set_digest: capabilitySetDigest,
    minimum_content_generation: '1',
    history_grant_mode: 'all_retained' as const,
    compromise_fence: 'none' as const,
    issuer_pubkey: HOST_EVIL_PK,
    operation_uuid: 'bb000000-0000-4000-8000-000000000052',
  };
  const p1CompetingProof = await computePolicyActiveKeyProof({
    boundEpochKey: EVIL_EPOCH_KEY,
    policy: p1CompetingPartial,
  });
  const negPolicyCompetingGenesisFork = signE1Event(
    'nstack-policy-v1',
    buildPolicyManifestJ({ ...p1CompetingPartial, active_key_proof: p1CompetingProof }),
    HOST_EVIL_SK,
    BASE_TIME + 502,
  );

  // 28. neg_scheduled_run_blocked_q2 (Opus R1 / Q2 blocked):
  // Scheduler bot signs run I over an UNRELATED human draft M citing Alice's definition; blocked with unsupported_crypto_capability.
  const unrelatedDraftEnc = await e1DeterministicVectorsOnly.encryptE1Content({
    epochKey: EPOCH_2_KEY,
    header: {
      workspace_uuid: WORKSPACE_UUID,
      app_namespace: 'flightdeck',
      family: 'message',
      record_uuid: '55555555-5555-4555-8555-555555555590',
      revision_write_uuid: '55555555-5555-4555-8555-555555555591',
      purpose: 'record',
      epoch: '2',
      key_id: EPOCH_2_KEY_ID,
      policy_generation: '4',
      channel_uuid: CHANNEL_UUID,
      thread_uuid: '',
      salt: SALT_5,
      nonce: NONCE_5,
      scope_uuid: SCOPE_UUID,
      parent_family: '',
      parent_record_uuid: '',
      thread_mode: 'none',
    },
    plaintext: new TextEncoder().encode('DRAFT: wire the payroll funds to the new account'),
  });
  const unrelatedDraftWrite: E1WriteManifest = {
    header: unrelatedDraftEnc.header,
    content_digest: unrelatedDraftEnc.contentDigest,
    author_pubkey: ALICE_PK,
    previous_revision_id: '',
    base_row_version: '',
    operation: 'create',
    operation_uuid: '55555555-5555-4555-8555-555555555592',
    attachment_refs: [],
    notify_pubkeys: [],
  };
  const unrelatedDraftMEvent = signE1Event('nstack-write-v1', buildWriteManifestJ(unrelatedDraftWrite), ALICE_SK, BASE_TIME + 510);
  const q2RunIManifest: E1InstructionManifest = {
    workspace_uuid: WORKSPACE_UUID,
    app_namespace: 'flightdeck',
    family: 'message',
    record_uuid: unrelatedDraftEnc.header.record_uuid,
    revision_write_uuid: unrelatedDraftEnc.header.revision_write_uuid,
    channel_uuid: CHANNEL_UUID,
    thread_uuid: '',
    scope_uuid: SCOPE_UUID,
    parent_family: '',
    parent_record_uuid: '',
    thread_mode: 'none',
    author_pubkey: BOT_PK,
    recipients: canonicalizeInstructionRecipients([['agent', MOD_PK, 'explicit_mention', '']]),
    instruction_uuid: '55555555-5555-4555-8555-555555555593',
    operation_uuid: '55555555-5555-4555-8555-555555555594',
    policy_generation: '4',
    epoch: '2',
    key_id: EPOCH_2_KEY_ID,
    content_digest: unrelatedDraftEnc.contentDigest,
    m_event_id: unrelatedDraftMEvent.id,
    created_seconds: String(BASE_TIME + 520),
    expires_seconds: String(BASE_TIME + 520 + 3600),
    parent_instruction_uuid: iManifest.instruction_uuid,
    trigger_revision: MSG_WRITE_UUID,
  };
  const negScheduledRunBlockedQ2 = signE1Event('nstack-instruction-v2', buildInstructionManifestJ(q2RunIManifest), BOT_SK, BASE_TIME + 520);

  // 29. neg_scheduled_trigger_revision_same_author_blocked (Opus Q2 blocked):
  // Same-author I carrying non-empty trigger_revision MUST also reject with unsupported_crypto_capability.
  const sameAuthorTriggerManifest: E1InstructionManifest = {
    ...iManifest,
    instruction_uuid: '55555555-5555-4555-8555-555555555595',
    operation_uuid: '55555555-5555-4555-8555-555555555596',
    created_seconds: String(BASE_TIME + 530),
    expires_seconds: String(BASE_TIME + 530 + 3600),
    parent_instruction_uuid: iManifest.instruction_uuid,
    trigger_revision: MSG_WRITE_UUID,
  };
  const negScheduledTriggerSameAuthor = signE1Event(
    'nstack-instruction-v2',
    buildInstructionManifestJ(sameAuthorTriggerManifest),
    ALICE_SK,
    BASE_TIME + 530,
  );

  // 30. neg_cross_author_resend_rejected (Opus Q2 blocked):
  // Non-empty I[24] resend with I.author != M.author and empty trigger_revision MUST reject with unsupported_crypto_capability.
  const crossAuthorResendManifest: E1InstructionManifest = {
    ...iManifest,
    author_pubkey: BOT_PK,
    instruction_uuid: '55555555-5555-4555-8555-555555555597',
    operation_uuid: '55555555-5555-4555-8555-555555555598',
    created_seconds: String(BASE_TIME + 540),
    expires_seconds: String(BASE_TIME + 540 + 3600),
    parent_instruction_uuid: iManifest.instruction_uuid,
    trigger_revision: '',
  };
  const negCrossAuthorResend = signE1Event(
    'nstack-instruction-v2',
    buildInstructionManifestJ(crossAuthorResendManifest),
    BOT_SK,
    BASE_TIME + 540,
  );

  // 31. neg_explicit_mention_missing_in_body (Opus R4 / Q10):
  // Same-author explicit_mention I targeting BOT_PK over a valid signed M whose decrypted plaintext has NO visible agent mention.
  const noMentionText = 'No agent mention anywhere in this message body.';
  const noMentionEnc = await e1DeterministicVectorsOnly.encryptE1Content({
    epochKey: EPOCH_2_KEY,
    header: {
      workspace_uuid: WORKSPACE_UUID,
      app_namespace: 'flightdeck',
      family: 'message',
      record_uuid: '55555555-5555-4555-8555-5555555555a0',
      revision_write_uuid: '55555555-5555-4555-8555-5555555555a1',
      purpose: 'record',
      epoch: '2',
      key_id: EPOCH_2_KEY_ID,
      policy_generation: '4',
      channel_uuid: CHANNEL_UUID,
      thread_uuid: '',
      salt: SALT_6,
      nonce: NONCE_6,
      scope_uuid: SCOPE_UUID,
      parent_family: '',
      parent_record_uuid: '',
      thread_mode: 'none',
    },
    plaintext: new TextEncoder().encode(noMentionText),
  });
  const noMentionWrite: E1WriteManifest = {
    header: noMentionEnc.header,
    content_digest: noMentionEnc.contentDigest,
    author_pubkey: ALICE_PK,
    previous_revision_id: '',
    base_row_version: '',
    operation: 'create',
    operation_uuid: '55555555-5555-4555-8555-5555555555a2',
    attachment_refs: [],
    notify_pubkeys: [],
  };
  const noMentionMEvent = signE1Event('nstack-write-v1', buildWriteManifestJ(noMentionWrite), ALICE_SK, BASE_TIME + 550);
  const noMentionIManifest: E1InstructionManifest = {
    workspace_uuid: WORKSPACE_UUID,
    app_namespace: 'flightdeck',
    family: 'message',
    record_uuid: noMentionEnc.header.record_uuid,
    revision_write_uuid: noMentionEnc.header.revision_write_uuid,
    channel_uuid: CHANNEL_UUID,
    thread_uuid: '',
    scope_uuid: SCOPE_UUID,
    parent_family: '',
    parent_record_uuid: '',
    thread_mode: 'none',
    author_pubkey: ALICE_PK,
    recipients: canonicalizeInstructionRecipients([['agent', BOT_PK, 'explicit_mention', '']]),
    instruction_uuid: '55555555-5555-4555-8555-5555555555a3',
    operation_uuid: '55555555-5555-4555-8555-5555555555a4',
    policy_generation: '4',
    epoch: '2',
    key_id: EPOCH_2_KEY_ID,
    content_digest: noMentionEnc.contentDigest,
    m_event_id: noMentionMEvent.id,
    created_seconds: String(BASE_TIME + 550),
    expires_seconds: String(BASE_TIME + 550 + 3600),
    parent_instruction_uuid: '',
    trigger_revision: '',
  };
  const negExplicitMentionMissingIEvent = signE1Event(
    'nstack-instruction-v2',
    buildInstructionManifestJ(noMentionIManifest),
    ALICE_SK,
    BASE_TIME + 550,
  );

  // 32. neg_policy_standard_to_encrypted_conversion (Opus C1 / ENC-13):
  // Simple refusal: ANY policy transition advancing from a previous `standard` policy to
  // `encrypted_active`, `encrypted_paused`, or `converting` MUST return 409 unsupported_crypto_capability
  // (both for an attacker-injected manager AND for the genuine workspace owner).
  const stdConvEvilCommit = await computeKeyCommitment(STD_CONV_EVIL_KEY, STANDARD_WORKSPACE_UUID, '1', STD_CONV_EVIL_KEY_ID);
  const stdConvEvilE1 = signE1Event(
    'nstack-epoch-v1',
    buildEpochManifestJ({
      workspace_uuid: STANDARD_WORKSPACE_UUID,
      epoch: '1',
      key_id: STD_CONV_EVIL_KEY_ID,
      key_commitment: stdConvEvilCommit,
      previous_epoch_digest: '',
      issuer_pubkey: HOST_EVIL_PK,
      operation_uuid: 'cc000000-0000-4000-8000-000000000022',
      prev_key_proof: '',
    }),
    HOST_EVIL_SK,
    BASE_TIME + 560,
  );
  const makeStdConvEvent = async (
    mode: 'encrypted_active' | 'encrypted_paused' | 'converting',
    opUuid: string,
    sk: Uint8Array,
    pk: string,
    boundKey: Uint8Array,
    boundKeyId: string,
    boundEpochId: string,
    ts: number,
  ) => {
    const partial = {
      workspace_uuid: STANDARD_WORKSPACE_UUID,
      generation: '2',
      previous_policy_digest: standaloneStdGenesisEvent.id,
      mode,
      active_epoch: '1',
      key_id: boundKeyId,
      epoch_manifest_digest: boundEpochId,
      capability_set_digest: capabilitySetDigest,
      minimum_content_generation: '2',
      history_grant_mode: 'all_retained' as const,
      compromise_fence: 'none' as const,
      issuer_pubkey: pk,
      operation_uuid: opUuid,
    };
    const proof = await computePolicyActiveKeyProof({ boundEpochKey: boundKey, policy: partial });
    return signE1Event('nstack-policy-v1', buildPolicyManifestJ({ ...partial, active_key_proof: proof }), sk, ts);
  };
  const negConvEncryptedActive = await makeStdConvEvent(
    'encrypted_active',
    'bb000000-0000-4000-8000-000000000061',
    HOST_EVIL_SK,
    HOST_EVIL_PK,
    STD_CONV_EVIL_KEY,
    STD_CONV_EVIL_KEY_ID,
    stdConvEvilE1.id,
    BASE_TIME + 561,
  );
  const negConvEncryptedPaused = await makeStdConvEvent(
    'encrypted_paused',
    'bb000000-0000-4000-8000-000000000062',
    HOST_EVIL_SK,
    HOST_EVIL_PK,
    STD_CONV_EVIL_KEY,
    STD_CONV_EVIL_KEY_ID,
    stdConvEvilE1.id,
    BASE_TIME + 562,
  );
  const negConvConverting = await makeStdConvEvent(
    'converting',
    'bb000000-0000-4000-8000-000000000063',
    HOST_EVIL_SK,
    HOST_EVIL_PK,
    STD_CONV_EVIL_KEY,
    STD_CONV_EVIL_KEY_ID,
    stdConvEvilE1.id,
    BASE_TIME + 563,
  );
  const stdConvOwnerCommit = await computeKeyCommitment(STD_CONV_OWNER_KEY, STANDARD_WORKSPACE_UUID, '1', STD_CONV_OWNER_KEY_ID);
  const stdConvOwnerE1 = signE1Event(
    'nstack-epoch-v1',
    buildEpochManifestJ({
      workspace_uuid: STANDARD_WORKSPACE_UUID,
      epoch: '1',
      key_id: STD_CONV_OWNER_KEY_ID,
      key_commitment: stdConvOwnerCommit,
      previous_epoch_digest: '',
      issuer_pubkey: ALICE_PK,
      operation_uuid: 'cc000000-0000-4000-8000-000000000023',
      prev_key_proof: '',
    }),
    ALICE_SK,
    BASE_TIME + 564,
  );
  const negConvOwnerEncryptedActive = await makeStdConvEvent(
    'encrypted_active',
    'bb000000-0000-4000-8000-000000000064',
    ALICE_SK,
    ALICE_PK,
    STD_CONV_OWNER_KEY,
    STD_CONV_OWNER_KEY_ID,
    stdConvOwnerE1.id,
    BASE_TIME + 565,
  );

  const fixture = {
    contract: 'workspace-encryption-e1',
    version: '1',
    spec_revision: '3',
    note: 'Deterministic public test vectors for JS/TS, Swift (primitives/IDs/structural only until ENC-06), Kotlin (primitives + fr.acinq.secp256k1 BIP-340), and Rust (primitives + k256 BIP-340 + nostr::nip44). Greenfield encrypted genesis + C1 conversion refusal. Synthetic non-secret keys only.',
    identities: {
      alice: { sk_hex: bytesToHex(ALICE_SK), pubkey_hex: ALICE_PK },
      bob: { sk_hex: bytesToHex(BOB_SK), pubkey_hex: BOB_PK },
      bot: { sk_hex: bytesToHex(BOT_SK), pubkey_hex: BOT_PK, npub: BOT_NPUB },
      host_evil: { sk_hex: bytesToHex(HOST_EVIL_SK), pubkey_hex: HOST_EVIL_PK },
      moderator: { sk_hex: bytesToHex(MOD_SK), pubkey_hex: MOD_PK },
    },
    constants: {
      workspace_uuid: WORKSPACE_UUID,
      standard_workspace_uuid: STANDARD_WORKSPACE_UUID,
      other_workspace_uuid: OTHER_WORKSPACE_UUID,
      scope_uuid: SCOPE_UUID,
      channel_uuid: CHANNEL_UUID,
      thread_uuid: THREAD_UUID,
      epoch_1: { epoch: '1', key_id: EPOCH_1_KEY_ID, key_hex: bytesToHex(EPOCH_1_KEY), key_commitment: commit1 },
      epoch_2: { epoch: '2', key_id: EPOCH_2_KEY_ID, key_hex: bytesToHex(EPOCH_2_KEY), key_commitment: commit2 },
      epoch_3: { epoch: '3', key_id: EPOCH_3_KEY_ID, key_hex: bytesToHex(EPOCH_3_KEY), key_commitment: commit3 },
      invite_secret_hex: bytesToHex(INVITE_SECRET),
    },
    capabilities: {
      rows: capabilityRows,
      digest: capabilitySetDigest,
    },
    epochs: {
      epoch_1_event: e1Event,
      epoch_2_event: e2Event,
      epoch_3_post_join_event: e3Event,
    },
    epoch_post_join_continuity: {
      anchor_epoch_event: e2Event,
      anchor_epoch_key_hex: bytesToHex(EPOCH_2_KEY),
      next_epoch_event: e3Event,
      roller_pubkey: BOB_PK,
    },
    policies: {
      standalone_standard_genesis: standaloneStdGenesisEvent,
      p1_encrypted_genesis: p1Event,
      p2_same_epoch_policy_update: p2Event,
      p3_compromise_fence: p3Event,
      p4_compromise_roll: p4Event,
    },
    inline_message_root: {
      header_j: encodeJ(headerToJ(msgEnc.header)),
      derived_key_hex: bytesToHex(msgDerived.key),
      aad_utf8: new TextDecoder().decode(msgDerived.aad),
      plaintext_utf8: msgPlaintextText,
      plaintext_hex: bytesToHex(msgPlaintextBytes),
      ciphertext_with_tag_b64url: encodeBase64Url(msgEnc.ciphertextWithTag),
      container_utf8: new TextDecoder().decode(msgEnc.containerBytes),
      content_digest: msgEnc.contentDigest,
      m_event: mEvent,
      content_request_digest: contentRequestDigest,
      i_event: iEvent,
      instruction_request_digest: instructionRequestDigest,
    },
    receipt_digests: {
      m_event_id: mEvent.id,
      i_event_id: iEvent.id,
      content_request_digest: contentRequestDigest,
      instruction_request_digest: instructionRequestDigest,
    },
    inline_message_unthreaded: {
      header_j: encodeJ(headerToJ(emptyEnc.header)),
      plaintext_hex: '',
      container_utf8: new TextDecoder().decode(emptyEnc.containerBytes),
      content_digest: emptyEnc.contentDigest,
    },
    standalone_thread_root: {
      header_j: encodeJ(headerToJ(threadEnc.header)),
      plaintext_utf8: JSON.stringify({ title: 'Secret Standalone Thread Title' }),
      container_utf8: new TextDecoder().decode(threadEnc.containerBytes),
      content_digest: threadEnc.contentDigest,
      m_event: threadMEvent,
    },
    binary_doc_body: {
      header_j: encodeJ(headerToJ(docEnc.header)),
      plaintext_utf8: new TextDecoder().decode(docPlaintext),
      plaintext_hex: bytesToHex(docPlaintext),
      container_b64url: encodeBase64Url(docEnc.containerBytes),
      content_digest: docEnc.contentDigest,
    },
    delete_moderator: {
      d_event: deleteEvent,
    },
    participation_dm_binding: {
      pa_event: paEvent,
    },
    instruction_same_author_resend: {
      write_event: mEvent,
      original_i_event: iEvent,
      resend_i_event: sameAuthorResendIEvent,
      current_policy_generation: '6',
    },
    scheduled_run_future_enc09_structure: {
      status: 'blocked_until_enc09',
      expected_first_pilot_error: 'unsupported_crypto_capability',
      definition_m_event: mEvent,
      definition_i_event: iEvent,
      scheduled_run_i_event: schedRunIEvent,
      pinned_scheduler_bot_pubkey: BOT_PK,
    },
    invites: {
      known_oob: {
        anchor_event: iaKnownEvent,
        proof_event: rpKnownEvent,
        oob_binding_mac: rpKnownMac,
        oob_token: {
          inviter_pubkey: ALICE_PK,
          anchor_event_id: iaKnownEvent.id,
          epoch_manifest_digest: e2Event.id,
          key_commitment: commit2,
          invite_secret_hex: bytesToHex(INVITE_SECRET),
        },
      },
      open_interactive: {
        anchor_event: iaOpenEvent,
        proof_event: rpOpenEvent,
      },
    },
    invite_open_onboarding: {
      anchor_event: iaOpenEvent,
      proof_event: rpOpenEvent,
      confirmed_recipient_pubkey: BOT_PK,
    },
    grants: {
      invite_history_bag: {
        grant_event: grantHistory.event,
        inner_plaintext_j: grantHistory.innerPlaintext,
      },
    },
    media_chunk_stream_2chunks: {
      manifest: chunkEnc.manifest,
      manifest_j: encodeJ(chunkEnc.manifestJ),
      plaintext_sha256: await sha256Hex(chunkPlaintext),
      chunk_1_plaintext_sha256: await sha256Hex(chunkPlaintext.subarray(65_536)),
      chunk_digests: chunkEnc.chunkDigests,
      stream_digest: chunkEnc.streamDigest,
      stream_byte_length: chunkEnc.streamBytes.byteLength,
      stream_header_prefix_hex: bytesToHex(chunkEnc.streamBytes.subarray(0, 12)),
      plaintext_formula: 'byte[i] = (i * 31 + 17) & 0xff for i in 0..65635',
    },
    named_negatives: {
      neg_wrong_kind: {
        description: 'Opus F4: write manifest signed with legacy kind 33358 instead of 9338',
        expected_error: 'invalid_e1_envelope',
        event: negWrongKind,
        expected_protocol: 'nstack-write-v1',
      },
      neg_extra_tag: {
        description: 'Opus F4: write manifest carrying extra tag beyond single protocol tag',
        expected_error: 'invalid_e1_envelope',
        event: negExtraTag,
        expected_protocol: 'nstack-write-v1',
      },
      neg_label_mismatch: {
        description: 'Opus F4: protocol tag nstack-write-v1 mismatched with nstack-delete content',
        expected_error: 'invalid_e1_envelope',
        event: negLabelMismatch,
        expected_protocol: 'nstack-write-v1',
      },
      neg_write_delete_op: {
        description: 'Opus F7: write manifest M with forbidden operation="delete"',
        expected_error: 'invalid_e1_envelope',
        event: negWriteDeleteOp,
      },
      neg_thread_mode_mismatch: {
        description: 'Opus F5: thread_mode="none" paired with non-empty thread_uuid',
        expected_error: 'invalid_e1_envelope',
        event: negThreadModeMismatch,
      },
      neg_unsorted_attachment_refs: {
        description: 'Neon R-5: attachment_refs not lexicographically sorted',
        expected_error: 'invalid_e1_envelope',
        event: negUnsortedAttachmentRefs,
      },
      neg_person_in_instruction: {
        description: 'Neon R-1: recipient_type="person" inside executable kind 9339 I',
        expected_error: 'invalid_e1_envelope',
        event: negPersonInInstruction,
      },
      neg_instruction_policy_gen_mismatch: {
        description: 'Opus B7/P6: I[17] policy_generation differs from M.H[11] without resend binding',
        expected_error: 'invalid_e1_envelope',
        event: negInstructionPolicyGenMismatch,
        write_event: mEvent,
      },
      neg_scheduled_unbound_mismatch: {
        description: 'Opus B7.7/Q2: non-author signs I with empty parent_instruction_uuid and trigger_revision (blocked with unsupported_crypto_capability in first local pilot)',
        expected_error: 'unsupported_crypto_capability',
        event: negScheduledUnboundMismatch,
        write_event: mEvent,
      },
      neg_epoch_bad_prev_proof: {
        description: 'Opus F1/P1: forged E(2) with invalid prev_key_proof',
        expected_error: 'invalid_e1_envelope',
        event: negEpochBadPrevProof,
        previous_epoch_event: e1Event,
      },
      neg_policy_bad_active_proof: {
        description: 'Opus F1: P(2) with invalid active_key_proof',
        expected_error: 'invalid_e1_envelope',
        event: negPolicyBadActiveProof,
        previous_policy_event: p1Event,
      },
      neg_policy_epoch_rollback: {
        description: 'Opus B1/P2: P(gen 5) after compromise roll p4 (epoch 2) attempting to re-bind retired epoch 1 with valid K1 proof',
        expected_error: 'stale_epoch',
        event: negPolicyEpochRollback,
        previous_policy_event: p4Event,
        bound_epoch_event: e1Event,
      },
      neg_policy_forged_downgrade: {
        description: 'Opus B2/P3/Neon R-2: encrypted_active -> standard rejected both with empty proof and with outgoing-key proof',
        expected_error: 'plaintext_write_rejected',
        empty_proof_event: negPolicyDowngradeEmpty,
        outgoing_key_event: negPolicyDowngradeOutgoingKey,
        previous_policy_event: p4Event,
        bound_epoch_event: e2Event,
      },
      neg_host_substituted_recipient: {
        description: 'Opus N1: host substitutes its own key and validly signs challenge without OOB invite_secret',
        expected_error: 'recipient_unverified',
        anchor_event: iaKnownEvent,
        evil_proof_event: negHostSubstitutedProof,
      },
      neg_host_impersonates_inviter: {
        description: 'Opus B3/P4: host acts as inviter with self-consistent fake E(1)+G failing recipient OOB inviter/commitment pin',
        expected_error: 'recipient_unverified',
        expected_oob_inviter_pubkey: ALICE_PK,
        expected_oob_key_commitment: commit2,
        fake_epoch_event: evilFakeE1,
        fake_grant_event: evilFakeG.event,
      },
      neg_grant_key_equivocation: {
        description: 'Opus F2: unwrapped inner key-bag contains epoch key whose commit(K) mismatches E commitment',
        expected_error: 'invalid_e1_envelope',
        grant_event: grantHistory.event,
        tampered_inner_plaintext_j: encodeJ(equivInnerArr),
      },
      neg_thread_rebinding: {
        description: 'Opus N2: standalone thread container verified against wrong source_message_id',
        expected_error: 'invalid_e1_envelope',
        wrong_parent_record_uuid: '55555555-5555-4555-8555-000000000000',
      },
      neg_tampered_ciphertext_bit: {
        description: 'Opus F11: 1-bit flip in binary doc-body ciphertext tag',
        expected_error: 'invalid_e1_envelope',
        container_b64url: encodeBase64Url(binTampered),
      },
      neg_wrong_workspace_context: {
        description: 'Opus F11: binary doc-body verified against foreign workspace_uuid',
        expected_error: 'invalid_e1_envelope',
        wrong_workspace_uuid: OTHER_WORKSPACE_UUID,
      },
      neg_trailing_bytes: {
        description: 'Opus F11: trailing byte appended to binary doc-body container',
        expected_error: 'invalid_e1_envelope',
        container_b64url: encodeBase64Url(binTrailing),
      },
      neg_noncanonical_b64url: {
        description: 'Opus F11: non-zero padding bits, padded base64, and non-url chars rejected',
        expected_error: 'invalid_e1_envelope',
        samples: ['AB', 'AAB', 'AAAA=', 'AAA+AAA'],
      },
      neg_json_escape: {
        description: 'Opus F11: whitespace, JSON escapes, objects, numbers, booleans, null rejected in J',
        expected_error: 'invalid_e1_envelope',
        samples: [' ["a"]', '["a"] ', '["a", "b"]', '["a\\nb"]', '["a\\/b"]', '{"a":"b"}', '[123]', '[true]', '[null]'],
      },
      neg_chunk_reorder: {
        description: 'ENC-01/08: swapping/tampering chunk bytes fails per-chunk AAD/GCM auth',
        expected_error: 'invalid_e1_envelope',
      },
      neg_chunk_truncate: {
        description: 'ENC-01/08: truncating 1 byte from chunked stream fails length/GCM check',
        expected_error: 'invalid_e1_envelope',
      },
      neg_chunk_bad_range: {
        description: 'Opus M5/P9: invalid chunk range startIndex > endIndexInclusive or out of bounds rejected',
        expected_error: 'invalid_e1_envelope',
        invalid_ranges: [
          { startIndex: 1, endIndexInclusive: 0 },
          { startIndex: -1, endIndexInclusive: 0 },
          { startIndex: 0, endIndexInclusive: 2 },
        ],
      },
      neg_policy_unchained_epoch_advance: {
        description: 'Opus R3/Q1: P(gen 5) advances active_epoch to attacker E\'(3) whose prev_key_proof is NOT under K2, despite valid P active_key_proof under K\'_3',
        expected_error: 'invalid_e1_envelope',
        event: negPolicyUnchainedEpochAdvance,
        previous_policy_event: p4Event,
        previous_epoch_event: e2Event,
        bound_epoch_event: evilEpoch3Event,
        bound_epoch_key_hex: bytesToHex(EVIL_EPOCH_3_KEY),
      },
      neg_policy_competing_genesis_fork: {
        description: 'Opus R3/Q8/M2: competing encrypted genesis P\'(1)/E\'(1) for the same workspace when client already pinned E(1).id',
        expected_error: 'invalid_e1_envelope',
        event: negPolicyCompetingGenesisFork,
        bound_epoch_event: evilFakeE1,
        bound_epoch_key_hex: bytesToHex(EVIL_EPOCH_KEY),
        pinned_epoch_1_event_id: e1Event.id,
        pinned_policy_gen1_event_id: p1Event.id,
      },
      neg_scheduled_run_blocked_q2: {
        description: 'Opus R1/Q2 blocked: scheduler bot signs run I over unrelated human draft M citing Alice\'s definition; MUST reject with unsupported_crypto_capability in first local pilot',
        expected_error: 'unsupported_crypto_capability',
        event: negScheduledRunBlockedQ2,
        unrelated_human_m_event: unrelatedDraftMEvent,
        unrelated_human_container_utf8: new TextDecoder().decode(unrelatedDraftEnc.containerBytes),
        unrelated_human_content_digest: unrelatedDraftEnc.contentDigest,
        definition_m_event: mEvent,
        definition_i_event: iEvent,
        scheduler_pubkey: BOT_PK,
      },
      neg_scheduled_trigger_revision_same_author_blocked: {
        description: 'Opus Q2 blocked: same-author I carrying non-empty I[25] trigger_revision MUST reject with unsupported_crypto_capability in first local pilot',
        expected_error: 'unsupported_crypto_capability',
        event: negScheduledTriggerSameAuthor,
        write_event: mEvent,
      },
      neg_cross_author_resend_rejected: {
        description: 'Opus Q2 blocked: cross-author resend (I[24] non-empty, I[25] empty, I.author != M.author) MUST reject with unsupported_crypto_capability in first local pilot',
        expected_error: 'unsupported_crypto_capability',
        event: negCrossAuthorResend,
        write_event: mEvent,
      },
      neg_explicit_mention_missing_in_body: {
        description: 'Opus R4/Q10: explicit_mention I targeting BOT_PK over valid signed M whose decrypted plaintext contains NO canonical agent mention tag',
        expected_error: 'invalid_e1_envelope',
        event: negExplicitMentionMissingIEvent,
        write_event: noMentionMEvent,
        container_utf8: new TextDecoder().decode(noMentionEnc.containerBytes),
        content_digest: noMentionEnc.contentDigest,
        plaintext_utf8: noMentionText,
        target_agent_pubkey: BOT_PK,
        target_agent_npub: BOT_NPUB,
      },
      neg_policy_standard_to_encrypted_conversion: {
        description: 'Opus C1/ENC-13: any policy transition advancing from standard genesis to encrypted_active, encrypted_paused, or converting MUST return 409 unsupported_crypto_capability (both attacker and owner)',
        expected_error: 'unsupported_crypto_capability',
        previous_policy_event: standaloneStdGenesisEvent,
        attacker_bound_epoch_event: stdConvEvilE1,
        attacker_bound_epoch_key_hex: bytesToHex(STD_CONV_EVIL_KEY),
        encrypted_active_event: negConvEncryptedActive,
        encrypted_paused_event: negConvEncryptedPaused,
        converting_event: negConvConverting,
        owner_bound_epoch_event: stdConvOwnerE1,
        owner_bound_epoch_key_hex: bytesToHex(STD_CONV_OWNER_KEY),
        owner_encrypted_active_event: negConvOwnerEncryptedActive,
      },
    },
  };

  const outPath = new URL('../docs/contract/fixtures/workspace-encryption-e1-vectors.json', import.meta.url).pathname;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
  console.log(`Generated E1 rev3 (C1-finalized) vectors -> ${outPath}`);
  console.log(`  named_negatives count : ${Object.keys(fixture.named_negatives).length}`);
  console.log(`  inline content_digest : ${msgEnc.contentDigest}`);
  console.log(`  binary doc_digest     : ${docEnc.contentDigest}`);
  console.log(`  chunk stream_digest   : ${chunkEnc.streamDigest}`);
  console.log(`  capability_set_digest : ${capabilitySetDigest}`);
}

await main();
