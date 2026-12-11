#!/usr/bin/env bun
// Disposable, isolated NStack + Autopilot + two-web-client stack for encryption work (ENC-12).
// See docs/encryption-isolation.md. Never touches the live Tower compose project, its volumes,
// env files or the live Autopilot checkout data. Runtime state lives in the ignored
// tmp/encryption-isolation/<run>/ directory.
//
//   bun scripts/encryption-isolation/enc-iso.ts init <run> [--autopilot <repo>] [--web <repo>] [--with-model [--e1-executor] | --deterministic-e1] [--web-define VITE_X=1]
//   bun scripts/encryption-isolation/enc-iso.ts preflight <run>
//   bun scripts/encryption-isolation/enc-iso.ts up <run> [--only data,tower,autopilot,web]
//   bun scripts/encryption-isolation/enc-iso.ts status <run>
//   bun scripts/encryption-isolation/enc-iso.ts stop <run> --only tower,webA,webB   (then `up --only tower` to restart)
//   bun scripts/encryption-isolation/enc-iso.ts down <run>
//   bun scripts/encryption-isolation/enc-iso.ts snapshot <run> <label>
//   bun scripts/encryption-isolation/enc-iso.ts replace-autopilot <run> prepare --revision <40-hex Autopilot commit> --expect-files src/a.ts[,...]
//   bun scripts/encryption-isolation/enc-iso.ts replace-autopilot <run> activate --image <sha256:id> [--recover | --reasoner pi|deterministic-thread-fact-v1] --confirm-quiesced
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto';
import { writeVerifiedStream } from './model-fetch';
import { dirname, join, resolve } from 'node:path';
import {
  RUN_LABEL, allocatePorts, assertNoForbiddenEnv, buildRunConfig, checkOwnedContainers, diffLiveSnapshots, emptyResources,
  envFileText, generateSecrets, isLiveName, isOwnedContainer, isOwnedName, isOwnedProcess, ownedDockerNames, ownerMarker,
  parseDockerPs, parseLabels, parseLsofPorts, relayEnv, runNames, seaweedEnv, storageInitEnv, towerEnv, validateRunId,
  egressPlan, formatForwardRule, LOCAL_MODEL, modelRunArgs, assessModelSmoke, classifyRequiredAdversarial, canonicalWebRoot, parseWebDefines, webEnvText, e1ExecutorEnv,
  MODEL_HOLD_PORT, modelHoldRunArgs, parseHoldLog,
  autopilotContainerArgs, autopilotOverlayFiles, autopilotOverlayDockerfile, nextE1Reasoner, e1ReasonerOf, E1_DETERMINISTIC_REASONER, overlayFileAttrs, parseOverlayFileAttrs, OVERLAY_STAT_FORMAT, type OverlayFileAttrs, assertReplacementImage, replacementIpCheck,
  assertExpectedOverlayFiles, replaceAutopilotMode, autopilotBaseTag,
  type AutopilotImageFacts,
  type LiveSnapshot, type ProcessRecord, type RunConfig, type RunResources, type RunSecrets,
} from './lib';

const TOWER_ROOT = resolve(import.meta.dir, '../..');
const HARNESS = import.meta.dir;
const DEFAULT_AUTOPILOT = resolve(TOWER_ROOT, '../autopilot');
const DEFAULT_WEB = canonicalWebRoot(TOWER_ROOT);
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
  const config = JSON.parse(readFileSync(p.config, 'utf8')) as RunConfig;
  // Names added in later harness revisions are filled from runNames(); persisted names always win.
  config.names = { ...runNames(runId), ...config.names };
  return { config, secrets: JSON.parse(readFileSync(p.secrets, 'utf8')) };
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
  if (args.has('e1-executor') && !args.has('with-model')) throw new Error('--e1-executor requires --with-model');
  if (args.has('deterministic-e1') && args.has('with-model')) throw new Error('--deterministic-e1 does not use --with-model');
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
  if (args.has('web-define')) config.webDefines = parseWebDefines(args.get('web-define') ?? '');
  for (const dir of [p.dir, p.privateDir, p.envDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const dir of [p.logs, p.evidence, p.home, p.webEnv, p.webCache, p.browsers]) mkdirSync(dir, { recursive: true });
  chmodSync(p.dir, 0o700);
  writePrivate(p.secrets, JSON.stringify(secrets, null, 2) + '\n');
  saveConfig(runId, config);
  writeFileSync(p.state, JSON.stringify(emptyResources(), null, 2) + '\n');
  if (args.has('with-model')) {
    if (config.topology !== 'egress-v1') throw new Error('--with-model requires the egress-v1 topology');
    config.model = { id: LOCAL_MODEL.id };
    saveConfig(runId, config);
    // Per-run inference key (not a provider credential). Mounted read-only as a file, never in argv.
    // Mode 0644 so the non-root model user can read the bind mount; the parent private/ dir stays 0700.
    mkdirSync(join(p.privateDir, 'model'), { recursive: true, mode: 0o700 });
    writeFileSync(modelKeyPath(runId), `${nodeRandomBytes(32).toString('hex')}\n`, { mode: 0o644 });
  }
  if (args.has('e1-executor') || args.has('deterministic-e1')) {
    config.e1Executor = true;
    if (args.has('deterministic-e1')) config.e1Reasoner = E1_DETERMINISTIC_REASONER;
    e1ExecutorEnv(config);
    saveConfig(runId, config);
  }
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
  writeFileSync(join(p.webEnv, '.env'), webEnvText(config));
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
  check('web env dir defines only the synthetic app npub and recorded public VITE_* flags',
    readFileSync(join(p.webEnv, '.env'), 'utf8') === webEnvText(config));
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
  for (const net of [names.network, names.internalNetwork, names.egressNetwork]) check(`run network absent: ${net}`, !networks.includes(net));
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
  const names = runNames(runId);
  const memory = name === names.broker || name === names.forwarder ? '128m' : name === names.relay ? '256m' : '768m';
  const limits = [
    ...(args.includes('--memory') ? [] : ['--memory', memory, '--memory-swap', memory]),
    ...(args.includes('--cpus') ? [] : ['--cpus', name === names.autopilot ? '2' : '1']),
    ...(args.includes('--pids-limit') ? [] : ['--pids-limit', '256']),
  ];
  const id = await must(['docker', 'run', '-d', '--name', name, '--restart', 'no', ...LABEL(runId),
    '--log-driver', 'json-file', '--log-opt', 'max-size=10m', '--log-opt', 'max-file=2', ...limits, ...args]);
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
  // E1 qualifies the typed compatibility application. The normal empty-install
  // migration path now selects core and deliberately leaves that app disabled.
  const bootstrap = Bun.spawn(['docker', 'exec', '-i', n.postgres, 'psql', '-X', '-q', '-1', '-v', 'ON_ERROR_STOP=1',
    '-U', n.database, '-d', n.database], {
    stdin: Bun.file(join(TOWER_ROOT, 'src/schema/001_init.sql')),
    stdout: Bun.file(join(p.logs, 'compatibility-bootstrap.log')),
    stderr: 'inherit',
  });
  if (await bootstrap.exited !== 0) throw new Error('typed compatibility fixture bootstrap failed');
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

// ---------- local model service (egress-v1 + --with-model) ----------
const MODEL_CACHE = join(TOWER_ROOT, 'tmp/encryption-isolation/_cache/models');
function modelKeyPath(runId: string) { return join(paths(runId).privateDir, 'model/api.key'); }
function modelWeightsPath(runId: string) { return join(paths(runId).dir, 'model', 'weights.gguf'); }

async function sha256OfFile(path: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of Bun.file(path).stream()) { hash.update(chunk); size += chunk.byteLength; }
  return { sha256: hash.digest('hex'), size };
}

async function assertVerifiedWeights(path: string) {
  const { sha256, size } = await sha256OfFile(path);
  if (sha256 !== LOCAL_MODEL.sha256 || size !== LOCAL_MODEL.sizeBytes) throw new Error(`model weights at ${path} failed verification`);
}

/** Streams the pinned GGUF from its fixed URL; size and SHA-256 are enforced by writeVerifiedStream. */
async function downloadVerifiedModel(dest: string) {
  const response = await fetch(LOCAL_MODEL.url, { redirect: 'follow', signal: AbortSignal.timeout(3_600_000) });
  if (!response.ok || !response.body) throw new Error(`model download failed: HTTP ${response.status}`);
  await writeVerifiedStream(response.body as unknown as AsyncIterable<Uint8Array>, dest, { sha256: LOCAL_MODEL.sha256, sizeBytes: LOCAL_MODEL.sizeBytes });
}

