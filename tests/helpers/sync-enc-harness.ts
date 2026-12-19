import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import postgres from 'postgres';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { closeDb, setDb } from '../../src/db';
import { ensureRuntimeSchema } from '../../src/schema/ensure-runtime-schema';
import { createApp } from '../../src/server';
import { clearWsKeyCacheForTests } from '../../src/services/user-workspace-keys';
import { enableInMemoryStorageForTest, resetInMemoryStorageForTest } from '../../src/services/storage';
import {
  randomWorkspaceKey, sealBlob, sealEnvelope, syncPairContext, syncRecordContext, syncSignedBody, unwrapWorkspaceKey, wrapWorkspaceKey,
  type SyncEncType, type SyncEnvelope,
} from '../../src/crypto/sync-encryption';

// Shared harness for sync-encryption tests: a throwaway database, the real Hono app and NIP-98 signed requests.

export const BASE_URL = 'http://127.0.0.1:47998';
export const P = '/api/v4/flightdeck-pg';
const DB_HOST = process.env.DB_HOST || '127.0.0.1';
const DB_PORT = parseInt(process.env.DB_PORT || '', 10);
const DB_USER = process.env.DB_USER || 'postgres';
const DB_PASSWORD = process.env.DB_PASSWORD;

export let sql: ReturnType<typeof postgres>;
export let app: ReturnType<typeof createApp>;
let dbName = '';

export type TestUser = { secret: Uint8Array; pubkeyHex: string; npub: string };
export const makeUser = (): TestUser => {
  const secret = generateSecretKey();
  const pubkeyHex = getPublicKey(secret);
  return { secret, pubkeyHex, npub: nip19.npubEncode(pubkeyHex) };
};
export const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

function admin() {
  return postgres({ host: DB_HOST, port: DB_PORT, database: 'postgres', username: DB_USER, ...(DB_PASSWORD ? { password: DB_PASSWORD } : {}) });
}

export async function setupHarness(prefix: string) {
  if (!Number.isFinite(DB_PORT)) throw new Error('DB_PORT must name a disposable test Postgres');
  dbName = `${prefix}_${process.pid}_${Date.now()}`;
  const a = admin();
  try { await a.unsafe(`CREATE DATABASE ${dbName}`); } finally { await a.end(); }
  sql = postgres({ host: DB_HOST, port: DB_PORT, database: dbName, username: DB_USER, ...(DB_PASSWORD ? { password: DB_PASSWORD } : {}), onnotice: () => undefined });
  await sql.unsafe(readFileSync(join(import.meta.dir, '../../src/schema/001_init.sql'), 'utf8'));
  await ensureRuntimeSchema(sql);
  setDb(sql);
  clearWsKeyCacheForTests();
  enableInMemoryStorageForTest();
  app = createApp();
}

export async function teardownHarness() {
  resetInMemoryStorageForTest();
  clearWsKeyCacheForTests();
  await closeDb();
  const a = admin();
  try {
    await a.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
    await a.unsafe(`DROP DATABASE IF EXISTS ${dbName}`);
  } finally { await a.end(); }
}

export function authHeader(path: string, method: string, secret: Uint8Array, rawBody?: string) {
  const tags: string[][] = [['u', `${BASE_URL}${path}`], ['method', method.toUpperCase()]];
  if (path.includes('/agent-notifications')) tags.push(['nonce', randomUUID()]);
  if (['POST', 'PUT', 'PATCH'].includes(method.toUpperCase())) tags.push(['payload', sha256Hex(rawBody ?? '')]);
  const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: '' }, secret);
  return `Nostr ${Buffer.from(JSON.stringify(event), 'utf8').toString('base64')}`;
}

export async function api(path: string, method: string, user: TestUser, body?: unknown) {
  const rawBody = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = { Authorization: authHeader(path, method, user.secret, rawBody) };
  if (rawBody !== undefined) headers['Content-Type'] = 'application/json';
  const res = await app.request(`${BASE_URL}${path}`, { method, headers, body: rawBody });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

export type Ws = { workspaceId: string; channelId: string; scopeId: string; groups: Record<string, string>; keys: Map<number, Buffer> };

export async function createSyncWorkspace(owner: TestUser): Promise<Ws> {
  const workspaceId = randomUUID();
  const key = randomWorkspaceKey();
  const res = await api(`${P}/workspaces/sync-encrypted`, 'POST', owner, {
    workspace_id: workspaceId, name: 'Workspace 1', initial_scope_name: 'General', initial_channel_name: 'general',
    keys: [{ npub: owner.npub, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: owner.secret, recipientNpub: owner.npub, workspaceId, epoch: 1, key }) }],
  });
  if (res.status !== 201) throw new Error(`workspace create failed ${res.status} ${res.text}`);
  return { workspaceId, channelId: res.json.initial_channel_id, scopeId: res.json.initial_scope_id, groups: res.json.groups, keys: new Map([[1, key]]) };
}

