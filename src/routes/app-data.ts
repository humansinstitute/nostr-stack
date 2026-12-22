import { deviceRequest, manageDevices } from '../app-data/execution-devices';
import { executionAdmission } from '../app-data/execution-admission';
import { executionStorage } from "../app-data/execution-storage";
import { createHash } from 'crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireNip98AuthResolved } from '../auth';
import { AppDbError } from '../services/app-db';
import { execution } from '../app-data/execution';
import * as service from '../app-data/service';
export const appDataRouter=new Hono();
const requestLimit=(maxSize:number)=>bodyLimit({maxSize,onError:c=>c.json({code:'request_too_large'},413)});
const standardLimit=requestLimit(1_000_000);
const executionLimit=requestLimit(1_400_000);
appDataRouter.use('*',(c,next)=>c.req.method==='POST' && /\/apps\/[^/]+\/execution$/.test(c.req.path)
  ? executionLimit(c,next) : standardLimit(c,next));
appDataRouter.all('/:workspaceId/apps/:appNpub/*',async c=>{
 if(c.req.method==='DELETE') {
  try {
   const event=JSON.parse(Buffer.from((c.req.header('authorization')??'').slice(6),'base64').toString());
   const tags=event.tags.filter((t:any)=>Array.isArray(t)&&t[0]==='payload');
   const hash=createHash('sha256').update(await c.req.raw.clone().text()).digest('hex');
   if(tags.length!==1||tags[0][1]!==hash)return c.json({code:'invalid_auth'},401);
  }catch{return c.json({code:'invalid_auth'},401);}
 }
 try {
 if(c.req.method==='POST' && c.req.path.endsWith('/execution/device') &&
    c.req.path.split('/apps/')[1]===c.req.param('appNpub')+'/execution/device') {
   c.header('Cache-Control','no-store');
   const result=await deviceRequest(c.req.param('workspaceId'),c.req.param('appNpub'),await c.req.json());
   return result instanceof Response?result:c.json(result);
 }
 const auth=await requireNip98AuthResolved(c);if(auth instanceof Response)return auth;
 const requested=c.req.header('x-nstack-app-data-manifest-version');
 if(requested!==undefined&&!/^[1-9][0-9]{0,8}$/.test(requested))return c.json({code:'unsupported_read_profile'},400);
 const ctx={readVersion:requested===undefined?0:Number(requested),workspace:c.req.param('workspaceId'),app:c.req.param('appNpub'),actor:auth.signerNpub,
  approvalEvent:JSON.parse(Buffer.from((c.req.header('authorization')??'').slice(6),'base64').toString())};
 const suffix=c.req.path.split(`/apps/${ctx.app}/`)[1],method=c.req.method;
  const body=['GET','HEAD'].includes(method)?{}:await c.req.json();
  let result:any;
  if(suffix==='execution/devices'&&method==='POST'){c.header('Cache-Control','no-store');result=await manageDevices(ctx,body);}
  else if(suffix==='execution'&&method==='POST'){c.header('Cache-Control','no-store');result=await execution(ctx,body);}
  else if(suffix==='execution/admission'&&method==='POST'){c.header('Cache-Control','no-store');result=await executionAdmission(ctx,body);}
  else if(suffix==='execution/storage'&&method==='POST'){c.header('Cache-Control','no-store');result=await executionStorage(ctx,body,c.req.header('range'));if(result instanceof Response)return result;}
  else if(suffix==='installation'&&method==='POST')result=await service.install(ctx,body);
  else if(suffix==='installation'&&method==='GET')result=await service.installationStatus(ctx);
  else if(suffix==='installation/preview'&&method==='POST')result=await service.previewInstallation(ctx,body);
  else if(suffix==='registration'&&method==='POST')result=await service.registration(ctx);
  else if(suffix==='manifest'&&method==='PUT')result=await service.stage(ctx,body);
  else if(suffix==='manifests'&&method==='GET'){
   c.header('Cache-Control','no-store');
   result=await service.stagedManifests(ctx,new URL(c.req.url).searchParams);
  }
  else if(suffix==='manifest'&&method==='GET')result=await service.readManifest(ctx);
  else if(suffix==='manifest/approve'&&method==='POST')result=await service.approve(ctx,body);
  else if(suffix==='capabilities'&&method==='GET')result=await service.capabilities(ctx);
  else if(/^tables\/[a-z][a-z0-9_]*\/rows\/[^/]+\/history$/.test(suffix??'')&&method==='GET'){const p=suffix!.split('/');result=await service.history(ctx,p[1],decodeURIComponent(p[3]),{...c.req.query(),...(c.req.query('limit')===undefined?{}:{limit:Number(c.req.query('limit'))})});}
  else if(/^tables\/[a-z][a-z0-9_]*\/rows\/[^/]+\/edit-sessions(?:\/acquire|\/[^/]+\/(?:renew|release))?$/.test(suffix??'')){
   const p=suffix!.split('/');
   if(p.length===5&&method==='GET')result=await service.editSessions(ctx,p[1],decodeURIComponent(p[3]),'inspect',{});
   else if(p.length===6&&p[5]==='acquire'&&method==='POST')result=await service.editSessions(ctx,p[1],decodeURIComponent(p[3]),'acquire',body);
   else if(p.length===7&&method==='POST')result=await service.editSessions(ctx,p[1],decodeURIComponent(p[3]),p[6],body,p[5]);
   else return c.json({code:'unavailable'},404);
  }
  else if(suffix==='sync'&&method==='POST')result=await service.sync(ctx,body);
  else if(suffix==='batch'&&method==='POST')result=await service.batch(ctx,body);
  else {
   const match=/^tables\/([a-z][a-z0-9_]*)\/(query|rows(?:\/([^/]+))?)$/.exec(suffix??'');
   if(!match)return c.json({code:'unavailable'},404);
   const [,table,action,key]=match;
   if(action==='query'&&method==='POST')result=await service.query(ctx,table,body);
   else if(key&&method==='GET')result=await service.read(ctx,table,decodeURIComponent(key));
   else if(key&&['POST','PATCH','DELETE'].includes(method))result=await service.mutate(ctx,table,decodeURIComponent(key),body,method==='POST'?'insert':method==='PATCH'?'update':'delete');
   else return c.json({code:'unavailable'},404);
  }
  return c.json(result,result.conflict?409:200);
 }catch(e:any){
  if(e instanceof AppDbError)return c.json({code:e.code,...(e as any).details},e.status as any);
  if(e instanceof SyntaxError)return c.json({code:'invalid_json'},400);
  if(['23503','23505','23514','23502','22P02','22007','22003'].includes(e.code))return c.json({code:'constraint_violation'},422);
  // Do not reveal catalog identifiers or SQL text from database errors.
  console.error('[app-data]',e.code??e.name);
  return c.json({code:'app_data_unavailable'},503);
 }
});
