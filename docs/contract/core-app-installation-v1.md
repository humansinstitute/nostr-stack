# Core installations and app-owned schema changes

This source stage separates a fresh NStack database from existing Ambulando installations. Fresh bootstrap creates shared identity, workspace, groups, record journal, storage and application infrastructure, with no application registration or Ambulando domain tables. Existing installations keep their compatibility migrations and canonical rows. Partial application schemas require recovery rather than automatically rebuilding an application.

This is not a completed Ambulando migration or native-client delivery. The remaining application workflow and client work must be verified before a fresh core installation can be described as a usable Ambulando backend.

## Workspace and installation authority

`POST /api/v5/workspaces` accepts `{workspace_id,name,description?}` with a caller-generated UUID. The exact NIP-98 signer becomes owner and first member; a configured installation administrator restricts creation to that identity. No default app, scope or channel is installed. Identical retries preserve the workspace, while changed requests conflict. Signed GET list/read operations recheck membership. The workspace service npub is a namespace identifier, not a held signing key.

A managed fresh installer provisions restricted generic App Data roles using protected, exact-target credentials. This installs no app schema. Restart verifies existing role ownership and credentials; it never rotates or adopts unknown role material. An unmanaged installation must configure the published restricted-role deployment operation before app installation is available. Configuration errors are unavailable capabilities, never an invitation to use another write path.

App base: `/api/v5/workspaces/{workspaceId}/apps/{appNpub}`. All requests use the exact caller's NIP-98 identity and payload binding.

1. GET `installation` returns installed version/hash without registering anything.
2. POST `installation/preview` with `{manifest}` reviews the bounded declarative manifest. Only the current workspace owner may preview. Response includes exact workspace/app, full target manifest and SHA-256, expected installed version/hash, and table/column/index/history/permission additions. Preview writes nothing; cancellation sends no installation request.
3. POST `installation` with `{manifest,manifest_sha256,expected_version,expected_sha256}` explicitly approves that exact change. First installation uses version zero and null expected hash. Registration, schema compilation, manifest activation and immutable approval receipt commit together. No client SQL or server plugin is accepted.
4. An exact retry returns the original approval only while that target is still installed. A changed request, stale base, later installed version, digest mismatch or non-additive change conflicts. Compilation failure rolls back registration, tables and approval together.

`GET /api/v5/workspaces/{workspaceId}/installations` lists approved app identities, slugs, versions and hashes for current members, with a hard 200-app bound. Version-only compatibility registration/staging/approval cannot bypass exact approval in core workspaces. They remain supported for their existing installations and do not authorize conversion.

## Generic resources and rows

Signed GET `workspaces/{workspaceId}/authority` reads a bounded shared membership
and group snapshot. The current workspace owner can POST `authority-change` with
an exact expected authority revision, mutation UUID and bounded operations to add
or remove members, create groups and change direct group memberships. The batch
is atomic, reauthorizes retries, preserves actor identities and forbids removing
the workspace owner or granting workspace ownership through an app. Changes made
by other core writers also advance the authority revision.

App resources are identities keyed by exact workspace/app/resource UUID, with owner and revision. They contain no application type or domain workflow. Resource routes support bounded current-member private creation, authorized read and CAS replacement of up to 256 direct actor/group read/write/manage grants. They enforce current workspace membership and exact app registration. Resource management never grants workspace management. Direct group membership is supported. Existing flat resources remain roots with no inherited permissions. Hierarchy is optional and explicit per edge; archival remains app-owned.

App manifests may alias `resource.read` and `resource.write` for container policies, with mutation-only `resource.manage` as specified below. Row authorization, bounded query/sync and record-bound storage share the same resource authority. Authority locks serialize revocation against admitted operations, and membership/grant changes advance the journal access generation. Namespace or resource UUID similarity grants no access. Existing channel-based compatibility authorization remains on its original routes.

Independent consumers include Ambulando documents/chat and inventory orders with attachments. Acceptance includes foreign workspace/app denial, direct group revocation, CAS/retries and an admitted read that prevents revocation from overtaking its authority check.

