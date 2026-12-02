#!/usr/bin/env bun
// Disposable, isolated NStack + Autopilot + two-web-client stack for encryption work (ENC-12).
// See docs/encryption-isolation.md. Never touches the live Tower compose project, its volumes,
// env files or the live Autopilot checkout data. Runtime state lives in the ignored
// tmp/encryption-isolation/<run>/ directory.
//
//   bun scripts/encryption-isolation/enc-iso.ts init <run> [--autopilot <repo>] [--web <repo>]
//   bun scripts/encryption-isolation/enc-iso.ts preflight <run>
//   bun scripts/encryption-isolation/enc-iso.ts up <run> [--only data,tower,autopilot,web]
//   bun scripts/encryption-isolation/enc-iso.ts status <run>
//   bun scripts/encryption-isolation/enc-iso.ts stop <run> --only tower,webA,webB   (then `up --only tower` to restart)
//   bun scripts/encryption-isolation/enc-iso.ts down <run>
//   bun scripts/encryption-isolation/enc-iso.ts snapshot <run> <label>
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  RUN_LABEL, allocatePorts, assertNoForbiddenEnv, buildRunConfig, checkOwnedContainers, diffLiveSnapshots, emptyResources,
  envFileText, generateSecrets, isLiveName, isOwnedContainer, isOwnedName, isOwnedProcess, ownedDockerNames, ownerMarker,
  parseDockerPs, parseLabels, parseLsofPorts, relayEnv, runNames, seaweedEnv, storageInitEnv, towerEnv, validateRunId,
  type LiveSnapshot, type ProcessRecord, type RunConfig, type RunResources, type RunSecrets,
} from './lib';

const TOWER_ROOT = resolve(import.meta.dir, '../..');
const HARNESS = import.meta.dir;
const DEFAULT_AUTOPILOT = resolve(TOWER_ROOT, '../autopilot');
const DEFAULT_WEB = resolve(TOWER_ROOT, '../../ambulando/sol');
const POSTGRES_IMAGE = 'postgres:16-alpine';
const SEAWEEDFS_IMAGE = 'nstack-seaweedfs:4.55-nstack.1';
const RELAY_IMAGE = 'docker.io/scsibug/nostr-rs-relay:0.10.0@sha256:48d54c2d2781577cf3ed2951112f0953dc2c5e7c9d2ea20c64e8c0fa37d16e4d';
const BUN_IMAGE = 'oven/bun:1.4.4';
const LIVE_TOWER_HEALTH = 'http://127.0.0.1:3100/health';

