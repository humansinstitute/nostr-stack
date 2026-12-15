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

1. Generate a separate P-256 or legacy secp256k1 key on the installation using device-only
   protected storage and a non-exporting signer. Never sync, reuse an actor key
   or trust advertised metadata. The custodian verifies the SHA-256 fingerprint
   of the raw public key, suite, executor and scope independently. The
   signed enrollment attests that comparison. The service can verify the match
   and possession, but cannot attest hardware custody or human verification.
2. An independent channel.grants.manage custodian submits enroll with
   executor_id (a different workspace actor), public_key (hex) and
   verified_fingerprint. The installation signs for that custodian. The returned
   random id is the immutable binding revision. A key may enroll once in that
   workspace/app/channel. A channel reader can use binding with binding_id to
   inspect the current executor, suite (absent for legacy), key and fingerprint. Revoke with revoke and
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

## Installation proofs

Enroll, claim, renew and complete require the installation signature in addition
to NIP-98. For new writes the database checks created_at against its clock
with a maximum absolute difference of 60 seconds. Device possession grants
no actor permissions. Only enroll selects a suite. Later operations use the
immutable enrollment identified by binding_id in the workspace, app and
channel. Never add suite overrides to subsequent intents.

### P-256 v2

Add `device_suite: "p256-sha256-v2"` to the enrollment intent. Encode public_key
as lowercase hex of the uncompressed SEC1 point (04 followed by two 32-byte
big-endian coordinates). verified_fingerprint is lowercase hex SHA-256 of those
65 bytes. Proof contains exactly device_suite (same value), created_at (integer
Unix seconds), nonce (32 fresh random bytes as lowercase hex) and sig (64 bytes
as lowercase hex). Construct M as UTF-8 of this compact JSON array, substituting
the actual values, numeric timestamp and full intent object.

```json
["nstack.execution.v2","p256-sha256-v2","<tower_service_npub>","<workspace UUID>","<app npub>","<actual NIP-98 signer npub>","<verified_fingerprint>",1780000000,"<nonce>",{"action":"..."}]
```

Use nativeDigest serialization before hashing. Sort object keys recursively
by JS UTF-16 code units, preserve array order, use JSON.stringify escaping
and safe integers. Include every pin and any object_id, size_bytes and
result_sha256. Sign M once with ECDSA SHA-256. For SecKey use
`ecdsaSignatureMessageX962SHA256` on M. Strictly decode X9.62 DER locally,
reject noncanonical or trailing bytes and out-of-range scalars, and replace
s with min(s, n-s) for P-256 order n. Send fixed-width big-endian r || s
(P1363, 32 bytes each including leading zeros). The server requires
1 ≤ r < n and 1 ≤ s ≤ floor(n/2). DER and prehashed message inputs fail.

The proof ID is `p256-v2.` followed by lowercase hex SHA-256(M). A second
signature over M spends the same ID. A client nonce gives no server-issued
liveness guarantee. See [public vector](../../tests/fixtures/execution-p256-v2.json)
and run `swift scripts/check-execution-vector.swift` for a short DER r and
high s converted to the wire form. The timestamp is fixed for offline tests.

Roll out the server first. Refuse missing or mismatched v2 support, including
an old server. Never retry with v1. Stop the producer, reconcile effects,
permanently revoke the old binding, enroll a fresh key independently and
approve a new immutable edition before assigning with the current fence.
Disable v2 producers before rollback. Keep history and never restore a lease.
Hardware-required deployments must restrict assignments through trusted
policy and independent key-bound attestation. Suite choice alone cannot
establish hardware provenance.

### Legacy v1

Omit device_suite entirely and use a 32-byte x-only secp256k1 public key.
Explicit null and unknown suites fail. Legacy operations require a Nostr event signed by
the installation, kind 27236, empty tags, created_at within 60 seconds of
database time. Its content is the App Data canonical digest of this array

```json
["nstack.execution.v1","<tower_service_npub>","<workspace UUID>","<app npub>","<NIP-98 signer npub>",{"action":"...","channel_id":"..."}]
```

Replace the last object with the complete intent. Use recursive key sorting,
preserve array order and hash UTF-8 JavaScript JSON. Proof IDs are single-use.
The outer actor signature covers the proof as well.

