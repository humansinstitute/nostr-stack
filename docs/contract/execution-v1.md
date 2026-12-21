# Installation-bound execution for App Data

## Bound execution for Ambulando v6

This section supersedes the lease rules below for the pinned Ambulando v6
`routine_decisions` profile. Other profiles retain their existing contracts.
Install the updated App Data execution SQL before activating the server change.
No existing events or admissions need rewriting.

- The enrolled executor signs one `claim` per occurrence. This immutable start
  has no expiry. Its signed intent names the observed predecessor. It consumes
  the admission, leaving the assignment available for edits and later runs.
  Renewal is rejected. An interrupted run stays in history and cannot restart.
- Completion names its own start, including the last legacy renewal where
  present. History returns this as `start_id`. Current decision, binding,
  membership, grant, admission and proof checks still apply. A stale assignment
  cannot publish. Proof freshness and private upload deadlines still apply.
- In addition to local launches, a human with channel read and grants management
  may submit a manual admission for a workspace device. Posting also requires
  channel write and a saved opt-in. Repeat the same source ID and unchanged inputs for retry.
  The executor checks the original request through pending and signs the start.
  Scheduled admissions still require the executor.
- A signed admission request with action `pending` and the enrolled device
  `fingerprint` lists up to 20 readable, outstanding manual requests for that
  workspace and app. Pass the opaque `next_cursor` as `cursor` to continue,
  even on an empty page. Knowledge of a fingerprint grants no execution authority.
  The device must remain enrolled and the decision must still match.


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

## Ambulando v6 Routine assignments

The pinned Ambulando v6 release supports direct assignment for
`family=routine_decisions` and `subject_field=routine_id`. The review rules
below still apply to other families and to pins backed by a stored decision.

1. Save the immutable edition under normal channel write permissions. Human
   and agent authors use the same path. Saving or editing never assigns,
   activates or migrates a schedule.
2. For explicit assignment use the existing management permission, enrolled
   binding, subject, matching edition row and payload version UUID, digest and head
   fence. Set `grant_id=version_id` and generate a fresh UUID for `decision_id`
   on every assignment. This UUID identifies the assignment and isolates its
   pending admissions. Do not create grant or decision rows. Keep all pins
   unchanged for claim, renewal and completion.
3. Only an active Routine can admit, claim or renew work. A paused Routine may
   retain its assignment. Resume only on explicit request. Set state
   explicitly to paused when creating a dormant schedule because v6 defaults
   to active. A replacement requires a new assignment ID
   and the current predecessor. Existing pending editions can be explicitly
   assigned without rewriting them.

**Delete Routine** uses one App Data batch update in storage 6 and 7.
The confirmed parent supplies the key and decimal row version. The caller
needs `ambulando.routine_write` in its channel. Neither manifest grants
physical row deletion.

```json
{
  "client_mutation_id": "<fresh UUID>",
  "ops": [{
    "table": "routines",
    "key": "<routine UUID>",
    "kind": "update",
    "expected_row_version": "8",
    "data": { "state": "archived" }
  }]
}
```

Refresh and confirm again on conflict. Treat archived parents as deleted
in lists, editors, schedules and launch selectors. Keep immutable editions,
run history and chat. A pending admission may still be visible, but the
server denies new admissions and claims, including previously queued work.
A bound run that already claimed may still complete. Do not automatically
cancel the assignment on deletion. Cancellation invalidates completion,
and the latest head alone cannot prove that all concurrent starts finished.
Explicit assignment retirement remains a separate management operation.
The manifest allows an authorized transition from archived to paused with
the current version. Never automatically restore an archived row when
rebasing a draft. Discard unpublished local drafts locally.

Ambulando storage 7 (`2ab2003e…a163f9`, Agents remote configuration) is
additive over exactly storage 6 and keeps these Routine tables unchanged. Both
release pins are accepted for device profiles and direct assignment; hosts that
pin only storage 6 must be updated before a workspace installs storage 7.

