import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { nip19, verifyEvent, type Event } from 'nostr-tools';
import { getDb } from '../db';
import { authorizeFlightDeckPgOperation } from './flightdeck-pg-authorization';
import type { AgentDeviceRegistration, AgentDeviceAction } from '../types';

/**
 * Agent-to-device registration (docs/contract/agent-devices-v1.md).
 *
 * A registration records which device identity currently hosts an agent in a
 * workspace. It is authorized by a human workspace manager and consented to by
 * fresh proofs from both the agent key and the device key. It grants nothing:
 * membership, permission grants and routine execution devices are unchanged.
 */

type Db = ReturnType<typeof getDb>;

export const AGENT_DEVICE_PROOF_KIND = 27236;
export const AGENT_DEVICE_STATEMENT_DOMAIN = 'nstack.agent-device.v1';
export const AGENT_DEVICE_CHALLENGE_SECONDS = 120;
export const AGENT_DEVICE_PROOF_SKEW_SECONDS = 60;

export class AgentDeviceError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: string, message: string,
    readonly fields?: { path: string; code: string; message: string }[]) {
    super(message);
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const unavailable = () => new AgentDeviceError(404, 'unavailable', 'Not found');

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function hexFromNpub(value: unknown): string | null {
  if (typeof value !== 'string' || value !== value.trim()) return null;
  try {
    const decoded = nip19.decode(value);
    return decoded.type === 'npub' && HEX64.test(decoded.data as string) ? decoded.data as string : null;
  } catch { return null; }
}

/** The exact statement each key signs; content = sha256(JSON.stringify(statement)) as lowercase hex. */
export function agentDeviceStatement(input: {
  role: 'agent' | 'device'; towerServiceNpub: string; workspaceId: string; action: AgentDeviceAction;
  agentNpub: string; deviceNpub: string; deviceName: string; nonce: string; previousRegistrationId: string | null;
}) {
  return [AGENT_DEVICE_STATEMENT_DOMAIN, input.role, input.towerServiceNpub, input.workspaceId, input.action,
    input.agentNpub, input.deviceNpub, input.deviceName, input.nonce, input.previousRegistrationId] as const;
}

export function agentDeviceStatementDigest(statement: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(statement), 'utf8').digest('hex');
}

function verifyProof(proof: unknown, path: string, pubkey: string, statement: readonly unknown[]): Event {
  const invalid = () => new AgentDeviceError(403, 'invalid_proof', `${path} is not a valid proof for this request`);
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) throw invalid();
  const keys = Object.keys(proof).sort().join(',');
  if (keys !== 'content,created_at,id,kind,pubkey,sig,tags') throw invalid();
  const event = JSON.parse(JSON.stringify(proof)) as Event;
  if (event.kind !== AGENT_DEVICE_PROOF_KIND || event.pubkey !== pubkey || !Array.isArray(event.tags) || event.tags.length
    || !Number.isSafeInteger(event.created_at)
    || Math.abs(Math.floor(Date.now() / 1000) - event.created_at) > AGENT_DEVICE_PROOF_SKEW_SECONDS
    || event.content !== agentDeviceStatementDigest(statement)) throw invalid();
  try { if (!verifyEvent(event)) throw invalid(); } catch { throw invalid(); }
  return event;
}

