import { test, expect } from 'bun:test';
import { chromium } from 'playwright';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';

// Explicit opt-in: builds/runs only disposable labelled containers and volumes.
// The S3 peer below is a synthetic readiness fixture, not provider validation.
test.skipIf(process.env.CORE_STARTUP_DOCKER !== '1')('shipped Docker entrypoint boots fresh core and generic app infrastructure', async () => {
  const run = randomUUID().slice(0, 8), prefix = 'nstack-core-startup-' + run;
  const image = 'nstack-schema-816998:test', label = 'org.nstack.schema-task=816998fb-317a-4a3c-ab6d-8aaaa5c18bfd';
  const network = prefix + '-net', database = prefix + '-db', storage = prefix + '-s3', api = prefix + '-api';
  const stateVolume = prefix + '-state', databaseVolume = prefix + '-pg';
  const ownerKey = new Uint8Array(32).fill(89), serviceKey = new Uint8Array(32).fill(90);
  const ownerPubkey = getPublicKey(ownerKey), owner = nip19.npubEncode(ownerPubkey);
  const evidence: Record<string, any> = { run, started_at: new Date().toISOString(), storage_scope: 'Synthetic SigV4-readiness fixture only; no real provider or file round-trip validation.', prior_harness_incident: 'An earlier run configured the console origin as shared localhost:3100 instead of its fixture port. The attempted workspace POST returned 403 admin npub required; no shared mutation succeeded. That evidence is retained separately. Subsequent runs pin every browser and signed request to the exact isolated origin.' };
  const output: string[] = [];
  const command = async (args: string[], allowFailure = false) => {
    const child = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (status !== 0 && !allowFailure) throw new Error(`${args.slice(0, 3).join(' ')} failed (${status}): ${stderr.slice(-6000)}${stdout.slice(-6000)}`);
    return { stdout, stderr, status };
  };
  const sql = async (query: string) => (await command(['docker', 'exec', database, 'psql', '-U', 'postgres', '-d', 'core_startup_fixture', '-Atc', query])).stdout.trim();
  const fingerprint = async () => {
    const hash = createHash('sha256');
    const files: string[] = ['Dockerfile', 'package.json', 'bun.lock'];
    for (const root of ['src', 'scripts', 'docker']) for await (const path of new Bun.Glob('**/*').scan({ cwd: root, onlyFiles: true })) files.push(root + '/' + path);
    for (const path of files.sort()) { hash.update(path + '\0'); hash.update(new Uint8Array(await Bun.file(path).arrayBuffer())); }
    return hash.digest('hex');
  };
  let origin = '', browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const signed = async (path: string, method = 'GET', body?: unknown) => {
    const url = origin + path;
    if (new URL(url).origin !== origin) throw new Error('Signed request escaped fixture origin');
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', method], ...(raw ? [['payload', createHash('sha256').update(raw).digest('hex')]] : [])] }, ownerKey);
    const response = await fetch(url, { method, redirect: 'error', body: raw, headers: { 'content-type': 'application/json', authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64') } });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    evidence.source_sha256_before_build = await fingerprint();
    const build = await command(['docker', 'build', '--label', label, '--label', 'org.nstack.startup-run=' + run, '--build-arg', 'TOWER_GIT_COMMIT=source-' + evidence.source_sha256_before_build,
      '--build-arg', 'TOWER_GIT_BRANCH=main', '--build-arg', 'TOWER_BUILD_TIME=' + evidence.started_at, '--tag', image, '.']);
    output.push(build.stdout, build.stderr);
    evidence.image_id = (await command(['docker', 'image', 'inspect', '--format', '{{.Id}}', image])).stdout.trim();
    evidence.source_sha256_after_build = await fingerprint();
    expect(evidence.source_sha256_after_build).toBe(evidence.source_sha256_before_build);
    await command(['docker', 'network', 'create', '--label', label, network]);
    await command(['docker', 'volume', 'create', '--label', label, stateVolume]);
    await command(['docker', 'volume', 'create', '--label', label, databaseVolume]);
    // Match the shipped installer's private-directory preparation, before runtime.
    await command(['docker', 'run', '--rm', '--label', label, '--volume', stateVolume + ':/run/nstack', image, 'sh', '-c', 'chmod 700 /run/nstack']);
    await command(['docker', 'run', '--detach', '--name', database, '--label', label, '--network', network, '--network-alias', 'database', '--volume', databaseVolume + ':/var/lib/postgresql/data',
      '--env', 'POSTGRES_PASSWORD=core_startup_fixture', '--env', 'POSTGRES_DB=core_startup_fixture', 'postgres:16-alpine']);
    // Test-only peer checks the SDK sent the configured credential and signed
    // headers, then supplies a fixture sentinel. This is not an S3 implementation.
    const fakeS3 = `let heads=0,gets=0;Bun.serve({port:9000,fetch(r){const u=new URL(r.url);if(u.pathname==='/fixture-status')return Response.json({heads,gets});const a=r.headers.get('authorization')||'';if(!a.startsWith('AWS4-HMAC-SHA256 Credential=fixture-access/')||!a.includes('SignedHeaders=')||!r.headers.get('x-amz-date'))return new Response(null,{status:403});if(r.method==='HEAD'&&u.pathname==='/fixture-bucket/'){heads++;return new Response(null,{status:200});}if(r.method==='GET'&&u.pathname==='/fixture-bucket/.nstack-storage-sentinel.json'){gets++;return Response.json({version:1,provider:'seaweedfs',sentinel_id:'fixture-startup-sentinel',bucket:'fixture-bucket',created_at:'2026-01-01T00:00:00.000Z'});}return new Response(null,{status:404});}});`;
    await command(['docker', 'run', '--detach', '--name', storage, '--label', label, '--network', network, '--network-alias', 'storage', image, 'bun', '-e', fakeS3]);
    for (let i = 0; i < 30; i++) {
      if ((await command(['docker', 'exec', database, 'pg_isready', '-U', 'postgres', '-d', 'core_startup_fixture'], true)).status === 0) break;
      await Bun.sleep(250);
    }
    const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 503 }) });
    const reservedPort = reservation.port; reservation.stop(true);
    origin = 'http://127.0.0.1:' + reservedPort;
    const env: Record<string, string> = { PORT: '3100', NSTACK_SETUP_DIRECTORY: '/run/nstack', ADMIN_NPUB: owner, SUPERBASED_DIRECT_HTTPS_URL: origin,
      SUPERBASED_SERVICE_NSEC: nip19.nsecEncode(serviceKey), SUPERBASED_SERVICE_NPUB: nip19.npubEncode(getPublicKey(serviceKey)), SUPERBASED_SERVICE_PUBKEY_HEX: getPublicKey(serviceKey),
      DB_HOST: 'database', DB_PORT: '5432', DB_NAME: 'core_startup_fixture', DB_USER: 'postgres', DB_PASSWORD: 'core_startup_fixture',
      STORAGE_PROVIDER: 'seaweedfs', STORAGE_S3_ENDPOINT: 'http://storage:9000', STORAGE_S3_ENDPOINT_PUBLIC: 'http://storage:9000', STORAGE_S3_REGION: 'us-east-1', STORAGE_S3_BUCKET: 'fixture-bucket', STORAGE_S3_ACCESS_KEY: 'fixture-access', STORAGE_S3_SECRET_KEY: 'fixture-secret', STORAGE_REQUIRE_SENTINEL: 'true', STORAGE_READY_MAX_ATTEMPTS: '2', STORAGE_READY_RETRY_DELAY_MS: '100', DB_WAIT_MAX_ATTEMPTS: '2', GRAPH_ENABLED: 'false', TOWER_FIPS_ENABLED: 'false' };
    await command(['docker', 'run', '--detach', '--name', api, '--label', label, '--network', network, '--publish', '127.0.0.1:' + reservedPort + ':3100', '--volume', stateVolume + ':/run/nstack', ...Object.entries(env).flatMap(([k,v]) => ['--env', k + '=' + v]), image]);
    const port = (await command(['docker', 'port', api, '3100/tcp'])).stdout.trim().split(':').at(-1);
    expect(port).toBe(String(reservedPort));
    let health: any;
    for (let i = 0; i < 120; i++) {
      try { const response = await fetch(origin + '/health'); if (response.ok) { health = await response.json(); break; } } catch {}
      const state = await command(['docker', 'inspect', '--format', '{{.State.Status}}', api]);
      if (state.stdout.trim() === 'exited') throw new Error((await command(['docker', 'logs', api])).stdout + (await command(['docker', 'logs', api])).stderr);
      await Bun.sleep(250);
    }
    expect(health).toMatchObject({ status: 'ok', installation: { mode: 'core', legacy_domain_installed: false } });
    evidence.health = health;
    const descriptor: any = await (await fetch(origin + '/.well-known/nstack.json')).json();
    const tower = descriptor.services.find((service: any) => service.id === 'tower');
    expect(tower.capabilities).toContain('workspaces.core.v1'); expect(tower.capabilities).toContain('app-data.v5'); expect(tower.capabilities).not.toContain('flightdeck.pg');
    evidence.discovery = descriptor;
    expect(await sql('SELECT count(*) FROM workspace_apps')).toBe('0');
    expect(await sql('SELECT count(*) FROM nstack_app.registrations')).toBe('0');
    const domain = await sql("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename IN ('flightdeck_pg_scopes','flightdeck_pg_channels','flightdeck_pg_tasks','flightdeck_pg_messages','flightdeck_pg_docs','flightdeck_pg_files')");
    expect(domain).toBe(''); evidence.domain_tables_before_app = domain;
    const source = await (await fetch(origin + '/ui')).text(); expect(source).toContain('Create workspace');
    const originalCredentials = (await command(['docker', 'exec', api, 'bun', '-e', "const c=await Bun.file('/run/nstack/core-app-data-credentials.json').text();console.log(new Bun.CryptoHasher('sha256').update(c).digest('hex'));" ])).stdout.trim();
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort('blockedbyclient'));
    evidence.fixture_origin = origin;
    evidence.browser_errors = [];
    page.on('pageerror', error => evidence.browser_errors.push(error.message));
    await page.exposeFunction('startupFixtureSign', (event: any) => {
      const target = event.tags.filter((tag: any) => tag[0] === 'u');
      if (target.length !== 1 || new URL(target[0][1]).origin !== origin) throw new Error('Signer refused request outside fixture origin');
      return finalizeEvent(event, ownerKey);
    });
    await page.addInitScript(({ pubkey }) => {
      (window as any).nostr = { getPublicKey: async () => pubkey, signEvent: (event: any) => (window as any).startupFixtureSign(event) };
    }, { pubkey: ownerPubkey });
    await page.goto(origin + '/ui'); await page.locator('#connect').click();
    await page.locator('#newWorkspace').click(); await page.locator('#newName').fill('Docker core project');
    await page.getByRole('button', { name: 'Review workspace' }).click(); await page.locator('#approveReview').click();
    try { await page.locator('#workspaceName').filter({ hasText: 'Docker core project' }).waitFor(); }
    catch (error) { evidence.console_error = await page.locator('#reviewError').textContent(); evidence.console_status = await page.locator('#status').textContent(); throw error; }
    expect(await page.locator('#apps').textContent()).not.toContain('Ambulando');
    evidence.console_workspace_name = await page.locator('#workspaceName').textContent();
    const listed = await signed('/api/v5/workspaces'); expect(listed.status).toBe(200); expect(listed.body.workspaces).toHaveLength(1);
    const workspace = listed.body.workspaces[0].workspace_id;
    expect(await sql('SELECT count(*) FROM nstack_app.registrations')).toBe('0');
    const appNpub = nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(91)));
    const manifest = { version: 1, app_slug: 'startup_notes', verbs: {}, tables: { notes: { profile: 'MR', columns: { id: { type: 'text', max_len: 128 }, title: { type: 'text', max_len: 128 } }, indexes: [['title']], policy: { mode: 'owner_only' } } } };
    const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
    const checksum = createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex');
    const base = `/api/v5/workspaces/${workspace}/apps/${appNpub}/`;
    expect((await signed(base + 'installation/preview', 'POST', { manifest })).status).toBe(200);
    expect(await sql('SELECT count(*) FROM nstack_app.registrations')).toBe('0');
    expect(await signed(base + 'installation', 'POST', { manifest, manifest_sha256: checksum, expected_version: 0, expected_sha256: null })).toMatchObject({ status: 200, body: { approved: true, manifest_version: 1 } });
    expect((await signed(base + 'tables/notes/rows/one', 'POST', { client_mutation_id: randomUUID(), expected_row_version: '0', data: { title: 'App-owned Docker row' } })).status).toBe(200);
    await command(['docker', 'restart', api]);
    for (let i = 0; i < 120; i++) {
      try { if ((await fetch(origin + '/health')).ok) break; } catch {}
      await Bun.sleep(250);
    }
    expect(await signed(base + 'tables/notes/rows/one')).toMatchObject({ status: 200, body: { row: { title: 'App-owned Docker row', row_version: '1' } } });
    const restoredCredentials = (await command(['docker', 'exec', api, 'bun', '-e', "const c=await Bun.file('/run/nstack/core-app-data-credentials.json').text();console.log(new Bun.CryptoHasher('sha256').update(c).digest('hex'));" ])).stdout.trim();
    expect(restoredCredentials).toBe(originalCredentials); evidence.restart_preserved_credentials_and_row = true;
    evidence.domain_tables_after_app = await sql("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename IN ('flightdeck_pg_scopes','flightdeck_pg_channels','flightdeck_pg_tasks','flightdeck_pg_messages','flightdeck_pg_docs','flightdeck_pg_files')");
    expect(evidence.domain_tables_after_app).toBe('');
    evidence.storage_readiness_requests = JSON.parse((await command(['docker', 'exec', storage, 'bun', '-e', "console.log(await (await fetch('http://127.0.0.1:9000/fixture-status')).text())"])).stdout);
    expect(evidence.storage_readiness_requests.heads).toBeGreaterThanOrEqual(2); expect(evidence.storage_readiness_requests.gets).toBeGreaterThanOrEqual(2);
    evidence.result = 'passed'; evidence.completed_at = new Date().toISOString();
  } finally {
    await browser?.close();
    const logs = await command(['docker', 'logs', api], true); output.push(logs.stdout, logs.stderr);
    // Only objects created under this run's unique names are removed.
    for (const name of [api, storage, database]) await command(['docker', 'rm', '--force', '--volumes', name], true);
    for (const name of [stateVolume, databaseVolume]) await command(['docker', 'volume', 'rm', name], true);
    await command(['docker', 'network', 'rm', network], true);
    const imageRun = await command(['docker', 'image', 'inspect', '--format', '{{index .Config.Labels "org.nstack.startup-run"}}', image], true);
    if (imageRun.stdout.trim() === run) await command(['docker', 'image', 'rm', image], true);
    await mkdir('tmp/docs/handoffs', { recursive: true });
    await writeFile('tmp/docs/handoffs/core-startup-evidence.json', JSON.stringify(evidence, null, 2) + '\n');
    await writeFile('tmp/docs/handoffs/core-startup-build.log', output.join('\n'));
  }
}, 300_000);
