import { describe, expect, test } from 'bun:test';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44, type Event } from 'nostr-tools';
import {
  E1_ERROR_CODES,
  bytesToHex,
  computeCapabilitySetDigest,
  createKeyGrantEvent,
  e1DeterministicVectorsOnly,
  encodeBase64Url,
  parseEpochManifestEvent,
  randomBytes,
  randomUuidV4,
  signE1Event,
  signE1EventWith,
  unwrapAndVerifyKeyGrant,
  verifyNostrEventUncached,
  type E1IdentityProvider,
  type E1UnsignedEventTemplate,
} from '../src/crypto/workspace-e1.ts';
import {
  E1WorkspaceKeyring,
  passphraseStateProtector,
  type E1StateProtector,
} from '../src/crypto/workspace-e1-keyring.ts';

// Synthetic identities only. The fake provider holds a test-only secret internally and implements
// the NIP-07-shaped methods with the vetted nostr-tools primitives; the keyring never sees it.
type ProviderFaults = {
  signEvent?: (template: E1UnsignedEventTemplate, honest: (t: E1UnsignedEventTemplate) => Event) => unknown;
  nip44Encrypt?: (peer: string, plaintext: string, honest: (peer: string, plaintext: string) => string) => unknown;
  nip44Decrypt?: (peer: string, ciphertext: string, honest: (peer: string, ciphertext: string) => string) => unknown;
};

function fakeProvider(sk: Uint8Array = generateSecretKey(), faults: ProviderFaults = {}) {
  const pubkeyHex = getPublicKey(sk);
  const honestSign = (t: E1UnsignedEventTemplate) => finalizeEvent({ ...t, tags: t.tags.map((x) => [...x]) }, sk);
  const honestEncrypt = (peer: string, pt: string) => nip44.v2.encrypt(pt, nip44.v2.utils.getConversationKey(sk, peer));
  const honestDecrypt = (peer: string, ct: string) => nip44.v2.decrypt(ct, nip44.v2.utils.getConversationKey(sk, peer));
  const calls = { sign: 0, encrypt: 0, decrypt: 0 };
  const provider: E1IdentityProvider = {
    pubkeyHex,
    async signEvent(template) {
      calls.sign += 1;
      return (faults.signEvent ? faults.signEvent(template, honestSign) : honestSign(template)) as Event;
    },
    async nip44Encrypt(peer, plaintext) {
      calls.encrypt += 1;
      return (faults.nip44Encrypt ? faults.nip44Encrypt(peer, plaintext, honestEncrypt) : honestEncrypt(peer, plaintext)) as string;
    },
    async nip44Decrypt(peer, ciphertext) {
      calls.decrypt += 1;
      return (faults.nip44Decrypt ? faults.nip44Decrypt(peer, ciphertext, honestDecrypt) : honestDecrypt(peer, ciphertext)) as string;
    },
  };
  return { provider, sk, pk: pubkeyHex, calls };
}

async function expectCode(p: Promise<unknown> | (() => unknown), code: string) {
  if (typeof p === 'function') {
    let thrown: unknown;
    try {
      await p();
    } catch (e) {
      thrown = e;
    }
    expect((thrown as { code?: string } | undefined)?.code).toBe(code);
    return;
  }
  await expect(p).rejects.toMatchObject({ code });
}

const INVALID = E1_ERROR_CODES.INVALID_E1_ENVELOPE;
const UNVERIFIED = E1_ERROR_CODES.RECIPIENT_UNVERIFIED;
const CONFLICT = E1_ERROR_CODES.IDEMPOTENCY_CONFLICT;

/** In-memory protector for tests: AES-GCM via WebCrypto with a non-extractable key. */
async function webCryptoProtector(): Promise<E1StateProtector & { tamper?: (pt: Uint8Array) => Uint8Array }> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const protector: E1StateProtector & { tamper?: (pt: Uint8Array) => Uint8Array } = {
    async protect(plaintext, aad) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array(aad) }, key, new Uint8Array(plaintext)));
      const out = new Uint8Array(12 + ct.length);
      out.set(iv, 0);
      out.set(ct, 12);
      return out;
    },
    async unprotect(ciphertext, aad) {
      const pt = new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: new Uint8Array(ciphertext.subarray(0, 12)), additionalData: new Uint8Array(aad) },
        key,
        new Uint8Array(ciphertext.subarray(12)),
      ));
      return protector.tamper ? protector.tamper(pt) : pt;
    },
  };
  return protector;
}

/** Committed status only (excludes the pending candidate marker). */
function committedOf(ring: E1WorkspaceKeyring, wsId: string): string {
  const { pending_candidate_id: _pending, ...committed } = ring.getWorkspaceStatus(wsId);
  return JSON.stringify(committed);
}

const capDigest = await computeCapabilitySetDigest([['ambulando-web', 'message', '1', '2', '262144', 'enabled']]);

