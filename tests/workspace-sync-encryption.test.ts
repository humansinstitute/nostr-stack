import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import postgres from 'postgres';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { closeDb, setDb } from '../src/db';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { createApp } from '../src/server';
import { clearWsKeyCacheForTests } from '../src/services/user-workspace-keys';
import { setupFlightDeckPgDevWorkspace } from '../src/services/flightdeck-pg-setup';
import { enableInMemoryStorageForTest, resetInMemoryStorageForTest } from '../src/services/storage';
import {
  SYNC_ENC_BLOB_HEADER_BYTES,
  SyncEncError,
  b64urlEncode,
  canonicalEnvelopeJson,
  envelopeDigest,
  openBlob,
  openEnvelope,
  parseSyncBlobHeader,
  parseSyncEnvelope,
  randomWorkspaceKey,
  sealBlob,
  sealEnvelope,
  syncAad,
  syncDecrypt,
  syncRecordContext,
  syncSignedBody,
  unwrapWorkspaceKey,
  wrapWorkspaceKey,
  type SyncEnvelope,
} from '../src/crypto/sync-encryption';

// Workspace sync encryption v1 (docs/contract/workspace-sync-encryption-v1.md) on a throwaway database.
// Needs a disposable Postgres (DB_PORT/DB_PASSWORD). File bytes use the in-memory storage test seam.

const TEST_DB = process.env.TEST_DB_NAME || `sync_enc_test_${process.pid}_${Date.now()}`;
const BASE_URL = 'http://127.0.0.1:47998';
const DB_HOST = process.env.DB_HOST || '127.0.0.1';
const DB_PORT = parseInt(process.env.DB_PORT || '', 10);
const DB_USER = process.env.DB_USER || 'postgres';
const DB_PASSWORD = process.env.DB_PASSWORD;
if (!Number.isFinite(DB_PORT)) throw new Error('DB_PORT must name a disposable test Postgres');
const P = '/api/v4/flightdeck-pg';

let sql: ReturnType<typeof postgres>;
let app: ReturnType<typeof createApp>;

type TestUser = { secret: Uint8Array; pubkeyHex: string; npub: string };
const makeUser = (): TestUser => {
  const secret = generateSecretKey();
  const pubkeyHex = getPublicKey(secret);
  return { secret, pubkeyHex, npub: nip19.npubEncode(pubkeyHex) };
};
const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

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

function messageSignature(user: TestUser, input: { workspaceId: string; channelId: string; envelope: SyncEnvelope; messageId?: string; revision?: number; threadId?: string }) {
  const body = syncSignedBody(input.envelope);
  const tags = [
    ['protocol', 'flightdeck_pg_message_instruction'], ['body_sha256', sha256Hex(body)],
    ['workspace_id', input.workspaceId], ['channel_id', input.channelId],
    ...(input.threadId ? [['thread_id', input.threadId]] : []),
    ...(input.messageId ? [['message_id', input.messageId], ['revision', String(input.revision)]] : []),
  ];
  const event = finalizeEvent({ kind: 33358, created_at: Math.floor(Date.now() / 1000), tags, content: body }, user.secret);
  return { version: 1, signer_npub: user.npub, body_sha256: sha256Hex(body), nostr_event: event };
}

type Ws = { workspaceId: string; channelId: string; scopeId: string; groups: Record<string, string>; keys: Map<number, Uint8Array> };

async function createSyncWorkspace(owner: TestUser): Promise<Ws> {
  const workspaceId = randomUUID();
  const key = randomWorkspaceKey();
  const res = await api(`${P}/workspaces/sync-encrypted`, 'POST', owner, {
    workspace_id: workspaceId, name: 'Workspace 1', initial_scope_name: 'General', initial_channel_name: 'general',
    keys: [{ npub: owner.npub, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: owner.secret, recipientNpub: owner.npub, workspaceId, epoch: 1, key }) }],
  });
  expect(res.status).toBe(201);
  return {
    workspaceId, channelId: res.json.initial_channel_id, scopeId: res.json.initial_scope_id, groups: res.json.groups,
    keys: new Map([[1, key]]),
  };
}

async function addMember(ws: Ws, owner: TestUser, member: TestUser, kind: 'human' | 'agent') {
  const added = await api(`${P}/workspaces/${ws.workspaceId}/members`, 'POST', owner, { npub: member.npub, kind, role: 'member' });
  expect(added.status).toBe(201);
  const group = kind === 'agent' ? ws.groups.Agents : ws.groups.People;
  expect((await api(`${P}/workspaces/${ws.workspaceId}/groups/${group}/members`, 'POST', owner, { actor_id: added.json.actor.actor_id })).status).toBe(409);
  return added.json.actor.actor_id as string;
}

async function removeMember(ws: Ws, owner: TestUser, actorId: string, member: TestUser) {
  const preview = await api(`${P}/workspaces/${ws.workspaceId}/members/${actorId}/removal-preview`, 'POST', owner, {});
  expect(preview.status).toBe(200);
  const removed = await api(`${P}/workspaces/${ws.workspaceId}/members/${actorId}/remove`, 'POST', owner, {
    confirmation_token: preview.json.preview.confirmation_token, confirm_npub: member.npub,
  });
  expect(removed.status).toBe(200);
}

async function shareKeys(ws: Ws, from: TestUser, to: TestUser, epochs?: number[]) {
  for (const epoch of epochs ?? [...ws.keys.keys()]) {
    const res = await api(`${P}/workspaces/${ws.workspaceId}/sync-encryption/keys`, 'POST', from, {
      epoch,
      keys: [{ npub: to.npub, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: from.secret, recipientNpub: to.npub, workspaceId: ws.workspaceId, epoch, key: ws.keys.get(epoch)! }) }],
    });
    expect(res.status).toBe(200);
  }
}

