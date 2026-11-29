const base =
  '/api/v4/flightdeck-pg/workspaces/{workspaceId}/apps/{appNpub}/rows-v1/{collection}';
const body = (properties: any, required: string[]) => ({
  required: true,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['version', ...required],
        properties: { version: { const: 1 }, ...properties },
      },
    },
  },
});
const text = { type: 'string' },
  rev = { type: 'string', pattern: '^(0|[1-9][0-9]{0,18})$' };
const actions: any = {
  policy: {
    properties: { append_only: { type: 'boolean' } },
    required: ['append_only'],
    description:
      'workspace.manage registers an empty private collection once. No channel or new workspace; exact data app is registered under selected workspace owner.',
  },
  status: {
    properties: {},
    required: [],
    description:
      'Discover deployed rows-v1 policy; registration alone does not imply availability.',
  },
  grant: {
    properties: {
      grantee_npub: text,
      can_read: { type: 'boolean' },
      can_write: { type: 'boolean' },
      expected_revision: rev,
    },
    required: ['grantee_npub', 'can_read', 'can_write', 'expected_revision'],
    description:
      'Only signer-owned data grant. Read and write distinct; both false revokes. CAS decimal revision, zero initial. Cannot grant for another owner.',
  },
  grants: {
    properties: {
      after: text,
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    },
    required: [],
    description:
      'List only signer-issued grants, keyset paginated. At most 1000 per owner/collection.',
  },
  query: {
    properties: {
      owner_npub: text,
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      after: text,
    },
    required: ['owner_npub'],
    description:
      'Owner or exact read grant; private row-id keyset page, tombstones excluded. Pages are not a coherent multi-request snapshot.',
  },
  read: {
    properties: { row_id: text },
    required: ['row_id'],
    description:
      'Private current row including tombstone, exact owner-issued grant required.',
  },
  mutate: {
    properties: {
      operation_id: { type: 'string', format: 'uuid' },
      owner_npub: text,
      operations: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'row_id', 'expected_revision'],
          properties: {
            kind: { enum: ['put', 'delete'] },
            row_id: text,
            expected_revision: rev,
            data: {},
            metadata: { type: 'object' },
          },
        },
      },
    },
    required: ['operation_id', 'owner_npub', 'operations'],
    description:
      'Atomic per-owner collection batch and durable receipt. Revision zero inserts; updates/deletes CAS; tombstones prevent ABA. Exact ID/body/actor retry returns same result only after current authorization. Row IDs require owner publichex + dot + logical ID. Payload 1MB; results 4MB.',
  },
};
export const appRowsV1Paths = Object.fromEntries(
  Object.entries(actions).map(([action, a]: any) => [
    `${base}/${action}`,
    {
      post: {
        summary: `Versioned private app rows: ${action}`,
        description: a.description,
        tags: ['App rows v1'],
        security: [{ nip98: [] }],
        parameters: [
          ...['workspaceId', 'appNpub', 'collection'].map((name) => ({
            in: 'path',
            name,
            required: true,
            schema: text,
          })),
          {
            in: 'header',
            name: 'x-flightdeck-pg-app-npub',
            schema: text,
            description:
              'Selected workspace routing app, distinct from data app namespace',
          },
        ],
        requestBody: body(a.properties, a.required),
        responses: {
          200: {
            description:
              'Version 1 response; row and grant revisions are decimal strings',
          },
          400: { description: 'Invalid input or unsupported field' },
          401: { description: 'Invalid NIP-98 signature/body binding' },
          403: {
            description: 'Membership, owner, routing app or grant denied',
          },
          404: { description: 'Registration, policy or row unavailable' },
          409: {
            description:
              'Disabled app, policy/operation/revision/owner conflict, append-only refusal',
          },
          413: { description: 'Bounded payload/result limit exceeded' },
        },
      },
    },
  ]),
);
