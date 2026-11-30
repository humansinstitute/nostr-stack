import { HostingError } from './hosting-billing';
import { registerBundleFundingIssuer, type BundleFundingProvider, type BundleOffer } from './hosting-bundled-funding';
import { stripeBundleFundingProvider } from './hosting-bundled-stripe';

/** Operator-owned public financial policy only. No keys, arbitrary URLs, module paths or provider code in configuration.
 * Registration also runs with admission off so already-issued orders can reconcile. Empty configuration installs nothing. */
export function configureBundleFundingFromEnvironment(
  env: Record<string,string|undefined> = process.env,
  makeProvider: (accountRef: string)=>BundleFundingProvider = accountRef=>stripeBundleFundingProvider(accountRef),
) {
  const raw=env.HOSTING_BUNDLE_FUNDING_CONFIG?.trim();
  if(!raw)return {configured:false,issuers:0,offers:0,close:()=>{}};
  const invalid=()=>new HostingError(500,'bundle_startup_config_invalid');
  if(Buffer.byteLength(raw)>65_536)throw invalid();
  let data:any;
  try{data=JSON.parse(raw);}catch{throw invalid();}
  if(!data || Array.isArray(data) || Object.keys(data).sort().join(',')!=='issuers,version' || data.version!==1 || !Array.isArray(data.issuers) || data.issuers.length>16)throw invalid();
  const offerKeys='allowance_usd_cents,credit_kind,credit_starts,expiry,gross_amount_cents,gross_currency,hosting_intro_starts,reversal_policy,version';
  let count=0;
  for(const i of data.issuers){
    if(!i || Object.keys(i).sort().join(',')!=='expected_stripe_account,npub,offers' || typeof i.npub!=='string' || typeof i.expected_stripe_account!=='string'
      || !/^acct_[A-Za-z0-9]{1,100}$/.test(i.expected_stripe_account) || !Array.isArray(i.offers) || i.offers.length<1 || i.offers.length>100)throw invalid();
    count+=i.offers.length;
    for(const o of i.offers)if(!o || Array.isArray(o) || Object.keys(o).sort().join(',')!==offerKeys)throw invalid();
  }
  if(count>100)throw invalid();
  const undo:(()=>void)[]=[];
  try{
    for(const i of data.issuers)undo.push(registerBundleFundingIssuer({npub:i.npub,provider:makeProvider(i.expected_stripe_account),offers:i.offers as BundleOffer[]}));
  }catch(e){for(const off of undo)off();throw e;}
  return {configured:data.issuers.length>0,issuers:data.issuers.length as number,offers:count,close:()=>{for(const off of undo)off();}};
}