/** What a client does: fetch own wrapped keys, unwrap them, return epoch -> key. */
async function loadKeys(ws: Ws, user: TestUser) {
  const state = await api(`${P}/workspaces/${ws.workspaceId}/sync-encryption`, 'GET', user);
  expect(state.status).toBe(200);
  const out = new Map<number, Buffer>();
  for (const entry of state.json.my_keys) {
    out.set(entry.epoch, unwrapWorkspaceKey({ recipientSecretKey: user.secret, wrapperNpub: entry.wrapper_npub, workspaceId: ws.workspaceId, epoch: entry.epoch, wrappedKey: entry.wrapped_key }));
  }
  return { state: state.json, keys: out };
}

function sealMessage(ws: Ws, epoch: number, messageId: string, plaintext: object) {
  return sealEnvelope(ws.keys.get(epoch)!, epoch, Buffer.from(JSON.stringify(plaintext), 'utf8'), {
    workspaceId: ws.workspaceId, type: 'message', context: syncRecordContext(ws.channelId, messageId),
  });
}

async function postMessage(ws: Ws, user: TestUser, plaintext: object, extra: Record<string, unknown> = {}, epoch = 1) {
  const id = randomUUID();
  const enc = sealMessage(ws, epoch, id, plaintext);
  const res = await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'POST', user, {
    id, enc, message_signature: messageSignature(user, { workspaceId: ws.workspaceId, channelId: ws.channelId, envelope: enc }), ...extra,
  });
  return { id, enc, res };
}

