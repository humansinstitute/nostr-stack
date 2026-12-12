const name = { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' };
const namespace = { in: 'path', name: 'namespace', required: true, schema: name };
const ciphertext = { type: 'string', minLength: 132, maxLength: 87472, description: 'Canonical base64 NIP-44 v2 self-encryption' };
const revision = { type: 'string', pattern: '^(0|[1-9][0-9]{0,17})$' };
const item = {
  type: 'object', required: ['key', 'revision', 'ciphertext', 'updated_at'],
  properties: { key: name, revision, ciphertext, updated_at: { type: 'string', format: 'date-time' } },
};
const errors = {
  400: { description: 'Invalid request or encrypted envelope' },
  401: { description: 'Missing or invalid NIP-98 signature' },
  403: { description: 'Direct account signature required' },
};
export const privateRecordPaths = {
  '/api/v4/user/private/{namespace}': {
    get: {
      security: [{ nip98: [] }],
      summary: 'List records for the direct NIP-98 signer in ascending key order',
      parameters: [namespace, { in: 'query', name: 'after', schema: name }],
      responses: {
        ...errors,
        200: { description: 'Continue until next_after is null', content: { 'application/json': { schema: {
          type: 'object', required: ['items', 'next_after'], properties: {
            items: { type: 'array', maxItems: 16, items: item }, next_after: { ...name, type: ['string', 'null'] },
          },
        } } } },
      },
    },
  },
  '/api/v4/user/private/{namespace}/{key}': {
    put: {
      security: [{ nip98: [] }],
      summary: 'Create at revision zero or replace at current revision using strict payload-bound NIP-98',
      parameters: [namespace, { in: 'path', name: 'key', required: true, schema: name }],
      requestBody: { required: true, content: { 'application/json': { schema: {
        type: 'object', additionalProperties: false, required: ['expected_revision', 'ciphertext'],
        properties: { expected_revision: revision, ciphertext },
      } } } },
      responses: {
        ...errors, 200: { description: 'Committed record', content: { 'application/json': { schema: item } } },
        409: { description: 'Revision conflict. Read and reconcile before retrying.' },
        429: { description: 'Account record limit reached' },
        413: { description: 'Request exceeds 90000 bytes' },
      },
    },
  },
};
