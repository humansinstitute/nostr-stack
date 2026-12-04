import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireNip98Auth } from '../auth';
import { AppDbError } from '../services/app-db';
import { createCoreResource, readCoreResource, readCoreResourceGrants, replaceCoreResourceGrants } from '../app-data/core-authority';

export const appResourcesRouter = new Hono();
appResourcesRouter.use('/:workspaceId/apps/:appNpub/resources/*', bodyLimit({ maxSize: 65_536, onError: c => c.json({ code: 'request_too_large' }, 413) }));
appResourcesRouter.onError((error, c) => {
  if (error instanceof AppDbError) return c.json({ code: error.code }, error.status as any);
  if (error instanceof SyntaxError) return c.json({ code: 'invalid_json' }, 400);
  console.error('[app-resources]', (error as any).code ?? error.name);
  return c.json({ code: 'resource_service_unavailable' }, 503);
});
appResourcesRouter.put('/:workspaceId/apps/:appNpub/resources/:resourceId', async c => {
  const actor = await requireNip98Auth(c); if (actor instanceof Response) return actor;
  const ctx = { workspace: c.req.param('workspaceId'), app: c.req.param('appNpub'), actor };
  return c.json(await createCoreResource(ctx, c.req.param('resourceId'), await c.req.json()));
});
appResourcesRouter.get('/:workspaceId/apps/:appNpub/resources/:resourceId', async c => {
  const actor = await requireNip98Auth(c); if (actor instanceof Response) return actor;
  const ctx = { workspace: c.req.param('workspaceId'), app: c.req.param('appNpub'), actor };
  return c.json(await readCoreResource(ctx, c.req.param('resourceId')));
});
appResourcesRouter.post('/:workspaceId/apps/:appNpub/resources/:resourceId/grants', async c => {
  const actor = await requireNip98Auth(c); if (actor instanceof Response) return actor;
  const ctx = { workspace: c.req.param('workspaceId'), app: c.req.param('appNpub'), actor };
  return c.json(await replaceCoreResourceGrants(ctx, c.req.param('resourceId'), await c.req.json()));
});

appResourcesRouter.get('/:workspaceId/apps/:appNpub/resources/:resourceId/grants', async c => {
  const actor = await requireNip98Auth(c); if (actor instanceof Response) return actor;
  const ctx = { workspace: c.req.param('workspaceId'), app: c.req.param('appNpub'), actor };
  return c.json(await readCoreResourceGrants(ctx, c.req.param('resourceId')));
});
