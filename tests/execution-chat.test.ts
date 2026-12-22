import { boundedObject } from '../src/app-data/execution-admission';
import { expect, test } from 'bun:test';
import { canonicalMentionsSha256 } from '../src/services/flightdeck-pg-message-signatures';
import { digest } from '../src/app-data/manifest';
import { publishExecution, finalAgent, matchesRoutineReply, routineMessageText } from '../src/app-data/execution-chat';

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


function deliveryFixture() {
  const run={app_npub:'app', workspace_id:'ws',scope_id:'scope',channel_id:'channel',
    routine_id:'routine',version_id:'version',run_id:'occurrence'};
  const payload={triggers:[],steps:[{step_key:'final',kind:'agent',config_json:'{"agent":"writer"}',depends_on:[]}]};
  const result={scope_id:'scope',post_to_chat:true,state:'succeeded',output_step_id:'final',
    steps:{final:{state:'succeeded',agent:'writer',result:'Markdown **reply**'}},
    delivery:{scope_id:'scope',body:'Markdown **reply**'}};
  const row={completion:'signed',admission:{...run,subject_id:'routine',occurrence_id:'occurrence',post_to_chat:true,decision_id:'decision'},
    result,intent:{family:'routine_decisions',version_id:'version',decision_id:'decision',result_sha256:digest(result)}};
  const tags=Object.entries({scope_id:run.scope_id,routine_id:run.routine_id,version_id:run.version_id,
    run_id:run.run_id,mentions_sha256:canonicalMentionsSha256([])});
  const chat={signer:'writer',body:result.delivery.body,run,tags};
  const ctx={workspace:'ws',actor:'device',app:'app'};
  function check(receipt:string|null,post?:typeof chat,prepare=false) {
    const sql=async (q:TemplateStringsArray)=>{
      const query=q.join('');
      if(query.includes('FROM flightdeck_pg_channels')) return [{scope_id:'scope',id:'channel'}];
      if(query.includes('FROM nstack_app.execution_deliveries')) return receipt?[{message_id:receipt}]:[];
      if(!/^(SELECT|RESET)/.test(query.trim())) throw new Error('unexpected write');
      return [];
    };
    return publishExecution(sql as any,ctx,'service',row,payload,'member',undefined,post,prepare);
  }
  return {payload,result,chat,check};
}

test('preflight is read only, service delivery is receipt only, and replays keep their message',async()=>{
  const {check,chat}=deliveryFixture();
  expect(await check(null,undefined,true)).toEqual({message_id:null});
  expect(await check('legacy')).toEqual({message_id:'legacy'});
  await expect(check(null)).rejects.toThrow('agent_chat_required');
  expect(await check(null,chat)).toEqual({message_id:null});
  expect(await check('same',chat)).toEqual({message_id:'same'});
});

test('agent chat is bound to signed content, final signer and all provenance fields',async()=>{
  const {check,chat,result}=deliveryFixture();
  for(const key of Object.keys(chat.run)) {
    await expect(check(null,{...chat,run:{...chat.run,[key]:'other'}})).rejects.toThrow();
  }
  await expect(check(null,{...chat,signer:'another'})).rejects.toThrow();
  await expect(check(null,{...chat,body:'other'})).rejects.toThrow();
  await expect(check(null,{...chat,tags:[]})).rejects.toThrow();
  await expect(check(null,{...chat,tags:[...chat.tags,['run_id','other']]})).rejects.toThrow();
  result.steps.final.result='changed';
  await expect(check(null,chat)).rejects.toThrow('delivery_unavailable');
});

test('no failed, preview, non-agent or substituted output can be attributed to an agent',()=>{
  const {payload,result,chat}=deliveryFixture();
  const validate=()=>finalAgent(payload,result,'final',chat.body);
  expect(validate()).toBe('writer');
  for(const change of [{kind:'function'},{config_json:'{"agent":"other"}'},
      {config_json:'{"agent":"writer","provider":"apple_on_device"}'}]) {
    const altered={...payload,steps:[{...payload.steps[0],...change}]};
    expect(()=>finalAgent(altered,result,'final',chat.body)).toThrow();
  }
  result.state='failed';
  expect(validate).toThrow();
  result.state='succeeded';
  result.steps.final.result='x'.repeat(10000);
  chat.body=routineMessageText(result.steps.final.result);
  expect(validate).toThrow();
});
