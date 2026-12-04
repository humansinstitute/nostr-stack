import {instanceConnectionMetadata} from '../services/instance-connection-metadata';
import {nip19} from 'nostr-tools';
import type {InstallationClaimInput} from '../types';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {readHostStatus,hostOperations} from '../installation/host-state';
import {getEffectiveRequestUrl} from '../auth';
import {signConnectionChallenge} from '../services/workspace-connection';
import {controllerStore} from '../installation/controller-store';
import {readInstallationSettings,validateInstallationSettings,installationEnvironmentLocks} from '../installation/settings';
import { bodyLimit } from 'hono/body-limit';
import { Hono } from 'hono';
import { config } from '../config';
import { verifyNip98Auth } from '../auth';
import { claimInstallation, installedAdmin } from '../installation/state';

export const installationRouter = new Hono();
const directory = () => process.env.NSTACK_SETUP_DIRECTORY;

installationRouter.get('/connection-envelope',async(c)=>{
 c.header('Cache-Control','no-store');
 try{
  const result=await instanceConnectionMetadata();
  if(!result.envelope)return c.json({error:'instance_connection_unavailable',status:result.status},409);
  return c.json(result);
 }catch{return c.json({error:'instance_connection_unavailable'},503);}
});

installationRouter.get('/status', (c) => {
  c.header('Cache-Control','no-store');
  return c.json({
  version: 1,
  claim_available: Boolean(directory() && !installedAdmin() && !process.env.ADMIN_NPUB),
  claimed: Boolean(installedAdmin() || config.adminNpub),
  fips: { desired_enabled: process.env.NSTACK_FIPS_DESIRED !== 'false', runtime: 'not_verified',
    requirement: 'A persistent Linux/macOS host FIPS daemon, pinned peer and ingress are required. Configuration alone is not readiness.' },
  https: { configured: Boolean(config.directHttpsUrl) },
});
});
installationRouter.post('/claim', bodyLimit({maxSize:1024,onError:(c)=>c.json({error:'claim_payload_too_large'},413)}), async (c) => {
  const dir = directory();
  if (!dir || process.env.ADMIN_NPUB || installedAdmin()) return c.json({error:'claim_closed'},409);
  if (Number(c.req.header('content-length') || 0) > 1024) return c.json({error:'claim_payload_too_large'},413);
  const raw = await c.req.raw.clone().text();
  if (raw.length > 1024) return c.json({error:'claim_payload_too_large'},413);
  // The protected setup code authorizes the initial assignment. An explicit
  // public identity needs no signing key here; all later admin APIs still do.
  if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return c.json({error:'json_required'},415);
  const origin = c.req.header('origin');
  if (origin && origin !== getEffectiveRequestUrl(c.req.raw).origin) return c.json({error:'claim_origin_mismatch'},403);
  let body: InstallationClaimInput;
  try { body=JSON.parse(raw); } catch { return c.json({error:'invalid_json'},400); }
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>k!=='code'&&k!=='admin_npub'))return c.json({error:'invalid_claim_shape'},400);
  let signer: string | null = null;
  if ('admin_npub' in body) {
    try {
      if(typeof body.admin_npub !== 'string')throw Error();
      const decoded=nip19.decode(body.admin_npub);
      if(decoded.type!=='npub'||nip19.npubEncode(decoded.data)!==body.admin_npub)throw Error();
      signer=body.admin_npub;
    } catch { return c.json({error:'invalid_admin_npub'},400); }
    if(c.req.header('authorization')) {
      const proof=await verifyNip98Auth(c.req.raw);
      if(!proof)return c.json({error:'nip98_auth_required'},401);
      if(proof!==signer)return c.json({error:'claim_identity_mismatch'},403);
    }
  } else {
    signer=await verifyNip98Auth(c.req.raw);
    if(!signer)return c.json({error:'nip98_auth_required'},401);
  }
  if (typeof body.code !== 'string' || !await claimInstallation(dir,body.code,signer)) {
    return c.json({error:'claim_invalid_or_closed'},409);
  }
  config.adminNpub = signer;
  return c.json({claimed:true,admin_npub:signer},201);
});

export {installationHtml} from '../installation/claim-page';

