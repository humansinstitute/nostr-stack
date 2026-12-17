import { expect, test } from 'bun:test';
import { routineMessageText } from '../src/app-data/execution-chat';

test('Routine chat shows only final text and links to an oversized result at a scalar boundary',()=>{
  expect(routineMessageText('   ')).toBe('Routine completed without text output.');
  expect(routineMessageText('   final\n')).toBe('final');
  expect(routineMessageText('x'.repeat(8000))).toBe('x'.repeat(8000));
  const body=routineMessageText('🪴'.repeat(3000));
  expect(body.endsWith('… (See Run for the full result.)')).toBe(true);
  expect(body.includes('�')).toBe(false);
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(8000);
  expect(Buffer.byteLength(body)).toBeGreaterThanOrEqual(7997);
});
