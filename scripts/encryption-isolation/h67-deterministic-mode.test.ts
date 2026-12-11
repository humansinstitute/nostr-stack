// Harness 67: explicit recorded executor reasoning mode (deterministic-thread-fact-v1 = AP option-A runner, no model) beside the unchanged Pi mode.
// Pure helpers, Session.notApplicable, and static wiring of run.ts (M2.0 branch, M2.2 counter-proof, F.4 not applicable, exit code) and
// enc-iso.ts (activate --reasoner contract). Existing M2.2/F.6a/F.6b judges must stay byte-identical.
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  autopilotContainerArgs, DETERMINISTIC_NOT_APPLICABLE, DETERMINISTIC_NOT_QUALIFIED, E1_DETERMINISTIC_REASONER, E1_PI_TOOL_POLICY, e1ExecutorEnv, e1ReasonerOf,
  nextE1Reasoner, reasonerEnvProblem, runNames,
} from './lib';
import { Session } from './workflow/ui';

const DET = E1_DETERMINISTIC_REASONER;
const base = { topology: 'egress-v1' as const, model: { id: 'm' }, e1Executor: true };
const PI_ENV = ['-e', 'WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1', '-e', `ENC_ISO_PI_TOOL_POLICY=${E1_PI_TOOL_POLICY}`];
const err = (fn: () => unknown) => { try { fn(); return ''; } catch (e) { return (e as Error).message; } };

describe('H67 executor env per recorded mode', () => {
  test('Pi (absent) is byte-identical to H64; deterministic swaps ONLY the Pi tool policy for the exact reasoner (mode-exclusive)', () => {
    expect(e1ExecutorEnv(base)).toEqual(PI_ENV);
    expect(e1ExecutorEnv({ ...base, e1Reasoner: DET })).toEqual(['-e', 'WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1', '-e', `ENC_ISO_E1_REASONER=${DET}`]);
    expect(e1ExecutorEnv({ ...base, e1Reasoner: DET }).join(' ')).not.toContain('ENC_ISO_PI_TOOL_POLICY');
  });
  test('refuses a reasoner without the restricted executor, an unknown value, or a Pi run without a model', () => {
    expect(err(() => e1ExecutorEnv({ ...base, e1Executor: false, e1Reasoner: DET }))).toMatch(/requires the restricted E1 executor/);
    expect(err(() => e1ExecutorEnv({ ...base, e1Reasoner: 'llm-v2' as any }))).toMatch(/unknown recorded E1 reasoner/);
    expect(err(() => e1ExecutorEnv({ ...base, model: undefined }))).toMatch(/--with-model/);
    expect(e1ExecutorEnv({ ...base, model: undefined, e1Reasoner: DET })).toEqual(['-e', 'WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1', '-e', `ENC_ISO_E1_REASONER=${DET}`]);
    expect(e1ExecutorEnv({ ...base, model: undefined, e1Reasoner: 'scripted-cli-v1' })).toContain('WINGMAN_E1_EXECUTOR_TOOL_PROFILE=cli-v1');
    expect(err(() => e1ExecutorEnv({ ...base, e1Reasoner: 'scripted-cli-v1' }))).toMatch(/model-free/);
    expect(e1ReasonerOf({})).toBe('pi');
  });
  test('container args differ between modes by exactly the one env pair (same boundary, mounts, tmpfs, limits, model env kept present)', () => {
    const names = runNames('enc12i');
    const cfg = { ...base, urls: { tower: 'http://t', s3: '', relay: 'ws://r', autopilot: 'http://a', webA: '', webB: '' }, ports: { model: 47919 } as any, names };
    const pi = autopilotContainerArgs({ config: cfg as any, modelKeyPath: '/k', runtimeUser: { uid: 1000, gid: 1000 }, image: 'sha256:x' });
    const det = autopilotContainerArgs({ config: { ...cfg, e1Reasoner: DET } as any, modelKeyPath: '/k', runtimeUser: { uid: 1000, gid: 1000 }, image: 'sha256:x' });
    expect(det.length).toBe(pi.length);
    const diff = pi.map((v, i) => [v, det[i]]).filter(([a, b]) => a !== b);
    expect(diff).toEqual([[`ENC_ISO_PI_TOOL_POLICY=${E1_PI_TOOL_POLICY}`, `ENC_ISO_E1_REASONER=${DET}`]]);
    expect(det.some((v) => v.startsWith('ENC_ISO_MODEL_BASE_URL='))).toBe(true);
  });
});

