# Private app objects and atomic publication

This additive core contract supports private recovery drafts and CAD exports
before an owner explicitly publishes their exact bytes to a shared record.
Applications own staging rows, document/version semantics and recovery workflows.

Negotiate signed core capabilities before use:
`app-owner-storage.v1` and `app-object-publication.v1`. Readiness verifies the
installed private-owner constraint, canonical-key shape, publication primary
and foreign keys, coordinator and trusted row/lease engine. Core schema bootstrap
and the explicit App Data installer apply the additive storage migration.
Missing infrastructure is unavailable; it does not authorize a shared fallback.

## Private origin

The existing app-base routes remain:
POST `tables/{table}/rows/{key}/objects`, then exact binary signed PUT and
authenticated GET `.../objects/{objectId}`. Prepare accepts
`{client_mutation_id,sha256_hex,size_bytes,file_name,content_type}` (1..8 MiB).
Existing resource-bound objects retain their API and authority.

An existing `owner_only` row can now prepare bytes without a resource. Its
immutable binding includes workspace, app, logical table, row key, canonical
key (including actor for actor-keyed rows), and explicit owner actor. Equal
actor-private row IDs never address each other's objects. There is no uploader
fallback or nullable-resource wildcard. Every prepare/retry, upload and download
checks current membership and live row policy. Deletion or revoked membership
denies private bytes. Generic v4 storage and Blossom routes deny core objects.

## Explicit publication

POST `resources/transaction` with the existing mutation UUID, access revision
and bounded closed operation list. Add:

```json
{
  "kind": "object_publish",
  "source_table": "private_uploads",
  "source_key": "upload-id",
  "object_id": "prepared-object-uuid",
  "table": "review_heads",
  "key": "target-id"
}
```

The source must be the caller's current readable/writable owner-only row and
exact private binding. The object must be completed with the prepared digest
and length; provider bytes are verified before first publication. The target
must be a current readable/writable resource record in the same workspace/app.
Resource authority comes from the actual target row; no resource override exists.

The same transaction must successfully insert or update that exact target.
Protected targets require a preceding `edit_session_assert`; the trusted writer
checks the lease at the actual CAS mutation. Publication operations finalize
after all row operations, regardless of their input position. Missing target
mutation, failed CAS, invalid/expired lease, failed later operation, integrity
failure or changed authority rolls back rows, history, attachments and receipt.
A resource move cannot be combined with publication in this version.

The result preserves operation order and returns
`{kind,table,key,object_id,resource_id,sha256_hex,size_bytes}`. Apps own head,
version and asset references; NStack interprets no body or domain fields.

## Canonical reads and retry

Publication creates a separate exact canonical target attachment, preserving the
private origin. GET through the target's existing object route rechecks that live
target and its current resource ACL. A UUID alone grants no access through other
records, apps or workspaces. Target PUT never becomes an upload authority.
Multiple explicit target attachments are allowed and each checks its own ACL.

Historical attachments remain when a head pointer changes. Target deletion or
resource revocation denies that target endpoint. Published reads do not depend
on continued source-row existence or publisher membership; the private origin
remains owner-only and is independently revocable.

Exact lost-response transaction retry reauthorizes both source and target and
the current attachment, without requiring an already-consumed lease to remain
active. Changed intent conflicts. Replay may therefore deny after source deletion
even while an authorized canonical reader can still fetch published bytes.

All downloads return bounded integrity-checked attachments with no-store and no
public/presigned URL. This is access privacy, not provider confidentiality:
applications must encrypt locally when that is required.

## Evidence boundary

`tests/app-data-resource-storage.test.ts` runs signed localhost HTTP against a
disposable PostgreSQL fixture with restricted App Data logins and a separate
non-superuser platform coordinator. Object bytes use the in-memory provider
adapter. It covers private actor-key collisions, known UUIDs, exact binary auth,
legacy/Blossom denial, incomplete/corrupt bytes, atomic lease/CAS rollback,
replay, historical/multiple refs, source/target deletion and membership changes,
and a separate CAD namespace. Real object-provider and native-client acceptance
are separate release checks. Existing installations and client flows are not
migrated by this contract.
