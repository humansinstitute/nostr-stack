import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import postgres from 'postgres';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, type Event } from 'nostr-tools';
import { closeDb, setDb } from '../src/db';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { createApp } from '../src/server';
import {
  clearWsKeyCacheForTests,
  ensureUserProfile,
  registerWorkspaceKey,
  revokeWorkspaceKey,
  rotateWorkspaceKey,
} from '../src/services/user-workspace-keys';
import {
  FlightDeckPgSetupConflictError,
  generatedFlightDeckPgWorkspaceServiceNpub,
  setupFlightDeckPgDevWorkspace,
} from '../src/services/flightdeck-pg-setup';
import { completeStorageObject } from '../src/services/storage';
import { processIntakeBatch } from '../src/services/notification-projector';
import { E1_PUSH_TITLE, evaluateFlightDeckPgNotificationOutboxEvent } from '../src/services/flightdeck-pg-notifications';
import {
  buildEpochManifestJ,
  buildInstructionManifestJ,
  buildInviteAnchorJ,
  buildPolicyManifestJ,
  buildRecipientProofJ,
  buildWriteManifestJ,
  computeCapabilitySetDigest,
  computeInviteBindingMac,
  computeKeyCommitment,
  computePolicyActiveKeyProof,
  encodeBase64Url,
  encodeJ,
  encryptE1Content,
  E1_ERROR_CODES,
  E1_KIND_GOVERNANCE,
  E1_KIND_INSTRUCTION,
  E1_KIND_WRITE_DELETE,
  type E1CapabilityRow,
  type E1InstructionRecipient,
  type E1WriteManifest,
} from '../src/crypto/workspace-e1';

// ENC-03 qualification findings F1-F13: regression coverage on a throwaway database.

const TEST_DB = process.env.TEST_DB_NAME || `enc03_hardening_test_${process.pid}_${Date.now()}`;
const BASE_URL = 'http://127.0.0.1:47999';
const DB_HOST = process.env.DB_HOST || '127.0.0.1';
const DB_PORT = parseInt(process.env.DB_PORT || '', 10);
const DB_USER = process.env.DB_USER || 'postgres';
const DB_PASSWORD = process.env.DB_PASSWORD;
if (!Number.isFinite(DB_PORT)) throw new Error('DB_PORT must name a disposable test Postgres');

let sql: ReturnType<typeof postgres>;
let app: ReturnType<typeof createApp>;

type TestUser = { secret: Uint8Array; pubkeyHex: string; npub: string };
const makeUser = (): TestUser => {
  const secret = generateSecretKey();
  const pubkeyHex = getPublicKey(secret);
  return { secret, pubkeyHex, npub: nip19.npubEncode(pubkeyHex) };
};
const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const P = '/api/v4/flightdeck-pg';

function authHeader(path: string, method: string, secret: Uint8Array, rawBody?: string) {
  const tags: string[][] = [['u', `${BASE_URL}${path}`], ['method', method.toUpperCase()]];
  if (['POST', 'PUT', 'PATCH'].includes(method.toUpperCase())) tags.push(['payload', sha256Hex(rawBody ?? '')]);
  const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: '' }, secret);
  return `Nostr ${Buffer.from(JSON.stringify(event), 'utf8').toString('base64')}`;
}

async function api(path: string, method: string, user: TestUser, body?: unknown) {
  const rawBody = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = { Authorization: authHeader(path, method, user.secret, rawBody) };
  if (rawBody !== undefined) headers['Content-Type'] = 'application/json';
  const res = await app.request(`${BASE_URL}${path}`, { method, headers, body: rawBody });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

const CAPS: E1CapabilityRow[] = [
  ['ambulando-web', 'document', '1', '2', '16777216', 'enabled'],
  ['ambulando-web', 'message', '1', '2', '262144', 'enabled'],
  ['ambulando-web', 'task', '1', '2', '262144', 'enabled'],
  ['autopilot-local', 'document', '1', '2', '16777216', 'enabled'],
  ['autopilot-local', 'message', '1', '2', '262144', 'enabled'],
  ['autopilot-local', 'task', '1', '2', '262144', 'enabled'],
];

const signE1 = (kind: number, protocol: string, j: unknown, user: TestUser, createdAt?: number): Event => finalizeEvent({
  kind, created_at: createdAt ?? Math.floor(Date.now() / 1000), tags: [['protocol', protocol]], content: encodeJ(j as any),
}, user.secret);

async function genesis(workspaceId: string, creator: TestUser) {
  const key = new Uint8Array(randomBytes(32));
  const keyId = randomUUID();
  const commit = await computeKeyCommitment(key, workspaceId, '1', keyId);
  const epochEvent = signE1(E1_KIND_GOVERNANCE, 'nstack-epoch-v1', buildEpochManifestJ({
    workspace_uuid: workspaceId, epoch: '1', key_id: keyId, key_commitment: commit, previous_epoch_digest: '',
    issuer_pubkey: creator.pubkeyHex, operation_uuid: randomUUID(), prev_key_proof: '',
  }), creator);
  const capDigest = await computeCapabilitySetDigest(CAPS);
  const policy = {
    workspace_uuid: workspaceId, generation: '1', previous_policy_digest: '', mode: 'encrypted_active', active_epoch: '1',
    key_id: keyId, epoch_manifest_digest: epochEvent.id, capability_set_digest: capDigest, minimum_content_generation: '1',
    history_grant_mode: 'all_retained', compromise_fence: 'none', issuer_pubkey: creator.pubkeyHex, operation_uuid: randomUUID(),
  } as const;
  const activeKeyProof = await computePolicyActiveKeyProof({ boundEpochKey: key, policy: policy as any });
  const policyEvent = signE1(E1_KIND_GOVERNANCE, 'nstack-policy-v1', buildPolicyManifestJ({ ...(policy as any), active_key_proof: activeKeyProof }), creator);
  return { key, keyId, capDigest, epochEvent, policyEvent };
}

type Genesis = Awaited<ReturnType<typeof genesis>>;

async function createEncrypted(creator: TestUser) {
  const workspaceId = randomUUID();
  const gen = await genesis(workspaceId, creator);
  const res = await api(`${P}/workspaces/encrypted`, 'POST', creator, {
    workspace_id: workspaceId, name: 'Workspace 1', initial_scope_name: 'Scope 1', initial_channel_name: 'general',
    epoch_event: gen.epochEvent, policy_event: gen.policyEvent,
  });
  expect(res.status).toBe(201);
  return {
    workspaceId, gen, res,
    scopeId: res.json.initial_scope_id as string,
    channelId: res.json.initial_channel_id as string,
    groups: res.json.groups as Record<string, string>,
    serviceNpub: res.json.identity.workspace_service_npub as string,
  };
}

async function addMember(ws: Awaited<ReturnType<typeof createEncrypted>>, owner: TestUser, member: TestUser, kind: 'human' | 'agent') {
  const added = await api(`${P}/workspaces/${ws.workspaceId}/members`, 'POST', owner, {
    npub: member.npub, kind, role: 'member',
  });
  expect(added.status).toBe(201);
  const group = kind === 'agent' ? ws.groups.Agents : ws.groups.People;
  expect((await api(`${P}/workspaces/${ws.workspaceId}/groups/${group}/members`, 'POST', owner, {
    actor_id: added.json.actor.actor_id,
  })).status).toBe(201);
  return added.json.actor.actor_id as string;
}

async function sealWrite(input: {
  ws: Awaited<ReturnType<typeof createEncrypted>>;
  family: 'message' | 'document' | 'task';
  author: TestUser;
  text: string;
  operationUuid?: string;
}) {
  const recordUuid = randomUUID();
  const revisionWriteUuid = randomUUID();
  const sealed = await encryptE1Content({
    epochKey: input.ws.gen.key,
    plaintext: new TextEncoder().encode(input.text),
    header: {
      workspace_uuid: input.ws.workspaceId, app_namespace: 'flightdeck', family: input.family, record_uuid: recordUuid,
      revision_write_uuid: revisionWriteUuid, purpose: input.family === 'document' ? 'doc-body' : 'record', epoch: '1',
      key_id: input.ws.gen.keyId, policy_generation: '1', channel_uuid: input.ws.channelId, thread_uuid: '',
      scope_uuid: input.ws.scopeId, parent_family: '', parent_record_uuid: '', thread_mode: 'none',
    },
  });
  const manifest: E1WriteManifest = {
    header: sealed.header, content_digest: sealed.contentDigest, author_pubkey: input.author.pubkeyHex,
    previous_revision_id: '', base_row_version: '', operation: 'create', operation_uuid: input.operationUuid ?? randomUUID(),
    attachment_refs: [], notify_pubkeys: [],
  };
  const mEvent = signE1(E1_KIND_WRITE_DELETE, 'nstack-write-v1', buildWriteManifestJ(manifest), input.author);
  return { recordUuid, header: sealed.header, bytes: sealed.containerBytes, b64: encodeBase64Url(sealed.containerBytes),
    contentDigest: sealed.contentDigest, manifest, mEvent };
}

function instructionFor(write: Awaited<ReturnType<typeof sealWrite>>, signer: TestUser, recipients: E1InstructionRecipient[]) {
  const h = write.header;
  const now = Math.floor(Date.now() / 1000);
  return signE1(E1_KIND_INSTRUCTION, 'nstack-instruction-v2', buildInstructionManifestJ({
    workspace_uuid: h.workspace_uuid, app_namespace: h.app_namespace, family: h.family, record_uuid: h.record_uuid,
    revision_write_uuid: h.revision_write_uuid, channel_uuid: h.channel_uuid, thread_uuid: h.thread_uuid, scope_uuid: h.scope_uuid,
    parent_family: h.parent_family, parent_record_uuid: h.parent_record_uuid, thread_mode: h.thread_mode,
    author_pubkey: signer.pubkeyHex, recipients, instruction_uuid: randomUUID(), operation_uuid: randomUUID(),
    policy_generation: h.policy_generation, epoch: h.epoch, key_id: h.key_id, content_digest: write.contentDigest,
    m_event_id: write.mEvent.id, created_seconds: String(now), expires_seconds: String(now + 3600),
    parent_instruction_uuid: '', trigger_revision: '',
  }), signer, now);
}

async function postMessage(ws: Awaited<ReturnType<typeof createEncrypted>>, transport: TestUser, write: Awaited<ReturnType<typeof sealWrite>>, iEvent?: Event) {
  return api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'POST', transport, {
    e1: { m_event: write.mEvent, container_b64url: write.b64, ...(iEvent ? { i_event: iEvent } : {}) },
    expected_policy_generation: 1,
  });
}

