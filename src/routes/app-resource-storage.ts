import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireNip98Auth } from '../auth';
import { AppDbError } from '../services/app-db';
import { prepareResourceObject,readResourceObject,uploadResourceObject } from '../app-data/resource-storage';
const base='/:workspaceId/apps/:appNpub/tables/:table/rows/:key/objects';
export const appResourceStorageRouter=new Hono();
appResourceStorageRouter.onError((e,c)=>{
 if(e instanceof AppDbError)return c.json({code:e.code},e.status as any);
 if(e instanceof SyntaxError)return c.json({code:'invalid_json'},400);
 console.error('[app-resource-storage]',(e as any).code??e.name);return c.json({code:'storage_unavailable'},503);
});
appResourceStorageRouter.use(base+'/*',bodyLimit({maxSize:8388608,onError:c=>c.json({code:'request_too_large'},413)}));
appResourceStorageRouter.use(base,bodyLimit({maxSize:16384,onError:c=>c.json({code:'request_too_large'},413)}));
appResourceStorageRouter.post(base,async c=>{
 const actor=await requireNip98Auth(c);if(actor instanceof Response)return actor;
 return c.json(await prepareResourceObject({workspace:c.req.param('workspaceId'),app:c.req.param('appNpub'),actor},c.req.param('table'),decodeURIComponent(c.req.param('key')),await c.req.json()));
});
appResourceStorageRouter.put(base+'/:objectId',async c=>{
 const actor=await requireNip98Auth(c);if(actor instanceof Response)return actor;
 return c.json(await uploadResourceObject({workspace:c.req.param('workspaceId'),app:c.req.param('appNpub'),actor},c.req.param('table'),decodeURIComponent(c.req.param('key')),c.req.param('objectId'),new Uint8Array(await c.req.arrayBuffer())));
});
appResourceStorageRouter.get(base+'/:objectId',async c=>{
 const actor=await requireNip98Auth(c);if(actor instanceof Response)return actor;
 const content=await readResourceObject({workspace:c.req.param('workspaceId'),app:c.req.param('appNpub'),actor},c.req.param('table'),decodeURIComponent(c.req.param('key')),c.req.param('objectId'));
 return new Response(content.bytes,{headers:{'Content-Type':content.content_type,'Content-Disposition':'attachment','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
});
