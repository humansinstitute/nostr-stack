// Pure helpers for the disposable encryption-isolation stack (ENC-12).
// Everything here is side-effect free so the isolation rules can be unit tested.
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

export const RUN_PREFIX = 'enc-iso';
/** The canonical web checkout (watched by a live Vite). Workflow runs must use an isolated checkout instead. */
export const canonicalWebRoot = (towerRoot: string) => resolve(towerRoot, '../../ambulando/sol');
export const RUN_LABEL = 'io.nstack.enc-iso.run';
export const PORT_RANGE = { min: 47100, max: 47999 } as const;
export const PORT_ROLES = ['postgres', 's3', 'relay', 'tower', 'autopilot', 'webA', 'webB', 'model'] as const;

/**
 * Pinned, credential-free local inference service for egress-v1 runs created with `--with-model`.
 * Image: official llama.cpp server, pinned by OCI index digest (arm64 manifest recorded for evidence).
 * Weights: official Qwen GGUF at an exact repository commit, verified by SHA-256 and byte size before use.
 * Primary provenance: https://github.com/ggml-org/llama.cpp and https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF
 */
export const LOCAL_MODEL = Object.freeze({
  id: 'qwen2.5-1.5b-instruct-q4_k_m',
  image: 'ghcr.io/ggml-org/llama.cpp@sha256:7749304db2a3d77d469eaebd7c7d094a54e132ad3e060955531bca4cdcba0373',
  imageArm64Manifest: 'sha256:f86f4dc5eddc307ca5f55299037269b2f6fb5dc8b90253d426e9e7ceb1d5b1a4',
  repository: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF',
  repositoryCommit: '91cad51170dc346986eccefdc2dd33a9da36ead9',
  file: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
  url: 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/91cad51170dc346986eccefdc2dd33a9da36ead9/qwen2.5-1.5b-instruct-q4_k_m.gguf',
  sha256: '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e',
  sizeBytes: 1117320736,
  license: 'Apache-2.0',
  containerPort: 8080,
  limits: { memory: '3g', cpus: '3', pids: '256', threads: '3', ctx: '8192' },
});
export type PortRole = typeof PORT_ROLES[number];

// Ports owned by the live platform on this host. The harness never allocates them even if idle.
export const LIVE_PORTS: readonly number[] = [
  3000, 3002, 3100, 3256, 3600, 3601, 3700, 4175, 4181, 4185, 4186, 5173, 5432, 5433, 7777, 8333, 9000, 9001, 9010, 43101, 44000,
];
// Live container/compose names the harness must never create, recreate or remove.
export const LIVE_NAME_PATTERNS: readonly RegExp[] = [/^wingman-tower(?:[-_]|$)/, /^immich/, /^nstack(?:[-_]|$)/];

// Variables that carry production credentials or external side effects. A generated env containing
// any of these is rejected. Keys only; values are never read from live files.
export const FORBIDDEN_ENV_PREFIXES: readonly string[] = [
  'APNS_', 'FCM_', 'UNIFIEDPUSH_', 'FLIGHTDECK_WEB_PUSH_', 'GIT_', 'NSTACK_APP_DATA_', 'MGINX_', 'STRIPE_',
  'COWORKER_APP_', 'TOWER_FIPS_', 'FIPS_', 'NSTACK_SETUP_DIRECTORY', 'NSTACK_MIGRATION_START_RUN_ID',
  'OPENROUTER_', 'ANTHROPIC_', 'OPENAI_', 'CLAUDE_CODE_OAUTH_TOKEN', 'WMCLOUD_', 'KEYTELEPORT_',
];

export function validateRunId(runId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{2,23}$/.test(runId)) throw new Error('run id must be 3-24 chars of [a-z0-9-] starting alphanumeric');
  return runId;
}

export function runNames(runId: string) {
  const base = `${RUN_PREFIX}-${validateRunId(runId)}`;
  return {
    base,
    network: `${base}-net`,
    postgres: `${base}-pg`,
    s3: `${base}-s3`,
    relay: `${base}-relay`,
    autopilotImage: `autopilot-two-user-runtime:${base}`,
    // egress-v1 topology: Autopilot on an --internal network, reachable only through the broker.
    internalNetwork: `${base}-int`,
    egressNetwork: `${base}-egress`,
    broker: `${base}-egress-broker`,
    autopilot: `${base}-ap`,
    autopilotData: `${base}-ap-data`,
    forwarder: `${base}-ap-fwd`,
    netAdminProbe: `${base}-netadmin-probe`,
    model: `${base}-model`,
    modelProbe: `${base}-model-probe`,
    // Harness-owned hold gate in front of the model (failure tests); never reachable from the Autopilot side.
    modelHold: `${base}-model-hold`,
    // Model-only --internal network: the model and the gate's model side; the Autopilot is not attached.
    modelNetwork: `${base}-model-int`,
    uidProbe: `${base}-uid-probe`,
    // compose-v0 topology (runs created before egress-v1); kept so their teardown stays exact.
    autopilotProject: `${base}-ap`,
    autopilotContainer: `${base}-ap-autopilot-1`,
    autopilotVolume: `${base}-ap_runtime-data`,
    bucket: `${base}-bucket`,
    database: 'enc_iso',
  };
}

// Exact generated Docker names for one run. Prefix matching is never used: run "abc" must not
// claim "enc-iso-abc-def-*".
export function ownedDockerNames(runId: string): string[] {
  const n = runNames(runId);
  return [
    n.network, n.internalNetwork, n.egressNetwork, n.modelNetwork,
    n.postgres, n.s3, n.relay, n.broker, n.autopilot, n.forwarder, n.netAdminProbe, n.model, n.modelProbe, n.modelHold, n.uidProbe, n.autopilotData,
    n.autopilotContainer, n.autopilotVolume,
  ];
}

export function isOwnedName(runId: string, name: string): boolean {
  return ownedDockerNames(runId).includes(name);
}