## Bounded hierarchy and atomic app initialization

GET `resources/graph` returns authorized resources and link-only ancestor IDs. An ancestor link never implies permission to its app row, label, grants or content. Each child declares exactly which of read/write/manage it inherits; the default is none. The graph is bounded to 1,000 resources and depth 16. Direct grants and shared workspace/group membership remain authoritative.

POST `resources/transaction` accepts an exact mutation UUID, graph `expected_access_revision` and at most 100 closed resource-create/grant/move or row insert/update/delete operations (1 MB request). This lets an app create its resource, metadata and first content rows atomically. Every row still passes manifest validation, CAS, durable signature, history, foreign-key and current authority checks. SQL, owner overrides and physical identifiers are refused. Retries reauthorize and return current canonical rows; reuse with changed intent conflicts.

POST `resources/{resourceId}/move-preview` computes bounded effective actor gains/losses for the subtree. A move requires manage authority over source, old parent and new parent (workspace owner for root placement). Approval pins source/parent revisions, access revision and the exact preview digest; the server recomputes under the same locks. A move is first and the only resource-authority operation in its transaction; row operations may follow. IDs, histories and bound objects survive relocation. Cycles, stale previews and capacity overflow fail atomically.

A container table may declare `resource_key:true` so its UUID row key must equal its immutable container UUID. App metadata then names the same resource instead of maintaining a second authority graph. Queries may use equality on the system `container_id`, backed by the compiler-owned container/key index and normal current-resource visibility. Other system-container predicates are refused.

## Durable app-declared signatures and negotiation

A table may declare at most four immutable `signed_envelopes` rules binding an event column, kind, content column and exact tags to columns, literals or workspace/app/record/resource context. Workspace/app/record bindings are mandatory; resource context requires a container table. Every write verifies the original row author's Nostr proof and exact content/tags. Updating signed fields requires a valid replacement proof from that author; a tombstone retains its proof. These are durable records, separate from fresh, exact-URL NIP-98 request authentication.

Member-authenticated GET `/api/v5/workspaces/{workspaceId}/capabilities` negotiates ready infrastructure before registering an app. It verifies restricted roles and installed kernel structures, reports versioned features and bounds, and explicitly reports that storage does not provide private-content encryption. Unavailable infrastructure fails closed. GET the app's `manifest` returns its selected approved reader manifest/hash and current installation version/hash.

Workspace UUID spelling is canonicalized internally before namespace, receipt and advisory-lock keys. Exact outgoing URL bytes remain part of NIP-98 authentication; a signature over a lowercase URL does not authenticate its uppercase variant. The mixed-case concurrency regression verifies parent tombstones serialize with actor-scoped child inserts across both URL spellings.

## Required revisions

An MR table may declare `revision_history:true`. The trusted write engine captures each serialized row version, including tombstones, in generic immutable revision persistence in the same transaction. A direct row mutation cannot omit history. Enabling capture on an existing table starts with an explicit baseline; it does not invent earlier versions. Once enabled, an additive manifest cannot disable it.

GET `tables/{table}/rows/{key}/history?after_version=0&limit=50` uses current row authority, including a retained tombstone, and the selected approved read profile. It returns bounded immutable snapshots with decimal-string row versions and capture provenance. Older reader profiles do not receive new fields. Missing or altered capture/immutability infrastructure fails closed during binding verification. This primitive supports document versions and inventory stock changes; edit sessions below provide the separate fenced editing primitive.

## Record-bound private objects

Under the same app base, POST `tables/{table}/rows/{key}/objects` prepares bounded bytes for an existing resource-scoped row using exact mutation ID, digest, length, filename and content type. Signed PUT `.../objects/{objectId}` stores the exact bytes and completes metadata. GET rechecks current live row/resource authority and verifies digest/length before returning an attachment. No presigned or public URL bypasses later authorization. Upload retries are identity-preserving; legacy object helpers refuse these bound objects even for their uploader.

