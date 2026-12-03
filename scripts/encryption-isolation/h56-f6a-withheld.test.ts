// H56 F.6a oracle: offline question + roll on another device -> content re-sealed (0 instructions), local withheld notice,
// explicit Ask again -> one deferred initial instruction. Pure parsing/judging and the exact Tower filters (no Docker/Tower/browser).
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STEPS, UI } from './workflow/contract';
import {
  AUTHOR_INSTRUCTIONS_SQL, AUTHOR_MESSAGE_REVISIONS_SQL, askAgainClaimProblems, askAgainProblems, newApRows, nothingRanProblems,
  parseAuthorInstructions, parseAuthorRevisions, reconcileEvidenceProblems, withheldContentProblems, withheldNoticeProblems,
  type AuthorInstruction, type AuthorRevision,
} from './workflow/f6a';
import type { CapturedRequest, CapturedResponse } from './workflow/browser';

const U = (n: string) => `${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-8${n.repeat(3)}-${n.repeat(12)}`;
const M = 'a'.repeat(64);
const M2 = 'b'.repeat(64);
const CH = U('c');
const TH = U('d');
const thread = { channelId: CH, threadId: TH };
const revRow = (gen = '3', epoch = '3', extra: Partial<Record<'op' | 'th' | 'm', string>> = {}) =>
  [U('1'), U('2'), extra.m ?? M, extra.op ?? 'create', gen, epoch, CH, extra.th ?? TH, '2026-12-03 19:23:23+00'];
const rev = (over: Partial<AuthorRevision> = {}): AuthorRevision => ({ ...parseAuthorRevisions([revRow()])[0]!, ...over });
const inst = (over: Partial<AuthorInstruction> = {}): AuthorInstruction =>
  ({ instruction_uuid: U('9'), m_event_id: M, parent_instruction_uuid: '', status: 'admitted', created_at: '2026-12-03 19:24:00+00', ...over });

describe('exact Tower filters', () => {
  test('author revisions: workspace-wide message revisions by the author since t0, no DISTINCT, generation/epoch/thread columns', () => {
    for (const part of ["workspace_id = :'ws'::uuid", "family = 'message'", "author_pubkey = :'author'", "created_at >= :'t0'::timestamptz", 'policy_generation, epoch, channel_id, thread_id']) {
      expect(AUTHOR_MESSAGE_REVISIONS_SQL).toContain(part);
    }
    expect(AUTHOR_MESSAGE_REVISIONS_SQL).not.toContain('DISTINCT');
    expect(AUTHOR_MESSAGE_REVISIONS_SQL).not.toContain('thread_id = ');
  });
  test('author instructions: every instruction by the author since t0 with its parent, no DISTINCT', () => {
    for (const part of ["workspace_id = :'ws'::uuid", "author_pubkey = :'author'", "created_at >= :'t0'::timestamptz", "coalesce(parent_instruction_uuid::text, '')", 'status']) {
      expect(AUTHOR_INSTRUCTIONS_SQL).toContain(part);
    }
    expect(AUTHOR_INSTRUCTIONS_SQL).not.toContain('DISTINCT');
    expect(AUTHOR_INSTRUCTIONS_SQL).not.toContain('LIMIT');
  });
});

describe('typed parsers fail closed', () => {
  test('valid rows parse with numeric generation/epoch; no rows is empty', () => {
    expect(parseAuthorRevisions([])).toEqual([]);
    expect(parseAuthorRevisions([revRow()])[0]).toMatchObject({ policy_generation: 3, epoch: 3, channel_id: CH, thread_id: TH, operation: 'create' });
    expect(parseAuthorInstructions([[U('9'), M, '', 'admitted', 't']])[0]).toMatchObject({ parent_instruction_uuid: '', status: 'admitted' });
  });
  for (const [label, bad] of [
    ['too few columns', revRow().slice(0, 8)], ['bad generation', revRow('x')], ['bad epoch', revRow('3', '-1')],
    ['bad m_event', revRow('3', '3', { m: 'zz' })], ['bad operation', revRow('3', '3', { op: 'delete' })], ['bad thread', revRow('3', '3', { th: 'nope' })],
  ] as const) test(`revision: ${label}`, () => expect(() => parseAuthorRevisions([bad as unknown as string[]])).toThrow('malformed author revision'));
  for (const [label, bad] of [
    ['bad status', [U('9'), M, '', 'stale', 't']], ['bad parent', [U('9'), M, 'x', 'admitted', 't']], ['missing time', [U('9'), M, '', 'admitted', '']],
  ] as const) test(`instruction: ${label}`, () => expect(() => parseAuthorInstructions([bad as unknown as string[]])).toThrow('malformed author instruction'));
});

