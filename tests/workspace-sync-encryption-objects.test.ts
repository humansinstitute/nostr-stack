import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { openEnvelope } from '../src/crypto/sync-encryption';
import {
  P, addMember, api, createSyncWorkspace, loadKeys, makeUser, messageSignature, pairCtx, randomUUID, recordCtx, seal, setupHarness,
  sha256Hex, shareKeys, sql, tablesContaining, teardownHarness, uploadSyncBlob, type TestUser, type Ws,
} from './helpers/sync-enc-harness';

// Sync-encryption content surfaces beyond chat: tasks, comments, docs (storage revisions), file library,
// standalone threads and reactions. Contract: docs/contract/workspace-sync-encryption-v1.md section 4.7.

beforeAll(() => setupHarness('sync_enc_obj'));
afterAll(() => teardownHarness());

const base = (ws: Ws) => `${P}/workspaces/${ws.workspaceId}`;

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