Objects are bounded to 8 MiB and admitted reads hold authority locks through retrieval. Applications encrypt private bytes before upload when provider confidentiality is required; storage ACLs alone do not provide that confidentiality. This object primitive does not select versions, transform media or migrate legacy files. Owner-only rows and explicit atomic publication are defined in [private object publication](app-private-object-publication-v1.md); unpublished recovery bytes must use that private origin. Edit sessions fence protected target publication.

## Validation and activation

Opt-in suites use explicit localhost `CORE_FIXTURE_DATABASE_URL` databases owned by the test. They exercise real PostgreSQL, restricted role logins, signed Hono routes, browser signing/retry flows, namespace denial, rollback, resource revocation and revision/storage enforcement. Docker startup validation is separate from shared runtime activation. No passing source or fixture suite authorizes restarting an existing service, migrating its data, or claiming a native update was installed.


## Bounded generic edit sessions

The versioned `app-edit-sessions.v1` capability verifies the installed trusted
functions and restricted persistence, including both writer signatures. Missing
or altered enforcement fails closed; table presence alone never advertises it.
The explicit App Data installer installs the matching SQL kernel. No shared
service is activated merely by a source update.

An MR table with global keys may opt into `edit_session_required:true`. Enabling
it is an approved additive tightening; removing it is non-additive. Actor-keyed
required tables are currently rejected before approval. Existing tables without
the flag retain their original behavior. A provisional insert can exist before
acquisition, allowing record-bound object upload; every subsequent update or
tombstone requires a proof, including batch and resource transactions. The
restricted database writer also enforces this requirement through the old
signature, so omitting the argument or setting a session flag cannot bypass it.

Under `tables/{table}/rows/{key}`:

- GET `edit-sessions` returns `{sessions:[{id,holder_actor_npub,editor_session_id,expires_at,mode}],modes:["exclusive","concurrent"]}` without tokens.
- POST `edit-sessions/acquire` takes `{editor_session_id,mode,ttl_seconds?,client_mutation_id,expected_lease_id?}`.
- POST `edit-sessions/{leaseId}/renew` takes `{lease_token,ttl_seconds?,client_mutation_id}`.
- POST `edit-sessions/{leaseId}/release` takes `{lease_token,client_mutation_id}` and returns `{released:true}`.

Acquisition and renewal return `{session:{id,lease_token,editor_session_id,
holder_actor_npub,expires_at,mode}}`. TTL defaults to 120 seconds and must be an
integer from 1 to 300. Server time is authoritative. Editor IDs and mutation IDs
are bounded to 128 characters, tokens to 256; there are at most 32 active
concurrent holders per row. Exclusive and concurrent modes cannot coexist.
Explicit takeover must name the sole active exclusive lease; stale IDs and sets
of concurrent holders cannot be silently evicted. Tokens are random, never
returned by inspection, and private from the restricted runtime's table reads.
Renewal/release bind the requesting actor to the session's token. Reusing an
actor/app mutation ID with changed target, operation or input conflicts. Exact
acquisition/renewal retries return the original result only while the same lease
remains active. Expired, released or superseded acquisition/renewal receipts
return `edit_session_invalid`. Release retries return the original released
result. Replaying any receipt never reactivates a proof or extends its expiry.

Ordinary and batch operations carry
`edit_session:{lease_id,lease_token,editor_session_id}`. The resource coordinator
accepts `{kind:"edit_session_assert",table,key,lease_id,lease_token,editor_session_id}`
before a protected row operation. Assertions grant no permission; each actual
write still rechecks the proof and all normal row rules. The same namespace and
authority locks serialize acquisition, renewal, release, takeover, writes and
current membership/resource revocation through commit. Expiry is checked again
at the database write, using the server clock. A failed proof, row CAS or history
write rolls back the full transaction and its receipt. Successful transaction
receipt retries reauthorize current rows without requiring the original lease
to remain unexpired.

