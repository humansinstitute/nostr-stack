# App Data v5 candidate

This opt-in candidate implements a bounded part of the frozen NStack App Data
1.0.0 agreement. It is working software, **not clearance to migrate a production
family**. Existing native-v1 (including Goals), app-db and rows-v1 routes retain
their contracts. No real data is adopted by installing this feature.

## Installation and roles

Run `bun scripts/app-data-install.ts` with an explicitly supplied
`NSTACK_APP_DATA_INSTALL_URL` using a reviewed database migration identity. This
is a release operation, separate from normal runtime migrations. It installs
metadata under `nstack_app` and adds nullable normalized metadata columns/indexes
to the existing record journal/current tables. It does not enumerate, copy or
change app rows, existing manifests or bindings.

Two dedicated roles are created without login credentials:

- `nstack_app_owner`: non-superuser schema owner/provisioner, no platform table
  ownership; owns compiled tables and fixed engine functions.
- `nstack_app_runtime`: non-owner, non-superuser; SELECT on approved authority and
  compiled tables and EXECUTE on fixed write/receipt/cursor functions. It has no
  direct app DML, DDL, platform DML or membership in the owner role. This is
  stricter than granting general table DML to the request connection.

Configure separate reviewed login connections through
`NSTACK_APP_DATA_PROVISIONER_URL` and `NSTACK_APP_DATA_RUNTIME_URL`. Credentials
are supplied externally; do not put them in manifests or client applications.
The installer deliberately does not choose passwords or enable role logins.
A deployment operator must provision those credentials. Every request verifies
the actual database role, not an example environment setting.

A platform-owned `nstack_app.lock_authority()` function takes fixed SHARE locks
on the existing authority tables, with no arguments or returned data. It is
SECURITY DEFINER with `search_path=pg_catalog`, revoked from PUBLIC and executable
only by the dedicated roles. This preserves the native authorization
serialization pattern without granting either role platform mutation rights.
The namespace owner cannot replace this platform-owned function. This coarse
locking is a candidate scalability limit; long transactions can delay revocation.

The remaining platform/legacy connection is unchanged. Moving the whole service
away from its existing privileged database connection is a separate deployment
and compatibility gate. The new roles do not prove that the whole legacy server
is least privilege.

## Interface

All routes use `/api/v5/workspaces/{workspace UUID}/apps/{canonical app npub}/`.
NIP-98 authenticates the actual signer. POST, PUT, PATCH and JSON DELETE bodies
must be hashed; v5 explicitly checks DELETE payload binding in addition to the
existing verifier. Storage bytes and existing v4 routes are unchanged.

1. Register the enabled app using the existing v4 workspace app registration
   contract. A workspace manager then POSTs `{}` to v5 `registration` to approve
   the **exact workspace/app pair**. Owner-level registration alone grants no v5
   namespace. The routing app need not equal the data app.
2. PUT `manifest` with `{expected_manifest_version, manifest}`.
3. POST `manifest/approve` with `{manifest_version}` as a current
   `workspace.manage` principal. Every change currently requires approval.

The namespace schema is deterministically allocated from the workspace/app pair,
checked against the live schema catalogue, and never aliases a `wapp_*` schema.
Schema approval and its checksum ledger commit atomically.

Example manifest:

```json
{
  "version": 1,
  "app_slug": "inventory",
  "verbs": {
    "inventory.read": "file.read",
    "inventory.write": "file.write"
  },
  "tables": {
    "items": {
      "profile": "MR",
      "columns": {
        "id": {"type": "text", "max_len": 128},
        "title": {"type": "text", "max_len": 256},
        "state": {"type": "text", "max_len": 16, "enum": ["new"]}
      },
      "indexes": [["title"]],
      "policy": {
        "mode": "container",
        "read": "inventory.read",
        "insert": "inventory.write",
        "update_own": "inventory.write",
        "update_any": "inventory.write",
        "delete_own": "inventory.write",
        "delete_any": "inventory.write"
      }
    }
  }
}
```

