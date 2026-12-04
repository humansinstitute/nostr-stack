import {test,expect} from 'bun:test';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {finalizeEvent,generateSecretKey,getPublicKey,nip19} from 'nostr-tools';

const previousEnvironment={...process.env};
// This contract has no database dependency. Run its real HTTP handlers in a
// fresh, task-owned runtime with disposable ownership state, never live setup.
process.env.NSTACK_SETUP_DIRECTORY=await mkdtemp(join(tmpdir(),'nstack-claim-http-'));
process.env.ADMIN_NPUB='';
process.env.STORAGE_S3_ACCESS_KEY||='fixture';process.env.STORAGE_S3_SECRET_KEY||='fixture';
process.env.DB_USER||='fixture';process.env.DB_PASSWORD||='fixture';
process.env.FLIGHT_DECK_PG_APP_NPUB||=nip19.npubEncode(getPublicKey(generateSecretKey()));
const initialDirectory=process.env.NSTACK_SETUP_DIRECTORY!;
const {installationRouter}=await import('../src/routes/installation');
const {config}=await import('../src/config');
const {Hono}=await import('hono');
await rm(initialDirectory,{recursive:true,force:true});
const originalAdmin=previousEnvironment.ADMIN_NPUB||'';
for(const name of ['NSTACK_SETUP_DIRECTORY','ADMIN_NPUB','STORAGE_S3_ACCESS_KEY','STORAGE_S3_SECRET_KEY','DB_USER','DB_PASSWORD','FLIGHT_DECK_PG_APP_NPUB']){if(previousEnvironment[name]===undefined)delete process.env[name];else process.env[name]=previousEnvironment[name];}
config.adminNpub=originalAdmin;
const app=new Hono().route('/api/v4/installation',installationRouter);

test('HTTP claiming preserves setup/code/one-time gates, public assignment and signed admin authority',async()=>{
 const root=await mkdtemp(join(tmpdir(),'nstack-claim-cases-'));
 const key=generateSecretKey(),admin=nip19.npubEncode(getPublicKey(key));
 const code='a'.repeat(48);let dir='';
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:app.fetch});
 const url=`http://127.0.0.1:${server.port}/api/v4/installation`;
 async function fresh(){dir=await mkdtemp(join(root,'case-'));process.env.NSTACK_SETUP_DIRECTORY=dir;process.env.ADMIN_NPUB='';config.adminNpub='';await writeFile(join(dir,'bootstrap.json'),JSON.stringify({claim_code:code}));}
 async function claim(body:any,signing?:Uint8Array,extra:Record<string,string>={}){const raw=JSON.stringify(body);const headers:Record<string,string>={'content-type':'application/json',...extra};if(signing){const event=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),tags:[['u',url+'/claim'],['method','POST'],['payload',createHash('sha256').update(raw).digest('hex')]],content:''},signing);headers.authorization='Nostr '+Buffer.from(JSON.stringify(event)).toString('base64');}return fetch(url+'/claim',{method:'POST',headers,body:raw});}
 try{
  await fresh();
  const publicState=await (await fetch(url+'/status')).text();expect(publicState).not.toContain(code);expect(publicState).not.toContain('claim_code');
  expect((await claim({code})).status).toBe(401);
  expect((await claim({code:'b'.repeat(48),admin_npub:admin})).status).toBe(409);
  for(const value of ['nsec1invalid','f'.repeat(64),'npub1invalid',null])expect((await claim({code,admin_npub:value})).status).toBe(400);
  expect((await claim({code,admin_npub:admin,nsec:'never-accepted'})).status).toBe(400);
  expect((await claim({code,admin_npub:admin},undefined,{'content-type':'text/plain'})).status).toBe(415);
  expect((await claim({code,admin_npub:admin},undefined,{origin:'https://attacker.example'})).status).toBe(403);
  expect((await claim({code,admin_npub:admin},undefined,{authorization:'Nostr invalid'})).status).toBe(401);
  expect((await claim({code,admin_npub:admin},generateSecretKey())).status).toBe(403);
  const assigned=await claim({code,admin_npub:admin});expect(assigned.status).toBe(201);expect(await assigned.json()).toEqual({claimed:true,admin_npub:admin});
  expect(config.adminNpub).toBe(admin);expect(JSON.parse(await readFile(join(dir,'claim.json'),'utf8')).admin_npub).toBe(admin);
  expect((await claim({code,admin_npub:admin})).status).toBe(409);
  expect((await fetch(url+'/settings')).status).toBe(401);
  const settingsEvent=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),tags:[['u',url+'/settings'],['method','GET']],content:''},key);
  // A signed assigned admin passes auth and reaches controller availability;
  // another identity remains forbidden.
  expect((await fetch(url+'/settings',{headers:{authorization:'Nostr '+Buffer.from(JSON.stringify(settingsEvent)).toString('base64')}})).status).toBe(409);
  const stranger=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),tags:[['u',url+'/settings'],['method','GET']],content:''},generateSecretKey());
  expect((await fetch(url+'/settings',{headers:{authorization:'Nostr '+Buffer.from(JSON.stringify(stranger)).toString('base64')}})).status).toBe(403);
  await fresh();expect((await claim({code},key)).status).toBe(201);expect(config.adminNpub).toBe(admin);
  await fresh();process.env.ADMIN_NPUB=admin;expect((await claim({code,admin_npub:admin})).status).toBe(409);expect((await (await fetch(url+'/status')).json()).claim_available).toBe(false);
  process.env.ADMIN_NPUB='';delete process.env.NSTACK_SETUP_DIRECTORY;expect((await claim({code,admin_npub:admin})).status).toBe(409);
  await fresh();await writeFile(join(dir,'claim.json'),'broken');expect((await claim({code,admin_npub:admin})).status).toBe(500);
  await fresh();const results=await Promise.all(Array.from({length:6},()=>claim({code,admin_npub:admin})));expect(results.filter(r=>r.status===201)).toHaveLength(1);expect(results.filter(r=>r.status===409)).toHaveLength(5);
 }finally{server.stop(true);await rm(root,{recursive:true,force:true});config.adminNpub=originalAdmin;for(const name of ['NSTACK_SETUP_DIRECTORY','ADMIN_NPUB']){if(previousEnvironment[name]===undefined)delete process.env[name];else process.env[name]=previousEnvironment[name];}}
});
