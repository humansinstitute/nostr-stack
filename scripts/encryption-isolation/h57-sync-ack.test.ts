// Harness 57: the routine record-sync ack is excluded from F.1's strict window ONLY when it echoes an observed, untampered, earlier 200
// page (next_cursor + checkpoint_revision) of a client seen before the window, with exactly {cursor, expected_revision}. Pure.
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { classifySyncAck, type AckContext, type SyncPage, type SyncWrite } from './workflow/sync-ack';

const WS = randomUUID(), CLIENT = randomUUID(), OTHER = randomUUID(), CURSOR = randomUUID(), MSG = randomUUID(), THREAD = randomUUID();
const T = 'http://127.0.0.1:47918';
const page = (extra: Partial<SyncPage> = {}): SyncPage => ({ at: '2026-12-03T19:42:44.767Z', workspaceId: WS, clientId: CLIENT, status: 200, nextCursor: CURSOR, checkpointRevision: '41', itemCount: 0, originalRecordDelivered: false, tampered: false, ...extra });
const ctx = (extra: Partial<AckContext> = {}): AckContext => ({ workspaceId: WS, clientsSeenBeforeWindow: new Set([CLIENT]), forbiddenIds: new Set([WS, MSG, THREAD].map((v) => v.toLowerCase())), pages: [page()], ...extra });
const ack = (body: unknown, extra: Partial<SyncWrite> = {}): SyncWrite => ({ at: '2026-12-03T19:42:44.791Z', method: 'POST', url: `${T}/api/v4/flightdeck-pg/workspaces/${WS}/record-sync/clients/${CLIENT}/ack?protocol_version=2`, body: typeof body === 'string' ? body : JSON.stringify(body), ...extra });
const good = { cursor: CURSOR, expected_revision: '41' };

describe('classifySyncAck (H57)', () => {
  test('excluded: exact routine ack of an observed untampered earlier 200 page of a pre-window client', () => {
    expect(classifySyncAck(ack(good), ctx())).toEqual({ excluded: true, reason: 'routine-ack-of-observed-untampered-page' });
  });

  test('wrong or unseen client, other workspace, wrong method/path/query are not excluded', () => {
    expect(classifySyncAck(ack(good, { url: `${T}/api/v4/flightdeck-pg/workspaces/${WS}/record-sync/clients/${OTHER}/ack?protocol_version=2` }), ctx({ pages: [page({ clientId: OTHER })] })).reason).toBe('unknown-client');
    expect(classifySyncAck(ack(good), ctx({ clientsSeenBeforeWindow: new Set() })).reason).toBe('unknown-client');
    expect(classifySyncAck(ack(good, { url: `${T}/api/v4/flightdeck-pg/workspaces/${randomUUID()}/record-sync/clients/${CLIENT}/ack?protocol_version=2` }), ctx()).reason).toBe('not-record-sync-ack-of-this-workspace');
    expect(classifySyncAck(ack(good, { method: 'PUT' }), ctx()).reason).toBe('not-post');
    expect(classifySyncAck(ack(good, { url: `${T}/api/v4/flightdeck-pg/workspaces/${WS}/record-sync/clients/${CLIENT}/adoption?protocol_version=2` }), ctx()).reason).toBe('not-record-sync-ack-of-this-workspace');
    expect(classifySyncAck(ack(good, { url: `${T}/api/v4/flightdeck-pg/workspaces/${WS}/record-sync/clients/${CLIENT}/ack?protocol_version=2&thread_id=${THREAD}` }), ctx()).reason).toBe('unexpected-query');
  });

  test('body: extra/missing keys, large receipts, extra ids, non-object or non-json are not excluded', () => {
    expect(classifySyncAck(ack({ ...good, thread_id: THREAD }), ctx()).reason).toBe('body-keys');
    expect(classifySyncAck(ack({ ...good, large_record_receipts: [] }), ctx()).reason).toBe('body-keys');
    expect(classifySyncAck(ack({ cursor: CURSOR }), ctx()).reason).toBe('body-keys');
    expect(classifySyncAck(ack([good]), ctx()).reason).toBe('body-not-object');
    expect(classifySyncAck(ack('not json'), ctx()).reason).toBe('body-not-json');
  });

  test('cursor: non-UUID, oversize, or a message/thread/workspace id is not excluded', () => {
    for (const cursor of ['abc', `${CURSOR}x`, 'x'.repeat(500), MSG, THREAD.toUpperCase(), WS, 7]) {
      expect(classifySyncAck(ack({ cursor, expected_revision: '41' }), ctx({ pages: [page({ nextCursor: String(cursor) })] })).reason).toBe('cursor-shape');
    }
  });

  test('revision: negative, leading zero, beyond safe integer, or a number type is not excluded', () => {
    for (const rev of ['-1', '041', '9007199254740993', '1.5', '', 41]) {
      expect(classifySyncAck(ack({ cursor: CURSOR, expected_revision: rev }), ctx({ pages: [page({ checkpointRevision: String(rev) })] })).reason).toBe('revision-shape');
    }
  });

  test('no parent: none observed, later than the ack, tampered, non-200, other client, or a revision mismatch is not excluded', () => {
    expect(classifySyncAck(ack(good), ctx({ pages: [] })).reason).toBe('no-observed-untampered-parent-page');
    expect(classifySyncAck(ack(good), ctx({ pages: [page({ at: '2026-12-03T19:42:45.000Z' })] })).reason).toBe('no-observed-untampered-parent-page');
    expect(classifySyncAck(ack(good), ctx({ pages: [page({ tampered: true })] })).reason).toBe('no-observed-untampered-parent-page');
    expect(classifySyncAck(ack(good), ctx({ pages: [page({ status: 403 })] })).reason).toBe('no-observed-untampered-parent-page');
    expect(classifySyncAck(ack(good), ctx({ pages: [page({ clientId: OTHER })] })).reason).toBe('no-observed-untampered-parent-page');
    expect(classifySyncAck(ack(good), ctx({ pages: [page({ nextCursor: randomUUID() })] })).reason).toBe('no-observed-untampered-parent-page');
    expect(classifySyncAck(ack(good), ctx({ pages: [page({ checkpointRevision: '42' })] })).reason).toBe('revision-mismatch');
  });

  test('the parent may be an immediately pre-window page (not forced post-window)', () => {
    expect(classifySyncAck(ack(good), ctx({ pages: [page({ at: '2026-12-03T19:40:00.000Z' })] })).excluded).toBe(true);
  });
});
