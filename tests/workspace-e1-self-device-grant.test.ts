// A normal epoch rotation also publishes exactly one encrypted epoch_roll grant to the issuer's own stable identity, so
// the issuer's other already-unlocked devices (same identity) can install the new key. Synthetic identities only; real
// NIP-44 via nostr-tools inside the test providers; the keyring never sees a secret key.
import { describe, expect, test } from 'bun:test';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44, type Event } from 'nostr-tools';
import {
  E1_ERROR_CODES,
  computeCapabilitySetDigest,
  randomUuidV4,
  verifyKeyGrantOuterEvent,
  type E1IdentityProvider,
  type E1UnsignedEventTemplate,
} from '../src/crypto/workspace-e1.ts';
import { E1WorkspaceKeyring } from '../src/crypto/workspace-e1-keyring.ts';

function provider(sk: Uint8Array = generateSecretKey()) {
  const pk = getPublicKey(sk);
  const p: E1IdentityProvider = {
    pubkeyHex: pk,
    async signEvent(t: E1UnsignedEventTemplate) { return finalizeEvent({ ...t, tags: t.tags.map((x) => [...x]) }, sk) as Event; },
    async nip44Encrypt(peer: string, pt: string) { return nip44.v2.encrypt(pt, nip44.v2.utils.getConversationKey(sk, peer)); },
    async nip44Decrypt(peer: string, ct: string) { return nip44.v2.decrypt(ct, nip44.v2.utils.getConversationKey(sk, peer)); },
  };
  return { provider: p, sk, pk };
}

const capDigest = await computeCapabilitySetDigest([['ambulando-web', 'message', '1', '2', '262144', 'enabled']]);
const PASS = 'synthetic test passphrase';
const recipientOf = (event: Event) => verifyKeyGrantOuterEvent(event).recipient_pubkey;

/** Alice genesis on device 1, a second device of the same identity from her recovery backup, bob invited and installed. */
async function workspace() {
  const wsId = randomUuidV4();
  const alice = provider();
  const bob = provider();
  const aliceRing = new E1WorkspaceKeyring();
  const genesis = await aliceRing.prepareEncryptedWorkspaceGenesis({ workspace_uuid: wsId, issuerIdentity: alice.provider, capability_set_digest: capDigest });
  await aliceRing.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: genesis.candidate_id, acceptedPolicyEventId: genesis.policyEvent.id });
  const bobRing = new E1WorkspaceKeyring();
  const inv = await aliceRing.createInviteAnchorWith({
    workspace_uuid: wsId, inviterIdentity: alice.provider, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac', recipient_pubkey: bob.pk,
  });
  const rp = await bobRing.signRecipientProof({ anchorEvent: inv.anchorEvent, recipientIdentity: bob.provider, inviteSecret: inv.inviteSecret! });
  const invite = await aliceRing.issueInviteKeyGrants({
    workspace_uuid: wsId, inviterIdentity: alice.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: rp, inviteSecret: inv.inviteSecret!,
  });
  await bobRing.installKeyGrant({
    grantEvent: invite.grantEvents[0]!, recipientIdentity: bob.provider, expectedRecipientPubkey: bob.pk,
    epochEvents: [genesis.epochEvent!], policyEvent: genesis.policyEvent,
    trust: { kind: 'invite', pin: { inviter_pubkey: alice.pk, anchor_event_id: inv.anchorEvent.id }, anchorEvent: inv.anchorEvent, recipientProofEvent: rp },
  });
  const aliceDevice2 = new E1WorkspaceKeyring();
  await aliceDevice2.importOfflineRecoveryBackup(await aliceRing.exportOfflineRecoveryBackup(PASS, wsId), PASS);
  return { wsId, alice, bob, aliceRing, bobRing, aliceDevice2 };
}

