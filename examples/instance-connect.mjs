// Independent application example. Depends on nostr-tools, never NStack internals.
import {verifyEvent,nip19} from 'nostr-tools';
const prefix='nstack:instance:v1:';
function shape(v,names){if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).join(',')!==names)throw Error('Invalid shape/order');}
function canonical(s){const v=JSON.parse(s);if(JSON.stringify(v)!==s)throw Error('Invalid canonical JSON');return v;}
function npub(s){const d=nip19.decode(s);if(d.type!=='npub'||nip19.npubEncode(d.data)!==s)throw Error('Invalid npub');}
export function readInstance(code,now=Math.floor(Date.now()/1000)){
 if(typeof code!=='string'||new TextEncoder().encode(code).length>2200||!code.startsWith(prefix))throw Error('Invalid code');
 const b64=code.slice(prefix.length);if(!/^[A-Za-z0-9_-]+$/.test(b64))throw Error('Invalid encoding');
 const binary=atob(b64.replaceAll('-','+').replaceAll('_','/')+'='.repeat((4-b64.length%4)%4));
 if(btoa(binary).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')!==b64)throw Error('Invalid encoding');
 const e=canonical(new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(binary,c=>c.charCodeAt(0))));
 shape(e,'kind,created_at,tags,content,pubkey,id,sig');
 if(!verifyEvent(e)||e.kind!==30383||!Number.isSafeInteger(e.created_at)||e.created_at<0||e.created_at>now+300||JSON.stringify(e.tags)!=='[["d","nstack-instance-connection-v1"]]')throw Error('Invalid signed locator');
 const p=canonical(e.content);shape(p,'type,version,service_npub,transports,policy');npub(p.service_npub);
 if(p.type!=='nstack-instance'||p.version!==1||p.service_npub!==nip19.npubEncode(e.pubkey))throw Error('Wrong backend');
 const t=p.transports;const names=Object.keys(t).join(',');if(!['fips','https','fips,https'].includes(names))throw Error('Invalid transports');
 if(Object.hasOwn(t,'fips')){const f=t.fips;shape(f,'peer_npub,host,port');npub(f.peer_npub);if(f.host!==f.peer_npub+'.fips'||!Number.isInteger(f.port)||f.port<1||f.port>65535)throw Error('Invalid peer');}
 if(Object.hasOwn(t,'https')){shape(t.https,'url');const u=new URL(t.https.url);if(u.protocol!=='https:'||u.origin!==t.https.url||u.username||u.password||u.search||u.hash)throw Error('Invalid HTTPS origin');}
 shape(p.policy,'preferred,fallback');if(p.policy.preferred!==(t.fips?'fips':'https')||p.policy.fallback!=='none')throw Error('Invalid policy');
 return p;
}
/** Caller provides the approved peer-pinned transport for FIPS. Never falls back. */
export async function connectInstance(code,selected,transport,now=()=>Math.floor(Date.now()/1000)){
 const p=readInstance(code,now());if(!['fips','https'].includes(selected)||!p.transports[selected])throw Error('Choose an advertised transport');
 const f=p.transports.fips;
 const origin=selected==='fips'?new URL(`http://${f.host}:${f.port}`).origin:p.transports.https.url;
 if(selected==='fips'&&typeof transport!=='function')throw Error('A pinned native FIPS transport is required');
 const send=transport||fetch,nonce=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
 const url=origin+'/api/v4/installation/identity-proof?nonce='+nonce;
 const response=await send(url,{method:'GET',redirect:'error',credentials:'omit'},{peer_npub:selected==='fips'?f.peer_npub:undefined,origin});
 if(!response.ok)throw Error('Backend proof unavailable');
 const {proof:e}=await response.json(),clock=now();
 if(!verifyEvent(e)||e.kind!==30384||nip19.npubEncode(e.pubkey)!==p.service_npub||JSON.stringify(e.tags)!=='[["d","nstack-connection-challenge-v1"]]'||!Number.isSafeInteger(e.created_at)||e.created_at<clock-60||e.created_at>clock+5)throw Error('Invalid backend proof');
 const v=canonical(e.content);if(Object.keys(v).sort().join(',')!=='expires_at,nonce,request_url,service_npub'||v.nonce!==nonce||v.request_url!==url||v.service_npub!==p.service_npub||!Number.isSafeInteger(v.expires_at)||v.expires_at<=clock||v.expires_at>clock+60||v.expires_at<e.created_at)throw Error('Backend mismatch or stale proof');
 return {service_npub:p.service_npub,origin,selected,peer_npub:selected==='fips'?f.peer_npub:undefined};
}
