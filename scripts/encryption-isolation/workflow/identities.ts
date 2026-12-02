// Durable-identity precondition (ENC-03 F12 residual): every synthetic npub that the workflow exposes
// (A, B, C and the bot) must already be a durable Tower identity, i.e. a user_profiles or
// flightdeck_pg_actors row, before it appears in any invitation or membership. Otherwise another party
// could pre-claim that npub as its workspace key. This is a fixture precondition of the test, not a
// fix for the missing proof of possession.
//
// The runner only VERIFIES the precondition (read-only query in the run's own Postgres). How the rows
// are created must be an agreed trusted bootstrap; the runner does not guess one.
import { nip19 } from 'nostr-tools';
import type { RunConfig, RunResources } from '../lib';
import { ownedContainerId } from './server-scan';

export function assertNpub(npub: string): string {
  if (!/^npub1[02-9ac-hj-np-z]{58}$/.test(npub)) throw new Error('not a canonical npub');
  if (nip19.decode(npub).type !== 'npub') throw new Error('not an npub');
  return npub;
}

/** Query text with validated literals only (bech32 alphabet cannot contain quotes). */
export function durableIdentityQuery(npubs: readonly string[]): string {
  const list = npubs.map((npub) => `'${assertNpub(npub)}'`).join(',');
  return `SELECT 'profile', user_npub FROM user_profiles WHERE user_npub IN (${list}) UNION ALL SELECT 'actor', npub FROM flightdeck_pg_actors WHERE npub IN (${list});`;
}

export type DurableStatus = Record<string, { profile: boolean; actor: boolean; durable: boolean }>;

export function parseDurableRows(npubs: readonly string[], output: string): DurableStatus {
  const status: DurableStatus = Object.fromEntries(npubs.map((npub) => [npub, { profile: false, actor: false, durable: false }]));
  for (const line of output.split('\n')) {
    const [kind, npub] = line.trim().split('|');
    const row = npub ? status[npub] : undefined;
    if (!row) continue;
    if (kind === 'profile') row.profile = true;
    if (kind === 'actor') row.actor = true;
    row.durable = row.profile || row.actor;
  }
  return status;
}

export async function checkDurableIdentities(runId: string, config: RunConfig, state: RunResources, labelled: Record<string, string>): Promise<{ status: Record<string, DurableStatus[string]>; missing: string[] }> {
  const pg = await ownedContainerId(runId, state, config.names.postgres);
  if (!pg) throw new Error('run postgres container not found or not owned');
  const npubs = Object.values(labelled);
  const proc = Bun.spawn(['docker', 'exec', pg, 'psql', '-U', config.names.database, '-d', config.names.database, '-At', '-v', 'ON_ERROR_STOP=1', '-c', durableIdentityQuery(npubs)], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`durable identity query failed: ${err.trim().slice(0, 200)}`);
  const byNpub = parseDurableRows(npubs, out);
  const status = Object.fromEntries(Object.entries(labelled).map(([label, npub]) => [label, byNpub[npub]!]));
  return { status, missing: Object.entries(status).filter(([, row]) => !row.durable).map(([label]) => label) };
}

// ---------- trusted fixture provisioning (bootstrap-identities) ----------
// Explicit test-fixture provisioning, approved for this harness only. It is NOT the product's identity
// flow and NOT a proof-of-possession fix. It mirrors ensureUserProfile exactly (insert user_npub, keep
// any existing row) for the run's own generated synthetic npubs only, and refuses if any of those npubs is
// already registered as someone's workspace key (pre-claim). An npub that already has a
// flightdeck_pg_actors row (for example the Autopilot bot's agent actor) is already durable: it is
// skipped, so it never gains a second, human identity kind. Actors are read, never written.