describe('withheldContentProblems (before Ask again)', () => {
  const ok = { revisions: [rev()], instructions: [], thread, generationAfter: 3, epochAfter: 3 };
  test('one create in thread T at the rolled generation/epoch with zero instructions passes', () => expect(withheldContentProblems(ok)).toEqual([]));
  test('M2-8 shape (web 2810): nothing stored after reconnecting fails', () => {
    expect(withheldContentProblems({ ...ok, revisions: [] })).toEqual(['expected exactly one message revision by the author since t0, Tower has 0']);
  });
  test('old generation/epoch, duplicate, wrong thread or update fail', () => {
    expect(withheldContentProblems({ ...ok, revisions: [rev({ policy_generation: 2, epoch: 2 })] }).join()).toMatch(/generation 2, expected the rolled generation 3.*epoch 2/);
    expect(withheldContentProblems({ ...ok, revisions: [rev(), rev({ m_event_id: M2 })] })).toContain('expected exactly one message revision by the author since t0, Tower has 2');
    expect(withheldContentProblems({ ...ok, revisions: [rev({ thread_id: U('e') })] })).toContain('the stored question is not in thread T');
    expect(withheldContentProblems({ ...ok, revisions: [rev({ operation: 'update' })] })).toContain('the stored question is not a create');
  });
  test('an automatic instruction or a Tower instruction_stale fails', () => {
    expect(withheldContentProblems({ ...ok, instructions: [inst()] }).join()).toContain('the request was not withheld');
    expect(withheldContentProblems({ ...ok, instructions: [inst({ status: 'instruction_stale' })] }).join()).toContain('wrong mechanism');
  });
});

describe('withheldNoticeProblems', () => {
  const ok = { visibleNotices: 1, rowRecordId: U('1'), rowAuthorIsAuthor: true, visibleStaleNotices: 0, storedRecordId: U('1') };
  test('one notice on the verified author row of the stored record passes', () => expect(withheldNoticeProblems(ok)).toEqual([]));
  test('missing, duplicate, other row, unverified author or a server stale notice fail', () => {
    expect(withheldNoticeProblems({ ...ok, visibleNotices: 0 })).toEqual(['expected exactly one visible withheld notice in thread T, found 0']);
    expect(withheldNoticeProblems({ ...ok, visibleNotices: 2 }).join()).toContain('found 2');
    expect(withheldNoticeProblems({ ...ok, rowRecordId: U('5') })).toContain('the withheld notice is not on the row of the stored question');
    expect(withheldNoticeProblems({ ...ok, rowAuthorIsAuthor: false })).toContain('the withheld notice row is not verified as authored by this account');
    expect(withheldNoticeProblems({ ...ok, visibleStaleNotices: 1 })).toContain('a server stale-instruction notice is visible (1)');
  });
});

