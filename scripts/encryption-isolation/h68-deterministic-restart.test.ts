// Harness 68: deterministic F.4 = REAL AP restart mid-claim with the AP reasoner hold (design enc12-f4d rev7: driver + c872 AP part + 7e8).
// Pure parsers/judges with AP-exact log lines (util.format, as the AP DailyLogWriter) and a real signed I event, plus static wiring of run.ts,
// ap.ts and the bound pin. The optional AP-source cross-check runs only with ENC_ISO_AP_SOURCE (a read-only AP checkout).
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { format } from 'node:util';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { DETERMINISTIC_NOT_APPLICABLE, E1_DET_HOLD_BOUND_LITERAL, E1_DET_HOLD_BOUND_MS, E1_DET_HOLD_PATH, E1_DET_RESTART_MARGIN_MS, holdMarginCheck } from './lib';
import { holdStatusHeld, judgeHoldBeforeRestart, judgeResumeAfterRestart, parseHoldMarkers, parseHoldStatus, parseInstructionExpiry, type HoldMarkers, type HoldStatus } from './workflow/bot';

const E = 'a1b2c3d4-0000-4000-8000-000000000001', IU = 'a1b2c3d4-0000-4000-8000-000000000002';
const line = (level: 'INFO' | 'WARN', entry: unknown, tag = '[workspace-e1-deterministic]') => `2026-12-04T01:00:00.000Z [${level}] ${format(tag, entry)}`;
const OBS = line('INFO', { event: 'hold-observed', execution_id: E, instruction_uuid: IU });
const held: HoldStatus = { present: true, type: 'regular empty file', uid: 1001, mode: '600', size: 0, procUid: 1001 };
const absent: HoldStatus = { present: false, type: null, uid: null, mode: null, size: null, procUid: 1001 };
const none: HoldMarkers = { observed: [], invalid: 0, malformed: 0 };
const err = (fn: () => unknown) => { try { fn(); return ''; } catch (e) { return (e as Error).message; } };

describe('H68 constants and the expiry margin (MUST-FIX 2)', () => {
  test('one bound value pinned: 10 min hold + 2 min restart margin (fits the web 15 min TTL); exact AP literal; NA list empty', () => {
    expect(E1_DET_HOLD_BOUND_MS).toBe(600_000);
    expect(E1_DET_RESTART_MARGIN_MS).toBe(120_000);
    expect(E1_DET_HOLD_BOUND_MS + E1_DET_RESTART_MARGIN_MS).toBeLessThan(15 * 60 * 1000); // web content.js INSTRUCTION_TTL_SECONDS = 900
    expect(E1_DET_HOLD_BOUND_LITERAL).toBe('DETERMINISTIC_HOLD_BOUND_MS = 600_000');
    expect(E1_DET_HOLD_PATH).toBe('/app/data/workspace-e1-executor/deterministic-hold');
    expect(Object.keys(DETERMINISTIC_NOT_APPLICABLE)).toEqual([]);
  });
  test('holdMarginCheck: TTL must exceed bound + margin (720 000 ms) strictly; a fresh 15 min instruction passes', () => {
    expect(holdMarginCheck(1_000 + 721, 1_000)).toMatchObject({ ok: true, expiresInMs: 721_000 });
    expect(holdMarginCheck(1_000 + 720, 1_000).ok).toBe(false);
    expect(holdMarginCheck(1_000 + 600, 1_000).reason).toMatch(/need > 720000 ms/);
    expect(holdMarginCheck(1_000 + 900 - 30, 1_000).ok).toBe(true); // admitted 30 s ago with the web's 900 s TTL
    expect(holdMarginCheck(NaN, 1_000).ok).toBe(false);
  });
  test('parseInstructionExpiry reads I[23] of a real signed nstack-instruction-v2 event; refuses others', () => {
    const sk = generateSecretKey();
    const content = (exp: string) => JSON.stringify(['nstack-instruction', '2', ...Array.from({ length: 21 }, (_, i) => `f${i}`), exp, 'x']);
    const ev = (o: { kind?: number; tag?: string; exp?: string } = {}) => finalizeEvent({ kind: o.kind ?? 9339, created_at: 1_800_000_000, tags: [['protocol', o.tag ?? 'nstack-instruction-v2']], content: content(o.exp ?? '1800003600') }, sk);
    expect(parseInstructionExpiry(JSON.stringify(ev()))).toBe(1_800_003_600);
    expect(err(() => parseInstructionExpiry(JSON.stringify(ev({ kind: 9338 }))))).toMatch(/nstack-instruction-v2/);
    expect(err(() => parseInstructionExpiry(JSON.stringify({ ...ev(), content: content('1800009999') })))).toMatch(/signature/);
    expect(err(() => parseInstructionExpiry(JSON.stringify(ev({ exp: 'soon' }))))).toMatch(/I\[23\]/);
    expect(err(() => parseInstructionExpiry(''))).toMatch(/nstack-instruction-v2/);
  });
});

