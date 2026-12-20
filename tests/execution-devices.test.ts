import { describe, expect, test } from 'bun:test';
import { generateSecretKey, finalizeEvent } from 'nostr-tools';
import { permitted } from '../src/app-data/device-authority';
import { deviceRequest, validModelIds, MAX_MODEL_IDS } from '../src/app-data/execution-devices';
import { supportsDeviceProfile } from '../src/apps/execution-profiles';
import { appDataPaths } from '../src/app-data/openapi';

describe('Workspace installation boundary',()=>{
  test('requires read even for a write grant and never grants management',()=>{
    const grants=new Set(['channel.write','doc.read','channel.grants.manage','workspace.manage']);
    const device={id:crypto.randomUUID(),grants:new Map([['A',grants]])};
    expect(permitted(device,'A','channel.write')).toBe(false);
    expect(permitted(device,'A','doc.read')).toBe(false);
    grants.add('channel.read');
    expect(permitted(device,'A','doc.read')).toBe(true);
    expect(permitted(device,'A','channel.write')).toBe(true);
    expect(permitted(device,'A','channel.grants.manage')).toBe(false);
    expect(permitted(device,undefined,'workspace.manage')).toBe(false);
    expect(permitted(device,'B','channel.read')).toBe(false);
  });
  test('release checks are scoped to the application',()=>{
    const checksum='687eda7ca74f4dc323fb5510400b199b7c4d39afc58ce043bd33050fa91e724c';
    expect(supportsDeviceProfile('ambulando',6,checksum)).toBe(true);
    expect(supportsDeviceProfile('ambulando',7,checksum)).toBe(false);
    expect(supportsDeviceProfile('ambulando',6,'0'.repeat(64))).toBe(false);
    expect(supportsDeviceProfile('reports',1,'0'.repeat(64))).toBe(true);
    const seven='387af586c9e9b8edbb3ff2208618cc7291920cefdec8f71a2f030c92713bff92';
    expect(supportsDeviceProfile('ambulando',7,seven)).toBe(true);
    expect(supportsDeviceProfile('ambulando',6,seven)).toBe(false);
    expect(supportsDeviceProfile('ambulando',8,seven)).toBe(false);
  });
  test('model reports are bare, unique and bounded identifiers',()=>{
    for(const ok of [[],['claude-opus-5-5'],['anthropic/claude-opus-5.5','gpt-5.5','openrouter:auto','qwen@2+x'],
      Array.from({length:MAX_MODEL_IDS},(_,i)=>'m'+i),['a'.repeat(128)]]) expect(validModelIds(ok)).toBe(true);
    for(const bad of [undefined,null,'claude',{},[1],[''],['a','a'],['-lead'],['has space'],['key=sk-123'],['a'.repeat(129)],
      ['line\nbreak'],Array.from({length:MAX_MODEL_IDS+1},(_,i)=>'m'+i)]) expect(validModelIds(bad)).toBe(false);
  });
  test('a model report with a bad proof fails before database access',async()=>{
    const intent={binding_id:crypto.randomUUID(),body:{model_ids:['claude-opus-5-5']},path:'models',nonce:'b'.repeat(64),manifest_sha256:'0'.repeat(64)};
    const proof=JSON.parse(JSON.stringify(finalizeEvent({kind:27236,tags:[],content:'0'.repeat(64),created_at:Math.floor(Date.now()/1000)},generateSecretKey())));
    proof.sig='0'.repeat(128);
    await expect(deviceRequest(crypto.randomUUID(),'app',{intent,proof})).rejects.toThrow('unavailable');
  });
  test('invalid and expired proofs fail before database access',async()=>{
    const intent={binding_id:crypto.randomUUID(),body:{},path:'discover',nonce:'a'.repeat(64),manifest_sha256:'0'.repeat(64)};
    for(const age of [0,120]){
      const proof=finalizeEvent({kind:27236,tags:[],content:'0'.repeat(64),created_at:Math.floor(Date.now()/1000)-age},generateSecretKey());
      const wire=JSON.parse(JSON.stringify(proof));
      if(!age) wire.sig='0'.repeat(128);
      await expect(deviceRequest(crypto.randomUUID(),'app',{intent,proof:wire})).rejects.toThrow('unavailable');
    }
  });
  test('only the device envelope replaces NIP-98',()=>{
    const base='/api/v5/workspaces/{workspaceId}/apps/{appNpub}/execution';
    expect(appDataPaths[base+'/device']!.post?.security).toEqual([]);
    expect(appDataPaths[base+'/devices']!.post?.security).toEqual([{nip98:[]}]);
  });
});
