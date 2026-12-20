import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'crypto';
import postgres from 'postgres';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, type Event } from 'nostr-tools';
import { closeDb, setDb } from '../src/db';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { createApp } from '../src/server';
import { clearWsKeyCacheForTests, ensureUserProfile, registerWorkspaceKey, revokeWorkspaceKey, rotateWorkspaceKey } from '../src/services/user-workspace-keys';
import { setupFlightDeckPgDevWorkspace } from '../src/services/flightdeck-pg-setup';
import { processAgentIntakeBatch } from '../src/services/agent-notification-projector';
import { processIntakeBatch } from '../src/services/notification-projector';
import {
  buildEpochManifestJ,
  buildInstructionManifestJ,
  buildInviteAnchorJ,
  buildPolicyManifestJ,
  buildRecipientProofJ,
  buildWriteManifestJ,
  computeCapabilitySetDigest,
  computeEpochPrevKeyProof,
  computeInviteBindingMac,
  computeKeyCommitment,
  computePolicyActiveKeyProof,
  createKeyGrantEvent,
  decodeBase64Url,
  decryptE1Content,
  encodeBase64Url,
  encodeJ,
  encryptE1Content,
  E1_ERROR_CODES,
  E1_KIND_GOVERNANCE,
  E1_KIND_INSTRUCTION,
  E1_KIND_WRITE_DELETE,
  unwrapAndVerifyKeyGrant,
  type E1CapabilityRow,
  type E1InstructionRecipient,
  type E1WriteManifest,
} from '../src/crypto/workspace-e1';

const E1_KIND_WRITE = E1_KIND_WRITE_DELETE;
const E1_PROTOCOL_EPOCH = 'nstack-epoch-v1';
const E1_PROTOCOL_INSTRUCTION = 'nstack-instruction-v2';
const E1_PROTOCOL_INVITE_ANCHOR = 'nstack-invite-anchor-v1';
const E1_PROTOCOL_POLICY = 'nstack-policy-v1';
const E1_PROTOCOL_RECIPIENT_PROOF = 'nstack-recipient-proof-v1';
const E1_PROTOCOL_WRITE = 'nstack-write-v1';
import { readFileSync } from 'fs';
import { join } from 'path';

const TEST_DB = process.env.TEST_DB_NAME || `enc03_pilot_test_${process.pid}_${Date.now()}`;
const BASE_URL = 'http://127.0.0.1:47999';

// Guard: never run against default production port 5432 unless explicitly on a throwaway test DB
const DB_HOST = process.env.DB_HOST || '127.0.0.1';
const DB_PORT = parseInt(process.env.DB_PORT || '', 10);
// No default: 47908 belonged to the enc12c isolation stack. Always name a disposable server.
if (!Number.isFinite(DB_PORT)) throw new Error('DB_PORT must name a disposable test Postgres');
const DB_USER = process.env.DB_USER || 'postgres';
const DB_PASSWORD = process.env.DB_PASSWORD;

let sql: ReturnType<typeof postgres>;
let app: ReturnType<typeof createApp>;

type TestUser = {
  secret: Uint8Array;
  pubkeyHex: string;
  npub: string;
};

