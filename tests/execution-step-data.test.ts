import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appDataPaths } from '../src/app-data/openapi';
import { boundedStepData, STEP_DATA_MAX_BYTES } from '../src/app-data/execution-step-data';

describe('execution/step-data validation and OpenAPI', () => {
  test('accepts payloads larger than 64 KiB up to 512 KiB with canonical sha256', () => {
    const payload = { ideas: Array.from({ length: 1200 }, (_, i) => `idea-${i}-` + 'x'.repeat(80)) };
    const checked = boundedStepData(payload);
    expect(checked.sizeBytes).toBeGreaterThan(65_536);
    expect(checked.sizeBytes).toBeLessThanOrEqual(STEP_DATA_MAX_BYTES);
    expect(checked.sha256).toBe(createHash('sha256').update(checked.canonical, 'utf8').digest('hex'));
  });

  test('rejects oversized, deep, non-finite, and NUL-containing payloads', () => {
    expect(() => boundedStepData({ big: 'a'.repeat(STEP_DATA_MAX_BYTES) })).toThrow('invalid_step_data');
    expect(() => boundedStepData({ bad: Number.NaN })).toThrow('invalid_step_data');
    expect(() => boundedStepData({ bad: Number.POSITIVE_INFINITY })).toThrow('invalid_step_data');
    expect(() => boundedStepData({ bad: 'has\0nul' })).toThrow('invalid_step_data');
    let deep: any = 'leaf';
    for (let i = 0; i < 34; i++) deep = { nested: deep };
    expect(() => boundedStepData(deep)).toThrow('invalid_step_data');
  });

  test('exposes execution/step-data under NIP-98 OpenAPI security', () => {
    const base = '/api/v5/workspaces/{workspaceId}/apps/{appNpub}';
    expect(appDataPaths[base + '/execution/step-data']?.post?.security).toEqual([{ nip98: [] }]);
  });
});
