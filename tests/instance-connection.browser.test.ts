import {test,expect} from 'bun:test';
import {chromium} from 'playwright';
import {Hono} from 'hono';
import {getPublicKey,nip19,finalizeEvent,verifyEvent} from 'nostr-tools';
import {PNG} from 'pngjs';
import jsQR from 'jsqr';
import {config} from '../src/config';
import {installationRouter} from '../src/routes/installation';
import {startFipsIngress} from '../src/fips-ingress';
import {buildNstackConsoleHtml,consoleAsset} from '../src/nstack-console';
import {parseInstanceConnection} from '../src/services/instance-connection';
function decode(data:string){const p=PNG.sync.read(Buffer.from(data.split(',')[1],'base64'));return jsQR(new Uint8ClampedArray(p.data),p.width,p.height)?.data;}
test('console public dashboard QR: real route, PNG=copy, logged out/admin/empty workspace/mobile/unavailable',async()=>{
 const sk=new Uint8Array(32).fill(5),pubkey=getPublicKey(sk),npub=nip19.npubEncode(pubkey);
 const previous={service:{...config.service},https:config.directHttpsUrl,env:{...process.env}};
 Object.assign(config.service,{npub,nsec:nip19.nsecEncode(sk)});config.directHttpsUrl='';
 Object.assign(process.env,{TOWER_FIPS_ENABLED:'true',TOWER_FIPS_NODE_NPUB:npub,TOWER_FIPS_MESH_ADDRESS:'fd00::5',TOWER_FIPS_PORT:'43111'});delete process.env.NSTACK_SETTINGS_DIRECTORY;
 const app=new Hono();app.route('/api/v4/installation',installationRouter);
 const ingress=startFipsIngress(app.fetch,process.env,()=>({stop(){}}),()=>{});
 const writes:string[]=[],errors:string[]=[];let signings=0;
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const u=new URL(req.url);
  if(u.pathname==='/ui')return new Response(buildNstackConsoleHtml(u.origin),{headers:{'content-type':'text/html'}});
  if(u.pathname.startsWith('/ui/assets/')){const asset=consoleAsset(u.pathname.split('/').pop()!);return asset?new Response(asset):new Response(null,{status:404});}
  if(u.pathname==='/favicon.ico')return new Response(null,{status:204});
  if(u.pathname==='/health')return Response.json({status:'ok',installation:{mode:'core'}});
  if(u.pathname==='/api/v5/workspaces'){
   const event=JSON.parse(Buffer.from((req.headers.get('authorization')||'').slice(6),'base64').toString());expect(verifyEvent(event)).toBe(true);expect(event.tags).toContainEqual(['u',req.url]);
   if(req.method!=='GET')writes.push(u.pathname);return Response.json({workspaces:[],truncated:false});
  }
  return app.fetch(req);
 }});
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
  const context=await browser.newContext({viewport:{width:1280,height:1000},permissions:['clipboard-read','clipboard-write']});
  const page=await context.newPage();page.setDefaultTimeout(8000);page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('fixtureSign',(e:any)=>{signings++;return finalizeEvent(e,sk);});
  await page.addInitScript(({pubkey})=>{(window as any).nostr={getPublicKey:async()=>pubkey,signEvent:(e:any)=>(window as any).fixtureSign(e)};},{pubkey});
  await page.goto(server.url+'ui');
  const check=async(mode:string)=>{
   await page.locator('#instanceConnect').click();await page.locator('#copyInstance:enabled').waitFor();
   const code=await page.locator('#instanceCode').inputValue(),img=await page.locator('#instanceQr').getAttribute('src');
   expect(decode(img!)).toBe(code);const p=parseInstanceConnection(code).payload;
   expect(Boolean(p.transports.fips)).toBe(mode!=='https-only');expect(Boolean(p.transports.https)).toBe(mode!=='fips-only');
   expect(await page.locator('#instanceDialog').textContent()).toContain('App setup approval is separate');
   expect(await page.locator('#instanceStatus').textContent()).toContain('End-to-end reachability has not been verified');
   await page.locator('#copyInstance').click();expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(code);
   await page.keyboard.press('Escape');expect(await page.locator('#instanceDialog').isVisible()).toBe(false);await page.waitForFunction(()=>!(document.getElementById('instanceCode') as HTMLTextAreaElement).value);
  };
  await check('fips-only');expect(signings).toBe(0);expect(writes).toEqual([]);
  config.directHttpsUrl='https://example.test';await check('dual');
  await page.locator('#connect').click();await page.locator('#status').filter({hasText:'No accessible workspaces yet'}).waitFor();
  expect(await page.locator('#newWorkspace').isDisabled()).toBe(false);await check('dual');expect(writes).toEqual([]);
  await page.setViewportSize({width:390,height:844});await page.locator('#instanceConnect').click();await page.locator('#copyInstance:enabled').waitFor();
  expect(await page.locator('#instanceDialog').evaluate(e=>e.scrollWidth<=e.clientWidth)).toBe(true);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.keyboard.press('Escape');
  if(ingress.status==='listening')ingress.server.stop();await check('https-only');
  config.directHttpsUrl='';await page.locator('#instanceConnect').click();await page.locator('#instanceStatus').filter({hasText:'No connection code is available'}).waitFor();
  expect(await page.locator('#instanceQr').isVisible()).toBe(false);expect(await page.locator('#copyInstance').isDisabled()).toBe(true);expect(await page.locator('#instanceCode').inputValue()).toBe('');
  expect(errors).toEqual([]);expect(writes).toEqual([]);
 }finally{await browser.close();server.stop(true);if(ingress.status==='listening')ingress.server.stop();Object.assign(config.service,previous.service);config.directHttpsUrl=previous.https;for(const k of Object.keys(process.env))if(!(k in previous.env))delete process.env[k];Object.assign(process.env,previous.env);}
},30000);
