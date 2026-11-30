# Shared account credit and protected hosting v1

Additive source contract. NStack remains the shared USD account/ledger authority for
independent websites, native clients and agent runtimes. Applications own their
offers, bookings, user presentation and enrollment workflows. No second spendable
wallet, automatic workspace creation, ownership transfer, retroactive money grant
or currency conversion is introduced.

The new APIs are source implementations. Managed runtime rebuild/smoke and provider,
commercial and client acceptance remain separate gates. This work enables no live
funding, issuer, offer or hosted reserve policy.

## Accounts and financial reads

Existing `POST /api/v4/onboarding/account` opens or returns the directly signed-in
owner's zero-or-existing shared account. It never creates a workspace or grants
credit. Existing balances and promotional expiry are preserved. Existing website
users can open/link their own account, or the actual platform administrator can explicitly
initialize exact owner identities in bounded batches. There is no retrospective course grant.

All amounts use exact integer strings at 144,000,000,000 units per USD; decimal USD
fields are display projections. Course prices retain their own explicit currency.

| Route | Authority and result |
| --- | --- |
| `GET /api/v4/onboarding/account/summary` | Own identity only; `HostingFinancialSummary` |
| `GET /api/v4/onboarding/account/ledger?limit=&after=` | Own account only; `HostingFinancialLedger` |
| `GET /api/v4/admin/hosting-accounts` | Existing platform-administrator paginated list, unchanged |
| `GET /api/v4/admin/hosting-accounts/{accountId}` | Configured platform administrator; same financial summary |
| `GET /api/v4/admin/hosting-accounts/{accountId}/ledger` | Platform administrator; same history page |

Summary: `{version:1,account_id,owner_npub,currency:"USD",as_of,balance_units,
balance_usd,storage}`. `storage` is the existing authoritative storage summary,
including purchased/promo/spendable balances, reversal debt, protected storage,
agent-available credit, open agent holds, admission and coverage. Missing coverage
or measurement keeps admission closed. A lower-bound protection estimate must not
be presented as a complete reserve. An unavailable account/API is not a zero balance.

Summary reads use one REPEATABLE READ READ ONLY transaction. They do not expire
promotions, record lifecycle notices or mutate finances. All responses are private,
no-store. Membership, workspace administration and website login state do not
substitute for the actual payer/admin NIP-98 signature.

History returns `{version:1,account_id,currency:"USD",entries,next_cursor,has_more}`.
Each entry has `id,workspace_id,kind,amount_units,amount_usd,paid_after_units,
promo_after_units,reason,actor_npub,created_at`. Only shared-account ledger events
are included; workspace-wallet entries and raw provider metadata/replay keys are
excluded. `limit` is 1–100 (default 50). `after` is the previous page's last immutable
entry ID; descending `(created_at,id)` pagination resolves timestamp precision in
PostgreSQL. Foreign-account cursors are refused. New inserts do not shift later pages.
Dynamic hosting protection is a reservation projection, not a second charge; the
immutable opted-in policy and hourly billing evidence retain its basis.

## Existing-user zero-account initialization

`POST /api/v4/admin/hosting-accounts/ensure` accepts
`{"owner_npubs":["<exact owner npub>"],"idempotency_key":"unique-admin-action"}`.
Maximum50 identities per batch; valid npub checksums and human actor kinds are required.
Only the actual configured administrator's strict direct NIP-98 mutation signature is
accepted. Website/app or workspace membership authority cannot initialize other payers.

The transaction opens missing accounts with zero purchased/promotional credit and
preserves all existing paid/promo/debt balances. It creates no workspace, membership,
payment or spending permission. An immutable administrator receipt audits the exact
normalized owner set and result. Concurrent exact retries replay that receipt; a different
set under the same key conflicts. Returned balances are the action's recorded projection;
refresh account summaries after the action for current finances. Website user rosters
may offer an explicit authorized initialization action, never hidden writes on GET.
No live accounts are initialized by installing this source.

## Independent top-ups

