// Run guard and component gates for the real-browser/bot workflow.
//
// The runner must never exercise unreviewed source or a run that cannot contain a real model safely.
//   - The run must use the network-enforced egress-v1 topology (legacy compose runs are refused).
//   - The web source must be the isolated pilot checkout named by the gate manifest, never the canonical
//     live-watched checkout.
//   - Each milestone names the components it depends on. The manager writes their qualified fingerprints
//     into the run's private gates.json; the runner only reads it. A fingerprint is HEAD plus the sha256
//     of `git diff HEAD --binary` plus the exact set of untracked, non-ignored files and their hashes, so
//     any edit after qualification blocks the run.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RunConfig } from '../lib';

/** Pure: gated fingerprints that changed between the start and end of a milestone (served source edited mid-run). */
export function fingerprintDrift(before: Partial<Record<Component, Fingerprint>>, after: Partial<Record<Component, Fingerprint>>): string[] {
  const drift: string[] = [];
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<Component>) {
    if (JSON.stringify(before[name]) !== JSON.stringify(after[name])) drift.push(name);
  }
  return drift;
}

export const COMPONENTS = ['api', 'web', 'ap', 'model'] as const;
export type Component = typeof COMPONENTS[number];

export type ComponentGate = {
  qualified: boolean;
  repo: string;
  commit: string;
  branch?: string;
  /** sha256 of `git diff HEAD --binary`; omit or use the empty-diff hash for a clean tree. */
  diffSha256?: string;
  /** Exact untracked, non-ignored files (repo-relative) and their sha256. Omit for none. */
  untracked?: Record<string, string>;
  /** Optional pathspecs limiting the fingerprint (e.g. ['src'] for the Tower API process). */
  paths?: string[];
  reviewer: string;
  note?: string;
};
export type GateManifest = { version: 1; components: Partial<Record<Component, ComponentGate>> };

export type Fingerprint = {
  commit: string; branch: string; diffSha256: string; untracked: Record<string, string>;
  /** Path-scoped gates only: how HEAD relates to the qualified commit for the gated paths. */
  relation?: { qualifiedIsAncestor: boolean; scopedChangedSinceQualified: boolean };
};

export const MILESTONE_GATES = {
  milestone1: ['api', 'web'],
  milestone2: ['api', 'web', 'ap', 'model'],
} as const satisfies Record<string, readonly Component[]>;
export type Milestone = keyof typeof MILESTONE_GATES;

/** Everything the run Tower process loads from its checkout: source and schema, dependency lock and Bun/TS config. */
export const API_LOADED_PATHS: readonly string[] = ['src', 'package.json', 'bun.lock', 'bunfig.toml', 'tsconfig.json'];

/** Pure: a path-scoped api gate must cover every loaded path (an unscoped gate covers the whole repo). */
export function apiGateCoverageProblems(gate: Pick<ComponentGate, 'paths'> | undefined): string[] {
  if (!gate?.paths?.length) return [];
  const covered = (path: string) => gate.paths!.some((spec) => spec === '.' || spec === path || path.startsWith(`${spec.replace(/\/$/, '')}/`));
  return API_LOADED_PATHS.filter((path) => !covered(path)).map((path) => `api gate paths do not cover loaded ${path}`);
}

export const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

export function parseGateManifest(text: string): GateManifest {
  const value = JSON.parse(text) as GateManifest;
  if (value?.version !== 1 || typeof value.components !== 'object' || value.components === null) throw new Error('gates.json must be {version:1, components:{...}}');
  for (const [name, gate] of Object.entries(value.components)) {
    if (!(COMPONENTS as readonly string[]).includes(name)) throw new Error(`gates.json: unknown component ${name}`);
    if (gate?.paths !== undefined && (!Array.isArray(gate.paths) || gate.paths.some((path) => typeof path !== 'string' || !path || path.startsWith('-')))) throw new Error(`gates.json: ${name}.paths must be plain pathspecs`);
    if (!gate || typeof gate.qualified !== 'boolean' || typeof gate.repo !== 'string' || !/^[0-9a-f]{40}$/.test(gate.commit ?? '') || typeof gate.reviewer !== 'string' || !gate.reviewer) {
      throw new Error(`gates.json: ${name} needs qualified, repo, full 40-hex commit and reviewer`);
    }
  }
  return value;
}

