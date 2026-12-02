import { describe, expect, test } from 'bun:test';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44, type Event } from 'nostr-tools';
import {
  E1_ERROR_CODES,
  buildInstructionManifestJ,
  buildWriteManifestJ,
  bytesToHex,
  canonicalizeInstructionRecipients,
  computeCapabilitySetDigest,
  encodeBase64Url,
  encryptE1Content,
  parseJ,
  randomUuidV4,
  signE1Event,
  unwrapAndVerifyKeyGrant,
  verifyInstructionForExecution,
  verifyKeyGrantOuterEvent,
  verifyWriteManifestEvent,
  type E1ContentHeader,
  type E1ExecutionClaimRecord,
  type E1ExecutionClaimRequest,
  type E1ExecutionClaimResult,
  type E1IdentityProvider,
  type E1InstructionManifest,
  type E1UnsignedEventTemplate,
} from '../src/crypto/workspace-e1.ts';
import { E1WorkspaceKeyring, type E1StateProtector } from '../src/crypto/workspace-e1-keyring.ts';

// Integration seams: keyring-held instruction verification and CAS-carrying roll descriptors.
// Synthetic identities only; the fake NIP-07-shaped provider uses vetted nostr-tools primitives.

const INVALID = E1_ERROR_CODES.INVALID_E1_ENVELOPE;
const UNVERIFIED = E1_ERROR_CODES.RECIPIENT_UNVERIFIED;
const CONFLICT = E1_ERROR_CODES.IDEMPOTENCY_CONFLICT;
const CUSTODY = E1_ERROR_CODES.MISSING_EPOCH_KEY;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

function provider(sk: Uint8Array = generateSecretKey(), hooks: { encrypt?: (peer: string, pt: string, honest: (p: string, x: string) => string) => Promise<string> | string } = {}) {
  const pk = getPublicKey(sk);
  const enc = (peer: string, pt: string) => nip44.v2.encrypt(pt, nip44.v2.utils.getConversationKey(sk, peer));
  const p: E1IdentityProvider = {
    pubkeyHex: pk,
    async signEvent(t: E1UnsignedEventTemplate) { return finalizeEvent({ ...t, tags: t.tags.map((x) => [...x]) }, sk); },
    async nip44Encrypt(peer, pt) { return hooks.encrypt ? hooks.encrypt(peer, pt, enc) : enc(peer, pt); },
    async nip44Decrypt(peer, ct) { return nip44.v2.decrypt(ct, nip44.v2.utils.getConversationKey(sk, peer)); },
  };
  return { sk, pk, provider: p };
}

async function protector(): Promise<E1StateProtector & { tamper?: (d: Record<string, unknown>) => void }> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const p: E1StateProtector & { tamper?: (d: Record<string, unknown>) => void } = {
    async protect(pt, aad) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array(aad) }, key, new Uint8Array(pt)));
      const out = new Uint8Array(12 + ct.length);
      out.set(iv, 0);
      out.set(ct, 12);
      return out;
    },
    async unprotect(ct, aad) {
      const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(ct.subarray(0, 12)), additionalData: new Uint8Array(aad) }, key, new Uint8Array(ct.subarray(12))));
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
const T = Math.floor(Date.now() / 1000);

/** alice owns the workspace; bob (the agent runtime) is invited and holds epoch 1. */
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
  // Test-only oracle: the epoch-1 key, recovered from bob's grant with his synthetic secret.
  const k1 = (await unwrapAndVerifyKeyGrant({
    grantEvent: grants.grantEvents[0]!, recipientSecretKey: bob.sk, expectedRecipientPubkey: bob.pk,
    verifiedEpochEventsByEpoch: new Map([['1', gen.epochEvent!]]), trust,
  })).installedKeys[0]!.keyBytes;
  return { wsId, alice, bob, aliceRing, bobRing, gen, k1, prot: await protector(), binding: { principal_pubkey: bob.pk, device_id: 'agent' } };
}

