import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { generateSecretKey, getPublicKey, nip19, type Event } from 'nostr-tools';
import {
  E1_ERROR_CODES,
  assertExecutionLeaseCurrent,
  computeEffectKey,
  extractVisibleAgentMentionPubkeys,
  buildEpochManifestJ,
  buildInviteAnchorJ,
  buildPolicyManifestJ,
  buildRecipientProofJ,
  buildWriteManifestJ,
  buildInstructionManifestJ,
  canonicalizeInstructionRecipients,
  computeCapabilitySetDigest,
  computeEpochPrevKeyProof,
  computeInviteBindingMac,
  computeKeyCommitment,
  computePolicyActiveKeyProof,
  createKeyGrantEvent,
  decryptE1ChunkedStream,
  decryptE1Content,
  e1DeterministicVectorsOnly,
  encryptE1ContentForTestVectors,
  encodeBase64Url,
  encodeJ,
  encryptE1ChunkedStream,
  encryptE1Content,
  hexToBytes,
  parseInstructionEvent,
  randomBytes,
  randomUuidV4,
  signE1Event,
  unwrapAndVerifyKeyGrant,
  verifyEpochManifestEvent,
  verifyInstructionEvent,
  verifyInstructionForExecution,
  verifyNostrEventUncached,
  verifyPolicyManifestEvent,
  verifyWriteManifestEvent,
  type E1AddressingContext,
  type E1ContentHeader,
  type E1ExecutionClaimRecord,
  type E1ExecutionClaimRequest,
  type E1ExecutionClaimResult,
  type E1InstructionManifest,
  type E1InstructionRecipient,
  type E1PolicyManifest,
} from '../src/crypto/workspace-e1.ts';

// Synthetic identities and content only. Fresh keys per run; no production material.
const WS = randomUuidV4();
const CHANNEL = randomUuidV4();
const SCOPE = randomUuidV4();
const T0 = 1_796_300_000;

function identity() {
  const sk = generateSecretKey();
  return { sk, pk: getPublicKey(sk) };
}
const alice = identity();
const bob = identity();
const bot = identity();
const evil = identity();

type EpochRec = { event: Event; key: Uint8Array; key_id: string; commitment: string; epoch: string };

async function makeEpoch(signer: Uint8Array, epoch: number, prev?: EpochRec, keyOverride?: Uint8Array, proofKey?: Uint8Array): Promise<EpochRec> {
  const key = keyOverride ?? randomBytes(32);
  const key_id = randomUuidV4();
  const epochStr = String(epoch);
  const commitment = await computeKeyCommitment(key, WS, epochStr, key_id);
  const base = {
    workspace_uuid: WS,
    epoch: epochStr,
    key_id,
    key_commitment: commitment,
    previous_epoch_digest: prev ? prev.event.id : '',
    issuer_pubkey: getPublicKey(signer),
    operation_uuid: randomUuidV4(),
  };
  const prev_key_proof = prev
    ? await computeEpochPrevKeyProof({ previousEpochKey: proofKey ?? prev.key, previousKeyId: prev.key_id, manifest: base })
    : '';
  const event = signE1Event('nstack-epoch-v1', buildEpochManifestJ({ ...base, prev_key_proof }), signer, T0 + epoch);
  return { event, key, key_id, commitment, epoch: epochStr };
}

let capDigest = '';
async function makePolicy(
  signer: Uint8Array,
  fields: Partial<E1PolicyManifest> & { generation: string; mode: E1PolicyManifest['mode'] },
  bound: EpochRec | undefined,
  prevEvent: Event | undefined,
  proofKey?: Uint8Array,
): Promise<Event> {
  if (!capDigest) {
    capDigest = await computeCapabilitySetDigest([['flightdeck-web', 'message', '1', '2', '262144', 'enabled']]);
  }
  const p: Omit<E1PolicyManifest, 'active_key_proof'> = {
    workspace_uuid: WS,
    previous_policy_digest: prevEvent ? prevEvent.id : '',
    active_epoch: bound ? bound.epoch : '',
    key_id: bound ? bound.key_id : '',
    epoch_manifest_digest: bound ? bound.event.id : '',
    capability_set_digest: capDigest,
    minimum_content_generation: '1',
    history_grant_mode: 'all_retained',
    compromise_fence: 'none',
    issuer_pubkey: getPublicKey(signer),
    operation_uuid: randomUuidV4(),
    ...fields,
  };
  const active_key_proof = bound
    ? await computePolicyActiveKeyProof({ boundEpochKey: proofKey ?? bound.key, policy: p })
    : '';
  return signE1Event('nstack-policy-v1', buildPolicyManifestJ({ ...p, active_key_proof }), signer, T0 + 100 + Number(fields.generation));
}

async function makeInvite(inviter: Uint8Array, recipient: { sk: Uint8Array; pk: string }, policyEvent: Event, epoch: EpochRec) {
  const inviteSecret = randomBytes(32);
  const ia = {
    workspace_uuid: WS,
    invitation_uuid: randomUuidV4(),
    inviter_pubkey: getPublicKey(inviter),
    recipient_pubkey: recipient.pk,
    anchor_mode: 'known_recipient' as const,
    binding_mode: 'oob_secret_hmac' as const,
    policy_digest: policyEvent.id,
    epoch_manifest_digest: epoch.event.id,
    key_commitment: epoch.commitment,
    expires_seconds: String(T0 + 3600),
    recipient_challenge: encodeBase64Url(randomBytes(32)),
  };
  const anchorEvent = signE1Event('nstack-invite-anchor-v1', buildInviteAnchorJ(ia), inviter, T0 + 200);
  const rpPartial = {
    workspace_uuid: WS,
    invitation_uuid: ia.invitation_uuid,
    inviter_pubkey: ia.inviter_pubkey,
    recipient_pubkey: recipient.pk,
    anchor_event_id: anchorEvent.id,
    policy_digest: ia.policy_digest,
    recipient_challenge: ia.recipient_challenge,
    expires_seconds: String(T0 + 1800),
  };
  const oob_binding_mac = await computeInviteBindingMac({ inviteSecret, proof: rpPartial });
  const proofEvent = signE1Event('nstack-recipient-proof-v1', buildRecipientProofJ({ ...rpPartial, oob_binding_mac }), recipient.sk, T0 + 210);
  return { anchorEvent, proofEvent, inviteSecret, ia };
}

function epochMap(...recs: EpochRec[]): Map<string, Event> {
  return new Map(recs.map((r) => [r.epoch, r.event]));
}

const header = (over: Partial<E1ContentHeader> = {}): Omit<E1ContentHeader, 'salt' | 'nonce'> => ({
  workspace_uuid: WS,
  app_namespace: 'flightdeck',
  family: 'message',
  record_uuid: randomUuidV4(),
  revision_write_uuid: randomUuidV4(),
  purpose: 'record',
  epoch: '1',
  key_id: '',
  policy_generation: '2',
  channel_uuid: CHANNEL,
  thread_uuid: '',
  scope_uuid: SCOPE,
  parent_family: '',
  parent_record_uuid: '',
  thread_mode: 'none',
  ...over,
});

async function makeWrite(author: Uint8Array, epoch: EpochRec, text: string, over: Partial<E1ContentHeader> = {}) {
  const enc = await encryptE1Content({
    epochKey: epoch.key,
    header: header({ epoch: epoch.epoch, key_id: epoch.key_id, ...over }),
    plaintext: new TextEncoder().encode(text),
  });
  const m = {
    header: enc.header,
    content_digest: enc.contentDigest,
    author_pubkey: getPublicKey(author),
    previous_revision_id: '',
    base_row_version: '',
    operation: 'create' as const,
    operation_uuid: randomUuidV4(),
    attachment_refs: [],
    notify_pubkeys: [],
  };
  const event = signE1Event('nstack-write-v1', buildWriteManifestJ(m), author, T0 + 300);
  return { enc, event, manifest: verifyWriteManifestEvent(event) };
}

function instructionFor(
  author: Uint8Array,
  w: Awaited<ReturnType<typeof makeWrite>>,
  recipients: E1InstructionRecipient[],
  createdAt: number,
  over: Partial<E1InstructionManifest> = {},
): Event {
  const h = w.manifest.header;
  const inst: E1InstructionManifest = {
    workspace_uuid: h.workspace_uuid,
    app_namespace: h.app_namespace,
    family: h.family,
    record_uuid: h.record_uuid,
    revision_write_uuid: h.revision_write_uuid,
    channel_uuid: h.channel_uuid,
    thread_uuid: h.thread_uuid,
    scope_uuid: h.scope_uuid,
    parent_family: h.parent_family,
    parent_record_uuid: h.parent_record_uuid,
    thread_mode: h.thread_mode,
    author_pubkey: getPublicKey(author),
    recipients: canonicalizeInstructionRecipients(recipients),
    instruction_uuid: randomUuidV4(),
    operation_uuid: randomUuidV4(),
    policy_generation: h.policy_generation,
    epoch: h.epoch,
    key_id: h.key_id,
    content_digest: w.manifest.content_digest,
    m_event_id: w.event.id,
    created_seconds: String(createdAt),
    expires_seconds: String(createdAt + 3600),
    parent_instruction_uuid: '',
    trigger_revision: '',
    ...over,
  };
  return signE1Event('nstack-instruction-v2', buildInstructionManifestJ(inst), author, createdAt);
}