Existing owner top-up APIs now require an opened account, without requiring an
activated workspace or successful provisioning. A top-up creates no workspace,
invitation, introduction or agent. The unchanged USD bounds, direct owner proof,
provider verification, return allowlist, rollout gates and settlement idempotency
continue to apply. The actual deployment's `/api/v4/onboarding/config` determines
availability. Disabled/unconfigured providers must stay unavailable in the UI.

## Opt-in current and next period protection

`POST /api/v4/hosting-billing/workspaces/{workspaceId}/reserve-policy`

```json
{"policy":"current_next_720h_v1","idempotency_key":"unique-policy-request"}
```

Strict direct owner signature must match both the shared account payer and current
workspace owner. A matching peak enrollment/account link is required. The immutable
policy is inserted under the same account lock used by admission, settlement and
refunds. An exact replay returns `replayed:true`; conflicting keys/bindings return
409. It changes no tariff, grant, ledger charge, workspace link or introduction.
There is no policy-removal API or implicit migration. Existing enrollments retain
`rolling_720h_v1` protection until explicitly opted in.

Periods use the existing 720-hour definition, starting at the first billable UTC
hour after activation. Protect unpaid current-period hours plus the following full
period, using the existing minimum/proportional hourly storage tariff and the free
base-only introduction. Already settled hours are excluded. Unsettled closed hours
in the current period stay protected at current measured size; this creates no debt
or retrospective bill. Protection is never less than existing rolling-720h protection.

At no more than 1GB, US$26 therefore protects US$5 during the introductory period,
leaving US$21 before any holds or spend. At the start of period 2, US$10 is protected
before hourly charges; current-period protection falls as those hours settle while
the following period stays protected. Storage above 1GB costs more under the
unchanged tariff. Accounts without activated hosting have no invented hosting reserve.

Per-workspace summaries add `reserve_policy` and `reserved_units`; the aggregate
`protected_storage_units` is used by both agent admission and support-refund checks.
Required coverage gaps still fail closed. Existing admitted agent holds retain their
settlement obligations; opting in is not permission to revoke work already dispatched.

## Paid-product allowances (inactive source integration)

`hosting-bundled-funding` is a generic financial binding, usable for training or
other paid-product allowances. App-specific course catalogues and bookings remain
in the app. Registration is a trusted startup-only module operation, never an API:

- Exact issuer signer and provider account, plus immutable offer versions.
- Separate gross product price/currency and `allowance_usd_cents`.
- Explicit source terms: purchased credit, no expiry, credit at paid settlement,
  hosting introduction at workspace activation, proportional gross reversal policy.
- `HOSTING_BUNDLE_FUNDING_ENABLED=true` required for new preparations. Default off;
  the server startup registers only explicit reviewed operator configuration (empty by default). These terms remain proposed
  until commercially accepted; configuration alone is not that acceptance.

`POST /api/v4/onboarding/account/bundles`, strict direct owner signature:

```json
{"issuer_npub":"npub1...","offer_version":"approved-offer-v1","enrollment_ref":"booking-42","idempotency_key":"booking-42-funding"}
```

Returns `{order_id,account_id,issuer_npub,enrollment_ref,offer_version,terms,replayed,
checkout_metadata:{nstack_bundle_order_id,nstack_account_id,nstack_bundle_offer_version}}`.
Preparation freezes the financial binding before checkout and opens only a zero-or-existing
account. The website adds the returned metadata to Checkout and uses the exact
enrollment reference as `client_reference_id`. It may not supply amounts or paid flags.

`GET /api/v4/onboarding/bundles/{orderId}` is a direct issuer-only pre-checkout read.
It returns the prepared DTO plus `owner_npub`; the website verifies that owner, enrollment,
frozen gross price/currency and offer against its session/booking before creating Checkout.
Other identities receive 404; browser-supplied financial binding is never trusted.

`POST /api/v4/onboarding/bundles/{orderId}/refresh`, strict direct issuer signature:

```json
{"session_id":"cs_test_example"}
```

