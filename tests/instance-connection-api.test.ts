import {test,expect} from 'bun:test';
import {getPublicKey,nip19} from 'nostr-tools';
import {Hono} from 'hono';
import {PNG} from 'pngjs';
import jsQR from 'jsqr';
import {config} from '../src/config';
import {installationRouter} from '../src/routes/installation';
import {currentFipsIngress,startFipsIngress,readFipsIngressConfig} from '../src/fips-ingress';
import {instanceConnectionMetadata} from '../src/services/instance-connection-metadata';
import {parseInstanceConnection,verifyInstanceProof,instanceTransportOrigin} from '../src/services/instance-connection';
const sk=new Uint8Array(32).fill(4),npub=nip19.npubEncode(getPublicKey(sk)),service={npub,nsec:nip19.nsecEncode(sk)};
const env={TOWER_FIPS_ENABLED:'true',TOWER_FIPS_NODE_NPUB:npub,TOWER_FIPS_MESH_ADDRESS:'fd00::4',TOWER_FIPS_PORT:'43111'};
const ingress=readFipsIngressConfig(env)!;
function decode(data:string){const png=PNG.sync.read(Buffer.from(data.split(',')[1],'base64'));return jsQR(new Uint8ClampedArray(png.data),png.width,png.height)?.data;}
test('runtime readiness: manual ingress, managed heartbeat, stopped/bad/absent config and strict HTTPS',async()=>{
 const base={env,ingress,service,httpsUrl:''};
 const f=await instanceConnectionMetadata(base);expect(f.envelope).toBeDefined();expect(f.status.fips.state).toBe('locally_ready');expect(parseInstanceConnection(f.envelope!).payload.transports.https).toBeUndefined();expect(decode(f.qr!.png_data_url)).toBe(f.envelope);
 const both=await instanceConnectionMetadata({...base,httpsUrl:'https://example.test'});expect(parseInstanceConnection(both.envelope!).payload.policy.preferred).toBe('fips');expect(decode(both.qr!.png_data_url)).toBe(both.envelope);
 for(const variation of [{ingress:null},{ingress:{...ingress,port:99}},{env:{}},{env:{...env,TOWER_FIPS_NODE_NPUB:'wrong'}},{env:{...env,NSTACK_SETTINGS_DIRECTORY:'/not-used'},hostStatus:{state:'ready',observed_at:Date.now()-16000,peer_npub:npub,mesh_address:ingress.meshAddress,ingress:'listening'}},{env:{...env,NSTACK_SETTINGS_DIRECTORY:'/not-used'},hostStatus:{state:'ready',observed_at:Date.now()+30000,peer_npub:npub,mesh_address:ingress.meshAddress,ingress:'listening'}}]){
  const result=await instanceConnectionMetadata({...base,...variation});expect(result.envelope).toBeUndefined();expect(result.status.fips.state).toBe('unavailable');
  const https=await instanceConnectionMetadata({...base,...variation,httpsUrl:'https://example.test'});expect(parseInstanceConnection(https.envelope!).payload.transports.fips).toBeUndefined();
 }
 const host={state:'ready',observed_at:Date.now(),peer_npub:npub,mesh_address:ingress.meshAddress,ingress:'listening'};
 const managed={...base,env:{...env,NSTACK_SETTINGS_DIRECTORY:'/not-used'},hostStatus:host};
 expect((await instanceConnectionMetadata(managed)).envelope).toBeDefined();
 for(const change of [{state:'not_ready'},{peer_npub:'wrong'},{mesh_address:'fd00::5'},{ingress:'not_configured'},{observed_at:undefined}])expect((await instanceConnectionMetadata({...managed,hostStatus:{...host,...change}})).envelope).toBeUndefined();
 expect((await instanceConnectionMetadata({...base,ingress:null,httpsUrl:'http://localhost'})).envelope).toBeUndefined();
});
test('dedicated ingress availability is published only after successful bind and cleared on stop',()=>{
 const a=startFipsIngress(()=>new Response(),env,()=>({stop(){}}),()=>{});expect(a.status).toBe('listening');expect(currentFipsIngress()).toEqual(ingress);if(a.status==='listening')a.server.stop();expect(currentFipsIngress()).toBeNull();
 expect(startFipsIngress(()=>new Response(),env,()=>{throw Error('bind failed');},()=>{}).status).toBe('unavailable');expect(currentFipsIngress()).toBeNull();
});
test('actual public router, HTTP server, selected FIPS ingress and independent thin JS consumer',async()=>{
 const prior={service:{...config.service},https:config.directHttpsUrl};
 const priorEnv={...process.env};Object.assign(config.service,service);config.directHttpsUrl='';Object.assign(process.env,env);delete process.env.NSTACK_SETTINGS_DIRECTORY;
 const app=new Hono();app.route('/api/v4/installation',installationRouter);
 // Disposable loopback socket uses production ingress host enforcement/canonicalization.
 let fetchIngress:any;const active=startFipsIngress(app.fetch,env,options=>{fetchIngress=options.fetch;return {stop(){}};},()=>{});
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:app.fetch});
 try{
  const response=await fetch(server.url+'api/v4/installation/connection-envelope',{headers:{Host:'attacker.example'}});
  expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('no-store');const metadata=await response.json();
  expect(decode(metadata.qr.png_data_url)).toBe(metadata.envelope);
  const payload=parseInstanceConnection(metadata.envelope).payload;expect(payload.transports.https).toBeUndefined();expect(payload.service_npub).toBe(npub);
  const selected='fips',origin=instanceTransportOrigin(payload,selected),nonce='ab'.repeat(32),url=origin+'/api/v4/installation/identity-proof?nonce='+nonce;
  const proofResponse=await fetchIngress(new Request(url,{headers:{host:new URL(origin).host,'x-forwarded-host':'attacker.example','x-forwarded-proto':'https'}}));
  const {proof}=await proofResponse.json();expect(()=>verifyInstanceProof(payload,proof,nonce,url)).not.toThrow();
  expect((await app.request('/api/v4/installation/identity-proof?nonce=bad')).status).toBe(400);
  expect((await fetchIngress(new Request(url,{headers:{host:'attacker.example'}}))).status).toBe(421);
  if(active.status==='listening')active.server.stop();
  const unavailable=await fetch(server.url+'api/v4/installation/connection-envelope');expect(unavailable.status).toBe(409);expect((await unavailable.json()).envelope).toBeUndefined();
  config.directHttpsUrl='https://public.example';
  const https=await (await fetch(server.url+'api/v4/installation/connection-envelope')).json();expect(parseInstanceConnection(https.envelope).payload.transports).toEqual({https:{url:'https://public.example'}});
  config.service.nsec='bad';expect((await fetch(server.url+'api/v4/installation/connection-envelope')).status).toBe(503);
 }finally{server.stop(true);if(active.status==='listening')active.server.stop();Object.assign(config.service,prior.service);config.directHttpsUrl=prior.https;for(const k of Object.keys(process.env))if(!(k in priorEnv))delete process.env[k];Object.assign(process.env,priorEnv);}
});
