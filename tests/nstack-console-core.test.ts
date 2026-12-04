import { test, expect } from 'bun:test';
import postgres from 'postgres';
import { createHash, randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { Hono } from 'hono';
import { generateSecretKey, getPublicKey, finalizeEvent, nip19 } from 'nostr-tools';
import { buildNstackConsoleHtml, consoleAsset } from '../src/nstack-console';
import { appDataRouter } from '../src/routes/app-data';
import { closeAppData } from '../src/app-data/connections';
import { digest } from '../src/app-data/manifest';
import { ensureCoreSchema } from '../src/schema/core-schema';
import { coreWorkspacesRouter } from '../src/routes/core-workspaces';
import { createCoreWorkspace } from '../src/services/core-workspaces';
import { config } from '../src/config';
import { setDb } from '../src/db';

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
if (fixture && (!['127.0.0.1', 'localhost'].includes(new URL(fixture).hostname) || !new URL(fixture).pathname.startsWith('/core_fixture'))) throw Error('Explicit task-owned localhost core_fixture PostgreSQL required');

test.skipIf(!fixture)('fresh core console creates, cancels, retries and lists real signed workspaces without app bootstrap', async () => {
  const admin = postgres(fixture!, { max: 1, onnotice: () => {} });
  const database = 'core_fixture_console_' + randomUUID().replaceAll('-', '');
  const target = new URL(fixture!); target.pathname = '/' + database;
  const sql = postgres(target.toString(), { max: 3, onnotice: () => {} });
  const secret = generateSecretKey(), pubkey = getPublicKey(secret), npub = nip19.npubEncode(pubkey);
  const serviceNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));
  const previousAdmin = config.adminNpub, previousService = config.service.npub;
  const oldProvisioner = process.env.NSTACK_APP_DATA_PROVISIONER_URL, oldRuntime = process.env.NSTACK_APP_DATA_RUNTIME_URL;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    await admin.unsafe(`CREATE DATABASE "${database}"`);
    await ensureCoreSchema(sql);
    setDb(sql); config.adminNpub = npub; config.service.npub = serviceNpub;
    const installer = Bun.spawn(['bun', 'scripts/app-data-install.ts'], { env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: target.toString() }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, status] = await Promise.all([new Response(installer.stdout).text(), new Response(installer.stderr).text(), installer.exited]); expect(status, out + err).toBe(0);
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD 'app_data_fixture_owner'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD 'app_data_fixture_runtime'`);
    const provisioner = new URL(target); provisioner.username = 'nstack_app_owner'; provisioner.password = 'app_data_fixture_owner';
    const runtime = new URL(target); runtime.username = 'nstack_app_runtime'; runtime.password = 'app_data_fixture_runtime';
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = provisioner.toString(); process.env.NSTACK_APP_DATA_RUNTIME_URL = runtime.toString();
    const requests: string[] = [], errors: string[] = [];
    let createCalls = 0, dropCreateReply = true, dropInstallReply = true;
    const installBodies: string[] = [];
    const api = new Hono().route('/api/v5/workspaces', coreWorkspacesRouter).route('/api/v5/workspaces', appDataRouter);
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
      const url = new URL(req.url), path = url.pathname;
      if (path === '/favicon.ico') return new Response(null, { status: 204 });
      if (path === '/ui') return new Response(buildNstackConsoleHtml(url.origin), { headers: { 'content-type': 'text/html' } });
      if (path.startsWith('/ui/assets/')) { const asset = consoleAsset(path.split('/').pop()!); return asset ? new Response(asset) : new Response(null, { status: 404 }); }
      if (path === '/health') return Response.json({ status: 'ok', installation: { mode: 'core' } });
      requests.push(path);
      if (path === '/api/v5/workspaces' && req.method === 'POST') {
        createCalls++;
        const result = await api.fetch(req);
        if (result.ok && dropCreateReply) { dropCreateReply = false; return Response.json({ error: 'Lost fixture reply after commit' }, { status: 503 }); }
        return result;
      }
      if (path.endsWith('/installation') && req.method === 'POST') {
        installBodies.push(await req.clone().text());
        const result = await api.fetch(req);
        if (result.ok && dropInstallReply) { dropInstallReply = false; return Response.json({ error: 'Lost fixture installation reply' }, { status: 503 }); }
        return result;
      }
      return api.fetch(req);
    } });
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10_000); page.on('pageerror', error => errors.push(error.message));
    await page.exposeFunction('fixtureSign', (event: any) => finalizeEvent(event, secret));
    await page.addInitScript(({ pubkey }) => { (window as any).nostr = { getPublicKey: async () => pubkey, signEvent: (event: any) => (window as any).fixtureSign(event) }; }, { pubkey });
    await page.goto(server.url + 'ui');
    await page.locator('#connect').click();
    await page.locator('#status').filter({ hasText: 'No accessible workspaces yet' }).waitFor();
    await page.locator('#newWorkspace').click();
    await page.locator('#newName').fill('Independent studio');
    await page.locator('#newDescription').fill('Created on a core-only backend');
    await page.locator('#setupForm').getByRole('button', { name: 'Review workspace' }).click();
    await page.locator('#cancelReview').click();
    expect(createCalls).toBe(0);
    expect(await sql`SELECT * FROM flightdeck_pg_workspaces`).toHaveLength(0);
    await page.locator('#newWorkspace').click();
    await page.locator('#setupForm').getByRole('button', { name: 'Review workspace' }).click();
    await page.locator('#approveReview').click();
    await page.locator('#reviewError').filter({ hasText: 'Lost fixture reply after commit' }).waitFor();
    expect(await sql`SELECT * FROM flightdeck_pg_workspaces`).toHaveLength(1);
    await page.locator('#approveReview').click();
    await page.locator('#workspaceName').filter({ hasText: 'Independent studio' }).waitFor();
    expect(createCalls).toBe(2);
    const [workspace] = await sql`SELECT * FROM flightdeck_pg_workspaces`;
    expect(workspace.workspace_owner_npub).toBe(npub); expect(workspace.app_npub).toBeNull();
    expect(await sql`SELECT * FROM workspace_apps`).toHaveLength(0);
    for (const domain of ['flightdeck_pg_messages', 'flightdeck_pg_docs', 'flightdeck_pg_tasks', 'flightdeck_pg_channels', 'flightdeck_pg_scopes']) {
      const [row] = await sql`SELECT to_regclass(${domain})::text AS present`; expect(row.present).toBeNull();
    }
    for (const view of ['apps', 'storage', 'permissions', 'allApps']) await page.locator('[data-view="' + view + '"]').click();
    await page.locator('#refresh').click();
    await page.locator('#workspace').selectOption('core:' + workspace.id);
    expect(requests.every(path => path.startsWith('/api/v5/workspaces'))).toBe(true);
    expect(requests.some(path => path === '/api/v5/workspaces/' + workspace.id)).toBe(true);
    expect(await page.locator('#apps').textContent()).not.toContain('Ambulando');
    const appNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));
    const manifest = (version: number, addition = 'extra') => ({ version, app_slug: 'inventory', verbs: {}, tables: {
      records: { profile: 'MR', columns: { id: { type: 'text', max_len: 128 }, title: { type: 'text', max_len: 128 }, ...(version > 1 ? { extra: { type: 'text', max_len: 128, nullable: true } } : {}), ...(version > 2 ? { [addition]: { type: 'text', max_len: 128, nullable: true } } : {}) }, indexes: [['title']], policy: { mode: 'owner_only' } },
    } });
    const fillAppReview = async (m: unknown) => {
      await page.locator('[data-view="apps"]').click(); await page.locator('#addApp').click();
      await page.locator('#coreAppIdentity').fill(appNpub); await page.locator('#coreAppManifest').fill(JSON.stringify(m));
      await page.locator('#coreInstallationForm').getByRole('button', { name: 'Review app installation' }).click();
      await page.locator('#reviewBody').filter({ hasText: digest(m) }).waitFor();
    };
    await fillAppReview(manifest(1));
    expect(await page.locator('#reviewBody').textContent()).toContain(workspace.id);
    expect(await page.locator('#reviewBody').textContent()).toContain(appNpub);
    await page.locator('#cancelReview').click();
    expect(installBodies).toHaveLength(0); expect(await sql`SELECT * FROM nstack_app.registrations`).toHaveLength(0);
    await fillAppReview(manifest(1)); await page.locator('#approveReview').click();
    await page.locator('#reviewError').filter({ hasText: 'Lost fixture installation reply' }).waitFor();
    expect(await sql`SELECT * FROM nstack_app.installation_approvals`).toHaveLength(1);
    await page.locator('#approveReview').click();
    await page.locator('#apps').getByRole('heading', { name: 'inventory', exact: true }).waitFor();
    expect(installBodies).toHaveLength(2); expect(installBodies[0]).toBe(installBodies[1]);
    const signedRequest = async (suffix: string, body: unknown) => {
      const url = server!.url + 'api/v5/workspaces/' + workspace.id + '/apps/' + appNpub + '/' + suffix;
      const raw = JSON.stringify(body), event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', 'POST'], ['payload', createHash('sha256').update(raw).digest('hex')]] }, secret);
      return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64') }, body: raw });
    };
    expect((await signedRequest('tables/records/rows/item', { client_mutation_id: randomUUID(), expected_row_version: '0', data: { title: 'Retained item' } })).status).toBe(200);
    await fillAppReview(manifest(2)); await page.locator('#approveReview').click();
    await page.locator('#apps').filter({ hasText: 'Installed version2' }).waitFor();
    const [binding] = await sql`SELECT schema_name,physical_table FROM nstack_app.bindings WHERE workspace_id=${workspace.id} AND app_npub=${appNpub} AND logical_table='records'`;
    const [retained] = await sql.unsafe(`SELECT * FROM "${binding.schema_name}"."${binding.physical_table}" WHERE id='item'`);
    expect(retained.title).toBe('Retained item'); expect(retained.extra).toBeNull(); expect(String(retained.row_version)).toBe('1');
    await fillAppReview(manifest(3, 'reviewed'));
    const competing = manifest(3, 'competing');
    expect((await signedRequest('installation', { manifest: competing, manifest_sha256: digest(competing), expected_version: 2, expected_sha256: digest(manifest(2)) })).status).toBe(200);
    await page.locator('#approveReview').click();
    await page.locator('#reviewError').filter({ hasText: 'installed app version changed' }).waitFor();
    expect(await page.locator('#reviewDialog').isVisible()).toBe(true);
    expect((await sql`SELECT * FROM nstack_app.installation_approvals`)).toHaveLength(3);
    await page.locator('#cancelReview').click();
    await closeAppData(); delete process.env.NSTACK_APP_DATA_PROVISIONER_URL; delete process.env.NSTACK_APP_DATA_RUNTIME_URL;
    await page.locator('#refresh').click();
    await page.locator('#apps').filter({ hasText: 'This backend is not ready to install apps' }).waitFor();
    expect(await page.locator('#apps').textContent()).toContain('This is not an empty list');
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = provisioner.toString(); process.env.NSTACK_APP_DATA_RUNTIME_URL = runtime.toString();

    await page.setViewportSize({ width: 390, height: 844 });
    const nextManifest = structuredClone({ ...competing, version: 4 });
    nextManifest.tables.records.columns.title.max_len = 256; nextManifest.tables.records.indexes.push(['extra']);
    (nextManifest.tables.records as any).revision_history = true;
    (nextManifest.verbs as Record<string, string>)['inventory.inspect'] = 'resource.read';
    await fillAppReview(nextManifest);
    expect(await page.locator('#reviewBody').textContent()).toContain('Changed field: title');
    expect(await page.locator('#reviewBody').textContent()).toContain('256');
    expect(await page.locator('#reviewBody').textContent()).toContain('Added index: extra');
    expect(await page.locator('#reviewBody').textContent()).toContain('Revision history: not required → required');
    expect(await page.locator('#reviewBody').textContent()).toContain('inventory.inspect → resource.read');
    await page.getByText('Complete app schema', { exact: true }).click();
    expect(await page.locator('#reviewDialog').evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
    const approvedBeforeSwap = installBodies.length;
    const strangerPubkey = getPublicKey(generateSecretKey());
    await page.evaluate(pubkey => { (window as any).nostr.getPublicKey = async () => pubkey; }, strangerPubkey);
    await page.locator('#approveReview').click();
    await page.locator('#reviewError').filter({ hasText: 'signer identity changed' }).waitFor();
    expect(installBodies).toHaveLength(approvedBeforeSwap);
    await page.evaluate(pubkey => { (window as any).nostr.getPublicKey = async () => pubkey; }, pubkey);
    // Editing the now-hidden source form cannot alter the frozen reviewed approval.
    await page.evaluate(() => { (document.getElementById('coreAppManifest') as HTMLTextAreaElement).value = '{"version":999,"sql":"DROP TABLE anything"}'; });
    await page.locator('#approveReview').click();
    await page.locator('#apps').filter({ hasText: 'Installed version4' }).waitFor();
    expect(JSON.parse(installBodies.at(-1)!).manifest).toEqual(nextManifest);
    expect(JSON.parse(installBodies.at(-1)!).manifest_sha256).toBe(digest(nextManifest));
    const otherId = randomUUID();
    await createCoreWorkspace(npub, serviceNpub, { workspace_id: otherId, name: 'Other core workspace' }, sql);
    await page.locator('#refresh').click(); await page.locator('#workspace').selectOption('core:' + workspace.id);
    const fifth = { ...nextManifest, version: 5 };
    await fillAppReview(fifth);
    const beforeEscape = installBodies.length; await page.keyboard.press('Escape');
    expect(await page.locator('#reviewDialog').isVisible()).toBe(false); expect(installBodies).toHaveLength(beforeEscape);
    await fillAppReview(fifth);
    const beforeWorkspaceSwap = installBodies.length;
    await page.evaluate(id => { const select = document.getElementById('workspace') as HTMLSelectElement; select.value = 'core:' + id; select.dispatchEvent(new Event('change', { bubbles: true })); }, otherId);
    await page.locator('#workspaceName').filter({ hasText: 'Other core workspace' }).waitFor({ state: 'attached' });
    expect(await page.locator('#reviewDialog').isVisible()).toBe(false);
    expect(installBodies).toHaveLength(beforeWorkspaceSwap);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await browser?.close(); server?.stop(true); secret.fill(0);
    config.adminNpub = previousAdmin; config.service.npub = previousService;
    await closeAppData();
    if (oldProvisioner === undefined) delete process.env.NSTACK_APP_DATA_PROVISIONER_URL; else process.env.NSTACK_APP_DATA_PROVISIONER_URL = oldProvisioner;
    if (oldRuntime === undefined) delete process.env.NSTACK_APP_DATA_RUNTIME_URL; else process.env.NSTACK_APP_DATA_RUNTIME_URL = oldRuntime;
    await sql.end(); await admin.unsafe(`DROP DATABASE IF EXISTS "${database}"`); await admin.end();
  }
}, 60_000);