type W = Awaited<ReturnType<typeof workspace>>;

/** alice writes a message mentioning bob and signs an explicit_mention instruction addressed to him. */
async function mentionInstruction(
  w: W,
  text = `please summarise ${'@[Bot](mention:agent:' + nip19.npubEncode(w.bob.pk) + ')'}`,
  overrideKeyId?: string,
  instOver: Partial<E1InstructionManifest> = {},
  keyring: E1WorkspaceKeyring = w.aliceRing,
  epochKey: Uint8Array = w.k1,
) {
  const status = keyring.getWorkspaceStatus(w.wsId);
  const header: Omit<E1ContentHeader, 'salt' | 'nonce'> = {
    workspace_uuid: w.wsId, app_namespace: 'flightdeck', family: 'message', record_uuid: randomUuidV4(), revision_write_uuid: randomUuidV4(),
    purpose: 'record', epoch: String(status.active_epoch), key_id: overrideKeyId ?? status.active_key_id, policy_generation: String(status.policy_generation),
    channel_uuid: randomUuidV4(), thread_uuid: '', scope_uuid: randomUuidV4(), parent_family: '', parent_record_uuid: '', thread_mode: 'none',
  };
  const enc = await encryptE1Content({ epochKey, header, plaintext: new TextEncoder().encode(text) });
  const m = signE1Event('nstack-write-v1', buildWriteManifestJ({
    header: enc.header, content_digest: enc.contentDigest, author_pubkey: w.alice.pk, previous_revision_id: '', base_row_version: '',
    operation: 'create', operation_uuid: randomUuidV4(), attachment_refs: [], notify_pubkeys: [],
  }), w.alice.sk, T);
  const h = verifyWriteManifestEvent(m).header;
  const inst: E1InstructionManifest = {
    workspace_uuid: h.workspace_uuid, app_namespace: h.app_namespace, family: h.family, record_uuid: h.record_uuid, revision_write_uuid: h.revision_write_uuid,
    channel_uuid: h.channel_uuid, thread_uuid: h.thread_uuid, scope_uuid: h.scope_uuid, parent_family: h.parent_family, parent_record_uuid: h.parent_record_uuid,
    thread_mode: h.thread_mode, author_pubkey: w.alice.pk, recipients: canonicalizeInstructionRecipients([['agent', w.bob.pk, 'explicit_mention', '']]),
    instruction_uuid: randomUuidV4(), operation_uuid: randomUuidV4(), policy_generation: h.policy_generation, epoch: h.epoch, key_id: h.key_id,
    content_digest: enc.contentDigest, m_event_id: m.id, created_seconds: String(T), expires_seconds: String(T + 3600), parent_instruction_uuid: '', trigger_revision: '',
    ...instOver,
  };
  return { m, i: signE1Event('nstack-instruction-v2', buildInstructionManifestJ(inst), w.alice.sk, T), container: enc.containerBytes, text };
}

/** Runtime durable claim table (survives a crash; the keyring does not own it). */
class ClaimTable {
  rows = new Map<string, E1ExecutionClaimRecord>();
  calls = 0;
  claim = async (req: E1ExecutionClaimRequest): Promise<E1ExecutionClaimResult> => {
    this.calls += 1;
    const key = `${req.workspace_uuid}:${req.instruction_uuid}`;
    const row = this.rows.get(key);
    if (!row) {
      const r: E1ExecutionClaimRecord = {
        execution_id: randomUuidV4(), workspace_uuid: req.workspace_uuid, instruction_uuid: req.instruction_uuid, instruction_event_id: req.instruction_event_id,
        runtime_id: req.runtime_id, lease_generation: 1, started_at: req.now_seconds, state: 'claimed',
      };
      this.rows.set(key, r);
      return { disposition: 'claimed', record: { ...r } };
    }
    if (row.instruction_event_id !== req.instruction_event_id) return { disposition: 'conflict' };
    if (row.state === 'completed') return { disposition: 'completed', record: { ...row } };
    if (row.runtime_id !== req.runtime_id) return { disposition: 'conflict' };
    row.lease_generation += 1;
    return { disposition: 'resume', record: { ...row } };
  };
  complete(resultRef: string) {
    for (const r of this.rows.values()) { r.state = 'completed'; r.result_ref = resultRef; }
  }
}

