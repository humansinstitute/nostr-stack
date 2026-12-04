import {test,expect} from 'bun:test';
import {resolve,join} from 'node:path';
import {rm} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {getPublicKey,nip19,finalizeEvent} from 'nostr-tools';
// @ts-ignore independent JS application, not a server codec import
import {connectInstance,readInstance} from '../examples/instance-connect.mjs';
const enabled=process.env.INSTANCE_CORE_FIXTURE==='1';
for(const [mode,selected] of [['fips-only','fips'],['dual','fips'],['dual','https'],['https-only','https']])test.skipIf(!enabled)('real isolated core '+mode+'/'+selected+': public QR/proof -> explicit owner/workspace/schema approval',async()=>{
 const dir=resolve('tmp/docs/handoffs/instance-core-'+randomUUID());
 const processFixture=Bun.spawn(['bun','tests/helpers/instance-core-runtime.ts','start',dir],{env:{...process.env,INSTANCE_FIXTURE_MODE:mode,INSTANCE_FIXTURE_SELECTED:selected},stdout:'pipe',stderr:'pipe'});
 const errors=new Response(processFixture.stderr).text();let ready:any;
 try{
  for(let i=0;i<150;i++){const file=Bun.file(join(dir,'ready.json'));if(await file.exists()){ready=await file.json();break;}if(processFixture.exitCode!==null)throw Error(await errors);await Bun.sleep(100);}
  if(!ready)throw Error('Fixture did not start');
  const socket='http://127.0.0.1:'+ready.port;
  const metadata=await (await fetch(socket+'/api/v4/installation/connection-envelope')).json();
  const payload=readInstance(metadata.envelope);expect(payload.policy.preferred).toBe(mode==='https-only'?'https':'fips');
  const send=async(url:string,init:any)=>{expect(new URL(url).origin).toBe(ready.signing_origin);return fetch(socket+new URL(url).pathname+new URL(url).search,init);};
  const connection=await connectInstance(metadata.envelope,selected,send);expect(connection.service_npub).toBe(ready.service_npub);expect(connection.origin).toBe(ready.signing_origin);
  const sk=new Uint8Array(32).fill(6),owner=nip19.npubEncode(getPublicKey(sk));
  expect((await fetch(socket+'/__fresh_core_fixture/owner',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({owner_npub:owner})})).status).toBe(200);
  async function signed(path:string,method='GET',body?:unknown){const url=connection.origin+path,raw=body===undefined?undefined:JSON.stringify(body);const tags=[['u',url],['method',method]];if(raw)tags.push(['payload',createHash('sha256').update(raw).digest('hex')]);const event=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),tags,content:''},sk);return fetch(socket+path,{method,body:raw,headers:{'content-type':'application/json',authorization:'Nostr '+Buffer.from(JSON.stringify(event)).toString('base64')}});}
  const list=await signed('/api/v5/workspaces');expect(list.status).toBe(200);expect((await list.json()).workspaces).toHaveLength(0);
  const workspaceId=randomUUID();const create=await signed('/api/v5/workspaces','POST',{workspace_id:workspaceId,name:'QR isolated '+mode});expect(create.status).toBe(201);
  const app=nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(7))),base='/api/v5/workspaces/'+workspaceId+'/apps/'+app;
  // Connection/selection grants no application schema approval.
  const before=await signed(base+'/installation');expect(before.status).toBe(200);expect(await before.json()).toMatchObject({installed:false,manifest_version:0});
  const manifest={version:1,app_slug:'independent',verbs:{},tables:{records:{profile:'MR',columns:{id:{type:'text',max_len:128},title:{type:'text',max_len:128}},indexes:[],policy:{mode:'owner_only'}}}};
  const {digest}=await import('../src/app-data/manifest');
  const approval=await signed(base+'/installation','POST',{manifest,manifest_sha256:digest(manifest),expected_version:0,expected_sha256:null});
  expect(approval.status,await approval.clone().text()).toBe(200);
  const installed=await signed(base+'/installation');expect(installed.status).toBe(200);expect(await installed.json()).toMatchObject({installed:true,manifest_version:1});
  const unsigned=await fetch(socket+base+'/installation');expect(unsigned.status).toBe(401);
 }finally{
  const stop=Bun.spawn(['bun','tests/helpers/instance-core-runtime.ts','stop',dir],{stdout:'pipe',stderr:'pipe'});const [out,err,status]=await Promise.all([new Response(stop.stdout).text(),new Response(stop.stderr).text(),stop.exited]);
  if(status!==0){processFixture.kill();throw Error('Fixture cleanup failed '+out+err);}await processFixture.exited;await errors;
  await rm(dir,{recursive:true,force:true});
 }
},60000);