describe('H68 hold markers and status (AP-exact lines)', () => {
  test('exactly the {event, execution_id, instruction_uuid} INFO marker; WARN hold-invalid counted; anything else malformed', () => {
    expect(parseHoldMarkers(OBS)).toEqual({ observed: [{ execution_id: E, instruction_uuid: IU }], invalid: 0, malformed: 0 });
    expect(parseHoldMarkers(line('WARN', { event: 'hold-invalid' })).invalid).toBe(1);
    for (const bad of [line('INFO', { event: 'hold-observed', execution_id: E }), line('INFO', { event: 'hold-observed', execution_id: E, instruction_uuid: IU, session_id: 's' }),
      line('WARN', { event: 'hold-observed', execution_id: E, instruction_uuid: IU }), line('INFO', { event: 'hold-invalid' }), line('INFO', { event: 'other', execution_id: E, instruction_uuid: IU })]) {
      expect(parseHoldMarkers(bad).malformed, bad).toBe(1);
      expect(parseHoldMarkers(bad).observed).toEqual([]);
    }
    expect(parseHoldMarkers(line('INFO', { event: 'hold-observed', execution_id: E, instruction_uuid: IU }, '[workspace-e1-tool]'))).toEqual(none);
    expect(parseHoldMarkers(`2026-12-04T01:00:00.000Z [INFO] user said ${format('[workspace-e1-deterministic]', { event: 'hold-observed', execution_id: E, instruction_uuid: IU })}`)).toEqual(none);
  });
  test('status parse + held = regular empty 0600 of the AP uid', () => {
    expect(parseHoldStatus('1001\nregular empty file|1001|600|0\n')).toEqual(held);
    expect(parseHoldStatus('1001\nabsent')).toEqual(absent);
    expect(holdStatusHeld(held)).toBe(true);
    for (const s of [{ ...held, uid: 0 }, { ...held, mode: '644' }, { ...held, size: 1, type: 'regular file' }, { ...held, type: 'symbolic link' }, absent]) expect(holdStatusHeld(s)).toBe(false);
    for (const bad of ['', 'x\nabsent', '1001', '1001\nregular empty file|1001|600', '1001\nabsent\nextra']) expect(err(() => parseHoldStatus(bad)), bad).toMatch(/unexpected/);
  });
});

