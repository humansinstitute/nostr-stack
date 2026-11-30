import { createHash } from 'node:crypto';
import { getDb } from '../db';
import { HostingError } from './hosting-billing';
import { applyAdjustment, recordFundingEvent, recordSettlement } from './hosting-funding';
import { ensureOwnerAccount } from './onboarding';

type Db = ReturnType<typeof getDb>;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const key = /^[A-Za-z0-9_.:-]{1,128}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type BundleOffer = {
  version: string; gross_currency: string; gross_amount_cents: number; allowance_usd_cents: number;
  credit_kind: 'purchased'; expiry: 'never'; credit_starts: 'paid_settlement';
  hosting_intro_starts: 'workspace_activation'; reversal_policy: 'proportional_gross_v1';
};
export type BundleSession = {
  id: string; provider_account: string; livemode: boolean; mode: string; payment_status: string;
  payment_ref: string | null; gross_currency: string | null; gross_amount_cents: number | null;
  enrollment_ref: string | null; metadata: Record<string,string>;
};
export type BundleReversal = { id: string; kind: 'refund'|'dispute'; state: string; gross_currency: string; amount_cents: number; effective_cents: number };
/** Trusted adapter must return COMPLETE provider-retrieved reversals, never event-payload state or caller amounts. */
export interface BundleFundingProvider {
  accountRef: string;
  retrieveSession(sessionId: string): Promise<BundleSession>;
  reversals(paymentRef: string): Promise<BundleReversal[]>;
}
type Issuer = { npub: string; provider: BundleFundingProvider; offers: readonly BundleOffer[] };
const issuers = new Map<string, Issuer>();
export const bundleFundingAvailability = () => ({ available: process.env.HOSTING_BUNDLE_FUNDING_ENABLED==='true' && [...issuers.values()].some(i=>i.offers.length>0), mode:'test' as const, live_rollout_blocked:true as const });
/** Startup-only operator configuration. No route, app namespace or browser can register an issuer, provider or offer.
 * No registration is installed by default. These source terms are unactivated proposals pending commercial acceptance. */
export function registerBundleFundingIssuer(issuer: Issuer) {
  if (!/^npub1[023456789acdefghjklmnpqrstuvwxyz]{58}$/.test(issuer.npub) || issuers.has(issuer.npub) || !issuer.provider?.accountRef || typeof issuer.provider.retrieveSession !== 'function' || typeof issuer.provider.reversals !== 'function') throw new HostingError(500,'bundle_issuer_invalid');
  const versions = new Set<string>();
  for(const o of issuer.offers) {
    if(typeof o.version!=='string' || !key.test(o.version) || versions.has(o.version) || typeof o.gross_currency!=='string' || !/^[A-Z]{3}$/.test(o.gross_currency) || !Number.isSafeInteger(o.gross_amount_cents) || o.gross_amount_cents<1 || o.gross_amount_cents>100_000_000
      || !Number.isSafeInteger(o.allowance_usd_cents) || o.allowance_usd_cents<1 || o.allowance_usd_cents>1_000_000 || o.credit_kind!=='purchased' || o.expiry!=='never' || o.credit_starts!=='paid_settlement' || o.hosting_intro_starts!=='workspace_activation' || o.reversal_policy!=='proportional_gross_v1') throw new HostingError(500,'bundle_offer_invalid');
    versions.add(o.version);
  }
  const entry = { ...issuer, provider: Object.freeze({ accountRef: issuer.provider.accountRef,
    retrieveSession: issuer.provider.retrieveSession.bind(issuer.provider), reversals: issuer.provider.reversals.bind(issuer.provider) }), offers: issuer.offers.map(o=>Object.freeze({...o})) };
  issuers.set(issuer.npub,entry);
  return ()=>{if(issuers.get(issuer.npub)===entry)issuers.delete(issuer.npub);};
}
const issuerFor = (npub: string) => { const i=issuers.get(npub); if(!i)throw new HostingError(503,'bundle_issuer_unavailable'); return i; };
const view = (o: any) => ({ order_id:o.id as string, account_id:o.account_id as string, issuer_npub:o.issuer_npub as string,
  enrollment_ref:o.enrollment_ref as string, offer_version:o.offer_version as string, terms:o.terms as BundleOffer,
  checkout_metadata:{nstack_bundle_order_id:o.id as string,nstack_account_id:o.account_id as string,nstack_bundle_offer_version:o.offer_version as string} });

/** Narrow issuer read before creating checkout: browser-supplied order IDs/terms have no authority. */
export async function readBundleFundingOrder(signer: string, orderId: string, db: Db=getDb()) {
  if(!uuid.test(orderId))throw new HostingError(404,'bundle_order_not_found');
  const [order]=await db`SELECT b.*,o.npub AS owner_npub FROM hosting_bundle_orders b JOIN hosting_accounts a ON a.id=b.account_id
    JOIN flightdeck_pg_actors o ON o.id=a.owner_actor_id WHERE b.id=${orderId} AND b.issuer_npub=${signer}`;
  if(!order)throw new HostingError(404,'bundle_order_not_found');
  const issuer=issuerFor(signer);
  if(issuer.provider.accountRef!==order.provider_account)throw new HostingError(503,'bundle_provider_mismatch');
  return {...view(order),owner_npub:order.owner_npub as string};
}