## Execution actions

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
  Ordinary completion does not verify object bytes. Only the storage endpoint
  below accepts a completion containing object_id and size_bytes.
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

## Private multipart publication

A publisher can deliver a rendered edition and a finance app can deliver an
approved export. App DB, org-data and napplet writes cannot atomically spend a
producer lease with verified object metadata. Ordinary channel transfers and
resource attachments have different ACLs and no execution fence. This adapter
reuses the resource multipart sessions, quota, part signing, provider checks,
sweeper and private streaming. The completion intent is the durable link.
Domain records, schedules and client recovery remain application responsibilities.

POST to the execution URL with `/storage` appended, using fresh NIP-98 transport
authentication on every request. Require enabled app, current workspace
membership and channel.read. Upload operations additionally require channel.write
and the bound executor. Use a private bucket with no public or client key access.
Only signed part PUTs leave the service. Encrypted workspaces are unsupported.

1. Construct the normal complete intent with all pins, occurrence and latest
   claim or renewal in previous_id. Use the SHA-256 of the entire file as
   result_sha256. Add size_bytes strictly above 8388608 and within the configured
   multipart maximum. Send `{action:"create",intent,input}` with client_mutation_id
   (fresh UUID), file_name and content_type in input. Replay the same mutation
   and input to recover object_id while the fence remains current.
2. Add that object_id to the intent for every subsequent upload operation.
   Send `{action:"sign",intent,input}` with part_number starting at 1, size_bytes
   and sha256_hex for that part. PUT exactly those bytes with returned headers
   to the returned URL. Use 8388608 bytes except for the last part. Treat URLs
   as secrets. Use `{action:"status",intent}` for receipts or
   `{action:"abort",intent}` for abandonment before completion.
3. Sign the full intent including object_id and size_bytes with the installation
   as described above. Send `{action:"complete",intent,proof}`. Only state
   completed means success. Retry verifying with the same body. Reconcile
   uncertain delivery with inspect and the exact signed request. An identical
   committed proof returns its existing receipt under current channel access,
   even after head movement, expiry or revocation. Recovery verifies the original
   enrollment and proof again and confers no new publication authority. A fresh proof is required if the original expires
   before commit. Never infer success from an S3 operation.
4. Send `{action:"read",channel_id,object_id}` as a current channel reader in the
   same workspace and app. The response is a no-store binary attachment with
   optional single Range support. Preserve object_id in the application's
   result. Producer revocation blocks new work. Published history follows the
   current channel ACL.

Provider assembly and conditional full-stream length and digest checks happen
outside SQL locks. Final authorization repeats the binding, decision, live grant,
reviewer access, immutable edition, occurrence and head checks. One transaction
writes the completion, private resource-bound V4 metadata and upload receipt,
then checks the lease again. Each renewal fences earlier uploads. Budget upload
and verification inside the 120-second lease or restart under a fresh fence.
There is one object per completion. Concurrent retries can return verifying.
Corruption queues deletion. Transient failures retain private staging for retry
until the producer deadline. The multipart sweeper aborts expired sessions and
removes unpublished bytes after provider leases clear. Keep it running.

### Activation and rollback

No additional schema migration or manifest version is required over the
execution and resource-uploads SQL installed by scripts/app-data-install.ts.
Check that the platform storage connection targets the same database and can
SET LOCAL ROLE nstack_app_runtime and reset to its storage role. Review privileges
before enabling this path. Do not give the app runtime platform write privileges.
Configure a supported checksum-capable multipart provider, private bucket,
HTTPS signing endpoint, quota and sweeper. Missing prerequisites fail closed.
Disable new producers and drain or expire outstanding uploads with the sweeper
before rolling back the server. Preserve the ledger, receipts, metadata and
objects. Earlier servers lack the private execution read operation.

Run `./scripts/test-execution-storage.sh` with PostgreSQL 16 tools, Bun and the
local nstack-seaweedfs:4.55-nstack.1 Docker image. It creates a disposable
loopback S3 service and runs the approval fixture against disposable PostgreSQL.
Only the fixture rewrites signed HTTPS PUTs to loopback HTTP.