describe('H68 judges (pre-restart pause, post-restart single resume)', () => {
  const claim = { state: 'claimed', execution_id: E, lease_generation: 1 };
  const preOk = { claim, markers: parseHoldMarkers(OBS), instructionUuid: IU, hold: held, toolAuditsForE: 0, botRevisions: 0, gateBefore: 4, gateNow: 4 };
  test('before the restart: live claim + one marker for E + held file + no effect + no model connection', () => {
    expect(judgeHoldBeforeRestart(preOk)).toEqual([]);
    const cases: [Partial<typeof preOk>, RegExp][] = [
      [{ claim: undefined }, /no live claim/], [{ claim: { ...claim, state: 'completed' } }, /no live claim/],
      [{ markers: none }, /exactly one hold-observed/], [{ markers: parseHoldMarkers(`${OBS}\n${OBS}`) }, /saw 2/],
      [{ markers: parseHoldMarkers(line('INFO', { event: 'hold-observed', execution_id: 'other', instruction_uuid: IU })) }, /0 for it/],
      [{ markers: { ...parseHoldMarkers(OBS), invalid: 1 } }, /hold-invalid 1/], [{ hold: { ...held, mode: '644' } }, /not a regular empty 0600/],
      [{ toolAuditsForE: 1 }, /tool audit/], [{ botRevisions: 1 }, /bot reply revision/], [{ gateNow: 5 }, /model gate connections 4 -> 5/],
    ];
    for (const [o, re] of cases) expect(judgeHoldBeforeRestart({ ...preOk, ...o }).join('; ')).toMatch(re);
  });
  const read = { sessionId: 'e1-exec-1', execution_id: E, instruction_uuid: IU, action: 'thread_read', status: 200, record_count: 3, records_digest: 'd'.repeat(64) };
  const postOk = { held: claim, done: { state: 'completed', execution_id: E, lease_generation: 2 }, markersAfter: none, holdAfter: absent, toolAuditsAfter: [read], expectedDigest: 'd'.repeat(64), botRevisions: 1, gateBefore: 4, gateAfter: 4 };
  test('after the restart: same execution, higher lease, exactly one read bound to E with the digest, one reply, no hold, no model connection', () => {
    expect(judgeResumeAfterRestart(postOk)).toEqual([]);
    const cases: [Partial<typeof postOk>, RegExp][] = [
      [{ done: undefined }, /not completed/], [{ done: { ...postOk.done, execution_id: 'x' } }, /execution_id changed/], [{ done: { ...postOk.done, lease_generation: 1 } }, /lease generation/],
      [{ markersAfter: parseHoldMarkers(OBS) }, /hold records after the restart/], [{ holdAfter: held }, /still present/],
      [{ toolAuditsAfter: [] }, /saw 0/], [{ toolAuditsAfter: [read, read] }, /saw 2/], [{ toolAuditsAfter: [{ ...read, records_digest: 'e'.repeat(64) }] }, /digest/],
      [{ toolAuditsAfter: [read, { ...read, action: 'thread_write' }] }, /unexpected tool action/], [{ botRevisions: 2 }, /exactly one bot reply/], [{ botRevisions: 0 }, /exactly one bot reply/],
      [{ gateAfter: 6 }, /model gate/],
    ];
    for (const [o, re] of cases) expect(judgeResumeAfterRestart({ ...postOk, ...o }).join('; ')).toMatch(re);
  });
});

