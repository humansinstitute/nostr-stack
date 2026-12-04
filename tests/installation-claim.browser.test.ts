import {test,expect} from 'bun:test';
import {chromium} from 'playwright';
import {createHash} from 'node:crypto';
import {finalizeEvent,generateSecretKey,getPublicKey,verifyEvent,nip19} from 'nostr-tools';
import {installationHtml} from '../src/installation/claim-page';

// Real rendered Chromium page with a representative asynchronous NIP-07 bridge.
// HTTP authority here is a fixture; live Tower checks are a separate gate.
for(const scenario of ['success','cancel-connect','cancel-review','cancel-sign','rejected','timeout','identity-change','uncertain','status-failure'])test('claim page: '+scenario,async()=>{
 const key=generateSecretKey(),pubkey=getPublicKey(key);let posts=0,claimed=false,statusReads=0;
 const server=Bun.serve({port:0,hostname:'127.0.0.1',async fetch(req){
  const path=new URL(req.url).pathname;
  if(path==='/ui/assets/claim.js')return new Response(Bun.file(new URL('../src/console/assets/claim.js',import.meta.url)));
  if(path==='/')return new Response(installationHtml(),{headers:{'content-type':'text/html'}});
  if(path.endsWith('/status')){statusReads++;if(scenario==='status-failure'&&statusReads===1)return Response.json({error:'offline'},{status:503});return Response.json({claim_available:!claimed,fips:{requirement:'host required'},https:{configured:false}});}
  if(path.endsWith('/claim')){posts++;const raw=await req.text(),event=JSON.parse(Buffer.from(req.headers.get('authorization')!.slice(6),'base64').toString());expect(verifyEvent(event)).toBe(true);expect(event.pubkey).toBe(pubkey);expect(event.tags).toContainEqual(['payload',createHash('sha256').update(raw).digest('hex')]);expect(event.tags).toContainEqual(['u',req.url]);expect(event.tags).toContainEqual(['method','POST']);expect(JSON.parse(raw)).toEqual({code:'fixture-code'});claimed=true;if(scenario==='uncertain')return new Response('lost response',{status:502});return Response.json({claimed:true},{status:201});}
  return new Response('',{status:404});
 }});
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});try{
  const page=await browser.newPage();await page.routeWebSocket(/wss:\/\//,ws=>ws.close());await page.exposeFunction('fixtureSign',(e:any)=>finalizeEvent(e,key));
  await page.addInitScript(({pubkey,scenario})=>{
   (window as any).confirm=()=>{throw Error('native dialog forbidden');};
   (window as any).nostr={getPublicKey:()=>scenario==='cancel-connect'?new Promise(resolve=>{(window as any).release=()=>resolve(pubkey);}):Promise.resolve(pubkey),signEvent:async(e:any)=>{
    if(scenario==='cancel-sign')await new Promise(resolve=>{(window as any).release=resolve;});
    if(scenario==='timeout')return new Promise(()=>{});
    if(scenario==='rejected')throw Error('Signer declined');
    const signed=await (window as any).fixtureSign(e);if(scenario==='identity-change')signed.pubkey='1'.repeat(64);return signed;
   }};
  },{pubkey,scenario});
  await page.goto('http://127.0.0.1:'+server.port);
  if(scenario==='status-failure'){await page.locator('#retry').waitFor({state:'visible'});expect(await page.locator('#claim').isDisabled()).toBe(true);await page.locator('#retry').click();}
  await page.waitForFunction(()=>!(document.getElementById('claim') as HTMLButtonElement).disabled);
  await page.locator('#code').fill('fixture-code');await page.locator('#claim').click();
  if(scenario==='cancel-connect'){expect(await page.locator('#status').textContent()).toContain('Connecting');await page.locator('#cancel').click();await page.evaluate(()=>(window as any).release());await page.waitForTimeout(80);expect(await page.locator('#review').isHidden()).toBe(true);expect(posts).toBe(0);return;}
  await page.locator('#review').waitFor({state:'visible'});expect(await page.locator('#identity').textContent()).toBe(nip19.npubEncode(pubkey));expect(posts).toBe(0);
  if(scenario==='cancel-review'){await page.locator('#cancel').click();expect(posts).toBe(0);expect(await page.locator('#review').isHidden()).toBe(true);return;}
  if(scenario==='timeout')await page.clock.install();
  await page.locator('#approve').click();
  if(scenario==='success')await page.evaluate(()=>(document.getElementById('approve') as HTMLButtonElement).onclick?.(new MouseEvent('click')));
  if(scenario==='cancel-sign'){await page.locator('#cancel').click();await page.evaluate(()=>(window as any).release());await page.waitForTimeout(80);expect(posts).toBe(0);expect(await page.locator('#status').textContent()).toContain('No claim was sent');return;}
  if(scenario==='timeout'){await page.clock.fastForward(46000);expect(await page.locator('#status').textContent()).toContain('timed out');expect(posts).toBe(0);expect(await page.locator('#claim').isEnabled()).toBe(true);return;}
  if(['rejected','identity-change'].includes(scenario)){await page.waitForFunction(()=>!(document.getElementById('claim') as HTMLButtonElement).disabled);expect(posts).toBe(0);expect(await page.locator('#status').textContent()).toContain(scenario==='rejected'?'Signer declined':'identity changed');return;}
  if(scenario==='uncertain'){await page.locator('#retry').waitFor({state:'visible'});expect(await page.locator('#claim').isDisabled()).toBe(true);await page.locator('#retry').click();await page.waitForFunction(()=>document.getElementById('status')!.textContent!.includes('already claimed'));}
  else await page.waitForFunction(()=>document.getElementById('status')!.textContent!.includes('Installation claimed.'));
  expect(posts).toBe(1);expect(await page.locator('#claim').isDisabled()).toBe(true);expect(await page.locator('#code').inputValue()).toBe('');
 }finally{await browser.close();server.stop(true);}
},20000);

