import {test,expect} from 'bun:test';
import {chromium} from 'playwright';
import {generateSecretKey,getPublicKey,finalizeEvent,nip19} from 'nostr-tools';
import {buildNstackConsoleHtml,consoleAsset} from '../src/nstack-console';
import {defaultSettings} from '../src/installation/settings';
import {fipsPeerAddress} from '../src/installation/host-fips';

for(const scenario of ['cancel','success','api-error','signer-denied','validation-error','rolled-back','recovery','pending','uncertain-old','status-denied','signer-pending'])test('settings Apply feedback: '+scenario,async()=>{
 const key=generateSecretKey(),pubkey=getPublicKey(key),peer=nip19.npubEncode(pubkey);let posts=0,nativeDialogs=0;let applied=false,desired:any;let release:(()=>void)|undefined;const signed:any[]=[];
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){const u=new URL(req.url);
  if(u.pathname==='/ui')return new Response(buildNstackConsoleHtml(u.origin),{headers:{'content-type':'text/html'}});
  if(u.pathname.startsWith('/ui/assets/')){const a=consoleAsset(u.pathname.split('/').pop()!);return a?new Response(a):new Response(null,{status:404});}
  if(u.pathname==='/health')return Response.json({status:'ok',installation:{mode:'core'}});
  if(u.pathname==='/api/v5/workspaces')return Response.json({workspaces:[]});
  if(u.pathname.endsWith('/settings'))return Response.json({settings:defaultSettings,host:{state:'ready',peer_npub:peer,mesh_address:fipsPeerAddress(peer)},reachability:{local:u.origin,fips:'Unavailable',https:'Not configured'},operation:scenario==='uncertain-old'?{id:'previous',state:'committed'}:applied?{id:'fixture',desired,state:scenario==='rolled-back'?'rolled_back':scenario==='recovery'?'recovery_required':scenario==='pending'?'verifying':'committed',error:'apply_or_verify_failed'}:null,interruption:'The API will restart briefly.'});
  if(u.pathname.endsWith('/apply')){posts++;desired=await req.json();signed.push(JSON.parse(Buffer.from(req.headers.get('authorization')!.slice(6),'base64').toString()));applied=true;if(scenario==='api-error'||scenario==='uncertain-old')return Response.json({error:'Controller unavailable'},{status:503});return Response.json({operation:{state:'pending',id:'fixture'}});}
  return new Response(null,{status:404});
 }});
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
 try{const page=await browser.newPage();page.setDefaultTimeout(1500);
  let deny=false,hold=false;await page.exposeFunction('fixtureSign',async(e:any)=>{if(deny)throw Error('Signer declined');if(hold)await new Promise<void>(r=>release=r);return finalizeEvent(e,key);});
  await page.addInitScript(({pubkey})=>{(window as any).nostr={getPublicKey:async()=>pubkey,signEvent:(e:any)=>(window as any).fixtureSign(e)};},{pubkey});
  page.on('dialog',async d=>{nativeDialogs++;await d.dismiss();});
  await page.goto(server.url+'ui');await page.locator('#connect').click();await page.locator('#disconnect').waitFor({state:'visible'});
  await page.locator('#installationSettings').click();if(scenario==='validation-error')await page.getByLabel('Repository reader policy').fill('{invalid');await page.getByRole('button',{name:'Validate and apply',exact:true}).click();
  expect(posts).toBe(0);
  const feedback=page.locator('.settings-feedback');
  if(scenario==='validation-error'){await feedback.filter({hasText:'JSON'}).waitFor();expect(await feedback.isVisible()).toBe(true);return;}
  await page.locator('#objectDialog').getByRole('button',{name:'Apply settings',exact:true}).waitFor({state:'visible'});
  expect(nativeDialogs).toBe(0);expect(await feedback.textContent()).toContain('No change has been sent');
  if(scenario==='cancel'){await page.getByRole('button',{name:'Cancel settings change'}).click();expect(posts).toBe(0);expect(await feedback.textContent()).toContain('Cancelled');expect(await page.getByRole('button',{name:'Validate and apply',exact:true}).isVisible()).toBe(true);return;}
  deny=scenario==='signer-denied';hold=scenario==='signer-pending';await page.getByRole('button',{name:'Apply settings',exact:true}).click();
  if(scenario==='signer-pending'){await feedback.filter({hasText:'Waiting for your signer and submitting'}).waitFor();expect(posts).toBe(0);while(!release)await page.waitForTimeout(10);hold=false;release();}
  if(scenario==='uncertain-old'){await feedback.filter({hasText:'Controller unavailable'}).waitFor();await page.getByRole('button',{name:'Check apply status'}).click();await feedback.filter({hasText:'No new saved apply operation'}).waitFor();expect(await feedback.textContent()).not.toContain('Settings applied');expect(await page.getByRole('button',{name:'Validate and apply',exact:true}).isEnabled()).toBe(true);return;}
  if(scenario==='api-error'||scenario==='signer-denied'){await feedback.filter({hasText:scenario==='api-error'?'Controller unavailable':'Signer declined'}).waitFor();expect(posts).toBe(scenario==='api-error'?1:0);expect(await page.getByRole('button',{name:'Check apply status'}).isVisible()).toBe(true);deny=false;if(scenario==='signer-denied'){await page.getByRole('button',{name:'Check apply status'}).click();await feedback.filter({hasText:'No saved apply operation'}).waitFor();expect(await page.getByRole('button',{name:'Validate and apply',exact:true}).isEnabled()).toBe(true);}return;}
  await feedback.filter({hasText:'Change queued'}).waitFor();expect(posts).toBe(1);expect(signed[0].tags).toContainEqual(['method','POST']);
  if(scenario==='status-denied'){deny=true;await page.getByRole('button',{name:'Check apply status'}).click();await feedback.filter({hasText:'Signer declined'}).waitFor();expect(await page.getByRole('button',{name:'Check apply status'}).isEnabled()).toBe(true);deny=false;}
  await page.getByRole('button',{name:'Check apply status'}).click();
  await feedback.filter({hasText:scenario==='rolled-back'?'previous settings were restored':scenario==='recovery'?'recovery is required':scenario==='pending'?'Apply is verifying':'Settings applied'}).waitFor();
  expect(posts).toBe(1);if(scenario==='rolled-back')expect(await page.getByRole('button',{name:'Validate and apply',exact:true}).isEnabled()).toBe(true);
  await page.setViewportSize({width:390,height:844});expect(await feedback.evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight)).toBe(true);

 }finally{await browser.close();server.stop(true);key.fill(0);}
},15000);