The candidate grammar includes MR and append-only IH, uuid/text keys, bounded
text/enums, int, bigint, bool, timestamptz, closed bounded JSON schemas, literal
defaults, nullable and immutable columns, indexes, unique column lists and
same-namespace single-id foreign keys with `on_delete: restrict`. Foreign keys
include workspace plus container/owner scope. Parent readability and tombstones
are checked before writes. Unsupported grammar is rejected, never ignored.

Policies are `owner_only` and `container`. Declared verbs are aliases of
**existing registered channel-anchored permissions** (additive; manifests using
file.read/file.write are unchanged). Read class: `channel.read`, `task.read`,
`doc.read`, `file.read`, `audio_note.read`. Write class: `channel.write`,
`task.create`, `task.update`, `task.comment`, `comment.create`, `doc.write`,
`file.write`, `audio_note.write`. `policy.read` must alias the read class and
insert/update/delete verbs the write class. Grant-management (`channel.manage`,
`channel.grant`, `channel.grants.*`) and workspace/scope permissions are refused
(`bad_verb`). Staging and approval also require each alias to exist as a channel
resource in `flightdeck_pg_permission_definitions` (`unregistered_verb_alias`).
An alias only names which existing grant is checked on the row's container
channel at request time; it creates or widens no grant, and revocation/other-channel
grants deny neutrally. Because a write-class alias is chosen per operation, a manager
approving a manifest should review which grant each operation needs.

Optional `table.key_scope` is `global` (default, the existing physical `PRIMARY KEY(id)`)
or `actor`. Actor-keyed tables (new tables only; changing the scope of an existing table
is `non_additive`) use `PRIMARY KEY(created_by_actor_id,id)`. The URL key is the plain id
and always addresses the caller's own row, so equal ids from different actors never
collide and cause no existence oracle; other actors' rows are reachable only through
authorized queries/sync, which tie-break on `(id,created_by_actor_id)`. Their journal id
is `<actor uuid>/<id>` with `canonical_key` `{id,actor_id}`; `row.id` stays plain. They
cannot declare foreign keys (or be referenced) or `update_any`/`delete_any`, and cannot
be adopted by `adoptIdentityTable`. Declared `unique` lists on actor-keyed tables are compiled as
`UNIQUE(created_by_actor_id,...)` (personal uniqueness: equal values for two actors never
collide); a same-actor duplicate returns the generic 422 `constraint_violation` with no
database detail. Global-key tables (and their `unique` lists) still reveal key/value
existence on collision by design. Re-run the (idempotent) installer before using actor keys; it adds
`bindings.key_scope DEFAULT 'global'` and replaces `capture`/`write_row`.

Policies other than those listed remain gated: owner_or_grants, workspace_members, app_service_only and generic container
membership modes remain gated. Approval does not create grants. The actor must
be a current member; existing PG group/grant decisions are reused. The candidate
does not claim untested delegation parity.

Additive changes can add tables, nullable/defaulted columns, indexes or enum
values, and widen text/JSON size bounds. Policy changes, constraint changes,
removal and narrowing are refused. Same version/checksum is idempotent; a changed
checksum is 409. Adopted-table evolution returns
`adopted_evolution_requires_release` without changing the active ledger or either
table; it needs a reviewed release migration.

System fields are derived by the server; callers cannot submit them in `data`.
MR rows have immutable workspace, creator, creation time and container, a
monotonic row_version, server update metadata and deleted_at tombstones. IH
content is immutable and row_version remains 1. Bigint data values and all row
versions travel as decimal **strings**, preserving adjacent values above 2^53.

## Rows, queries and receipts

- POST `tables/{table}/rows/{key}` creates with
  `{client_mutation_id,expected_row_version:0,data,container_id?}`.
- PATCH the same path updates with the current expected_row_version.
- DELETE the same path takes JSON `{client_mutation_id,expected_row_version}` and
  creates a tombstone. Physical deletion is unavailable.
- GET returns `{row}` or neutral 404 `unavailable`.

