import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'crypto';
import { nip19 } from 'nostr-tools';
import {
  deriveSyncInviteKeys, openEnvelope, randomWorkspaceKey, signSyncInviteProof, unwrapWorkspaceKey, wrapWorkspaceKey,
} from '../src/crypto/sync-encryption';
import { readFileSync } from 'fs';
import { join } from 'path';
import { SyncEncError, verifySyncInviteProof } from '../src/crypto/sync-encryption';
import { setupFlightDeckPgDevWorkspace } from '../src/services/flightdeck-pg-setup';
import {
  P, addMember, api, createSyncWorkspace, loadKeys, makeUser, messageSignature, pairCtx, randomUUID, recordCtx, seal, setupHarness,
  readStreamFor, sha256Hex, shareKeys, sql, tablesContaining, teardownHarness, uploadSyncBlob, type TestUser, type Ws,
} from './helpers/sync-enc-harness';

// Sync-encryption content surfaces beyond chat: tasks, comments, docs (storage revisions), file library,
// standalone threads and reactions. Contract: docs/contract/workspace-sync-encryption-v1.md section 4.7.

beforeAll(() => setupHarness('sync_enc_obj'));
afterAll(() => teardownHarness());

const base = (ws: Ws) => `${P}/workspaces/${ws.workspaceId}`;

test('upgrade preserves legacy direct and nested ACLs through restart, edits and manual administration', async () => {
  const owner = makeUser(), other = makeUser();
  const input = { towerServiceNpub: makeUser().npub, creatorNpub: owner.npub, workspaceName: 'Legacy',
    secondActorNpub: other.npub, secondActorDisplayName: 'Other', secondActorKind: 'agent' as const };
  const ws = await setupFlightDeckPgDevWorkspace(input, sql);
  const w = ws.workspace_id, a = ws.actors.second_actor!.actor_id;
  const path = `${P}/workspaces/${w}/groups`;
  const groups = async (): Promise<Array<{ membership_managed: boolean }>> => (await api(path, 'GET', owner)).json.groups;
  expect((await groups()).map(g => g.membership_managed)).toEqual([true,true,true,true]);
  // Settle the existing scope permission backfill before taking the legacy baseline.
  await ensureRuntimeSchema(sql);
  // Recreate the pre-upgrade schema in this suite's disposable database.
  await sql`ALTER TABLE flightdeck_pg_workspaces DROP COLUMN automatic_groups CASCADE`;
  await sql`ALTER TABLE flightdeck_pg_group_memberships DROP COLUMN role_derived`;
  await sql`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id=${w} AND group_id IN (${ws.groups.Agents},${ws.groups.People})`;
  await sql`INSERT INTO flightdeck_pg_group_memberships(workspace_id,group_id,actor_id)
    VALUES(${w},${ws.groups.Admins},${a}),(${w},${ws.groups.People},${a})`;
  await sql`INSERT INTO flightdeck_pg_group_edges(workspace_id,parent_group_id,child_group_id)
    VALUES(${w},${ws.groups.Admins},${ws.groups.Agents}),(${w},${ws.groups.Agents},${ws.groups.People})`;
  const snapshot = async () => [
    await sql`SELECT group_id,actor_id,created_at,created_by_actor_id FROM flightdeck_pg_group_memberships
      WHERE workspace_id=${w} ORDER BY group_id,actor_id`,
    await sql`SELECT * FROM flightdeck_pg_group_edges WHERE workspace_id=${w} ORDER BY parent_group_id`,
    await sql`SELECT * FROM flightdeck_pg_permission_grants WHERE workspace_id=${w} ORDER BY id`,
  ];
  const before = await snapshot();
  await sql.unsafe(readFileSync(join(import.meta.dir, '../src/schema/001_init.sql'), 'utf8'));
  await ensureRuntimeSchema(sql);
  await ensureRuntimeSchema(sql);
  expect(await snapshot()).toEqual(before);
  expect((await groups()).map(g => g.membership_managed)).toEqual([false,false,false,false]);
  await sql`UPDATE flightdeck_pg_workspace_memberships SET role='agent' WHERE workspace_id=${w} AND actor_id=${a}`;
  expect(await snapshot()).toEqual(before);
  expect((await api(`${path}/${ws.groups.People}/members/${a}`, 'DELETE', owner)).status).toBe(200);
  expect((await api(`${path}/${ws.groups.People}/members`, 'POST', owner, {actor_id:a})).status).toBe(201);
  const children = `${path}/${ws.groups.Agents}/child-groups`;
  expect((await api(`${children}/${ws.groups.People}`, 'DELETE', owner)).status).toBe(200);
  expect((await api(children, 'POST', owner, { child_group_id: ws.groups.People })).status).toBe(201);
  const newcomer = makeUser();
  for (const role of ['admin', 'member']) {
    expect((await api(`${P}/workspaces/${w}/members`, 'POST', owner, { actor_npub: newcomer.npub, role })).status).toBe(201);
  }
  const joined = await sql`SELECT g.name FROM flightdeck_pg_group_memberships gm
    JOIN flightdeck_pg_groups g ON g.id=gm.group_id JOIN flightdeck_pg_actors a ON a.id=gm.actor_id
    WHERE gm.workspace_id=${w} AND a.npub=${newcomer.npub} ORDER BY g.name`;
  expect(joined.map(row => row.name)).toEqual(['Admins', 'Workspace']);
  const fresh = await setupFlightDeckPgDevWorkspace({ ...input, towerServiceNpub: makeUser().npub, creatorNpub: makeUser().npub }, sql);
  await ensureRuntimeSchema(sql);
  expect(await sql`SELECT 1 FROM flightdeck_pg_group_memberships WHERE workspace_id=${fresh.workspace_id}
    AND actor_id=${a} AND group_id=${fresh.groups.Agents}`).toHaveLength(1);
}, 30000);

describe('additional record-type vectors', () => {
  const v = JSON.parse(readFileSync(join(import.meta.dir, '../docs/contract/fixtures/workspace-sync-encryption-v1-vectors.json'), 'utf8'));
  const key = Buffer.from(v.workspace_key_epoch_1_hex, 'hex');
  test('every record type opens with its own AAD and fails under another type or context', () => {
    expect(v.record_types.map((r: any) => r.type).sort()).toEqual(['comment', 'doc', 'filemeta', 'folder', 'profile', 'reaction', 'task', 'thread']);
    for (const r of v.record_types) {
      const opened = openEnvelope(key, r.envelope, { workspaceId: v.workspace_id, type: r.type, context: r.context });
      expect(opened.toString('utf8')).toBe(r.plaintext_utf8);
      expect(r.aad_utf8).toBe(`nstack-sync-v1\n${v.workspace_id}\n1\n${r.type}\n${r.context}`);
      const other = r.type === 'task' ? 'doc' : 'task';
      expect(() => openEnvelope(key, r.envelope, { workspaceId: v.workspace_id, type: other, context: r.context })).toThrow();
    }
  });
  test('invite key derivation and the proof binding match the fixture', () => {
    const i = v.invite;
    const keys = deriveSyncInviteKeys(Buffer.from(i.secret_hex, 'hex'), v.workspace_id, i.invite_id);
    expect(keys.wrapPubkey).toBe(i.wrap_pubkey);
    expect(keys.proofPubkey).toBe(i.proof_pubkey);
    const proof = signSyncInviteProof({ proofSecret: keys.proofSecret, workspaceId: v.workspace_id, inviteId: i.invite_id, actorNpub: i.redeemer_npub, createdAt: 1790000000 });
    expect(proof.tags).toEqual(i.proof_event_tags);
    const ok = { proofPubkey: keys.proofPubkey, workspaceId: v.workspace_id, inviteId: i.invite_id, actorNpub: i.redeemer_npub, nowSeconds: 1790000000 };
    // The server only ever sees parsed JSON, never an event object carrying a cached verification mark.
    const wire = JSON.parse(JSON.stringify(proof));
    expect(() => verifySyncInviteProof(wire, ok)).not.toThrow();
    for (const bad of [{ ...ok, actorNpub: v.alice.npub }, { ...ok, inviteId: v.message_id }, { ...ok, nowSeconds: 1790001000 }, { ...ok, proofPubkey: keys.wrapPubkey }]) {
      expect(() => verifySyncInviteProof(proof, bad)).toThrow(SyncEncError);
    }
    expect(() => verifySyncInviteProof({ ...JSON.parse(JSON.stringify(proof)), sig: '00'.repeat(64) }, ok)).toThrow(SyncEncError);
  });
});