function makeUser(): TestUser {
  const secret = generateSecretKey();
  const pubkeyHex = getPublicKey(secret);
  return { secret, pubkeyHex, npub: nip19.npubEncode(pubkeyHex) };
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function signNip98(path: string, method: string, secret: Uint8Array, rawBody?: string): string {
  const tags: string[][] = [
    ['u', `${BASE_URL}${path}`],
    ['method', method.toUpperCase()],
  ];
  if (['POST', 'PUT', 'PATCH'].includes(method.toUpperCase())) {
    tags.push(['payload', sha256Hex(rawBody ?? '')]);
  }
  const event = finalizeEvent({
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: '',
  }, secret);
  return `Nostr ${Buffer.from(JSON.stringify(event), 'utf8').toString('base64')}`;
}

async function apiReq(
  path: string,
  method: string,
  secret: Uint8Array,
  body?: unknown,
): Promise<{ status: number; json: any; text: string }> {
  const rawBody = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = {
    Authorization: signNip98(path, method, secret, rawBody),
  };
  if (rawBody !== undefined) headers['Content-Type'] = 'application/json';
  const res = await app.request(`${BASE_URL}${path}`, {
    method,
    headers,
    body: rawBody,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

async function apiBinaryPut(path: string, secret: Uint8Array, bytes: Uint8Array, contentType = 'application/octet-stream') {
  const tags: string[][] = [
    ['u', `${BASE_URL}${path}`],
    ['method', 'PUT'],
    ['payload', sha256Hex(bytes)],
  ];
  const event = finalizeEvent({
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: '',
  }, secret);
  const res = await app.request(`${BASE_URL}${path}`, {
    method: 'PUT',
    headers: {
      Authorization: `Nostr ${Buffer.from(JSON.stringify(event), 'utf8').toString('base64')}`,
      'Content-Type': contentType,
    },
    body: bytes,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

function signLegacy33358(input: {
  secret: Uint8Array;
  workspaceId: string;
  channelId: string;
  threadId?: string | null;
  messageId?: string | null;
  revision?: number;
  body: string;
}) {
  const bodySha = sha256Hex(input.body);
  const signerNpub = nip19.npubEncode(getPublicKey(input.secret));
  const tags: string[][] = [
    ['protocol', 'flightdeck_pg_message_instruction'],
    ['workspace_id', input.workspaceId],
    ['channel_id', input.channelId],
    ['body_sha256', bodySha],
  ];
  if (input.threadId) tags.push(['thread_id', input.threadId]);
  if (input.messageId) tags.push(['message_id', input.messageId]);
  if (input.revision !== undefined) tags.push(['revision', String(input.revision)]);
  const nostrEvent = finalizeEvent({
    kind: 33358,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: input.body,
  }, input.secret);
  return {
    version: 1,
    protocol: 'flightdeck_pg_message_instruction',
    kind: 33358,
    signer_npub: signerNpub,
    body_sha256: bodySha,
    nostr_event: nostrEvent,
  };
}

const PILOT_CAPABILITIES: E1CapabilityRow[] = [
  ['ambulando-web', 'document', '1', '2', '16777216', 'enabled'],
  ['ambulando-web', 'message', '1', '2', '262144', 'enabled'],
  ['ambulando-web', 'task', '1', '2', '262144', 'enabled'],
  ['autopilot-local', 'document', '1', '2', '16777216', 'enabled'],
  ['autopilot-local', 'message', '1', '2', '262144', 'enabled'],
  ['autopilot-local', 'task', '1', '2', '262144', 'enabled'],
];

async function signE1Event(kind: number, protocol: string, jValue: any, secret: Uint8Array, createdAt?: number): Promise<Event> {
  return finalizeEvent({
    kind,
    created_at: createdAt ?? Math.floor(Date.now() / 1000),
    tags: [['protocol', protocol]],
    content: encodeJ(jValue),
  }, secret);
}

async function buildGenesisPair(workspaceId: string, creator: TestUser) {
  const key1 = new Uint8Array(randomBytes(32));
  const keyId1 = randomUUID();
  const commit1 = await computeKeyCommitment(key1, workspaceId, '1', keyId1);
  const epochJ = buildEpochManifestJ({
    workspace_uuid: workspaceId,
    epoch: '1',
    key_id: keyId1,
    key_commitment: commit1,
    previous_epoch_digest: '',
    issuer_pubkey: creator.pubkeyHex,
    operation_uuid: randomUUID(),
    prev_key_proof: '',
  });
  const epochEvent = await signE1Event(E1_KIND_GOVERNANCE, E1_PROTOCOL_EPOCH, epochJ, creator.secret);
  const capDigest = await computeCapabilitySetDigest(PILOT_CAPABILITIES);
  const policyOp = randomUUID();
  const activeKeyProof = await computePolicyActiveKeyProof({
    boundEpochKey: key1,
    policy: {
      workspace_uuid: workspaceId,
      generation: '1',
      previous_policy_digest: '',
      mode: 'encrypted_active',
      active_epoch: '1',
      key_id: keyId1,
      epoch_manifest_digest: epochEvent.id,
      capability_set_digest: capDigest,
      minimum_content_generation: '1',
      history_grant_mode: 'all_retained',
      compromise_fence: 'none',
      issuer_pubkey: creator.pubkeyHex,
      operation_uuid: policyOp,
    },
  });
  const policyJ = buildPolicyManifestJ({
    workspace_uuid: workspaceId,
    generation: '1',
    previous_policy_digest: '',
    mode: 'encrypted_active',
    active_epoch: '1',
    key_id: keyId1,
    epoch_manifest_digest: epochEvent.id,
    capability_set_digest: capDigest,
    minimum_content_generation: '1',
    history_grant_mode: 'all_retained',
    compromise_fence: 'none',
    issuer_pubkey: creator.pubkeyHex,
    operation_uuid: policyOp,
    active_key_proof: activeKeyProof,
  });
  const policyEvent = await signE1Event(E1_KIND_GOVERNANCE, E1_PROTOCOL_POLICY, policyJ, creator.secret);
  return { key1, keyId1, commit1, capDigest, epochEvent, policyEvent };
}

async function buildEncryptedWrite(input: {
  workspaceId: string;
  family: 'message' | 'document' | 'task';
  purpose: 'record' | 'doc-body';
  channelId: string;
  scopeId: string;
  threadMode: 'none' | 'root' | 'reply';
  threadId?: string;
  recordId?: string;
  operation: 'create' | 'update';
  previousRevisionId?: string;
  baseRowVersion?: number;
  epoch: number;
  keyId: string;
  epochKey: Uint8Array;
  policyGeneration: number;
  author: TestUser;
  plaintext: string;
  notifyPubkeys?: string[];
  attachmentRefs?: [string, string, string][];
  operationUuid?: string;
  revisionWriteUuid?: string;
}) {
  const recordUuid = input.recordId ?? randomUUID();
  const revisionWriteUuid = input.revisionWriteUuid ?? randomUUID();
  const operationUuid = input.operationUuid ?? randomUUID();
  const threadUuid = input.threadMode === 'none' ? '' : (input.threadId ?? randomUUID());
  const sealed = await encryptE1Content({
    epochKey: input.epochKey,
    plaintext: new TextEncoder().encode(input.plaintext),
    header: {
      workspace_uuid: input.workspaceId,
      app_namespace: 'flightdeck',
      family: input.family,
      record_uuid: recordUuid,
      revision_write_uuid: revisionWriteUuid,
      purpose: input.purpose,
      epoch: String(input.epoch),
      key_id: input.keyId,
      policy_generation: String(input.policyGeneration),
      channel_uuid: input.channelId,
      thread_uuid: threadUuid,
      scope_uuid: input.scopeId,
      parent_family: '',
      parent_record_uuid: '',
      thread_mode: input.threadMode,
    },
  });
  const manifest: E1WriteManifest = {
    header: sealed.header,
    content_digest: sealed.contentDigest,
    author_pubkey: input.author.pubkeyHex,
    previous_revision_id: input.operation === 'update' ? (input.previousRevisionId ?? '') : '',
    base_row_version: input.operation === 'update' ? String(input.baseRowVersion ?? 1) : '',
    operation: input.operation,
    operation_uuid: operationUuid,
    attachment_refs: input.attachmentRefs ?? [],
    notify_pubkeys: (input.notifyPubkeys ?? []).slice().sort(),
  };
  const mEvent = await signE1Event(E1_KIND_WRITE, E1_PROTOCOL_WRITE, buildWriteManifestJ(manifest), input.author.secret);
  return {
    recordUuid,
    revisionWriteUuid,
    operationUuid,
    threadUuid,
    header: sealed.header,
    containerBytes: sealed.containerBytes,
    containerB64Url: encodeBase64Url(sealed.containerBytes),
    contentDigest: sealed.contentDigest,
    manifest,
    mEvent,
  };
}

async function buildInstruction(input: {
  write: Awaited<ReturnType<typeof buildEncryptedWrite>>;
  signer: TestUser;
  recipients: E1InstructionRecipient[];
  policyGeneration?: number;
  createdSeconds?: number;
  expiresSeconds?: number;
  parentInstructionUuid?: string;
  triggerRevision?: string;
  instructionUuid?: string;
  operationUuid?: string;
}) {
  const now = Math.floor(Date.now() / 1000);
  const created = input.createdSeconds ?? now;
  const expires = input.expiresSeconds ?? (created + 3600);
  const instructionUuid = input.instructionUuid ?? randomUUID();
  const operationUuid = input.operationUuid ?? randomUUID();
  const h = input.write.header;
  const instJ = buildInstructionManifestJ({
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
    author_pubkey: input.signer.pubkeyHex,
    recipients: input.recipients,
    instruction_uuid: instructionUuid,
    operation_uuid: operationUuid,
    policy_generation: String(input.policyGeneration ?? Number(h.policy_generation)),
    epoch: h.epoch,
    key_id: h.key_id,
    content_digest: input.write.contentDigest,
    m_event_id: input.write.mEvent.id,
    created_seconds: String(created),
    expires_seconds: String(expires),
    parent_instruction_uuid: input.parentInstructionUuid ?? '',
    trigger_revision: input.triggerRevision ?? '',
  });
  const iEvent = await signE1Event(E1_KIND_INSTRUCTION, E1_PROTOCOL_INSTRUCTION, instJ, input.signer.secret, created);
  return { instructionUuid, operationUuid, iEvent };
}

async function uploadEncryptedDocObject(workspaceId: string, secret: Uint8Array, containerBytes: Uint8Array): Promise<string> {
  const prep = await apiReq(`/api/v4/flightdeck-pg/workspaces/${workspaceId}/storage/prepare`, 'POST', secret, {
    file_name: 'nstack-e1.bin',
    content_type: 'application/octet-stream',
    size_bytes: containerBytes.byteLength,
  });
  expect(prep.status).toBe(201);
  const objectId = prep.json.object_id as string;
  const put = await apiReq(`/api/v4/storage/${objectId}`, 'PUT', secret, {
    base64_data: Buffer.from(containerBytes).toString('base64'),
  });
  expect(put.status).toBe(200);
  const comp = await apiReq(`/api/v4/storage/${objectId}/complete`, 'POST', secret, {
    sha256_hex: sha256Hex(containerBytes),
    size_bytes: containerBytes.byteLength,
  });
  expect(comp.status).toBe(200);
  return objectId;
}

const capturedLogs: string[] = [];
const origConsoleLog = console.log;
const origConsoleError = console.error;
const origConsoleWarn = console.warn;

beforeAll(async () => {
  console.log = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(' ')); };
  console.warn = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(' ')); };

  const admin = postgres({
    host: DB_HOST,
    port: DB_PORT,
    database: 'postgres',
    username: DB_USER,
    ...(DB_PASSWORD ? { password: DB_PASSWORD } : {}),
  });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.unsafe(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }

  sql = postgres({
    host: DB_HOST,
    port: DB_PORT,
    database: TEST_DB,
    username: DB_USER,
    ...(DB_PASSWORD ? { password: DB_PASSWORD } : {}),
  });
  const initSql = readFileSync(join(import.meta.dir, '../src/schema/001_init.sql'), 'utf8');
  await sql.unsafe(initSql);
  await ensureRuntimeSchema(sql);
  setDb(sql);
  clearWsKeyCacheForTests();
  app = createApp();
});

afterAll(async () => {
  console.log = origConsoleLog;
  console.error = origConsoleError;
  console.warn = origConsoleWarn;
  clearWsKeyCacheForTests();
  await closeDb();
  const admin = postgres({
    host: DB_HOST,
    port: DB_PORT,
    database: 'postgres',
    username: DB_USER,
    ...(DB_PASSWORD ? { password: DB_PASSWORD } : {}),
  });
  try {
    await admin.unsafe(`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = '${TEST_DB}' AND pid <> pg_backend_pid()
    `);
    await admin.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  } finally {
    await admin.end();
  }
});

describe('ENC-03 isolated NStack API pilot (real HTTP + throwaway DB)', () => {
  // ==========================================================================
  // 1. Plaintext compatibility & no existing standard workspace conversion
  // ==========================================================================
  test('standard workspace retains plaintext APIs, mandatory 33358 signature, and refuses conversion (even empty)', async () => {
    const owner = makeUser();
    const setup = await setupFlightDeckPgDevWorkspace({
      towerServiceNpub: makeUser().npub,
      creatorNpub: owner.npub,
      workspaceName: 'Standard Compatibility WS',
      smokeScopeName: 'General',
      smokeChannelName: 'general',
    }, sql);
    const wsId = setup.workspace_id;
    const channelId = setup.smoke.channel_id!;

    // Service capability probe + workspace summary + descriptor expose workspace_e1_v1 & standard e1 summary
    const svcRes = await apiReq('/api/v4/flightdeck-pg/service', 'GET', owner.secret);
    expect(svcRes.status).toBe(200);
    expect(svcRes.json.capabilities).toContain('workspace_e1_v1');

    const listRes = await apiReq('/api/v4/flightdeck-pg/workspaces', 'GET', owner.secret);
    expect(listRes.status).toBe(200);
    const stdSummary = listRes.json.workspaces.find((w: any) => w.identity.workspace_id === wsId);
    expect(stdSummary.capabilities).toContain('workspace_e1_v1');
    expect(stdSummary.e1.mode).toBe('standard');
    expect(stdSummary.e1.policy_generation).toBe(0);
    expect(stdSummary.e1.policy_event_id).toBeNull();

    const descRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/descriptor`, 'GET', owner.secret);
    expect(descRes.status).toBe(200);
    expect(descRes.json.capabilities).toContain('workspace_e1_v1');
    expect(descRes.json.e1.mode).toBe('standard');
    expect(descRes.json.e1.policy_generation).toBe(0);

    // Encryption state reports standard
    const stateRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/state`, 'GET', owner.secret);
    expect(stateRes.status).toBe(200);
    expect(stateRes.json.mode).toBe('standard');
    expect(stateRes.json.policy_generation).toBe(0);
    expect(stateRes.json.generation).toBe(0);

    // Refuses converting an existing standard workspace even when empty (ENC-13)
    const fakeGen = await buildGenesisPair(wsId, owner);
    const convertRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/policy`, 'POST', owner.secret, {
      policy_event: fakeGen.policyEvent,
      epoch_event: fakeGen.epochEvent,
      expected_policy_generation: 1,
    });
    expect(convertRes.status).toBe(409);
    expect(convertRes.json.code).toBe(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY);

    // Refuses E1 write on standard workspace
    const e1Attempt = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId: setup.smoke.scope_id!,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: fakeGen.keyId1, epochKey: fakeGen.key1,
      policyGeneration: 1, author: owner, plaintext: 'nope',
    });
    const e1OnStd = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', owner.secret, {
      e1: { m_event: e1Attempt.mEvent, container_b64url: e1Attempt.containerB64Url },
      expected_policy_generation: 1,
    });
    expect(e1OnStd.status).toBe(409);
    expect(e1OnStd.json.code).toBe(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY);

    // Standard message WITHOUT mandatory legacy kind 33358 signature still fails
    const noSig = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', owner.secret, {
      body: 'Plaintext without signature',
    });
    expect(noSig.status).toBe(400);

    // Standard message WITH mandatory legacy kind 33358 signature succeeds
    const sig = signLegacy33358({ secret: owner.secret, workspaceId: wsId, channelId, body: 'Hello standard world' });
    const stdMsg = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', owner.secret, {
      body: 'Hello standard world',
      message_signature: sig,
    });
    expect(stdMsg.status).toBe(201);
    expect(stdMsg.json.message.body).toBe('Hello standard world');

    // Standard search still works
    const search = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/search?q=standard`, 'GET', owner.secret);
    expect(search.status).toBe(200);
    expect(search.json.results.length).toBeGreaterThanOrEqual(1);
  });

  // ==========================================================================
  // 2. Atomic greenfield encrypted workspace, AUTH D4, ws_key revocation, ACLs
  // ==========================================================================
  test('greenfield encrypted workspace, AUTH D4 (ws_key transport + durable actor, wrong author, bot non-substitution, warmed-cache ws_key revocation)', async () => {
    const alice = makeUser();
    const aliceWsKey = makeUser();
    const bob = makeUser();
    const bot = makeUser();
    const wsId = randomUUID();
    const gen = await buildGenesisPair(wsId, alice);

    // Non-neutral clear workspace name or description MUST be rejected 422 plaintext_write_rejected
    const badNameCreate = await apiReq('/api/v4/flightdeck-pg/workspaces/encrypted', 'POST', alice.secret, {
      workspace_id: wsId,
      name: 'Secret Merger Roadmap WS',
      initial_scope_name: 'Scope 1',
      initial_channel_name: 'general',
      epoch_event: gen.epochEvent,
      policy_event: gen.policyEvent,
    });
    expect(badNameCreate.status).toBe(422);
    expect(badNameCreate.json.code).toBe(E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED);

    const badDescCreate = await apiReq('/api/v4/flightdeck-pg/workspaces/encrypted', 'POST', alice.secret, {
      workspace_id: wsId,
      name: 'Workspace 1',
      description: 'Leaked clear description',
      initial_scope_name: 'Scope 1',
      initial_channel_name: 'general',
      epoch_event: gen.epochEvent,
      policy_event: gen.policyEvent,
    });
    expect(badDescCreate.status).toBe(422);
    expect(badDescCreate.json.code).toBe(E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED);

    // Atomic greenfield creation with client UUIDv4 + neutral structural names + pinned genesis
    const created = await apiReq('/api/v4/flightdeck-pg/workspaces/encrypted', 'POST', alice.secret, {
      workspace_id: wsId,
      name: 'Workspace 1',
      initial_scope_name: 'Scope 1',
      initial_channel_name: 'general',
      epoch_event: gen.epochEvent,
      policy_event: gen.policyEvent,
    });
    expect(created.status).toBe(201);
    expect(created.json.workspace_id).toBe(wsId);
    expect(created.json.accepted_policy_event_id).toBe(gen.policyEvent.id);
    expect(created.json.descriptor.capabilities).toContain('workspace_e1_v1');
    expect(created.json.e1.mode).toBe('encrypted_active');
    expect(created.json.e1.policy_generation).toBe(1);
    expect(created.json.e1.policy_event_id).toBe(gen.policyEvent.id);
    expect(created.json.encryption.mode).toBe('encrypted_active');
    expect(created.json.encryption.generation).toBe(1);
    expect(created.json.encryption.membership_revision).toBe(1);
    const scopeId = created.json.initial_scope_id as string;
    const channelId = created.json.initial_channel_id as string;

    const objects = `/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/objects`;
    const transfers = await apiReq(objects + '/capabilities', 'GET', alice.secret);
    expect(transfers.json.features[0].ready).toBe(false);
    const plaintext = await apiReq(objects + '/multipart', 'POST', alice.secret, {
      client_mutation_id: randomUUID(), file_name: 'clip.mp4', content_type: 'video/mp4', size_bytes: 10, sha256_hex: null,
    });
    expect(plaintext.status).toBe(409);
    expect(plaintext.json.code).toBe('unsupported_crypto_capability');

    const audio = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/audio-notes`, 'POST', alice.secret, {
      storage_object_id: randomUUID(), mime_type: 'audio/mp4', size_bytes: 10,
    });
    expect(audio.status).toBe(409);
    expect(audio.json.code).toBe('unsupported_crypto_capability');

    // Descriptor and workspace list expose encrypted e1 summary + capability token
    const encDesc = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/descriptor`, 'GET', alice.secret);
    expect(encDesc.status).toBe(200);
    expect(encDesc.json.capabilities).toContain('workspace_e1_v1');
    expect(encDesc.json.e1.mode).toBe('encrypted_active');
    expect(encDesc.json.e1.policy_generation).toBe(1);
    expect(encDesc.json.e1.policy_event_id).toBe(gen.policyEvent.id);

    const encList = await apiReq('/api/v4/flightdeck-pg/workspaces', 'GET', alice.secret);
    const encSummary = encList.json.workspaces.find((w: any) => w.identity.workspace_id === wsId);
    expect(encSummary.e1.mode).toBe('encrypted_active');
    expect(encSummary.e1.policy_generation).toBe(1);

    // Neutral scope/channel naming enforced on subsequent creations too
    const badScope = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/scopes`, 'POST', alice.secret, {
      name: 'Secret Legal Review', kind: 'project',
    });
    expect(badScope.status).toBe(422);
    expect(badScope.json.code).toBe(E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED);

    const okScope = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/scopes`, 'POST', alice.secret, {
      name: 'Scope 2', kind: 'project',
    });
    expect(okScope.status).toBe(201);

    const badChannel = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/scopes/${scopeId}/channels`, 'POST', alice.secret, {
      name: 'secret-layoffs', kind: 'channel',
    });
    expect(badChannel.status).toBe(422);
    expect(badChannel.json.code).toBe(E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED);

    const okChannel = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/scopes/${scopeId}/channels`, 'POST', alice.secret, {
      name: 'Channel 2', kind: 'channel',
    });
    expect(okChannel.status).toBe(201);

    // Zero welcome/sample plaintext messages, docs, or tasks
    const [counts] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM flightdeck_pg_messages WHERE workspace_id = ${wsId}) AS msgs,
        (SELECT COUNT(*)::int FROM flightdeck_pg_docs WHERE workspace_id = ${wsId}) AS docs,
        (SELECT COUNT(*)::int FROM flightdeck_pg_tasks WHERE workspace_id = ${wsId}) AS tasks
    `;
    expect(counts).toEqual({ msgs: 0, docs: 0, tasks: 0 });

    // Idempotent replay of exact genesis returns 200
    const replayCreate = await apiReq('/api/v4/flightdeck-pg/workspaces/encrypted', 'POST', alice.secret, {
      workspace_id: wsId,
      name: 'Workspace 1',
      initial_scope_name: 'Scope 1',
      initial_channel_name: 'general',
      epoch_event: gen.epochEvent,
      policy_event: gen.policyEvent,
    });
    expect(replayCreate.status).toBe(200);
    expect(replayCreate.json.replayed).toBe(true);

    // Conflicting genesis on same workspace_id returns 409 record_id_conflict
    const competingGen = await buildGenesisPair(wsId, bob);
    const conflictCreate = await apiReq('/api/v4/flightdeck-pg/workspaces/encrypted', 'POST', bob.secret, {
      workspace_id: wsId,
      name: 'Workspace 2',
      epoch_event: competingGen.epochEvent,
      policy_event: competingGen.policyEvent,
    });
    expect(conflictCreate.status).toBe(409);
    expect(conflictCreate.json.code).toBe(E1_ERROR_CODES.RECORD_ID_CONFLICT);

    // Add bot as workspace member + Agents group (channel.write) and Bob + People group
    const addBot = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/members`, 'POST', alice.secret, {
      npub: bot.npub,
      kind: 'agent',
      role: 'member',
    });
    expect(addBot.status).toBe(201);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/groups/${created.json.groups.Agents}/members`, 'POST', alice.secret, {
      actor_id: addBot.json.actor.actor_id,
    })).status).toBe(201);

    const addBob = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/members`, 'POST', alice.secret, {
      npub: bob.npub,
      kind: 'human',
      role: 'member',
    });
    expect(addBob.status).toBe(201);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/groups/${created.json.groups.People}/members`, 'POST', alice.secret, {
      actor_id: addBob.json.actor.actor_id,
    })).status).toBe(201);

    // Verify membership_revision bumped automatically by trigger AND current_member_pubkeys returned atomically
    const stAfterMembers = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/state`, 'GET', alice.secret);
    expect(stAfterMembers.status).toBe(200);
    expect(stAfterMembers.json.membership_revision).toBeGreaterThanOrEqual(3);
    expect(stAfterMembers.json.current_member_pubkeys).toEqual([alice.pubkeyHex, bob.pubkeyHex, bot.pubkeyHex].sort());

    // Register ws_key for Alice (ensureUserProfile first)
    await ensureUserProfile(alice.npub);
    await registerWorkspaceKey(alice.npub, created.json.identity.workspace_service_npub, aliceWsKey.npub, { label: 'Web Session Key' });

    // AUTH D4 Case A: ws_key NIP-98 transport + durable Alice E1 signature -> ACCEPTED
    const aliceWrite = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: alice, plaintext: 'Authenticated via ws_key transport, authored by durable Alice',
    });
    const wsKeyAccepted = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', aliceWsKey.secret, {
      e1: { m_event: aliceWrite.mEvent, container_b64url: aliceWrite.containerB64Url },
      expected_policy_generation: 1,
    });
    expect(wsKeyAccepted.status).toBe(201);
    expect(wsKeyAccepted.json.message.created_by_actor_npub).toBe(alice.npub);

    // AUTH D4 Case B: ws_key NIP-98 transport + ws_key signing E1 -> REJECTED (422)
    const wsKeyAsAuthor = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: aliceWsKey, plaintext: 'Forged ws_key E1 author',
    });
    const wsKeyAuthorRejected = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', aliceWsKey.secret, {
      e1: { m_event: wsKeyAsAuthor.mEvent, container_b64url: wsKeyAsAuthor.containerB64Url },
      expected_policy_generation: 1,
    });
    expect(wsKeyAuthorRejected.status).toBe(422);
    expect(wsKeyAuthorRejected.json.code).toBe(E1_ERROR_CODES.INVALID_E1_ENVELOPE);

    // AUTH D4 Case C: wrong durable E1 author (Bob's E1 sent under Alice's transport) -> REJECTED (422)
    const bobWrite = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: bob, plaintext: 'Bob authored under Alice transport',
    });
    const wrongAuthorRejected = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: bobWrite.mEvent, container_b64url: bobWrite.containerB64Url },
      expected_policy_generation: 1,
    });
    expect(wrongAuthorRejected.status).toBe(422);
    expect(wrongAuthorRejected.json.code).toBe(E1_ERROR_CODES.INVALID_E1_ENVELOPE);

    // AUTH D4 Case D: Direct bot remains bot, NEVER owner substitution
    const botAsOwnerWrite = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: alice, plaintext: 'Bot trying owner substitution',
    });
    const botOwnerSubRejected = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', bot.secret, {
      e1: { m_event: botAsOwnerWrite.mEvent, container_b64url: botAsOwnerWrite.containerB64Url },
      expected_policy_generation: 1,
    });
    expect(botOwnerSubRejected.status).toBe(422);
    expect(botOwnerSubRejected.json.code).toBe(E1_ERROR_CODES.INVALID_E1_ENVELOPE);

    const botOwnWrite = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: bot, plaintext: 'Bot authoring as itself',
    });
    const botSelfAccepted = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', bot.secret, {
      e1: { m_event: botOwnWrite.mEvent, container_b64url: botOwnWrite.containerB64Url },
      expected_policy_generation: 1,
    });
    expect(botSelfAccepted.status).toBe(201);
    expect(botSelfAccepted.json.message.created_by_actor_npub).toBe(bot.npub);

    // Warmed ws_key cache then REVOKE ws_key via real HTTP route -> MUST IMMEDIATELY FAIL!
    const warmRead = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/state`, 'GET', aliceWsKey.secret);
    expect(warmRead.status).toBe(200);
    const revokeHttp = await apiReq(`/api/v4/user/devices/${aliceWsKey.npub}/revoke`, 'POST', alice.secret, {});
    expect(revokeHttp.status).toBe(200);
    const postRevokeRead = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/state`, 'GET', aliceWsKey.secret);
    expect(postRevokeRead.status).toBe(403);
    const aliceWrite2 = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: alice, plaintext: 'After ws_key revoke',
    });
    const postRevokeWrite = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', aliceWsKey.secret, {
      e1: { m_event: aliceWrite2.mEvent, container_b64url: aliceWrite2.containerB64Url },
      expected_policy_generation: 1,
    });
    expect(postRevokeWrite.status).toBe(403);

    // Warm a second ws_key then ROTATE -> old key immediately fails, new key works
    const aliceWsKey2 = makeUser();
    const aliceWsKey3 = makeUser();
    await registerWorkspaceKey(alice.npub, created.json.identity.workspace_service_npub, aliceWsKey2.npub);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/state`, 'GET', aliceWsKey2.secret)).status).toBe(200);
    await rotateWorkspaceKey(alice.npub, created.json.identity.workspace_service_npub, aliceWsKey3.npub, aliceWsKey2.npub);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/state`, 'GET', aliceWsKey2.secret)).status).toBe(403);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/state`, 'GET', aliceWsKey3.secret)).status).toBe(200);
  });

  // ==========================================================================
  // 3. Governance, Grants (same-tx invite permission + membership), Invites, Epoch Roll, Compromise Fence, Historical Reads
  // ==========================================================================
  test('encrypted thread creation binds the client UUIDs and replays the original receipt', async () => {
    const author = makeUser();
    const workspaceId = randomUUID();
    const gen = await buildGenesisPair(workspaceId, author);
    const created = await apiReq('/api/v4/flightdeck-pg/workspaces/encrypted', 'POST', author.secret, {
      workspace_id: workspaceId, name: 'Workspace 1', initial_scope_name: 'Scope 1', initial_channel_name: 'general',
      epoch_event: gen.epochEvent, policy_event: gen.policyEvent,
    });
    expect(created.status).toBe(201);
    const channelId = created.json.initial_channel_id;
    const write = await buildEncryptedWrite({
      workspaceId, channelId, scopeId: created.json.initial_scope_id, family: 'message', purpose: 'record',
      threadMode: 'root', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author, plaintext: JSON.stringify({ body: 'Private root', thread_title: 'Private' }),
      notifyPubkeys: [],
    });
    const post = () => apiReq(`/api/v4/flightdeck-pg/workspaces/${workspaceId}/channels/${channelId}/messages`, 'POST', author.secret, {
      e1: { m_event: write.mEvent, container_b64url: write.containerB64Url },
      expected_policy_generation: 1, create_thread: true,
    });
    const first = await post();
    expect(first.status).toBe(201);
    expect(first.json.message.thread_id).toBe(write.threadUuid);
    expect(first.json.thread.source_message_id).toBe(write.recordUuid);
    expect(first.json.message.body).toBe('[encrypted]');
    expect(first.json.thread.title).toBe('[encrypted]');
    const replay = await post();
    expect(replay.status).toBe(200);
    expect(replay.json.replayed).toBe(true);
    expect(replay.json.e1_receipts.content.m_event_id).toBe(write.mEvent.id);
  });

  test('invite anchor + RP + key grant ACLs/membership, epoch roll, compromise fence, CAS, and historical multi-epoch reads (msg/doc/task)', async () => {
    const alice = makeUser();
    const bob = makeUser();
    const charlie = makeUser(); // never a workspace member
    const dave = makeUser(); // workspace member WITHOUT workspace.invite
    const wsId = randomUUID();
    const gen = await buildGenesisPair(wsId, alice);

    const created = await apiReq('/api/v4/flightdeck-pg/workspaces/encrypted', 'POST', alice.secret, {
      workspace_id: wsId,
      name: 'Workspace 1',
      initial_scope_name: 'Scope 1',
      initial_channel_name: 'general',
      epoch_event: gen.epochEvent,
      policy_event: gen.policyEvent,
    });
    expect(created.status).toBe(201);
    const scopeId = created.json.initial_scope_id as string;
    const channelId = created.json.initial_channel_id as string;

    // Add Bob and Dave to People group (channel read/write, NO workspace.invite, NO workspace.manage)
    const addBob2 = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/members`, 'POST', alice.secret, {
      npub: bob.npub, kind: 'human', role: 'member',
    });
    expect(addBob2.status).toBe(201);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/groups/${created.json.groups.People}/members`, 'POST', alice.secret, {
      actor_id: addBob2.json.actor.actor_id,
    })).status).toBe(201);
    const addDave2 = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/members`, 'POST', alice.secret, {
      npub: dave.npub, kind: 'human', role: 'member',
    });
    expect(addDave2.status).toBe(201);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/groups/${created.json.groups.People}/members`, 'POST', alice.secret, {
      actor_id: addDave2.json.actor.actor_id,
    })).status).toBe(201);

    // Create v1 message (thread root), v1 doc (binary S3 storage), and v1 task under Epoch 1
    const msgV1 = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'root', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: alice,
      plaintext: JSON.stringify({ body: 'CANARY_MSG_SECRET_9911', thread_title: 'CANARY_THREAD_SECRET_9944' }),
      notifyPubkeys: [bob.pubkeyHex],
    });
    const msgRes1 = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: msgV1.mEvent, container_b64url: msgV1.containerB64Url },
      expected_policy_generation: 1,
      create_thread: true,
    });
    expect(msgRes1.status).toBe(201);
    expect(msgRes1.json.message.id).toBe(msgV1.recordUuid);
    expect(msgRes1.json.thread.id).toBe(msgV1.threadUuid);
    expect(msgRes1.json.message.body).toBe('[encrypted]');
    expect(msgRes1.json.thread.title).toBe('[encrypted]');

    // Encrypted doc v1 via storage prepare + binary upload
    const docV1 = await buildEncryptedWrite({
      workspaceId: wsId, family: 'document', purpose: 'doc-body', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: alice,
      plaintext: JSON.stringify({ title: 'CANARY_DOC_SECRET_9922', markdown: '# Secret Doc v1' }),
    });
    // Plaintext storage filename MUST be rejected in encrypted workspace
    const badStorage = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/storage/prepare`, 'POST', alice.secret, {
      file_name: 'secret-roadmap.md', content_type: 'text/markdown', size_bytes: 100,
    });
    expect(badStorage.status).toBe(422);
    expect(badStorage.json.code).toBe(E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED);

    // Binary storage PUT MUST reject plaintext bytes even under file_name=nstack-e1.bin!
    const badContentPrep = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/storage/prepare`, 'POST', alice.secret, {
      file_name: 'nstack-e1.bin', content_type: 'application/octet-stream', size_bytes: 32,
    });
    expect(badContentPrep.status).toBe(201);
    const plaintextBlob = new TextEncoder().encode('CANARY_STORAGE_PLAINTEXT_LEAK_777');
    const badPut = await apiReq(`/api/v4/storage/${badContentPrep.json.object_id}`, 'PUT', alice.secret, {
      base64_data: Buffer.from(plaintextBlob).toString('base64'),
    });
    expect(badPut.status).toBe(422);
    expect(badPut.json.code).toBe(E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED);

    // Simulate direct presigned S3 PUT bypassing API PUT: POST /complete MUST ALSO reject non-E1 bytes!
    const { writeStorageObject } = await import('../src/services/storage');
    await writeStorageObject(badContentPrep.json.object_id, plaintextBlob, alice.npub);
    const badComplete = await apiReq(`/api/v4/storage/${badContentPrep.json.object_id}/complete`, 'POST', alice.secret, {
      sha256_hex: sha256Hex(plaintextBlob),
      size_bytes: plaintextBlob.byteLength,
    });
    expect(badComplete.status).toBe(422);
    expect(badComplete.json.code).toBe(E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED);

    // Valid E1 binary container for a DIFFERENT workspace MUST ALSO be rejected on PUT
    const foreignDoc = await buildEncryptedWrite({
      workspaceId: randomUUID(), family: 'document', purpose: 'doc-body', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: alice, plaintext: 'wrong ws container',
    });
    const wrongWsPut = await apiReq(`/api/v4/storage/${badContentPrep.json.object_id}`, 'PUT', alice.secret, {
      base64_data: Buffer.from(foreignDoc.containerBytes).toString('base64'),
    });
    expect(wrongWsPut.status).toBe(422);
    expect(wrongWsPut.json.code).toBe(E1_ERROR_CODES.INVALID_E1_ENVELOPE);

    const docObj1 = await uploadEncryptedDocObject(wsId, alice.secret, docV1.containerBytes);
    const docRes1 = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/docs`, 'POST', alice.secret, {
      e1: { m_event: docV1.mEvent, storage_object_id: docObj1 },
      expected_policy_generation: 1,
    });
    expect(docRes1.status).toBe(201);
    expect(docRes1.json.doc.id).toBe(docV1.recordUuid);
    expect(docRes1.json.doc.title).toBe('[encrypted]');

    // Encrypted task v1
    const taskV1 = await buildEncryptedWrite({
      workspaceId: wsId, family: 'task', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: alice,
      plaintext: JSON.stringify({ title: 'CANARY_TASK_SECRET_9933', description: 'Secret task v1' }),
    });
    const taskRes1 = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/tasks`, 'POST', alice.secret, {
      e1: { m_event: taskV1.mEvent, container_b64url: taskV1.containerB64Url },
      expected_policy_generation: 1,
      state: 'new',
    });
    expect(taskRes1.status).toBe(201);
    expect(taskRes1.json.task.id).toBe(taskV1.recordUuid);
    expect(taskRes1.json.task.title).toBe('[encrypted]');

    // Compromise Fence (P2: mode=encrypted_paused, compromise_fence=fenced, min_gen=2)
    const p2Op = randomUUID();
    const p2Proof = await computePolicyActiveKeyProof({
      boundEpochKey: gen.key1,
      policy: {
        workspace_uuid: wsId, generation: '2', previous_policy_digest: gen.policyEvent.id,
        mode: 'encrypted_paused', active_epoch: '1', key_id: gen.keyId1,
        epoch_manifest_digest: gen.epochEvent.id, capability_set_digest: gen.capDigest,
        minimum_content_generation: '2', history_grant_mode: 'all_retained',
        compromise_fence: 'fenced', issuer_pubkey: alice.pubkeyHex, operation_uuid: p2Op,
      },
    });
    const p2Event = await signE1Event(E1_KIND_GOVERNANCE, E1_PROTOCOL_POLICY, buildPolicyManifestJ({
      workspace_uuid: wsId, generation: '2', previous_policy_digest: gen.policyEvent.id,
      mode: 'encrypted_paused', active_epoch: '1', key_id: gen.keyId1,
      epoch_manifest_digest: gen.epochEvent.id, capability_set_digest: gen.capDigest,
      minimum_content_generation: '2', history_grant_mode: 'all_retained',
      compromise_fence: 'fenced', issuer_pubkey: alice.pubkeyHex, operation_uuid: p2Op,
      active_key_proof: p2Proof,
    }), alice.secret);

    // Non-manager Dave cannot update policy
    const davePolicy = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/policy`, 'POST', dave.secret, {
      policy_event: p2Event, expected_policy_generation: 1,
    });
    expect(davePolicy.status).toBe(403);

    // Q8: Compromise fence with unchanged active_epoch MUST reject epoch_event (422)
    const badFenceWithEpoch = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/policy`, 'POST', alice.secret, {
      policy_event: p2Event, epoch_event: gen.epochEvent, expected_policy_generation: 1, expected_membership_revision: 3,
    });
    expect(badFenceWithEpoch.status).toBe(422);

    const p2Res = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/policy`, 'POST', alice.secret, {
      policy_event: p2Event, expected_policy_generation: 1,
    });
    expect(p2Res.status).toBe(201);
    expect(p2Res.json.accepted_policy_event_id).toBe(p2Event.id);
    expect(p2Res.json.encryption.mode).toBe('encrypted_paused');

    // Writes MUST be blocked while paused
    const pausedWrite = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 2, author: alice, plaintext: 'while paused',
    });
    const pausedRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: pausedWrite.mEvent, container_b64url: pausedWrite.containerB64Url },
      expected_policy_generation: 2,
    });
    expect(pausedRes.status).toBe(409);
    expect(pausedRes.json.code).toBe(E1_ERROR_CODES.AUTHORITY_CHANGED);

    // Recovery Roll to Epoch 2 (P3: mode=encrypted_active, active_epoch=2, compromise_fence=rolled, min_gen=3)
    const key2 = new Uint8Array(randomBytes(32));
    const keyId2 = randomUUID();
    const commit2 = await computeKeyCommitment(key2, wsId, '2', keyId2);
    const e2Op = randomUUID();
    const e2PrevProof = await computeEpochPrevKeyProof({
      previousEpochKey: gen.key1,
      previousKeyId: gen.keyId1,
      manifest: {
        workspace_uuid: wsId, epoch: '2', key_id: keyId2, key_commitment: commit2,
        previous_epoch_digest: gen.epochEvent.id, issuer_pubkey: alice.pubkeyHex, operation_uuid: e2Op,
      },
    });
    const epoch2Event = await signE1Event(E1_KIND_GOVERNANCE, E1_PROTOCOL_EPOCH, buildEpochManifestJ({
      workspace_uuid: wsId, epoch: '2', key_id: keyId2, key_commitment: commit2,
      previous_epoch_digest: gen.epochEvent.id, issuer_pubkey: alice.pubkeyHex, operation_uuid: e2Op,
      prev_key_proof: e2PrevProof,
    }), alice.secret);

    const p3Op = randomUUID();
    const p3Proof = await computePolicyActiveKeyProof({
      boundEpochKey: key2,
      policy: {
        workspace_uuid: wsId, generation: '3', previous_policy_digest: p2Event.id,
        mode: 'encrypted_active', active_epoch: '2', key_id: keyId2,
        epoch_manifest_digest: epoch2Event.id, capability_set_digest: gen.capDigest,
        minimum_content_generation: '3', history_grant_mode: 'all_retained',
        compromise_fence: 'rolled', issuer_pubkey: alice.pubkeyHex, operation_uuid: p3Op,
      },
    });
    const p3Event = await signE1Event(E1_KIND_GOVERNANCE, E1_PROTOCOL_POLICY, buildPolicyManifestJ({
      workspace_uuid: wsId, generation: '3', previous_policy_digest: p2Event.id,
      mode: 'encrypted_active', active_epoch: '2', key_id: keyId2,
      epoch_manifest_digest: epoch2Event.id, capability_set_digest: gen.capDigest,
      minimum_content_generation: '3', history_grant_mode: 'all_retained',
      compromise_fence: 'rolled', issuer_pubkey: alice.pubkeyHex, operation_uuid: p3Op,
      active_key_proof: p3Proof,
    }), alice.secret);

    const preRollState = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/state`, 'GET', alice.secret);
    const currentMemRev = preRollState.json.membership_revision as number;
    expect(preRollState.json.current_member_pubkeys).toEqual([alice.pubkeyHex, bob.pubkeyHex, dave.pubkeyHex].sort());

    // Epoch roll WITHOUT expected_membership_revision MUST fail 400 validation_error
    const missingMemRevRoll = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/policy`, 'POST', alice.secret, {
      policy_event: p3Event, epoch_event: epoch2Event, expected_policy_generation: 2,
    });
    expect(missingMemRevRoll.status).toBe(400);

    // Competing policy CAS with stale expected_policy_generation=1 fails & returns fresh current_member_pubkeys
    const staleCasPolicy = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/policy`, 'POST', alice.secret, {
      policy_event: p3Event, epoch_event: epoch2Event, expected_policy_generation: 1, expected_membership_revision: currentMemRev,
    });
    expect(staleCasPolicy.status).toBe(409);
    expect(staleCasPolicy.json.code).toBe(E1_ERROR_CODES.AUTHORITY_CHANGED);
    expect(staleCasPolicy.json.current_member_pubkeys).toEqual([alice.pubkeyHex, bob.pubkeyHex, dave.pubkeyHex].sort());

    const p3Res = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/policy`, 'POST', alice.secret, {
      policy_event: p3Event, epoch_event: epoch2Event, expected_policy_generation: 2, expected_membership_revision: currentMemRev,
    });
    expect(p3Res.status).toBe(201);
    expect(p3Res.json.accepted_policy_event_id).toBe(p3Event.id);
    expect(p3Res.json.encryption.active_epoch).toBe(2);

    // Q5: Exact-event replay of gen-2 policy STILL returns 200 replayed:true AFTER gen-3 committed!
    const p2ReplayAfterP3 = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/policy`, 'POST', alice.secret, {
      policy_event: p2Event, expected_policy_generation: 1,
    });
    expect(p2ReplayAfterP3.status).toBe(200);
    expect(p2ReplayAfterP3.json.replayed).toBe(true);
    expect(p2ReplayAfterP3.json.accepted_policy_event_id).toBe(p2Event.id);

    // Q6: GET /encryption/state?from_generation=2 returns policies [2, 3] ascending
    const stateFromGen2 = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/state?from_generation=2`, 'GET', alice.secret);
    expect(stateFromGen2.status).toBe(200);
    expect(stateFromGen2.json.policies).toHaveLength(2);
    expect(JSON.parse(stateFromGen2.json.policies[0].content)[3]).toBe('2');
    expect(JSON.parse(stateFromGen2.json.policies[1].content)[3]).toBe('3');

    // Lost-ack retry of exact Epoch-1 msgV1 AFTER Epoch-2 roll returns 200 replayed:true (NOT 409 stale_epoch!)
    const msgV1ReplayAfterRoll = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: msgV1.mEvent, container_b64url: msgV1.containerB64Url },
      expected_policy_generation: 1,
      create_thread: true,
    });
    expect(msgV1ReplayAfterRoll.status).toBe(200);
    expect(msgV1ReplayAfterRoll.json.replayed).toBe(true);
    expect(msgV1ReplayAfterRoll.json.e1_receipts.content.m_event_id).toBe(msgV1.mEvent.id);

    // Attempt NEW stale-epoch write (Epoch 1) -> 409 stale_epoch returning signed current_policy, current_epoch & current_member_pubkeys
    const staleWrite = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 3, author: alice, plaintext: 'stale epoch attempt',
    });
    const staleRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: staleWrite.mEvent, container_b64url: staleWrite.containerB64Url },
      expected_policy_generation: 3,
    });
    expect(staleRes.status).toBe(409);
    expect(staleRes.json.code).toBe(E1_ERROR_CODES.STALE_EPOCH);
    expect(staleRes.json.current_policy.id).toBe(p3Event.id);
    expect(staleRes.json.current_epoch.id).toBe(epoch2Event.id);
    expect(staleRes.json.current_member_pubkeys).toEqual([alice.pubkeyHex, bob.pubkeyHex, dave.pubkeyHex].sort());

    // Policy rollback to epoch 1 -> 409 stale_epoch; downgrade to standard -> 422 plaintext_write_rejected; converting -> 409 unsupported_crypto_capability
    const rollbackOp = randomUUID();
    const rollbackProof = await computePolicyActiveKeyProof({
      boundEpochKey: gen.key1,
      policy: {
        workspace_uuid: wsId, generation: '4', previous_policy_digest: p3Event.id,
        mode: 'encrypted_active', active_epoch: '1', key_id: gen.keyId1,
        epoch_manifest_digest: gen.epochEvent.id, capability_set_digest: gen.capDigest,
        minimum_content_generation: '3', history_grant_mode: 'all_retained',
        compromise_fence: 'none', issuer_pubkey: alice.pubkeyHex, operation_uuid: rollbackOp,
      },
    });
    const rollbackP = await signE1Event(E1_KIND_GOVERNANCE, E1_PROTOCOL_POLICY, buildPolicyManifestJ({
      workspace_uuid: wsId, generation: '4', previous_policy_digest: p3Event.id,
      mode: 'encrypted_active', active_epoch: '1', key_id: gen.keyId1,
      epoch_manifest_digest: gen.epochEvent.id, capability_set_digest: gen.capDigest,
      minimum_content_generation: '3', history_grant_mode: 'all_retained',
      compromise_fence: 'none', issuer_pubkey: alice.pubkeyHex, operation_uuid: rollbackOp,
      active_key_proof: rollbackProof,
    }), alice.secret);
    const rbRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/policy`, 'POST', alice.secret, {
      policy_event: rollbackP, expected_policy_generation: 3,
    });
    expect(rbRes.status).toBe(409);
    expect(rbRes.json.code).toBe(E1_ERROR_CODES.STALE_EPOCH);

    // Update message, doc (with edit lease), and task to v2 under Epoch 2 + competing CAS check!
    const msgV2A = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'root', threadId: msgV1.threadUuid, recordId: msgV1.recordUuid,
      operation: 'update', previousRevisionId: msgV1.revisionWriteUuid, baseRowVersion: 1,
      epoch: 2, keyId: keyId2, epochKey: key2, policyGeneration: 3, author: alice,
      plaintext: JSON.stringify({ body: 'Updated under Epoch 2' }),
    });
    const msgV2B = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'root', threadId: msgV1.threadUuid, recordId: msgV1.recordUuid,
      operation: 'update', previousRevisionId: msgV1.revisionWriteUuid, baseRowVersion: 1,
      epoch: 2, keyId: keyId2, epochKey: key2, policyGeneration: 3, author: alice,
      plaintext: JSON.stringify({ body: 'Competing edit' }),
    });
    const msgUpA = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/messages/${msgV1.recordUuid}`, 'PATCH', alice.secret, {
      e1: { m_event: msgV2A.mEvent, container_b64url: msgV2A.containerB64Url },
      expected_policy_generation: 3,
    });
    expect(msgUpA.status).toBe(200);
    expect(msgUpA.json.message.row_version).toBe(2);
    const msgUpB = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/messages/${msgV1.recordUuid}`, 'PATCH', alice.secret, {
      e1: { m_event: msgV2B.mEvent, container_b64url: msgV2B.containerB64Url },
      expected_policy_generation: 3,
    });
    expect(msgUpB.status).toBe(409);
    expect(msgUpB.json.code).toBe('stale_row_version');
    expect(msgUpB.json.current_revision_write_uuid).toBe(msgV2A.revisionWriteUuid);

    // Doc update under Epoch 2 with edit lease + competing CAS
    const leaseRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/edit-leases/acquire`, 'POST', alice.secret, {
      entity_type: 'document', entity_id: docV1.recordUuid,
    });
    expect(leaseRes.status).toBe(201);
    const leaseToken = leaseRes.json.lease.lease_token as string;
    const docV2 = await buildEncryptedWrite({
      workspaceId: wsId, family: 'document', purpose: 'doc-body', channelId, scopeId,
      threadMode: 'none', recordId: docV1.recordUuid, operation: 'update',
      previousRevisionId: docV1.revisionWriteUuid, baseRowVersion: 1,
      epoch: 2, keyId: keyId2, epochKey: key2, policyGeneration: 3, author: alice,
      plaintext: JSON.stringify({ title: 'Doc v2 Epoch 2', markdown: '# Secret Doc v2' }),
    });
    const docObj2 = await uploadEncryptedDocObject(wsId, alice.secret, docV2.containerBytes);
    const docUp = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/docs/${docV1.recordUuid}`, 'PATCH', alice.secret, {
      e1: { m_event: docV2.mEvent, storage_object_id: docObj2 },
      expected_policy_generation: 3,
      lease_token: leaseToken,
    });
    expect(docUp.status).toBe(200);
    expect(docUp.json.doc.row_version).toBe(2);

    // Competing CAS on doc update fails 409 stale_row_version
    const docV2Competing = await buildEncryptedWrite({
      workspaceId: wsId, family: 'document', purpose: 'doc-body', channelId, scopeId,
      threadMode: 'none', recordId: docV1.recordUuid, operation: 'update',
      previousRevisionId: docV1.revisionWriteUuid, baseRowVersion: 1,
      epoch: 2, keyId: keyId2, epochKey: key2, policyGeneration: 3, author: alice,
      plaintext: JSON.stringify({ title: 'Doc competing', markdown: '# Competing' }),
    });
    const docObjComp = await uploadEncryptedDocObject(wsId, alice.secret, docV2Competing.containerBytes);
    const docUpComp = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/docs/${docV1.recordUuid}`, 'PATCH', alice.secret, {
      e1: { m_event: docV2Competing.mEvent, storage_object_id: docObjComp },
      expected_policy_generation: 3,
      lease_token: leaseToken,
    });
    expect(docUpComp.status).toBe(409);
    expect(docUpComp.json.code).toBe('stale_row_version');

    // Task update under Epoch 2 with structural state='in_progress' + competing CAS
    const taskV2 = await buildEncryptedWrite({
      workspaceId: wsId, family: 'task', purpose: 'record', channelId, scopeId,
      threadMode: 'none', recordId: taskV1.recordUuid, operation: 'update',
      previousRevisionId: taskV1.revisionWriteUuid, baseRowVersion: 1,
      epoch: 2, keyId: keyId2, epochKey: key2, policyGeneration: 3, author: alice,
      plaintext: JSON.stringify({ title: 'Task v2 Epoch 2', description: 'Updated task' }),
    });
    const taskUp = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/tasks/${taskV1.recordUuid}`, 'PATCH', alice.secret, {
      e1: { m_event: taskV2.mEvent, container_b64url: taskV2.containerB64Url },
      expected_policy_generation: 3,
      state: 'in_progress',
    });
    expect(taskUp.status).toBe(200);
    expect(taskUp.json.task.state).toBe('in_progress');
    expect(taskUp.json.task.row_version).toBe(2);

    // Invite Flow (IA -> RP -> G with both Epoch 1 & Epoch 2 historical keys) + permission/membership enforcement!
    const inviteSecret = new Uint8Array(randomBytes(32));
    const invitationUuid = randomUUID();
    const challenge = encodeBase64Url(new Uint8Array(randomBytes(32)));
    const now = Math.floor(Date.now() / 1000);
    const iaEvent = await signE1Event(E1_KIND_GOVERNANCE, E1_PROTOCOL_INVITE_ANCHOR, buildInviteAnchorJ({
      workspace_uuid: wsId, invitation_uuid: invitationUuid, inviter_pubkey: alice.pubkeyHex,
      recipient_pubkey: bob.pubkeyHex, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac',
      policy_digest: p3Event.id, epoch_manifest_digest: epoch2Event.id, key_commitment: commit2,
      expires_seconds: String(now + 3600), recipient_challenge: challenge,
    }), alice.secret, now);

    // Dave (member without workspace.invite) cannot publish invite anchor
    const daveIa = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/invite-anchors`, 'POST', dave.secret, {
      anchor_event: iaEvent,
    });
    expect(daveIa.status).toBe(403);

    const iaRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/invite-anchors`, 'POST', alice.secret, {
      anchor_event: iaEvent,
    });
    expect(iaRes.status).toBe(201);

    // Dave cannot read Bob's known_recipient invite anchor
    const daveReadIa = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/invite-anchors/${iaEvent.id}`, 'GET', dave.secret);
    expect(daveReadIa.status).toBe(404);
    // Bob CAN read his known_recipient invite anchor
    const bobReadIa = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/invite-anchors/${iaEvent.id}`, 'GET', bob.secret);
    expect(bobReadIa.status).toBe(200);

    // Bob submits Recipient Proof
    const rpMac = await computeInviteBindingMac({
      inviteSecret,
      proof: {
        workspace_uuid: wsId, invitation_uuid: invitationUuid, inviter_pubkey: alice.pubkeyHex,
        recipient_pubkey: bob.pubkeyHex, anchor_event_id: iaEvent.id, policy_digest: p3Event.id,
        recipient_challenge: challenge, expires_seconds: String(now + 1800),
      },
    });
    const rpEvent = await signE1Event(E1_KIND_GOVERNANCE, E1_PROTOCOL_RECIPIENT_PROOF, buildRecipientProofJ({
      workspace_uuid: wsId, invitation_uuid: invitationUuid, inviter_pubkey: alice.pubkeyHex,
      recipient_pubkey: bob.pubkeyHex, anchor_event_id: iaEvent.id, policy_digest: p3Event.id,
      recipient_challenge: challenge, expires_seconds: String(now + 1800), oob_binding_mac: rpMac,
    }), bob.secret, now);
    const rpRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/recipient-proofs`, 'POST', bob.secret, {
      proof_event: rpEvent,
    });
    expect(rpRes.status).toBe(201);

    // Dave cannot read Alice's recipient proofs
    const daveProofs = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/recipient-proofs?invitation_uuid=${invitationUuid}`, 'GET', dave.secret);
    expect(daveProofs.status).toBe(403);
    // Alice CAN read Bob's recipient proof
    const aliceProofs = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/recipient-proofs?invitation_uuid=${invitationUuid}`, 'GET', alice.secret);
    expect(aliceProofs.status).toBe(200);
    expect(aliceProofs.json.recipient_proofs).toHaveLength(1);

    // Alice wraps Epoch 1 + Epoch 2 keys for Bob
    const grantForBob = await createKeyGrantEvent({
      issuerSecretKey: alice.secret,
      workspace_uuid: wsId,
      recipient_pubkey: bob.pubkeyHex,
      grant_uuid: randomUUID(),
      grant_reason: 'invite',
      invitation_uuid: invitationUuid,
      recipient_proof_event_id: rpEvent.id,
      policy_generation: '3',
      created_seconds: now,
      recipientAuthorization: {
        kind: 'invite',
        anchorEvent: iaEvent,
        recipientProofEvent: rpEvent,
        inviteSecret,
        nowSeconds: now,
      },
      keys: [
        { epoch: '1', key_id: gen.keyId1, epoch_manifest_digest: gen.epochEvent.id, keyBytes: gen.key1 },
        { epoch: '2', key_id: keyId2, epoch_manifest_digest: epoch2Event.id, keyBytes: key2 },
      ],
    });

    // Grant to non-member Charlie MUST fail (403 recipient_not_workspace_member)
    const grantForCharlie = await createKeyGrantEvent({
      issuerSecretKey: alice.secret,
      workspace_uuid: wsId,
      recipient_pubkey: charlie.pubkeyHex,
      grant_uuid: randomUUID(),
      grant_reason: 'epoch_roll',
      invitation_uuid: '',
      recipient_proof_event_id: '',
      policy_generation: '3',
      created_seconds: now,
      recipientAuthorization: {
        kind: 'verified_holder',
        verifiedHolderPubkeys: new Set([charlie.pubkeyHex]),
      },
      keys: [
        { epoch: '2', key_id: keyId2, epoch_manifest_digest: epoch2Event.id, keyBytes: key2 },
      ],
    });
    const charlieGrantRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants`, 'POST', alice.secret, {
      grant_event: grantForCharlie.event,
      expected_membership_revision: currentMemRev,
    });
    expect(charlieGrantRes.status).toBe(403);
    expect(charlieGrantRes.json.code).toBe('recipient_not_workspace_member');

    // Member WITHOUT workspace.invite / workspace.manage (Dave) cannot post grant even if holding keys
    const daveGrant = await createKeyGrantEvent({
      issuerSecretKey: dave.secret,
      workspace_uuid: wsId,
      recipient_pubkey: bob.pubkeyHex,
      grant_uuid: randomUUID(),
      grant_reason: 'epoch_roll',
      invitation_uuid: '',
      recipient_proof_event_id: '',
      policy_generation: '3',
      created_seconds: now,
      recipientAuthorization: {
        kind: 'verified_holder',
        verifiedHolderPubkeys: new Set([bob.pubkeyHex]),
      },
      keys: [
        { epoch: '2', key_id: keyId2, epoch_manifest_digest: epoch2Event.id, keyBytes: key2 },
      ],
    });
    const daveGrantRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants`, 'POST', dave.secret, {
      grant_event: daveGrant.event,
      expected_membership_revision: currentMemRev,
    });
    expect(daveGrantRes.status).toBe(403);

    // Missing expected_membership_revision on fresh grant -> 400 validation_error
    const missingRevGrant = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants`, 'POST', alice.secret, {
      grant_event: grantForBob.event,
    });
    expect(missingRevGrant.status).toBe(400);

    // Stale expected_membership_revision on grant -> 409 authority_changed with fresh current_member_pubkeys
    const staleRevGrant = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants`, 'POST', alice.secret, {
      grant_event: grantForBob.event,
      expected_membership_revision: 1,
    });
    expect(staleRevGrant.status).toBe(409);
    expect(staleRevGrant.json.code).toBe(E1_ERROR_CODES.AUTHORITY_CHANGED);
    expect(staleRevGrant.json.current_member_pubkeys).toEqual([alice.pubkeyHex, bob.pubkeyHex, dave.pubkeyHex].sort());

    // Valid grant for Bob succeeds with current expected_membership_revision + expected_policy_generation
    const bobGrantRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants`, 'POST', alice.secret, {
      grant_event: grantForBob.event,
      expected_membership_revision: currentMemRev,
      expected_policy_generation: 3,
    });
    expect(bobGrantRes.status).toBe(201);

    // Q3: epoch_roll re-wrap for already-active epoch (e.g. re-wrap for Dave after epoch 2 committed) is ACCEPTED
    const rewrapDaveGrant = await createKeyGrantEvent({
      issuerSecretKey: alice.secret,
      workspace_uuid: wsId,
      recipient_pubkey: dave.pubkeyHex,
      grant_uuid: randomUUID(),
      grant_reason: 'epoch_roll',
      invitation_uuid: '',
      recipient_proof_event_id: '',
      policy_generation: '3',
      created_seconds: now,
      recipientAuthorization: {
        kind: 'verified_holder',
        verifiedHolderPubkeys: new Set([dave.pubkeyHex]),
      },
      keys: [
        { epoch: '2', key_id: keyId2, epoch_manifest_digest: epoch2Event.id, keyBytes: key2 },
      ],
    });
    const rewrapDaveRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants`, 'POST', alice.secret, {
      grant_event: rewrapDaveGrant.event,
      expected_membership_revision: currentMemRev,
      expected_policy_generation: 3,
    });
    expect(rewrapDaveRes.status).toBe(201);

    // Recipient query restriction: Dave sees only his own 1 grant; Dave querying Bob's grants gets 403
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants`, 'GET', dave.secret)).json.grants).toHaveLength(1);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants?recipient_pubkey=${bob.pubkeyHex}`, 'GET', dave.secret)).status).toBe(403);

    // Bob fetches state + grants, unwraps keys via SDK, and decrypts BOTH v1 (Epoch 1) and v2 (Epoch 2) historical revisions!
    const bobState = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/state`, 'GET', bob.secret);
    const bobGrants = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants`, 'GET', bob.secret);
    expect(bobGrants.status).toBe(200);
    expect(bobGrants.json.grants).toHaveLength(1);
    const epochsMap = new Map<string, Event>(bobState.json.epochs.map((e: Event) => [String(JSON.parse(e.content)[3]), e]));
    const unwrapped = await unwrapAndVerifyKeyGrant({
      grantEvent: bobGrants.json.grants[0],
      recipientSecretKey: bob.secret,
      expectedRecipientPubkey: bob.pubkeyHex,
      verifiedEpochEventsByEpoch: epochsMap,
      trust: {
        kind: 'invite',
        pin: {
          inviter_pubkey: alice.pubkeyHex,
          anchor_event_id: iaEvent.id,
          key_commitment: commit2,
        },
        anchorEvent: iaEvent,
        recipientProofEvent: rpEvent,
      },
    });
    const bobKeys = new Map(unwrapped.installedKeys.map((k) => [k.epoch, k.keyBytes]));

    // Historical message revisions (v1 under Epoch 1, v2 under Epoch 2)
    const msgRevs = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/revisions/message/${msgV1.recordUuid}`, 'GET', bob.secret);
    expect(msgRevs.status).toBe(200);
    expect(msgRevs.json.revisions).toHaveLength(2);
    const decMsg1 = await decryptE1Content({
      containerBytes: decodeBase64Url(msgRevs.json.revisions[0].container_b64url),
      expectedPurpose: 'record',
      expectedContentDigest: msgRevs.json.revisions[0].content_digest,
      epochKey: bobKeys.get('1')!,
      expectedContext: {
        workspace_uuid: wsId, app_namespace: 'flightdeck', family: 'message',
        record_uuid: msgV1.recordUuid, revision_write_uuid: msgV1.revisionWriteUuid, purpose: 'record',
        channel_uuid: channelId, thread_uuid: msgV1.threadUuid, scope_uuid: scopeId,
        parent_family: '', parent_record_uuid: '', thread_mode: 'root',
      },
    });
    expect(JSON.parse(new TextDecoder().decode(decMsg1.plaintext)).body).toBe('CANARY_MSG_SECRET_9911');
    const decMsg2 = await decryptE1Content({
      containerBytes: decodeBase64Url(msgRevs.json.revisions[1].container_b64url),
      expectedPurpose: 'record',
      expectedContentDigest: msgRevs.json.revisions[1].content_digest,
      epochKey: bobKeys.get('2')!,
      expectedContext: {
        workspace_uuid: wsId, app_namespace: 'flightdeck', family: 'message',
        record_uuid: msgV1.recordUuid, revision_write_uuid: msgV2A.revisionWriteUuid, purpose: 'record',
        channel_uuid: channelId, thread_uuid: msgV1.threadUuid, scope_uuid: scopeId,
        parent_family: '', parent_record_uuid: '', thread_mode: 'root',
      },
    });
    expect(JSON.parse(new TextDecoder().decode(decMsg2.plaintext)).body).toBe('Updated under Epoch 2');

    // Historical doc body read (?revision_write_uuid=v1)
    const docBodyV1 = await apiReq(
      `/api/v4/flightdeck-pg/workspaces/${wsId}/docs/${docV1.recordUuid}/body?revision_write_uuid=${docV1.revisionWriteUuid}`,
      'GET',
      bob.secret,
    );
    expect(docBodyV1.status).toBe(200);
    const docBytesV1 = new Uint8Array(Buffer.from(docBodyV1.json.body.base64_data, 'base64'));
    const decDoc1 = await decryptE1Content({
      containerBytes: docBytesV1,
      expectedPurpose: 'doc-body',
      expectedContentDigest: docV1.contentDigest,
      epochKey: bobKeys.get('1')!,
      expectedContext: {
        workspace_uuid: wsId, app_namespace: 'flightdeck', family: 'document',
        record_uuid: docV1.recordUuid, revision_write_uuid: docV1.revisionWriteUuid, purpose: 'doc-body',
        channel_uuid: channelId, thread_uuid: '', scope_uuid: scopeId,
        parent_family: '', parent_record_uuid: '', thread_mode: 'none',
      },
    });
    expect(JSON.parse(new TextDecoder().decode(decDoc1.plaintext)).title).toBe('CANARY_DOC_SECRET_9922');

    // Historical task revisions
    const taskRevs = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/revisions/task/${taskV1.recordUuid}`, 'GET', bob.secret);
    expect(taskRevs.status).toBe(200);
    expect(taskRevs.json.revisions).toHaveLength(2);

    // ========================================================================
    // 4. Canary Absence Check across ALL DB tables, outbox, notifications, logs
    // ========================================================================
    // Trigger notification projectors to prove zero canary leak and zero legacy agent notifications
    await processIntakeBatch({ sql, limit: 50 });
    await processAgentIntakeBatch({ sql, limit: 50 });

    const canaries = [
      'CANARY_MSG_SECRET_9911',
      'CANARY_DOC_SECRET_9922',
      'CANARY_TASK_SECRET_9933',
      'CANARY_THREAD_SECRET_9944',
    ];
    const tableSnapshots = await Promise.all([
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_messages t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_threads t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_docs t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_doc_versions t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_tasks t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_outbox_events t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_audit_events t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_storage_links t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM v4_storage_objects t WHERE pg_workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_notification_deliveries t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_notification_events t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_notification_items t WHERE workspace_id = ${wsId}`,
      sql`SELECT row_to_json(t)::text AS s FROM flightdeck_pg_agent_notifications t WHERE workspace_id = ${wsId}`,
    ]);
    const allDbText = tableSnapshots.flat().map((r) => r.s).join('\n');
    const allLogText = capturedLogs.join('\n');
    for (const canary of canaries) {
      expect(allDbText).not.toContain(canary);
      expect(allLogText).not.toContain(canary);
    }
    // Verify notification items/deliveries have no '[encrypted]' leaked into body/context_title
    const notifItems = await sql<{ presentation: any }[]>`
      SELECT presentation FROM flightdeck_pg_notification_items WHERE workspace_id = ${wsId}
    `;
    for (const item of notifItems) {
      expect(JSON.stringify(item.presentation)).not.toContain('[encrypted]');
    }
    // Zero legacy agent notifications projected for encrypted workspace
    const legacyAgentNotifs = await sql`SELECT 1 FROM flightdeck_pg_agent_notifications WHERE workspace_id = ${wsId}`;
    expect(legacyAgentNotifs).toHaveLength(0);

    // Bob writes a message before removal, then after removal CANNOT even replay it (live ACL runs before receipt lookup!)
    const bobMsg = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 2, keyId: keyId2, epochKey: key2,
      policyGeneration: 3, author: bob, plaintext: 'Bob message before removal',
    });
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', bob.secret, {
      e1: { m_event: bobMsg.mEvent, container_b64url: bobMsg.containerB64Url },
      expected_policy_generation: 3,
    })).status).toBe(201);

    // Immediately revoking Bob's membership blocks Bob's API reads AND replay attempts (403)
    const removeBob = await sql`
      DELETE FROM flightdeck_pg_workspace_memberships
      WHERE workspace_id = ${wsId} AND actor_id = (SELECT id FROM flightdeck_pg_actors WHERE npub = ${bob.npub})
    `;
    expect(removeBob.count).toBe(1);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/revisions/message/${msgV1.recordUuid}`, 'GET', bob.secret)).status).toBe(403);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants`, 'GET', bob.secret)).status).toBe(403);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', bob.secret, {
      e1: { m_event: bobMsg.mEvent, container_b64url: bobMsg.containerB64Url },
      expected_policy_generation: 3,
    })).status).toBe(403);

    // Q5: Exact-event replay of previously committed grant by Alice still returns 200 replayed:true AFTER membership_revision bumped!
    const bobGrantReplayAfterRemove = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/grants`, 'POST', alice.secret, {
      grant_event: grantForBob.event,
      expected_membership_revision: currentMemRev,
    });
    expect(bobGrantReplayAfterRemove.status).toBe(200);
    expect(bobGrantReplayAfterRemove.json.replayed).toBe(true);
  });

  // ==========================================================================
  // 5. Split M/I Receipts, Lost-Ack Replay, Same-Author Resend, Blocked Schedules, Tamper & Unsupported Routes
  // ==========================================================================
  test('split M/I receipts, stale I resend, lost-ack idempotency, blocked schedules/cross-author, tamper/cross-workspace, unsupported routes, zero legacy dispatch', async () => {
    const alice = makeUser();
    const bot = makeUser();
    const wsId = randomUUID();
    const ws2Id = randomUUID();
    const gen = await buildGenesisPair(wsId, alice);
    const gen2 = await buildGenesisPair(ws2Id, alice);

    const created = await apiReq('/api/v4/flightdeck-pg/workspaces/encrypted', 'POST', alice.secret, {
      workspace_id: wsId, name: 'Workspace 1', initial_scope_name: 'Scope 1', initial_channel_name: 'Channel 1',
      epoch_event: gen.epochEvent, policy_event: gen.policyEvent,
    });
    expect(created.status).toBe(201);
    const scopeId = created.json.initial_scope_id as string;
    const channelId = created.json.initial_channel_id as string;

    const created2 = await apiReq('/api/v4/flightdeck-pg/workspaces/encrypted', 'POST', alice.secret, {
      workspace_id: ws2Id, name: 'Workspace 2', initial_scope_name: 'Scope 2', initial_channel_name: 'Channel 2',
      epoch_event: gen2.epochEvent, policy_event: gen2.policyEvent,
    });
    expect(created2.status).toBe(201);

    // Add bot to ws1 + Agents group
    const addBot5 = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/members`, 'POST', alice.secret, {
      npub: bot.npub, kind: 'agent', role: 'member',
    });
    expect(addBot5.status).toBe(201);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/groups/${created.json.groups.Agents}/members`, 'POST', alice.secret, {
      actor_id: addBot5.json.actor.actor_id,
    })).status).toBe(201);

    // 5a. Tampered ciphertext bit -> 422 invalid_e1_envelope
    const goodWrite = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: alice, plaintext: 'Untampered',
    });
    const tamperedBytes = new Uint8Array(goodWrite.containerBytes);
    tamperedBytes[tamperedBytes.length - 5] ^= 0x01;
    const tamperRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: goodWrite.mEvent, container_b64url: encodeBase64Url(tamperedBytes) },
      expected_policy_generation: 1,
    });
    expect(tamperRes.status).toBe(422);
    expect(tamperRes.json.code).toBe(E1_ERROR_CODES.INVALID_E1_ENVELOPE);

    // 5b. Cross-workspace replay -> 422 invalid_e1_envelope
    const crossWsRes = await apiReq(
      `/api/v4/flightdeck-pg/workspaces/${ws2Id}/channels/${created2.json.initial_channel_id}/messages`,
      'POST',
      alice.secret,
      {
        e1: { m_event: goodWrite.mEvent, container_b64url: goodWrite.containerB64Url },
        expected_policy_generation: 1,
      },
    );
    expect(crossWsRes.status).toBe(422);
    expect(crossWsRes.json.code).toBe(E1_ERROR_CODES.INVALID_E1_ENVELOPE);

    // 5c. Plaintext write & extra field rejected 422 plaintext_write_rejected
    const ptRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      body: 'plaintext leak attempt',
    });
    expect(ptRes.status).toBe(422);
    expect(ptRes.json.code).toBe(E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED);

    // 5d. Explicit unsupported / plaintext-ingress routes fail closed 409 unsupported_crypto_capability
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/search?q=test`, 'GET', alice.secret)).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}`, 'PATCH', alice.secret, { name: 'Clear Name' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/scopes/${scopeId}`, 'PATCH', alice.secret, { name: 'Clear Scope' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}`, 'PATCH', alice.secret, { name: 'Clear Channel' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/threads`, 'POST', alice.secret, { title: 'x' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/messages/${randomUUID()}`, 'DELETE', alice.secret)).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/docs/${randomUUID()}`, 'DELETE', alice.secret)).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/tasks/${randomUUID()}`, 'DELETE', alice.secret)).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/docs/${randomUUID()}/comments`, 'POST', alice.secret, { body: 'x' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/tasks/${randomUUID()}/comments`, 'POST', alice.secret, { body: 'x' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/tasks/${randomUUID()}/state`, 'POST', alice.secret, { state: 'done' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/files`, 'POST', alice.secret, {})).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/invocations`, 'POST', alice.secret, {})).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/org-data/types`, 'POST', alice.secret, { key: 'secret', name: 'Secret' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/scopes/${scopeId}/context/components`, 'POST', alice.secret, { title: 'Secret Node' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/feed-subscriptions`, 'POST', alice.secret, { url: 'https://example.invalid/feed' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/personal-wapps`, 'POST', alice.secret, { title: 'Secret App' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/approvals/${randomUUID()}/decision`, 'POST', alice.secret, { decision: 'approve' })).status).toBe(409);
    expect((await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/apps/${alice.npub}/storage/prepare`, 'POST', alice.secret, { file_name: 'x.txt', content_type: 'text/plain' })).status).toBe(409);

    // 5e. Scheduled trigger (trigger_revision != "") & cross-author I BLOCKED 409 unsupported_crypto_capability
    const recipients: E1InstructionRecipient[] = [['agent', bot.pubkeyHex, 'explicit_mention', '']];
    const scheduledI = await buildInstruction({
      write: goodWrite, signer: alice, recipients, triggerRevision: randomUUID(),
    });
    const schedRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: goodWrite.mEvent, container_b64url: goodWrite.containerB64Url, i_event: scheduledI.iEvent },
      expected_policy_generation: 1,
    });
    expect(schedRes.status).toBe(409);
    expect(schedRes.json.code).toBe(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY);

    const crossAuthorI = await buildInstruction({
      write: goodWrite, signer: bot, recipients,
    });
    const crossAuthorRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: goodWrite.mEvent, container_b64url: goodWrite.containerB64Url, i_event: crossAuthorI.iEvent },
      expected_policy_generation: 1,
    });
    expect(crossAuthorRes.status).toBe(409);
    expect(crossAuthorRes.json.code).toBe(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY);

    // 5f. Split M/I receipts: valid M + STALE I -> M accepted (201), I terminal instruction_stale, ZERO bot delivery
    const now = Math.floor(Date.now() / 1000);
    const staleI = await buildInstruction({
      write: goodWrite, signer: alice, recipients, createdSeconds: now - 600, expiresSeconds: now + 3000,
    });
    const splitRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: goodWrite.mEvent, container_b64url: goodWrite.containerB64Url, i_event: staleI.iEvent },
      expected_policy_generation: 1,
    });
    expect(splitRes.status).toBe(201);
    expect(splitRes.json.e1_receipts.content.status).toBe('accepted');
    expect(splitRes.json.e1_receipts.instruction.status).toBe('instruction_stale');
    expect(splitRes.json.e1_receipts.instruction.code).toBe(E1_ERROR_CODES.INSTRUCTION_STALE);

    // Bot sees ZERO admitted instructions while I is stale
    const botInboxBefore = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/instructions`, 'GET', bot.secret);
    expect(botInboxBefore.status).toBe(200);
    expect(botInboxBefore.json.instructions).toHaveLength(0);

    // Lost-ack lookup via GET /encryption/receipts/:operationUuid
    const receiptLookup = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/receipts/${goodWrite.operationUuid}`, 'GET', alice.secret);
    expect(receiptLookup.status).toBe(200);
    expect(receiptLookup.json.content_receipt.status).toBe('accepted');
    expect(receiptLookup.json.instruction_receipt.status).toBe('instruction_stale');

    // Exact retry after lost ack returns 200 replayed:true without duplicating record or instruction
    const exactRetry = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: goodWrite.mEvent, container_b64url: goodWrite.containerB64Url, i_event: staleI.iEvent },
      expected_policy_generation: 1,
    });
    expect(exactRetry.status).toBe(200);
    expect(exactRetry.json.replayed).toBe(true);
    expect(exactRetry.json.e1_receipts.content.replayed).toBe(true);
    expect(exactRetry.json.e1_receipts.instruction.status).toBe('instruction_stale');

    // Reusing same operation_uuid with different content -> 409 idempotency_conflict
    const diffWrite = await buildEncryptedWrite({
      workspaceId: wsId, family: 'message', purpose: 'record', channelId, scopeId,
      threadMode: 'none', operation: 'create', epoch: 1, keyId: gen.keyId1, epochKey: gen.key1,
      policyGeneration: 1, author: alice, plaintext: 'Different content', operationUuid: goodWrite.operationUuid,
    });
    const idemConflict = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/channels/${channelId}/messages`, 'POST', alice.secret, {
      e1: { m_event: diffWrite.mEvent, container_b64url: diffWrite.containerB64Url },
      expected_policy_generation: 1,
    });
    expect(idemConflict.status).toBe(409);
    expect(idemConflict.json.code).toBe(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT);

    // 5g. Fresh same-author I resend AFTER terminal instruction_stale -> 201 admitted!
    const freshResendI = await buildInstruction({
      write: goodWrite, signer: alice, recipients, parentInstructionUuid: staleI.instructionUuid,
    });
    const resendRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/instructions`, 'POST', alice.secret, {
      i_event: freshResendI.iEvent,
      expected_policy_generation: 1,
    });
    expect(resendRes.status).toBe(201);
    expect(resendRes.json.instruction.status).toBe('admitted');
    expect(resendRes.json.instruction.parent_instruction_uuid).toBe(staleI.instructionUuid);

    // Lost-ack retry of exact resend returns 200 replayed:true (no duplicate!)
    const resendReplay = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/instructions`, 'POST', alice.secret, {
      i_event: freshResendI.iEvent,
      expected_policy_generation: 1,
    });
    expect(resendReplay.status).toBe(200);
    expect(resendReplay.json.replayed).toBe(true);

    // Attempting a SECOND resend after admitted execution -> 409 idempotency_conflict (never duplicates execution!)
    const duplicateResendI = await buildInstruction({
      write: goodWrite, signer: alice, recipients, parentInstructionUuid: freshResendI.instructionUuid,
    });
    const dupResendRes = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/instructions`, 'POST', alice.secret, {
      i_event: duplicateResendI.iEvent,
      expected_policy_generation: 1,
    });
    expect(dupResendRes.status).toBe(409);
    expect(dupResendRes.json.code).toBe(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT);

    // Bot now sees EXACTLY 1 admitted min-ref envelope in GET /encryption/instructions (and 0 legacy agent notifications!)
    const botInboxAfter = await apiReq(`/api/v4/flightdeck-pg/workspaces/${wsId}/encryption/instructions`, 'GET', bot.secret);
    expect(botInboxAfter.status).toBe(200);
    expect(botInboxAfter.json.instructions).toHaveLength(1);
    expect(botInboxAfter.json.instructions[0].instruction_uuid).toBe(freshResendI.instructionUuid);
    expect(botInboxAfter.json.instructions[0].m_event_id).toBe(goodWrite.mEvent.id);
    expect(botInboxAfter.json.instructions[0].container_ref.kind).toBe('inline');

    await processAgentIntakeBatch({ sql, limit: 50 });
    const legacyRows = await sql`SELECT 1 FROM flightdeck_pg_agent_notifications WHERE workspace_id = ${wsId}`;
    expect(legacyRows).toHaveLength(0);
    const totalMsgs = await sql<{ c: number }[]>`SELECT COUNT(*)::int AS c FROM flightdeck_pg_messages WHERE workspace_id = ${wsId}`;
    expect(totalMsgs[0]!.c).toBe(1);
  });
});
