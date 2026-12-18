import { appDataRouter } from './routes/app-data';
import { registerGenericViewStateEvents } from './services/generic-view-state-events';
import { coreWorkspacesRouter } from './routes/core-workspaces';
import { appResourcesRouter } from './routes/app-resources';
import { appResourceStorageRouter } from './routes/app-resource-storage';
import { coreMembershipsRouter } from './routes/core-memberships';
import { coreResourceTransactionsRouter } from './routes/core-resource-transactions';
import { appRowsV1Router } from './routes/app-rows-v1';
import { nappletRouter } from './routes/napplets';
import { registeredAppStorageRouter } from './routes/registered-app-storage';
import { installedAdmin } from './installation/state';
import { installationRouter, installationHtml } from './routes/installation';
import { managedStorageRouter } from './managed-storage/routes';
import { consoleAsset } from './nstack-console';
import { buildAdvancedDashboardHtml } from './openapi';
import { requireNip98AuthResolved } from './auth';
import { hostingBillingRouter } from './routes/hosting-billing';
import { onboardingRouter } from './routes/onboarding';
import { agentHoldsRouter } from './routes/agent-holds';
import { identityBackupRouter } from './routes/identity-backup';
import { hostingWriteBlock, stripeAvailability } from './services/hosting-billing';
import { blossomRouter } from './routes/blossom';
import { driveRouter } from './routes/drive';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { getTowerBuildInfo } from './build-info';
import { config } from './config';
import { buildAdminInterfaceHtml, buildDocsHtml, buildOpenApiDocument, buildSuperbasedDashboardHtml, buildTableViewerHtml } from './openapi';
import { sseHub } from './sse-hub';
import { encryptedWorkspaceRouteGuard } from './routes/workspace-e1-guard';
import { adminRouter } from './routes/admin';
import { appDbRouter } from './routes/app-db';
import { billingRouter, workspaceBillingRouter } from './routes/billing';
import { flightDeckPgRouter } from './routes/flightdeck-pg';
import { flightDeckPgE1Router } from './routes/flightdeck-pg-e1';
import { syncEncryptionRouteGuard, workspaceSyncEncryptionRouter } from './routes/workspace-sync-encryption';
import { groupsRouter } from './routes/groups';
import { graphRouter } from './routes/graph';
import { learningRouter } from './routes/learning';
import { recordsRouter } from './routes/records';
import { storageRouter } from './routes/storage';
import { streamRouter } from './routes/stream';
import { userRouter } from './routes/user';
import { workspacesRouter } from './routes/workspaces';
import { wappActivityFlightDeckRouter, wappActivityPublisherRouter } from './routes/wapp-activity';
import { wappManagementRouter } from './routes/wapp-management';
import { buildNstackServiceDiscovery } from './services/nstack-discovery';
import { agentNotificationsRouter } from './routes/agent-notifications';
import { agentDevicesRouter } from './routes/agent-devices';
import { databaseCeilingProvider, rememberCeilingAdmission, type AgentCeilingProvider } from './services/agent-notifications';

export type CreateAppOptions = {
  /** Resolved from the persisted schema at startup, never a client or environment toggle. */
  legacyDomainInstalled?: boolean;
  /** Classification source for delivery audiences (fail closed). Defaults to the database provider. */
  agentCeiling?: AgentCeilingProvider;
};