export function parseLabels(text: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const pair of text.split(',')) {
    const index = pair.indexOf('=');
    if (index > 0) labels[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return labels;
}

// Identities recorded at creation time. Teardown acts only on resources listed here whose live
// name, id and ownership label still match exactly.
export type RunResources = {
  containers: Record<string, string>;
  /** compose-v0 single run network. */
  network: { name: string; id: string } | null;
  /** egress-v1 networks by name. */
  networks: Record<string, string>;
  volumes: Record<string, string>;
  image: { tag: string; id: string } | null;
  processes: Record<string, ProcessRecord[]>;
  /** Further owned Autopilot image tags (replace-autopilot candidate and backup tags), tag -> image id. */
  extraImages?: Record<string, string>;
};
export type ProcessRecord = { pid: number; startedAt: string; marker: string };
export const emptyResources = (): RunResources => ({ containers: {}, network: null, networks: {}, volumes: {}, image: null, processes: {} });

export function ownerMarker(runDir: string): string {
  if (!runDir.startsWith('/') || /\s/.test(runDir)) throw new Error('run dir must be an absolute path without whitespace');
  return `--enc-iso-owner=${runDir}`;
}

export function isOwnedContainer(runId: string, resources: RunResources, row: { name: string; id: string; labels: string }): boolean {
  if (!isOwnedName(runId, row.name) || isLiveName(row.name)) return false;
  const recorded = resources.containers[row.name];
  if (!recorded || recorded !== row.id) return false;
  const labels = parseLabels(row.labels);
  if (row.name === runNames(runId).autopilotContainer) return labels['com.docker.compose.project'] === runNames(runId).autopilotProject;
  return labels[RUN_LABEL] === runId;
}

// ---------- egress-v1 boundary ----------

/** One fixed TCP forward. `bind` is the listen address inside the forwarding container. */
export type ForwardRule = { bind: string; listen: number; host: string; port: number };

export function formatForwardRule(rule: ForwardRule): string {
  return `${rule.bind}:${rule.listen}=${rule.host}:${rule.port}`;
}

/** Parses `[bind:]listen=host:port`; bind defaults to 127.0.0.1. Hosts are names or IPv4 literals only. */
export function parseForwardRule(arg: string): ForwardRule {
  const match = /^(?:((?:\d{1,3}\.){3}\d{1,3}):)?(\d{1,5})=([a-z0-9][a-z0-9.-]*):(\d{1,5})$/i.exec(arg);
  if (!match) throw new Error(`invalid forward rule ${arg}`);
  const rule = { bind: match[1] ?? '127.0.0.1', listen: Number(match[2]), host: match[3]!, port: Number(match[4]) };
  for (const port of [rule.listen, rule.port]) if (port < 1 || port > 65535) throw new Error(`invalid port in ${arg}`);
  return rule;
}

/**
 * The broker's complete forward set, derived only from trusted run configuration. Outbound targets are
 * the run's own Tower, S3 and relay ports on the Docker host gateway; inbound exposes only the Autopilot
 * API. There is deliberately no provider rule: the inference path stays disabled until a dedicated key
 * and exact upstream are configured and qualified (see docs/encryption-isolation.md).
 */
export function egressPlan(config: Pick<RunConfig, 'ports'>, autopilotIp: string, modelIp?: string, modelPort: number = LOCAL_MODEL.containerPort): { broker: ForwardRule[]; sidecar: (brokerIp: string) => ForwardRule[] } {
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(autopilotIp)) throw new Error('autopilot IP must be an IPv4 literal');
  if (modelIp !== undefined && !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(modelIp)) throw new Error('model IP must be an IPv4 literal');
  if (modelIp !== undefined && !config.ports.model) throw new Error('this run has no model port');
  const outbound = [config.ports.tower, config.ports.s3, config.ports.relay];
  const all = [...outbound, config.ports.autopilot, ...(modelIp !== undefined ? [config.ports.model] : [])];
  if (new Set(all).size !== all.length) throw new Error('egress ports must be distinct');
  for (const port of all) {
    if (LIVE_PORTS.includes(port) || port < PORT_RANGE.min || port > PORT_RANGE.max) throw new Error(`egress port ${port} is not a run-owned port`);
  }
  const broker: ForwardRule[] = [
    ...outbound.map((port) => ({ bind: '0.0.0.0', listen: port, host: 'host.docker.internal', port })),
    { bind: '0.0.0.0', listen: config.ports.autopilot, host: autopilotIp, port: 3600 },
  ];
  const sidecar = (brokerIp: string) => {
    if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(brokerIp)) throw new Error('broker IP must be an IPv4 literal');
    return [
      ...outbound.map((port) => ({ bind: '127.0.0.1', listen: port, host: brokerIp, port })),
      // The Autopilot's own canonical base URL resolves back to its local listener.
      { bind: '127.0.0.1', listen: config.ports.autopilot, host: '127.0.0.1', port: 3600 },
      // Fixed local inference endpoint: the model container on the same --internal network.
      // With the hold gate, modelIp/modelPort are the gate's, which forwards only to the model.
      ...(modelIp !== undefined ? [{ bind: '127.0.0.1', listen: config.ports.model, host: modelIp, port: modelPort }] : []),
    ];
  };
  return { broker, sidecar };
}

/** Provider egress is not available in this harness revision; any configuration attempt fails closed. */
export function providerEgressRule(provider: unknown): never | null {
  if (provider === undefined || provider === null) return null;
  throw new Error('provider egress is disabled pending a dedicated test key and a qualified fixed upstream');
}

// A recorded process is ours only if the same PID still has the same start time and its argv
// carries this run's exact owner token (guards against PID reuse and sibling runs).
export function isOwnedProcess(record: ProcessRecord, observed: { command: string; startedAt: string } | null): boolean {
  if (!observed) return false;
  return observed.startedAt === record.startedAt && observed.command.split(/\s+/).includes(record.marker);
}

