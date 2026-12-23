import {expect,test} from 'bun:test';
import {executionAdmission} from '../src/app-data/execution-admission';
import {execution} from '../src/app-data/execution';
import {deviceProfile} from '../src/app-data/device-authority';
import {digest} from '../src/app-data/manifest';

test('approval and device checksum must match at any app version',async()=>{
  for(const app_slug of ['ambulando','inventory']) {
    const manifest={app_slug,version:27};
    const checksum=digest(manifest);
    const sql=async()=>[{manifest,version:27,checksum}];
    const ctx={device:{},deviceManifest:checksum};
    await deviceProfile(sql as any,ctx as any,{app_npub:'app'});
    expect(ctx).toMatchObject({readVersion:27});
    await expect(deviceProfile(sql as any,{...ctx,deviceManifest:'bad'} as any,{app_npub:'app'})).rejects.toThrow('unavailable');
  }
});
test('retired publication and claim formats fail before writing',async()=>{
  const id=crypto.randomUUID();
  for(const action of ['prepare_chat','deliver']) {
    await expect(executionAdmission({} as any,{action,channel_id:id,subject_id:id,occurrence_id:id} as any)).rejects.toThrow('invalid_admission');
  }
  const intent={action:'claim',channel_id:id,subject_id:id,start_mode:'bound-v1'};
  await expect(execution({} as any,{intent} as any)).rejects.toThrow('invalid_fields');
});
test('no special delivery limits or cross-container exception',async()=>{
  for(const file of ['execution.ts','service.ts','schema.sql']) {
    const source=await Bun.file(new URL('../src/app-data/'+file,import.meta.url)).text();
    expect(source).not.toMatch(/routine_decisions|logical_table<>'routines'|executionSubject|routinePost/);
  }
});