The ledger retains earlier assignments and results. Old reviewed pins continue
to honor decision and grant revocation. No installation migration or preference
is needed. Deploy server support before using direct pins on clients.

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

1. Generate a separate P-256 or secp256k1 key on the installation using device-only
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

### Nostr v1 and legacy bindings

For trigger execution, include `device_suite: "nostr-v1"` in the enrollment
intent. Encode the x-only secp256k1 public key as 64 lowercase hex characters.
Hash the raw 32 bytes for verified_fingerprint. The custodian signs the outer
enrollment request. For unattended execution a scoped executor signs NIP-98
and the installation key signs the proof. Keep owner credentials off the runner.

Omitting device_suite retains legacy behavior without trigger eligibility.
Explicit null and unknown suites fail. The signed enrollment covers the suite.
Never retry without it. Deploy server support first and verify the returned
binding before assignment. To migrate, stop the producer, reconcile effects,
revoke its binding and enroll a fresh installation key. Approve a new edition
with the new binding and reassign using the current head. Keep previous
editions and run history. Stop new producers before rolling back the server.

Both Nostr variants require a Nostr event signed by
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
  Assign returns 409 while that lease is live, even with the current previous_id.
  Cancellation or binding revocation ends the lease immediately.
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
then checks the lease again. For create, each renewal fences earlier uploads. Budget upload
and verification inside the 120-second lease or restart under a fresh fence.
There is one object per completion. Concurrent retries can return verifying.
Corruption queues deletion. Transient failures retain private staging for retry
until the producer deadline. The multipart sweeper aborts expired sessions and
removes unpublished bytes after provider leases clear. Keep it running.

### Optional staging across renewals

Use this for a large render or export that might outlast a single lease. Keep
renewing independently throughout transfer and verification. The existing
create flow, its request hashes and its original expiry remain unchanged.

1. Send stage in place of create with the same inputs. Preserve the returned
   object_id and fixed expires_at. The one-hour staging limit never extends.
   A retry with the same mutation and input under a timely renewal recovers
   the same reservation. Never change the result digest, size or other pins.
2. Use sign, status and abort with top-level `staged:true`. Always supply the
   latest previous_id. Part URLs expire by the signing fence or staging limit.
   They authorize a specific checksum, length, part and provider upload only.
   A previously issued URL may still deliver those private bytes until expiry.
   It cannot write the assembled object or authorize publication.
3. Send `{action:"prepare",intent}` with object_id, size and all pins. No
   installation proof is consumed here. The server assembles and streams a
   specific immutable provider version for SHA-256 verification outside DB
   locks. Only a current provider lease can record a private preparation.
   Status or repeated prepare can recover prepared_id. While verifying without
   prepared_id, back off and retry prepare using the current fence. A crash
   may require waiting for the five-minute provider lease to lapse.
4. Add prepared_id to the complete intent and refresh previous_id. Sign that
   exact intent with the installation and send complete as above. A renewal
   during publication requires a new proof for the new head. Retry uncertain
   delivery with the exact original proof first. The completion event,
   metadata and receipt commit together. Recovery cannot create a new event.
   A different or missing provider version fails closed at publication and read.

The unique execution_occurrence index admits one claim per workspace, app,
channel, subject and occurrence, including after expiry. Renew requires a
live predecessor and unchanged pins. Staging binds the original claim UUID,
actor, scope, installation revision, decision, approved input, occurrence,
output digest and size. Only private verification already admitted under a
provider lease may finish against a newer live renewal of that same claim.
Expiry, reassignment, cancellation and revocation grant no recovery authority
for unpublished bytes. The sweeper retires up to 20 expired reservations and
takes up to 20 cleanup jobs per pass. Each staged cleanup handles up to ten
versions or markers per attempt and retries incomplete deletion.

### Activation and rollback

Apply the updated src/schema/resource-uploads.sql before the new server,
including for readers. The installer adds nullable prepared_id, prepared_version
and prepared_etag columns without rewriting old receipts. Keep execution.sql
and its unique indexes. No app manifest or signing suite change is required.