/** One transaction: schema present, no pre-claim, report existing actors, insert-if-absent for the rest. Public npubs only. */
export function bootstrapSql(npubs: readonly string[]): string {
  if (!npubs.length) throw new Error('no identities to bootstrap');
  const list = npubs.map((npub) => `'${assertNpub(npub)}'`).join(',');
  return [
    'BEGIN;',
    'DO $enciso$ BEGIN',
    "  IF to_regclass('public.user_profiles') IS NULL OR to_regclass('public.user_workspace_keys') IS NULL OR to_regclass('public.flightdeck_pg_actors') IS NULL THEN RAISE EXCEPTION 'enc-iso bootstrap: Tower schema not initialised'; END IF;",
    `  IF EXISTS (SELECT 1 FROM user_workspace_keys WHERE ws_key_npub IN (${list})) THEN RAISE EXCEPTION 'enc-iso bootstrap: a synthetic npub is already registered as a workspace key (pre-claim)'; END IF;`,
    'END $enciso$;',
    `SELECT 'actor|' || npub FROM flightdeck_pg_actors WHERE npub IN (${list});`,
    `WITH inserted AS (INSERT INTO user_profiles (user_npub) SELECT npub FROM unnest(ARRAY[${list}]::text[]) AS t(npub) WHERE NOT EXISTS (SELECT 1 FROM flightdeck_pg_actors a WHERE a.npub = t.npub) ON CONFLICT (user_npub) DO NOTHING RETURNING user_npub)`,
    "SELECT 'inserted|' || user_npub FROM inserted;",
    'COMMIT;',
  ].join('\n');
}

export function parseBootstrapOutput(output: string): { inserted: string[]; existingActors: string[] } {
  const lines = output.split('\n').map((line) => line.trim());
  const take = (prefix: string) => lines.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
  return { inserted: take('inserted|'), existingActors: take('actor|') };
}

export type BootstrapReport = {
  at: string;
  provenance: 'trusted test-fixture provisioning (harness only; not the product identity flow; not a PoP fix)';
  identities: Record<string, string>;
  inserted: string[];
  /** Already durable as an actor (e.g. the bot's agent actor): skipped, kind untouched. */
  skippedExistingActor: string[];
  /** Already had a user profile. */
  alreadyPresent: string[];
  verification: Record<string, DurableStatus[string]>;
};

/**
 * Guards run before any write; `runSql` is called only when they all pass. Dependencies are injected
 * so the refusal ordering is unit-testable without Docker.
 */
export async function bootstrapIdentities(deps: {
  guardProblems: () => Promise<string[]>;
  identities: Record<string, string>;
  runSql: (sql: string) => Promise<string>;
  verify: (labelled: Record<string, string>) => Promise<{ status: Record<string, DurableStatus[string]>; missing: string[] }>;
}): Promise<BootstrapReport> {
  const problems = await deps.guardProblems();
  if (problems.length) throw new Error(`bootstrap refused before any write: ${problems.join('; ')}`);
  const npubs = Object.values(deps.identities);
  if (new Set(npubs).size !== npubs.length) throw new Error('bootstrap refused: duplicate identities');
  const { inserted, existingActors } = parseBootstrapOutput(await deps.runSql(bootstrapSql(npubs)));
  if ([...inserted, ...existingActors].some((npub) => !npubs.includes(npub))) throw new Error('bootstrap reported an unexpected identity');
  if (inserted.some((npub) => existingActors.includes(npub))) throw new Error('bootstrap inserted a profile for an existing actor');
  const verified = await deps.verify(deps.identities);
  if (verified.missing.length) throw new Error(`bootstrap verification failed: ${verified.missing.join(', ')}`);
  return {
    at: new Date().toISOString(),
    provenance: 'trusted test-fixture provisioning (harness only; not the product identity flow; not a PoP fix)',
    identities: deps.identities,
    inserted: Object.entries(deps.identities).filter(([, npub]) => inserted.includes(npub)).map(([label]) => label),
    skippedExistingActor: Object.entries(deps.identities).filter(([, npub]) => existingActors.includes(npub)).map(([label]) => label),
    alreadyPresent: Object.entries(deps.identities).filter(([, npub]) => !inserted.includes(npub) && !existingActors.includes(npub)).map(([label]) => label),
    verification: verified.status,
  };
}

/** Executes SQL from stdin inside the exact run-owned Postgres container against the declared run DB. */
export async function runSqlInRunPostgres(runId: string, config: RunConfig, state: RunResources, sql: string): Promise<string> {
  const pg = await ownedContainerId(runId, state, config.names.postgres);
  if (!pg) throw new Error('run postgres container not found or not owned');
  const proc = Bun.spawn(['docker', 'exec', '-i', pg, 'psql', '-U', config.names.database, '-d', config.names.database, '-q', '-At', '-v', 'ON_ERROR_STOP=1'], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  proc.stdin.write(sql);
  await proc.stdin.end();
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`bootstrap SQL failed: ${err.trim().slice(0, 300)}`);
  return out;
}