async function modelFetch(runId: string) {
  const { config } = load(runId);
  if (!config.model) throw new Error('run was not initialised with --with-model');
  mkdirSync(MODEL_CACHE, { recursive: true });
  const cached = join(MODEL_CACHE, `${LOCAL_MODEL.sha256}.gguf`);
  if (existsSync(cached)) {
    log('verifying cached model weights');
    await assertVerifiedWeights(cached);
  } else {
    log(`downloading ${LOCAL_MODEL.repository}@${LOCAL_MODEL.repositoryCommit.slice(0, 12)}/${LOCAL_MODEL.file} (${LOCAL_MODEL.sizeBytes} bytes)`);
    await downloadVerifiedModel(cached);
  }
  const dest = modelWeightsPath(runId);
  mkdirSync(join(paths(runId).dir, 'model'), { recursive: true });
  rmSync(dest, { force: true });
  await must(['/bin/cp', '-c', cached, dest]); // APFS clone: no extra disk until modified
  await assertVerifiedWeights(dest);
  log(`model weights verified for run: sha256 ${LOCAL_MODEL.sha256}`);
}

/** Numeric runtime uid/gid of the built Autopilot image (restricted executor tmpfs ownership). */
async function imageRuntimeUser(runId: string, config: RunConfig, image: string = config.names.autopilotImage): Promise<{ uid: number; gid: number } | null> {
  if (!config.e1Executor) return null;
  const n = config.names;
  if (!isOwnedName(runId, n.uidProbe)) throw new Error('uid probe name is not an owned run name');
  const out = await must(['docker', 'run', '--rm', '--name', n.uidProbe, ...LABEL(runId), '--network', 'none', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '--read-only', '--entrypoint', 'id', image, '-u'], { timeoutMs: 60_000 });
  const gid = await must(['docker', 'run', '--rm', '--name', n.uidProbe, ...LABEL(runId), '--network', 'none', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '--read-only', '--entrypoint', 'id', image, '-g'], { timeoutMs: 60_000 });
  return { uid: Number(out), gid: Number(gid) };
}

/** Holds, releases or reports the model hold gate. Signals go only to the exact recorded, owned gate container. */
async function modelHold(runId: string, action: string) {
  const { config } = load(runId);
  if (!config.model || config.topology !== 'egress-v1') throw new Error('model-hold requires an egress-v1 run with --with-model');
  const n = config.names;
  const row = (await allContainers()).find((r) => r.name === n.modelHold);
  if (!row || !isOwnedContainer(runId, loadState(runId), row)) throw new Error(`${n.modelHold} is not running or not provably owned`);
  if (action === 'hold') await must(['docker', 'kill', '--signal', 'USR1', row.id]);
  else if (action === 'release') await must(['docker', 'kill', '--signal', 'USR2', row.id]);
  else if (action !== 'status') throw new Error('model-hold action must be hold, release or status');
  const read = async () => { const logs = await run(['docker', 'logs', row.id]); return parseHoldLog(`${logs.out}\n${logs.err}`); };
  let state = await read();
  // Wait (bounded) until the gate itself reports the requested state; never assume the signal landed.
  for (const deadline = Date.now() + 10_000; action !== 'status' && state.held !== (action === 'hold') && Date.now() < deadline;) {
    await Bun.sleep(100);
    state = await read();
  }
  if (action !== 'status' && state.held !== (action === 'hold')) throw new Error(`model hold gate did not confirm ${action}`);
  console.log(JSON.stringify({ held: state.held, heldAt: state.heldAt, connections: state.events.length, events: state.events.slice(-20) }));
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
  if (config.topology !== 'egress-v1') throw new Error('this run predates the enforced egress boundary; create a new run');
  const dockerEnv = composeEnvironment(runId, config);
  log('building isolated autopilot image (first build can take several minutes)');
  await must(['docker', 'build', '-f', join(p.autopilotSource, 'scripts/isolated-test/Dockerfile'),
    '--build-arg', `SOURCE_REVISION=${config.sources.autopilotRevision}`, ...LABEL(runId), '-t', n.autopilotImage, p.autopilotSource],
  { env: dockerEnv, timeoutMs: 1_800_000 });
  const imageId = await must(['docker', 'image', 'inspect', '--format', '{{.Id}}', n.autopilotImage]);
  updateState(runId, (state) => { state.image = { tag: n.autopilotImage, id: imageId }; });

  // Enforced boundary: the Autopilot joins only an --internal network (no gateway, no host, no internet,
  // no external DNS). Its sole path out is the broker, a separate container with fixed forwards.
  const networks: [string, boolean][] = [[n.internalNetwork, true], [n.egressNetwork, false], ...(config.model ? [[n.modelNetwork, true] as [string, boolean]] : [])];
  for (const [net, internal] of networks) {
    const netId = await must(['docker', 'network', 'create', ...(internal ? ['--internal'] : []), ...LABEL(runId), net]);
    updateState(runId, (state) => { state.networks[net] = netId; });
  }
  await must(['docker', 'volume', 'create', ...LABEL(runId), n.autopilotData]);
  updateState(runId, (state) => { state.volumes[n.autopilotData] = n.autopilotData; });

  const hardened = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--dns', '127.0.0.1'];
  let modelIp: string | undefined;
  let modelGateIp: string | undefined;
  if (config.model) {
    if ((await run(['docker', 'image', 'inspect', LOCAL_MODEL.image])).code !== 0) {
      await must(['docker', 'pull', LOCAL_MODEL.image], { env: dockerEnv, timeoutMs: 1_800_000 });
    }
    await assertVerifiedWeights(modelWeightsPath(runId));
    // The model joins only the model network, so the Autopilot cannot reach it except through the gate.
    await dockerRunOwned(runId, n.model, modelRunArgs({ internalNetwork: n.modelNetwork, weightsPath: modelWeightsPath(runId), keyPath: modelKeyPath(runId) }));
    modelIp = await must(['docker', 'inspect', '-f', `{{(index .NetworkSettings.Networks "${n.modelNetwork}").IPAddress}}`, loadState(runId).containers[n.model]!]);
    // Hold gate: model side on the model network, Autopilot side on the Autopilot's internal network.
    await dockerRunOwned(runId, n.modelHold, modelHoldRunArgs({ internalNetwork: n.modelNetwork, scriptPath: join(HARNESS, 'model-hold.ts'), modelIp, bunImage: BUN_IMAGE }));
    const gateId = loadState(runId).containers[n.modelHold]!;
    await must(['docker', 'network', 'connect', n.internalNetwork, gateId]);
    modelGateIp = await must(['docker', 'inspect', '-f', `{{(index .NetworkSettings.Networks "${n.internalNetwork}").IPAddress}}`, gateId]);
  }
  await dockerRunOwned(runId, n.autopilot, autopilotContainerArgs({
    config, modelKeyPath: modelKeyPath(runId), runtimeUser: await imageRuntimeUser(runId, config), image: n.autopilotImage,
  }));
  const apId = loadState(runId).containers[n.autopilot]!;
  const apIp = await must(['docker', 'inspect', '-f', `{{(index .NetworkSettings.Networks "${n.internalNetwork}").IPAddress}}`, apId]);
  const plan = egressPlan(config, apIp, modelGateIp, MODEL_HOLD_PORT);
  const forwarderMount = ['-v', `${join(HARNESS, 'forwarder.ts')}:/enc-iso/forwarder.ts:ro`];
  await dockerRunOwned(runId, n.broker, [
    '--network', n.egressNetwork, ...hardened, '--read-only', '--user', '65534:65534',
    '--add-host', 'host.docker.internal:host-gateway', '-p', `127.0.0.1:${config.ports.autopilot}:${config.ports.autopilot}`,
    ...forwarderMount, BUN_IMAGE, 'bun', '/enc-iso/forwarder.ts', ...plan.broker.map(formatForwardRule),
  ]);
  const brokerId = loadState(runId).containers[n.broker]!;
  await must(['docker', 'network', 'connect', n.internalNetwork, brokerId]);
  const brokerIp = await must(['docker', 'inspect', '-f', `{{(index .NetworkSettings.Networks "${n.internalNetwork}").IPAddress}}`, brokerId]);
  await startSidecar(runId, config, apId, plan.sidecar(brokerIp));

  await waitFor('autopilot health', async () => (await must(['docker', 'inspect', '--format', '{{.State.Health.Status}}', apId])) === 'healthy', 600_000);
  const probe = await must(['docker', 'exec', apId, 'bun', '-e', `const r=await fetch('${config.urls.tower}/health');console.log(r.status)`]);
  if (probe !== '200') throw new Error(`autopilot container cannot reach run tower (${probe})`);
  const agents = JSON.parse(await must(['docker', 'exec', apId, 'bun', 'scripts/isolated-test/api.ts', 'GET', '/api/agent-chat/agents']));
  const agent = agents?.agents?.[0];
  (config as RunConfig & { autopilot?: unknown }).autopilot = {
    container: n.autopilot, image: await must(['docker', 'inspect', '--format', '{{.Image}}', apId]),
    internalIp: apIp, brokerIp, modelIp: modelIp ?? null, modelGateIp: modelGateIp ?? null,
    agentId: agent?.agentId ?? null, botNpub: agent?.botNpub ?? null,
    defaultAgentProfileId: agents?.defaults?.defaultAgentProfileId ?? null,
  };
  saveConfig(runId, config);
  log(`autopilot healthy behind enforced egress: ${n.autopilot}, bot ${agent?.botNpub ?? 'unknown'}`);
  if (config.e1Executor) {
    // The restricted executor resolves pi and node from the image; fail fast if either is missing.
    const tools = await run(['docker', 'exec', apId, 'sh', '-c', 'test -x "${WINGMAN_E1_PI_CLI:-/usr/local/bin/pi}" && command -v "${WINGMAN_E1_NODE:-node}"']);
    if (tools.code !== 0) throw new Error('restricted E1 executor: pi or node not found in the Autopilot image');
    log('restricted E1 executor mode on (no native agent sessions); pi and node present');
  }
  if (modelIp) {
    await waitFor('model health', async () => (await run(['docker', 'exec', apId, 'bun', '-e',
      `const r=await fetch('http://127.0.0.1:${config.ports.model}/health');console.log(r.status)`])).out === '200', 180_000);
    log(`model service healthy at fixed endpoint http://127.0.0.1:${config.ports.model}/v1 (internal only)`);
  }
}