/** One round trip: every public base table whose rows (cast to text) contain the marker. */
async function tablesContaining(marker: string): Promise<string[]> {
  const pattern = `%${marker}%`;
  const rows = await sql<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      AND (xpath('/row/c/text()', query_to_xml(
        format('SELECT count(*) AS c FROM %I t WHERE t::text LIKE %L', table_name, ${pattern}::text), false, true, '')))[1]::text::int > 0
    ORDER BY table_name`;
  return rows.map((row) => row.table_name);
}

async function readStreamFor(path: string, user: TestUser, during: () => Promise<void>, settleMs: number) {
  const controller = new AbortController();
  const res = await app.request(`${BASE_URL}${path}`, { headers: { Authorization: authHeader(path, 'GET', user.secret) }, signal: controller.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done) return;
      text += decoder.decode(value);
    }
  })();
  await Bun.sleep(1200);
  await during();
  await Bun.sleep(settleMs);
  controller.abort();
  await reader.cancel().catch(() => undefined);
  await Promise.race([pump, Bun.sleep(200)]);
  return text;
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
  enableInMemoryStorageForTest();
  app = createApp();
});

afterAll(async () => {
  resetInMemoryStorageForTest();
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

describe('crypto vectors', () => {
  const v = JSON.parse(readFileSync(join(import.meta.dir, '../docs/contract/fixtures/workspace-sync-encryption-v1-vectors.json'), 'utf8'));
  const key = Buffer.from(v.workspace_key_epoch_1_hex, 'hex');

  test('message envelope vector opens, with canonical form and digest', () => {
    const plaintext = openEnvelope(key, v.message.envelope, { workspaceId: v.workspace_id, type: 'message', context: v.message.context });
    expect(plaintext.toString('utf8')).toBe(v.message.plaintext_utf8);
    expect(canonicalEnvelopeJson(v.message.envelope)).toBe(v.message.canonical_envelope_json);
    expect(envelopeDigest(v.message.envelope)).toBe(v.message.envelope_sha256);
    expect(syncSignedBody(v.message.envelope)).toBe(v.message.signed_body);
    expect(syncAad({ workspaceId: v.workspace_id, epoch: 1, type: 'message', context: v.message.context }).toString('hex')).toBe(v.message.aad_hex);
  });

  test('wrong epoch, type, context, workspace or key fails authentication', () => {
    const base = { workspaceId: v.workspace_id, type: 'message' as const, context: v.message.context };
    const envelope = v.message.envelope as SyncEnvelope;
    const attempt = (fn: () => unknown) => { try { fn(); return 'opened'; } catch (e) { return e instanceof SyncEncError ? e.code : 'other'; } };
    expect(attempt(() => openEnvelope(key, { ...envelope, epoch: 2 }, base))).toBe('sync_decrypt_failed');
    expect(attempt(() => openEnvelope(key, envelope, { ...base, type: 'doc' }))).toBe('sync_decrypt_failed');
    expect(attempt(() => openEnvelope(key, envelope, { ...base, context: `${v.channel_id}:${randomUUID()}` }))).toBe('sync_decrypt_failed');
    expect(attempt(() => openEnvelope(key, envelope, { ...base, workspaceId: randomUUID() }))).toBe('sync_decrypt_failed');
    expect(attempt(() => openEnvelope(randomBytes(32), envelope, base))).toBe('sync_decrypt_failed');
    const tampered = { ...envelope, ct: b64urlEncode(Buffer.from(envelope.ct, 'base64url').map((b, i) => (i === 3 ? b ^ 1 : b))) };
    expect(attempt(() => openEnvelope(key, tampered, base))).toBe('sync_decrypt_failed');
  });

  test('file blob vector opens and the fixture AAD negatives are real', () => {
    const { bytes, epoch } = openBlob(key, Buffer.from(v.file_blob.blob_hex, 'hex'), { workspaceId: v.workspace_id, objectId: v.object_id });
    expect(bytes.toString('utf8')).toBe(v.file_blob.plaintext_utf8);
    expect(epoch).toBe(1);
    const nonce = Buffer.from(v.message.nonce_hex, 'hex');
    const ct = Buffer.from(v.message.envelope.ct, 'base64url');
    expect(() => syncDecrypt(key, nonce, ct, Buffer.from(v.negative.wrong_epoch_aad_hex, 'hex'))).toThrow();
    expect(() => syncDecrypt(key, nonce, ct, Buffer.from(v.negative.wrong_type_aad_hex, 'hex'))).toThrow();
  });

  test('NIP-44 key wrap vector opens for the recipient and is bound to workspace and epoch', () => {
    const bobSecret = Uint8Array.from(Buffer.from(v.bob.secret_key_hex, 'hex'));
    const opened = unwrapWorkspaceKey({ recipientSecretKey: bobSecret, wrapperNpub: v.alice.npub, workspaceId: v.workspace_id, epoch: 1, wrappedKey: v.key_wrap.wrapped_key });
    expect(opened.equals(key)).toBe(true);
    expect(() => unwrapWorkspaceKey({ recipientSecretKey: bobSecret, wrapperNpub: v.alice.npub, workspaceId: v.workspace_id, epoch: 2, wrappedKey: v.key_wrap.wrapped_key })).toThrow();
    expect(() => unwrapWorkspaceKey({ recipientSecretKey: bobSecret, wrapperNpub: v.alice.npub, workspaceId: randomUUID(), epoch: 1, wrappedKey: v.key_wrap.wrapped_key })).toThrow();
  });

  test('structural validators reject malformed envelopes and blobs', () => {
    const good = v.message.envelope;
    for (const bad of [
      null, [], { ...good, extra: 1 }, { ...good, v: 2 }, { ...good, alg: 'A128GCM' }, { ...good, epoch: 0 }, { ...good, epoch: '1' },
      { ...good, nonce: 'AAAA' }, { ...good, nonce: `${good.nonce}=` }, { ...good, ct: 'AA' }, { ...good, ct: 'not base64url!' },
      { v: 1, alg: 'A256GCM', epoch: 1, nonce: good.nonce },
    ]) expect(() => parseSyncEnvelope(bad)).toThrow();
    expect(parseSyncEnvelope(good).epoch).toBe(1);
    expect(() => parseSyncBlobHeader(Buffer.alloc(SYNC_ENC_BLOB_HEADER_BYTES + 16))).toThrow();
    expect(() => parseSyncBlobHeader(Buffer.from('plain text file'))).toThrow();
  });
});

describe('sync-encrypted workspace lifecycle', () => {
  test('creation: fresh only, neutral names, creator key required, replay is idempotent', async () => {
    const alice = makeUser();
    const workspaceId = randomUUID();
    const key = randomWorkspaceKey();
    const self = wrapWorkspaceKey({ wrapperSecretKey: alice.secret, recipientNpub: alice.npub, workspaceId, epoch: 1, key });
    const body = { workspace_id: workspaceId, name: 'Workspace 2', initial_scope_name: 'General', initial_channel_name: 'general', keys: [{ npub: alice.npub, wrapped_key: self }] };

    for (const bad of [
      { ...body, name: 'Acme Secret Project' },
      { ...body, initial_scope_name: 'Payroll' },
      { ...body, initial_channel_name: 'layoffs' },
      { ...body, description: 'private description' },
      { ...body, workspace_id: 'not-a-uuid' },
      { ...body, keys: [] },
      { ...body, keys: [{ npub: makeUser().npub, wrapped_key: self }] },
      { ...body, keys: [{ npub: alice.npub, wrapped_key: Buffer.from(key).toString('base64') }] },
      { ...body, keys: [{ npub: alice.npub, wrapped_key: self, plaintext_key: 'x' }] },
    ]) {
      const res = await api(`${P}/workspaces/sync-encrypted`, 'POST', alice, bad);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    }
    expect((await sql`SELECT 1 FROM flightdeck_pg_workspaces WHERE id = ${workspaceId}`).length).toBe(0);

    const created = await api(`${P}/workspaces/sync-encrypted`, 'POST', alice, body);
    expect(created.status).toBe(201);
    expect(created.json.encryption).toEqual({ enabled: true, protocol: 'nstack-sync-v1', epoch: 1, rotation_required: false });
    expect(created.json.descriptor.capabilities).toContain('workspace_sync_encryption_v1');
    const [row] = await sql`SELECT encryption_epoch, encryption_rotation_required FROM flightdeck_pg_workspaces WHERE id = ${workspaceId}`;
    expect(row!.encryption_epoch).toBe(1);
    // Independent of the frozen E1 state table.
    expect((await sql`SELECT 1 FROM flightdeck_pg_e1_workspace_state WHERE workspace_id = ${workspaceId}`).length).toBe(0);
    const replay = await api(`${P}/workspaces/sync-encrypted`, 'POST', alice, body);
    expect(replay.status).toBe(200);
    expect(replay.json.replayed).toBe(true);
    const thief = makeUser();
    const clash = await api(`${P}/workspaces/sync-encrypted`, 'POST', thief, {
      ...body, keys: [{ npub: thief.npub, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: thief.secret, recipientNpub: thief.npub, workspaceId, epoch: 1, key }) }],
    });
    expect(clash.status).toBe(409);
  });

  test('legacy workspaces stay plaintext and cannot be converted or have the epoch changed', async () => {
    const owner = makeUser();
    const legacy = await setupFlightDeckPgDevWorkspace({ towerServiceNpub: makeUser().npub, creatorNpub: owner.npub, workspaceName: 'Legacy', smokeScopeName: 'Scope', smokeChannelName: 'chat' }, sql);
    const [row] = await sql`SELECT encryption_epoch, encryption_rotation_required FROM flightdeck_pg_workspaces WHERE id = ${legacy.workspace_id}`;
    expect(row!.encryption_epoch).toBeNull();
    expect(row!.encryption_rotation_required).toBe(false);
    await expect(sql`UPDATE flightdeck_pg_workspaces SET encryption_epoch = 1 WHERE id = ${legacy.workspace_id}`).rejects.toThrow(/cannot be enabled/);
    const state = await api(`${P}/workspaces/${legacy.workspace_id}/sync-encryption`, 'GET', owner);
    expect(state.status).toBe(200);
    expect(state.json.enabled).toBe(false);
    expect(state.json.epoch).toBeNull();
    // enc on a plaintext workspace is refused rather than silently stored in clear.
    const refused = await api(`${P}/workspaces/${legacy.workspace_id}/channels/${legacy.smoke.channel_id}/messages`, 'POST', owner, {
      id: randomUUID(), enc: { v: 1, alg: 'A256GCM', epoch: 1, nonce: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
    });
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe('unsupported_crypto_capability');
  });

  test('epoch cannot decrease or be cleared on an encrypted workspace', async () => {
    const alice = makeUser();
    const ws = await createSyncWorkspace(alice);
    await expect(sql`UPDATE flightdeck_pg_workspaces SET encryption_epoch = NULL WHERE id = ${ws.workspaceId}`).rejects.toThrow(/cannot decrease or be cleared/);
    await expect(sql`UPDATE flightdeck_pg_workspaces SET encryption_epoch = 0 WHERE id = ${ws.workspaceId}`).rejects.toThrow();
  });

  test('key distribution: initial member, added person and agent, per-recipient privacy, permission and membership checks', async () => {
    const alice = makeUser(); const bob = makeUser(); const agent = makeUser(); const carol = makeUser();
    const ws = await createSyncWorkspace(alice);
    await addMember(ws, alice, bob, 'human');
    await addMember(ws, alice, agent, 'agent');

    const before = await api(`${P}/workspaces/${ws.workspaceId}/sync-encryption`, 'GET', alice);
    expect(before.json.members_missing_key.sort()).toEqual([bob.npub, agent.npub].sort());

    // Members without the invite permission cannot wrap for others; recipients must be members.
    const bobTry = await api(`${P}/workspaces/${ws.workspaceId}/sync-encryption/keys`, 'POST', bob, {
      epoch: 1, keys: [{ npub: agent.npub, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: bob.secret, recipientNpub: agent.npub, workspaceId: ws.workspaceId, epoch: 1, key: ws.keys.get(1)! }) }],
    });
    expect(bobTry.status).toBe(403);
    const outsider = await api(`${P}/workspaces/${ws.workspaceId}/sync-encryption/keys`, 'POST', alice, {
      epoch: 1, keys: [{ npub: carol.npub, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: alice.secret, recipientNpub: carol.npub, workspaceId: ws.workspaceId, epoch: 1, key: ws.keys.get(1)! }) }],
    });
    expect(outsider.status).toBe(422);
    expect(outsider.json.code).toBe('recipient_not_member');
    const future = await api(`${P}/workspaces/${ws.workspaceId}/sync-encryption/keys`, 'POST', alice, {
      epoch: 2, keys: [{ npub: bob.npub, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: alice.secret, recipientNpub: bob.npub, workspaceId: ws.workspaceId, epoch: 2, key: randomWorkspaceKey() }) }],
    });
    expect(future.status).toBe(409);
    expect(future.json.code).toBe('stale_encryption_epoch');

    await shareKeys(ws, alice, bob);
    await shareKeys(ws, alice, agent);
    const bobKeys = await loadKeys(ws, bob);
    const agentKeys = await loadKeys(ws, agent);
    expect(bobKeys.keys.get(1)!.equals(Buffer.from(ws.keys.get(1)!))).toBe(true);
    expect(agentKeys.keys.get(1)!.equals(Buffer.from(ws.keys.get(1)!))).toBe(true);
    expect(bobKeys.state.my_keys.length).toBe(1); // only your own wrap is ever returned
    expect(bobKeys.state.members_missing_key).toEqual([]);

    // A non-member sees the same answer the standard routes give.
    const stranger = await api(`${P}/workspaces/${ws.workspaceId}/sync-encryption`, 'GET', carol);
    expect(stranger.status).toBe(403);
  });
});

describe('chat roundtrip, stale writes and rotation', () => {
  test('encrypted messages roundtrip; plaintext, wrong epoch and foreign-context ciphertext are handled; markers never reach the server', async () => {
    const alice = makeUser(); const bob = makeUser(); const agent = makeUser();
    const ws = await createSyncWorkspace(alice);
    await addMember(ws, alice, bob, 'human');
    await addMember(ws, alice, agent, 'agent');
    await shareKeys(ws, alice, bob);
    await shareKeys(ws, alice, agent);

    const marker = `SYNCMARK-MSG-${randomUUID()}`;
    const attachMarker = `SYNCMARK-NAME-${randomUUID()}.txt`;
    const sent = await postMessage(ws, alice, { v: 1, body: `hello ${marker}`, metadata: { attachments: [{ name: attachMarker }] } }, {
      mentions: [{ type: 'agent', npub: agent.npub }], create_thread: true,
    });
    expect(sent.res.status).toBe(201);
    expect(sent.res.json.message.body).toBe('[encrypted]');
    expect(sent.res.json.message.metadata.sync_enc).toEqual(sent.enc);
    expect(sent.res.json.thread.title).not.toContain('hello');

    const agentRoot = await postMessage(ws, agent, { v: 1, body: 'Agent reply in a new thread' }, { create_thread: true });
    expect(agentRoot.res.status).toBe(201);
    expect(agentRoot.res.json.thread.source_message_id).toBe(agentRoot.id);
    expect(agentRoot.res.json.message.thread_id).toBe(agentRoot.res.json.thread.id);
    expect(agentRoot.res.json.message.created_by_actor_npub).toBe(agent.npub);
    expect(agentRoot.res.json.message.metadata.sync_enc).toEqual(agentRoot.enc);
    expect(agentRoot.res.json.message.body).toBe('[encrypted]');

    // Bob (a different member) reads the list, decrypts with his own unwrapped key.
    const list = await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'GET', bob);
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(marker);
    expect(list.text).not.toContain(attachMarker);
    const bobKeys = await loadKeys(ws, bob);
    const fetched = list.json.messages.find((m: any) => m.id === sent.id);
    const opened = JSON.parse(openEnvelope(bobKeys.keys.get(fetched.metadata.sync_enc.epoch)!, fetched.metadata.sync_enc, {
      workspaceId: ws.workspaceId, type: 'message', context: syncRecordContext(ws.channelId, sent.id),
    }).toString('utf8'));
    expect(opened.body).toContain(marker);

    // Plaintext in any field is rejected; so is a missing envelope or non-UUID id.
    const base = { id: randomUUID(), enc: sealMessage(ws, 1, randomUUID(), { v: 1, body: 'x' }) };
    for (const extra of [{ body: `leak ${marker}` }, { metadata: { note: marker } }, { thread_title: marker }, { title: marker }, { mentions: [{ type: 'agent', npub: agent.npub, label: marker }] }]) {
      const res = await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'POST', alice, { ...base, ...extra });
      expect([422, 400]).toContain(res.status);
    }
    expect((await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'POST', alice, { id: randomUUID(), body: marker })).status).toBe(422);
    expect((await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'POST', alice, { id: 'x', enc: base.enc })).status).toBeGreaterThanOrEqual(400);

    // Stale epoch.
    const stale = await postMessage(ws, alice, { v: 1, body: 'stale' }, {}, 1).then(async (r) => {
      const enc = { ...r.enc, epoch: 7 };
      return api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'POST', alice, {
        id: randomUUID(), enc, message_signature: messageSignature(alice, { workspaceId: ws.workspaceId, channelId: ws.channelId, envelope: enc }),
      });
    });
    expect(stale.status).toBe(409);
    expect(stale.json.code).toBe('stale_encryption_epoch');
    expect(stale.json.current_epoch).toBe(1);

    // Signature must bind this exact ciphertext.
    const other = sealMessage(ws, 1, base.id, { v: 1, body: 'other' });
    const wrongSig = await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'POST', alice, {
      id: base.id, enc: base.enc, message_signature: messageSignature(alice, { workspaceId: ws.workspaceId, channelId: ws.channelId, envelope: other }),
    });
    expect(wrongSig.status).toBeGreaterThanOrEqual(400);

    // Duplicate id is a conflict, not a server error.
    const dup = await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'POST', alice, {
      id: sent.id, enc: sent.enc, message_signature: messageSignature(alice, { workspaceId: ws.workspaceId, channelId: ws.channelId, envelope: sent.enc }),
    });
    expect(dup.status).toBe(409);

    // Edit: re-sealed envelope with new row_version; plaintext edit rejected.
    const rowVersion = sent.res.json.message.row_version as number;
    const editEnc = sealMessage(ws, 1, sent.id, { v: 1, body: `edited ${marker}`, metadata: {} });
    const editPath = `${P}/workspaces/${ws.workspaceId}/messages/${sent.id}`;
    expect((await api(editPath, 'PATCH', alice, { body: `edited ${marker}`, row_version: rowVersion })).status).toBe(422);
    const edited = await api(editPath, 'PATCH', alice, {
      enc: editEnc, row_version: rowVersion,
      message_signature: messageSignature(alice, { workspaceId: ws.workspaceId, channelId: ws.channelId, envelope: editEnc, messageId: sent.id, revision: rowVersion + 1, threadId: sent.res.json.message.thread_id }),
    });
    expect(edited.status).toBe(200);
    expect(edited.json.message.metadata.sync_enc).toEqual(editEnc);
    expect(edited.json.message.body).toBe('[encrypted]');

    // Agent routing still works from structural mentions only.
    const routed = await sql`SELECT payload FROM flightdeck_pg_outbox_events WHERE workspace_id = ${ws.workspaceId} AND event_type = 'flightdeck_pg.message.created'`;
    expect(routed.some((r: any) => JSON.stringify(r.payload.mentions ?? []).includes(agent.npub))).toBe(true);
    const { deriveAgentNotifications } = await import('../src/services/agent-notification-projector');
    const [outboxRow] = await sql`SELECT * FROM flightdeck_pg_outbox_events WHERE workspace_id = ${ws.workspaceId} AND entity_id = ${sent.id} AND event_type = 'flightdeck_pg.message.created'`;
    const derived = await sql.begin((tx) => deriveAgentNotifications(tx as any, outboxRow as any));
    expect('addresses' in derived && derived.addresses.some((a) => a.npub === agent.npub)).toBe(true);

    // Sync delta and other API surfaces.
    for (const path of [`/workspaces/${ws.workspaceId}/record-sync`, `/workspaces/${ws.workspaceId}/channels/${ws.channelId}/threads`, `/workspaces/${ws.workspaceId}/me`]) {
      const res = await api(`${P}${path}`, 'GET', bob);
      expect(res.text).not.toContain(marker);
    }

    // Server-wide: no table (rows, journal, outbox, notifications, audit, threads) holds any marker.
    expect(await tablesContaining(marker)).toEqual([]);
    expect(await tablesContaining(attachMarker)).toEqual([]);
    expect(await tablesContaining('hello SYNCMARK')).toEqual([]);
    // Control: the scan does find a marker that was stored in clear.
    await sql`INSERT INTO flightdeck_pg_audit_events (workspace_id, action, resource_type, metadata) VALUES (${ws.workspaceId}, 'test.control', 'test', ${sql.json({ marker: 'SYNCMARK-CONTROL' })})`;
    expect(await tablesContaining('SYNCMARK-CONTROL')).toContain('flightdeck_pg_audit_events');
  });

  test('live stream carries ids only: no marker reaches an SSE subscriber', async () => {
    const alice = makeUser(); const bob = makeUser();
    const ws = await createSyncWorkspace(alice);
    await addMember(ws, alice, bob, 'human');
    await shareKeys(ws, alice, bob);
    const marker = `SYNCMARK-SSE-${randomUUID()}`;
    let sentId = '';
    const text = await readStreamFor(`${P}/workspaces/${ws.workspaceId}/events/stream`, bob, async () => {
      const sent = await postMessage(ws, alice, { v: 1, body: marker });
      expect(sent.res.status).toBe(201);
      sentId = sent.id;
    }, 2500);
    expect(text).toContain(sentId);
    expect(text).not.toContain(marker);
  }, 30000);

  test('member removal requires rotation: writes refused, rotation completeness enforced, history stays readable', async () => {
    const alice = makeUser(); const bob = makeUser(); const agent = makeUser();
    const ws = await createSyncWorkspace(alice);
    const bobActor = await addMember(ws, alice, bob, 'human');
    await addMember(ws, alice, agent, 'agent');
    await shareKeys(ws, alice, bob);
    await shareKeys(ws, alice, agent);
    const old = await postMessage(ws, alice, { v: 1, body: 'before removal' });
    expect(old.res.status).toBe(201);

    await removeMember(ws, alice, bobActor, bob);
    const state = await api(`${P}/workspaces/${ws.workspaceId}/sync-encryption`, 'GET', alice);
    expect(state.json.rotation_required).toBe(true);
    expect((await sql`SELECT 1 FROM flightdeck_pg_sync_enc_keys k JOIN flightdeck_pg_actors a ON a.id = k.recipient_actor_id WHERE k.workspace_id = ${ws.workspaceId} AND a.npub = ${bob.npub}`).length).toBe(0);

    const blocked = await postMessage(ws, alice, { v: 1, body: 'after removal, same epoch' });
    expect(blocked.res.status).toBe(409);
    expect(blocked.res.json.code).toBe('encryption_rotation_required');
    // The removed member has no access at all.
    expect([401, 403, 404]).toContain((await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'GET', bob)).status);

    const key2 = randomWorkspaceKey();
    const wrapFor = (user: TestUser, epoch: number) => ({ npub: user.npub, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: alice.secret, recipientNpub: user.npub, workspaceId: ws.workspaceId, epoch, key: key2 }) });
    const rotatePath = `${P}/workspaces/${ws.workspaceId}/sync-encryption/rotate`;
    // Missing agent, removed member included, wrong epoch, wrong CAS.
    const missing = await api(rotatePath, 'POST', alice, { expected_epoch: 1, epoch: 2, keys: [wrapFor(alice, 2)] });
    expect(missing.status).toBe(422);
    expect(missing.json.code).toBe('rotation_incomplete');
    expect((await api(rotatePath, 'POST', alice, { expected_epoch: 1, epoch: 2, keys: [wrapFor(alice, 2), wrapFor(agent, 2), wrapFor(bob, 2)] })).json.code).toBe('rotation_incomplete');
    expect((await api(rotatePath, 'POST', alice, { expected_epoch: 1, epoch: 3, keys: [wrapFor(alice, 3), wrapFor(agent, 3)] })).status).toBe(422);
    expect((await api(rotatePath, 'POST', alice, { expected_epoch: 4, epoch: 5, keys: [wrapFor(alice, 5), wrapFor(agent, 5)] })).json.code).toBe('rotation_conflict');
    expect((await api(rotatePath, 'POST', agent, { expected_epoch: 1, epoch: 2, keys: [wrapFor(alice, 2), wrapFor(agent, 2)] })).status).toBe(403);

    const rotated = await api(rotatePath, 'POST', alice, { expected_epoch: 1, epoch: 2, keys: [wrapFor(alice, 2), wrapFor(agent, 2)] });
    expect(rotated.status).toBe(200);
    expect(rotated.json.encryption).toEqual({ enabled: true, protocol: 'nstack-sync-v1', epoch: 2, rotation_required: false });
    ws.keys.set(2, key2);

    // Old-epoch (stale) writes are refused; current-epoch writes work; history is still readable by remaining members.
    const stale = await postMessage(ws, alice, { v: 1, body: 'stale writer' }, {}, 1);
    expect(stale.res.status).toBe(409);
    expect(stale.res.json.code).toBe('stale_encryption_epoch');
    expect(stale.res.json.current_epoch).toBe(2);
    expect((await postMessage(ws, alice, { v: 1, body: 'epoch two' }, {}, 2)).res.status).toBe(201);
    const agentKeys = await loadKeys(ws, agent);
    expect([...agentKeys.keys.keys()].sort()).toEqual([1, 2]);
    const historical = await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/messages`, 'GET', agent);
    const row = historical.json.messages.find((m: any) => m.id === old.id);
    const text = openEnvelope(agentKeys.keys.get(row.metadata.sync_enc.epoch)!, row.metadata.sync_enc, { workspaceId: ws.workspaceId, type: 'message', context: syncRecordContext(ws.channelId, old.id) });
    expect(JSON.parse(text.toString('utf8')).body).toBe('before removal');

    // A member added after rotation gets every retained epoch and can read history (missing key waits until then).
    const dave = makeUser();
    await addMember(ws, alice, dave, 'human');
    expect((await loadKeys(ws, dave)).keys.size).toBe(0);
    await shareKeys(ws, alice, dave, [1, 2]);
    expect([...(await loadKeys(ws, dave)).keys.keys()].sort()).toEqual([1, 2]);
  });
});