describe('harness controls', () => {
  test('the table scan does find a clear marker (so empty results are meaningful)', async () => {
    const owner = makeUser();
    const ws = await createSyncWorkspace(owner);
    await sql`INSERT INTO flightdeck_pg_audit_events (workspace_id, action, resource_type, metadata) VALUES (${ws.workspaceId}, 'test.control', 'test', ${sql.json({ marker: 'SYNCMARK-OBJ-CONTROL' })})`;
    expect(await tablesContaining('SYNCMARK-OBJ-CONTROL')).toContain('flightdeck_pg_audit_events');
  });
});

describe('tasks and comments', () => {
  test('task create/patch/comment roundtrip with row_version conflicts; no marker reaches any table', async () => {
    const alice = makeUser(); const bob = makeUser();
    const ws = await createSyncWorkspace(alice);
    await addMember(ws, alice, bob, 'human');
    await shareKeys(ws, alice, bob);
    const marker = `SYNCMARK-TASK-${randomUUID()}`;
    const taskId = randomUUID();
    const enc = seal(ws, 1, 'task', recordCtx(ws, taskId), { v: 1, title: marker, description: `${marker} desc`, metadata: {} });
    expect((await api(`${base(ws)}/channels/${ws.channelId}/tasks`, 'POST', alice, { id: taskId, title: marker, enc })).status).toBe(422);
    const created = await api(`${base(ws)}/channels/${ws.channelId}/tasks`, 'POST', alice, { id: taskId, enc, state: 'new', priority: 'sand' });
    expect(created.status).toBe(201);
    expect(created.json.task.id).toBe(taskId);
    expect(created.json.task.title).toBe('[encrypted]');
    expect(created.json.task.metadata.sync_enc.ct).toBe(enc.ct);

    // bob reads and decrypts
    const got = await api(`${base(ws)}/tasks/${taskId}`, 'GET', bob);
    expect(got.status).toBe(200);
    const bobKeys = await loadKeys(ws, bob);
    const opened = JSON.parse(openEnvelope(bobKeys.keys.get(1)!, got.json.task.metadata.sync_enc, { workspaceId: ws.workspaceId, type: 'task', context: recordCtx(ws, taskId) }).toString('utf8'));
    expect(opened.title).toBe(marker);

    // patch: expected_row_version alias, stale conflict, plaintext rejected
    const enc2 = seal(ws, 1, 'task', recordCtx(ws, taskId), { v: 1, title: `${marker}-2`, description: null, metadata: {} });
    expect((await api(`${base(ws)}/tasks/${taskId}`, 'PATCH', alice, { enc: enc2, expected_row_version: 1, title: marker })).status).toBe(422);
    const patched = await api(`${base(ws)}/tasks/${taskId}`, 'PATCH', alice, { enc: enc2, expected_row_version: created.json.task.row_version, priority: 'sand' });
    expect(patched.status).toBe(200);
    expect(patched.json.task.metadata.sync_enc.ct).toBe(enc2.ct);
    const stale = await api(`${base(ws)}/tasks/${taskId}`, 'PATCH', alice, { enc: enc2, row_version: created.json.task.row_version });
    expect(stale.status).toBe(409);
    // stale epoch and structural-only patch
    expect((await api(`${base(ws)}/tasks/${taskId}`, 'PATCH', alice, { enc: { ...enc2, epoch: 2 }, row_version: patched.json.task.row_version })).status).toBe(409);
    expect((await api(`${base(ws)}/tasks/${taskId}`, 'PATCH', alice, { row_version: patched.json.task.row_version, priority: 'sand' })).status).toBe(200);
    expect((await api(`${base(ws)}/tasks/${taskId}`, 'PATCH', alice, { row_version: 99, state: 'done' })).status).toBe(422);

    // comment
    const commentId = randomUUID();
    const cenc = seal(ws, 1, 'comment', pairCtx(taskId, commentId), { v: 1, body: `${marker} comment`, metadata: {} });
    expect((await api(`${base(ws)}/tasks/${taskId}/comments`, 'POST', bob, { id: commentId, body: marker, enc: cenc })).status).toBe(422);
    const comment = await api(`${base(ws)}/tasks/${taskId}/comments`, 'POST', bob, { id: commentId, enc: cenc });
    expect(comment.status).toBe(201);
    expect(comment.json.comment.id).toBe(commentId);
    expect(comment.json.comment.body).toBe('[encrypted]');
    const list = await api(`${base(ws)}/tasks/${taskId}/comments`, 'GET', alice);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.json)).toContain(cenc.ct);
    expect(await tablesContaining(marker)).toEqual([]);
  });
});