The mutation ID is bounded to 128 safe opaque characters. CAS failures return
409 and the current visible row/version. Accepted changes and immutable receipts
commit in one transaction. Replay checks current membership, request hash and
current row read authority; revoked read authority produces an acknowledgement
with `unavailable:true` and no row payload. Changed payload/target/kind with a
reused mutation ID returns 409. Receipts currently have no expiry (exceeding the
seven-day minimum). Rejected attempts produce no receipt or journal entry.
Actor predicates are not exposed by v5 yet.

### Channel approval

[Channel approvals](channel-approval-v1.md) describe an opt-in, app-scoped assignment
and decision policy for immutable editions. These tables replace ordinary mutation
verbs and require exact manifest approval.

### Personal delegated records (`owner_or_grant`)

`policy: {mode:'owner_or_grant', owner_column, <authority>}` (no verbs, null container). The
owner column is a non-null immutable uuid column holding the owner actor id. Exactly one
authority is declared. An actor may read a row when it is the owner or holds a live grant
from that owner with read access; insert/update/delete need write access, and an insert's
owner column must name the caller or a granting owner. `created_by_actor_id` keeps the
writer (provenance) and `updated_by_actor_id` the latest writer. Queries and sync resolve
granting owners into the SQL predicate. Foreign keys to/from these tables and actor key
scope are refused. Unique lists include tombstones, so applications that need to
re-create a deleted unique value should update rather than delete.

**Generic, app-owned authority** `grants:{table,grantee_column,read_column?,write_column?}`:
`table` is another table in the same manifest that must be `MR`, `owner_only` and free of
foreign keys; `grantee_column` is a non-null immutable uuid column and the optional flags
are non-null bool columns (at least one flag). A live (non-tombstoned) grants row whose
**creator** is the owner and whose grantee is the caller authorizes access; with no
`read_column` existence implies read, and write needs a true `write_column`. Because the
grants table is owner-only, only a grantor can issue or revoke (tombstone) their own
grants: delegates cannot re-delegate, a grant written by someone else never reaches the
owner's data, and a self-grant is refused (`self_grant` 422). The engine marks grants
tables `bumps_access`, so each write advances `access_revision` and sync clients reset and
discard delegated rows. Grants rows are only visible to their grantor. Delegations are
single-level and non-transitive, so no cycles exist.

**Legacy compatibility adapter** `delegation:'daily_scope'` maps to the existing
`flightdeck_pg_daily_scope_agent_access` rows (can_read/can_write, revoked_at) that the Daily
Scope routes manage. It exists only so migrated Daily Scope data keeps its current authority
during migration; it is a closed named registry, not a pattern for new workflows. The
installer attaches the platform `fd_record_reset` trigger to that table (delegation changes
advance `access_revision`) and adds it to the authority lock. The engine never creates,
edits or revokes those delegations.

### Atomic batches and declarative column rules

POST `batch` with `{client_mutation_id, ops:[{table,key,kind:insert|update|delete,
expected_row_version,data?,container_id?}]}` applies 1-100 operations in order inside
one transaction with the same per-operation authorization, validation, CAS, foreign key
and journal behaviour as single writes; later operations see earlier ones (for example a
child inserted after its parent). A `(table,key)` may appear once per batch
(`duplicate_batch_key` 400), so every reported conflict version is canonical. One immutable receipt covers the whole batch. Any CAS conflict
returns 409 `{conflict,failed_index,table,key,row_version,row}` (the current row only if
readable) and rolls back every operation, receipt and journal entry; any denial is the
neutral 404. Replay re-checks current membership and read authority per row and
returns `{table,key,unavailable:true}` for rows no longer readable; reusing the id for a
different payload is 409. `unique` lists on new tables are `DEFERRABLE INITIALLY
DEFERRED`, so a batch can swap or reorder values; violations surface at commit as the
generic 422 and roll everything back. Existing tables' constraints are unchanged.

