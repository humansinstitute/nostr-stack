import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  E1_ERROR_CODES,
  assertExecutionLeaseCurrent,
  bytesToHex,
  computeCapabilitySetDigest,
  computeContentRequestDigest,
  computeEffectKey,
  computeInstructionRecipientDelta,
  computeInstructionRequestDigest,
  computeKeyCommitment,
  decodeBase64Url,
  decryptE1ChunkedStream,
  decryptE1Content,
  deriveContentKeyAndAad,
  e1DeterministicVectorsOnly,
  encodeJ,
  extractVisibleAgentMentionPubkeys,
  headerToJ,
  hexToBytes,
  parseE1Container,
  parseJ,
  randomUuidV4,
  sha256Hex,
  unwrapAndVerifyKeyGrant,
  verifyDeleteManifestEvent,
  verifyEpochManifestEvent,
  verifyInstructionEvent,
  verifyInstructionForExecution,
  verifyParticipationEvent,
  verifyPolicyManifestEvent,
  verifyRecipientProofAgainstAnchor,
  verifyWriteManifestEvent,
  type E1ExecutionClaimRecord,
  type E1ExecutionClaimRequest,
  type E1ExecutionClaimResult,
} from '../src/crypto/workspace-e1.ts';

const fixturePath = new URL('../docs/contract/fixtures/workspace-encryption-e1-vectors.json', import.meta.url).pathname;
const V = JSON.parse(readFileSync(fixturePath, 'utf8'));

function makeStatefulClaimStore() {
  const records = new Map<string, E1ExecutionClaimRecord>();
  const claimExecution = (req: E1ExecutionClaimRequest): E1ExecutionClaimResult => {
    const key = `${req.workspace_uuid}:${req.instruction_uuid}`;
    const existing = records.get(key);
    if (!existing) {
      const rec: E1ExecutionClaimRecord = {
        execution_id: randomUuidV4(),
        workspace_uuid: req.workspace_uuid,
        instruction_uuid: req.instruction_uuid,
        instruction_event_id: req.instruction_event_id,
        runtime_id: req.runtime_id,
        lease_generation: 1,
        started_at: req.now_seconds,
        state: 'claimed',
      };
      records.set(key, rec);
      return { disposition: 'claimed', record: { ...rec } };
    }
    if (existing.instruction_event_id !== req.instruction_event_id) {
      return { disposition: 'conflict' };
    }
    if (existing.state === 'completed') {
      return { disposition: 'completed', record: { ...existing } };
    }
    if (req.now_seconds > req.expires_seconds) {
      return { disposition: 'expired' };
    }
    if (existing.runtime_id !== req.runtime_id) {
      return { disposition: 'conflict' };
    }
    existing.lease_generation += 1;
    return { disposition: 'resume', record: { ...existing } };
  };
  const markCompleted = (workspaceUuid: string, instructionUuid: string, resultRef: string) => {
    const rec = records.get(`${workspaceUuid}:${instructionUuid}`);
    if (!rec) throw new Error('Missing claim record to complete');
    rec.state = 'completed';
    rec.result_ref = resultRef;
  };
  return { records, claimExecution, markCompleted };
}