Staging defaults off. Only set NSTACK_EXECUTION_STAGING=versioned-v1 after
qualifying a private versioned bucket with stable non-null VersionId on
multipart completion, HEAD and GET, version-specific GET, list versions and
delete version. Reserve execution-stage/ for this service. Deny other writers
and version deletion outside cleanup. Do not expire published versions via
lifecycle rules. Review the effect of bucket versioning on retention of legacy
deletes. Configure orphan multipart expiry and monitor deferred cleanup.
No version identity means no preparation. Do not migrate staged objects or
change bucket identity while uploads or published version references depend
on it. An ETag by itself cannot establish version identity.

Stop staged producers and resolve uncertain completions before disabling
staging. Drain private reservations and cleanup with the new server. Retain
the additive columns, event history and versions. Older readers cannot enforce
the version pin or recover prepared proofs. After staged publication retain a
version-aware read and recovery path through any rollback.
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

Use `EXECUTION_SLOW_TEST=1 bash scripts/test-execution-storage.sh` to delay
two part transfers by 62 seconds each and assert the original fence expired.
The fixture also renews during verification and the final provider check,
interrupts preparation and exercises replacement, abort and recovery.

## Approved occurrence admission and history

A publisher can enqueue a reviewed export from an authenticated request. A
finance workstation can start a pinned follow-up while its parent waits.
Ordinary editable rows cannot prove either source or prevent a second claim.
The App Data installer adds immutable admissions and inline results in
execution.sql. No new manifest version or proof suite is required.

Use NIP-98 POST on the same app URL with suffix `/execution/admission`.
The existing namespace, channel and actor checks apply. The approved edition
must contain a top-level `triggers` array for admission. Presence of that
field also requires an admitted occurrence and an explicit `p256-sha256-v2`
or `nostr-v1` binding for every claim,
renewal and completion. Editions without that field retain the original
ledger contract. Stop producers before downgrading to a server without these
checks. Never run mixed writers.

Send `{action:"admit",channel_id,subject_id,version_id,trigger_key,source_id,inputs}`.
Version is the immutable edition row UUID. Source is a UUID and inputs is
a JSON object. The response contains `occurrence_id`. Reuse it for one
claim per run and all its renewals and completion. The server serializes
admission with execution and authority changes. An identical authorized
retry returns the same ID. Reusing the scoped subject, trigger key and
source with changed actor, decision or inputs conflicts. Keep a stable
source across restart. At most 500 unclaimed requests per subject and
decision may be queued. The helper applies local scheduling and capacity
limits, validates mapped inputs, releases compute while waiting and keeps
the parent lease renewed.

The server matches exactly one approved trigger key. Its kind determines
which authenticated source can enqueue.

- `manual` and `schedule` require the assigned executor and a stable request
  or schedule occurrence UUID. The helper owns schedule calculation.
- `api` requires the exact actor UUID in the approved `config_json` string
  encoding `{actor_id}`. Source is the caller's stable request UUID.
- `nstack_event` requires the assigned executor, empty inputs and a recorded
  completion event UUID from this channel and app matching the approved
  `{subject_id,version_id}`. Arbitrary webhooks and other event families
  are unsupported.
- `routine` requires the original parent claim UUID and its executor. The
  child trigger config pins the parent `{subject_id}`. The parent's
  `trigger_routine` step config pins `{child_subject_id,child_version_id}`.
  Other config keys remain part of the reviewed digest. A renewal does
  not change the source ID. Repeated subjects and more than eight edges
  are denied across child and completion-event ancestry. Cancellation,
  replacement, expiry or revocation of a live ancestor blocks downstream
  execution. The helper reconciles outcomes and stops local work.

