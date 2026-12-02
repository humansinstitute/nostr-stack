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
import { evaluateFlightDeckPgNotificationOutboxEvent } from '../src/services/flightdeck-pg-notifications';
import {
  buildEpochManifestJ,
  buildInstructionManifestJ,
  buildPolicyManifestJ,
  buildWriteManifestJ,
  computeCapabilitySetDigest,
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
    npub: member.npub, kind, role: 'member', display_name: kind === 'agent' ? 'Agent' : 'Member',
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
});