describe('workspace-encryption-e1 rev-3 normative vectors (JS/TS fail-closed)', () => {
  test('inline message root: exact H, HKDF key, AAD, ciphertext, B digest, M, I, Q10 addressing, Q3 resumable claim lifecycle, and request digests', async () => {
    const epoch2Key = hexToBytes(V.constants.epoch_2.key_hex);
    const containerBytes = new TextEncoder().encode(V.inline_message_root.container_utf8);
    expect(await sha256Hex(containerBytes)).toBe(V.inline_message_root.content_digest);

    const parsed = parseE1Container(containerBytes, 'record');
    expect(encodeJ(headerToJ(parsed.header))).toBe(V.inline_message_root.header_j);

    const derived = await deriveContentKeyAndAad(epoch2Key, parsed.header);
    expect(bytesToHex(derived.key)).toBe(V.inline_message_root.derived_key_hex);
    expect(new TextDecoder().decode(derived.aad)).toBe(V.inline_message_root.aad_utf8);

    const decrypted = await decryptE1Content({
      epochKey: epoch2Key,
      containerBytes,
      expectedContentDigest: V.inline_message_root.content_digest,
      expectedContext: {
        workspace_uuid: V.constants.workspace_uuid,
        app_namespace: 'flightdeck',
        family: 'message',
        record_uuid: parsed.header.record_uuid,
        revision_write_uuid: parsed.header.revision_write_uuid,
        purpose: 'record',
        channel_uuid: V.constants.channel_uuid,
        thread_uuid: V.constants.thread_uuid,
        scope_uuid: V.constants.scope_uuid,
        parent_family: '',
        parent_record_uuid: '',
        thread_mode: 'root',
      },
    });
    const decodedPlaintext = new TextDecoder().decode(decrypted.plaintext);
    expect(decodedPlaintext).toBe(V.inline_message_root.plaintext_utf8);
    // Q10: canonical visible agent mention tag decodes to BOT_PK
    expect(extractVisibleAgentMentionPubkeys(decodedPlaintext)).toEqual([V.identities.bot.pubkey_hex]);

    // Deterministic re-encryption via fixture-only helper matches exact bytes (M4)
    const reEnc = await e1DeterministicVectorsOnly.encryptE1Content({
      epochKey: epoch2Key,
      header: parsed.header,
      plaintext: decrypted.plaintext,
    });
    expect(new TextDecoder().decode(reEnc.containerBytes)).toBe(V.inline_message_root.container_utf8);

    // Verify M, I, and request digests
    const m = verifyWriteManifestEvent(V.inline_message_root.m_event);
    expect(m.content_digest).toBe(V.inline_message_root.content_digest);
    expect(await computeContentRequestDigest({ manifest: m, mEventId: V.inline_message_root.m_event.id })).toBe(
      V.receipt_digests.content_request_digest,
    );

    const inst = verifyInstructionEvent(V.inline_message_root.i_event, {
      writeEvent: V.inline_message_root.m_event,
      writeManifest: m,
      nowSeconds: V.inline_message_root.i_event.created_at + 10,
    });
    expect(inst.recipients[0]?.[0]).toBe('agent');
    expect(await computeInstructionRequestDigest(V.inline_message_root.m_event.id, V.inline_message_root.i_event.id)).toBe(
      V.receipt_digests.instruction_request_digest,
    );

    // Full receiver-side execution verification (B7 + Q10 + Q3 resumable claim state machine)
    const store = makeStatefulClaimStore();
    const runtimeId = 'autopilot-local-runtime-1';
    let sawPlaintextInAuthority = false;
    let sawVisibleMentions: readonly string[] = [];

    const firstExec = await verifyInstructionForExecution({
      instructionEvent: V.inline_message_root.i_event,
      writeEvent: V.inline_message_root.m_event,
      containerBytes,
      epochKey: epoch2Key,
      selfPubkey: V.identities.bot.pubkey_hex,
      runtimeId,
      nowSeconds: V.inline_message_root.i_event.created_at + 600, // beyond 300s admission, inside 3600s execution TTL
      verifyAddressing: (ctx) => {
        sawVisibleMentions = ctx.visibleMentionPubkeys;
        return ctx.visibleMentionPubkeys.includes(ctx.selfPubkey);
      },
      checkCurrentAuthority: (ctx) => {
        sawPlaintextInAuthority = ctx.plaintext.byteLength > 0;
        return true;
      },
      claimExecution: store.claimExecution,
    });
    expect(firstExec.disposition).toBe('claimed');
    expect(sawPlaintextInAuthority).toBe(true);
    expect(sawVisibleMentions).toEqual([V.identities.bot.pubkey_hex]);
    if (firstExec.disposition !== 'claimed') throw new Error('expected claimed');
    expect(firstExec.claim.lease_generation).toBe(1);
    expect(new TextDecoder().decode(firstExec.plaintext)).toBe(V.inline_message_root.plaintext_utf8);

    // Q3: post-crash retry by SAME runtime within TTL resumes the exact execution_id with incremented lease_generation
    const resumed = await verifyInstructionForExecution({
      instructionEvent: V.inline_message_root.i_event,
      writeEvent: V.inline_message_root.m_event,
      containerBytes,
      epochKey: epoch2Key,
      selfPubkey: V.identities.bot.pubkey_hex,
      runtimeId,
      nowSeconds: V.inline_message_root.i_event.created_at + 900,
      verifyAddressing: (ctx) => ctx.visibleMentionPubkeys.includes(ctx.selfPubkey),
      checkCurrentAuthority: () => true,
      claimExecution: store.claimExecution,
    });
    expect(resumed.disposition).toBe('resume');
    if (resumed.disposition !== 'resume') throw new Error('expected resume');
    expect(resumed.claim.execution_id).toBe(firstExec.claim.execution_id);
    expect(resumed.claim.lease_generation).toBe(2);
    expect(new TextDecoder().decode(resumed.plaintext)).toBe(V.inline_message_root.plaintext_utf8);

    // Q3: effect key determinism & lease fencing check (stale worker gen 1 refused; current gen 2 allowed)
    const effectKeyA = await computeEffectKey(V.constants.workspace_uuid, inst.instruction_uuid, 'reply-message');
    const effectKeyB = await computeEffectKey(V.constants.workspace_uuid, inst.instruction_uuid, 'reply-message');
    expect(effectKeyA).toBe(effectKeyB);
    expect(effectKeyA).toMatch(/^[0-9a-f]{64}$/);
    expect(() =>
      assertExecutionLeaseCurrent({ heldLeaseGeneration: 2, persistedLeaseGeneration: resumed.claim.lease_generation }),
    ).not.toThrow();
    expect(() =>
      assertExecutionLeaseCurrent({ heldLeaseGeneration: 1, persistedLeaseGeneration: resumed.claim.lease_generation }),
    ).toThrow(/Stale execution lease/);

    // Q3: a SECOND runtime attempting to claim the in-progress instruction hits conflict -> idempotency_conflict
    await expect(
      verifyInstructionForExecution({
        instructionEvent: V.inline_message_root.i_event,
        writeEvent: V.inline_message_root.m_event,
        containerBytes,
        epochKey: epoch2Key,
        selfPubkey: V.identities.bot.pubkey_hex,
        runtimeId: 'autopilot-local-runtime-2',
        nowSeconds: V.inline_message_root.i_event.created_at + 905,
        verifyAddressing: (ctx) => ctx.visibleMentionPubkeys.includes(ctx.selfPubkey),
        checkCurrentAuthority: () => true,
        claimExecution: store.claimExecution,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.IDEMPOTENCY_CONFLICT });

    // Q3: after completion, re-delivery returns disposition='completed' with stored resultRef and NO plaintext
    store.markCompleted(V.constants.workspace_uuid, inst.instruction_uuid, 'receipt:reply-msg-001');
    const completed = await verifyInstructionForExecution({
      instructionEvent: V.inline_message_root.i_event,
      writeEvent: V.inline_message_root.m_event,
      containerBytes,
      epochKey: epoch2Key,
      selfPubkey: V.identities.bot.pubkey_hex,
      runtimeId,
      nowSeconds: V.inline_message_root.i_event.created_at + 910,
      verifyAddressing: (ctx) => ctx.visibleMentionPubkeys.includes(ctx.selfPubkey),
      checkCurrentAuthority: () => true,
      claimExecution: store.claimExecution,
    });
    expect(completed.disposition).toBe('completed');
    if (completed.disposition !== 'completed') throw new Error('expected completed');
    expect(completed.resultRef).toBe('receipt:reply-msg-001');
    expect('plaintext' in completed).toBe(false);

    // Q3: runtime callback returning 'expired' maps to 409 instruction_stale
    await expect(
      verifyInstructionForExecution({
        instructionEvent: V.inline_message_root.i_event,
        writeEvent: V.inline_message_root.m_event,
        containerBytes,
        epochKey: epoch2Key,
        selfPubkey: V.identities.bot.pubkey_hex,
        runtimeId,
        nowSeconds: V.inline_message_root.i_event.created_at + 915,
        verifyAddressing: (ctx) => ctx.visibleMentionPubkeys.includes(ctx.selfPubkey),
        checkCurrentAuthority: () => true,
        claimExecution: () => ({ disposition: 'expired' }),
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.INSTRUCTION_STALE });

    // Edit delta key (Neon R-1): changing address_kind/ref for same agent produces empty delta
    const deltaSameAgent = computeInstructionRecipientDelta(
      [['agent', V.identities.bot.pubkey_hex, 'explicit_mention', '']],
      [['agent', V.identities.bot.pubkey_hex, 'inherited_thread', inst.instruction_uuid]],
    );
    expect(deltaSameAgent).toEqual([]);
  });

  test('unthreaded empty plaintext, standalone thread (Opus N2), binary doc-body (NSTKE1B!), delete (Opus F7), PA, same-author resend control & blocked scheduled structure (Opus Q2)', async () => {
    const epoch2Key = hexToBytes(V.constants.epoch_2.key_hex);

    // Unthreaded empty plaintext
    const emptyBytes = new TextEncoder().encode(V.inline_message_unthreaded.container_utf8);
    const emptyParsed = parseE1Container(emptyBytes, 'record');
    const emptyDec = await decryptE1Content({
      epochKey: epoch2Key,
      containerBytes: emptyBytes,
      expectedContentDigest: V.inline_message_unthreaded.content_digest,
      expectedContext: {
        workspace_uuid: V.constants.workspace_uuid,
        app_namespace: 'flightdeck',
        family: 'message',
        record_uuid: emptyParsed.header.record_uuid,
        revision_write_uuid: emptyParsed.header.revision_write_uuid,
        purpose: 'record',
        channel_uuid: V.constants.channel_uuid,
        thread_uuid: '',
        scope_uuid: V.constants.scope_uuid,
        parent_family: '',
        parent_record_uuid: '',
        thread_mode: 'none',
      },
    });
    expect(emptyDec.plaintext.byteLength).toBe(0);

    // Standalone thread root (Opus N2 — structure-only until route/client qualified)
    const threadM = verifyWriteManifestEvent(V.standalone_thread_root.m_event);
    expect(threadM.header.family).toBe('thread');
    expect(threadM.header.parent_family).toBe('message');
    const threadDec = await decryptE1Content({
      epochKey: epoch2Key,
      containerBytes: new TextEncoder().encode(V.standalone_thread_root.container_utf8),
      expectedContentDigest: V.standalone_thread_root.content_digest,
      expectedContext: {
        workspace_uuid: V.constants.workspace_uuid,
        app_namespace: 'flightdeck',
        family: 'thread',
        record_uuid: threadM.header.record_uuid,
        revision_write_uuid: threadM.header.revision_write_uuid,
        purpose: 'record',
        channel_uuid: V.constants.channel_uuid,
        thread_uuid: threadM.header.thread_uuid,
        scope_uuid: V.constants.scope_uuid,
        parent_family: 'message',
        parent_record_uuid: threadM.header.parent_record_uuid,
        thread_mode: 'root',
      },
    });
    expect(new TextDecoder().decode(threadDec.plaintext)).toBe(V.standalone_thread_root.plaintext_utf8);

    // Binary doc-body (NSTKE1B!)
    const docBytes = decodeBase64Url(V.binary_doc_body.container_b64url);
    expect(await sha256Hex(docBytes)).toBe(V.binary_doc_body.content_digest);
    const docParsed = parseE1Container(docBytes, 'doc-body');
    const docDec = await decryptE1Content({
      epochKey: epoch2Key,
      containerBytes: docBytes,
      expectedContentDigest: V.binary_doc_body.content_digest,
      expectedContext: {
        workspace_uuid: V.constants.workspace_uuid,
        app_namespace: 'flightdeck',
        family: 'document',
        record_uuid: docParsed.header.record_uuid,
        revision_write_uuid: docParsed.header.revision_write_uuid,
        purpose: 'doc-body',
        channel_uuid: V.constants.channel_uuid,
        thread_uuid: '',
        scope_uuid: V.constants.scope_uuid,
        parent_family: '',
        parent_record_uuid: '',
        thread_mode: 'none',
      },
    });
    expect(new TextDecoder().decode(docDec.plaintext)).toBe(V.binary_doc_body.plaintext_utf8);

    // Moderator delete (Opus F7)
    const del = verifyDeleteManifestEvent(V.delete_moderator.d_event);
    expect(del.actor_pubkey).toBe(V.identities.moderator.pubkey_hex);

    // Participation binding PA (Neon R-1)
    const pa = verifyParticipationEvent(V.participation_dm_binding.pa_event);
    expect(pa.binding_kind).toBe('direct_message');

    // Positive control: same-author resend after instruction_stale (M.H[11]=4 <= I[17]=5 <= current=6)
    const resendI = verifyInstructionEvent(V.instruction_same_author_resend.resend_i_event, {
      writeEvent: V.instruction_same_author_resend.write_event,
      currentPolicyGeneration: V.instruction_same_author_resend.current_policy_generation,
    });
    expect(resendI.author_pubkey).toBe(V.identities.alice.pubkey_hex);
    expect(resendI.policy_generation).toBe('5');
    expect(resendI.trigger_revision).toBe('');

    // Q2 first local pilot: preserved future ENC-09 scheduled-run structure MUST fail closed with 409 unsupported_crypto_capability
    expect(V.scheduled_run_future_enc09_structure.status).toBe('blocked_until_enc09');
    expect(() =>
      verifyInstructionEvent(V.scheduled_run_future_enc09_structure.scheduled_run_i_event, {
        writeEvent: V.scheduled_run_future_enc09_structure.definition_m_event,
      }),
    ).toThrow(expect.objectContaining({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY }));
    expect(() =>
      verifyInstructionEvent(V.scheduled_run_future_enc09_structure.scheduled_run_i_event, {
        writeEvent: V.scheduled_run_future_enc09_structure.definition_m_event,
        allowScheduledBotMismatch: true as never,
      }),
    ).toThrow(expect.objectContaining({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY }));
  });

  test('epochs, post-join continuity (Neon R-4), pinned policies (Q1/Q8), and compromise fence/roll (Opus F1/F10)', async () => {
    const k1 = hexToBytes(V.constants.epoch_1.key_hex);
    const k2 = hexToBytes(V.constants.epoch_2.key_hex);
    const k3 = hexToBytes(V.constants.epoch_3.key_hex);

    expect(await computeCapabilitySetDigest(V.capabilities.rows)).toBe(V.capabilities.digest);
    // Verify scheduled_run, file, thread, native-ios, native-android, wmcloud are explicitly blocked in capability matrix
    const blockedCaps = (V.capabilities.rows as string[][]).filter((r) => r[5] === 'blocked');
    expect(blockedCaps.some((r) => r[1] === 'scheduled_run')).toBe(true);
    expect(blockedCaps.some((r) => r[0] === 'native-ios')).toBe(true);
    expect(blockedCaps.some((r) => r[0] === 'native-android')).toBe(true);
    expect(blockedCaps.some((r) => r[0] === 'wmcloud')).toBe(true);

    expect(await computeKeyCommitment(k1, V.constants.workspace_uuid, '1', V.constants.epoch_1.key_id)).toBe(
      V.constants.epoch_1.key_commitment,
    );
    expect(await computeKeyCommitment(k2, V.constants.workspace_uuid, '2', V.constants.epoch_2.key_id)).toBe(
      V.constants.epoch_2.key_commitment,
    );
    expect(await computeKeyCommitment(k3, V.constants.workspace_uuid, '3', V.constants.epoch_3.key_id)).toBe(
      V.constants.epoch_3.key_commitment,
    );

    const e1 = await verifyEpochManifestEvent(V.epochs.epoch_1_event, { epochKey: k1 });
    const e2 = await verifyEpochManifestEvent(V.epochs.epoch_2_event, {
      previousEpochEvent: V.epochs.epoch_1_event,
      previousEpochKey: k1,
      epochKey: k2,
    });
    // Neon R-4: Verify E(3) issued by Bob using ONLY E(2) + K2 (without needing E(1) or K1)
    const e3 = await verifyEpochManifestEvent(V.epoch_post_join_continuity.next_epoch_event, {
      previousEpochEvent: V.epoch_post_join_continuity.anchor_epoch_event,
      previousEpochKey: hexToBytes(V.epoch_post_join_continuity.anchor_epoch_key_hex),
      epochKey: k3,
    });
    expect(e1.epoch).toBe('1');
    expect(e2.epoch).toBe('2');
    expect(e3.issuer_pubkey).toBe(V.epoch_post_join_continuity.roller_pubkey);

    // Standalone standard genesis control (Opus C1): valid ONLY for standard workspaces (bootstrap + re-verify)
    const stdGenesis = await verifyPolicyManifestEvent(V.policies.standalone_standard_genesis, {
      pinnedEpochEventIds: new Map(),
      pinnedPolicyHead: null,
      bootstrap: { kind: 'explicit_pin', policyEventId: V.policies.standalone_standard_genesis.id, epochEventId: '' },
    });
    expect(stdGenesis.mode).toBe('standard');
    expect(stdGenesis.generation).toBe('1');
    const stdReverify = await verifyPolicyManifestEvent(V.policies.standalone_standard_genesis, {
      pinnedEpochEventIds: new Map(),
      pinnedPolicyHead: { generation: '1', id: V.policies.standalone_standard_genesis.id },
    });
    expect(stdReverify.mode).toBe('standard');

    // Greenfield encrypted policy chain (Opus C1/Q1/Q8):
    // P1 pinned encrypted genesis -> P2 benign same-epoch update -> P3 compromise fence -> P4 compromise roll
    const pinnedEpochs = new Map<string, string>();
    const p1 = await verifyPolicyManifestEvent(V.policies.p1_encrypted_genesis, {
      pinnedEpochEventIds: pinnedEpochs,
      pinnedPolicyHead: null,
      bootstrap: {
        kind: 'explicit_pin',
        policyEventId: V.policies.p1_encrypted_genesis.id,
        epochEventId: V.epochs.epoch_1_event.id,
      },
      boundEpochEvent: V.epochs.epoch_1_event,
      boundEpochKey: k1,
    });
    expect(p1.mode).toBe('encrypted_active');
    expect(p1.generation).toBe('1');
    expect(p1.active_epoch).toBe('1');
    pinnedEpochs.set('1', V.epochs.epoch_1_event.id);
    let head = { generation: p1.generation, id: V.policies.p1_encrypted_genesis.id };

    const p2 = await verifyPolicyManifestEvent(V.policies.p2_same_epoch_policy_update, {
      pinnedEpochEventIds: pinnedEpochs,
      pinnedPolicyHead: head,
      previousPolicyEvent: V.policies.p1_encrypted_genesis,
      boundEpochEvent: V.epochs.epoch_1_event,
      boundEpochKey: k1,
      highestVerifiedEpoch: 1,
    });
    expect(p2.mode).toBe('encrypted_active');
    expect(p2.generation).toBe('2');
    expect(p2.active_epoch).toBe('1');
    head = { generation: p2.generation, id: V.policies.p2_same_epoch_policy_update.id };

    const p3 = await verifyPolicyManifestEvent(V.policies.p3_compromise_fence, {
      pinnedEpochEventIds: pinnedEpochs,
      pinnedPolicyHead: head,
      previousPolicyEvent: V.policies.p2_same_epoch_policy_update,
      boundEpochEvent: V.epochs.epoch_1_event,
      boundEpochKey: k1,
      highestVerifiedEpoch: 1,
    });
    expect(p3.compromise_fence).toBe('fenced');
    head = { generation: p3.generation, id: V.policies.p3_compromise_fence.id };

    const p4 = await verifyPolicyManifestEvent(V.policies.p4_compromise_roll, {
      pinnedEpochEventIds: pinnedEpochs,
      pinnedPolicyHead: head,
      previousPolicyEvent: V.policies.p3_compromise_fence,
      boundEpochEvent: V.epochs.epoch_2_event,
      boundEpochKey: k2,
      previousEpochEvent: V.epochs.epoch_1_event,
      previousEpochKey: k1,
      highestVerifiedEpoch: 1,
    });
    expect(p4.compromise_fence).toBe('rolled');
  });

  test('two-way invites (Opus N1/B3, Neon R-3) and multi-epoch historical key bag grant (Opus F2)', async () => {
    const inviteSecret = hexToBytes(V.constants.invite_secret_hex);
    const known = await verifyRecipientProofAgainstAnchor({
      anchorEvent: V.invites.known_oob.anchor_event,
      proofEvent: V.invites.known_oob.proof_event,
      inviteSecret,
      nowSeconds: V.invites.known_oob.proof_event.created_at + 5,
    });
    expect(known.proof.oob_binding_mac).toBe(V.invites.known_oob.oob_binding_mac);

    const open = await verifyRecipientProofAgainstAnchor({
      anchorEvent: V.invite_open_onboarding.anchor_event,
      proofEvent: V.invite_open_onboarding.proof_event,
      confirmedRecipientPubkey: V.invite_open_onboarding.confirmed_recipient_pubkey,
      nowSeconds: V.invite_open_onboarding.proof_event.created_at + 5,
    });
    expect(open.anchor.anchor_mode).toBe('open_onboarding');

    const verifiedEpochs = new Map<string, typeof V.epochs.epoch_1_event>([
      ['1', V.epochs.epoch_1_event],
      ['2', V.epochs.epoch_2_event],
    ]);
    const unwrapped = await unwrapAndVerifyKeyGrant({
      grantEvent: V.grants.invite_history_bag.grant_event,
      recipientSecretKey: hexToBytes(V.identities.bob.sk_hex),
      expectedRecipientPubkey: V.identities.bob.pubkey_hex,
      verifiedEpochEventsByEpoch: verifiedEpochs,
      trust: {
        kind: 'invite',
        pin: {
          inviter_pubkey: V.invites.known_oob.oob_token.inviter_pubkey,
          anchor_event_id: V.invites.known_oob.oob_token.anchor_event_id,
          key_commitment: V.invites.known_oob.oob_token.key_commitment,
        },
        anchorEvent: V.invites.known_oob.anchor_event,
        recipientProofEvent: V.invites.known_oob.proof_event,
      },
    });
    expect(unwrapped.installedKeys.length).toBe(2);
    expect(bytesToHex(unwrapped.installedKeys[0]!.keyBytes)).toBe(V.constants.epoch_1.key_hex);
    expect(bytesToHex(unwrapped.installedKeys[1]!.keyBytes)).toBe(V.constants.epoch_2.key_hex);
  });

  test('shared media E1-chunk stream (NSTKE1C!) full + range decrypt with optional chunkDigests (M5)', async () => {
    const epoch2Key = hexToBytes(V.constants.epoch_2.key_hex);
    const plain = new Uint8Array(65_536 + 100);
    for (let i = 0; i < plain.length; i++) plain[i] = (i * 31 + 17) & 0xff;

    const enc = await e1DeterministicVectorsOnly.encryptE1ChunkedStream({
      epochKey: epoch2Key,
      workspace_uuid: V.media_chunk_stream_2chunks.manifest.workspace_uuid,
      file_uuid: V.media_chunk_stream_2chunks.manifest.file_uuid,
      immutable_version_uuid: V.media_chunk_stream_2chunks.manifest.immutable_version_uuid,
      epoch: V.media_chunk_stream_2chunks.manifest.epoch,
      key_id: V.media_chunk_stream_2chunks.manifest.key_id,
      policy_generation: V.media_chunk_stream_2chunks.manifest.policy_generation,
      plaintext: plain,
      chunkSizeBytes: 65_536,
      fileSalt: V.media_chunk_stream_2chunks.manifest.file_salt,
    });
    expect(enc.streamDigest).toBe(V.media_chunk_stream_2chunks.stream_digest);
    expect(enc.chunkDigests).toEqual(V.media_chunk_stream_2chunks.chunk_digests);
    expect(encodeJ(enc.manifestJ)).toBe(V.media_chunk_stream_2chunks.manifest_j);

    // Full decrypt
    const full = await decryptE1ChunkedStream({
      epochKey: epoch2Key,
      manifest: enc.manifest,
      streamBytes: enc.streamBytes,
    });
    expect(await sha256Hex(full)).toBe(V.media_chunk_stream_2chunks.plaintext_sha256);

    // Range decrypt chunk 1 only (with explicit chunkDigests)
    const chunk1 = await decryptE1ChunkedStream({
      epochKey: epoch2Key,
      manifest: enc.manifest,
      streamBytes: enc.streamBytes,
      chunkIndexRange: { startIndex: 1, endIndexInclusive: 1 },
      chunkDigests: enc.chunkDigests,
    });
    expect(await sha256Hex(chunk1)).toBe(V.media_chunk_stream_2chunks.chunk_1_plaintext_sha256);
  });

  test('ALL 32 named_negatives reject fail-closed (Opus B1-B8, R1-R4/Q1/Q2/Q8/Q10/C1, M5, Neon R-1..R-5)', async () => {
    const N = V.named_negatives;
    const k1 = hexToBytes(V.constants.epoch_1.key_hex);
    const k2 = hexToBytes(V.constants.epoch_2.key_hex);
    const pinsE1E2 = new Map<string, string>([
      ['1', V.epochs.epoch_1_event.id],
      ['2', V.epochs.epoch_2_event.id],
    ]);
    let checked = 0;

    // 1. neg_wrong_kind
    expect(() => verifyWriteManifestEvent(N.neg_wrong_kind.event)).toThrow();
    checked++;

    // 2. neg_extra_tag
    expect(() => verifyWriteManifestEvent(N.neg_extra_tag.event)).toThrow();
    checked++;

    // 3. neg_label_mismatch
    expect(() => verifyWriteManifestEvent(N.neg_label_mismatch.event)).toThrow();
    checked++;

    // 4. neg_write_delete_op
    expect(() => verifyWriteManifestEvent(N.neg_write_delete_op.event)).toThrow();
    checked++;

    // 5. neg_thread_mode_mismatch
    expect(() => verifyWriteManifestEvent(N.neg_thread_mode_mismatch.event)).toThrow();
    checked++;

    // 6. neg_unsorted_attachment_refs
    expect(() => verifyWriteManifestEvent(N.neg_unsorted_attachment_refs.event)).toThrow();
    checked++;

    // 7. neg_person_in_instruction
    expect(() =>
      verifyInstructionEvent(N.neg_person_in_instruction.event, { writeEvent: V.inline_message_root.m_event }),
    ).toThrow();
    checked++;

    // 8. neg_instruction_policy_gen_mismatch
    expect(() =>
      verifyInstructionEvent(N.neg_instruction_policy_gen_mismatch.event, {
        writeEvent: N.neg_instruction_policy_gen_mismatch.write_event,
      }),
    ).toThrow();
    checked++;

    // 9. neg_scheduled_unbound_mismatch -> 409 unsupported_crypto_capability (Q2 blocked)
    expect(() =>
      verifyInstructionEvent(N.neg_scheduled_unbound_mismatch.event, {
        writeEvent: N.neg_scheduled_unbound_mismatch.write_event,
      }),
    ).toThrow(expect.objectContaining({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY }));
    checked++;

    // 10. neg_epoch_bad_prev_proof
    await expect(
      verifyEpochManifestEvent(N.neg_epoch_bad_prev_proof.event, {
        previousEpochEvent: N.neg_epoch_bad_prev_proof.previous_epoch_event,
        previousEpochKey: k1,
      }),
    ).rejects.toThrow();
    checked++;

    // 11. neg_policy_bad_active_proof (mutated P2 over pinned encrypted genesis P1)
    await expect(
      verifyPolicyManifestEvent(N.neg_policy_bad_active_proof.event, {
        pinnedEpochEventIds: new Map([['1', V.epochs.epoch_1_event.id]]),
        pinnedPolicyHead: { generation: '1', id: N.neg_policy_bad_active_proof.previous_policy_event.id },
        previousPolicyEvent: N.neg_policy_bad_active_proof.previous_policy_event,
        boundEpochEvent: V.epochs.epoch_1_event,
        boundEpochKey: k1,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE });
    checked++;

    // 12. neg_policy_epoch_rollback (Opus B1)
    await expect(
      verifyPolicyManifestEvent(N.neg_policy_epoch_rollback.event, {
        pinnedEpochEventIds: pinsE1E2,
        pinnedPolicyHead: { generation: '4', id: N.neg_policy_epoch_rollback.previous_policy_event.id },
        previousPolicyEvent: N.neg_policy_epoch_rollback.previous_policy_event,
        boundEpochEvent: N.neg_policy_epoch_rollback.bound_epoch_event,
        boundEpochKey: k1,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.STALE_EPOCH });
    checked++;

    // 13. neg_policy_forged_downgrade (Opus B2 — both empty-proof AND outgoing-key-signed rejected!)
    await expect(
      verifyPolicyManifestEvent(N.neg_policy_forged_downgrade.empty_proof_event, {
        pinnedEpochEventIds: pinsE1E2,
        pinnedPolicyHead: { generation: '4', id: N.neg_policy_forged_downgrade.previous_policy_event.id },
        previousPolicyEvent: N.neg_policy_forged_downgrade.previous_policy_event,
        boundEpochEvent: N.neg_policy_forged_downgrade.bound_epoch_event,
        boundEpochKey: k2,
      }),
    ).rejects.toThrow();
    await expect(
      verifyPolicyManifestEvent(N.neg_policy_forged_downgrade.outgoing_key_event, {
        pinnedEpochEventIds: pinsE1E2,
        pinnedPolicyHead: { generation: '4', id: N.neg_policy_forged_downgrade.previous_policy_event.id },
        previousPolicyEvent: N.neg_policy_forged_downgrade.previous_policy_event,
        boundEpochEvent: N.neg_policy_forged_downgrade.bound_epoch_event,
        boundEpochKey: k2,
      }),
    ).rejects.toThrow();
    checked++;

    // 14. neg_host_substituted_recipient (Opus N1)
    await expect(
      verifyRecipientProofAgainstAnchor({
        anchorEvent: N.neg_host_substituted_recipient.anchor_event,
        proofEvent: N.neg_host_substituted_recipient.evil_proof_event,
        inviteSecret: hexToBytes(V.constants.invite_secret_hex),
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.RECIPIENT_UNVERIFIED });
    checked++;

    // 15. neg_host_impersonates_inviter (Opus B3)
    await expect(
      unwrapAndVerifyKeyGrant({
        grantEvent: N.neg_host_impersonates_inviter.fake_grant_event,
        recipientSecretKey: hexToBytes(V.identities.bob.sk_hex),
        expectedRecipientPubkey: V.identities.bob.pubkey_hex,
        verifiedEpochEventsByEpoch: new Map([['1', N.neg_host_impersonates_inviter.fake_epoch_event]]),
        trust: {
          kind: 'invite',
          pin: {
            inviter_pubkey: N.neg_host_impersonates_inviter.expected_oob_inviter_pubkey,
            anchor_event_id: V.invites.known_oob.anchor_event.id,
            key_commitment: N.neg_host_impersonates_inviter.expected_oob_key_commitment,
          },
          anchorEvent: V.invites.known_oob.anchor_event,
          recipientProofEvent: V.invites.known_oob.proof_event,
        },
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.RECIPIENT_UNVERIFIED });
    checked++;

    // 16. neg_grant_key_equivocation (Opus F2)
    await expect(
      unwrapAndVerifyKeyGrant({
        grantEvent: N.neg_grant_key_equivocation.grant_event,
        decryptNip44: () => N.neg_grant_key_equivocation.tampered_inner_plaintext_j,
        expectedRecipientPubkey: V.identities.bob.pubkey_hex,
        verifiedEpochEventsByEpoch: new Map([
          ['1', V.epochs.epoch_1_event],
          ['2', V.epochs.epoch_2_event],
        ]),
        trust: {
          kind: 'invite',
          pin: {
            inviter_pubkey: V.invites.known_oob.oob_token.inviter_pubkey,
            anchor_event_id: V.invites.known_oob.oob_token.anchor_event_id,
            key_commitment: V.invites.known_oob.oob_token.key_commitment,
          },
          anchorEvent: V.invites.known_oob.anchor_event,
          recipientProofEvent: V.invites.known_oob.proof_event,
        },
      }),
    ).rejects.toThrow();
    checked++;

    // 17. neg_thread_rebinding (Opus N2)
    const threadM = verifyWriteManifestEvent(V.standalone_thread_root.m_event);
    await expect(
      decryptE1Content({
        epochKey: k2,
        containerBytes: new TextEncoder().encode(V.standalone_thread_root.container_utf8),
        expectedContentDigest: V.standalone_thread_root.content_digest,
        expectedContext: {
          workspace_uuid: V.constants.workspace_uuid,
          app_namespace: 'flightdeck',
          family: 'thread',
          record_uuid: threadM.header.record_uuid,
          revision_write_uuid: threadM.header.revision_write_uuid,
          purpose: 'record',
          channel_uuid: V.constants.channel_uuid,
          thread_uuid: threadM.header.thread_uuid,
          scope_uuid: V.constants.scope_uuid,
          parent_family: 'message',
          parent_record_uuid: N.neg_thread_rebinding.wrong_parent_record_uuid,
          thread_mode: 'root',
        },
      }),
    ).rejects.toThrow();
    checked++;

    // 18. neg_tampered_ciphertext_bit (Opus F11)
    const docBytes = decodeBase64Url(V.binary_doc_body.container_b64url);
    const docParsed = parseE1Container(docBytes, 'doc-body');
    const tamperedDocBytes = decodeBase64Url(N.neg_tampered_ciphertext_bit.container_b64url);
    await expect(
      decryptE1Content({
        epochKey: k2,
        containerBytes: tamperedDocBytes,
        expectedContentDigest: await sha256Hex(tamperedDocBytes),
        expectedContext: {
          workspace_uuid: V.constants.workspace_uuid,
          app_namespace: 'flightdeck',
          family: 'document',
          record_uuid: docParsed.header.record_uuid,
          revision_write_uuid: docParsed.header.revision_write_uuid,
          purpose: 'doc-body',
          channel_uuid: V.constants.channel_uuid,
          thread_uuid: '',
          scope_uuid: V.constants.scope_uuid,
          parent_family: '',
          parent_record_uuid: '',
          thread_mode: 'none',
        },
      }),
    ).rejects.toThrow();
    checked++;

    // 19. neg_wrong_workspace_context (Opus F11)
    await expect(
      decryptE1Content({
        epochKey: k2,
        containerBytes: docBytes,
        expectedContentDigest: V.binary_doc_body.content_digest,
        expectedContext: {
          workspace_uuid: N.neg_wrong_workspace_context.wrong_workspace_uuid,
          app_namespace: 'flightdeck',
          family: 'document',
          record_uuid: docParsed.header.record_uuid,
          revision_write_uuid: docParsed.header.revision_write_uuid,
          purpose: 'doc-body',
          channel_uuid: V.constants.channel_uuid,
          thread_uuid: '',
          scope_uuid: V.constants.scope_uuid,
          parent_family: '',
          parent_record_uuid: '',
          thread_mode: 'none',
        },
      }),
    ).rejects.toThrow();
    checked++;

    // 20. neg_trailing_bytes (Opus F11)
    const trailingDocBytes = decodeBase64Url(N.neg_trailing_bytes.container_b64url);
    await expect(
      decryptE1Content({
        epochKey: k2,
        containerBytes: trailingDocBytes,
        expectedContentDigest: await sha256Hex(trailingDocBytes),
        expectedContext: {
          workspace_uuid: V.constants.workspace_uuid,
          app_namespace: 'flightdeck',
          family: 'document',
          record_uuid: docParsed.header.record_uuid,
          revision_write_uuid: docParsed.header.revision_write_uuid,
          purpose: 'doc-body',
          channel_uuid: V.constants.channel_uuid,
          thread_uuid: '',
          scope_uuid: V.constants.scope_uuid,
          parent_family: '',
          parent_record_uuid: '',
          thread_mode: 'none',
        },
      }),
    ).rejects.toThrow();
    checked++;

    // 21. neg_noncanonical_b64url
    for (const bad of N.neg_noncanonical_b64url.samples) {
      expect(() => decodeBase64Url(bad)).toThrow();
    }
    checked++;

    // 22. neg_json_escape
    for (const bad of N.neg_json_escape.samples) {
      expect(() => parseJ(bad)).toThrow();
    }
    checked++;

    // 23-25. neg_chunk_reorder, neg_chunk_truncate, neg_chunk_bad_range (Opus M5)
    const plain = new Uint8Array(65_536 + 100);
    for (let i = 0; i < plain.length; i++) plain[i] = (i * 31 + 17) & 0xff;
    const chunkEnc = await e1DeterministicVectorsOnly.encryptE1ChunkedStream({
      epochKey: k2,
      workspace_uuid: V.media_chunk_stream_2chunks.manifest.workspace_uuid,
      file_uuid: V.media_chunk_stream_2chunks.manifest.file_uuid,
      immutable_version_uuid: V.media_chunk_stream_2chunks.manifest.immutable_version_uuid,
      epoch: V.media_chunk_stream_2chunks.manifest.epoch,
      key_id: V.media_chunk_stream_2chunks.manifest.key_id,
      policy_generation: V.media_chunk_stream_2chunks.manifest.policy_generation,
      plaintext: plain,
      chunkSizeBytes: 65_536,
      fileSalt: V.media_chunk_stream_2chunks.manifest.file_salt,
    });
    const tamperedStream = new Uint8Array(chunkEnc.streamBytes);
    tamperedStream[tamperedStream.byteLength - 1] ^= 0x01;
    await expect(
      decryptE1ChunkedStream({ epochKey: k2, manifest: chunkEnc.manifest, streamBytes: tamperedStream }),
    ).rejects.toThrow();
    checked++;

    await expect(
      decryptE1ChunkedStream({
        epochKey: k2,
        manifest: chunkEnc.manifest,
        streamBytes: chunkEnc.streamBytes.subarray(0, chunkEnc.streamBytes.byteLength - 1),
      }),
    ).rejects.toThrow();
    checked++;

    for (const badRange of N.neg_chunk_bad_range.invalid_ranges) {
      await expect(
        decryptE1ChunkedStream({
          epochKey: k2,
          manifest: chunkEnc.manifest,
          streamBytes: chunkEnc.streamBytes,
          chunkIndexRange: badRange,
        }),
      ).rejects.toThrow();
    }
    checked++;

    // 26. neg_policy_unchained_epoch_advance (Opus R3 / Q1)
    await expect(
      verifyPolicyManifestEvent(N.neg_policy_unchained_epoch_advance.event, {
        pinnedEpochEventIds: pinsE1E2,
        pinnedPolicyHead: { generation: '4', id: N.neg_policy_unchained_epoch_advance.previous_policy_event.id },
        previousPolicyEvent: N.neg_policy_unchained_epoch_advance.previous_policy_event,
        boundEpochEvent: N.neg_policy_unchained_epoch_advance.bound_epoch_event,
        boundEpochKey: hexToBytes(N.neg_policy_unchained_epoch_advance.bound_epoch_key_hex),
        previousEpochEvent: N.neg_policy_unchained_epoch_advance.previous_epoch_event,
        previousEpochKey: k2,
        highestVerifiedEpoch: 2,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE });
    checked++;

    // 27. neg_policy_competing_genesis_fork (Opus R3 / Q8 / M2)
    await expect(
      verifyPolicyManifestEvent(N.neg_policy_competing_genesis_fork.event, {
        pinnedEpochEventIds: new Map([['1', N.neg_policy_competing_genesis_fork.pinned_epoch_1_event_id]]),
        pinnedPolicyHead: null,
        bootstrap: {
          kind: 'explicit_pin',
          policyEventId: N.neg_policy_competing_genesis_fork.event.id,
          epochEventId: N.neg_policy_competing_genesis_fork.bound_epoch_event.id,
        },
        boundEpochEvent: N.neg_policy_competing_genesis_fork.bound_epoch_event,
        boundEpochKey: hexToBytes(N.neg_policy_competing_genesis_fork.bound_epoch_key_hex),
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE });
    checked++;

    // 28. neg_scheduled_run_blocked_q2 (Opus R1 / Q2 blocked) -> 409 unsupported_crypto_capability at BOTH admission & execution
    const q2 = N.neg_scheduled_run_blocked_q2;
    let q2Claimed = false;
    expect(() =>
      verifyInstructionEvent(q2.event, { writeEvent: q2.unrelated_human_m_event }),
    ).toThrow(expect.objectContaining({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY }));
    await expect(
      verifyInstructionForExecution({
        instructionEvent: q2.event,
        writeEvent: q2.unrelated_human_m_event,
        containerBytes: new TextEncoder().encode(q2.unrelated_human_container_utf8),
        epochKey: k2,
        selfPubkey: V.identities.moderator.pubkey_hex,
        runtimeId: 'autopilot-local-runtime-1',
        nowSeconds: q2.event.created_at + 10,
        allowScheduledBotMismatch: true as never,
        verifyAddressing: () => true,
        checkCurrentAuthority: () => true,
        claimExecution: () => {
          q2Claimed = true;
          return { disposition: 'conflict' };
        },
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY });
    expect(q2Claimed).toBe(false);
    checked++;

    // 29. neg_scheduled_trigger_revision_same_author_blocked (Opus Q2 blocked)
    expect(() =>
      verifyInstructionEvent(N.neg_scheduled_trigger_revision_same_author_blocked.event, {
        writeEvent: N.neg_scheduled_trigger_revision_same_author_blocked.write_event,
        currentPolicyGeneration: '6',
      }),
    ).toThrow(expect.objectContaining({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY }));
    checked++;

    // 30. neg_cross_author_resend_rejected (Opus Q2 blocked)
    expect(() =>
      verifyInstructionEvent(N.neg_cross_author_resend_rejected.event, {
        writeEvent: N.neg_cross_author_resend_rejected.write_event,
        currentPolicyGeneration: '6',
      }),
    ).toThrow(expect.objectContaining({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY }));
    checked++;

    // 31. neg_explicit_mention_missing_in_body (Opus R4 / Q10) -> rejected BEFORE claimExecution
    const q10 = N.neg_explicit_mention_missing_in_body;
    let q10Claimed = false;
    await expect(
      verifyInstructionForExecution({
        instructionEvent: q10.event,
        writeEvent: q10.write_event,
        containerBytes: new TextEncoder().encode(q10.container_utf8),
        epochKey: k2,
        selfPubkey: q10.target_agent_pubkey,
        runtimeId: 'autopilot-local-runtime-1',
        nowSeconds: q10.event.created_at + 10,
        verifyAddressing: () => true,
        checkCurrentAuthority: () => true,
        claimExecution: () => {
          q10Claimed = true;
          return { disposition: 'conflict' };
        },
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE });
    expect(q10Claimed).toBe(false);
    checked++;

    // 32. neg_policy_standard_to_encrypted_conversion (Opus C1 / ENC-13) -> 409 unsupported_crypto_capability
    const c1 = N.neg_policy_standard_to_encrypted_conversion;
    const c1AtkKey = hexToBytes(c1.attacker_bound_epoch_key_hex);
    const c1OwnKey = hexToBytes(c1.owner_bound_epoch_key_hex);
    const c1BaseOpts = {
      pinnedPolicyHead: { generation: '1', id: c1.previous_policy_event.id },
      previousPolicyEvent: c1.previous_policy_event,
    };
    for (const ev of [c1.encrypted_active_event, c1.encrypted_paused_event, c1.converting_event]) {
      await expect(
        verifyPolicyManifestEvent(ev, {
          ...c1BaseOpts,
          pinnedEpochEventIds: new Map(),
          boundEpochEvent: c1.attacker_bound_epoch_event,
          boundEpochKey: c1AtkKey,
        }),
      ).rejects.toMatchObject({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, httpStatus: 409 });
      // Refused even if epoch 1 were somehow pre-pinned
      await expect(
        verifyPolicyManifestEvent(ev, {
          ...c1BaseOpts,
          pinnedEpochEventIds: new Map([['1', c1.attacker_bound_epoch_event.id]]),
          boundEpochEvent: c1.attacker_bound_epoch_event,
          boundEpochKey: c1AtkKey,
        }),
      ).rejects.toMatchObject({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, httpStatus: 409 });
    }
    // Even the genuine workspace owner cannot convert standard -> encrypted in E1
    await expect(
      verifyPolicyManifestEvent(c1.owner_encrypted_active_event, {
        ...c1BaseOpts,
        pinnedEpochEventIds: new Map(),
        boundEpochEvent: c1.owner_bound_epoch_event,
        boundEpochKey: c1OwnKey,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, httpStatus: 409 });
    checked++;

    expect(checked).toBe(Object.keys(N).length);
    expect(checked).toBe(32);
  });
});
