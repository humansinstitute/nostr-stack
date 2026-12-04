import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireNip98Auth } from '../auth';
import { config } from '../config';
import { installedAdmin } from '../installation/state';
import { CoreWorkspaceError, createCoreWorkspace, listCoreWorkspaces, readCoreWorkspace } from '../services/core-workspaces';
import { listInstallations } from '../app-data/service';
import { AppDbError } from '../services/app-db';
import { coreCapabilities } from '../services/core-capabilities';

export const coreWorkspacesRouter = new Hono();
coreWorkspacesRouter.use('/', bodyLimit({ maxSize: 16_384, onError: c => c.json({ code: 'request_too_large' }, 413) }));
coreWorkspacesRouter.onError((error, c) => {
  if (error instanceof AppDbError) return c.json({ code: error.code }, error.status as any);
  if (error instanceof CoreWorkspaceError) return c.json({ code: error.code }, error.status);
  if (error instanceof SyntaxError) return c.json({ code: 'invalid_json' }, 400);
  console.error('[core-workspaces]', (error as { code?: string }).code ?? 'unavailable');
  return c.json({ code: 'workspace_service_unavailable' }, 503);
});
coreWorkspacesRouter.get('/:workspaceId/installations', async c => {
  const signer = await requireNip98Auth(c); if (signer instanceof Response) return signer;
  return c.json(await listInstallations(c.req.param('workspaceId'),signer));
});
coreWorkspacesRouter.get('/:workspaceId/capabilities', async c => {
  const signer = await requireNip98Auth(c); if (signer instanceof Response) return signer;
  return c.json(await coreCapabilities(c.req.param('workspaceId'),signer));
});
coreWorkspacesRouter.post('/', async c => {
  const signer = await requireNip98Auth(c); if (signer instanceof Response) return signer;
  const admin = installedAdmin() || config.adminNpub;
  if (process.env.NSTACK_SETUP_DIRECTORY && !admin) return c.json({ code: 'installation_unclaimed' }, 409);
  if (admin && signer !== admin) return c.json({ code: 'platform_admin_required' }, 403);
  const result = await createCoreWorkspace(signer, config.service.npub, await c.req.json());
  return c.json(result, result.replayed ? 200 : 201);
});
coreWorkspacesRouter.get('/', async c => {
  const signer = await requireNip98Auth(c); if (signer instanceof Response) return signer;
  if (Object.keys(c.req.query()).some(key => !['limit', 'after'].includes(key))) return c.json({ code: 'invalid_query' }, 400);
  return c.json(await listCoreWorkspaces(signer, { limit: c.req.query('limit'), after: c.req.query('after') }));
});
coreWorkspacesRouter.get('/:workspaceId', async c => {
  const signer = await requireNip98Auth(c); if (signer instanceof Response) return signer;
  return c.json(await readCoreWorkspace(signer, c.req.param('workspaceId')));
});
