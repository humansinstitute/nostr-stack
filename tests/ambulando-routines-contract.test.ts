import { describe, expect, test } from 'bun:test';
import * as C from '../src/apps/ambulando-routines/contract';

const base: C.AppBase = { workspaceId: '00000000-0000-4000-8000-000000000001', appNpub: 'npub1example' };
const dev = '00000000-0000-4000-8000-0000000000d1';
const step = (k: string, d: string[] = [], extra: Partial<C.StepSpec> = {}): C.StepSpec => ({ step_key: k, kind: 'agent', title: k, depends_on: d, ...extra });

describe('Routines contract (pure)', () => {
  test('digests are order independent and sensitive to every reviewed field', () => {
    const v = { assigned_device_id: dev, summary: 's' };
    const a = C.definitionDigest(v, [step('a'), step('b', ['a'])], []);
    expect(C.definitionDigest(v, [step('b', ['a']), step('a')], [])).toBe(a);
    expect(C.definitionDigest({ ...v, assigned_device_id: 'other' }, [step('a'), step('b', ['a'])], [])).not.toBe(a);
    expect(C.definitionDigest(v, [step('a', [], { function_source: 'x' }), step('b', ['a'])], [])).not.toBe(a);
    expect(C.definitionDigest(v, [step('a', [], { permissions: ['files.write'] }), step('b', ['a'])], [])).not.toBe(a);
    expect(C.permissionsDigest([step('a', [], { permissions: ['x', 'y'] })])).toBe(C.permissionsDigest([step('a', [], { permissions: ['y', 'x'] })]));
    expect(C.canonicalJson({ b: 1, a: [2, { d: 1, c: undefined }] })).toBe('{"a":[2,{"d":1}],"b":1}');
  });
  test('step graph rejects duplicates, unknown dependencies, self loops and cycles', () => {
    expect(() => C.assertStepGraph([step('a'), step('b', ['a'])])).not.toThrow();
    for (const g of [[step('a'), step('a')], [step('a', ['x'])], [step('a', ['a'])], [step('a', ['b']), step('b', ['a'])]]) expect(() => C.assertStepGraph(g)).toThrow('bad_graph');
  });
  test('batches are bounded and routes are exact', () => {
    expect(C.rowPath(base, 'run_jobs', 'k')).toBe(`/api/v5/workspaces/${base.workspaceId}/apps/npub1example/tables/run_jobs/rows/k`);
    expect(() => C.batchPlan(base, [], 'm')).toThrow('too_many_operations');
    expect(() => C.batchPlan(base, Array.from({ length: 101 }, (_, i) => ({ table: 't', key: String(i), kind: 'insert' as const, expected_row_version: '0' })), 'm')).toThrow('too_many_operations');
  });
  test('claim order: interactive first, then priority plus aging, then oldest', () => {
    const j = (id: string, kind: C.RunJob['kind'], priority: number, enq: string) => ({ id, kind, priority, enqueued_at: enq }) as C.RunJob;
    const now = Date.parse('2026-12-15T09:00:00Z');
    const order = C.claimOrder([j('old', 'agent', 0, '2026-12-15T07:00:00Z'), j('hi', 'agent', 50, '2026-12-15T08:59:00Z'), j('ui', 'interactive', 0, '2026-12-15T08:59:00Z'), j('new', 'agent', 0, '2026-12-15T08:59:00Z')], now);
    expect(order.map(x => x.id)).toEqual(['ui', 'old', 'hi', 'new']);
  });
  test('failure classification never depends on database detail', () => {
    expect(C.classifyFailure(404, { code: 'unavailable' })).toBe('denied');
    expect(C.classifyFailure(409, { conflict: true, failed_index: 1 })).toBe('stale');
    expect(C.classifyFailure(409, { code: 'invalid_transition' })).toBe('invalid_transition');
    expect(C.classifyFailure(422, { code: 'constraint_violation' })).toBe('duplicate');
    expect(C.classifyFailure(500, {})).toBe('other');
  });
});