Send `{action:"pending",channel_id,subject_id}` as the current executor to
receive `{pending:[admission]}` in queue order. A pending row is historical
input, never authority. Recheck at claim. Send
`{action:"read",channel_id,subject_id,occurrence_id}` as a current channel
reader for `{admission,claim_id,parent_occurrence_id,completion,intent,result}`.
The last five fields are nullable. Completion is an event UUID and intent
is its signed completion intent. Admission includes the original request
fields except action, plus workspace_id, app_npub, decision_id, actor_id,
occurrence_id, kind and recorded_at. For channel history use
`{action:"history",channel_id,limit?,cursor?}`. The default page size is
10 and the maximum is 20. Read `{items:[...],next_cursor}` newest admissions
first. Pass the returned UUID until null. Refresh incomplete entries by ID.

On ordinary `/execution` completion, optionally include a top-level
`result` object alongside intent and proof. Its canonical SHA-256 must
match the signed result_sha256. Publication commits with completion.
Inputs and results allow at most 65536 canonical UTF-8 bytes and 32 levels
of nesting. Use safe integers and finite numbers. Channel readers can see
these objects. Keep secrets out. File references confer no access.
Multipart completion remains a separate alternative and records its
object and digest in the completion intent.

Run `bash scripts/test-execution-storage.sh` to exercise signed requests,
concurrent replay, scoped history, direct claim denial, cancellation,
cycles and private storage against disposable services.

## Workspace installation principals

The two POSTs below are relative to `/api/v5/workspaces/{workspaceId}/apps/{appNpub}`.
They extend the execution ledger for unattended installations such as report
generators and invoice processors. App Data, org data, napplet and storage
records alone cannot authenticate an installation or fence its lease.
The app retains its own payloads, schedules, local consent and agent policy.
These operations require a standard Flight Deck workspace, an enabled app,
an approved App Data manifest and the updated `scripts/app-data-install.ts`
installation. Run that installer with the reviewed target's installation
role before activating the API. Retain the existing runtime and provisioner
roles. No channel binding, device record or extra platform actor is required.
Device access fails closed when E1 status cannot be determined.

### Human management

POST `execution/devices` with NIP-98 including the payload hash. Send
`{"intent":{"action":"list"}}` as a human workspace member. All other actions
require a human with `workspace.manage`. Use a unique NIP-98 event per change.

* `challenge` returns `{nonce}`, 32 random bytes in lowercase hex. It expires
  in 120 seconds and is bound to this manager, workspace and app.
* `enroll` takes exactly `action,name,nonce,device_suite,public_key,verified_fingerprint`
  in the intent, plus a sibling `proof`. Name is trimmed, 1–80 UTF-16 units,
  with no control or format characters. Use `nostr-v1`, a 32-byte x-only
  lowercase hex key and SHA-256 of the raw key bytes in lowercase hex.
  Confirm the fingerprint locally. The device signs the existing kind 27236
  execution digest with the human signer npub in the actor position.
  The challenge is consumed once. An active installation returns its existing
  binding. A key belonging to a platform actor cannot enrol or execute.
* `add_group` and `remove_group` take `binding_id,group_id`. Select actual
  groups in this workspace. The membership is specific to this app.
* `revoke` takes `binding_id`. It permanently disables that ID, including
  outstanding leases, without deleting history or affecting other workspaces.
  A fresh human authorisation and proof may explicitly enrol the same key
  again with a new ID, no groups and no assignments. Rotate a compromised
  key before authorising its replacement.

Except for challenge the response is `{devices:[...]}`. Each entry has
`binding_id,executor_id,name,public_key,verified_fingerprint,device_suite,signer_npub,group_ids,revoked,model_ids,models_reported_at`.
Both IDs are the same UUID. Members can select named devices and verify keys.
Only managers see direct group IDs. Revoked entries have empty group lists.
`model_ids` is the installation's latest signed report (see `models` below) and
`models_reported_at` its server time; both are null until the first report and for
revoked entries. Visibility follows the list itself and widens nothing.
The device directory is separate from platform actor memberships, member
counts, access review and SSE. Refresh it after changes. Deleted groups
confer no authority. Other clients need explicit directory support.