/** Direct owner prepare precedes the external checkout. No financial grant or workspace is created. */
export async function prepareBundleFunding(ownerNpub: string, body: any, db: Db=getDb()) {
  if(process.env.HOSTING_BUNDLE_FUNDING_ENABLED!=='true')throw new HostingError(503,'bundle_funding_disabled');
  if(!body || Object.keys(body).sort().join(',')!=='enrollment_ref,idempotency_key,issuer_npub,offer_version' || typeof body.enrollment_ref!=='string' || !key.test(body.enrollment_ref) || typeof body.offer_version!=='string' || !key.test(body.offer_version)
    || typeof body.idempotency_key!=='string' || !/^[A-Za-z0-9_-]{8,100}$/.test(body.idempotency_key) || typeof body.issuer_npub!=='string')throw new HostingError(400,'invalid_bundle_order');
  const issuer=issuerFor(body.issuer_npub), offer=issuer.offers.find(o=>o.version===body.offer_version);
  if(!offer)throw new HostingError(409,'bundle_offer_unavailable');
  // Canonical field order: identical operator terms replay across process restarts regardless of JS property order.
  const terms: BundleOffer={version:offer.version,gross_currency:offer.gross_currency,gross_amount_cents:offer.gross_amount_cents,
    allowance_usd_cents:offer.allowance_usd_cents,credit_kind:offer.credit_kind,expiry:offer.expiry,credit_starts:offer.credit_starts,
    hosting_intro_starts:offer.hosting_intro_starts,reversal_policy:offer.reversal_policy};
  const digest=sha(JSON.stringify(terms));
  return db.begin(async tx=>{
    const sql=tx as unknown as Db, {account}=await ensureOwnerAccount(ownerNpub,sql);
    await sql`SELECT id FROM hosting_accounts WHERE id=${account.id} FOR UPDATE`;
    const [existing]=await sql`SELECT * FROM hosting_bundle_orders WHERE (issuer_npub=${issuer.npub} AND enrollment_ref=${body.enrollment_ref}) OR (account_id=${account.id} AND idempotency_key=${body.idempotency_key})`;
    if(existing){
      if(existing.account_id!==account.id || existing.issuer_npub!==issuer.npub || existing.enrollment_ref!==body.enrollment_ref || existing.offer_version!==body.offer_version || existing.terms_sha256!==digest || existing.idempotency_key!==body.idempotency_key)throw new HostingError(409,'idempotency_conflict');
      return {...view(existing),replayed:true};
    }
    const [row]=await sql`INSERT INTO hosting_bundle_orders(account_id,issuer_npub,enrollment_ref,offer_version,provider_account,terms,terms_sha256,idempotency_key)
      VALUES(${account.id},${issuer.npub},${body.enrollment_ref},${body.offer_version},${issuer.provider.accountRef},${sql.json(terms as any)},${digest},${body.idempotency_key}) ON CONFLICT DO NOTHING RETURNING *`;
    if(!row)throw new HostingError(409,'idempotency_conflict');
    return {...view(row),replayed:false};
  });
}

/** Conservative proportional withholding of a frozen USD allowance, not an exchange-rate conversion. */
export function bundleReversalCents(allowance: number, gross: number, reversed: number) {
  return Number((BigInt(allowance)*BigInt(reversed)+BigInt(gross)-1n)/BigInt(gross));
}

/** Issuer-bound refresh used for BOTH webhook and browser return. Provider calls precede DB locks.
 * Ordered reconciliation generations prevent a slower, older provider read overwriting newer financial truth. */