async function uploadE1Doc(ws: Awaited<ReturnType<typeof createEncrypted>>, user: TestUser, bytes: Uint8Array) {
  const prep = await api(`${P}/workspaces/${ws.workspaceId}/storage/prepare`, 'POST', user, {
    file_name: 'nstack-e1.bin', content_type: 'application/octet-stream', size_bytes: bytes.byteLength,
  });
  expect(prep.status).toBe(201);
  const objectId = prep.json.object_id as string;
  expect((await api(`/api/v4/storage/${objectId}`, 'PUT', user, { base64_data: Buffer.from(bytes).toString('base64') })).status).toBe(200);
  expect((await api(`/api/v4/storage/${objectId}/complete`, 'POST', user, { sha256_hex: sha256Hex(bytes), size_bytes: bytes.byteLength })).status).toBe(200);
  return { objectId, prep };
}

async function readStreamFor(path: string, user: TestUser, during: () => Promise<void>, settleMs: number) {
  const controller = new AbortController();
  const res = await app.request(`${BASE_URL}${path}`, { headers: { Authorization: authHeader(path, 'GET', user.secret) }, signal: controller.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let ended = false;
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done) { ended = true; return; }
      text += decoder.decode(value);
    }
  })();
  await Bun.sleep(1200);
  await during();
  await Bun.sleep(settleMs);
  controller.abort();
  await reader.cancel().catch(() => undefined);
  await Promise.race([pump, Bun.sleep(200)]);
  return { text, ended };
}

beforeAll(async () => {
  const admin = postgres({ host: DB_HOST, port: DB_PORT, database: 'postgres', username: DB_USER, ...(DB_PASSWORD ? { password: DB_PASSWORD } : {}) });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.unsafe(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }
  sql = postgres({ host: DB_HOST, port: DB_PORT, database: TEST_DB, username: DB_USER, ...(DB_PASSWORD ? { password: DB_PASSWORD } : {}), onnotice: () => undefined });
  await sql.unsafe(readFileSync(join(import.meta.dir, '../src/schema/001_init.sql'), 'utf8'));
  await ensureRuntimeSchema(sql);
  setDb(sql);
  clearWsKeyCacheForTests();
  app = createApp();
});

afterAll(async () => {
  clearWsKeyCacheForTests();
  await closeDb();
  const admin = postgres({ host: DB_HOST, port: DB_PORT, database: 'postgres', username: DB_USER, ...(DB_PASSWORD ? { password: DB_PASSWORD } : {}) });
  try {
    await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${TEST_DB}' AND pid <> pg_backend_pid()`);
    await admin.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  } finally {
    await admin.end();
  }
});