describe('docs with encrypted storage revisions and comments', () => {
  test('doc create, revision by new blob, stale base conflict, comments, and no marker server-side', async () => {
    const alice = makeUser(); const bob = makeUser();
    const ws = await createSyncWorkspace(alice);
    await addMember(ws, alice, bob, 'human');
    await shareKeys(ws, alice, bob);
    const marker = `SYNCMARK-DOC-${randomUUID()}`;
    const bodyMarker = `${marker}-body`;
    const first = await uploadSyncBlob(ws, alice, Buffer.from(`# ${bodyMarker}`, 'utf8'));
    const docId = randomUUID();
    const enc = seal(ws, 1, 'doc', recordCtx(ws, docId), { v: 1, title: marker });
    expect((await api(`${base(ws)}/channels/${ws.channelId}/docs`, 'POST', alice, { id: docId, title: marker, storage_object_id: first.objectId, enc })).status).toBe(422);
    const created = await api(`${base(ws)}/channels/${ws.channelId}/docs`, 'POST', alice, { id: docId, storage_object_id: first.objectId, enc });
    expect(created.status).toBe(201);
    expect(created.json.doc.id).toBe(docId);
    expect(created.json.doc.title).toBe('[encrypted]');
    expect(created.json.doc.metadata.sync_enc.ct).toBe(enc.ct);

    // bob reads the doc row and the blob
    const got = await api(`${base(ws)}/docs/${docId}`, 'GET', bob);
    expect(got.status).toBe(200);
    expect(got.json.doc.metadata.sync_enc.ct).toBe(enc.ct);

    // revision: new blob + re-sealed title, compare-and-set on row_version
    const second = await uploadSyncBlob(ws, alice, Buffer.from(`# ${bodyMarker} v2`, 'utf8'));
    const enc2 = seal(ws, 1, 'doc', recordCtx(ws, docId), { v: 1, title: `${marker}-2` });
    const rv = created.json.doc.row_version;
    expect((await api(`${base(ws)}/docs/${docId}`, 'PATCH', alice, { enc: enc2, storage_object_id: second.objectId })).status).toBe(422);
    const lease = await api(`${base(ws)}/edit-leases/acquire`, 'POST', alice, { entity_type: 'document', entity_id: docId, ttl_seconds: 60 });
    expect(lease.status).toBe(201);
    const leaseToken = lease.json.lease.lease_token;
    const patched = await api(`${base(ws)}/docs/${docId}`, 'PATCH', alice, { enc: enc2, storage_object_id: second.objectId, expected_row_version: rv, base_body_sha256_hex: sha256Hex(first.blob), lease_token: leaseToken });
    if (patched.status !== 200) console.log(patched.text);
    if (patched.status !== 200) throw new Error(`doc patch: ${patched.text}`);
    expect(patched.json.doc.storage_object_id).toBe(second.objectId);
    expect(patched.json.doc.metadata.sync_enc.ct).toBe(enc2.ct);
    // The earlier row_version is now stale: server must not overwrite.
    const third = await uploadSyncBlob(ws, bob, Buffer.from(`# ${bodyMarker} v3`, 'utf8'));
    const stale = await api(`${base(ws)}/docs/${docId}`, 'PATCH', bob, { enc: seal(ws, 1, 'doc', recordCtx(ws, docId), { v: 1, title: 'x' }), storage_object_id: third.objectId, row_version: rv, base_body_sha256_hex: sha256Hex(first.blob) });
    expect([409, 200]).toContain(stale.status);
    expect(stale.status).not.toBe(200);

    // comment
    const commentId = randomUUID();
    const cenc = seal(ws, 1, 'comment', pairCtx(docId, commentId), { v: 1, body: `${marker} c`, metadata: {} });
    expect((await api(`${base(ws)}/docs/${docId}/comments`, 'POST', bob, { id: commentId, body: marker, enc: cenc })).status).toBe(422);
    const comment = await api(`${base(ws)}/docs/${docId}/comments`, 'POST', bob, { id: commentId, enc: cenc });
    expect(comment.status).toBe(201);
    expect(comment.json.comment.id).toBe(commentId);
    // Comment text is immutable (no body edits); resolve is a structural row_version CAS and no text edit is accepted.
    expect((await api(`${base(ws)}/docs/${docId}/comments/${commentId}`, 'PATCH', bob, { enc: cenc, row_version: comment.json.comment.row_version, comment_status: 'resolved' })).status).toBe(422);
    const resolved = await api(`${base(ws)}/docs/${docId}/comments/${commentId}`, 'PATCH', bob, { comment_status: 'resolved', expected_row_version: comment.json.comment.row_version });
    expect(resolved.status).toBe(200);
    expect(await tablesContaining(marker)).toEqual([]);
  });
});