describe('fail closed and storage', () => {
  test('unsupported surfaces are refused for members and indistinguishable for non-members', async () => {
    const alice = makeUser(); const outsider = makeUser();
    const ws = await createSyncWorkspace(alice);
    const marker = `SYNCMARK-DOC-${randomUUID()}`;
    const base = `${P}/workspaces/${ws.workspaceId}`;
    const attempts: Array<[string, string, object]> = [
      ['PATCH', `${base}/me`, { display_name: marker }],
      ['POST', `${base}/groups`, { name: marker }],
      ['POST', `${base}/canvases`, { title: marker }],
      ['PATCH', `${base}`, { name: marker }],
      ['POST', `/api/v5/workspaces/${ws.workspaceId}/apps/${alice.npub}/tables/x/rows/y`, { values: { a: marker } }],
    ];
    // Content surfaces are supported only as ciphertext: clear text is rejected, never stored.
    const clearText: Array<[string, string, object]> = [
      ['POST', `${base}/channels/${ws.channelId}/docs`, { title: marker, body: marker }],
      ['POST', `${base}/channels/${ws.channelId}/tasks`, { title: marker }],
      ['POST', `${base}/channels/${ws.channelId}/threads`, { title: marker }],
      ['POST', `${base}/reactions`, { emoji: marker }],
    ];
    for (const [method, path, body] of clearText) {
      const res = await api(path, method, alice, body);
      expect([400, 422]).toContain(res.status);
      expect(res.status).not.toBe(201);
      expect((await api(path, method, outsider, body)).status).not.toBe(422);
    }
    for (const [method, path, body] of attempts) {
      const res = await api(path, method, alice, body);
      expect([409, 404, 405]).toContain(res.status);
      if (res.status === 409) expect(res.json.code).toBe('unsupported_crypto_capability');
      const denied = await api(path, method, outsider, body);
      expect(denied.status).not.toBe(409);
    }
    expect((await api(`${base}/search?q=x`, 'GET', alice)).status).toBe(409);
    // Structure with clear labels is refused; neutral names are accepted.
    expect((await api(`${base}/scopes`, 'POST', alice, { name: marker, kind: 'project' })).status).toBe(422);
    expect((await api(`${base}/scopes/${ws.scopeId}/channels`, 'POST', alice, { name: marker, kind: 'channel' })).status).toBe(422);
    expect((await api(`${base}/scopes/${ws.scopeId}/channels`, 'POST', alice, { name: 'Channel 2', kind: 'channel', description: marker })).status).toBe(422);
    expect((await api(`${base}/scopes/${ws.scopeId}/channels`, 'POST', alice, { name: 'Channel 2', kind: 'channel' })).status).toBe(201);
    expect((await api(`${base}/members`, 'POST', alice, { npub: makeUser().npub, kind: 'human', role: 'member', display_name: marker })).status).toBe(422);
    // Invites carry ids and roles only; no secret is accepted and clear labels are refused.
    expect((await api(`${base}/invites`, 'POST', alice, { invitee_npub: makeUser().npub, kind: 'human', role: 'member', display_name: marker })).status).toBe(422);
    const invited = await api(`${base}/invites`, 'POST', alice, { invitee_npub: makeUser().npub, kind: 'human', role: 'member' });
    expect(invited.status).toBeLessThan(300);
    expect(await tablesContaining(marker)).toEqual([]);
  });

  test('file roundtrip: only NSSYNC1 blobs at the current epoch are accepted; stored bytes hold no marker', async () => {
    const alice = makeUser(); const bob = makeUser();
    const ws = await createSyncWorkspace(alice);
    await addMember(ws, alice, bob, 'human');
    await shareKeys(ws, alice, bob);
    const fileMarker = `SYNCMARK-FILE-${randomUUID()}`;
    const bytes = Buffer.from(`${fileMarker} file body`, 'utf8');
    const prepPath = `${P}/workspaces/${ws.workspaceId}/storage/prepare`;

    for (const bad of [
      { file_name: 'secret-plan.pdf', content_type: 'application/pdf', size_bytes: bytes.length },
      { file_name: 'nstack-sync.bin', content_type: 'application/octet-stream', metadata: { name: fileMarker } },
      { file_name: 'nstack-sync.bin', content_type: 'application/octet-stream', is_public: true },
      { file_name: 'nstack-sync.bin', content_type: 'application/octet-stream', description: fileMarker },
    ]) {
      expect((await api(prepPath, 'POST', alice, bad)).status).toBe(422);
    }
    const prep = await api(prepPath, 'POST', alice, { file_name: 'nstack-sync.bin', content_type: 'application/octet-stream', size_bytes: bytes.length + 64 });
    expect(prep.status).toBe(201);
    const objectId = prep.json.object_id as string;
    expect(prep.json.upload_url).toBe(`${BASE_URL}/api/v4/storage/${objectId}`);

    // Plaintext, wrong-epoch and truncated uploads are rejected before any byte is stored.
    const put = (data: Uint8Array) => api(`/api/v4/storage/${objectId}`, 'PUT', alice, { base64_data: Buffer.from(data).toString('base64') });
    expect((await put(bytes)).status).toBe(422);
    expect((await put(sealBlob(ws.keys.get(1)!, 3, bytes, { workspaceId: ws.workspaceId, objectId }))).status).toBe(409);
    expect((await put(Buffer.from('NSSYNC1\0'))).status).toBe(422);
    expect((await api(`/api/v4/storage/${objectId}/complete`, 'POST', alice, {})).status).toBeGreaterThanOrEqual(400);

    const blob = sealBlob(ws.keys.get(1)!, 1, bytes, { workspaceId: ws.workspaceId, objectId });
    expect((await put(blob)).status).toBe(200);
    expect((await api(`/api/v4/storage/${objectId}/complete`, 'POST', alice, { sha256_hex: sha256Hex(blob), size_bytes: blob.length })).status).toBe(200);

    // Attach via chat; descriptor lives inside the ciphertext.
    const descriptorName = `SYNCMARK-DESC-${randomUUID()}.txt`;
    const msg = await postMessage(ws, alice, { v: 1, body: 'see file', metadata: { attachments: [{ object_id: objectId, name: descriptorName, mime: 'text/plain', size: bytes.length }] } }, { attachments: [{ storage_object_id: objectId }] });
    expect(msg.res.status).toBe(201);

    // Bob downloads with his own key and decrypts.
    const dl = await app.request(`${BASE_URL}/api/v4/storage/${objectId}/content`, { headers: { Authorization: authHeader(`/api/v4/storage/${objectId}/content`, 'GET', bob.secret) } });
    expect(dl.status).toBe(200);
    const downloaded = Buffer.from(await dl.arrayBuffer());
    expect(downloaded.equals(blob)).toBe(true);
    expect(downloaded.toString('utf8')).not.toContain(fileMarker);
    const bobKeys = await loadKeys(ws, bob);
    const opened = openBlob(bobKeys.keys.get(parseSyncBlobHeader(downloaded).epoch)!, downloaded, { workspaceId: ws.workspaceId, objectId });
    expect(opened.bytes.toString('utf8')).toContain(fileMarker);

    const [obj] = await sql`SELECT file_name, content_type, is_public FROM v4_storage_objects WHERE id = ${objectId}`;
    expect(obj!.file_name).toBe('nstack-sync.bin');
    expect(obj!.is_public).toBe(false);
    expect(await tablesContaining(fileMarker)).toEqual([]);
    expect(await tablesContaining(descriptorName)).toEqual([]);

    // Multipart (would bypass blob validation) is refused.
    const mp = await api(`${P}/workspaces/${ws.workspaceId}/channels/${ws.channelId}/objects/multipart`, 'POST', alice, { size_bytes: 10 });
    expect([404, 409]).toContain(mp.status);

    // After a removal the file prepare is blocked until rotation.
    const bobActor = (await sql`SELECT id FROM flightdeck_pg_actors WHERE npub = ${bob.npub}`)[0]!.id;
    await removeMember(ws, alice, bobActor, bob);
    const blocked = await api(prepPath, 'POST', alice, { file_name: 'nstack-sync.bin', content_type: 'application/octet-stream' });
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe('encryption_rotation_required');
  });
});