### Signed device requests

POST `execution/device` with JSON `{intent,proof}`. The proof authenticates
this body without a NIP-98 header. Use the exact intent fields
`binding_id,manifest_sha256,nonce,path,body`. The nonce is a fresh 32-byte
random lowercase hex value per attempt. The proof is a kind 27236 event
with empty tags, device pubkey, Unix seconds within 60 seconds and content
equal to the lowercase SHA-256 of canonical UTF-8 JSON for

```json
["nstack.device.v1", "tower_npub", "workspace_uuid", "app_npub", "device_npub", {"binding_id":"...","manifest_sha256":"...","nonce":"...","path":"discover","body":{}}]
```

Use the existing execution canonicalisation and lowercase UUIDs. The checksum
must match the latest verified, approved manifest and any app release pins in
`src/apps/execution-profiles.ts`. The server selects this profile. A retry
needs a new envelope even when the inner operation is idempotent.

| Path | Body and result |
| --- | --- |
| `discover` | Empty object returns `{channel_ids:[...]}` for readable live channels. |
| `models` | `{model_ids:[...]}`: 0–256 unique opaque identifiers matching `^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$` that this installation can use now with its own configured credentials and installed runners. The app defines their form (Ambulando qualifies each by harness). Returns `{binding_id,model_ids,models_reported_at}`. The list replaces the previous report; an empty list means none. Reporting the same list again appends nothing and returns the existing `models_reported_at` (when the current list was first reported). Invalid lists return 422 `invalid_model_ids`. Never add endpoints, prices, versions, credentials or other metadata. Stored as an append-only `models` entry in the device change log (`manager_id` null, `request_id` the proof event id). Requires no channel grant. |
| `tables/{table}/query`, `sync` | Existing App Data POST bodies and results, container policies only. Reset local snapshots when access changes. |
| `tables/{table}/rows/{uuid}` | Empty object returns the existing row response. |
| `doc`, `file` | `{channel_id,id,revision}` with current decimal row version as a string. Requires the corresponding doc.read or file.read grant. Returns `{doc,body}` or `{file,object}` with object_id, content_type, size_bytes, sha256_hex, encoding base64 and base64_data. Maximum 32 KiB. |
| `execution` | Existing binding, inspect, claim, renew and complete requests. Claim, renew and complete still require their own signed execution proof with device npub in the actor position. |
| `execution/admission`, `execution/storage` | Existing admission and multipart bodies and results. The device must match the assigned executor to admit or poll. |

Every channel operation requires current `channel.read` through direct
or nested groups. Admission and lease/publication writes also require
`channel.write`. Discovery grants no durable authority. Device principals
cannot administer, grant, approve, assign, edit tables or inherit actor
delegations. Human assignment uses the existing `assign` intent with the
workspace binding ID and the same reviewed edition digest. Existing
separation of reviewer, author and grantor remains. Execution is fenced by
the same admission, occurrence, predecessor, proof and expiry rules.
Recheck agent identity and output limits locally before invoking an agent
with its own credentials. The server does not run the agent or Fx.

A denied device request returns neutral 404. Invalid fields can return 400,
stale ledger operations 409, and reused management events 422. Read back
uncertain outcomes before retrying. Existing channel bindings, proofs and
history stay independent. For explicit migration, stop the old producer,
settle in-flight effects, revoke the old binding and approve a new edition.

### Routine context and chat delivery (Ambulando release 6)

The manual trigger config_json may pin scope_id, channel_id, post_to_chat
(the schedule default, true when omitted) and output_step_id (terminal step
key, required for multiple leaves when posting). The original executor is
still required. Manual admit accepts a boolean post_to_chat, default false.
Schedule admission must match the edition setting. Reuse source_id for
reconciliation. Changing the posting choice on replay conflicts. Read returns
admission.scope_id, admission.post_to_chat, claimed_at and completed_at.
Pre-upgrade admissions remain silent. Step inputs, outputs, timestamps and
errors travel in the signed inline result, limited to 65536 canonical bytes.