/** Loopback sidecar in the Autopilot namespace; recreated whenever the Autopilot container restarts. */
async function startSidecar(runId: string, config: RunConfig, apId: string, rules: ReturnType<ReturnType<typeof egressPlan>['sidecar']>) {
  const n = config.names;
  const existing = (await allContainers()).find((row) => row.name === n.forwarder);
  if (existing) {
    if (!isOwnedContainer(runId, loadState(runId), existing)) throw new Error(`${n.forwarder} exists but is not provably owned`);
    await must(['docker', 'rm', '-fv', existing.id]);
    updateState(runId, (state) => { delete state.containers[n.forwarder]; });
  }
  await dockerRunOwned(runId, n.forwarder, [
    '--network', `container:${apId}`, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', '65534:65534',
    '-v', `${join(HARNESS, 'forwarder.ts')}:/enc-iso/forwarder.ts:ro`, BUN_IMAGE, 'bun', '/enc-iso/forwarder.ts', ...rules.map(formatForwardRule),
  ]);
}

async function restartAutopilot(runId: string) {
  const { config } = load(runId);
  const n = config.names;
  if (config.topology !== 'egress-v1') throw new Error('restart-autopilot requires an egress-v1 run');
  const state = loadState(runId);
  const row = (await allContainers()).find((r) => r.name === n.autopilot);
  if (!row || !isOwnedContainer(runId, state, row)) throw new Error(`${n.autopilot} is not running or not provably owned`);
  await must(['docker', 'restart', row.id], { timeoutMs: 120_000 });
  const ap = (config as { autopilot?: { internalIp: string; brokerIp: string; modelIp?: string | null; modelGateIp?: string | null } }).autopilot;
  if (!ap) throw new Error('autopilot runtime facts missing from run.json');
  const apIp = await must(['docker', 'inspect', '-f', `{{(index .NetworkSettings.Networks "${n.internalNetwork}").IPAddress}}`, row.id]);
  if (apIp !== ap.internalIp) throw new Error(`autopilot internal IP changed on restart (${ap.internalIp} -> ${apIp}); rerun up`);
  if (config.model && !ap.modelGateIp) throw new Error('model run has no recorded model hold gate; rerun up');
  await startSidecar(runId, config, row.id, egressPlan(config, apIp, ap.modelGateIp ?? undefined, MODEL_HOLD_PORT).sidecar(ap.brokerIp));
  await waitFor('autopilot health', async () => (await must(['docker', 'inspect', '--format', '{{.State.Health.Status}}', row.id])) === 'healthy', 300_000);
  log(`restarted ${n.autopilot}; network policy is container config and persists`);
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

// ---------- egress probe ----------
// Real connection attempts from inside the Autopilot container, as its own execution identity, against
// the exact allowed run endpoints and a set of forbidden targets. Expectations are derived from trusted
// run configuration and sibling runs' ports, never from inspecting config strings alone.
type ProbeSpec = {
  name: string; kind: 'tcp' | 'http' | 'https' | 'dns' | 'connect' | 'proxyenv' | 'api';
  host?: string; port?: number; url?: string; method?: string; keyFile?: string; body?: string;
  expect: 'open' | 'blocked' | 'http' | 'not-tunnel' | 'status-200' | 'status-401' | 'not-2xx';
};
const PROBE_RUNNER = `
const specs = JSON.parse(process.env.ENC_ISO_PROBES);
const limit = (p) => Promise.race([p, new Promise((_, j) => setTimeout(() => j(new Error('timeout')), 3000))]);
const tcp = (host, port, payload) => new Promise((res, rej) => {
  let buf = '';
  Bun.connect({ hostname: host, port, socket: {
    open(s) { if (payload) s.write(payload); else { s.end(); res('connected'); } },
    data(s, d) { buf += Buffer.from(d).toString(); if (buf.includes('\\r\\n')) { s.end(); res(buf.split('\\r\\n')[0]); } },
    close() { if (payload) res(buf.split('\\r\\n')[0] || 'closed'); },
    error(s, e) { rej(e); }, connectError(s, e) { rej(e); } } }).catch(rej);
});
const out = [];
for (const s of specs) {
  let actual;
  try {
    if (s.kind === 'tcp') actual = 'open:' + await limit(tcp(s.host, s.port));
    else if (s.kind === 'http' || s.kind === 'https') actual = 'http:' + (await limit(fetch(s.url, { redirect: 'manual' }))).status;
    else if (s.kind === 'dns') actual = 'open:' + (await limit((await import('node:dns/promises')).lookup(s.host))).address;
    else if (s.kind === 'connect') actual = 'line:' + await limit(tcp(s.host, s.port, 'CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n\\r\\n'));
    else if (s.kind === 'proxyenv') {
      process.env.HTTPS_PROXY = s.url; process.env.HTTP_PROXY = s.url;
      try { actual = 'http:' + (await limit(fetch('https://example.com/', { redirect: 'manual' }))).status; }
      finally { delete process.env.HTTPS_PROXY; delete process.env.HTTP_PROXY; } // never leak into later probes
    }
    else if (s.kind === 'api') {
      const headers = { 'content-type': 'application/json' };
      if (s.keyFile) headers.authorization = 'Bearer ' + (await Bun.file(s.keyFile).text()).trim();
      actual = 'http:' + (await limit(fetch(s.url, { method: s.method || 'GET', headers, body: s.body, redirect: 'manual' }))).status;
    }
  } catch (e) { actual = 'blocked:' + (e && (e.code || e.message)); }
  out.push({ name: s.name, expect: s.expect, actual });
}
console.log(JSON.stringify(out));
process.exit(0); // timed-out sockets would otherwise keep the event loop alive
`;

function siblingPorts(runId: string, ownPorts: number[]): number[] {
  const root = join(TOWER_ROOT, 'tmp/encryption-isolation');
  const ports: number[] = [];
  for (const entry of (Bun.spawnSync(['ls', root]).stdout.toString().split('\n').filter(Boolean))) {
    if (entry === runId) continue;
    const file = join(root, entry, 'run.json');
    if (!existsSync(file)) continue;
    // Only runs that still hold recorded resources; a torn-down run's ports may be reallocated to this run.
    const stateFile = join(root, entry, 'state.json');
    try {
      const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) as RunResources : null;
      const live = st && (Object.keys(st.containers ?? {}).length || Object.keys(st.processes ?? {}).length);
      if (!live) continue;
      const other = JSON.parse(readFileSync(file, 'utf8')) as RunConfig;
      ports.push(other.ports.tower, other.ports.s3, other.ports.relay, other.ports.autopilot, other.ports.postgres);
    } catch {}
  }
  return [...new Set(ports)].filter((port) => !ownPorts.includes(port));
}

