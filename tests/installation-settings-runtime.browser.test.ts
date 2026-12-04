import {test,expect} from 'bun:test';
import {chromium} from 'playwright';
import {generateSecretKey,getPublicKey,nip19,finalizeEvent,verifyEvent} from 'nostr-tools';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {controllerStore} from '../src/installation/controller-store';
import {runControllerOperation} from '../src/installation/controller';
import {fipsPeerAddress} from '../src/installation/host-fips';
import {PNG} from 'pngjs';
import jsQR from 'jsqr';
import {parseInstanceConnection,instanceTransportOrigin,verifyInstanceProof} from '../src/services/instance-connection';

const image=process.env.NSTACK_APPLY_TEST_IMAGE;
test.skipIf(!image)('real container Apply -> durable controller -> restarted ingress -> signed proof and decoded QR',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'nstack-apply-')),name='nstack-apply-'+crypto.randomUUID().slice(0,8);
 const key=generateSecretKey(),pubkey=getPublicKey(key),npub=nip19.npubEncode(pubkey);
 const serviceKey=generateSecretKey(),service=nip19.npubEncode(getPublicKey(serviceKey));
 const docker=async(args:string[])=>{const p=Bun.spawn(['docker',...args],{stdout:'pipe',stderr:'pipe'});const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);if(code)throw Error('Docker '+args[0]+' failed: '+err);return out.trim();};
 let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;let heartbeat:ReturnType<typeof setInterval>|undefined;
 try{
  // Simulated host observation only: real mesh/TUN is deliberately outside this
  // disposable test. The backend's dedicated ingress socket itself is real.
  let hostState:any={};
  const host=()=>writeFile(join(dir,'host-status.json'),JSON.stringify({state:'ready',platform:'darwin',peer_npub:npub,mesh_address:fipsPeerAddress(npub),observed_at:Date.now(),ingress:'listening',...hostState}));
  await host();heartbeat=setInterval(()=>void host(),2000);
  await writeFile(join(dir,'retain-data.txt'),'existing data marker');
  const env={NSTACK_SETUP_DIRECTORY:'/run/settings',NSTACK_SETTINGS_DIRECTORY:'/run/settings',ADMIN_NPUB:npub,STORAGE_S3_ACCESS_KEY:'fixture',STORAGE_S3_SECRET_KEY:'fixture',DB_USER:'fixture',DB_PASSWORD:'fixture',SUPERBASED_SERVICE_NPUB:service,SUPERBASED_SERVICE_NSEC:nip19.nsecEncode(serviceKey)};
  await docker(['run','-d','--name',name,'--label','nstack.test=apply','-p','127.0.0.1::3100','-p','127.0.0.1::43101','-v',dir+':/run/settings','-v',resolve('tests')+':/app/tests:ro',...Object.entries(env).flatMap(([k,v])=>['-e',k+'='+v]),image!,'bun','tests/helpers/installation-settings-runtime.ts']);
  const port=async(p:string)=>Number((await docker(['port',name,p])).split(':').at(-1));
  let origin='http://127.0.0.1:'+await port('3100/tcp');
  const ready=async()=>{for(let i=0;i<100;i++){try{if((await fetch(origin+'/health')).ok)return;}catch{}await Bun.sleep(100);}throw Error('Disposable runtime unavailable');};await ready();
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});const page=await browser.newPage();page.setDefaultTimeout(8000);let posts=0;
  page.on('request',r=>{if(r.url().endsWith('/settings/apply'))posts++;});
  await page.exposeFunction('fixtureSign',(e:any)=>finalizeEvent(e,key));
  await page.addInitScript(({pubkey})=>{(window as any).confirm=()=>{throw Error('Native confirm forbidden');};(window as any).nostr={getPublicKey:async()=>pubkey,signEvent:(e:any)=>(window as any).fixtureSign(e)};},{pubkey});
  await page.goto(origin+'/ui');await page.locator('#instanceConnect').click();await page.locator('#instanceStatus').filter({hasText:'No connection code is available'}).waitFor();expect(await page.locator('#instanceQr').isVisible()).toBe(false);await page.keyboard.press('Escape');
  await page.locator('#connect').click();await page.locator('#disconnect').waitFor({state:'visible'});await page.locator('#installationSettings').click();
  await page.getByRole('button',{name:'Validate and apply',exact:true}).click();expect(posts).toBe(0);await page.getByRole('button',{name:'Apply settings',exact:true}).click();
  await page.locator('.settings-feedback').filter({hasText:'Change queued'}).waitFor();expect(posts).toBe(1);
  const store=controllerStore(dir);try{const op=store.latest()!;expect(op.state).toBe('pending');expect(op.desired.fips?.peer_npub).toBe(npub);
   await runControllerOperation(dir,op,{persist:store.save,restart:async()=>{await docker(['restart',name]);origin='http://127.0.0.1:'+await port('3100/tcp');await ready();},verify:async()=>{const r=await fetch(origin+'/api/v4/installation/connection-envelope');return r.ok;}});expect(store.latest()!.state).toBe('committed');
  }finally{store.close();}
  // Docker can assign fresh host ports on restart. Reload only if necessary.
  if(new URL(page.url()).origin!==origin){await page.goto(origin+'/ui');await page.locator('#connect').click();await page.locator('#disconnect').waitFor({state:'visible'});await page.locator('#installationSettings').click();}
  await page.getByRole('button',{name:'Check apply status',exact:true}).click();await page.locator('.settings-feedback').filter({hasText:'Settings applied'}).waitFor();
  await page.getByRole('button',{name:'Show connection QR / code'}).click();await page.locator('#copyInstance:enabled').waitFor();
  const code=await page.locator('#instanceCode').inputValue(),png=PNG.sync.read(Buffer.from((await page.locator('#instanceQr').getAttribute('src'))!.split(',')[1],'base64'));
  expect(jsQR(new Uint8ClampedArray(png.data),png.width,png.height)?.data).toBe(code);
  const payload=parseInstanceConnection(code).payload;expect(payload.service_npub).toBe(service);expect(payload.transports.https).toBeUndefined();expect(payload.transports.fips?.peer_npub).toBe(npub);
  for(const invalid of [{observed_at:Date.now()-16000},{peer_npub:service},{ingress:'not_configured'}]){hostState=invalid;await host();await page.locator('#reloadInstance').click();await page.locator('#instanceStatus').filter({hasText:'No connection code is available'}).waitFor();expect(await page.locator('#instanceQr').isVisible()).toBe(false);}
  hostState={};await host();await page.locator('#reloadInstance').click();await page.locator('#copyInstance:enabled').waitFor();
  const ingress='http://127.0.0.1:'+await port('43101/tcp'),logical=instanceTransportOrigin(payload,'fips'),nonce='ab'.repeat(32),path='/api/v4/installation/identity-proof?nonce='+nonce;
  const {proof}=await (await fetch(ingress+path,{headers:{Host:new URL(logical).host}})).json();expect(verifyEvent(proof)).toBe(true);expect(()=>verifyInstanceProof(payload,proof,nonce,logical+path)).not.toThrow();
  const url=logical+'/api/v4/installation/settings',auth=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),tags:[['u',url],['method','GET']],content:''},key);
  const signed=await fetch(ingress+'/api/v4/installation/settings',{headers:{Host:new URL(logical).host,Authorization:'Nostr '+Buffer.from(JSON.stringify(auth)).toString('base64')}});expect(signed.status).toBe(200);expect((await signed.json()).operation.state).toBe('committed');
  expect(await readFile(join(dir,'retain-data.txt'),'utf8')).toBe('existing data marker');expect(JSON.parse(await readFile(join(dir,'settings.json'),'utf8')).fips.peer_npub).toBe(npub);expect((await (await fetch(origin+'/health')).json()).service_npub).toBe(service);
 }finally{if(heartbeat)clearInterval(heartbeat);await browser?.close();await docker(['rm','-f',name]).catch(()=>{});await rm(dir,{recursive:true,force:true});key.fill(0);serviceKey.fill(0);}
},60000);
