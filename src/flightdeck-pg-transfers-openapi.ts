const base = '/api/v4/flightdeck-pg/workspaces/{workspaceId}/channels/{channelId}/objects';
const upload = base + '/multipart';
const session = upload + '/{objectId}';
function operation(summary: string, object = true, body?: string) {
  return {
    tags: ['Flight Deck PG transfers'], summary, security: [{ nip98: [] }],
    parameters: ['workspaceId', 'channelId', ...(object ? ['objectId'] : [])].map(name =>
      ({ name, in: 'path', required: true, schema: { type: 'string', format: 'uuid' } })),
    ...(body && { requestBody: { required: true, description: body, content: { 'application/json': { schema: { type: 'object' } } } } }),
    responses: { 200: { description: 'Success' }, 400: { description: 'Invalid input' },
      401: { description: 'NIP-98 required' }, 403: { description: 'Permission denied' }, 404: { description: 'Unavailable' },
      409: { description: 'Conflict, incomplete upload or encrypted workspace' }, 410: { description: 'Expired' },
      413: { description: 'Limit or quota exceeded' }, 422: { description: 'Integrity mismatch' }, 503: { description: 'Storage unavailable' } },
  };
}
const read = operation('Read verified bytes through a live message, File or audio note link');
const conditionalHeaders = ['Range', 'If-Range', 'If-None-Match'].map(name => ({ name, in: 'header', schema: { type: 'string' } }));
const rangeResponses = {
  206: { description: 'Partial content' }, 304: { description: 'Unchanged' }, 416: { description: 'Invalid single byte range' },
};
export const pgTransferPaths = {
  '/api/v4/flightdeck-pg/workspaces/{workspaceId}/audio-notes/{audioNoteId}/media': { get: {
    ...read, summary: 'Stream verified multipart audio or read legacy base64 JSON',
    parameters: [...['workspaceId', 'audioNoteId'].map(name =>
      ({ name, in: 'path', required: true, schema: { type: 'string', format: 'uuid' } })), ...conditionalHeaders],
    responses: { ...read.responses, ...rangeResponses },
  } },
  [base + '/capabilities']: { get: operation('Discover app-resource-multipart.v1 readiness and limits in features[]', false) },
  [upload]: { post: operation('Create or replay a channel upload', false,
    'client_mutation_id UUID, file_name, content_type, size_bytes and sha256_hex. Use null for unknown size or hash.') },
  [session]: { get: operation('Reconcile uploaded parts'), delete: operation('Abort upload') },
  [session + '/parts']: { post: operation('Sign or renew one part PUT', true, 'One-based part_number, size_bytes and lowercase sha256_hex') },
  [session + '/complete']: { post: operation('Verify and finalize before attaching object_id as storage_object_id', true, 'Final size_bytes and lowercase sha256_hex') },
  [base + '/{objectId}']: { get: { ...read,
    parameters: [...read.parameters, ...conditionalHeaders],
    responses: { ...read.responses, ...rangeResponses },
  } },
};