export function isLiveName(name: string): boolean {
  return LIVE_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

// Deterministic start offset per run, then first free ports in the range.
export function allocatePorts(runId: string, isBusy: (port: number) => boolean): Record<PortRole, number> {
  let seed = 0;
  for (const ch of validateRunId(runId)) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const span = PORT_RANGE.max - PORT_RANGE.min + 1;
  const result = {} as Record<PortRole, number>;
  const taken = new Set<number>();
  let cursor = seed % span;
  for (const role of PORT_ROLES) {
    let found = 0;
    for (let tries = 0; tries < span; tries += 1) {
      const port = PORT_RANGE.min + ((cursor + tries) % span);
      if (taken.has(port) || LIVE_PORTS.includes(port) || isBusy(port)) continue;
      found = port;
      cursor = (cursor + tries + 1) % span;
      break;
    }
    if (!found) throw new Error(`no free port for ${role} in ${PORT_RANGE.min}-${PORT_RANGE.max}`);
    taken.add(found);
    result[role] = found;
  }
  return result;
}

export type Identity = { nsec: string; npub: string; pubkeyHex: string };
export function newIdentity(): Identity {
  const secret = generateSecretKey();
  const pubkeyHex = getPublicKey(secret);
  return { nsec: nip19.nsecEncode(secret), npub: nip19.npubEncode(pubkeyHex), pubkeyHex };
}

const token = (bytes = 24) => randomBytes(bytes).toString('hex');

export type RunSecrets = {
  postgresPassword: string;
  s3AppAccessKey: string; s3AppSecretKey: string;
  s3AdminAccessKey: string; s3AdminSecretKey: string;
  seaweedJwt: Record<'write' | 'read' | 'filer' | 'filerRead' | 'filerSubscribe', string>;
  identities: Record<'towerService' | 'admin' | 'app' | 'userA' | 'userB', Identity>;
};

export function generateSecrets(): RunSecrets {
  return {
    postgresPassword: token(),
    s3AppAccessKey: `encapp${token(8)}`, s3AppSecretKey: token(),
    s3AdminAccessKey: `encadm${token(8)}`, s3AdminSecretKey: token(),
    seaweedJwt: { write: token(), read: token(), filer: token(), filerRead: token(), filerSubscribe: token() },
    identities: { towerService: newIdentity(), admin: newIdentity(), app: newIdentity(), userA: newIdentity(), userB: newIdentity() },
  };
}

export type RunConfig = {
  runId: string;
  /** Absent on runs created before the enforced egress boundary (compose-v0). */
  topology?: 'egress-v1';
  /** Present only for runs initialised with `--with-model`. */
  model?: { id: string };
  /** `--e1-executor`: Autopilot runs in restricted E1 executor mode (no native agent sessions). Requires a model. */
  e1Executor?: boolean;
  /**
   * H67: the executor's reasoning step. Absent = real Pi + pinned model (unchanged). 'deterministic-thread-fact-v1' = the AP option-A
   * deterministic runner (real capability, gateway, Tower read/decrypt, audit, broker; no model). Recorded only by
   * `replace-autopilot activate --reasoner` after a valid start.
   */
  e1Reasoner?: 'deterministic-thread-fact-v1' | 'scripted-cli-v1';
  createdAt: string;
  names: ReturnType<typeof runNames>;
  ports: Record<PortRole, number>;
  urls: { tower: string; s3: string; relay: string; autopilot: string; webA: string; webB: string };
  public: { towerServiceNpub: string; adminNpub: string; appNpub: string; userANpub: string; userBNpub: string };
  sources: { tower: string; towerRevision: string; autopilot: string; autopilotRevision: string; web: string; webRevision: string };
  /** Public Vite build defines for the run web clients (e.g. a pilot feature flag). Never secrets. */
  webDefines?: Record<string, string>;
};

/**
 * The exact run web env file: the synthetic app npub plus only the run's recorded public VITE_* defines
 * (re-validated here). Written by init and compared byte-for-byte by preflight.
 */
export function webEnvText(config: Pick<RunConfig, 'webDefines' | 'public'>): string {
  const defines = config.webDefines ?? {};
  const serialised = Object.entries(defines).map(([key, value]) => `${key}=${value}`).join(',');
  const validated = serialised ? parseWebDefines(serialised) : {};
  if (JSON.stringify(validated) !== JSON.stringify(defines)) throw new Error('recorded web defines are not valid public VITE_* flags');
  return envFileText({ ...validated, FLIGHT_DECK_PG_APP_NPUB: config.public.appNpub });
}

/** Parses `init --web-define KEY=VALUE[,KEY=VALUE]`: public VITE_* flags only, short plain values. */
export function parseWebDefines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of text.split(',').filter(Boolean)) {
    const index = pair.indexOf('=');
    const key = pair.slice(0, index);
    const value = pair.slice(index + 1);
    if (index <= 0 || !/^VITE_[A-Z0-9_]{1,64}$/.test(key) || !/^[A-Za-z0-9._-]{1,64}$/.test(value)) throw new Error(`invalid --web-define ${pair}: use VITE_NAME=plain-value`);
    out[key] = value;
  }
  return out;
}

export function buildRunConfig(input: {
  runId: string; ports: Record<PortRole, number>; secrets: RunSecrets; createdAt: string;
  sources: RunConfig['sources'];
}): RunConfig {
  const { ports, secrets } = input;
  const id = secrets.identities;
  return {
    runId: input.runId,
    topology: 'egress-v1',
    createdAt: input.createdAt,
    names: runNames(input.runId),
    ports,
    // One canonical loopback URL per service. The Autopilot container reaches the same URLs through
    // the run-owned forwarder sharing its network namespace.
    urls: {
      tower: `http://127.0.0.1:${ports.tower}`,
      s3: `http://127.0.0.1:${ports.s3}`,
      relay: `ws://127.0.0.1:${ports.relay}`,
      autopilot: `http://127.0.0.1:${ports.autopilot}`,
      webA: `http://127.0.0.1:${ports.webA}`,
      webB: `http://127.0.0.1:${ports.webB}`,
    },
    public: {
      towerServiceNpub: id.towerService.npub, adminNpub: id.admin.npub, appNpub: id.app.npub,
      userANpub: id.userA.npub, userBNpub: id.userB.npub,
    },
    sources: input.sources,
  };
}

// Explicit allowlist environment for the Tower process. Nothing is inherited except PATH.
export function towerEnv(config: RunConfig, secrets: RunSecrets, paths: { home: string; path: string }): Record<string, string> {
  return {
    PATH: paths.path,
    HOME: paths.home,
    PORT: String(config.ports.tower),
    DB_HOST: '127.0.0.1',
    DB_PORT: String(config.ports.postgres),
    DB_NAME: config.names.database,
    DB_USER: config.names.database,
    DB_PASSWORD: secrets.postgresPassword,
    DB_MAX_CONNECTIONS: '10',
    GRAPH_ENABLED: 'false',
    STORAGE_PROVIDER: 'seaweedfs',
    STORAGE_S3_ENDPOINT: config.urls.s3,
    STORAGE_S3_ENDPOINT_PUBLIC: config.urls.s3,
    STORAGE_S3_REGION: 'us-east-1',
    STORAGE_S3_ACCESS_KEY: secrets.s3AppAccessKey,
    STORAGE_S3_SECRET_KEY: secrets.s3AppSecretKey,
    STORAGE_S3_BUCKET: config.names.bucket,
    STORAGE_S3_FORCE_PATH_STYLE: 'true',
    STORAGE_REQUIRE_SENTINEL: 'true',
    SUPERBASED_DIRECT_HTTPS_URL: config.urls.tower,
    SUPERBASED_SERVICE_NSEC: secrets.identities.towerService.nsec,
    ADMIN_NPUB: config.public.adminNpub,
    FLIGHT_DECK_PG_APP_NPUB: config.public.appNpub,
    NSTACK_RELAY_ENABLED: 'false',
    NSTACK_BLOSSOM_ENABLED: 'false',
    NSTACK_GRASP_ENABLED: 'false',
    NSTACK_AUTOPILOT_PUBLIC_ORIGIN: config.urls.autopilot,
    NOTIF_ALERTS: 'off',
  };
}

// One-shot bucket/sentinel initialisation with the SeaweedFS admin identity.
export function storageInitEnv(config: RunConfig, secrets: RunSecrets, paths: { home: string; path: string }): Record<string, string> {
  return {
    PATH: paths.path,
    HOME: paths.home,
    STORAGE_PROVIDER: 'seaweedfs',
    STORAGE_S3_ENDPOINT: config.urls.s3,
    STORAGE_S3_REGION: 'us-east-1',
    STORAGE_S3_BUCKET: config.names.bucket,
    STORAGE_S3_FORCE_PATH_STYLE: 'true',
    STORAGE_S3_ACCESS_KEY: secrets.s3AppAccessKey,
    STORAGE_S3_SECRET_KEY: secrets.s3AppSecretKey,
    STORAGE_INIT_ACCESS_KEY_OVERRIDE: secrets.s3AdminAccessKey,
    STORAGE_INIT_SECRET_KEY_OVERRIDE: secrets.s3AdminSecretKey,
    STORAGE_INIT_WRITE_SENTINEL: 'true',
    STORAGE_INIT_PROBE_RW: 'true',
  };
}