type Proc = { code: number; out: string; err: string };
async function run(cmd: string[], options: { env?: Record<string, string>; cwd?: string; timeoutMs?: number; quiet?: boolean } = {}): Promise<Proc> {
  const child = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe', env: options.env, cwd: options.cwd });
  const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 120_000);
  try {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out: out.trim(), err: err.trim() };
  } finally { clearTimeout(timer); }
}
async function must(cmd: string[], options: Parameters<typeof run>[1] = {}): Promise<string> {
  const result = await run(cmd, options);
  if (result.code !== 0) throw new Error(`${cmd.slice(0, 3).join(' ')} failed (${result.code}): ${result.err.slice(-2000)}`);
  return result.out;
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const log = (message: string) => console.log(`[enc-iso] ${message}`);

function runDir(runId: string) { return join(TOWER_ROOT, 'tmp/encryption-isolation', validateRunId(runId)); }
function paths(runId: string) {
  const dir = runDir(runId);
  return {
    dir,
    config: join(dir, 'run.json'),
    state: join(dir, 'state.json'),
    secrets: join(dir, 'private/secrets.json'),
    privateDir: join(dir, 'private'),
    envDir: join(dir, 'private/env'),
    logs: join(dir, 'logs'),
    evidence: join(dir, 'evidence'),
    home: join(dir, 'home'),
    webEnv: join(dir, 'web-env'),
    webCache: join(dir, 'web-cache'),
    browsers: join(dir, 'browsers'),
    autopilotSource: join(dir, 'autopilot-src'),
  };
}
function writePrivate(file: string, text: string) {
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}
function load(runId: string): { config: RunConfig; secrets: RunSecrets } {
  const p = paths(runId);
  if (!existsSync(p.config)) throw new Error(`run ${runId} not initialised`);
  return { config: JSON.parse(readFileSync(p.config, 'utf8')), secrets: JSON.parse(readFileSync(p.secrets, 'utf8')) };
}
function saveConfig(runId: string, config: RunConfig) { writeFileSync(paths(runId).config, JSON.stringify(config, null, 2) + '\n'); }
// Recorded resource identities. Read-modify-write per change so concurrent `up --only` steps do not clobber each other.
function loadState(runId: string): RunResources {
  const file = paths(runId).state;
  return existsSync(file) ? { ...emptyResources(), ...JSON.parse(readFileSync(file, 'utf8')) } : emptyResources();
}
function updateState(runId: string, change: (state: RunResources) => void) {
  const state = loadState(runId);
  change(state);
  writeFileSync(paths(runId).state, JSON.stringify(state, null, 2) + '\n');
}
const PS_FORMAT = '{{.Names}}\t{{.ID}}\t{{.Image}}\t{{.Ports}}\t{{.Labels}}';
const hostPath = () => ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', resolve(process.execPath, '..')].join(':');

async function gitRevision(repo: string) { return must(['git', '-C', repo, 'rev-parse', 'HEAD']); }

// ---------- snapshots ----------
async function liveSnapshot(): Promise<LiveSnapshot> {
  const ps = await must(['docker', 'ps', '--no-trunc', '--format', '{{.Names}}\t{{.ID}}\t{{.Image}}\t{{.Ports}}\t{{.Labels}}']);
  const lsof = await run(['lsof', '-nP', '-iTCP', '-sTCP:LISTEN']);
  return { takenAt: new Date().toISOString(), containers: parseDockerPs(ps), listeners: parseLsofPorts(lsof.out) };
}
async function liveTowerHealth(): Promise<string> {
  try { const response = await fetch(LIVE_TOWER_HEALTH, { signal: AbortSignal.timeout(5000) }); return `HTTP ${response.status}`; }
  catch (error) { return `unreachable: ${(error as Error).message}`; }
}
async function snapshot(runId: string, label: string) {
  const p = paths(runId);
  mkdirSync(p.evidence, { recursive: true });
  const snap = { ...(await liveSnapshot()), liveTowerHealth: await liveTowerHealth() };
  writeFileSync(join(p.evidence, `snapshot-${label}.json`), JSON.stringify(snap, null, 2) + '\n');
  log(`snapshot ${label}: ${snap.containers.length} running containers, ${snap.listeners.length} listeners, live tower ${snap.liveTowerHealth}`);
  return snap;
}

// ---------- init ----------
async function init(runId: string, args: Map<string, string>) {
  const p = paths(runId);
  if (existsSync(p.dir)) throw new Error(`${p.dir} already exists; choose a new run id`);
  const autopilot = resolve(args.get('autopilot') ?? DEFAULT_AUTOPILOT);
  const web = resolve(args.get('web') ?? DEFAULT_WEB);
  const listeners = parseLsofPorts((await run(['lsof', '-nP', '-iTCP', '-sTCP:LISTEN'])).out);
  const ports = allocatePorts(runId, (port) => listeners.includes(port));
  const secrets = generateSecrets();
  const config = buildRunConfig({
    runId, ports, secrets, createdAt: new Date().toISOString(),
    sources: {
      tower: TOWER_ROOT, towerRevision: await gitRevision(TOWER_ROOT),
      autopilot, autopilotRevision: await gitRevision(autopilot),
      web, webRevision: await gitRevision(web),
    },
  });
  for (const dir of [p.dir, p.privateDir, p.envDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const dir of [p.logs, p.evidence, p.home, p.webEnv, p.webCache, p.browsers]) mkdirSync(dir, { recursive: true });
  chmodSync(p.dir, 0o700);
  writePrivate(p.secrets, JSON.stringify(secrets, null, 2) + '\n');
  saveConfig(runId, config);
  writeFileSync(p.state, JSON.stringify(emptyResources(), null, 2) + '\n');
  writeEnvFiles(runId, config, secrets);
  log(`initialised ${p.dir}`);
  console.log(JSON.stringify({ ports: config.ports, urls: config.urls, public: config.public }, null, 2));
}

function writeEnvFiles(runId: string, config: RunConfig, secrets: RunSecrets) {
  const p = paths(runId);
  const base = { home: join(p.home, 'tower'), path: hostPath() };
  mkdirSync(base.home, { recursive: true });
  const tower = { ...towerEnv(config, secrets, base), ENC_ISO_RUN_ID: runId };
  const init = storageInitEnv(config, secrets, base);
  const seaweed = seaweedEnv(config, secrets);
  const relay = relayEnv(config, [secrets.identities.userA.pubkeyHex, secrets.identities.userB.pubkeyHex]);
  const postgres = { POSTGRES_USER: config.names.database, POSTGRES_PASSWORD: secrets.postgresPassword, POSTGRES_DB: config.names.database };
  for (const env of [tower, init, seaweed, relay, postgres]) assertNoForbiddenEnv(env);
  writePrivate(join(p.envDir, 'tower.env'), envFileText(tower));
  writePrivate(join(p.envDir, 'storage-init.env'), envFileText(init));
  writePrivate(join(p.envDir, 'seaweedfs.env'), envFileText(seaweed));
  writePrivate(join(p.envDir, 'relay.env'), envFileText(relay));
  writePrivate(join(p.envDir, 'postgres.env'), envFileText(postgres));
  // Public build-time define for the web client; the web repo's own .env.local is never loaded.
  writeFileSync(join(p.webEnv, '.env'), envFileText({ FLIGHT_DECK_PG_APP_NPUB: config.public.appNpub }));
}

// ---------- preflight ----------
type Check = { name: string; ok: boolean; detail: string };
async function preflight(runId: string, options: { record?: boolean } = {}): Promise<Check[]> {
  const { config } = load(runId);
  const p = paths(runId);
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail = '') => checks.push({ name, ok, detail });
  const names = runNames(runId);

  for (const file of ['.env', '.env.local']) check(`tower checkout has no auto-loaded ${file}`, !existsSync(join(TOWER_ROOT, file)));
  check('tower root has no .env in run cwd', !existsSync(join(p.dir, '.env')));
  check('web env dir defines only the synthetic app npub',
    readFileSync(join(p.webEnv, '.env'), 'utf8').trim() === `FLIGHT_DECK_PG_APP_NPUB=${config.public.appNpub}`);
  check('run dir is git-ignored', (await run(['git', '-C', TOWER_ROOT, 'check-ignore', '-q', p.dir])).code === 0, p.dir);
  check('private dir is 0700', ((await Bun.file(p.privateDir).stat()).mode & 0o077) === 0);

  const snap = await liveSnapshot();
  const all = parseDockerPs(await must(['docker', 'ps', '-a', '--no-trunc', '--format', PS_FORMAT]));
  const taken = all.filter((row) => isOwnedName(runId, row.name) || parseLabels(row.labels)[RUN_LABEL] === runId);
  check('no containers with this run\'s names or label', taken.length === 0, taken.map((row) => row.name).join(','));
  check('no recorded resources yet', JSON.stringify(loadState(runId)) === JSON.stringify(emptyResources()));
  check('owned names never match live patterns', Object.values(names).every((name) => !isLiveName(String(name))));
  check('owned container labels consistent', checkOwnedContainers(runId, snap.containers).length === 0);
  const busy = Object.entries(config.ports).filter(([, port]) => snap.listeners.includes(port));
  check('all run ports free', busy.length === 0, busy.map(([role, port]) => `${role}:${port}`).join(','));
  const networks = (await must(['docker', 'network', 'ls', '--format', '{{.Name}}'])).split('\n');
  check('run network absent', !networks.includes(names.network));
  const volumes = (await must(['docker', 'volume', 'ls', '--format', '{{.Name}}'])).split('\n');
  check('no run-owned volumes yet', !volumes.some((volume) => ownedDockerNames(runId).includes(volume)));
  const image = await run(['docker', 'image', 'inspect', names.autopilotImage]);
  check('run autopilot image tag unused', image.code !== 0, names.autopilotImage);
  for (const required of [POSTGRES_IMAGE, SEAWEEDFS_IMAGE, RELAY_IMAGE, BUN_IMAGE]) {
    check(`image available locally: ${required}`, (await run(['docker', 'image', 'inspect', required])).code === 0);
  }

  const towerEnvText = readFileSync(join(p.envDir, 'tower.env'), 'utf8');
  const towerEnvKeys = Object.fromEntries(towerEnvText.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), '']));
  let forbidden = '';
  try { assertNoForbiddenEnv(towerEnvKeys); } catch (error) { forbidden = (error as Error).message; }
  check('tower env has no production credential keys', !forbidden, forbidden);
  check('tower env binds run ports only', towerEnvText.includes(`PORT=${config.ports.tower}\n`) && towerEnvText.includes(`DB_PORT=${config.ports.postgres}\n`));
  check('tower env never targets live ports', !/(:3100|:9010|:7777|:3002)\b/.test(towerEnvText));

  const liveNpub = await liveServiceNpub();
  check('synthetic tower service npub differs from live', liveNpub !== config.public.towerServiceNpub, liveNpub ? 'live npub read from /api/v4/service' : 'live npub unavailable');
  const autopilotStatus = await run(['git', '-C', config.sources.autopilot, 'cat-file', '-e', `${config.sources.autopilotRevision}^{commit}`]);
  check('autopilot source revision exists', autopilotStatus.code === 0, config.sources.autopilotRevision);
  check('web repo has vite', existsSync(join(config.sources.web, 'node_modules/vite/dist/node/index.js')));

  const failed = checks.filter((item) => !item.ok);
  for (const item of checks) console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}${item.detail ? `  (${item.detail})` : ''}`);
  if (options.record !== false) {
    mkdirSync(p.evidence, { recursive: true });
    writeFileSync(join(p.evidence, `preflight-${Date.now()}.json`), JSON.stringify({ checks, at: new Date().toISOString() }, null, 2) + '\n');
  }
  if (failed.length) throw new Error(`preflight failed: ${failed.map((item) => item.name).join('; ')}`);
  log('preflight passed');
  return checks;
}

async function liveServiceNpub(): Promise<string | null> {
  for (const path of ['/api/v4/service', '/health']) {
    try {
      const response = await fetch(`http://127.0.0.1:3100${path}`, { signal: AbortSignal.timeout(5000) });
      const text = await response.text();
      const match = /npub1[02-9ac-hj-np-z]{58}/.exec(text);
      if (match) return match[0];
    } catch {}
  }
  return null;
}