After confirming completion the executor retries execution/admission with
`{action:"deliver",channel_id,subject_id,occurrence_id}` through its usual
authenticated transport. Persist that locator until message_id returns.
Do not retry execution. Delivery requires the current assignment, binding,
read/write rights, matching scope and a signed result containing post_to_chat
true, scope_id, output_step_id and delivery {scope_id,body}. For succeeded
runs body must match the trimmed steps[output_step_id].result. Empty text
becomes “Routine completed without text output.” Over 8000 UTF-8 bytes,
take the longest scalar prefix fitting with “… (See Run for the full result.)”.
Failed runs allow only “Routine failed. Open See Run for details.”

The platform signs a root message as the tower service. First delivery
may create a service actor. A conflicting human or agent identity fails closed.
Delivery never creates workspace membership, group membership or grants.
Ordinary messages retain both membership foreign keys through the generated
member_workspace_id. A service message instead requires matching creator,
updater and routine_author_id plus a platform receipt for this message and
actor, enforced at commit. Existing receipts cannot confer authorship.
One flightdeck_pg.message.created outbox event commits in the same transaction.
Its platform-set routine_postback flag suppresses agent addressing even in DMs.
The signed tags and metadata.routine_run identify workspace_id,
scope_id, channel_id, routine_id, version_id and run_id (occurrence_id).
No structured mentions or instruction dispatch. A private receipt commits
with the message and survives deletion. Links confer no read access.

The delivery transaction creates a normal channel thread. Its source_message_id
points to the signed root and the root's thread_id points back. Both creation
events include the thread ID. Automated activity leaves human read positions
alone. The executor member owns thread bookkeeping. For a workspace device
the requesting member, or the current assigner for a device-originated run,
must still have channel read and write permission. The audit records the
executor separately. Retrying delivery returns the same message_id and does
not repair or republish older posts.

For an authorized legacy repair, use a dedicated, attributable database login
with the platform database configuration. Run
`bun scripts/repair-routine-thread.ts WORKSPACE CHANNEL OCCURRENCE MESSAGE BYTE_COUNT`
with exact IDs from the verified receipt and the original UTF-8 byte count.
The default checks eligibility without writing. Only after reviewing a
`ready: true` response, repeat with `--apply`. The transaction repeats the
checks, locks the receipt and original message, and links a successful
version-one post in place. It preserves the service author, signature and
run metadata. It emits thread creation and message update events. The audit
records PostgreSQL session_user. A retry returns the existing thread ID.
Stop on any mismatch, including stale authority or conflicting links.

To move a parent, explicitly cancel the existing assignment first. Confirm
this separately because the destination write can fail. Update routines
with the same key, expected_row_version, target container_id, name and
paused state. Supply description to carry it over. The update may share a
batch with new editions. Old and new channels require read and edit/create
respectively. Sync resets and the parent device clears. Historical editions
and runs stay in the original channel. Assign a new edition before activation.
Legacy foreign key constraints can prevent moves of linked records.

Before enabling clients, apply the matching App Data installer, including
schema.sql, edit-sessions.sql and execution.sql, under maintenance authority.
The platform connection must support SET LOCAL ROLE nstack_app_runtime
and RESET ROLE on the same database and own the delivery receipt table.
An image restart alone does not install these changes. Stop writers and
verify a restorable backup first. Rehearse on a private clone and budget
exclusive lock time, table rewrite space and WAL for the generated column
on flightdeck_pg_messages. Check both ordinary membership constraints,
routine_delivery_author_fk and the receipt owner after installation.
Confirm nstack_app_runtime cannot read or write execution_deliveries and
compare service membership and grants with the preflight snapshot. Investigate
unexpected historical service access separately. Installation never removes
existing rights. Verify normal message reads and the outbox consumer before
enabling clients. Do not run mixed writers.