export function seaweedEnv(config: RunConfig, secrets: RunSecrets): Record<string, string> {
  return {
    STORAGE_S3_BUCKET: config.names.bucket,
    STORAGE_S3_ACCESS_KEY: secrets.s3AppAccessKey,
    STORAGE_S3_SECRET_KEY: secrets.s3AppSecretKey,
    SEAWEEDFS_ACTIVE_PROVIDER: 'seaweedfs',
    SEAWEEDFS_ADMIN_ACCESS_KEY: secrets.s3AdminAccessKey,
    SEAWEEDFS_ADMIN_SECRET_KEY: secrets.s3AdminSecretKey,
    SEAWEEDFS_JWT_SECRET: secrets.seaweedJwt.write,
    SEAWEEDFS_JWT_READ_SECRET: secrets.seaweedJwt.read,
    SEAWEEDFS_JWT_FILER_SECRET: secrets.seaweedJwt.filer,
    SEAWEEDFS_JWT_FILER_READ_SECRET: secrets.seaweedJwt.filerRead,
    SEAWEEDFS_JWT_FILER_SUBSCRIBE_SECRET: secrets.seaweedJwt.filerSubscribe,
    SEAWEEDFS_ALLOWED_ORIGINS: `${config.urls.webA},${config.urls.webB}`,
    SEAWEEDFS_EXTERNAL_URL: config.urls.s3,
  };
}

export function relayEnv(config: RunConfig, publishPubkeys: string[]): Record<string, string> {
  return {
    NOSTR_RELAY_PUBLIC_ORIGIN: config.urls.relay,
    NOSTR_RELAY_PUBLISH_PUBKEYS: publishPubkeys.join(','),
  };
}

export function assertNoForbiddenEnv(env: Record<string, string>): void {
  const bad = Object.keys(env).filter((key) => FORBIDDEN_ENV_PREFIXES.some((prefix) => key === prefix || key.startsWith(prefix)));
  if (bad.length) throw new Error(`generated env contains forbidden keys: ${bad.join(', ')}`);
}

export type ContainerRow = { name: string; id: string; image: string; ports: string; labels: string };
export type LiveSnapshot = { takenAt: string; containers: ContainerRow[]; listeners: number[] };

export function parseDockerPs(output: string): ContainerRow[] {
  return output.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const [name = '', id = '', image = '', ports = '', labels = ''] = line.split('\t');
    return { name, id, image, ports, labels };
  });
}

export function parseLsofPorts(output: string): number[] {
  const ports = new Set<number>();
  for (const match of output.matchAll(/:(\d+) \(LISTEN\)/g)) ports.add(Number(match[1]));
  return [...ports].sort((a, b) => a - b);
}

// Live containers must be byte-identical (name, id, image) after the run. Owned containers are ignored.
export function diffLiveSnapshots(runId: string, before: LiveSnapshot, after: LiveSnapshot) {
  const foreign = (rows: ContainerRow[]) => rows.filter((row) => !isOwnedName(runId, row.name));
  const afterByName = new Map(foreign(after.containers).map((row) => [row.name, row]));
  const missing: string[] = [];
  const changed: string[] = [];
  for (const row of foreign(before.containers)) {
    const now = afterByName.get(row.name);
    if (!now) missing.push(row.name);
    else if (now.id !== row.id || now.image !== row.image) changed.push(row.name);
  }
  return { ok: missing.length === 0 && changed.length === 0, missing, changed };
}

// Every container carrying the run label must also carry the run name prefix, and no
// owned name may match a live pattern.
export function checkOwnedContainers(runId: string, rows: ContainerRow[]) {
  const problems: string[] = [];
  for (const row of rows) {
    const labelled = row.labels.split(',').includes(`${RUN_LABEL}=${runId}`);
    if (labelled && !isOwnedName(runId, row.name)) problems.push(`labelled container without run prefix: ${row.name}`);
    if (isOwnedName(runId, row.name) && isLiveName(row.name)) problems.push(`owned name matches live pattern: ${row.name}`);
  }
  return problems;
}

export function envFileText(env: Record<string, string>): string {
  return Object.entries(env).map(([key, value]) => {
    if (/[\n\r]/.test(value)) throw new Error(`${key} contains a newline`);
    return `${key}=${value}`;
  }).join('\n') + '\n';
}

/**
 * docker run arguments for the model service. The API key is passed only as a mounted file path
 * (`--api-key-file`); key material never appears in argv. No download, router, props, slots, metrics,
 * web UI or MCP proxy features are enabled, and no LLAMA_ARG_* environment is supplied.
 */
export function modelRunArgs(input: { internalNetwork: string; weightsPath: string; keyPath: string }): string[] {
  for (const path of [input.weightsPath, input.keyPath]) {
    if (!path.startsWith('/') || /[\s,]/.test(path)) throw new Error('model mounts must be absolute paths without whitespace or commas');
  }
  const l = LOCAL_MODEL.limits;
  return [
    '--network', input.internalNetwork, '--dns', '127.0.0.1',
    '--read-only', '--tmpfs', '/tmp:size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '--user', '65534:65534', '--memory', l.memory, '--memory-swap', l.memory, '--cpus', l.cpus, '--pids-limit', l.pids,
    '-v', `${input.weightsPath}:/models/model.gguf:ro`, '-v', `${input.keyPath}:/run/secrets/model.key:ro`,
    '--entrypoint', '/app/llama-server', LOCAL_MODEL.image,
    '--model', '/models/model.gguf', '--alias', LOCAL_MODEL.id,
    '--host', '0.0.0.0', '--port', String(LOCAL_MODEL.containerPort),
    '--api-key-file', '/run/secrets/model.key',
    '--jinja', '--no-webui', '--no-ui-mcp-proxy', '--no-slots',
    '--threads', l.threads, '--ctx-size', l.ctx,
  ];
}

export type ModelSmokeCall = { status: number; finish?: string; content?: string; tool_calls?: string[] };

/**
 * Assertions for the standalone model smoke (setup evidence only, never the agent path): the plain call
 * must answer exactly "pong" and stop; the tool call must end with finish_reason=tool_calls naming get_time.
 */
/**
 * H64 rev5: what the backend did under tool_choice "required" on a prompt that needs no tool. In llama.cpp b12921 (08dc1cea)
 * REQUIRED is a non-lazy grammar with a mandatory tool section, but free text may precede it, so the backend cannot stop
 * normally with text only; it either calls, or hits the token budget (`budget_stop_no_call`). A text-only `stop` would mean
 * "required" is not enforced. Backend-only evidence: `budget_stop_no_call` is NOT a functional pass and NOT an executor or
 * agent fail-closed guarantee (a budget-stopped text prefix can still reach the agent path).
 */
export type RequiredAdversarialOutcome = 'called' | 'budget_stop_no_call' | 'text_only_stop' | 'http_error' | 'other';
export function classifyRequiredAdversarial(call: ModelSmokeCall | undefined): RequiredAdversarialOutcome {
  if (!call || call.status !== 200) return 'http_error';
  const called = (call.tool_calls ?? []).includes('get_time');
  if (call.finish === 'tool_calls' && called) return 'called';
  if (call.finish === 'length' && !called) return 'budget_stop_no_call';
  if (call.finish === 'stop' && !called) return 'text_only_stop';
  return 'other';
}

