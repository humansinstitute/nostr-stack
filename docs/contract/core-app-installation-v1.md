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

App resources are identities keyed by exact workspace/app/resource UUID, with owner and revision. They contain no application type or domain workflow. Resource routes support owner creation, authorized read and CAS replacement of up to 256 direct actor/group read/write/manage grants. They enforce current workspace membership and exact app registration. Resource management never grants workspace management. Direct group membership is supported. Existing flat resources remain roots with no inherited permissions. Hierarchy is optional and explicit per edge; archival remains app-owned.

App manifests may alias `resource.read` and `resource.write` for container policies. Row authorization, bounded query/sync and record-bound storage share the same resource authority. Authority locks serialize revocation against admitted operations, and membership/grant changes advance the journal access generation. Namespace or resource UUID similarity grants no access. Existing channel-based compatibility authorization remains on its original routes.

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

GET `tables/{table}/rows/{key}/history?after_version=0&limit=50` uses current row authority, including a retained tombstone, and the selected approved read profile. It returns bounded immutable snapshots with decimal-string row versions and capture provenance. Older reader profiles do not receive new fields. Missing or altered capture/immutability infrastructure fails closed during binding verification. This primitive supports document versions and inventory stock changes; it is not an edit-lease or concurrent document session protocol.

## Record-bound private objects

Under the same app base, POST `tables/{table}/rows/{key}/objects` prepares bounded bytes for an existing resource-scoped row using exact mutation ID, digest, length, filename and content type. Signed PUT `.../objects/{objectId}` stores the exact bytes and completes metadata. GET rechecks current live row/resource authority and verifies digest/length before returning an attachment. No presigned or public URL bypasses later authorization. Upload retries are identity-preserving; legacy object helpers refuse these bound objects even for their uploader.

Objects are bounded to 8 MiB and admitted reads hold authority locks through retrieval. Applications encrypt private bytes before upload when provider confidentiality is required; storage ACLs alone do not provide that confidentiality. This primitive does not implement application edit leases, version selection, media transforms or legacy file migration.

## Validation and activation

Opt-in suites use explicit localhost `CORE_FIXTURE_DATABASE_URL` databases owned by the test. They exercise real PostgreSQL, restricted role logins, signed Hono routes, browser signing/retry flows, namespace denial, rollback, resource revocation and revision/storage enforcement. Docker startup validation is separate from shared runtime activation. No passing source or fixture suite authorizes restarting an existing service, migrating its data, or claiming a native update was installed.
