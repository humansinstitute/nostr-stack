/** OpenAPI fragments for agent-to-device registration. Wire contract: docs/contract/agent-devices-v1.md */
const uuid = { type: 'string', format: 'uuid' };
const npub = { type: 'string', pattern: '^npub1[02-9ac-hj-np-z]+$' };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown, description = 'OK') => ({ description, content: { 'application/json': { schema } } });
const err = (description: string) => json(ref('AgentDeviceError'), description);
const body = (schema: unknown) => ({ required: true, content: { 'application/json': { schema } } });
const workspaceParam = { name: 'workspaceId', in: 'path', required: true, schema: uuid };
const registrationParam = { name: 'registrationId', in: 'path', required: true, schema: uuid };
const tags = ['Agent devices'];
const security = [{ nip98: [] }];
const managerNote = 'Strict NIP-98 (kind 27235): exact `u` and `method`, a `payload` tag hashing the exact body bytes, age <= 60s. '
  + 'The signer (or that human\'s own workspace session key) must be a human member holding workspace.manage. Grants no access.';
const directNote = 'NIP-98 signed directly by the key itself. A delegated user workspace session key is never accepted.';
const BASE = '/api/v4/flightdeck-pg/workspaces/{workspaceId}/agent-devices';
const managerErrors = {
  '400': err('validation_error'),
  '401': err('nip98 auth required (code is the strict NIP-98 reason)'),
  '403': err('workspace_membership_required | human_owner_required | permission_denied | invalid_challenge | invalid_proof'),
};

export const agentDeviceSchemas = {
  AgentDeviceError: {
    type: 'object', required: ['error', 'code'],
    properties: { error: { type: 'string' }, code: { type: 'string' }, message: { type: 'string' },
      fields: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, code: { type: 'string' }, message: { type: 'string' } } } } },
  },
  AgentDeviceProof: {
    type: 'object', additionalProperties: false, required: ['id', 'pubkey', 'kind', 'created_at', 'tags', 'content', 'sig'],
    description: 'Signed Nostr event, kind 27236, empty tags, created_at within 60s, pubkey = agent or device key. content = lowercase hex '
      + 'sha256(UTF-8 JSON.stringify(["nstack.agent-device.v1", role, tower_service_npub, workspace_id, action, agent_npub, device_npub, '
      + 'device_name, nonce, previous_registration_id])) with role "agent"|"device", action "register"|"transfer" and '
      + 'previous_registration_id null for register. Each event id is accepted once.',
    properties: { id: { type: 'string' }, pubkey: { type: 'string' }, kind: { const: 27236 }, created_at: { type: 'integer' },
      tags: { type: 'array', maxItems: 0 }, content: { type: 'string' }, sig: { type: 'string' } },
  },
  AgentDeviceRegistration: {
    type: 'object', additionalProperties: false,
    required: ['id', 'workspace_id', 'agent_actor_id', 'agent_npub', 'device_npub', 'device_name', 'status', 'registered_by_actor_id',
      'registered_at', 'previous_registration_id', 'revoked_at', 'revoked_by_actor_id', 'revoke_reason', 'superseded_by'],
    properties: {
      id: uuid, workspace_id: uuid, agent_actor_id: uuid, agent_npub: npub, device_npub: npub,
      device_name: { type: 'string', minLength: 1, maxLength: 80 }, status: { enum: ['active', 'revoked'] },
      registered_by_actor_id: uuid, registered_at: { type: 'string', format: 'date-time' },
      previous_registration_id: { ...uuid, nullable: true }, revoked_at: { type: 'string', format: 'date-time', nullable: true },
      revoked_by_actor_id: { ...uuid, nullable: true }, revoke_reason: { enum: ['revoked', 'transferred', null], nullable: true },
      superseded_by: { ...uuid, nullable: true },
    },
  },
  AgentDeviceProofBody: {
    type: 'object', additionalProperties: false, required: ['device_npub', 'device_name', 'nonce', 'agent_proof', 'device_proof'],
    properties: { device_npub: npub, device_name: { type: 'string', minLength: 1, maxLength: 80 },
      nonce: { type: 'string', pattern: '^[0-9a-f]{64}$' }, agent_proof: ref('AgentDeviceProof'), device_proof: ref('AgentDeviceProof') },
  },
};

