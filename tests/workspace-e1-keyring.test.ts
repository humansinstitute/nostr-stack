import { describe, expect, test } from 'bun:test';
import { finalizeEvent, getPublicKey } from 'nostr-tools';
import {
  E1_ERROR_CODES,
  buildEpochManifestJ,
  buildPolicyManifestJ,
  computeCapabilitySetDigest,
  computeEpochPrevKeyProof,
  computeKeyCommitment,
  computePolicyActiveKeyProof,
  encodeJ,
  hexToBytes,
  randomBytes,
  randomUuidV4,
  signE1Event,
} from '../src/crypto/workspace-e1.ts';
import { E1WorkspaceKeyring } from '../src/crypto/workspace-e1-keyring.ts';

const ALICE_SK = hexToBytes('1111111111111111111111111111111111111111111111111111111111111111');
const BOB_SK = hexToBytes('2222222222222222222222222222222222222222222222222222222222222222');
const CHARLIE_SK = hexToBytes('3333333333333333333333333333333333333333333333333333333333333333');
const EVIL_HOST_SK = hexToBytes('4444444444444444444444444444444444444444444444444444444444444444');
const REPLACEMENT_BOT_SK = hexToBytes('5555555555555555555555555555555555555555555555555555555555555555');

const ALICE_PK = getPublicKey(ALICE_SK);
const BOB_PK = getPublicKey(BOB_SK);
const CHARLIE_PK = getPublicKey(CHARLIE_SK);
const EVIL_HOST_PK = getPublicKey(EVIL_HOST_SK);
const REPLACEMENT_BOT_PK = getPublicKey(REPLACEMENT_BOT_SK);