function execInput(w: W, x: Awaited<ReturnType<typeof mentionInstruction>>, table: ClaimTable, over: Record<string, unknown> = {}) {
  return {
    instructionEvent: x.i, writeEvent: x.m, containerBytes: x.container, selfPubkey: w.bob.pk, nowSeconds: T + 10, runtimeId: 'agent-runtime',
    verifyAddressing: () => true, checkCurrentAuthority: () => true, claimExecution: table.claim, ...over,
  };
}

describe('keyring.verifyInstructionForExecution: held key, shared verifier, custody fences', () => {
  test('claimed -> resume (same execution) -> completed, matching the direct SDK verifier', async () => {
    const w = await workspace();
    const x = await mentionInstruction(w);
    const table = new ClaimTable();
    const first = await w.bobRing.verifyInstructionForExecution(execInput(w, x, table));
    if (first.disposition !== 'claimed') throw new Error(first.disposition);
    expect(new TextDecoder().decode(first.plaintext)).toBe(x.text);
    // Parity: the shared SDK verifier given the same key yields the same verified result.
    const direct = await verifyInstructionForExecution({ ...execInput(w, x, new ClaimTable()), epochKey: w.k1 });
    if (direct.disposition !== 'claimed') throw new Error(direct.disposition);
    expect(new TextDecoder().decode(direct.plaintext)).toBe(x.text);
    expect([direct.instructionEventId, direct.recipient]).toEqual([first.instructionEventId, first.recipient]);
    const resumed = await w.bobRing.verifyInstructionForExecution(execInput(w, x, table));
    expect(resumed).toMatchObject({ disposition: 'resume', claim: { execution_id: first.claim.execution_id, lease_generation: 2 } });
    table.complete('receipt:1');
    const done = await w.bobRing.verifyInstructionForExecution(execInput(w, x, table));
    expect(done).toMatchObject({ disposition: 'completed', resultRef: 'receipt:1' });
    expect('plaintext' in done).toBe(false);
  });

  test('missing or mismatched held key and a supplied epochKey are refused before any callback', async () => {
    const w = await workspace();
    const table = new ClaimTable();
    let callbacks = 0;
    const counting = { verifyAddressing: () => { callbacks += 1; return true; }, checkCurrentAuthority: () => { callbacks += 1; return true; } };
    const x = await mentionInstruction(w);
    await rejects(new E1WorkspaceKeyring().verifyInstructionForExecution(execInput(w, x, table, counting)), CUSTODY);
    const mismatched = await mentionInstruction(w, undefined, randomUuidV4());
    await rejects(w.bobRing.verifyInstructionForExecution(execInput(w, mismatched, table, counting)), CUSTODY);
    await rejects(w.bobRing.verifyInstructionForExecution({ ...execInput(w, x, table, counting), epochKey: w.k1 } as never), INVALID);
    expect([callbacks, table.calls]).toEqual([0, 0]);
    // Shared SDK checks still apply through the seam (e.g. no visible mention, scheduled opt-in).
    const hidden = await mentionInstruction(w, 'no mention here');
    await rejects(w.bobRing.verifyInstructionForExecution(execInput(w, hidden, table)), INVALID);
    await rejects(w.bobRing.verifyInstructionForExecution({ ...execInput(w, x, table), allowScheduledBotMismatch: true } as never), E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY);
    expect(table.calls).toBe(0);
  });

  test('lock or lock -> unlock during addressing returns no plaintext and never claims', async () => {
    for (const relock of [false, true]) {
      const w = await workspace();
      const x = await mentionInstruction(w);
      const table = new ClaimTable();
      const gate = deferred();
      const run = w.bobRing.verifyInstructionForExecution(execInput(w, x, table, { verifyAddressing: async () => { await gate.promise; return true; } }));
      await tick();
      w.bobRing.lock();
      if (relock) w.bobRing.unlock();
      gate.resolve();
      await rejects(run, CUSTODY);
      expect(table.calls).toBe(0);
    }
  });

  test('custody change after the durable claim: no plaintext now; the next delivery resumes the same execution', async () => {
    const w = await workspace();
    const durable = await w.bobRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const x = await mentionInstruction(w);
    const table = new ClaimTable();
    const gate = deferred();
    let captured: Uint8Array | null = null;
    const run = w.bobRing.verifyInstructionForExecution(execInput(w, x, table, {
      claimExecution: async (req: E1ExecutionClaimRequest) => { const r = await table.claim(req); await gate.promise; return r; },
    }));
    await tick();
    w.bobRing.lock();
    w.bobRing.unlock();
    gate.resolve();
    await rejects(run.then((d) => { if (d.disposition !== 'completed') captured = d.plaintext; return d; }), CUSTODY);
    expect(captured).toBeNull();
    expect(table.calls).toBe(1);
    // Restore custody from durable state and redeliver: the runtime resumes, never duplicates.
    await w.bobRing.importProtectedState({ blob: durable, workspace_uuid: w.wsId, protector: w.prot, binding: w.binding });
    const again = await w.bobRing.verifyInstructionForExecution(execInput(w, x, table));
    expect(again).toMatchObject({ disposition: 'resume', claim: { lease_generation: 2 } });
    expect(again.claim.execution_id).toBe([...table.rows.values()][0]!.execution_id);
  });

  test('no key bytes in decisions, errors or keyring diagnostics', async () => {
    const w = await workspace();
    const x = await mentionInstruction(w);
    const decision = await w.bobRing.verifyInstructionForExecution(execInput(w, x, new ClaimTable()));
    const errors: string[] = [];
    for (const attempt of [
      () => new E1WorkspaceKeyring().verifyInstructionForExecution(execInput(w, x, new ClaimTable())),
      () => w.bobRing.verifyInstructionForExecution({ ...execInput(w, x, new ClaimTable()), epochKey: w.k1 } as never),
    ]) {
      try { await attempt(); } catch (e) { errors.push(`${(e as Error).message} ${(e as Error).stack ?? ''}`); }
    }
    const needles = [bytesToHex(w.k1), encodeBase64Url(w.k1), Buffer.from(w.k1).toString('base64')];
    const surfaces = [JSON.stringify({ ...decision, plaintext: undefined }), JSON.stringify(w.bobRing), Bun.inspect(w.bobRing), ...errors];
    for (const s of surfaces) for (const n of needles) expect(s.includes(n)).toBe(false);
    expect(errors.length).toBe(2);
  });
});