export function createApp(options: CreateAppOptions = {}) {
  const app = new Hono();
  // Native App Data read-state writes notify the viewer's other devices with the typed view-state event.
  registerGenericViewStateEvents();
  const legacyDomainInstalled = options.legacyDomainInstalled ?? true;
  app.onError((error, c) => {
    if (String(error.message).includes('managed_content_fenced')) return c.json({error:'This content is managed by a registered application',code:'managed_content_fenced'},409);
    if ('getResponse' in error && typeof error.getResponse === 'function') return error.getResponse();
    console.error(error);
    return c.json({error:'Internal Server Error'},500);
  });
  const agentCeiling = options.agentCeiling ?? databaseCeilingProvider();

  app.use('*', cors({
    origin: '*',
    allowHeaders: ['Content-Type', 'Authorization', 'x-wingman-workspace-owner', 'x-flightdeck-pg-app-npub', 'x-wingman-git-service-token', 'x-learning-grant-id', 'Range', 'If-Range', '*'],
    exposeHeaders: ['x-wingman-stale-version', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag'],
    allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  }));

  // Notification-only classification is a delivery profile (addressed-only inbox, no visibility audiences). It never
  // refuses a request: every route authorizes the verified signer by its own ACL. The injected provider only answers
  // audience checks.
  app.use('*', async (c, next) => {
    rememberCeilingAdmission(c.req.raw, agentCeiling);
    await next();
  });

  // Compatibility services require their existing application schema. A fresh core
  // must neither create it on first request nor enter handlers that assume it exists.
  app.use('/api/*', async (c, next) => {
    if (!legacyDomainInstalled && (
      /^\/api\/v4\/(flightdeck-pg|wapp-activity|onboarding|hosting-billing|agent-holds|identity-backup|learning)(\/|$)/.test(c.req.path)
      || /^\/api\/v4\/admin\/flightdeck-pg(\/|$)/.test(c.req.path)
    )) return c.json({ code: 'app_not_installed', error: 'This application is not installed on this NStack.' }, 409);
    if (!legacyDomainInstalled && /^\/api\/v4\/workspaces\/[^/]+\/apps\/[^/]+\/db(\/|$)/.test(c.req.path)) {
      return c.json({code:'declarative_installation_required',error:'Use exact signed declarative app installation on this NStack.'},409);
    }
    await next();
  });

  app.route('/api/v4/installation', installationRouter);
  app.get('/setup', (c) => { c.header('Cache-Control', 'no-store'); if (installedAdmin() || config.adminNpub) return c.redirect('/ui'); return c.html(installationHtml()); });

  app.get('/health', (c) => {
    return c.json({
      status: 'ok',
      installation: { mode: legacyDomainInstalled ? 'existing_apps' : 'core', legacy_domain_installed: legacyDomainInstalled },
      service_npub: config.service.npub || null,
      build: getTowerBuildInfo(),
      sse_connections: sseHub.getClientCount(),
      hosting_billing: { version: 1, runner: legacyDomainInstalled ? 'embedded_db_locked' : 'unavailable', stripe: stripeAvailability() },
      graph: {
        enabled: Boolean(config.graph?.enabled),
        allowed_npubs_configured: (config.graph?.allowedNpubs?.length || 0) > 0,
      },
      git: { provider: 'grasp', authentication: ['nip-42', 'nip-98'] },
    });
  });
  app.get('/version', (c) => c.json(getTowerBuildInfo()));
  app.get('/.well-known/nstack.json', async (c) => {
    const descriptor = await buildNstackServiceDiscovery({ legacyDomainInstalled });
    c.header('Cache-Control', `public, max-age=${descriptor.cache_ttl_seconds}, stale-if-error=${descriptor.cache_ttl_seconds * 2}`);
    c.header('X-Content-Type-Options', 'nosniff');
    return c.json(descriptor);
  });
  app.get('/openapi.json', (c) => {
    const origin = new URL(c.req.url).origin;
    return c.json(buildOpenApiDocument(origin));
  });
  app.get('/docs', (c) => {
    const origin = new URL(c.req.url).origin;
    return c.html(buildDocsHtml(origin));
  });
  app.get('/admin', (c) => {
    const origin = new URL(c.req.url).origin;
    return c.html(buildAdminInterfaceHtml(origin));
  });
  app.get('/table-viewer', (c) => {
    const origin = new URL(c.req.url).origin;
    return c.html(buildTableViewerHtml(origin));
  });
  app.get('/ui/assets/:name', (c) => {
    const file = consoleAsset(c.req.param('name'));
    if (!file) return c.notFound();
    return new Response(file, { headers: { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': c.req.param('name').endsWith('.js') ? 'no-store' : 'public, max-age=3600' } });
  });
  app.get('/ui/advanced', (c) => c.html(buildAdvancedDashboardHtml(new URL(c.req.url).origin)));
  app.get('/ui', (c) => {
    if (process.env.NSTACK_SETUP_DIRECTORY && !installedAdmin() && !config.adminNpub) return c.redirect('/setup');
    c.header('Cache-Control', 'no-store');
    const origin = new URL(c.req.url).origin;
    return c.html(buildSuperbasedDashboardHtml(origin));
  });

  // Shared exhaustion boundary applies to all UUID PG/Drive/WApp mutations. Reads, export and payments remain accessible.
  const hostedWriteBoundary: import('hono').MiddlewareHandler = async (c, next) => {
    const appDataRead = c.req.method === 'POST' && /^\/api\/v5\/workspaces\/[^/]+\/apps\/[^/]+\/(sync|tables\/[^/]+\/query)$/.test(c.req.path);
    const appRowsRead = c.req.method === 'POST'
      && /^\/api\/v4\/flightdeck-pg\/workspaces\/[^/]+\/apps\/[^/]+\/rows-v1\/[^/]+\/(status|read|query|grants)$/.test(c.req.path);
    const encryptedWorkspaceCreate = c.req.method === 'POST' && (c.req.path === '/api/v4/flightdeck-pg/workspaces/encrypted' || c.req.path === '/api/v4/flightdeck-pg/workspaces/sync-encrypted');
    if (!['GET','HEAD','OPTIONS'].includes(c.req.method) && !appRowsRead && !appDataRead && !encryptedWorkspaceCreate) {
      if (!/^[0-9a-f-]{36}$/i.test(c.req.param('workspaceId')!)) return c.json({error:'Invalid workspace UUID'},400);
      // The device router applies this same billing check after authenticating
      // its signed envelope, so strangers cannot probe workspace balances.
      if (c.req.method === 'POST' && /^\/api\/v5\/workspaces\/[^/]+\/apps\/[^/]+\/execution\/device$/.test(c.req.path)) return next();
      const auth = await requireNip98AuthResolved(c);
      if (auth instanceof Response) return auth;
      const block = await hostingWriteBlock(c.req.param('workspaceId')!);
      if (block) return c.json(block, 402);
    }
    await next();
  };
  // E1 encrypted workspaces: fail-closed route allowlist ahead of every workspace router.
  const e1FlightDeckGuard = encryptedWorkspaceRouteGuard('flightdeck-pg', '/api/v4/flightdeck-pg/workspaces/');
  if (legacyDomainInstalled) {
  app.use('/api/v4/flightdeck-pg/workspaces/:workspaceId/*', e1FlightDeckGuard);
  app.use('/api/v4/flightdeck-pg/workspaces/:workspaceId', e1FlightDeckGuard);
  app.use('/api/v4/wapp-activity/workspaces/:workspaceId/*', encryptedWorkspaceRouteGuard('other', '/api/v4/wapp-activity/workspaces/'));
  app.use('/api/v5/workspaces/:workspaceId/*', encryptedWorkspaceRouteGuard('other', '/api/v5/workspaces/'));
  // Sync-encrypted workspaces (independent of E1): same fail-closed shape with its own allowlist.
  const syncFlightDeckGuard = syncEncryptionRouteGuard('flightdeck-pg', '/api/v4/flightdeck-pg/workspaces/');
  app.use('/api/v4/flightdeck-pg/workspaces/:workspaceId/*', syncFlightDeckGuard);
  app.use('/api/v4/flightdeck-pg/workspaces/:workspaceId', syncFlightDeckGuard);
  app.use('/api/v4/wapp-activity/workspaces/:workspaceId/*', syncEncryptionRouteGuard('other', '/api/v4/wapp-activity/workspaces/'));
  app.use('/api/v5/workspaces/:workspaceId/*', syncEncryptionRouteGuard('other', '/api/v5/workspaces/'));
  app.use('/api/v4/flightdeck-pg/workspaces/:workspaceId/*', hostedWriteBoundary);
  app.use('/api/v4/flightdeck-pg/workspaces/:workspaceId', hostedWriteBoundary);
  app.use('/api/v4/wapp-activity/workspaces/:workspaceId/*', hostedWriteBoundary);
  app.use('/api/v5/workspaces/:workspaceId/*', hostedWriteBoundary);
  }
  app.route('/api/v5/workspaces', coreWorkspacesRouter);
  app.route('/api/v5/workspaces', coreMembershipsRouter);
  app.route('/api/v5/workspaces', coreResourceTransactionsRouter);
  app.route('/api/v5/workspaces', appResourcesRouter);
  app.route('/api/v5/workspaces', appResourceStorageRouter);
  app.route('/api/v5/workspaces', appDataRouter);
  app.route('/api/v4/hosting-billing', hostingBillingRouter);
  app.route('/api/v4/onboarding', onboardingRouter);
  app.route('/api/v4/agent-holds', agentHoldsRouter);
  app.route('/api/v4/identity-backup', identityBackupRouter);
  app.route('/api/v4/groups', groupsRouter);
  // Legacy Git authority and OIDC endpoints are retired. GRasp owns Git access.
  app.all('/api/v4/git/*', (c) => c.json({ error: 'retired', message: 'Use the configured GRasp Git and Nostr endpoints' }, 410));
  app.route('/api/v4/graph', graphRouter);
  app.route('/api/v4/learning', learningRouter);
  app.route('/api/v4/billing', billingRouter);
  app.route('/api/v4/flightdeck-pg', driveRouter);
  app.route('/api/v4/flightdeck-pg', agentNotificationsRouter);
  app.route('/api/v4/flightdeck-pg', agentDevicesRouter);
  app.route('/api/v4/flightdeck-pg', nappletRouter);
  app.route('/api/v4/flightdeck-pg', appRowsV1Router);
  app.route('/api/v4/flightdeck-pg', flightDeckPgE1Router);
  app.route('/api/v4/flightdeck-pg', workspaceSyncEncryptionRouter);
  app.route('/api/v4/flightdeck-pg', flightDeckPgRouter);
  app.route('/api/v4/flightdeck-pg', wappActivityFlightDeckRouter);
  app.route('/api/v4/flightdeck-pg', wappManagementRouter);
  app.route('/api/v4/wapp-activity', wappActivityPublisherRouter);
  app.route('/api/v4/workspaces', workspacesRouter);
  app.route('/api/v4/workspaces', workspaceBillingRouter);
  app.route('/api/v4/workspaces', appDbRouter);
  app.route('/api/v4/workspaces', registeredAppStorageRouter);
  app.route('/api/v4/records', recordsRouter);
  app.route('/api/v4/storage', storageRouter);
  app.route('/api/v4/managed-app-storage', managedStorageRouter);
  app.route('/api/v4/workspaces', streamRouter);
  app.route('/api/v4/user', userRouter);
  app.route('/api/v4/admin', adminRouter);

  app.route('/', blossomRouter);

  return app;
}