New columns may declare server-enforced rules (changing rules on an existing column is
`non_additive`): `monotonic: increase|decrease` (int, bigint, timestamptz; equal values
allowed; bigint exact; timestamps compared in whole microseconds, rounded half up like
Postgres; once non-null a value can never be cleared), `transitions: {from:[to,...]}` on enum text columns
(unchanged value always allowed; otherwise `invalid_transition` 409), `initial: [...]`
on insert (`invalid_initial_state` 422; a declared `default` must be one of them), and server-owned `server: now` (timestamptz,
set on every insert/update) or `server: counter` (int/bigint, 1 on insert and +1 per
accepted update; `counter_overflow` 409 at the type maximum). Server columns cannot be supplied by clients, nullable, defaulted or
combined with other rules. Rules run in the sole engine writer under the per-app
serialization lock; the runtime role has no direct DML, so they cannot be bypassed.

POST `tables/{table}/query` accepts `where:[{column,op,value}]`, a single
`order:[{column,direction:asc|desc}]`, opaque `after`, and `limit<=200`.
Operators are eq, neq, is_null, in<=100, lt/lte/gt/gte and text prefix. Equality
columns plus order must form a declared index prefix. Indexes append id as the
stable tie breaker. Ordered columns must be non-null scalar columns; JSON and
bool ordering are refused. There is no offset. All owner/container visibility
predicates execute in SQL. Container authority resolution is capped at 1,000
channels per workspace; larger workspaces fail explicitly. Pages are capped at
1 MB. App-scoped cursors bind actor, workspace, app, query and manifest version,
and expire after 24 hours.

Hosting exhaustion uses the shared middleware and returns 402 on mutations;
queries and sync remain accessible. Complete compiled-table metering and export
coverage still need independent parity proof before a real-family migration.

## Journal and recovery

A single compile-time trigger emits into the **existing** record clock,
journal, current and heads tables. It persists app identity, logical table,
canonical key and normalized ACL context; positions are allocated while holding
the workspace clock row until commit. Retry does not execute the writer again.
No parallel journal or shared JSON backing store exists. Generic families are
excluded from legacy visibility (including snapshots, chunks, priority and
exports that share that visibility function), even when an app data column is
named channel_id. Clients use v5 policies and cursors.

POST `sync` with `{cursor?,limit?}` starts a bounded snapshot; later calls return
deltas. Tokens are stored opaque actor/app-bound UUIDs, distinct from legacy
cursors. Epoch/floor/version mismatches reset. Current access_revision changes
return `access_changed` and require a new snapshot and local cache discard.

Snapshots are immutable ephemeral recovery projections captured at a fixed p0, with
one-hour expiry and at most 16 retained per actor/app. Pages complete under unrelated
and same-app writes; subsequent deltas start at p0 and recover those changes.
Membership, registration, manifest and access revision are checked before each
saved page is returned; mid-page revocation returns no cached payload. Expired
snapshots or journal-floor eviction require reset. Expired snapshots are removed
when that actor/app next creates a snapshot; periodic global cleanup is still an
operational gate. Projections are never authoritative data or a second journal.

### Snapshot ceiling (configurable, reviewed, fail-closed)

The authorized-row ceiling and byte ceiling of one snapshot are deployment settings:

| Variable | Default | Accepted range |
|---|---|---|
| `NSTACK_APP_DATA_SNAPSHOT_MAX_ROWS` | 2000 | 1..10000 |
| `NSTACK_APP_DATA_SNAPSHOT_MAX_BYTES` | 8000000 | 65536..8388608 |

Values must be plain decimal integers. Anything else (signs, exponents, separators,
whitespace, out-of-range) is **not clamped**: every snapshot start answers
`503 app_data_bad_config` until the operator corrects it, so a typo can neither widen
nor silently narrow a bound. Unset keeps the original 2,000 row / 8 MB behaviour. The
installer relaxes the `nstack_app.snapshots` database check idempotently to the hard
backstop (10,000 rows, 16 MiB of jsonb text) and is an operator-only release step; the
service ceiling is always the tighter bound. The 16 per-actor quota and one-hour expiry
do not change. Deltas, pages (200 rows / 1 MB) and cursors are unaffected.