describe('ENC-03 E1 hardening (qualification findings)', () => {
  test('F1/F2: app-level fail-closed allowlist covers every id spelling and every workspace router', async () => {
    const alice = makeUser();
    const stranger = makeUser();
    const ws = await createEncrypted(alice);
    const id = ws.workspaceId;
    const spellings = [id.toUpperCase(), `{${id}}`, id.replace(/-/g, '')];
    for (const spelled of spellings) {
      const rename = await api(`${P}/workspaces/${spelled}`, 'PATCH', alice, { name: 'Project Falcon' });
      expect(rename.status).toBe(409);
      expect(rename.json.code).toBe(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY);
      const thread = await api(`${P}/workspaces/${spelled}/channels/${ws.channelId}/threads`, 'POST', alice, { title: 'Falcon thread' });
      expect(thread.status).toBe(409);
    }
    const [row] = await sql`SELECT name FROM flightdeck_pg_workspaces WHERE id = ${id}`;
    expect(row.name).toBe('Workspace 1');
    expect((await sql`SELECT count(*)::int AS n FROM flightdeck_pg_threads WHERE workspace_id = ${id}`)[0].n).toBe(0);

    const blocked: [string, string, unknown][] = [
      [`${P}/workspaces/${id}/agent-activities/${randomUUID()}`, 'PUT', { label: 'Falcon', summary: 'secret', body: 'secret' }],
      [`${P}/workspaces/${id}/apps/${alice.npub}/rows-v1/notes/put`, 'POST', { title: 'Falcon' }],
      [`${P}/workspaces/${id}/apps/${alice.npub}/napplets/records/x`, 'PUT', { title: 'Falcon' }],
      [`${P}/workspaces/${id}/apps/${alice.npub}/registration`, 'POST', {}],
      [`${P}/workspaces/${id}/drive/shares/${randomUUID()}`, 'PUT', { name: 'Falcon' }],
      [`${P}/workspaces/${id}/groups`, 'POST', { name: 'Falcon Team' }],
      [`${P}/workspaces/${id}/general/ensure`, 'POST', {}],
      [`${P}/workspaces/${id}/me/scope-order`, 'PUT', { order: ['Falcon'] }],
      [`/api/v5/workspaces/${id}/apps/${alice.npub}/sync`, 'POST', { rows: [] }],
      [`/api/v4/wapp-activity/workspaces/${id}/items`, 'POST', { title: 'Falcon' }],
    ];
    for (const [path, method, body] of blocked) {
      const res = await api(path, method, alice, body);
      expect([path, res.status]).toEqual([path, 409]);
    }
    expect((await api(`${P}/workspaces/${id}/search?q=x`, 'GET', alice)).status).toBe(409);
    // Owner-keyed native app DB names the workspace in its path tail: refused in the service.
    const appNpub = ws.res.json.identity.app_npub as string;
    const native = await api(`/api/v4/workspaces/${alice.npub}/apps/${appNpub}/db/native-v1/${id}/status`, 'POST', alice, {
      channel_id: ws.channelId, content_type: 'notes',
    });
    expect(native.status).toBe(409);
    expect(native.json.code).toBe('unsupported_crypto_capability');

    // Mode is not revealed to non-members; allowlisted structure still works.
    expect((await api(`${P}/workspaces/${id}`, 'PATCH', stranger, { name: 'x' })).status).toBe(403);
    expect((await api(`${P}/workspaces/${id}/scopes`, 'POST', alice, { name: 'Scope 2', kind: 'project' })).status).toBe(201);
    expect((await api(`${P}/workspaces/${id}/descriptor`, 'GET', alice)).status).toBe(200);
  });

  test('F1: standard workspaces keep their plaintext routes under every id spelling', async () => {
    const owner = makeUser();
    const setup = await setupFlightDeckPgDevWorkspace({
      towerServiceNpub: makeUser().npub, creatorNpub: owner.npub, workspaceName: 'Standard Hardening WS',
      smokeScopeName: 'General', smokeChannelName: 'general',
    }, sql);
    const rename = await api(`${P}/workspaces/${setup.workspace_id.toUpperCase()}`, 'PATCH', owner, { name: 'Renamed Standard' });
    expect(rename.status).toBe(200);
    const thread = await api(`${P}/workspaces/${setup.workspace_id}/channels/${setup.smoke.channel_id}/threads`, 'POST', owner, { title: 'Standard thread' });
    expect(thread.status).toBe(201);
  });

  test('F3: genesis derives its identity; standard setup cannot adopt an encrypted identity', async () => {
    const alice = makeUser();
    const workspaceId = randomUUID();
    const gen = await genesis(workspaceId, alice);
    const body = { workspace_id: workspaceId, name: 'Workspace 1', epoch_event: gen.epochEvent, policy_event: gen.policyEvent };
    const clientIdentity = await api(`${P}/workspaces/encrypted`, 'POST', alice, { ...body, workspace_service_npub: makeUser().npub });
    expect(clientIdentity.status).toBe(400);
    expect((await api(`${P}/workspaces/encrypted`, 'POST', alice, { ...body, app_npub: makeUser().npub })).status).toBe(400);
    expect((await api(`${P}/workspaces/encrypted`, 'POST', alice, { ...body, workspace_label: 'Falcon' })).status).toBe(422);

    const created = await api(`${P}/workspaces/encrypted`, 'POST', alice, body);
    expect(created.status).toBe(201);
    const derived = generatedFlightDeckPgWorkspaceServiceNpub(`e1:${workspaceId}`);
    expect(created.json.identity.workspace_service_npub).toBe(derived);

    await expect(setupFlightDeckPgDevWorkspace({
      towerServiceNpub: created.json.identity.tower_service_npub,
      workspaceServiceNpub: derived,
      creatorNpub: alice.npub,
      workspaceName: 'Project Falcon',
      workspaceDescription: 'clear description',
    }, sql)).rejects.toBeInstanceOf(FlightDeckPgSetupConflictError);
    const [row] = await sql`SELECT name, description FROM flightdeck_pg_workspaces WHERE id = ${workspaceId}`;
    expect(row).toEqual({ name: 'Workspace 1', description: null });

    // Exact replay only: same events with a different neutral name is a conflict.
    expect((await api(`${P}/workspaces/encrypted`, 'POST', alice, body)).status).toBe(200);
    const renamed = await api(`${P}/workspaces/encrypted`, 'POST', alice, { ...body, name: 'Workspace 2' });
    expect(renamed.status).toBe(409);
    expect(renamed.json.code).toBe(E1_ERROR_CODES.RECORD_ID_CONFLICT);
  });

  test('F3/F11: genesis replay survives a later policy generation', async () => {
    const alice = makeUser();
    const ws = await createEncrypted(alice);
    const op = randomUUID();
    const policy = {
      workspace_uuid: ws.workspaceId, generation: '2', previous_policy_digest: ws.gen.policyEvent.id, mode: 'encrypted_paused',
      active_epoch: '1', key_id: ws.gen.keyId, epoch_manifest_digest: ws.gen.epochEvent.id, capability_set_digest: ws.gen.capDigest,
      minimum_content_generation: '2', history_grant_mode: 'all_retained', compromise_fence: 'fenced', issuer_pubkey: alice.pubkeyHex,
      operation_uuid: op,
    } as const;
    const proof = await computePolicyActiveKeyProof({ boundEpochKey: ws.gen.key, policy: policy as any });
    const p2 = signE1(E1_KIND_GOVERNANCE, 'nstack-policy-v1', buildPolicyManifestJ({ ...(policy as any), active_key_proof: proof }), alice);
    const fence = await api(`${P}/workspaces/${ws.workspaceId}/encryption/policy`, 'POST', alice, { policy_event: p2, expected_policy_generation: 1 });
    expect(fence.status).toBe(201);
    const replay = await api(`${P}/workspaces/encrypted`, 'POST', alice, {
      workspace_id: ws.workspaceId, name: 'Workspace 1', initial_scope_name: 'Scope 1', initial_channel_name: 'general',
      epoch_event: ws.gen.epochEvent, policy_event: ws.gen.policyEvent,
    });
    expect(replay.status).toBe(200);
    expect(replay.json.replayed).toBe(true);
  });

  test('F4: creating an encrypted workspace never changes an actor kind', async () => {
    const alice = makeUser();
    const bot = makeUser();
    const ws = await createEncrypted(alice);
    await addMember(ws, alice, bot, 'agent');
    expect((await sql`SELECT kind FROM flightdeck_pg_actors WHERE npub = ${bot.npub}`)[0].kind).toBe('agent');
    await createEncrypted(bot);
    expect((await sql`SELECT kind FROM flightdeck_pg_actors WHERE npub = ${bot.npub}`)[0].kind).toBe('agent');
  });

  test('F5: E1 objects get no direct presigned upload and completion hashes the validated bytes', async () => {
    const alice = makeUser();
    const ws = await createEncrypted(alice);
    const prep = await api(`${P}/workspaces/${ws.workspaceId}/storage/prepare`, 'POST', alice, {
      file_name: 'nstack-e1.bin', content_type: 'application/octet-stream', size_bytes: 64,
    });
    expect(prep.status).toBe(201);
    expect(prep.json.upload_url).toBe(`${BASE_URL}/api/v4/storage/${prep.json.object_id}`);
    const again = await api(`/api/v4/storage/${prep.json.object_id}/upload-url`, 'POST', alice, {});
    expect(again.status).toBe(200);
    expect(again.json.upload_url).toBe(`${BASE_URL}/api/v4/storage/${prep.json.object_id}`);

    const doc = await sealWrite({ ws, family: 'document', author: alice, text: 'doc body' });
    const prep2 = await api(`${P}/workspaces/${ws.workspaceId}/storage/prepare`, 'POST', alice, {
      file_name: 'nstack-e1.bin', content_type: 'application/octet-stream', size_bytes: doc.bytes.byteLength,
    });
    expect((await api(`/api/v4/storage/${prep2.json.object_id}`, 'PUT', alice, { base64_data: Buffer.from(doc.bytes).toString('base64') })).status).toBe(200);
    await expect(completeStorageObject(prep2.json.object_id, {}, alice.npub, {
      verifiedIdentity: { sha256: sha256Hex('other bytes'), size: doc.bytes.byteLength },
    })).rejects.toThrow('storage bytes changed after validation');
    expect((await api(`/api/v4/storage/${prep2.json.object_id}/complete`, 'POST', alice, { sha256_hex: sha256Hex(doc.bytes) })).status).toBe(200);
  });

  test('F6/F12: ws_key registration works for PG members and refuses foreign or revoked identities', async () => {
    const alice = makeUser();
    const bob = makeUser();
    const outsider = makeUser();
    const ws = await createEncrypted(alice);
    await addMember(ws, alice, bob, 'human');
    const wsKey = makeUser();
    const reg = await api('/api/v4/user/workspace-keys', 'POST', alice, { workspace_service_npub: ws.serviceNpub, ws_key_npub: wsKey.npub });
    expect(reg.status).toBe(201);
    const write = await sealWrite({ ws, family: 'message', author: alice, text: 'via http-registered ws_key' });
    const sent = await postMessage(ws, wsKey, write);
    expect(sent.status).toBe(201);
    expect(sent.json.message.created_by_actor_npub).toBe(alice.npub);

    expect((await api('/api/v4/user/workspace-keys', 'POST', outsider, { workspace_service_npub: ws.serviceNpub, ws_key_npub: makeUser().npub })).status).toBe(403);
    // Bob's own identity cannot become Alice's session key.
    const hijack = await api('/api/v4/user/workspace-keys', 'POST', alice, { workspace_service_npub: ws.serviceNpub, ws_key_npub: bob.npub });
    expect(hijack.status).toBe(409);
    expect((await api(`${P}/workspaces/${ws.workspaceId}/encryption/state`, 'GET', bob)).status).toBe(200);

    // A revoked key can never be rotated back in.
    await revokeWorkspaceKey(alice.npub, wsKey.npub);
    const current = makeUser();
    await registerWorkspaceKey(alice.npub, ws.serviceNpub, current.npub);
    await expect(rotateWorkspaceKey(alice.npub, ws.serviceNpub, wsKey.npub, current.npub)).rejects.toThrow('revoked');
    expect((await api(`${P}/workspaces/${ws.workspaceId}/encryption/state`, 'GET', wsKey)).status).toBe(403);
  });

  test('F13: an open stream stops when its transport ws_key is revoked', async () => {
    const alice = makeUser();
    const ws = await createEncrypted(alice);
    await ensureUserProfile(alice.npub);
    const wsKey = makeUser();
    await registerWorkspaceKey(alice.npub, ws.serviceNpub, wsKey.npub);
    let after: Awaited<ReturnType<typeof sealWrite>> | null = null;
    const streamed = await readStreamFor(`${P}/workspaces/${ws.workspaceId}/events/stream`, wsKey, async () => {
      expect((await api(`/api/v4/user/devices/${wsKey.npub}/revoke`, 'POST', alice, {})).status).toBe(200);
      after = await sealWrite({ ws, family: 'message', author: alice, text: 'after revoke' });
      expect((await postMessage(ws, alice, after)).status).toBe(201);
    }, 2500);
    expect(streamed.text).toContain('workspace_access_revoked');
    expect(streamed.text).not.toContain(after!.recordUuid);
  });

  test('F7/F9: identity rotation bumps membership_revision; role-only updates do not', async () => {
    const alice = makeUser();
    const bot = makeUser();
    const ws = await createEncrypted(alice);
    const botActorId = await addMember(ws, alice, bot, 'agent');
    const revision = async () => Number((await sql`SELECT membership_revision FROM flightdeck_pg_e1_workspace_state WHERE workspace_id = ${ws.workspaceId}`)[0].membership_revision);
    const before = await revision();
    await sql`UPDATE flightdeck_pg_workspace_memberships SET role = 'guest' WHERE workspace_id = ${ws.workspaceId} AND actor_id = ${botActorId}`;
    expect(await revision()).toBe(before);
    const rotated = makeUser();
    await sql`UPDATE flightdeck_pg_actors SET npub = ${rotated.npub} WHERE id = ${botActorId}`;
    expect(await revision()).toBe(before + 1);
    const state = await api(`${P}/workspaces/${ws.workspaceId}/encryption/state`, 'GET', alice);
    expect(state.json.membership_revision).toBe(before + 1);
    expect(state.json.current_member_pubkeys).toContain(rotated.pubkeyHex);
    expect(state.json.current_member_pubkeys).not.toContain(bot.pubkeyHex);
    // Boot again: the trigger is not recreated, the revision is untouched.
    await ensureRuntimeSchema(sql);
    expect(await revision()).toBe(before + 1);
  });

  test('F8: receipts and revisions need live channel read, not knowledge of the operation', async () => {
    const alice = makeUser();
    const bob = makeUser();
    const ws = await createEncrypted(alice);
    const bobActorId = await addMember(ws, alice, bob, 'human');
    const write = await sealWrite({ ws, family: 'message', author: bob, text: 'bob message' });
    expect((await postMessage(ws, bob, write)).status).toBe(201);
    const receiptPath = `${P}/workspaces/${ws.workspaceId}/encryption/receipts/${write.manifest.operation_uuid}`;
    const revisionsPath = `${P}/workspaces/${ws.workspaceId}/encryption/revisions/message/${write.recordUuid}`;
    expect((await api(receiptPath, 'GET', bob)).status).toBe(200);
    expect((await api(revisionsPath, 'GET', bob)).status).toBe(200);
    // Bob keeps workspace access but loses the channel: People membership and the
    // Workspace group's grants on this channel are withdrawn (Admins keep Alice's access).
    await sql`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id = ${ws.workspaceId} AND actor_id = ${bobActorId} AND group_id = ${ws.groups.People}`;
    await sql`
      UPDATE flightdeck_pg_permission_grants SET revoked_at = NOW()
      WHERE workspace_id = ${ws.workspaceId} AND resource_channel_id = ${ws.channelId}
        AND principal_group_id IN (${ws.groups.People}, ${ws.groups.Workspace})
    `;
    expect((await api(`${P}/workspaces/${ws.workspaceId}/encryption/state`, 'GET', bob)).status).toBe(200);
    expect((await api(receiptPath, 'GET', alice)).status).toBe(404);
    expect((await api(receiptPath, 'GET', bob)).status).toBe(404);
    expect((await api(revisionsPath, 'GET', bob)).status).toBe(404);
  });

  test('F10: inbox filters recipients in SQL and pages without loss or duplication', async () => {
    const alice = makeUser();
    const bot = makeUser();
    const other = makeUser();
    const ws = await createEncrypted(alice);
    await addMember(ws, alice, bot, 'agent');
    await addMember(ws, alice, other, 'agent');
    for (let i = 0; i < 12; i += 1) {
      const w = await sealWrite({ ws, family: 'message', author: alice, text: `for other ${i}` });
      expect((await postMessage(ws, alice, w, instructionFor(w, alice, [['agent', other.pubkeyHex, 'explicit_mention', '']]))).status).toBe(201);
    }
    const mine: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const w = await sealWrite({ ws, family: 'message', author: alice, text: `for bot ${i}` });
      expect((await postMessage(ws, alice, w, instructionFor(w, alice, [['agent', bot.pubkeyHex, 'explicit_mention', '']]))).status).toBe(201);
      mine.push(w.mEvent.id);
    }
    const page1 = await api(`${P}/workspaces/${ws.workspaceId}/encryption/instructions?limit=2`, 'GET', bot);
    expect(page1.status).toBe(200);
    expect(page1.json.instructions.map((x: any) => x.m_event_id)).toEqual(mine.slice(0, 2));
    expect(typeof page1.json.next_cursor).toBe('string');
    const page2 = await api(`${P}/workspaces/${ws.workspaceId}/encryption/instructions?limit=2&cursor=${page1.json.next_cursor}`, 'GET', bot);
    expect(page2.json.instructions.map((x: any) => x.m_event_id)).toEqual(mine.slice(2));
    expect(page2.json.next_cursor).toBeNull();
    expect((await api(`${P}/workspaces/${ws.workspaceId}/encryption/instructions?cursor=bogus`, 'GET', bot)).status).toBe(400);
  });

  test('F11: replay must repeat the storage object and the inline instruction', async () => {
    const alice = makeUser();
    const bot = makeUser();
    const ws = await createEncrypted(alice);
    await addMember(ws, alice, bot, 'agent');
    const doc = await sealWrite({ ws, family: 'document', author: alice, text: 'replay doc' });
    const first = await uploadE1Doc(ws, alice, doc.bytes);
    const docPath = `${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/docs`;
    expect((await api(docPath, 'POST', alice, { e1: { m_event: doc.mEvent, storage_object_id: first.objectId }, expected_policy_generation: 1 })).status).toBe(201);
    const second = await uploadE1Doc(ws, alice, doc.bytes);
    const swapped = await api(docPath, 'POST', alice, { e1: { m_event: doc.mEvent, storage_object_id: second.objectId }, expected_policy_generation: 1 });
    expect(swapped.status).toBe(409);
    expect(swapped.json.code).toBe(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT);
    expect((await api(docPath, 'POST', alice, { e1: { m_event: doc.mEvent, storage_object_id: first.objectId }, expected_policy_generation: 1 })).status).toBe(200);

    const msg = await sealWrite({ ws, family: 'message', author: alice, text: 'with instruction' });
    const iEvent = instructionFor(msg, alice, [['agent', bot.pubkeyHex, 'explicit_mention', '']]);
    expect((await postMessage(ws, alice, msg, iEvent)).status).toBe(201);
    const dropped = await postMessage(ws, alice, msg);
    expect(dropped.status).toBe(409);
    expect(dropped.json.code).toBe(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT);
    const exact = await postMessage(ws, alice, msg, iEvent);
    expect(exact.status).toBe(200);
    expect(exact.json.e1_receipts.content.replayed).toBe(true);
  });

  test('P1: projectors decide encryption from workspace state, not the event payload', async () => {
    const alice = makeUser();
    const bob = makeUser();
    const ws = await createEncrypted(alice);
    const bobActorId = await addMember(ws, alice, bob, 'human');
    const w = await sealWrite({ ws, family: 'message', author: alice, text: 'projector canary' });
    expect((await postMessage(ws, alice, w)).status).toBe(201);
    const task = await sealWrite({ ws, family: 'task', author: alice, text: 'task canary' });
    expect((await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/tasks`, 'POST', alice, {
      e1: { m_event: task.mEvent, container_b64url: task.b64 }, expected_policy_generation: 1, state: 'new',
    })).status).toBe(201);
    const [actor] = await sql`SELECT id FROM flightdeck_pg_actors WHERE npub = ${alice.npub}`;
    const forged = await sql<{ id: string; event_type: string }[]>`
      INSERT INTO flightdeck_pg_outbox_events (workspace_id, scope_id, channel_id, actor_id, event_type, entity_type, entity_id, operation, payload)
      VALUES
        (${ws.workspaceId}, ${ws.scopeId}, ${ws.channelId}, ${actor.id}, 'flightdeck_pg.message.created', 'message', ${w.recordUuid}, 'insert',
         ${sql.json({ message_id: w.recordUuid, body: 'FORGED_CANARY_BODY' })}),
        (${ws.workspaceId}, ${ws.scopeId}, ${ws.channelId}, ${actor.id}, 'flightdeck_pg.thread.created', 'thread', ${randomUUID()}, 'insert',
         ${sql.json({ title: 'FORGED_CANARY_TITLE' })}),
        (${ws.workspaceId}, ${ws.scopeId}, ${ws.channelId}, ${actor.id}, 'flightdeck_pg.task.created', 'task', ${task.recordUuid}, 'insert',
         ${sql.json({ task_id: task.recordUuid, mentions: [{ actor_id: bobActorId }] })})
      RETURNING id, event_type
    `;
    await processIntakeBatch({ sql, limit: 100 });
    for (const event of forged) await evaluateFlightDeckPgNotificationOutboxEvent(event.id, sql);
    const dump = (await sql<{ s: string }[]>`
      SELECT row_to_json(t)::text AS s FROM flightdeck_pg_notification_deliveries t WHERE workspace_id = ${ws.workspaceId}
      UNION ALL
      SELECT row_to_json(t)::text AS s FROM flightdeck_pg_notification_items t WHERE workspace_id = ${ws.workspaceId}
    `).map((r) => r.s).join('\n');
    expect(dump).not.toContain('FORGED_CANARY');
    expect(dump).not.toContain('[encrypted]');
    expect(dump).not.toContain('projector canary');
  });

  test('P2: encrypted push deliveries carry the fixed title, never the workspace name; standard keeps "Flight Deck: <name>"', async () => {
    const deliveriesFor = async (workspaceId: string, entityId: string) => {
      const [outbox] = await sql<{ id: string }[]>`
        SELECT id FROM flightdeck_pg_outbox_events
        WHERE workspace_id = ${workspaceId} AND event_type = 'flightdeck_pg.message.created' AND entity_id = ${entityId}`;
      expect(outbox).toBeDefined();
      await evaluateFlightDeckPgNotificationOutboxEvent(outbox!.id, sql);
      return sql<{ recipient_actor_id: string; title: string; body: string; payload: any; decision: string }[]>`
        SELECT recipient_actor_id, title, body, payload, decision FROM flightdeck_pg_notification_deliveries
        WHERE workspace_id = ${workspaceId} AND outbox_event_id = ${outbox!.id}`;
    };

    // Encrypted: Bob (People, channel reader) gets a delivery for Alice's message with the fixed title only.
    const alice = makeUser();
    const bob = makeUser();
    const ws = await createEncrypted(alice);
    const bobActorId = await addMember(ws, alice, bob, 'human');
    const w = await sealWrite({ ws, family: 'message', author: alice, text: 'push title canary' });
    expect((await postMessage(ws, alice, w)).status).toBe(201);
    const [{ name: e1Name }] = await sql<{ name: string }[]>`SELECT name FROM flightdeck_pg_workspaces WHERE id = ${ws.workspaceId}`;
    const e1Rows = await deliveriesFor(ws.workspaceId, w.recordUuid);
    expect(e1Rows.map((r) => r.recipient_actor_id)).toEqual([bobActorId]);
    for (const row of e1Rows) {
      expect(row.title).toBe(E1_PUSH_TITLE);
      expect(row.payload.title).toBe(E1_PUSH_TITLE);
      expect(row.body).toBe('New encrypted activity in general');
      expect(JSON.stringify(row)).not.toContain(e1Name);
      expect(JSON.stringify(row)).not.toContain('push title canary');
    }

    // Standard: same flow keeps the workspace name in the title.
    const owner = makeUser();
    const carol = makeUser();
    const setup = await setupFlightDeckPgDevWorkspace({
      towerServiceNpub: makeUser().npub, creatorNpub: owner.npub, workspaceName: 'Standard Push Title WS',
      smokeScopeName: 'General', smokeChannelName: 'general',
    }, sql);
    const carolAdded = await api(`${P}/workspaces/${setup.workspace_id}/members`, 'POST', owner, { npub: carol.npub, kind: 'human', role: 'member' });
    expect(carolAdded.status).toBe(201);
    // Standard messages require the legacy kind 33358 message instruction signature (same shape as workspace-e1-api-pilot signLegacy33358).
    const stdBody = 'standard push body';
    const stdBodySha = sha256Hex(stdBody);
    const messageSignature = {
      version: 1, protocol: 'flightdeck_pg_message_instruction', kind: 33358, signer_npub: owner.npub, body_sha256: stdBodySha,
      nostr_event: finalizeEvent({
        kind: 33358, created_at: Math.floor(Date.now() / 1000), content: stdBody,
        tags: [['protocol', 'flightdeck_pg_message_instruction'], ['workspace_id', setup.workspace_id], ['channel_id', setup.smoke.channel_id], ['body_sha256', stdBodySha]],
      }, owner.secret),
    };
    const posted = await api(`${P}/workspaces/${setup.workspace_id}/channels/${setup.smoke.channel_id}/messages`, 'POST', owner, { body: stdBody, message_signature: messageSignature });
    expect(posted.status).toBe(201);
    const stdRows = await deliveriesFor(setup.workspace_id, posted.json.message.id);
    expect(stdRows.length).toBeGreaterThan(0);
    for (const row of stdRows) {
      expect(row.title).toBe('Flight Deck: Standard Push Title WS');
      expect(row.payload.title).toBe('Flight Deck: Standard Push Title WS');
    }
  });

  test('F7: deleting an encrypted workspace cascades cleanly through the revision trigger', async () => {
    const alice = makeUser();
    const bob = makeUser();
    const ws = await createEncrypted(alice);
    await addMember(ws, alice, bob, 'human');
    await sql`DELETE FROM flightdeck_pg_workspaces WHERE id = ${ws.workspaceId}`;
    expect((await sql`SELECT count(*)::int AS n FROM flightdeck_pg_e1_workspace_state WHERE workspace_id = ${ws.workspaceId}`)[0].n).toBe(0);
    expect((await sql`SELECT count(*)::int AS n FROM flightdeck_pg_workspace_memberships WHERE workspace_id = ${ws.workspaceId}`)[0].n).toBe(0);
  });

  test('F2: registered-app storage bound to an encrypted workspace refuses plaintext objects', async () => {
    const alice = makeUser();
    const appKey = makeUser();
    await createEncrypted(alice);
    await sql`INSERT INTO workspace_apps (workspace_owner_npub, app_npub, app_name, created_by_npub) VALUES (${alice.npub}, ${appKey.npub}, 'Fixture', ${alice.npub})`;
    const bytes = new TextEncoder().encode('plaintext app file');
    const prepare = await api(`/api/v4/workspaces/${alice.npub}/apps/${appKey.npub}/storage/prepare`, 'POST', appKey, {
      idempotency_key: randomUUID(), file_name: 'Project Falcon.txt', content_type: 'text/plain', size_bytes: bytes.length, sha256_hex: sha256Hex(bytes),
    });
    expect(prepare.status).toBe(409);
    expect(prepare.text).toContain('unsupported_crypto_capability');
    expect((await sql`SELECT count(*)::int AS n FROM v4_storage_objects WHERE file_name = 'Project Falcon.txt'`)[0].n).toBe(0);
  });

  test('N1: signed E1 event objects with extra keys are refused before persistence', async () => {
    const alice = makeUser();
    const bot = makeUser();
    const marker = `N1_PLAINTEXT_${randomUUID()}`;
    const workspaceId = randomUUID();
    const gen = await genesis(workspaceId, alice);
    const genesisBody = { workspace_id: workspaceId, name: 'Workspace 1', initial_scope_name: 'Scope 1', initial_channel_name: 'general' };
    for (const [epoch_event, policy_event] of [[{ ...gen.epochEvent, note: marker }, gen.policyEvent], [gen.epochEvent, { ...gen.policyEvent, note: marker }]]) {
      const r = await api(`${P}/workspaces/encrypted`, 'POST', alice, { ...genesisBody, epoch_event, policy_event });
      expect(r.status).toBe(422);
      expect(r.json.code).toBe(E1_ERROR_CODES.INVALID_E1_ENVELOPE);
    }
    expect((await api(`${P}/workspaces/encrypted`, 'POST', alice, { ...genesisBody, epoch_event: gen.epochEvent, policy_event: gen.policyEvent })).status).toBe(201);
    const ws = { workspaceId, gen, scopeId: '', channelId: '', groups: {} as Record<string, string>, serviceNpub: '', res: null as any };
    const [scope] = await sql`SELECT id, default_channel_id FROM flightdeck_pg_scopes WHERE workspace_id = ${workspaceId}`;
    ws.scopeId = scope.id; ws.channelId = scope.default_channel_id;
    ws.groups = Object.fromEntries((await sql`SELECT name, id FROM flightdeck_pg_groups WHERE workspace_id = ${workspaceId}`).map((g: any) => [g.name, g.id]));
    await addMember(ws as any, alice, bot, 'agent');

    const w = await sealWrite({ ws: ws as any, family: 'message', author: alice, text: 'n1' });
    const extraM = await api(`${P}/workspaces/${workspaceId}/channels/${ws.channelId}/messages`, 'POST', alice, {
      e1: { m_event: { ...w.mEvent, note: marker }, container_b64url: w.b64 }, expected_policy_generation: 1,
    });
    expect(extraM.status).toBe(422);
    const iEvent = instructionFor(w, alice, [['agent', bot.pubkeyHex, 'explicit_mention', '']]);
    const extraI = await api(`${P}/workspaces/${workspaceId}/channels/${ws.channelId}/messages`, 'POST', alice, {
      e1: { m_event: w.mEvent, container_b64url: w.b64, i_event: { ...iEvent, note: marker } }, expected_policy_generation: 1,
    });
    expect(extraI.status).toBe(422);
    const protoKey = JSON.parse(`{"e1":{"m_event":${JSON.stringify(w.mEvent).replace(/}$/, ',"__proto__":{"x":1}}')},"container_b64url":"${w.b64}"},"expected_policy_generation":1}`);
    expect((await api(`${P}/workspaces/${workspaceId}/channels/${ws.channelId}/messages`, 'POST', alice, protoKey)).status).toBe(422);

    const fence = { ...ws.gen.policyEvent, note: marker };
    expect((await api(`${P}/workspaces/${workspaceId}/encryption/policy`, 'POST', alice, { policy_event: fence, expected_policy_generation: 1 })).status).toBe(422);

    const ok = await postMessage(ws as any, alice, w, iEvent);
    expect(ok.status).toBe(201);
    const dump = (await sql<{ s: string }[]>`
      SELECT row_to_json(t)::text AS s FROM flightdeck_pg_e1_governance_events t WHERE workspace_id = ${workspaceId}
      UNION ALL SELECT row_to_json(t)::text FROM flightdeck_pg_e1_record_revisions t WHERE workspace_id = ${workspaceId}
      UNION ALL SELECT row_to_json(t)::text FROM flightdeck_pg_e1_instructions t WHERE workspace_id = ${workspaceId}
      UNION ALL SELECT row_to_json(t)::text FROM flightdeck_pg_outbox_events t WHERE workspace_id = ${workspaceId}
    `).map((r) => r.s).join('\n');
    expect(dump).not.toContain(marker);
    const [stored] = await sql`SELECT m_event FROM flightdeck_pg_e1_record_revisions WHERE workspace_id = ${workspaceId} AND m_event_id = ${w.mEvent.id}`;
    expect(Object.keys(stored.m_event).sort()).toEqual(['content', 'created_at', 'id', 'kind', 'pubkey', 'sig', 'tags']);
  });

  test('N2: encrypted membership writes refuse caller display names; standard keeps them', async () => {
    const alice = makeUser();
    const bob = makeUser();
    const ws = await createEncrypted(alice);
    const labelled = await api(`${P}/workspaces/${ws.workspaceId}/members`, 'POST', alice, { npub: bob.npub, kind: 'human', role: 'member', display_name: 'Falcon Legal Counsel' });
    expect(labelled.status).toBe(422);
    expect(labelled.json.code).toBe(E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED);
    const plain = await api(`${P}/workspaces/${ws.workspaceId}/members`, 'POST', alice, { npub: bob.npub, kind: 'human', role: 'member' });
    expect(plain.status).toBe(201);
    const [actor] = await sql`SELECT display_name FROM flightdeck_pg_actors WHERE npub = ${bob.npub}`;
    expect(actor.display_name).not.toBe('Falcon Legal Counsel');

    const owner = makeUser();
    const carol = makeUser();
    const setup = await setupFlightDeckPgDevWorkspace({ towerServiceNpub: makeUser().npub, creatorNpub: owner.npub, workspaceName: 'Standard N2 WS' }, sql);
    expect((await api(`${P}/workspaces/${setup.workspace_id}/members`, 'POST', owner, { npub: carol.npub, kind: 'human', role: 'member', display_name: 'Carol' })).status).toBe(201);
  });

  test('N3: encrypted task/scope edit leases refuse field_path', async () => {
    const alice = makeUser();
    const ws = await createEncrypted(alice);
    const task = await sealWrite({ ws, family: 'task', author: alice, text: 'n3 task' });
    expect((await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/tasks`, 'POST', alice, {
      e1: { m_event: task.mEvent, container_b64url: task.b64 }, expected_policy_generation: 1, state: 'new',
    })).status).toBe(201);
    for (const [entity_type, entity_id] of [['task', task.recordUuid], ['scope', ws.scopeId]]) {
      const r = await api(`${P}/workspaces/${ws.workspaceId}/edit-leases/acquire`, 'POST', alice, { entity_type, entity_id, field_path: 'SECRET Falcon field' });
      expect([entity_type, r.status]).toEqual([entity_type, 400]);
    }
    expect((await sql`SELECT count(*)::int AS n FROM flightdeck_pg_edit_leases WHERE workspace_id = ${ws.workspaceId} AND field_path IS NOT NULL`)[0].n).toBe(0);
    const whole = await api(`${P}/workspaces/${ws.workspaceId}/edit-leases/acquire`, 'POST', alice, { entity_type: 'task', entity_id: task.recordUuid });
    expect(whole.status).toBeLessThan(300);
  });

  test('N4: a write queued behind a removal or an access revocation is refused under the E1 fence', async () => {
    const alice = makeUser();
    const bob = makeUser();
    const ws = await createEncrypted(alice);
    const bobActorId = await addMember(ws, alice, bob, 'human');
    const holdFence = async () => {
      const holder = await sql.reserve();
      await holder`BEGIN`;
      await holder`SELECT pg_advisory_xact_lock(hashtextextended(${`${ws.workspaceId}:e1-policy`}, 0))`;
      return async () => { await holder`COMMIT`; holder.release(); };
    };

    // 1) Workspace removal queued ahead of Bob's write.
    const preview = await api(`${P}/workspaces/${ws.workspaceId}/members/${bobActorId}/removal-preview`, 'POST', alice, {});
    expect(preview.status).toBe(200);
    let release = await holdFence();
    const removal = api(`${P}/workspaces/${ws.workspaceId}/members/${bobActorId}/remove`, 'POST', alice, {
      confirmation_token: preview.json.preview.confirmation_token, confirm_npub: bob.npub,
    });
    await Bun.sleep(400);
    const w1 = await sealWrite({ ws, family: 'message', author: bob, text: 'queued after removal' });
    const write1 = postMessage(ws, bob, w1);
    await Bun.sleep(400);
    await release();
    expect((await removal).status).toBe(200);
    expect((await write1).status).toBe(403);
    expect((await sql`SELECT count(*)::int AS n FROM flightdeck_pg_messages WHERE id = ${w1.recordUuid}`)[0].n).toBe(0);

    // 2) Channel access revocation (group + grants) queued ahead of Carol's write.
    const carol = makeUser();
    const carolActorId = await addMember(ws, alice, carol, 'human');
    release = await holdFence();
    const revoker = await sql.reserve();
    const revocation = (async () => {
      await revoker`BEGIN`;
      await revoker`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id = ${ws.workspaceId} AND actor_id = ${carolActorId} AND group_id = ${ws.groups.People}`;
      await revoker`UPDATE flightdeck_pg_permission_grants SET revoked_at = NOW() WHERE workspace_id = ${ws.workspaceId} AND resource_channel_id = ${ws.channelId} AND principal_group_id = ${ws.groups.Workspace}`;
      await revoker`COMMIT`;
      revoker.release();
    })();
    await Bun.sleep(400);
    const w2 = await sealWrite({ ws, family: 'message', author: carol, text: 'queued after revocation' });
    const write2 = postMessage(ws, carol, w2);
    await Bun.sleep(400);
    await release();
    await revocation;
    expect((await write2).status).toBe(403);
    expect((await sql`SELECT count(*)::int AS n FROM flightdeck_pg_messages WHERE id = ${w2.recordUuid}`)[0].n).toBe(0);
  });

  test('N5: registered-app storage never binds to an E1 workspace and keeps standard bindings for the same owner', async () => {
    const appPrepare = (owner: TestUser, appKey: TestUser, fileName: string) => {
      const bytes = new TextEncoder().encode(`${fileName} bytes`);
      return api(`/api/v4/workspaces/${owner.npub}/apps/${appKey.npub}/storage/prepare`, 'POST', appKey, {
        idempotency_key: randomUUID(), file_name: fileName, content_type: 'text/plain', size_bytes: bytes.length, sha256_hex: sha256Hex(bytes),
      }).then((r) => ({ ...r, bytes }));
    };
    const register = (owner: TestUser, appKey: TestUser) => sql`
      INSERT INTO workspace_apps (workspace_owner_npub, app_npub, app_name, created_by_npub) VALUES (${owner.npub}, ${appKey.npub}, 'Fixture', ${owner.npub})`;

    // (a) 8bf alias repro: owner has a canonical v4 workspace AND an E1 workspace. The binding is
    //     the canonical v4 one (standard), not the E1 workspace, and E1 members cannot reach it.
    const alice = makeUser();
    const appA = makeUser();
    const bob = makeUser();
    const e1 = await createEncrypted(alice);
    await addMember(e1, alice, bob, 'human');
    await sql`
      INSERT INTO v4_workspaces (workspace_owner_npub, creator_npub, name, wrapped_workspace_nsec, wrapped_by_npub)
      VALUES (${alice.npub}, ${alice.npub}, 'Canonical v4', 'wrapped', ${alice.npub})`;
    await register(alice, appA);
    const std = await appPrepare(alice, appA, 'Standard canonical.txt');
    expect(std.status).toBe(201);
    const objectId = std.json.object_id as string;
    const [bound] = await sql`SELECT owner_npub, pg_workspace_id FROM v4_storage_objects WHERE id = ${objectId}`;
    expect(bound).toEqual({ owner_npub: alice.npub, pg_workspace_id: null });
    const base = `/api/v4/workspaces/${alice.npub}/apps/${appA.npub}/storage/objects/${objectId}`;
    expect((await api(base, 'PUT', appA, { base64_data: Buffer.from(std.bytes).toString('base64') })).status).toBe(200);
    expect((await api(`${base}/complete`, 'POST', appA, { size_bytes: std.bytes.length, sha256_hex: sha256Hex(std.bytes) })).status).toBe(200);
    expect((await api(`${base}/content`, 'GET', appA)).status).toBe(200);
    expect((await api(`/api/v4/storage/${objectId}`, 'GET', bob)).status).toBe(404);
    expect((await api(`/api/v4/storage/${objectId}/content`, 'GET', bob)).status).toBe(404);

    // (b) Coexistence without v4: one standard PG workspace and one E1 workspace for the same
    //     owner. The object binds to the standard workspace, never the E1 one.
    const carol = makeUser();
    const appC = makeUser();
    const standard = await setupFlightDeckPgDevWorkspace({
      towerServiceNpub: makeUser().npub, creatorNpub: carol.npub, workspaceOwnerNpub: carol.npub, workspaceName: 'Standard Coexist WS',
    }, sql);
    await createEncrypted(carol);
    expect((await sql`SELECT count(*)::int AS n FROM v4_workspaces WHERE workspace_owner_npub = ${carol.npub}`)[0].n).toBe(0);
    expect((await sql`SELECT count(*)::int AS n FROM flightdeck_pg_workspaces WHERE workspace_owner_npub = ${carol.npub}`)[0].n).toBe(2);
    await register(carol, appC);
    const coexist = await appPrepare(carol, appC, 'Standard coexist.txt');
    expect(coexist.status).toBe(201);
    expect((await sql`SELECT pg_workspace_id FROM v4_storage_objects WHERE id = ${coexist.json.object_id}`)[0].pg_workspace_id).toBe(standard.workspace_id);

    // (c) E1-only owner: the only binding would be the E1 workspace, so it is refused.
    const dave = makeUser();
    const appD = makeUser();
    await createEncrypted(dave);
    await register(dave, appD);
    const refused = await appPrepare(dave, appD, 'E1 alias.txt');
    expect(refused.status).toBe(409);
    expect(refused.text).toContain('unsupported_crypto_capability');

    // (e) Explicit E1 service npub as the route owner: no registration exists (E1 cannot register
    //     apps) -> 404; even a forced registration finds no workspace bound to that npub -> 404.
    const e1Dave = (await sql`SELECT workspace_service_npub FROM flightdeck_pg_workspaces WHERE workspace_owner_npub = ${dave.npub}`)[0].workspace_service_npub as string;
    const viaService = (appKey: TestUser) => api(`/api/v4/workspaces/${e1Dave}/apps/${appKey.npub}/storage/prepare`, 'POST', appKey, {
      idempotency_key: randomUUID(), file_name: 'E1 service alias.txt', content_type: 'text/plain', size_bytes: 3, sha256_hex: sha256Hex('abc'),
    });
    const unregistered = await viaService(appD);
    expect(unregistered.status).toBe(404);
    expect(unregistered.text).toContain('app_not_found');
    await sql`INSERT INTO workspace_apps (workspace_owner_npub, app_npub, app_name, created_by_npub) VALUES (${e1Dave}, ${appD.npub}, 'Forced', ${dave.npub})`;
    const forced = await viaService(appD);
    expect(forced.status).toBe(404);
    expect(forced.text).toContain('workspace_not_found');

    // (d) Pre-existing contract gap: two standard PG workspaces (plus E1) without v4 stay ambiguous.
    await setupFlightDeckPgDevWorkspace({ towerServiceNpub: makeUser().npub, creatorNpub: carol.npub, workspaceOwnerNpub: carol.npub, workspaceName: 'Standard Coexist WS 2' }, sql);
    const ambiguous = await appPrepare(carol, appC, 'Ambiguous.txt');
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.text).toContain('workspace_binding_ambiguous');
    expect((await sql`SELECT count(*)::int AS n FROM v4_storage_objects WHERE file_name IN ('E1 alias.txt', 'Ambiguous.txt', 'E1 service alias.txt')`)[0].n).toBe(0);
  });
});


