import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { nip19 } from 'nostr-tools';
import { setupFlightDeckPgDevWorkspace } from '../src/services/flightdeck-pg-setup';
import { copyWorkspace, rollbackWorkspaceCopy, type BlobStore, type CopyOptions } from '../src/workspace-copy/engine';

// Needs a disposable Postgres server: WORKSPACE_COPY_TEST_PORT=<port> (superuser postgres/postgres). Two databases are created
// on it; the source database is only ever read by the copy.
const PORT = process.env.WORKSPACE_COPY_TEST_PORT;
const suite = PORT ? describe : describe.skip;
const npub = (label: string) => nip19.npubEncode(createHash('sha256').update(label).digest('hex'));
const OWNER = npub('copy-owner');
const OTHER = npub('copy-other-member');
const AGENT = npub('copy-agent');
const url = (db: string) => `postgres://postgres:postgres@127.0.0.1:${PORT}/${db}`;
const DBS = { src: 'wc_test_src', dst: 'wc_test_dst' };

let admin: ReturnType<typeof postgres>;
let src: ReturnType<typeof postgres>;
let dst: ReturnType<typeof postgres>;
let srcWorkspace: string;
let scopeId: string;
let channelId: string;
let ownerActor: string;
let otherActor: string;
let agentActor: string;
let installationId: string;

function memoryBlobs(files = new Map<string, Uint8Array>()): BlobStore & { files: Map<string, Uint8Array> } {
  return {
    files,
    async stat(path) { const f = files.get(path); return f ? { size: f.byteLength } : null; },
    async read(path) { return files.get(path) ?? null; },
    async write(path, bytes) { files.set(path, new Uint8Array(bytes)); },
    async delete(path) { files.delete(path); },
  };
}
const sourceBlobs = memoryBlobs();

async function migrate(db: string) {
  const proc = Bun.spawn(['bun', 'run', 'src/schema/run-migrations.ts'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, DB_HOST: '127.0.0.1', DB_PORT: String(PORT), DB_USER: 'postgres', DB_PASSWORD: 'postgres', DB_NAME: db },
    stdout: 'pipe', stderr: 'pipe',
  });
  if ((await proc.exited) !== 0) throw new Error(`migration failed: ${await new Response(proc.stderr).text()}`);
}

