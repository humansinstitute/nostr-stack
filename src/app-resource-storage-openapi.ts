const base = '/api/v5/workspaces/{workspaceId}/apps/{appNpub}/tables/{table}/rows/{key}/objects';
const parameters = ['workspaceId', 'appNpub', 'table', 'key'].map((name) => ({
  name,
  in: 'path',
  required: true,
  schema: { type: 'string' },
}));
const operation = (summary: string, description: string, object = false) => ({
  tags: ['App resource storage'],
  summary,
  description,
  security: [{ nip98: [] }],
  parameters: [
    ...parameters,
    ...(object
      ? [{ name: 'objectId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }]
      : []),
  ],
  responses: {
    200: { description: 'Success' },
    400: { description: 'Invalid bounded request' },
    401: { description: 'Exact NIP-98 signer required' },
    404: { description: 'Unavailable or unreadable' },
    409: { description: 'Identity or CAS conflict' },
    410: { description: 'Session expired' },
    413: { description: 'Object or quota limit exceeded' },
    422: { description: 'Expected digest/size mismatch' },
    503: { description: 'Integrity or configuration unavailable' },
  },
});
const upload = base + '/multipart';
const session = upload + '/{objectId}';
const sha = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const size = { type: 'integer', format: 'int64', minimum: 1, maximum: 5368709120 };
const json = (properties: Record<string, unknown>) => ({
  required: true,
  content: {
    'application/json': {
      schema: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties },
    },
  },
});
const read = operation(
  'Stream authenticated object bytes',
  'Exact live row or publication ACL. Verified multipart bytes support a single Range. Legacy objects remain bounded at 8 MiB.',
  true,
);
export const appResourceStoragePaths = {
  [upload]: {
    post: {
      ...operation(
        'Reserve a private multipart upload',
        'Requires app-resource-multipart.v1 readiness and current row write access. Idempotent by actor, namespace and mutation. Null size reserves incrementally. Returns object_id, state and limits.',
      ),
      requestBody: json({
        client_mutation_id: { type: 'string', format: 'uuid' },
        file_name: { type: 'string', maxLength: 128 },
        content_type: { type: 'string', maxLength: 128 },
        size_bytes: { ...size, nullable: true },
        sha256_hex: { ...sha, nullable: true },
      }),
    },
  },
  [session]: {
    get: operation(
      'Reconcile provider parts',
      'Returns state and accepted part_number, size_bytes, sha256_hex receipts while uploading.',
      true,
    ),
    delete: operation('Abort an upload', 'Releases quota and schedules private provider cleanup.', true),
  },
  [session + '/parts']: {
    post: {
      ...operation(
        'Authorize one exact UploadPart PUT',
        'Returns url, headers and expires_at. Send exactly size_bytes with signed x-amz-checksum-sha256. Retry identical receipts to renew.',
        true,
      ),
      requestBody: json({
        part_number: { type: 'integer', minimum: 1, maximum: 640 },
        size_bytes: { ...size, maximum: 8388608 },
        sha256_hex: sha,
      }),
    },
  },
  [session + '/complete']: {
    post: {
      ...operation(
        'Verify SHA-256 and bind the completed private object',
        'Retry identical size and digest after ambiguous response or verifying. Only completed is readable.',
        true,
      ),
      requestBody: json({ size_bytes: size, sha256_hex: sha }),
    },
  },
  [base]: {
    post: {
      ...operation(
        'Prepare immutable private bytes for an app record',
        'JSON {client_mutation_id:UUID,sha256_hex,size_bytes:1..8388608,file_name,content_type}. Existing live app row must use a generic resource container or owner_only policy; owner_only origin bytes bind to the exact owner actor and canonical key, with no shared resource; caller needs current row write permission. Exact workspace/app/table/key/resource binding and request identity; identical retry returns original object. Returns metadata/object UUID only, never a presigned or public URL.',
      ),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['client_mutation_id', 'sha256_hex', 'size_bytes', 'file_name', 'content_type'],
              properties: {
                client_mutation_id: { type: 'string', format: 'uuid' },
                sha256_hex: { type: 'string', pattern: '^[a-f0-9]{64}$' },
                size_bytes: { type: 'integer', minimum: 1, maximum: 8388608 },
                file_name: { type: 'string', maxLength: 128 },
                content_type: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
  [base + '/{objectId}']: {
    put: {
      ...operation(
        'Upload exact prepared bytes',
        'Signed binary PUT with exact payload hash. Current row write permission rechecked; digest/length immutable. Completion and metadata commit only after bytes stored. Retry same bytes after lost reply. Generic v4 routes never grant access to these objects.',
        true,
      ),
      requestBody: {
        required: true,
        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
      },
    },
    get: {
      ...read,
      parameters: [...read.parameters, { name: 'Range', in: 'header', schema: { type: 'string' } }],
      responses: {
        ...read.responses,
        206: { description: 'Single byte range' },
        416: { description: 'Unsatisfiable range' },
      },
    },
  },
};