describe('ENC-02 shared JS/TS E1WorkspaceKeyring custody, invitations, rotation & recovery (fail-closed B1-B5/M6)', () => {
  test('member-to-member invite with history, two-way OOB pins (B3), holder-set roll gate (B4), single-use challenge (M6), post-join continuity (Neon R-4), compromise fence/roll, and offline recovery', async () => {
    const wsId = randomUuidV4();
    const chanId = randomUuidV4();
    const capDigest = await computeCapabilitySetDigest([
      ['ambulando-web', 'message', '1', '2', '262144', 'enabled'],
    ]);

    const aliceRing = new E1WorkspaceKeyring();
    const bobRing = new E1WorkspaceKeyring();
    const charlieRing = new E1WorkspaceKeyring();

    // 1. Alice initializes encrypted workspace (Epoch 1)
    const init = await aliceRing.initializeEncryptedWorkspace({
      workspace_uuid: wsId,
      issuerSecretKey: ALICE_SK,
      capability_set_digest: capDigest,
    });
    expect(aliceRing.getWorkspaceStatus(wsId).held_epochs).toEqual(['1']);
    // Public status / JSON must NEVER expose key bytes
    expect(JSON.stringify(aliceRing)).not.toContain('keyBytes');

    // Alice writes an Epoch 1 message
    const rec1 = randomUuidV4();
    const write1 = randomUuidV4();
    const msg1 = await aliceRing.encryptWithActiveEpoch({
      workspace_uuid: wsId,
      app_namespace: 'flightdeck',
      family: 'message',
      record_uuid: rec1,
      revision_write_uuid: write1,
      purpose: 'record',
      channel_uuid: chanId,
      thread_uuid: '',
      scope_uuid: '',
      parent_family: '',
      parent_record_uuid: '',
      thread_mode: 'none',
      plaintext: new TextEncoder().encode('Epoch 1 secret message'),
    });

    // 2. Alice manually rotates to Epoch 2
    const roll2 = await aliceRing.manualRotateEpoch({
      workspace_uuid: wsId,
      issuerSecretKey: ALICE_SK,
      recipientPubkeys: [],
      currentMemberPubkeys: [ALICE_PK],
    });
    expect(roll2.newEpoch).toBe('2');

    // 3. Alice invites Bob using oob_secret_hmac; default history_grant_mode=all_retained wraps Epochs 1 & 2
    const invBob = aliceRing.createInviteAnchor({
      workspace_uuid: wsId,
      inviterSecretKey: ALICE_SK,
      anchor_mode: 'known_recipient',
      binding_mode: 'oob_secret_hmac',
      recipient_pubkey: BOB_PK,
    });
    const bobProof = await bobRing.signRecipientProof({
      anchorEvent: invBob.anchorEvent,
      recipientSecretKey: BOB_SK,
      inviteSecret: invBob.inviteSecret!,
    });

    // Negative Opus N1: evil host substitutes its own key & validly signs challenge without inviteSecret -> REFUSED
    const evilProof = await new E1WorkspaceKeyring().signRecipientProof({
      anchorEvent: invBob.anchorEvent,
      recipientSecretKey: EVIL_HOST_SK,
      inviteSecret: hexToBytes('9999999999999999999999999999999999999999999999999999999999999999'),
    });
    await expect(
      aliceRing.issueInviteKeyGrants({
        workspace_uuid: wsId,
        inviterSecretKey: ALICE_SK,
        anchorEvent: invBob.anchorEvent,
        recipientProofEvent: evilProof,
        inviteSecret: invBob.inviteSecret!,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.RECIPIENT_UNVERIFIED });

    // Valid Bob grant succeeds with historical Epochs 1 & 2
    const bobGrant = await aliceRing.issueInviteKeyGrants({
      workspace_uuid: wsId,
      inviterSecretKey: ALICE_SK,
      anchorEvent: invBob.anchorEvent,
      recipientProofEvent: bobProof,
      inviteSecret: invBob.inviteSecret!,
    });
    expect(bobGrant.epochsGranted).toEqual(['1', '2']);

    // M6: Idempotent retry with EXACT same RP returns the stored grant; replay with a fresh RP for same challenge is REFUSED
    const bobGrantRetry = await aliceRing.issueInviteKeyGrants({
      workspace_uuid: wsId,
      inviterSecretKey: ALICE_SK,
      anchorEvent: invBob.anchorEvent,
      recipientProofEvent: bobProof,
      inviteSecret: invBob.inviteSecret!,
    });
    expect(bobGrantRetry.grantEvents[0]!.id).toBe(bobGrant.grantEvents[0]!.id);
    const bobSecondProofSameChallenge = await bobRing.signRecipientProof({
      anchorEvent: invBob.anchorEvent,
      recipientSecretKey: BOB_SK,
      inviteSecret: invBob.inviteSecret!,
      createdAt: bobProof.created_at + 2,
    });
    await expect(
      aliceRing.issueInviteKeyGrants({
        workspace_uuid: wsId,
        inviterSecretKey: ALICE_SK,
        anchorEvent: invBob.anchorEvent,
        recipientProofEvent: bobSecondProofSameChallenge,
        inviteSecret: invBob.inviteSecret!,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.RECIPIENT_UNVERIFIED });

    // B3: Bootstrap install without pinned OOB trust MUST fail closed
    await expect(
      bobRing.installKeyGrant({
        grantEvent: bobGrant.grantEvents[0]!,
        recipientSecretKey: BOB_SK,
        expectedRecipientPubkey: BOB_PK,
        epochEvents: [init.epochEvent, roll2.epochEvent],
        policyEvent: roll2.policyEvent,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.RECIPIENT_UNVERIFIED });

    // B3: Bootstrap install with pinned OOB token succeeds atomically
    const bobInstalled = await bobRing.installKeyGrant({
      grantEvent: bobGrant.grantEvents[0]!,
      recipientSecretKey: BOB_SK,
      expectedRecipientPubkey: BOB_PK,
      epochEvents: [init.epochEvent, roll2.epochEvent],
      policyEvent: roll2.policyEvent,
      trust: {
        kind: 'invite',
        pin: {
          inviter_pubkey: invBob.oobToken.inviter_pubkey,
          anchor_event_id: invBob.oobToken.anchor_event_id,
          key_commitment: invBob.oobToken.key_commitment,
        },
        anchorEvent: invBob.anchorEvent,
        recipientProofEvent: bobProof,
      },
    });
    expect(bobInstalled.epochs_installed).toEqual(['1', '2']);

    // Bob can decrypt historical Epoch 1 message with mandatory contentDigest (B5)
    const bobDec1 = await bobRing.decryptForWorkspace({
      workspace_uuid: wsId,
      epoch: '1',
      containerBytes: msg1.containerBytes,
      expectedContentDigest: msg1.contentDigest,
      expectedContext: {
        workspace_uuid: wsId,
        app_namespace: 'flightdeck',
        family: 'message',
        record_uuid: rec1,
        revision_write_uuid: write1,
        purpose: 'record',
        channel_uuid: chanId,
        thread_uuid: '',
        scope_uuid: '',
        parent_family: '',
        parent_record_uuid: '',
        thread_mode: 'none',
      },
    });
    expect(new TextDecoder().decode(bobDec1.plaintext)).toBe('Epoch 1 secret message');

    // 4. Member-to-member invite: Bob invites Charlie (current_only at Epoch 2 — no Epoch 1 key)
    const invCharlie = bobRing.createInviteAnchor({
      workspace_uuid: wsId,
      inviterSecretKey: BOB_SK,
      anchor_mode: 'open_onboarding',
      binding_mode: 'interactive_fingerprint',
    });
    const charlieProof = await charlieRing.signRecipientProof({
      anchorEvent: invCharlie.anchorEvent,
      recipientSecretKey: CHARLIE_SK,
    });
    // Refused without explicit interactive fingerprint confirmation
    await expect(
      bobRing.issueInviteKeyGrants({
        workspace_uuid: wsId,
        inviterSecretKey: BOB_SK,
        anchorEvent: invCharlie.anchorEvent,
        recipientProofEvent: charlieProof,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.RECIPIENT_UNVERIFIED });

    const charlieGrant = await bobRing.issueInviteKeyGrants({
      workspace_uuid: wsId,
      inviterSecretKey: BOB_SK,
      anchorEvent: invCharlie.anchorEvent,
      recipientProofEvent: charlieProof,
      confirmedRecipientPubkey: CHARLIE_PK,
      historyGrantMode: 'current_only',
    });
    expect(charlieGrant.epochsGranted).toEqual(['2']);
    await charlieRing.installKeyGrant({
      grantEvent: charlieGrant.grantEvents[0]!,
      recipientSecretKey: CHARLIE_SK,
      expectedRecipientPubkey: CHARLIE_PK,
      epochEvents: [roll2.epochEvent],
      policyEvent: roll2.policyEvent,
      trust: {
        kind: 'invite',
        pin: {
          inviter_pubkey: invCharlie.oobToken.inviter_pubkey,
          anchor_event_id: invCharlie.oobToken.anchor_event_id,
          key_commitment: invCharlie.oobToken.key_commitment,
        },
        anchorEvent: invCharlie.anchorEvent,
        recipientProofEvent: charlieProof,
      },
    });
    // Charlie gets explicit missing_epoch_key on Epoch 1 (never silent fallback)
    await expect(
      charlieRing.decryptForWorkspace({
        workspace_uuid: wsId,
        epoch: '1',
        containerBytes: msg1.containerBytes,
        expectedContentDigest: msg1.contentDigest,
        expectedContext: {
          workspace_uuid: wsId,
          app_namespace: 'flightdeck',
          family: 'message',
          record_uuid: rec1,
          revision_write_uuid: write1,
          purpose: 'record',
          channel_uuid: chanId,
          thread_uuid: '',
          scope_uuid: '',
          parent_family: '',
          parent_record_uuid: '',
          thread_mode: 'none',
        },
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.MISSING_EPOCH_KEY });

    // 5. B4: Alice MUST reject wrapping an epoch_roll grant to an unverified server-injected pubkey (EVIL_HOST_PK)
    const fence = await aliceRing.fenceCompromise({ workspace_uuid: wsId, issuerSecretKey: ALICE_SK });
    expect(aliceRing.getWorkspaceStatus(wsId).mode).toBe('encrypted_paused');
    await charlieRing.verifyAndApplyPolicyUpdate({ workspace_uuid: wsId, policyEvent: fence.policyEvent });
    expect(charlieRing.getWorkspaceStatus(wsId).compromise_fence).toBe('fenced');

    await expect(
      aliceRing.manualRotateEpoch({
        workspace_uuid: wsId,
        issuerSecretKey: ALICE_SK,
        recipientPubkeys: [EVIL_HOST_PK],
        // Even listed as a current member by the server, an unverified pubkey is refused (B4).
        currentMemberPubkeys: [ALICE_PK, BOB_PK, CHARLIE_PK, EVIL_HOST_PK],
        compromiseRecovery: true,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.RECIPIENT_UNVERIFIED });

    // B4: Alice verifies Charlie's holder lineage from Bob's signed invite grant G (never server membership)
    expect(
      aliceRing.registerVerifiedHolderFromGrant({
        workspace_uuid: wsId,
        grantEvent: charlieGrant.grantEvents[0]!,
      }),
    ).toBe(CHARLIE_PK);

    // 6. Neon R-4 post-join continuity: Alice (not Bob!) rolls Epoch 2 -> Epoch 3 after compromise fence;
    // Charlie (who joined via Bob at Epoch 2 without Epoch 1) forward-verifies Alice's Epoch 3 via prev_key_proof under K_2!
    const roll3 = await aliceRing.manualRotateEpoch({
      workspace_uuid: wsId,
      issuerSecretKey: ALICE_SK,
      recipientPubkeys: [CHARLIE_PK],
      currentMemberPubkeys: [ALICE_PK, BOB_PK, CHARLIE_PK],
      compromiseRecovery: true,
    });
    expect(roll3.newEpoch).toBe('3');
    const charlieRollInstall = await charlieRing.installKeyGrant({
      grantEvent: roll3.grantEvents[0]!,
      recipientSecretKey: CHARLIE_SK,
      expectedRecipientPubkey: CHARLIE_PK,
      epochEvents: [roll3.epochEvent],
      policyEvent: roll3.policyEvent,
    });
    expect(charlieRollInstall.epochs_installed).toEqual(['3']);
    expect(charlieRing.getWorkspaceStatus(wsId).active_epoch).toBe(3);

    // 7. Offline recovery backup & restore drill + replacement bot grant
    const backupBlob = await aliceRing.exportOfflineRecoveryBackup('correct-horse-battery-staple', wsId);
    expect(backupBlob).not.toContain('Epoch 1 secret');
    // Wrong passphrase fails
    const freshRing = new E1WorkspaceKeyring();
    await expect(freshRing.importOfflineRecoveryBackup(backupBlob, 'wrong-passphrase-1234')).rejects.toThrow();

    const restoredStatus = await freshRing.importOfflineRecoveryBackup(backupBlob, 'correct-horse-battery-staple');
    expect(restoredStatus.held_epochs).toEqual(['1', '2', '3']);

    // Restored keyring grants full history to a brand-new replacement bot identity!
    const invRep = freshRing.createInviteAnchor({
      workspace_uuid: wsId,
      inviterSecretKey: ALICE_SK,
      anchor_mode: 'known_recipient',
      binding_mode: 'oob_secret_hmac',
      recipient_pubkey: REPLACEMENT_BOT_PK,
    });
    const repRing = new E1WorkspaceKeyring();
    const repProof = await repRing.signRecipientProof({
      anchorEvent: invRep.anchorEvent,
      recipientSecretKey: REPLACEMENT_BOT_SK,
      inviteSecret: invRep.inviteSecret!,
    });
    const repGrant = await freshRing.issueInviteKeyGrants({
      workspace_uuid: wsId,
      inviterSecretKey: ALICE_SK,
      anchorEvent: invRep.anchorEvent,
      recipientProofEvent: repProof,
      inviteSecret: invRep.inviteSecret!,
    });
    expect(repGrant.epochsGranted).toEqual(['1', '2', '3']);

    // Replacement bot installs full history with OOB pin and decrypts Epoch 1 historical message!
    const repInstalled = await repRing.installKeyGrant({
      grantEvent: repGrant.grantEvents[0]!,
      recipientSecretKey: REPLACEMENT_BOT_SK,
      expectedRecipientPubkey: REPLACEMENT_BOT_PK,
      epochEvents: [init.epochEvent, roll2.epochEvent, roll3.epochEvent],
      policyEvent: roll3.policyEvent,
      trust: {
        kind: 'invite',
        pin: {
          inviter_pubkey: invRep.oobToken.inviter_pubkey,
          anchor_event_id: invRep.oobToken.anchor_event_id,
          key_commitment: invRep.oobToken.key_commitment,
        },
        anchorEvent: invRep.anchorEvent,
        recipientProofEvent: repProof,
      },
    });
    expect(repInstalled.epochs_installed).toEqual(['1', '2', '3']);

    // 8. Lock clears in-memory keys cleanly
    freshRing.lock();
    expect(freshRing.getWorkspaceStatus(wsId).lock_state).toBe('locked');
    expect(freshRing.getWorkspaceStatus(wsId).held_epochs).toEqual([]);
  });

  test('Q1/Q8 keyring pins: rejects unchained epoch advance and same-epoch / competing-genesis forks', async () => {
    const wsId = randomUuidV4();
    const capDigest = await computeCapabilitySetDigest([
      ['ambulando-web', 'message', '1', '2', '262144', 'enabled'],
    ]);
    const aliceRing = new E1WorkspaceKeyring();
    const init = await aliceRing.initializeEncryptedWorkspace({
      workspace_uuid: wsId,
      issuerSecretKey: ALICE_SK,
      capability_set_digest: capDigest,
    });

    // Q1: Evil attacker fabricates E'(2) whose prev_key_proof is NOT under K1, and signs P(2) with valid K'_2 proof
    const evilKey2 = randomBytes(32);
    const evilKeyId2 = randomUuidV4();
    const evilCommit2 = await computeKeyCommitment(evilKey2, wsId, '2', evilKeyId2);
    const e2Partial = {
      workspace_uuid: wsId,
      epoch: '2',
      key_id: evilKeyId2,
      key_commitment: evilCommit2,
      previous_epoch_digest: init.epochEvent.id,
      issuer_pubkey: EVIL_HOST_PK,
      operation_uuid: randomUuidV4(),
    };
    const wrongPrevProof = await computeEpochPrevKeyProof({
      previousEpochKey: randomBytes(32), // NOT K1!
      previousKeyId: init.key_id,
      manifest: e2Partial,
    });
    const forgedE2 = signE1Event(
      'nstack-epoch-v1',
      buildEpochManifestJ({ ...e2Partial, prev_key_proof: wrongPrevProof }),
      EVIL_HOST_SK,
      Math.floor(Date.now() / 1000),
    );
    const p2Partial = {
      workspace_uuid: wsId,
      generation: '2',
      previous_policy_digest: init.policyEvent.id,
      mode: 'encrypted_active' as const,
      active_epoch: '2',
      key_id: evilKeyId2,
      epoch_manifest_digest: forgedE2.id,
      capability_set_digest: capDigest,
      minimum_content_generation: '1',
      history_grant_mode: 'all_retained' as const,
      compromise_fence: 'none' as const,
      issuer_pubkey: EVIL_HOST_PK,
      operation_uuid: randomUuidV4(),
    };
    const forgedP2 = signE1Event(
      'nstack-policy-v1',
      buildPolicyManifestJ({
        ...p2Partial,
        active_key_proof: await computePolicyActiveKeyProof({ boundEpochKey: evilKey2, policy: p2Partial }),
      }),
      EVIL_HOST_SK,
      Math.floor(Date.now() / 1000) + 1,
    );
    await expect(
      aliceRing.verifyAndApplyPolicyUpdate({
        workspace_uuid: wsId,
        policyEvent: forgedP2,
        epochEvent: forgedE2,
        boundEpochKey: evilKey2,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE });
    expect(aliceRing.getWorkspaceStatus(wsId).active_epoch).toBe(1);

    // Q8: Competing genesis P'(1) / E'(1) against already-pinned Epoch 1 / Gen 1 head MUST hard-fail as equivocation
    const forkKey1 = randomBytes(32);
    const forkKeyId1 = randomUuidV4();
    const forkCommit1 = await computeKeyCommitment(forkKey1, wsId, '1', forkKeyId1);
    const forkE1 = signE1Event(
      'nstack-epoch-v1',
      buildEpochManifestJ({
        workspace_uuid: wsId,
        epoch: '1',
        key_id: forkKeyId1,
        key_commitment: forkCommit1,
        previous_epoch_digest: '',
        issuer_pubkey: EVIL_HOST_PK,
        operation_uuid: randomUuidV4(),
        prev_key_proof: '',
      }),
      EVIL_HOST_SK,
      Math.floor(Date.now() / 1000) + 2,
    );
    const forkP1Partial = {
      workspace_uuid: wsId,
      generation: '1',
      previous_policy_digest: '',
      mode: 'encrypted_active' as const,
      active_epoch: '1',
      key_id: forkKeyId1,
      epoch_manifest_digest: forkE1.id,
      capability_set_digest: capDigest,
      minimum_content_generation: '1',
      history_grant_mode: 'all_retained' as const,
      compromise_fence: 'none' as const,
      issuer_pubkey: EVIL_HOST_PK,
      operation_uuid: randomUuidV4(),
    };
    const forkP1 = signE1Event(
      'nstack-policy-v1',
      buildPolicyManifestJ({
        ...forkP1Partial,
        active_key_proof: await computePolicyActiveKeyProof({ boundEpochKey: forkKey1, policy: forkP1Partial }),
      }),
      EVIL_HOST_SK,
      Math.floor(Date.now() / 1000) + 3,
    );
    await expect(
      aliceRing.verifyAndApplyPolicyUpdate({
        workspace_uuid: wsId,
        policyEvent: forkP1,
        epochEvent: forkE1,
        boundEpochKey: forkKey1,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE });
    expect(aliceRing.getWorkspaceStatus(wsId).active_key_id).toBe(init.key_id);
  });

  test('Opus C1 / ENC-13 greenfield encrypted genesis: refuses standard -> encrypted conversion and re-initialization, accepts benign same-epoch policy update', async () => {
    const wsId = randomUuidV4();
    const capDigest = await computeCapabilitySetDigest([
      ['ambulando-web', 'message', '1', '2', '262144', 'enabled'],
    ]);
    const now = Math.floor(Date.now() / 1000);
    const stdGenesis = signE1Event(
      'nstack-policy-v1',
      buildPolicyManifestJ({
        workspace_uuid: wsId,
        generation: '1',
        previous_policy_digest: '',
        mode: 'standard',
        active_epoch: '',
        key_id: '',
        epoch_manifest_digest: '',
        capability_set_digest: capDigest,
        minimum_content_generation: '1',
        history_grant_mode: 'all_retained',
        compromise_fence: 'none',
        issuer_pubkey: ALICE_PK,
        operation_uuid: randomUuidV4(),
        active_key_proof: '',
      }),
      ALICE_SK,
      now,
    );

    const aliceRing = new E1WorkspaceKeyring();
    // Hidden standard -> encrypted initialization path MUST be refused with 409 unsupported_crypto_capability
    await expect(
      aliceRing.initializeEncryptedWorkspace({
        workspace_uuid: wsId,
        issuerSecretKey: ALICE_SK,
        capability_set_digest: capDigest,
        previousPolicyEvent: stdGenesis as never,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, httpStatus: 409 });
    expect(aliceRing.getWorkspaceStatus(wsId).mode).toBe('uninitialized');
    expect(aliceRing.getWorkspaceStatus(wsId).held_epochs).toEqual([]);

    // Greenfield encrypted genesis starts directly at generation 1, active_epoch 1
    const init = await aliceRing.initializeEncryptedWorkspace({
      workspace_uuid: wsId,
      issuerSecretKey: ALICE_SK,
      capability_set_digest: capDigest,
      createdAt: now + 1,
    });
    const status1 = aliceRing.getWorkspaceStatus(wsId);
    expect(status1.mode).toBe('encrypted_active');
    expect(status1.policy_generation).toBe(1);
    expect(status1.active_epoch).toBe(1);

    // Re-initializing an already-initialized workspace MUST be refused (no hidden reset/conversion)
    await expect(
      aliceRing.initializeEncryptedWorkspace({
        workspace_uuid: wsId,
        issuerSecretKey: ALICE_SK,
        capability_set_digest: capDigest,
        createdAt: now + 2,
      }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, httpStatus: 409 });

    // Invite Bob to the greenfield encrypted workspace (gen 1, epoch 1)
    const bobRing = new E1WorkspaceKeyring();
    const inv = aliceRing.createInviteAnchor({
      workspace_uuid: wsId,
      inviterSecretKey: ALICE_SK,
      anchor_mode: 'known_recipient',
      binding_mode: 'oob_secret_hmac',
      recipient_pubkey: BOB_PK,
      createdAt: now + 3,
    });
    const bobProof = await bobRing.signRecipientProof({
      anchorEvent: inv.anchorEvent,
      recipientSecretKey: BOB_SK,
      inviteSecret: inv.inviteSecret!,
      createdAt: now + 4,
    });
    const bobGrant = await aliceRing.issueInviteKeyGrants({
      workspace_uuid: wsId,
      inviterSecretKey: ALICE_SK,
      anchorEvent: inv.anchorEvent,
      recipientProofEvent: bobProof,
      inviteSecret: inv.inviteSecret!,
      nowSeconds: now + 5,
    });
    await bobRing.installKeyGrant({
      grantEvent: bobGrant.grantEvents[0]!,
      recipientSecretKey: BOB_SK,
      expectedRecipientPubkey: BOB_PK,
      epochEvents: [init.epochEvent],
      policyEvent: init.policyEvent,
      trust: {
        kind: 'invite',
        pin: {
          inviter_pubkey: inv.oobToken.inviter_pubkey,
          anchor_event_id: inv.oobToken.anchor_event_id,
          key_commitment: inv.oobToken.key_commitment,
        },
        anchorEvent: inv.anchorEvent,
        recipientProofEvent: bobProof,
      },
    });
    // Non-genesis downgrade to standard MUST be rejected cleanly by verifyAndApplyPolicyUpdate
    const forgedDowngrade = finalizeEvent(
      {
        kind: 9340,
        tags: [['protocol', 'nstack-policy-v1']],
        content: encodeJ([
          'nstack-policy',
          '1',
          wsId,
          '2',
          init.policyEvent.id,
          'standard',
          '',
          '',
          '',
          capDigest,
          '1',
          'all_retained',
          'none',
          EVIL_HOST_PK,
          randomUuidV4(),
          '',
        ]),
        created_at: now + 6,
      },
      EVIL_HOST_SK,
    );
    await expect(
      bobRing.verifyAndApplyPolicyUpdate({ workspace_uuid: wsId, policyEvent: forgedDowngrade }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE });
    expect(bobRing.getWorkspaceStatus(wsId).mode).toBe('encrypted_active');
    expect(bobRing.getWorkspaceStatus(wsId).policy_generation).toBe(1);

    // Same-epoch policy update (gen 1 -> gen 2, unchanged epoch 1) succeeds via verifyAndApplyPolicyUpdate
    const fence = await aliceRing.fenceCompromise({ workspace_uuid: wsId, issuerSecretKey: ALICE_SK, createdAt: now + 7 });
    const applied = await bobRing.verifyAndApplyPolicyUpdate({ workspace_uuid: wsId, policyEvent: fence.policyEvent });
    expect(applied.generation).toBe('2');
    expect(applied.active_epoch).toBe('1');
    expect(bobRing.getWorkspaceStatus(wsId).policy_generation).toBe(2);
    expect(bobRing.getWorkspaceStatus(wsId).compromise_fence).toBe('fenced');
  });

  test('epoch-advance policy update without the bound epoch event or key fails closed and leaves pinned state unchanged', async () => {
    const wsId = randomUuidV4();
    const capDigest = await computeCapabilitySetDigest([
      ['ambulando-web', 'message', '1', '2', '262144', 'enabled'],
    ]);
    const aliceRing = new E1WorkspaceKeyring();
    const init = await aliceRing.initializeEncryptedWorkspace({
      workspace_uuid: wsId,
      issuerSecretKey: ALICE_SK,
      capability_set_digest: capDigest,
    });
    const before = JSON.stringify(aliceRing.getWorkspaceStatus(wsId));

    const key2 = randomBytes(32);
    const keyId2 = randomUuidV4();
    const e2Partial = {
      workspace_uuid: wsId,
      epoch: '2',
      key_id: keyId2,
      key_commitment: await computeKeyCommitment(key2, wsId, '2', keyId2),
      previous_epoch_digest: init.epochEvent.id,
      issuer_pubkey: ALICE_PK,
      operation_uuid: randomUuidV4(),
    };
    const e2 = signE1Event(
      'nstack-epoch-v1',
      buildEpochManifestJ({
        ...e2Partial,
        prev_key_proof: await computeEpochPrevKeyProof({ previousEpochKey: randomBytes(32), previousKeyId: init.key_id, manifest: e2Partial }),
      }),
      ALICE_SK,
      Math.floor(Date.now() / 1000),
    );
    const p2Partial = {
      workspace_uuid: wsId,
      generation: '2',
      previous_policy_digest: init.policyEvent.id,
      mode: 'encrypted_active' as const,
      active_epoch: '2',
      key_id: keyId2,
      epoch_manifest_digest: e2.id,
      capability_set_digest: capDigest,
      minimum_content_generation: '1',
      history_grant_mode: 'all_retained' as const,
      compromise_fence: 'none' as const,
      issuer_pubkey: ALICE_PK,
      operation_uuid: randomUuidV4(),
    };
    const p2 = signE1Event(
      'nstack-policy-v1',
      buildPolicyManifestJ({ ...p2Partial, active_key_proof: await computePolicyActiveKeyProof({ boundEpochKey: key2, policy: p2Partial }) }),
      ALICE_SK,
      Math.floor(Date.now() / 1000) + 1,
    );

    // Bound epoch event neither supplied nor pinned locally.
    await expect(
      aliceRing.verifyAndApplyPolicyUpdate({ workspace_uuid: wsId, policyEvent: p2, boundEpochKey: key2 }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.MISSING_EPOCH_KEY });
    // Bound epoch key neither supplied nor held.
    await expect(
      aliceRing.verifyAndApplyPolicyUpdate({ workspace_uuid: wsId, policyEvent: p2, epochEvent: e2 }),
    ).rejects.toMatchObject({ code: E1_ERROR_CODES.MISSING_EPOCH_KEY });
    expect(JSON.stringify(aliceRing.getWorkspaceStatus(wsId))).toBe(before);
  });
});