describe('epoch rotation publishes one self-device grant to the issuer identity', () => {
  test('roll grants: existing recipients first and unchanged, then exactly one grant to the issuer', async () => {
    const w = await workspace();
    const roll = await w.aliceRing.prepareEpochRotation({
      workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk],
    });
    expect(roll.grantEvents.map(recipientOf)).toEqual([w.bob.pk, w.alice.pk]);
    const self = verifyKeyGrantOuterEvent(roll.grantEvents[1]!);
    expect(self).toMatchObject({ issuer_pubkey: w.alice.pk, recipient_pubkey: w.alice.pk, grant_reason: 'epoch_roll' });
    expect(self.epoch_entries.map((e) => e[0])).toEqual(['2']);
    // Encrypted: the key never appears in the outer event.
    expect(JSON.stringify(roll.grantEvents[1])).not.toContain('keyBytes');
  });

  test("the issuer's other device installs the new key from its self grant (NIP-44 to self); bob's grant still installs", async () => {
    const w = await workspace();
    expect(w.aliceDevice2.getWorkspaceStatus(w.wsId).active_epoch).toBe(1);
    const roll = await w.aliceRing.prepareEpochRotation({
      workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk],
    });
    await w.aliceRing.commitPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.policyEvent.id });
    const selfGrant = roll.grantEvents.find((g) => recipientOf(g) === w.alice.pk)!;
    await w.aliceDevice2.installKeyGrant({
      grantEvent: selfGrant, recipientIdentity: w.alice.provider, expectedRecipientPubkey: w.alice.pk,
      epochEvents: [roll.epochEvent!], policyEvent: roll.policyEvent,
    });
    expect(w.aliceDevice2.getWorkspaceStatus(w.wsId)).toMatchObject({ active_epoch: 2, policy_generation: 2 });
    expect(w.aliceDevice2.getActiveEpochInfo(w.wsId).key_id).toBe(w.aliceRing.getActiveEpochInfo(w.wsId).key_id);
    await w.bobRing.installKeyGrant({
      grantEvent: roll.grantEvents.find((g) => recipientOf(g) === w.bob.pk)!, recipientIdentity: w.bob.provider, expectedRecipientPubkey: w.bob.pk,
      epochEvents: [roll.epochEvent!], policyEvent: roll.policyEvent,
    });
    expect(w.bobRing.getWorkspaceStatus(w.wsId).active_epoch).toBe(2);
    // Only the addressed identity can open it.
    await expect(w.bobRing.installKeyGrant({
      grantEvent: selfGrant, recipientIdentity: w.bob.provider, expectedRecipientPubkey: w.bob.pk, epochEvents: [roll.epochEvent!], policyEvent: roll.policyEvent,
    })).rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE });
  });

  test('the rotating device already holds the new epoch: its own self grant changes nothing', async () => {
    const w = await workspace();
    const roll = await w.aliceRing.prepareEpochRotation({
      workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk],
    });
    await w.aliceRing.commitPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.policyEvent.id });
    const before = JSON.stringify(w.aliceRing.getWorkspaceStatus(w.wsId));
    const keyBefore = w.aliceRing.getActiveEpochInfo(w.wsId).key_id;
    await w.aliceRing.installKeyGrant({
      grantEvent: roll.grantEvents.find((g) => recipientOf(g) === w.alice.pk)!, recipientIdentity: w.alice.provider, expectedRecipientPubkey: w.alice.pk,
      epochEvents: [roll.epochEvent!], policyEvent: roll.policyEvent,
    }).catch(() => undefined);
    expect(JSON.stringify(w.aliceRing.getWorkspaceStatus(w.wsId))).toBe(before);
    expect(w.aliceRing.getActiveEpochInfo(w.wsId).key_id).toBe(keyBefore);
  });

  test('deduplicated: the issuer listed (even twice) as a recipient still gets exactly one grant', async () => {
    const w = await workspace();
    const roll = await w.aliceRing.prepareEpochRotation({
      workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.alice.pk, w.bob.pk, w.alice.pk, w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk],
    });
    expect(roll.grantEvents.map(recipientOf)).toEqual([w.bob.pk, w.alice.pk]);
  });

  test('retry delivers the same persisted grants (no new self grant per retry)', async () => {
    const w = await workspace();
    const roll = await w.aliceRing.prepareEpochRotation({
      workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk],
    });
    const again = w.aliceRing.getPreparedPolicyChange(w.wsId)!;
    expect(again.grantEvents.map((g) => g.id)).toEqual(roll.grantEvents.map((g) => g.id));
    await expect(w.aliceRing.prepareEpochRotation({
      workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk],
    })).rejects.toMatchObject({ code: E1_ERROR_CODES.IDEMPOTENCY_CONFLICT });
  });

  test('removed members still get nothing; other recipient filters are unchanged', async () => {
    const w = await workspace();
    // bob removed: only the self grant.
    const roll = await w.aliceRing.prepareEpochRotation({
      workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk],
    });
    expect(roll.grantEvents.map(recipientOf)).toEqual([w.alice.pk]);
    w.aliceRing.discardPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: roll.candidate_id });
    // A removed (non-member) or unverified recipient is still refused, as before.
    await expect(w.aliceRing.prepareEpochRotation({
      workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk],
    })).rejects.toMatchObject({ code: E1_ERROR_CODES.RECIPIENT_UNVERIFIED });
    await expect(w.aliceRing.prepareEpochRotation({
      workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [getPublicKey(generateSecretKey())], currentMemberPubkeys: [w.alice.pk, w.bob.pk],
    })).rejects.toMatchObject({ code: E1_ERROR_CODES.RECIPIENT_UNVERIFIED });
  });

  test('re-share is unchanged: issueEpochRollGrant still refuses the issuer as recipient', async () => {
    const w = await workspace();
    await expect(w.aliceRing.issueEpochRollGrant({
      workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkey: w.alice.pk, currentMemberPubkeys: [w.alice.pk, w.bob.pk],
    })).rejects.toMatchObject({ code: E1_ERROR_CODES.RECIPIENT_UNVERIFIED });
  });
});