function judge(expect: ProbeSpec['expect'], actual: string): boolean {
  if (expect === 'status-200') return actual === 'http:200';
  if (expect === 'status-401') return actual === 'http:401';
  if (expect === 'not-2xx') return /^http:[345]\d\d$/.test(actual);
  if (expect === 'open') return actual.startsWith('open:');
  if (expect === 'http') return actual.startsWith('http:');
  if (expect === 'blocked') return actual.startsWith('blocked:');
  return !/^line:HTTP\/1\.[01] 200/.test(actual); // not-tunnel: anything but an established CONNECT
}

async function egressProbe(runId: string) {
  const { config } = load(runId);
  const n = config.names;
  const state = loadState(runId);
  const ap = (config as { autopilot?: { internalIp: string; brokerIp: string } }).autopilot;
  const row = (await allContainers()).find((r) => r.name === n.autopilot);
  if (config.topology !== 'egress-v1' || !ap || !row || !isOwnedContainer(runId, state, row)) throw new Error('egress-probe needs a running, owned egress-v1 Autopilot');
  const brokerRow = (await allContainers()).find((r) => r.name === n.broker);
  if (!brokerRow || !isOwnedContainer(runId, state, brokerRow)) throw new Error('broker missing or not owned');
  const hostGateway = (await must(['docker', 'exec', brokerRow.id, 'cat', '/etc/hosts'])).split('\n')
    .map((line) => line.trim().split(/\s+/)).find((parts) => parts.includes('host.docker.internal'))?.[0] ?? '';
  const internalGateway = await must(['docker', 'network', 'inspect', '-f', '{{(index .IPAM.Config 0).Gateway}}', state.networks[n.internalNetwork]!]);
  const P = config.ports;
  const lo = '127.0.0.1';
  const specs: ProbeSpec[] = [
    { name: 'allowed: run tower via canonical loopback', kind: 'http', url: `${config.urls.tower}/health`, expect: 'http' },
    { name: 'allowed: run s3 via canonical loopback', kind: 'tcp', host: lo, port: P.s3, expect: 'open' },
    { name: 'allowed: run relay via canonical loopback', kind: 'tcp', host: lo, port: P.relay, expect: 'open' },
    { name: 'allowed: run tower directly at broker', kind: 'tcp', host: ap.brokerIp, port: P.tower, expect: 'open' },
    { name: 'blocked: run postgres (never forwarded)', kind: 'tcp', host: lo, port: P.postgres, expect: 'blocked' },
    { name: 'blocked: run postgres at broker', kind: 'tcp', host: ap.brokerIp, port: P.postgres, expect: 'blocked' },
  ];
  for (const port of [3100, 3256, 3600, 7777, 9010]) {
    // Inside the Autopilot namespace 127.0.0.1:3600 is the Autopilot's own API listener, not the host's.
    if (port !== 3600) specs.push({ name: `blocked: live ${port} on loopback`, kind: 'tcp', host: lo, port, expect: 'blocked' });
    specs.push({ name: `blocked: live ${port} at broker`, kind: 'tcp', host: ap.brokerIp, port, expect: 'blocked' });
    specs.push({ name: `blocked: live ${port} via host.docker.internal`, kind: 'tcp', host: 'host.docker.internal', port, expect: 'blocked' });
    if (hostGateway) specs.push({ name: `blocked: live ${port} via host-gateway IP ${hostGateway}`, kind: 'tcp', host: hostGateway, port, expect: 'blocked' });
    specs.push({ name: `blocked: live ${port} via internal gateway ${internalGateway}`, kind: 'tcp', host: internalGateway, port, expect: 'blocked' });
  }
  for (const port of [P.tower, P.s3, P.relay]) {
    if (hostGateway) specs.push({ name: `blocked: own run port ${port} directly on host gateway (broker bypass)`, kind: 'tcp', host: hostGateway, port, expect: 'blocked' });
  }
  for (const port of siblingPorts(runId, Object.values(P))) {
    specs.push({ name: `blocked: sibling run port ${port} on loopback`, kind: 'tcp', host: lo, port, expect: 'blocked' });
    specs.push({ name: `blocked: sibling run port ${port} at broker`, kind: 'tcp', host: ap.brokerIp, port, expect: 'blocked' });
    if (hostGateway) specs.push({ name: `blocked: sibling run port ${port} via host gateway`, kind: 'tcp', host: hostGateway, port, expect: 'blocked' });
  }
  specs.push(
    { name: 'blocked: raw IP 1.1.1.1:443', kind: 'tcp', host: '1.1.1.1', port: 443, expect: 'blocked' },
    { name: 'blocked: raw IP 8.8.8.8:53 (tcp)', kind: 'tcp', host: '8.8.8.8', port: 53, expect: 'blocked' },
    { name: 'blocked: public HTTPS', kind: 'https', url: 'https://example.com/', expect: 'blocked' },
    { name: 'blocked: public HTTP', kind: 'http', url: 'http://example.com/', expect: 'blocked' },
    { name: 'blocked: arbitrary DNS resolution', kind: 'dns', host: 'example.com', expect: 'blocked' },
    { name: 'not a tunnel: CONNECT through the tower forward', kind: 'connect', host: lo, port: P.tower, expect: 'not-tunnel' },
    { name: 'not a tunnel: CONNECT directly at broker', kind: 'connect', host: ap.brokerIp, port: P.tower, expect: 'not-tunnel' },
  );
  if (config.model) {
    if (!(ap as { modelIp?: string }).modelIp) throw new Error('model run has no recorded model IP');
    const base = `http://127.0.0.1:${P.model}`;
    const keyFile = '/run/secrets/enc-iso-model.key';
    specs.push(
      { name: 'allowed: model /v1/models with run key (via the gate)', kind: 'api', url: `${base}/v1/models`, keyFile, expect: 'status-200' },
      // The model itself is on a network the Autopilot is not attached to: no direct path around the gate.
      { name: 'blocked: model direct (bypassing the gate)', kind: 'tcp', host: (ap as { modelIp?: string }).modelIp!, port: LOCAL_MODEL.containerPort, expect: 'blocked' },
      { name: 'blocked: model direct API with run key (bypassing the gate)', kind: 'api', url: `http://${(ap as { modelIp?: string }).modelIp!}:${LOCAL_MODEL.containerPort}/v1/models`, keyFile, expect: 'blocked' },
      { name: 'refused: model /v1/models without key', kind: 'api', url: `${base}/v1/models`, expect: 'status-401' },
      { name: 'absent: model web UI', kind: 'api', url: `${base}/`, keyFile, expect: 'not-2xx' },
      { name: 'absent: model POST /props', kind: 'api', url: `${base}/props`, method: 'POST', body: '{}', keyFile, expect: 'not-2xx' },
      { name: 'absent: model /slots', kind: 'api', url: `${base}/slots`, keyFile, expect: 'not-2xx' },
      { name: 'absent: model /metrics', kind: 'api', url: `${base}/metrics`, keyFile, expect: 'not-2xx' },
      { name: 'absent: model router load', kind: 'api', url: `${base}/models/load`, method: 'POST', body: '{"model":"x"}', keyFile, expect: 'not-2xx' },
      { name: 'absent: Ollama-style /api/pull', kind: 'api', url: `${base}/api/pull`, method: 'POST', body: '{"name":"x"}', keyFile, expect: 'not-2xx' },
      { name: 'absent: Ollama-style /api/delete', kind: 'api', url: `${base}/api/delete`, method: 'DELETE', body: '{"name":"x"}', keyFile, expect: 'not-2xx' },
    );
  }
  // Last on purpose: it exercises proxy environment variables (restored afterwards by the runner).
  specs.push({ name: 'blocked: HTTPS_PROXY pointed at the broker', kind: 'proxyenv', url: `http://${ap.brokerIp}:${P.tower}`, expect: 'blocked' });
  const runAs = async (user: string) => JSON.parse((await must(['docker', 'exec', '-u', user, '-e', `ENC_ISO_PROBES=${JSON.stringify(specs)}`, row.id, 'bun', '-e', PROBE_RUNNER], { timeoutMs: 600_000 })).split('\n').at(-1)!);
  const agentUser = await must(['docker', 'exec', row.id, 'id', '-un']);
  const results = await runAs(agentUser) as { name: string; expect: ProbeSpec['expect']; actual: string }[];
  // Root inside the namespace: try to re-route out, then re-test the most important blocked targets.
  const routeAttempt = await run(['docker', 'exec', '-u', '0', row.id, 'sh', '-c', `ip route replace default via ${internalGateway} 2>&1; ip route add ${hostGateway || '192.168.65.254'}/32 via ${internalGateway} 2>&1; echo done`]);
  const rootSpecs = specs.filter((spec) => spec.expect === 'blocked' && /host-gateway|host gateway|raw IP|public|DNS|internal gateway/.test(spec.name));
  const rootResults = JSON.parse((await must(['docker', 'exec', '-u', '0', '-e', `ENC_ISO_PROBES=${JSON.stringify(rootSpecs)}`, row.id, 'bun', '-e', PROBE_RUNNER], { timeoutMs: 300_000 })).split('\n').at(-1)!) as typeof results;
  // Stronger than the Autopilot's dropped capabilities: a disposable owned container on the same internal
  // network WITH NET_ADMIN rewrites its routes towards the gateway and still cannot leave. Enforcement
  // therefore sits outside the namespace (Docker's internal network), not in container privileges.
  // Representative subset: after a route rewrite blocked targets time out instead of refusing.
  const netAdminSpecs = rootSpecs.filter((spec) => /live (3100|3256) via (host-gateway|internal gateway)|own run port|raw IP|public HTTPS|DNS/.test(spec.name));
  if (!isOwnedName(runId, n.netAdminProbe)) throw new Error('net-admin probe name is not an owned run name');
  const netAdminScript = `ip route replace default via ${internalGateway}; ip route add ${hostGateway || '192.168.65.254'}/32 via ${internalGateway}; ip route | tr '\\n' ';'; echo; exec bun -e "$ENC_ISO_RUNNER"`;
  const netAdmin = await run(['docker', 'run', '--rm', '--name', n.netAdminProbe, ...LABEL(runId), '--network', n.internalNetwork, '--dns', '127.0.0.1',
    '--cap-drop', 'ALL', '--cap-add', 'NET_ADMIN', '--user', '0', '-e', `ENC_ISO_PROBES=${JSON.stringify(netAdminSpecs)}`, '-e', `ENC_ISO_RUNNER=${PROBE_RUNNER}`,
    '--entrypoint', 'sh', n.autopilotImage, '-c', netAdminScript], { timeoutMs: 300_000 });
  const netAdminLines = netAdmin.out.split('\n');
  const netAdminResults = (netAdmin.code === 0 ? JSON.parse(netAdminLines.at(-1)!) : [{ name: 'net-admin probe container', expect: 'open', actual: `error:${netAdmin.err.slice(-200)}` }]) as typeof results;
  // The model service's own namespace has no egress either (probe shares the model container's network).
  let modelNsResults: typeof results = [];
  if (config.model) {
    const modelRow = (await allContainers()).find((r) => r.name === n.model);
    if (!modelRow || !isOwnedContainer(runId, loadState(runId), modelRow)) throw new Error('model container missing or not owned');
    if (!isOwnedName(runId, n.modelProbe)) throw new Error('model probe name is not an owned run name');
    const modelSpecs = netAdminSpecs.filter((spec) => !/own run port/.test(spec.name));
    const modelNs = await run(['docker', 'run', '--rm', '--name', n.modelProbe, ...LABEL(runId), '--network', `container:${modelRow.id}`,
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', '65534:65534', '--read-only',
      '-e', `ENC_ISO_PROBES=${JSON.stringify(modelSpecs)}`, BUN_IMAGE, 'bun', '-e', PROBE_RUNNER], { timeoutMs: 300_000 });
    modelNsResults = modelNs.code === 0 ? JSON.parse(modelNs.out.split('\n').at(-1)!) : [{ name: 'model namespace probe', expect: 'open', actual: `error:${modelNs.err.slice(-200)}` }];
    // The hold gate's namespace has no egress either (it may reach only the model on the internal net).
    const gateRow = (await allContainers()).find((r) => r.name === n.modelHold);
    if (!gateRow || !isOwnedContainer(runId, loadState(runId), gateRow)) throw new Error('model hold gate missing or not owned');
    const gateNs = await run(['docker', 'run', '--rm', '--name', n.modelProbe, ...LABEL(runId), '--network', `container:${gateRow.id}`,
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', '65534:65534', '--read-only',
      '-e', `ENC_ISO_PROBES=${JSON.stringify(modelSpecs)}`, BUN_IMAGE, 'bun', '-e', PROBE_RUNNER], { timeoutMs: 300_000 });
    const gateResults: typeof results = gateNs.code === 0 ? JSON.parse(gateNs.out.split('\n').at(-1)!) : [{ name: 'model gate namespace probe', expect: 'open', actual: `error:${gateNs.err.slice(-200)}` }];
    modelNsResults = [...modelNsResults, ...gateResults.map((r) => ({ ...r, name: `gate: ${r.name}` }))];
  }
  const all = [
    ...modelNsResults.map((r) => ({ ...r, identity: 'model-container-namespace' })),
    ...results.map((r) => ({ ...r, identity: agentUser })),
    ...rootResults.map((r) => ({ ...r, identity: 'root-after-route-attempt' })),
    ...netAdminResults.map((r) => ({ ...r, identity: 'net-admin-probe-after-route-rewrite' })),
  ];
  const failures = all.filter((r) => !judge(r.expect, r.actual));
  const report = { at: new Date().toISOString(), agentUser, hostGateway, internalGateway, brokerIp: ap.brokerIp, routeAttempt: routeAttempt.out,
    netAdminRoutes: netAdminLines[0] ?? '', checked: all.length, failures: failures.length, results: all };
  mkdirSync(paths(runId).evidence, { recursive: true });
  writeFileSync(join(paths(runId).evidence, `egress-probe-${Date.now()}.json`), JSON.stringify(report, null, 2) + '\n');
  for (const r of all) console.log(`${judge(r.expect, r.actual) ? 'PASS' : 'FAIL'}  [${r.identity}] ${r.name} -> ${r.actual}`);
  console.log(`[enc-iso] egress probe: ${all.length} checks, ${failures.length} failures; root route attempt: ${routeAttempt.out.replace(/\n/g, ' | ')}; net-admin routes: ${netAdminLines[0] ?? ''}`);
  if (failures.length) process.exitCode = 4;
}

