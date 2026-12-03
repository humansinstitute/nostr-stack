import { describe, expect, test } from 'bun:test';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44, type Event } from 'nostr-tools';
import {
  E1_ERROR_CODES,
  computeCapabilitySetDigest,
  createKeyGrantEvent,
  parseEpochManifestEvent,
  randomBytes,
  randomUuidV4,
  signE1EventWith,
  type E1IdentityProvider,
  type E1UnsignedEventTemplate,
} from '../src/crypto/workspace-e1.ts';
import { E1WorkspaceKeyring, type E1StateProtector } from '../src/crypto/workspace-e1-keyring.ts';

// Safety regressions for the independent ENC-02 review (F1-F10). Synthetic identities only; the
// fake NIP-07-shaped provider holds a test-only secret and uses vetted nostr-tools primitives.

const INVALID = E1_ERROR_CODES.INVALID_E1_ENVELOPE;
const UNVERIFIED = E1_ERROR_CODES.RECIPIENT_UNVERIFIED;
const CONFLICT = E1_ERROR_CODES.IDEMPOTENCY_CONFLICT;
const STALE = E1_ERROR_CODES.STALE_EPOCH;
const CUSTODY = E1_ERROR_CODES.MISSING_EPOCH_KEY;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

type Hooks = {
  sign?: (t: E1UnsignedEventTemplate) => Promise<void> | void;
  encrypt?: (peer: string, pt: string, honest: (p: string, x: string) => string) => Promise<string> | string;
  decrypt?: (peer: string, ct: string, honest: (p: string, x: string) => string) => Promise<string> | string;
};

function provider(sk: Uint8Array = generateSecretKey(), hooks: Hooks = {}) {
  const pk = getPublicKey(sk);
  const enc = (peer: string, pt: string) => nip44.v2.encrypt(pt, nip44.v2.utils.getConversationKey(sk, peer));
  const dec = (peer: string, ct: string) => nip44.v2.decrypt(ct, nip44.v2.utils.getConversationKey(sk, peer));
  const calls = { sign: 0 };
  const p: E1IdentityProvider = {
    pubkeyHex: pk,
    async signEvent(t) {
      calls.sign += 1;
      await hooks.sign?.(t);
      return finalizeEvent({ ...t, tags: t.tags.map((x) => [...x]) }, sk);
    },
    async nip44Encrypt(peer, pt) {
      return hooks.encrypt ? hooks.encrypt(peer, pt, enc) : enc(peer, pt);
    },
    async nip44Decrypt(peer, ct) {
      return hooks.decrypt ? hooks.decrypt(peer, ct, dec) : dec(peer, ct);
    },
  };
  return { sk, pk, provider: p, calls };
}

type GatedProtector = E1StateProtector & {
  gateProtect?: Promise<void>;
  gateUnprotect?: Promise<void>;
  tamper?: (data: Record<string, unknown>) => void;
};

async function protector(): Promise<GatedProtector> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const p: GatedProtector = {
    async protect(pt, aad) {
      await p.gateProtect;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array(aad) }, key, new Uint8Array(pt)));
      const out = new Uint8Array(12 + ct.length);
      out.set(iv, 0);
      out.set(ct, 12);
      return out;
    },
    async unprotect(ct, aad) {
      await p.gateUnprotect;
      const pt = new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: new Uint8Array(ct.subarray(0, 12)), additionalData: new Uint8Array(aad) }, key, new Uint8Array(ct.subarray(12)),
      ));
      if (!p.tamper) return pt;
      const data = JSON.parse(new TextDecoder().decode(pt));
      p.tamper(data);
      return new TextEncoder().encode(JSON.stringify(data));
    },
  };
  return p;
}

async function rejects(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ code });
}

const cap = await computeCapabilitySetDigest([['ambulando-web', 'message', '1', '2', '262144', 'enabled']]);

