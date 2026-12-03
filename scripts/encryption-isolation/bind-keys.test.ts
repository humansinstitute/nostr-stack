// towerQuery psql -v bind grammar (M2-2 'unsafe bind t0'): names are lowercase psql variable identifiers ([a-z_] then
// [a-z0-9_], at most 32; e.g. t0) and are checked, with the unchanged value alphabet, BEFORE anything is executed.
// Bun.spawn is spied: the real towerQuery/latestInstruction run against fake `docker inspect` / `psql` processes; no Docker.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { latestInstruction, towerQuery } from './workflow/ap';

const WS = 'e00399cd-1111-4111-8111-111111111111';
const HEX = 'a'.repeat(64);
const CLOCK = '2026-12-03 08:12:01.123456+00'; // psql text of clock_timestamp() (ISO DateStyle)
const PG = 'pgcontainerid0001';
const run = {
  config: { runId: 'enc12i', names: { postgres: 'enc-iso-enc12i-pg', database: 'tower' } },
  state: { containers: { 'enc-iso-enc12i-pg': PG } },
} as never;

type Call = { cmd: string[]; stdin: string };
let calls: Call[] = [];
let spy: ReturnType<typeof spyOn> | null = null;
const fakeProc = (out: string, code = 0) => {
  let stdin = '';
  const proc = {
    stdin: { write: (s: string) => { stdin += s; }, end: async () => {} },
    stdout: new Response(out).body, stderr: new Response('').body, exited: Promise.resolve(code), kill: () => {},
    get _stdin() { return stdin; },
  };
  return proc;
};
const mockSpawn = (psqlOut: string) => {
  calls = [];
  spy = spyOn(Bun, 'spawn').mockImplementation(((cmd: string[]) => {
    const isInspect = cmd[1] === 'inspect';
    const proc = fakeProc(isInspect ? `${PG}\t/enc-iso-enc12i-pg\tenc12i\n` : psqlOut);
    const call = { cmd, stdin: '' };
    calls.push(call);
    queueMicrotask(() => { call.stdin = proc._stdin; });
    return proc;
  }) as never);
};
afterEach(() => { spy?.mockRestore(); spy = null; });
const vArgs = (cmd: string[]) => cmd.flatMap((v, i) => (cmd[i - 1] === '-v' ? [v] : []));

describe('towerQuery bind grammar (checked before execution)', () => {
  test('RED fixed: latestInstruction binds t0 (the PG clock text) and runs the read-only query with -v t0=…', async () => {
    mockSpawn(`11111111-2222-4333-8444-555555555555|${'b'.repeat(64)}|admitted\n`);
    const row = await latestInstruction(run, WS, HEX, CLOCK);
    expect(row).toEqual({ instruction_uuid: '11111111-2222-4333-8444-555555555555', m_event_id: 'b'.repeat(64), status: 'admitted' });
    const psql = calls.find((c) => c.cmd.includes('psql'))!;
    expect(vArgs(psql.cmd)).toEqual(['ON_ERROR_STOP=1', `ws=${WS}`, `author=${HEX}`, `t0=${CLOCK}`]);
    await Promise.resolve();
    expect(psql.stdin).toContain(":'t0'::timestamptz");
    expect(psql.stdin.startsWith('BEGIN TRANSACTION READ ONLY;')).toBe(true);
  });
  test('the emission-count bind set (ws, bot_hex, bot_npub, harness_hex, t0) is accepted', async () => {
    mockSpawn('0|0\n');
    await towerQuery(run, "SELECT count(*), count(*) FROM x WHERE created_at >= :'t0'::timestamptz", { ws: WS, bot_hex: HEX, bot_npub: 'npub1abc', harness_hex: HEX, t0: CLOCK });
    expect(vArgs(calls.find((c) => c.cmd.includes('psql'))!.cmd)).toContain(`t0=${CLOCK}`);
  });
  test('dangerous or malformed names fail BEFORE any process is spawned', async () => {
    for (const name of ['0t', 'T0', 'a-b', 'a;b', "a'b", 'a b', 'a:b', '', 'x'.repeat(33), 'ws\n']) {
      mockSpawn('');
      await expect(towerQuery(run, 'SELECT 1', { [name]: 'ok' })).rejects.toThrow('unsafe bind');
      expect(calls).toHaveLength(0);
      spy!.mockRestore(); spy = null;
    }
  });
  test('the value alphabet is unchanged: quotes, semicolons, newlines and over-long values fail before spawning', async () => {
    for (const value of ["2026-12-03'; DROP TABLE x; --", '2026-12-03\n08:12', '03/12/2026 08:12:01 UTC', 'x'.repeat(81), '']) {
      mockSpawn('');
      await expect(towerQuery(run, 'SELECT 1', { t0: value })).rejects.toThrow('unsafe bind t0');
      expect(calls).toHaveLength(0);
      spy!.mockRestore(); spy = null;
    }
  });
  test('names up to 32 characters with digits after the first are accepted (e.g. t0, q1_since, _x9)', async () => {
    for (const name of ['t0', 'q1_since', '_x9', 'a'.repeat(32)]) {
      mockSpawn('1\n');
      expect(await towerQuery(run, 'SELECT 1', { [name]: 'ok' })).toEqual([['1']]);
      spy!.mockRestore(); spy = null;
    }
  });
});