A snapshot is admitted only after a SQL **metadata** preflight (row count and recorded
byte sizes of exactly the rows the actor may read, scanned at most ceiling+1 rows). An
overflow answers before any row image is selected, decoded or allocated, and stores
nothing:

```json
{"code":"snapshot_limit","limits":{"max_rows":2000,"max_bytes":8000000},
 "observed":{"rows_at_least":2001,"bytes_at_least":123456},"reason":"rows"}
```

`reason` is `rows` or `bytes`; `observed` counts only rows visible to the caller and is
a lower bound when the scan stopped at ceiling+1. This is 413, not a transient fault: a
client cannot recover by retrying, should keep its current cache, and should tell the
user that the operator must raise the ceiling (or the app must be split). Sizing: a
workspace that needs N authorized rows per actor needs `MAX_ROWS >= N` and roughly
`sum(row bytes)+~250 bytes/row <= MAX_BYTES`; the 8 MiB byte ceiling is the real limit
for wide rows. Page cost: each page re-reads the stored snapshot, so very large
snapshots trade memory/IO for the one-time p0 consistency.

**Remaining E2 gates:** fine-grained access_changed records, per-family generation
recovery, full additive catch-up/device checkpoints, large-record chunking, hints,
production cursor cleanup and namespace snapshots above the configured ceiling.
These remain migration gates; this candidate does not claim full parity with the
existing large-workspace bounded snapshot system.

## Capabilities (read-only status)

`GET /api/v5/workspaces/{workspaceId}/apps/{appNpub}/capabilities` (NIP-98; any current
workspace member). It never stages, approves, compiles or writes and returns no row data:
`{contract,app_slug,manifest_version,manifest_sha256,ready,tables[{name,profile,key_scope,
policy_mode,columns,foreign_keys,binding:{state,verified}}],limits{snapshot,page,query,batch,row},features}`.
`binding.verified` re-runs the same guard/emitter verification every write performs, and `ready`
is true only when every table is active and verified. Status codes: `404 not_installed` (member,
but no registration or no approved manifest), `404 unavailable` (neutral denial: not a member or
app not enabled for the workspace), `503 app_data_unavailable|app_data_not_configured|
app_data_bad_config` (transient or unsafe configuration). A client must never treat 503 as
"not installed" and must never fall back to typed writes on a transient generic error.
`limits.snapshot` reflects the validated deployment ceiling, so clients can predict a 413.

## Actor-scoped references

`key_scope:'actor'` tables may declare the ordinary `foreign_keys` entry (single column
to the parent `id`, `on_delete:'restrict'`) **only to another actor-keyed table** in the
same manifest (mixed global/actor references remain `actor_key_scope_unsupported`). The
reference is always scoped to the owning actor: the engine installs
`FOREIGN KEY (col, created_by_actor_id) REFERENCES parent(id, created_by_actor_id)`, so
a child can never reference another actor's parent even when plain ids collide, and the
service additionally requires the caller's own live parent (`422 foreign_key_unavailable`).
Removing a parent while the same actor still has live children is refused
(`409 foreign_key_in_use`); tombstone the children first, in the same atomic `batch`
(subscription + state creation and child-first removal are all-or-nothing). Cross-actor
children never block another actor. No app-specific table, route or enum is involved.

## Migration tooling and rehearsal boundary

`bun scripts/app-data-preflight.ts <target.json>` uses an explicitly supplied
`NSTACK_APP_DATA_INVENTORY_URL` and a READ ONLY transaction. Target fields are
workspace_id, app_npub, logical_table, schema, table and migration_id. It reports
catalogue facts, guard/emitter definitions, exact-content fingerprints and
structural blockers. Its bounded scan is at most 10,000 rows. It always reports
`migration_ready:false`: table shape cannot establish writer/ACL/client parity.
No historical timestamp, actor, version or signature is fabricated.

`adoptIdentityTable` is a **release-migration library**, never a request API.
It requires an already-approved empty compiled binding and exact identity-mapped
column and constraint equivalence, refuses unknown triggers/cascades and mixed
workspace sources, fences/rebinds transactionally, retains the old physical table
and seeds the existing journal from exact source images. Repeating the same
migration is idempotent. Existing synced/shared legacy tables with different
mappings, composite keys, triggers or receipts require their own reviewed release
migration; this helper does not authorize adopting them.

