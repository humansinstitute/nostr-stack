const base = '/api/v5/workspaces/{workspaceId}/apps/{appNpub}/resources/{resourceId}';
const parameters = ['workspaceId', 'appNpub', 'resourceId'].map(name => ({ name, in: 'path', required: true, schema: { type: 'string' } }));
const operation = (summary: string, description: string, body?: object) => ({
  tags: ['App resources'], summary, description, security: [{ nip98: [] }], parameters,
  ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: body } } } } : {}),
  responses: { 200: { description: 'Authorized result; decimal-string revision and retry status' },
    400: { description: 'Invalid bounded request' }, 401: { description: 'Invalid exact-signer NIP-98 or body binding' },
    404: { description: 'Resource or app unavailable; neutral denial' }, 409: { description: 'Stale revision or capacity limit' },
    503: { description: 'Core resource authority unavailable' } },
});
export const appResourcesPaths = {
  [base]: {
    put: operation('Create an app resource', 'Current registered-app member creates an actor-owned private root with no implicit shared or workspace authority. Aggregate1000 and ordinary-member100 owned-resource limits apply; workspace owner retains aggregate capacity. Closed body forbids owner overrides. Exact retry requires same owner/current membership and any current parent manage; foreign IDs return404. Requires installed app-member-resource-create.v1 enforcement.', {
      type: 'object', additionalProperties: false, required: ['expected_revision'], properties: { expected_revision: { const: '0' } },
    }),
    get: operation('Read an authorized app resource', 'Requires resource read permission, ownership or an explicit actor/group/workspace grant or opted-in inheritance. Returns effective_permissions:{read,write,manage} computed under current authority locks. A grant never confers workspace management. Unreadable resources disclose no metadata.'),
  },
  [base + '/grants']: {
    get: operation('Read current app resource grants', 'Resource manager only. Returns the complete bounded grant set and exact revision for review, reconciliation and a later CAS replacement. Read access alone never discloses other grantees.'),
    post: operation('Replace app resource access grants', 'Resource manager only. Full atomic replacement, at most 256 actor/direct-group/explicit-workspace grants. Actor/group principals must be current members/groups; a workspace principal_id must exactly equal this workspace UUID and applies dynamically to current and future members, never granting membership. Exact expected revision required. Identical immediately repeated request succeeds; later revisions conflict. Changes serialize against admitted row/attachment operations and invalidate access cursors.', {
      type: 'object', additionalProperties: false, required: ['expected_revision', 'grants'], properties: {
        expected_revision: { type: 'string', pattern: '^[1-9][0-9]*$' },
        grants: { type: 'array', maxItems: 256, items: { type: 'object', additionalProperties: false,
          required: ['principal_type', 'principal_id', 'read', 'write', 'manage'], properties: {
            principal_type: { enum: ['actor', 'group', 'workspace'] }, principal_id: { type: 'string', format: 'uuid' },
            read: { type: 'boolean' }, write: { type: 'boolean' }, manage: { type: 'boolean' },
          } } },
      },
    }),
  },
};