// ---------- up ----------
const LABEL = (runId: string) => ['--label', `${RUN_LABEL}=${runId}`];

async function dockerRunOwned(runId: string, name: string, args: string[]) {
  if (!isOwnedName(runId, name) || isLiveName(name)) throw new Error(`refusing to create non-owned container ${name}`);
  const id = await must(['docker', 'run', '-d', '--name', name, '--restart', 'no', ...LABEL(runId), ...args]);
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`unexpected container id for ${name}`);
  updateState(runId, (state) => { state.containers[name] = id; });
}

async function waitFor(name: string, probe: () => Promise<boolean>, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await probe().catch(() => false)) return; await sleep(1000); }
  throw new Error(`${name} did not become ready within ${timeoutMs}ms`);
}

async function upData(runId: string, config: RunConfig) {
  const p = paths(runId);
  const n = config.names;
  const networkId = await must(['docker', 'network', 'create', ...LABEL(runId), n.network]);
  updateState(runId, (state) => { state.network = { name: n.network, id: networkId }; });
  await dockerRunOwned(runId, n.postgres, [
    '--network', n.network, '-p', `127.0.0.1:${config.ports.postgres}:5432`,
    '--env-file', join(p.envDir, 'postgres.env'), POSTGRES_IMAGE,
  ]);
  await waitFor('postgres', async () => (await run(['docker', 'exec', n.postgres, 'pg_isready', '-U', n.database, '-d', n.database])).code === 0);
  await dockerRunOwned(runId, n.s3, [
    '--network', n.network, '-p', `127.0.0.1:${config.ports.s3}:8333`, '--user', '1000:1000',
    '--read-only', '--tmpfs', '/tmp:size=64m,mode=1777', '-v', '/data',
    '--security-opt', 'no-new-privileges:true', '--cap-drop', 'ALL',
    '-v', `${join(TOWER_ROOT, 'deploy/nstack/render-seaweedfs-config.sh')}:/opt/nstack/render-seaweedfs-config.sh:ro`,
    '--env-file', join(p.envDir, 'seaweedfs.env'),
    '--entrypoint', '/bin/sh', SEAWEEDFS_IMAGE, '/opt/nstack/render-seaweedfs-config.sh',
  ]);
  await waitFor('seaweedfs', async () => (await run(['docker', 'exec', n.s3, 'curl', '-fsS', 'http://127.0.0.1:8333/readyz'])).code === 0, 120_000);
  const init = await must(['bun', join(HARNESS, 'run-env.ts'), join(p.envDir, 'storage-init.env'), join(TOWER_ROOT, 'src/scripts/storage-init.ts')], { cwd: TOWER_ROOT, env: { PATH: hostPath(), HOME: join(p.home, 'tower') }, timeoutMs: 180_000 });
  writeFileSync(join(p.logs, 'storage-init.log'), `${init}\n`);
  const initResult = JSON.parse(init.split('\n').filter((line) => line.startsWith('{')).at(-1) ?? '{}');
  if (initResult.ok !== true || initResult.rw_probe_passed !== true) throw new Error('storage init did not verify bucket, sentinel and read/write probe');
  await dockerRunOwned(runId, n.relay, [
    '--network', n.network, '-p', `127.0.0.1:${config.ports.relay}:8080`,
    '--read-only', '--tmpfs', '/tmp:size=8m,mode=1777', '-v', '/usr/src/app/db',
    '--security-opt', 'no-new-privileges:true', '--cap-drop', 'ALL',
    '-v', `${join(TOWER_ROOT, 'deploy/nstack/render-relay-config.sh')}:/opt/nstack/render-relay-config.sh:ro`,
    '--env-file', join(p.envDir, 'relay.env'),
    '--entrypoint', '/bin/bash', RELAY_IMAGE, '/opt/nstack/render-relay-config.sh',
  ]);
  await waitFor('relay', async () => (await fetch(`http://127.0.0.1:${config.ports.relay}/`, { headers: { accept: 'application/nostr+json' } })).ok);
  log('data plane ready (postgres, seaweedfs, bucket+sentinel, relay)');
}