installationRouter.get('/settings',async(c)=>{
 const signer=await verifyNip98Auth(c.req.raw);if(!signer)return c.json({error:'nip98_auth_required'},401);
 if(signer!==config.adminNpub)return c.json({error:'admin_required'},403);
 const dir=process.env.NSTACK_SETTINGS_DIRECTORY;if(!dir)return c.json({error:'controller_not_configured'},409);
 const store=controllerStore(dir);let operation;try{operation=store.latest();}finally{store.close();}
 let moduleStatus={observed_at:0,modules:[]};try{moduleStatus=JSON.parse(await readFile(join(dir,'modules-status.json'),'utf8'));}catch{}
 return c.json({host:readHostStatus(dir),settings:readInstallationSettings(dir),locked:installationEnvironmentLocks,operation,interruption:'Applying these settings restarts only this installation’s Tower API. Existing connections will disconnect briefly.',
  modules:moduleStatus.modules,module_status_observed_at:moduleStatus.observed_at,
  reachability:{local:'ready',https:config.directHttpsUrl?'configured_not_verified':'not_configured',fips:'host_daemon_and_mesh_not_verified'}});
});
installationRouter.post('/settings/apply',bodyLimit({maxSize:65536,onError:c=>c.json({error:'settings_too_large'},413)}),async(c)=>{
 const signer=await verifyNip98Auth(c.req.raw);if(!signer)return c.json({error:'nip98_auth_required'},401);
 if(signer!==config.adminNpub)return c.json({error:'admin_required'},403);
 const dir=process.env.NSTACK_SETTINGS_DIRECTORY;if(!dir)return c.json({error:'controller_not_configured'},409);
 let desired;try{desired=validateInstallationSettings(await c.req.json());}catch(e){
  const code=(e as Error).message;const messages:Record<string,string>={relay_configuration_required:'Set the relay address and allowed publishers before enabling it.',blossom_configuration_required:'Set the Blossom address and publisher before enabling it.',git_configuration_required:'Set the Git address, members, maintainers and repository reader policy before enabling it.',module_host_peer_mismatch:'The service FIPS peer must match this installation’s selected host.',duplicate_fips_service_port:'Each FIPS service needs its own port.',maintainer_outside_members:'Git maintainers must also be service members.',repository_reader_outside_members:'Repository readers must be service members and include the repository owner.',invalid_module_pubkey:'Use valid public Nostr identities in the service allowlist.'};
  return c.json({error:messages[code]||'Invalid installation settings. Check addresses, public identities and service requirements.',code},400);
 }

 const current=readInstallationSettings(dir);
 for(const field of ['https_origin','fips_desired','fips'] as const)if(installationEnvironmentLocks[field]&&JSON.stringify(desired[field])!==JSON.stringify(current[field]))return c.json({error:'setting_locked_by_environment',field},409);
 // Fixed catalogue only: no arbitrary commands, images, paths, credentials or service names.
 const token=c.req.header('authorization')!.slice(6).trim();
 const eventId=JSON.parse(Buffer.from(token,'base64').toString('utf8')).id;
 const store=controllerStore(dir);
 try{return c.json(store.enqueue(eventId,desired),202);}
 catch(e){return c.json({error:(e as Error).message},409);}
 finally{store.close();}
});

installationRouter.get('/identity-proof',(c)=>{
 const nonce=c.req.query('nonce')||'';if(!/^[a-f0-9]{64}$/.test(nonce))return c.json({error:'invalid_nonce'},400);
 c.header('Cache-Control','no-store');
 return c.json({proof:signConnectionChallenge({nonce,service_npub:config.service.npub,request_url:getEffectiveRequestUrl(c.req.raw).href,expires_at:Math.floor(Date.now()/1000)+60},config.service.nsec)});
});

installationRouter.post('/settings/recover',bodyLimit({maxSize:1024,onError:c=>c.json({error:'settings_too_large'},413)}),async(c)=>{
 const signer=await verifyNip98Auth(c.req.raw);if(!signer)return c.json({error:'nip98_auth_required'},401);
 if(signer!==config.adminNpub)return c.json({error:'admin_required'},403);
 const dir=process.env.NSTACK_SETTINGS_DIRECTORY;if(!dir)return c.json({error:'controller_not_configured'},409);
 const token=c.req.header('authorization')!.slice(6).trim();const eventId=JSON.parse(Buffer.from(token,'base64').toString('utf8')).id;
 const store=controllerStore(dir);try{return c.json(store.enqueue(eventId,readInstallationSettings(dir),true),202);}
 catch(e){return c.json({error:(e as Error).message},409);}finally{store.close();}
});

installationRouter.post('/host/install',bodyLimit({maxSize:1024,onError:c=>c.json({error:'body_too_large'},413)}),async(c)=>{
 const signer=await verifyNip98Auth(c.req.raw);if(!signer)return c.json({error:'nip98_auth_required'},401);
 if(signer!==config.adminNpub)return c.json({error:'admin_required'},403);
 const dir=process.env.NSTACK_SETTINGS_DIRECTORY;if(!dir)return c.json({error:'controller_not_configured'},409);
 if(readHostStatus(dir).state==='host_helper_not_running')return c.json({error:'host_helper_not_running'},409);
 const event=JSON.parse(Buffer.from(c.req.header('authorization')!.slice(6).trim(),'base64').toString('utf8'));
 const store=hostOperations(dir);try{return c.json({operation:store.enqueue(event.id)},202);}catch(e){return c.json({error:(e as Error).message},409);}finally{store.close();}
});
