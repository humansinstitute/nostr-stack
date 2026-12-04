import {finalizeEvent,nip19,verifyEvent,type Event} from 'nostr-tools';
import type {InstanceConnectionV1} from '../types';

export const INSTANCE_CONNECTION_PREFIX='nstack:instance:v1:';
export const INSTANCE_CONNECTION_MAX_BYTES=2200;
export const INSTANCE_CONNECTION_TAG='nstack-instance-connection-v1';
const byteLength=(s:string)=>new TextEncoder().encode(s).length;
function keys(value:unknown,allowed:string[],required=allowed):asserts value is Record<string,any>{
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!allowed.includes(k))||required.some(k=>!Object.hasOwn(value,k)))throw Error('invalid_instance_shape');
}
function npub(value:unknown){
 if(typeof value!=='string')throw Error('invalid_npub');
 const decoded=nip19.decode(value);if(decoded.type!=='npub'||nip19.npubEncode(decoded.data)!==value)throw Error('invalid_npub');
}
export function strictHttpsOrigin(value:unknown):string{
 if(typeof value!=='string')throw Error('invalid_https_origin');
 const url=new URL(value);
 if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.origin!==value)throw Error('invalid_https_origin');
 return value;
}
/** Returns normative field order; never retains caller-owned references. */
export function validateInstanceConnection(value:unknown):InstanceConnectionV1{
 keys(value,['type','version','service_npub','transports','policy']);
 if(value.type!=='nstack-instance'||value.version!==1)throw Error('unsupported_instance_version');
 npub(value.service_npub);keys(value.transports,['fips','https'],[]);
 const transports:InstanceConnectionV1['transports']={};
 if(Object.hasOwn(value.transports,'fips')){
  const f=value.transports.fips;keys(f,['peer_npub','host','port']);npub(f.peer_npub);
  if(f.host!==f.peer_npub+'.fips'||!Number.isInteger(f.port)||f.port<1||f.port>65535)throw Error('invalid_fips_binding');
  transports.fips={peer_npub:f.peer_npub,host:f.host,port:f.port};
 }
 if(Object.hasOwn(value.transports,'https')){keys(value.transports.https,['url']);transports.https={url:strictHttpsOrigin(value.transports.https.url)};}
 if(!transports.fips&&!transports.https)throw Error('transport_required');
 keys(value.policy,['preferred','fallback']);const preferred=transports.fips?'fips':'https';
 if(value.policy.preferred!==preferred||value.policy.fallback!=='none')throw Error('invalid_transport_policy');
 return {type:'nstack-instance',version:1,service_npub:value.service_npub,transports,policy:{preferred,fallback:'none'}};
}
function canonical(raw:string){const value=JSON.parse(raw);if(JSON.stringify(value)!==raw)throw Error('noncanonical_or_duplicate_json');return value;}
export function signInstanceConnection(input:InstanceConnectionV1,secret:string,now=Math.floor(Date.now()/1000)){
 const payload=validateInstanceConnection(input),decoded=nip19.decode(secret);
 if(decoded.type!=='nsec')throw Error('service_identity_unavailable');
 const signed=finalizeEvent({kind:30383,created_at:now,tags:[['d',INSTANCE_CONNECTION_TAG]],content:JSON.stringify(payload)},decoded.data);
 if(nip19.npubEncode(signed.pubkey)!==payload.service_npub)throw Error('service_identity_mismatch');
 const event={kind:signed.kind,created_at:signed.created_at,tags:signed.tags,content:signed.content,pubkey:signed.pubkey,id:signed.id,sig:signed.sig};
 const envelope=INSTANCE_CONNECTION_PREFIX+Buffer.from(JSON.stringify(event)).toString('base64url');
 if(byteLength(envelope)>INSTANCE_CONNECTION_MAX_BYTES)throw Error('instance_connection_too_large');
 return envelope;
}
export function parseInstanceConnection(code:string,now=Math.floor(Date.now()/1000)):{event:Event;payload:InstanceConnectionV1}{
 if(typeof code!=='string'||byteLength(code)>INSTANCE_CONNECTION_MAX_BYTES||!code.startsWith(INSTANCE_CONNECTION_PREFIX))throw Error('unsupported_instance_envelope');
 const encoded=code.slice(INSTANCE_CONNECTION_PREFIX.length);
 if(!/^[A-Za-z0-9_-]+$/.test(encoded))throw Error('invalid_encoding');
 const raw=Buffer.from(encoded,'base64url');if(raw.toString('base64url')!==encoded)throw Error('invalid_encoding');
 const event=canonical(new TextDecoder('utf-8',{fatal:true}).decode(raw));
 keys(event,['kind','created_at','tags','content','pubkey','id','sig']);
 if(Object.keys(event).join(',')!=='kind,created_at,tags,content,pubkey,id,sig'||!Number.isSafeInteger(event.created_at)||event.created_at<0||event.created_at>now+300||event.kind!==30383||JSON.stringify(event.tags)!==JSON.stringify([['d',INSTANCE_CONNECTION_TAG]])||!verifyEvent(event as Event))throw Error('invalid_instance_proof');
 const payload=validateInstanceConnection(canonical(event.content));
 if(JSON.stringify(payload)!==event.content)throw Error('noncanonical_instance_payload');
 if(nip19.npubEncode(event.pubkey)!==payload.service_npub)throw Error('service_identity_mismatch');
 return {event:event as Event,payload};
}
export function instanceTransportOrigin(payload:InstanceConnectionV1,selected:'fips'|'https'){
 if(selected==='https'&&payload.transports.https)return payload.transports.https.url;
 if(selected==='fips'&&payload.transports.fips){const f=payload.transports.fips;return new URL(`http://${f.host}:${f.port}`).origin;}
 throw Error('selected_transport_unavailable');
}
export function verifyInstanceProof(expected:InstanceConnectionV1,proof:Event,nonce:string,requestUrl:string,now=Math.floor(Date.now()/1000)){
 if(!/^[a-f0-9]{64}$/.test(nonce)||!verifyEvent(JSON.parse(JSON.stringify(proof)))||proof.kind!==30384||nip19.npubEncode(proof.pubkey)!==expected.service_npub||JSON.stringify(proof.tags)!==JSON.stringify([['d','nstack-connection-challenge-v1']])||!Number.isSafeInteger(proof.created_at)||proof.created_at<now-60||proof.created_at>now+5)throw Error('invalid_instance_challenge');
 const value=canonical(proof.content);keys(value,['nonce','service_npub','request_url','expires_at']);
 if(value.nonce!==nonce||value.service_npub!==expected.service_npub||value.request_url!==requestUrl||!Number.isSafeInteger(value.expires_at)||value.expires_at<=now||value.expires_at>now+60||value.expires_at<proof.created_at)throw Error('instance_identity_mismatch');
}