async function putObject(sha: string, bytes: Uint8Array, name: string, contentType = 'application/octet-stream') {
  const id = crypto.randomUUID();
  const path = `v4/${OWNER}/${id}-${name}`;
  sourceBlobs.files.set(path, bytes);
  await src`INSERT INTO v4_storage_objects (id, owner_npub, created_by_npub, file_name, content_type, size_bytes, sha256_hex, storage_path, completed_at, pg_workspace_id)
    VALUES (${id}, ${OWNER}, ${OWNER}, ${name}, ${contentType}, ${bytes.byteLength}, ${sha}, ${path}, now(), ${srcWorkspace})`;
  return id;
}
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function seed() {
  const setup = await setupFlightDeckPgDevWorkspace({
    creatorNpub: OWNER, workspaceOwnerNpub: OWNER, workspaceName: 'Home', towerServiceNpub: npub('copy-tower'), appNpub: npub('copy-app'), channelNames: ['General', 'Plans'],
    smokeScopeName: 'Work', secondActorNpub: AGENT, secondActorDisplayName: 'Agent', secondActorKind: 'agent',
    secondActorRole: 'agent', secondActorGroupName: 'Agents',
  }, src as never);
  srcWorkspace = setup.workspace_id;
  [{ id: ownerActor }] = await src`SELECT id FROM flightdeck_pg_actors WHERE npub = ${OWNER}`;
  [{ id: agentActor }] = await src`SELECT id FROM flightdeck_pg_actors WHERE npub = ${AGENT}`;
  await src`INSERT INTO flightdeck_pg_actors (npub, kind, display_name) VALUES (${OTHER}, 'human', 'Other')`;
  [{ id: otherActor }] = await src`SELECT id FROM flightdeck_pg_actors WHERE npub = ${OTHER}`;
  await src`INSERT INTO flightdeck_pg_workspace_memberships (workspace_id, actor_id, role, created_by_actor_id) VALUES (${srcWorkspace}, ${otherActor}, 'member', ${ownerActor})`;
  [{ id: channelId, scope_id: scopeId }] = await src`SELECT id, scope_id FROM flightdeck_pg_channels WHERE workspace_id = ${srcWorkspace} AND name = 'General' LIMIT 1`;

  const [thread] = await src`INSERT INTO flightdeck_pg_threads (workspace_id, scope_id, channel_id, title, created_by_actor_id, updated_by_actor_id)
    VALUES (${srcWorkspace}, ${scopeId}, ${channelId}, 'Moving', ${ownerActor}, ${ownerActor}) RETURNING id`;
  const [task] = await src`INSERT INTO flightdeck_pg_tasks (workspace_id, scope_id, channel_id, title, created_by_actor_id, updated_by_actor_id, attention)
    VALUES (${srcWorkspace}, ${scopeId}, ${channelId}, 'Plan the move', ${ownerActor}, ${ownerActor}, '{}'::jsonb) RETURNING id`;
  const [comment] = await src`INSERT INTO flightdeck_pg_task_comments (workspace_id, scope_id, channel_id, task_id, body, created_by_actor_id, updated_by_actor_id)
    VALUES (${srcWorkspace}, ${scopeId}, ${channelId}, ${task.id}, ${'see task ' + task.id}, ${ownerActor}, ${ownerActor}) RETURNING id`;
  await src`UPDATE flightdeck_pg_tasks SET attention = ${src.json({ comment_activity_versions: { [comment.id]: 3 } })} WHERE id = ${task.id}`;
  // Legacy history the single-assignee guard (and its partial unique index) post-date: two active assignees, no primary.
  await src.unsafe(`DROP INDEX IF EXISTS idx_fd_task_single_assignee`);
  await src.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`INSERT INTO flightdeck_pg_task_assignments (workspace_id, scope_id, channel_id, task_id, actor_id, created_by_actor_id, updated_by_actor_id)
      VALUES (${srcWorkspace}, ${scopeId}, ${channelId}, ${task.id}, ${ownerActor}, ${ownerActor}, ${ownerActor}),
             (${srcWorkspace}, ${scopeId}, ${channelId}, ${task.id}, ${agentActor}, ${ownerActor}, ${ownerActor})`;
  });
  await src`INSERT INTO flightdeck_pg_messages (workspace_id, scope_id, channel_id, thread_id, body, created_by_actor_id, updated_by_actor_id)
    VALUES (${srcWorkspace}, ${scopeId}, ${channelId}, ${thread.id}, ${'open @[Task](mention:task:' + task.id + ')'}, ${ownerActor}, ${ownerActor})`;
  const signed = { agent_instruction_signature: { kind: 33358, nostr_event: { id: 'a'.repeat(64), sig: 'b'.repeat(128), kind: 33358, pubkey: 'c'.repeat(64), content: 'x', created_at: 1,
    tags: [['workspace_id', srcWorkspace], ['channel_id', channelId], ['thread_id', thread.id]] } } };
  await src`INSERT INTO flightdeck_pg_messages (workspace_id, scope_id, channel_id, thread_id, body, created_by_actor_id, updated_by_actor_id, metadata)
    VALUES (${srcWorkspace}, ${scopeId}, ${channelId}, ${thread.id}, ${'signed ' + task.id}, ${agentActor}, ${agentActor}, ${src.json(signed)})`;

  // Personal wapp pointing at an installation row (global, no workspace_id) and a reader subscription with an item state:
  // both are customer data that must survive the copy (installation metadata inert, no publishing grant or fetcher).
  const [installation] = await src`INSERT INTO flightdeck_pg_wapp_installations (wapp_installation_id, app_id, publisher_npub, owner_npub, display_name)
    VALUES ('inst-copy-1', 'app-copy-1', ${OWNER}, ${OWNER}, 'Copied app') RETURNING id`;
  installationId = installation.id;
  await src`INSERT INTO flightdeck_pg_personal_wapps (workspace_id, owner_actor_id, scope_id, channel_id, title, launch_url, wapp_installation_id, created_by_actor_id, updated_by_actor_id)
    VALUES (${srcWorkspace}, ${ownerActor}, ${scopeId}, ${channelId}, 'Mini app', 'https://app.example.invalid/', ${installationId}, ${ownerActor}, ${ownerActor})`;
  const [feed] = await src`INSERT INTO flightdeck_pg_feed_subscriptions (workspace_id, reader_actor_id, source, source_key, title)
    VALUES (${srcWorkspace}, ${ownerActor}, ${src.json({ kind: 'public', format: 'rss', url: 'https://feed.example.invalid/rss' })}, ${src.json(['public', 'https://feed.example.invalid/rss'])}, 'News') RETURNING id`;
  await src`INSERT INTO flightdeck_pg_feed_item_states (workspace_id, reader_actor_id, subscription_id, item_id, read, saved)
    VALUES (${srcWorkspace}, ${ownerActor}, ${feed.id}, 'item-1', true, true)`;

  const docBytes = new TextEncoder().encode(JSON.stringify({ mention: `doc ${task.id}` }));
  const docObject = await putObject(sha256(docBytes), docBytes, 'doc.json', 'application/vnd.wingman.flightdeck.document-content+json');
  const [doc] = await src`INSERT INTO flightdeck_pg_docs (workspace_id, scope_id, channel_id, storage_object_id, title, created_by_actor_id, updated_by_actor_id)
    VALUES (${srcWorkspace}, ${scopeId}, ${channelId}, ${docObject}, 'Plan', ${ownerActor}, ${ownerActor}) RETURNING id`;
  await src`INSERT INTO flightdeck_pg_doc_versions (workspace_id, doc_id, row_version, scope_id, channel_id, storage_object_id, title, actor_id)
    VALUES (${srcWorkspace}, ${doc.id}, 1, ${scopeId}, ${channelId}, ${docObject}, 'Plan', ${ownerActor})`;
  const fileBytes = crypto.getRandomValues(new Uint8Array(4096));
  const fileObject = await putObject(sha256(fileBytes), fileBytes, 'photo.bin');
  const [file] = await src`INSERT INTO flightdeck_pg_files (workspace_id, scope_id, channel_id, storage_object_id, created_by_actor_id, updated_by_actor_id)
    VALUES (${srcWorkspace}, ${scopeId}, ${channelId}, ${fileObject}, ${ownerActor}, ${ownerActor}) RETURNING id`;
  await src`INSERT INTO flightdeck_pg_file_versions (workspace_id, file_id, version_number, storage_object_id, created_by_actor_id)
    VALUES (${srcWorkspace}, ${file.id}, 1, ${fileObject}, ${ownerActor})`;
}