// N4 follow-up regressions authored by reviewer 8bf (doc/task queued races, access-change fences).
describe('ENC-03 N4 follow-up (reviewer 8bf)', () => {
  const holdFence = async (workspaceId: string) => {
    const holder = await sql.reserve();
    await holder`BEGIN`;
    await holder`SELECT pg_advisory_xact_lock(hashtextextended(${`${workspaceId}:e1-policy`}, 0))`;
    return async () => { await holder`COMMIT`; holder.release(); };
  };
  const out: Record<string, unknown> = {};

  async function raceRemoval(family: 'document' | 'task' | 'message') {
    const alice = makeUser(); const bob = makeUser(); const carol = makeUser();
    const ws = await createEncrypted(alice);
    const bobId = await addMember(ws, alice, bob, 'human');
    await addMember(ws, alice, carol, 'human');
    const post = async (author: TestUser) => {
      const w = await sealWrite({ ws, family, author, text: `${family} race` });
      if (family === 'document') {
        const { objectId } = await uploadE1Doc(ws, author, w.bytes);
        return { w, send: () => api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/docs`, 'POST', author, { e1: { m_event: w.mEvent, storage_object_id: objectId }, expected_policy_generation: 1 }) };
      }
      if (family === 'task') return { w, send: () => api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/tasks`, 'POST', author, { e1: { m_event: w.mEvent, container_b64url: w.b64 }, expected_policy_generation: 1, state: 'new' }) };
      return { w, send: () => postMessage(ws, author, w) };
    };
    const table = family === 'document' ? 'flightdeck_pg_docs' : family === 'task' ? 'flightdeck_pg_tasks' : 'flightdeck_pg_messages';
    // positive control: Carol's write queued behind a held fence with no revocation commits
    const control = await post(carol);
    let release = await holdFence(ws.workspaceId);
    const controlRes = control.send();
    await Bun.sleep(300); await release();
    const controlStatus = (await controlRes).status;
    // Bob: removal queued first, then Bob's write (prepared while still a member)
    const bobWrite = await post(bob);
    const preview = await api(`${P}/workspaces/${ws.workspaceId}/members/${bobId}/removal-preview`, 'POST', alice, {});
    release = await holdFence(ws.workspaceId);
    const removal = api(`${P}/workspaces/${ws.workspaceId}/members/${bobId}/remove`, 'POST', alice, { confirmation_token: preview.json.preview.confirmation_token, confirm_npub: bob.npub });
    await Bun.sleep(400);
    const raced = bobWrite.send();
    await Bun.sleep(400); await release();
    const [rm, wr] = [await removal, await raced];
    const rows = (await sql.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [bobWrite.w.recordUuid]))[0].n;
    out[family] = { control: controlStatus, removal: rm.status, write: wr.status, code: wr.json?.code, persisted: rows };
    expect(controlStatus).toBe(201); expect(rm.status).toBe(200); expect(wr.status).toBe(403); expect(rows).toBe(0);
  }
  test('N4x doc create queued behind removal is refused (control commits)', async () => { await raceRemoval('document'); });
  test('N4x task create queued behind removal is refused (control commits)', async () => { await raceRemoval('task'); });

  test('N4t access-change triggers wait on a held E1 fence; standard workspaces never wait', async () => {
    const alice = makeUser(); const bob = makeUser();
    const ws = await createEncrypted(alice);
    const bobId = await addMember(ws, alice, bob, 'human');
    await sql`INSERT INTO flightdeck_pg_group_edges (workspace_id, parent_group_id, child_group_id) VALUES (${ws.workspaceId}, ${ws.groups.Workspace}, ${ws.groups.People}) ON CONFLICT DO NOTHING`;
    const blocks = async (workspaceId: string, stmt: (c: any) => Promise<unknown>, fenceId = workspaceId) => {
      const release = await holdFence(fenceId);
      const c = await sql.reserve();
      let blocked = false; let changed = -1;
      try {
        await c`BEGIN`; await c`SET LOCAL statement_timeout = '1500ms'`;
        const r: any = await stmt(c); changed = r.count;
      } catch (e: any) { blocked = /statement timeout|canceling statement/i.test(String(e?.message)); }
      finally { await c`ROLLBACK`.catch(() => {}); c.release(); await release(); }
      return { blocked, changed };
    };
    out.e1_group_membership_delete = await blocks(ws.workspaceId, (c) => c`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id = ${ws.workspaceId} AND actor_id = ${bobId}`);
    out.e1_grant_revoke_update = await blocks(ws.workspaceId, (c) => c`UPDATE flightdeck_pg_permission_grants SET revoked_at = NOW() WHERE workspace_id = ${ws.workspaceId} AND principal_group_id = ${ws.groups.People}`);
    out.e1_group_edge_delete = await blocks(ws.workspaceId, (c) => c`DELETE FROM flightdeck_pg_group_edges WHERE workspace_id = ${ws.workspaceId}`);
    out.e1_group_delete_cascade = await blocks(ws.workspaceId, (c) => c`DELETE FROM flightdeck_pg_groups WHERE workspace_id = ${ws.workspaceId} AND id = ${ws.groups.People}`);
    const owner = makeUser();
    const std = await setupFlightDeckPgDevWorkspace({ towerServiceNpub: makeUser().npub, creatorNpub: owner.npub, workspaceName: 'Std N4t', smokeScopeName: 'General', smokeChannelName: 'general' }, sql);
    out.std_group_membership_delete = await blocks(std.workspace_id, (c) => c`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id = ${std.workspace_id}`);
    out.std_grant_revoke_update = await blocks(std.workspace_id, (c) => c`UPDATE flightdeck_pg_permission_grants SET revoked_at = NOW() WHERE workspace_id = ${std.workspace_id}`);
    // all changes above were rolled back
    const [still] = await sql`SELECT count(*)::int AS n FROM flightdeck_pg_group_memberships WHERE workspace_id = ${ws.workspaceId} AND actor_id = ${bobId}`;
    out.e1_rolled_back = still.n > 0;
    for (const k of ['e1_group_membership_delete', 'e1_grant_revoke_update', 'e1_group_edge_delete', 'e1_group_delete_cascade']) expect((out[k] as any).blocked).toBe(true);
    for (const k of ['std_group_membership_delete', 'std_grant_revoke_update']) { expect((out[k] as any).blocked).toBe(false); expect((out[k] as any).changed).toBeGreaterThan(0); }
  }, 30000);
  test('N4 recipient proof queued behind a removal is refused (control commits)', async () => {
    const alice = makeUser(); const bob = makeUser(); const carol = makeUser();
    const ws = await createEncrypted(alice);
    const bobId = await addMember(ws, alice, bob, 'human');
    await addMember(ws, alice, carol, 'human');
    const commit = await computeKeyCommitment(ws.gen.key, ws.workspaceId, '1', ws.gen.keyId);
    const proofFor = async (recipient: TestUser) => {
      const inviteSecret = new Uint8Array(randomBytes(32));
      const invitationUuid = randomUUID();
      const challenge = encodeBase64Url(new Uint8Array(randomBytes(32)));
      const now = Math.floor(Date.now() / 1000);
      const anchor = signE1(E1_KIND_GOVERNANCE, 'nstack-invite-anchor-v1', buildInviteAnchorJ({
        workspace_uuid: ws.workspaceId, invitation_uuid: invitationUuid, inviter_pubkey: alice.pubkeyHex,
        recipient_pubkey: recipient.pubkeyHex, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac',
        policy_digest: ws.gen.policyEvent.id, epoch_manifest_digest: ws.gen.epochEvent.id, key_commitment: commit,
        expires_seconds: String(now + 3600), recipient_challenge: challenge,
      }), alice, now);
      expect((await api(`${P}/workspaces/${ws.workspaceId}/encryption/invite-anchors`, 'POST', alice, { anchor_event: anchor })).status).toBe(201);
      const fields = {
        workspace_uuid: ws.workspaceId, invitation_uuid: invitationUuid, inviter_pubkey: alice.pubkeyHex,
        recipient_pubkey: recipient.pubkeyHex, anchor_event_id: anchor.id, policy_digest: ws.gen.policyEvent.id,
        recipient_challenge: challenge, expires_seconds: String(now + 1800),
      };
      const mac = await computeInviteBindingMac({ inviteSecret, proof: fields });
      const proof = signE1(E1_KIND_GOVERNANCE, 'nstack-recipient-proof-v1', buildRecipientProofJ({ ...fields, oob_binding_mac: mac }), recipient, now);
      return { proof, send: () => api(`${P}/workspaces/${ws.workspaceId}/encryption/recipient-proofs`, 'POST', recipient, { proof_event: proof }) };
    };
    const stored = async (eventId: string) => (await sql`
      SELECT count(*)::int AS n FROM flightdeck_pg_e1_governance_events WHERE workspace_id = ${ws.workspaceId} AND event_id = ${eventId}`)[0].n;

    // Positive control: Carol's proof queued behind a held fence with no revocation commits.
    const control = await proofFor(carol);
    let release = await holdFence(ws.workspaceId);
    const controlRes = control.send();
    await Bun.sleep(300); await release();
    expect((await controlRes).status).toBe(201);
    expect(await stored(control.proof.id)).toBe(1);

    // Bob's removal is queued first, then his proof (prepared and sent while still a member).
    const bobProof = await proofFor(bob);
    const preview = await api(`${P}/workspaces/${ws.workspaceId}/members/${bobId}/removal-preview`, 'POST', alice, {});
    release = await holdFence(ws.workspaceId);
    const removal = api(`${P}/workspaces/${ws.workspaceId}/members/${bobId}/remove`, 'POST', alice, {
      confirmation_token: preview.json.preview.confirmation_token, confirm_npub: bob.npub,
    });
    await Bun.sleep(400);
    const raced = bobProof.send();
    await Bun.sleep(400); await release();
    expect((await removal).status).toBe(200);
    const res = await raced;
    expect(res.status).toBe(403);
    expect(res.json.code).toBe('workspace_membership_required');
    expect(await stored(bobProof.proof.id)).toBe(0);
  });
});