export function assessModelSmoke(result: { plain: ModelSmokeCall; tool: ModelSmokeCall; required: ModelSmokeCall; requiredAdversarial: ModelSmokeCall }): string[] {
  const failures: string[] = [];
  const { plain, tool, required, requiredAdversarial } = result;
  if (plain.status !== 200) failures.push(`plain: HTTP ${plain.status}`);
  if (!/^\W*pong\W*$/i.test(String(plain.content ?? ''))) failures.push(`plain: expected "pong", got ${JSON.stringify(plain.content ?? '')}`);
  if (plain.finish !== 'stop') failures.push(`plain: expected finish_reason stop, got ${plain.finish}`);
  if (tool.status !== 200) failures.push(`tool: HTTP ${tool.status}`);
  if (tool.finish !== 'tool_calls') failures.push(`tool: expected finish_reason tool_calls, got ${tool.finish}`);
  if (!(tool.tool_calls ?? []).includes('get_time')) failures.push(`tool: expected a get_time call, got ${JSON.stringify(tool.tool_calls ?? [])}`);
  // H64 rev4 functional check: under tool_choice "required" (the E1 executor's first-request policy) a realistic tool
  // prompt must produce the structured get_time call within the same budget. No fallback.
  if (required?.status !== 200) failures.push(`required: HTTP ${required?.status}`);
  if (required?.finish !== 'tool_calls') failures.push(`required: expected finish_reason tool_calls, got ${required?.finish}`);
  if (!(required?.tool_calls ?? []).includes('get_time')) failures.push(`required: expected a get_time call, got ${JSON.stringify(required?.tool_calls ?? [])}`);
  // Separate adversarial check (no-tool prompt): only a text-only stop (or an error / odd result) fails. A token-budget
  // stop without a call shows only that the backend did not stop normally with text under "required"; it is NOT a
  // functional pass and NOT an executor/agent fail-closed guarantee.
  const adversarial = classifyRequiredAdversarial(requiredAdversarial);
  if (adversarial !== 'called' && adversarial !== 'budget_stop_no_call') failures.push(`requiredAdversarial: ${adversarial} (finish ${requiredAdversarial?.finish}, HTTP ${requiredAdversarial?.status})`);
  return failures;
}

/**
 * Autopilot env for restricted E1 executor runs: the mode flag and the isolated tool policy. The image provides `pi`
 * at /usr/local/bin/pi and `node` on PATH, and the model endpoint comes from the model env. Override
 * paths (WINGMAN_E1_PI_CLI / WINGMAN_E1_NODE) are deliberately not set by the harness.
 */
export function e1ExecutorEnv(config: Pick<RunConfig, 'topology' | 'model' | 'e1Executor' | 'e1Reasoner'>): string[] {
  if (!config.e1Executor) {
    if (config.e1Reasoner !== undefined) throw new Error('an E1 reasoner requires the restricted E1 executor');
    return [];
  }
  if (config.topology !== 'egress-v1') throw new Error('--e1-executor requires an egress-v1 run');
  const reasoner = e1ReasonerOf(config);
  // H67: the deterministic reasoner is mode-exclusive with the Pi tool policy (the AP refuses the combination).
  if (reasoner === E1_DETERMINISTIC_REASONER) return ['-e', 'WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1', '-e', `${E1_REASONER_ENV}=${E1_DETERMINISTIC_REASONER}`];
  if (reasoner === E1_SCRIPTED_CLI_REASONER) {
    if (config.model) throw new Error('scripted CLI requires a model-free run');
    return ['-e', 'WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1', '-e', 'WINGMAN_E1_EXECUTOR_TOOL_PROFILE=cli-v1'];
  }
  if (!config.model) throw new Error('the Pi E1 executor requires --with-model');
  // H64: the isolated executor requires a tool call on the first model request of each turn (temperature 0); see AP restricted-pi-runtime.
  return ['-e', 'WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1', '-e', `ENC_ISO_PI_TOOL_POLICY=${E1_PI_TOOL_POLICY}`];
}

// ---------- H67: executor reasoning mode ----------
export const E1_REASONER_ENV = 'ENC_ISO_E1_REASONER';
export const E1_DETERMINISTIC_REASONER = 'deterministic-thread-fact-v1';
export const E1_SCRIPTED_CLI_REASONER = 'scripted-cli-v1';
export type E1ReasonerMode = 'pi' | typeof E1_DETERMINISTIC_REASONER | typeof E1_SCRIPTED_CLI_REASONER;
/** Honest labelling: what a deterministic-mode milestone-2 run does NOT qualify. */
export const DETERMINISTIC_NOT_QUALIFIED = ['LLM tool choice and reasoning', 'Pi/ACP turn evidence', 'required-output (tool_choice required) gate', 'local inference / TEE', 'Codex'] as const;
/**
 * Steps that cannot be exercised in deterministic mode. H68: EMPTY. F.4 runs in both modes; deterministic F.4 stalls the claim with the AP
 * reasoner hold instead of the model, so any non-pass in deterministic mode exits 7 again.
 */
export const DETERMINISTIC_NOT_APPLICABLE: Readonly<Record<string, string>> = Object.freeze({});

// ---------- H68: deterministic F.4 restart proof (AP reasoner hold; design enc12-f4d rev7) ----------
/** The AP's constant hold path on the private executor tmpfs (AP workspace-e1-deterministic-runner: executorRoot/deterministic-hold). */
export const E1_DET_HOLD_PATH = '/app/data/workspace-e1-executor/deterministic-hold';
/** Must equal the AP constant DETERMINISTIC_HOLD_BOUND_MS (pinned by test + readiness); the AP refuses terminally on it. */
export const E1_DET_HOLD_BOUND_MS = 600_000;
/**
 * Restart budget after the hold is observed (root test-budget correction): with the web's 15 min instruction TTL (web content.js
 * INSTRUCTION_TTL_SECONDS = 900), bound 600 000 + margin 120 000 => the signed I must have > 720 000 ms (12 min) left before the hold.
 */
export const E1_DET_RESTART_MARGIN_MS = 120_000;
/** The exact AP source literal the readiness check requires at the gated AP revision. */
export const E1_DET_HOLD_BOUND_LITERAL = 'DETERMINISTIC_HOLD_BOUND_MS = 600_000';

/** H68 MUST-FIX 2: the admitted instruction must outlive the hold bound plus the restart margin (else F.4 fails before any hold). */
export function holdMarginCheck(expiresSeconds: number, nowSeconds: number): { ok: boolean; expiresInMs: number; reason: string } {
  const expiresInMs = (expiresSeconds - nowSeconds) * 1000;
  if (!Number.isInteger(expiresSeconds) || !Number.isInteger(nowSeconds)) return { ok: false, expiresInMs: NaN, reason: 'instruction expiry or Tower clock unavailable' };
  const need = E1_DET_HOLD_BOUND_MS + E1_DET_RESTART_MARGIN_MS;
  return expiresInMs > need ? { ok: true, expiresInMs, reason: '' } : { ok: false, expiresInMs, reason: `instruction expires in ${expiresInMs} ms, need > ${need} ms (hold bound + restart margin)` };
}