export async function refreshBundleFunding(signer: string, orderId: string, body: any, db: Db=getDb()) {
  if(!uuid.test(orderId))throw new HostingError(404,'bundle_order_not_found');
  if(!body || Object.keys(body).join(',')!=='session_id' || typeof body.session_id!=='string' || !/^cs_[A-Za-z0-9_]{1,200}$/.test(body.session_id))throw new HostingError(400,'invalid_bundle_refresh');
  const [order]=await db`SELECT * FROM hosting_bundle_orders WHERE id=${orderId} AND issuer_npub=${signer}`;
  if(!order)throw new HostingError(404,'bundle_order_not_found');
  const issuer=issuerFor(signer);
  if(issuer.provider.accountRef!==order.provider_account)throw new HostingError(503,'bundle_provider_mismatch');
  const [attempt]=await db`SELECT nextval('hosting_bundle_reconcile_seq')::text AS seq`;
  const session=await issuer.provider.retrieveSession(body.session_id), terms=order.terms as BundleOffer;
  if(session.id!==body.session_id || session.provider_account!==order.provider_account || session.livemode!==false || session.mode!=='payment'
    || session.gross_currency!==terms.gross_currency || session.gross_amount_cents!==terms.gross_amount_cents || session.enrollment_ref!==order.enrollment_ref
    || session.metadata?.nstack_bundle_order_id!==order.id || session.metadata?.nstack_account_id!==order.account_id || session.metadata?.nstack_bundle_offer_version!==order.offer_version)throw new HostingError(409,'bundle_payment_binding_mismatch');
  if(session.payment_status!=='paid')return {credited:false,pending:true}; // free/no_payment_required never funds service credit
  if(typeof session.payment_ref!=='string' || !/^[A-Za-z0-9_:-]{1,200}$/.test(session.payment_ref))throw new HostingError(502,'bundle_payment_invalid');
  const paymentRef=session.payment_ref;
  const reversals=await issuer.provider.reversals(paymentRef);
  if(!Array.isArray(reversals) || reversals.length>1000)throw new HostingError(502,'bundle_reversals_invalid');
  const seen=new Set<string>();
  for(const r of reversals) {
    if(!r || !['refund','dispute'].includes(r.kind) || typeof r.id!=='string' || !key.test(r.id) || seen.has(`${r.kind}:${r.id}`) || typeof r.state!=='string' || !key.test(r.state) || r.gross_currency!==terms.gross_currency || !Number.isSafeInteger(r.amount_cents) || r.amount_cents<1 || r.amount_cents>terms.gross_amount_cents
      || !Number.isSafeInteger(r.effective_cents) || r.effective_cents<0 || r.effective_cents>r.amount_cents)throw new HostingError(502,'bundle_reversals_invalid');
    seen.add(`${r.kind}:${r.id}`);
  }
  // Round the cumulative withheld gross amount once per kind, then allocate that target deterministically.
  // Rounding each one-cent refund independently could incorrectly withhold far more than the USD allowance.
  const cumulative={refund:0,dispute:0};
  const desired=[...reversals].sort((a,b)=>`${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`)).map(r=>{
    const previous=cumulative[r.kind], next=previous+r.effective_cents;
    if(!Number.isSafeInteger(next) || next>terms.gross_amount_cents)throw new HostingError(502,'bundle_reversals_invalid');
    cumulative[r.kind]=next;
    return {reversal:r,effective:bundleReversalCents(terms.allowance_usd_cents,terms.gross_amount_cents,next)-bundleReversalCents(terms.allowance_usd_cents,terms.gross_amount_cents,previous)};
  });
  return db.begin(async tx=>{
    const sql=tx as unknown as Db;
    await sql`SELECT id FROM hosting_accounts WHERE id=${order.account_id} FOR UPDATE`;
    const [current]=await sql`SELECT last_reconcile_seq FROM hosting_bundle_orders WHERE id=${order.id} FOR UPDATE`;
    if(BigInt(current!.last_reconcile_seq)>=BigInt(attempt!.seq))return {credited:false,stale:true};
    const evidence={bundle:{issuer_npub:signer,provider_account:order.provider_account,payment_ref:paymentRef,session_id:session.id,
      gross_currency:terms.gross_currency,gross_amount_cents:terms.gross_amount_cents,allowance_usd_cents:terms.allowance_usd_cents,terms_sha256:order.terms_sha256,offer_version:order.offer_version}};
    // Canonical Stripe PaymentIntent is shared with legacy topups/checkout. Never namespace it into a second spendable claim.
    // Provider-account evidence stays in the immutable bundle binding; identical references across accounts fail conservatively.
    const result=await recordSettlement(sql,{accountId:order.account_id,method:'stripe',providerRef:paymentRef,orderId:order.id,intentId:null,
      amountCents:terms.allowance_usd_cents,ledgerKind:'stripe',reason:'Verified paid product service-credit allowance',evidence});
    const [prior]=await sql`SELECT * FROM hosting_bundle_payments WHERE order_id=${order.id}`;
    if(prior && (prior.session_id!==session.id || prior.payment_ref!==paymentRef))throw new HostingError(409,'bundle_payment_binding_mismatch');
    if(!prior)await sql`INSERT INTO hosting_bundle_payments(order_id,provider_account,payment_ref,session_id,settlement_id) VALUES(${order.id},${order.provider_account},${paymentRef},${session.id},${result.settlement.id})`;
    for(const {reversal:r,effective} of desired)await applyAdjustment(sql,result.settlement,{kind:r.kind,providerRef:r.id,state:r.state,
      amountCents:bundleReversalCents(terms.allowance_usd_cents,terms.gross_amount_cents,r.amount_cents),effectiveCents:effective,
      reason:`Paid-product allowance ${r.kind} ${r.state}`,evidence:{...evidence,gross_reversal_cents:r.effective_cents}});
    await sql`UPDATE hosting_bundle_orders SET last_reconcile_seq=${attempt!.seq} WHERE id=${order.id}`;
    await recordFundingEvent(sql,'stripe',`bundle:${order.id}:${attempt!.seq}`,'bundle.provider_refresh',result.settlement.id,'reconciled');
    return {credited:result.credited,settlement_id:result.settlement.id,account_id:order.account_id as string};
  });
}