/** Pure comparison so the refusal rules are unit-testable without git. */
export function compareFingerprint(gate: ComponentGate, observed: Fingerprint): string[] {
  const problems: string[] = [];
  if (!gate.qualified) problems.push('not qualified');
  if (gate.paths?.length) {
    // Path-scoped: unrelated commits may land on top, but the gated paths must be byte-identical to the
    // qualified commit, which must be an ancestor of HEAD.
    if (!observed.relation) problems.push('path-scoped relation to the qualified commit not observed');
    else {
      if (!observed.relation.qualifiedIsAncestor) problems.push(`qualified ${gate.commit.slice(0, 12)} is not an ancestor of HEAD ${observed.commit.slice(0, 12)}`);
      if (observed.relation.scopedChangedSinceQualified) problems.push(`gated paths changed in commits since ${gate.commit.slice(0, 12)}`);
    }
  } else if (observed.commit !== gate.commit) problems.push(`HEAD ${observed.commit.slice(0, 12)} != qualified ${gate.commit.slice(0, 12)}`);
  if (gate.branch && observed.branch !== gate.branch) problems.push(`branch ${observed.branch} != ${gate.branch}`);
  const diff = gate.diffSha256 ?? EMPTY_SHA256;
  if (observed.diffSha256 !== diff) problems.push(`tracked diff ${observed.diffSha256.slice(0, 12)} != qualified ${diff.slice(0, 12)}`);
  const expected = gate.untracked ?? {};
  for (const [path, sha] of Object.entries(expected)) {
    if (!(path in observed.untracked)) problems.push(`qualified untracked file missing: ${path}`);
    else if (observed.untracked[path] !== sha) problems.push(`untracked file changed: ${path}`);
  }
  for (const path of Object.keys(observed.untracked)) if (!(path in expected)) problems.push(`unreviewed untracked file: ${path}`);
  return problems;
}

async function gitStatus(repo: string, args: string[]): Promise<number> {
  const proc = Bun.spawn(['git', '-C', repo, ...args], { stdout: 'ignore', stderr: 'ignore' });
  return proc.exited;
}

