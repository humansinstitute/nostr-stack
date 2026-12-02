# Controlled composite revision snapshots v1

This opt-in capability captures one currently readable parent and **all retained
children**, including soft-deleted roots and cascade replies, at one finite
repeatable-read boundary. It returns revisions, identities and tombstone flags.
Apps own provider selection, reducers, compatibility token interpretation and
private state. The engine has no discussion, inbox, activity-counter or sum rule.

Source implementation and disposable Postgres tests are not runtime activation
or client acceptance. No default catalogue is installed. Existing typed routes,
manifests, checksums, rows, identifiers, history and authority fences remain intact.

## App contract

An app adds selections to a **new** staged and manager-approved App Data manifest:

```json
{
  "source_providers": {
    "discussion": {
      "provider_id": "approved-discussion-revisions",
      "provider_version": 1,
      "checksum": "<exact installation descriptor sha256>"
    }
  }
}
```

This is an optional additional manifest field, alongside the existing required
fields. A selection cannot contain physical relation names, SQL, joins, URLs,
functions, predicates, projections, reducers or credentials. Existing selections
cannot be removed or reinterpreted by additive evolution. New aliases may select
new approved entries. Old manifests and their hashes remain unchanged.

`POST /api/v5/workspaces/{workspaceId}/apps/{appNpub}/sources/{alias}/snapshot`
requires normal NIP-98 authentication, including the exact POST body hash. Select
the approved manifest with `x-nstack-app-data-manifest-version`. Headerless calls
retain the existing `legacy_read_version`/latest selection rule. An old profile
without the alias returns neutral `404 unavailable`; it never borrows a new
profile's providers. Unknown profiles fail `409 unsupported_read_profile`.

```json
{"parent_id":"<uuid>","limit":100}
```

`limit` is 1–200, default 200. The response is:

```json
{
  "head":"<opaque capture nonce>",
  "rows":[
    {"source_role":"parent","source_id":"<uuid>","parent_id":"<uuid>","revision":"7","deleted":false},
    {"source_role":"child","source_id":"<uuid>","parent_id":"<uuid>","revision":"3","deleted":true}
  ],
  "after":"<opaque page ticket or null>",
  "complete":false,
  "completeness":"complete_retained",
  "recovery":"full_recapture"
}
```

The parent is first, followed by children in canonical identity order. Identity
includes `source_role`; parent/child UUID equality does not collapse the rows.
Revisions are exact positive decimal strings, never JavaScript numbers. A client
may reduce them using bigint when its own compatibility contract requires that.
The server does not expose or compute that reduction.

Continue with the same parent, alias and selected profile, supplying `after` and
an optional limit. Tickets bind actor, app, workspace, provider checksum, resolved
profile version, parent and page offset. Headerless and explicit calls selecting
the same actual profile interoperate. A changed selected profile cannot reuse
the ticket. Retrying the same ticket returns the same captured rows while access
remains valid. `complete` means this is the final page of an already fully
materialized capture; earlier pages are not permission to claim full recovery.

`head` is a random capture nonce. It has no ordering, journal, delta, replay or
catch-up semantics. Events are invalidation hints; cold start, reconnect,
invalidation, expiry and process restart require bounded full recapture for every
provider. There is no delta endpoint. Clients must keep incomplete replacement
captures separate and replace their local composite atomically after completion.

## Current authorization and limits

Every page rechecks current app enablement/approved declaration, signer workspace
membership and the existing `authorizeFlightDeckPgStorageRead` evaluator using
the workspace's routing identity. Its existing entity read OR channel.read rule
is reused without app-defined permission alternatives. Parent deleted/archived,
channel archived, scope archived or inconsistent placement is unavailable. The
parent's channel/scope placement must match the captured scope. No child history
is disclosed for a missing or denied parent. A second current check occurs after
capture and before the first page is released. Authorization is current at the
check; subsequent revocation does not erase a page already delivered.

Captures use separate, process-local bounded materialization; source credentials
cannot write that store. There is no source DML or source adoption. Restart loses
captures and requires reset. The App Data configured row/byte ceilings apply,
including the parent: defaults 2,000 rows / 8,000,000 bytes; hard maxima 10,000 /
8,388,608. Captures expire after at most one hour. Under admission pressure, the oldest
completed captures for the same actor/app/workspace may be evicted earlier,
including across read profiles. Incomplete captures and captures with a page
read in progress are not reclaimed for admission; other readers are never
evicted to fund it. Resident completed tickets remain replayable; evicted
tickets require full recapture (`409 reset_required`). There are at most 16 captures per
actor/app/workspace and 128 total, with a 128,000,000-byte aggregate serialized
reservation/storage budget. Pending captures reserve their full configured byte
ceiling before awaiting I/O. This bounds serialized payloads, not allocator or
database memory overhead. Pages contain at most 200 small revision-only rows.

No partial capture is advertised exact on overflow. `413 snapshot_limit` and
`429 snapshot_quota` disclose no partial rows. Expired/unknown tickets return
`409 reset_required`. Moved scope or changed retention epoch returns
`409 access_changed`; missing/denied parents return neutral `404 unavailable`.
Schema drift returns `409 schema_changed`. Physical purge or missing/altered
witness returns `409 retention_incomplete`. Responses use private, no-store
caching. This POST is classified as a read at the hosting write boundary.

