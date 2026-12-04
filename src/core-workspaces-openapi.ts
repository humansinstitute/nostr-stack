const security = [{ nip98: [] }];
const responses = { 200: { description: 'Success' }, 400: { description: 'Invalid bounded request' }, 401: { description: 'NIP-98 signature required' }, 403: { description: 'Installation administrator required to create workspace' }, 404: { description: 'Workspace unavailable (missing or not a member)' }, 409: { description: 'Workspace UUID reused with a different owner or request' }, 503: { description: 'Workspace service unavailable' } };
export const coreWorkspacePaths = {
  '/api/v5/workspaces': {
    post: { tags: ['Workspaces'], summary: 'Create an app-neutral workspace', security,
      description: 'Exact NIP-98 signer becomes owner. If an installation administrator is configured, only that identity may create. An unclaimed managed installation refuses creation. No app registration, app identity, channel, scope or application domain data is created. workspace_id is a client-generated UUID; identical retries return 200 and changed owner/name/description conflicts. The workspace service identity is a public namespace identifier, not a held signing key.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: false, required: ['workspace_id', 'name'], properties: { workspace_id: { type: 'string', format: 'uuid' }, name: { type: 'string', minLength: 1, maxLength: 200 }, description: { type: 'string', maxLength: 4096 } } } } } },
      responses: { ...responses, 201: { description: 'Workspace and owner membership created atomically' } } },
    get: { tags: ['Workspaces'], summary: 'List workspaces for the exact signing member', security, parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 100 } }, { name: 'after', in: 'query', schema: { type: 'string', format: 'uuid' }, description: 'Last workspace UUID returned; every page rechecks membership.' }], responses },
  },
  '/api/v5/workspaces/{workspaceId}': { get: { tags: ['Workspaces'], summary: 'Read a workspace as an exact signing member', security, parameters: [{ name: 'workspaceId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses } },
};
