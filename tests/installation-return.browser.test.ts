import {test,expect} from 'bun:test';
import {chromium} from 'playwright';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateSecretKey,getPublicKey,nip19,finalizeEvent} from 'nostr-tools';

for(const scenario of ['extension','nsec','npub','uncertain','navigation','mismatch','late-injection'])test('real HTTP claim return: '+scenario,async()=>{
 if(process.env.NSTACK_CLAIM_RUNTIME_ORIGIN&&scenario!=='extension')return;
 const stranger=getPublicKey(generateSecretKey());
 const key=generateSecretKey(),pubkey=getPublicKey(key),npub=nip19.npubEncode(pubkey);
 const dir=await mkdtemp(join(tmpdir(),'nstack-return-'));let child:ReturnType<typeof Bun.spawn>|undefined;
 const external=process.env.NSTACK_CLAIM_RUNTIME_ORIGIN;
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
  let origin=external;
  if(!origin){child=Bun.spawn(['bun','tests/helpers/installation-return-runtime.ts'],{env:{...process.env,NSTACK_SETUP_DIRECTORY:dir,ADMIN_NPUB:'',SUPERBASED_DIRECT_HTTPS_URL:'',STORAGE_S3_ACCESS_KEY:'fixture',STORAGE_S3_SECRET_KEY:'fixture',DB_USER:'fixture',DB_PASSWORD:'fixture',FLIGHT_DECK_PG_APP_NPUB:npub},stdout:'pipe',stderr:'inherit'});const reader=child.stdout.getReader();const first=await reader.read();const port=new TextDecoder().decode(first.value).match(/READY (\d+)/)?.[1];if(!port)throw Error('Runtime did not start');origin='http://127.0.0.1:'+port;}
  const page=await browser.newPage();await page.routeWebSocket(/wss:\/\//,ws=>ws.close());
  await page.exposeFunction('testSign',(event:any)=>finalizeEvent(event,key));
  await page.addInitScript(({pubkey,stranger,scenario})=>{
   if(scenario==='nsec'||scenario==='npub')return;
   const inject=()=>{(window as any).nostr={getPublicKey:async()=>scenario==='mismatch'&&location.pathname==='/ui'?stranger:pubkey,signEvent:(event:any)=>{if(scenario==='navigation'&&location.pathname==='/setup'){location.reload();return new Promise(()=>{});}return (window as any).testSign(event);}};};
   if(scenario==='late-injection'&&location.pathname==='/ui')setTimeout(inject,500);else inject();
  },{pubkey,stranger,scenario});
  // Only DB-backed lists are fixture responses; claim/status/routing/settings
  // go to the actual service. Prove a fresh NIP-98 admin request after navigation.
  const captured:string[]=[];let adminStatus=0,posts=0;page.on('console',m=>captured.push(m.text()));page.on('request',r=>{captured.push(r.url(),r.postData()||'',r.headers().authorization||'');if(new URL(r.url()).pathname.endsWith('/claim'))posts++;});
  page.on('response',r=>{if(new URL(r.url()).pathname.endsWith('/settings'))adminStatus=r.status();});
  await page.route('**/api/v4/workspaces?*',r=>r.fulfill({json:{workspaces:[]}}));
  await page.route('**/api/v4/flightdeck-pg/workspaces?*',r=>r.fulfill({json:{workspaces:[]}}));
  await page.goto(origin+'/ui');expect(new URL(page.url()).pathname).toBe('/setup');
  if(scenario==='uncertain')await page.route('**/api/v4/installation/claim',async route=>{await route.fetch();await route.abort();});
  if(scenario==='nsec'||scenario==='npub'){await page.locator('#mode').selectOption(scenario);await page.locator(scenario==='nsec'?'#secret':'#public').fill(scenario==='nsec'?nip19.nsecEncode(key):npub);}
  await page.locator('#code').fill('a'.repeat(48));await page.locator('#claim').click();await page.locator('#review').waitFor({state:'visible'});expect(posts).toBe(0);
  await page.locator('#approve').click();
  if(scenario==='navigation'){await page.waitForFunction(()=>document.getElementById('status')!.textContent!.startsWith('Ready.'));expect(posts).toBe(0);expect((await (await fetch(origin+'/api/v4/installation/status')).json()).claimed).toBe(false);return;}
  if(scenario==='uncertain'){await page.locator('#retry').waitFor({state:'visible'});expect(await page.locator('#claim').isDisabled()).toBe(true);expect((await (await fetch(origin+'/api/v4/installation/status')).json()).claimed).toBe(true);await page.locator('#retry').click();}
  await page.waitForURL('**/ui',{timeout:5000});
  if(scenario==='mismatch'){await page.waitForFunction(()=>document.getElementById('status')!.textContent!.includes('Use the administrator identity'));expect(adminStatus).toBe(0);expect(await page.locator('#disconnect').isHidden()).toBe(true);return;}
  if(scenario==='nsec'||scenario==='npub'){await page.locator('#loginNsec').click();await page.locator('#loginSecret').fill(nip19.nsecEncode(key));await page.locator('#loginSubmit').click();}
  if(scenario==='uncertain')await page.locator('#connect').click();
  await page.waitForFunction(()=>document.getElementById('disconnect')?.hidden===false);
  if(scenario==='uncertain')await page.locator('#installationSettings').click();
  for(let i=0;i<50&&!adminStatus;i++)await page.waitForTimeout(100);expect(adminStatus).toBe(409); // authorized, controller absent (401/403 would be auth failure)
  expect(posts).toBe(1);expect((await (await fetch(origin+'/api/v4/installation/status')).json()).claimed).toBe(true);
  if(!external)expect(JSON.parse(await readFile(join(dir,'claim.json'),'utf8')).admin_npub).toBe(npub);
  expect(captured.join('\n')).not.toContain(nip19.nsecEncode(key));expect(captured.join('\n')).not.toContain(Buffer.from(key).toString('hex'));
  if(!external){
   child!.kill();await child!.exited;
   child=Bun.spawn(['bun','tests/helpers/installation-return-runtime.ts'],{env:{...process.env,TEST_PORT:new URL(origin!).port,NSTACK_SETUP_DIRECTORY:dir,ADMIN_NPUB:'',SUPERBASED_DIRECT_HTTPS_URL:'',STORAGE_S3_ACCESS_KEY:'fixture',STORAGE_S3_SECRET_KEY:'fixture',DB_USER:'fixture',DB_PASSWORD:'fixture',FLIGHT_DECK_PG_APP_NPUB:npub},stdout:'pipe',stderr:'inherit'});await child.stdout.getReader().read();
   expect((await (await fetch(origin+'/api/v4/installation/status')).json()).claimed).toBe(true);
  }
  for(const path of ['/setup','/ui']){await page.goto(origin+path);expect(new URL(page.url()).pathname).toBe('/ui');expect(await page.locator('#claim').count()).toBe(0);await page.reload();expect(await page.locator('#claim').count()).toBe(0);}
  expect(posts).toBe(1);expect(new URL(page.url()).search).toBe('');expect(new URL(page.url()).hash).toBe('');
  expect(await page.evaluate(()=>JSON.stringify({...sessionStorage,...localStorage}))).not.toContain(nip19.nsecEncode(key));
 }finally{await browser.close();if(child){child.kill();await child.exited;}await rm(dir,{recursive:true,force:true});}
},20000);