Held sessions produce 409 `edit_session_held` with bounded `sessions` details and
no tokens. Expired/released/superseded proofs produce 409 `edit_session_invalid`.
Changed retry intent produces 409 `mutation_id_reused` (resource transaction
receipts retain `resource_mutation_reused`). Current denied row/workspace access
is neutral 404. Coordinator stale row CAS remains 409 `row_conflict`; ordinary
CAS retains its existing conflict row/version response. All mutations use the
same exact URL/body NIP-98 binding as ordinary App Data requests.

Independent consumers include document publishing and CAD drawing heads.
Recovery records, version semantics, editor UI and private-byte encryption remain
app-owned. The kernel neither manufactures a recovery record nor understands
application table names. The reusable signed HTTP fixture is
`tests/app-data-edit-sessions.test.ts`; it requires an explicitly owned local
`CORE_FIXTURE_DATABASE_URL` and creates/drops its own database.


## Explicit workspace audiences and effective resource permissions

`app-resource-workspace-principal.v1` negotiates the installed database principal
checks. A resource manager can explicitly submit
`{principal_type:"workspace",principal_id:<this workspace UUID>,read,write,manage}`
in the existing signed grant replacement or resource transaction. The audience
is evaluated against current membership on every request, including members who
join later; removing membership immediately denies access. A namespace, app
connection, resource creation or schema installation never creates this grant or
membership. Foreign workspace IDs are refused by both service validation and a
database check. Existing actor/group grants remain unchanged.

GET `resources/graph` and `resources/{id}` include
`effective_permissions:{read:boolean,write:boolean,manage:boolean}` on visible
resources, computed under the same authority locks with direct grants, explicit
workspace grants, current groups and per-edge inheritance. Read access never
implies write or manage. Link-only hidden ancestors carry only IDs/parent links,
without these fields or content metadata. Graph enumeration computes three
bounded permission sets, rather than querying each resource separately. Move
previews include the effect of explicit workspace audiences on current members.

These primitives support shared document canvases and inventory team boards.
They contain no application workflow and do not widen access unless a current
resource manager signs the explicit change. Resource management never grants
workspace ownership or membership administration.

## Member resource creation and manager mutation policies

Negotiate `app-member-resource-create.v1` and `app-resource-manage-policy.v1`
through the member-authenticated workspace capabilities endpoint. Readiness
checks installed admission enforcement and the exact trusted manager/writer
functions; updating source alone does not install these semantics. The explicit
App Data installer installs the matching manager kernel. Missing enforcement
returns 503 `member_resource_creation_unavailable` or
`resource_manage_policy_unavailable`; there is no fallback to owner signing.

Any current member of a registered app namespace may use the existing signed
PUT `resources/{id}` with `{expected_revision:"0"}` to create a private root, or
coordinator `resource_create` with `parent_resource_id:null` and
`inherit_permissions:[]`. The authenticated actor always owns the new resource.
No owner/actor field is accepted. Root creation grants no existing source read,
shared audience, workspace management, membership or schema-install permission.
A coordinator child requires current `resource.manage` on its exact parent,
independent of ownership of the new child. Its explicit inheritance mask and
all graph depth/cycle checks remain enforced. Parent management never implies
parent content read. Move authority is unchanged.

The workspace/app aggregate remains 1,000 retained resources. New admissions by
an ordinary member are additionally limited to 100 resources owned by that actor
in that workspace/app, including existing resources and all children. The current
workspace owner retains the original aggregate capacity; the exemption is
resolved from authoritative owner identity, never a supplied role. Discovery
reports `resource_count:1000`, `resources_per_member:100` and
`resources_per_workspace_owner:1000`. Admission errors are 409 `resource_limit`
or `resource_actor_limit`. Admission locks and a database trigger enforce the
bounds across concurrent requests; failed multi-operation transactions roll back
resources, rows, history and receipts together. Existing resources are retained
when a limit is already reached. No garbage collection or resource deletion is
introduced here.

Standalone retry requires the same owning actor, current membership and current
parent management if that resource has since been placed under a parent. A
foreign-owned ID returns neutral 404. Coordinator exact retry also rechecks the
original creation parent's current management; changed intent remains 409
`resource_mutation_reused`. Existing resource/current-row replay semantics,
access-revision CAS and canonical UUID locking remain unchanged. Existing
membership removal still requires resource ownership transfer first; this change
does not add an ownership transfer API.

