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

## Activation (operator, one transaction, one-way)

Order:

1. Install and approve the app's release manifest (`registration`, `manifest`, `manifest/approve`).
   The release manifest checksum is the digest NStack reports from `/capabilities`
   (`2aa33c75…fe91` for the pinned Ambulando v5.2 release).
2. Import typed rows with provenance through `importRows` (release operation). A copy that left the
   family out of the typed copy (`excludeTables`) imports nothing here and activates over an
   empty typed table.
3. `NSTACK_FAMILY_ACTIVATION_URL=… bun scripts/generic-family-activate.ts --workspace <uuid> --app-npub <npub> --manifest-checksum <sha256> --activated-by <who> [--dry-run] [--seed-missing-rollouts]`
   run in the service's environment against the platform (legacy) connection. It locks the typed
   table briefly, verifies manifest and binding, requires the legacy role to hold `SELECT` on the
   compiled table and `EXECUTE` on `nstack_app.write_row`, requires every typed row to be covered
   by an equal-or-newer App Data watermark (`typed_rows_not_imported` otherwise), retires typed
   sync rows, then records authority (arming the fence). `--dry-run` reports and rolls back.
4. Only then may clients use the generic path. Native clients keep routing from `/capabilities`
   and must never switch back to typed writes on an error.

Re-running with the same arguments reports `already_active`. There is no deactivation: reverting
means a reviewed export of the App Data rows back to the typed table.

## Known limits

- Writes that arrive through the v5 routes emit no typed outbox event, so a **typed** client on
  another device converges on its next list rather than by SSE. Adapter-originated writes still
  emit the existing `flightdeck_pg.resource_view_state.updated` event.
- Baselining a new viewer writes one App Data row per visible resource in the request transaction
  (500 rows per statement). First request for a viewer of a very large workspace is slower than the
  typed bulk insert.
- The legacy platform connection must be able to read the compiled table and execute
  `nstack_app.write_row`. This holds for the existing privileged connection; a least-privilege
  platform role needs an explicit grant (activation refuses with `legacy_role_lacks_privilege`).
- `flightdeck_pg_family_authority` is a destination-owned operational record. It must not be copied
  between workspaces (workspace copy policy: exclude).
- Engine fix required by this family: an actor-keyed table whose `unique` list already names
  `created_by_actor_id` (as the release manifest does) failed to compile (`42701`); the compiled
  `UNIQUE` now lists the owner column once.
- The record-sync function fingerprint in `scripts/verify-additive-record-access.sql` changed with
  `flightdeck_pg_record_emit`.
