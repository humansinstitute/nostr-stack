import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireNip98Auth } from '../auth';
import { AppDbError } from '../services/app-db';
import { changeCoreAuthority, readCoreAuthority } from '../services/core-memberships';

export const coreMembershipsRouter = new Hono();
coreMembershipsRouter.use('/:workspaceId/authority-change', bodyLimit({ maxSize: 65_536, onError: c => c.json({ code: 'request_too_large' }, 413) }));
coreMembershipsRouter.onError((error, c) => {
  if (error instanceof AppDbError) return c.json({ code: error.code }, error.status as any);
  if (error instanceof SyntaxError) return c.json({ code: 'invalid_json' }, 400);
  if (['23503', '23505', '23514'].includes((error as any).code)) return c.json({ code: 'authority_constraint_conflict' }, 409);
  console.error('[core-memberships]', (error as any).code ?? error.name);
  return c.json({ code: 'authority_service_unavailable' }, 503);
});
coreMembershipsRouter.get('/:workspaceId/authority', async c => {
  const actor = await requireNip98Auth(c); if (actor instanceof Response) return actor;
  if (Object.keys(c.req.query()).length) return c.json({ code: 'invalid_query' }, 400);
  return c.json(await readCoreAuthority(c.req.param('workspaceId'), actor));
});
coreMembershipsRouter.post('/:workspaceId/authority-change', async c => {
  const actor = await requireNip98Auth(c); if (actor instanceof Response) return actor;
  return c.json(await changeCoreAuthority(c.req.param('workspaceId'), actor, await c.req.json()));
});