/** Resolve the recorded mode, refusing unknown values. */
export function e1ReasonerOf(config: Pick<RunConfig, 'e1Reasoner'>): E1ReasonerMode {
  const value = (config as { e1Reasoner?: unknown }).e1Reasoner;
  if (value === undefined) return 'pi';
  if (value !== E1_DETERMINISTIC_REASONER && value !== E1_SCRIPTED_CLI_REASONER) throw new Error(`unknown recorded E1 reasoner ${JSON.stringify(value)}`);
  return value;
}

/** H67 M2.0: the running AP env must match the recorded mode exactly (deterministic: one exact reasoner entry and no Pi tool policy; Pi: no reasoner entry). */
export function reasonerEnvProblem(env: readonly string[], mode: E1ReasonerMode): string | null {
  const reasoner = env.filter((entry) => entry.startsWith(`${E1_REASONER_ENV}=`));
  if (mode === 'pi') return reasoner.length ? `${E1_REASONER_ENV} is set but the run is in Pi mode` : null;
  if (mode === E1_SCRIPTED_CLI_REASONER) {
    return reasoner.length || !env.includes('WINGMAN_E1_EXECUTOR_TOOL_PROFILE=cli-v1') || env.some((entry) => entry.startsWith('ENC_ISO_PI_TOOL_POLICY='))
      ? 'scripted CLI requires the exclusive cli-v1 tool profile'
      : null;
  }
  if (reasoner.length !== 1) return `${E1_REASONER_ENV} must be set exactly once (found ${reasoner.length})`;
  if (reasoner[0] !== `${E1_REASONER_ENV}=${E1_DETERMINISTIC_REASONER}`) return `${E1_REASONER_ENV} has an unexpected value`;
  if (env.some((entry) => entry.startsWith('ENC_ISO_PI_TOOL_POLICY='))) return 'ENC_ISO_PI_TOOL_POLICY is set in deterministic mode (mode-exclusive)';
  return null;
}

/**
 * H67 activation contract (inside `replace-autopilot activate`, root-quiesced): `--reasoner` sets the mode of the
 * replacement container; absent keeps the recorded mode. `--recover` always restores the recorded image WITH the recorded mode (no --reasoner),
 * so a failed activation rolls back exactly; a successful switch is rolled back by activating the backed-up image with the previous mode.
 */
export function nextE1Reasoner(input: { recorded: RunConfig['e1Reasoner']; flag: string | undefined; recover: boolean; e1Executor: boolean }): RunConfig['e1Reasoner'] {
  e1ReasonerOf({ e1Reasoner: input.recorded });
  if (input.flag === undefined) return input.recorded;
  if (input.recover) throw new Error('--recover restores the recorded image with the recorded reasoner; --reasoner is refused with --recover');
  if (input.flag === 'pi') return undefined;
  if (input.flag !== E1_DETERMINISTIC_REASONER && input.flag !== E1_SCRIPTED_CLI_REASONER) throw new Error(`--reasoner must be pi, ${E1_DETERMINISTIC_REASONER} or ${E1_SCRIPTED_CLI_REASONER}`);
  if (!input.e1Executor) throw new Error('--reasoner deterministic requires a restricted E1 executor run');
  return input.flag;
}

/** H64: the isolated executor tool policy every e1Executor AP must run with (see AP restricted-pi-launcher.ts). */
export const E1_PI_TOOL_POLICY = 'first_request_required';

/**
 * H64 M2.0 gate: the running AP must carry exactly one ENC_ISO_PI_TOOL_POLICY entry with the expected value, so a
 * stale or non-recreated container cannot run milestone 2 silently in Pi's default (model-decided) tool mode.
 */
export function toolPolicyEnvProblem(env: readonly string[]): string | null {
  const entries = env.filter((entry) => entry.startsWith('ENC_ISO_PI_TOOL_POLICY='));
  if (entries.length !== 1) return `ENC_ISO_PI_TOOL_POLICY must be set exactly once (found ${entries.length})`;
  return entries[0] === `ENC_ISO_PI_TOOL_POLICY=${E1_PI_TOOL_POLICY}` ? null : 'ENC_ISO_PI_TOOL_POLICY has an unexpected value';
}

// ---------- model hold gate (failure tests) ----------
// A forwarder container on the run's internal network between the Autopilot sidecar and llama.cpp.
// The harness holds and releases it only with container signals on the exact owned container
// (SIGUSR1 hold, SIGUSR2 release): there is no network control surface. It logs only per-connection
// {seq, received_at, released_at, status}: never bodies, lengths or digests.
export const MODEL_HOLD_PORT = 8090;

export function modelHoldRunArgs(input: { internalNetwork: string; scriptPath: string; modelIp: string; bunImage: string }): string[] {
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(input.modelIp)) throw new Error('model IP must be an IPv4 literal');
  if (!input.scriptPath.startsWith('/') || /[\s,]/.test(input.scriptPath)) throw new Error('hold script must be an absolute path without whitespace or commas');
  return [
    '--network', input.internalNetwork, '--dns', '127.0.0.1',
    '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', '65534:65534',
    '--memory', '128m', '--memory-swap', '128m', '--pids-limit', '64',
    '-v', `${input.scriptPath}:/enc-iso/model-hold.ts:ro`,
    input.bunImage, 'bun', '/enc-iso/model-hold.ts', String(MODEL_HOLD_PORT), input.modelIp, String(LOCAL_MODEL.containerPort),
  ];
}

export type HoldEvent = { seq: number; received_at: string; held_at: string | null; released_at: string | null; status: string };
/** heldAt is the gate's own clock time of the latest hold (never compare gate times with the host clock). */
export type HoldState = { held: boolean; heldAt: string | null; events: HoldEvent[] };

/** Parses the gate's JSON log lines into the latest hold state and one record per connection. */
export function parseHoldLog(text: string): HoldState {
  const events = new Map<number, HoldEvent>();
  let held = false;
  let heldAt: string | null = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let entry: Record<string, unknown>;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === 'gate') { held = entry.held === true; if (held) heldAt = typeof entry.at === 'string' ? entry.at : null; }
    if (entry.type === 'conn' && typeof entry.seq === 'number') {
      const prior = events.get(entry.seq);
      events.set(entry.seq, {
        seq: entry.seq,
        received_at: String(entry.received_at ?? prior?.received_at ?? ''),
        held_at: (entry.held_at as string | undefined) ?? prior?.held_at ?? null,
        released_at: 'released_at' in entry ? (entry.released_at as string | null) : prior?.released_at ?? null,
        status: String(entry.status ?? prior?.status ?? 'unknown'),
      });
    }
  }
  return { held, heldAt, events: [...events.values()].sort((a, b) => a.seq - b.seq) };
}