for(const mode of ['nsec','npub'])for(const profile of ['present','absent','broken','slow','malformed','invalid-signature'])test(`claim ${mode}: profile ${profile}, private key custody and assignment`,async()=>{
 const key=generateSecretKey(),pubkey=getPublicKey(key),npub=nip19.npubEncode(pubkey),nsec=nip19.nsecEncode(key);
 const sent:string[]=[],logs:string[]=[];let posts=0;
 const server=Bun.serve({port:0,hostname:'127.0.0.1',async fetch(req){
  const path=new URL(req.url).pathname;
  if(path==='/')return new Response(installationHtml(),{headers:{'content-type':'text/html'}});
  if(path==='/ui/assets/claim.js')return new Response(Bun.file(new URL('../src/console/assets/claim.js',import.meta.url)));
  if(path.endsWith('/status'))return Response.json({claim_available:true,fips:{requirement:'fixture'},https:{configured:false}});
  if(path==='/avatar')return new Response('',{status:404});
  if(path.endsWith('/claim')){posts++;const raw=await req.text();sent.push(raw,req.headers.get('authorization')||'');if(mode==='npub'){expect(req.headers.get('authorization')).toBeNull();expect(JSON.parse(raw)).toEqual({code:'fixture-code',admin_npub:npub});}else{expect(JSON.parse(raw)).toEqual({code:'fixture-code'});const event=JSON.parse(Buffer.from(req.headers.get('authorization')!.slice(6),'base64').toString());expect(verifyEvent(event)).toBe(true);expect(event.pubkey).toBe(pubkey);}return Response.json({claimed:true},{status:201});}
  return new Response('',{status:404});
 }});
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});try{
  const page=await browser.newPage();page.on('console',msg=>logs.push(msg.text()));page.on('pageerror',error=>logs.push(error.message));page.on('request',req=>sent.push(req.url(),req.postData()||''));
  const metadata=finalizeEvent({kind:0,created_at:Math.floor(Date.now()/1000),tags:[],content:profile==='malformed'?'{broken':JSON.stringify({display_name:'Pete <script>safe</script>',picture:profile==='broken'?'https://avatar.example/broken.png':'https://avatar.example/profile.png'})},key);
  if(profile==='invalid-signature')metadata.sig='0'.repeat(128);
  await page.route('https://avatar.example/**',async route=>{if(profile==='broken')await route.abort();else await route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64')});});
  await page.routeWebSocket(/wss:\/\//,ws=>{ws.onMessage(raw=>{sent.push(String(raw));const message=JSON.parse(String(raw));if(message[0]!=='REQ')return;if(profile==='slow')return;if(profile!=='absent')ws.send(JSON.stringify(['EVENT',message[1],metadata]));ws.send(JSON.stringify(['EOSE',message[1]]));});});
  await page.goto(`http://127.0.0.1:${server.port}`);await page.waitForFunction(()=>!(document.getElementById('claim') as HTMLButtonElement).disabled);
  if(profile==='slow')await page.clock.install();
  await page.locator('#mode').selectOption(mode);await page.locator('#code').fill('fixture-code');await page.locator(mode==='nsec'?'#secret':'#public').fill(mode==='nsec'?nsec:npub);await page.locator('#claim').click();
  await page.locator('#review').waitFor({state:'visible'});expect(await page.locator('#identity').textContent()).toBe(npub);expect(posts).toBe(0);expect(await page.locator('#secret').inputValue()).toBe('');
  if(profile==='present'||profile==='broken'){
   await page.waitForFunction(()=>document.getElementById('name')!.textContent!.startsWith('Pete'));
   expect(await page.locator('#name').textContent()).toBe('Pete <script>safe</script>');expect(await page.locator('#name script').count()).toBe(0);
   if(profile==='present'){await page.locator('#avatar').waitFor({state:'visible'});if(mode==='npub'&&process.env.NSTACK_CLAIM_SCREENSHOT)await page.screenshot({path:process.env.NSTACK_CLAIM_SCREENSHOT,fullPage:true});}else{await page.waitForTimeout(100);expect(await page.locator('#avatar-fallback').isVisible()).toBe(true);}
  }else if(profile==='slow'){await page.clock.fastForward(5100);expect(await page.locator('#profile-status').textContent()).toContain('unavailable');}
  else{await page.waitForFunction(()=>document.getElementById('profile-status')!.textContent!.includes('unavailable'));expect(await page.locator('#name').textContent()).toBe('Unnamed Nostr identity');}
  await page.locator('#approve').click();await page.waitForFunction(()=>document.getElementById('status')!.textContent!.includes('Installation claimed.'));expect(posts).toBe(1);
  expect(await page.locator('#secret').inputValue()).toBe('');expect(await page.evaluate(()=>JSON.stringify({local:{...localStorage},session:{...sessionStorage}}))).not.toContain(nsec);
  expect(sent.join('\n')).not.toContain(nsec);expect(sent.join('\n')).not.toContain(Buffer.from(key).toString('hex'));expect(logs.join('\n')).not.toContain(nsec);
 }finally{await browser.close();server.stop(true);}
},20000);

test('invalid inputs, nsec cancellation and stale relay/signer results cannot replace a reviewed identity',async()=>{
 const key=generateSecretKey(),npub=nip19.npubEncode(getPublicKey(key)),other=nip19.npubEncode(getPublicKey(generateSecretKey()));
 const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch(req){const path=new URL(req.url).pathname;if(path==='/')return new Response(installationHtml(),{headers:{'content-type':'text/html'}});if(path==='/ui/assets/claim.js')return new Response(Bun.file(new URL('../src/console/assets/claim.js',import.meta.url)));return Response.json({claim_available:true,fips:{requirement:'fixture'},https:{configured:false}});}});
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});try{
  const page=await browser.newPage();const delayed:(()=>void)[]=[];
  await page.routeWebSocket(/wss:\/\//,ws=>ws.onMessage(raw=>{const message=JSON.parse(String(raw));if(message[0]==='REQ')delayed.push(()=>{try{ws.send(JSON.stringify(['EVENT',message[1],finalizeEvent({kind:0,created_at:Math.floor(Date.now()/1000),tags:[],content:JSON.stringify({name:'OLD PROFILE'})},key)]));}catch{}});}));
  await page.goto(`http://127.0.0.1:${server.port}`);await page.waitForFunction(()=>!(document.getElementById('claim') as HTMLButtonElement).disabled);
  await page.locator('#code').fill('fixture-code');
  for(const mode of ['nsec','npub']){await page.locator('#mode').selectOption(mode);await page.locator(mode==='nsec'?'#secret':'#public').fill('invalid');await page.locator('#claim').click();expect(await page.locator('#status').textContent()).toContain('valid Nostr');expect(await page.locator('#review').isHidden()).toBe(true);}
  await page.locator('#mode').selectOption('nsec');await page.locator('#secret').fill(nip19.nsecEncode(key));await page.locator('#claim').click();await page.locator('#review').waitFor({state:'visible'});await page.locator('#cancel').click();expect(await page.locator('#secret').inputValue()).toBe('');
  await page.locator('#mode').selectOption('npub');await page.locator('#public').fill(other);await page.locator('#claim').click();await page.locator('#review').waitFor({state:'visible'});
  delayed.forEach(release=>release());await page.waitForTimeout(100);expect(await page.locator('#identity').textContent()).toBe(other);expect(await page.locator('#name').textContent()).not.toBe('OLD PROFILE');
  await page.evaluate(()=>{const input=document.getElementById('public') as HTMLInputElement;input.value='changed';input.dispatchEvent(new Event('input'));});expect(await page.locator('#review').isHidden()).toBe(true);
 }finally{await browser.close();server.stop(true);}
},20000);