describe('keyring.verifyInstructionForExecution enforces the verified policy (review S1, S4)', () => {
  test('a fenced workspace refuses execution and records no claim', async () => {
    const w = await workspace();
    const x = await mentionInstruction(w);
    const fence = await w.aliceRing.fenceCompromise({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider });
    await w.bobRing.verifyAndApplyPolicyUpdate({ workspace_uuid: w.wsId, policyEvent: fence.policyEvent });
    expect(w.bobRing.getWorkspaceStatus(w.wsId)).toMatchObject({ mode: 'encrypted_paused', compromise_fence: 'fenced' });
    const table = new ClaimTable();
    await rejects(w.bobRing.verifyInstructionForExecution(execInput(w, x, table)), E1_ERROR_CODES.AUTHORITY_CHANGED);
    expect(table.calls).toBe(0);
  });

  test('content below the verified minimum generation is refused after a compromise roll', async () => {
    const w = await workspace();
    const old = await mentionInstruction(w);
    const roll = await w.aliceRing.manualRotateEpoch({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk], compromiseRecovery: true });
    await w.bobRing.installKeyGrant({ grantEvent: roll.grantEvents[0]!, recipientIdentity: w.bob.provider, expectedRecipientPubkey: w.bob.pk, epochEvents: [roll.epochEvent], policyEvent: roll.policyEvent });
    expect(w.bobRing.getWorkspaceStatus(w.wsId)).toMatchObject({ mode: 'encrypted_active', minimum_content_generation: 2 });
    const table = new ClaimTable();
    await rejects(w.bobRing.verifyInstructionForExecution(execInput(w, old, table)), E1_ERROR_CODES.STALE_EPOCH);
    expect(table.calls).toBe(0);
  });

  test('resend windows use the verified head generation, not an inflated caller value', async () => {
    const w = await workspace();
    const first = await mentionInstruction(w);
    const parent = { parent_instruction_uuid: randomUuidV4(), policy_generation: '5' };
    const inflated = await mentionInstruction(w, undefined, undefined, parent);
    const table = new ClaimTable();
    await rejects(w.bobRing.verifyInstructionForExecution(execInput(w, inflated, table, { currentPolicyGeneration: '999' })), INVALID);
    expect(table.calls).toBe(0);
    const resend = await mentionInstruction(w, undefined, undefined, { parent_instruction_uuid: randomUuidV4(), policy_generation: '1' });
    expect((await w.bobRing.verifyInstructionForExecution(execInput(w, resend, table, { currentPolicyGeneration: '999' }))).disposition).toBe('claimed');
    void first;
  });

  test('a policy change landing mid-verification blocks the claim', async () => {
    const w = await workspace();
    const x = await mentionInstruction(w);
    const fence = await w.aliceRing.fenceCompromise({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider });
    const table = new ClaimTable();
    const gate = deferred();
    const run = w.bobRing.verifyInstructionForExecution(execInput(w, x, table, { verifyAddressing: async () => { await gate.promise; return true; } }));
    await tick();
    await w.bobRing.verifyAndApplyPolicyUpdate({ workspace_uuid: w.wsId, policyEvent: fence.policyEvent });
    gate.resolve();
    await rejects(run, CONFLICT);
    expect(table.calls).toBe(0);
  });

  test('a fence applied while the claim is awaited releases no plaintext; resume only once authorised again', async () => {
    const w = await workspace();
    const x = await mentionInstruction(w);
    const fence = await w.aliceRing.fenceCompromise({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider });
    const table = new ClaimTable();
    const gate = deferred();
    let released: Uint8Array | null = null;
    const run = w.bobRing.verifyInstructionForExecution(execInput(w, x, table, {
      claimExecution: async (req: E1ExecutionClaimRequest) => { const r = await table.claim(req); await gate.promise; return r; },
    }));
    await tick();
    expect(table.calls).toBe(1); // the durable claim is recorded, then suspended
    await w.bobRing.verifyAndApplyPolicyUpdate({ workspace_uuid: w.wsId, policyEvent: fence.policyEvent });
    gate.resolve();
    await rejects(run.then((d) => { if (d.disposition !== 'completed') released = d.plaintext; return d; }), CONFLICT);
    expect(released).toBeNull();
    // The durable claim does not authorise execution by itself: while fenced, redelivery is refused.
    await rejects(w.bobRing.verifyInstructionForExecution(execInput(w, x, table)), E1_ERROR_CODES.AUTHORITY_CHANGED);
    expect(table.calls).toBe(1);
  });

  test('missing or non-function callbacks fail with the typed error, never a TypeError', async () => {
    const w = await workspace();
    const x = await mentionInstruction(w);
    for (const over of [{ verifyAddressing: undefined }, { checkCurrentAuthority: 'yes' }, { claimExecution: null }]) {
      await rejects(w.bobRing.verifyInstructionForExecution(execInput(w, x, new ClaimTable(), over) as never), INVALID);
    }
  });
});

