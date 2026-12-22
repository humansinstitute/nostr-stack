import { boundedObject } from '../src/app-data/execution-admission';
import { expect, test } from 'bun:test';
import { matchesRoutineReply, routineMessageText } from '../src/app-data/execution-chat';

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

test('only exact full Markdown or the signed legacy preview can be posted',()=>{
  const reply='## Debrief\n\n'.padEnd(17353,'x');
  expect(matchesRoutineReply(reply,reply)).toBe(true);
  expect(matchesRoutineReply(reply,routineMessageText(reply))).toBe(true);
  expect(matchesRoutineReply(reply,reply.slice(0,8000))).toBe(false);
  expect(matchesRoutineReply(reply,reply+'!')).toBe(false);
  const limit='🪴'.repeat(25000);
  expect(matchesRoutineReply(limit,limit)).toBe(true);
  expect(matchesRoutineReply(limit+'x',limit+'x')).toBe(false);
});

test('escaped delivery and final output fit together without relaxing inputs',()=>{
  const text='\u0001'.repeat(100000);
  const summary={post_to_chat:true,steps:{final:{result:text}},delivery:{body:text}};
  expect(()=>boundedObject(summary,1_310_720)).not.toThrow();
  expect(()=>boundedObject(summary)).toThrow();
  expect(()=>boundedObject({text:'x'.repeat(1_310_720)},1_310_720)).toThrow();
});
