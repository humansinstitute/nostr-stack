import { Hono } from 'hono';
import { requireNip98AuthResolved } from '../auth';
import { AppDbError } from '../services/app-db';
import { appRowsV1 } from '../services/app-rows-v1';
export const appRowsV1Router = new Hono();
appRowsV1Router.post(
  '/workspaces/:workspaceId/apps/:appNpub/rows-v1/:collection/:action',
  async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const auth = await requireNip98AuthResolved(c);
    if (auth instanceof Response) return auth;
    const raw = await c.req.text();
    if (Buffer.byteLength(raw) > 1_000_000)
      return c.json({ code: 'body_too_large', error: 'body_too_large' }, 413);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ code: 'bad_json', error: 'JSON body required' }, 400);
    }
    try {
      return c.json(
        await appRowsV1(
          {
            workspace: c.req.param('workspaceId'),
            app: c.req.param('appNpub'),
            collection: c.req.param('collection'),
            actor: auth.signerNpub,
            routingApp: c.req.header('x-flightdeck-pg-app-npub'),
          },
          c.req.param('action'),
          body,
        ),
      );
    } catch (e) {
      if (e instanceof AppDbError)
        return c.json({ code: e.code, error: e.message }, e.status as any);
      throw e;
    }
  },
);
