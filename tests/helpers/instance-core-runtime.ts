import { mkdir, writeFile, readFile, rm, appendFile, chmod } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { generateSecretKey, getPublicKey, nip19, verifyEvent } from 'nostr-tools';
import postgres from 'postgres';
const root=resolve(process.argv[3]||'');
if(!process.argv[3]||!root.includes('/tmp/docs/handoffs/')||root===resolve('tmp/docs/handoffs'))throw Error('Pass an unused ignored tmp/docs/handoffs/<fixture-name> directory');
const privateDir=join(root,'private'), statePath=join(privateDir,'state.json');
const peer=nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(2)));
const mode=process.env.INSTANCE_FIXTURE_MODE||'dual';
if(!['dual','fips-only','https-only'].includes(mode))throw Error('Invalid fixture mode');
const selected=process.env.INSTANCE_FIXTURE_SELECTED||(mode==='https-only'?'https':'fips');
if(!['fips','https'].includes(selected)||mode==='fips-only'&&selected!=='fips'||mode==='https-only'&&selected!=='https')throw Error('Invalid selected fixture transport');
const origin=selected==='https'?'https://instance.example':`http://${peer}.fips:43111`;
async function command(args:string[]){const p=Bun.spawn(args,{stdout:'pipe',stderr:'pipe'});const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);if(code)throw Error('fixture command failed: '+args[0]);return out.trim();}
async function save(path:string,value:unknown){await writeFile(path,JSON.stringify(value,null,2)+'\n',{mode:0o600});}
async function state(){return JSON.parse(await readFile(statePath,'utf8'));}
async function audit(s:any,label:string){const sql=postgres(s.db,{max:1,onnotice:()=>{}});try{
 const domain=await sql`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename=ANY(${['flightdeck_pg_scopes','flightdeck_pg_channels','flightdeck_pg_messages','flightdeck_pg_tasks','flightdeck_pg_docs','flightdeck_pg_files']}::text[])`;
 const approvals=await sql`SELECT a.workspace_id,a.app_npub,a.manifest_version,a.manifest_sha256,a.approval_event,actors.npub AS approved_by FROM nstack_app.installation_approvals a LEFT JOIN flightdeck_pg_actors actors ON actors.id=a.approved_by_actor_id`;
 const workspaces=await sql`SELECT count(*)::int AS count FROM flightdeck_pg_workspaces`;
 const registrations=await sql`SELECT count(*)::int AS count FROM nstack_app.registrations`;
 const roles=await sql`SELECT rolname,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolinherit FROM pg_roles WHERE rolname IN ('nstack_app_owner','nstack_app_runtime')`;
 const receipts=approvals.map((a:any)=>({workspace_id:a.workspace_id,app_npub:a.app_npub,manifest_version:a.manifest_version,manifest_sha256:a.manifest_sha256,approved_by:a.approved_by,owner_matches:a.approved_by===s.owner,signature_valid:a.approval_event?verifyEvent(a.approval_event):false,signed_url:a.approval_event?.tags.find((t:string[])=>t[0]==='u')?.[1]}));
 const evidence={label,at:new Date().toISOString(),domain_tables:domain,workspaces:workspaces[0].count,registrations:registrations[0].count,roles,approvals:receipts};await save(join(root,label+'.json'),evidence);return evidence;
 }finally{await sql.end({timeout:3});}}