function deviceName(value: unknown): string | null {
  if (typeof value !== 'string' || !value.length || value.length > 80 || value !== value.trim()
    || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  return value;
}

function exactFields(body: Record<string, unknown>, allowed: string[]) {
  const extra = Object.keys(body).filter((key) => !allowed.includes(key));
  if (extra.length) {
    throw new AgentDeviceError(400, 'validation_error', 'Unknown fields',
      extra.map((path) => ({ path, code: 'unknown_field', message: `${path} is not accepted` })));
  }
}

const selectColumns = (alias: string) => `${alias}.id, ${alias}.workspace_id, ${alias}.agent_actor_id, ${alias}.agent_npub,
  ${alias}.device_npub, ${alias}.device_name,
  CASE WHEN ${alias}.revoked_at IS NULL THEN 'active' ELSE 'revoked' END AS status,
  ${alias}.registered_by_actor_id, ${alias}.registered_at, ${alias}.previous_registration_id,
  ${alias}.revoked_at, ${alias}.revoked_by_actor_id, ${alias}.revoke_reason, ${alias}.superseded_by`;
const SELECT = selectColumns('r');

async function registration(sql: Db, workspaceId: string, id: string) {
  const [row] = await sql.unsafe(`SELECT ${SELECT} FROM flightdeck_pg_agent_device_registrations r
    WHERE workspace_id=$1 AND id=$2`, [workspaceId, id]) as unknown as AgentDeviceRegistration[];
  return row!;
}

export type AgentDeviceWorkspace = { id: string; tower_service_npub: string; app_npub: string };
type Manager = { workspace: AgentDeviceWorkspace; actorId: string; actorNpub: string };

/** Human holding workspace.manage. Agents and apps never approve device registration. */
async function requireManager(sql: Db, workspaceId: string, userNpub: string): Promise<Manager> {
  if (!isUuid(workspaceId)) throw new AgentDeviceError(404, 'workspace_not_found', 'Workspace not found');
  const [row] = await sql<{ id: string; tower_service_npub: string; app_npub: string; actor_id: string; kind: string }[]>`
    SELECT w.id, w.tower_service_npub, w.app_npub, a.id AS actor_id, a.kind
    FROM flightdeck_pg_workspaces w
    JOIN flightdeck_pg_actors a ON a.npub=${userNpub}
    JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=w.id AND m.actor_id=a.id
    WHERE w.id=${workspaceId}
    FOR SHARE OF m`;
  if (!row) throw new AgentDeviceError(403, 'workspace_membership_required', 'Actor is not a member of this workspace');
  if (row.kind !== 'human') throw new AgentDeviceError(403, 'human_owner_required', 'Only a human workspace manager can manage agent devices');
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: userNpub, appNpub: row.app_npub, workspaceId,
    permission: 'workspace.manage', resource: { type: 'workspace' } }, sql);
  if (!decision.allowed) throw new AgentDeviceError(403, 'permission_denied', 'workspace.manage is required');
  return { workspace: { id: row.id, tower_service_npub: row.tower_service_npub, app_npub: row.app_npub }, actorId: row.actor_id, actorNpub: userNpub };
}

export async function createAgentDeviceChallenge(workspaceId: string, userNpub: string) {
  return getDb().begin(async (tx) => {
    const sql = tx as unknown as Db;
    const manager = await requireManager(sql, workspaceId, userNpub);
    const nonce = randomBytes(32).toString('hex');
    await sql`DELETE FROM flightdeck_pg_agent_device_nonces WHERE expires_at<=clock_timestamp()`;
    const [row] = await sql<{ expires_at: string }[]>`
      INSERT INTO flightdeck_pg_agent_device_nonces(nonce, workspace_id, manager_actor_id, expires_at)
      VALUES(${nonce}, ${manager.workspace.id}, ${manager.actorId},
        clock_timestamp() + make_interval(secs => ${AGENT_DEVICE_CHALLENGE_SECONDS}))
      RETURNING expires_at`;
    return { nonce, expires_at: row!.expires_at, tower_service_npub: manager.workspace.tower_service_npub, workspace_id: manager.workspace.id };
  });
}

type ProofBody = { device_npub: unknown; device_name: unknown; nonce: unknown; agent_proof: unknown; device_proof: unknown };

function parseProofBody(body: ProofBody) {
  const fields: { path: string; code: string; message: string }[] = [];
  const deviceHex = hexFromNpub(body.device_npub);
  const name = deviceName(body.device_name);
  if (!deviceHex) fields.push({ path: 'device_npub', code: 'invalid', message: 'device_npub must be an npub' });
  if (!name) fields.push({ path: 'device_name', code: 'invalid', message: 'device_name must be 1-80 trimmed printable characters' });
  if (typeof body.nonce !== 'string' || !HEX64.test(body.nonce)) fields.push({ path: 'nonce', code: 'invalid', message: 'nonce must be a challenge nonce' });
  if (fields.length) throw new AgentDeviceError(400, 'validation_error', 'Invalid agent device request', fields);
  return { deviceNpub: body.device_npub as string, deviceHex: deviceHex!, deviceName: name!, nonce: body.nonce as string };
}

/** Lock the agent's membership and confirm the target is a current agent member with that exact npub. */
async function lockAgent(sql: Db, workspaceId: string, agentNpub: string) {
  const [agent] = await sql<{ id: string; npub: string }[]>`
    SELECT a.id, a.npub FROM flightdeck_pg_actors a
    JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=${workspaceId} AND m.actor_id=a.id
    WHERE a.npub=${agentNpub} AND a.kind='agent'
    FOR UPDATE OF m`;
  if (!agent) throw new AgentDeviceError(404, 'agent_not_found', 'Agent is not a member of this workspace');
  return agent;
}