The isolated fixture tests interrupted/repeated in-place adoption, mismatched
constraint refusal, unchanged ID/revision/microsecond provenance, post-adoption
CRUD/query/sync, direct-writer denial and rolling back the adapter selection over
the unchanged canonical source. It is not a copy/reverse-replay rehearsal or an
actor-class parity certification for a real family.

Pins remain the named S1 pilot. Missing historical created_at on pins/receipts
remains unknown; the three legacy retry hashes, channel moves, reorder writers,
closed client enums, all actor/delegation classes, emitter consolidation and
rollback serializers remain explicit blockers. personal_wapps is not silently
substituted. Goals/native-v1 and rows-v1 are not migrated.

## Provenance-preserving release import

`importRows(tx, {workspace_id, app_npub, logical_table, migration_id}, images)`
(`src/app-data/import.ts`) is a release library for copied historical data, never a
request route. Run it on the provisioner (owner-role) connection in one transaction per
call (1-500 rows), parents before children. Each image supplies every declared column plus
the system fields `created_at`, `created_by_actor_id`, `row_version` (and `updated_at`,
`updated_by_actor_id` for MR); `container_id` is required for container tables, `deleted_at`
imports a tombstone, and `workspace_id` may only equal the target. Nothing is defaulted or
fabricated: a missing provenance field is refused (`missing_provenance:<field>`), actors
must exist and containers must be channels of the workspace. Values are inserted exactly
(microsecond timestamps, version line, tombstones), journalled through the normal emitter,
and later live writes continue under CAS from the imported `row_version`. Declarative
column rules (transitions, monotonic, server-owned) describe live writes and are not applied
to history; types, enums, bounds, constraints and foreign keys still are. The
`nstack_app.imports` ledger stores a digest per key: the same migration_id with identical
images is idempotent, any different image or other migration is `import_conflict`, and an
existing live row is `import_target_row_exists`; rows are never overwritten. Any rejection
rolls back the whole call. Counting, ordering, id/actor mapping and source reconciliation
remain the copy tooling's responsibility.

## Reproduction

Use a disposable PostgreSQL 16 container and fresh app_data_fixture database;
never point fixture environment variables at shared services. Load the published
example environment, override DB_HOST/PORT/USER/PASSWORD to the disposable DB,
and run `bun test ./tests/app-data.test.ts` with
`APP_DATA_FIXTURE_DATABASE_URL` (explicit local app_data_fixture URL).
The test installs schema and creates synthetic actors and test-only role logins.
Set `APP_DATA_CANDIDATE_URL` to a task-owned Docker API URL to execute the same
signed requests against the built image. `src/app-data/serve-candidate.ts` starts
the full router without implicitly running migrations or background services.

Build with the repository Dockerfile, record `docker inspect --format '{{.Image}}'`
before and after the suite, and require equality through schema evolution.
Remove task-owned containers and anonymous volumes after evidence capture. Keep
shared runtimes, installed data and other workers' devices/caches intact.

## Immutable read profiles

An approved manifest may declare `legacy_read_version` naming an older approved
version in the same workspace/application. Compatibility is verified at staging,
approval and request time: existing columns and policies must be identical; only
new columns/tables are allowed. `x-nstack-app-data-manifest-version` selects an
approved profile on every v5 HTTP operation. Omission uses the declared legacy
version, otherwise latest. Unknown versions fail; current ACLs and canonical CAS
always apply. Capabilities distinguish the exact selected `manifest_version` /
`manifest_sha256` from actual `storage_manifest_version` /
`storage_manifest_sha256`, with `read_profile.verified`. Rows, mutation receipts
and sync pages are projected; new tables are unavailable to old profiles. Cursors
are bound to storage and reader versions. See [the inbox rollout](resource-inbox-v2.md)
for the first application and recovery constraints. This creates no alternate
write authority and does not permit a manifest to claim a false storage identity.