/** Order-independent digest of every row of every table the copy must never modify in the source database. */
async function sourceDigest() {
  const tables = await src`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`;
  const parts: string[] = [];
  for (const { tablename } of tables) {
    const [row] = await src.unsafe(`SELECT count(*)::text || ':' || coalesce(sum(hashtextextended(t::text, 0))::text, '0') AS d FROM "${tablename}" t`);
    parts.push(`${tablename}=${row.d}`);
  }
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

const options = (extra: Partial<CopyOptions> = {}): CopyOptions => ({
  sourceWorkspaceId: srcWorkspace, destName: 'Winns', sourceBlobs, targetBlobs: targetBlobs, ...extra,
});
let targetBlobs = memoryBlobs();

suite('workspace copy', () => {
  beforeAll(async () => {
    admin = postgres(url('postgres'), { max: 1, onnotice: () => {} });
    for (const db of Object.values(DBS)) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${db}`);
      await admin.unsafe(`CREATE DATABASE ${db}`);
      await migrate(db);
    }
    src = postgres(url(DBS.src), { max: 4, onnotice: () => {} });
    dst = postgres(url(DBS.dst), { max: 4, onnotice: () => {} });
    await seed();
  }, 120_000);

  afterAll(async () => {
    await src?.end(); await dst?.end();
    for (const db of Object.values(DBS)) await admin?.unsafe(`DROP DATABASE IF EXISTS ${db}`);
    await admin?.end();
  });

  test('dry run verifies everything and leaves the destination untouched', async () => {
    const before = await sourceDigest();
    const report = await copyWorkspace(src, dst, options({ dryRun: true }));
    expect(report.failures).toEqual([]);
    expect(report.dry_run).toBe(true);
    expect((await dst`SELECT count(*)::int AS n FROM flightdeck_pg_workspaces`)[0].n).toBe(0);
    expect(targetBlobs.files.size).toBe(0);
    expect(await sourceDigest()).toBe(before);
  });

  test('copies content with exact accounting, Pete-style real owner, remapped ids and untouched source', async () => {
    const before = await sourceDigest();
    const report = await copyWorkspace(src, dst, options());
    expect(report.failures).toEqual([]);
    expect(report.repeat).toBe(false);
    expect(report.storage.blobs_rewritten).toBe(1);
    expect(report.schema_adaptations.join(' ')).toContain('idx_fd_task_single_assignee');
    const destId = report.destination_workspace_id;
    expect(destId).not.toBe(srcWorkspace);

    // Actual owner, not a bot: owner npub is the human, owner role and Admins membership read back from the destination.
    const [ws] = await dst`SELECT workspace_owner_npub, name, metadata FROM flightdeck_pg_workspaces WHERE id = ${destId}`;
    expect(ws.workspace_owner_npub).toBe(OWNER);
    expect(ws.metadata.copy_provenance.source_workspace_id).toBe(srcWorkspace);
    expect(report.ownership).toMatchObject({ owner_membership_role: 'owner', owner_in_admins: true });
    const members = await dst`SELECT a.npub FROM flightdeck_pg_workspace_memberships m JOIN flightdeck_pg_actors a ON a.id = m.actor_id WHERE m.workspace_id = ${destId}`;
    // Access parity: every source member is carried, nothing is widened and nothing depending on a member is dropped.
    expect(members.map((m) => m.npub).sort()).toEqual([OWNER, AGENT, OTHER].sort());
    expect(report.excluded_members).toEqual([]);
    expect(report.tables.every((t) => t.removed_by_closure === 0)).toBe(true);

    // Every table is exact: nothing missing, nothing mismatched, and the only removals are accounted for.
    for (const t of report.tables) {
      expect([t.table, t.missing_rows, t.mismatched_rows]).toEqual([t.table, 0, 0]);
      if (t.table !== 'public.flightdeck_pg_workspace_memberships') expect(t.destination_rows).toBe(t.staged_rows - t.removed_by_closure);
    }
    const counts = Object.fromEntries(report.tables.map((t) => [t.table.replace('public.flightdeck_pg_', ''), t]));
    expect(counts.messages.destination_rows).toBe(2);
    expect(counts.workspace_memberships.destination_rows).toBe(3);
    expect(counts.docs.destination_rows).toBe(1);
    expect(counts.doc_versions.destination_rows).toBe(1);
    expect(counts.file_versions.destination_rows).toBe(1);
    // Customer data the policy used to drop or close away is carried: reader data and the personal wapp with its installation row.
    expect(counts.personal_wapps.destination_rows).toBe(1);
    expect(counts.feed_subscriptions.destination_rows).toBe(1);
    expect(counts.feed_item_states.destination_rows).toBe(1);
    const [wapp] = await dst`SELECT wapp_installation_id FROM flightdeck_pg_personal_wapps WHERE workspace_id = ${destId}`;
    expect(wapp.wapp_installation_id).toBe(installationId);
    expect((await dst`SELECT count(*)::int AS n FROM flightdeck_pg_wapp_installations WHERE id = ${installationId}`)[0].n).toBe(1);
    expect((await dst`SELECT count(*)::int AS n FROM flightdeck_pg_wapp_publishing_grants`)[0].n).toBe(0);

    // Ids are remapped: no destination row keeps a source id, and relations point inside the destination.
    const ids = await dst`SELECT id FROM flightdeck_pg_tasks WHERE workspace_id = ${destId}`;
    const srcIds = await src`SELECT id FROM flightdeck_pg_tasks WHERE workspace_id = ${srcWorkspace}`;
    expect(ids).toHaveLength(1);
    expect(ids[0].id).not.toBe(srcIds[0].id);
    const [comment] = await dst`SELECT task_id, body FROM flightdeck_pg_task_comments WHERE workspace_id = ${destId}`;
    expect(comment.task_id).toBe(ids[0].id);
    expect(comment.body).toBe(`see task ${ids[0].id}`);
    const [task] = await dst`SELECT attention FROM flightdeck_pg_tasks WHERE workspace_id = ${destId}`;
    const [commentRow] = await dst`SELECT id FROM flightdeck_pg_task_comments WHERE workspace_id = ${destId}`;
    expect(Object.keys(task.attention.comment_activity_versions)).toEqual([commentRow.id]);

    // Deterministic provenance for every remapped id.
    const [map] = await dst`SELECT count(*)::int AS n FROM workspace_copy_id_map WHERE dest_workspace_id = ${destId}`;
    expect(map.n).toBeGreaterThan(10);

    // Source untouched.
    expect(await sourceDigest()).toBe(before);
  });

  test('signed instruction messages stay byte-identical and inert; unsigned bodies are re-addressed', async () => {
    const destId = (await dst`SELECT id FROM flightdeck_pg_workspaces`)[0].id;
    const srcRows = await src`SELECT body, metadata FROM flightdeck_pg_messages WHERE workspace_id = ${srcWorkspace} AND metadata ? 'agent_instruction_signature'`;
    const dstRows = await dst`SELECT body, metadata FROM flightdeck_pg_messages WHERE workspace_id = ${destId} AND metadata ? 'agent_instruction_signature'`;
    expect(dstRows).toHaveLength(1);
    expect(dstRows[0].body).toBe(srcRows[0].body);
    expect(dstRows[0].metadata).toEqual(srcRows[0].metadata);
    const [unsigned] = await dst`SELECT body FROM flightdeck_pg_messages WHERE workspace_id = ${destId} AND NOT (metadata ? 'agent_instruction_signature')`;
    const [task] = await dst`SELECT id FROM flightdeck_pg_tasks WHERE workspace_id = ${destId}`;
    expect(unsigned.body).toContain(task.id);
  });

  test('object bytes are copied to new keys, verified, and the record projection is rebuilt', async () => {
    const destId = (await dst`SELECT id FROM flightdeck_pg_workspaces`)[0].id;
    const objects = await dst`SELECT storage_path, sha256_hex, size_bytes, pg_workspace_id FROM v4_storage_objects`;
    expect(objects).toHaveLength(2);
    for (const o of objects) {
      expect(o.pg_workspace_id).toBe(destId);
      expect(sourceBlobs.files.has(o.storage_path)).toBe(false); // never shared with the source key
      const bytes = targetBlobs.files.get(o.storage_path)!;
      expect(sha256(bytes)).toBe(o.sha256_hex);
    }
    // Document-like content is re-addressed (same length, new hash recorded on the object row); other bytes stay identical.
    const [docObject] = await dst`SELECT storage_path, sha256_hex, size_bytes FROM v4_storage_objects WHERE file_name = 'doc.json'`;
    const [destTask] = await dst`SELECT id FROM flightdeck_pg_tasks WHERE workspace_id = ${destId}`;
    const [srcTask] = await src`SELECT id FROM flightdeck_pg_tasks WHERE workspace_id = ${srcWorkspace}`;
    const docText = new TextDecoder().decode(targetBlobs.files.get(docObject.storage_path)!);
    expect(docText).toContain(destTask.id);
    expect(docText).not.toContain(srcTask.id);
    expect(Number(docObject.size_bytes)).toBe(targetBlobs.files.get(docObject.storage_path)!.byteLength);
    const [photo] = await dst`SELECT storage_path, sha256_hex FROM v4_storage_objects WHERE file_name = 'photo.bin'`;
    expect(sha256(targetBlobs.files.get(photo.storage_path)!)).toBe(photo.sha256_hex);
    const projected = await dst`SELECT family, count(*)::int AS n FROM flightdeck_pg_record_current WHERE workspace_id = ${destId} GROUP BY 1`;
    const families = Object.fromEntries(projected.map((r) => [r.family, r.n]));
    expect(families.task).toBe(1);
    expect(families.message).toBe(2);
    expect(families.doc).toBe(1);
  });

  test('multiple active assignees in history are preserved without choosing one', async () => {
    const destId = (await dst`SELECT id FROM flightdeck_pg_workspaces`)[0].id;
    const [{ n }] = await dst`SELECT count(*)::int AS n FROM flightdeck_pg_task_assignments WHERE workspace_id = ${destId} AND deleted_at IS NULL`;
    expect(n).toBe(2); // both historical assignment rows are kept; no assignee is chosen
    const [index] = await dst`SELECT to_regclass('public.idx_fd_task_single_assignee') IS NOT NULL AS present`;
    expect(index.present).toBe(false);
  });

  test('a repeat run is idempotent and picks up only new source rows', async () => {
    const destId = (await dst`SELECT id FROM flightdeck_pg_workspaces`)[0].id;
    const again = await copyWorkspace(src, dst, options());
    expect(again.failures).toEqual([]);
    expect(again.repeat).toBe(true);
    // Rows removed by closure in an earlier run are staged again and removed again; nothing else is new.
    for (const t of again.tables) expect([t.table, t.inserted - t.removed_by_closure]).toEqual([t.table, 0]);
    await src`INSERT INTO flightdeck_pg_messages (workspace_id, scope_id, channel_id, body, created_by_actor_id, updated_by_actor_id)
      VALUES (${srcWorkspace}, ${scopeId}, ${channelId}, 'later', ${ownerActor}, ${ownerActor})`;
    const third = await copyWorkspace(src, dst, options());
    expect(third.failures).toEqual([]);
    expect(third.tables.find((t) => t.table === 'public.flightdeck_pg_messages')!.inserted).toBe(1);
    expect((await dst`SELECT count(*)::int AS n FROM flightdeck_pg_messages WHERE workspace_id = ${destId}`)[0].n).toBe(3);
  });

  test('same-size corruption of a copied object is detected and repaired by hashing on every run', async () => {
    const [{ storage_path }] = await dst`SELECT storage_path FROM v4_storage_objects WHERE file_name = 'photo.bin'`;
    const good = targetBlobs.files.get(storage_path)!;
    const corrupt = new Uint8Array(good); corrupt[0] ^= 0xff;
    targetBlobs.files.set(storage_path, corrupt);
    const report = await copyWorkspace(src, dst, options());
    expect(report.failures).toEqual([]);
    expect(report.storage.copied).toBe(1);
    expect(sha256(targetBlobs.files.get(storage_path)!)).toBe(sha256(good));
  });

  test('a failed verification rolls the destination back completely', async () => {
    const badTarget = memoryBlobs();
    badTarget.write = async (path, bytes) => { badTarget.files.set(path, bytes.slice(1)); };
    const before = (await dst`SELECT count(*)::int AS n FROM flightdeck_pg_messages`)[0].n;
    const report = await copyWorkspace(src, dst, options({ destName: 'Winns Broken', targetBlobs: badTarget }));
    expect(report.failures.join(' ')).toContain('object copies failed verification');
    expect((await dst`SELECT count(*)::int AS n FROM flightdeck_pg_workspaces WHERE name = 'Winns Broken'`)[0].n).toBe(0);
    expect((await dst`SELECT count(*)::int AS n FROM flightdeck_pg_messages`)[0].n).toBe(before);
  });

  test('an owner-only copy removes dependants of excluded members and accounts for every row', async () => {
    const report = await copyWorkspace(src, dst, options({ destName: 'Winns Solo', members: 'listed' }));
    expect(report.failures).toEqual([]);
    expect(report.included_members).toEqual([OWNER]);
    expect(report.excluded_members.map((m) => m.npub).sort()).toEqual([AGENT, OTHER].sort());
    const removed = report.tables.filter((t) => t.removed_by_closure > 0).map((t) => t.table.replace('public.flightdeck_pg_', ''));
    expect(removed).toContain('group_memberships');
    for (const t of report.tables) expect([t.table, t.missing_rows, t.mismatched_rows]).toEqual([t.table, 0, 0]);
    const [{ n }] = await dst`SELECT count(*)::int AS n FROM flightdeck_pg_workspace_memberships WHERE workspace_id = ${report.destination_workspace_id}`;
    expect(n).toBe(1);
    await rollbackWorkspaceCopy(dst, report.destination_workspace_id, targetBlobs);
  });

  test('source data in a column the destination lacks fails the copy; an empty or default-only column is reported', async () => {
    await src.unsafe(`ALTER TABLE flightdeck_pg_messages ADD COLUMN legacy_note text, ADD COLUMN legacy_mode text DEFAULT 'standard'`);
    const dry = await copyWorkspace(src, dst, options({ destName: 'Winns Cols', dryRun: true }));
    expect(dry.failures).toEqual([]);
    expect(dry.dropped_empty_source_columns).toEqual(expect.arrayContaining(['public.flightdeck_pg_messages.legacy_note', 'public.flightdeck_pg_messages.legacy_mode']));
    await src.unsafe(`UPDATE flightdeck_pg_messages SET legacy_note = 'keep me' WHERE body = 'later'`);
    const blocked = await copyWorkspace(src, dst, options({ destName: 'Winns Cols', dryRun: true }));
    expect(blocked.failures.join(' ')).toContain('flightdeck_pg_messages.legacy_note: destination lacks this column');
    await src.unsafe(`ALTER TABLE flightdeck_pg_messages DROP COLUMN legacy_note, DROP COLUMN legacy_mode`);
  });

  test('an actor known to the destination under a different id aborts instead of mis-attributing content', async () => {
    await dst`DELETE FROM flightdeck_pg_actors WHERE npub = ${OTHER}`;
    await dst`INSERT INTO flightdeck_pg_actors (id, npub, kind, display_name) VALUES (gen_random_uuid(), ${OTHER}, 'human', 'Impostor id')`;
    await expect(copyWorkspace(src, dst, options({ destName: 'Winns Clash', dryRun: true }))).rejects.toThrow('different id/npub pairing');
    await dst`DELETE FROM flightdeck_pg_actors WHERE npub = ${OTHER}`;
  });

  test('a generic-authoritative family can be left out of the typed copy and is reported', async () => {
    await src`INSERT INTO flightdeck_pg_scope_orders (workspace_id, actor_id, scope_ids) VALUES (${srcWorkspace}, ${ownerActor}, ARRAY[${scopeId}]::uuid[])`.catch(() => undefined);
    const report = await copyWorkspace(src, dst, options({ destName: 'Winns Generic', dryRun: true, excludeTables: ['public.flightdeck_pg_scope_orders', 'public.flightdeck_pg_thread_pins'] }));
    expect(report.failures).toEqual([]);
    expect(report.tables.map((t) => t.table)).not.toContain('public.flightdeck_pg_scope_orders');
    expect(report.excluded.find((e) => e.table === 'public.flightdeck_pg_scope_orders')?.reason).toContain('generic-authoritative');
    await expect(copyWorkspace(src, dst, options({ destName: 'Winns Generic', dryRun: true, excludeTables: ['public.flightdeck_pg_audit_events'] }))).rejects.toThrow('is not a copied table');
  });

  test('an unclassified workspace table that holds rows aborts the copy', async () => {
    await src.unsafe(`CREATE TABLE flightdeck_pg_zz_future (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL)`);
    await src.unsafe(`INSERT INTO flightdeck_pg_zz_future (workspace_id) VALUES ('${srcWorkspace}')`);
    await expect(copyWorkspace(src, dst, options({ destName: 'Winns Future' }))).rejects.toThrow('unclassified workspace tables');
    await src.unsafe(`DROP TABLE flightdeck_pg_zz_future`);
  });

  test('rollback removes the copy, its provenance and its object bytes without touching the source', async () => {
    const destId = (await dst`SELECT id FROM flightdeck_pg_workspaces WHERE name = 'Winns'`)[0].id;
    const before = await sourceDigest();
    const result = await rollbackWorkspaceCopy(dst, destId, targetBlobs);
    expect(result.objects).toBe(2);
    expect((await dst`SELECT count(*)::int AS n FROM flightdeck_pg_workspaces`)[0].n).toBe(0);
    expect((await dst`SELECT count(*)::int AS n FROM workspace_copy_id_map`)[0].n).toBe(0);
    expect(targetBlobs.files.size).toBe(0);
    expect(await sourceDigest()).toBe(before);
    await expect(rollbackWorkspaceCopy(dst, srcWorkspace, targetBlobs)).rejects.toThrow('not a workspace copy');
  });
  test('preserved entity ids keep embedded references valid; only the workspace id and routing identity change', async () => {
    const tower = npub('copy-dest-tower');
    const before = await sourceDigest();
    const report = await copyWorkspace(src, dst, options({ destName: 'Winns Preserved', preserveEntityIds: true, destTowerServiceNpub: tower }));
    expect(report.failures).toEqual([]);
    expect(report.tables.every((t) => t.removed_by_closure === 0 && t.missing_rows === 0 && t.mismatched_rows === 0)).toBe(true);
    const destId = report.destination_workspace_id;
    expect(destId).not.toBe(srcWorkspace);
    const [ws] = await dst`SELECT tower_service_npub FROM flightdeck_pg_workspaces WHERE id = ${destId}`;
    expect(ws.tower_service_npub).toBe(tower);
    // Same entity ids as the source: a signed instruction naming a task opens that task in the copy, with no rewrite.
    const srcTask = (await src`SELECT id FROM flightdeck_pg_tasks WHERE workspace_id = ${srcWorkspace}`)[0].id;
    expect((await dst`SELECT id FROM flightdeck_pg_tasks WHERE workspace_id = ${destId}`)[0].id).toBe(srcTask);
    const [signed] = await dst`SELECT body FROM flightdeck_pg_messages WHERE workspace_id = ${destId} AND metadata ? 'agent_instruction_signature'`;
    expect(signed.body).toContain(srcTask);
    // Content is verbatim: nothing needed re-addressing, so no object body was rewritten.
    expect(report.storage.blobs_rewritten).toBe(0);
    expect(await sourceDigest()).toBe(before);
    // A destination that already holds any other workspace is refused rather than aliased.
    await expect(copyWorkspace(dst, src, { ...options({ destName: 'Elsewhere', preserveEntityIds: true }), sourceWorkspaceId: destId })).rejects.toThrow('otherwise empty destination');
    // Repeating in the other id mode would duplicate every entity beside the first copy, so it is refused until rollback.
    await expect(copyWorkspace(src, dst, options({ destName: 'Winns Preserved' }))).rejects.toThrow('other entity-id mode');
    await rollbackWorkspaceCopy(dst, destId, targetBlobs);
    await copyWorkspace(src, dst, options({ destName: 'Winns Preserved' }));
    await expect(copyWorkspace(src, dst, options({ destName: 'Winns Preserved', preserveEntityIds: true }))).rejects.toThrow('other entity-id mode');
    await rollbackWorkspaceCopy(dst, (await dst`SELECT id FROM flightdeck_pg_workspaces WHERE name = 'Winns Preserved'`)[0].id, targetBlobs);
  });
});