async function observeProcess(pid: number): Promise<{ command: string; startedAt: string } | null> {
  const started = await run(['ps', '-o', 'lstart=', '-p', String(pid)]);
  const command = await run(['ps', '-ww', '-o', 'command=', '-p', String(pid)]);
  if (started.code !== 0 || command.code !== 0 || !started.out || !command.out) return null;
  return { startedAt: started.out, command: command.out };
}
// Every run process carries the exact owner token in argv; the PID, start time and token are
// recorded so teardown can prove identity (PID reuse or a sibling run never matches).
async function startProcess(runId: string, name: string, cmd: string[], cwd: string, env: Record<string, string>) {
  const p = paths(runId);
  const marker = ownerMarker(p.dir);
  for (const record of loadState(runId).processes[name] ?? []) {
    if (isOwnedProcess(record, await observeProcess(record.pid))) throw new Error(`${name} is already running (pid ${record.pid}); run \`stop ${runId} --only ${name}\` first`);
  }
  const logFile = join(p.logs, `${name}.log`);
  const quoted = [...cmd, marker].map((part) => `'${part.replaceAll("'", `'\\''`)}'`).join(' ');
  const pid = Number(await must(['/bin/sh', '-c', `nohup ${quoted} >>'${logFile}' 2>&1 & echo $!`], { cwd, env }));
  const records: ProcessRecord[] = [];
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const parent = await observeProcess(pid);
    if (parent?.command.split(/\s+/).includes(marker)) {
      records.length = 0;
      records.push({ pid, startedAt: parent.startedAt, marker });
      // run-env.ts forwards argv, so its child (the real service) carries the same token.
      for (const child of (await run(['pgrep', '-P', String(pid)])).out.split('\n').filter(Boolean).map(Number)) {
        const observed = await observeProcess(child);
        if (observed?.command.split(/\s+/).includes(marker)) records.push({ pid: child, startedAt: observed.startedAt, marker });
      }
      if (records.length > 1 || !cmd.includes(join(HARNESS, 'run-env.ts'))) break;
    }
    await sleep(250);
  }
  if (!records.length) throw new Error(`${name} did not start with its owner token`);
  updateState(runId, (state) => { state.processes[name] = records; });
  log(`${name} started pids ${records.map((record) => record.pid).join(',')} (log ${logFile})`);
  return pid;
}

// The responder on the port must be the process just recorded (not a leftover holding the port).
async function assertRecordedAlive(runId: string, name: string) {
  const records = loadState(runId).processes[name] ?? [];
  const alive = [];
  for (const record of records) if (isOwnedProcess(record, await observeProcess(record.pid))) alive.push(record.pid);
  if (alive.length !== records.length || !alive.length) throw new Error(`${name} exited after start (port conflict?); see logs/${name}.log`);
}

async function upTower(runId: string, config: RunConfig) {
  const p = paths(runId);
  const env = { PATH: hostPath(), HOME: join(p.home, 'tower') };
  // Tower serves only an initialised schema; bootstrap the empty run database with the supported runner.
  const migrate = await run(['bun', join(HARNESS, 'run-env.ts'), join(p.envDir, 'tower.env'), join(TOWER_ROOT, 'src/schema/run-migrations.ts')],
    { cwd: TOWER_ROOT, env, timeoutMs: 600_000 });
  writeFileSync(join(p.logs, 'migrations.log'), `${migrate.out}\n${migrate.err}\n`);
  if (migrate.code !== 0) throw new Error(`schema migrations failed; see ${join(p.logs, 'migrations.log')}`);
  log('schema migrations applied to run database');
  await startProcess(runId, 'tower', ['bun', join(HARNESS, 'run-env.ts'), join(p.envDir, 'tower.env'), join(HARNESS, 'tower-launcher.ts')],
    TOWER_ROOT, { PATH: hostPath(), HOME: join(p.home, 'tower') });
  await waitFor('tower', async () => (await fetch(`${config.urls.tower}/health`)).ok, 120_000);
  await assertRecordedAlive(runId, 'tower');
  if (existsSync(join(TOWER_ROOT, '.env'))) throw new Error('tower wrote a checkout .env; stop and investigate');
  const listen = await run(['lsof', '-nP', `-iTCP:${config.ports.tower}`, '-sTCP:LISTEN']);
  if (!listen.out.includes(`127.0.0.1:${config.ports.tower}`) || /\*:\d+/.test(listen.out)) throw new Error(`tower is not loopback-only:\n${listen.out}`);
  log(`tower ready at ${config.urls.tower} (loopback only)`);
}

// Compose runs with a run-owned Docker config: CLI plugins only, no registry auths or credential
// store (public base images; the host credential helper can block on a Keychain prompt), and the
// Docker Desktop socket named explicitly because the empty config has no current context.
function composeEnvironment(runId: string, config: RunConfig): Record<string, string> {
  const home = process.env.HOME ?? '';
  const dockerConfig = join(paths(runId).dir, 'docker-config');
  mkdirSync(dockerConfig, { recursive: true, mode: 0o700 });
  const pluginDirs = [join(home, '.docker/cli-plugins'), '/Applications/Docker.app/Contents/Resources/cli-plugins'].filter((dir) => existsSync(dir));
  writeFileSync(join(dockerConfig, 'config.json'), JSON.stringify({ cliPluginsExtraDirs: pluginDirs }) + '\n');
  const socket = [join(home, '.docker/run/docker.sock'), '/var/run/docker.sock'].find((path) => existsSync(path));
  if (!socket) throw new Error('Docker socket not found');
  const n = config.names;
  return {
    PATH: hostPath(), HOME: home, DOCKER_CONFIG: dockerConfig, DOCKER_HOST: `unix://${socket}`, DOCKER_BUILDKIT: '1',
    TEST_RUN_ID: n.base, SOURCE_REVISION: config.sources.autopilotRevision,
    TEST_AUTOPILOT_PORT: String(config.ports.autopilot), TEST_TOWER_URL: config.urls.tower,
    TEST_RELAY_URL: config.urls.relay, TEST_NETWORK: n.network,
  };
}

