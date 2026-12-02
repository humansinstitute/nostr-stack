# Canonical resource inbox compatibility

The personal Deck/Home inbox remains part of `resource_view_state`. Existing URLs,
actor identity, ACLs, `expected_inbox_version`, response fields and viewer-only
outbox events are preserved. Dismissal never completes a task or lowers a read
watermark. Any newer source activity resurfaces a dismissal. Mark unread restores
it; a view at or beyond the explicit unread version clears that override.

## One authority

An unactivated workspace writes the typed row. An activated workspace writes only
its actor-keyed App Data row via `nstack_app.write_row`, with engine row-version CAS
in the caller's transaction. A concurrent insert or native update is reread in a
savepoint; a changed inbox token returns the current state as a 409. The typed fence
remains armed. Neither a missing manifest nor a failed grant permits a typed fallback.

The v5.3 release declaration is additive to v5.2:

- The existing `resource_view_states` enum stays thread/task/document. Files use
  the app-owned actor-keyed `file_resource_view_states` partition (enum `file`),
  with the same columns, policy and natural key. Each resource key has one store.
- Nullable bigint `inbox_dismissed_activity_version` and
  `inbox_unread_activity_version` default to absent.
- Integer `inbox_version` defaults to zero.

Manifest checksum: `a1372dc90a9ed00d504ca2f10c523891851beab08f3e412bf9bdfad08464c2bf`.
The original activation pin stays intact; the adapter verifies it and the latest
approved declaration on each request. Existing IDs, owners, watermarks, versions,
imports and history are retained. Startup does not approve a manifest or change
workspace authority. Before approval old watermark operations remain supported;
inbox writes fail closed with `inbox_manifest_upgrade_required` internally.

Native App Data writers use row-version CAS and must preserve unrelated inbox
fields, increment `inbox_version` for inbox changes, and never lower the viewed
watermark. Existing watermark-only native clients remain compatible. Adapter
writes emit the existing viewer-only event and the generic engine journal. As in
the prior compatibility contract, direct native writes converge for typed clients
at their next hydration; they do not synthesize typed SSE events.

## File activity and access

Files use their canonical file UUID, with no local-only inbox state. Activity is
`file.row_version + sum(file_comment.row_version)`, including soft-deleted comments.
It advances for content replacement, metadata/move/archive changes and comment
creation/edit/resolution/deletion. It creates no new activity counter or file
history. File reads, mark-viewed, bulk and inbox mutations require current
`file.read` or `channel.read` on the source channel. Deleted/archived files are absent.
Hydration, write replies and viewer-only outbox events use the same projection.
File/comment events invalidate source activity; clients refresh their canonical
view-state projection and compare activity against the stored dismissal version.

The file activity policy treats all file activity as attention, like threads;
mention filtering remains the existing mention policy. Other users' state and
underlying file records are unchanged by inbox operations. Files appear under
generic authority only when the approved, verified file partition is available.

## Backward-compatible read profiles

Manifest 2 declares `legacy_read_version: 1`. On all App Data v5 HTTP operations,
new clients send `x-nstack-app-data-manifest-version: 2`, including retries and
cursor recovery. Omission selects the declared legacy profile, or latest when
none is declared. An unknown/unapproved version fails explicitly. Direct native
service callers without a transport profile retain latest-schema behavior.

`capabilities.manifest_version` and `manifest_sha256` describe the exact immutable
approved **read profile**, so old Mac manifest1 checks still match
`2aa33c758776e0cbf3c77a102ea17495b07646085f37901ce30e0a67aec9fe91`.
`storage_manifest_version` / `storage_manifest_sha256` expose actual canonical
storage identity; `read_profile.verified` reports successful compatibility checks.
The server verifies current bindings against storage and permits only additive
new columns/tables: every old column definition and policy must remain identical.
Unsafe enum/type/constraint reinterpretation is refused. This reusable mechanism
also supports an independent inventory app adding fulfillment columns/tables.

Legacy query/read/mutation/replay/sync images contain only the old columns and
old tables. File rows are never placed in the old table. Query and sync cursors
are bound to profile and storage versions; switching profiles requires reset.
Sync filters tables before pagination and advances over the canonical journal
head when exhausted, including when only hidden-table writes occurred. Snapshot
and delta authorization always use current membership and policy. Old writes
validate against their selected schema, preserve new columns and use the same
canonical row CAS. No second data store, sync authority or typed fallback exists.
Generic SSE remains invalidation hints without row images; clients recover through
profile-bound sync. The unified typed resource-view-state event remains viewer-only;
old typed parsers safely skip unknown file types. New clients refresh file state on
existing file/comment hints. Client publication and live migration remain held
until old Mac/Android protocol checks and new client end-to-end checks pass.

## Reviewed rollout

