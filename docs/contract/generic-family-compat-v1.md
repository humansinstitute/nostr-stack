# Generic family compatibility gate v1

Scope: the single typed family whose authority may move to App Data, `resource_view_state`
(per-viewer `viewed_activity_version` watermark). Every other typed family is untouched. The
family list is closed in the schema (`CHECK (family IN ('resource_view_state'))`); adding a
family is an explicit migration, not configuration.

The app owns the table (`resource_view_states`, in its approved manifest). NStack adds no
app-specific route or table: the engine stays generic, and this module is only the bridge that
lets the existing typed API and internal consumers keep working over the one canonical store.

## Authority

A workspace is generic-authoritative for the family only when `flightdeck_pg_family_authority`
holds `(workspace_id, 'resource_view_state')`. The row is written by the operator activation
(below), never by a request, a client hint or the existence of a table. On **every** use the
record is re-verified against live state:

- the `nstack_app.bindings` row exists, is `active`, `key_scope=actor`, profile `MR`, and its
  guard/capture triggers are the engine's (`verifyBinding`);
- the manifest version and checksum recorded at activation are still an **approved** manifest
  of that app in that workspace;
- the latest approved manifest still declares the table the adapter relies on (actor-keyed,
  owner-only, immutable `resource_type`/`resource_id`, `viewed_activity_version` bigint
  `monotonic: increase`, natural key unique per actor).

If any check fails the answer is a neutral `503 generic_family_unavailable`. Nothing is written
and **there is no typed fallback**: that would create a second writable store. A workspace
without a record runs the original typed code and SQL unchanged (Home).

## What the typed API does under generic authority

URLs, payloads, counters (`activity_version`, `attention_*`, `mention_*`), error codes and
outbox events are unchanged.

| Path | Generic authority |
|---|---|
| `GET resource-view-states` | LEFT JOIN of the viewer's App Data rows (`row_version` as int) instead of the typed table. Resource-derived fields still come from the resource. |
| first-request baseline | The rollout marker stays in `flightdeck_pg_resource_view_state_rollouts` (a marker, not a watermark). Missing watermarks are written as App Data rows at the current `activity_version`; rows a native client already wrote are never overwritten. |
| `PUT` / bulk `mark-viewed` / author self-mark (`advanceActivity`: message, task, comment, doc create/edit) | `markFlightDeckPgResourceViewed` writes the App Data row **in the caller's transaction** with `nstack_app.write_row`: `max(existing, supplied)`, CAS on `row_version`, idempotent (`changed:false`). A rolled-back message/task/comment takes its watermark with it. |
| item move (`moveFlightDeckPgTask` / `moveFlightDeckPgDoc`) | The typed row update is skipped for the workspace; every viewer's App Data row follows the new scope/channel. |
| notification born-read decision (`projector.viewedVersion`) | Reads the App Data watermark. |
| inbox derived-read (`subject_viewed`) | The typed trigger fired by watermark advance is shared as `flightdeck_pg_notification_subject_viewed`; the adapter calls it after its own writes, and `sweepRecipient` (run before every inbox read) folds in watermarks a native client wrote. |
| typed record sync (`resource_view_state` family) | `flightdeck_pg_record_emit` is silent for the family in that workspace (deletes still pass). Activation retires existing typed sync rows. The App Data stream is the only one. |
| native App Data write (`/api/v5/.../tables/resource_view_states` or `file_resource_view_states`: row write or batch) | After the App Data transaction commits, the platform emits the existing typed `flightdeck_pg.resource_view_state.updated` event for each committed row (see below). |

Row ids for adapter-created rows use the same derivation native clients use
(`sha256(["resource_view_state",type,resource_id])`, uuid-shaped), so one natural key never gets
two ids. A lost insert race with a native client is retried as an update in a savepoint.

## One writable store

Once the record exists the typed table is inert history:

- `fd_resource_view_state_fence` (BEFORE INSERT OR UPDATE) rejects any typed write that changes a
  watermark, scope/channel, identity or timestamps (`generic_authoritative_family`, SQLSTATE
  55000). Old code paths and direct SQL cannot split the store. Derived-projection refreshes by
  the attention triggers and cascade deletes remain legal.
- Nothing reads the typed table in that workspace. It is retained (not deleted) so activation
  is auditable.
- Writers that are neither the engine nor the adapter cannot write the compiled table: the engine
  guard requires the engine's owner role, and the restricted runtime role has `SELECT` only.

## Personal Deck inbox state

The additive [canonical inbox contract](resource-inbox-v2.md) extends the approved
App Data declaration with actor-private inbox columns and the file resource type.
After explicit manifest approval, typed compatibility routes use the canonical
App Data row through engine CAS, preserving one authority. Older manifests retain
watermark compatibility and refuse inbox writes until upgraded. Startup never
approves this evolution. The typed fence and activation checks continue to prevent
state being stranded or forked.

## Legacy connection privileges (least privilege, no owner impersonation)

The adapter runs on the platform connection inside the request transaction. It needs **no superuser,
no `BYPASSRLS` and no membership in the engine roles**, only these exact grants, issued once by
a role that may grant them (the engine owner or a superuser) to the platform role `<legacy>`:

```sql
GRANT SELECT ON flightdeck_pg_family_authority TO <legacy>;
GRANT USAGE ON SCHEMA nstack_app, <app_schema> TO <legacy>;
GRANT SELECT ON nstack_app.bindings, nstack_app.manifests TO <legacy>;          -- activation also reads nstack_app.imports
GRANT SELECT ON <app_schema>.resource_view_states TO <legacy>;
GRANT EXECUTE ON FUNCTION nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean) TO <legacy>;
```

