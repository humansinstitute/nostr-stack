import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { config } from '../src/config';
import { closeDb, setDb } from '../src/db';
import { createApp } from '../src/server';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { splitSqlStatements } from '../src/schema/sql-statements';
import { prepareBundleFunding, refreshBundleFunding, registerBundleFundingIssuer, readBundleFundingOrder, type BundleOffer } from '../src/services/hosting-bundled-funding';
import { stripeBundleFundingProvider } from '../src/services/hosting-bundled-stripe';
import { configureBundleFundingFromEnvironment } from '../src/services/hosting-bundled-config';
import { buildOpenApiDocument } from '../src/openapi';
import { requestStripeRefund, fulfillHostingCheckout, reconcileStripePayment } from '../src/services/hosting-stripe';
import { listTopups } from '../src/services/hosting-topup';
import { registerAgentHoldsReserve } from '../src/services/hosting-agent-holds';
import { registerStorageProtectionReserve } from '../src/services/hosting-storage';
import { USD_UNITS } from '../src/services/hosting-billing';

const port=Number(process.env.BUNDLE_TEST_PORT);
describe.skipIf(!port || port===5432)('bundled paid-product allowance in shared ledger on disposable PostgreSQL',()=>{
  const conn={host:'127.0.0.1',port,username:'postgres',password:'postgres',onnotice:()=>{}};
  const name=`tower_bundle_${process.pid}_${Date.now()}`;
  const ownerKey=new Uint8Array(32).fill(180), issuerKey=new Uint8Array(32).fill(181), adminKey=new Uint8Array(32).fill(182);
  const npub=(key:Uint8Array)=>nip19.npubEncode(getPublicKey(key));
  const owner=npub(ownerKey), issuer=npub(issuerKey), admin=npub(adminKey);
  const offer:BundleOffer={version:'test-course-v1',gross_currency:'AUD',gross_amount_cents:25600,allowance_usd_cents:2600,
    credit_kind:'purchased',expiry:'never',credit_starts:'paid_settlement',hosting_intro_starts:'workspace_activation',reversal_policy:'proportional_gross_v1'};
  let db:ReturnType<typeof postgres>, unregister:()=>void;
  const savedAdmin=config.adminNpub;
  const app=createApp();
  const sessions=new Map<string,any>(), refunds=new Map<string,any[]>(), disputes=new Map<string,any[]>();
  let actualAccount='acct_fixture', refundCalls=0;
  // Stripe-shaped HTTP edge double; the real adapter verifies account, session, gross amount/currency and all reversal pages.
  const stripe:any={accounts:{retrieve:async()=>({id:actualAccount})},checkout:{sessions:{retrieve:async(id:string)=>structuredClone(sessions.get(id))}},
    refunds:{list:async(q:any)=>({data:structuredClone(refunds.get(q.payment_intent)??[]),has_more:false}),create:async()=>{refundCalls++;throw new Error('must not call');}},
    disputes:{list:async(q:any)=>({data:structuredClone(disputes.get(q.payment_intent)??[]),has_more:false})}};
  const provider=stripeBundleFundingProvider('acct_fixture',stripe);
  async function call(path:string,key:Uint8Array,body:unknown){
    const url=`http://localhost/api/v4/onboarding${path}`,raw=JSON.stringify(body);
    const event=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),content:randomUUID(),tags:[['u',url],['method','POST'],['payload',createHash('sha256').update(raw).digest('hex')]]},key);
    const r=await app.request(url,{method:'POST',headers:{authorization:`Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`},body:raw});
    return {status:r.status,body:await r.json() as any};
  }
  const orderBody=(ref=randomUUID())=>({issuer_npub:issuer,offer_version:offer.version,enrollment_ref:ref,idempotency_key:`bundle-${ref}`});
  function checkout(order:any,paid=true){
    const id=`cs_test_${randomUUID().replaceAll('-','')}`,pi=`pi_${randomUUID().replaceAll('-','')}`;
    sessions.set(id,{id,livemode:false,mode:'payment',payment_status:paid?'paid':'unpaid',payment_intent:pi,currency:'aud',amount_total:25600,client_reference_id:order.enrollment_ref,metadata:order.checkout_metadata});
    return {id,pi};
  }
  async function funded(){const order=await prepareBundleFunding(owner,orderBody(),db as any),s=checkout(order);const result=await refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any);if(!('settlement_id' in result)||!result.settlement_id)throw new Error('Fixture did not settle');return {order,s,result:{...result,settlement_id:String(result.settlement_id)}};}
  const balance=async(id:string)=>BigInt((await db`SELECT paid_units FROM hosting_accounts WHERE id=${id}`)[0]!.paid_units);
  beforeAll(async()=>{
    const root=postgres({...conn,database:'postgres'});await root.unsafe(`CREATE DATABASE ${name}`);await root.end();
    db=postgres({...conn,database:name});setDb(db);
    for(const s of splitSqlStatements(readFileSync(new URL('../src/schema/001_init.sql',import.meta.url),'utf8')))await db.unsafe(s);
    await ensureRuntimeSchema(db);config.adminNpub=admin;registerAgentHoldsReserve();registerStorageProtectionReserve();
  });
  afterAll(async()=>{unregister?.();delete process.env.HOSTING_BUNDLE_FUNDING_ENABLED;config.adminNpub=savedAdmin;await closeDb();const root=postgres({...conn,database:'postgres'});await root.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);await root.end();});
  test('default gate and empty trusted registry refuse before any account/grant; offers cannot be caller supplied',async()=>{
    expect((await call('/account/bundles',ownerKey,orderBody())).body.code).toBe('bundle_funding_disabled');
    process.env.HOSTING_BUNDLE_FUNDING_ENABLED='true';
    await expect(prepareBundleFunding(owner,orderBody(),db as any)).rejects.toMatchObject({code:'bundle_issuer_unavailable'});
    expect(await db`SELECT id FROM hosting_accounts`).toHaveLength(0);
    unregister=registerBundleFundingIssuer({npub:issuer,provider,offers:[offer,{...offer,version:'test-usd-v1',gross_currency:'USD',gross_amount_cents:2500,allowance_usd_cents:2100}]});
    await expect(prepareBundleFunding(owner,{...orderBody(),allowance_usd_cents:999999},db as any)).rejects.toMatchObject({code:'invalid_bundle_order'});
  });
  test('operator startup configuration is bounded, concrete, secret-free and never request-registered',()=>{
    expect(configureBundleFundingFromEnvironment({}).configured).toBe(false);
    expect(configureBundleFundingFromEnvironment({HOSTING_BUNDLE_FUNDING_CONFIG:'{"version":1,"issuers":[]}'}).configured).toBe(false);
    for(const raw of ['oops','x'.repeat(65537),JSON.stringify({version:1,issuers:[],secret:'not-permitted'})])expect(()=>configureBundleFundingFromEnvironment({HOSTING_BUNDLE_FUNDING_CONFIG:raw})).toThrow('bundle_startup_config_invalid');
    const extraIssuer=npub(new Uint8Array(32).fill(185));
    const configured=configureBundleFundingFromEnvironment({HOSTING_BUNDLE_FUNDING_CONFIG:JSON.stringify({version:1,issuers:[{npub:extraIssuer,expected_stripe_account:'acct_fixture',offers:[offer]}]})},()=>provider);
    expect(configured).toMatchObject({configured:true,issuers:1,offers:1});configured.close();
    const spec=buildOpenApiDocument('http://localhost');
    for(const p of ['/api/v4/onboarding/account/bundles','/api/v4/onboarding/bundles/{orderId}','/api/v4/onboarding/bundles/{orderId}/refresh'])expect(spec.paths).toHaveProperty(p);
  });
  test('direct owner prepare freezes separate AUD product price and USD allowance; no workspace/credit',async()=>{
    const body=orderBody(),first=await call('/account/bundles',ownerKey,body);
    expect(first.status).toBe(200);expect(first.body.terms).toMatchObject({gross_currency:'AUD',gross_amount_cents:25600,allowance_usd_cents:2600});
    const replays=await Promise.all(Array.from({length:6},()=>prepareBundleFunding(owner,body,db as any)));
    expect(replays.every(r=>r.order_id===first.body.order_id && r.replayed)).toBe(true);
    expect(await balance(first.body.account_id)).toBe(0n);
    expect(await db`SELECT workspace_id FROM hosting_workspace_accounts`).toHaveLength(0);
    expect(await readBundleFundingOrder(issuer,first.body.order_id,db as any)).toMatchObject({owner_npub:owner,account_id:first.body.account_id,terms:offer});
    await expect(readBundleFundingOrder(owner,first.body.order_id,db as any)).rejects.toMatchObject({code:'bundle_order_not_found'});
    await expect(db`UPDATE hosting_bundle_orders SET terms='{}' WHERE id=${first.body.order_id}`).rejects.toThrow('immutable');
    await expect(prepareBundleFunding(owner,{...body,offer_version:'different'},db as any)).rejects.toMatchObject({code:'bundle_offer_unavailable'});
  });
  test('provider binding, test/live isolation, free/unpaid and issuer scope all fail before credit',async()=>{
    const order=await prepareBundleFunding(owner,orderBody(),db as any),{id}=checkout(order,false),original=structuredClone(sessions.get(id));
    expect(await refreshBundleFunding(issuer,order.order_id,{session_id:id},db as any)).toMatchObject({credited:false,pending:true});
    sessions.set(id,{...original,payment_status:'no_payment_required'});
    expect(await refreshBundleFunding(issuer,order.order_id,{session_id:id},db as any)).toMatchObject({credited:false});
    for(const wrong of [{livemode:true},{livemode:undefined},{currency:'usd'},{amount_total:2600},{client_reference_id:'other'},{metadata:{}}]){
      sessions.set(id,{...original,...wrong,payment_status:'paid'});
      await expect(refreshBundleFunding(issuer,order.order_id,{session_id:id},db as any)).rejects.toMatchObject({code:'bundle_payment_binding_mismatch'});
    }
    sessions.set(id,{...original,payment_status:'paid'});actualAccount='acct_wrong';
    await expect(refreshBundleFunding(issuer,order.order_id,{session_id:id},db as any)).rejects.toMatchObject({code:'bundle_provider_mismatch'});actualAccount='acct_fixture';
    expect((await call(`/bundles/${order.order_id}/refresh`,ownerKey,{session_id:id})).status).toBe(404);
    expect(await balance(order.account_id)).toBe(0n);
  });
  test('browser/webhook concurrency grants one allowance and binds one payment/enrollment, never gross AUD cents',async()=>{
    const order=await prepareBundleFunding(owner,orderBody(),db as any),s=checkout(order),before=await balance(order.account_id);
    const results=await Promise.all(Array.from({length:8},()=>call(`/bundles/${order.order_id}/refresh`,issuerKey,{session_id:s.id})));
    expect(results.every(r=>r.status===200)).toBe(true);expect(results.filter(r=>r.body.credited).length).toBe(1);
    expect(await balance(order.account_id)).toBe(before+26n*USD_UNITS);
    expect((await db`SELECT * FROM hosting_funding_settlements WHERE order_id=${order.order_id}`)[0]).toMatchObject({currency:'USD',amount_cents:2600});
    expect(await db`SELECT id FROM hosting_ledger WHERE account_id=${order.account_id} AND metadata->>'settlement_id' IN (SELECT id::text FROM hosting_funding_settlements WHERE order_id=${order.order_id})`).toHaveLength(1);
    const another=await prepareBundleFunding(owner,orderBody(),db as any),duplicate=checkout(another);
    sessions.get(duplicate.id).payment_intent=s.pi;
    await expect(refreshBundleFunding(issuer,another.order_id,{session_id:duplicate.id},db as any)).rejects.toMatchObject({code:'settlement_binding_conflict'});
    expect((await listTopups(owner,db as any)).credited).toHaveLength(0); // Course allowances are history, never mislabeled as independent topups.
  });
  test('gross refunds/disputes reconcile proportional USD withholding; support never refunds the wrong currency',async()=>{
    const {order,s,result}=await funded(),before=await balance(order.account_id);
    refunds.set(s.pi,[{id:'re_bundle1',currency:'aud',amount:12800,status:'pending'}]);
    await Promise.all(Array.from({length:4},()=>refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any)));
    expect(await balance(order.account_id)).toBe(before-13n*USD_UNITS);
    refunds.get(s.pi)![0].status='failed';
    await refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any);expect(await balance(order.account_id)).toBe(before);
    disputes.set(s.pi,[{id:'dp_bundle1',currency:'aud',amount:25600,status:'under_review'}]);
    await refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any);expect(await balance(order.account_id)).toBe(before-26n*USD_UNITS);
    // Existing Stripe webhook reconciliation selects the same trusted bundle path; it cannot apply AUD cents as USD.
    await reconcileStripePayment(stripe,s.pi,db as any);
    expect(await balance(order.account_id)).toBe(before-26n*USD_UNITS);
    await expect(requestStripeRefund({settlement_id:result.settlement_id,amount_cents:100,idempotency_key:'bundle-refund-denied',reason:'Test'},admin,db as any,stripe)).rejects.toMatchObject({code:'bundle_refund_requires_product_policy'});
    expect(refundCalls).toBe(0);
    expect(await db`SELECT id FROM hosting_funding_adjustments WHERE settlement_id=${result.settlement_id} AND request_key IS NOT NULL`).toHaveLength(0);
  });
  test('many fractional gross refunds round cumulatively, not once per event; invalid evidence grants nothing',async()=>{
    const {order,s}=await funded(),before=await balance(order.account_id);
    refunds.set(s.pi,[{id:'re_tiny_a',currency:'aud',amount:1,status:'succeeded'},{id:'re_tiny_b',currency:'aud',amount:1,status:'succeeded'}]);
    await refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any);
    expect(await balance(order.account_id)).toBe(before-USD_UNITS/100n); // ceil(2600 * 2/25600) = 1 USD cent, not two.
    refunds.get(s.pi)![0].status='failed';
    await refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any);
    expect(await balance(order.account_id)).toBe(before-USD_UNITS/100n);
    refunds.get(s.pi)![1].status='failed';
    await refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any);expect(await balance(order.account_id)).toBe(before);
    const unpaid=await prepareBundleFunding(owner,orderBody(),db as any),next=checkout(unpaid);
    refunds.set(next.pi,[{id:'re_bad',currency:'usd',amount:25600,status:'succeeded'}]);
    await expect(refreshBundleFunding(issuer,unpaid.order_id,{session_id:next.id},db as any)).rejects.toMatchObject({code:'bundle_reversals_invalid'});
    expect(await db`SELECT id FROM hosting_funding_settlements WHERE order_id=${unpaid.order_id}`).toHaveLength(0);
  });
  test('slow older provider snapshot cannot undo a newer reversal, including settlement-first reversal arrival',async()=>{
    const {order,s}=await funded(),before=await balance(order.account_id);
    let release!:()=>void,started!:()=>void;
    const ready=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>release=r);
    const original=stripe.refunds.list;
    let first=true;
    stripe.refunds.list=async(q:any)=>{const data=await original(q);if(first){first=false;started();await gate;}return data;};
    const older=refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any);await ready;
    refunds.set(s.pi,[{id:'re_stale',currency:'aud',amount:25600,status:'succeeded'}]);
    await refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any);release();
    expect(await older).toMatchObject({credited:false,stale:true});stripe.refunds.list=original;
    expect(await balance(order.account_id)).toBe(before-26n*USD_UNITS);
    // A refund already present when a payment first arrives is credited and withheld in the SAME transaction.
    const next=await prepareBundleFunding(owner,orderBody(),db as any),paid=checkout(next),prior=await balance(next.account_id);
    refunds.set(paid.pi,[{id:'re_early',currency:'aud',amount:25600,status:'succeeded'}]);
    await refreshBundleFunding(issuer,next.order_id,{session_id:paid.id},db as any);
    expect(await balance(next.account_id)).toBe(prior);
  });
  test('one canonical Stripe payment cannot fund both legacy checkout and a bundle across concurrent accounts',async()=>{
    const [a]=await db`SELECT a.id FROM hosting_accounts a JOIN flightdeck_pg_actors o ON o.id=a.owner_actor_id WHERE o.npub=${owner}`;
    const topup=randomUUID(),sessionId=`cs_test_${randomUUID().replaceAll('-','')}`,pi=`pi_${randomUUID().replaceAll('-','')}`;
    await db`INSERT INTO hosting_checkout_orders(id,account_id,idempotency_key,amount_cents,return_url,mode,session_id) VALUES(${topup},${a!.id},'cross-flow-payment',2500,'https://example.test/billing','test',${sessionId})`;
    const secondOwner=npub(new Uint8Array(32).fill(183));
    const bundle=await prepareBundleFunding(secondOwner,{...orderBody(topup),offer_version:'test-usd-v1'},db as any);
    const session={id:sessionId,livemode:false,mode:'payment',payment_status:'paid',payment_intent:pi,currency:'usd',amount_total:2500,client_reference_id:topup,
      metadata:{...bundle.checkout_metadata,hosting_order_id:topup,hosting_account_id:a!.id}};
    sessions.set(sessionId,session);
    const beforeA=await balance(a!.id),beforeB=await balance(bundle.account_id);
    const outcomes=await Promise.allSettled([fulfillHostingCheckout(session as any,db as any),refreshBundleFunding(issuer,bundle.order_id,{session_id:sessionId},db as any)]);
    expect(outcomes.filter(o=>o.status==='fulfilled')).toHaveLength(1);
    expect((outcomes.find(o=>o.status==='rejected') as PromiseRejectedResult).reason.code).toBe('settlement_binding_conflict');
    expect(await db`SELECT id FROM hosting_funding_settlements WHERE method='stripe' AND provider_ref=${pi}`).toHaveLength(1);
    const totalDelta=await balance(a!.id)-beforeA+await balance(bundle.account_id)-beforeB;
    expect([21n*USD_UNITS,25n*USD_UNITS]).toContain(totalDelta);
    expect(totalDelta).not.toBe(46n*USD_UNITS);
  });
  test('reversal of an already-spent allowance records explicit debt and immutable negative events',async()=>{
    const person=npub(new Uint8Array(32).fill(184)),order=await prepareBundleFunding(person,orderBody(),db as any),s=checkout(order);
    const paid=await refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any);
    if(!('settlement_id'in paid)||!paid.settlement_id)throw new Error('Fixture did not settle');
    // Synthetic already-settled agent spend; production agent settlement has its own concurrency suite.
    await db.begin(async tx=>{const sql=tx as unknown as typeof db;await sql`SELECT id FROM hosting_accounts WHERE id=${order.account_id} FOR UPDATE`;
      await sql`UPDATE hosting_accounts SET paid_units=0 WHERE id=${order.account_id}`;
      await sql`INSERT INTO hosting_ledger(account_id,kind,amount_units,paid_after_units,promo_after_units,idempotency_key,reason) VALUES(${order.account_id},'agent_usage',${(-26n*USD_UNITS).toString()},0,0,'synthetic-spent-allowance','Synthetic prior usage')`;
    });
    refunds.set(s.pi,[{id:'re_spent',currency:'aud',amount:25600,status:'succeeded'}]);
    await refreshBundleFunding(issuer,order.order_id,{session_id:s.id},db as any);
    expect(await balance(order.account_id)).toBe(-26n*USD_UNITS);
    expect((await db`SELECT uncovered_units FROM hosting_funding_adjustments WHERE settlement_id=${paid.settlement_id}`)[0]!.uncovered_units).toBe((26n*USD_UNITS).toString());
    expect((await db`SELECT depleted_at FROM hosting_accounts WHERE id=${order.account_id}`)[0]!.depleted_at).not.toBeNull();
    await expect(db`DELETE FROM hosting_funding_settlements WHERE id=${paid.settlement_id}`).rejects.toThrow('append-only');
    // Runtime schema replay preserves source evidence and cannot silently rewrite prior balances.
    await ensureRuntimeSchema(db);
    expect(await balance(order.account_id)).toBe(-26n*USD_UNITS);
  });
});