/** Provider-only workspace: alice genesis (prepare/commit), bob invited and installed. */
async function providerWorkspace() {
  const wsId = randomUuidV4();
  const alice = fakeProvider();
  const bob = fakeProvider();
  const aliceRing = new E1WorkspaceKeyring();
  const bobRing = new E1WorkspaceKeyring();
  const genesis = await aliceRing.prepareEncryptedWorkspaceGenesis({ workspace_uuid: wsId, issuerIdentity: alice.provider, capability_set_digest: capDigest });
  await aliceRing.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: genesis.candidate_id, acceptedPolicyEventId: genesis.policyEvent.id });
  const inv = await aliceRing.createInviteAnchorWith({
    workspace_uuid: wsId, inviterIdentity: alice.provider, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac', recipient_pubkey: bob.pk,
  });
  const rp = await bobRing.signRecipientProof({ anchorEvent: inv.anchorEvent, recipientIdentity: bob.provider, inviteSecret: inv.inviteSecret! });
  const grants = await aliceRing.issueInviteKeyGrants({
    workspace_uuid: wsId, inviterIdentity: alice.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: rp, inviteSecret: inv.inviteSecret!,
  });
  await bobRing.installKeyGrant({
    grantEvent: grants.grantEvents[0]!,
    recipientIdentity: bob.provider,
    expectedRecipientPubkey: bob.pk,
    epochEvents: [genesis.epochEvent!],
    policyEvent: genesis.policyEvent,
    trust: { kind: 'invite', pin: { inviter_pubkey: alice.pk, anchor_event_id: inv.anchorEvent.id }, anchorEvent: inv.anchorEvent, recipientProofEvent: rp },
  });
  return { wsId, alice, bob, aliceRing, bobRing, genesis, inv, rp, grants };
}

/** Test-only: recover an epoch key from a grant addressed to a synthetic recipient (leak oracle). */
async function keyFromGrant(grantEvent: Event, recipient: { sk: Uint8Array; pk: string }, epochEvent: Event, trust: Parameters<typeof unwrapAndVerifyKeyGrant>[0]['trust']) {
  const got = await unwrapAndVerifyKeyGrant({
    grantEvent, recipientSecretKey: recipient.sk, expectedRecipientPubkey: recipient.pk,
    verifiedEpochEventsByEpoch: new Map([[parseEpochManifestEvent(epochEvent).epoch, epochEvent]]), trust,
  });
  return got.installedKeys[0]!.keyBytes;
}

