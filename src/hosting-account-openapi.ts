const uuid = { type: 'string', format: 'uuid' };
const units = { type: 'string', pattern: '^-?[0-9]+$' };
const money = { type: 'string', description: 'USD display only; accounting uses exact integer tariff units.' };
const date = { type: 'string', format: 'date-time' };
const object = (properties: Record<string, unknown>) => ({ type: 'object', required: Object.keys(properties), properties });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
export const hostingAccountSchemas = {
  HostingFinancialSummary: object({ version: { const: 1 }, account_id: uuid, owner_npub: { type: 'string' }, currency: { const: 'USD' }, as_of: date,
    balance_units: units, balance_usd: money, storage: object({
      version: { const: 1 }, account_id: uuid, currency: { const: 'USD' }, units_per_usd: { const: '144000000000' }, as_of: date, basis: { const: 'peak-v1' },
      balances: object({ purchased_units: units, purchased_usd: money, promo_units: units, spendable_units: units, spendable_usd: money,
        reversal_debt_units: units, reversal_debt_usd: money, protected_storage_units: units, protected_storage_usd: money, protected_is_lower_bound: { type: 'boolean' },
        agent_available_units: units, agent_available_usd: money, agent_holds: object({ registered: { type: 'boolean' }, units: { type: ['string', 'null'] } }) }),
      runway: { type: 'object', description: 'Existing storage runway projection, with missing-category and measurement limitations.' },
      admission: object({ agent_spend_allowed: { type: 'boolean' }, reason: { type: ['string', 'null'] } }),
      coverage: { type: 'object', description: 'Required coverage remains fail-closed; missing Git is never treated as zero.' },
      workspaces: { type: 'array', items: { type: 'object', required: ['workspace_id','reserve_policy','reserved_units'], properties: {
        workspace_id: uuid, reserve_policy: { enum: ['rolling_720h_v1','current_next_720h_v1'] }, reserved_units: { type: ['string','null'] },
        next_720_hours_units: { type: ['string','null'] }, activated: { type: 'boolean' }, activated_at: { type: ['string','null'], format: 'date-time' },
        intro_ends_at: { type: ['string','null'], format: 'date-time' }, current_bytes: { type: ['string','null'] }, unsettled_closed_hours: { type: 'integer' },
      } } },
    }) }),
  HostingFinancialLedgerEntry: object({ id: uuid, workspace_id: { type: ['string','null'], format: 'uuid' }, kind: { type: 'string' }, amount_units: units, amount_usd: money,
    paid_after_units: units, promo_after_units: units, reason: { type: 'string' }, actor_npub: { type: ['string','null'] }, created_at: date }),
  HostingFinancialLedger: object({ version: { const: 1 }, account_id: uuid, currency: { const: 'USD' }, entries: { type: 'array', maxItems: 100, items: ref('HostingFinancialLedgerEntry') },
    next_cursor: { type: ['string','null'], format: 'uuid' }, has_more: { type: 'boolean' } }),
};
const errors = { '400': { description: 'Invalid limit/cursor/body' }, '401': { description: 'NIP-98 required' }, '403': { description: 'Owner or platform administrator required' }, '404': { description: 'Account not found' } };
const result = (name: string) => ({ description: 'Private account projection', content: { 'application/json': { schema: ref(name) } } });
const paging = [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } }, { name: 'after', in: 'query', schema: uuid, description: 'Last immutable entry ID returned by this account. Foreign-account cursors are refused.' }];
export const hostingAccountPaths: Record<string, unknown> = {};
hostingAccountPaths['/api/v4/admin/hosting-accounts/ensure']={post:{
  tags:['Billing'],summary:'Initialize exact owner accounts with zero credit (platform administrator)',
  description:'Strict direct actual ADMIN_NPUB signature over URL/method/body; not website app or workspace-admin authority. At most50 exact npubs. Opens zero accounts or preserves existing purchased/promo/debt balances. Atomic idempotent batch with immutable administrator receipt; no credit grant, promotion, workspace, membership or spend permission. Never called by a GET.',
  security:[{nip98:[]}],requestBody:{required:true,content:{'application/json':{schema:{...object({owner_npubs:{type:'array',minItems:1,maxItems:50,items:{type:'string',minLength:63,maxLength:63}},idempotency_key:{type:'string',pattern:'^[A-Za-z0-9_-]{8,100}$'}}),additionalProperties:false}}}},
  responses:{'200':{description:'Initialized or existing accounts, audited atomically',content:{'application/json':{schema:object({version:{const:1},replayed:{type:'boolean'},accounts:{type:'array',maxItems:50,items:object({owner_npub:{type:'string'},account_id:uuid,currency:{const:'USD'},balance_units:units,balance_usd:money})}})}}},...errors,'409':{description:'Same request key with different owner set'}},
}};
for (const admin of [false, true]) for (const ledger of [false, true]) {
  const path = admin ? `/api/v4/admin/hosting-accounts/{accountId}${ledger ? '/ledger' : ''}` : `/api/v4/onboarding/account/${ledger ? 'ledger' : 'summary'}`;
  hostingAccountPaths[path] = { get: { tags: ['Billing'], summary: `${admin ? 'Administrator' : 'Owner'} account ${ledger ? 'history' : 'financial summary'}`,
    description: 'Read-only shared USD ledger projection. Account exists independently of workspaces. No account creation, promo expiry, payment, grant or membership writes. Provider secrets, replay keys and raw payment metadata are omitted. Membership never grants account access.',
    security: [{ nip98: [] }], parameters: [...(admin ? [{ name: 'accountId', in: 'path', required: true, schema: uuid }] : []), ...(ledger ? paging : [])],
    responses: { '200': result(ledger ? 'HostingFinancialLedger' : 'HostingFinancialSummary'), ...errors } } };
}
hostingAccountPaths['/api/v4/hosting-billing/workspaces/{workspaceId}/reserve-policy'] = { post: {
  tags: ['Billing'], summary: 'Opt into current plus next service-period hosting protection',
  description: 'Strict direct payer signature; payer must still own and fund this peak-enrolled workspace. Immutable opt-in under account lock; idempotent exact key/body, conflicts on reuse. No tariff, credit, debit, workspace or introductory period changes. Existing enrollments remain rolling-720h. Required storage coverage remains fail-closed.',
  security: [{ nip98: [] }], parameters: [{ name: 'workspaceId', in: 'path', required: true, schema: uuid }],
  requestBody: { required: true, content: { 'application/json': { schema: { ...object({ policy: { const: 'current_next_720h_v1' }, idempotency_key: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,100}$' } }), additionalProperties: false } } } },
  responses: { '200': { description: 'Immutable opt-in created or replayed', content: { 'application/json': { schema: object({ workspace_id: uuid, policy: { const: 'current_next_720h_v1' }, created_at: date, replayed: { type: 'boolean' } }) } } }, ...errors, '409': { description: 'Peak storage enrollment required or idempotency conflict' } },
} };
const bundleTerms = object({ version: { type: 'string' }, gross_currency: { type: 'string', pattern: '^[A-Z]{3}$' }, gross_amount_cents: { type: 'integer', minimum: 1 },
  allowance_usd_cents: { type: 'integer', minimum: 1 }, credit_kind: { const: 'purchased' }, expiry: { const: 'never' }, credit_starts: { const: 'paid_settlement' },
  hosting_intro_starts: { const: 'workspace_activation' }, reversal_policy: { const: 'proportional_gross_v1' } });
hostingAccountPaths['/api/v4/onboarding/account/bundles'] = { post: {
  tags: ['Billing'], summary: 'Prepare an owner-bound paid-product service-credit allowance (disabled by default)',
  description: 'Strict direct owner signature. HOSTING_BUNDLE_FUNDING_ENABLED and a trusted startup-only issuer/offer registration are required. Freezes gross product price/currency separately from USD allowance; creates no workspace or credit. Terms are source proposals pending commercial and provider acceptance; no live issuer is registered by default.',
  security: [{ nip98: [] }], requestBody: { required: true, content: { 'application/json': { schema: { ...object({ issuer_npub: { type: 'string' }, offer_version: { type: 'string', maxLength: 128 }, enrollment_ref: { type: 'string', maxLength: 128 }, idempotency_key: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,100}$' } }), additionalProperties: false } } } },
  responses: { '200': { description: 'Prepared or replayed immutable allowance order', content: { 'application/json': { schema: object({ order_id: uuid, account_id: uuid, issuer_npub: { type: 'string' }, enrollment_ref: { type: 'string' }, offer_version: { type: 'string' }, terms: bundleTerms, replayed: { type: 'boolean' }, checkout_metadata: object({ nstack_bundle_order_id: uuid, nstack_account_id: uuid, nstack_bundle_offer_version: { type: 'string' } }) }) } } }, ...errors, '409': { description: 'Frozen order or idempotency binding conflict' }, '503': { description: 'Bundle funding disabled or issuer unavailable' } },
} };
hostingAccountPaths['/api/v4/onboarding/bundles/{orderId}/refresh'] = { post: {
  tags: ['Billing'], summary: 'Issuer-scoped provider verification of a paid-product allowance',
  description: 'Strict direct issuer signature; exact startup-registered provider account. Only session_id is accepted. Server retrieves paid test-mode session and complete refunds/disputes, verifies frozen order/account/enrollment/offer/gross binding, then atomically writes the shared settlement/ledger and proportional USD reversals. Free/unpaid sessions grant nothing. Unique provider-account/payment and issuer/enrollment bind once; older concurrent provider snapshots cannot undo newer reversals. Existing outstanding orders may reconcile with the admission flag off. No browser payment assertion, key export or global financial bypass.',
  security: [{ nip98: [] }], parameters: [{ name: 'orderId', in: 'path', required: true, schema: uuid }],
  requestBody: { required: true, content: { 'application/json': { schema: { ...object({ session_id: { type: 'string', pattern: '^cs_[A-Za-z0-9_]{1,200}$' } }), additionalProperties: false } } } },
  responses: { '200': { description: 'Verified settlement/replay, pending unpaid payment, or superseded provider read', content: { 'application/json': { schema: { type: 'object', required: ['credited'], properties: { credited: { type: 'boolean' }, pending: { type: 'boolean' }, stale: { type: 'boolean' }, settlement_id: uuid, account_id: uuid } } } } }, ...errors, '409': { description: 'Payment binding conflict' }, '502': { description: 'Invalid provider evidence' }, '503': { description: 'Trusted issuer/provider unavailable; live Stripe remains blocked' } },
} };
hostingAccountPaths['/api/v4/onboarding/bundles/{orderId}'] = { get: {
  tags: ['Billing'], summary: 'Issuer verification of frozen bundle order before checkout',
  description: 'Direct exact issuer signature only; other identities receive404. Returns owner_npub and the immutable prepared order/terms/checkout_metadata so a website can independently verify owner, enrollment, offer and gross price/currency before Stripe creation. Never trusts a browser-supplied account or allowance.',
  security: [{ nip98: [] }], parameters: [{ name: 'orderId', in: 'path', required: true, schema: uuid }],
  responses: { '200': { description: 'Issuer-scoped frozen order binding', content: { 'application/json': { schema: object({ order_id: uuid, account_id: uuid, owner_npub: { type: 'string' }, issuer_npub: { type: 'string' }, enrollment_ref: { type: 'string' }, offer_version: { type: 'string' }, terms: bundleTerms, checkout_metadata: object({ nstack_bundle_order_id: uuid, nstack_account_id: uuid, nstack_bundle_offer_version: { type: 'string' } }) }) } } }, ...errors, '503': { description: 'Trusted issuer/provider unavailable' } },
} };