async function upAutopilot(runId: string, config: RunConfig) {
  const p = paths(runId);
  const n = config.names;
  // Exact committed revision, exported without touching the Autopilot repo or its data/.
  rmSync(p.autopilotSource, { recursive: true, force: true });
  mkdirSync(p.autopilotSource, { recursive: true });
  await must(['/bin/sh', '-c', `git -C '${config.sources.autopilot}' archive --format=tar '${config.sources.autopilotRevision}' | tar -x -C '${p.autopilotSource}'`], { timeoutMs: 300_000 });
  // The commit tracks only data/**/.gitkeep placeholders; anything else would be instance state.
  const dataFiles = (await run(['find', join(p.autopilotSource, 'data'), '-type', 'f'])).out.split('\n').filter(Boolean);
  const unexpected = dataFiles.filter((file) => !file.endsWith('/.gitkeep'));
  if (unexpected.length || existsSync(join(p.autopilotSource, '.env'))) {
    throw new Error(`exported autopilot source contains instance state: ${[...unexpected, '.env'].join(', ')}`);
  }
  // Autopilot's isolated-test build recipe has drifted from its source (Autopilot 3c4c46d): the
  // Dockerfile copies clis/ that the dockerignore excludes, and bun install needs patches/ for
  // package.json patchedDependencies but the recipe never copies it. Fix only the build recipe in
  // this exported copy and record each change; application source and the Autopilot repo are untouched.
  const overlays: string[] = [];
  const dockerfileFile = join(p.autopilotSource, 'scripts/isolated-test/Dockerfile');
  const ignoreFile = join(p.autopilotSource, 'scripts/isolated-test/Dockerfile.dockerignore');
  let dockerfile = readFileSync(dockerfileFile, 'utf8');
  let ignore = readFileSync(ignoreFile, 'utf8');
  const include = (dir: string) => {
    if (new RegExp(`^!${dir}/\\*\\*$`, 'm').test(ignore)) return;
    ignore = ignore.replace(/^!scripts\/\*\*$/m, `!scripts/**\n!${dir}/**`);
    overlays.push(`Dockerfile.dockerignore: added !${dir}/**`);
  };
  if (/^COPY clis /m.test(dockerfile)) include('clis');
  const manifest = JSON.parse(readFileSync(join(p.autopilotSource, 'package.json'), 'utf8'));
  if (manifest.patchedDependencies && !/^COPY patches /m.test(dockerfile)) {
    const installCopy = 'COPY package.json bun.lock bunfig.toml ./';
    if (!dockerfile.includes(installCopy)) throw new Error('isolated-test Dockerfile layout changed; review the build overlay');
    dockerfile = dockerfile.replace(installCopy, `${installCopy}\nCOPY patches ./patches`);
    include('patches');
    overlays.push('Dockerfile: COPY patches ./patches before bun install (patchedDependencies)');
  }
  writeFileSync(dockerfileFile, dockerfile);
  writeFileSync(ignoreFile, ignore);
  (config as RunConfig & { autopilotSourceOverlays?: string[] }).autopilotSourceOverlays = overlays;
  saveConfig(runId, config);
  if (overlays.length) log(`applied source overlay to exported copy: ${overlays.join('; ')}`);
  const composeEnv = composeEnvironment(runId, config);
  const compose = ['docker', 'compose', '--env-file', '/dev/null', '-p', n.autopilotProject, '-f', join(p.autopilotSource, 'scripts/isolated-test/compose.yaml')];
  log('building isolated autopilot image (first build can take several minutes)');
  await must([...compose, 'build'], { env: composeEnv, timeoutMs: 1_800_000 });
  const imageId = await must(['docker', 'image', 'inspect', '--format', '{{.Id}}', n.autopilotImage]);
  updateState(runId, (state) => { state.image = { tag: n.autopilotImage, id: imageId }; });
  await must([...compose, 'up', '-d', '--no-build'], { env: composeEnv, timeoutMs: 300_000 });
  const container = await must(['docker', 'inspect', '--format', '{{.Id}}', n.autopilotContainer]);
  const project = await must(['docker', 'inspect', '--format', '{{index .Config.Labels "com.docker.compose.project"}}', container]);
  if (project !== n.autopilotProject) throw new Error(`autopilot container ${n.autopilotContainer} is not in project ${n.autopilotProject}`);
  updateState(runId, (state) => { state.containers[n.autopilotContainer] = container; });
  const containerName = n.autopilotContainer;
  // Sidecar: the canonical loopback URLs (tower, relay, s3, own base URL) inside the Autopilot namespace.
  await dockerRunOwned(runId, n.forwarder, [
    '--network', `container:${container}`, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '-v', `${join(HARNESS, 'forwarder.ts')}:/enc-iso/forwarder.ts:ro`, BUN_IMAGE, 'bun', '/enc-iso/forwarder.ts',
    `${config.ports.tower}=host.docker.internal:${config.ports.tower}`,
    `${config.ports.relay}=host.docker.internal:${config.ports.relay}`,
    `${config.ports.s3}=host.docker.internal:${config.ports.s3}`,
    `${config.ports.autopilot}=127.0.0.1:3600`,
  ]);
  await waitFor('autopilot health', async () => (await must(['docker', 'inspect', '--format', '{{.State.Health.Status}}', container])) === 'healthy', 600_000);
  const probe = await must(['docker', 'exec', container, 'bun', '-e', `const r=await fetch('${config.urls.tower}/health');console.log(r.status)`]);
  if (probe !== '200') throw new Error(`autopilot container cannot reach run tower (${probe})`);
  const agents = JSON.parse(await must(['docker', 'exec', container, 'bun', 'scripts/isolated-test/api.ts', 'GET', '/api/agent-chat/agents']));
  const agent = agents?.agents?.[0];
  (config as RunConfig & { autopilot?: unknown }).autopilot = {
    container: containerName, image: await must(['docker', 'inspect', '--format', '{{.Image}}', container]),
    agentId: agent?.agentId ?? null, botNpub: agent?.botNpub ?? null,
    defaultAgentProfileId: agents?.defaults?.defaultAgentProfileId ?? null,
  };
  saveConfig(runId, config);
  log(`autopilot healthy: ${containerName}, bot ${agent?.botNpub ?? 'unknown'}`);
}