describe('reconcileEvidenceProblems (author capture, metadata only)', () => {
  const base = 'http://127.0.0.1:47918/api/v4/flightdeck-pg/workspaces/' + U('a');
  const msgs = `${base}/channels/${CH}/messages`;
  const receipt = `${base}/encryption/receipts/${U('7')}`;
  const body = (gen: number, withI: boolean) => JSON.stringify({ thread_id: TH, expected_policy_generation: gen, e1: { m_event: {}, container_b64url: 'x', ...(withI ? { i_event: {} } : {}) } });
  const req = (at: string, method: string, url: string, b: string | null = null): CapturedRequest => ({ at, method, url, body: b, bodyBase64: null });
  const res = (at: string, method: string, url: string, status: number, code?: string): CapturedResponse => ({ at, method, url, status, ...(code ? { code } : {}) });
  const online = '2026-12-03T19:22:53.000Z';
  const fixed = {
    requests: [
      req('2026-12-03T19:22:52.616Z', 'POST', msgs, body(2, true)), // offline attempt (no response)
      req('2026-12-03T19:22:53.722Z', 'POST', msgs, body(2, true)),
      req('2026-12-03T19:22:53.766Z', 'GET', receipt),
      req('2026-12-03T19:23:23.865Z', 'POST', msgs, body(3, false)),
    ],
    responses: [
      res('2026-12-03T19:22:53.758Z', 'POST', msgs, 409, 'authority_changed'),
      res('2026-12-03T19:22:53.778Z', 'GET', receipt, 404),
      res('2026-12-03T19:23:23.950Z', 'POST', msgs, 201),
    ],
  };
  const input = { onlineAt: online, generationAfter: 3, threadId: TH };
  test('409 authority_changed -> receipt 404 before the next POST -> one accepted POST at the rolled generation with no instruction passes', () => {
    expect(reconcileEvidenceProblems(fixed.requests, fixed.responses, input)).toEqual([]);
  });
  test('M2-8 shape (web 2810): the same stale envelope refused again and again, never accepted, fails', () => {
    const responses = [fixed.responses[0]!, fixed.responses[1]!, res('2026-12-03T19:23:23.897Z', 'POST', msgs, 409)];
    const requests = [...fixed.requests.slice(0, 3), req('2026-12-03T19:23:23.865Z', 'POST', msgs, body(2, true))];
    expect(reconcileEvidenceProblems(requests, responses, input)).toEqual(['expected exactly one accepted message POST after the refusal, found 0']);
  });
  test('an accepted POST that still carries an instruction, an old fence or another thread fails', () => {
    const withI = [...fixed.requests.slice(0, 3), req('2026-12-03T19:23:23.865Z', 'POST', msgs, body(3, true))];
    expect(reconcileEvidenceProblems(withI, fixed.responses, input)).toEqual(['the accepted message POST carries an instruction (it must be withheld)']);
    const oldFence = [...fixed.requests.slice(0, 3), req('2026-12-03T19:23:23.865Z', 'POST', msgs, body(2, false))];
    expect(reconcileEvidenceProblems(oldFence, fixed.responses, input)).toEqual(['the accepted message POST is fenced at generation 2, expected 3']);
    expect(reconcileEvidenceProblems(fixed.requests, fixed.responses, { ...input, threadId: U('e') })).toEqual(['the accepted message POST is not a reply in thread T']);
  });
  test('no refusal, another refusal code, a POST before the receipt check, or an accepted receipt fail', () => {
    expect(reconcileEvidenceProblems(fixed.requests, fixed.responses.slice(1), input)).toEqual(['no message POST was refused (409) after going online']);
    const otherCode = [res('2026-12-03T19:22:53.758Z', 'POST', msgs, 409, 'stale_epoch'), ...fixed.responses.slice(1)];
    expect(reconcileEvidenceProblems(fixed.requests, otherCode, input)).toEqual(['the refusal code is stale_epoch, expected authority_changed']);
    const uncaptured = [res('2026-12-03T19:22:53.758Z', 'POST', msgs, 409), ...fixed.responses.slice(1)];
    expect(reconcileEvidenceProblems(fixed.requests, uncaptured, input)).toEqual(['the refusal code is not captured, expected authority_changed']);
    const postFirst = [fixed.requests[0]!, fixed.requests[1]!, req('2026-12-03T19:22:53.760Z', 'POST', msgs, body(3, false)), req('2026-12-03T19:22:53.766Z', 'GET', receipt)];
    const postFirstResponses = [fixed.responses[0]!, res('2026-12-03T19:22:53.770Z', 'POST', msgs, 201), res('2026-12-03T19:22:53.778Z', 'GET', receipt, 404)];
    expect(reconcileEvidenceProblems(postFirst, postFirstResponses, input)).toContain('the client did not check the author receipt before its next message POST');
    const acceptedReceipt = [fixed.responses[0]!, res('2026-12-03T19:22:53.778Z', 'GET', receipt, 200), fixed.responses[2]!];
    expect(reconcileEvidenceProblems(fixed.requests, acceptedReceipt, input)).toEqual(['the receipt check answered 200, expected 404 (not accepted)']);
  });
});

