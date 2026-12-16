import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { closeDb, setDb } from '../src/db';
import { createApp } from '../src/server';
import { splitSqlStatements } from '../src/schema/sql-statements';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';

const port = Number(process.env.RECORD_TEST_PORT);

// Contract: docs/contract/agent-devices-v1.md
describe.skipIf(!port || port === 5432)('agent device registration and transfer', () => {
  const database = `tower_agent_devices_${process.pid}`;
  const connection = { host: '127.0.0.1', port, username: 'postgres', password: 'postgres', onnotice: () => {} };
  const key = (n: number) => new Uint8Array(32).fill(n);
  const manager = key(81), otherManager = key(82), reader = key(83), agent = key(84), managingAgent = key(85);
  const deviceA = key(91), deviceB = key(92), deviceC = key(93), stranger = key(94), wsKey = key(95);
  const npubOf = (secret: Uint8Array) => nip19.npubEncode(getPublicKey(secret));
  const appNpub = nip19.npubEncode(createHash('sha256').update('agent-devices-app').digest('hex'));
  const towerNpub = 'tower-agent-devices';
  let sql: ReturnType<typeof postgres>;
  let app: ReturnType<typeof createApp>;
  let workspaceId: string;
  let agentId: string;
  const base = () => `/api/v4/flightdeck-pg/workspaces/${workspaceId}/agent-devices`;

  function authHeader(path: string, method: string, secret: Uint8Array, rawBody?: string) {
    const tags = [['u', `http://localhost${path}`], ['method', method]];
    if (rawBody !== undefined) tags.push(['payload', createHash('sha256').update(rawBody).digest('hex')]);
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: '' }, secret);
    return `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
  }

  async function call(path: string, method: 'GET' | 'POST', secret: Uint8Array, body?: unknown) {
    const rawBody = body === undefined ? undefined : JSON.stringify(body);
    const response = await app.request(path, {
      method, body: rawBody,
      headers: { Authorization: authHeader(path, method, secret, rawBody), ...(rawBody === undefined ? {} : { 'content-type': 'application/json' }) },
    });
    return { status: response.status, json: await response.json() as any };
  }

  // Independent implementation of the wire statement so the contract is locked, not the helper.
  function proof(signer: Uint8Array, role: 'agent' | 'device', s: { action: 'register' | 'transfer'; agentNpub: string; deviceNpub: string;
    deviceName: string; nonce: string; previous: string | null; workspace?: string; createdAt?: number }) {
    const statement = ['nstack.agent-device.v1', role, towerNpub, s.workspace ?? workspaceId, s.action, s.agentNpub, s.deviceNpub, s.deviceName, s.nonce, s.previous];
    const content = createHash('sha256').update(JSON.stringify(statement), 'utf8').digest('hex');
    return finalizeEvent({ kind: 27236, created_at: s.createdAt ?? Math.floor(Date.now() / 1000), tags: [], content }, signer);
  }

  async function challenge(secret = manager) {
    const result = await call(`${base()}/challenge`, 'POST', secret, {});
    expect(result.status).toBe(201);
    return result.json.nonce as string;
  }

  async function registerBody(device: Uint8Array, name: string, overrides: { agentSigner?: Uint8Array; deviceSigner?: Uint8Array; nonce?: string;
    proofName?: string; agentNpub?: string } = {}) {
    const nonce = overrides.nonce ?? await challenge();
    const agentNpub = overrides.agentNpub ?? npubOf(agent);
    const statement = { action: 'register' as const, agentNpub, deviceNpub: npubOf(device), deviceName: overrides.proofName ?? name, nonce, previous: null };
    return {
      action: 'register', agent_npub: agentNpub, device_npub: npubOf(device), device_name: name, nonce,
      agent_proof: proof(overrides.agentSigner ?? agent, 'agent', statement),
      device_proof: proof(overrides.deviceSigner ?? device, 'device', statement),
    };
  }

  async function transferBody(previous: string, device: Uint8Array, name: string) {
    const nonce = await challenge();
    const statement = { action: 'transfer' as const, agentNpub: npubOf(agent), deviceNpub: npubOf(device), deviceName: name, nonce, previous };
    return { device_npub: npubOf(device), device_name: name, nonce,
      agent_proof: proof(agent, 'agent', statement), device_proof: proof(device, 'device', statement) };
  }

  const attest = (device: Uint8Array) => call(`${base()}/attest?agent_npub=${npubOf(agent)}`, 'GET', device);

  async function grantSnapshot() {
    return sql`SELECT principal_actor_id, permission, revoked_at FROM flightdeck_pg_permission_grants WHERE workspace_id=${workspaceId}
      ORDER BY principal_actor_id, permission`;
  }

  beforeAll(async () => {
    const admin = postgres({ ...connection, database: 'postgres' });
    await admin.unsafe(`CREATE DATABASE ${database}`);
    await admin.end();
    sql = postgres({ ...connection, database });
    setDb(sql);
    for (const statement of splitSqlStatements(readFileSync(new URL('../src/schema/001_init.sql', import.meta.url), 'utf8'))) {
      await sql.unsafe(statement);
    }
    // Runtime schema also installs the agent device block from 001_init.sql (idempotent re-run) and the hosting boundary tables.
    await ensureRuntimeSchema(sql as any);
    const ids: Record<string, string> = {};
    for (const [name, secret, kind] of [['manager', manager, 'human'], ['otherManager', otherManager, 'human'], ['reader', reader, 'human'],
      ['agent', agent, 'agent'], ['managingAgent', managingAgent, 'agent']] as const) {
      const [row] = await sql<{ id: string }[]>`INSERT INTO flightdeck_pg_actors(npub,kind,display_name) VALUES(${npubOf(secret)},${kind},${name}) RETURNING id`;
      ids[name] = row!.id;
    }
    agentId = ids.agent!;
    const [workspace] = await sql<{ id: string }[]>`
      INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id)
      VALUES(${towerNpub},'workspace-agent-devices',${npubOf(manager)},${appNpub},'Agent Devices',${ids.manager}) RETURNING id`;
    workspaceId = workspace!.id;
    for (const [name, role] of [['manager', 'owner'], ['otherManager', 'admin'], ['reader', 'member'], ['agent', 'agent'], ['managingAgent', 'agent']]) {
      await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${workspaceId},${ids[name!]},${role},${ids.manager})`;
    }
    for (const [name, permission] of [['manager', 'workspace.manage'], ['otherManager', 'workspace.manage'], ['managingAgent', 'workspace.manage'],
      ['manager', 'workspace.read'], ['otherManager', 'workspace.read'], ['reader', 'workspace.read'], ['agent', 'workspace.read'], ['managingAgent', 'workspace.read']]) {
      await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id)
        VALUES(${workspaceId},'actor',${ids[name!]},'workspace',${permission},${ids.manager})`;
    }
    // The manager's own delegated workspace session key: resolves to the manager, never a device identity.
    await sql`INSERT INTO user_profiles(user_npub) VALUES(${npubOf(manager)}) ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO user_workspace_keys(user_npub, workspace_owner_npub, ws_key_npub) VALUES(${npubOf(manager)}, ${npubOf(manager)}, ${npubOf(wsKey)})`;
    app = createApp();
  });

  afterAll(async () => {
    await closeDb();
    const admin = postgres({ ...connection, database: 'postgres' });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.end();
  });

  test('only a human holding workspace.manage can issue challenges', async () => {
    expect((await call(`${base()}/challenge`, 'POST', reader, {})).json.code).toBe('permission_denied');
    expect((await call(`${base()}/challenge`, 'POST', managingAgent, {})).json.code).toBe('human_owner_required');
    expect((await call(`${base()}/challenge`, 'POST', stranger, {})).json.code).toBe('workspace_membership_required');
    const unsigned = await app.request(`${base()}/challenge`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(unsigned.status).toBe(401);
  });

  test('registration requires both key proofs for the exact statement; no impersonation', async () => {
    const before = await grantSnapshot();
    // Agent proof signed by the device key instead of the agent key.
    let result = await call(base(), 'POST', manager, await registerBody(deviceA, 'Pete MacBook Air', { agentSigner: deviceA }));
    expect([result.status, result.json.code]).toEqual([403, 'invalid_proof']);
    // Device proof signed by another key.
    result = await call(base(), 'POST', manager, await registerBody(deviceA, 'Pete MacBook Air', { deviceSigner: stranger }));
    expect([result.status, result.json.code]).toEqual([403, 'invalid_proof']);
    // Proofs over a different device name.
    result = await call(base(), 'POST', manager, await registerBody(deviceA, 'Pete MacBook Air', { proofName: 'Other' }));
    expect([result.status, result.json.code]).toEqual([403, 'invalid_proof']);
    // A human cannot be registered as an agent.
    result = await call(base(), 'POST', manager, await registerBody(deviceA, 'Pete MacBook Air', { agentNpub: npubOf(reader), agentSigner: reader }));
    expect([result.status, result.json.code]).toEqual([404, 'agent_not_found']);
    // Actor keys and delegated workspace keys are not device identities.
    for (const notDevice of [reader, wsKey, managingAgent]) {
      result = await call(base(), 'POST', manager, await registerBody(notDevice, 'Not a device'));
      expect([result.status, result.json.code]).toEqual([409, 'device_identity_conflict']);
    }
    // Nonce issued to another manager.
    const foreignNonce = await challenge(otherManager);
    result = await call(base(), 'POST', manager, await registerBody(deviceA, 'Pete MacBook Air', { nonce: foreignNonce }));
    expect([result.status, result.json.code]).toEqual([403, 'invalid_challenge']);
    // Unknown fields are rejected.
    result = await call(base(), 'POST', manager, { ...await registerBody(deviceA, 'Pete MacBook Air'), groups: ['x'] });
    expect([result.status, result.json.code]).toEqual([400, 'validation_error']);

    const body = await registerBody(deviceA, 'Pete MacBook Air');
    result = await call(base(), 'POST', manager, body);
    expect(result.status).toBe(201);
    expect(result.json.agent_device).toMatchObject({ workspace_id: workspaceId, agent_actor_id: agentId, agent_npub: npubOf(agent),
      device_npub: npubOf(deviceA), device_name: 'Pete MacBook Air', status: 'active', previous_registration_id: null,
      revoked_at: null, revoke_reason: null, superseded_by: null });
    // The nonce is single use.
    result = await call(base(), 'POST', manager, body);
    expect([result.status, result.json.code]).toEqual([403, 'invalid_challenge']);
    // Registration grants nothing.
    expect(await grantSnapshot()).toEqual(before);
  });

  test('one active device per agent: a second registration must use transfer', async () => {
    const result = await call(base(), 'POST', manager, await registerBody(deviceB, 'Second machine'));
    expect([result.status, result.json.code]).toEqual([409, 'active_device_exists']);
  });

  test('attest succeeds only for the active device signing directly', async () => {
    const ok = await attest(deviceA);
    expect(ok.status).toBe(200);
    expect(ok.json.agent_device.device_npub).toBe(npubOf(deviceA));
    for (const signer of [deviceB, stranger, manager, agent, wsKey]) {
      expect([(await attest(signer)).status, (await attest(signer)).json.code]).toEqual([404, 'unavailable']);
    }
    const self = await call(`${base()}/self`, 'GET', agent);
    expect(self.json.agent_device.device_npub).toBe(npubOf(deviceA));
    expect((await call(`${base()}/self`, 'GET', manager)).status).toBe(404);
  });

  test('explicit transfer moves the agent atomically and denies the old device', async () => {
    const [active] = await sql<{ id: string }[]>`SELECT id FROM flightdeck_pg_agent_device_registrations WHERE agent_actor_id=${agentId} AND revoked_at IS NULL`;
    let result = await call(`${base()}/${active!.id}/transfer`, 'POST', manager, await transferBody(active!.id, deviceA, 'Same'));
    expect([result.status, result.json.code]).toEqual([409, 'same_device']);
    // Proofs bound to a different previous registration fail.
    const wrongPrevious = await transferBody('00000000-0000-4000-8000-000000000000', deviceB, 'Studio Mini');
    result = await call(`${base()}/${active!.id}/transfer`, 'POST', manager, wrongPrevious);
    expect([result.status, result.json.code]).toEqual([403, 'invalid_proof']);
    // Non-managers cannot transfer.
    result = await call(`${base()}/${active!.id}/transfer`, 'POST', reader, await transferBody(active!.id, deviceB, 'Studio Mini'));
    expect(result.status).toBe(403);

    result = await call(`${base()}/${active!.id}/transfer`, 'POST', manager, await transferBody(active!.id, deviceB, 'Studio Mini'));
    expect(result.status).toBe(201);
    const next = result.json.agent_device;
    expect(next).toMatchObject({ device_npub: npubOf(deviceB), status: 'active', previous_registration_id: active!.id });
    expect(result.json.previous).toMatchObject({ id: active!.id, status: 'revoked', revoke_reason: 'transferred', superseded_by: next.id });
    expect((await attest(deviceA)).status).toBe(404);
    expect((await attest(deviceB)).status).toBe(200);
    // The superseded registration cannot be transferred again.
    result = await call(`${base()}/${active!.id}/transfer`, 'POST', manager, await transferBody(active!.id, deviceC, 'Third'));
    expect([result.status, result.json.code]).toEqual([409, 'registration_not_active']);
  });

  test('revocation is permanent and a fresh registration is then possible', async () => {
    const [active] = await sql<{ id: string }[]>`SELECT id FROM flightdeck_pg_agent_device_registrations WHERE agent_actor_id=${agentId} AND revoked_at IS NULL`;
    expect((await call(`${base()}/${active!.id}/revoke`, 'POST', reader, {})).status).toBe(403);
    let result = await call(`${base()}/${active!.id}/revoke`, 'POST', manager, {});
    expect(result.json.agent_device).toMatchObject({ status: 'revoked', revoke_reason: 'revoked', superseded_by: null });
    result = await call(`${base()}/${active!.id}/revoke`, 'POST', manager, {});
    expect([result.status, result.json.code]).toEqual([409, 'registration_not_active']);
    expect((await attest(deviceB)).status).toBe(404);
    expect((await call(`${base()}/self`, 'GET', agent)).json.agent_device).toBeNull();

    result = await call(base(), 'POST', manager, await registerBody(deviceC, 'Replacement'));
    expect(result.status).toBe(201);
    expect((await attest(deviceC)).status).toBe(200);
  });

  test('members list current registrations and history', async () => {
    const current = await call(base(), 'GET', reader);
    expect(current.json.agent_devices.map((r: any) => r.device_npub)).toEqual([npubOf(deviceC)]);
    const history = await call(`${base()}?include_revoked=true&agent_npub=${npubOf(agent)}`, 'GET', reader);
    expect(history.json.agent_devices.map((r: any) => r.status)).toEqual(['active', 'revoked', 'revoked']);
    expect((await call(base(), 'GET', stranger)).status).toBe(403);
  });

  test('history rows are immutable in the database', async () => {
    const [row] = await sql<{ id: string }[]>`SELECT id FROM flightdeck_pg_agent_device_registrations WHERE revoke_reason='transferred'`;
    await expect(sql`UPDATE flightdeck_pg_agent_device_registrations SET device_npub=${npubOf(stranger)} WHERE id=${row!.id}`).rejects.toThrow();
    await expect(sql`UPDATE flightdeck_pg_agent_device_registrations SET revoked_at=NULL, revoked_by_actor_id=NULL, revoke_reason=NULL, superseded_by=NULL WHERE id=${row!.id}`).rejects.toThrow();
    await expect(sql`DELETE FROM flightdeck_pg_agent_device_registrations WHERE id=${row!.id}`).rejects.toThrow();
  });

  test('removing the agent from the workspace denies its device', async () => {
    await sql`DELETE FROM flightdeck_pg_permission_grants WHERE workspace_id=${workspaceId} AND principal_actor_id=${agentId}`;
    await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspaceId} AND actor_id=${agentId}`;
    expect((await attest(deviceC)).status).toBe(404);
  });
});