describe('ENC-03 record-sync checkpoint metadata on encrypted workspaces', () => {
  const rawPost = async (path: string, user: TestUser, raw: string) => {
    const res = await app.request(`${BASE_URL}${path}`, {
      method: 'POST', headers: { Authorization: authHeader(path, 'POST', user.secret, raw), 'Content-Type': 'application/json' }, body: raw,
    });
    const text = await res.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: res.status, json, text };
  };

  test('register, pull, ack, read, repair, adoption start and retire work over HTTP without plaintext; cleartext and extras refused', async () => {
    const alice = makeUser(); const bob = makeUser();
    const ws = await createEncrypted(alice);
    const bobActorId = await addMember(ws, alice, bob, 'human');
    const marker = `RECSYNC_PLAINTEXT_${randomUUID()}`;
    const w = await sealWrite({ ws, family: 'message', author: alice, text: marker });
    expect((await postMessage(ws, alice, w)).status).toBe(201);
    const rs = `${P}/workspaces/${ws.workspaceId}/record-sync`;
    const clientId = randomUUID();

    // register: bodyless; any body is refused on E1
    expect((await rawPost(`${rs}/clients/${clientId}?protocol_version=2`, bob, '{"note":"Falcon"}')).status).toBe(400);
    const reg = await api(`${rs}/clients/${clientId}?protocol_version=2`, 'POST', bob);
    expect(reg.status).toBe(200);
    expect(reg.json.client_id).toBe(clientId);

    // pull: the encrypted message is materialised without its plaintext
    let cursor = reg.json.initial_cursor as string;
    let pages = '';
    let page: any;
    for (let i = 0; i < 20; i += 1) {
      page = await api(`${rs}?protocol_version=2&client_id=${clientId}&cursor=${cursor}`, 'GET', bob);
      expect(page.status).toBe(200);
      pages += page.text;
      cursor = page.json.next_cursor;
      if (!page.json.has_more) break;
    }
    expect(pages).toContain(w.recordUuid);
    expect(pages).not.toContain(marker);

    // ack: exact keys only
    expect((await api(`${rs}/clients/${clientId}/ack?protocol_version=2`, 'POST', bob, { cursor, expected_revision: page.json.checkpoint_revision, note: 'Falcon' })).status).toBe(400);
    const ack = await api(`${rs}/clients/${clientId}/ack?protocol_version=2`, 'POST', bob, { cursor, expected_revision: page.json.checkpoint_revision });
    expect(ack.status).toBe(200);
    const read = await api(`${rs}/clients/${clientId}?protocol_version=2`, 'GET', bob);
    expect(read.json.checkpoint_cursor).toBe(cursor);

    // repair: family enum (own keys only) and family/id/version items only on E1
    const repair = await api(`${rs}/repair`, 'POST', bob, { records: [{ family: 'message', id: w.recordUuid }] });
    expect(repair.status).toBe(200);
    expect(repair.text).toContain(w.recordUuid);
    expect(repair.text).not.toContain(marker);
    expect((await api(`${rs}/repair`, 'POST', bob, { records: [{ family: 'message', id: w.recordUuid, note: 'Falcon' }] })).status).toBe(400);
    expect((await api(`${rs}/repair`, 'POST', bob, { records: [{ family: 'toString', id: w.recordUuid }] })).status).toBe(400);
    expect((await api(`${rs}/repair`, 'POST', bob, { records: [{ family: 'Project Falcon', id: w.recordUuid }] })).status).toBe(400);

    // adoption: start shape reaches the handler; extra keys refused
    const manifest = await api(`${rs}/repair-manifest?limit=1`, 'GET', bob);
    expect(manifest.status).toBe(200);
    const adoptPath = `${rs}/clients/${clientId}/adoption?protocol_version=2`;
    expect((await api(adoptPath, 'POST', bob, { request_id: randomUUID(), manifest_cursor: manifest.json.next_cursor, expected_checkpoint_revision: ack.json.checkpoint_revision, note: 'Falcon' })).status).toBe(400);
    const started = await api(adoptPath, 'POST', bob, { request_id: randomUUID(), manifest_cursor: manifest.json.next_cursor, expected_checkpoint_revision: ack.json.checkpoint_revision });
    expect(started.status).toBe(200);
    expect(started.text).not.toContain(marker);

    // Only the exact routes are open
    expect((await api(`${rs}/clients/${clientId}/ack/extra?protocol_version=2`, 'POST', bob, {})).status).toBe(409);
    expect((await api(`${rs}/clients/${clientId}/rename?protocol_version=2`, 'POST', bob, { name: 'Falcon' })).status).toBe(409);
    expect((await api(`${rs}/clients`, 'POST', bob, {})).status).toBe(409);

    // retire: bodyless; a DELETE carrying any body is refused and the client survives
    const delPath = `${rs}/clients/${clientId}?protocol_version=2`;
    const delWithBody = await app.request(`${BASE_URL}${delPath}`, {
      method: 'DELETE', headers: { Authorization: authHeader(delPath, 'DELETE', bob.secret), 'Content-Type': 'application/json' }, body: '{"note":"Falcon"}',
    });
    expect(delWithBody.status).toBe(400);
    expect((await api(delPath, 'GET', bob)).status).toBe(200);
    expect((await api(delPath, 'DELETE', bob)).json.retired).toBe(true);

    // nothing client-supplied reached the database
    const dump = (await sql<{ s: string }[]>`
      SELECT row_to_json(t)::text AS s FROM flightdeck_pg_record_clients t WHERE workspace_id = ${ws.workspaceId}
      UNION ALL SELECT row_to_json(t)::text FROM flightdeck_pg_record_adoptions t WHERE workspace_id = ${ws.workspaceId}
    `).map((r) => r.s).join('\n');
    expect(dump).not.toContain('Falcon');
    expect(dump).not.toContain(marker);

    // revocation: a removed member cannot register
    const preview = await api(`${P}/workspaces/${ws.workspaceId}/members/${bobActorId}/removal-preview`, 'POST', alice, {});
    expect((await api(`${P}/workspaces/${ws.workspaceId}/members/${bobActorId}/remove`, 'POST', alice, { confirmation_token: preview.json.preview.confirmation_token, confirm_npub: bob.npub })).status).toBe(200);
    expect((await api(`${rs}/clients/${randomUUID()}?protocol_version=2`, 'POST', bob)).status).toBe(403);
  });

  test('typed record-sync metadata: own-key family enum on reads, primitive and coerced values refused (Neon F1/F2)', async () => {
    const alice = makeUser(); const bob = makeUser();
    const ws = await createEncrypted(alice);
    await addMember(ws, alice, bob, 'human');
    const w = await sealWrite({ ws, family: 'message', author: alice, text: 'typed metadata' });
    expect((await postMessage(ws, alice, w)).status).toBe(201);
    const rs = `${P}/workspaces/${ws.workspaceId}/record-sync`;

    // F1: inherited names are not families on the manifest/priority reads, and nothing is stored
    for (const family of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      expect([family, (await api(`${rs}/repair-manifest?family=${family}`, 'GET', bob)).status]).toEqual([family, 400]);
      expect([family, (await api(`${rs}/priority?family=${family}`, 'GET', bob)).status]).toEqual([family, 400]);
    }
    const aux = (await sql`SELECT state::text AS s FROM flightdeck_pg_record_aux_cursors WHERE workspace_id = ${ws.workspaceId}`).map((r: any) => r.s).join('\n');
    expect(aux).not.toMatch(/toString|constructor|hasOwnProperty/);
    expect((await api(`${rs}/repair-manifest?family=message`, 'GET', bob)).status).toBe(200);
    expect((await api(`${rs}/priority?family=message`, 'GET', bob)).status).toBe(200);

    // F2: primitive adoption bodies are 400, never 500
    const clientId = randomUUID();
    const reg = await api(`${rs}/clients/${clientId}?protocol_version=2`, 'POST', bob);
    expect(reg.status).toBe(200);
    const adoptPath = `${rs}/clients/${clientId}/adoption?protocol_version=2`;
    for (const raw of ['null', '"Falcon"', '123', 'true', '[]']) {
      const r = await rawPost(adoptPath, bob, raw);
      expect([raw, r.status]).toEqual([raw, 400]);
    }
    // F2: arrays and numbers are not coerced into UUIDs or decimals
    const manifest = await api(`${rs}/repair-manifest?limit=1`, 'GET', bob);
    const start = { request_id: randomUUID(), manifest_cursor: manifest.json.next_cursor, expected_checkpoint_revision: reg.json.checkpoint_revision };
    expect((await api(adoptPath, 'POST', bob, { ...start, request_id: [start.request_id] })).status).toBe(400);
    expect((await api(adoptPath, 'POST', bob, { ...start, manifest_cursor: [start.manifest_cursor] })).status).toBe(400);
    expect((await api(adoptPath, 'POST', bob, { ...start, expected_checkpoint_revision: 0 })).status).toBe(400);
    expect((await api(adoptPath, 'POST', bob, { cursor: [randomUUID()], inventory: [] })).status).toBe(400);
    expect((await api(adoptPath, 'POST', bob, { cursor: randomUUID(), inventory: [{ family: ['message'], id: w.recordUuid, state: 'active', version: '1' }] })).status).toBe(400);
    expect((await api(adoptPath, 'POST', bob, { cursor: randomUUID(), inventory: [{ family: 'message', id: w.recordUuid, state: 'active', version: 1 }] })).status).toBe(400);
    expect((await api(adoptPath, 'POST', bob, { cursor: randomUUID(), repaired: [{ family: 'message', id: w.recordUuid, state: 'active', version: ['1'] }] })).status).toBe(400);
    for (const version of [1, ['1']]) {
      expect((await api(`${rs}/repair`, 'POST', bob, { records: [{ family: 'message', id: w.recordUuid, version }] })).status).toBe(400);
    }
    expect((await api(`${rs}/repair`, 'POST', bob, { records: [{ family: ['message'], id: w.recordUuid }] })).status).toBe(400);
    // valid typed values still work
    expect((await api(`${rs}/repair`, 'POST', bob, { records: [{ family: 'message', id: w.recordUuid, version: '1' }] })).status).toBe(200);
    expect((await api(adoptPath, 'POST', bob, start)).status).toBe(200);
  });

  test('standard workspaces keep record-sync behaviour (bodies ignored, repair item extras tolerated)', async () => {
    const owner = makeUser();
    const std = await setupFlightDeckPgDevWorkspace({ towerServiceNpub: makeUser().npub, creatorNpub: owner.npub, workspaceName: 'Std record-sync', smokeScopeName: 'General', smokeChannelName: 'general' }, sql);
    const rs = `${P}/workspaces/${std.workspace_id}/record-sync`;
    const clientId = randomUUID();
    expect((await rawPost(`${rs}/clients/${clientId}?protocol_version=2`, owner, '{"ignored":true}')).status).toBe(200);
    expect((await api(`${rs}/repair`, 'POST', owner, { records: [{ family: 'channel', id: std.smoke.channel_id, hint: 'kept' }] })).status).toBe(200);
    expect((await api(`${rs}/repair`, 'POST', owner, { records: [{ family: 'constructor', id: std.smoke.channel_id }] })).status).toBe(400);
    // standard typed reads and adoption shapes are unaffected
    expect((await api(`${rs}/repair-manifest?family=channel`, 'GET', owner)).status).toBe(200);
    expect((await api(`${rs}/priority?family=channel`, 'GET', owner)).status).toBe(200);
    expect((await api(`${rs}/repair-manifest?family=toString`, 'GET', owner)).status).toBe(400);
    expect((await rawPost(`${rs}/clients/${clientId}/adoption?protocol_version=2`, owner, 'null')).status).toBe(400);
  });
});

