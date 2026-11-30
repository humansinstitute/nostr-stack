/** Disposable source HTTP fixture for cross-app browser tests. Never points at a managed database or starts billing runners.
 * .env.example must be loaded; ACCOUNT_FIXTURE_PG_PORT and ACCOUNT_FIXTURE_HTTP_PORT must be explicit loopback ports.
 * Identities are public deterministic TEST keys (byte171 owner, byte170 admin), never user credentials. */
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { getPublicKey, nip19 } from 'nostr-tools';
import { config } from '../../src/config';
import { setDb, closeDb } from '../../src/db';
import { createApp } from '../../src/server';
import { ensureRuntimeSchema } from '../../src/schema/ensure-runtime-schema';
import { splitSqlStatements } from '../../src/schema/sql-statements';
import { openOwnerAccount } from '../../src/services/onboarding';
import { grantHostingCredit } from '../../src/services/hosting-billing';
import { registerAgentHoldsReserve } from '../../src/services/hosting-agent-holds';
import { registerStorageProtectionReserve } from '../../src/services/hosting-storage';
import { registerBundleFundingIssuer } from '../../src/services/hosting-bundled-funding';
import { stripeBundleFundingProvider } from '../../src/services/hosting-bundled-stripe';

const pgPort = Number(process.env.ACCOUNT_FIXTURE_PG_PORT), httpPort = Number(process.env.ACCOUNT_FIXTURE_HTTP_PORT);
if (!Number.isInteger(pgPort) || pgPort < 1024 || pgPort === 5432 || !Number.isInteger(httpPort) || httpPort < 1024) throw new Error('Explicit disposable loopback fixture ports required');
const conn = { host:'127.0.0.1',port:pgPort,username:'postgres',password:'postgres',onnotice:()=>{} };
const name = `tower_account_http_${process.pid}_${Date.now()}`;
const admin = nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(170)));
const owner = nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(171)));
config.adminNpub = admin;
delete process.env.ONBOARDING_ENABLED; delete process.env.STRIPE_SECRET_KEY; delete process.env.STRIPE_WEBHOOK_SECRET;
const root = postgres({...conn,database:'postgres'});
await root.unsafe(`CREATE DATABASE ${name}`);
const db = postgres({...conn,database:name}); setDb(db);
for (const statement of splitSqlStatements(readFileSync(new URL('../../src/schema/001_init.sql',import.meta.url),'utf8'))) await db.unsafe(statement);
await ensureRuntimeSchema(db);
registerAgentHoldsReserve(); registerStorageProtectionReserve();
const account = await openOwnerAccount(owner,db as any);
await openOwnerAccount(admin,db as any);
await grantHostingCredit(account.account_id,2600,'browser-fixture-grant','Synthetic browser fixture credit',admin,db as any);
const app = createApp();
const bundles = process.env.ACCOUNT_FIXTURE_BUNDLES==='true';
const issuer=npubForByte(181);
function npubForByte(byte:number){return nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(byte)));}
const sessions=new Map<string,any>(), refunds=new Map<string,any[]>(), disputes=new Map<string,any[]>();
if(bundles){
  process.env.HOSTING_BUNDLE_FUNDING_ENABLED='true';
  const provider=stripeBundleFundingProvider('acct_fixture',{
    accounts:{retrieve:async()=>({id:'acct_fixture'})},
    checkout:{sessions:{retrieve:async(id:string)=>{if(!sessions.has(id))throw new Error('Unknown synthetic provider session');return structuredClone(sessions.get(id));}}},
    refunds:{list:async(q:any)=>({data:structuredClone(refunds.get(q.payment_intent)??[]),has_more:false})},
    disputes:{list:async(q:any)=>({data:structuredClone(disputes.get(q.payment_intent)??[]),has_more:false})},
  } as any);
  registerBundleFundingIssuer({npub:issuer,provider,offers:[{version:'fixture-course-v1',gross_currency:'AUD',gross_amount_cents:25600,allowance_usd_cents:2600,
    credit_kind:'purchased',expiry:'never',credit_starts:'paid_settlement',hosting_intro_starts:'workspace_activation',reversal_policy:'proportional_gross_v1'}]});
}
const info={ready:true,source_only:true,base_url:`http://127.0.0.1:${httpPort}`,database:name,owner,admin,account_id:account.account_id,
  test_key_bytes:{admin:170,owner:171,issuer:181},funding_available:false,bundle_fixture:bundles?{issuer_npub:issuer,offer_version:'fixture-course-v1',gross_currency:'AUD',gross_amount_cents:25600,allowance_usd_cents:2600}:null};
const server = Bun.serve({hostname:'127.0.0.1',port:httpPort,async fetch(req){
  const path=new URL(req.url).pathname;
  if(path==='/__fixture/info')return Response.json(info);
  // Test-only Stripe stand-in control, never registered in createApp or the managed runtime.
  if(bundles && path==='/__fixture/stripe' && req.method==='POST'){
    const b=await req.json() as any;
    if(!b.session?.id || !b.session?.payment_intent)return Response.json({error:'Synthetic session required'},{status:400});
    sessions.set(b.session.id,b.session);
    if(b.refunds)refunds.set(b.session.payment_intent,b.refunds);
    if(b.disputes)disputes.set(b.session.payment_intent,b.disputes);
    return Response.json({stored:true});
  }
  return app.fetch(req);
}});
console.log(JSON.stringify(info));
let closing = false;
async function shutdown() {
  if(closing)return; closing=true;
  await server.stop(true); await closeDb(); await root.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await root.end(); process.exit(0);
}
process.on('SIGTERM',shutdown); process.on('SIGINT',shutdown);