async function upWeb(runId: string, config: RunConfig) {
  const p = paths(runId);
  for (const role of ['webA', 'webB'] as const) {
    const cache = join(p.webCache, role);
    mkdirSync(cache, { recursive: true });
    await startProcess(runId, role, ['node', join(HARNESS, 'web-server.mjs'), config.sources.web, String(config.ports[role]), config.urls.tower, cache],
      p.webEnv, { PATH: hostPath(), HOME: join(p.home, role) });
    mkdirSync(join(p.home, role), { recursive: true });
  }
  for (const role of ['webA', 'webB'] as const) {
    await waitFor(role, async () => (await fetch(config.urls[role])).ok, 120_000);
    await assertRecordedAlive(runId, role);
    const listen = await run(['lsof', '-nP', `-iTCP:${config.ports[role]}`, '-sTCP:LISTEN']);
    if (/\*:\d+/.test(listen.out)) throw new Error(`${role} is not loopback-only`);
  }
  log(`web clients ready: ${config.urls.webA} and ${config.urls.webB}`);
}

async function up(runId: string, only: Set<string>) {
  const { config } = load(runId);
  const wants = (part: string) => only.size === 0 || only.has(part);
  if (wants('data')) {
    await preflight(runId);
    await snapshot(runId, 'pre');
    await upData(runId, config);
  }
  if (wants('tower')) await upTower(runId, config);
  if (wants('autopilot')) await upAutopilot(runId, config);
  if (wants('web')) await upWeb(runId, config);
  await status(runId);
}

