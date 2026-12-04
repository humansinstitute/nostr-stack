const base = '/api/v5/workspaces/{workspaceId}';
const parameters = [{ name: 'workspaceId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }];
const common = { tags: ['Core workspaces'], security: [{ nip98: [] }], parameters, responses: {
  200: { description: 'Authorized bounded authority snapshot or committed receipt' },
  400: { description: 'Invalid closed request' }, 401: { description: 'Invalid exact-signer NIP-98/body binding' },
  404: { description: 'Workspace unavailable; neutral denial' }, 409: { description: 'CAS, idempotency, ownership or capacity conflict' },
  503: { description: 'Core authority unavailable' },
} };
export const coreMembershipsPaths = {
  [base + '/authority']: { get: { ...common, summary: 'Read workspace members and groups', description: 'Current workspace member only. Returns decimal-string authority revision, public actor identities/kinds/member roles, custom groups and direct group memberships. Each collection is bounded to 1000; a larger snapshot is refused. No app registration, keys or application data are returned.' } },
  [base + '/authority-change']: { post: { ...common, summary: 'Atomically change workspace members and groups', description: 'Exact current workspace owner/member only; no app installation required. At most 100 closed operations. Adds human/agent actors as ordinary members, removes non-owner members, creates custom groups and changes direct group membership. Every change shares one current authority revision; stale writes conflict. The same signed intent/mutation ID replays after current owner authorization; changed intent conflicts. No owner/admin escalation, resource ownership transfer, group hierarchy change or application approval is implied.', requestBody: { required: true, content: { 'application/json': { schema: {
    type: 'object', additionalProperties: false, required: ['expected_revision', 'client_mutation_id', 'ops'], properties: {
      expected_revision: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' }, client_mutation_id: { type: 'string', format: 'uuid' },
      ops: { type: 'array', minItems: 1, maxItems: 100, items: { oneOf: [
        { type: 'object', additionalProperties: false, required: ['kind', 'npub', 'actor_kind'], properties: { kind: { const: 'add_member' }, npub: { type: 'string' }, actor_kind: { enum: ['human', 'agent'] } } },
        { type: 'object', additionalProperties: false, required: ['kind', 'npub'], properties: { kind: { const: 'remove_member' }, npub: { type: 'string' } } },
        { type: 'object', additionalProperties: false, required: ['kind', 'group_id', 'name'], properties: { kind: { const: 'create_group' }, group_id: { type: 'string', format: 'uuid' }, name: { type: 'string', minLength: 1, maxLength: 128 } } },
        { type: 'object', additionalProperties: false, required: ['kind', 'group_id', 'npub'], properties: { kind: { enum: ['add_group_member', 'remove_group_member'] }, group_id: { type: 'string', format: 'uuid' }, npub: { type: 'string' } } },
      ] } },
    },
  } } } } } },
};