async function git(repo: string, args: string[]): Promise<Buffer> {
  const proc = Bun.spawn(['git', '-C', repo, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args[0]} failed in ${repo}: ${err.trim().slice(0, 200)}`);
  return Buffer.from(out);
}

export async function observeFingerprint(repo: string, paths: string[] = [], qualifiedCommit?: string): Promise<Fingerprint> {
  const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
  const commit = (await git(repo, ['rev-parse', 'HEAD'])).toString().trim();
  const branch = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).toString().trim();
  const scope = paths.length ? ['--', ...paths] : [];
  const diffSha256 = sha(await git(repo, ['diff', 'HEAD', '--binary', ...scope]));
  const list = (await git(repo, ['ls-files', '--others', '--exclude-standard', '-z', ...scope])).toString().split('\0').filter(Boolean);
  const untracked = Object.fromEntries(list.sort().map((path) => [path, sha(readFileSync(join(repo, path)))]));
  const fingerprint: Fingerprint = { commit, branch, diffSha256, untracked };
  if (paths.length && qualifiedCommit) {
    if (!/^[0-9a-f]{40}$/.test(qualifiedCommit)) throw new Error('qualified commit must be 40 hex');
    // merge-base exits 1 when not an ancestor and 128 when the commit is unknown: both are "not an ancestor".
    const ancestor = await gitStatus(repo, ['merge-base', '--is-ancestor', qualifiedCommit, 'HEAD']);
    const changed = ancestor === 0 ? await gitStatus(repo, ['diff', '--quiet', qualifiedCommit, 'HEAD', '--', ...paths]) : 1;
    fingerprint.relation = { qualifiedIsAncestor: ancestor === 0, scopedChangedSinceQualified: changed !== 0 };
  }
  return fingerprint;
}

export type GuardInput = {
  config: Pick<RunConfig, 'runId' | 'topology' | 'model' | 'sources'>;
  manifest: GateManifest | null;
  canonicalWebRoot: string;
  realpath?: (path: string) => string;
};

/** Run-level refusals that hold for every milestone. */
export function guardRun({ config, manifest, canonicalWebRoot, realpath = realpathSync }: GuardInput): string[] {
  const problems: string[] = [];
  if (config.topology !== 'egress-v1') problems.push(`run ${config.runId} is not egress-v1 (legacy runs are not network-enforced)`);
  const safeReal = (path: string) => { try { return realpath(path); } catch { return resolve(path); } };
  const web = safeReal(config.sources.web);
  if (web === safeReal(canonicalWebRoot)) problems.push('run web source is the canonical live-watched checkout; use the isolated pilot checkout');
  const webGate = manifest?.components.web;
  if (!webGate) problems.push('gates.json has no web component naming the isolated web checkout');
  else if (safeReal(webGate.repo) !== web) problems.push(`run web source ${web} is not the gated web checkout ${safeReal(webGate.repo)}`);
  else if (!webGate.branch) problems.push('web gate must pin the isolated branch');
  problems.push(...apiGateCoverageProblems(manifest?.components.api));
  // Every gated component must be the source this run actually executes.
  const bindings: [string, ComponentGate | undefined, string][] = [
    ['api', manifest?.components.api, config.sources.tower],
    ['model', manifest?.components.model, config.sources.tower],
    ['ap', manifest?.components.ap, config.sources.autopilot],
  ];
  for (const [name, gate, source] of bindings) if (gate && safeReal(gate.repo) !== safeReal(source)) problems.push(`gated ${name} repo is not the run's ${name === 'ap' ? 'Autopilot' : 'Tower'} source`);
  // The Autopilot image is built from a git archive of the run's recorded revision: it must be the gated commit.
  const apGate = manifest?.components.ap;
  if (apGate && config.sources.autopilotRevision !== apGate.commit) problems.push(`run Autopilot image revision ${config.sources.autopilotRevision.slice(0, 12)} != gated ${apGate.commit.slice(0, 12)}`);
  return problems;
}

export function milestoneGateProblems(milestone: Milestone, manifest: GateManifest | null, observed: Partial<Record<Component, Fingerprint>>, extra: { modelRun: boolean; deterministic?: boolean; egressProblem: string | null }): string[] {
  const problems: string[] = [];
  for (const component of MILESTONE_GATES[milestone]) {
    if (component === 'model' && extra.deterministic && !extra.modelRun) continue;
    const gate = manifest?.components[component];
    if (!gate) { problems.push(`${component}: no gate`); continue; }
    const fp = observed[component];
    if (!fp) { problems.push(`${component}: fingerprint not observed`); continue; }
    for (const issue of compareFingerprint(gate, fp)) problems.push(`${component}: ${issue}`);
  }
  if (milestone === 'milestone2') {
    if (!extra.modelRun && !extra.deterministic) problems.push('model: run was not initialised with --with-model');
    if (extra.egressProblem) problems.push(`egress: ${extra.egressProblem}`);
  }
  return problems;
}

export const EGRESS_PROBE_IDENTITIES = ['root-after-route-attempt', 'net-admin-probe-after-route-rewrite'] as const;
export type EgressProbeReport = { at: string; failures: number; checked: number; agentUser?: string; results: { identity: string }[] };

/** Pure: the report proves the current boundary only if complete, failure-free and taken after the Autopilot container started. */
export function judgeEgressProbe(report: EgressProbeReport, requireModel: boolean, autopilotStartedAt: string | null): string | null {
  if (report.failures !== 0) return `${report.failures} egress failures`;
  const identities = new Set(report.results.map((r) => r.identity));
  const required = [...EGRESS_PROBE_IDENTITIES, ...(report.agentUser ? [report.agentUser] : []), ...(requireModel ? ['model-container-namespace'] : [])];
  if (!report.agentUser) return 'probe report has no agent user pass';
  const missing = required.filter((id) => !identities.has(id));
  if (missing.length) return `probe passes missing: ${missing.join(', ')}`;
  if (!autopilotStartedAt) return 'Autopilot container start time unknown';
  if (!(Date.parse(report.at) > Date.parse(autopilotStartedAt))) return 'probe predates the current Autopilot container start (rerun after restart)';
  return null;
}

/** Latest egress-probe evidence (by timestamp in the file name), judged against the exact Autopilot container start. */
export function latestEgressProbeProblem(evidenceDir: string, requireModel: boolean, autopilotStartedAt: string | null): string | null {
  if (!existsSync(evidenceDir)) return 'no evidence directory';
  const files = readdirSync(evidenceDir).filter((f) => /^egress-probe-\d+\.json$/.test(f)).sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
  const last = files.at(-1);
  if (!last) return 'no egress-probe evidence';
  return judgeEgressProbe(JSON.parse(readFileSync(join(evidenceDir, last), 'utf8')) as EgressProbeReport, requireModel, autopilotStartedAt);
}

/**
 * The run's Tower process loads its source once at start. It runs the gated source only if it started
 * after the newest modification of any gated file (ps start times have 1 s resolution, so equality refuses).
 */
export function loadedSourceProblem(processStartMs: number | null, newestSourceMtimeMs: number | null): string | null {
  if (processStartMs === null) return 'run Tower process not running or not provably owned';
  if (newestSourceMtimeMs === null) return 'gated Tower source files could not be read';
  if (newestSourceMtimeMs >= processStartMs) return 'gated Tower source changed after the run Tower started; restart it (stop/up --only tower)';
  return null;
}

/** Newest mtime among tracked and untracked non-ignored files under the pathspecs; a missing tracked file counts as now. */
export async function newestSourceMtime(repo: string, paths: string[]): Promise<number | null> {
  try {
    const tracked = (await git(repo, ['ls-files', '-z', '--', ...paths])).toString().split('\0').filter(Boolean);
    const untracked = (await git(repo, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths])).toString().split('\0').filter(Boolean);
    let newest = 0;
    for (const path of [...tracked, ...untracked]) {
      const full = join(repo, path);
      newest = Math.max(newest, existsSync(full) ? statSync(full).mtimeMs : Date.now());
    }
    return newest;
  } catch {
    return null;
  }
}