/**
 * Restricted-executor launch hardening for the Autopilot: a small private tmpfs for the per-turn
 * executor dir (no plaintext may persist on disk) and no swap. The uid/gid are the image's runtime user.
 */
export function e1ExecutorLaunchArgs(config: Pick<RunConfig, 'e1Executor'>, runtimeUser: { uid: number; gid: number } | null): string[] {
  if (!config.e1Executor) return [];
  if (!runtimeUser || !Number.isInteger(runtimeUser.uid) || !Number.isInteger(runtimeUser.gid) || runtimeUser.uid < 1 || runtimeUser.gid < 1) throw new Error('restricted executor needs the non-root image runtime uid/gid');
  return [
    '--tmpfs', `/app/data/workspace-e1-executor:rw,noexec,nosuid,nodev,size=16m,mode=0700,uid=${runtimeUser.uid},gid=${runtimeUser.gid}`,
    '--memory', '4g', '--memory-swap', '4g',
  ];
}

// ---------- replace-autopilot (H52): activate a reviewed Autopilot source change on an existing run ----------

/**
 * Exact Autopilot container arguments after `docker run -d --name <ap> --restart no <label>`. Shared by `up` and
 * `replace-autopilot activate` so a replacement runs with the identical boundary, mounts, env, executor tmpfs and limits.
 */
export function autopilotContainerArgs(input: {
  config: Pick<RunConfig, 'urls' | 'ports' | 'model' | 'topology' | 'e1Executor' | 'e1Reasoner'> & { names: Pick<RunConfig['names'], 'internalNetwork' | 'autopilotData'> };
  modelKeyPath: string;
  runtimeUser: { uid: number; gid: number } | null;
  image: string;
}): string[] {
  const { config } = input;
  const n = config.names;
  const hardened = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--dns', '127.0.0.1'];
  // Fixed endpoint facts for the runtime-owned Pi provider seam; the key is a read-only file, not env.
  const modelEnv = config.model ? ['-e', `ENC_ISO_MODEL_BASE_URL=http://127.0.0.1:${config.ports.model}/v1`, '-e', `ENC_ISO_MODEL_ID=${LOCAL_MODEL.id}`,
    '-e', 'ENC_ISO_MODEL_KEY_FILE=/run/secrets/enc-iso-model.key', '-v', `${input.modelKeyPath}:/run/secrets/enc-iso-model.key:ro`] : [];
  if (e1ReasonerOf(config) === E1_SCRIPTED_CLI_REASONER) {
    modelEnv.push('-e', `ENC_ISO_MODEL_BASE_URL=http://127.0.0.1:${config.ports.model}/v1`, '-e', 'ENC_ISO_MODEL_ID=probe');
  }
  return [
    '--network', n.internalNetwork, ...hardened, '-v', `${n.autopilotData}:/app/data`,
    '-e', 'WINGMAN_ISOLATED_TEST_RUNTIME=1', '-e', `WAPP_TOWER_URL=${config.urls.tower}`,
    '-e', `CONNECT_RELAYS=${config.urls.relay}`, '-e', `WINGMAN_BASE_URL=${config.urls.autopilot}`,
    ...modelEnv, ...e1ExecutorEnv(config), ...e1ExecutorLaunchArgs(config, input.runtimeUser), input.image,
  ];
}

const OVERLAY_SAFE_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const OVERLAY_NOT_RUNTIME = /(?:^|\/)__tests__\/|\.test\.[cm]?[jt]sx?$|\.test-helper\.[cm]?[jt]s$/;

/**
 * Autopilot files an image overlay may carry for `git diff --no-renames --name-status <active> <revision>`: modified or
 * added runtime sources under src/ (.ts/.js). Tests and docs are not copied. Anything else (dependencies, lockfile, patches,
 * the image recipe, scripts/clis/public/config/vendor, deletions, renames) needs a full image build and is refused.
 */
export function autopilotOverlayFiles(changes: readonly { status: string; path: string }[]): string[] {
  const runtime: string[] = [];
  const refused: string[] = [];
  for (const { status, path } of changes) {
    if (!OVERLAY_SAFE_PATH.test(path) || path.split('/').some((part) => part === '.' || part === '..')) { refused.push(`${status} ${path}`); continue; }
    if (OVERLAY_NOT_RUNTIME.test(path) || path.startsWith('docs/') || /^[^/]+\.md$/.test(path)) continue;
    if ((status === 'M' || status === 'A') && path.startsWith('src/') && /\.(?:ts|js)$/.test(path)) { runtime.push(path); continue; }
    refused.push(`${status} ${path}`);
  }
  if (refused.length) throw new Error(`changes need a full Autopilot image build, not an overlay: ${refused.join(', ')}`);
  if (!runtime.length) throw new Error('no runtime source change between the active revision and the requested revision');
  return runtime.sort();
}

/**
 * Owned local base tag for an overlay build: `<run image tag>-base-<first 12 hex of the image id>`. BuildKit does not accept a bare
 * image id in FROM (it would be resolved as docker.io/library/sha256), so the exact recorded image is built FROM this local tag.
 */
export function autopilotBaseTag(runImageTag: string, imageId: string): string {
  if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) throw new Error('base image must be an exact image id (sha256:...)');
  if (!/^autopilot-two-user-runtime:enc-iso-[a-z0-9][a-z0-9-]*$/.test(runImageTag)) throw new Error(`not a run Autopilot image tag: ${runImageTag}`);
  return `${runImageTag}-base-${imageId.slice(7, 19)}`;
}

/** Overlay recipe: the exact current run image (via its owned local base tag) plus the reviewed runtime files (root-owned like the original COPY src) and labels. */
/**
 * H66: numeric owner/mode an overlay file must have in the candidate. A modified file keeps the VERIFIED attributes of the same path in the
 * exact run image (e.g. the restricted Pi launcher, chmod 755 by the base Dockerfile; git archive bytes are written 0644); an added file gets
 * the original build's root:root 0644. Applied with COPY --chown/--chmod (no RUN, no network) and re-checked exactly after the build.
 */
export type OverlayFileAttrs = { uid: number; gid: number; mode: string };
export const OVERLAY_ADDED_ATTRS: OverlayFileAttrs = Object.freeze({ uid: 0, gid: 0, mode: '644' });
/** `stat -c` format probed in the base image and the candidate: file type | numeric uid | numeric gid | octal mode. */
export const OVERLAY_STAT_FORMAT = '%F|%u|%g|%a';

function assertOverlayAttrs(a: OverlayFileAttrs, file: string): OverlayFileAttrs {
  const ok = a && Number.isInteger(a.uid) && Number.isInteger(a.gid) && a.uid >= 0 && a.gid >= 0 && a.uid <= 65535 && a.gid <= 65535
    && typeof a.mode === 'string' && /^[0-7]{3}$/.test(a.mode) && (parseInt(a.mode, 8) & 0o022) === 0;
  if (!ok) throw new Error(`overlay file ${file}: unsafe or malformed owner/mode ${JSON.stringify(a)}`);
  return a;
}