/** alice creates the workspace (prepare/commit) and invites bob, all through providers. */
async function workspace() {
  const wsId = randomUuidV4();
  const alice = provider();
  const bob = provider();
  const aliceRing = new E1WorkspaceKeyring();
  const bobRing = new E1WorkspaceKeyring();
  const gen = await aliceRing.prepareEncryptedWorkspaceGenesis({ workspace_uuid: wsId, issuerIdentity: alice.provider, capability_set_digest: cap });
  await aliceRing.commitPreparedPolicyChange({ workspace_uuid: wsId, candidate_id: gen.candidate_id, acceptedPolicyEventId: gen.policyEvent.id });
  const inv = await aliceRing.createInviteAnchorWith({ workspace_uuid: wsId, inviterIdentity: alice.provider, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac', recipient_pubkey: bob.pk });
  const rp = await bobRing.signRecipientProof({ anchorEvent: inv.anchorEvent, recipientIdentity: bob.provider, inviteSecret: inv.inviteSecret! });
  const grants = await aliceRing.issueInviteKeyGrants({ workspace_uuid: wsId, inviterIdentity: alice.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: rp, inviteSecret: inv.inviteSecret! });
  const trust = { kind: 'invite' as const, pin: { inviter_pubkey: alice.pk, anchor_event_id: inv.anchorEvent.id }, anchorEvent: inv.anchorEvent, recipientProofEvent: rp };
  await bobRing.installKeyGrant({ grantEvent: grants.grantEvents[0]!, recipientIdentity: bob.provider, expectedRecipientPubkey: bob.pk, epochEvents: [gen.epochEvent!], policyEvent: gen.policyEvent, trust });
  const prot = await protector();
  const binding = { principal_pubkey: alice.pk, device_id: 'alice-device' };
  return { wsId, alice, bob, aliceRing, bobRing, gen, inv, rp, grants, trust, prot, binding };
}

const status = (ring: E1WorkspaceKeyring, wsId: string) => JSON.stringify(ring.getWorkspaceStatus(wsId));

/** Timing control only: the next WebCrypto call waits on the returned gate, then all calls run normally. */
function gateNextWebCrypto() {
  const g = deferred();
  const subtle = crypto.subtle as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const names = ['digest', 'importKey', 'sign', 'deriveBits', 'encrypt', 'decrypt'];
  const originals = Object.fromEntries(names.map((n) => [n, subtle[n]!.bind(crypto.subtle)]));
  const restore = () => { for (const n of names) subtle[n] = originals[n]!; };
  let armed = true;
  let held = false;
  for (const n of names) {
    subtle[n] = async (...args: unknown[]) => {
      if (armed) { armed = false; held = true; restore(); await g.promise; }
      return originals[n]!(...args);
    };
  }
  return { release: g.resolve, restore, held: () => held };
}

describe('F1-F3: restore never weakens an existing pinned workspace', () => {
  test('F1: a newer-generation fork over a fenced head is refused; fence and floor survive', async () => {
    const w = await workspace();
    const gen1 = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    await w.aliceRing.fenceCompromise({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider });
    const fork = new E1WorkspaceKeyring();
    await fork.importProtectedState({ blob: gen1, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    await fork.manualRotateEpoch({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    await fork.manualRotateEpoch({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    const forkGen3 = await fork.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const before = status(w.aliceRing, w.wsId);
    await rejects(w.aliceRing.importProtectedState({ blob: forkGen3, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding }), INVALID);
    expect(status(w.aliceRing, w.wsId)).toBe(before);
    expect(w.aliceRing.getWorkspaceStatus(w.wsId)).toMatchObject({ compromise_fence: 'fenced', minimum_content_generation: 2, policy_generation: 2 });
    // A fresh device still recovers from the same snapshot (no pinned head to protect).
    expect((await new E1WorkspaceKeyring().importProtectedState({ blob: forkGen3, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding })).policy_generation).toBe(3);
  });

  test('F2: a newer fork that keeps epoch 1 cannot roll active_epoch back or drop E(2)/K(2)', async () => {
    const w = await workspace();
    const gen1 = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    await w.aliceRing.manualRotateEpoch({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    const fork = new E1WorkspaceKeyring();
    await fork.importProtectedState({ blob: gen1, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    await fork.fenceCompromise({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider });
    await fork.fenceCompromise({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider });
    expect(fork.getWorkspaceStatus(w.wsId)).toMatchObject({ policy_generation: 3, active_epoch: 1 });
    const forkBlob = await fork.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    await rejects(w.aliceRing.importProtectedState({ blob: forkBlob, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding }), INVALID);
    expect(w.aliceRing.getWorkspaceStatus(w.wsId)).toMatchObject({ policy_generation: 2, active_epoch: 2, held_epochs: ['1', '2'] });
  });

  test('F3: a current_only snapshot from a conflicting fork cannot erase pinned epochs', async () => {
    const w = await workspace();
    const gen1 = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    await w.aliceRing.manualRotateEpoch({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    const fork = new E1WorkspaceKeyring();
    await fork.importProtectedState({ blob: gen1, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    await fork.manualRotateEpoch({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    const roll3 = await fork.manualRotateEpoch({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    const carol = provider();
    const carolRing = new E1WorkspaceKeyring();
    const invC = await fork.createInviteAnchorWith({ workspace_uuid: w.wsId, inviterIdentity: w.alice.provider, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac', recipient_pubkey: carol.pk });
    const rpC = await carolRing.signRecipientProof({ anchorEvent: invC.anchorEvent, recipientIdentity: carol.provider, inviteSecret: invC.inviteSecret! });
    const gC = await fork.issueInviteKeyGrants({ workspace_uuid: w.wsId, inviterIdentity: w.alice.provider, anchorEvent: invC.anchorEvent, recipientProofEvent: rpC, inviteSecret: invC.inviteSecret!, historyGrantMode: 'current_only' });
    await carolRing.installKeyGrant({
      grantEvent: gC.grantEvents[0]!, recipientIdentity: carol.provider, expectedRecipientPubkey: carol.pk, epochEvents: [roll3.epochEvent], policyEvent: roll3.policyEvent,
      trust: { kind: 'invite', pin: { inviter_pubkey: w.alice.pk, anchor_event_id: invC.anchorEvent.id }, anchorEvent: invC.anchorEvent, recipientProofEvent: rpC },
    });
    const onlyE3 = await carolRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const before = status(w.aliceRing, w.wsId);
    await rejects(w.aliceRing.importProtectedState({ blob: onlyE3, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding }), INVALID);
    expect(status(w.aliceRing, w.wsId)).toBe(before);
  });
});

describe('F4: exports always round-trip; dead candidates are dropped, accepted ones adopted', () => {
  test('stale prepared fence + remote fence: protected and offline exports restore', async () => {
    const w = await workspace();
    const stale = await w.aliceRing.prepareCompromiseFence({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider });
    const bobFence = await w.bobRing.fenceCompromise({ workspace_uuid: w.wsId, issuerIdentity: w.bob.provider });
    await w.aliceRing.verifyAndApplyPolicyUpdate({ workspace_uuid: w.wsId, policyEvent: bobFence.policyEvent });
    expect(w.aliceRing.getWorkspaceStatus(w.wsId).pending_candidate_id).toBeNull();
    const blob = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const offline = await w.aliceRing.exportOfflineRecoveryBackup('correct-horse-battery-staple', w.wsId);
    const a = await new E1WorkspaceKeyring().importProtectedState({ blob, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const b = await new E1WorkspaceKeyring().importOfflineRecoveryBackup(offline, 'correct-horse-battery-staple');
    for (const s of [a, b]) expect(s).toMatchObject({ policy_generation: 2, compromise_fence: 'fenced', pending_candidate_id: null });
    // The dead candidate is never resurrected in this session, even from an older same-head copy.
    expect(w.aliceRing.getPreparedPolicyChange(w.wsId)).toBeNull();
    void stale;
  });

  test('prepared genesis superseded by an installed invite grant: export restores', async () => {
    const w = await workspace();
    const ws2 = randomUuidV4();
    const creator = new E1WorkspaceKeyring();
    await creator.prepareEncryptedWorkspaceGenesis({ workspace_uuid: ws2, issuerIdentity: w.alice.provider, capability_set_digest: cap });
    const bobWs = new E1WorkspaceKeyring();
    const bGen = await bobWs.initializeEncryptedWorkspace({ workspace_uuid: ws2, issuerIdentity: w.bob.provider, capability_set_digest: cap });
    const invA = await bobWs.createInviteAnchorWith({ workspace_uuid: ws2, inviterIdentity: w.bob.provider, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac', recipient_pubkey: w.alice.pk });
    const rpA = await creator.signRecipientProof({ anchorEvent: invA.anchorEvent, recipientIdentity: w.alice.provider, inviteSecret: invA.inviteSecret! });
    const gA = await bobWs.issueInviteKeyGrants({ workspace_uuid: ws2, inviterIdentity: w.bob.provider, anchorEvent: invA.anchorEvent, recipientProofEvent: rpA, inviteSecret: invA.inviteSecret! });
    await creator.installKeyGrant({
      grantEvent: gA.grantEvents[0]!, recipientIdentity: w.alice.provider, expectedRecipientPubkey: w.alice.pk, epochEvents: [bGen.epochEvent], policyEvent: bGen.policyEvent,
      trust: { kind: 'invite', pin: { inviter_pubkey: w.bob.pk, anchor_event_id: invA.anchorEvent.id }, anchorEvent: invA.anchorEvent, recipientProofEvent: rpA },
    });
    expect(creator.getWorkspaceStatus(ws2).pending_candidate_id).toBeNull();
    const blob = await creator.exportProtectedState({ workspace_uuid: ws2, protector: w.prot, binding: w.binding });
    expect((await new E1WorkspaceKeyring().importProtectedState({ blob, workspace_uuid: ws2, protector: w.prot, binding: w.binding })).held_epochs).toEqual(['1']);
  });

  test('own candidate arriving as the remote head is committed with its key, not lost', async () => {
    const w = await workspace();
    const roll = await w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk] });
    await w.aliceRing.verifyAndApplyPolicyUpdate({ workspace_uuid: w.wsId, policyEvent: roll.policyEvent, epochEvent: roll.epochEvent! });
    expect(w.aliceRing.getWorkspaceStatus(w.wsId)).toMatchObject({ active_epoch: 2, held_epochs: ['1', '2'], pending_candidate_id: null });
    const blob = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    expect((await new E1WorkspaceKeyring().importProtectedState({ blob, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding })).held_epochs).toEqual(['1', '2']);
  });
});

describe('F5: equal-head restore merges monotonically', () => {
  test('an older same-head snapshot cannot wipe consumed challenges or holders (M6 holds)', async () => {
    const wsId = randomUuidV4();
    const alice = provider();
    const bob = provider();
    const carol = provider();
    const ring = new E1WorkspaceKeyring();
    await ring.initializeEncryptedWorkspace({ workspace_uuid: wsId, issuerIdentity: alice.provider, capability_set_digest: cap });
    const prot = await protector();
    const binding = { principal_pubkey: alice.pk, device_id: 'd' };
    const preInvite = await ring.exportProtectedState({ workspace_uuid: wsId, protector: prot, binding });
    const inv = await ring.createInviteAnchorWith({ workspace_uuid: wsId, inviterIdentity: alice.provider, anchor_mode: 'open_onboarding', binding_mode: 'oob_secret_hmac' });
    const bobRp = await new E1WorkspaceKeyring().signRecipientProof({ anchorEvent: inv.anchorEvent, recipientIdentity: bob.provider, inviteSecret: inv.inviteSecret! });
    const carolRp = await new E1WorkspaceKeyring().signRecipientProof({ anchorEvent: inv.anchorEvent, recipientIdentity: carol.provider, inviteSecret: inv.inviteSecret! });
    await ring.issueInviteKeyGrants({ workspace_uuid: wsId, inviterIdentity: alice.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: bobRp, inviteSecret: inv.inviteSecret! });
    await ring.importProtectedState({ blob: preInvite, workspace_uuid: wsId, protector: prot, binding, minimumPolicyGeneration: 1 });
    expect(ring.getVerifiedHolders(wsId)).toContain(bob.pk);
    await rejects(ring.issueInviteKeyGrants({ workspace_uuid: wsId, inviterIdentity: alice.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: carolRp, inviteSecret: inv.inviteSecret! }), UNVERIFIED);
  });

  test('lock -> unlock -> same-head restore brings keys back without dropping lineage; discarded candidates stay dead', async () => {
    const w = await workspace();
    const roll = await w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk] });
    const withPending = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    w.aliceRing.discardPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: roll.candidate_id });
    const holders = w.aliceRing.getVerifiedHolders(w.wsId);
    w.aliceRing.lock();
    w.aliceRing.unlock();
    expect(w.aliceRing.getWorkspaceStatus(w.wsId).held_epochs).toEqual([]);
    await w.aliceRing.importProtectedState({ blob: withPending, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    expect(w.aliceRing.getWorkspaceStatus(w.wsId)).toMatchObject({ held_epochs: ['1'], pending_candidate_id: null });
    expect(w.aliceRing.getVerifiedHolders(w.wsId)).toEqual(holders);
  });

  test('bad caller floors are rejected', async () => {
    const w = await workspace();
    const blob = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      await rejects(new E1WorkspaceKeyring().importProtectedState({ blob, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding, minimumPolicyGeneration: bad }), INVALID);
    }
  });
});

describe('Re-review R1/R2: equal-head restore during in-flight operations writes live state', () => {
  test('R1: invite issuance spanning an equal-head restore records the consumption and holder; a second recipient is refused', async () => {
    const w = await workspace();
    const sameHead = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const inv = await w.aliceRing.createInviteAnchorWith({ workspace_uuid: w.wsId, inviterIdentity: w.alice.provider, anchor_mode: 'open_onboarding', binding_mode: 'oob_secret_hmac' });
    const carol = provider();
    const dave = provider();
    const rpC = await new E1WorkspaceKeyring().signRecipientProof({ anchorEvent: inv.anchorEvent, recipientIdentity: carol.provider, inviteSecret: inv.inviteSecret! });
    const rpD = await new E1WorkspaceKeyring().signRecipientProof({ anchorEvent: inv.anchorEvent, recipientIdentity: dave.provider, inviteSecret: inv.inviteSecret! });
    const gate = deferred();
    const slow = provider(w.alice.sk, { encrypt: async (peer, pt, honest) => { await gate.promise; return honest(peer, pt); } });
    const issue = w.aliceRing.issueInviteKeyGrants({ workspace_uuid: w.wsId, inviterIdentity: slow.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: rpC, inviteSecret: inv.inviteSecret! });
    await tick();
    await w.aliceRing.importProtectedState({ blob: sameHead, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    gate.resolve();
    expect((await issue).recipient_pubkey).toBe(carol.pk);
    expect(w.aliceRing.getVerifiedHolders(w.wsId)).toContain(carol.pk);
    await rejects(w.aliceRing.issueInviteKeyGrants({ workspace_uuid: w.wsId, inviterIdentity: w.alice.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: rpD, inviteSecret: inv.inviteSecret! }), UNVERIFIED);
    // The consumption is in the exported state, so a restored keyring refuses dave too.
    const blob = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const restored = new E1WorkspaceKeyring();
    await restored.importProtectedState({ blob, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    expect(restored.getVerifiedHolders(w.wsId)).toContain(carol.pk);
    await rejects(restored.issueInviteKeyGrants({ workspace_uuid: w.wsId, inviterIdentity: w.alice.provider, anchorEvent: inv.anchorEvent, recipientProofEvent: rpD, inviteSecret: inv.inviteSecret! }), UNVERIFIED);
  });

  test('R2: a remote fence verified across an equal-head restore is applied to live state', async () => {
    const w = await workspace();
    const sameHead = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const bobFence = await w.bobRing.fenceCompromise({ workspace_uuid: w.wsId, issuerIdentity: w.bob.provider });
    const g = gateNextWebCrypto();
    let applied: Promise<unknown>;
    try {
      applied = w.aliceRing.verifyAndApplyPolicyUpdate({ workspace_uuid: w.wsId, policyEvent: bobFence.policyEvent });
      await tick();
      // Verification is held at its next WebCrypto call; the equal-head restore lands meanwhile.
      expect(g.held()).toBe(true);
      await w.aliceRing.importProtectedState({ blob: sameHead, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    } finally {
      g.release();
      g.restore();
    }
    await applied;
    expect(w.aliceRing.getWorkspaceStatus(w.wsId)).toMatchObject({ policy_generation: 2, compromise_fence: 'fenced', mode: 'encrypted_paused' });
    const blob = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    expect((await new E1WorkspaceKeyring().importProtectedState({ blob, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding })).compromise_fence).toBe('fenced');
  });
});

describe('F6a: provider NIP-44 output must be canonical v2 framing for the exact key-bag', () => {
  test('passthrough, wrong version, zero nonce and wrong length are rejected; honest passes', async () => {
    const w = await workspace();
    const e1 = parseEpochManifestEvent(w.gen.epochEvent!);
    const grant = (issuer: E1IdentityProvider) => createKeyGrantEvent({
      workspace_uuid: w.wsId, issuerIdentity: issuer, recipient_pubkey: w.bob.pk, grant_uuid: randomUuidV4(), invitation_uuid: '', recipient_proof_event_id: '',
      grant_reason: 'epoch_roll', policy_generation: '1', created_seconds: Math.floor(Date.now() / 1000),
      keys: [{ epoch: '1', key_id: e1.key_id, epoch_manifest_digest: w.gen.epochEvent!.id, keyBytes: randomBytes(32) }],
      recipientAuthorization: { kind: 'verified_holder', verifiedHolderPubkeys: new Set([w.bob.pk]) },
    });
    const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
    const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
    const mutate = (fn: (bytes: Uint8Array) => Uint8Array) => {
      const memo = new Map<string, string>();
      return provider(w.alice.sk, {
        encrypt: (peer, pt, honest) => { const ct = b64(fn(unb64(honest(peer, pt)))); memo.set(ct, pt); return ct; },
        decrypt: (_peer, ct) => memo.get(ct) ?? '',
      }).provider;
    };
    const passthrough = provider(w.alice.sk, {
      encrypt: (_p, pt) => Buffer.from(pt, 'utf8').toString('base64'),
      decrypt: (_p, ct) => Buffer.from(ct, 'base64').toString('utf8'),
    }).provider;
    await rejects(grant(passthrough), INVALID);
    await rejects(grant(mutate((b) => { const c = new Uint8Array(b); c[0] = 1; return c; })), INVALID);
    await rejects(grant(mutate((b) => { const c = new Uint8Array(b); c.fill(0, 1, 33); return c; })), INVALID);
    await rejects(grant(mutate((b) => { const c = new Uint8Array(b.length + 32); c.set(b); return c; })), INVALID);
    await rejects(grant(mutate((b) => b.subarray(0, b.length - 32))), INVALID);
    expect((await grant(w.alice.provider)).event.pubkey).toBe(w.alice.pk);
  });
});

describe('F7: custody generation fences every async operation across lock and lock -> unlock', () => {
  test('import, offline import and export racing lock() fail closed and install nothing', async () => {
    const w = await workspace();
    const blob = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    for (const relock of [false, true]) {
      const gate = deferred();
      w.prot.gateUnprotect = gate.promise;
      const target = new E1WorkspaceKeyring();
      const p = target.importProtectedState({ blob, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
      await tick();
      target.lock();
      if (relock) target.unlock();
      gate.resolve();
      await rejects(p, CUSTODY);
      target.unlock();
      expect(target.getWorkspaceStatus(w.wsId)).toMatchObject({ mode: 'uninitialized', held_epochs: [] });
    }
    w.prot.gateUnprotect = undefined;
    const offline = await w.aliceRing.exportOfflineRecoveryBackup('correct-horse-battery-staple', w.wsId);
    const target = new E1WorkspaceKeyring();
    const p = target.importOfflineRecoveryBackup(offline, 'correct-horse-battery-staple');
    target.lock();
    target.unlock();
    await rejects(p, CUSTODY);
    expect(target.getWorkspaceStatus(w.wsId).held_epochs).toEqual([]);

    const gate = deferred();
    w.prot.gateProtect = gate.promise;
    const exp = w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    await tick();
    w.aliceRing.lock();
    w.aliceRing.unlock();
    gate.resolve();
    await rejects(exp, CUSTODY);
  });

  test('install, prepare and commit racing lock()/unlock() leave no keys or candidates', async () => {
    const w = await workspace();
    const gate = deferred();
    const slowBob = provider(w.bob.sk, { decrypt: async (peer, ct, honest) => { await gate.promise; return honest(peer, ct); } });
    const target = new E1WorkspaceKeyring();
    const install = target.installKeyGrant({ grantEvent: w.grants.grantEvents[0]!, recipientIdentity: slowBob.provider, expectedRecipientPubkey: w.bob.pk, epochEvents: [w.gen.epochEvent!], policyEvent: w.gen.policyEvent, trust: w.trust });
    await tick();
    target.lock();
    target.unlock();
    gate.resolve();
    await rejects(install, CUSTODY);
    expect(target.getWorkspaceStatus(w.wsId).mode).toBe('uninitialized');

    for (const relock of [false, true]) {
      const g = deferred();
      const slowAlice = provider(w.alice.sk, { sign: () => g.promise });
      const ring = new E1WorkspaceKeyring();
      const ws2 = randomUuidV4();
      const prep = ring.prepareEncryptedWorkspaceGenesis({ workspace_uuid: ws2, issuerIdentity: slowAlice.provider, capability_set_digest: cap });
      await tick();
      ring.lock();
      if (relock) ring.unlock();
      g.resolve();
      await rejects(prep, CUSTODY);
      ring.unlock();
      expect(ring.getPreparedPolicyChange(ws2)).toBeNull();
    }

    const roll = await w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    const commit = w.aliceRing.commitPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.policyEvent.id });
    w.aliceRing.lock();
    w.aliceRing.unlock();
    await expect(commit).rejects.toBeDefined();
    expect(w.aliceRing.getWorkspaceStatus(w.wsId)).toMatchObject({ policy_generation: 1, held_epochs: [], pending_candidate_id: null });
  });

  test('invite issuance re-checks custody and the head before consuming the challenge', async () => {
    const w = await workspace();
    const carol = provider();
    const invC = await w.aliceRing.createInviteAnchorWith({ workspace_uuid: w.wsId, inviterIdentity: w.alice.provider, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac', recipient_pubkey: carol.pk });
    const rpC = await new E1WorkspaceKeyring().signRecipientProof({ anchorEvent: invC.anchorEvent, recipientIdentity: carol.provider, inviteSecret: invC.inviteSecret! });
    const gate = deferred();
    const slow = provider(w.alice.sk, { encrypt: async (peer, pt, honest) => { await gate.promise; return honest(peer, pt); } });
    const issue = w.aliceRing.issueInviteKeyGrants({ workspace_uuid: w.wsId, inviterIdentity: slow.provider, anchorEvent: invC.anchorEvent, recipientProofEvent: rpC, inviteSecret: invC.inviteSecret! });
    await tick();
    await w.aliceRing.fenceCompromise({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider });
    gate.resolve();
    await rejects(issue, CONFLICT);
    expect(w.aliceRing.getVerifiedHolders(w.wsId)).not.toContain(carol.pk);
    // The challenge was not consumed: a fresh honest issuance at the new head succeeds.
    const ok = await w.aliceRing.issueInviteKeyGrants({ workspace_uuid: w.wsId, inviterIdentity: w.alice.provider, anchorEvent: invC.anchorEvent, recipientProofEvent: rpC, inviteSecret: invC.inviteSecret! });
    expect(ok.recipient_pubkey).toBe(carol.pk);

    const gate2 = deferred();
    const slow2 = provider(w.alice.sk, { encrypt: async (peer, pt, honest) => { await gate2.promise; return honest(peer, pt); } });
    const dave = provider();
    const invD = await w.aliceRing.createInviteAnchorWith({ workspace_uuid: w.wsId, inviterIdentity: w.alice.provider, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac', recipient_pubkey: dave.pk });
    const rpD = await new E1WorkspaceKeyring().signRecipientProof({ anchorEvent: invD.anchorEvent, recipientIdentity: dave.provider, inviteSecret: invD.inviteSecret! });
    const issue2 = w.aliceRing.issueInviteKeyGrants({ workspace_uuid: w.wsId, inviterIdentity: slow2.provider, anchorEvent: invD.anchorEvent, recipientProofEvent: rpD, inviteSecret: invD.inviteSecret! });
    await tick();
    w.aliceRing.lock();
    w.aliceRing.unlock();
    gate2.resolve();
    await rejects(issue2, CUSTODY);
    expect(w.aliceRing.getVerifiedHolders(w.wsId)).not.toContain(dave.pk);
  });
});

describe('F8: consumed-challenge parser invariants (protector remains trusted custody)', () => {
  test('grant-less, mismatched-epoch and wrong-invitation consumed challenges are rejected', async () => {
    const w = await workspace();
    const blob = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const cases: ((data: Record<string, unknown>) => void)[] = [
      (d) => { (d.consumed_invite_challenges as Record<string, unknown>[])[0]!.grantEvents = []; },
      (d) => { (d.consumed_invite_challenges as Record<string, unknown>[])[0]!.epochsGranted = ['1', '2']; },
      (d) => { (d.consumed_invite_challenges as Record<string, unknown>[])[0]!.challenge_key = `${randomUuidV4()}:x`; },
      (d) => { (d.consumed_invite_challenges as Record<string, unknown>[]).push({ challenge_key: 'forged:c', recipient_proof_event_id: '1'.repeat(64), recipient_pubkey: getPublicKey(generateSecretKey()), grantEvents: [], epochsGranted: ['1'] }); },
      (d) => { d.trusted_holders = (d.trusted_holders as string[]).filter((pk) => pk !== w.alice.pk); },
    ];
    for (const tamper of cases) {
      w.prot.tamper = tamper;
      await rejects(new E1WorkspaceKeyring().importProtectedState({ blob, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding }), INVALID);
    }
    w.prot.tamper = undefined;
  });
});

describe('F9: focused hardening', () => {
  test('concurrent prepares and commits are refused deterministically without double prompts', async () => {
    const w = await workspace();
    const gate = deferred();
    const slow = provider(w.alice.sk, { sign: () => gate.promise });
    const first = w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: slow.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    await tick();
    await rejects(w.aliceRing.prepareCompromiseFence({ workspace_uuid: w.wsId, issuerIdentity: slow.provider }), CONFLICT);
    expect(slow.calls.sign).toBe(1);
    gate.resolve();
    const roll = await first;
    const inFlight = Promise.allSettled([1, 2].map(() => w.aliceRing.commitPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.policyEvent.id })));
    // Discard of the real candidate is refused while its commit is in flight.
    expect(() => w.aliceRing.discardPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: roll.candidate_id })).toThrow(expect.objectContaining({ code: CONFLICT }));
    const results = await inFlight;
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect(results.map((r) => (r.status === 'rejected' ? (r.reason as { code?: string }).code : 'ok')).sort()).toEqual([CONFLICT, 'ok'].sort());
    expect(w.aliceRing.getWorkspaceStatus(w.wsId)).toMatchObject({ active_epoch: 2, held_epochs: ['1', '2'] });
  });

  test('protector output types, getter/proxy throws and issuer/recipient rules', async () => {
    const w = await workspace();
    const blob = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    for (const out of [null, 'plaintext', 7, {}]) {
      const bad: E1StateProtector = { protect: w.prot.protect, unprotect: async () => out as unknown as Uint8Array };
      await rejects(new E1WorkspaceKeyring().importProtectedState({ blob, workspace_uuid: w.wsId, protector: bad, binding: w.binding }), INVALID);
      const badOut: E1StateProtector = { protect: async () => out as unknown as Uint8Array, unprotect: w.prot.unprotect };
      await rejects(w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: badOut, binding: w.binding }), INVALID);
    }
    const body = ['nstack-epoch', '1', w.wsId, '1', randomUuidV4(), Buffer.from(randomBytes(32)).toString('base64url'), '', w.alice.pk, randomUuidV4(), ''];
    const throwing = (target: object) => ({ ...provider(w.alice.sk).provider, signEvent: async () => target as Event });
    await rejects(signE1EventWith(throwing({ get pubkey() { throw new Error('boom'); } }), 'nstack-epoch-v1', body, 1_796_500_000), INVALID);
    await rejects(signE1EventWith(throwing(new Proxy({}, { get() { throw new Error('proxy'); } })), 'nstack-epoch-v1', body, 1_796_500_000), INVALID);
    const evilTags = { pubkey: w.alice.pk, kind: 9340, created_at: 1_796_500_000, content: '', id: 'a'.repeat(64), sig: 'b'.repeat(128), tags: [new Proxy([], { get() { throw new Error('tag'); } })] };
    await rejects(signE1EventWith(throwing(evilTags), 'nstack-epoch-v1', body, 1_796_500_000), INVALID);

    // Duplicate recipients wrap once (plus exactly one self-device grant to the issuer, last); outsider or non-member
    // issuers and non-holder inviters are refused.
    const dup = await w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk, w.bob.pk, w.alice.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk] });
    expect(dup.grantEvents.map((g) => JSON.parse(g.content)[3])).toEqual([w.bob.pk, w.alice.pk]);
    w.aliceRing.discardPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: dup.candidate_id });
    const outsider = provider();
    await rejects(w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: outsider.provider, recipientPubkeys: [], currentMemberPubkeys: [outsider.pk] }), UNVERIFIED);
    await rejects(w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.bob.pk] }), UNVERIFIED);
    await rejects(w.aliceRing.prepareCompromiseFence({ workspace_uuid: w.wsId, issuerIdentity: outsider.provider }), UNVERIFIED);
    await rejects(w.aliceRing.issueInviteKeyGrants({ workspace_uuid: w.wsId, inviterIdentity: outsider.provider, anchorEvent: w.inv.anchorEvent, recipientProofEvent: w.rp, inviteSecret: w.inv.inviteSecret! }), UNVERIFIED);
    expect(w.aliceRing.getPreparedPolicyChange(w.wsId)).toBeNull();
  });

  test('replay receipts are immutable copies', async () => {
    const w = await workspace();
    const replay = () => w.aliceRing.issueInviteKeyGrants({ workspace_uuid: w.wsId, inviterIdentity: w.alice.provider, anchorEvent: w.inv.anchorEvent, recipientProofEvent: w.rp, inviteSecret: w.inv.inviteSecret! });
    const a = await replay();
    a.grantEvents.push(a.grantEvents[0]!);
    a.epochsGranted.push('99');
    (a.grantEvents[0] as { content: string }).content = 'tampered';
    const b = await replay();
    expect(b.grantEvents.length).toBe(1);
    expect(b.epochsGranted).toEqual(['1']);
    expect(b.grantEvents[0]!.id).toBe(w.grants.grantEvents[0]!.id);
    expect(b.grantEvents[0]!.content).not.toBe('tampered');
  });

  test('restored pending changes must match their exact kind bindings', async () => {
    const w = await workspace();
    await w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk] });
    const blob = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const pc = (d: Record<string, unknown>) => d.pending_change as Record<string, unknown>;
    const cases: ((d: Record<string, unknown>) => void)[] = [
      (d) => { pc(d).kind = 'compromise_fence'; },
      (d) => { pc(d).grantEvents = [...(pc(d).grantEvents as Event[]), ...(pc(d).grantEvents as Event[])]; },
      (d) => { (pc(d).new_key as Record<string, unknown>).epoch = '3'; },
      (d) => { pc(d).base_policy_event_id = 'f'.repeat(64); },
    ];
    for (const tamper of cases) {
      w.prot.tamper = tamper;
      await expect(new E1WorkspaceKeyring().importProtectedState({ blob, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding })).rejects.toBeDefined();
    }
    w.prot.tamper = undefined;
  });
});

describe('F10: persist-before-network lifecycle', () => {
  test('prepare -> persist -> lock (memory wiped) -> unlock -> restore -> commit; status exposes the candidate id', async () => {
    const w = await workspace();
    const roll = await w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk] });
    expect(w.aliceRing.getWorkspaceStatus(w.wsId).pending_candidate_id).toBe(roll.candidate_id);
    const durable = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    w.aliceRing.lock();
    expect(w.aliceRing.getWorkspaceStatus(w.wsId)).toMatchObject({ lock_state: 'locked', pending_candidate_id: null, held_epochs: [] });
    await rejects(w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding }), CUSTODY);
    w.aliceRing.unlock();
    await w.aliceRing.importProtectedState({ blob: durable, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    expect(w.aliceRing.getWorkspaceStatus(w.wsId).pending_candidate_id).toBe(roll.candidate_id);
    expect(JSON.stringify(w.aliceRing.getPreparedPolicyChange(w.wsId))).toBe(JSON.stringify(roll));
    const done = await w.aliceRing.commitPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.policyEvent.id });
    expect(done).toMatchObject({ active_epoch: 2, held_epochs: ['1', '2'], pending_candidate_id: null });
  });
});
