// Task-owned HTTP runtime: real routes and durable filesystem claim; no DB calls
// are needed for setup, console HTML or installation admin authorization.
import {writeFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
const dir=process.env.NSTACK_SETUP_DIRECTORY!;
await mkdir(dir,{recursive:true});
try { await writeFile(join(dir,'bootstrap.json'),JSON.stringify({claim_code:'a'.repeat(48)}),{flag:'wx'}); } catch(e) {if((e as any).code!=='EEXIST')throw e;}
const {createApp}=await import('../../src/server');
const server=Bun.serve({hostname:'0.0.0.0',port:Number(process.env.TEST_PORT||0),fetch:createApp().fetch});
console.log('READY '+server.port);
