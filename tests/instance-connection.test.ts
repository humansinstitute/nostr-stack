import {test,expect} from 'bun:test';
import {finalizeEvent,getPublicKey,nip19} from 'nostr-tools';
import {PNG} from 'pngjs';
import jsQR from 'jsqr';
import {parseInstanceConnection,signInstanceConnection,validateInstanceConnection,verifyInstanceProof,INSTANCE_CONNECTION_PREFIX,instanceTransportOrigin} from '../src/services/instance-connection';
// @ts-ignore standalone independent consumer
import {readInstance} from '../examples/instance-connect.mjs';
const sk=new Uint8Array(32).fill(1),secret=nip19.nsecEncode(sk);
const fixture=await Bun.file(new URL('./fixtures/instance-connection-v1/dual.json',import.meta.url)).json();
const wrap=(event:any)=>INSTANCE_CONNECTION_PREFIX+Buffer.from(JSON.stringify(event)).toString('base64url');
function signed(payload:any,overrides:any={}){const e=finalizeEvent({kind:30383,created_at:fixture.clock,tags:[['d','nstack-instance-connection-v1']],content:JSON.stringify(payload),...overrides},sk);return {kind:e.kind,created_at:e.created_at,tags:e.tags,content:e.content,pubkey:e.pubkey,id:e.id,sig:e.sig};}
export function decodePng(bytes:Uint8Array){const png=PNG.sync.read(Buffer.from(bytes));return jsQR(new Uint8ClampedArray(png.data),png.width,png.height)?.data;}
for(const mode of ['fips-only','dual','https-only','fips-port80'])test('independent '+mode+' golden and real PNG decode',async()=>{
 const f=await Bun.file(new URL('./fixtures/instance-connection-v1/'+mode+'.json',import.meta.url)).json();
 expect(parseInstanceConnection(f.code,f.clock).payload).toEqual(f.payload);expect(readInstance(f.code,f.clock)).toEqual(f.payload);
 expect(parseInstanceConnection(signInstanceConnection(f.payload,secret,f.clock),f.clock).payload).toEqual(f.payload);
 expect(decodePng(new Uint8Array(await Bun.file(new URL('./fixtures/instance-connection-v1/'+mode+'.png',import.meta.url)).arrayBuffer()))).toBe(f.code);
 expect(()=>verifyInstanceProof(f.payload,f.proof,f.nonce,f.request_url,f.clock)).not.toThrow();
 expect(f.code.length).toBeLessThanOrEqual(2200);
 if(mode==='fips-port80'){expect(instanceTransportOrigin(f.payload,'fips')).toBe('http://'+f.payload.transports.fips.host);expect(f.request_url).not.toContain(':80');}
});
test('strict canonical payload, transport and policy validation',()=>{
 const p=fixture.payload;
 for(const bad of [{...p,workspace_id:'forbidden'},{...p,name:'Bücher 📱'},{...p,version:2},{...p,transports:{}},{...p,transports:{fips:null}},{...p,transports:{https:{url:'http://localhost'}}},{...p,policy:{preferred:'https',fallback:'none'}},{...p,policy:{preferred:'fips',fallback:'https'}},...['https://example/',['https:','//a:b','@example'].join(''),'https://example/path','https://example?q=1','https://example#x','https://example:443','https://bücher.example'].map(url=>({...p,transports:{https:{url}}})),...[0,65536,1.5,'43111'].map(port=>({...p,transports:{fips:{...p.transports.fips,port}}})),{...p,transports:{fips:{...p.transports.fips,host:'other.fips'}}}])expect(()=>validateInstanceConnection(bad)).toThrow();
 expect(instanceTransportOrigin(p,'fips')).toBe('http://'+p.transports.fips.host+':43111');
 expect(()=>instanceTransportOrigin({...p,transports:{fips:p.transports.fips}},'https')).toThrow();
});
test('reject event tamper, wrong signer, unknown fields, order, duplicates, encoding and size',()=>{
 const p=fixture.payload,e=fixture.event;
 for(const code of [fixture.code+'=',fixture.code+' ',fixture.code.slice(0,-1)+'!',INSTANCE_CONNECTION_PREFIX+'a',INSTANCE_CONNECTION_PREFIX+Buffer.from([255]).toString('base64url'),'x'.repeat(2201),wrap({...e,kind:30382}),wrap({...e,extra:true}),wrap({...e,sig:'0'.repeat(128)}),wrap({pubkey:e.pubkey,...e}),wrap(signed({...p,service_npub:nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(3)))})),wrap(signed(p,{tags:[['d','nstack-workspace-connection-v3']]})),wrap(signed(p,{created_at:fixture.clock+301})),wrap(signed(p,{content:JSON.stringify(p).replace('{','{"version":1,')})),wrap(signed(p,{content:JSON.stringify({...p,transports:{https:p.transports.https,fips:p.transports.fips}})}))]){expect(()=>parseInstanceConnection(code,fixture.clock)).toThrow();expect(()=>readInstance(code,fixture.clock)).toThrow();}
 expect(()=>signInstanceConnection(p,nip19.nsecEncode(new Uint8Array(32).fill(3)),fixture.clock)).toThrow();
 expect(()=>signInstanceConnection({...p,transports:{https:{url:'https://'+'a'.repeat(1600)+'.example'}},policy:{preferred:'https',fallback:'none'}},secret,fixture.clock)).toThrow();
});
test('fresh proof fails closed on nonce, exact URL, service, expiry, tags and signature',()=>{
 const f=fixture;
 expect(()=>verifyInstanceProof(f.payload,f.proof,'cd'.repeat(32),f.request_url,f.clock)).toThrow();
 expect(()=>verifyInstanceProof(f.payload,f.proof,f.nonce,f.request_url+'&other=1',f.clock)).toThrow();
 expect(()=>verifyInstanceProof(f.payload,f.proof,f.nonce,f.request_url,f.clock+61)).toThrow();
 for(const changes of [{nonce:'cd'.repeat(32)},{service_npub:nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(3)))},{expires_at:f.clock},{expires_at:f.clock+61},{workspace_id:'unexpected'},{request_url:'https://wrong.example'}]){
  const proof=finalizeEvent({kind:30384,created_at:f.clock,tags:[['d','nstack-connection-challenge-v1']],content:JSON.stringify({...JSON.parse(f.proof.content),...changes})},sk);
  expect(()=>verifyInstanceProof(f.payload,proof,f.nonce,f.request_url,f.clock)).toThrow();
 }
 for(const proof of [{...f.proof,sig:'0'.repeat(128)},finalizeEvent({kind:30384,created_at:f.clock-61,tags:f.proof.tags,content:f.proof.content},sk),finalizeEvent({kind:30384,created_at:f.clock+6,tags:f.proof.tags,content:f.proof.content},sk),finalizeEvent({kind:30384,created_at:f.clock,tags:[['d','wrong']],content:f.proof.content},sk)])expect(()=>verifyInstanceProof(f.payload,proof,f.nonce,f.request_url,f.clock)).toThrow();
});