test('console nsec cancellation and overlapping connection cannot revive a cleared signer',async()=>{
 const {buildNstackConsoleHtml,consoleAsset}=await import('../src/nstack-console');
 const key=generateSecretKey(),npub=nip19.npubEncode(getPublicKey(key));let release:(()=>void)|undefined,hold=true,settings=0;
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const url=new URL(req.url);if(url.pathname==='/favicon.ico')return new Response(null,{status:204});if(url.pathname==='/ui')return new Response(buildNstackConsoleHtml(url.origin),{headers:{'content-type':'text/html'}});
  if(url.pathname.startsWith('/ui/assets/'))return new Response(consoleAsset(url.pathname.split('/').pop()!)!);
  const proof=JSON.parse(Buffer.from(req.headers.get('authorization')!.slice(6),'base64').toString());expect(proof.pubkey).toBe(getPublicKey(key));
  if(url.pathname.endsWith('/settings')){settings++;if(hold)await new Promise<void>(resolve=>{release=resolve;});return Response.json({error:'controller_not_configured'},{status:409});}
  return Response.json({workspaces:[]});
 }});
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});try{
  const page=await browser.newPage();await page.addInitScript(npub=>sessionStorage.setItem('nstack.admin-continuation',JSON.stringify({npub,extension:false})),npub);
  await page.goto(`http://127.0.0.1:${server.port}/ui`);await page.locator('#loginNsec').click();
  await page.locator('#loginSecret').fill('invalid');await page.locator('#loginSubmit').click();expect(await page.locator('#loginSecret').inputValue()).toBe('');expect(settings).toBe(0);
  await page.locator('#loginSecret').fill(nip19.nsecEncode(key));await page.locator('#loginSubmit').click();
  for(let i=0;i<50&&!release;i++)await page.waitForTimeout(20);expect(settings).toBe(1);
  await page.evaluate(()=>(document.getElementById('connect') as HTMLButtonElement).click());expect(settings).toBe(1);
  await page.locator('#loginDialog [data-close]').click();hold=false;release!();await page.waitForTimeout(150);
  expect(await page.locator('#disconnect').isHidden()).toBe(true);expect(await page.locator('#loginSecret').inputValue()).toBe('');
  // There is no extension: a normal connect after cancellation must fail,
  // proving the in-memory nsec signer was cleared rather than merely hidden.
  await page.locator('#connect').click();expect(await page.locator('#status').textContent()).toContain('browser signer is needed');expect(settings).toBe(1);
  await page.locator('#loginNsec').click();await page.locator('#loginSecret').fill(nip19.nsecEncode(key));await page.locator('#loginSubmit').click();
  await page.waitForFunction(()=>document.getElementById('disconnect')!.hidden===false);expect(settings).toBe(2);
  await page.locator('#disconnect').click();await page.locator('#connect').click();expect(await page.locator('#status').textContent()).toContain('browser signer is needed');
 }finally{await browser.close();server.stop(true);}
},15000);