1. Keep client publication held. Record the running container image ID, current
   source commit, health, current authority pin, manifest version/checksum and
   canonical row count/digest. Take the normal database backup before approval.
2. Obtain explicit approval for the exact platform container replacement and
   additive App Data manifest approval. A source build is not runtime approval.
3. Replace only the intended NStack API container with the immutable reviewed
   image using its existing Compose configuration, environment, mounts and network.
   Do not restart Postgres, storage, Autopilot, friends or other installations.
4. Verify ordinary HTTP and configured FIPS health and exact build identity.
5. As the authorized workspace manager, stage the `.manifest` object from
   `src/installation/ambulando-app-data.release.v5.3.json` through the existing
   App Data manifest endpoint with the actual `expected_manifest_version`.
   Review returned checksum, then approve that exact version through the existing
   approval endpoint. Use broker signing; never export installation credentials.
6. Read back authority (same original pin), active binding, approved checksum,
   row identities/owners/watermarks and retained history. Verify actor isolation,
   dismiss/reload/restore/unread, stale CAS, newer task/file/comment resurfacing,
   denied-channel access and viewer-only events against the intended live target.
7. Release clients only after their real end-to-end checks pass. Source suites and
   isolated runtime checks do not establish that live clients work.

## Recovery

Before manifest approval, the prior immutable runtime image can be restored with
the same configuration; no authority change has occurred. Keep writes paused
while diagnosing a failed activation. After approval, do not roll back to a build
that lacks canonical inbox support: it would hide stored state or refuse writes.
Prefer rolling forward with the additive columns and the same authority. An
emergency database restore requires explicit approval, a consistent pre-change
backup and an accounting of writes since the backup; never deactivate authority,
drop columns, delete inbox rows or copy into the typed table as an ad hoc rollback.

## Unified hydration examples

The read-profile header applies to **App Data v5 only**. Both typed and activated
workspaces use the same authenticated v4 projection for UI hydration, with no
profile header and no direct partition read required:

```http
GET /api/v4/flightdeck-pg/workspaces/{workspace}/resource-view-states?resource_type=file
PUT /api/v4/flightdeck-pg/workspaces/{workspace}/resource-view-states/file/{file}/inbox
```

An illustrative state (UUIDs omitted here) has this shape:

```json
{"resource_type":"file","resource_id":"<canonical-file-uuid>","scope_id":"<scope-uuid>","channel_id":"<channel-uuid>","activity_version":4,"viewed_activity_version":2,"attention_activity_version":4,"attention_unread":true,"inbox_version":1,"inbox_dismissed_activity_version":2,"inbox_unread_activity_version":null,"inbox_dismissed":false,"inbox_unread":true,"row_version":2}
```

The PUT body `{"expected_inbox_version":1,"unread":true}` restores and marks
unread. `{"expected_inbox_version":1,"dismissed_activity_version":null}` only
restores. Omission preserves dismissal; null clears it. A stale token returns
`409 inbox_version_conflict` with the current `state`; an ahead activity version
returns `409 activity_version_ahead`. The response and viewer-only
`flightdeck_pg.resource_view_state.updated` event carry the same projection.
Clients require an actual served state before offering a control; they must not
synthesize local file authority when a workspace has no file partition yet.

A profile2 capability response includes:

```json
{"manifest_version":"2","manifest_sha256":"a1372dc90a9ed00d504ca2f10c523891851beab08f3e412bf9bdfad08464c2bf","storage_manifest_version":"2","storage_manifest_sha256":"a1372dc90a9ed00d504ca2f10c523891851beab08f3e412bf9bdfad08464c2bf","read_profile":{"version":"2","verified":true,"selection":"x-nstack-app-data-manifest-version"}}
```

Without the header, `manifest_version` is `"1"`, `manifest_sha256` is the exact
approved v1 digest, and the storage identity still reports version2. These are
protocol examples; they do not establish that any live workspace was upgraded.
The earlier experimental file-in-legacy-table declaration/digest is superseded.

## Discovery before approval

Start with an **unversioned** v5 capabilities request. On an old runtime, missing
`manifest_read_profiles_v1` / storage-profile fields means continue the established
legacy generic path. On this runtime before approval, it reports selected1 and
storage1; an explicit header2 request returns `409` with
`{"code":"unsupported_read_profile"}`. Continue profile1 reads/watermark writes,
keep file/new inbox controls unavailable and retry discovery after the rollout.
This changes the read profile, never the canonical authority or to a typed fallback.

After the same unversioned discovery reports verified profile1/storage2 and
`manifest_read_profiles_v1`, probe capabilities with header2, verify the exact
approved v2 schema/digest and binding, then use header2 consistently on v5 requests.
A 409 during opt-in means rediscover; do not silently select latest. A revoked or
unverified binding holds the family. Unified v4 hydration/inbox calls do not use
the header; file viewed writes and bulk mark-viewed also use those existing routes.