describe('H68 static wiring', () => {
  const src = readFileSync(join(import.meta.dir, 'workflow/run.ts'), 'utf8');
  const ap = readFileSync(join(import.meta.dir, 'workflow/ap.ts'), 'utf8');
  const slice = (s: string, from: string, to: string) => { const a = s.indexOf(from); const b = s.indexOf(to, a + 1); expect(a, from).toBeGreaterThan(0); expect(b, to).toBeGreaterThan(a); return s.slice(a, b); };
  let baseRun = '';
  try { baseRun = execFileSync('git', ['show', 'HEAD:scripts/encryption-isolation/workflow/run.ts'], { cwd: join(import.meta.dir, '../..'), encoding: 'utf8' }); } catch { baseRun = ''; }
  test('deterministic F.4 order: margin -> hold set (before release) -> claim -> marker -> pre judge -> REAL restart -> hold gone -> one reply -> post judge + emissions -> egress (H69)', () => {
    const f4 = slice(src, 'const deterministicF4 = async () => {', "if (deterministic) await session.step('F.4', deterministicF4);");
    const order = ['holdMarginCheck(parseInstructionExpiry(', "if (!check.ok) throw new Error(`F.4 precondition", "await apReasonerHold(ref(), 'set');", 'await release();', "'the claim (lease 1) while the reasoner is held'",
      "'the hold-observed marker for the held turn'", 'judgeHoldBeforeRestart({', "if (pre.length) throw", "spawnEncIso(['restart-autopilot', runId])", "const holdAfter = await apReasonerHold(ref(), 'status');",
      "expectOneBotReply(A, asked.t0, 'the resumed bot reply')", 'judgeResumeAfterRestart({', "gateAfter: Number((await encIsoJson(['model-hold', runId, 'status'])).connections)", '...judgeEmissions(emissions)',
      "spawnEncIso(['egress-probe', runId])", 'latestEgressProbeProblem(run.evidence, Boolean(run.config.model), startedAfter)', 'if (egress) post.push(', 'if (post.length) throw'];
    let at = -1; for (const n of order) { const i = f4.indexOf(n, at + 1); expect(i, n).toBeGreaterThan(at); at = i; }
    expect(f4.match(/apReasonerHold\(ref\(\), 'set'\)/g)).toHaveLength(1);
    expect(src).not.toMatch(/apReasonerHold\([^)]*'clear'\)/); // the restart is the release; clear is for root's quiesced recovery only
    expect(f4).toContain('windowText(logsAtHold, logsAfter)'); // markers/audits after the restart are judged on the post-restart window only
  });
  test('H69: no harness model-gate traffic inside the deterministic F.4 counter window (gateBefore .. gateAfter); one mandatory probe after it', () => {
    const f4 = slice(src, 'const deterministicF4 = async () => {', "if (deterministic) await session.step('F.4', deterministicF4);");
    const window = slice(f4, "const gateBefore = Number((await encIsoJson(['model-hold', runId, 'status'])).connections);", "gateAfter: Number((await encIsoJson(['model-hold', runId, 'status'])).connections)");
    for (const call of ["'egress-probe'", "'model-smoke'", "'model-hold', runId, 'hold'", "'model-hold', runId, 'release'"]) expect(window, call).not.toContain(call);
    expect(f4.match(/spawnEncIso\(\['egress-probe', runId\]\)/g)).toHaveLength(1);
    expect(f4.match(/const gateBefore = /g)).toHaveLength(1);
    expect(f4).toContain('gateBefore, gateAfter: Number('); // the post judge still compares the unchanged pre-ask baseline (exact equality in judgeResumeAfterRestart)
    expect(f4).not.toMatch(/gateBefore\s*[+-]|gateAfter\s*[+-]|\bgateBefore\s*=(?!\s*Number\(\(await encIsoJson\(\['model-hold', runId, 'status'\]\)\)\.connections\);)/); // no re-baseline or arithmetic
  });
  test('Pi F.4 body is byte-identical to the H67 base; M2.0 deterministic branch requires the exact AP bound literal', () => {
    if (baseRun) expect(slice(src, "else await session.step('F.4', async () => {", "await session.step('F.5'")).toBe(slice(baseRun, "else await session.step('F.4', async () => {", "await session.step('F.5'"));
    const det = slice(src, 'if (deterministic) {', "evidenceRows.executor = { executor_mode: 'pi + pinned local model' };");
    expect(det).toContain("'grep', '-F', '-q', E1_DET_HOLD_BOUND_LITERAL, run.config.sources.autopilotRevision, '--', 'src/agent-chat/workspace-e1-deterministic-runner.ts'");
  });
  test('ap.ts: deterministic-only, AP user, umask 077 + noclobber set, stat status, clear only as an explicit verb', () => {
    const fn = slice(ap, 'export async function apReasonerHold(', 'export async function apHasExecutable(');
    expect(fn).toContain("if (e1ReasonerOf(run.config) !== E1_DETERMINISTIC_REASONER) throw");
    expect(fn).toContain('umask 077 && set -C && : > ${P}');
    expect(fn).toContain("stat -c '%F|%u|%a|%s' ${P}");
    expect(fn).not.toMatch(/--user|chmod|chown/);
  });
  const AP = process.env.ENC_ISO_AP_SOURCE;
  test.skipIf(!AP || !existsSync(join(AP ?? '', 'src/agent-chat/workspace-e1-deterministic-runner.ts')))('AP source cross-check (read-only): the AP enforces exactly the harness hold bound', () => {
    const runner = readFileSync(join(AP!, 'src/agent-chat/workspace-e1-deterministic-runner.ts'), 'utf8');
    expect(runner).toContain(E1_DET_HOLD_BOUND_LITERAL);
    expect(runner).toContain('"deterministic-hold"');
    expect(runner).toContain('hold-observed');
  });
});