const commandMode=process.argv[2]||'start';
if(commandMode==='stop'){
 const s=await state(); if(s.pid&&s.pid!==process.pid){try{process.kill(s.pid,'SIGTERM');}catch{}for(let n=0;n<50;n++){try{process.kill(s.pid,0);}catch{break;}await Bun.sleep(100);} }
 try{await audit(s,'after');}catch{}
 const labels=await command(['docker','inspect','--format','{{index .Config.Labels "nstack.fixture"}}',s.container]).catch(()=> '');
 if(labels===s.id)await command(['docker','rm','-f','-v',s.container]);else if(labels)throw Error('container ownership mismatch');
 await rm(privateDir,{recursive:true,force:true});await save(join(root,'stopped.json'),{at:new Date().toISOString(),container_removed:true,private_material_removed:true});console.log(JSON.stringify({stopped:true}));process.exit(0);
}
if(commandMode==='audit'){const s=await state();console.log(JSON.stringify(await audit(s,'after')));process.exit(0);}
if(commandMode!=='start')throw Error('Use start, audit or stop');
let owner=process.env.OWNER_NPUB||'';function validOwner(value:string){try{const d=nip19.decode(value);return d.type==='npub'&&nip19.npubEncode(d.data)===value;}catch{return false;}}if(owner&&!validOwner(owner))throw Error('Canonical OWNER_NPUB required');
await mkdir(privateDir,{recursive:true,mode:0o700});await chmod(privateDir,0o700);
try{await readFile(statePath);throw Error('Existing fixture state; stop first');}catch(e:any){if(e.code!=='ENOENT')throw e;}
const id=randomUUID(),container='fresh-client-'+id, password=randomBytes(32).toString('hex'), dbname='core_fixture_android';
await writeFile(join(privateDir,'postgres.env'),`POSTGRES_PASSWORD=${password}\nPOSTGRES_DB=${dbname}\n`,{mode:0o600});
await command(['docker','run','-d','--name',container,'--label','nstack.fixture='+id,'-p','127.0.0.1::5432','--env-file',join(privateDir,'postgres.env'),'postgres:16-alpine']);
const binding=await command(['docker','port',container,'5432/tcp']);const dbport=Number(binding.split(':').at(-1));if(!dbport||dbport===51635)throw Error('invalid dedicated port');
const db=`postgres://postgres:${password}@127.0.0.1:${dbport}/${dbname}`;
const s={id,container,db,owner,pid:process.pid};await save(statePath,s);
for(let i=0;i<100;i++){try{await command(['docker','exec',container,'pg_isready','-U','postgres','-d',dbname]);break;}catch{if(i===99)throw Error('Postgres readiness timeout');await Bun.sleep(200);}}
// pg_isready can observe the temporary Unix-only init server. Require the
// published TCP connection, after final restart, before applying real schemas.
for(let i=0;i<100;i++){
 const probe=postgres(db,{max:1,connect_timeout:1,onnotice:()=>{}});
 try{await probe`SELECT 1`;break;}catch{if(i===99)throw Error('Postgres TCP readiness timeout');await Bun.sleep(100);}finally{await probe.end({timeout:1});}
}
const secret=generateSecretKey(), pubkey=getPublicKey(secret), service=nip19.npubEncode(pubkey);
// Populate every required configuration value before dynamically importing production modules.
Object.assign(process.env,{NSTACK_SETUP_DIRECTORY:privateDir,NSTACK_SETTINGS_DIRECTORY:privateDir,ADMIN_NPUB:owner,SUPERBASED_DIRECT_HTTPS_URL:mode==='fips-only'?'':'https://instance.example',DB_HOST:'127.0.0.1',DB_PORT:String(dbport),DB_NAME:dbname,DB_USER:'postgres',DB_PASSWORD:password,STORAGE_S3_ACCESS_KEY:'unused-synthetic',STORAGE_S3_SECRET_KEY:'unused-synthetic',STORAGE_S3_ENDPOINT_PUBLIC:'http://127.0.0.1:1',SUPERBASED_SERVICE_NSEC:nip19.nsecEncode(secret),SUPERBASED_SERVICE_NPUB:service,SUPERBASED_SERVICE_PUBKEY_HEX:pubkey,GRAPH_ENABLED:'false'});
if(mode!=='https-only')Object.assign(process.env,{TOWER_FIPS_ENABLED:'true',TOWER_FIPS_NODE_NPUB:peer,TOWER_FIPS_MESH_ADDRESS:'fd00::2',TOWER_FIPS_PORT:'43111'});
else delete process.env.TOWER_FIPS_ENABLED;
const {setDb,closeDb}=await import('../../src/db');const {ensureCoreSchema}=await import('../../src/schema/core-schema');
const sql=postgres(db,{max:4,onnotice:()=>{}});setDb(sql);await ensureCoreSchema(sql);
const {setupCoreAppData}=await import('../../src/installation/core-app-data-setup');Object.assign(process.env,await setupCoreAppData(privateDir,db));
await audit(s,'before');
const {config}=await import('../../src/config');const {createApp}=await import('../../src/server');const app=createApp({legacyDomainInstalled:false});
// Dedicated production FIPS ingress on an owned loopback socket. This fixture
// simulates the pinned native transport; it does not claim real mesh reachability.
const {startFipsIngress}=await import('../../src/fips-ingress');
const ingress=startFipsIngress(app.fetch,process.env,options=>Bun.serve({...options,hostname:'127.0.0.1',port:0}),()=>{});
// Production managed mode requires a real helper; this fixture uses manual ingress.
delete process.env.NSTACK_SETTINGS_DIRECTORY;
const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
 const incoming=new URL(req.url);
 if(incoming.pathname==='/__fresh_core_fixture'&&req.method==='GET')return Response.json({contract:'fresh-core-fixture-v1',core_only:true,service_npub:service,owner_npub:owner||null,signing_origin:origin});
 if(incoming.pathname==='/__fresh_core_fixture/owner'&&req.method==='POST'){
  if(Number(req.headers.get('content-length')||0)>1024)return Response.json({code:'too_large'},{status:413});
  let value:any;try{const raw=await req.text();if(raw.length>1024)throw Error();value=JSON.parse(raw);}catch{return Response.json({code:'invalid_owner'},{status:400});}
  if(Object.keys(value||{}).join(',')!=='owner_npub'||!validOwner(value.owner_npub))return Response.json({code:'invalid_owner'},{status:400});
  if(owner&&owner!==value.owner_npub)return Response.json({code:'owner_already_bound'},{status:409});
  // No awaits between the check and binding: concurrent claims cannot both win.
  owner=value.owner_npub;s.owner=owner;config.adminNpub=owner;
  await save(statePath,s);return Response.json({owner_npub:owner,bound:true});
 }
 if(!owner&&incoming.pathname.startsWith('/api/')&&!incoming.pathname.startsWith('/api/v4/installation/'))return Response.json({code:'fixture_owner_unbound'},{status:409});
 const target=origin+incoming.pathname+incoming.search;
 const headers=new Headers(req.headers);headers.delete('forwarded');headers.delete('x-forwarded-host');headers.delete('x-forwarded-proto');headers.set('host',new URL(origin).host);
 const body=['GET','HEAD'].includes(req.method)?undefined:await req.arrayBuffer();
 const response=await app.fetch(new Request(target,{method:req.method,headers,body,redirect:'manual'}));
 await appendFile(join(root,'requests.jsonl'),JSON.stringify({at:new Date().toISOString(),method:req.method,path:incoming.pathname,status:response.status,typed_app_route:/^\/api\/v4\/(flightdeck-pg|wapp-activity)/.test(incoming.pathname)})+'\n',{mode:0o600});return response;
}});
const ready={port:server.port,host:'127.0.0.1',signing_origin:origin,service_npub:service,owner_npub:owner,db_port:dbport,container,fixture_id:id,pid:process.pid,storage_tested:false,mode,selected,qr_path:'/api/v4/installation/connection-envelope',synthetic_transport:true};await save(join(root,'ready.json'),ready);console.log(JSON.stringify(ready));
let stopping=false;async function shutdown(){if(stopping)return;stopping=true;const timeout=setTimeout(()=>process.exit(1),8000);try{await server.stop(true);if(ingress.status==='listening')ingress.server.stop();await audit(s,'after');const {closeAppData}=await import('../../src/app-data/connections');await closeAppData();await closeDb();}finally{clearTimeout(timeout);process.exit(0);}}
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