/** A device identity is independent: it is never a workspace/human/agent actor nor a delegated user key. */
async function requireIndependentDevice(sql: Db, deviceNpub: string) {
  const [actor] = await sql`SELECT 1 FROM flightdeck_pg_actors WHERE npub=${deviceNpub}`;
  const [historic] = await sql`SELECT 1 FROM flightdeck_pg_actor_identity_history WHERE npub=${deviceNpub}`;
  const [wsKey] = await sql`SELECT 1 FROM user_workspace_keys WHERE ws_key_npub=${deviceNpub}`;
  if (actor || historic || wsKey) {
    throw new AgentDeviceError(409, 'device_identity_conflict', 'device_npub must be an independent device identity');
  }
}

async function consumeNonce(sql: Db, manager: Manager, nonce: string) {
  const [row] = await sql`DELETE FROM flightdeck_pg_agent_device_nonces
    WHERE nonce=${nonce} AND workspace_id=${manager.workspace.id} AND manager_actor_id=${manager.actorId}
      AND expires_at>clock_timestamp() RETURNING nonce`;
  if (!row) throw new AgentDeviceError(403, 'invalid_challenge', 'nonce is unknown, expired, used or issued to another manager');
}

function proofs(manager: Manager, action: AgentDeviceAction, agentNpub: string, parsed: ReturnType<typeof parseProofBody>,
  body: ProofBody, previousRegistrationId: string | null) {
  const agentHex = hexFromNpub(agentNpub)!;
  if (agentHex === parsed.deviceHex) throw new AgentDeviceError(409, 'device_identity_conflict', 'device and agent keys must differ');
  const base = { towerServiceNpub: manager.workspace.tower_service_npub, workspaceId: manager.workspace.id, action, agentNpub,
    deviceNpub: parsed.deviceNpub, deviceName: parsed.deviceName, nonce: parsed.nonce, previousRegistrationId };
  const agentProof = verifyProof(body.agent_proof, 'agent_proof', agentHex, agentDeviceStatement({ role: 'agent', ...base }));
  const deviceProof = verifyProof(body.device_proof, 'device_proof', parsed.deviceHex, agentDeviceStatement({ role: 'device', ...base }));
  return { agentProofId: agentProof.id, deviceProofId: deviceProof.id };
}

async function insertRegistration(sql: Db, input: { id: string; workspaceId: string; agentId: string; agentNpub: string;
  deviceNpub: string; deviceName: string; managerId: string; previous: string | null; agentProofId: string; deviceProofId: string }) {
  try {
    await sql`INSERT INTO flightdeck_pg_agent_device_registrations(id, workspace_id, agent_actor_id, agent_npub, device_npub,
      device_name, registered_by_actor_id, previous_registration_id, agent_proof_id, device_proof_id)
      VALUES(${input.id}, ${input.workspaceId}, ${input.agentId}, ${input.agentNpub}, ${input.deviceNpub}, ${input.deviceName},
        ${input.managerId}, ${input.previous}, ${input.agentProofId}, ${input.deviceProofId})`;
  } catch (error: any) {
    if (error?.code === '23505') {
      if (String(error.constraint_name ?? error.constraint ?? '').includes('active')) {
        throw new AgentDeviceError(409, 'active_device_exists', 'Agent already has an active device; use transfer');
      }
      throw new AgentDeviceError(409, 'proof_reused', 'A proof can be used only once');
    }
    throw error;
  }
}