export async function addMember(ws: Ws, owner: TestUser, member: TestUser, kind: 'human' | 'agent') {
  const added = await api(`${P}/workspaces/${ws.workspaceId}/members`, 'POST', owner, { npub: member.npub, kind, role: 'member' });
  if (added.status !== 201) throw new Error(`add member failed ${added.status} ${added.text}`);
  const group = kind === 'agent' ? ws.groups.Agents : ws.groups.People;
  const [membership] = await sql`SELECT 1 FROM flightdeck_pg_group_memberships
    WHERE workspace_id=${ws.workspaceId} AND group_id=${group} AND actor_id=${added.json.actor.actor_id}`;
  if (!membership) throw new Error('Missing automatic group membership');
  return added.json.actor.actor_id as string;
}

export async function shareKeys(ws: Ws, from: TestUser, to: TestUser, epochs?: number[]) {
  for (const epoch of epochs ?? [...ws.keys.keys()]) {
    const res = await api(`${P}/workspaces/${ws.workspaceId}/sync-encryption/keys`, 'POST', from, {
      epoch, keys: [{ npub: to.npub, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: from.secret, recipientNpub: to.npub, workspaceId: ws.workspaceId, epoch, key: ws.keys.get(epoch)! }) }],
    });
    if (res.status !== 200) throw new Error(`share keys failed ${res.status} ${res.text}`);
  }
}

export async function loadKeys(ws: Ws, user: TestUser) {
  const state = await api(`${P}/workspaces/${ws.workspaceId}/sync-encryption`, 'GET', user);
  const out = new Map<number, Buffer>();
  for (const entry of state.json.my_keys) {
    out.set(entry.epoch, unwrapWorkspaceKey({ recipientSecretKey: user.secret, wrapperNpub: entry.wrapper_npub, workspaceId: ws.workspaceId, epoch: entry.epoch, wrappedKey: entry.wrapped_key }));
  }
  return { state: state.json, keys: out };
}

export function seal(ws: Ws, epoch: number, type: SyncEncType, context: string, plaintext: object): SyncEnvelope {
  return sealEnvelope(ws.keys.get(epoch)!, epoch, Buffer.from(JSON.stringify(plaintext), 'utf8'), { workspaceId: ws.workspaceId, type, context });
}
export const recordCtx = (ws: Ws, id: string) => syncRecordContext(ws.channelId, id);
export const pairCtx = syncPairContext;

export function messageSignature(user: TestUser, input: { workspaceId: string; channelId: string; envelope: SyncEnvelope }) {
  const body = syncSignedBody(input.envelope);
  const tags = [['protocol', 'flightdeck_pg_message_instruction'], ['body_sha256', sha256Hex(body)], ['workspace_id', input.workspaceId], ['channel_id', input.channelId]];
  const event = finalizeEvent({ kind: 33358, created_at: Math.floor(Date.now() / 1000), tags, content: body }, user.secret);
  return { version: 1, signer_npub: user.npub, body_sha256: sha256Hex(body), nostr_event: event };
}

/** Prepare, seal, upload and complete one encrypted storage object. Returns its id and the stored blob. */
export async function uploadSyncBlob(ws: Ws, user: TestUser, bytes: Uint8Array, epoch = 1) {
  const prep = await api(`${P}/workspaces/${ws.workspaceId}/storage/prepare`, 'POST', user, { file_name: 'nstack-sync.bin', content_type: 'application/octet-stream', size_bytes: bytes.length + 64 });
  if (prep.status !== 201) throw new Error(`prepare failed ${prep.status} ${prep.text}`);
  const objectId = prep.json.object_id as string;
  const blob = sealBlob(ws.keys.get(epoch)!, epoch, bytes, { workspaceId: ws.workspaceId, objectId });
  const put = await api(`/api/v4/storage/${objectId}`, 'PUT', user, { base64_data: blob.toString('base64') });
  if (put.status !== 200) throw new Error(`upload failed ${put.status} ${put.text}`);
  const done = await api(`/api/v4/storage/${objectId}/complete`, 'POST', user, { sha256_hex: sha256Hex(blob), size_bytes: blob.length });
  if (done.status !== 200) throw new Error(`complete failed ${done.status} ${done.text}`);
  return { objectId, blob };
}

/** Every public base table whose rows (cast to text) contain the marker. */
export async function tablesContaining(marker: string): Promise<string[]> {
  const pattern = `%${marker}%`;
  const rows = await sql<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      AND (xpath('/row/c/text()', query_to_xml(
        format('SELECT count(*) AS c FROM %I t WHERE t::text LIKE %L', table_name, ${pattern}::text), false, true, '')))[1]::text::int > 0
    ORDER BY table_name`;
  return rows.map((row) => row.table_name);
}
export { randomUUID };

export async function readStreamFor(path: string, user: TestUser, during: () => Promise<void>, settleMs: number) {
  const controller = new AbortController();
  const res = await app.request(`${BASE_URL}${path}`, { headers: { Authorization: authHeader(path, 'GET', user.secret) }, signal: controller.signal });
  if (res.status !== 200) throw new Error(`stream status ${res.status}`);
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