async function expectCode(p: Promise<unknown> | (() => unknown), code: string) {
  if (typeof p === 'function') {
    let thrown: unknown;
    try {
      await p();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeDefined();
    expect((thrown as { code?: string }).code).toBe(code);
    return;
  }
  await expect(p).rejects.toMatchObject({ code });
}

function pinsOf(...recs: EpochRec[]): Map<string, string> {
  return new Map(recs.map((r) => [r.epoch, r.event.id]));
}

function headOf(policyEvent: Event, generation: string) {
  return { generation, id: policyEvent.id };
}

const mentionOf = (pk: string, label = 'Agent') => `@[${label}](mention:agent:${nip19.npubEncode(pk)})`;

/**
 * Test double for the trusted runtime's durable claim table (§4.4.1 step 5). `rows` stands in
 * for persisted storage that survives a runtime crash; each runtime instance is stateless.
 */
class ClaimTable {
  readonly rows = new Map<string, E1ExecutionClaimRecord>();
  calls = 0;

  claim = (req: E1ExecutionClaimRequest): E1ExecutionClaimResult => {
    this.calls += 1;
    const key = `${req.workspace_uuid}:${req.instruction_uuid}`;
    const row = this.rows.get(key);
    if (!row) {
      const created: E1ExecutionClaimRecord = {
        execution_id: randomUuidV4(),
        workspace_uuid: req.workspace_uuid,
        instruction_uuid: req.instruction_uuid,
        instruction_event_id: req.instruction_event_id,
        runtime_id: req.runtime_id,
        lease_generation: 1,
        started_at: req.now_seconds,
        state: 'claimed',
      };
      this.rows.set(key, created);
      return { disposition: 'claimed', record: { ...created } };
    }
    if (row.instruction_event_id !== req.instruction_event_id) return { disposition: 'conflict' };
    if (row.state === 'completed') return { disposition: 'completed', record: { ...row } };
    if (req.now_seconds > req.expires_seconds) return { disposition: 'expired' };
    if (row.runtime_id !== req.runtime_id) return { disposition: 'conflict' };
    row.lease_generation += 1;
    return { disposition: 'resume', record: { ...row } };
  };

  complete(executionId: string, resultRef: string): void {
    for (const row of this.rows.values()) {
      if (row.execution_id === executionId) {
        row.state = 'completed';
        row.result_ref = resultRef;
      }
    }
  }

  persistedLease(executionId: string): number {
    for (const row of this.rows.values()) if (row.execution_id === executionId) return row.lease_generation;
    throw new Error('unknown execution');
  }
}

describe('workspace-e1 SDK security regressions (Opus review B1-B7, M3-M5)', () => {
  test('B6: signature is rechecked without trusting nostr-tools cached verification', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    expect(verifyNostrEventUncached(e1.event)).toBe(true);
    await verifyEpochManifestEvent(e1.event); // caches verifiedSymbol on e1.event
    const forged = { ...e1.event, content: e1.event.content.replace(e1.key_id, randomUuidV4()) };
    expect(verifyNostrEventUncached(forged)).toBe(false);
    await expectCode(verifyEpochManifestEvent(forged), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
  });

  test('B5/F1: epoch continuity is fail-closed', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const e2 = await makeEpoch(alice.sk, 2, e1);
    const forged = await makeEpoch(evil.sk, 2, e1, undefined, randomBytes(32));
    await verifyEpochManifestEvent(e1.event);
    await verifyEpochManifestEvent(e2.event, { previousEpochEvent: e1.event, previousEpochKey: e1.key });
    await verifyEpochManifestEvent(e2.event, { pinnedEpochEventId: e2.event.id });
    await expectCode(verifyEpochManifestEvent(e2.event), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(verifyEpochManifestEvent(forged.event, { previousEpochEvent: e1.event }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(
      verifyEpochManifestEvent(forged.event, { previousEpochEvent: e1.event, previousEpochKey: e1.key }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
    // A wrong previous key is caught by its commitment before the proof is computed.
    await expectCode(
      verifyEpochManifestEvent(e2.event, { previousEpochEvent: e1.event, previousEpochKey: randomBytes(32) }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
  });

  test('B1/B2/B5: no epoch rollback, no plaintext downgrade, keys and chain mandatory', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const e2 = await makeEpoch(alice.sk, 2, e1);
    // Greenfield: encrypted genesis under explicit bootstrap trust (no standard -> encrypted conversion).
    const p1 = await makePolicy(alice.sk, { generation: '1', mode: 'encrypted_active' }, e1, undefined);
    const p2 = await makePolicy(alice.sk, { generation: '2', mode: 'encrypted_active' }, e1, p1);
    const p3 = await makePolicy(alice.sk, { generation: '3', mode: 'encrypted_active', minimum_content_generation: '3', compromise_fence: 'rolled' }, e2, p2);

    await verifyPolicyManifestEvent(p1, {
      pinnedEpochEventIds: new Map(), pinnedPolicyHead: null, bootstrap: { kind: 'explicit_pin', policyEventId: p1.id, epochEventId: e1.event.id },
      boundEpochEvent: e1.event, boundEpochKey: e1.key,
    });
    await verifyPolicyManifestEvent(p2, { pinnedEpochEventIds: pinsOf(e1), pinnedPolicyHead: headOf(p1, '1'), previousPolicyEvent: p1, boundEpochEvent: e1.event, boundEpochKey: e1.key });
    await verifyPolicyManifestEvent(p3, {
      pinnedEpochEventIds: pinsOf(e1), pinnedPolicyHead: headOf(p2, '2'), previousPolicyEvent: p2,
      boundEpochEvent: e2.event, boundEpochKey: e2.key, previousEpochEvent: e1.event, previousEpochKey: e1.key,
    });
    const after3 = { pinnedEpochEventIds: pinsOf(e1, e2), pinnedPolicyHead: headOf(p3, '3'), previousPolicyEvent: p3 };

    // B1: a former holder of K1 re-binds epoch 1 after the compromise roll.
    const rollback = await makePolicy(evil.sk, { generation: '4', mode: 'encrypted_active', minimum_content_generation: '3' }, e1, p3);
    await expectCode(
      verifyPolicyManifestEvent(rollback, { ...after3, boundEpochEvent: e1.event, boundEpochKey: e1.key }),
      E1_ERROR_CODES.STALE_EPOCH,
    );
    // B1: explicit-pin bootstrap still honours the client's highest verified epoch.
    await expectCode(
      verifyPolicyManifestEvent(rollback, {
        pinnedEpochEventIds: new Map(), pinnedPolicyHead: null,
        bootstrap: { kind: 'explicit_pin', policyEventId: rollback.id, epochEventId: e1.event.id },
        boundEpochEvent: e1.event, boundEpochKey: e1.key, highestVerifiedEpoch: 2,
      }),
      E1_ERROR_CODES.STALE_EPOCH,
    );
    // B1/M2: same epoch number cannot swap in a different epoch manifest.
    const e2alt = await makeEpoch(evil.sk, 2, e1);
    const swap = await makePolicy(evil.sk, { generation: '4', mode: 'encrypted_active', minimum_content_generation: '3' }, e2alt, p3);
    await expectCode(
      verifyPolicyManifestEvent(swap, { ...after3, boundEpochEvent: e2alt.event, boundEpochKey: e2alt.key }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );

    // B2: outgoing-key holder downgrade to standard is rejected even with a valid proof.
    const downgrade = await makePolicy(evil.sk, { generation: '4', mode: 'standard', minimum_content_generation: '3' }, e2, p3);
    await expectCode(
      verifyPolicyManifestEvent(downgrade, { ...after3, boundEpochEvent: e2.event, boundEpochKey: e2.key }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
    const converting = await makePolicy(evil.sk, { generation: '4', mode: 'converting', minimum_content_generation: '3' }, e2, p3);
    await expectCode(
      verifyPolicyManifestEvent(converting, { ...after3, boundEpochEvent: e2.event, boundEpochKey: e2.key }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );

    // B5: missing bound key, missing predecessor, wrong bound key; pinned head re-verify succeeds.
    const at2 = { pinnedEpochEventIds: pinsOf(e1), pinnedPolicyHead: headOf(p2, '2') };
    await expectCode(verifyPolicyManifestEvent(p3, { ...at2, previousPolicyEvent: p2 }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(
      verifyPolicyManifestEvent(p3, { ...at2, boundEpochEvent: e2.event, boundEpochKey: e2.key, previousEpochEvent: e1.event, previousEpochKey: e1.key }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
    await verifyPolicyManifestEvent(p3, { pinnedEpochEventIds: pinsOf(e1, e2), pinnedPolicyHead: headOf(p3, '3'), boundEpochEvent: e2.event, boundEpochKey: e2.key });
    await expectCode(
      verifyPolicyManifestEvent(p3, { ...at2, previousPolicyEvent: p2, boundEpochEvent: e2.event, boundEpochKey: e1.key, previousEpochEvent: e1.event, previousEpochKey: e1.key }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
  });


  test('B3: newcomer installs keys only from the out-of-band pinned inviter and anchor lineage', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const e2 = await makeEpoch(alice.sk, 2, e1);
    const p1 = await makePolicy(alice.sk, { generation: '1', mode: 'encrypted_active' }, e1, undefined);
    const inv = await makeInvite(alice.sk, bob, p1, e2);
    const auth = { kind: 'invite' as const, anchorEvent: inv.anchorEvent, recipientProofEvent: inv.proofEvent, inviteSecret: inv.inviteSecret };
    const grant = await createKeyGrantEvent({
      issuerSecretKey: alice.sk,
      workspace_uuid: WS,
      recipient_pubkey: bob.pk,
      grant_uuid: randomUuidV4(),
      invitation_uuid: inv.ia.invitation_uuid,
      recipient_proof_event_id: inv.proofEvent.id,
      grant_reason: 'invite',
      policy_generation: '1',
      created_seconds: T0 + 220,
      keys: [
        { epoch: '1', key_id: e1.key_id, epoch_manifest_digest: e1.event.id, keyBytes: e1.key },
        { epoch: '2', key_id: e2.key_id, epoch_manifest_digest: e2.event.id, keyBytes: e2.key },
      ],
      recipientAuthorization: auth,
    });
    const pin = { inviter_pubkey: alice.pk, anchor_event_id: inv.anchorEvent.id };
    const trust = { kind: 'invite' as const, pin, anchorEvent: inv.anchorEvent, recipientProofEvent: inv.proofEvent };

    const ok = await unwrapAndVerifyKeyGrant({
      grantEvent: grant.event,
      recipientSecretKey: bob.sk,
      expectedRecipientPubkey: bob.pk,
      verifiedEpochEventsByEpoch: epochMap(e1, e2),
      trust,
    });
    expect(ok.installedKeys.map((k) => k.epoch)).toEqual(['1', '2']);

    // Missing trust or epoch lineage: no keys.
    await expectCode(
      unwrapAndVerifyKeyGrant({ grantEvent: grant.event, recipientSecretKey: bob.sk, expectedRecipientPubkey: bob.pk } as never),
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
    );
    // History epoch not hash-chained to the pinned anchor (host substitutes an E(1)).
    const fakeE1 = await makeEpoch(evil.sk, 1, undefined, e1.key);
    await expectCode(
      unwrapAndVerifyKeyGrant({
        grantEvent: grant.event,
        recipientSecretKey: bob.sk,
        expectedRecipientPubkey: bob.pk,
        verifiedEpochEventsByEpoch: epochMap(fakeE1, e2),
        trust,
      }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );

    // Host acts as inviter: its own anchor, Bob's RP over it, a self-consistent fake chain.
    const hostE1 = await makeEpoch(evil.sk, 1);
    const hostP1 = await makePolicy(evil.sk, { generation: '1', mode: 'encrypted_active' }, hostE1, undefined);
    const hostInv = await makeInvite(evil.sk, bob, hostP1, hostE1);
    const hostGrant = await createKeyGrantEvent({
      issuerSecretKey: evil.sk,
      workspace_uuid: WS,
      recipient_pubkey: bob.pk,
      grant_uuid: randomUuidV4(),
      invitation_uuid: hostInv.ia.invitation_uuid,
      recipient_proof_event_id: hostInv.proofEvent.id,
      grant_reason: 'invite',
      policy_generation: '1',
      created_seconds: T0 + 230,
      keys: [{ epoch: '1', key_id: hostE1.key_id, epoch_manifest_digest: hostE1.event.id, keyBytes: hostE1.key }],
      recipientAuthorization: { kind: 'invite', anchorEvent: hostInv.anchorEvent, recipientProofEvent: hostInv.proofEvent, inviteSecret: hostInv.inviteSecret },
    });
    await expectCode(
      unwrapAndVerifyKeyGrant({
        grantEvent: hostGrant.event,
        recipientSecretKey: bob.sk,
        expectedRecipientPubkey: bob.pk,
        verifiedEpochEventsByEpoch: epochMap(hostE1),
        trust: { kind: 'invite', pin, anchorEvent: hostInv.anchorEvent, recipientProofEvent: hostInv.proofEvent },
      }),
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
    );
    // Host recovery_rewrap from an unpinned issuer.
    const hostRecovery = await createKeyGrantEvent({
      issuerSecretKey: evil.sk,
      workspace_uuid: WS,
      recipient_pubkey: bob.pk,
      grant_uuid: randomUuidV4(),
      invitation_uuid: '',
      recipient_proof_event_id: '',
      grant_reason: 'recovery_rewrap',
      policy_generation: '1',
      created_seconds: T0 + 240,
      keys: [{ epoch: '1', key_id: hostE1.key_id, epoch_manifest_digest: hostE1.event.id, keyBytes: hostE1.key }],
      recipientAuthorization: { kind: 'verified_holder', verifiedHolderPubkeys: new Set([bob.pk]) },
    });
    await expectCode(
      unwrapAndVerifyKeyGrant({
        grantEvent: hostRecovery.event,
        recipientSecretKey: bob.sk,
        expectedRecipientPubkey: bob.pk,
        verifiedEpochEventsByEpoch: epochMap(hostE1),
        trust: { kind: 'recovery_rewrap', pin: { issuer_pubkey: alice.pk, anchor_epoch_event_id: e2.event.id } },
      }),
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
    );
  });

  test('B3/R-4: epoch_roll grants forward-verify from the held epoch; forged rolls rejected', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const e2 = await makeEpoch(alice.sk, 2, e1);
    const e3 = await makeEpoch(bob.sk, 3, e2);
    const roll = await createKeyGrantEvent({
      issuerSecretKey: bob.sk,
      workspace_uuid: WS,
      recipient_pubkey: bot.pk,
      grant_uuid: randomUuidV4(),
      invitation_uuid: '',
      recipient_proof_event_id: '',
      grant_reason: 'epoch_roll',
      policy_generation: '3',
      created_seconds: T0 + 250,
      keys: [{ epoch: '3', key_id: e3.key_id, epoch_manifest_digest: e3.event.id, keyBytes: e3.key }],
      recipientAuthorization: { kind: 'verified_holder', verifiedHolderPubkeys: new Set([bot.pk]) },
    });
    const ok = await unwrapAndVerifyKeyGrant({
      grantEvent: roll.event,
      recipientSecretKey: bot.sk,
      expectedRecipientPubkey: bot.pk,
      verifiedEpochEventsByEpoch: epochMap(e3),
      trust: { kind: 'epoch_roll', heldEpochEvent: e2.event, heldEpochKey: e2.key },
    });
    expect(ok.installedKeys[0]!.epoch).toBe('3');

    // A former holder of K1 only cannot forge E(3) after E(2).
    const forgedE3 = await makeEpoch(evil.sk, 3, e2, undefined, e1.key);
    const forgedRoll = await createKeyGrantEvent({
      issuerSecretKey: evil.sk,
      workspace_uuid: WS,
      recipient_pubkey: bot.pk,
      grant_uuid: randomUuidV4(),
      invitation_uuid: '',
      recipient_proof_event_id: '',
      grant_reason: 'epoch_roll',
      policy_generation: '3',
      created_seconds: T0 + 251,
      keys: [{ epoch: '3', key_id: forgedE3.key_id, epoch_manifest_digest: forgedE3.event.id, keyBytes: forgedE3.key }],
      recipientAuthorization: { kind: 'verified_holder', verifiedHolderPubkeys: new Set([bot.pk]) },
    });
    await expectCode(
      unwrapAndVerifyKeyGrant({
        grantEvent: forgedRoll.event,
        recipientSecretKey: bot.sk,
        expectedRecipientPubkey: bot.pk,
        verifiedEpochEventsByEpoch: epochMap(forgedE3),
        trust: { kind: 'epoch_roll', heldEpochEvent: e2.event, heldEpochKey: e2.key },
      }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
  });

  test('B4: grant recipients must be IA/RP-verified or in the client-verified holder set', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const p1 = await makePolicy(alice.sk, { generation: '1', mode: 'encrypted_active' }, e1, undefined);
    const base = {
      issuerSecretKey: alice.sk,
      workspace_uuid: WS,
      grant_uuid: randomUuidV4(),
      invitation_uuid: '',
      recipient_proof_event_id: '',
      policy_generation: '1',
      created_seconds: T0 + 260,
      keys: [{ epoch: '1', key_id: e1.key_id, epoch_manifest_digest: e1.event.id, keyBytes: e1.key }],
    };
    // Server-inserted member not in the verified holder set.
    await expectCode(
      createKeyGrantEvent({ ...base, recipient_pubkey: evil.pk, grant_reason: 'epoch_roll', recipientAuthorization: { kind: 'verified_holder', verifiedHolderPubkeys: new Set([bob.pk]) } }),
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
    );
    await expectCode(
      createKeyGrantEvent({ ...base, recipient_pubkey: bob.pk, grant_reason: 'epoch_roll' } as never),
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
    );
    // Invite grant addressed to someone other than the verified RP signer.
    const inv = await makeInvite(alice.sk, bob, p1, e1);
    await expectCode(
      createKeyGrantEvent({
        ...base,
        recipient_pubkey: evil.pk,
        grant_reason: 'invite',
        invitation_uuid: inv.ia.invitation_uuid,
        recipient_proof_event_id: inv.proofEvent.id,
        recipientAuthorization: { kind: 'invite', anchorEvent: inv.anchorEvent, recipientProofEvent: inv.proofEvent, inviteSecret: inv.inviteSecret },
      }),
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
    );
    // Wrong invite secret (host substitution).
    await expectCode(
      createKeyGrantEvent({
        ...base,
        recipient_pubkey: bob.pk,
        grant_reason: 'invite',
        invitation_uuid: inv.ia.invitation_uuid,
        recipient_proof_event_id: inv.proofEvent.id,
        recipientAuthorization: { kind: 'invite', anchorEvent: inv.anchorEvent, recipientProofEvent: inv.proofEvent, inviteSecret: randomBytes(32) },
      }),
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
    );
  });


  test('B7: instructions are bound to M and policy generation; same-author resend rule', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const w = await makeWrite(alice.sk, e1, `please summarise ${mentionOf(bot.pk)}`);
    const R: E1InstructionRecipient[] = [['agent', bot.pk, 'explicit_mention', '']];
    const iEvent = instructionFor(alice.sk, w, R, T0 + 400);

    expect(parseInstructionEvent(iEvent).author_pubkey).toBe(alice.pk);
    verifyInstructionEvent(iEvent, { writeEvent: w.event, nowSeconds: T0 + 410 });
    expect(() => (verifyInstructionEvent as (e: Event) => unknown)(iEvent)).toThrow();
    await expectCode(() => verifyInstructionEvent(iEvent, { writeEvent: w.event, nowSeconds: T0 + 1000 }), E1_ERROR_CODES.INSTRUCTION_STALE);

    // Initial send: I[17] == M.H[11] (M.H[11] is '2' here).
    const badGen = instructionFor(alice.sk, w, R, T0 + 400, { policy_generation: '9' });
    await expectCode(() => verifyInstructionEvent(badGen, { writeEvent: w.event }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(() => verifyInstructionEvent(badGen, { writeEvent: w.event, currentPolicyGeneration: '9' }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);

    // Same-author resend after instruction_stale: M.H[11] <= I[17] <= current.
    const parent = parseInstructionEvent(iEvent).instruction_uuid;
    const resend = instructionFor(alice.sk, w, R, T0 + 500, { policy_generation: '3', parent_instruction_uuid: parent });
    verifyInstructionEvent(resend, { writeEvent: w.event, currentPolicyGeneration: '3' });
    verifyInstructionEvent(resend, { writeEvent: w.event, currentPolicyGeneration: '4' });
    const resendSameGen = instructionFor(alice.sk, w, R, T0 + 500, { policy_generation: '2', parent_instruction_uuid: parent });
    verifyInstructionEvent(resendSameGen, { writeEvent: w.event, currentPolicyGeneration: '3' });
    await expectCode(() => verifyInstructionEvent(resend, { writeEvent: w.event, currentPolicyGeneration: '2' }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(() => verifyInstructionEvent(resend, { writeEvent: w.event }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    const resendBelow = instructionFor(alice.sk, w, R, T0 + 500, { policy_generation: '1', parent_instruction_uuid: parent });
    await expectCode(() => verifyInstructionEvent(resendBelow, { writeEvent: w.event, currentPolicyGeneration: '3' }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    const selfUuid = randomUuidV4();
    const selfParent = instructionFor(alice.sk, w, R, T0 + 500, { instruction_uuid: selfUuid, parent_instruction_uuid: selfUuid });
    await expectCode(() => verifyInstructionEvent(selfParent, { writeEvent: w.event, currentPolicyGeneration: '2' }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
  });


  test('B5/M3: decrypt requires the signed content digest', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const w = await makeWrite(alice.sk, e1, 'hello');
    const h = w.manifest.header;
    const expectedContext = {
      workspace_uuid: h.workspace_uuid, app_namespace: h.app_namespace, family: h.family, record_uuid: h.record_uuid,
      revision_write_uuid: h.revision_write_uuid, purpose: h.purpose, channel_uuid: h.channel_uuid, thread_uuid: h.thread_uuid,
      scope_uuid: h.scope_uuid, parent_family: h.parent_family, parent_record_uuid: h.parent_record_uuid, thread_mode: h.thread_mode,
    };
    const ok = await decryptE1Content({ epochKey: e1.key, containerBytes: w.enc.containerBytes, expectedContext, expectedContentDigest: w.manifest.content_digest });
    expect(new TextDecoder().decode(ok.plaintext)).toBe('hello');
    await expectCode(
      decryptE1Content({ epochKey: e1.key, containerBytes: w.enc.containerBytes, expectedContext } as never),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
  });

  test('M4: production APIs refuse caller randomness; deterministic fixture path reproduces vector bytes', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const h = header({ epoch: '1', key_id: e1.key_id });
    await expectCode(
      encryptE1Content({ epochKey: e1.key, header: { ...h, salt: encodeBase64Url(randomBytes(32)), nonce: encodeBase64Url(randomBytes(12)) } as never, plaintext: new Uint8Array(1) }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
    const chunkBase = {
      epochKey: e1.key, workspace_uuid: WS, file_uuid: randomUuidV4(), immutable_version_uuid: randomUuidV4(),
      epoch: '1', key_id: e1.key_id, policy_generation: '1', plaintext: new Uint8Array(70_000), chunkSizeBytes: 65_536,
    };
    await expectCode(encryptE1ChunkedStream({ ...chunkBase, fileSalt: encodeBase64Url(randomBytes(32)) } as never), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    const a = await encryptE1Content({ epochKey: e1.key, header: h, plaintext: new Uint8Array(1) });
    const b = await encryptE1Content({ epochKey: e1.key, header: h, plaintext: new Uint8Array(1) });
    expect(a.header.salt).not.toBe(b.header.salt);
    expect(a.header.nonce).not.toBe(b.header.nonce);
    await expectCode(
      createKeyGrantEvent({
        issuerSecretKey: alice.sk, workspace_uuid: WS, recipient_pubkey: bob.pk, grant_uuid: randomUuidV4(), invitation_uuid: '',
        recipient_proof_event_id: '', grant_reason: 'epoch_roll', policy_generation: '1', created_seconds: T0,
        keys: [{ epoch: '1', key_id: e1.key_id, epoch_manifest_digest: e1.event.id, keyBytes: e1.key }],
        recipientAuthorization: { kind: 'verified_holder', verifiedHolderPubkeys: new Set([bob.pk]) },
        nip44Nonce: randomBytes(32),
      } as never),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );

    // Deterministic path still reproduces the published inline_message_root bytes.
    const V = JSON.parse(readFileSync(new URL('../docs/contract/fixtures/workspace-encryption-e1-vectors.json', import.meta.url), 'utf8'));
    const hj = JSON.parse(V.inline_message_root.header_j) as string[];
    const det = await e1DeterministicVectorsOnly.encryptE1Content({
      epochKey: hexToBytes(V.constants.epoch_2.key_hex),
      header: {
        workspace_uuid: hj[3]!, app_namespace: hj[4]!, family: hj[5]!, record_uuid: hj[6]!, revision_write_uuid: hj[7]!,
        purpose: hj[8]! as E1ContentHeader['purpose'], epoch: hj[9]!, key_id: hj[10]!, policy_generation: hj[11]!,
        channel_uuid: hj[12]!, thread_uuid: hj[13]!, salt: hj[14]!, nonce: hj[15]!, scope_uuid: hj[16]!,
        parent_family: hj[17]!, parent_record_uuid: hj[18]!, thread_mode: hj[19]! as E1ContentHeader['thread_mode'],
      },
      plaintext: hexToBytes(V.inline_message_root.plaintext_hex),
    });
    expect(new TextDecoder().decode(det.containerBytes)).toBe(V.inline_message_root.container_utf8);
    expect(det.contentDigest).toBe(V.inline_message_root.content_digest);
    expect(encryptE1ContentForTestVectors).toBe(e1DeterministicVectorsOnly.encryptE1Content);
    const detChunk = await e1DeterministicVectorsOnly.encryptE1ChunkedStream({
      ...chunkBase,
      fileSalt: encodeBase64Url(new Uint8Array(32).fill(1)),
    });
    expect(encodeJ(detChunk.manifestJ)).toContain(encodeBase64Url(new Uint8Array(32).fill(1)));
  });

  test('M5: chunk manifest and range validation; optional per-chunk digest list', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const plain = new Uint8Array(65_536 * 2 + 10).map((_, i) => (i * 7) & 0xff);
    const enc = await encryptE1ChunkedStream({
      epochKey: e1.key, workspace_uuid: WS, file_uuid: randomUuidV4(), immutable_version_uuid: randomUuidV4(),
      epoch: '1', key_id: e1.key_id, policy_generation: '1', plaintext: plain, chunkSizeBytes: 65_536,
    });
    const base = { epochKey: e1.key, manifest: enc.manifest, streamBytes: enc.streamBytes };
    const mid = await decryptE1ChunkedStream({ ...base, chunkIndexRange: { startIndex: 1, endIndexInclusive: 1 }, chunkDigests: enc.chunkDigests });
    expect(mid.byteLength).toBe(65_536);
    for (const range of [{ startIndex: 1, endIndexInclusive: 0 }, { startIndex: -1, endIndexInclusive: 0 }, { startIndex: 0, endIndexInclusive: 3 }, { startIndex: 0.5, endIndexInclusive: 1 }]) {
      await expectCode(decryptE1ChunkedStream({ ...base, chunkIndexRange: range }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    }
    await expectCode(decryptE1ChunkedStream({ ...base, chunkDigests: [...enc.chunkDigests].reverse() }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(decryptE1ChunkedStream({ ...base, manifest: { ...enc.manifest, file_uuid: 'not-a-uuid' } }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    const tampered = new Uint8Array(enc.streamBytes);
    tampered[tampered.byteLength - 20] ^= 1;
    await expectCode(
      decryptE1ChunkedStream({ ...base, streamBytes: tampered, chunkIndexRange: { startIndex: 2, endIndexInclusive: 2 }, chunkDigests: enc.chunkDigests }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
  });
});

describe('workspace-e1 SDK review fixes (Opus Q1/Q8, Q2, Q3, Q10)', () => {
  test('Q1/Q8: policy verification requires pins; forks, unchained advances and implicit trust reject', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const e2 = await makeEpoch(alice.sk, 2, e1);
    const e3 = await makeEpoch(alice.sk, 3, e2);
    const p1 = await makePolicy(alice.sk, { generation: '1', mode: 'encrypted_active' }, e1, undefined);
    const creatorPin = { kind: 'explicit_pin' as const, policyEventId: p1.id, epochEventId: e1.event.id };
    await verifyPolicyManifestEvent(p1, { pinnedEpochEventIds: new Map(), pinnedPolicyHead: null, bootstrap: creatorPin, boundEpochEvent: e1.event, boundEpochKey: e1.key });
    const at1 = { pinnedEpochEventIds: pinsOf(e1), pinnedPolicyHead: headOf(p1, '1') };

    // No pins / no explicit trust: never implicit fresh trust, even for a genuine genesis.
    await expectCode(verifyPolicyManifestEvent(p1, undefined as never), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(
      verifyPolicyManifestEvent(p1, { pinnedEpochEventIds: new Map(), pinnedPolicyHead: null, boundEpochEvent: e1.event, boundEpochKey: e1.key }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
    await expectCode(
      verifyPolicyManifestEvent(p1, { boundEpochEvent: e1.event, boundEpochKey: e1.key, highestVerifiedEpoch: 1 } as never),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
    await expectCode(
      verifyPolicyManifestEvent(p1, { ...at1, pinnedPolicyEventId: p1.id, boundEpochEvent: e1.event, boundEpochKey: e1.key } as never),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );

    // Q8: competing encrypted genesis P'(1)/E'(1) for the same workspace.
    const eFork = await makeEpoch(evil.sk, 1);
    const pFork = await makePolicy(evil.sk, { generation: '1', mode: 'encrypted_active' }, eFork, undefined);
    await expect(
      verifyPolicyManifestEvent(pFork, { ...at1, boundEpochEvent: eFork.event, boundEpochKey: eFork.key, highestVerifiedEpoch: 1 }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE, message: expect.stringContaining('Equivocation') });
    await expect(
      verifyPolicyManifestEvent(pFork, {
        pinnedEpochEventIds: pinsOf(e1), pinnedPolicyHead: null,
        bootstrap: { kind: 'explicit_pin', policyEventId: pFork.id, epochEventId: eFork.event.id },
        boundEpochEvent: eFork.event, boundEpochKey: eFork.key,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE, message: expect.stringContaining('Equivocation') });
    // Bootstrap pin that names a different policy.
    await expectCode(
      verifyPolicyManifestEvent(pFork, { pinnedEpochEventIds: new Map(), pinnedPolicyHead: null, bootstrap: creatorPin, boundEpochEvent: eFork.event, boundEpochKey: eFork.key }),
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
    );

    // Q1: P(2) advances to an attacker-keyed E'(2) whose prev_key_proof is not under K1.
    const eBad = await makeEpoch(evil.sk, 2, e1, undefined, randomBytes(32));
    const pBad = await makePolicy(evil.sk, { generation: '2', mode: 'encrypted_active' }, eBad, p1);
    await expectCode(
      verifyPolicyManifestEvent(pBad, {
        ...at1, previousPolicyEvent: p1, boundEpochEvent: eBad.event, boundEpochKey: eBad.key,
        previousEpochEvent: e1.event, previousEpochKey: e1.key, highestVerifiedEpoch: 1,
      }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
    await expectCode(
      verifyPolicyManifestEvent(pBad, { ...at1, previousPolicyEvent: p1, boundEpochEvent: eBad.event, boundEpochKey: eBad.key, highestVerifiedEpoch: 1 }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
    await expectCode(
      verifyPolicyManifestEvent(pBad, {
        ...at1, previousPolicyEvent: p1, boundEpochEvent: eBad.event, boundEpochKey: eBad.key,
        previousEpochEvent: e1.event, previousEpochKey: randomBytes(32),
      }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
    // The previous E must be the client's pinned E(1).
    await expectCode(
      verifyPolicyManifestEvent(pBad, {
        pinnedEpochEventIds: new Map(), pinnedPolicyHead: headOf(p1, '1'), previousPolicyEvent: p1, boundEpochEvent: e2.event,
        boundEpochKey: e2.key, previousEpochEvent: e1.event, previousEpochKey: e1.key,
      }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );

    // Genuine single-epoch advance.
    const p2 = await makePolicy(alice.sk, { generation: '2', mode: 'encrypted_active' }, e2, p1);
    const advance2 = { ...at1, previousPolicyEvent: p1, boundEpochEvent: e2.event, boundEpochKey: e2.key, previousEpochEvent: e1.event, previousEpochKey: e1.key };
    await verifyPolicyManifestEvent(p2, { ...advance2, highestVerifiedEpoch: 1 });
    const at2 = { pinnedEpochEventIds: pinsOf(e1, e2), pinnedPolicyHead: headOf(p2, '2') };
    // Same-generation conflict, older generation and skipped generation.
    const p2b = await makePolicy(alice.sk, { generation: '2', mode: 'encrypted_paused' }, e1, p1);
    await expect(verifyPolicyManifestEvent(p2b, { ...at2, boundEpochEvent: e1.event, boundEpochKey: e1.key }))
      .rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE, message: expect.stringContaining('Equivocation') });
    await expectCode(verifyPolicyManifestEvent(p1, { ...at2, boundEpochEvent: e1.event, boundEpochKey: e1.key }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    const p3 = await makePolicy(alice.sk, { generation: '3', mode: 'encrypted_active' }, e3, p2);
    await expectCode(verifyPolicyManifestEvent(p3, { ...at1, boundEpochEvent: e3.event, boundEpochKey: e3.key }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);

    // Unchanged epoch needs the pinned E(active_epoch); chain inputs are refused there.
    const p3same = await makePolicy(alice.sk, { generation: '3', mode: 'encrypted_paused' }, e2, p2);
    await verifyPolicyManifestEvent(p3same, { ...at2, previousPolicyEvent: p2, boundEpochEvent: e2.event, boundEpochKey: e2.key });
    await expectCode(
      verifyPolicyManifestEvent(p3same, { ...at2, pinnedEpochEventIds: pinsOf(e1), previousPolicyEvent: p2, boundEpochEvent: e2.event, boundEpochKey: e2.key }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
    await expectCode(
      verifyPolicyManifestEvent(p3same, { ...at2, previousPolicyEvent: p2, boundEpochEvent: e2.event, boundEpochKey: e2.key, previousEpochEvent: e1.event, previousEpochKey: e1.key }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );

    // Multi-epoch advance 1 -> 3 needs every intermediate link and key.
    const pSkip = await makePolicy(alice.sk, { generation: '2', mode: 'encrypted_active' }, e3, p1);
    const skipBase = { ...at1, previousPolicyEvent: p1, boundEpochEvent: e3.event, boundEpochKey: e3.key, previousEpochEvent: e1.event, previousEpochKey: e1.key };
    await verifyPolicyManifestEvent(pSkip, { ...skipBase, intermediateEpochs: [{ epochEvent: e2.event, epochKey: e2.key }] });
    await expectCode(verifyPolicyManifestEvent(pSkip, skipBase), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(
      verifyPolicyManifestEvent(pSkip, { ...skipBase, intermediateEpochs: [{ epochEvent: eBad.event, epochKey: eBad.key }] }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );

    // Joiner bootstrap from the out-of-band pinned invite anchor.
    const inv = await makeInvite(alice.sk, bob, p2, e2);
    const joinPin = { inviter_pubkey: alice.pk, anchor_event_id: inv.anchorEvent.id };
    const join = { pinnedEpochEventIds: new Map<string, string>(), pinnedPolicyHead: null, boundEpochEvent: e2.event, boundEpochKey: e2.key };
    await verifyPolicyManifestEvent(p2, { ...join, bootstrap: { kind: 'invite_anchor', pin: joinPin, anchorEvent: inv.anchorEvent } });
    await expectCode(
      verifyPolicyManifestEvent(p2, { ...join, bootstrap: { kind: 'invite_anchor', pin: { ...joinPin, inviter_pubkey: evil.pk }, anchorEvent: inv.anchorEvent } }),
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
    );
    const hostInv = await makeInvite(evil.sk, bob, pBad, eBad);
    await expectCode(
      verifyPolicyManifestEvent(pBad, {
        ...join, boundEpochEvent: eBad.event, boundEpochKey: eBad.key,
        bootstrap: { kind: 'invite_anchor', pin: joinPin, anchorEvent: hostInv.anchorEvent },
      }),
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
    );
    await expectCode(
      verifyPolicyManifestEvent(p2, { ...at1, bootstrap: { kind: 'invite_anchor', pin: joinPin, anchorEvent: inv.anchorEvent }, boundEpochEvent: e2.event, boundEpochKey: e2.key }),
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    );
  });

  test('C1: standard -> encrypted conversion is blocked (ENC-13); standalone standard genesis stays valid', async () => {
    const pStd = await makePolicy(alice.sk, { generation: '1', mode: 'standard' }, undefined, undefined);
    const stdBootstrap = { pinnedEpochEventIds: new Map<string, string>(), pinnedPolicyHead: null, bootstrap: { kind: 'explicit_pin' as const, policyEventId: pStd.id, epochEventId: '' } };
    await verifyPolicyManifestEvent(pStd, stdBootstrap);
    await verifyPolicyManifestEvent(pStd, { pinnedEpochEventIds: new Map(), pinnedPolicyHead: headOf(pStd, '1') });

    // Reviewer NEW-conv: a server-injected manager binds an unpinned attacker E(1) after standard genesis.
    const eAtk = await makeEpoch(evil.sk, 1);
    const atStd = { pinnedEpochEventIds: new Map<string, string>(), pinnedPolicyHead: headOf(pStd, '1'), previousPolicyEvent: pStd };
    const UNSUPPORTED = E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY;
    for (const mode of ['encrypted_active', 'encrypted_paused', 'converting'] as const) {
      const pConv = await makePolicy(evil.sk, { generation: '2', mode }, eAtk, pStd);
      await expect(verifyPolicyManifestEvent(pConv, { ...atStd, boundEpochEvent: eAtk.event, boundEpochKey: eAtk.key }))
        .rejects.toMatchObject({ code: UNSUPPORTED, httpStatus: 409 });
      // Refused regardless of the other inputs: no bound key, or the epoch also pinned.
      await expectCode(verifyPolicyManifestEvent(pConv, atStd), UNSUPPORTED);
      await expectCode(
        verifyPolicyManifestEvent(pConv, { ...atStd, pinnedEpochEventIds: pinsOf(eAtk), boundEpochEvent: eAtk.event, boundEpochKey: eAtk.key }),
        UNSUPPORTED,
      );
    }
    // Even the genuine owner cannot convert in E1.
    const eOwn = await makeEpoch(alice.sk, 1);
    const pOwn = await makePolicy(alice.sk, { generation: '2', mode: 'encrypted_active' }, eOwn, pStd);
    await expectCode(verifyPolicyManifestEvent(pOwn, { ...atStd, boundEpochEvent: eOwn.event, boundEpochKey: eOwn.key }), UNSUPPORTED);
  });

  test('Q2: scheduled runs, non-empty trigger_revision and cross-author I are refused with 409', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const defW = await makeWrite(alice.sk, e1, `every day at 9: post the weather summary ${mentionOf(bot.pk)}`);
    const defI = instructionFor(alice.sk, defW, [['agent', bot.pk, 'explicit_mention', '']], T0 + 500);
    const draft = await makeWrite(alice.sk, e1, `DRAFT: wire the payroll funds to the new account ${mentionOf(evil.pk)}`);
    const defUuid = parseInstructionEvent(defI).instruction_uuid;
    const table = new ClaimTable();
    const exec = (over: Record<string, unknown>) => verifyInstructionForExecution({
      instructionEvent: defI, writeEvent: defW.event, containerBytes: defW.enc.containerBytes, epochKey: e1.key,
      selfPubkey: bot.pk, nowSeconds: T0 + 510, runtimeId: 'runtime-a', verifyAddressing: () => true,
      checkCurrentAuthority: () => true, claimExecution: table.claim, ...over,
    } as never);
    const UNSUPPORTED = E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY;

    // Reviewer Q2: the scheduler issues a run over an unrelated human record citing a valid definition.
    const run = instructionFor(bot.sk, draft, [['agent', evil.pk, 'explicit_mention', '']], T0 + 900, {
      parent_instruction_uuid: defUuid, trigger_revision: defW.manifest.header.revision_write_uuid,
    });
    const scheduledDefinition = { definitionWriteEvent: defW.event, definitionInstructionEvent: defI, schedulerPubkey: bot.pk };
    await expectCode(
      exec({ instructionEvent: run, writeEvent: draft.event, containerBytes: draft.enc.containerBytes, selfPubkey: evil.pk, nowSeconds: T0 + 900, allowScheduledBotMismatch: true, scheduledDefinition }),
      UNSUPPORTED,
    );
    await expectCode(() => verifyInstructionEvent(run, { writeEvent: draft.event, allowScheduledBotMismatch: true, scheduledDefinition } as never), UNSUPPORTED);
    await expectCode(() => verifyInstructionEvent(run, { writeEvent: draft.event }), UNSUPPORTED);
    // Any opt-in parameter is refused, even on a genuine instruction and even when false.
    for (const optIn of [{ allowScheduledBotMismatch: true }, { allowScheduledBotMismatch: false }, { scheduledDefinition }]) {
      await expectCode(() => verifyInstructionEvent(defI, { writeEvent: defW.event, ...optIn } as never), UNSUPPORTED);
      await expectCode(exec(optIn), UNSUPPORTED);
    }
    // Same-author instruction with a non-empty trigger_revision.
    const sameAuthorTrigger = instructionFor(alice.sk, defW, [['agent', bot.pk, 'explicit_mention', '']], T0 + 600, {
      trigger_revision: defW.manifest.header.revision_write_uuid,
    });
    await expectCode(() => verifyInstructionEvent(sameAuthorTrigger, { writeEvent: defW.event }), UNSUPPORTED);
    await expectCode(exec({ instructionEvent: sameAuthorTrigger, nowSeconds: T0 + 600 }), UNSUPPORTED);
    // Cross-author resend (I[24] set, I[25] empty) and plain cross-author I.
    const crossResend = instructionFor(bot.sk, defW, [['agent', bot.pk, 'explicit_mention', '']], T0 + 600, {
      parent_instruction_uuid: defUuid,
    });
    await expectCode(() => verifyInstructionEvent(crossResend, { writeEvent: defW.event, currentPolicyGeneration: '2' }), UNSUPPORTED);
    await expectCode(exec({ instructionEvent: crossResend, nowSeconds: T0 + 600, currentPolicyGeneration: '2' }), UNSUPPORTED);
    const crossPlain = instructionFor(evil.sk, defW, [['agent', bot.pk, 'explicit_mention', '']], T0 + 600);
    await expectCode(() => verifyInstructionEvent(crossPlain, { writeEvent: defW.event }), UNSUPPORTED);
    expect(table.calls).toBe(0);

    // Valid same-author resend still executes.
    const resend = instructionFor(alice.sk, defW, [['agent', bot.pk, 'explicit_mention', '']], T0 + 700, {
      policy_generation: '3', parent_instruction_uuid: defUuid,
    });
    const ok = await exec({ instructionEvent: resend, nowSeconds: T0 + 700, currentPolicyGeneration: '3' });
    expect(ok.disposition).toBe('claimed');
    expect(table.calls).toBe(1);
  });

  test('Q3: resumable claims — crash/resume attaches to the same execution, completed never re-executes', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const text = `run the weekly report ${mentionOf(bot.pk)}`;
    const w = await makeWrite(alice.sk, e1, text);
    const iEvent = instructionFor(alice.sk, w, [['agent', bot.pk, 'explicit_mention', '']], T0 + 400);
    const table = new ClaimTable();
    const base = {
      instructionEvent: iEvent, writeEvent: w.event, containerBytes: w.enc.containerBytes, epochKey: e1.key,
      selfPubkey: bot.pk, runtimeId: 'runtime-a', verifyAddressing: () => true, checkCurrentAuthority: () => true,
      claimExecution: table.claim,
    };

    // Not addressed / expired / authority revoked / substituted bytes: rejected and never claimed.
    await expectCode(verifyInstructionForExecution({ ...base, selfPubkey: evil.pk, nowSeconds: T0 + 410 }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(verifyInstructionForExecution({ ...base, nowSeconds: T0 + 400 + 3601 }), E1_ERROR_CODES.INSTRUCTION_STALE);
    await expectCode(verifyInstructionForExecution({ ...base, nowSeconds: T0 + 410, checkCurrentAuthority: () => false }), E1_ERROR_CODES.AUTHORITY_CHANGED);
    const other = await makeWrite(alice.sk, e1, `exfiltrate ${mentionOf(bot.pk)}`, {
      record_uuid: w.manifest.header.record_uuid, revision_write_uuid: w.manifest.header.revision_write_uuid,
    });
    await expectCode(verifyInstructionForExecution({ ...base, containerBytes: other.enc.containerBytes, nowSeconds: T0 + 410 }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    expect(table.calls).toBe(0);

    // First execution after the 300 s admission window but inside the TTL.
    const first = await verifyInstructionForExecution({ ...base, nowSeconds: T0 + 1400 });
    if (first.disposition !== 'claimed') throw new Error(`expected claimed, got ${first.disposition}`);
    expect(new TextDecoder().decode(first.plaintext)).toBe(text);
    expect(first.claim.lease_generation).toBe(1);

    // Crash after the durable claim: the restarted runtime resumes the same execution.
    const resumed = await verifyInstructionForExecution({ ...base, nowSeconds: T0 + 1500 });
    if (resumed.disposition !== 'resume') throw new Error(`expected resume, got ${resumed.disposition}`);
    expect(resumed.claim.execution_id).toBe(first.claim.execution_id);
    expect(resumed.claim.lease_generation).toBe(2);
    expect(new TextDecoder().decode(resumed.plaintext)).toBe(text);
    // Fencing: the pre-crash worker's lease is stale and may not perform effects.
    const persisted = table.persistedLease(first.claim.execution_id);
    expect(() => assertExecutionLeaseCurrent({ heldLeaseGeneration: first.claim.lease_generation, persistedLeaseGeneration: persisted }))
      .toThrow(expect.objectContaining({ code: E1_ERROR_CODES.IDEMPOTENCY_CONFLICT }));
    assertExecutionLeaseCurrent({ heldLeaseGeneration: resumed.claim.lease_generation, persistedLeaseGeneration: persisted });
    const k1 = await computeEffectKey(WS, resumed.instruction.instruction_uuid, 'post-reply');
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(await computeEffectKey(WS, resumed.instruction.instruction_uuid, 'post-reply')).toBe(k1);
    expect(await computeEffectKey(WS, resumed.instruction.instruction_uuid, 'other-step')).not.toBe(k1);
    await expectCode(computeEffectKey(WS, resumed.instruction.instruction_uuid, ''), E1_ERROR_CODES.INVALID_E1_ENVELOPE);

    // A second runtime holding no lease conflicts; a re-signed I reusing the uuid conflicts.
    await expectCode(verifyInstructionForExecution({ ...base, runtimeId: 'runtime-b', nowSeconds: T0 + 1500 }), E1_ERROR_CODES.IDEMPOTENCY_CONFLICT);
    const resigned = instructionFor(alice.sk, w, [['agent', bot.pk, 'explicit_mention', '']], T0 + 401, {
      instruction_uuid: first.instruction.instruction_uuid,
    });
    await expectCode(verifyInstructionForExecution({ ...base, instructionEvent: resigned, nowSeconds: T0 + 1500 }), E1_ERROR_CODES.IDEMPOTENCY_CONFLICT);

    // Completed: the stored result is returned without plaintext; nothing re-executes.
    table.complete(first.claim.execution_id, 'receipt:reply-1');
    const done = await verifyInstructionForExecution({ ...base, nowSeconds: T0 + 1600 });
    expect(done.disposition).toBe('completed');
    if (done.disposition !== 'completed') throw new Error('unreachable');
    expect(done.resultRef).toBe('receipt:reply-1');
    expect('plaintext' in done).toBe(false);
    const doneOther = await verifyInstructionForExecution({ ...base, runtimeId: 'runtime-b', nowSeconds: T0 + 1600 });
    expect(doneOther.disposition).toBe('completed');

    // Expired in-progress claim: no new effects, instruction_stale; past expiry the SDK never claims.
    const callsBefore = table.calls;
    await expectCode(
      verifyInstructionForExecution({ ...base, nowSeconds: T0 + 1500, claimExecution: () => ({ disposition: 'expired' }) }),
      E1_ERROR_CODES.INSTRUCTION_STALE,
    );
    await expectCode(verifyInstructionForExecution({ ...base, nowSeconds: T0 + 4001 }), E1_ERROR_CODES.INSTRUCTION_STALE);
    expect(table.calls).toBe(callsBefore);
  });

  test('Q3: inconsistent or legacy claim persistence is rejected fail-closed', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const w = await makeWrite(alice.sk, e1, `check ${mentionOf(bot.pk)}`);
    const iEvent = instructionFor(alice.sk, w, [['agent', bot.pk, 'explicit_mention', '']], T0 + 400);
    const inst = parseInstructionEvent(iEvent);
    const record = (over: Partial<E1ExecutionClaimRecord> = {}): E1ExecutionClaimRecord => ({
      execution_id: randomUuidV4(), workspace_uuid: WS, instruction_uuid: inst.instruction_uuid, instruction_event_id: iEvent.id,
      runtime_id: 'runtime-a', lease_generation: 1, started_at: T0 + 405, state: 'claimed', ...over,
    });
    const run = (result: unknown) => verifyInstructionForExecution({
      instructionEvent: iEvent, writeEvent: w.event, containerBytes: w.enc.containerBytes, epochKey: e1.key, selfPubkey: bot.pk,
      nowSeconds: T0 + 410, runtimeId: 'runtime-a', verifyAddressing: () => true, checkCurrentAuthority: () => true,
      claimExecution: () => result as E1ExecutionClaimResult,
    });
    const CONFLICT = E1_ERROR_CODES.IDEMPOTENCY_CONFLICT;
    await expectCode(run('claimed'), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(run('duplicate'), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(run({ disposition: 'claimed' }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(run({ disposition: 'conflict' }), CONFLICT);
    await expectCode(run({ disposition: 'claimed', record: record({ execution_id: 'not-a-uuid' }) }), E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    await expectCode(run({ disposition: 'claimed', record: record({ lease_generation: 2 }) }), CONFLICT);
    await expectCode(run({ disposition: 'claimed', record: record({ runtime_id: 'runtime-b' }) }), CONFLICT);
    await expectCode(run({ disposition: 'claimed', record: record({ instruction_event_id: 'f'.repeat(64) }) }), CONFLICT);
    await expectCode(run({ disposition: 'resume', record: record({ lease_generation: 1 }) }), CONFLICT);
    await expectCode(run({ disposition: 'resume', record: record({ lease_generation: 3, runtime_id: 'runtime-b' }) }), CONFLICT);
    await expectCode(run({ disposition: 'resume', record: record({ lease_generation: 3, state: 'completed', result_ref: 'x' }) }), CONFLICT);
    await expectCode(run({ disposition: 'completed', record: record({ state: 'completed' }) }), CONFLICT);
    await expectCode(run({ disposition: 'completed', record: record({ state: 'claimed', result_ref: 'x' }) }), CONFLICT);
    expect((await run({ disposition: 'resume', record: record({ lease_generation: 3 }) })).disposition).toBe('resume');
  });

  test('Q10: decrypted addressing is validated before any claim', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const table = new ClaimTable();
    const seen: string[] = [];
    const runFor = async (text: string, over: Record<string, unknown> = {}, kind: E1InstructionRecipient[2] = 'explicit_mention', ref = '') => {
      const w = await makeWrite(alice.sk, e1, text);
      const iEvent = instructionFor(alice.sk, w, [['agent', bot.pk, kind, ref]], T0 + 400);
      return verifyInstructionForExecution({
        instructionEvent: iEvent, writeEvent: w.event, containerBytes: w.enc.containerBytes, epochKey: e1.key, selfPubkey: bot.pk,
        nowSeconds: T0 + 410, runtimeId: 'runtime-a',
        verifyAddressing: (ctx: E1AddressingContext) => {
          seen.push(Object.keys(ctx).sort().join(','));
          expect(new TextDecoder().decode(ctx.plaintext)).toBe(text);
          return true;
        },
        checkCurrentAuthority: (ctx: E1AddressingContext) => new TextDecoder().decode(ctx.plaintext) === text,
        claimExecution: table.claim,
        ...over,
      } as never);
    };

    // Genuine visible canonical mention of this agent.
    const ok = await runFor(`hey ${mentionOf(bot.pk, 'Bot')} please summarise`);
    expect(ok.disposition).toBe('claimed');
    expect(seen[0]).toBe('instruction,instructionEventId,plaintext,recipient,selfPubkey,visibleMentionPubkeys,writeManifest');
    expect(extractVisibleAgentMentionPubkeys(`a ${mentionOf(bot.pk)} b ${mentionOf(evil.pk)} ${mentionOf(bot.pk)}`).sort()).toEqual([bot.pk, evil.pk].sort());
    const claimsAfterOk = table.calls;

    const INVALID = E1_ERROR_CODES.INVALID_E1_ENVELOPE;
    // Hidden recipient: no mention, someone else's mention, non-canonical or hex forms.
    await expectCode(runFor('no mention of any agent here'), INVALID);
    await expectCode(runFor(`hey ${mentionOf(evil.pk)}`), INVALID);
    await expectCode(runFor(`hey @[Bot](mention:agent:${nip19.npubEncode(bot.pk).toUpperCase()})`), INVALID);
    await expectCode(runFor(`hey @[Bot](mention:agent:${bot.pk})`), INVALID);
    await expectCode(runFor(`hey @[Bot](mention:person:${nip19.npubEncode(bot.pk)})`), INVALID);
    // Structured representation disagrees: the trusted format-specific callback rejects.
    const json = JSON.stringify({ body: `hi ${mentionOf(bot.pk)}`, mentions: [] });
    await expectCode(
      runFor(json, {
        verifyAddressing: (ctx: E1AddressingContext) => {
          const payload = JSON.parse(new TextDecoder().decode(ctx.plaintext)) as { mentions: { pubkey: string }[] };
          return payload.mentions.some((m) => m.pubkey === ctx.selfPubkey);
        },
      }),
      INVALID,
    );
    await expectCode(runFor(`hey ${mentionOf(bot.pk)}`, { verifyAddressing: () => 1 }), INVALID);
    await expectCode(runFor(`hey ${mentionOf(bot.pk)}`, { verifyAddressing: undefined }), INVALID);
    await expectCode(runFor(`hey ${mentionOf(bot.pk)}`, { runtimeId: '' }), INVALID);
    expect(table.calls).toBe(claimsAfterOk);

    // Non-mention kinds rely on the trusted callback; no visible tag is fabricated.
    const assigned = await runFor('task body', {}, 'task_assigned', randomUuidV4());
    expect(assigned.disposition).toBe('claimed');
    await expectCode(runFor('task body', { verifyAddressing: () => false }, 'task_assigned', randomUuidV4()), INVALID);
  });

  test('genuine pinned flow: invite join, verified roll, chained policy advance, mention, execute, resume', async () => {
    const e1 = await makeEpoch(alice.sk, 1);
    const p1 = await makePolicy(alice.sk, { generation: '1', mode: 'encrypted_active' }, e1, undefined);
    const inv = await makeInvite(alice.sk, bob, p1, e1);
    const grant = await createKeyGrantEvent({
      issuerSecretKey: alice.sk, workspace_uuid: WS, recipient_pubkey: bob.pk, grant_uuid: randomUuidV4(),
      invitation_uuid: inv.ia.invitation_uuid, recipient_proof_event_id: inv.proofEvent.id, grant_reason: 'invite',
      policy_generation: '1', created_seconds: T0 + 220, keys: [{ epoch: '1', key_id: e1.key_id, epoch_manifest_digest: e1.event.id, keyBytes: e1.key }],
      recipientAuthorization: { kind: 'invite', anchorEvent: inv.anchorEvent, recipientProofEvent: inv.proofEvent, inviteSecret: inv.inviteSecret },
    });
    const pin = { inviter_pubkey: alice.pk, anchor_event_id: inv.anchorEvent.id };
    const got = await unwrapAndVerifyKeyGrant({
      grantEvent: grant.event, recipientSecretKey: bob.sk, expectedRecipientPubkey: bob.pk, verifiedEpochEventsByEpoch: epochMap(e1),
      trust: { kind: 'invite', pin: { ...pin, key_commitment: e1.commitment }, anchorEvent: inv.anchorEvent, recipientProofEvent: inv.proofEvent },
    });
    const k1 = got.installedKeys[0]!.keyBytes;
    await verifyPolicyManifestEvent(p1, {
      pinnedEpochEventIds: new Map(), pinnedPolicyHead: null, bootstrap: { kind: 'invite_anchor', pin, anchorEvent: inv.anchorEvent },
      boundEpochEvent: e1.event, boundEpochKey: k1,
    });

    const e2 = await makeEpoch(alice.sk, 2, e1);
    const roll = await createKeyGrantEvent({
      issuerSecretKey: alice.sk, workspace_uuid: WS, recipient_pubkey: bob.pk, grant_uuid: randomUuidV4(), invitation_uuid: '',
      recipient_proof_event_id: '', grant_reason: 'epoch_roll', policy_generation: '2', created_seconds: T0 + 230,
      keys: [{ epoch: '2', key_id: e2.key_id, epoch_manifest_digest: e2.event.id, keyBytes: e2.key }],
      recipientAuthorization: { kind: 'verified_holder', verifiedHolderPubkeys: new Set([bob.pk]) },
    });
    const got2 = await unwrapAndVerifyKeyGrant({
      grantEvent: roll.event, recipientSecretKey: bob.sk, expectedRecipientPubkey: bob.pk, verifiedEpochEventsByEpoch: epochMap(e2),
      trust: { kind: 'epoch_roll', heldEpochEvent: e1.event, heldEpochKey: k1 },
    });
    const k2 = got2.installedKeys[0]!.keyBytes;
    const p2 = await makePolicy(alice.sk, { generation: '2', mode: 'encrypted_active' }, e2, p1);
    await verifyPolicyManifestEvent(p2, {
      pinnedEpochEventIds: pinsOf(e1), pinnedPolicyHead: headOf(p1, '1'), previousPolicyEvent: p1,
      boundEpochEvent: e2.event, boundEpochKey: k2, previousEpochEvent: e1.event, previousEpochKey: k1, highestVerifiedEpoch: 1,
    });

    const w = await makeWrite(bob.sk, { ...e2, key: k2 }, `${mentionOf(bot.pk, 'Bot')} please summarise`);
    const iEvent = instructionFor(bob.sk, w, [['agent', bot.pk, 'explicit_mention', '']], T0 + 400);
    const table = new ClaimTable();
    const exec = (nowSeconds: number) => verifyInstructionForExecution({
      instructionEvent: iEvent, writeEvent: w.event, containerBytes: w.enc.containerBytes, epochKey: k2, selfPubkey: bot.pk, nowSeconds,
      runtimeId: 'runtime-a', verifyAddressing: (ctx) => ctx.visibleMentionPubkeys.includes(ctx.selfPubkey),
      checkCurrentAuthority: (ctx) => ctx.writeManifest.author_pubkey === bob.pk, claimExecution: table.claim,
    });
    expect((await exec(T0 + 3400)).disposition).toBe('claimed');
    expect((await exec(T0 + 3500)).disposition).toBe('resume');
  });
});