describe('legacy regression', () => {
  test('plaintext workspaces still accept plaintext messages and keep body in clear', async () => {
    const owner = makeUser();
    const legacy = await setupFlightDeckPgDevWorkspace({ towerServiceNpub: makeUser().npub, creatorNpub: owner.npub, workspaceName: 'Legacy 2', smokeScopeName: 'Scope', smokeChannelName: 'chat' }, sql);
    const body = `legacy plaintext ${randomUUID()}`;
    const event = finalizeEvent({
      kind: 33358, created_at: Math.floor(Date.now() / 1000),
      tags: [['protocol', 'flightdeck_pg_message_instruction'], ['body_sha256', sha256Hex(body)], ['workspace_id', legacy.workspace_id], ['channel_id', legacy.smoke.channel_id!]],
      content: body,
    }, owner.secret);
    const res = await api(`${P}/workspaces/${legacy.workspace_id}/channels/${legacy.smoke.channel_id}/messages`, 'POST', owner, {
      body, message_signature: { version: 1, signer_npub: owner.npub, body_sha256: sha256Hex(body), nostr_event: event },
    });
    expect(res.status).toBe(201);
    expect(res.json.message.body).toBe(body);
    expect(res.json.message.metadata.sync_enc).toBeUndefined();
    // Docs and threads on a plaintext workspace are not touched by the encryption guard.
    const thread = await api(`${P}/workspaces/${legacy.workspace_id}/channels/${legacy.smoke.channel_id}/threads`, 'POST', owner, { title: 'Legacy thread' });
    expect(thread.status).toBe(201);
    expect(thread.json.thread.title).toBe('Legacy thread');
  });
});
