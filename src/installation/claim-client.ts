import {nip19, getPublicKey, finalizeEvent, verifyEvent} from 'nostr-tools';
import {RelayPool} from 'applesauce-relay';
import {getProfileContent, getDisplayName} from 'applesauce-core/helpers/profile';

type Signer = {getPublicKey(): Promise<string>; signEvent(event: any): Promise<any>};
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => el<HTMLInputElement>(id);
const button = (id: string) => el<HTMLButtonElement>(id);
const status = el('status');
let generation=0, ready=false, busy=false, submitted=false;
let secret: Uint8Array | undefined;
let reviewed: {pubkey:string; signer?:Signer; body:string} | undefined;
let stopProfile = () => {};
function clearSecret(){secret?.fill(0);secret=undefined;input('secret').value='';}
function reset(){stopProfile();stopProfile=()=>{};clearSecret();busy=false;reviewed=undefined;el('review').hidden=true;el('cancel').hidden=true;button('claim').disabled=!ready;input('code').disabled=false;el<HTMLSelectElement>('mode').disabled=false;input('public').disabled=false;input('secret').disabled=false;}
function closed(){ready=false;reset();input('code').value='';el('retry').hidden=true;status.textContent='Installation already claimed or managed by environment settings. Opening the console; sign in with the existing administrator identity.';location.replace('/ui');}
function openConsole(pubkey:string,extension:boolean){
 // Public continuation hint only: never a claim code, key, signature or token.
 // Console still proves identity with a fresh signed administrator request.
 try{sessionStorage.setItem('nstack.admin-continuation',JSON.stringify({npub:nip19.npubEncode(pubkey),extension}));}catch{}
 location.replace('/ui');
}
const message=(e:unknown)=>e instanceof Error?e.message:'Could not complete setup. Please retry.';
async function bounded<T>(work:Promise<T>,label:string,ms=45000):Promise<T>{let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timed out. Dismiss any old signer request before retrying.')),ms);})]);}finally{clearTimeout(timer);}}
async function check(){el('retry').hidden=true;button('claim').disabled=true;status.textContent='Checking installation…';try{const r=await fetch('/api/v4/installation/status',{cache:'no-store',signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error('Could not check installation status ('+r.status+').');const state=await r.json();el('readiness').textContent='FIPS: '+state.fips.requirement+'\nHTTPS: '+(state.https.configured?'configured':'optional, not configured');if(!state.claim_available){closed();return;}ready=true;submitted=false;reset();status.textContent='Ready. Enter the local code and choose an administrator identity.';}catch(e){ready=false;reset();status.textContent=message(e);el('retry').hidden=false;}}
function profileCard(pubkey:string,turn:number){
 el('identity').textContent=nip19.npubEncode(pubkey);el('name').textContent='Unnamed Nostr identity';el('avatar').hidden=true;el('avatar').removeAttribute('src');el('avatar-fallback').hidden=false;el('profile-status').textContent='Looking up public profile on relays…';
 const pool=new RelayPool();let newest=-1,finished=false,found=false;
 const finish=()=>{if(finished)return;finished=true;clearTimeout(timer);subscription?.unsubscribe();pool.close();if(turn===generation)el('profile-status').textContent=found?'Public profile from relays.':'Profile unavailable. You can confirm using the full npub.';};
 const timer=setTimeout(finish,5000);
 // No signer, secret, or claim code is ever passed to the relay client.
 let subscription:ReturnType<ReturnType<RelayPool['request']>['subscribe']>|undefined;
 subscription=pool.request(['wss://purplepag.es','wss://relay.damus.io','wss://nos.lol'],{kinds:[0],authors:[pubkey],limit:1},{timeout:5000}).subscribe({
  next:event=>{
   if(finished||turn!==generation||event.kind!==0||event.pubkey!==pubkey||event.created_at<=newest||event.content.length>65536||!verifyEvent(event))return;
   let profile;try{profile=getProfileContent(event);}catch{return;}if(!profile||typeof profile!=='object')return;
   newest=event.created_at;found=true;
   let name:string|undefined;try{name=getDisplayName(profile);}catch{name=undefined;}el('name').textContent=typeof name==='string'&&name.trim()?name.slice(0,200):'Unnamed Nostr identity';
   const avatar=el<HTMLImageElement>('avatar');avatar.hidden=true;avatar.removeAttribute('src');el('avatar-fallback').hidden=false;
   if(typeof profile.picture==='string'&&profile.picture.length<=2048){try{const url=new URL(profile.picture);if(url.protocol!=='https:'||url.username||url.password)return;avatar.onload=()=>{if(turn!==generation||avatar.src!==url.href)return;avatar.hidden=false;el('avatar-fallback').hidden=true;};avatar.onerror=()=>{if(turn!==generation||avatar.src!==url.href)return;avatar.hidden=true;el('avatar-fallback').hidden=false;};avatar.src=url.href;}catch{}}
  },error:finish,complete:finish,
 });
 stopProfile=()=>{finished=true;clearTimeout(timer);subscription?.unsubscribe();pool.close();const avatar=el<HTMLImageElement>('avatar');avatar.onload=null;avatar.onerror=null;avatar.removeAttribute('src');};
}
function changeMode(){generation++;reset();const mode=input('mode').value;el('secret-label').hidden=mode!=='nsec';el('public-label').hidden=mode!=='npub';el('mode-help').textContent=mode==='nsec'?'Your nsec stays in this browser only, is never saved, and is cleared on completion or cancel. Use a trusted browser.':mode==='npub'?'The local setup code assigns this npub without a signature now. You must control its signing key to log in later.':'Connect your Nostr browser extension to review its identity.';}
el('mode').onchange=changeMode;
el('retry').onclick=()=>{if(!busy)check();};
el('cancel').onclick=()=>{if(submitted)return;generation++;reset();status.textContent='Cancelled. No claim was sent. Dismiss any pending signer request before retrying.';};
// Invalidate review even if an input is changed programmatically or by autofill.
for(const id of ['code','public','secret'])input(id).oninput=()=>{if(busy&&!submitted){generation++;reset();status.textContent='Identity or code changed. Review again before claiming.';}};
el('claim').onclick=async()=>{
 if(busy||!ready)return;
 if(!input('code').value.trim()){status.textContent='Enter the local claim code first.';return;}
 const turn=++generation;busy=true;submitted=false;button('claim').disabled=true;input('code').disabled=true;el<HTMLSelectElement>('mode').disabled=true;input('public').disabled=true;input('secret').disabled=true;el('cancel').hidden=false;
 try{
  let pubkey:string,signer:Signer|undefined;const mode=input('mode').value;
  if(mode==='extension'){
   status.textContent='Connecting to your Nostr signer… Approve the connection in your signer.';
   signer=(window as any).nostr;if(!signer?.getPublicKey||!signer?.signEvent)throw Error('Connect a Nostr browser signer, then retry.');
   pubkey=await bounded(Promise.resolve().then(()=>signer!.getPublicKey()),'Signer connection');if(turn!==generation)return;
   if(typeof pubkey!=='string'||!(/^[a-f0-9]{64}$/i).test(pubkey))throw Error('Signer returned an invalid public identity.');pubkey=pubkey.toLowerCase();
  }else if(mode==='nsec'){
   try{const decoded=nip19.decode(input('secret').value.trim());if(decoded.type!=='nsec')throw Error();secret=decoded.data;pubkey=getPublicKey(secret);}catch{clearSecret();throw Error('Enter a valid Nostr nsec.');}
   input('secret').value='';
   signer={getPublicKey:async()=>pubkey,signEvent:async event=>{if(!secret)throw Error('Secret cleared. Review again.');return finalizeEvent(event,secret);}};
  }else{
   try{const decoded=nip19.decode(input('public').value.trim());if(decoded.type!=='npub')throw Error();pubkey=decoded.data;}catch{throw Error('Enter a valid Nostr npub.');}
  }
  reviewed={pubkey,signer,body:JSON.stringify(signer?{code:input('code').value.trim()}:{code:input('code').value.trim(),admin_npub:nip19.npubEncode(pubkey)})};
  profileCard(pubkey,turn);el('review').hidden=false;button('approve').disabled=false;status.textContent='Review the full npub below, then explicitly confirm to claim.';
 }catch(e){if(turn!==generation)return;generation++;reset();status.textContent=message(e);}
};
el('approve').onclick=async()=>{
 if(!busy||!reviewed||submitted||button('approve').disabled)return;
 button('approve').disabled=true;const turn=generation;const {pubkey,signer,body}=reviewed;const extension=input('mode').value==='extension';
 try{
  const url=new URL('/api/v4/installation/claim',location.origin).href;
  const headers:Record<string,string>={'content-type':'application/json'};
  if(signer){
   if(!crypto.subtle)throw Error('Secure signing is unavailable. Open the local loopback setup URL or HTTPS.');
   const bytes=await bounded(crypto.subtle.digest('SHA-256',new TextEncoder().encode(body)),'Claim preparation');if(turn!==generation)return;
   const hash=Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
   status.textContent='Waiting for your signer to approve signing… You can cancel before the claim is sent.';
   const event=await bounded(Promise.resolve().then(()=>signer.signEvent({kind:27235,created_at:Math.floor(Date.now()/1000),tags:[['u',url],['method','POST'],['payload',hash]],content:''})),'Signer approval');if(turn!==generation)return;
   if(event?.pubkey!==pubkey)throw Error('Signer identity changed. Reconnect and review the identity again.');
   headers.authorization='Nostr '+btoa(JSON.stringify(event));
  }
  if(turn!==generation)return;
  clearSecret();stopProfile();submitted=true;el('cancel').hidden=true;status.textContent='Submitting claim… Checking the result before allowing another attempt.';
  const r=await fetch(url,{method:'POST',headers,body,signal:AbortSignal.timeout(15000),redirect:'error'});const result=await r.json();if(!r.ok)throw Error(result.error||'Claim request failed ('+r.status+').');
  ready=false;reset();input('code').value='';status.textContent='Installation claimed. Opening the console…';openConsole(pubkey,extension);
 }catch(e){if(turn!==generation)return;generation++;if(submitted){ready=false;reset();status.textContent=message(e)+' Check installation status before retrying; the claim may have succeeded.';el('retry').hidden=false;}else{reset();status.textContent=message(e);}}
};
window.addEventListener('pagehide',()=>{generation++;clearSecret();stopProfile();});
window.addEventListener('pageshow',event=>{if(event.persisted){generation++;reset();check();}});
check();