describe('Ask again and the AP', () => {
  test('exactly one admitted deferred initial instruction for the accepted message at the current generation passes', () => {
    expect(askAgainProblems({ instructions: [inst()], revision: rev(), currentGeneration: 3 })).toEqual([]);
  });
  test('none, a duplicate, a parent-bound resend, a stale status, another message or a moved generation fail', () => {
    expect(askAgainProblems({ instructions: [], revision: rev(), currentGeneration: 3 })).toEqual(['expected exactly one instruction by the author after Ask again, Tower has 0']);
    expect(askAgainProblems({ instructions: [inst(), inst({ instruction_uuid: U('8') })], revision: rev(), currentGeneration: 3 })[0]).toContain('Tower has 2');
    expect(askAgainProblems({ instructions: [inst({ parent_instruction_uuid: U('6') })], revision: rev(), currentGeneration: 3 })).toEqual(['the Ask again instruction has a parent (expected a deferred initial instruction)']);
    expect(askAgainProblems({ instructions: [inst({ status: 'instruction_stale' })], revision: rev(), currentGeneration: 3 })).toEqual(['the Ask again instruction is instruction_stale, expected admitted']);
    expect(askAgainProblems({ instructions: [inst({ m_event_id: M2 })], revision: rev(), currentGeneration: 3 })).toEqual(['the Ask again instruction is not bound to the accepted message']);
    expect(askAgainProblems({ instructions: [inst()], revision: rev(), currentGeneration: 4 })).toEqual(['the accepted message generation 3 is not the current generation 4']);
  });
  test('nothing runs before Ask again; afterwards only its claim, completed, with no outcome', () => {
    const before = { claims: [{ instruction_uuid: U('3'), state: 'completed' }], outcomes: [{ instruction_uuid: U('4'), outcome: 'authority_lost' }] };
    expect(nothingRanProblems(newApRows(before, before), { before: 5, after: 5 })).toEqual([]);
    const ran = { claims: [...before.claims, { instruction_uuid: U('9'), state: 'claimed' }], outcomes: [...before.outcomes, { instruction_uuid: U('9'), outcome: 'x' }] };
    expect(nothingRanProblems(newApRows(before, ran), { before: 5, after: 6 })).toHaveLength(3);
    const done = { claims: [...before.claims, { instruction_uuid: U('9'), state: 'completed' }], outcomes: before.outcomes };
    expect(askAgainClaimProblems(newApRows(before, done), U('9'))).toEqual([]);
    expect(askAgainClaimProblems(newApRows(before, before), U('9'))).toEqual(['the Ask again claim is missing, expected completed']);
    const extra = { claims: [...done.claims, { instruction_uuid: U('8'), state: 'completed' }], outcomes: [...before.outcomes, { instruction_uuid: U('9'), outcome: 'x' }] };
    expect(askAgainClaimProblems(newApRows(before, extra), U('9'))).toEqual(['another instruction was claimed', 'the Ask again instruction has a refusal outcome']);
  });
});

describe('F.6a contract and runner wiring', () => {
  const step = STEPS.find((s) => s.id === 'F.6a')!;
  const run = readFileSync(join(import.meta.dir, 'workflow/run.ts'), 'utf8');
  const body = run.slice(run.indexOf("session.step('F.6a'"), run.indexOf("session.step('F.4'"));
  test('needs the WEB44 withheld notice and Ask again hooks (and the server stale notice only as a negative)', () => {
    expect(UI.withheldInstruction.marker).toBe('data-testid="e1-withheld-instruction"');
    expect(UI.withheldAskAgain.marker).toBe('data-testid="e1-withheld-ask-again"');
    for (const key of ['withheldInstruction', 'withheldAskAgain', 'staleInstruction', 'sync'] as const) expect(step.needs).toContain(key);
    expect('askAgain' in UI).toBe(false);
    expect(step.title).toContain('withheld locally');
  });
  test('the step judges with the H56 oracle and no longer waits for a server stale notice or clicks the old resend', () => {
    for (const call of ['withheldContentProblems(', 'withheldNoticeProblems(', 'reconcileEvidenceProblems(', 'nothingRanProblems(', 'askAgainProblems(', 'askAgainClaimProblems(', "expectOneBotReply(A, t0, 'one bot reply to Ask again')", 'UI.withheldAskAgain.selector']) {
      expect(body).toContain(call);
    }
    expect(body).not.toContain('staleAdmissionProblem');
    expect(body).not.toContain('UI.staleInstruction.selector).last().waitFor');
    expect(body).not.toContain('Resend');
    // Ask again comes only after every pre-Ask-again judgement passed.
    expect(body.indexOf('if (findings.length) throw')).toBeLessThan(body.indexOf('await askAgain.click()'));
  });
});