describe('CAS-carrying descriptors and issueEpochRollGrant (tested ENC-03 contract)', () => {
  test('descriptors carry base generation and membership revision through persistence and lifecycle', async () => {
    const w = await workspace();
    expect(w.gen).toMatchObject({ base_policy_generation: 0, membership_revision: null });
    for (const bad of [-1, 1.5, Number.NaN]) {
      await rejects(w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk], membershipRevision: bad }), INVALID);
    }
    expect(w.aliceRing.getPreparedPolicyChange(w.wsId)).toBeNull();
    const roll = await w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk], membershipRevision: 7 });
    expect(roll).toMatchObject({ base_policy_generation: 1, membership_revision: 7 });
    const binding = { principal_pubkey: w.alice.pk, device_id: 'alice' };
    const durable = await w.aliceRing.exportProtectedState({ workspace_uuid: w.wsId, protector: w.prot, binding });
    w.aliceRing.lock();
    w.aliceRing.unlock();
    await w.aliceRing.importProtectedState({ blob: durable, workspace_uuid: w.wsId, protector: w.prot, binding });
    expect(w.aliceRing.getPreparedPolicyChange(w.wsId)).toMatchObject({ candidate_id: roll.candidate_id, base_policy_generation: 1, membership_revision: 7 });
    // Tampered CAS fields fail closed; snapshots from before these fields derive base and null revision.
    const pc = (d: Record<string, unknown>) => d.pending_change as Record<string, unknown>;
    const casTampers: ((d: Record<string, unknown>) => void)[] = [
      (d) => { pc(d).base_policy_generation = 5; },
      (d) => { pc(d).membership_revision = -3; },
      // Review S3: supplied CAS fields must be JSON numbers, never coerced.
      (d) => { pc(d).membership_revision = '7'; },
      (d) => { pc(d).membership_revision = true; },
      (d) => { pc(d).membership_revision = [7]; },
      (d) => { pc(d).base_policy_generation = '1'; },
      (d) => { pc(d).base_policy_generation = null; },
    ];
    for (const tamper of casTampers) {
      w.prot.tamper = tamper;
      await expect(new E1WorkspaceKeyring().importProtectedState({ blob: durable, workspace_uuid: w.wsId, protector: w.prot, binding })).rejects.toBeDefined();
    }
    w.prot.tamper = (d) => { delete pc(d).base_policy_generation; delete pc(d).membership_revision; };
    const legacy = new E1WorkspaceKeyring();
    await legacy.importProtectedState({ blob: durable, workspace_uuid: w.wsId, protector: w.prot, binding });
    w.prot.tamper = undefined;
    expect(legacy.getPreparedPolicyChange(w.wsId)).toMatchObject({ candidate_id: roll.candidate_id, base_policy_generation: 1, membership_revision: null });
    w.aliceRing.discardPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: roll.candidate_id });
    const fence = await w.aliceRing.prepareCompromiseFence({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider });
    expect(fence).toMatchObject({ base_policy_generation: 1, membership_revision: null });

    // A prepared genesis (no committed head) is bound to base 0 and no membership revision.
    const ws2 = randomUuidV4();
    const creator = new E1WorkspaceKeyring();
    await creator.prepareEncryptedWorkspaceGenesis({ workspace_uuid: ws2, issuerIdentity: w.alice.provider, capability_set_digest: cap });
    const genesisBlob = await creator.exportProtectedState({ workspace_uuid: ws2, protector: w.prot, binding });
    for (const tamper of [(d: Record<string, unknown>) => { pc(d).base_policy_generation = 3; }, (d: Record<string, unknown>) => { pc(d).membership_revision = 2; }]) {
      w.prot.tamper = tamper;
      await expect(new E1WorkspaceKeyring().importProtectedState({ blob: genesisBlob, workspace_uuid: ws2, protector: w.prot, binding })).rejects.toBeDefined();
    }
    w.prot.tamper = undefined;
    expect((await new E1WorkspaceKeyring().importProtectedState({ blob: genesisBlob, workspace_uuid: ws2, protector: w.prot, binding })).pending_candidate_id).not.toBeNull();
  });

  test('lost roll grant: active-epoch re-wrap recovers a holder who missed one roll', async () => {
    const w = await workspace();
    const roll = await w.aliceRing.prepareEpochRotation({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [w.bob.pk], currentMemberPubkeys: [w.alice.pk, w.bob.pk], membershipRevision: 3 });
    await w.aliceRing.commitPreparedPolicyChange({ workspace_uuid: w.wsId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.policyEvent.id });
    // The runtime crashed before POST /grants; a holder deliberately re-wraps the active epoch.
    const before = JSON.stringify(w.aliceRing.getWorkspaceStatus(w.wsId));
    const rewrap = await w.aliceRing.issueEpochRollGrant({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkey: w.bob.pk, currentMemberPubkeys: [w.alice.pk, w.bob.pk], membershipRevision: 4 });
    expect(rewrap).toMatchObject({ epochs: ['2'], policy_generation: 2, membership_revision: 4 });
    expect(JSON.stringify(w.aliceRing.getWorkspaceStatus(w.wsId))).toBe(before);
    await w.bobRing.installKeyGrant({ grantEvent: rewrap.grantEvent, recipientIdentity: w.bob.provider, expectedRecipientPubkey: w.bob.pk, epochEvents: [roll.epochEvent!], policyEvent: roll.policyEvent });
    expect(w.bobRing.getWorkspaceStatus(w.wsId)).toMatchObject({ active_epoch: 2, held_epochs: ['1', '2'] });
    // An explicit fromEpoch equal to the active epoch is accepted; anything older is refused.
    expect((await w.aliceRing.issueEpochRollGrant({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkey: w.bob.pk, currentMemberPubkeys: [w.alice.pk, w.bob.pk], fromEpoch: '2' })).epochs).toEqual(['2']);
    await rejects(w.aliceRing.issueEpochRollGrant({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkey: w.bob.pk, currentMemberPubkeys: [w.alice.pk, w.bob.pk], fromEpoch: '1' }), INVALID);
  });

  test('older epochs are never disclosed, even in all_retained; raw recipient decrypt proves it', async () => {
    const w = await workspace();
    expect(w.aliceRing.getWorkspaceStatus(w.wsId).mode).toBe('encrypted_active');
    const roll = await w.aliceRing.manualRotateEpoch({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    const rewrap = await w.aliceRing.issueEpochRollGrant({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkey: w.bob.pk, currentMemberPubkeys: [w.alice.pk, w.bob.pk] });
    // Decrypt the key bag directly with the recipient's synthetic secret, bypassing keyring checks.
    const ct = verifyKeyGrantOuterEvent(rewrap.grantEvent).nip44_ciphertext;
    const bag = parseJ(nip44.v2.decrypt(ct, nip44.v2.utils.getConversationKey(w.bob.sk, w.alice.pk))) as unknown[];
    const entries = bag[11] as string[][];
    expect(entries.map((e) => e[0])).toEqual(['2']);
    expect(entries.some((e) => e[4] === encodeBase64Url(w.k1))).toBe(false);
    void roll;
  });

  test('a holder who missed several rolls cannot catch up through re-wrap (unsupported, fail-closed)', async () => {
    const w = await workspace();
    await w.aliceRing.manualRotateEpoch({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    const third = await w.aliceRing.manualRotateEpoch({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkeys: [], currentMemberPubkeys: [w.alice.pk] });
    const rewrap = await w.aliceRing.issueEpochRollGrant({ workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkey: w.bob.pk, currentMemberPubkeys: [w.alice.pk, w.bob.pk] });
    expect(rewrap.epochs).toEqual(['3']);
    const before = JSON.stringify(w.bobRing.getWorkspaceStatus(w.wsId));
    await expect(w.bobRing.installKeyGrant({ grantEvent: rewrap.grantEvent, recipientIdentity: w.bob.provider, expectedRecipientPubkey: w.bob.pk, epochEvents: [third.epochEvent], policyEvent: third.policyEvent })).rejects.toBeDefined();
    expect(JSON.stringify(w.bobRing.getWorkspaceStatus(w.wsId))).toBe(before);
  });

  test('re-wrap refusals, custody and head fences; no state change', async () => {
    const w = await workspace();
    const outsider = provider();
    const base = { workspace_uuid: w.wsId, issuerIdentity: w.alice.provider, recipientPubkey: w.bob.pk, currentMemberPubkeys: [w.alice.pk, w.bob.pk] };
    const reissue = (over: Record<string, unknown>) => w.aliceRing.issueEpochRollGrant({ ...base, ...over } as never);
    await rejects(reissue({ currentMemberPubkeys: [w.alice.pk] }), UNVERIFIED); // removed former holder
    await rejects(reissue({ recipientPubkey: outsider.pk, currentMemberPubkeys: [w.alice.pk, outsider.pk] }), UNVERIFIED); // member, never IA/RP
    await rejects(reissue({ recipientPubkey: w.alice.pk }), UNVERIFIED); // issuer itself
    await rejects(reissue({ currentMemberPubkeys: [w.bob.pk] }), UNVERIFIED); // issuer not a current member
    await rejects(reissue({ issuerIdentity: outsider.provider, currentMemberPubkeys: [outsider.pk, w.bob.pk] }), UNVERIFIED); // unverified issuer
    await rejects(reissue({ currentMemberPubkeys: undefined }), UNVERIFIED);
    for (const fromEpoch of ['0', '2', 'x', '01']) await rejects(reissue({ fromEpoch }), INVALID);
    await rejects(reissue({ membershipRevision: -1 }), INVALID);
    await rejects(reissue({ issuerSecretKey: w.alice.sk }), INVALID);
    const statusBefore = JSON.stringify(w.aliceRing.getWorkspaceStatus(w.wsId));

    for (const relock of [false, true]) {
      const v = await workspace();
      const gate = deferred();
      const slow = provider(v.alice.sk, { encrypt: async (peer, pt, honest) => { await gate.promise; return honest(peer, pt); } });
      const run = v.aliceRing.issueEpochRollGrant({ workspace_uuid: v.wsId, issuerIdentity: slow.provider, recipientPubkey: v.bob.pk, currentMemberPubkeys: [v.alice.pk, v.bob.pk] });
      await tick();
      v.aliceRing.lock();
      if (relock) v.aliceRing.unlock();
      gate.resolve();
      await rejects(run, CUSTODY);
    }
    expect(JSON.stringify(w.aliceRing.getWorkspaceStatus(w.wsId))).toBe(statusBefore);
    // Head moved while the provider was awaited: the grant's generation would be stale.
    const fresh = await workspace();
    const gate = deferred();
    const slow = provider(fresh.alice.sk, { encrypt: async (peer, pt, honest) => { await gate.promise; return honest(peer, pt); } });
    const run = fresh.aliceRing.issueEpochRollGrant({ workspace_uuid: fresh.wsId, issuerIdentity: slow.provider, recipientPubkey: fresh.bob.pk, currentMemberPubkeys: [fresh.alice.pk, fresh.bob.pk] });
    await tick();
    await fresh.aliceRing.fenceCompromise({ workspace_uuid: fresh.wsId, issuerIdentity: fresh.alice.provider });
    gate.resolve();
    await rejects(run, CONFLICT);
    expect(JSON.parse(statusBefore)).toMatchObject({ policy_generation: 1, pending_candidate_id: null });
  });

  test('standard -> encrypted conversion stays refused', async () => {
    const ring = new E1WorkspaceKeyring();
    await rejects(ring.prepareEncryptedWorkspaceGenesis({
      workspace_uuid: randomUuidV4(), issuerIdentity: provider().provider, capability_set_digest: cap, previousPolicyEvent: {} as never,
    }), E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY);
  });
});