describe('file library, folders, threads and reactions', () => {
  test('encrypted file records, versions, folders, file comments, standalone threads and reactions', async () => {
    const alice = makeUser(); const bob = makeUser();
    const ws = await createSyncWorkspace(alice);
    await addMember(ws, alice, bob, 'human');
    await shareKeys(ws, alice, bob);
    const marker = `SYNCMARK-LIB-${randomUUID()}`;

    // folder
    const folderId = randomUUID();
    const fenc = seal(ws, 1, 'folder', recordCtx(ws, folderId), { v: 1, title: `${marker}-folder` });
    expect((await api(`${base(ws)}/channels/${ws.channelId}/file-folders`, 'POST', alice, { id: folderId, title: marker, enc: fenc })).status).toBe(422);
    const folder = await api(`${base(ws)}/channels/${ws.channelId}/file-folders`, 'POST', alice, { id: folderId, enc: fenc });
    expect(folder.status).toBe(201);
    expect(folder.json.folder.title).toBe('[encrypted]');
    const fenc2 = seal(ws, 1, 'folder', recordCtx(ws, folderId), { v: 1, title: `${marker}-folder2` });
    const folderPatch = await api(`${base(ws)}/file-folders/${folderId}`, 'PATCH', alice, { enc: fenc2, expected_row_version: folder.json.folder.row_version });
    expect(folderPatch.status).toBe(200);

    // file record: blob + encrypted display name/description/mime
    const blob1 = await uploadSyncBlob(ws, alice, Buffer.from(`${marker} file bytes`, 'utf8'));
    const fileId = randomUUID();
    const menc = seal(ws, 1, 'filemeta', recordCtx(ws, fileId), { v: 1, display_name: `${marker}.txt`, description: `${marker} d`, mime: 'text/plain', size: 12 });
    expect((await api(`${base(ws)}/channels/${ws.channelId}/files`, 'POST', alice, { id: fileId, storage_object_id: blob1.objectId, display_name: marker, enc: menc })).status).toBe(422);
    const file = await api(`${base(ws)}/channels/${ws.channelId}/files`, 'POST', alice, { id: fileId, storage_object_id: blob1.objectId, folder_id: folderId, enc: menc });
    if (file.status !== 201) throw new Error(`file create ${file.status} ${file.text}`);
    expect(file.json.file.id).toBe(fileId);
    expect(file.json.file.display_name).toBe('[encrypted]');
    const got = await api(`${base(ws)}/files/${fileId}`, 'GET', bob);
    expect(got.status).toBe(200);
    expect(got.json.file.metadata.sync_enc.ct).toBe(menc.ct);
    const menc2 = seal(ws, 1, 'filemeta', recordCtx(ws, fileId), { v: 1, display_name: `${marker}-renamed.txt`, description: null, mime: 'text/plain', size: 12 });
    const filePatch = await api(`${base(ws)}/files/${fileId}`, 'PATCH', alice, { enc: menc2, expected_row_version: file.json.file.row_version });
    if (filePatch.status !== 200) throw new Error(`file patch ${filePatch.status} ${filePatch.text}`);
    expect((await api(`${base(ws)}/files/${fileId}`, 'PATCH', alice, { enc: menc2, row_version: file.json.file.row_version })).status).toBe(409);
    expect((await api(`${base(ws)}/files/${fileId}`, 'PATCH', alice, { display_name: marker, row_version: filePatch.json.file.row_version })).status).toBe(422);

    // new version: blob only; clear summary refused
    const blob2 = await uploadSyncBlob(ws, alice, Buffer.from(`${marker} v2`, 'utf8'));
    const versions = await api(`${base(ws)}/files/${fileId}/versions`, 'GET', alice);
    expect(versions.status).toBe(200);
    const baseVersionId = versions.json.versions?.[0]?.version_id ?? versions.json.versions?.[0]?.id;
    expect((await api(`${base(ws)}/files/${fileId}/versions`, 'POST', alice, { base_version_id: baseVersionId, storage_object_id: blob2.objectId, summary: marker })).status).toBe(422);
    const ver = await api(`${base(ws)}/files/${fileId}/versions`, 'POST', alice, { base_version_id: baseVersionId, storage_object_id: blob2.objectId });
    if (ver.status >= 300) throw new Error(`file version ${ver.status} ${ver.text}`);

    // file comment
    const fcId = randomUUID();
    const fcenc = seal(ws, 1, 'comment', pairCtx(fileId, fcId), { v: 1, body: `${marker} fc`, metadata: {} });
    expect((await api(`${base(ws)}/files/${fileId}/comments`, 'POST', bob, { id: fcId, body: marker, enc: fcenc })).status).toBe(422);
    const fc = await api(`${base(ws)}/files/${fileId}/comments`, 'POST', bob, { id: fcId, enc: fcenc });
    if (fc.status !== 201) throw new Error(`file comment ${fc.status} ${fc.text}`);

    // standalone thread + title edit
    const threadId = randomUUID();
    const tenc = seal(ws, 1, 'thread', recordCtx(ws, threadId), { v: 1, title: `${marker} thread` });
    expect((await api(`${base(ws)}/channels/${ws.channelId}/threads`, 'POST', alice, { id: threadId, title: marker, enc: tenc })).status).toBe(422);
    const thread = await api(`${base(ws)}/channels/${ws.channelId}/threads`, 'POST', alice, { id: threadId, enc: tenc });
    if (thread.status !== 201) throw new Error(`thread ${thread.status} ${thread.text}`);
    expect(thread.json.thread.id).toBe(threadId);
    expect(thread.json.thread.title).toBe('[encrypted]');
    const tenc2 = seal(ws, 1, 'thread', recordCtx(ws, threadId), { v: 1, title: `${marker} thread2` });
    const tpatch = await api(`${base(ws)}/threads/${threadId}`, 'PATCH', bob, { enc: tenc2, expected_row_version: thread.json.thread.row_version });
    if (tpatch.status !== 200) throw new Error(`thread patch ${tpatch.status} ${tpatch.text}`);
    expect((await api(`${base(ws)}/threads/${threadId}`, 'PATCH', bob, { enc: tenc2, row_version: thread.json.thread.row_version })).status).toBe(409);

    // reactions: emoji is inside the envelope; toggling is delete-by-id
    const rid = randomUUID();
    const renc = seal(ws, 1, 'reaction', pairCtx(fileId, rid), { v: 1, emoji: 'party', marker });
    expect((await api(`${base(ws)}/reactions`, 'POST', bob, { id: rid, target_type: 'file', target_id: fileId, emoji: 'party', enc: renc })).status).toBe(422);
    const reaction = await api(`${base(ws)}/reactions`, 'POST', bob, { id: rid, target_type: 'file', target_id: fileId, enc: renc });
    if (reaction.status !== 201) throw new Error(`reaction ${reaction.status} ${reaction.text}`);
    expect(reaction.json.reaction.emoji).toBe('[encrypted]');
    expect(reaction.json.reaction.sync_enc.ct).toBe(renc.ct);
    const rid2 = randomUUID();
    const reaction2 = await api(`${base(ws)}/reactions`, 'POST', bob, { id: rid2, target_type: 'file', target_id: fileId, enc: seal(ws, 1, 'reaction', pairCtx(fileId, rid2), { v: 1, emoji: 'heart' }) });
    expect(reaction2.status).toBe(201);
    expect(reaction2.json.reaction.id).toBe(rid2);
    expect((await api(`${base(ws)}/reactions/${rid}`, 'DELETE', bob)).status).toBe(200);

    expect(await tablesContaining(marker)).toEqual([]);
  });
});

describe('encrypted display names', () => {
  test('profile envelopes are per workspace, CAS-protected and never touch the global actor name', async () => {
    const alice = makeUser(); const bob = makeUser();
    const ws = await createSyncWorkspace(alice);
    const bobActor = await addMember(ws, alice, bob, 'human');
    await shareKeys(ws, alice, bob);
    const marker = `SYNCMARK-NAME-${randomUUID()}`;
    const aliceActor = (await sql`SELECT id FROM flightdeck_pg_actors WHERE npub = ${alice.npub}`)[0]!.id as string;
    const enc = seal(ws, 1, 'profile', pairCtx(ws.workspaceId, bobActor), { v: 1, display_name: marker });
    const path = `${base(ws)}/sync-encryption/profiles/${bobActor}`;
    // clear name, someone else's profile, and the legacy route stay refused
    expect((await api(path, 'PUT', bob, { display_name: marker, enc })).status).toBe(422);
    expect((await api(`${base(ws)}/me`, 'PATCH', bob, { display_name: marker })).status).toBe(409);
    expect((await api(`${base(ws)}/members`, 'POST', alice, { npub: makeUser().npub, kind: 'human', role: 'member', display_name: marker })).status).toBe(422);
    const carol = makeUser();
    await addMember(ws, alice, carol, 'human');
    expect((await api(path, 'PUT', carol, { enc })).status).toBe(403);
    expect((await api(`${base(ws)}/sync-encryption/profiles/${aliceActor}`, 'PUT', bob, { enc })).status).toBe(403);

    const created = await api(path, 'PUT', bob, { enc });
    expect(created.status).toBe(200);
    expect(created.json.profile.row_version).toBe(1);
    // existing profile needs the current row_version
    expect((await api(path, 'PUT', bob, { enc })).status).toBe(409);
    const enc2 = seal(ws, 1, 'profile', pairCtx(ws.workspaceId, bobActor), { v: 1, display_name: `${marker}-2` });
    expect((await api(path, 'PUT', bob, { enc: enc2, expected_row_version: 7 })).status).toBe(409);
    const updated = await api(path, 'PUT', bob, { enc: enc2, expected_row_version: 1 });
    expect(updated.status).toBe(200);
    expect(updated.json.profile.row_version).toBe(2);
    // an owner with workspace.manage can set another member's envelope; epoch must be current
    expect((await api(path, 'PUT', alice, { enc: { ...enc2, epoch: 2 }, row_version: 2 })).status).toBe(409);

    const list = await api(`${base(ws)}/sync-encryption/profiles`, 'GET', alice);
    expect(list.status).toBe(200);
    const mine = list.json.profiles.find((row: any) => row.actor_id === bobActor);
    const key = (await loadKeys(ws, alice)).keys.get(1)!;
    expect(JSON.parse(openEnvelope(key, mine.enc, { workspaceId: ws.workspaceId, type: 'profile', context: pairCtx(ws.workspaceId, bobActor) }).toString('utf8')).display_name).toBe(`${marker}-2`);
    const [actorRow] = await sql`SELECT display_name FROM flightdeck_pg_actors WHERE id = ${bobActor}`;
    expect(actorRow!.display_name ?? '').not.toContain('SYNCMARK');
    expect(await tablesContaining(marker)).toEqual([]);
    // legacy workspaces refuse the encrypted profile route
    const legacyOwner = makeUser();
    const legacy = await setupFlightDeckPgDevWorkspace({ towerServiceNpub: makeUser().npub, creatorNpub: legacyOwner.npub, workspaceName: 'Legacy', smokeScopeName: 'Scope', smokeChannelName: 'chat' }, sql);
    const legacyActor = (await sql`SELECT id FROM flightdeck_pg_actors WHERE npub = ${legacyOwner.npub}`)[0]!.id as string;
    expect((await api(`${P}/workspaces/${legacy.workspace_id}/sync-encryption/profiles/${legacyActor}`, 'PUT', legacyOwner, { enc })).status).toBe(409);
  });
});

