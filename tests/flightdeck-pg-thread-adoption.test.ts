import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, verifyEvent } from 'nostr-tools';
import { getDb, setDb } from '../src/db';
import { createApp } from '../src/server';
import { splitSqlStatements } from '../src/schema/sql-statements';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';
import { flightDeckPgCapabilities, flightDeckPgWorkspaceCapabilities, listEffectiveFlightDeckPgThreadMessages } from '../src/services/flightdeck-pg-api';
// Explicit task-owned disposable PG only; never use runtime credentials or databases.
const port = Number(process.env.THREAD_ADOPTION_TEST_PORT);
describe.skipIf(!port || port === 5432)('thread adoption signed HTTP + PostgreSQL', () => {
  const conn = { host: '127.0.0.1', port, username: 'postgres', password: 'postgres', onnotice: () => {} };
  const database = `thread_adoption_${process.pid}_${Date.now()}`;
  const keys = Array.from({ length: 4 }, () => generateSecretKey());
  const npubs = keys.map(key => nip19.npubEncode(getPublicKey(key)));
  const appNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));
  // The fixture bot is intentionally unclassified. Production admission is unchanged.
  const app = createApp({ agentCeiling: unclassifiedFixtureCeiling });
  let db: ReturnType<typeof postgres>, previous: ReturnType<typeof postgres>;
  let workspace: string, foreignWorkspace: string, scope: string, channel: string;
  const actors: string[] = [];
  beforeAll(async () => {
    const admin = postgres({ ...conn, database: 'postgres' });
    await admin.unsafe(`CREATE DATABASE ${database}`); await admin.end();
    db = postgres({ ...conn, database }); previous = getDb(); setDb(db);
    for (const stmt of splitSqlStatements(readFileSync(new URL('../src/schema/001_init.sql', import.meta.url), 'utf8'))) await db.unsafe(stmt);
    await ensureRuntimeSchema(db);
    for (let i = 0; i < keys.length; i++) {
      const [a] = await db`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${npubs[i]!},${i === 2 ? 'agent' : 'human'}) RETURNING id`; actors.push(a!.id);
    }
    for (let i = 0; i < 2; i++) {
      const [w] = await db`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name)
        VALUES(${`tower-${i}`},${`workspace-${i}`},${npubs[0]!},${appNpub},'Thread adoption test') RETURNING id`;
      if (i === 0) workspace = w!.id; else foreignWorkspace = w!.id;
      for (const actor of actors.slice(0, 3)) await db`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${w!.id},${actor},'member')`;
    }
    const [s] = await db`INSERT INTO flightdeck_pg_scopes(workspace_id,name,kind) VALUES(${workspace},'Test','project') RETURNING id`; scope = s!.id;
    const [c] = await db`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name) VALUES(${workspace},${scope},'Test') RETURNING id`; channel = c!.id;
    for (const actor of actors.slice(0, 3)) for (const permission of ['channel.read', ...(actor === actors[1] ? [] : ['channel.write'])]) {
      await db`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission)
        VALUES(${workspace},'actor',${actor},'channel',${channel},${permission})`;
    }
  }, 60000);
  afterAll(async () => {
    if (previous) setDb(previous); await db?.end();
    const admin = postgres({ ...conn, database: 'postgres' }); await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`); await admin.end();
  });
  async function message(body = 'First message', targetChannel = channel) {
    const hash = createHash('sha256').update(body).digest('hex');
    const event = finalizeEvent({ kind: 33358, content: body, created_at: Math.floor(Date.now()/1000), tags: [
      ['protocol','flightdeck_pg_message_instruction'],['body_sha256',hash],['workspace_id',workspace],['channel_id',targetChannel],
    ] }, keys[0]!);
    const metadata = { agent_instruction_signature: { version: 1, protocol: 'flightdeck_pg_message_instruction', kind: 33358,
      signer_npub: npubs[0], body_sha256: hash, nostr_event: event }, app_data: { keep: true } };
    const [row] = await db`INSERT INTO flightdeck_pg_messages(workspace_id,scope_id,channel_id,body,metadata,created_by_actor_id,updated_by_actor_id)
      VALUES(${workspace},${scope},${targetChannel},${body},${db.json(metadata as any)},${actors[0]!},${actors[0]!}) RETURNING *`;
    return row!;
  }
  async function stored(id: string) { return (await db`SELECT * FROM flightdeck_pg_messages WHERE id=${id}`)[0]!; }
  async function request(id: string, body?: unknown, actor = 0, targetWorkspace = workspace, rawBody?: string) {
    const method = 'POST';
    const path = `/api/v4/flightdeck-pg/workspaces/${targetWorkspace}/channels/${id}/threads`;
    const raw = rawBody ?? (body === undefined ? '' : JSON.stringify(body));
    const tags = [['u', `http://localhost${path}`], ['method', method]];
    if (body !== undefined) tags.push(['payload', createHash('sha256').update(raw).digest('hex')]);
    const signed = finalizeEvent({ kind: 27235, content: '', created_at: Math.floor(Date.now() / 1000), tags }, keys[actor]!);
    const response = await app.request(path, { method, headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(signed)).toString('base64')}`, 'content-type': 'application/json', 'x-flightdeck-pg-app-npub': appNpub }, body: raw });
    const text = await response.text();
    let json: any; try { json = JSON.parse(text); } catch { json = { error: text }; }
    return { status: response.status, json };
  }
  function adoption(m: any, extra: object = {}) { return { title: 'Conversation', source_message_id: m.id, adopt_source_message: true, source_row_version: m.row_version, ...extra }; }
  test('adopts the existing source atomically into a canonical transcript without changing body or signature', async () => {
    const m = await message(); const result = await request(channel, adoption(m));
    expect(result.status).toBe(201);
    const saved = await stored(m.id);
    expect(saved.thread_id).toBe(result.json.thread.id);
    expect(saved.row_version).toBe(m.row_version + 1);
    expect(saved.body).toBe(m.body); expect(saved.metadata).toEqual(m.metadata);
    expect(verifyEvent(saved.metadata.agent_instruction_signature.nostr_event)).toBe(true);
    expect(saved.created_by_actor_id).toBe(m.created_by_actor_id);
    expect(result.json.message.id).toBe(m.id);
    const transcript = await listEffectiveFlightDeckPgThreadMessages({ workspaceId: workspace, channelId: channel, threadId: saved.thread_id });
    expect(transcript.map(row => row.id)).toEqual([m.id]);
    const events = await db`SELECT entity_type,operation FROM flightdeck_pg_outbox_events WHERE id IN (${result.json.outbox.id},${result.json.message_outbox.id})`;
    expect(events.map(e => e.entity_type).sort()).toEqual(['message', 'thread']);
    expect((await db`SELECT id FROM flightdeck_pg_outbox_events WHERE entity_id=${m.id} AND event_type='flightdeck_pg.message.created'`).length).toBe(0);
  });
  test('stale source version refuses without creating a thread', async () => {
    const m = await message(); const result = await request(channel, adoption(m, { source_row_version: m.row_version + 1 }));
    expect(result.status).toBe(409); expect(result.json.code).toBe('stale_row_version');
    expect((await stored(m.id)).thread_id).toBeNull();
    expect((await db`SELECT id FROM flightdeck_pg_threads WHERE source_message_id=${m.id}`).length).toBe(0);
  });
  test('requires exact source version and rejects cross-channel or missing access', async () => {
    const m = await message();
    expect((await request(channel, { title: 'Conversation', source_message_id: m.id, adopt_source_message: true })).status).toBe(400);
    expect((await request(channel, adoption(m), 1)).status).toBe(403);
    expect((await request(channel, adoption(m), 3)).status).toBe(403);
    expect([400,403,404]).toContain((await request(channel, adoption(m), 0, foreignWorkspace)).status);
    const [other] = await db`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name) VALUES(${workspace},${scope},'Other') RETURNING id`;
    const otherMessage = await message('Another channel', other!.id);
    expect((await request(channel, adoption(otherMessage))).status).toBe(404);
    expect((await stored(m.id)).thread_id).toBeNull();
  });
  test('concurrent adoption and lost-response retry return the same source conversation', async () => {
    const m = await message();
    const results = await Promise.all([request(channel, adoption(m)), request(channel, adoption(m))]);
    expect(results.map(r => r.status).sort()).toEqual([200,201]);
    expect(results[0]!.json.thread.id).toBe(results[1]!.json.thread.id);
    const retry = await request(channel, adoption(m)); expect(retry.status).toBe(200); expect(retry.json.idempotent_replay).toBe(true);
    expect((await db`SELECT id FROM flightdeck_pg_threads WHERE source_message_id=${m.id}`).length).toBe(1);
    expect((await stored(m.id)).row_version).toBe(m.row_version + 1);
  });
  test('capability is advertised before a client can attempt adoption on an older server', () => {
    expect(flightDeckPgCapabilities).toContain('pg_thread_source_adoption_v1');
    expect(flightDeckPgWorkspaceCapabilities).toContain('pg_thread_source_adoption_v1');
  });
  test('encrypted routing, ambiguous legacy references and branches are refused without mutation', async () => {
    const encrypted = await message('Encrypted source');
    await db`UPDATE flightdeck_pg_messages SET metadata=jsonb_build_object('e1',jsonb_build_object('version',1)) WHERE id=${encrypted.id}`;
    expect((await request(channel, adoption(encrypted))).json.code).toBe('encrypted_source_adoption_unsupported');
    expect((await stored(encrypted.id)).thread_id).toBeNull();
    const ambiguous = await message('Ambiguous source');
    for (let i=0; i<2; i++) expect((await request(channel,{ title: 'Source reference', source_message_id: ambiguous.id })).status).toBe(201);
    expect((await request(channel, adoption(ambiguous))).json.code).toBe('source_thread_ambiguous');
    expect((await stored(ambiguous.id)).thread_id).toBeNull();
    const branchSource=await message('Branch reference'); const parent=await request(channel,{title:'Parent'});
    const branch=await request(channel,{title:'Branch reference',source_message_id:branchSource.id});
    await db`UPDATE flightdeck_pg_threads SET parent_thread_id=${parent.json.thread.id}, branch_point_message_id=${branchSource.id} WHERE id=${branch.json.thread.id}`;
    expect((await request(channel,adoption(branchSource))).json.code).toBe('source_thread_ambiguous');
    expect((await stored(branchSource.id)).thread_id).toBeNull();
  });
  test('adopts an unambiguous existing source-only root without replacing its identity or title', async () => {
    const m=await message(); const existing=await request(channel,{title:'Keep original title',source_message_id:m.id});
    const result=await request(channel,adoption(m)); expect(result.status).toBe(201);
    expect(result.json.thread.id).toBe(existing.json.thread.id); expect(result.json.thread.title).toBe('Keep original title');
    expect((await stored(m.id)).thread_id).toBe(existing.json.thread.id);
  });
  test('archived source-reference thread refuses adoption without hiding or changing the active source', async () => {
    const m=await message('Keep active source'); const existing=await request(channel,{title:'Archived source',source_message_id:m.id});
    await db`UPDATE flightdeck_pg_threads SET archived_at=NOW() WHERE id=${existing.json.thread.id}`;
    const result=await request(channel,adoption(m)); expect(result.status).toBe(409); expect(result.json.code).toBe('source_thread_unavailable');
    expect((await stored(m.id)).thread_id).toBeNull(); expect((await stored(m.id)).row_version).toBe(m.row_version);
    expect((await db`SELECT id FROM flightdeck_pg_threads WHERE source_message_id=${m.id}`).length).toBe(1);
  });
  test('outbox failure rolls back source routing, new thread and audit together', async () => {
    const m=await message('Rollback source');
    await db.unsafe(`CREATE FUNCTION reject_adoption_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.event_type='flightdeck_pg.message.updated' AND NEW.payload->>'source_adopted'='true' THEN RAISE EXCEPTION 'test adoption rollback'; END IF;
      RETURN NEW; END $$`);
    await db.unsafe('CREATE TRIGGER reject_adoption_outbox BEFORE INSERT ON flightdeck_pg_outbox_events FOR EACH ROW EXECUTE FUNCTION reject_adoption_outbox()');
    try {
      expect((await request(channel,adoption(m))).status).toBe(500);
      expect((await stored(m.id)).thread_id).toBeNull(); expect((await stored(m.id)).row_version).toBe(m.row_version);
      expect((await db`SELECT id FROM flightdeck_pg_threads WHERE source_message_id=${m.id}`).length).toBe(0);
      expect((await db`SELECT id FROM flightdeck_pg_audit_events WHERE metadata->>'source_message_id'=${m.id}`).length).toBe(0);
    } finally {
      await db.unsafe('DROP TRIGGER reject_adoption_outbox ON flightdeck_pg_outbox_events');
      await db.unsafe('DROP FUNCTION reject_adoption_outbox()');
    }
  });
  test('never reparents an existing reply and leaves legacy source-only operation unchanged', async () => {
    const root = await message(); const initial = await request(channel, adoption(root));
    const reply = await message('Reply');
    await db`UPDATE flightdeck_pg_messages SET thread_id=${initial.json.thread.id} WHERE id=${reply.id}`;
    const result = await request(channel, adoption(reply)); expect(result.status).toBe(409); expect(result.json.code).toBe('source_message_already_threaded');
    expect((await stored(reply.id)).thread_id).toBe(initial.json.thread.id);
    const legacy = await message('Legacy'); const sourceOnly = await request(channel, { title: 'Legacy source reference', source_message_id: legacy.id });
    expect(sourceOnly.status).toBe(201); expect((await stored(legacy.id)).thread_id).toBeNull();
  });
});