export async function registerAgentDevice(workspaceId: string, userNpub: string, body: Record<string, unknown>) {
  exactFields(body, ['action', 'agent_npub', 'device_npub', 'device_name', 'nonce', 'agent_proof', 'device_proof']);
  if (body.action !== 'register') {
    throw new AgentDeviceError(400, 'validation_error', 'Invalid action', [{ path: 'action', code: 'invalid', message: 'action must be register' }]);
  }
  if (!hexFromNpub(body.agent_npub)) {
    throw new AgentDeviceError(400, 'validation_error', 'Invalid agent', [{ path: 'agent_npub', code: 'invalid', message: 'agent_npub must be an npub' }]);
  }
  const parsed = parseProofBody(body as ProofBody);
  return getDb().begin(async (tx) => {
    const sql = tx as unknown as Db;
    const manager = await requireManager(sql, workspaceId, userNpub);
    await consumeNonce(sql, manager, parsed.nonce);
    const agent = await lockAgent(sql, manager.workspace.id, body.agent_npub as string);
    if (agent.id === manager.actorId) throw new AgentDeviceError(403, 'human_owner_required', 'An agent cannot register itself');
    await requireIndependentDevice(sql, parsed.deviceNpub);
    const { agentProofId, deviceProofId } = proofs(manager, 'register', agent.npub, parsed, body as ProofBody, null);
    const [active] = await sql`SELECT 1 FROM flightdeck_pg_agent_device_registrations
      WHERE workspace_id=${manager.workspace.id} AND agent_actor_id=${agent.id} AND revoked_at IS NULL`;
    if (active) throw new AgentDeviceError(409, 'active_device_exists', 'Agent already has an active device; use transfer');
    const id = randomUUID();
    await insertRegistration(sql, { id, workspaceId: manager.workspace.id, agentId: agent.id, agentNpub: agent.npub,
      deviceNpub: parsed.deviceNpub, deviceName: parsed.deviceName, managerId: manager.actorId, previous: null, agentProofId, deviceProofId });
    return { agent_device: await registration(sql, manager.workspace.id, id) };
  });
}

async function lockActive(sql: Db, workspaceId: string, registrationId: string) {
  if (!isUuid(registrationId)) throw new AgentDeviceError(404, 'registration_not_found', 'Registration not found');
  const [row] = await sql<{ id: string; agent_actor_id: string; agent_npub: string; device_npub: string; revoked_at: string | null }[]>`
    SELECT id, agent_actor_id, agent_npub, device_npub, revoked_at FROM flightdeck_pg_agent_device_registrations
    WHERE workspace_id=${workspaceId} AND id=${registrationId} FOR UPDATE`;
  if (!row) throw new AgentDeviceError(404, 'registration_not_found', 'Registration not found');
  if (row.revoked_at) throw new AgentDeviceError(409, 'registration_not_active', 'Registration is not the active device');
  return row;
}

export async function transferAgentDevice(workspaceId: string, registrationId: string, userNpub: string, body: Record<string, unknown>) {
  exactFields(body, ['device_npub', 'device_name', 'nonce', 'agent_proof', 'device_proof']);
  const parsed = parseProofBody(body as ProofBody);
  return getDb().begin(async (tx) => {
    const sql = tx as unknown as Db;
    const manager = await requireManager(sql, workspaceId, userNpub);
    await consumeNonce(sql, manager, parsed.nonce);
    if (!isUuid(registrationId)) throw new AgentDeviceError(404, 'registration_not_found', 'Registration not found');
    const [target] = await sql<{ agent_actor_id: string }[]>`SELECT agent_actor_id FROM flightdeck_pg_agent_device_registrations
      WHERE workspace_id=${manager.workspace.id} AND id=${registrationId}`;
    if (!target) throw new AgentDeviceError(404, 'registration_not_found', 'Registration not found');
    // Lock order: agent membership, then registration (same as register).
    const [agentRow] = await sql<{ npub: string }[]>`SELECT npub FROM flightdeck_pg_actors WHERE id=${target.agent_actor_id}`;
    const agent = await lockAgent(sql, manager.workspace.id, agentRow!.npub);
    const current = await lockActive(sql, manager.workspace.id, registrationId);
    if (current.device_npub === parsed.deviceNpub) throw new AgentDeviceError(409, 'same_device', 'Agent is already registered to this device');
    await requireIndependentDevice(sql, parsed.deviceNpub);
    const { agentProofId, deviceProofId } = proofs(manager, 'transfer', agent.npub, parsed, body as ProofBody, registrationId);
    const id = randomUUID();
    await sql`UPDATE flightdeck_pg_agent_device_registrations
      SET revoked_at=clock_timestamp(), revoked_by_actor_id=${manager.actorId}, revoke_reason='transferred', superseded_by=${id}
      WHERE workspace_id=${manager.workspace.id} AND id=${registrationId}`;
    await insertRegistration(sql, { id, workspaceId: manager.workspace.id, agentId: agent.id, agentNpub: agent.npub,
      deviceNpub: parsed.deviceNpub, deviceName: parsed.deviceName, managerId: manager.actorId, previous: registrationId, agentProofId, deviceProofId });
    return {
      agent_device: await registration(sql, manager.workspace.id, id),
      previous: await registration(sql, manager.workspace.id, registrationId),
    };
  });
}