// ---------- status / down ----------
async function allContainers() {
  return parseDockerPs(await must(['docker', 'ps', '-a', '--no-trunc', '--format', PS_FORMAT]));
}

async function status(runId: string) {
  const { config } = load(runId);
  const state = loadState(runId);
  const rows = await allContainers();
  const containers = rows.filter((row) => isOwnedName(runId, row.name)).map((row) => ({
    name: row.name, image: row.image, ports: row.ports, owned: isOwnedContainer(runId, state, row),
  }));
  const processes: Record<string, string> = {};
  for (const [name, records] of Object.entries(state.processes)) {
    const live = [];
    for (const record of records) if (isOwnedProcess(record, await observeProcess(record.pid))) live.push(record.pid);
    processes[name] = live.length ? `running pids ${live.join(',')}` : 'stopped';
  }
  const health: Record<string, string> = {};
  for (const [name, url] of Object.entries({ tower: `${config.urls.tower}/health`, webA: config.urls.webA, webB: config.urls.webB })) {
    try { health[name] = `HTTP ${(await fetch(url, { signal: AbortSignal.timeout(3000) })).status}`; } catch { health[name] = 'down'; }
  }
  console.log(JSON.stringify({ run: runId, urls: config.urls, public: config.public, autopilot: (config as { autopilot?: unknown }).autopilot ?? null,
    containers, processes, health }, null, 2));
}

async function stopProcesses(runId: string, only: Set<string> = new Set()) {
  const state = loadState(runId);
  for (const [name, records] of Object.entries(state.processes)) {
    if (only.size && !only.has(name)) continue;
    const remaining: ProcessRecord[] = [];
    // Children first, then the parent wrapper.
    for (const record of [...records].reverse()) {
      const observed = await observeProcess(record.pid);
      if (!observed) { log(`${name} pid ${record.pid}: already exited`); continue; }
      if (!isOwnedProcess(record, observed)) { log(`${name} pid ${record.pid}: identity mismatch (PID reused?); left untouched`); remaining.push(record); continue; }
      await run(['kill', String(record.pid)]);
      for (let i = 0; i < 20 && isOwnedProcess(record, await observeProcess(record.pid)); i += 1) await sleep(250);
      if (isOwnedProcess(record, await observeProcess(record.pid))) await run(['kill', '-9', String(record.pid)]);
      if (isOwnedProcess(record, await observeProcess(record.pid))) remaining.push(record);
      else log(`stopped ${name} pid ${record.pid}`);
    }
    updateState(runId, (next) => { if (remaining.length) next.processes[name] = remaining; else delete next.processes[name]; });
  }
}