describe('ENC-02 external identity provider seam (SDK)', () => {
  const T = 1_796_400_000;
  // E(1)-shaped payload; index 7 (issuer_pubkey) is set to the signer by each test.
  const payload = () => ['nstack-epoch', '1', randomUuidV4(), '1', randomUuidV4(), encodeBase64Url(randomBytes(32)), '', '', randomUuidV4(), ''];

  test('provider signature matches the direct-secret template exactly', async () => {
    const p = fakeProvider();
    const body = payload();
    body[7] = p.pk;
    const viaProvider = await signE1EventWith(p.provider, 'nstack-epoch-v1', body, T);
    const direct = signE1Event('nstack-epoch-v1', body, p.sk, T);
    expect(verifyNostrEventUncached(viaProvider)).toBe(true);
    expect([viaProvider.kind, viaProvider.created_at, viaProvider.content, viaProvider.pubkey, JSON.stringify(viaProvider.tags)])
      .toEqual([direct.kind, direct.created_at, direct.content, direct.pubkey, JSON.stringify(direct.tags)]);
    expect(viaProvider.id).toBe(direct.id);
    expect((await signE1EventWith(p.sk, 'nstack-epoch-v1', body, T)).id).toBe(direct.id);
  });

  test('identity, template, id/signature and provider-shape swaps are rejected', async () => {
    const body = payload();
    const other = generateSecretKey();
    const cases: [string, ProviderFaults | { pubkeyHex: unknown }][] = [
      ['signs with another key', { signEvent: (t) => finalizeEvent(t, other) }],
      ['claims expected pubkey but signs with another key', { signEvent: (t, h) => ({ ...finalizeEvent(t, other), pubkey: h(t).pubkey }) }],
      ['created_at + 1', { signEvent: (t, h) => h({ ...t, created_at: t.created_at + 1 }) }],
      ['different kind', { signEvent: (t, h) => h({ ...t, kind: 1 }) }],
      ['extra tag', { signEvent: (t, h) => h({ ...t, tags: [...t.tags, ['p', getPublicKey(other)]] }) }],
      ['changed protocol tag', { signEvent: (t, h) => h({ ...t, tags: [['protocol', 'nstack-policy-v1']] }) }],
      ['content altered by whitespace', { signEvent: (t, h) => h({ ...t, content: `${t.content} ` }) }],
      ['wrong id', { signEvent: (t, h) => ({ ...h(t), id: 'a'.repeat(64) }) }],
      ['bad signature', { signEvent: (t, h) => ({ ...h(t), sig: 'b'.repeat(128) }) }],
      ['throws', { signEvent: () => { throw new Error('user rejected'); } }],
      ['returns undefined', { signEvent: () => undefined }],
      ['returns a string', { signEvent: () => 'signed' }],
      ['returns an array', { signEvent: () => [] }],
    ];
    for (const [name, faults] of cases) {
      const p = fakeProvider(undefined, faults as ProviderFaults);
      const b = [...body];
      b[7] = p.pk;
      await expect(signE1EventWith(p.provider, 'nstack-epoch-v1', b, T), name).rejects.toMatchObject({ code: INVALID });
    }
    // A previously signed, fully valid event for a different template is replayed.
    const p = fakeProvider();
    const b1 = [...body];
    b1[7] = p.pk;
    const older = await signE1EventWith(p.provider, 'nstack-epoch-v1', b1, T);
    const replayer = fakeProvider(p.sk, { signEvent: () => older });
    const b2 = [...b1];
    b2[8] = randomUuidV4();
    await expectCode(signE1EventWith(replayer.provider, 'nstack-epoch-v1', b2, T), INVALID);
    await expectCode(signE1EventWith(replayer.provider, 'nstack-epoch-v1', b1, T + 5), INVALID);
    // Expected identity mismatch is refused before the provider is asked to sign.
    await expectCode(signE1EventWith(p.provider, 'nstack-epoch-v1', b1, T, { expectedPubkey: getPublicKey(other) }), INVALID);
  });

  test('provider pubkey must be canonical and stable; template copies isolate the provider', async () => {
    const body = payload();
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    for (const bad of [pk.toUpperCase(), `npub1${pk.slice(0, 50)}`, pk.slice(0, 63), 42]) {
      const p = { ...fakeProvider(sk).provider, pubkeyHex: bad as string };
      await expectCode(signE1EventWith(p, 'nstack-epoch-v1', body, T), INVALID);
    }
    // Account switch mid-operation: the getter changes value after signing.
    const honest = fakeProvider(sk);
    let reads = 0;
    const switching: E1IdentityProvider = {
      get pubkeyHex() { reads += 1; return reads > 1 ? getPublicKey(generateSecretKey()) : pk; },
      signEvent: honest.provider.signEvent,
      nip44Encrypt: honest.provider.nip44Encrypt,
      nip44Decrypt: honest.provider.nip44Decrypt,
    };
    const b = [...body];
    b[7] = pk;
    await expectCode(signE1EventWith(switching, 'nstack-epoch-v1', b, T), INVALID);
    // Provider mutates its argument and signs the mutated template: rejected against the original.
    const mutator = fakeProvider(sk, {
      signEvent: (t, h) => {
        t.content = t.content.replace('nstack-epoch', 'nstack-epocH');
        t.tags.push(['x', 'y']);
        return h(t);
      },
    });
    await expectCode(signE1EventWith(mutator.provider, 'nstack-epoch-v1', b, T), INVALID);
    expect((await signE1EventWith(honest.provider, 'nstack-epoch-v1', b, T)).content).toContain('"nstack-epoch"');
  });

  test('grant provider path encrypts the exact key-bag to the exact peer', async () => {
    const recipient = fakeProvider();
    const wsId = randomUuidV4();
    const epochKey = randomBytes(32);
    const keyId = randomUuidV4();
    const epochSigner = generateSecretKey();
    const { computeKeyCommitment, buildEpochManifestJ } = await import('../src/crypto/workspace-e1.ts');
    const commitment = await computeKeyCommitment(epochKey, wsId, '1', keyId);
    const e1 = signE1Event('nstack-epoch-v1', buildEpochManifestJ({
      workspace_uuid: wsId, epoch: '1', key_id: keyId, key_commitment: commitment, previous_epoch_digest: '',
      issuer_pubkey: getPublicKey(epochSigner), operation_uuid: randomUuidV4(), prev_key_proof: '',
    }), epochSigner, T);
    const base = {
      workspace_uuid: wsId, recipient_pubkey: recipient.pk, grant_uuid: randomUuidV4(), invitation_uuid: '', recipient_proof_event_id: '',
      grant_reason: 'recovery_rewrap' as const, policy_generation: '1', created_seconds: T,
      keys: [{ epoch: '1', key_id: keyId, epoch_manifest_digest: e1.id, keyBytes: epochKey }],
      recipientAuthorization: { kind: 'verified_holder' as const, verifiedHolderPubkeys: new Set([recipient.pk]) },
    };
    const issuer = fakeProvider();
    const ok = await createKeyGrantEvent({ ...base, issuerIdentity: issuer.provider });
    expect(ok.event.pubkey).toBe(issuer.pk);
    const installed = await unwrapAndVerifyKeyGrant({
      grantEvent: ok.event, decryptNip44: (p, c) => recipient.provider.nip44Decrypt(p, c), expectedRecipientPubkey: recipient.pk,
      verifiedEpochEventsByEpoch: new Map([['1', e1]]),
      trust: { kind: 'recovery_rewrap', pin: { issuer_pubkey: issuer.pk, anchor_epoch_event_id: e1.id } },
    });
    expect(bytesToHex(installed.installedKeys[0]!.keyBytes)).toBe(bytesToHex(epochKey));

    const wrongPeer = getPublicKey(generateSecretKey());
    const faults: [string, ProviderFaults][] = [
      ['encrypts to a different peer', { nip44Encrypt: (_p, pt, h) => h(wrongPeer, pt) }],
      ['encrypts a different plaintext', { nip44Encrypt: (p, pt, h) => h(p, pt.replace('nstack-key-bag', 'nstack-key-baG')) }],
      ['returns the plaintext', { nip44Encrypt: (_p, pt) => pt }],
      ['returns malformed base64', { nip44Encrypt: () => '***' }],
      ['returns a non-string', { nip44Encrypt: () => 7 }],
      ['decrypt returns a different plaintext', { nip44Decrypt: () => '["nstack-key-bag"]' }],
      ['encrypt throws', { nip44Encrypt: () => { throw new Error('denied'); } }],
    ];
    for (const [name, f] of faults) {
      const bad = fakeProvider(undefined, f);
      await expect(createKeyGrantEvent({ ...base, issuerIdentity: bad.provider }), name).rejects.toMatchObject({ code: INVALID });
    }
    await expectCode(createKeyGrantEvent({ ...base, issuerIdentity: issuer.provider, issuerSecretKey: issuer.sk } as never), INVALID);
    await expectCode(createKeyGrantEvent({ ...base } as never), INVALID);
    await expectCode(
      e1DeterministicVectorsOnly.createKeyGrantEvent({ ...base, issuerIdentity: issuer.provider, nip44Nonce: randomBytes(32) } as never),
      INVALID,
    );
  });
});