describe('H67 M2.0 env check (reasonerEnvProblem)', () => {
  const host = 'WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1';
  test('deterministic: exactly one exact reasoner entry and no Pi tool policy', () => {
    expect(reasonerEnvProblem([host, `ENC_ISO_E1_REASONER=${DET}`], DET)).toBeNull();
    expect(reasonerEnvProblem([host], DET)).toMatch(/exactly once \(found 0\)/);
    expect(reasonerEnvProblem([`ENC_ISO_E1_REASONER=${DET}`, `ENC_ISO_E1_REASONER=${DET}`], DET)).toMatch(/found 2/);
    expect(reasonerEnvProblem([`ENC_ISO_E1_REASONER=${DET}x`], DET)).toMatch(/unexpected value/);
    expect(reasonerEnvProblem([`ENC_ISO_E1_REASONER=${DET}`, `ENC_ISO_PI_TOOL_POLICY=${E1_PI_TOOL_POLICY}`], DET)).toMatch(/mode-exclusive/);
  });
  test('Pi: no reasoner entry at all', () => {
    expect(reasonerEnvProblem([host, `ENC_ISO_PI_TOOL_POLICY=${E1_PI_TOOL_POLICY}`], 'pi')).toBeNull();
    expect(reasonerEnvProblem([`ENC_ISO_E1_REASONER=${DET}`], 'pi')).toMatch(/Pi mode/);
  });
});

describe('H67 activation contract (nextE1Reasoner, inside replace-autopilot activate)', () => {
  test('absent keeps the recorded mode; pi clears; deterministic sets (restricted executor only)', () => {
    expect(nextE1Reasoner({ recorded: undefined, flag: undefined, recover: false, e1Executor: true })).toBeUndefined();
    expect(nextE1Reasoner({ recorded: DET, flag: undefined, recover: false, e1Executor: true })).toBe(DET);
    expect(nextE1Reasoner({ recorded: DET, flag: 'pi', recover: false, e1Executor: true })).toBeUndefined();
    expect(nextE1Reasoner({ recorded: undefined, flag: DET, recover: false, e1Executor: true })).toBe(DET);
    expect(nextE1Reasoner({ recorded: DET, flag: undefined, recover: true, e1Executor: true })).toBe(DET);
  });
  test('refuses --reasoner with --recover (exact rollback), unknown values, deterministic without the executor, and a bad recorded value', () => {
    expect(err(() => nextE1Reasoner({ recorded: undefined, flag: DET, recover: true, e1Executor: true }))).toMatch(/refused with --recover/);
    expect(err(() => nextE1Reasoner({ recorded: DET, flag: 'pi', recover: true, e1Executor: true }))).toMatch(/refused with --recover/);
    expect(err(() => nextE1Reasoner({ recorded: undefined, flag: 'llm', recover: false, e1Executor: true }))).toMatch(/must be pi,/);
    expect(err(() => nextE1Reasoner({ recorded: undefined, flag: DET, recover: false, e1Executor: false }))).toMatch(/restricted E1 executor/);
    expect(err(() => nextE1Reasoner({ recorded: 'x' as any, flag: undefined, recover: false, e1Executor: true }))).toMatch(/unknown recorded/);
  });
});

describe('H67 Session.notApplicable', () => {
  test("records 'untested' with the reason, never runs a body, never halts later steps", async () => {
    const session = new Session({} as any, []) as any;
    session.haltOnFailure = true;
    session.notApplicable('F.4', 'not applicable (unit)');
    expect(session.results.get('F.4')).toBe('untested');
    expect(session.rows.at(-1)).toMatchObject({ id: 'F.4', status: 'untested', detail: 'not applicable (unit)' });
    let ran = false;
    await session.step('F.5', async () => { ran = true; return 'ok'; });
    expect(session.results.get('F.5')).not.toBe('pass'); // F.5 needs M2.2 (not passed in this unit) -> blocked by prerequisite, not by a halt
    expect(session.rows.at(-1).detail).toMatch(/prerequisite not passed/);
    expect(ran).toBe(false);
    expect(err(() => session.notApplicable('F.4', 'again'))).toMatch(/already recorded/);
    expect(err(() => session.notApplicable('F.99', 'x'))).toMatch(/unknown step/);
  });
  test('honest labelling lists', () => {
    expect([...DETERMINISTIC_NOT_QUALIFIED]).toEqual(['LLM tool choice and reasoning', 'Pi/ACP turn evidence', 'required-output (tool_choice required) gate', 'local inference / TEE', 'Codex']);
    expect(Object.keys(DETERMINISTIC_NOT_APPLICABLE)).toEqual([]); // H68: F.4 runs in both modes
  });
});

