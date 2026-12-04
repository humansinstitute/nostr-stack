import QRCode from 'qrcode';
import {config} from '../config';
import {currentFipsIngress,readFipsIngressConfig,type FipsIngressConfig} from '../fips-ingress';
import {readHostStatus} from '../installation/host-state';
import {signInstanceConnection,strictHttpsOrigin} from './instance-connection';
import type {InstanceConnectionV1,InstanceConnectionStatus} from '../types';

/** Public current runtime state only; never desired settings or request Host. */
export async function instanceConnectionMetadata(input:{env?:Record<string,string|undefined>;httpsUrl?:string;service?:{npub:string;nsec:string};ingress?:FipsIngressConfig|null;hostStatus?:any;now?:number}={}){
 const env=input.env??process.env,service=input.service??config.service;
 const status:InstanceConnectionStatus={fips:{state:'unavailable',message:'FIPS unavailable: configure the public peer and start its dedicated ingress.'},https:{state:'unavailable',message:'No valid configured public HTTPS origin.'},remote_reachability:'not_verified'};
 const transports:InstanceConnectionV1['transports']={};
 let fips:FipsIngressConfig|null=null;try{fips=readFipsIngressConfig(env);}catch{}
 const active=input.ingress===undefined?currentFipsIngress():input.ingress;
 if(fips&&active&&JSON.stringify(fips)===JSON.stringify(active)){
  let ready=true;
  if(env.NSTACK_SETTINGS_DIRECTORY){
   const host=input.hostStatus??readHostStatus(env.NSTACK_SETTINGS_DIRECTORY);
   const age=(input.now??Date.now())-host.observed_at;
   ready=Number.isFinite(age)&&age>=0&&age<=15000&&host.state==='ready'&&host.peer_npub===fips.nodeNpub&&host.ingress==='listening';
   try{ready=ready&&new URL(`http://[${host.mesh_address}]`).hostname===new URL(`http://[${fips.meshAddress}]`).hostname;}catch{ready=false;}
  }
  if(ready){transports.fips={peer_npub:fips.nodeNpub,host:fips.nodeNpub+'.fips',port:fips.port};status.fips={state:'locally_ready',message:'FIPS ingress is locally ready. The app must verify this backend over the selected route.'};}
  else status.fips.message='FIPS unavailable: the host helper must report a fresh matching peer and listening ingress.';
 }
 try{transports.https={url:strictHttpsOrigin(input.httpsUrl??config.directHttpsUrl)};status.https={state:'configured',message:'Operator-configured HTTPS. The app must verify this backend over the selected route.'};}catch{}
 if(!transports.fips&&!transports.https)return {status};
 const payload:InstanceConnectionV1={type:'nstack-instance',version:1,service_npub:service.npub,transports,policy:{preferred:transports.fips?'fips':'https',fallback:'none'}};
 const envelope=signInstanceConnection(payload,service.nsec);
 const png_data_url=await QRCode.toDataURL(envelope,{errorCorrectionLevel:'M',margin:4,scale:5});
 return {version:1 as const,envelope,qr:{available:true as const,png_data_url},status};
}
