import type Stripe from 'stripe';
import { HostingError } from './hosting-billing';
import { hostingStripeClient } from './hosting-stripe';
import type { BundleFundingProvider, BundleReversal } from './hosting-bundled-funding';

/** Trusted server constructor, never activated or configured by a request. Reuses the existing test-only Stripe client.
 * The operator must separately review issuer/offer/provider configuration and real provider acceptance before registration. */
export function stripeBundleFundingProvider(accountRef: string, client: Stripe = hostingStripeClient()): BundleFundingProvider {
  if (!/^acct_[A-Za-z0-9]{1,100}$/.test(accountRef)) throw new HostingError(500,'bundle_provider_invalid');
  async function verifiedAccount() {
    const account = await client.accounts.retrieve(null);
    if(account.id!==accountRef)throw new HostingError(503,'bundle_provider_mismatch');
  }
  async function all<T extends {id:string}>(read: (after?: string)=>Promise<{data:T[];has_more:boolean}>): Promise<T[]> {
    const out:T[]=[]; let after:string|undefined;
    for(let page=0;page<10;page++) {
      const result=await read(after);
      if(!Array.isArray(result.data) || result.data.length>100)throw new HostingError(502,'bundle_reversals_invalid');
      out.push(...result.data);
      if(!result.has_more)return out;
      const next=result.data.at(-1)?.id;
      if(!next || next===after)throw new HostingError(502,'bundle_reversals_invalid');
      after=next;
    }
    throw new HostingError(503,'bundle_reversal_history_too_large');
  }
  return {
    accountRef,
    async retrieveSession(id) {
      await verifiedAccount();
      const s=await client.checkout.sessions.retrieve(id);
      return {id:s.id,provider_account:accountRef,livemode:s.livemode,mode:s.mode,payment_status:s.payment_status,
        payment_ref:typeof s.payment_intent==='string'?s.payment_intent:null,gross_currency:s.currency?.toUpperCase()??null,
        gross_amount_cents:s.amount_total,enrollment_ref:s.client_reference_id,metadata:s.metadata??{}};
    },
    async reversals(paymentRef) {
      await verifiedAccount();
      const refunds=await all(after=>client.refunds.list({payment_intent:paymentRef,limit:100,...(after?{starting_after:after}:{})}));
      const disputes=await all(after=>client.disputes.list({payment_intent:paymentRef,limit:100,...(after?{starting_after:after}:{})}));
      // Unknown provider states withhold conservatively; nothing silently becomes available.
      return [
        ...refunds.map(r=>({id:r.id,kind:'refund' as const,state:r.status??'pending',gross_currency:r.currency.toUpperCase(),amount_cents:r.amount,
          effective_cents:['failed','canceled'].includes(r.status??'')?0:r.amount})),
        ...disputes.map(d=>({id:d.id,kind:'dispute' as const,state:d.status,gross_currency:d.currency.toUpperCase(),amount_cents:d.amount,
          effective_cents:['won','warning_closed','warning_needs_response','warning_under_review','prevented'].includes(d.status)?0:d.amount})),
      ] as BundleReversal[];
    },
  };
}