export const agentDevicePaths = {
  [`${BASE}/challenge`]: {
    post: {
      tags, security, summary: 'Issue a single-use registration/transfer nonce', description: `${managerNote} Nonce lives 120s and is bound to this manager.`,
      parameters: [workspaceParam], requestBody: body({ type: 'object', additionalProperties: false }),
      responses: { '201': json({ type: 'object', required: ['nonce', 'expires_at', 'tower_service_npub', 'workspace_id'],
        properties: { nonce: { type: 'string' }, expires_at: { type: 'string', format: 'date-time' }, tower_service_npub: { type: 'string' }, workspace_id: uuid } }, 'Created'),
      ...managerErrors },
    },
  },
  [BASE]: {
    get: {
      tags, security, summary: 'List agent device registrations', description: 'Any member holding workspace.read.',
      parameters: [workspaceParam, { name: 'agent_npub', in: 'query', schema: npub },
        { name: 'include_revoked', in: 'query', schema: { enum: ['true', 'false'] } }],
      responses: { '200': json({ type: 'object', required: ['agent_devices'], properties: { agent_devices: { type: 'array', items: ref('AgentDeviceRegistration') } } }),
        '400': err('validation_error'), '401': err('nip98 auth required'), '403': err('workspace_membership_required | permission_denied') },
    },
    post: {
      tags, security, summary: 'Register an agent to a device',
      description: `${managerNote} The agent must be a current agent member. device_npub must not be any actor, historic actor key or workspace session key. One active device per agent.`,
      parameters: [workspaceParam],
      requestBody: body({ allOf: [ref('AgentDeviceProofBody'), { type: 'object', required: ['action', 'agent_npub'], properties: { action: { const: 'register' }, agent_npub: npub } }] }),
      responses: { '201': json({ type: 'object', required: ['agent_device'], properties: { agent_device: ref('AgentDeviceRegistration') } }, 'Created'),
        ...managerErrors, '404': err('agent_not_found'), '409': err('active_device_exists | device_identity_conflict | proof_reused') },
    },
  },
  [`${BASE}/{registrationId}/transfer`]: {
    post: {
      tags, security, summary: 'Explicitly transfer an agent to another device',
      description: `${managerNote} registrationId must be the agent's active registration. Atomically revokes it (revoke_reason transferred, superseded_by) and creates the new one. The old device does not sign.`,
      parameters: [workspaceParam, registrationParam], requestBody: body(ref('AgentDeviceProofBody')),
      responses: { '201': json({ type: 'object', required: ['agent_device', 'previous'], properties: { agent_device: ref('AgentDeviceRegistration'), previous: ref('AgentDeviceRegistration') } }, 'Created'),
        ...managerErrors, '404': err('registration_not_found | agent_not_found'), '409': err('registration_not_active | same_device | device_identity_conflict | proof_reused') },
    },
  },
  [`${BASE}/{registrationId}/revoke`]: {
    post: {
      tags, security, summary: 'Revoke an agent device registration (permanent)', description: managerNote,
      parameters: [workspaceParam, registrationParam], requestBody: body({ type: 'object', additionalProperties: false }),
      responses: { '200': json({ type: 'object', required: ['agent_device'], properties: { agent_device: ref('AgentDeviceRegistration') } }),
        ...managerErrors, '404': err('registration_not_found'), '409': err('registration_not_active') },
    },
  },
  [`${BASE}/attest`]: {
    get: {
      tags, security, summary: 'Device proves it is the agent\'s current active device',
      description: `${directNote} Revoked, transferred-away, unknown devices, removed or rotated agents all receive the same neutral 404.`,
      parameters: [workspaceParam, { name: 'agent_npub', in: 'query', required: true, schema: npub }],
      responses: { '200': json({ type: 'object', required: ['agent_device'], properties: { agent_device: ref('AgentDeviceRegistration') } }),
        '401': err('nip98 auth required'), '404': err('unavailable') },
    },
  },
  [`${BASE}/self`]: {
    get: {
      tags, security, summary: 'Agent reads its own active device registration', description: `${directNote} Signer must be a current agent member.`,
      parameters: [workspaceParam],
      responses: { '200': json({ type: 'object', required: ['agent_device'], properties: { agent_device: { ...ref('AgentDeviceRegistration'), nullable: true } } }),
        '401': err('nip98 auth required'), '404': err('unavailable') },
    },
  },
};