describe('ENC-02 keyring with external providers, prepared changes and protected state', () => {
  test('provider-only flow: genesis, invite/RP, history grant/install, member roll, fence, restore', async () => {
    const { wsId, alice, bob, aliceRing, bobRing } = await providerWorkspace();
    expect(bobRing.getWorkspaceStatus(wsId).held_epochs).toEqual(['1']);

    const roll = await aliceRing.prepareEpochRotation({
      workspace_uuid: wsId, issuerIdentity: alice.provider, recipientPubkeys: [bob.pk], currentMemberPubkeys: [alice.pk, bob.pk],
    });
    await aliceRing.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.policyEvent.id });
    await bobRing.installKeyGrant({
      grantEvent: roll.grantEvents[0]!, recipientIdentity: bob.provider, expectedRecipientPubkey: bob.pk,
      epochEvents: [roll.epochEvent!], policyEvent: roll.policyEvent,
    });
    expect(bobRing.getWorkspaceStatus(wsId).active_epoch).toBe(2);

    const fence = await aliceRing.prepareCompromiseFence({ workspace_uuid: wsId, issuerIdentity: alice.provider });
    await aliceRing.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: fence.candidate_id, acceptedPolicyEventId: fence.policyEvent.id });
    await bobRing.verifyAndApplyPolicyUpdate({ workspace_uuid: wsId, policyEvent: fence.policyEvent });
    expect(bobRing.getWorkspaceStatus(wsId)).toMatchObject({ mode: 'encrypted_paused', policy_generation: 3 });

    const msg = await aliceRing.encryptWithActiveEpoch({
      workspace_uuid: wsId, app_namespace: 'flightdeck', family: 'message', record_uuid: randomUuidV4(), revision_write_uuid: randomUuidV4(),
      purpose: 'record', channel_uuid: randomUuidV4(), thread_uuid: '', scope_uuid: randomUuidV4(), parent_family: '', parent_record_uuid: '',
      thread_mode: 'none', plaintext: new TextEncoder().encode('provider-only secret'),
    });
    const protector = await webCryptoProtector();
    const binding = { principal_pubkey: bob.pk, device_id: 'bob-laptop' };
    const blob = await bobRing.exportProtectedState({ workspace_uuid: wsId, protector, binding });
    const restored = new E1WorkspaceKeyring();
    expect((await restored.importProtectedState({ blob, workspace_uuid: wsId, protector, binding })).held_epochs).toEqual(['1', '2']);
    const h = msg.header;
    const out = await restored.decryptForWorkspace({
      workspace_uuid: wsId, epoch: h.epoch, containerBytes: msg.containerBytes, expectedContentDigest: msg.contentDigest,
      expectedContext: {
        workspace_uuid: h.workspace_uuid, app_namespace: h.app_namespace, family: h.family, record_uuid: h.record_uuid,
        revision_write_uuid: h.revision_write_uuid, purpose: h.purpose, channel_uuid: h.channel_uuid, thread_uuid: h.thread_uuid,
        scope_uuid: h.scope_uuid, parent_family: h.parent_family, parent_record_uuid: h.parent_record_uuid, thread_mode: h.thread_mode,
      },
    });
    expect(new TextDecoder().decode(out.plaintext)).toBe('provider-only secret');
  });

  test('roll recipients must be verified holders AND current members; removed former holder refused', async () => {
    const { wsId, alice, bob, aliceRing } = await providerWorkspace();
    const before = JSON.stringify(aliceRing.getWorkspaceStatus(wsId));
    // Bob is a verified holder but was removed from the workspace (not in the current snapshot).
    await expectCode(
      aliceRing.prepareEpochRotation({ workspace_uuid: wsId, issuerIdentity: alice.provider, recipientPubkeys: [bob.pk], currentMemberPubkeys: [alice.pk] }),
      UNVERIFIED,
    );
    // A server-listed member who never went through IA/RP is still not a verified holder.
    const injected = getPublicKey(generateSecretKey());
    await expectCode(
      aliceRing.prepareEpochRotation({ workspace_uuid: wsId, issuerIdentity: alice.provider, recipientPubkeys: [injected], currentMemberPubkeys: [alice.pk, bob.pk, injected] }),
      UNVERIFIED,
    );
    await expectCode(
      aliceRing.prepareEpochRotation({ workspace_uuid: wsId, issuerIdentity: alice.provider, recipientPubkeys: [bob.pk] } as never),
      UNVERIFIED,
    );
    expect(JSON.stringify(aliceRing.getWorkspaceStatus(wsId))).toBe(before);
    expect(aliceRing.getPreparedPolicyChange(wsId)).toBeNull();
    const ok = await aliceRing.prepareEpochRotation({ workspace_uuid: wsId, issuerIdentity: alice.provider, recipientPubkeys: [bob.pk], currentMemberPubkeys: [alice.pk, bob.pk] });
    // bob's grant plus the issuer's own self-device grant, each with exactly one tag.
    expect(ok.grantEvents.map((g) => g.tags.length)).toEqual([1, 1]);
  });

  test('every async provider failure leaves committed state, pins and challenges unchanged', async () => {
    const { wsId, alice, bob, aliceRing, bobRing, genesis, inv, rp, grants } = await providerWorkspace();
    const before = JSON.stringify(aliceRing.getWorkspaceStatus(wsId));
    const holdersBefore = aliceRing.getVerifiedHolders(wsId);
    let n = 0;
    const flaky = fakeProvider(alice.sk, { signEvent: (t, h) => { n += 1; if (n === 2) throw new Error('popup closed'); return h(t); } });
    await expectCode(aliceRing.prepareEpochRotation({ workspace_uuid: wsId, issuerIdentity: flaky.provider, recipientPubkeys: [bob.pk], currentMemberPubkeys: [alice.pk, bob.pk] }), INVALID);
    const badGrant = fakeProvider(alice.sk, { nip44Encrypt: (_p, pt, h) => h(getPublicKey(generateSecretKey()), pt) });
    await expectCode(aliceRing.prepareEpochRotation({ workspace_uuid: wsId, issuerIdentity: badGrant.provider, recipientPubkeys: [bob.pk], currentMemberPubkeys: [alice.pk, bob.pk] }), INVALID);
    const swapped = fakeProvider();
    await expectCode(aliceRing.prepareCompromiseFence({ workspace_uuid: wsId, issuerIdentity: fakeProvider(alice.sk, { signEvent: (t) => finalizeEvent(t, swapped.sk) }).provider }), INVALID);
    await expectCode(aliceRing.prepareCompromiseFence({ workspace_uuid: wsId, issuerIdentity: swapped.provider }), UNVERIFIED);
    await expectCode(aliceRing.prepareCompromiseFence({ workspace_uuid: wsId, issuerIdentity: alice.provider, issuerSecretKey: alice.sk } as never), INVALID);
    await expectCode(aliceRing.prepareCompromiseFence({ workspace_uuid: wsId } as never), INVALID);
    expect(JSON.stringify(aliceRing.getWorkspaceStatus(wsId))).toBe(before);
    expect(aliceRing.getVerifiedHolders(wsId)).toEqual(holdersBefore);
    expect(aliceRing.getPreparedPolicyChange(wsId)).toBeNull();

    // Genesis provider failure creates no workspace and no pending change.
    const fresh = new E1WorkspaceKeyring();
    const ws2 = randomUuidV4();
    let g = 0;
    const flakyGenesis = fakeProvider(alice.sk, { signEvent: (t, h) => { g += 1; if (g === 2) throw new Error('popup closed'); return h(t); } });
    await expectCode(fresh.prepareEncryptedWorkspaceGenesis({ workspace_uuid: ws2, issuerIdentity: flakyGenesis.provider, capability_set_digest: capDigest }), INVALID);
    expect(g).toBe(2);
    expect(fresh.getWorkspaceStatus(ws2).mode).toBe('uninitialized');
    expect(fresh.getPreparedPolicyChange(ws2)).toBeNull();

    // Invite grant provider failure does not consume the challenge; a later honest issuance works.
    const carol = fakeProvider();
    const carolRing = new E1WorkspaceKeyring();
    const invC = await aliceRing.createInviteAnchorWith({ workspace_uuid: wsId, inviterIdentity: alice.provider, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac', recipient_pubkey: carol.pk });
    const rpC = await carolRing.signRecipientProof({ anchorEvent: invC.anchorEvent, recipientIdentity: carol.provider, inviteSecret: invC.inviteSecret! });
    await expectCode(aliceRing.issueInviteKeyGrants({ workspace_uuid: wsId, inviterIdentity: badGrant.provider, anchorEvent: invC.anchorEvent, recipientProofEvent: rpC, inviteSecret: invC.inviteSecret! }), INVALID);
    expect(aliceRing.getVerifiedHolders(wsId)).toEqual(holdersBefore);
    const good = await aliceRing.issueInviteKeyGrants({ workspace_uuid: wsId, inviterIdentity: alice.provider, anchorEvent: invC.anchorEvent, recipientProofEvent: rpC, inviteSecret: invC.inviteSecret! });
    expect(good.recipient_pubkey).toBe(carol.pk);

    // Recipient install with a failing or mismatched provider leaves the recipient unchanged.
    const bobBefore = JSON.stringify(bobRing.getWorkspaceStatus(wsId));
    const installBase = {
      grantEvent: grants.grantEvents[0]!, expectedRecipientPubkey: bob.pk, epochEvents: [genesis.epochEvent!], policyEvent: genesis.policyEvent,
      trust: { kind: 'invite' as const, pin: { inviter_pubkey: alice.pk, anchor_event_id: inv.anchorEvent.id }, anchorEvent: inv.anchorEvent, recipientProofEvent: rp },
    };
    const freshBob = new E1WorkspaceKeyring();
    await expectCode(freshBob.installKeyGrant({ ...installBase, recipientIdentity: fakeProvider(bob.sk, { nip44Decrypt: () => { throw new Error('locked'); } }).provider }), INVALID);
    await expectCode(freshBob.installKeyGrant({ ...installBase, recipientIdentity: carol.provider }), INVALID);
    await expectCode(freshBob.installKeyGrant({ ...installBase, recipientIdentity: bob.provider, recipientSecretKey: bob.sk }), INVALID);
    expect(freshBob.getWorkspaceStatus(wsId).mode).toBe('uninitialized');
    expect(JSON.stringify(bobRing.getWorkspaceStatus(wsId))).toBe(bobBefore);
  });

  test('prepared changes: no head advance before acceptance; reject/uncertain/accept are exact and single', async () => {
    const { wsId, alice, bob, aliceRing, bobRing } = await providerWorkspace();
    const committed = committedOf(aliceRing, wsId);
    const roll = await aliceRing.prepareEpochRotation({ workspace_uuid: wsId, issuerIdentity: alice.provider, recipientPubkeys: [bob.pk], currentMemberPubkeys: [alice.pk, bob.pk] });
    expect(committedOf(aliceRing, wsId)).toBe(committed);
    expect(aliceRing.getWorkspaceStatus(wsId).pending_candidate_id).toBe(roll.candidate_id);
    expect(roll.base_policy_event_id).not.toBeNull();
    expect(Object.isFrozen(roll) && Object.isFrozen(roll.policyEvent) && Object.isFrozen(roll.grantEvents)).toBe(true);
    expect(() => { (roll.policyEvent as { content: string }).content = 'x'; }).toThrow();
    // Uncertain receipt: a second prepare cannot create another rotation; retries get identical bytes.
    await expectCode(aliceRing.prepareEpochRotation({ workspace_uuid: wsId, issuerIdentity: alice.provider, recipientPubkeys: [bob.pk], currentMemberPubkeys: [alice.pk, bob.pk] }), CONFLICT);
    await expectCode(aliceRing.prepareCompromiseFence({ workspace_uuid: wsId, issuerIdentity: alice.provider }), CONFLICT);
    const again = aliceRing.getPreparedPolicyChange(wsId)!;
    expect(JSON.stringify(again)).toBe(JSON.stringify(roll));
    // Acceptance of anything other than this exact candidate is refused and keeps the candidate.
    await expectCode(aliceRing.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: 'f'.repeat(64) }), CONFLICT);
    await expectCode(aliceRing.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: 'e'.repeat(64), acceptedPolicyEventId: 'e'.repeat(64) }), CONFLICT);
    expect(aliceRing.getPreparedPolicyChange(wsId)?.candidate_id).toBe(roll.candidate_id);
    expect(committedOf(aliceRing, wsId)).toBe(committed);

    // Crash during the uncertain window: protected state carries the candidate and its private key.
    const protector = await webCryptoProtector();
    const binding = { principal_pubkey: alice.pk, device_id: 'alice-browser' };
    const blob = await aliceRing.exportProtectedState({ workspace_uuid: wsId, protector, binding });
    const resumed = new E1WorkspaceKeyring();
    await resumed.importProtectedState({ blob, workspace_uuid: wsId, protector, binding });
    expect(JSON.stringify(resumed.getPreparedPolicyChange(wsId))).toBe(JSON.stringify(roll));
    expect(committedOf(resumed, wsId)).toBe(committed);
    // Server later confirms acceptance of the exact candidate: commit applies it exactly once.
    const status = await resumed.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.policyEvent.id });
    expect(status).toMatchObject({ active_epoch: 2, policy_generation: 2, held_epochs: ['1', '2'] });
    await expectCode(resumed.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.policyEvent.id }), CONFLICT);
    await bobRing.installKeyGrant({ grantEvent: roll.grantEvents[0]!, recipientIdentity: bob.provider, expectedRecipientPubkey: bob.pk, epochEvents: [roll.epochEvent!], policyEvent: roll.policyEvent });

    // Definitive HTTP rejection on the original ring: discard leaves committed state intact.
    aliceRing.discardPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: roll.candidate_id });
    expect(committedOf(aliceRing, wsId)).toBe(committed);
    expect(aliceRing.getPreparedPolicyChange(wsId)).toBeNull();
    expect(() => aliceRing.discardPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: roll.candidate_id })).toThrow();

    // CAS: another member's accepted change moved the head. The stale candidate is provably dead
    // (a different event was accepted at its base), so applying the remote head drops it and zeroes
    // its key; it can never commit, and exports stay restorable.
    const bobFence = await bobRing.prepareCompromiseFence({ workspace_uuid: wsId, issuerIdentity: bob.provider });
    await bobRing.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: bobFence.candidate_id, acceptedPolicyEventId: bobFence.policyEvent.id });
    const stale = await resumed.prepareCompromiseFence({ workspace_uuid: wsId, issuerIdentity: alice.provider });
    await resumed.verifyAndApplyPolicyUpdate({ workspace_uuid: wsId, policyEvent: bobFence.policyEvent });
    const headAfter = committedOf(resumed, wsId);
    expect(resumed.getWorkspaceStatus(wsId).pending_candidate_id).toBeNull();
    await expectCode(resumed.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: stale.candidate_id, acceptedPolicyEventId: stale.policyEvent.id }), CONFLICT);
    expect(committedOf(resumed, wsId)).toBe(headAfter);
    expect(resumed.getPreparedPolicyChange(wsId)).toBeNull();

    // Genesis prepare/accept also survives a crash before acceptance.
    const ws3 = randomUuidV4();
    const solo = new E1WorkspaceKeyring();
    const g = await solo.prepareEncryptedWorkspaceGenesis({ workspace_uuid: ws3, issuerIdentity: alice.provider, capability_set_digest: capDigest });
    expect(solo.getWorkspaceStatus(ws3).mode).toBe('uninitialized');
    const gBlob = await solo.exportProtectedState({ workspace_uuid: ws3, protector, binding });
    const solo2 = new E1WorkspaceKeyring();
    await solo2.importProtectedState({ blob: gBlob, workspace_uuid: ws3, protector, binding });
    expect(solo2.getWorkspaceStatus(ws3).mode).toBe('uninitialized');
    await solo2.commitPreparedPolicyChange({ workspace_uuid: ws3, candidate_id: g.candidate_id, acceptedPolicyEventId: g.policyEvent.id });
    expect(solo2.getWorkspaceStatus(ws3)).toMatchObject({ mode: 'encrypted_active', active_epoch: 1, held_epochs: ['1'] });
  });

  test('protected state: tamper, workspace/principal/device swap, rollback, fork and M6 replay after restore', async () => {
    const { wsId, alice, bob, aliceRing, bobRing, inv, rp, grants } = await providerWorkspace();
    const protector = await webCryptoProtector();
    const binding = { principal_pubkey: alice.pk, device_id: 'alice-browser' };
    const gen1 = await aliceRing.exportProtectedState({ workspace_uuid: wsId, protector, binding });

    const parsed = JSON.parse(gen1) as [string[], string];
    const flip = (b64: string) => {
      const bytes = Buffer.from(b64, 'base64url');
      bytes[bytes.length - 3] ^= 1;
      return bytes.toString('base64url');
    };
    const fresh = () => new E1WorkspaceKeyring();
    await expectCode(fresh().importProtectedState({ blob: JSON.stringify([parsed[0], flip(parsed[1])]), workspace_uuid: wsId, protector, binding }), INVALID);
    await expectCode(fresh().importProtectedState({ blob: gen1, workspace_uuid: randomUuidV4(), protector, binding }), INVALID);
    await expectCode(fresh().importProtectedState({ blob: gen1, workspace_uuid: wsId, protector, binding: { ...binding, principal_pubkey: bob.pk } }), INVALID);
    await expectCode(fresh().importProtectedState({ blob: gen1, workspace_uuid: wsId, protector, binding: { ...binding, device_id: 'other-device' } }), INVALID);
    const relabelled = [...parsed[0]];
    relabelled[3] = bob.pk;
    await expectCode(fresh().importProtectedState({ blob: JSON.stringify([relabelled, parsed[1]]), workspace_uuid: wsId, protector, binding: { ...binding, principal_pubkey: bob.pk } }), INVALID);
    await expectCode(fresh().importProtectedState({ blob: gen1, workspace_uuid: wsId, protector: await webCryptoProtector(), binding }), INVALID);
    // A protector that decrypts but alters the payload (e.g. a held key) fails commitment checks.
    const lying = await webCryptoProtector();
    const lyingBlob = await aliceRing.exportProtectedState({ workspace_uuid: wsId, protector: lying, binding });
    lying.tamper = (pt) => {
      const data = JSON.parse(new TextDecoder().decode(pt));
      data.epochs[0].key_b64url = encodeBase64Url(randomBytes(32));
      return new TextEncoder().encode(JSON.stringify(data));
    };
    await expectCode(fresh().importProtectedState({ blob: lyingBlob, workspace_uuid: wsId, protector: lying, binding }), INVALID);

    // Rollback: an older snapshot is refused against the caller floor and the in-memory head.
    await aliceRing.fenceCompromise({ workspace_uuid: wsId, issuerIdentity: alice.provider });
    await expect(aliceRing.importProtectedState({ blob: gen1, workspace_uuid: wsId, protector, binding }))
      .rejects.toMatchObject({ code: E1_ERROR_CODES.STALE_EPOCH });
    await expect(fresh().importProtectedState({ blob: gen1, workspace_uuid: wsId, protector, binding, minimumPolicyGeneration: 2 }))
      .rejects.toMatchObject({ code: E1_ERROR_CODES.STALE_EPOCH });
    // Fork: a different generation-2 head than the one held in memory is equivocation.
    const forkRing = fresh();
    await forkRing.importProtectedState({ blob: gen1, workspace_uuid: wsId, protector, binding });
    await forkRing.manualRotateEpoch({ workspace_uuid: wsId, issuerIdentity: alice.provider, recipientPubkeys: [], currentMemberPubkeys: [alice.pk] });
    const forkBlob = await forkRing.exportProtectedState({ workspace_uuid: wsId, protector, binding });
    const aliceBefore = JSON.stringify(aliceRing.getWorkspaceStatus(wsId));
    await expectCode(aliceRing.importProtectedState({ blob: forkBlob, workspace_uuid: wsId, protector, binding }), INVALID);
    expect(JSON.stringify(aliceRing.getWorkspaceStatus(wsId))).toBe(aliceBefore);

    // M6 survives restore: a different proof over the consumed challenge is refused; the same RP replays.
    const restored = fresh();
    await restored.importProtectedState({ blob: await aliceRing.exportProtectedState({ workspace_uuid: wsId, protector, binding }), workspace_uuid: wsId, protector, binding });
    // A second, different RP over the same consumed (invitation, challenge).
    const bobSecondRp = await bobRing.signRecipientProof({ anchorEvent: inv.anchorEvent, recipientIdentity: bob.provider, inviteSecret: inv.inviteSecret!, createdAt: Math.floor(Date.now() / 1000) + 1 });
    await expectCode(
      restored.issueInviteKeyGrants({ workspace_uuid: wsId, inviterIdentity: alice.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: bobSecondRp, inviteSecret: inv.inviteSecret! }),
      UNVERIFIED,
    );
    const replay = await restored.issueInviteKeyGrants({ workspace_uuid: wsId, inviterIdentity: alice.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: rp, inviteSecret: inv.inviteSecret! });
    expect(replay.grantEvents.map((g) => g.id)).toEqual(grants.grantEvents.map((g) => g.id));
    expect(restored.getVerifiedHolders(wsId)).toEqual(aliceRing.getVerifiedHolders(wsId));

    // The existing passphrase backup keeps working through the shared core (and also carries M6).
    const backup = await aliceRing.exportOfflineRecoveryBackup('correct-horse-battery-staple', wsId);
    const fromBackup = fresh();
    await fromBackup.importOfflineRecoveryBackup(backup, 'correct-horse-battery-staple');
    await expectCode(
      fromBackup.issueInviteKeyGrants({ workspace_uuid: wsId, inviterIdentity: alice.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: bobSecondRp, inviteSecret: inv.inviteSecret! }),
      UNVERIFIED,
    );
    const pp = passphraseStateProtector('correct-horse-battery-staple');
    const ppBlob = await aliceRing.exportProtectedState({ workspace_uuid: wsId, protector: pp, binding });
    await fresh().importProtectedState({ blob: ppBlob, workspace_uuid: wsId, protector: pp, binding });
    await expectCode(fresh().importProtectedState({ blob: ppBlob, workspace_uuid: wsId, protector: passphraseStateProtector('wrong-passphrase-1234'), binding }), INVALID);
  });

  test('no held or prepared key bytes in JSON, inspect, errors, descriptors or protected blobs', async () => {
    const { wsId, alice, bob, aliceRing, genesis, inv, rp, grants } = await providerWorkspace();
    const roll = await aliceRing.prepareEpochRotation({ workspace_uuid: wsId, issuerIdentity: alice.provider, recipientPubkeys: [bob.pk], currentMemberPubkeys: [alice.pk, bob.pk] });
    const k1 = await keyFromGrant(grants.grantEvents[0]!, bob, genesis.epochEvent!, {
      kind: 'invite', pin: { inviter_pubkey: alice.pk, anchor_event_id: inv.anchorEvent.id }, anchorEvent: inv.anchorEvent, recipientProofEvent: rp,
    });
    const k2 = await keyFromGrant(roll.grantEvents[0]!, bob, roll.epochEvent!, { kind: 'epoch_roll', heldEpochEvent: genesis.epochEvent!, heldEpochKey: k1 });
    const needles = [k1, k2].flatMap((k) => [bytesToHex(k), encodeBase64Url(k), Buffer.from(k).toString('base64')]);
    const protector = await webCryptoProtector();
    const blob = await aliceRing.exportProtectedState({ workspace_uuid: wsId, protector, binding: { principal_pubkey: alice.pk, device_id: 'd' } });
    const errors: string[] = [];
    for (const attempt of [
      () => aliceRing.importProtectedState({ blob: blob.replace(/.$/, ''), workspace_uuid: wsId, protector, binding: { principal_pubkey: alice.pk, device_id: 'd' } }),
      () => aliceRing.prepareEpochRotation({ workspace_uuid: wsId, issuerIdentity: alice.provider, recipientPubkeys: [], currentMemberPubkeys: [] }),
      () => aliceRing.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: '0'.repeat(64) }),
    ]) {
      try {
        await attempt();
      } catch (e) {
        errors.push(`${(e as Error).message} ${(e as Error).stack ?? ''}`);
      }
    }
    expect(errors.length).toBe(3);
    const surfaces = [
      JSON.stringify(aliceRing),
      Bun.inspect(aliceRing),
      String(aliceRing),
      JSON.stringify(Object.keys(aliceRing)),
      JSON.stringify(aliceRing.getPreparedPolicyChange(wsId)),
      JSON.stringify(aliceRing.getWorkspaceStatus(wsId)),
      blob,
      ...errors,
    ];
    for (const s of surfaces) {
      for (const n of needles) expect(s.includes(n)).toBe(false);
    }
    expect(Object.keys(aliceRing)).toEqual([]);
  });
});