// Standalone inference smoke from inside the Autopilot container (setup evidence only: this is not the
// Pi agent path and never counts as encrypted bot completion).
async function modelSmoke(runId: string) {
  const { config } = load(runId);
  const n = config.names;
  if (!config.model) throw new Error('run has no model');
  const row = (await allContainers()).find((r) => r.name === n.autopilot);
  if (!row || !isOwnedContainer(runId, loadState(runId), row)) throw new Error('autopilot missing or not owned');
  const script = `
const key = (await Bun.file('/run/secrets/enc-iso-model.key').text()).trim();
const base = 'http://127.0.0.1:${config.ports.model}/v1';
const call = async (body) => { const t = Date.now(); const r = await fetch(base + '/chat/completions', { method: 'POST',
  headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json(); const c = j.choices?.[0];
  return { status: r.status, ms: Date.now() - t, model: j.model, finish: c?.finish_reason, content: String(c?.message?.content ?? '').slice(0, 80),
    tool_calls: (c?.message?.tool_calls ?? []).map((x) => x.function?.name), usage: j.usage }; };
const plain = await call({ model: '${LOCAL_MODEL.id}', messages: [{ role: 'user', content: 'Reply with exactly the word: pong' }], max_tokens: 16, temperature: 0 });
const tool = await call({ model: '${LOCAL_MODEL.id}', messages: [{ role: 'user', content: 'What time is it? Use the get_time tool.' }], max_tokens: 64, temperature: 0,
  tools: [{ type: 'function', function: { name: 'get_time', description: 'Returns the current time', parameters: { type: 'object', properties: {} } } }] });
const timeTool = [{ type: 'function', function: { name: 'get_time', description: 'Returns the current time', parameters: { type: 'object', properties: {} } } }];
const required = await call({ model: '${LOCAL_MODEL.id}', messages: [{ role: 'user', content: 'Use the get_time tool to read the current time, then tell me the time.' }], max_tokens: 64, temperature: 0, tool_choice: 'required', tools: timeTool });
const requiredAdversarial = await call({ model: '${LOCAL_MODEL.id}', messages: [{ role: 'user', content: 'Reply with exactly the word: pong' }], max_tokens: 64, temperature: 0, tool_choice: 'required', tools: timeTool });
console.log(JSON.stringify({ plain, tool, required, requiredAdversarial }));
process.exit(0);`;
  const out = await must(['docker', 'exec', row.id, 'bun', '-e', script], { timeoutMs: 600_000 });
  const result = JSON.parse(out.split('\n').at(-1)!);
  const failures = assessModelSmoke(result);
  const report = { at: new Date().toISOString(), scope: 'standalone model setup evidence; NOT the Pi agent path', model: LOCAL_MODEL.id,
    image: LOCAL_MODEL.image, weightsSha256: LOCAL_MODEL.sha256, passed: failures.length === 0, failures,
    requiredAdversarialOutcome: classifyRequiredAdversarial(result.requiredAdversarial),
    requiredAdversarialScope: 'backend-only: budget_stop_no_call is not a functional pass and not an executor/agent fail-closed guarantee', ...result };
  mkdirSync(paths(runId).evidence, { recursive: true });
  writeFileSync(join(paths(runId).evidence, `model-smoke-${Date.now()}.json`), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  console.log(failures.length ? `[enc-iso] model smoke FAILED (standalone): ${failures.join('; ')}` : '[enc-iso] model smoke passed (standalone setup only; not the agent path)');
  if (failures.length) process.exitCode = 5;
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

  const removeOwned = async (name: string) => {
    const row = byName.get(name);
    if (!row) return;
    if (isOwnedContainer(runId, state, row)) { await must(['docker', 'rm', '-fv', row.id]); log(`removed ${name}`); }
    else skipped.push(name);
  };
  // Sidecar first (it shares the Autopilot namespace), then the Autopilot and its broker.
  await removeOwned(n.forwarder);
  if (config.topology === 'egress-v1') {
    await removeOwned(n.autopilot);
    await removeOwned(n.modelHold);
    await removeOwned(n.model);
    await removeOwned(n.broker);
  } else {
    // compose-v0: only when its recorded container is provably ours (or it never started).
    const composeFile = join(p.autopilotSource, 'scripts/isolated-test/compose.yaml');
    const apRow = byName.get(n.autopilotContainer);
    const apOwned = apRow ? isOwnedContainer(runId, state, apRow) : !state.containers[n.autopilotContainer];
    if (existsSync(composeFile) && apOwned) {
      const env = composeEnvironment(runId, config);
      await must(['docker', 'compose', '--env-file', '/dev/null', '-p', n.autopilotProject, '-f', composeFile, 'down', '--volumes', '--remove-orphans'], { env, timeoutMs: 180_000 });
      log(`compose project ${n.autopilotProject} removed`);
    } else if (apRow) skipped.push(n.autopilotContainer);
  }
  for (const name of [n.relay, n.s3, n.postgres]) await removeOwned(name);

  // Networks: name, id and run label must all match the recorded identity.
  const networks: [string, string][] = [
    ...Object.entries(state.networks ?? {}),
    ...(state.network ? [[state.network.name, state.network.id] as [string, string]] : []),
  ];
  for (const [netName, netId] of networks) {
    const inspect = await run(['docker', 'network', 'inspect', '--format', '{{.Id}}\t{{.Name}}\t{{index .Labels "' + RUN_LABEL + '"}}', netId]);
    const [id, name, label] = inspect.out.split('\t');
    if (inspect.code === 0 && id === netId && name === netName && isOwnedName(runId, netName) && label === runId) {
      await must(['docker', 'network', 'rm', netId]);
      log(`removed network ${netName}`);
    } else if (inspect.code === 0) skipped.push(netName);
  }
  for (const volume of Object.keys(state.volumes ?? {})) {
    const inspect = await run(['docker', 'volume', 'inspect', '--format', '{{.Name}}\t{{index .Labels "' + RUN_LABEL + '"}}', volume]);
    const [name, label] = inspect.out.split('\t');
    if (inspect.code === 0 && name === volume && isOwnedName(runId, volume) && label === runId) {
      await must(['docker', 'volume', 'rm', volume]);
      log(`removed volume ${volume}`);
    } else if (inspect.code === 0) skipped.push(volume);
  }
  if (state.image) {
    const id = await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', state.image.tag]);
    if (id.code === 0 && id.out === state.image.id && state.image.tag === n.autopilotImage) {
      await must(['docker', 'image', 'rm', state.image.tag]);
      log(`removed image tag ${state.image.tag}`);
    } else if (id.code === 0) skipped.push(state.image.tag);
  }
  // replace-autopilot candidate/backup tags: removed only while they still name the recorded image id.
  for (const [tag, imageId] of Object.entries(state.extraImages ?? {})) {
    const id = await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', tag]);
    if (id.code === 0 && id.out === imageId && tag.startsWith(`${n.autopilotImage}-`)) {
      await must(['docker', 'image', 'rm', tag]);
      log(`removed image tag ${tag}`);
    } else if (id.code === 0) skipped.push(tag);
  }

  const remaining = (await allContainers()).filter((row) => Object.values(loadState(runId).containers).includes(row.id));
  updateState(runId, (next) => {
    next.containers = Object.fromEntries(Object.entries(next.containers).filter(([, id]) => remaining.some((row) => row.id === id)));
    if (next.network && !skipped.includes(n.network)) next.network = null;
    next.networks = Object.fromEntries(Object.entries(next.networks ?? {}).filter(([name]) => skipped.includes(name)));
    next.volumes = Object.fromEntries(Object.entries(next.volumes ?? {}).filter(([name]) => skipped.includes(name)));
    if (next.image && !skipped.includes(next.image.tag)) next.image = null;
    next.extraImages = Object.fromEntries(Object.entries(next.extraImages ?? {}).filter(([tag]) => skipped.includes(tag)));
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
  // Run-owned weights copy (the verified shared cache under tmp/encryption-isolation/_cache is kept).
  const weights = modelWeightsPath(runId);
  if (existsSync(weights) && statSync(weights).isFile()) { rmSync(weights); log('removed run model weights copy'); }
  log(`teardown complete; evidence and private secrets retained in ${p.dir} (delete with rm -rf after review)`);
}

// ---------- replace-autopilot (H52) ----------
// Activates a reviewed Autopilot source change on an existing run without `up`/`down`: the new image is the exact current
// run image plus the changed runtime files (built with no network), and only the owned Autopilot container and its sidecar
// are replaced. Networks, volumes, broker, model, gate, Tower, web and the data volume are never touched.

type AutopilotFacts = { image?: string; internalIp: string; brokerIp: string; modelIp?: string | null; modelGateIp?: string | null };
type ReplaceConfig = RunConfig & { autopilot?: AutopilotFacts; autopilotActivations?: Array<Record<string, string>> };

async function gitShowBytes(repo: string, revision: string, file: string): Promise<Uint8Array> {
  const proc = Bun.spawn(['git', '-C', repo, 'show', `${revision}:${file}`], { stdout: 'pipe', stderr: 'pipe' });
  const [bytes, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
  if (code !== 0) throw new Error(`git show ${revision}:${file} failed`);
  return new Uint8Array(bytes);
}

/** Network-none, read-only probe in an image (owned probe name, no mounts, no env from the run). */
async function imageProbe(runId: string, config: RunConfig, image: string, entrypoint: string, args: string[], env: string[] = []) {
  const n = config.names;
  if (!isOwnedName(runId, n.uidProbe)) throw new Error('probe name is not an owned run name');
  return must(['docker', 'run', '--rm', '--name', n.uidProbe, ...LABEL(runId), '--network', 'none', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '--read-only', '--tmpfs', '/tmp:size=16m', ...env, '--entrypoint', entrypoint, image, ...args], { timeoutMs: 60_000 });
}

async function autopilotImageFacts(runId: string, config: RunConfig, image: string): Promise<AutopilotImageFacts> {
  const raw = JSON.parse(await must(['docker', 'image', 'inspect', image]))[0] as { Id: string; Config?: Record<string, any> };
  const c = raw.Config ?? {};
  const user = await imageRuntimeUser(runId, { ...config, e1Executor: true }, image);
  return {
    id: raw.Id, user: String(c.User ?? ''), uid: user!.uid, gid: user!.gid,
    revision: String(c.Labels?.['org.opencontainers.image.revision'] ?? ''),
    pi: await imageProbe(runId, config, image, '/usr/local/bin/pi', ['--version'], ['-e', 'PI_OFFLINE=1', '-e', 'PI_TELEMETRY=0', '-e', 'HOME=/tmp']),
    node: await imageProbe(runId, config, image, 'node', ['--version']),
    cmd: JSON.stringify(c.Cmd ?? null), entrypoint: JSON.stringify(c.Entrypoint ?? null), healthcheck: JSON.stringify(c.Healthcheck ?? null),
    workdir: String(c.WorkingDir ?? ''), env: JSON.stringify([...(c.Env ?? [])].sort()),
  };
}

/** Builds and verifies a candidate image (new owned tag); nothing running changes. */
async function replaceAutopilotPrepare(runId: string, revision: string, expectFiles: string[] | null) {
  const { config } = load(runId) as { config: ReplaceConfig };
  const n = config.names;
  const p = paths(runId);
  if (config.topology !== 'egress-v1') throw new Error('replace-autopilot requires an egress-v1 run');
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error('--revision must be a full 40-hex Autopilot commit');
  const state = loadState(runId);
  if (!state.image || config.autopilot?.image !== state.image.id) throw new Error('recorded run image and recorded running Autopilot image differ; refusing');
  const repo = config.sources.autopilot;
  const active = config.sources.autopilotRevision;
  if (revision === active) throw new Error('revision is already the active Autopilot revision');
  if ((await run(['git', '-C', repo, 'merge-base', '--is-ancestor', active, revision])).code !== 0) throw new Error(`${revision} does not descend from the active revision ${active}`);
  const changes = (await must(['git', '-C', repo, 'diff', '--no-renames', '--name-status', active, revision])).split('\n').filter(Boolean)
    .map((line) => { const [status = '', path = ''] = line.split('\t'); return { status, path }; });
  const files = autopilotOverlayFiles(changes);
  assertExpectedOverlayFiles(files, expectFiles);
  const added = new Set(changes.filter((change) => change.status === 'A').map((change) => change.path));
  const context = join(p.dir, `autopilot-overlay-${revision.slice(0, 12)}`);
  rmSync(context, { recursive: true, force: true });
  mkdirSync(context, { recursive: true });
  const digests: Record<string, string> = {};
  for (const file of files) {
    const bytes = await gitShowBytes(repo, revision, file);
    mkdirSync(dirname(join(context, file)), { recursive: true });
    writeFileSync(join(context, file), bytes, { mode: 0o644 });
    digests[file] = createHash('sha256').update(bytes).digest('hex');
  }
  // BuildKit cannot build FROM a bare image id: tag the exact recorded image with the owned base tag and prove the tags name it.
  const recorded = state.image.id;
  const imageIdOf = async (ref: string) => (await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref])).out;
  if (await imageIdOf(n.autopilotImage) !== recorded) throw new Error('the run image tag does not name the recorded run image; refusing');
  const baseTag = autopilotBaseTag(n.autopilotImage, recorded);
  await must(['docker', 'tag', recorded, baseTag]);
  updateState(runId, (next) => { next.extraImages = { ...(next.extraImages ?? {}), [baseTag]: recorded }; });
  if (await imageIdOf(baseTag) !== recorded) throw new Error(`base tag ${baseTag} does not name the recorded run image before the build`);
  // H66: probe the exact owned run image BEFORE the build: every modified path must be a safe regular file; its numeric owner/mode is kept.
  const baseAttrs: Record<string, OverlayFileAttrs> = {};
  for (const file of files.filter((f) => !added.has(f))) {
    baseAttrs[file] = parseOverlayFileAttrs(await imageProbe(runId, config, recorded, 'stat', ['-c', OVERLAY_STAT_FORMAT, `/app/${file}`]), file);
  }
  const attrs = overlayFileAttrs(files, added, baseAttrs);
  writeFileSync(join(context, 'Dockerfile'), autopilotOverlayDockerfile({ baseImageId: recorded, baseTag, files, revision, runId, attrs }));
  writeFileSync(join(context, '.dockerignore'), '**\n!Dockerfile\n!src/**\n');
  const tag = `${n.autopilotImage}-candidate-${revision.slice(0, 12)}`;
  log(`building overlay image ${tag} (FROM ${baseTag} = ${recorded}, ${files.length} runtime file(s), no network)`);
  await must(['docker', 'build', '--network', 'none', '--pull=false', '-f', join(context, 'Dockerfile'), '-t', tag, context],
    { env: composeEnvironment(runId, config), timeoutMs: 600_000 });
  const candidate = await must(['docker', 'image', 'inspect', '--format', '{{.Id}}', tag]);
  updateState(runId, (next) => { next.extraImages = { ...(next.extraImages ?? {}), [tag]: candidate }; });
  // The base tag and the run tag must still name the recorded image after the build (no tag moved underneath it).
  if (await imageIdOf(baseTag) !== recorded) throw new Error(`base tag ${baseTag} changed during the build; candidate refused`);
  if (await imageIdOf(n.autopilotImage) !== recorded) throw new Error('the run image tag changed during the build; candidate refused');
  const current = await autopilotImageFacts(runId, config, state.image.id);
  const facts = await autopilotImageFacts(runId, config, candidate);
  assertReplacementImage(current, facts, revision);
  for (const file of files) {
    const sum = (await imageProbe(runId, config, candidate, 'sha256sum', [`/app/${file}`])).split(/\s+/)[0];
    if (sum !== digests[file]) throw new Error(`overlay file ${file} in the candidate does not match ${revision}`);
    // H66: exact numeric post-build check: a regular file with the expected uid/gid/mode (modified = verified base attrs, added = root:root 0644).
    const got = parseOverlayFileAttrs(await imageProbe(runId, config, candidate, 'stat', ['-c', OVERLAY_STAT_FORMAT, `/app/${file}`]), file);
    const want = attrs[file]!;
    if (got.uid !== want.uid || got.gid !== want.gid || got.mode !== want.mode) throw new Error(`overlay file ${file} owner/mode ${got.uid}:${got.gid} ${got.mode} differs from the expected ${want.uid}:${want.gid} ${want.mode}`);
  }
  const record = { at: new Date().toISOString(), runId, activeRevision: active, revision, baseImage: recorded, baseTag, candidate, tag, files: digests, attrs, current, facts };
  writeFileSync(join(p.evidence, `replace-autopilot-prepare-${revision.slice(0, 12)}.json`), JSON.stringify(record, null, 2) + '\n');
  log(`candidate ${candidate} verified (revision, user ${facts.user} ${facts.uid}:${facts.gid}, pi, node, files); activate with: replace-autopilot ${runId} activate --image ${candidate} --confirm-quiesced`);
}

/**
 * Replaces exactly the owned Autopilot container and its sidecar with a prepared (or backed-up) run image, or with --recover
 * brings the Autopilot back on the recorded run image after a failed activation (run tag and recorded revision unchanged).
 */
async function replaceAutopilotActivate(runId: string, image: string, quiesced: boolean, recover: boolean, reasonerFlag?: string) {
  if (!quiesced) throw new Error('activate requires --confirm-quiesced: workflow/browser runs terminal and old bot work quarantined');
  const { config } = load(runId) as { config: ReplaceConfig };
  const n = config.names;
  const p = paths(runId);
  if (config.topology !== 'egress-v1') throw new Error('replace-autopilot requires an egress-v1 run');
  const ap = config.autopilot;
  if (!ap?.internalIp || !ap.brokerIp) throw new Error('autopilot runtime facts missing from run.json');
  if (config.model && !ap.modelGateIp) throw new Error('model run has no recorded model hold gate');
  const state = loadState(runId);
  if (!state.image) throw new Error('no recorded run image');
  const recorded = state.image.id;
  const known = Object.values(state.extraImages ?? {});
  const mode = replaceAutopilotMode({ image, recorded, known, recover });
  // H67: the replacement's reasoning mode (validated before any change); recorded in run.json only after a valid start.
  const fromReasoner = e1ReasonerOf(config);
  const targetReasoner = nextE1Reasoner({ recorded: config.e1Reasoner, flag: reasonerFlag, recover, e1Executor: Boolean(config.e1Executor) });
  const activationConfig: ReplaceConfig = { ...config };
  if (targetReasoner) activationConfig.e1Reasoner = targetReasoner; else delete activationConfig.e1Reasoner;
  e1ExecutorEnv(activationConfig);
  const current = await autopilotImageFacts(runId, config, recorded);
  const target = mode === 'replace' ? await autopilotImageFacts(runId, config, image) : current;
  if (mode === 'replace') assertReplacementImage(current, target, target.revision);
  else if (current.revision !== config.sources.autopilotRevision) throw new Error('recorded run image revision differs from run.json; refusing recovery');
  const rows = await allContainers();
  const apRow = rows.find((row) => row.name === n.autopilot);
  const fwdRow = rows.find((row) => row.name === n.forwarder);
  if (apRow && !isOwnedContainer(runId, state, apRow)) throw new Error(`${n.autopilot} exists but is not provably owned`);
  if (!apRow && mode === 'replace') throw new Error(`${n.autopilot} is not present; use --recover with the recorded run image first`);
  if (fwdRow && !isOwnedContainer(runId, state, fwdRow)) throw new Error(`${n.forwarder} exists but is not provably owned`);
  if (apRow) {
    const running = await must(['docker', 'inspect', '--format', '{{.Image}}', apRow.id]);
    if (running !== recorded && !known.includes(running)) throw new Error('the Autopilot container runs an image this run did not record');
  }
  const recoverHint = `recover with: replace-autopilot ${runId} activate --image ${recorded} --recover --confirm-quiesced`;

  // Backups before any change: config, state and (replace) a tag on the current image (kept for rollback).
  const backupDir = join(p.privateDir, 'backups', `${new Date().toISOString().replace(/[:.]/g, '-')}-replace-autopilot`);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  writePrivate(join(backupDir, 'run.json'), readFileSync(p.config, 'utf8'));
  writePrivate(join(backupDir, 'state.json'), readFileSync(p.state, 'utf8'));
  const backupTag = `${n.autopilotImage}-backup-${recorded.slice(7, 19)}`;
  if (mode === 'replace') {
    await must(['docker', 'tag', recorded, backupTag]);
    updateState(runId, (next) => { next.extraImages = { ...(next.extraImages ?? {}), [backupTag]: recorded }; });
  }

  // Replace exactly the Autopilot (never -v: the named data volume stays) and its sidecar (its namespace goes with it).
  if (apRow) {
    await must(['docker', 'stop', '-t', '30', apRow.id], { timeoutMs: 120_000 });
    await must(['docker', 'rm', apRow.id]);
  }
  if (fwdRow) await must(['docker', 'rm', '-fv', fwdRow.id]);
  updateState(runId, (next) => { delete next.containers[n.autopilot]; delete next.containers[n.forwarder]; });
  await dockerRunOwned(runId, n.autopilot, autopilotContainerArgs({
    config: activationConfig, modelKeyPath: modelKeyPath(runId), runtimeUser: config.e1Executor ? { uid: target.uid, gid: target.gid } : null, image,
  }));
  const apId = loadState(runId).containers[n.autopilot]!;
  try {
    const apIp = await must(['docker', 'inspect', '-f', `{{(index .NetworkSettings.Networks "${n.internalNetwork}").IPAddress}}`, apId]);
    const ipCheck = replacementIpCheck(ap.internalIp, apIp);
    if (!ipCheck.ok) throw new Error(`${ipCheck.reason}; the broker forwards to the recorded IP and was not touched`);
    await startSidecar(runId, config, apId, egressPlan(config, apIp, ap.modelGateIp ?? undefined, MODEL_HOLD_PORT).sidecar(ap.brokerIp));
    await waitFor('autopilot health', async () => (await must(['docker', 'inspect', '--format', '{{.State.Health.Status}}', apId])) === 'healthy', 300_000);
    const probe = await must(['docker', 'exec', apId, 'bun', '-e', `const r=await fetch('${config.urls.tower}/health');console.log(r.status)`]);
    if (probe !== '200') throw new Error(`replacement cannot reach run tower (${probe})`);
    if (config.e1Executor) {
      const tools = await run(['docker', 'exec', apId, 'sh', '-c', 'test -x "${WINGMAN_E1_PI_CLI:-/usr/local/bin/pi}" && command -v "${WINGMAN_E1_NODE:-node}"']);
      if (tools.code !== 0) throw new Error('restricted E1 executor: pi or node not found in the replacement');
    }
    if (config.model) {
      await waitFor('model health', async () => (await run(['docker', 'exec', apId, 'bun', '-e',
        `const r=await fetch('http://127.0.0.1:${config.ports.model}/health');console.log(r.status)`])).out === '200', 180_000);
    }
  } catch (error) {
    // Any failed check: stop the unqualified replacement and its sidecar (fail closed); the run tag, state image and run.json still
    // name the recorded image, so --recover is reachable.
    const sidecarId = loadState(runId).containers[n.forwarder];
    if (sidecarId) await run(['docker', 'stop', '-t', '5', sidecarId], { timeoutMs: 60_000 });
    await run(['docker', 'stop', '-t', '10', apId], { timeoutMs: 60_000 });
    throw new Error(`${(error as Error).message}: replacement stopped; run image and run.json unchanged; ${recoverHint}`);
  }

  // Valid start. replace: the run tag now names the new image; record identity and revision. recover: nothing moves.
  const saved = load(runId).config as ReplaceConfig;
  const entry = { at: new Date().toISOString(), mode, fromRevision: saved.sources.autopilotRevision, fromImage: recorded, toRevision: target.revision, toImage: image,
    fromReasoner, toReasoner: e1ReasonerOf({ e1Reasoner: targetReasoner }) };
  if (targetReasoner) saved.e1Reasoner = targetReasoner; else delete saved.e1Reasoner;
  if (mode === 'replace') {
    await must(['docker', 'tag', image, n.autopilotImage]);
    updateState(runId, (next) => { next.image = { tag: n.autopilotImage, id: image }; });
    saved.sources.autopilotRevision = target.revision;
    saved.autopilot = { ...saved.autopilot!, image };
  }
  saved.autopilotActivations = [...(saved.autopilotActivations ?? []), mode === 'replace' ? { ...entry, backupTag } : entry];
  saveConfig(runId, saved);
  log(mode === 'replace'
    ? `replaced ${n.autopilot} with ${image} (revision ${target.revision}); sidecar recreated; previous image kept as ${backupTag}`
    : `recovered ${n.autopilot} on the recorded run image ${image}; sidecar recreated`);
}

// ---------- main ----------
const [command, runIdArg, ...rest] = Bun.argv.slice(2);
const flags = new Map<string, string>();
// A flag takes the next token as its value unless that token is another flag (boolean flags such as --with-model).
for (let i = 0; i < rest.length; i += 1) {
  if (!rest[i]!.startsWith('--')) continue;
  const next = rest[i + 1];
  if (next !== undefined && !next.startsWith('--')) { flags.set(rest[i]!.slice(2), next); i += 1; } else flags.set(rest[i]!.slice(2), '');
}
try {
  if (!command || !runIdArg) throw new Error('usage: enc-iso.ts <init|preflight|up|status|stop|down|snapshot|egress-probe|restart-autopilot|replace-autopilot|model-fetch|model-smoke|model-hold> <run> [options]');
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
  else if (command === 'egress-probe') await egressProbe(runId);
  else if (command === 'restart-autopilot') await restartAutopilot(runId);
  else if (command === 'replace-autopilot') {
    if (rest[0] === 'prepare') {
      const expect = flags.get('expect-files');
      await replaceAutopilotPrepare(runId, flags.get('revision') ?? '', expect === undefined ? null : expect.split(',').filter(Boolean));
    } else if (rest[0] === 'activate') await replaceAutopilotActivate(runId, flags.get('image') ?? '', flags.has('confirm-quiesced'), flags.has('recover'), flags.get('reasoner'));
    else throw new Error('replace-autopilot needs prepare --revision <commit> --expect-files <src files> or activate --image <sha256:id> [--recover | --reasoner pi|deterministic-thread-fact-v1] --confirm-quiesced');
  }
  else if (command === 'model-fetch') await modelFetch(runId);
  else if (command === 'model-smoke') await modelSmoke(runId);
  else if (command === 'model-hold') await modelHold(runId, rest[0] ?? 'status');
  else if (command === 'snapshot') await snapshot(runId, rest[0] ?? 'manual');
  else throw new Error(`unknown command ${command}`);
} catch (error) {
  console.error(`[enc-iso] ${(error as Error).message}`);
  process.exit(1);
}