## Trusted installation boundary

`NSTACK_SOURCE_CATALOGUE_PATH` names an installation-controlled JSON package
(at most 1 MB / 64 entries), each `{descriptor,checksum}`. It is read at requests
so app declarations can evolve without an image replacement. Apps cannot upload
or edit it. The closed descriptor grammar is defined in
`src/source-snapshots/descriptor.ts`. It permits exactly one parent relation and
one child relation, fixed identity/workspace/parent/revision/lifecycle columns,
an immutable schema fingerprint, and an approved evaluator identity/fingerprint
with an existing supported entity argument. No projection widening is supported.

Actual Postgres catalogue checks require ordinary non-RLS source tables, matching
UUID/revision/timestamp column types/nullability, unique identities, real
workspace/parent foreign-key correspondence and the evaluator's canonical
channel/scope foreign keys. Retained reads require a valid nonpartial simple
index beginning `(workspace,parent,child_identity)`. Source columns, constraints
and preexisting triggers/functions form the schema fingerprint. Exact verified
installation triggers are excluded; similarly named unrelated triggers are not.
Both relations acquire read locks before catalogue checks and projection reads.

Evaluator identity hashes the existing storage-read, authorization and source
service code. A changed evaluator requires installation review, not an app
plugin. A schema fingerprint is necessary but does not replace catalogue checks.
Unsupported schemas/evaluators fail closed. The file and document descriptors
in tests are compatibility fixtures; there is no platform default vocabulary or
per-provider resolver branch.

## Retention installation and operational gate

The baseline is **retained_at_install**, not an assertion about lifetime history.
Source revisions already physically removed before installation are unknowable.
The installation transaction locks parent/child writes, establishes an immutable
provider ID/version-to-checksum binding and epoch, adds generic retention
triggers, and creates a retained-parent index only if needed. Lock timeout is two
seconds and statement timeout ten seconds; a required index build refuses more
than 100,000 retained input rows. Failure rolls back the complete installation.
Existing suitable indexes are reused and no index is dropped.

A single installation-owned trigger records affected parent identities on
physical child or parent deletion (including FK cascades), workspace/parent
reassignment or identity mutation. It writes only dedicated retention metadata.
TRUNCATE is denied because it bypasses row-delete triggers. Invalidations commit
with source mutations and are read in the capture's same MVCC cut. Any recorded
invalidation makes that parent incomplete. Reinstallation cannot clear it,
change the baseline or repair drift silently. A rebaseline/token migration needs
separate review; no reset/uninstall API is supplied. Parent moves/archive are
also checked through current canonical placement/lifecycle on every page.

The generic trigger's exact body, owner, security-definer status, fixed search
path, PUBLIC execute denial, event types, enabled state and arguments are
verified. Existing installation drift is rejected before any replacement. There
is no startup migration hook and no automatic legacy activation.

Provision a separate non-owning `nstack_source_reader` login and set
`NSTACK_SOURCE_READER_URL`. Its grants are exact source projection columns plus
existing authorization/manifest/witness reads. Runtime rejects role membership,
elevation, source/witness writes, schema/database/temp creation, extra readable
source columns and publicly executable non-trigger security-definer escapes.
PUBLIC privileges are inherited in Postgres: unsafe installations require a
separately reviewed hardening/isolation plan. The installer never revokes global
PUBLIC privileges to activate the feature. Do not point it at shared production
as an implicit setup operation.

The explicit operator CLI uses `NSTACK_SOURCE_INSTALL_URL` and the trusted
catalogue. `bun scripts/source-snapshot-install.ts --check` inspects without
mutating; `--apply` installs approved entries transactionally; `--grant-reader`
grants reads to the already provisioned role. It never creates credentials. Role
creation, privilege hardening, schema fingerprint approval, deployment and
activation remain separate actions. Do not roll back source by deleting witness
metadata or dropping retained history.

Prepare a review package with an app/package-owned `{alias:descriptor}` template,
including 64-character fingerprint placeholders, an explicit read-only target
connection in `NSTACK_SOURCE_INSPECT_URL`, and
`bun scripts/source-snapshot-package.ts <template.json>`. It emits `catalogue`
and `source_providers` sections plus provenance. Fingerprints come from actual
target catalogue inspection and candidate evaluator source code; this does not
certify the target's running binary. Existing installed identities are reused
exactly, and schema/version drift is rejected. Review the output before supplying
its catalogue section to installation or its selections to a future app manifest.

## Validation boundary

Unit tests cover grammar, old manifest checksums, immutable page state, bounds,
expiry, permission changes and bigint reduction. The explicit
`SOURCE_SNAPSHOT_FIXTURE_URL` suite resets only a dedicated loopback
`app_data_fixture_source_snapshot` database. It exercises real canonical source
tables, actual source ACLs, cascades, SQL parity, role denials, MVCC, witness
integrity, real manifest approval and authenticated HTTP calls. Its deterministic
fixture signing identities are disposable, never owner credentials.

Two independent apps evolve selections and private schema in the same workspace
using one in-process source server. A standalone unchanged-image proof, shared
runtime rebuild/smoke, approved live manifest installation and real device/client
acceptance are separate supervisor-owned release gates. Passing source tests
does not satisfy them.
