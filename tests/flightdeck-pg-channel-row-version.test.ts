import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import postgres from 'postgres';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { config } from '../src/config';
import { closeDb, setDb } from '../src/db';
import { createApp } from '../src/server';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { splitSqlStatements } from '../src/schema/sql-statements';

const TEST_DB = process.env.TEST_DB_NAME || 'coworker_v4_test_channel_row_version';
const APP_NPUB = 'npub1channelrowversiontestapp';

let sql: ReturnType<typeof postgres>;
let app: ReturnType<typeof createApp>;

const ownerSecret = new Uint8Array(32).fill(71);
const strangerSecret = new Uint8Array(32).fill(72);
const OWNER_NPUB = nip19.npubEncode(getPublicKey(ownerSecret));
const STRANGER_NPUB = nip19.npubEncode(getPublicKey(strangerSecret));
const ORIGINAL_ADMIN_NPUB = config.adminNpub;

const sha256Hex = (input: string) => createHash('sha256').update(input).digest('hex');

async function requestJson(path: string, method: string, secret: Uint8Array, body?: unknown) {
  const tags = [['u', `http://localhost${path}`], ['method', method]];
  if (body !== undefined) tags.push(['payload', sha256Hex(JSON.stringify(body))]);
  const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: '' }, secret);
  const res = await app.request(path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Authorization: `Nostr ${Buffer.from(JSON.stringify(event), 'utf8').toString('base64')}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { res, json: await res.json() as any };
}

beforeAll(async () => {
  const conn = {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    username: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
  const admin = postgres({ ...conn, database: 'postgres' });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.unsafe(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }
  sql = postgres({ ...conn, database: TEST_DB, max: 20 });
  setDb(sql);
  const dir = dirname(fileURLToPath(import.meta.url));
  for (const statement of splitSqlStatements(readFileSync(join(dir, '../src/schema/001_init.sql'), 'utf8'))) await sql.unsafe(statement);
  await sql.unsafe(readFileSync(join(dir, '../src/schema/notifications-v1.sql'), 'utf8'));
  await sql.unsafe(readFileSync(join(dir, '../src/schema/agent-notifications-v1.sql'), 'utf8'));
  await ensureRuntimeSchema(sql);
  config.adminNpub = OWNER_NPUB;
  app = createApp();
});

afterAll(async () => {
  config.adminNpub = ORIGINAL_ADMIN_NPUB;
  await closeDb();
});

async function fixture() {
  const [owner] = await sql<{ id: string }[]>`
    INSERT INTO flightdeck_pg_actors (npub, kind, display_name) VALUES (${OWNER_NPUB}, 'human', 'Owner')
    ON CONFLICT (npub) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`;
  const [stranger] = await sql<{ id: string }[]>`
    INSERT INTO flightdeck_pg_actors (npub, kind, display_name) VALUES (${STRANGER_NPUB}, 'human', 'Stranger')
    ON CONFLICT (npub) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`;
  const [workspace] = await sql<{ id: string }[]>`
    INSERT INTO flightdeck_pg_workspaces (tower_service_npub, workspace_service_npub, workspace_owner_npub, app_npub, name, created_by_actor_id)
    VALUES ('npub1towerchannelrv', ${`ws-${randomUUID()}`}, ${OWNER_NPUB}, ${APP_NPUB}, 'Row version', ${owner.id}) RETURNING id`;
  await sql`
    INSERT INTO flightdeck_pg_workspace_memberships (workspace_id, actor_id, role, created_by_actor_id)
    VALUES (${workspace.id}, ${owner.id}, 'owner', ${owner.id}), (${workspace.id}, ${stranger.id}, 'member', ${owner.id})`;
  for (const permission of ['workspace.read', 'workspace.manage', 'scope.create']) {
    await sql`INSERT INTO flightdeck_pg_permission_grants (workspace_id, principal_type, principal_actor_id, resource_type, permission, created_by_actor_id)
      VALUES (${workspace.id}, 'actor', ${owner.id}, 'workspace', ${permission}, ${owner.id})`;
  }
  await sql`INSERT INTO flightdeck_pg_permission_grants (workspace_id, principal_type, principal_actor_id, resource_type, permission, created_by_actor_id)
    VALUES (${workspace.id}, 'actor', ${stranger.id}, 'workspace', 'workspace.read', ${owner.id})`;
  const base = `/api/v4/flightdeck-pg/workspaces/${workspace.id}`;
  const scope = await requestJson(`${base}/scopes`, 'POST', ownerSecret, { name: 'Inbox scope', kind: 'project' });
  expect(scope.res.status).toBe(201);
  const created = await requestJson(`${base}/scopes/${scope.json.scope.id}/channels`, 'POST', ownerSecret, {
    name: `Inbox ${randomUUID().slice(0, 8)}`,
    kind: 'channel',
    metadata: { agent_chat: { enabled: true, context_prompt: '', activation: 'mention_then_continue' } },
  });
  expect(created.res.status).toBe(201);
  const channelId = created.json.channel.id as string;
  return { workspaceId: workspace.id, scopeId: scope.json.scope.id as string, channelId, path: `${base}/channels/${channelId}`, created: created.json.channel, strangerId: stranger.id };
}

const rowVersion = async (channelId: string) => Number((await sql`SELECT row_version FROM flightdeck_pg_channels WHERE id = ${channelId}`)[0].row_version);

describe('channel row_version and conditional PATCH', () => {
  test('serializes a genuine version that every write path bumps monotonically', async () => {
    const f = await fixture();
    expect(f.created.row_version).toBe(1);
    const read = await requestJson(f.path, 'GET', ownerSecret);
    expect(read.json.channel.row_version).toBe(1);
    expect(read.json.concurrency).toEqual({ conditional_patch: 'expected_row_version' });

    const seen = [1];
    const renamed = await requestJson(f.path, 'PATCH', ownerSecret, { name: `Renamed ${randomUUID().slice(0, 6)}` });
    expect(renamed.res.status).toBe(200);
    expect(renamed.json.concurrency).toEqual({ conditional_patch: 'expected_row_version' });
    seen.push(renamed.json.channel.row_version);
    const meta = await requestJson(f.path, 'PATCH', ownerSecret, { metadata: { note: 'x' } });
    seen.push(meta.json.channel.row_version);
    // Non-PATCH writers: direct SQL (identity rotation, repair migrations) and the archive path.
    await sql`UPDATE flightdeck_pg_channels SET participant_npubs = NULL, updated_at = NOW() WHERE id = ${f.channelId}`;
    seen.push(await rowVersion(f.channelId));
    await sql`UPDATE flightdeck_pg_channels SET scope_id = scope_id WHERE id = ${f.channelId}`;
    seen.push(await rowVersion(f.channelId));
    await sql`UPDATE flightdeck_pg_channels SET archived_at = NOW() WHERE id = ${f.channelId}`;
    seen.push(await rowVersion(f.channelId));
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
    const reread = await requestJson(f.path, 'GET', ownerSecret);
    expect(reread.res.status).toBe(404); // archived channels stay hidden
  });

  test('conditional PATCH applies on a matching version and returns a precise 409 when stale', async () => {
    const f = await fixture();
    const ok = await requestJson(f.path, 'PATCH', ownerSecret, { expected_row_version: 1, metadata: { a: 1 } });
    expect(ok.res.status).toBe(200);
    expect(ok.json.channel.row_version).toBe(2);
    expect(ok.json.channel.metadata.a).toBe(1);

    const stale = await requestJson(f.path, 'PATCH', ownerSecret, { expected_row_version: 1, metadata: { a: 2 } });
    expect(stale.res.status).toBe(409);
    expect(stale.json.error).toMatchObject({ code: 'channel_version_conflict', expected_row_version: 1, current_row_version: 2 });
    const after = await requestJson(f.path, 'GET', ownerSecret);
    expect(after.json.channel.metadata.a).toBe(1); // unchanged
    expect(after.json.channel.row_version).toBe(2); // a rejected write does not bump
    expect(await rowVersion(f.channelId)).toBe(2);
  });

  test('without expected_row_version the PATCH stays backwards compatible', async () => {
    const f = await fixture();
    const first = await requestJson(f.path, 'PATCH', ownerSecret, { description: 'one' });
    const second = await requestJson(f.path, 'PATCH', ownerSecret, { description: 'two' });
    expect([first.res.status, second.res.status]).toEqual([200, 200]);
    expect(second.json.channel.row_version).toBe(3);
    expect(second.json.channel.description).toBe('two');
  });

  test('rejects malformed expected_row_version without writing', async () => {
    const f = await fixture();
    for (const bad of [0, -1, 1.5, '1', null, true]) {
      const r = await requestJson(f.path, 'PATCH', ownerSecret, { expected_row_version: bad, description: 'bad' });
      expect(r.res.status).toBe(400);
    }
    expect(await rowVersion(f.channelId)).toBe(1);
  });

  test('ACL unchanged: a caller without channel.manage is denied before any version check or write', async () => {
    const f = await fixture();
    const denied = await requestJson(f.path, 'PATCH', strangerSecret, { expected_row_version: 1, description: 'nope' });
    expect(denied.res.status).toBe(403);
    const deniedStale = await requestJson(f.path, 'PATCH', strangerSecret, { expected_row_version: 99, description: 'nope' });
    expect(deniedStale.res.status).toBe(403); // no version oracle for unauthorized callers
    expect(await rowVersion(f.channelId)).toBe(1);
  });

  test('concurrent conditional PATCHes at one version: exactly one wins, the rest conflict', async () => {
    const f = await fixture();
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      requestJson(f.path, 'PATCH', ownerSecret, { expected_row_version: 1, metadata: { [`k${i}`]: i } })));
    const statuses = results.map((r) => r.res.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(9);
    for (const loser of results.filter((r) => r.res.status === 409)) {
      expect(loser.json.error.code).toBe('channel_version_conflict');
      expect(loser.json.error.current_row_version).toBe(2);
    }
    const winner = results.find((r) => r.res.status === 200)!;
    const final = (await requestJson(f.path, 'GET', ownerSecret)).json.channel;
    expect(final.row_version).toBe(2);
    const keys = Object.keys(final.metadata).filter((k) => /^k\d+$/.test(k));
    expect(keys).toEqual(Object.keys(winner.json.channel.metadata).filter((k) => /^k\d+$/.test(k)));
    expect(keys).toHaveLength(1); // only the winner's key landed
  });

  test('concurrent unconditional PATCHes serialize: no lost metadata merge and a version per write', async () => {
    const f = await fixture();
    const n = 40;
    const results = await Promise.all(Array.from({ length: n }, (_, i) =>
      requestJson(f.path, 'PATCH', ownerSecret, { metadata: { [`m${i}`]: i } })));
    expect(results.every((r) => r.res.status === 200)).toBe(true);
    const final = (await requestJson(f.path, 'GET', ownerSecret)).json.channel;
    for (let i = 0; i < n; i += 1) expect(final.metadata[`m${i}`]).toBe(i);
    expect(final.row_version).toBe(1 + n);
    expect(new Set(results.map((r) => r.json.channel.row_version)).size).toBe(n); // every write saw a distinct version
  });

  test('default repair cannot overwrite a concurrent owner edit', async () => {
    const f = await fixture();
    const read = (await requestJson(f.path, 'GET', ownerSecret)).json.channel;
    expect(read.metadata.agent_chat.context_prompt).toBe('');
    // Owner saves a prompt between the repair's read and its write.
    const edit = await requestJson(f.path, 'PATCH', ownerSecret, { metadata: { agent_chat: { enabled: true, context_prompt: 'Owner wrote this', activation: 'mention_then_continue' } } });
    expect(edit.res.status).toBe(200);
    const repair = await requestJson(f.path, 'PATCH', ownerSecret, {
      expected_row_version: read.row_version,
      metadata: { agent_chat: { enabled: true, context_prompt: 'Default text', activation: 'mention_then_continue' } },
    });
    expect(repair.res.status).toBe(409);
    const final = (await requestJson(f.path, 'GET', ownerSecret)).json.channel;
    expect(final.metadata.agent_chat.context_prompt).toBe('Owner wrote this');
  });

  test('the migration is idempotent and preserves versions on rerun', async () => {
    const f = await fixture();
    await requestJson(f.path, 'PATCH', ownerSecret, { description: 'bump' });
    const before = await rowVersion(f.channelId);
    await ensureRuntimeSchema(sql);
    expect(await rowVersion(f.channelId)).toBe(before);
  });
});
