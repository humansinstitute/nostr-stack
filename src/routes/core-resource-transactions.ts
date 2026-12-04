import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireNip98Auth } from '../auth';
import { AppDbError } from '../services/app-db';
import { previewCoreResourceMove,readCoreResourceGraph,transactCoreResources } from '../app-data/core-resource-transactions';
const base='/:workspaceId/apps/:appNpub/resources';
export const coreResourceTransactionsRouter=new Hono();
coreResourceTransactionsRouter.use(base+'/transaction',bodyLimit({maxSize:1_000_000,onError:c=>c.json({code:'request_too_large'},413)}));
coreResourceTransactionsRouter.use(base+'/:resourceId/move-preview',bodyLimit({maxSize:16_384,onError:c=>c.json({code:'request_too_large'},413)}));
coreResourceTransactionsRouter.onError((error,c)=>{
  if(error instanceof AppDbError)return c.json({code:error.code},error.status as any);
  if(error instanceof SyntaxError)return c.json({code:'invalid_json'},400);
  if(['23503','23505','23514','55P03','40P01','40001'].includes((error as any).code))return c.json({code:'resource_transaction_conflict'},409);
  console.error('[core-resource-transactions]',(error as any).code??error.name);
  return c.json({code:'resource_transaction_unavailable'},503);
});
async function context(c:any){
  const actor=await requireNip98Auth(c);if(actor instanceof Response)return actor;
  const requested=c.req.header('x-nstack-app-data-manifest-version');
  if(requested!==undefined&&!/^[1-9][0-9]{0,8}$/.test(requested))return c.json({code:'unsupported_read_profile'},400);
  return {workspace:c.req.param('workspaceId'),app:c.req.param('appNpub'),actor,readVersion:requested===undefined?0:Number(requested)};
}
coreResourceTransactionsRouter.get(base+'/graph',async c=>{
  const ctx=await context(c);if(ctx instanceof Response)return ctx;
  if(Object.keys(c.req.query()).length)return c.json({code:'invalid_query'},400);
  return c.json(await readCoreResourceGraph(ctx));
});
coreResourceTransactionsRouter.post(base+'/:resourceId/move-preview',async c=>{
  const ctx=await context(c);if(ctx instanceof Response)return ctx;
  return c.json(await previewCoreResourceMove(ctx,c.req.param('resourceId'),await c.req.json()));
});
coreResourceTransactionsRouter.post(base+'/transaction',async c=>{
  const ctx=await context(c);if(ctx instanceof Response)return ctx;
  return c.json(await transactCoreResources(ctx,await c.req.json()));
});
