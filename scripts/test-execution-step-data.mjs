// Run with Bun and PostgreSQL 16 binaries on PATH.
// Exercises durable occurrence-scoped execution/step-data end-to-end against an
// isolated loopback PostgreSQL cluster and the real App Data Hono router.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID as id } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import postgres from 'postgres';

const root = resolve('.');
const directory = mkdtempSync(resolve('/tmp', 'nstack-step-data-test-'));
const port = 50000 + Math.floor(Math.random() * 10000);
const password = randomBytes(24).toString('hex');
const dbUrl = `postgres://postgres:${password}@127.0.0.1:${port}/step_data_fixture`;
const runtimeUrl = `postgres://nstack_runtime_login:${password}@127.0.0.1:${port}/step_data_fixture`;
const control = (...args) => execFileSync('pg_ctl', ['-D', directory + '/data', '-w', ...args], { stdio: 'inherit' });
const env = { ...process.env, PGPASSWORD: password };
let running = false;

const actor = () => {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  return { sk, pubkey, npub: nip19.npubEncode(pubkey), id: id() };
};

const hash = s => createHash('sha256').update(s, 'utf8').digest('hex');

try {
  writeFileSync(directory + '/pw', password + '\n', { mode: 0o600 });
  execFileSync('initdb', ['-D', directory + '/data', '-U', 'postgres', '--auth=scram-sha-256', '--pwfile', directory + '/pw', '--locale=C', '-E', 'UTF8']);
  control('-o', `-p ${port} -h 127.0.0.1 -k ''`, '-l', directory + '/postgres.log', 'start');
  running = true;
  execFileSync('createdb', ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', 'step_data_fixture'], { env });

  const admin = actor();
  const towerSvc = actor();
  Object.assign(process.env, {
    ADMIN_NPUB: admin.npub,
    SUPERBASED_DIRECT_HTTPS_URL: 'https://127.0.0.1:1',
    STORAGE_S3_ENDPOINT_PUBLIC: 'http://127.0.0.1:1',
    STORAGE_S3_ACCESS_KEY: 'fixture',
    STORAGE_S3_SECRET_KEY: 'fixture',
    DB_HOST: '127.0.0.1',
    DB_PORT: String(port),
    DB_NAME: 'step_data_fixture',
    DB_USER: 'postgres',
    DB_PASSWORD: password,
    DATABASE_URL: dbUrl,
    APP_DATA_DATABASE_URL: runtimeUrl,
    GRAPH_ENABLED: 'false',
  });

  const sql = postgres(dbUrl, { max: 2, onnotice() {} });
  const { splitSqlStatements } = await import(resolve(root, 'src/schema/sql-statements.ts'));
  const { ensureRuntimeSchema } = await import(resolve(root, 'src/schema/ensure-runtime-schema.ts'));
  const schema = file => readFileSync(resolve(root, 'src/schema', file), 'utf8');
  for (const stmt of splitSqlStatements(schema('001_init.sql'))) await sql.unsafe(stmt);
  await sql.unsafe(schema('app-db-native-v1.sql'));
  await ensureRuntimeSchema(sql);

  execFileSync('bun', ['--no-env-file', resolve(root, 'scripts/app-data-install.ts')], {
    cwd: root,
    env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: dbUrl },
    stdio: 'pipe',
  });
  await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD '${password}'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD '${password}'`);
  process.env.NSTACK_APP_DATA_PROVISIONER_URL = dbUrl.replace('//postgres:', '//nstack_app_owner:');
  process.env.NSTACK_APP_DATA_RUNTIME_URL = dbUrl.replace('//postgres:', '//nstack_app_runtime:');
  (await import(resolve(root, 'src/db.ts'))).setDb(sql);
  const { closeAppData } = await import(resolve(root, 'src/app-data/connections.ts'));

  const { Hono } = await import('hono');
  const { appDataRouter } = await import(resolve(root, 'src/routes/app-data.ts'));
  const app = new Hono();
  app.route('/api/v5/workspaces', appDataRouter);
  const { nativeCanonicalJson } = await import(resolve(root, 'src/services/app-db-native.ts'));
  const digest = v => hash(nativeCanonicalJson(v));

  const owner = actor();
  const agent1 = actor();
  const agent2 = actor();
  const outsider = actor();
  const device = actor();
  const wsSvc = actor();
  const routingApp = actor();
  const appNpub = 'npub1hd37reqgfcnz3pvzj4grknd2nkzc94p9ercmunrxx22razr2rfxsw6dns5';

  process.env.SUPERBASED_SERVICE_NSEC = nip19.nsecEncode(towerSvc.sk);
  // Seed workspace, actors, memberships, group, channel, permissions, and enabled app
  for (const [a, kind] of [[owner, 'human'], [agent1, 'agent'], [agent2, 'agent'], [outsider, 'agent'], [towerSvc, 'service']]) {
    const [row] = await sql`INSERT INTO flightdeck_pg_actors(npub, kind) VALUES (${a.npub}, ${kind}) RETURNING id`;
    a.id = row.id;
  }
  const [wsRow] = await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub, workspace_service_npub, workspace_owner_npub, app_npub, name, created_by_actor_id)
    VALUES (${towerSvc.npub}, ${wsSvc.npub}, ${owner.npub}, ${routingApp.npub}, 'Step Data WS', ${owner.id}) RETURNING id`;
  const workspace = wsRow.id;
  for (const a of [owner, agent1, agent2]) {
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id, actor_id, role, created_by_actor_id)
      VALUES (${workspace}, ${a.id}, ${a === owner ? 'owner' : 'member'}, ${owner.id})`;
  }
  const [scopeRow] = await sql`INSERT INTO flightdeck_pg_scopes(workspace_id, name, kind, created_by_actor_id)
    VALUES (${workspace}, 'Features', 'project', ${owner.id}) RETURNING id`;
  const scopeId = scopeRow.id;
  const [channelRow] = await sql`INSERT INTO flightdeck_pg_channels(workspace_id, scope_id, name, kind, created_by_actor_id)
    VALUES (${workspace}, ${scopeId}, 'Ambulando', 'channel', ${owner.id}) RETURNING id`;
  const channelId = channelRow.id;
  const [groupRow] = await sql`INSERT INTO flightdeck_pg_groups(workspace_id, name, kind)
    VALUES (${workspace}, 'Runners', 'custom') RETURNING id`;
  const groupId = groupRow.id;
  await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id, principal_type, principal_actor_id, resource_type, permission, created_by_actor_id)
    VALUES (${workspace}, 'actor', ${owner.id}, 'workspace', 'workspace.manage', ${owner.id})`;
  for (const perm of ['channel.read', 'channel.write', 'channel.grants.manage']) {
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id, principal_type, principal_actor_id, resource_type, resource_channel_id, permission, created_by_actor_id)
      VALUES (${workspace}, 'actor', ${owner.id}, 'channel', ${channelId}, ${perm}, ${owner.id})`;
  }
  for (const perm of ['channel.read', 'channel.write']) {
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id, principal_type, principal_group_id, resource_type, resource_channel_id, permission, created_by_actor_id)
      VALUES (${workspace}, 'group', ${groupId}, 'channel', ${channelId}, ${perm}, ${owner.id})`;
  }
  for (const a of [agent1, agent2]) {
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id, principal_type, principal_actor_id, resource_type, resource_channel_id, permission, created_by_actor_id)
      VALUES (${workspace}, 'actor', ${a.id}, 'channel', ${channelId}, 'channel.read', ${owner.id})`;
  }
  await sql`INSERT INTO workspace_apps(workspace_owner_npub, app_npub, app_name, created_by_npub)
    VALUES (${owner.npub}, ${appNpub}, 'ambulando', ${owner.npub})`;

  // Helper to send NIP-98 requests to appDataRouter
  async function req(who, method, suffix, body, expectedStatus = 200, headersExtra = {}) {
    const url = `https://127.0.0.1:1/api/v5/workspaces/${workspace}/apps/${appNpub}/${suffix}`;
    const bodyText = body === undefined ? '' : nativeCanonicalJson(body);
    const tags = [['u', url], ['method', method]];
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) tags.push(['payload', hash(bodyText)]);
    const ev = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: '' }, who.sk);
    const auth = 'Nostr ' + Buffer.from(JSON.stringify(ev)).toString('base64');
    const res = await app.fetch(new Request(url, {
      method,
      headers: {
        authorization: auth,
        ...(bodyText ? { 'content-type': 'application/json' } : {}),
        ...headersExtra,
      },
      ...(method === 'GET' ? {} : { body: bodyText }),
    }));
    const rawText = await res.text();
    let json;
    try { json = JSON.parse(rawText); } catch { throw new Error(`${method} ${suffix} non-JSON (${res.status}): ${rawText}`); }
    assert.equal(res.status, expectedStatus, `${method} ${suffix} expected ${expectedStatus}, got ${res.status}: ${JSON.stringify(json)}`);
    return json;
  }

  // Install additive Ambulando manifests v1..v6 (pinned storage 6)
  const typedDir = resolve(root, '../../ambulando/native-ip/AmbulandoCore/Sources/AmbulandoCore/TypedInbox');
  const first = JSON.parse(readFileSync(resolve(root, 'tests/fixtures/ambulando-app-data.release.v5.2.json'), 'utf8'));
  const second = JSON.parse(readFileSync(resolve(root, 'tests/fixtures/ambulando-app-data.release.v5.3.json'), 'utf8'));
  const inbox = JSON.parse(readFileSync(resolve(typedDir, 'Resources/ambulando-typed-inbox-v1.json'), 'utf8'));
  const chief = JSON.parse(readFileSync(resolve(typedDir, 'ChiefOfStaff/Resources/ambulando-typed-chief-of-staff-v1.json'), 'utf8'));
  const v6 = JSON.parse(readFileSync(resolve(typedDir, 'Resources/ambulando-routines-v6.json'), 'utf8'));
  await req(owner, 'POST', 'registration', {});
  const publishManifest = async m => {
    const sha = digest(m);
    await req(owner, 'PUT', 'manifest', { expected_manifest_version: m.version - 1, manifest: m });
    await req(owner, 'POST', 'manifest/approve', { manifest_version: m.version, manifest_sha256: sha });
    return sha;
  };
  await publishManifest(first.manifest);
  await publishManifest(second.manifest);
  for (const p of [...inbox.profiles, ...chief.profiles]) await publishManifest(p.manifest);
  const manifestSha = await publishManifest(v6);

  // Enroll workspace device and grant group
  const { nonce } = await req(owner, 'POST', 'execution/devices', { intent: { action: 'challenge' } });
  const fp = hash(Buffer.from(device.pubkey, 'hex'));
  const enrollIntent = {
    action: 'enroll',
    name: 'Test Mac',
    nonce,
    device_suite: 'nostr-v1',
    public_key: device.pubkey,
    verified_fingerprint: fp,
  };
  const enrollProof = finalizeEvent({
    kind: 27236,
    created_at: Math.floor(Date.now() / 1000),
    tags: [],
    content: digest(['nstack.execution.v1', towerSvc.npub, workspace, appNpub, owner.npub, enrollIntent]),
  }, device.sk);
  const enrolled = await req(owner, 'POST', 'execution/devices', { intent: enrollIntent, proof: enrollProof });
  const bindingId = enrolled.devices[0].binding_id;
  await req(owner, 'POST', 'execution/devices', { intent: { action: 'add_group', binding_id: bindingId, group_id: groupId } });

  async function deviceReq(path, body, expectedStatus = 200) {
    const url = `https://127.0.0.1:1/api/v5/workspaces/${workspace}/apps/${appNpub}/execution/device`;
    const intent = { binding_id: bindingId, manifest_sha256: manifestSha, nonce: randomBytes(32).toString('hex'), path, body };
    const proof = finalizeEvent({
      kind: 27236,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: digest(['nstack.device.v1', towerSvc.npub, workspace, appNpub, device.npub, intent]),
    }, device.sk);
    const res = await app.fetch(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: nativeCanonicalJson({ intent, proof }),
    }));
    const rawText = await res.text();
    let json;
    try { json = JSON.parse(rawText); } catch { throw new Error(`device ${path} non-JSON (${res.status}): ${rawText}`); }
    assert.equal(res.status, expectedStatus, `device ${path} expected ${expectedStatus}, got ${res.status}: ${JSON.stringify(json)}`);
    return json;
  }

  // Create a 3-step Routine: extract_ideas -> rank_ideas, plus sibling side_branch
  const routineId = id();
  const versionId = id();
  const steps = [
    {
      step_key: 'extract_ideas',
      title: 'Extract ideas',
      kind: 'agent',
      depends_on: [],
      permissions: [],
      config_json: nativeCanonicalJson({ agent: agent1.npub, prompt: 'Extract ideas', inputs: { transcript: 'input.transcript' } }),
      function_source: '',
    },
    {
      step_key: 'side_branch',
      title: 'Side branch',
      kind: 'agent',
      depends_on: [],
      permissions: [],
      config_json: nativeCanonicalJson({ agent: agent1.npub, prompt: 'Side notes', inputs: {} }),
      function_source: '',
    },
    {
      step_key: 'rank_ideas',
      title: 'Rank ideas',
      kind: 'agent',
      depends_on: ['extract_ideas'],
      permissions: [],
      config_json: nativeCanonicalJson({ agent: agent2.npub, prompt: 'Rank ideas', inputs: { ideas: 'extract_ideas.data' } }),
      function_source: '',
    },
  ];
  const triggers = [{ trigger_key: 'manual', kind: 'manual', config_json: '{}' }];
  const edition = {
    routine_id: routineId,
    version_id: versionId,
    version_no: 1,
    assigned_device_id: bindingId,
    name: 'Podcast ideas',
    summary: 'Extract and rank ideas',
    inputs_json: '["transcript"]',
    outputs_json: '{"ranking":"rank_ideas.data"}',
    permissions: [],
    max_concurrent_runs: 1,
    missed_schedule: 'catch_up_once',
    steps,
    triggers,
  };
  const payloadSha = digest(edition);
  await req(owner, 'POST', 'batch', {
    client_mutation_id: id(),
    ops: [
      { kind: 'insert', table: 'routines', key: routineId, container_id: channelId, expected_row_version: '0', data: { name: 'Podcast ideas', description: 'Extract and rank ideas', state: 'active' } },
      { kind: 'insert', table: 'routine_versions', key: versionId, container_id: channelId, expected_row_version: '0', data: { routine_id: routineId, version_no: 1, summary: 'Extract and rank ideas', assigned_device_id: bindingId, inputs_json: '["transcript"]', outputs_json: '{"ranking":"rank_ideas.data"}', state: 'proposed', definition_sha256: payloadSha, permissions_sha256: digest([]), step_count: 3, trigger_count: 1 } },
      { kind: 'insert', table: 'routine_editions', key: versionId, container_id: channelId, expected_row_version: '0', data: { payload: edition } },
    ],
  }, 200, { 'x-nstack-app-data-manifest-version': '6' });

  // Direct assign Routine to workspace device
  const decisionId = id();
  const pins = {
    channel_id: channelId,
    subject_id: routineId,
    subject_field: 'routine_id',
    binding_id: bindingId,
    family: 'routine_decisions',
    decision_id: decisionId,
    version_id: versionId,
    grant_id: versionId,
    payload_sha256: payloadSha,
  };
  const assignRes = await req(owner, 'POST', 'execution', { intent: { action: 'assign', ...pins, previous_id: null } });

  // Admit + claim occurrence 1 via device
  const { occurrence_id: occ1 } = await deviceReq('execution/admission', {
    action: 'admit',
    channel_id: channelId,
    subject_id: routineId,
    version_id: versionId,
    trigger_key: 'manual',
    source_id: id(),
    inputs: { transcript: '02:10 Last Train. 18:40 Night Bakers.' },
  });
  const claimIntent = { action: 'claim', ...pins, occurrence_id: occ1, previous_id: assignRes.id, start_mode: 'bound-v1' };
  const claimProof = finalizeEvent({
    kind: 27236,
    created_at: Math.floor(Date.now() / 1000),
    tags: [],
    content: digest(['nstack.execution.v1', towerSvc.npub, workspace, appNpub, device.npub, claimIntent]),
  }, device.sk);
  const claimRes = await deviceReq('execution', { intent: claimIntent, proof: claimProof });

  // 1. Non-executor cannot open_attempt; wrong agent or non-ancestor upstream_steps rejected
  await req(agent1, 'POST', 'execution/step-data', {
    action: 'open_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', agent_npub: agent1.npub, upstream_steps: [],
  }, 404);
  await deviceReq('execution/step-data', {
    action: 'open_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', agent_npub: agent2.npub, upstream_steps: [],
  }, 404);
  await deviceReq('execution/step-data', {
    action: 'open_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'rank_ideas', agent_npub: agent2.npub, upstream_steps: ['side_branch'],
  }, 404);

  // 2. Open attempt 1 for extract_ideas (Agent 1) and write >64 KiB structured JSON
  const att1 = await deviceReq('execution/step-data', {
    action: 'open_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', agent_npub: agent1.npub, upstream_steps: [],
  });
  assert.equal(att1.attempt_no, 1);
  assert.equal(att1.current_revision, 0);

  const largePayload = {
    ideas: ['Last Train', 'Night Bakers'],
    recommendation: 'Last Train',
    episode_count: 2,
    notes: 'x'.repeat(90_000), // > 64 KiB!
  };
  await req(agent1, 'POST', 'execution/step-data', {
    action: 'write', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', attempt_id: att1.attempt_id, expected_revision: 0, data: largePayload,
  }, 404);
  for (const a of [agent1, agent2]) {
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id, principal_type, principal_actor_id, resource_type, resource_channel_id, permission, created_by_actor_id)
      VALUES (${workspace}, 'actor', ${a.id}, 'channel', ${channelId}, 'channel.write', ${owner.id})`;
  }
  const w1 = await req(agent1, 'POST', 'execution/step-data', {
    action: 'write', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', attempt_id: att1.attempt_id, expected_revision: 0, data: largePayload,
  });
  assert.equal(w1.revision, 1);
  assert.ok(w1.size_bytes > 90_000);
  assert.equal(w1.data_sha256, digest(largePayload));

  // 3. Revision CAS conflict & wrong agent rejection
  const stale = await req(agent1, 'POST', 'execution/step-data', {
    action: 'write', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', attempt_id: att1.attempt_id, expected_revision: 0, data: { ideas: [] },
  }, 409);
  assert.equal(stale.code, 'step_data_conflict');
  assert.equal(stale.current_revision, 1);

  await req(agent2, 'POST', 'execution/step-data', {
    action: 'write', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', attempt_id: att1.attempt_id, expected_revision: 1, data: { hijacked: true },
  }, 404);
  await req(outsider, 'POST', 'execution/step-data', {
    action: 'read', channel_id: channelId, subject_id: routineId, occurrence_id: occ1, step_key: 'extract_ideas',
  }, 404);

  // 4. Close attempt 1 as failed (validation failed -> repair); stale attempt 1 fenced, data preserved!
  const closed1 = await deviceReq('execution/step-data', {
    action: 'close_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', attempt_id: att1.attempt_id, state: 'failed',
  });
  assert.equal(closed1.state, 'failed');

  await req(agent1, 'POST', 'execution/step-data', {
    action: 'write', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', attempt_id: att1.attempt_id, expected_revision: 1, data: { late: true },
  }, 409);

  // 5. Open repair attempt 2 -> write repaired payload with confidence
  const att2 = await deviceReq('execution/step-data', {
    action: 'open_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', agent_npub: agent1.npub, upstream_steps: [], repair_only: true,
  });
  assert.equal(att2.attempt_no, 2);
  assert.equal(att2.current_revision, 1);
  assert.equal(att2.repair_only, true);

  const repairedPayload = { ...largePayload, confidence: 85.1, small: 1e-7, score: 0.3 };
  const w2 = await req(agent1, 'POST', 'execution/step-data', {
    action: 'write', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', attempt_id: att2.attempt_id, expected_revision: 1, data: repairedPayload,
  });
  assert.equal(w2.revision, 2);
  await deviceReq('execution/step-data', {
    action: 'close_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', attempt_id: att2.attempt_id, state: 'succeeded',
  });

  // Also save side_branch data to prove Agent 2 CANNOT read non-upstream side_branch mid-run
  const sideAtt = await deviceReq('execution/step-data', {
    action: 'open_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'side_branch', agent_npub: agent1.npub, upstream_steps: [],
  });
  await req(agent1, 'POST', 'execution/step-data', {
    action: 'write', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'side_branch', attempt_id: sideAtt.attempt_id, expected_revision: 0, data: { secret_sibling: true },
  });
  await deviceReq('execution/step-data', {
    action: 'close_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'side_branch', attempt_id: sideAtt.attempt_id, state: 'succeeded',
  });

  // 6. Open rank_ideas for Agent 2 with upstream_steps: ['extract_ideas']
  const rankAtt = await deviceReq('execution/step-data', {
    action: 'open_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'rank_ideas', agent_npub: agent2.npub, upstream_steps: ['extract_ideas'],
  });
  // Agent 2 CAN read extract_ideas via its active attempt
  const upstreamRead = await req(agent2, 'POST', 'execution/step-data', {
    action: 'read', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', attempt_id: rankAtt.attempt_id,
  });
  assert.equal(upstreamRead.found, true);
  assert.equal(upstreamRead.revision, 2);
  assert.equal(upstreamRead.data.confidence, 85.1);
  assert.equal(upstreamRead.data_canonical, nativeCanonicalJson(repairedPayload));
  assert.equal(createHash('sha256').update(upstreamRead.data_canonical).digest('hex'), upstreamRead.data_sha256);
  const scoped = { action: 'list', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    attempt_id: rankAtt.attempt_id, include_data: true };
  for (const caller of [agent2, owner]) {
    const view = await req(caller, 'POST', 'execution/step-data', scoped);
    assert.deepEqual(view.steps.map(r => r.step_key), ['extract_ideas']);
    assert.deepEqual(view.attempts.map(r => r.step_key).sort(), ['extract_ideas','extract_ideas','rank_ideas']);
  }
  assert.equal(upstreamRead.data_sha256, digest(repairedPayload));

  // Agent 2 CANNOT read non-upstream side_branch (with or without attempt_id while running!)
  await req(agent2, 'POST', 'execution/step-data', {
    action: 'read', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'side_branch', attempt_id: rankAtt.attempt_id,
  }, 404);
  await req(agent2, 'POST', 'execution/step-data', {
    action: 'read', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'side_branch',
  }, 404);

  // Agent 2 saves rank_ideas output
  const rankPayload = { top_pick: 'Last Train', ranked: ['Last Train', 'Night Bakers'], confidence: 90 };
  const wRank = await req(agent2, 'POST', 'execution/step-data', {
    action: 'write', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'rank_ideas', attempt_id: rankAtt.attempt_id, expected_revision: 0, data: rankPayload,
  });
  assert.equal(wRank.revision, 1);
  await deviceReq('execution/step-data', {
    action: 'close_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'rank_ideas', attempt_id: rankAtt.attempt_id, state: 'succeeded',
  });

  // 7. Complete occurrence 1 with a compact summary (<64 KiB) omitting large inline data
  const summaryResult = {
    state: 'succeeded',
    outputs: { ranking: rankPayload },
    steps: {
      extract_ideas: { state: 'succeeded', result: 'Found two ideas.', data_omitted: true, step_data: { revision: 2, attempt_id: att2.attempt_id, attempt_no: 2, data_sha256: w2.data_sha256, size_bytes: w2.size_bytes, stored_in_nstack: true } },
      rank_ideas: { state: 'succeeded', result: 'Record Last Train first.', data: rankPayload, step_data: { revision: 1, attempt_id: rankAtt.attempt_id, attempt_no: 1, data_sha256: wRank.data_sha256, size_bytes: wRank.size_bytes, stored_in_nstack: true } },
    },
  };
  const completeIntent = { action: 'complete', ...pins, occurrence_id: occ1, previous_id: claimRes.id, result_sha256: digest(summaryResult) };
  const completeProof = finalizeEvent({
    kind: 27236,
    created_at: Math.floor(Date.now() / 1000),
    tags: [],
    content: digest(['nstack.execution.v1', towerSvc.npub, workspace, appNpub, device.npub, completeIntent]),
  }, device.sk);
  await deviceReq('execution', { intent: completeIntent, proof: completeProof, result: summaryResult });

  // 8. After completion: human reads full history (including failed attempt 1!) and >64KiB data is still intact!
  const histRead = await req(owner, 'POST', 'execution/step-data', {
    action: 'read', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', include_history: true,
  });
  assert.equal(histRead.found, true);
  assert.equal(histRead.revision, 2);
  assert.equal(histRead.history.length, 2);
  assert.equal(histRead.history[0].attempt_state, 'failed');
  assert.equal(histRead.history[1].attempt_state, 'succeeded');
  assert.equal(histRead.data.notes.length, 90_000);

  const listAll = await req(owner, 'POST', 'execution/step-data', {
    action: 'list', channel_id: channelId, subject_id: routineId, occurrence_id: occ1, include_data: true,
  });
  assert.equal(listAll.steps.length, 3);

  // Completed occurrence rejects new attempts
  await deviceReq('execution/step-data', {
    action: 'open_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ1,
    step_key: 'extract_ideas', agent_npub: agent1.npub, upstream_steps: [],
  }, 409);

  // 9. Occurrence 2 fails after saving partial/invalid step data -> data is preserved after failure!
  const { occurrence_id: occ2 } = await deviceReq('execution/admission', {
    action: 'admit', channel_id: channelId, subject_id: routineId, version_id: versionId,
    trigger_key: 'manual', source_id: id(), inputs: { transcript: 'Short clip' },
  });
  const headAfter1 = (await deviceReq('execution', { intent: { action: 'inspect', channel_id: channelId, subject_id: routineId } })).head;
  const claimIntent2 = { action: 'claim', ...pins, occurrence_id: occ2, previous_id: headAfter1.id, start_mode: 'bound-v1' };
  const claimProof2 = finalizeEvent({
    kind: 27236, created_at: Math.floor(Date.now() / 1000), tags: [],
    content: digest(['nstack.execution.v1', towerSvc.npub, workspace, appNpub, device.npub, claimIntent2]),
  }, device.sk);
  const claimRes2 = await deviceReq('execution', { intent: claimIntent2, proof: claimProof2 });
  async function changeRoutineState(state, expected_row_version) {
    const result = await req(owner, 'POST', 'batch', {
      client_mutation_id: id(), ops: [{ kind: 'update', table: 'routines', key: routineId,
        expected_row_version, data: { state } }],
    }, 200, { 'x-nstack-app-data-manifest-version': '6' });
    assert.equal(result.results[0].row.state, state);
  }
  await changeRoutineState('paused', '1');
  const failAtt = await deviceReq('execution/step-data', {
    action: 'open_attempt', channel_id: channelId, subject_id: routineId, occurrence_id: occ2,
    step_key: 'extract_ideas', agent_npub: agent1.npub, upstream_steps: [],
  });
  await changeRoutineState('archived', '2');
  await req(agent1, 'POST', 'execution/step-data', {
    action: 'write', channel_id: channelId, subject_id: routineId, occurrence_id: occ2,
    step_key: 'extract_ideas', attempt_id: failAtt.attempt_id, expected_revision: 0,
    data: { ideas: ['Partial'], confidence: 999 },
  });
  // Simulate an executor that missed close_attempt.
  const failSummary = { state: 'failed', error: 'Validation failed', failed_step: 'extract_ideas', outputs: {}, steps: { extract_ideas: { state: 'failed', error_code: 'validation_failed' } } };
  const failCompleteIntent = { action: 'complete', ...pins, occurrence_id: occ2, previous_id: claimRes2.id, result_sha256: digest(failSummary) };
  const failCompleteProof = finalizeEvent({
    kind: 27236, created_at: Math.floor(Date.now() / 1000), tags: [],
    content: digest(['nstack.execution.v1', towerSvc.npub, workspace, appNpub, device.npub, failCompleteIntent]),
  }, device.sk);
  await deviceReq('execution', { intent: failCompleteIntent, proof: failCompleteProof, result: failSummary });
  const preservedFail = await req(owner, 'POST', 'execution/step-data', {
    action: 'read', channel_id: channelId, subject_id: routineId, occurrence_id: occ2, step_key: 'extract_ideas',
  });
  assert.equal(preservedFail.found, true);
  assert.equal(preservedFail.attempt_state, 'failed');
  assert.equal(preservedFail.data.confidence, 999);

  await req(agent1, 'POST', 'execution/step-data', {
    ...scoped, occurrence_id: occ2, attempt_id: failAtt.attempt_id,
  }, 409);
  await closeAppData();
  await sql.end();
  console.log('execution/step-data E2E passed: >64KiB durable data, active-attempt binding, revision CAS, upstream boundary, failed-attempt preservation, and post-completion readback verified.');
} finally {
  if (running) control('stop', '-m', 'fast');
  rmSync(directory, { recursive: true, force: true });
}