describe('ENC-03 E1 genesis creates the workspace app registration', () => {
  const regRow = async (owner: string, app: string) => (await sql`
    SELECT row_to_json(a)::text AS s FROM workspace_apps a WHERE workspace_owner_npub = ${owner} AND app_npub = ${app}`)[0]?.s ?? null;
  const auditCount = async (workspaceId: string) => (await sql`
    SELECT count(*)::int AS n FROM flightdeck_pg_audit_events WHERE workspace_id = ${workspaceId} AND action = 'workspace_app_registration.create'`)[0].n;

  test('genesis -> descriptor -> app-registration reports installed, enabled, matching identity; registration POST stays refused', async () => {
    const alice = makeUser();
    const ws = await createEncrypted(alice);
    expect((await api(`${P}/workspaces/${ws.workspaceId}/descriptor`, 'GET', alice)).status).toBe(200);
    const reg = await api(`${P}/workspaces/${ws.workspaceId}/app-registration`, 'GET', alice);
    expect(reg.status).toBe(200);
    expect(reg.json.registration).toEqual({ installed: true, enabled: true, app_npub: ws.res.json.identity.app_npub, app_name: 'Ambulando' });
    expect(reg.json.identity.workspace_id).toBe(ws.workspaceId);
    expect(reg.json.identity.workspace_owner_npub).toBe(alice.npub);
    expect(await auditCount(ws.workspaceId)).toBe(1);
    const row = JSON.parse((await regRow(alice.npub, ws.res.json.identity.app_npub))!);
    expect(row).toMatchObject({ app_name: 'Ambulando', enabled: true, capabilities: [], created_by_npub: alice.npub });
    expect((await api(`${P}/workspaces/${ws.workspaceId}/apps/${ws.res.json.identity.app_npub}/registration`, 'POST', alice, { app_name: 'Falcon' })).status).toBe(409);
  });

  test('invalid genesis and an in-transaction identity conflict leave no registration', async () => {
    const alice = makeUser();
    const workspaceId = randomUUID();
    const gen = await genesis(workspaceId, alice);
    const app = (await api(`${P}/service`, 'GET', alice)).json?.identity?.app_npub ?? (await sql`SELECT app_npub FROM flightdeck_pg_workspaces LIMIT 1`)[0].app_npub;
    expect((await api(`${P}/workspaces/encrypted`, 'POST', alice, { workspace_id: workspaceId, name: 'Project Falcon', epoch_event: gen.epochEvent, policy_event: gen.policyEvent })).status).toBe(422);
    expect(await regRow(alice.npub, app)).toBeNull();
    // A standard workspace already holds the derived identity for this UUID: genesis fails inside its transaction.
    const other = makeUser();
    const [tower] = await sql`SELECT tower_service_npub FROM flightdeck_pg_workspaces LIMIT 1`;
    await setupFlightDeckPgDevWorkspace({ towerServiceNpub: tower.tower_service_npub, appNpub: app, workspaceServiceNpub: generatedFlightDeckPgWorkspaceServiceNpub(`e1:${workspaceId}`), creatorNpub: other.npub, workspaceName: 'Std identity holder' }, sql);
    const conflict = await api(`${P}/workspaces/encrypted`, 'POST', alice, { workspace_id: workspaceId, name: 'Workspace 1', epoch_event: gen.epochEvent, policy_event: gen.policyEvent });
    expect(conflict.status).toBe(409);
    expect(await regRow(alice.npub, app)).toBeNull();
  });

  test('an existing disabled registration is unchanged and not re-enabled; retries and further workspaces never overwrite', async () => {
    const alice = makeUser();
    const first = await createEncrypted(alice);
    const app = first.res.json.identity.app_npub as string;
    const original = await regRow(alice.npub, app);
    // exact replay and a second workspace of the same owner: byte-identical row, audit only once
    const replay = await api(`${P}/workspaces/encrypted`, 'POST', alice, {
      workspace_id: first.workspaceId, name: 'Workspace 1', initial_scope_name: 'Scope 1', initial_channel_name: 'general',
      epoch_event: first.gen.epochEvent, policy_event: first.gen.policyEvent,
    });
    expect(replay.status).toBe(200);
    const second = await createEncrypted(alice);
    expect(await regRow(alice.npub, app)).toBe(original);
    expect(await auditCount(first.workspaceId)).toBe(1);
    expect(await auditCount(second.workspaceId)).toBe(0);

    // operator-disabled registration for a fresh owner, created before genesis
    const bob = makeUser();
    await sql`INSERT INTO workspace_apps (workspace_owner_npub, app_npub, app_name, enabled, capabilities, created_by_npub)
      VALUES (${bob.npub}, ${app}, 'Operator Name', false, ${sql.json(['operator_cap'])}, ${bob.npub})`;
    const disabledBefore = await regRow(bob.npub, app);
    const bobWs = await createEncrypted(bob);
    expect(await regRow(bob.npub, app)).toBe(disabledBefore);
    expect(await auditCount(bobWs.workspaceId)).toBe(0);
    const reg = await api(`${P}/workspaces/${bobWs.workspaceId}/app-registration`, 'GET', bob);
    expect(reg.json.registration).toMatchObject({ installed: true, enabled: false, app_name: 'Operator Name' });
  });

  test('exact replay restores a registration missing from a workspace created before the seam', async () => {
    const alice = makeUser();
    const ws = await createEncrypted(alice);
    const app = ws.res.json.identity.app_npub as string;
    await sql`DELETE FROM workspace_apps WHERE workspace_owner_npub = ${alice.npub} AND app_npub = ${app}`;
    await sql`DELETE FROM flightdeck_pg_audit_events WHERE workspace_id = ${ws.workspaceId} AND action = 'workspace_app_registration.create'`;
    expect((await api(`${P}/workspaces/${ws.workspaceId}/app-registration`, 'GET', alice)).json.registration.installed).toBe(false);
    const replay = await api(`${P}/workspaces/encrypted`, 'POST', alice, {
      workspace_id: ws.workspaceId, name: 'Workspace 1', initial_scope_name: 'Scope 1', initial_channel_name: 'general',
      epoch_event: ws.gen.epochEvent, policy_event: ws.gen.policyEvent,
    });
    expect(replay.status).toBe(200);
    expect((await api(`${P}/workspaces/${ws.workspaceId}/app-registration`, 'GET', alice)).json.registration).toMatchObject({ installed: true, enabled: true });
    expect(await auditCount(ws.workspaceId)).toBe(1);
  });
});
