// H54 M2 bot-reply oracle: pure parsing/judging and the exact Tower filters (no Docker, no Tower, no browser).
import { describe, expect, test } from 'bun:test';
import { BOT_REPLY_REVISIONS_SQL, ROOT_THREAD_SQL, noBotReplyProblem, oneBotReplyProblem, parseBotReplyRevisions, parseRootThread, type BotReplyRevision } from './workflow/bot';

const U = (n: string) => `${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-8${n.repeat(3)}-${n.repeat(12)}`;
const M = 'a'.repeat(64);
const row = (record: string, revision: string, op = 'create', at = '2026-12-03 18:55:53.039872+00') => [record, revision, M, op, at];
const rev = (record: string, revision: string, operation: 'create' | 'update' = 'create'): BotReplyRevision =>
  ({ record_id: record, revision_write_uuid: revision, m_event_id: M, operation, created_at: '2026-12-03 18:55:53+00' });

describe('parseRootThread', () => {
  test('exactly one root context -> channel and thread', () => {
    expect(parseRootThread([[U('1'), U('2')]])).toEqual({ channelId: U('1'), threadId: U('2') });
  });
  test('no root, several contexts, missing thread or malformed ids fail closed', () => {
    expect(() => parseRootThread([])).toThrow('Tower has 0');
    expect(() => parseRootThread([[U('1'), U('2')], [U('1'), U('3')]])).toThrow('Tower has 2');
    expect(() => parseRootThread([[U('1'), '']])).toThrow('no channel/thread');
    expect(() => parseRootThread([[U('1')]])).toThrow('no channel/thread');
  });
});

describe('parseBotReplyRevisions', () => {
  test('typed rows in order; no rows is an empty list', () => {
    expect(parseBotReplyRevisions([])).toEqual([]);
    expect(parseBotReplyRevisions([row(U('1'), U('2')), row(U('1'), U('3'), 'update')]).map((r) => [r.record_id, r.revision_write_uuid, r.operation]))
      .toEqual([[U('1'), U('2'), 'create'], [U('1'), U('3'), 'update']]);
  });
  for (const [label, bad] of [
    ['too few columns', [U('1'), U('2'), M, 'create']], ['bad record id', ['x', U('2'), M, 'create', 't']],
    ['bad revision id', [U('1'), 'x', M, 'create', 't']], ['bad M id', [U('1'), U('2'), 'z', 'create', 't']],
    ['unknown operation', [U('1'), U('2'), M, 'delete', 't']], ['no timestamp', [U('1'), U('2'), M, 'create', '']],
  ] as const) {
    test(`${label} fails closed (never read as zero)`, () => {
      expect(() => parseBotReplyRevisions([bad as unknown as string[]])).toThrow('malformed revision row 0');
    });
  }
});

describe('reply judges', () => {
  test('no reply: zero revisions only', () => {
    expect(noBotReplyProblem([], 'the bot replied')).toBeNull();
    expect(noBotReplyProblem([rev(U('1'), U('2'))], 'the bot replied')).toBe('the bot replied (1 bot revision(s) in the thread since t0)');
  });
  test('exactly one reply: one creating revision', () => {
    expect(oneBotReplyProblem([rev(U('1'), U('2'))])).toBeNull();
    expect(oneBotReplyProblem([])).toContain('Tower has 0');
    expect(oneBotReplyProblem([rev(U('1'), U('2')), rev(U('3'), U('4'))])).toContain('Tower has 2');
  });
  test('a duplicate revision of the same record is not masked; an update alone is not a new reply', () => {
    expect(oneBotReplyProblem([rev(U('1'), U('2')), rev(U('1'), U('5'), 'update')])).toContain('Tower has 2');
    expect(oneBotReplyProblem([rev(U('1'), U('2'), 'update')])).toBe('the only bot revision since t0 does not create a reply');
  });
});

describe('oracle SQL filters (the seam the judges rely on)', () => {
  test('reply revisions: exact workspace, message family, channel, thread, bot author and Tower t0; no DISTINCT', () => {
    for (const filter of ["workspace_id = :'ws'::uuid", "family = 'message'", "channel_id = :'ch'::uuid", "thread_id = :'th'::uuid", "author_pubkey = :'bot_hex'", "created_at >= :'t0'::timestamptz"])
      expect(BOT_REPLY_REVISIONS_SQL, filter).toContain(filter);
    expect(BOT_REPLY_REVISIONS_SQL).not.toMatch(/DISTINCT|LIMIT|GROUP BY/i);
  });
  test('root thread: the exact root record revision only', () => {
    for (const filter of ["workspace_id = :'ws'::uuid", "family = 'message'", "record_id = :'root'::uuid", "thread_mode = 'root'"]) expect(ROOT_THREAD_SQL, filter).toContain(filter);
  });
});