describe('confidential out-of-band invitations', () => {
  test('the secret never reaches the server; redemption needs the proof, admits one member and releases wrapped keys', async () => {
    const alice = makeUser(); const mallory = makeUser(); const dana = makeUser();
    const ws = await createSyncWorkspace(alice);
    const inviteId = randomUUID();
    const secret = randomBytes(32);
    const derived = deriveSyncInviteKeys(secret, ws.workspaceId, inviteId);
    const wrapFor = (epoch: number) => wrapWorkspaceKey({ wrapperSecretKey: alice.secret, recipientNpub: nip19.npubEncode(derived.wrapPubkey), workspaceId: ws.workspaceId, epoch, key: ws.keys.get(epoch)! });
    const create = (extra: object = {}) => api(`${base(ws)}/sync-encryption/invites`, 'POST', alice, {
      invite_id: inviteId, wrap_pubkey: derived.wrapPubkey, proof_pubkey: derived.proofPubkey, wraps: [{ epoch: 1, wrapped_key: wrapFor(1) }], ...extra,
    });
    // malformed requests: secret field, wrong coverage, same key twice, clear fields
    expect((await create({ secret: Buffer.from(secret).toString('hex') })).status).toBe(422);
    expect((await create({ wraps: [] })).status).toBe(422);
    expect((await create({ proof_pubkey: derived.wrapPubkey })).status).toBe(422);
    expect((await create({ label: 'Dana' })).status).toBe(422);
    expect((await api(`${base(ws)}/sync-encryption/invites`, 'POST', mallory, { invite_id: randomUUID() })).status).toBe(403);
    expect((await create()).status).toBe(201);
    expect((await create()).status).toBe(409);

    // the secret and the derived secret keys are nowhere in the database
    const secretHex = Buffer.from(secret).toString('hex');
    expect(await tablesContaining(secretHex)).toEqual([]);
    expect(await tablesContaining(Buffer.from(derived.wrapSecret).toString('hex'))).toEqual([]);
    expect(await tablesContaining(Buffer.from(derived.proofSecret).toString('hex'))).toEqual([]);

    const redeemPath = `${base(ws)}/sync-encryption/invites/${inviteId}/redeem`;
    // wrong secret / wrong actor binding / bogus invite id all look identical
    const wrong = deriveSyncInviteKeys(randomBytes(32), ws.workspaceId, inviteId);
    const proofFor = (user: TestUser, keys = derived) => signSyncInviteProof({ proofSecret: keys.proofSecret, workspaceId: ws.workspaceId, inviteId, actorNpub: user.npub });
    const bad = await api(redeemPath, 'POST', mallory, { proof: proofFor(mallory, wrong) });
    expect(bad.status).toBe(404);
    const unknown = await api(`${base(ws)}/sync-encryption/invites/${randomUUID()}/redeem`, 'POST', mallory, { proof: proofFor(mallory) });
    expect(unknown.status).toBe(404);
    expect(unknown.json.code).toBe(bad.json.code);
    expect((await api(redeemPath, 'POST', mallory, { proof: proofFor(dana) })).status).toBe(404);
    expect((await api(redeemPath, 'POST', mallory, { proof: proofFor(mallory), extra: 1 })).status).toBe(422);
    expect((await sql`SELECT 1 FROM flightdeck_pg_workspace_memberships m JOIN flightdeck_pg_actors a ON a.id = m.actor_id WHERE m.workspace_id = ${ws.workspaceId} AND a.npub = ${mallory.npub}`).length).toBe(0);

    // dana redeems with the real secret, reads the key and becomes a member
    const redeemed = await api(redeemPath, 'POST', dana, { proof: proofFor(dana) });
    expect(redeemed.status).toBe(200);
    expect(redeemed.json.redemption.member_created).toBe(true);
    const wrap = redeemed.json.redemption.wraps.find((entry: any) => entry.epoch === 1);
    const key1 = unwrapWorkspaceKey({ recipientSecretKey: derived.wrapSecret, wrapperNpub: redeemed.json.redemption.wrapper_npub, workspaceId: ws.workspaceId, epoch: 1, wrappedKey: wrap.wrapped_key });
    expect(key1.equals(ws.keys.get(1)!)).toBe(true);
    // dana now self-wraps and operates as an ordinary member
    const danaWrap = wrapWorkspaceKey({ wrapperSecretKey: dana.secret, recipientNpub: dana.npub, workspaceId: ws.workspaceId, epoch: 1, key: key1 });
    expect((await api(`${base(ws)}/sync-encryption/keys`, 'POST', dana, { epoch: 1, keys: [{ npub: dana.npub, wrapped_key: danaWrap }] })).status).toBe(200);
    const taskId = randomUUID();
    const marker = `SYNCMARK-INV-${randomUUID()}`;
    const created = await api(`${base(ws)}/channels/${ws.channelId}/tasks`, 'POST', dana, { id: taskId, enc: seal(ws, 1, 'task', recordCtx(ws, taskId), { v: 1, title: marker }) });
    expect(created.status).toBe(201);
    // the invite is single person: another actor with the same secret is refused, dana can retry
    expect((await api(redeemPath, 'POST', mallory, { proof: proofFor(mallory) })).status).toBe(404);
    expect((await api(redeemPath, 'POST', dana, { proof: proofFor(dana) })).status).toBe(200);

    // revoked and expired invites are gone
    const second = randomUUID(); const k2 = deriveSyncInviteKeys(randomBytes(32), ws.workspaceId, second);
    const mk = (id: string, keys: typeof k2, extra: object = {}) => api(`${base(ws)}/sync-encryption/invites`, 'POST', alice, {
      invite_id: id, wrap_pubkey: keys.wrapPubkey, proof_pubkey: keys.proofPubkey,
      wraps: [{ epoch: 1, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: alice.secret, recipientNpub: nip19.npubEncode(keys.wrapPubkey), workspaceId: ws.workspaceId, epoch: 1, key: ws.keys.get(1)! }) }], ...extra,
    });
    expect((await mk(second, k2)).status).toBe(201);
    expect((await api(`${base(ws)}/sync-encryption/invites/${second}/revoke`, 'POST', mallory, {})).status).toBe(403);
    expect((await api(`${base(ws)}/sync-encryption/invites/${second}/revoke`, 'POST', alice, {})).status).toBe(200);
    const eve = makeUser();
    expect((await api(`${base(ws)}/sync-encryption/invites/${second}/redeem`, 'POST', eve, { proof: signSyncInviteProof({ proofSecret: k2.proofSecret, workspaceId: ws.workspaceId, inviteId: second, actorNpub: eve.npub }) })).status).toBe(404);
    const third = randomUUID(); const k3 = deriveSyncInviteKeys(randomBytes(32), ws.workspaceId, third);
    expect((await mk(third, k3, { expires_at: new Date(Date.now() - 1000).toISOString() })).status).toBe(422);
    expect((await mk(third, k3, { expires_at: new Date(Date.now() + 40 * 24 * 3600 * 1000).toISOString() })).status).toBe(422);
    await mk(third, k3);
    await sql`UPDATE flightdeck_pg_sync_enc_invites SET expires_at = NOW() - INTERVAL '1 second' WHERE invite_id = ${third}`;
    expect((await api(`${base(ws)}/sync-encryption/invites/${third}/redeem`, 'POST', eve, { proof: signSyncInviteProof({ proofSecret: k3.proofSecret, workspaceId: ws.workspaceId, inviteId: third, actorNpub: eve.npub }) })).status).toBe(404);
    expect(await tablesContaining(marker)).toEqual([]);
  });

  test('an invite whose issuer lost invite authority, or a workspace awaiting rotation, admits nobody', async () => {
    const alice = makeUser(); const bob = makeUser(); const dana = makeUser();
    const ws = await createSyncWorkspace(alice);
    await addMember(ws, alice, bob, 'human');
    await shareKeys(ws, alice, bob);
    const inviteId = randomUUID();
    const keys = deriveSyncInviteKeys(randomBytes(32), ws.workspaceId, inviteId);
    expect((await api(`${base(ws)}/sync-encryption/invites`, 'POST', alice, {
      invite_id: inviteId, wrap_pubkey: keys.wrapPubkey, proof_pubkey: keys.proofPubkey,
      wraps: [{ epoch: 1, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: alice.secret, recipientNpub: nip19.npubEncode(keys.wrapPubkey), workspaceId: ws.workspaceId, epoch: 1, key: ws.keys.get(1)! }) }],
    })).status).toBe(201);
    const bobActor = (await sql`SELECT id FROM flightdeck_pg_actors WHERE npub = ${bob.npub}`)[0]!.id as string;
    const preview = await api(`${base(ws)}/members/${bobActor}/removal-preview`, 'POST', alice, {});
    expect((await api(`${base(ws)}/members/${bobActor}/remove`, 'POST', alice, { confirmation_token: preview.json.preview.confirmation_token, confirm_npub: bob.npub })).status).toBe(200);
    const proof = signSyncInviteProof({ proofSecret: keys.proofSecret, workspaceId: ws.workspaceId, inviteId, actorNpub: dana.npub });
    const res = await api(`${base(ws)}/sync-encryption/invites/${inviteId}/redeem`, 'POST', dana, { proof });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('encryption_rotation_required');
    expect((await sql`SELECT 1 FROM flightdeck_pg_workspace_memberships m JOIN flightdeck_pg_actors a ON a.id = m.actor_id WHERE m.workspace_id = ${ws.workspaceId} AND a.npub = ${dana.npub}`).length).toBe(0);
  });
});