A manifest may add a verb such as `inventory.manage:"resource.manage"` for
`insert`, `update_own`, `update_any`, `delete_own` or `delete_any`. It cannot use this alias
for read. An authored table can select write for own mutations and
manage for any mutations, while collaborative tables explicitly retain write
for any. This is app policy: NStack contains no message/moderation workflow.
The current exact resource `can_manage` permission is enforced both at the row
policy layer and in the trusted SQL writer, including its older signature.
For updates/deletions the writer obtains the immutable resource and creator from the actual stored
row, evaluates current membership, actor/group/workspace grants and opt-in
manage inheritance, and treats a tombstone payload as deletion even if the
caller mislabels the operation. Legacy namespace adapters refuse the alias;
it never maps to channel write. Manager authority does not bypass immutable
history, signatures, row CAS or required edit sessions.

Existing read/write aliases and additive upgrade rules are unchanged: an
approved existing table policy cannot be remapped, including from write to
manage. A secure initial manifest or new table can use the new alias; this is
not an arbitrary policy-migration mechanism. Independent consumers are authored
chat rows with moderators and inventory/design records with supervisors.

A manager-only `insert` policy supports app-owned supervisor catalog creation or
producer/configuration rows. It requires current `can_manage` and `can_read` on
the exact inserted resource, since the operation returns the row. The trusted
writer derives scope from the actual inserted payload and binds its workspace,
creator and key to the authenticated operation; a separate writer container
argument cannot substitute another resource. Missing, foreign, revoked or
manage-only-without-read authority fails closed. Read and manage inheritance are
evaluated independently across each explicit edge. Ordinary write-based inserts
retain their existing semantics. No app producer identity or workflow is built
into NStack.

## Optional creator-bound references

A foreign key may add `same_creator:true` to bind the child row's immutable system
`created_by_actor_id` to the referenced parent's actual creator. The FK column
must already declare `immutable:true`; the flag does not change unrelated column
rules, parent mutation permissions or ownership. Ordinary references retain
existing semantics, including intentionally independent comments/reactions.

For global container tables the compiler retains the existing
`(reference,workspace_id,container_id)` FK and additionally installs
`(reference,workspace_id,created_by_actor_id)` referencing the same namespace's
parent `(id,workspace_id,created_by_actor_id)` unique key. Actor-key and owner-only
references are already creator-bound; the declaration is redundant there. Parent
IDs, app namespace, workspace and container remain independently enforced. The
server still requires current readable parent, allowed child mutation and normal
CAS/history/signature/edit-session checks. Manager permission cannot override
creator equality. This proves creator identity, not signature content, recipient,
parent version/hash or domain workflow.

The exact trusted SQL writer pins inserted creator to its authenticated actor
argument for opted-in tables, including its older signature; a payload cannot
spoof the parent author to satisfy the FK. Updates retain the original immutable
creator. HTTP detects a readable wrong-creator parent with neutral404; direct SQL
rejects the composite FK or `app_data_creator_mismatch`. Same-batch parents must
precede their children; failure rolls back all rows/history/receipts.

Negotiate `app-creator-bound-references.v1` from workspace capabilities. Readiness
requires matching installed trusted SQL writer semantics. Approved app table
verification additionally checks both FK scopes, exact parent binding/namespace,
validated immediate RESTRICT constraints and enabled internal enforcement
triggers. Drift fails503 `creator_bound_reference_unavailable`. App capability
features include `creator_bound_references_v1`, with `same_creator:true` only on
opted-in FK descriptors. Source support alone does not install SQL enforcement or
rewrite approved schemas.

Existing approved FK/policy changes remain non-additive409. Apply this contract
to a secure initial manifest or new table, then preserve it during ordinary
additive upgrades. Independent consumers include signed discussion children and
creator-owned inventory provenance/draft lines. Apps decide which references
require equal authors; NStack contains no application-specific table/workflow.