describe('H67 static wiring', () => {
  const src = readFileSync(join(import.meta.dir, 'workflow/run.ts'), 'utf8');
  const slice = (s: string, from: string, to: string) => { const a = s.indexOf(from); const b = s.indexOf(to, a + 1); expect(a, from).toBeGreaterThan(0); expect(b, to).toBeGreaterThan(a); return s.slice(a, b); };
  let baseRun = '';
  try { baseRun = execFileSync('git', ['show', 'HEAD:scripts/encryption-isolation/workflow/run.ts'], { cwd: join(import.meta.dir, '../..'), encoding: 'utf8' }); } catch { baseRun = ''; }
  test('M2.0: reasoner env checked in both modes; deterministic branch has no Pi/model prerequisites; the Pi branch keeps every H64 check', () => {
    const m20 = slice(src, "await session.step('M2.0'", "await session.step('M2.1'");
    const det = slice(m20, 'if (deterministic) {', "evidenceRows.executor = { executor_mode: 'pi + pinned local model' };");
    const pi = m20.slice(m20.indexOf("evidenceRows.executor = { executor_mode: 'pi + pinned local model' };"));
    expect(m20.indexOf('reasonerEnvProblem(inspect.env, reasoner)')).toBeLessThan(m20.indexOf('if (deterministic) {'));
    for (const forbidden of ['toolPolicyEnvProblem', 'latestModelSmokePassedAfter', 'apHasExecutable', 'ENC_ISO_MODEL_BASE_URL']) expect(det, forbidden).not.toContain(forbidden);
    for (const required of ["'noexec', 'nosuid', 'nodev', 'mode=0700'", 'inspect.memory === inspect.memorySwap', 'modelGateStatus()', 'DETERMINISTIC_NOT_QUALIFIED']) expect(det, required).toContain(required);
    for (const kept of ['toolPolicyEnvProblem(inspect.env)', "'ENC_ISO_MODEL_BASE_URL', 'ENC_ISO_MODEL_ID', 'ENC_ISO_MODEL_KEY_FILE'", '/deterministic/i.test(e)', 'latestModelSmokePassedAfter(run.evidence, inspect.startedAt)', 'apHasExecutable(']) expect(pi, kept).toContain(kept);
  });
  test('M2.2 judges unchanged; deterministic adds only the model-gate counter-proof', () => {
    const m22 = slice(src, "await session.step('M2.2'", "await session.step('M2.3'");
    for (const judge of ['judgeThreadReadBinding(', '...judgeEmissions(emissions)', '...notifications.problems', "filter((action) => action !== 'thread_read')", 'answerCarriesFact(replyText, canaries.botFact)']) expect(m22, judge).toContain(judge);
    expect(m22).toContain('if (!Number.isInteger(gateBefore) || gateAfter !== gateBefore) findings.push(');
    if (baseRun) {
      const baseM22 = slice(baseRun, "await session.step('M2.2'", "await session.step('M2.3'");
      const strip = (s: string) => s.split('\n').filter((l) => !/gateBefore|gateAfter|deterministic|H67|m22model|^\s*\}\s*$/.test(l)).join('\n');
      expect(strip(m22)).toBe(strip(baseM22));
    }
  });
  test('F.6a/F.6b preserve the base checks; F.4 runs in both modes (H68); exit code allows only the listed untested steps', () => {
    const f6aEnd = (s: string) => (s.includes('// H68: deterministic F.4') ? '// H68: deterministic F.4' : s.includes("if (deterministic) session.notApplicable('F.4'") ? "if (deterministic) session.notApplicable('F.4'" : "await session.step('F.4'");
    if (baseRun) for (const [a, b] of [["await session.step('F.6b'", "await session.step('F.6a'"], ["await session.step('F.6a'", 'F6A_END']] as const) {
      expect(slice(src, a, b === 'F6A_END' ? f6aEnd(src) : b).replaceAll('modelGateStatus()', "encIsoJson(['model-hold', runId, 'status'])")).toBe(slice(baseRun, a, b === 'F6A_END' ? f6aEnd(baseRun) : b));
    }
    expect(src).toContain("if (deterministic) await session.step('F.4', deterministicF4);\n    else await session.step('F.4', async () => {");
    expect(src).toContain("const allowedUntested = (row: { id: string; status: string }) => deterministic && row.status === 'untested' && Object.hasOwn(DETERMINISTIC_NOT_APPLICABLE, row.id);");
    expect(src).toContain("if (summary.steps.some((row) => row.status !== 'pass' && !allowedUntested(row))) process.exitCode = 7;");
    expect(src).toContain('latestEgressProbeProblem(run.evidence, Boolean(run.config.model), after)');
  });
  test('enc-iso activate: mode validated before any change, container built from the activation config, recorded only after a valid start', () => {
    const enc = readFileSync(join(import.meta.dir, 'enc-iso.ts'), 'utf8');
    const act = slice(enc, 'async function replaceAutopilotActivate(', '// ---------- main ----------');
    const order = ['nextE1Reasoner({ recorded: config.e1Reasoner, flag: reasonerFlag, recover', "writePrivate(join(backupDir, 'run.json')", "'docker', 'stop'", 'config: activationConfig,', 'replacement stopped; run image and run.json unchanged', 'if (targetReasoner) saved.e1Reasoner = targetReasoner; else delete saved.e1Reasoner;', 'saveConfig(runId, saved);'];
    let at = -1; for (const n of order) { const i = act.indexOf(n, at + 1); expect(i, n).toBeGreaterThan(at); at = i; }
    expect(act).toContain('toReasoner: e1ReasonerOf({ e1Reasoner: targetReasoner })');
    expect(enc).toContain("flags.has('recover'), flags.get('reasoner'));");
  });
});
