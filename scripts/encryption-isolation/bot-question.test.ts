// Harness 35 rev2: the M2 bot question is an explicit flightdeck_thread_read prompt at the pinned AP tool maximum (50)
// that never carries the private fact.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BOT_QUESTION, BOT_QUESTION_MODE, BOT_THREAD_READ_LIMIT, BOT_THREAD_READ_TOOL } from './workflow/bot';
import { answerCarriesFact, assertQuestionExcludesFact, generateCanaries } from './workflow/canaries';

const RUN_SOURCE = readFileSync(join(import.meta.dir, 'workflow', 'run.ts'), 'utf8');
// Optional local check against the AP checkout the run image is built from (ENC_ISO_AP_SOURCE = that checkout's root;
// read as text only, never imported). Without it (e.g. CI) the check is skipped; the required fix is the name/limit above.
const AP_SOURCE = process.env.ENC_ISO_AP_SOURCE ?? '';
const AP_TOOL_CONTRACT = AP_SOURCE ? join(AP_SOURCE, 'src/agents/pi-e1/e1-pi-tool-contract.ts') : '';

describe('M2 bot question (harness 35)', () => {
  test('is the exact explicit flightdeck_thread_read prompt at the model-facing tool maximum', () => {
    expect(BOT_QUESTION).toBe('Read all messages in this thread with flightdeck_thread_read (limit 50). What is the code word I mentioned earlier? Reply with the code word.');
    expect(BOT_THREAD_READ_TOOL).toBe('flightdeck_thread_read');
    expect(BOT_THREAD_READ_LIMIT).toBe(50);
    expect(BOT_QUESTION.match(/\bflightdeck_thread_read\b/g)).toHaveLength(1);
    expect(BOT_QUESTION.match(/\(limit (\d+)\)/)?.[1]).toBe('50');
    expect(BOT_QUESTION_MODE).toBe('explicit_thread_read_limit_50');
  });

  test.skipIf(!AP_TOOL_CONTRACT || !existsSync(AP_TOOL_CONTRACT))('matches the PINNED AP restricted-Pi tool schema (name, action, limit maximum), not the NStack client clamp', () => {
    const source = readFileSync(AP_TOOL_CONTRACT, 'utf8');
    const tools = [...source.matchAll(/name:\s*"([a-z_]+)",\s*action:\s*"([a-z_]+)"/g)].map((m) => ({ name: m[1], action: m[2] }));
    // Exactly one model-facing tool, and it is the one the question names; its action is what the audit judge counts.
    expect(tools).toEqual([{ name: BOT_THREAD_READ_TOOL, action: 'thread_read' }]);
    const limit = /limit:\s*\{\s*type:\s*"integer",\s*minimum:\s*(\d+),\s*maximum:\s*(\d+)/.exec(source);
    expect(limit).not.toBeNull();
    expect(Number(limit![1])).toBeLessThanOrEqual(BOT_THREAD_READ_LIMIT);
    // The question asks for exactly the schema maximum: anything larger fails Pi argument validation before the AP.
    expect(Number(limit![2])).toBe(BOT_THREAD_READ_LIMIT);
  });

  test('never contains the private fact, for many generated facts', () => {
    for (let i = 0; i < 200; i += 1) {
      const fact = generateCanaries().botFact;
      expect(() => assertQuestionExcludesFact(BOT_QUESTION, fact)).not.toThrow();
      expect(answerCarriesFact(BOT_QUESTION, fact)).toBe(false);
    }
  });

  test('the exclusion guard still refuses a question that leaks the fact', () => {
    const fact = generateCanaries().botFact;
    expect(() => assertQuestionExcludesFact(`${BOT_QUESTION} Hint: ${fact.split(' ').at(-1)}`, fact)).toThrow();
  });

  test('run.ts asks only the shared question, keeps the fact guard and records the qualification mode', () => {
    expect(RUN_SOURCE).toMatch(/import \{[^}]*\bBOT_QUESTION\b[^}]*\bBOT_QUESTION_MODE\b[^}]*\} from '\.\/bot'/);
    expect(RUN_SOURCE).not.toMatch(/const BOT_QUESTION\b/);
    expect(RUN_SOURCE).not.toContain('code word I mentioned earlier in this thread');
    for (const call of RUN_SOURCE.match(/sendThreadMention\([^)]*\)/g) ?? []) expect(call).toBe('sendThreadMention(A, bot, BOT_QUESTION)');
    expect(RUN_SOURCE).toContain('assertQuestionExcludesFact(BOT_QUESTION, canaries.botFact);');
    expect(RUN_SOURCE).toContain('evidenceRows.m22 = { questionMode: BOT_QUESTION_MODE,');
    expect(RUN_SOURCE).toContain('return `${BOT_QUESTION_MODE}: execution ');
    // The strict judges stay in M2.2: full-thread digest, single claim/execution, emissions and fact check.
    for (const kept of ['judgeThreadReadBinding({', 'expectedDigest: asked.expected.digest', 'judgeEmissions(emissions)', "if (asked.expected.count < 2)", 'answerCarriesFact(replyText, canaries.botFact)']) expect(RUN_SOURCE).toContain(kept);
  });
});