describe('agent routing, notifications, sync reads, rotation and legacy', () => {
  test('migration repairs existing members idempotently without reissuing keys or modifying custom groups', async () => {
    const owner = makeUser(), agent = makeUser(), human = makeUser();
    const ws = await createSyncWorkspace(owner);
    const w = ws.workspaceId;
    const a = await addMember(ws, owner, agent, 'agent');
    const h = await addMember(ws, owner, human, 'human');
    await shareKeys(ws, owner, agent);
    const keys = () => sql`SELECT * FROM flightdeck_pg_sync_enc_keys WHERE workspace_id=${w} ORDER BY recipient_actor_id`;
    const before = await keys();
    const names = async (id: string) => (await sql`SELECT g.name FROM flightdeck_pg_group_memberships m
      JOIN flightdeck_pg_groups g ON g.workspace_id=m.workspace_id AND g.id=m.group_id
      WHERE m.workspace_id=${w} AND m.actor_id=${id} ORDER BY g.name`).map(r => r.name);
    const custom = randomUUID();
    await sql`INSERT INTO flightdeck_pg_groups(id,workspace_id,name,kind) VALUES(${custom},${w},'Custom','custom')`;
    await sql`DELETE FROM flightdeck_pg_group_memberships WHERE workspace_id=${w} AND actor_id=${a} AND group_id=${ws.groups.Agents}`;
    await sql`INSERT INTO flightdeck_pg_group_memberships(workspace_id,group_id,actor_id)
      VALUES(${w},${custom},${a}),(${w},${ws.groups.People},${a}),(${w},${ws.groups.Admins},${a})`;
    await sql`INSERT INTO flightdeck_pg_group_edges(workspace_id,parent_group_id,child_group_id)
      VALUES(${w},${ws.groups.Admins},${custom}),(${w},${custom},${ws.groups.Agents})`;
    await sql`UPDATE flightdeck_pg_workspaces SET automatic_groups=false WHERE id=${w}`;
    const migration = readFileSync(join(import.meta.dir, '../src/schema/automatic-groups.sql'), 'utf8');
    expect(readFileSync(join(import.meta.dir, '../src/schema/001_init.sql'), 'utf8')).toContain(migration);
    await sql.unsafe(migration);
    await sql.unsafe(migration);
    expect(await names(a)).toEqual(['Admins','Agents','Custom','Workspace']);
    expect(await keys()).toEqual(before);
    const edges = await sql`SELECT parent_group_id, child_group_id FROM flightdeck_pg_group_edges WHERE workspace_id=${w}`;
    expect(edges).toHaveLength(2);
    expect(edges).toContainEqual({ parent_group_id: ws.groups.Admins, child_group_id: custom });
    expect(edges).toContainEqual({ parent_group_id: custom, child_group_id: ws.groups.Agents });
    await sql`UPDATE flightdeck_pg_workspace_memberships SET role='member' WHERE workspace_id=${w} AND actor_id=${a}`;
    expect(await names(a)).toEqual(['Admins','Agents','Custom','Workspace']);
    const role = async (value: string) => sql`UPDATE flightdeck_pg_workspace_memberships SET role=${value} WHERE workspace_id=${w} AND actor_id=${h}`;
    await role('admin');
    expect(await names(h)).toEqual(['Admins','People','Workspace']);
    await role('agent');
    expect(await names(h)).toEqual(['Agents','Workspace']);
    await role('member');
    expect(await names(h)).toEqual(['People','Workspace']);
    expect((await api(`${base(ws)}/groups/${ws.groups.Workspace}/members/${h}`, 'DELETE', owner)).status).toBe(409);
    expect((await api(`${base(ws)}/groups/${ws.groups.Admins}/members`, 'POST', owner, {actor_id:a})).status).toBe(409);
    await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${w} AND actor_id=${a}`;
    expect(await names(a)).toEqual([]);
    expect((await sql`SELECT encryption_rotation_required FROM flightdeck_pg_workspaces WHERE id=${w}`)[0].encryption_rotation_required).toBe(true);
  });

  test('encrypted mentions reach only an authorized subscriber as metadata over poll and SSE', async () => {
    const owner = makeUser(), agent = makeUser();
    const ws = await createSyncWorkspace(owner);
    const actor = await addMember(ws, owner, agent, 'agent');
    const inbox = base(ws) + '/agent-notifications';
    expect((await api(inbox + '/access-profile', 'PUT', agent, {profile: 'notification_only'})).status).toBe(200);
    const sub = await api(inbox + '/subscriptions', 'POST', agent, {consumer_id: 'chat'});
    expect(sub.status).toBe(201);
    const query = '?cursor=' + encodeURIComponent(sub.json.cursor);
    const id = randomUUID(), marker = randomUUID();
    const enc = seal(ws, 1, 'message', recordCtx(ws, id), {v: 1, body: marker});
    const sent = await api(`${base(ws)}/channels/${ws.channelId}/messages`, 'POST', owner, {
      id, enc, create_thread: true, mentions: [{type: 'agent', npub: agent.npub}],
      message_signature: messageSignature(owner, {...ws, envelope: enc}),
    });
    expect(sent.status).toBe(201);
    const { processAgentIntakeBatch } = await import('../src/services/agent-notification-projector');
    for (let i = 0; i < 20; i++) if (!(await processAgentIntakeBatch({sql, limit: 50})).claimed) break;
    const poll = await api(inbox + query, 'GET', agent);
    expect(poll.json.notifications[0].source).toMatchObject({type: 'message', id, channel_id: ws.channelId});
    const stream = await readStreamFor(inbox + '/stream' + query, agent, async () => {}, 800);
    for (const text of [stream, poll.text]) {
      expect(text).toContain(id);
      expect(text).not.toContain(marker);
      expect(text).not.toContain(enc.ct);
      expect(text).not.toContain('wrapped_key');
    }
    expect((await api(inbox + query, 'GET', owner)).status).not.toBe(200);
    await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${ws.workspaceId} AND actor_id=${actor}`;
    expect((await api(inbox + query, 'GET', agent)).status).toBe(403);
  });

  test('ordinary agents are routed from structural mentions; ciphertext only in notifications, SSE and sync reads; rotation blocks writes', async () => {
    const alice = makeUser(); const agent = makeUser(); const bob = makeUser();
    const ws = await createSyncWorkspace(alice);
    await addMember(ws, alice, agent, 'agent');
    await addMember(ws, alice, bob, 'human');
    await shareKeys(ws, alice, agent);
    await shareKeys(ws, alice, bob);
    const inbox = `${base(ws)}/agent-notifications`;
    const profile = { actor_npub: agent.npub, profile: 'notification_only', scope: 'workspace' };
    expect((await api(inbox+'/access-profile', 'PUT', bob, profile)).status).toBe(403);
    expect((await api(inbox+'/access-profile', 'PUT', alice, profile)).status).toBe(200);
    const consumer = { consumer_id: 'sync-test' };
    expect((await api(inbox+'/subscriptions', 'POST', agent, {...consumer, body:'forbidden'})).status).toBe(422);
    expect((await api(inbox+'/subscriptions', 'POST', makeUser(), consumer)).status).toBe(403);
    const sub = await api(inbox+'/subscriptions', 'POST', agent, consumer);
    expect(sub.status).toBe(201);
    expect((await api(inbox+'/subscriptions', 'POST', agent, consumer)).status).toBe(200);
    const marker = `SYNCMARK-ROUTE-${randomUUID()}`;
    const taskId = randomUUID(); const commentId = randomUUID();
    const taskEnc = seal(ws, 1, 'task', recordCtx(ws, taskId), { v: 1, title: marker, description: marker });
    const commentEnc = seal(ws, 1, 'comment', pairCtx(taskId, commentId), { v: 1, body: marker, metadata: {} });
    const sseText = await readStreamFor(`${P}/workspaces/${ws.workspaceId}/events/stream`, bob, async () => {
      const task = await api(`${base(ws)}/channels/${ws.channelId}/tasks`, 'POST', alice, {
        id: taskId, enc: taskEnc, assigned_to_npub: agent.npub, mentions: [{ type: 'agent', npub: agent.npub }],
      });
      expect(task.status).toBe(201);
      const comment = await api(`${base(ws)}/tasks/${taskId}/comments`, 'POST', alice, {
        id: commentId, enc: commentEnc, mentions: [{ type: 'agent', npub: agent.npub }],
      });
      expect(comment.status).toBe(201);
    }, 1500);
    expect(sseText).not.toContain(marker);

    // the agent signs its own request, reads and decrypts both, using its own wrapped key
    const agentKeys = await loadKeys(ws, agent);
    const got = await api(`${base(ws)}/tasks/${taskId}`, 'GET', agent);
    expect(got.status).toBe(200);
    expect(got.json.task.metadata.assigned_to_npub).toBe(agent.npub);
    expect(JSON.parse(openEnvelope(agentKeys.keys.get(1)!, got.json.task.metadata.sync_enc, { workspaceId: ws.workspaceId, type: 'task', context: recordCtx(ws, taskId) }).toString('utf8')).title).toBe(marker);
    const agentComment = randomUUID();
    const reply = await api(`${base(ws)}/tasks/${taskId}/comments`, 'POST', agent, { id: agentComment, enc: seal(ws, 1, 'comment', pairCtx(taskId, agentComment), { v: 1, body: `${marker} reply`, metadata: {} }) });
    expect(reply.status).toBe(201);

    // agent notification derivation uses structure only
    const { deriveAgentNotifications } = await import('../src/services/agent-notification-projector');
    const events = await sql`SELECT * FROM flightdeck_pg_outbox_events WHERE workspace_id = ${ws.workspaceId} AND event_type IN ('flightdeck_pg.task.created', 'flightdeck_pg.task_comment.created') ORDER BY created_at`;
    expect(events.length).toBeGreaterThanOrEqual(2);
    let addressed = 0;
    for (const event of events) {
      const derived = await sql.begin((tx) => deriveAgentNotifications(tx as any, event as any));
      if ('addresses' in derived && derived.addresses.some((a: any) => a.npub === agent.npub)) addressed += 1;
    }
    expect(addressed).toBeGreaterThanOrEqual(1);

    const { processAgentIntakeBatch } = await import('../src/services/agent-notification-projector');
    for (let i=0; i<20; i++) if (!(await processAgentIntakeBatch({sql, limit:50})).claimed) break;
    const delivery = await api(inbox+'?cursor='+encodeURIComponent(sub.json.cursor), 'GET', agent);
    expect(delivery.status).toBe(200);
    expect(delivery.text).not.toContain(marker);
    expect(delivery.text).not.toContain(taskEnc.ct);
    expect(delivery.text).not.toContain(commentEnc.ct);
    const notice = delivery.json.notifications.find((n: any) => n.source?.id === taskId);
    expect(notice.source.channel_id).toBe(ws.channelId);
    const item = inbox+'/'+notice.id;
    expect((await api(item+'/context', 'GET', agent)).status).toBe(409);
    expect((await api(item+'/attachments/'+randomUUID(), 'GET', agent)).status).toBe(409);
    expect((await api(item+'/ack', 'POST', agent, { subscription_id: sub.json.subscription.id, outcome:'handled' })).status).toBe(200);

    // The sync snapshot carries the envelopes (metadata.sync_enc) so clients decrypt before their local DB.
    const snapshot = await api(`${P}/workspaces/${ws.workspaceId}/record-sync?protocol_version=1&limit=200`, 'GET', agent);
    expect(snapshot.status).toBe(200);
    expect(snapshot.text).toContain(taskEnc.ct);
    expect(snapshot.text).toContain(commentEnc.ct);
    expect(snapshot.text).not.toContain(marker);

    // sync reads and every list surface expose only ciphertext
    for (const path of [`/workspaces/${ws.workspaceId}/record-sync`, `/workspaces/${ws.workspaceId}/scopes/${ws.scopeId}/tasks`, `/workspaces/${ws.workspaceId}/tasks/${taskId}/comments`, `/workspaces/${ws.workspaceId}/notifications`, `/workspaces/${ws.workspaceId}/me`]) {
      const res = await api(`${P}${path}`, 'GET', agent);
      expect(res.text).not.toContain(marker);
    }
    expect(await tablesContaining(marker)).toEqual([]);

    // removing bob requires rotation: every encrypted content write is refused until then, then accepted at epoch 2
    const bobActor = (await sql`SELECT id FROM flightdeck_pg_actors WHERE npub = ${bob.npub}`)[0]!.id as string;
    const preview = await api(`${base(ws)}/members/${bobActor}/removal-preview`, 'POST', alice, {});
    expect((await api(`${base(ws)}/members/${bobActor}/remove`, 'POST', alice, { confirmation_token: preview.json.preview.confirmation_token, confirm_npub: bob.npub })).status).toBe(200);
    const blockedId = randomUUID();
    const blocked = await api(`${base(ws)}/channels/${ws.channelId}/tasks`, 'POST', alice, { id: blockedId, enc: seal(ws, 1, 'task', recordCtx(ws, blockedId), { v: 1, title: 'blocked' }) });
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe('encryption_rotation_required');
    const key2 = randomWorkspaceKey();
    const wrap2 = (user: TestUser) => ({ npub: user.npub, wrapped_key: wrapWorkspaceKey({ wrapperSecretKey: alice.secret, recipientNpub: user.npub, workspaceId: ws.workspaceId, epoch: 2, key: key2 }) });
    expect((await api(`${base(ws)}/sync-encryption/rotate`, 'POST', alice, { expected_epoch: 1, epoch: 2, keys: [wrap2(alice), wrap2(agent)] })).status).toBe(200);
    ws.keys.set(2, key2);
    const stale = await api(`${base(ws)}/channels/${ws.channelId}/tasks`, 'POST', alice, { id: blockedId, enc: seal(ws, 1, 'task', recordCtx(ws, blockedId), { v: 1, title: 'stale' }) });
    expect(stale.status).toBe(409);
    expect(stale.json.code).toBe('stale_encryption_epoch');
    const okId = randomUUID();
    expect((await api(`${base(ws)}/channels/${ws.channelId}/tasks`, 'POST', alice, { id: okId, enc: seal(ws, 2, 'task', recordCtx(ws, okId), { v: 1, title: 'ok' }) })).status).toBe(201);
    // history stays readable with the retained epoch-1 key
    expect((await loadKeys(ws, agent)).keys.has(1)).toBe(true);
  });

  test('legacy plaintext workspaces keep plaintext tasks, docs, comments, threads and reactions', async () => {
    const owner = makeUser();
    const legacy = await setupFlightDeckPgDevWorkspace({ towerServiceNpub: makeUser().npub, creatorNpub: owner.npub, workspaceName: 'Legacy', smokeScopeName: 'Scope', smokeChannelName: 'chat' }, sql);
    const lbase = `${P}/workspaces/${legacy.workspace_id}`;
    const task = await api(`${lbase}/channels/${legacy.smoke.channel_id}/tasks`, 'POST', owner, { title: 'Legacy task', description: 'clear' });
    expect(task.status).toBe(201);
    expect(task.json.task.title).toBe('Legacy task');
    expect(task.json.task.metadata.sync_enc).toBeUndefined();
    const comment = await api(`${lbase}/tasks/${task.json.task.id}/comments`, 'POST', owner, { body: 'clear comment' });
    expect(comment.status).toBe(201);
    expect(comment.json.comment.body).toBe('clear comment');
    const patched = await api(`${lbase}/tasks/${task.json.task.id}`, 'PATCH', owner, { title: 'Renamed' });
    expect(patched.status).toBe(200);
    expect(patched.json.task.title).toBe('Renamed');
    const msg = await api(`${lbase}/reactions`, 'POST', owner, { target_type: 'task', target_id: task.json.task.id, emoji: 'heart' });
    expect(msg.status).toBe(201);
    expect(msg.json.reaction.emoji).toBe('heart');
    // An unknown enc field on a plaintext workspace is ignored like any other unknown field and never stored
    const enc = { v: 1, alg: 'A256GCM', epoch: 1, nonce: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
    expect((await api(`${lbase}/channels/${legacy.smoke.channel_id}/tasks`, 'POST', owner, { title: 'x', enc })).status).toBe(201);
    const [row] = await sql`SELECT metadata FROM flightdeck_pg_tasks WHERE title = 'x' AND workspace_id = ${legacy.workspace_id}`;
    expect((row!.metadata as any).sync_enc).toBeUndefined();
  });
});

describe('real HTTP socket', () => {
  test('the same flow over a listening socket: workspace, task, comment, profile and a rejected plaintext write', async () => {
    const { app } = await import('./helpers/sync-enc-harness');
    const { authHeader, BASE_URL } = await import('./helpers/sync-enc-harness');
    const server = Bun.serve({ port: 47998, hostname: '127.0.0.1', fetch: app.fetch });
    try {
      const alice = makeUser();
      const call = async (path: string, method: string, body?: unknown) => {
        const raw = body === undefined ? undefined : JSON.stringify(body);
        const res = await fetch(`${BASE_URL}${path}`, { method, headers: { Authorization: authHeader(path, method, alice.secret, raw), ...(raw ? { 'Content-Type': 'application/json' } : {}) }, body: raw });
        return { status: res.status, text: await res.text() };
      };
      const ws = await createSyncWorkspace(alice);
      const marker = `SYNCMARK-HTTP-${randomUUID()}`;
      const taskId = randomUUID(); const commentId = randomUUID();
      const plain = await call(`${base(ws)}/channels/${ws.channelId}/tasks`, 'POST', { id: taskId, title: marker });
      expect(plain.status).toBe(422);
      expect((await call(`${base(ws)}/channels/${ws.channelId}/tasks`, 'POST', { id: taskId, enc: seal(ws, 1, 'task', recordCtx(ws, taskId), { v: 1, title: marker }) })).status).toBe(201);
      expect((await call(`${base(ws)}/tasks/${taskId}/comments`, 'POST', { id: commentId, enc: seal(ws, 1, 'comment', pairCtx(taskId, commentId), { v: 1, body: marker, metadata: {} }) })).status).toBe(201);
      const read = await call(`${base(ws)}/tasks/${taskId}`, 'GET');
      expect(read.status).toBe(200);
      expect(read.text).not.toContain(marker);
      expect(await tablesContaining(marker)).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});