Both browser return and webhook processing invoke this same issuer-side operation.
NStack retrieves the session and complete refund/dispute state from the exact trusted
provider account. Exact session/order/account/offer/enrollment/gross amount/currency
binding, `mode=payment`, test mode and `payment_status=paid` are mandatory. Free and
unpaid sessions grant nothing. The adapter verifies the actual Stripe account ID;
it reuses the existing configured test-only Stripe client without exporting keys.
Provider calls happen outside DB locks. Bounded monotonic reconciliation generations
prevent older slow snapshots undoing a newer provider observation.

One immutable `(issuer,enrollment)` order, `(provider account,payment)` binding and
existing shared settlement/ledger credit are committed atomically. Allowance USD
is credited, never gross course-price cents. Canonical Stripe PaymentIntent references share the existing settlement unique key
with topups and workspace checkout; identical references across provider accounts are conservatively refused. Bundles are excluded from the independent
top-up list. Another order cannot reuse the payment. No external actor receives
general grant authority.

Provider refunds/disputes withhold
`ceil(USD allowance cents × total gross reversed cents / gross product cents)` per kind,
allocated deterministically across events. Cumulative rounding prevents many tiny refunds
from withholding more than the allowance. Refund and dispute effects remain separately
conservative as in the existing funding contract. This is allocation reversal, not FX. Replays converge under the account
lock, failed/won reversals release by explicit ledger events, and spent-credit
shortfalls become existing reversal debt. A reversal already present at first receipt
is applied in the same transaction as credit, so reversed money is never transiently
spendable. Incomplete/malformed provider history fails closed without a grant.

The existing USD-credit support-refund endpoint refuses a bundle settlement with
`503 bundle_refund_requires_product_policy`, before any hold/provider payout. A
separate reviewed product/gross-currency refund adapter is required; USD allowance
cents must never be sent as AUD course-refund cents. Real test/provider acceptance,
gross refund rules, receipt/tax review, issuer activation and agreed commercial terms
remain release gates. Historical purchases are never backfilled by these APIs.

## Validation and consumers

Source suites use dedicated throwaway PostgreSQL via `ACCOUNT_FINANCIALS_TEST_PORT`,
`BUNDLE_TEST_PORT`, `TOPUP_TEST_PORT`, `HOLDS_TEST_PORT`, `STORAGE_TEST_PORT`,
`FUNDING_TEST_PORT` and `ONBOARDING_TEST_PORT`. They exercise actual server routes,
SQL locks and immutable evidence with synthetic signers/providers. Do not substitute
fixture providers for real payment acceptance or missing production Git coverage.

The website consumes these account APIs. Cloud runtime admission already consumes
the shared NStack hold/protection seam, so no separate Cloud wallet is added.
Android, then Mac, then web/iPhone UI parity and actual device/provider acceptance
remain separately tracked; additive APIs do not establish all-platform delivery.

## Operator startup configuration

The normal service entrypoint invokes `configureBundleFundingFromEnvironment` after
schema installation. `HOSTING_BUNDLE_FUNDING_CONFIG` is bounded public policy JSON:
`{"version":1,"issuers":[{"npub":"<website issuer npub>","expected_stripe_account":"acct_example","offers":[<BundleOffer>]}]}`.
Use the exact `BundleOffer` fields documented above. Maximum 64 KiB, 16 issuers and
100 total offers. Unknown fields, duplicate issuers/versions or invalid terms fail
startup; partial registrations are rolled back. Empty/unset configuration registers
nothing. It accepts no credentials, module paths, URLs or caller-defined provider.

The Stripe adapter reuses existing protected Stripe configuration and verifies its
actual account ID before retrieving financial evidence. Different expected accounts
cannot silently share credentials. Registering new approved offers requires operator
configuration, not NStack source edits. Existing orders keep their frozen terms.
Admission disabled with configuration retained still permits previously prepared
orders to settle/reconcile, avoiding trapped payments. No live configuration is
installed by this source change.