async function down(runId: string) {
  const { config } = load(runId);
  const p = paths(runId);
  const n = config.names;
  await stopProcesses(runId);
  const state = loadState(runId);
  const rows = await allContainers();
  const byName = new Map(rows.map((row) => [row.name, row]));
  const skipped: string[] = [];

  // Compose project: only when its recorded container is provably ours (or it never started).
  const composeFile = join(p.autopilotSource, 'scripts/isolated-test/compose.yaml');
  const apRow = byName.get(n.autopilotContainer);
  const apOwned = apRow ? isOwnedContainer(runId, state, apRow) : !state.containers[n.autopilotContainer];
  const forwarderRow = byName.get(n.forwarder);
  if (forwarderRow) {
    if (isOwnedContainer(runId, state, forwarderRow)) { await must(['docker', 'rm', '-fv', forwarderRow.id]); log(`removed ${n.forwarder}`); }
    else skipped.push(n.forwarder);
  }
  if (existsSync(composeFile) && apOwned) {
    const env = composeEnvironment(runId, config);
    await must(['docker', 'compose', '--env-file', '/dev/null', '-p', n.autopilotProject, '-f', composeFile, 'down', '--volumes', '--remove-orphans'], { env, timeoutMs: 180_000 });
    log(`compose project ${n.autopilotProject} removed`);
  } else if (apRow) skipped.push(n.autopilotContainer);

  for (const name of [n.relay, n.s3, n.postgres]) {
    const row = byName.get(name);
    if (!row) continue;
    if (isOwnedContainer(runId, state, row)) { await must(['docker', 'rm', '-fv', row.id]); log(`removed ${name}`); }
    else skipped.push(name);
  }

  if (state.network) {
    const inspect = await run(['docker', 'network', 'inspect', '--format', '{{.Id}}\t{{.Name}}\t{{index .Labels "' + RUN_LABEL + '"}}', state.network.id]);
    const [id, name, label] = inspect.out.split('\t');
    if (inspect.code === 0 && id === state.network.id && name === n.network && label === runId) {
      await must(['docker', 'network', 'rm', state.network.id]);
      log(`removed network ${n.network}`);
    } else if (inspect.code === 0) skipped.push(n.network);
  }
  if (state.image) {
    const id = await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', state.image.tag]);
    if (id.code === 0 && id.out === state.image.id && state.image.tag === n.autopilotImage) {
      await must(['docker', 'image', 'rm', state.image.tag]);
      log(`removed image tag ${state.image.tag}`);
    } else if (id.code === 0) skipped.push(state.image.tag);
  }

  const remaining = (await allContainers()).filter((row) => Object.values(loadState(runId).containers).includes(row.id));
  updateState(runId, (next) => {
    next.containers = Object.fromEntries(Object.entries(next.containers).filter(([, id]) => remaining.some((row) => row.id === id)));
    if (next.network && !skipped.includes(n.network)) next.network = null;
    if (next.image && !skipped.includes(next.image.tag)) next.image = null;
  });
  if (skipped.length) { log(`identity mismatch, left untouched: ${skipped.join(', ')}`); process.exitCode = 3; }

  const after = await snapshot(runId, 'post');
  const prePath = join(p.evidence, 'snapshot-pre.json');
  if (existsSync(prePath)) {
    const diff = diffLiveSnapshots(runId, JSON.parse(readFileSync(prePath, 'utf8')), after);
    writeFileSync(join(p.evidence, 'live-diff.json'), JSON.stringify(diff, null, 2) + '\n');
    log(diff.ok ? 'live containers unchanged (names, ids, images)' : `LIVE CHANGE DETECTED: ${JSON.stringify(diff)}`);
    if (!diff.ok) process.exitCode = 2;
  }
  rmSync(p.autopilotSource, { recursive: true, force: true });
  rmSync(p.webCache, { recursive: true, force: true });
  log(`teardown complete; evidence and private secrets retained in ${p.dir} (delete with rm -rf after review)`);
}

// ---------- main ----------
const [command, runIdArg, ...rest] = Bun.argv.slice(2);
const flags = new Map<string, string>();
for (let i = 0; i < rest.length; i += 1) if (rest[i]!.startsWith('--')) { flags.set(rest[i]!.slice(2), rest[i + 1] ?? ''); i += 1; }
try {
  if (!command || !runIdArg) throw new Error('usage: enc-iso.ts <init|preflight|up|status|stop|down|snapshot> <run> [options]');
  const runId = validateRunId(runIdArg);
  if (command === 'init') await init(runId, flags);
  else if (command === 'preflight') await preflight(runId);
  else if (command === 'up') await up(runId, new Set((flags.get('only') ?? '').split(',').filter(Boolean)));
  else if (command === 'status') await status(runId);
  else if (command === 'stop') {
    const only = new Set((flags.get('only') ?? '').split(',').filter(Boolean));
    if (!only.size || [...only].some((name) => !['tower', 'webA', 'webB'].includes(name))) throw new Error('stop requires --only with tower, webA and/or webB');
    await stopProcesses(runId, only);
  }
  else if (command === 'down') await down(runId);
  else if (command === 'snapshot') await snapshot(runId, rest[0] ?? 'manual');
  else throw new Error(`unknown command ${command}`);
} catch (error) {
  console.error(`[enc-iso] ${(error as Error).message}`);
  process.exit(1);
}