export async function revokeAgentDevice(workspaceId: string, registrationId: string, userNpub: string, body: Record<string, unknown>) {
  exactFields(body, []);
  return getDb().begin(async (tx) => {
    const sql = tx as unknown as Db;
    const manager = await requireManager(sql, workspaceId, userNpub);
    await lockActive(sql, manager.workspace.id, registrationId);
    await sql`UPDATE flightdeck_pg_agent_device_registrations
      SET revoked_at=clock_timestamp(), revoked_by_actor_id=${manager.actorId}, revoke_reason='revoked'
      WHERE workspace_id=${manager.workspace.id} AND id=${registrationId}`;
    return { agent_device: await registration(sql, manager.workspace.id, registrationId) };
  });
}

export async function listAgentDevices(workspaceId: string, userNpub: string, filter: { agentNpub?: string; includeRevoked: boolean }) {
  const sql = getDb();
  if (!isUuid(workspaceId)) throw new AgentDeviceError(404, 'workspace_not_found', 'Workspace not found');
  const [member] = await sql<{ app_npub: string }[]>`SELECT w.app_npub FROM flightdeck_pg_workspaces w
    JOIN flightdeck_pg_actors a ON a.npub=${userNpub}
    JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=w.id AND m.actor_id=a.id WHERE w.id=${workspaceId}`;
  if (!member) throw new AgentDeviceError(403, 'workspace_membership_required', 'Actor is not a member of this workspace');
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: userNpub, appNpub: member.app_npub, workspaceId,
    permission: 'workspace.read', resource: { type: 'workspace' } });
  if (!decision.allowed) throw new AgentDeviceError(403, 'permission_denied', 'workspace.read is required');
  if (filter.agentNpub !== undefined && !hexFromNpub(filter.agentNpub)) {
    throw new AgentDeviceError(400, 'validation_error', 'Invalid agent', [{ path: 'agent_npub', code: 'invalid', message: 'agent_npub must be an npub' }]);
  }
  const rows = await sql.unsafe(`SELECT ${SELECT} FROM flightdeck_pg_agent_device_registrations r
    WHERE workspace_id=$1 AND ($2::text IS NULL OR agent_npub=$2) AND ($3::boolean OR revoked_at IS NULL)
    ORDER BY registered_at DESC, id LIMIT 500`, [workspaceId, filter.agentNpub ?? null, filter.includeRevoked]) as unknown as AgentDeviceRegistration[];
  return { agent_devices: rows };
}

const ACTIVE_FOR_LIVE_AGENT = `SELECT ${SELECT}
  FROM flightdeck_pg_agent_device_registrations r
  JOIN flightdeck_pg_actors a ON a.id=r.agent_actor_id AND a.npub=r.agent_npub AND a.kind='agent'
  JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=r.workspace_id AND m.actor_id=a.id
  WHERE r.workspace_id=$1 AND r.revoked_at IS NULL`;

/**
 * Device-authenticated check. The signer must be the device key itself; any
 * other case (revoked, transferred-away, stranger, removed or rotated agent) is
 * the same neutral 404 so a probe cannot enumerate registrations.
 */
export async function attestAgentDevice(workspaceId: string, auth: { signerNpub: string; userNpub: string }, agentNpub: unknown) {
  if (auth.signerNpub !== auth.userNpub || !isUuid(workspaceId) || !hexFromNpub(agentNpub)) throw unavailable();
  const [row] = await getDb().unsafe(`${ACTIVE_FOR_LIVE_AGENT} AND r.device_npub=$2 AND r.agent_npub=$3`,
    [workspaceId, auth.signerNpub, agentNpub as string]) as unknown as AgentDeviceRegistration[];
  if (!row) throw unavailable();
  return { agent_device: row };
}

/** Agent-authenticated view of its own active device. Delegated keys cannot act as the agent. */
export async function selfAgentDevice(workspaceId: string, auth: { signerNpub: string; userNpub: string }) {
  if (auth.signerNpub !== auth.userNpub || !isUuid(workspaceId)) throw unavailable();
  const sql = getDb();
  const [agent] = await sql`SELECT 1 FROM flightdeck_pg_actors a
    JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=${workspaceId} AND m.actor_id=a.id
    WHERE a.npub=${auth.signerNpub} AND a.kind='agent'`;
  if (!agent) throw unavailable();
  const [row] = await sql.unsafe(`${ACTIVE_FOR_LIVE_AGENT} AND r.agent_npub=$2`, [workspaceId, auth.signerNpub]) as unknown as AgentDeviceRegistration[];
  return { agent_device: row ?? null };
}
