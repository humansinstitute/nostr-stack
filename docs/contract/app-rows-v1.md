# Actor-authorized private application rows v1

Source implementation; activation requires the NStack runtime rebuild and runtime
schema installation. Registration alone does not imply rows-v1 availability.

An existing workspace can contain multiple independently registered app namespaces.
The namespace app public identity differs from the workspace routing app identity.
No extra workspace or channel is needed. NStack owns identity, access, concurrency
and recovery; consumers own collections and application data. Two independent
consumers are a training app's coach-authored programme and optional result access,
and a reader app's optional agent-authored reading notes. Existing unversioned
reader collections and namespace.manage permissions retain their separate contract.

## Transport and discovery

All operations are POST with NIP-98 over the exact URL, method and JSON body:

`/api/v4/flightdeck-pg/workspaces/{workspaceId}/apps/{dataAppNpub}/rows-v1/{collection}/{action}`

Send `x-flightdeck-pg-app-npub` with the selected workspace's routing app, not the
data app. The exact NIP-98 signer is the actor, including on grant operations;
resolved workspace keys cannot grant as their owner. Server verifies the selected
workspace's current actor membership, owner-bound enabled app registration, policy
workspace binding and current data-owner grant on every request. Policies cannot
be used from another workspace with the same owner. There is no special admin,
workspace owner, agent or app-signing-key override for private data access.

Requests require `version:1`. Unknown fields fail closed. IDs and grants use
canonical public npubs. Revisions are decimal strings, never JSON numbers.

- `status`: `{version:1}` returns `{version:1,available:true,append_only:boolean}`.
  Missing policy returns 404 `policy_not_found`; a server lacking the route has no
  such code. Non-managers may use status without creating policy.
- `policy`: `{version:1,append_only:boolean}` requires workspace.manage using the
  workspace routing app's authority. Registers an empty collection once; identical
  retry succeeds, policy/workspace changes conflict. Existing legacy rows cause
  `collection_migration_required`; no implicit migration or permission conversion.

## Data-owner grants

- `grant`: `{version:1,grantee_npub,can_read:boolean,can_write:boolean,expected_revision:string}`.
  Issues a grant on the signer's own rows in this exact app collection. It accepts
  no owner field, so an agent cannot grant access to someone else's data. Write
  requires read. Both false revokes; zero expected revision creates, positive
  revisions CAS the current grant. Returns `{version:1,grant:{owner_npub,
  grantee_npub,can_read,can_write,revision}}`. Self grants are rejected.
- `grants`: `{version:1,limit?:1..200,after?:canonicalNpub}` returns only the
  signer's grants, ordered by grantee npub, with `grants`, `has_more`, `next_after`.
  At most 1000 records per owner/collection; revoked records remain for audit/CAS.

Grantor ownership is exact identity ownership, distinct from membership or namespace
management. Readers cannot write, and programme membership does not imply result
visibility. Granting a second collection requires a separate explicit grant.
Membership and namespace disabling revoke access independently; operations admitted
after revocation cannot replay an old receipt. Changes serialize under a collection
advisory lock and hold ACL tables in SHARE mode through authorization and commit.

## Rows, concurrency and retry

- `query`: `{version:1,owner_npub,limit?:1..200,after?:rowId}` returns
  `{version:1,rows,has_more,next_after}`. Owner or exact read grant required. Rows
  ordered by row ID with C collation; tombstones excluded. This is a keyset view,
  not a multi-request snapshot. An app may use immutable revision records plus a
  CAS head when it needs coherent application content.
- `read`: `{version:1,row_id}` returns `{version:1,row}`, including a tombstone.
- `mutate`: `{version:1,operation_id:UUID,owner_npub,operations:[{kind:'put'|'delete',
  row_id,expected_revision:string,data?,metadata?}]}`. At most 100 operations,
  one owner/collection, no duplicate row IDs, 1 MB transport body. Metadata must
  be an object. Inserts use expected revision `"0"`; updates/deletes CAS the exact
  positive revision. A batch and its receipt commit atomically or fully roll back.
  Returns `{version:1,operation_id,results:[row]}`.

Every mutation row ID must start with the exact lowercase public hex key decoded
from `owner_npub`, followed by `.` and a nonempty app-owned logical ID. The server
enforces this owner namespace so another participant cannot squat a known head ID.
Existing unversioned rows keep their original IDs.

Rows contain `row_id`, immutable `owner_npub`, `data`, `metadata`, decimal `revision`,
`deleted`, `created_by_npub`, `updated_by_npub`. The signer is attributed even when
writing through a grant. Deleted IDs remain tombstones to prevent stale insert ABA.
Append-only collections reject every modification/delete of an existing row.
Maximum response is 4 MB. On lost response retry the SAME operation ID and body.
Identical actor/body retries return the committed result after current authorization;
ID reuse with changed actor/body conflicts. Retain immutable content until its head
CAS succeeds; an orphaned revision after a head conflict is not active content.
Do not rewrite active/completed application snapshots when a head changes.

Errors: 400 malformed/version/unknown fields; 401 invalid NIP-98; 403 membership,
routing/binding/grant denial; 404 missing policy/row/app; 409 revision/operation/owner/
policy conflict, append-only, disabled registration; 413 payload/result bounds.
Permission failures require review, not a new operation ID to bypass denial.

## Legacy isolation and activation

Versioned collections use the existing workspace_app_rows store; no new app-domain
catalogue or domain tables. Policy/grant/receipt tables are reusable infrastructure.
Legacy row APIs reject versioned collections. Their read queries also exclude
versioned policy rows in the same SQL snapshot, closing the empty-collection policy
installation race. A database trigger blocks legacy/direct/app-signed mutation
bypasses and keeps row ownership/namespace immutable. Policy installation refuses
nonempty legacy collections rather than silently adopting data.

Install `src/schema/app-rows-v1.sql` through normal runtime schema initialization
and rebuild the service. Test with a task-owned local PostgreSQL 16 fixture only:
set `ROWS_FIXTURE_DATABASE_URL` to a localhost database URL containing `rows_fixture`.
The opt-in suite creates/drops its own database and rebuilds runtime schema before
signed HTTP/service tests. Provide fixture configuration, never production secrets.
Tests cover explicit author/read permissions, personal-result isolation, namespace/
workspace denial, simultaneous CAS, lost-response receipts, body conflicts,
revocation/membership/disabled replay, immutable owner attribution, append-only,
tombstone recovery, owner-prefix squatting denial, legacy bypass, and an unchanged private reader collection.
Shared runtime deployment and authenticated live checks remain the manager's gate.
