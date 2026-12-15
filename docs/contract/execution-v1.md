# Installation-bound execution for App Data

A publisher can restrict an approved edition to a rendering workstation.
An expense app can bind an approved export to a finance workstation. Both need
a revocable machine identity separate from the signed-in user, an approved
immutable input, and a single current producer for each subject.

App DB, org-data and napplet row writes do not check those three conditions.
App Data channel approvals already bind a digest to an immutable version
and a scoped reviewer grant. Edit sessions protect edits by a user. Storage
authorization and multipart object checks do not establish producer authority.
The additional primitive is an execution ledger under the App Data namespace
and authority locks. A row, ordinary batch, import, app-provided timestamp or
storage reference cannot advance it. Treat app job/run rows as projections.
The DB owner, server code and internal SQL function credentials remain trusted.
Never distribute those credentials to clients.

## Installation and trust

The explicit App Data installer adds execution.sql. Apply separately under
operator control. No app manifest version is reserved. Only enabled registered
apps in typed channel workspaces with App Data registration are supported.
Core workspace, encrypted workspace and client rollout require separate review.
Preserve the ledger on rollback and disable producers before downgrading.

Use POST /api/v5/workspaces/{workspaceId}/apps/{appNpub}/execution with JSON
`{intent,proof?}` and the normal NIP-98 signature over the exact URL, method and
body bytes. Authority follows the actual signer. All actions require current
membership and channel.read. Every intent includes action and channel_id.
IDs are canonical lowercase UUIDs, digests lowercase SHA-256 hex. No extra
intent fields. See ExecutionIntent and scripts/test-channel-approval.mjs.

1. Generate a separate secp256k1 key on the installation using device-only
   protected storage and a non-exporting signer. Never sync, reuse an actor key
   or trust advertised metadata. The custodian verifies the SHA-256 fingerprint
   of the raw 32-byte x-only public key through an independent channel. The
   signed enrollment attests that comparison. The service can verify the match
   and possession, but cannot attest hardware custody or human verification.
2. An independent channel.grants.manage custodian submits enroll with
   executor_id (a different workspace actor), public_key (hex) and
   verified_fingerprint. The installation signs for that custodian. The returned
   random id is the immutable binding revision. A key may enroll once in that
   workspace/app/channel. A channel reader can use binding with binding_id to
   inspect the current executor, key and fingerprint. Revoke with revoke and
   binding_id as custodian. Revocation is permanent and invalidates leases.
   Key loss requires fresh enrollment, edition, approval and assignment.
3. Put this binding ID in assigned_device_id and a stable subject UUID in a
   separate top-level field such as article_id in the closed IH payload.
   Review the exact snapshot, binding and executor. Follow
   [channel approval](channel-approval-v1.md) for the reviewer grant and
   decision. The reviewer must differ from the edition author. A single actor
   cannot enroll itself or approve its own edition. Workspace management or
   channel write alone cannot substitute for the required grants.
4. The custodian submits assign with the pins below. Assignment consumes the
   decision once. The first assignment fixes the subject field for that
   channel and decision family. Use distinct subject UUIDs across families
   in one channel. Reassignment requires a fresh approved edition naming
   the intended binding. It immediately fences the former producer.

## Protocol

Enroll, claim, renew and complete also require a fresh Nostr event signed by
the installation, kind 27236, empty tags, created_at within 60 seconds of
database time. Its content is the App Data canonical digest of this array

```json
["nstack.execution.v1","<tower_service_npub>","<workspace UUID>","<app npub>","<NIP-98 signer npub>",{"action":"...","channel_id":"..."}]
```

Replace the last object with the complete intent. Use recursive key sorting,
preserve array order and hash UTF-8 JavaScript JSON. Proof IDs are single-use.
The outer actor signature covers the proof as well.

- inspect takes subject_id. It returns head with id, intent, recorded_at and
  expires_at or null. A head is history and confers no authority. Inspect
  after uncertain delivery before deciding what happened.
- assign, claim, renew and complete include subject_id, subject_field,
  binding_id, family (decision table), decision_id, version_id (edition row),
  grant_id, payload_sha256 and previous_id. Use null only for the first
  assignment. All mutations return id, recorded_at and nullable expires_at.
  Each id replaces the prior fence. Never use a cached head as authorization.
- claim adds occurrence_id, a stable application-derived UUID unique per
  subject and trigger occurrence. A claim may follow assign or complete.
  Exactly one producer per subject can hold a lease. Renew and complete
  repeat occurrence_id and name the latest claim or renewal in previous_id.
  The enrolled actor must sign. Each transition checks the current assignment,
  installation, edition, digest, decision, reviewer membership, channel read
  and grant. A lease lasts 120 seconds from claim or renewal by server time.
- complete also includes result_sha256. The digest is the producer's commitment.
  This endpoint does not verify object bytes. A future multipart finalizer can
  pass the internal publication callback to execution with the signed completion.
  Bind the upload to the same scope, assignment, occurrence and producer fence,
  verify ownership, size and digest, then publish metadata using the supplied
  SQL transaction. Failure or expiry rolls back both writes. Keep external
  transfers outside the transaction. No multipart endpoint is wired here.
- cancel takes subject_id and previous_id and requires channel.grants.manage.
  Cancellation and expiry never transfer work. Reconcile external effects
  before explicit reassignment and a new occurrence. No automatic retry or
  reclamation. A fenced worker must stop local work.
- Expect 400 for malformed input, 401 for failed transport authentication,
  404 for unavailable authority, 409 for stale state or expiry and 422 for
  uniqueness violations. No background sync feed is implied.

Run `bun --no-env-file scripts/test-channel-approval.mjs` with PostgreSQL 16
tools on PATH. The fixture uses isolated loopback PostgreSQL, generated keys
and the in-process App Data router. It does not exercise a deployed server,
native key custody, real object storage or client scheduling.