/** H66: the base image's attributes of one path; refuses a non-regular file (symlink, directory, ...), special bits, group/world-writable or malformed output. */
export function parseOverlayFileAttrs(out: string, file: string): OverlayFileAttrs {
  const m = /^regular file\|(\d{1,5})\|(\d{1,5})\|([0-7]{3,4})$/.exec(String(out ?? '').trim());
  if (!m) throw new Error(`base file ${file} is not a regular file with numeric owner and mode (refusing the overlay)`);
  const mode = parseInt(m[3]!, 8);
  if (mode & 0o7000) throw new Error(`base file ${file} has setuid/setgid/sticky bits (refusing the overlay)`);
  return assertOverlayAttrs({ uid: Number(m[1]), gid: Number(m[2]), mode: mode.toString(8).padStart(3, '0') }, file);
}

/** H66: attributes for every overlay file: modified = the verified base attributes of that path, added = root:root 0644; coverage must be exact. */
export function overlayFileAttrs(files: readonly string[], added: ReadonlySet<string>, base: Readonly<Record<string, OverlayFileAttrs>>): Record<string, OverlayFileAttrs> {
  const out: Record<string, OverlayFileAttrs> = {};
  for (const file of files) {
    if (added.has(file)) {
      if (Object.hasOwn(base, file)) throw new Error(`overlay file ${file} is added by the revision but exists in the base image`);
      out[file] = { ...OVERLAY_ADDED_ATTRS };
    } else {
      if (!Object.hasOwn(base, file)) throw new Error(`overlay file ${file} is modified but its base owner/mode was not probed`);
      out[file] = { ...assertOverlayAttrs(base[file]!, file) };
    }
  }
  const extra = Object.keys(base).filter((file) => !files.includes(file));
  if (extra.length) throw new Error(`base owner/mode probed for paths outside the overlay: ${extra.join(', ')}`);
  return out;
}

export function autopilotOverlayDockerfile(input: { baseImageId: string; baseTag: string; files: readonly string[]; revision: string; runId: string; attrs: Readonly<Record<string, OverlayFileAttrs>> }): string {
  if (!/^sha256:[0-9a-f]{64}$/.test(input.baseImageId)) throw new Error('overlay base must be an exact image id (sha256:...)');
  if (!/^[0-9a-f]{40}$/.test(input.revision)) throw new Error('overlay revision must be a full 40-hex commit');
  const runId = validateRunId(input.runId);
  if (input.baseTag !== autopilotBaseTag(runNames(runId).autopilotImage, input.baseImageId)) throw new Error('overlay base tag is not the owned base tag of the recorded image');
  if (!input.files.length) throw new Error('overlay needs at least one runtime file');
  for (const file of input.files) {
    if (!file.startsWith('src/') || !OVERLAY_SAFE_PATH.test(file) || file.split('/').some((part) => part === '.' || part === '..')) throw new Error(`unsafe overlay path ${file}`);
    if (!Object.hasOwn(input.attrs ?? {}, file)) throw new Error(`overlay file ${file} has no owner/mode`);
    assertOverlayAttrs(input.attrs[file]!, file);
  }
  const extra = Object.keys(input.attrs ?? {}).filter((file) => !input.files.includes(file));
  if (extra.length) throw new Error(`owner/mode given for paths outside the overlay: ${extra.join(', ')}`);
  return [
    `# replace-autopilot overlay: runtime files of ${input.revision} on the exact run image ${input.baseImageId} (no RUN, no network).`,
    `FROM ${input.baseTag}`,
    ...input.files.map((file) => { const a = input.attrs[file]!; return `COPY --chown=${a.uid}:${a.gid} --chmod=${a.mode} ${file} /app/${file}`; }),
    `LABEL org.opencontainers.image.revision=${input.revision} ${RUN_LABEL}=${runId}`,
    '',
  ].join('\n');
}

/** Facts compared before a replacement image may run (config from `docker image inspect`, the rest from network-none probes). */
export type AutopilotImageFacts = {
  id: string; user: string; uid: number; gid: number; revision: string; pi: string; node: string;
  cmd: string; entrypoint: string; healthcheck: string; workdir: string; env: string;
};

/** The replacement must be another image with the expected revision and the same non-root user, Pi/Node, command, health check, workdir and env. */
export function assertReplacementImage(current: AutopilotImageFacts, candidate: AutopilotImageFacts, expectedRevision: string): void {
  const problems: string[] = [];
  if (!/^[0-9a-f]{40}$/.test(expectedRevision)) problems.push('expected revision is not a full commit');
  if (candidate.id === current.id) problems.push('candidate is the running image');
  if (candidate.revision !== expectedRevision) problems.push(`revision label ${candidate.revision || '(none)'} != ${expectedRevision}`);
  if (!Number.isInteger(candidate.uid) || !Number.isInteger(candidate.gid) || candidate.uid < 1 || candidate.gid < 1) problems.push('candidate runs as root or an unknown user');
  for (const key of ['user', 'uid', 'gid', 'pi', 'node', 'cmd', 'entrypoint', 'healthcheck', 'workdir', 'env'] as const) {
    if (candidate[key] !== current[key]) problems.push(`${key} differs`);
  }
  if (!candidate.pi || !candidate.node) problems.push('pi or node missing');
  if (problems.length) throw new Error(`replacement image refused: ${problems.join('; ')}`);
}

/** The broker forwards to the recorded Autopilot internal IP, so a replacement must come back on exactly that IP. */
export function replacementIpCheck(recorded: string, actual: string): { ok: true } | { ok: false; reason: string } {
  return recorded && actual === recorded ? { ok: true } : { ok: false, reason: `autopilot internal IP changed on replacement (${recorded || 'unrecorded'} -> ${actual || 'none'})` };
}

/** `prepare --expect-files a,b` (required): the overlay must carry exactly the reviewed runtime files; any other runtime file is refused. */
export function assertExpectedOverlayFiles(actual: readonly string[], expected: readonly string[] | null): void {
  if (!expected || !expected.length) throw new Error('prepare requires --expect-files with the exact reviewed runtime file paths');
  const want = [...expected].sort();
  if (JSON.stringify([...actual].sort()) !== JSON.stringify(want)) throw new Error(`overlay files ${actual.join(', ') || '(none)'} differ from the expected ${want.join(', ') || '(none)'}`);
}

/**
 * activate mode. `replace`: another prepared or backed-up image of the run. `recover` (explicit --recover): bring the Autopilot
 * back on the recorded run image after a failed activation, without moving the run tag or the recorded revision.
 */
export function replaceAutopilotMode(input: { image: string; recorded: string; known: readonly string[]; recover: boolean }): 'replace' | 'recover' {
  if (!/^sha256:[0-9a-f]{64}$/.test(input.image)) throw new Error('--image must be an exact image id (sha256:...)');
  if (input.recover) {
    if (input.image !== input.recorded) throw new Error('--recover restores only the recorded run image; activate another image without --recover');
    return 'recover';
  }
  if (input.image === input.recorded) throw new Error('image is already the active run image; after a failed activation bring the Autopilot back with --recover');
  if (!input.known.includes(input.image)) throw new Error('image is not a prepared or backed-up image of this run');
  return 'replace';
}
