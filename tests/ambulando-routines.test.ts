import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { config } from '../src/config';
import { closeDb, setDb } from '../src/db';
import { closeAppData } from '../src/app-data/connections';
import { digest, type Manifest } from '../src/app-data/manifest';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { createCoreWorkspace } from '../src/services/core-workspaces';
import { createApp } from '../src/server';
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';
import { enableInMemoryStorageForTest, resetInMemoryStorageForTest } from '../src/services/storage';
import { ROUTINES_APP_SLUG, routinesManifest, routinesSuccessor } from '../src/apps/ambulando-routines/manifest';
import * as C from '../src/apps/ambulando-routines/contract';

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
if (fixture && (!['localhost', '127.0.0.1'].includes(new URL(fixture).hostname) || !new URL(fixture).pathname.startsWith('/core_fixture'))) throw Error('Only explicit disposable localhost core_fixture database permitted');

describe.skipIf(!fixture)('Ambulando Routines on NStack App Data (isolated PostgreSQL)', () => {
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const name = 'core_fixture_routines_' + randomUUID().replaceAll('-', '');
  const database = new URL(base); database.pathname = '/' + name;
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const sql = postgres(database.toString(), { max: 8, onnotice: () => {} });
  const secret = (label: string) => new Uint8Array(createHash('sha256').update('routines-fixture:' + label).digest());
  const npub = (label: string) => nip19.npubEncode(getPublicKey(secret(label)));
  const wsA = randomUUID(), wsB = randomUUID(), routineId = randomUUID(), deviceId = randomUUID(), otherDevice = randomUUID();
  const actors: Record<string, string> = {};
  const oldRuntime = process.env.NSTACK_APP_DATA_RUNTIME_URL, oldProvisioner = process.env.NSTACK_APP_DATA_PROVISIONER_URL;
  const oldAdmin = config.adminNpub, oldService = config.service.npub;
  let server: ReturnType<typeof Bun.serve>;
  const appNpub = () => npub(ROUTINES_APP_SLUG);
  const baseOf = (workspaceId: string): C.AppBase => ({ workspaceId, appNpub: appNpub() });
  const checksum = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  const signed = async (route: string, method: string, body?: object | Uint8Array, actor = 'owner') => {
    const url = server.url.origin + route;
    const raw = body === undefined ? undefined : body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body));
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', method], ...(raw ? [['payload', checksum(raw)]] : [])] }, secret(actor));
    return fetch(url, { method, headers: { authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'), 'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json' }, body: raw as BodyInit | undefined });
  };
  const send = async (plan: C.HttpPlan, actor = 'owner') => { const r = await signed(plan.path, plan.method, plan.body, actor); return { status: r.status, body: await r.json().catch(() => ({})) as any }; };
  const app = (tail: string, ws = wsA) => `${C.appBase(baseOf(ws))}/${tail}`;
  const mid = () => randomUUID();
  const ids = { version: randomUUID(), version2: randomUUID(), approval: randomUUID(), approval2: randomUUID() };
  const query = async <T>(table: string, column: string, value: string, actor = 'owner', ws = wsA) => {
    const r = await send(C.queryPlan(baseOf(ws), table, { where: [{ column, op: 'eq', value }] }), actor);
    expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body.rows as T[];
  };
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

  const grant = async (ws: string, resource: string, grants: { actor: string; read: boolean; write: boolean; manage: boolean }[]) => {
    const cur = await send({ method: 'GET', path: app('resources/' + resource, ws) });
    const r = await send({ method: 'POST', path: app('resources/' + resource + '/grants', ws), body: { expected_revision: cur.body.resource.revision, grants: grants.map(g => ({ principal_type: 'actor', principal_id: actors[g.actor], read: g.read, write: g.write, manage: g.manage })) } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  };
  const getRow = async (table: string, key: string, actor = 'owner', ws = wsA) => (await send({ method: 'GET', path: C.rowPath(baseOf(ws), table, key) }, actor));
  const rowOf = async <T>(table: string, key: string, actor = 'owner', ws = wsA) => { const r = await getRow(table, key, actor, ws); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body.row as T; };
  const steps = (): (C.StepSpec & { id: string })[] => [
    { id: randomUUID(), step_key: 'gather', kind: 'agent', title: 'Review tasks', permissions: ['tasks.read'], config_json: JSON.stringify({ prompt: 'List outstanding tasks' }) },
    { id: randomUUID(), step_key: 'rank', kind: 'function', title: 'Pick three', depends_on: ['gather'], permissions: [], function_source: 'return input.slice(0,3)' },
  ];
  const triggers = () => [{ id: randomUUID(), trigger_key: 'weekday-8am', kind: 'schedule', config_json: JSON.stringify({ cron: '0 8 * * 1-5' }) }];

  const installAppData = () => {
    const child = Bun.spawnSync(['bun', 'scripts/app-data-install.ts'], { env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: database.toString() }, stdout: 'pipe', stderr: 'pipe' });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
  };
  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${name}"`); await ensureRuntimeSchema(sql); setDb(sql);
    config.adminNpub = npub('owner'); config.service.npub = npub('service');
    await createCoreWorkspace(npub('owner'), npub('service'), { workspace_id: wsA, name: 'Routines A' }, sql);
    await createCoreWorkspace(npub('bowner'), npub('service'), { workspace_id: wsB, name: 'Routines B' }, sql);
    for (const label of ['owner', 'agent', 'reader', 'stranger', 'outsider', 'bowner']) {
      const [a] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${npub(label)},'human') ON CONFLICT(npub) DO UPDATE SET npub=EXCLUDED.npub RETURNING id`;
      actors[label] = a.id;
    }
    for (const label of ['agent', 'reader', 'stranger']) await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${wsA},${actors[label]},'member') ON CONFLICT DO NOTHING`;
    installAppData();
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD 'app_data_fixture_owner'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD 'app_data_fixture_runtime'`);
    const owner = new URL(database); owner.username = 'nstack_app_owner'; owner.password = 'app_data_fixture_owner';
    const runtime = new URL(database); runtime.username = 'nstack_app_runtime'; runtime.password = 'app_data_fixture_runtime';
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = owner.toString(); process.env.NSTACK_APP_DATA_RUNTIME_URL = runtime.toString();
    enableInMemoryStorageForTest();
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: createApp({ legacyDomainInstalled: false, agentCeiling: unclassifiedFixtureCeiling }).fetch });
  }, 60000);
  afterAll(async () => {
    server?.stop(true); resetInMemoryStorageForTest(); await closeAppData(); config.adminNpub = oldAdmin; config.service.npub = oldService;
    if (oldRuntime === undefined) delete process.env.NSTACK_APP_DATA_RUNTIME_URL; else process.env.NSTACK_APP_DATA_RUNTIME_URL = oldRuntime;
    if (oldProvisioner === undefined) delete process.env.NSTACK_APP_DATA_PROVISIONER_URL; else process.env.NSTACK_APP_DATA_PROVISIONER_URL = oldProvisioner;
    await closeDb(); await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`); await admin.end();
  });

  const install = (m: Manifest, expectedVersion = 0, expectedSha: string | null = null, actor = 'owner', ws = wsA) =>
    send({ method: 'POST', path: app('installation', ws), body: { manifest: m, manifest_sha256: digest(m), expected_version: expectedVersion, expected_sha256: expectedSha } }, actor);

  test('migration: preview writes nothing; only the owner installs; stale base conflicts; success is exact and idempotent', async () => {
    const m = routinesManifest();
    const preview = await send({ method: 'POST', path: app('installation/preview'), body: { manifest: m } });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(await sql`SELECT 1 FROM nstack_app.registrations WHERE workspace_id=${wsA}`).toHaveLength(0);
    expect((await install(m, 0, null, 'agent')).status).toBe(404);
    expect((await install(m, 0, null, 'outsider')).status).toBe(404);
    expect((await install(m, 3, 'f'.repeat(64))).status).toBe(409);
    const ok = await install(m);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await install(m)).status).toBe(200); // exact retry returns the original approval
    const caps = await send({ method: 'GET', path: app('capabilities') }, 'agent');
    expect(caps.status, JSON.stringify(caps.body)).toBe(200);
    expect(caps.body.ready).toBe(true);
    expect(caps.body.manifest_sha256).toBe(digest(m));
    expect(caps.body.tables.map((t: any) => t.name).sort()).toEqual(Object.keys(m.tables).sort());
  });

  test('fresh and upgraded ledgers deny bound starts and preserve historical events', async () => {
    const capabilities = async () => (await sql`
      SELECT to_regprocedure('nstack_app.append_bound_run(uuid,text,uuid,uuid,jsonb,text,bigint)') IS NOT NULL AS bound,
        has_function_privilege('nstack_app_runtime',
          'nstack_app.append_execution(uuid,text,uuid,uuid,jsonb,text,bigint)', 'EXECUTE') AS ordinary,
        has_table_privilege('nstack_app_runtime','nstack_app.execution_events','INSERT') AS direct,
        has_table_privilege('nstack_app_runtime','nstack_app.execution_deliveries','INSERT') AS receipts`)[0];
    const fresh = await capabilities();
    expect(fresh).toEqual({ bound: false, ordinary: true, direct: false, receipts: false });

    // Simulate the old signature and receipt metadata without restoring the retired implementation.
    await sql.begin(async tx => {
      await tx.unsafe(`
        SET LOCAL ROLE nstack_app_owner;
        CREATE FUNCTION nstack_app.append_bound_run(uuid,text,uuid,uuid,jsonb,text,bigint)
          RETURNS nstack_app.execution_events LANGUAGE sql AS 'SELECT NULL::nstack_app.execution_events';
        RESET ROLE;
        ALTER TABLE nstack_app.execution_deliveries ADD COLUMN service_actor_id uuid
          REFERENCES public.flightdeck_pg_actors(id) ON DELETE RESTRICT;
        CREATE UNIQUE INDEX execution_delivery_author ON nstack_app.execution_deliveries(message_id,service_actor_id);
      `);
    });
    expect((await capabilities()).bound).toBe(true);
    const [legacy] = await sql`INSERT INTO nstack_app.execution_events(workspace_id,app_npub,channel_id,
      actor_id,action,subject_id,binding_id,intent,recorded_at,expires_at) VALUES
      (${wsA},${appNpub()},${randomUUID()},${randomUUID()},'claim',${randomUUID()},${randomUUID()},
       ${sql.json({occurrence_id:randomUUID()})},now()-interval '1 day',now()-interval '23 hours') RETURNING *`;
    installAppData();
    expect(await capabilities()).toEqual(fresh);
    expect(await sql`SELECT * FROM nstack_app.execution_events WHERE id=${legacy.id}`).toEqual([legacy]);
    expect(await sql`SELECT to_regclass('nstack_app.execution_delivery_author') IS NOT NULL AS retained`)
      .toMatchObject([{ retained: true }]);
  });

  test('migration rollback: a non-additive change is refused and leaves the approved schema and rows intact', async () => {
    const m = routinesManifest(2); delete (m.tables.run_jobs.columns.state as any).transitions;
    const before = await send({ method: 'GET', path: app('manifest') });
    const bad = await install(m, 1, digest(routinesManifest()));
    expect(bad.status).toBe(409);
    const after = await send({ method: 'GET', path: app('manifest') });
    expect(after.body).toEqual(before.body);
    expect(await sql`SELECT version FROM nstack_app.manifests WHERE workspace_id=${wsA} AND version=2`).toHaveLength(0);
  });

  // ---------------------------------------------------------------- authoring, approval, versions
  let routine: C.Routine, version: C.RoutineVersion, stepRows: C.RoutineStep[], triggerRows: C.RoutineTrigger[], approval: C.RoutineApproval;
  const specSteps = steps(), specTriggers = triggers();
  const loadVersion = async (versionId: string, actor = 'owner') => ({
    version: await rowOf<C.RoutineVersion>('routine_versions', versionId, actor),
    steps: await query<C.RoutineStep>('routine_steps', 'version_id', versionId, actor),
    triggers: await query<C.RoutineTrigger>('routine_triggers', 'version_id', versionId, actor),
  });

  test('authoring: scoped agent proposes an immutable version atomically; strangers and readers cannot write', async () => {
    expect((await send({ method: 'PUT', path: app('resources/' + routineId), body: { expected_revision: '0' } })).status).toBe(200);
    await grant(wsA, routineId, [{ actor: 'agent', read: true, write: true, manage: false }, { actor: 'reader', read: true, write: false, manage: false }]);
    const create = (key: string, data: object, actor: string) => send(C.insertRow(baseOf(wsA), 'routines', key, data, key, mid()), actor);
    expect((await create(routineId, { name: 'Morning briefing', assigned_device_id: deviceId }, 'stranger')).status).toBe(404);
    expect((await create(routineId, { name: 'Morning briefing', assigned_device_id: deviceId }, 'reader')).status).toBe(404);
    const made = await create(routineId, { name: 'Morning briefing', assigned_device_id: deviceId }, 'agent');
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    routine = await rowOf('routines', routineId);
    expect(routine).toMatchObject({ state: 'active', max_concurrent_runs: 1, missed_schedule: 'catch_up_once', active_approval_id: null });

    const input: C.ProposalInput = { routineId, versionId: ids.version, versionNo: 1, summary: 'Review outstanding tasks at 8am on weekdays and pick three', assignedDeviceId: deviceId, steps: specSteps, triggers: specTriggers, outputs: [{ name: 'priorities', type: 'text' }] };
    expect((await send(C.planProposal(baseOf(wsA), input, mid()), 'stranger')).status).toBe(404);
    expect((await send(C.planProposal(baseOf(wsA), input, mid()), 'outsider')).status).toBe(404);
    expect((await send(C.planProposal(baseOf(wsA), input, mid()), 'reader')).status).toBe(404);
    const proposed = await send(C.planProposal(baseOf(wsA), input, mid()), 'agent');
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(200);
    ({ version, steps: stepRows, triggers: triggerRows } = await loadVersion(ids.version, 'reader'));
    expect(version.state).toBe('proposed'); expect(stepRows).toHaveLength(2); expect(triggerRows).toHaveLength(1);
    expect(() => C.verifyVersionContent(version, stepRows, triggerRows)).not.toThrow();
    // a half-written proposal is impossible: duplicate step key inside the batch rolls back version and steps together
    const half = { ...input, versionId: randomUUID(), versionNo: 2, triggers: triggers(), steps: [...steps(), { ...steps()[0], step_key: 'rank' }] };
    const dupe = C.planProposal(baseOf(wsA), { ...half, steps: half.steps.slice(0, 2) }, mid());
    (dupe.body!.ops as any[]).push({ ...(dupe.body!.ops as any[])[2], key: randomUUID() }); // second step with an existing step_key
    const dupeRes = await send(dupe, 'agent'); expect(dupeRes.status, JSON.stringify(dupeRes.body)).toBe(422);
    expect(await getRow('routine_versions', half.versionId, 'owner')).toMatchObject({ status: 404 });
    expect(() => C.planProposal(baseOf(wsA), { ...input, steps: [{ ...steps()[0], depends_on: ['missing'] }] }, mid())).toThrow('bad_graph');
  });

  test('versions are immutable: edits to approved content are refused and any tampering is detected by digest', async () => {
    const s = stepRows[1];
    for (const patch of [{ title: 'changed' }, { function_source: 'return []' }]) {
      const r = await send(C.updateRow(baseOf(wsA), 'routine_steps', s.id, s.row_version, patch, mid()), 'agent');
      expect(r.status).toBe(400); expect(r.body.code).toBe('immutable_column');
    }
    const tampered = structuredClone(stepRows); tampered[1].function_source = 'exfiltrate()';
    expect(() => C.verifyVersionContent(version, tampered, triggerRows)).toThrow('digest_mismatch');
    expect(() => C.verifyVersionContent(version, stepRows.slice(0, 1), triggerRows)).toThrow('digest_mismatch');
    const widened = structuredClone(stepRows); widened[0].permissions = ['tasks.read', 'files.write'];
    expect(() => C.verifyVersionContent(version, widened, triggerRows)).toThrow();
    const review = C.approvalReview(version, stepRows, triggerRows);
    expect(review.assigned_device_id).toBe(deviceId);
    expect(review.steps.find(x => x.step_key === 'gather')!.permissions).toEqual(['tasks.read']);
  });

  test('approval needs manage: the agent cannot approve; the owner approves once; unapproved versions cannot run', async () => {
    const plan = C.planApproval(baseOf(wsA), { routine, version, steps: stepRows, triggers: triggerRows, approvalId: ids.approval }, mid());
    expect((await send(plan, 'agent')).status).toBe(404);
    expect((await send(plan, 'reader')).status).toBe(404);
    expect((await send(plan, 'stranger')).status).toBe(404);
    const direct = await send(C.insertRow(baseOf(wsA), 'routine_approvals', ids.approval, { version_id: version.id, definition_sha256: version.definition_sha256, permissions_sha256: version.permissions_sha256, device_id: deviceId }, routineId, mid()), 'agent');
    expect(direct.status).toBe(404);
    expect(await getRow('routine_approvals', ids.approval)).toMatchObject({ status: 404 });
    const pointer = await send(C.updateRow(baseOf(wsA), 'routines', routineId, routine.row_version, { active_approval_id: ids.approval }, mid()), 'agent');
    expect(pointer.status).toBeGreaterThanOrEqual(404); // approval row does not exist: no forged pointer
    expect((await rowOf<C.Routine>('routines', routineId)).active_approval_id).toBeNull();

    const ok = await send(plan, 'owner');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    routine = await rowOf('routines', routineId); approval = await rowOf('routine_approvals', ids.approval);
    expect(routine.active_approval_id).toBe(ids.approval);
    expect(approval).toMatchObject({ version_id: ids.version, definition_sha256: version.definition_sha256, device_id: deviceId });
    // one approval per exact version
    const again = await send(C.insertRow(baseOf(wsA), 'routine_approvals', randomUUID(), { version_id: version.id, definition_sha256: version.definition_sha256, permissions_sha256: version.permissions_sha256, device_id: deviceId }, routineId, mid()));
    expect(again.status).toBe(422);
    // approval rows are immutable and have no update verb
    expect((await send(C.updateRow(baseOf(wsA), 'routine_approvals', ids.approval, approval.row_version, { note: 'x' }, mid()))).status).toBeGreaterThanOrEqual(400);
    expect(() => C.verifyExecutable({ routine, version: { ...version, state: 'proposed' }, steps: stepRows, triggers: triggerRows, approval, deviceId })).not.toThrow();
    expect(() => C.verifyExecutable({ routine, version, steps: stepRows, triggers: triggerRows, approval, deviceId: otherDevice })).toThrow('device_mismatch');
    expect(() => C.verifyExecutable({ routine: { ...routine, state: 'paused' }, version, steps: stepRows, triggers: triggerRows, approval, deviceId })).toThrow('routine_not_active');
  });

  // ---------------------------------------------------------------- devices
  test('devices are actor-private with the documented execution defaults', async () => {
    const made = await send(C.insertRow(baseOf(wsA), 'devices', deviceId, { name: 'Mac Mini', platform: 'macos' }, null, mid()));
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const row = await rowOf<any>('devices', deviceId);
    expect(row).toMatchObject({ max_agent_jobs: 10, max_function_jobs: 5, reserved_interactive: 2, max_queued_jobs: 500, max_runs_per_routine: 1, missed_schedule: 'catch_up_once', status: 'online' });
    expect((await getRow('devices', deviceId, 'agent')).status).toBe(404);
    expect((await send({ method: 'POST', path: app('tables/devices/query'), body: { limit: 10 } }, 'agent')).body.rows).toEqual([]);
    const seen = await send(C.updateRow(baseOf(wsA), 'devices', deviceId, row.row_version, { last_seen_at: '2026-12-15T08:00:00Z' }, mid()));
    expect(seen.status).toBe(200);
    const older = await send(C.updateRow(baseOf(wsA), 'devices', deviceId, seen.body.row.row_version, { last_seen_at: '2026-12-15T07:00:00Z' }, mid()));
    expect(older.status).toBe(409); // monotonic heartbeat
  });

  // ---------------------------------------------------------------- triggers, dedup, claims, fencing
  const runId = randomUUID(), jobId = randomUUID();
  const exec = () => ({ routine, version, steps: stepRows, triggers: triggerRows, approval, deviceId });
  let job: C.RunJob;
  const occ = (key: string, ids2 = { o: randomUUID(), r: randomUUID(), j: randomUUID() }): [C.HttpPlan, typeof ids2] => [C.planOccurrence(baseOf(wsA), exec(), { occurrenceId: ids2.o, runId: ids2.r, trigger_key: 'weekday-8am', trigger_kind: 'schedule', occurrence_key: key, occurredAt: '2026-12-15T08:00:00Z', nowIso: '2026-12-15T08:00:01Z', jobs: [{ id: ids2.j, step_key: 'gather', kind: 'agent' }] }, mid()), ids2];

  test('dedup: concurrent deliveries of one occurrence create exactly one run; a later occurrence is independent', async () => {
    const plans = Array.from({ length: 6 }, () => occ('2026-12-15T08:00Z', { o: randomUUID(), r: randomUUID(), j: randomUUID() }));
    plans[0] = occ('2026-12-15T08:00Z', { o: randomUUID(), r: runId, j: jobId });
    const results = await Promise.all(plans.map(([plan]) => send(plan)));
    expect(results.filter(r => r.status === 200)).toHaveLength(1);
    for (const r of results.filter(r => r.status !== 200)) expect(C.classifyFailure(r.status, r.body)).toBe('duplicate');
    expect((await query<any>('routine_runs', 'routine_id', routineId)).length).toBe(1);
    expect((await query<any>('trigger_occurrences', 'routine_id', routineId)).length).toBe(1);
    // the losing batches left no orphan runs or jobs
    expect((await query<any>('run_jobs', 'run_id', runId)).length).toBe(1);
    for (const [, x] of plans.slice(1)) { expect((await getRow('routine_runs', x.r)).status).toBe(404); expect((await getRow('run_jobs', x.j)).status).toBe(404); }
    const next = await send(occ('2026-12-16T08:00Z')[0]);
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    const run = await rowOf<any>('routine_runs', runId);
    expect(run).toMatchObject({ version_id: ids.version, approval_id: ids.approval, state: 'queued', device_id: deviceId });
    // an unapproved or foreign trigger cannot start a run
    expect(() => C.planOccurrence(baseOf(wsA), exec(), { occurrenceId: randomUUID(), runId: randomUUID(), trigger_key: 'nope', trigger_kind: 'schedule', occurrence_key: 'x', occurredAt: 'x', nowIso: 'x', jobs: [] }, mid())).toThrow('bad_input');
    expect(() => C.planOccurrence(baseOf(wsA), exec(), { occurrenceId: randomUUID(), runId: randomUUID(), trigger_key: 'weekday-8am', trigger_kind: 'schedule', occurrence_key: 'y', occurredAt: 'x', nowIso: 'x', jobs: [{ id: randomUUID(), step_key: 'rank', kind: 'function' }] }, mid())).toThrow('bad_input');
  });

  test('claim: N simultaneous claimants at one row_version produce exactly one owner and fence 1', async () => {
    job = await rowOf('run_jobs', jobId);
    expect(job).toMatchObject({ state: 'queued', fence: '0', device_id: deviceId });
    expect(() => C.planClaim(baseOf(wsA), job, { deviceId: otherDevice, workerId: 'w', nowMs: Date.now(), leaseMs: 1000 }, mid())).toThrow('wrong_device');
    const now = Date.parse('2026-12-15T08:00:05Z');
    const claims = Array.from({ length: 8 }, (_, i) => C.planClaim(baseOf(wsA), job, { deviceId, workerId: 'worker-' + i, nowMs: now, leaseMs: 60_000 }, mid()));
    expect((await send(claims[0].plan, 'reader')).status).toBe(404);
    const results = await Promise.all(claims.map(c => send(c.plan, 'owner')));
    const winners = results.map((r, i) => ({ r, i })).filter(x => x.r.status === 200);
    expect(winners).toHaveLength(1);
    for (const x of results.filter(r => r.status !== 200)) expect(C.classifyFailure(x.status, x.body)).toBe('stale');
    const w = winners[0];
    const row = await rowOf<C.RunJob>('run_jobs', jobId);
    expect(row).toMatchObject({ state: 'claimed', fence: '1', claimed_by: 'worker-' + w.i });
    leaseA = { ...claims[w.i].lease, rowVersion: row.row_version };
    // claiming a job that is not queued is refused locally and by the server
    expect(() => C.planClaim(baseOf(wsA), row, { deviceId, workerId: 'late', nowMs: now, leaseMs: 1000 }, mid())).toThrow('job_not_claimable');
  });
  let leaseA!: C.Lease, leaseB!: C.Lease;

  test('fencing: after lease expiry and reclaim, the stale worker cannot heartbeat or complete and persists nothing', async () => {
    const now0 = Date.parse('2026-12-15T08:00:10Z');
    const hb = C.planHeartbeat(baseOf(wsA), leaseA, now0, 60_000, 'running', mid());
    const hbRes = await send(hb.plan); expect(hbRes.status).toBe(200);
    leaseA = { ...leaseA, rowVersion: hbRes.body.row.row_version, expiresAt: hb.expiresAt };
    // A records a non-idempotent side effect, then goes silent
    const se = await send(C.planSideEffect(baseOf(wsA), leaseA, 'pending', mid())); expect(se.status).toBe(200);
    leaseA = { ...leaseA, rowVersion: se.body.row.row_version };
    let row = await rowOf<C.RunJob>('run_jobs', jobId);
    const later = Date.parse(row.lease_expires_at!) + 1000;
    expect(() => C.planRequeue(baseOf(wsA), row, later - 5000, mid())).toThrow('lease_not_expired');
    // retry is blocked until the interrupted side effect is reconciled
    const mark = await send(C.planRequeue(baseOf(wsA), row, later, mid())); expect(mark.status).toBe(200);
    row = await rowOf('run_jobs', jobId); expect(row.side_effect).toBe('reconcile_required');
    expect(() => C.planRequeue(baseOf(wsA), row, later, mid())).toThrow('reconcile_required');
    expect((await send(C.planReconcile(baseOf(wsA), row, 'none', mid()))).status).toBe(200);
    row = await rowOf('run_jobs', jobId);
    expect((await send(C.planRequeue(baseOf(wsA), row, later, mid()))).status).toBe(200);
    row = await rowOf('run_jobs', jobId); expect(row).toMatchObject({ state: 'queued', claimed_by: null });
    const b = C.planClaim(baseOf(wsA), row, { deviceId, workerId: 'worker-B', nowMs: later + 1, leaseMs: 60_000 }, mid());
    const claimed = await send(b.plan); expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    expect(claimed.body.row.fence).toBe('2');
    leaseB = { ...b.lease, rowVersion: claimed.body.row.row_version };

    // worker A wakes up and tries to finish with its old row_version
    const staleResult = C.planComplete(baseOf(wsA), leaseA, { resultId: randomUUID(), state: 'succeeded', result: 'A finished', finishedAt: '2026-12-15T08:05:00Z', attempt: 1, stepKey: 'gather', artifacts: [{ id: randomUUID(), kind: 'file', rel_path: 'a.txt' }] }, mid());
    const stale = await send(staleResult);
    expect(stale.status).toBe(409); expect(C.classifyFailure(stale.status, stale.body)).toBe('stale');
    expect((await query<any>('step_results', 'run_id', runId)).length).toBe(0);
    expect((await query<any>('artifact_refs', 'run_id', runId)).length).toBe(0);
    expect((await send(C.planHeartbeat(baseOf(wsA), { ...leaseA, expiresAt: '2099-01-01T00:00:00Z' }, later, 1000, null, mid()).plan)).status).toBe(409);
    expect(() => C.planHeartbeat(baseOf(wsA), leaseA, later + 10_000_000, 1000, null, mid())).toThrow('lease_expired');
    // fence never decreases
    const dec = await send(C.updateRow(baseOf(wsA), 'run_jobs', jobId, leaseB.rowVersion, { fence: '1' }, mid()));
    expect(dec.status).toBeGreaterThanOrEqual(409);
  });

  const fileBytes = new TextEncoder().encode('# Priorities\n1. Ship routines schema\n');
  const fileRef = randomUUID(), dirRef = randomUUID(), resultId = randomUUID();
  test('completion by the current holder stores one result, ordered state and private artefact references atomically', async () => {
    const done = C.planComplete(baseOf(wsA), leaseB, { resultId, state: 'succeeded', result: 'Picked three priorities.', data: { priorities: ['a', 'b', 'c'] }, dirRefId: dirRef, startedAt: '2026-12-15T08:00:12Z', finishedAt: '2026-12-15T08:06:00Z', attempt: 1, stepKey: 'gather', artifacts: [
      { id: fileRef, kind: 'file', rel_path: 'out/priorities.md', parent_ref_id: dirRef, content_type: 'text/markdown', size_bytes: fileBytes.length, sha256_hex: checksum(fileBytes) },
      { id: dirRef, kind: 'dir', rel_path: 'out' }] }, mid());
    const r = await send(done); expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await rowOf('run_jobs', jobId)).toMatchObject({ state: 'succeeded', fence: '2' });
    const res = await rowOf<any>('step_results', resultId);
    expect(res).toMatchObject({ fence: '2', result: 'Picked three priorities.', state: 'succeeded', dir_ref_id: dirRef });
    expect(JSON.parse(res.data_json)).toEqual({ priorities: ['a', 'b', 'c'] });
    // finished jobs cannot be reopened or completed twice
    const row = await rowOf<C.RunJob>('run_jobs', jobId);
    expect((await send(C.updateRow(baseOf(wsA), 'run_jobs', jobId, row.row_version, { state: 'queued' }, mid()))).status).toBe(409);
    const twice = await send(C.planComplete(baseOf(wsA), { ...leaseB, rowVersion: row.row_version }, { resultId: randomUUID(), state: 'succeeded', result: 'again', finishedAt: '2026-12-15T08:07:00Z', attempt: 1, stepKey: 'gather' }, mid()));
    expect(twice.status).toBeGreaterThanOrEqual(409);
    expect((await query<any>('step_results', 'run_id', runId)).length).toBe(1);
    expect(() => C.planComplete(baseOf(wsA), leaseB, { resultId: randomUUID(), state: 'succeeded', result: '  ', finishedAt: 'x', attempt: 1, stepKey: 'gather' }, mid())).toThrow('bad_input');
  });

  test('private S3 references: bytes bind to the artefact row, verify by digest and follow current resource authority', async () => {
    const ref = await rowOf<any>('artifact_refs', fileRef);
    expect(ref).toMatchObject({ kind: 'file', state: 'pending', producer_fence: '2', sha256_hex: checksum(fileBytes) });
    const objects = (key: string) => C.rowPath(baseOf(wsA), 'artifact_refs', key) + '/objects';
    const prep = { client_mutation_id: mid(), sha256_hex: checksum(fileBytes), size_bytes: fileBytes.length, file_name: 'priorities.md', content_type: 'text/markdown' };
    expect((await signed(objects(fileRef), 'POST', prep, 'reader')).status).toBe(404);
    const made = await signed(objects(fileRef), 'POST', prep, 'agent'); const m = await made.json() as any;
    expect(made.status, JSON.stringify(m)).toBe(200);
    expect((await signed(objects(fileRef) + '/' + m.object_id, 'PUT', new TextEncoder().encode('tampered bytes'), 'agent')).status).toBe(422);
    expect((await signed(objects(fileRef) + '/' + m.object_id, 'PUT', fileBytes, 'agent')).status).toBe(200);
    const stored = await send(C.updateRow(baseOf(wsA), 'artifact_refs', fileRef, ref.row_version, { object_id: m.object_id, state: 'stored' }, mid()), 'agent');
    expect(stored.status, JSON.stringify(stored.body)).toBe(200);
    const read = await signed(objects(fileRef) + '/' + m.object_id, 'GET', undefined, 'reader');
    expect(read.status).toBe(200); expect(new Uint8Array(await read.arrayBuffer())).toEqual(fileBytes);
    expect(read.headers.get('cache-control')).toBe('no-store');
    expect((await signed(objects(fileRef) + '/' + m.object_id, 'GET', undefined, 'stranger')).status).toBe(404);
    expect((await signed(objects(fileRef) + '/' + m.object_id, 'GET', undefined, 'outsider')).status).toBe(404);
    expect((await signed(`${C.appBase(baseOf(wsB))}/tables/artifact_refs/rows/${fileRef}/objects/${m.object_id}`, 'GET', undefined, 'bowner')).status).toBe(404);
    // revocation takes effect immediately
    await grant(wsA, routineId, [{ actor: 'agent', read: true, write: true, manage: false }]);
    expect((await signed(objects(fileRef) + '/' + m.object_id, 'GET', undefined, 'reader')).status).toBe(404);
  });

  test('append-only run events: history cannot be rewritten and sequence numbers are unique per run', async () => {
    const ev = (seq: string, id = randomUUID()) => C.insertRow(baseOf(wsA), 'run_events', id, { run_id: runId, job_id: jobId, step_key: 'gather', seq, level: 'info', kind: 'log', message: 'step output ' + seq, occurred_at: '2026-12-15T08:01:00Z' }, routineId, mid());
    const id = randomUUID();
    expect((await send(ev('1', id), 'agent')).status).toBe(200);
    expect((await send(ev('1'), 'agent')).status).toBe(422);
    expect((await send(ev('2'), 'reader')).status).toBe(404);
    const row = await rowOf<any>('run_events', id, 'agent');
    expect((await send(C.updateRow(baseOf(wsA), 'run_events', id, row.row_version, { message: 'rewritten' }, mid()), 'agent')).status).toBeGreaterThanOrEqual(400);
    expect((await send(C.queryPlan(baseOf(wsA), 'run_events', { where: [{ column: 'run_id', op: 'eq', value: runId }], order: [{ column: 'seq', direction: 'asc' }] }), 'agent')).body.rows).toHaveLength(1);
  });

  // ---------------------------------------------------------------- change requires fresh approval; old run stays accessible
  test('a changed routine needs a fresh approval, the original version and run stay accessible', async () => {
    const changed = steps(); changed[0].config_json = JSON.stringify({ prompt: 'Review outstanding tasks and overdue Goals' });
    const t2 = triggers(); t2[0].config_json = JSON.stringify({ cron: '0 7 * * 1-5' });
    const v2 = await send(C.planProposal(baseOf(wsA), { routineId, versionId: ids.version2, versionNo: 2, supersedesVersionId: ids.version, summary: 'Same at 7am plus overdue Goals', assignedDeviceId: deviceId, steps: changed, triggers: t2 }, mid()), 'agent');
    expect(v2.status, JSON.stringify(v2.body)).toBe(200);
    const loaded2 = await loadVersion(ids.version2);
    expect(loaded2.version.definition_sha256).not.toBe(version.definition_sha256);
    routine = await rowOf('routines', routineId);
    expect(routine.active_approval_id).toBe(ids.approval); // v1 still the only approved one
    expect(() => C.verifyExecutable({ routine, version: loaded2.version, steps: loaded2.steps, triggers: loaded2.triggers, approval, deviceId })).toThrow('approval_mismatch');
    const v1Now = await rowOf<C.RoutineVersion>('routine_versions', ids.version);
    const plan = C.planApproval(baseOf(wsA), { routine, version: loaded2.version, steps: loaded2.steps, triggers: loaded2.triggers, approvalId: ids.approval2, previousVersion: v1Now }, mid());
    expect((await send(plan, 'agent')).status).toBe(404);
    const ok = await send(plan); expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await rowOf<C.Routine>('routines', routineId)).active_approval_id).toBe(ids.approval2);
    expect(await rowOf('routine_versions', ids.version)).toMatchObject({ state: 'superseded', definition_sha256: version.definition_sha256 });
    expect(await rowOf('routine_approvals', ids.approval)).toMatchObject({ id: ids.approval });
    expect(await rowOf('routine_runs', runId)).toMatchObject({ version_id: ids.version, approval_id: ids.approval });
    const old = await loadVersion(ids.version, 'agent');
    expect(() => C.verifyVersionContent(old.version, old.steps, old.triggers)).not.toThrow();
    expect(() => C.verifyExecutable({ routine: { ...routine, active_approval_id: ids.approval2 }, version: old.version, steps: old.steps, triggers: old.triggers, approval, deviceId })).toThrow(); // old approval no longer active
  });

  // ---------------------------------------------------------------- isolation
  test('cross-workspace: identical keys and identical manifest never expose or accept rows across workspaces', async () => {
    expect((await install(routinesManifest(), 0, null, 'bowner', wsB)).status).toBe(200);
    expect((await send({ method: 'PUT', path: app('resources/' + routineId, wsB), body: { expected_revision: '0' } }, 'bowner')).status).toBe(200);
    for (const [table, key] of [['routines', routineId], ['run_jobs', jobId], ['routine_runs', runId], ['routine_approvals', ids.approval], ['step_results', resultId]] as const) {
      expect((await getRow(table, key, 'bowner', wsB)).status).toBe(404); // not present in B
      expect((await getRow(table, key, 'owner', wsB)).status).toBe(404); // A's owner is no member of B
    }
    expect((await send({ method: 'POST', path: app('tables/run_jobs/query', wsB), body: { limit: 50 } }, 'bowner')).body.rows).toEqual([]);
    // A job from A cannot be mutated through B's path, even with B's owner and A's exact row version
    const attempt = await send(C.updateRow(baseOf(wsB), 'run_jobs', jobId, job.row_version, { state: 'cancelled' }, mid()), 'bowner');
    expect(attempt.status).toBe(404);
    // foreign references: B cannot create a run that points at A's approval or version
    const bRoutine = await send(C.insertRow(baseOf(wsB), 'routines', routineId, { name: 'B routine' }, routineId, mid()), 'bowner');
    expect(bRoutine.status, JSON.stringify(bRoutine.body)).toBe(200);
    const forged = await send(C.insertRow(baseOf(wsB), 'routine_runs', randomUUID(), { routine_id: routineId, version_id: ids.version, approval_id: ids.approval, device_id: deviceId, trigger_kind: 'manual', queued_at: '2026-12-15T09:00:00Z' }, routineId, mid()), 'bowner');
    expect(forged.status).toBeGreaterThanOrEqual(404);
    expect(await sql`SELECT 1 FROM nstack_app.registrations WHERE workspace_id=${wsB}`).toHaveLength(1);
    // A's data is unchanged by all of the above
    expect(await rowOf('run_jobs', jobId)).toMatchObject({ state: 'succeeded' });
  });

  test('additive chain: the released Ambulando manifest upgrades to Routines without touching existing tables', async () => {
    const wsC = randomUUID();
    await createCoreWorkspace(npub('cowner'), npub('service'), { workspace_id: wsC, name: 'Chain' }, sql);
    const released = JSON.parse(readFileSync('src/installation/ambulando-app-data.release.v5.3.json', 'utf8')).manifest as Manifest;
    const v1 = { ...structuredClone(released), version: 1 } as Manifest; delete (v1 as any).legacy_read_version;
    const first = await install(v1, 0, null, 'cowner', wsC); expect(first.status, JSON.stringify(first.body)).toBe(200);
    const seeded = await send(C.insertRow(baseOf(wsC), 'resource_view_states', randomUUID(), { resource_type: 'task', resource_id: randomUUID(), scope_id: randomUUID(), channel_id: randomUUID(), viewed_activity_version: '7' }, null, mid()), 'cowner');
    expect(seeded.status, JSON.stringify(seeded.body)).toBe(200);
    const next = routinesSuccessor(v1);
    const up = await install(next, 1, digest(v1), 'cowner', wsC); expect(up.status, JSON.stringify(up.body)).toBe(200);
    // existing rows survive the upgrade byte for byte and keep accepting writes under the legacy profile
    const after = await rowOf<any>('resource_view_states', seeded.body.row.id, 'cowner', wsC);
    expect(after).toMatchObject({ id: seeded.body.row.id, row_version: seeded.body.row.row_version, created_at: seeded.body.row.created_at, viewed_activity_version: '7' });
    const bumped = await send(C.updateRow(baseOf(wsC), 'resource_view_states', after.id, after.row_version, { viewed_activity_version: '9' }, mid()), 'cowner');
    expect(bumped.status, JSON.stringify(bumped.body)).toBe(200);
    expect((await send(C.updateRow(baseOf(wsC), 'resource_view_states', after.id, bumped.body.row.row_version, { viewed_activity_version: '8' }, mid()), 'cowner')).status).toBe(409); // monotonic rule intact
    // old clients (no profile header) keep the declared legacy read profile and never see Routines tables
    const legacy = await send({ method: 'GET', path: app('capabilities', wsC) }, 'cowner');
    expect(legacy.body.tables.map((t: any) => t.name).sort()).toEqual(['file_resource_view_states', 'resource_view_states']);
    // Routines clients select the successor profile explicitly
    const url = server.url.origin + app('capabilities', wsC);
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', 'GET']] }, secret('cowner'));
    const r = await fetch(url, { headers: { authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'), 'x-nstack-app-data-manifest-version': String(next.version) } });
    const profile = await r.json() as any;
    expect(r.status, JSON.stringify(profile)).toBe(200);
    expect(profile.ready).toBe(true);
    expect(profile.tables.map((t: any) => t.name)).toEqual(expect.arrayContaining(['resource_view_states', 'routines', 'run_jobs', 'artifact_refs']));
  });

  test('upgrade with existing Routines data: additive change keeps every row; non-additive change is refused with data untouched', async () => {
    const before = { job: await rowOf<any>('run_jobs', jobId), result: await rowOf<any>('step_results', resultId), runs: (await query<any>('routine_runs', 'routine_id', routineId)).length };
    const v2 = routinesManifest(2); v2.tables.run_jobs.columns.trace_id = { type: 'text', max_len: 64, nullable: true };
    const up = await install(v2, 1, digest(routinesManifest()));
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect((await install(v2, 1, digest(routinesManifest()))).status).toBe(200); // repeat is idempotent
    const job2 = await rowOf<any>('run_jobs', jobId);
    expect(job2).toMatchObject({ id: before.job.id, row_version: before.job.row_version, state: before.job.state, fence: before.job.fence, created_at: before.job.created_at });
    expect(job2.trace_id ?? null).toBeNull();
    expect(await rowOf('step_results', resultId)).toEqual(before.result);
    expect((await query<any>('routine_runs', 'routine_id', routineId)).length).toBe(before.runs);
    const reopened = await send(C.updateRow(baseOf(wsA), 'run_jobs', jobId, job2.row_version, { state: 'queued' }, mid()), 'agent');
    expect(reopened.status).toBe(409); // transition rules still apply after the upgrade
    const traced = await send(C.updateRow(baseOf(wsA), 'run_jobs', jobId, job2.row_version, { trace_id: 'trace-1' }, mid()), 'agent');
    expect(traced.status, JSON.stringify(traced.body)).toBe(200); // the new column is writable
    job2.row_version = traced.body.row.row_version; job2.trace_id = 'trace-1'; job2.updated_at = traced.body.row.updated_at; job2.updated_by_actor_id = traced.body.row.updated_by_actor_id;
    // a narrowing/non-additive successor is refused and nothing changes
    const bad = routinesManifest(3); bad.tables.run_jobs.columns.trace_id = { type: 'text', max_len: 64, nullable: true }; delete (bad.tables.run_jobs.columns.fence as any).monotonic;
    expect((await install(bad, 2, digest(v2))).status).toBe(409);
    expect((await send({ method: 'GET', path: app('capabilities') }, 'agent')).body.manifest_sha256).toBe(digest(v2));
    expect(await rowOf('run_jobs', jobId)).toEqual(job2);
  });
});
