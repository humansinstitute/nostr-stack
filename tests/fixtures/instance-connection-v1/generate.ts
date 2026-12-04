// Independent wire producer: deliberately imports no NStack production source.
// Public synthetic signing material, NEVER used by a service or person.
import {finalizeEvent,getPublicKey,nip19} from 'nostr-tools';
import QRCode from 'qrcode';
const sk=new Uint8Array(32).fill(1), peer=nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(2)));
const service=nip19.npubEncode(getPublicKey(sk)), now=1806667200;
const modes=['fips-only','dual','https-only','fips-port80'] as const;
const selected=process.argv[2];if(selected&&!modes.includes(selected as any))throw Error('Unknown vector');
for(const mode of modes.filter(m=>!selected||m===selected)){
 const transports:any={};
 if(mode!=='https-only')transports.fips={peer_npub:peer,host:peer+'.fips',port:mode==='fips-port80'?80:43111};
 if(mode!=='fips-only'&&mode!=='fips-port80')transports.https={url:'https://xn--bcher-kva.example'};
 const payload={type:'nstack-instance',version:1,service_npub:service,transports,policy:{preferred:mode==='https-only'?'https':'fips',fallback:'none'}};
 const signed=finalizeEvent({kind:30383,created_at:now,tags:[['d','nstack-instance-connection-v1']],content:JSON.stringify(payload)},sk);
 const event={kind:signed.kind,created_at:signed.created_at,tags:signed.tags,content:signed.content,pubkey:signed.pubkey,id:signed.id,sig:signed.sig};
 const code='nstack:instance:v1:'+Buffer.from(JSON.stringify(event)).toString('base64url');
 const origin=mode==='https-only'?transports.https.url:new URL(`http://${peer}.fips:${transports.fips.port}`).origin;
 const nonce='ab'.repeat(32),request_url=origin+'/api/v4/installation/identity-proof?nonce='+nonce;
 const proof=finalizeEvent({kind:30384,created_at:now,tags:[['d','nstack-connection-challenge-v1']],content:JSON.stringify({nonce,service_npub:service,request_url,expires_at:now+60})},sk);
 const dir=new URL('./',import.meta.url);
 await Bun.write(new URL(mode+'.json',dir),JSON.stringify({clock:now,payload,event,code,nonce,request_url,proof},null,2)+'\n');
 await Bun.write(new URL(mode+'.png',dir),await QRCode.toBuffer(code,{errorCorrectionLevel:'M',margin:4,scale:5}));
}