On failure keep writers paused. A failed installer transaction rolls back
as a unit. After commit, roll back to the verified pre-postback binary and
retain the migrated constraints, receipts and columns. Disable postback clients.
Never restore the old membership-only constraints over service messages or
activate an intermediate build that creates guest memberships. Coordinate
any database restoration with the operator to preserve subsequent writes.

## Occurrence-scoped step data (`execution/step-data`)

Multi-step execution runs (such as research/extract -> rank/draft pipelines or
finance extract -> validate -> export workflows) need durable structured data
per occurrence and step, independent of the 64 KiB signed inline completion
summary (`execution_results`). Agents or step workers also need server-enforced
active-attempt write binding and upstream-only read boundaries without holding
executor or installation keys.

The App Data installer adds two tables in `execution.sql` with no manifest
version change (compatible with Ambulando storage 6 and 7):

- `nstack_app.execution_step_attempts`: tracks each `(occurrence_id, step_key, attempt_no)`
  opened by the claimed executor, bound to a single workspace member `agent_actor_id`
  (`agent_npub`) and explicit `upstream_steps`, with `state` in
  `active | succeeded | failed | superseded` and optional `repair_only`. At most
  one attempt per `(occurrence_id, step_key)` may be `active`.
- `nstack_app.execution_step_data`: append-only revisions per
  `(occurrence_id, step_key, revision)` storing canonical JSON up to **512 KiB**
  (524,288 UTF-8 bytes, max depth 32, finite numbers and safe integers only)
  plus `data_sha256` and `size_bytes`. Revisions survive completion, failure,
  re-attempts and summary trimming.

POST to `/api/v5/workspaces/{workspaceId}/apps/{appNpub}/execution/step-data`
with NIP-98 auth, or send `path: "execution/step-data"` inside the signed
`execution/device` envelope. All actions require an enabled app, active
manifest and `channel.read`; open, close and write also require
`channel.write`.

- `open_attempt` (claimed active executor only): `{action,channel_id,subject_id,occurrence_id,step_key,agent_npub,upstream_steps,repair_only?}`.
  Verifies the occurrence is claimed and uncompleted, the assignment/decision
  and admission remain current, `step_key` exists in the immutable edition with
  kind `agent`, a provider other than `apple_on_device`, a matching configured `agent`, every entry in `upstream_steps` is a transitive
  dependency of `step_key`, and `agent_npub` is a current workspace member with
  `channel.read`. Supersedes any prior active attempt for that step and opens
  the next `attempt_no`.
- `close_attempt` (claimed active executor only): `{action,channel_id,subject_id,occurrence_id,step_key,attempt_id,state}`
  (`succeeded` or `failed`). Fences the attempt against further writes while
  preserving all saved data revisions. Completion atomically marks any remaining
  active attempts failed. Pausing or archiving permits already claimed work to
  finish. Cancellation invalidates attempt access.
- `write` (bound active attempt agent or claimed active executor): `{action,channel_id,subject_id,occurrence_id,step_key,attempt_id,expected_revision,data}`.
  Requires `attempt.state === 'active'`, an uncompleted claimed occurrence, and
  exact optimistic concurrency (`expected_revision === current_revision`, else
  `409 step_data_conflict` with `current_revision`).
- `read`: `{action,channel_id,subject_id,occurrence_id,step_key,attempt_id?,include_history?}`.
  A supplied attempt must be active on a live claim. The bound agent, humans
  and the claimed device can inspect that step and its upstream steps only.
  During a run, agents must supply an attempt even when also legacy claimants.
  Without an attempt, humans and the live claimed executor (excluding agents)
  can inspect the run. After completion, channel readers can inspect all steps
  without an attempt. These rules also apply to `list`.

  A single read returns `data_canonical` alongside `data` for the latest revision.
  Hash the decoded string's UTF-8 bytes directly to verify `data_sha256`.
  When `found` is false the field is null. List and history entries are unchanged.
- `list`: `{action,channel_id,subject_id,occurrence_id,attempt_id?,include_data?}`.
  Returns the latest revision of every authorized step plus attempt history.