`write_row` is the engine's own SECURITY DEFINER writer, so the guard still sees the engine owner;
the platform role cannot `INSERT/UPDATE/DELETE` the compiled table, cannot call any other engine
function (`save_receipt`, `lock_authority`, …) and no session flag authorizes a write. No row lock is
taken (that would need `UPDATE`): the engine's compare-and-swap arbitrates and a lost race
(unique violation or CAS conflict) is retried from a fresh read inside a savepoint. The test suite
runs the adapter under such a role and proves the refusals.

## Activation (operator, one transaction, one-way)

Order:

1. Install and approve the app's release manifest (`registration`, `manifest`, `manifest/approve`)
   on an engine that includes the actor-key unique fix. The release manifest checksum is the digest
   NStack reports from `/capabilities` (`2aa33c75…fe91` for the pinned Ambulando v5.2 release).
2. Import the typed rows with provenance through `importRows` (release operation, owner connection).
3. `NSTACK_FAMILY_ACTIVATION_URL=… bun scripts/generic-family-activate.ts --workspace <uuid> --app-npub <npub> --manifest-checksum <sha256> --expect-imported-rows <n> --activated-by <who> [--dry-run] [--retire-typed-rows] [--seed-missing-rollouts]`
   (run in the service's environment against the platform connection) in one transaction:
   - verifies the manifest checksum, binding and manifest shape, and the grants above;
   - **parity**: `--expect-imported-rows` is required and must equal the `nstack_app.imports` ledger
     for this workspace/table, every ledgered key must still be a live row, and every typed row must be
     covered by an equal-or-newer App Data watermark. A copy that *excluded* the family leaves the
     typed table empty; that is **not** accepted as proof. State the source count (or `0` for a family
     that truly had no rows) and the ledger must agree;
   - retires typed sync rows; with `--retire-typed-rows` also deletes the typed rows, atomically and
     only after parity (otherwise they are kept as inert audit history);
   - records authority, which arms the fence. `--dry-run` runs everything and rolls back.
4. Only then may clients use the generic path. Native clients keep routing from `/capabilities` and
   must never switch back to typed writes on an error.

Re-running with the same arguments reports `already_active`. There is no deactivation: reverting
means a reviewed export of the App Data rows back to the typed table.

## Installer and restart safety

`ensureRuntimeSchema` and the bootstrap SQL only `CREATE ... IF NOT EXISTS`/`CREATE OR REPLACE` the
authority table, fence function and trigger and never write or delete authority rows. A test re-runs
the whole bootstrap and `ensureRuntimeSchema` on an activated workspace and asserts the authority
row, the armed fence, typed-sync silence and every typed and App Data row are unchanged.

## Derived notification state: convergence bound

Typed-originated marks mark the covered inbox items read in the same transaction (the shared
`flightdeck_pg_notification_subject_viewed`). A watermark written through the v5 routes fires no
platform trigger, so it is folded in by `sweepRecipient`, which runs before every inbox read: list,
changes, item read, counts, patch/bulk mutation and alert delivery for that recipient. The bound is
therefore "no later than the recipient's next inbox read or alert dispatch"; between the native write
and that read the item still shows unread. Born-read decisions for newly projected items read the App
Data watermark directly. Tests cover both paths.

## Live updates for native writes

Native clients (Android, Mac) read, mark read and mark unread by writing their own row through the v5
routes. Their other devices learn about it from the same viewer-private event the typed routes emit,
`flightdeck_pg.resource_view_state.updated`, with the same payload, serializer and projection
(`src/services/generic-view-state-events.ts`). The App Data engine only reports committed rows to a
registered platform observer (`onCommittedRows`); it has no Flight Deck knowledge. An event is emitted only when:

- the workspace has an activation record whose app is the writing app, and the table is the family's
  table (`resource_view_states`, or `file_resource_view_states` once approved) with a matching resource type;
- the row is the writer's own live row (not a device, delete, receipt replay or conflict);
- the named resource exists and the viewer may still read it (the typed PUT's checks: channel/task/doc
  read, file storage read, bot thread participation). Otherwise nothing is emitted, so no activity leaks;
- the stored row still has the committed `row_version` and no event exists for that viewer, resource and
  row version (so superseded images and duplicates are never announced).

Scope, channel and activity come from the live resource, never from client-written columns. Delivery is
viewer-only (`payload.viewer_actor_id`). The App Data runtime role cannot write platform tables, so the
event is written post-commit on the platform connection: at most once. If the process stops between the
commit and the event, the other device converges on its next list or foreground catch-up.

## Known limits

- Native-write events are post-commit and at most once (above); adapter-originated writes emit inside
  their own transaction as before. Deleting a view-state row through v5 emits nothing: the typed
  contract has no view-state delete event.
- The convergence bound above is a lag, not a guarantee of immediacy, for native-originated marks.
- Baselining a new viewer writes one App Data row per visible resource in the request transaction
  (500 rows per statement). First request for a viewer of a very large workspace is slower than the
  typed bulk insert.
- The platform role must hold the exact grants listed above; activation refuses with
  `legacy_role_lacks_privilege`, and if the grants are later revoked the family reads as unavailable (503, reason `platform_role_privilege`).
- `flightdeck_pg_family_authority` is a destination-owned operational record. It must not be copied
  between workspaces (workspace copy policy: exclude).
- Engine fix required by this family: an actor-keyed table whose `unique` list already names
  `created_by_actor_id` (as the release manifest does) failed to compile (`42701`); the compiled
  `UNIQUE` now lists the owner column once.
- The record-sync function fingerprint in `scripts/verify-additive-record-access.sql` changed with
  `flightdeck_pg_record_emit`.
