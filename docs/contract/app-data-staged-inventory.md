# App Data staged manifest inventory

Approved reads cannot identify pending versions. App DB rows, organization
records, napplet releases and storage metadata have separate authority and
cannot establish the App Data version sequence. A payroll release tool can
check whether its proposed checksum is already queued. An independent
document editor's migration dashboard can show administrators pending
upgrades. Both use the same read without installing schemas or granting access.

Sign the exact URL and query with NIP-98 using the acting identity.

    GET /api/v5/workspaces/{workspaceId}/apps/{appNpub}/manifests?status=staged&limit=50

This requires typed workspace membership, workspace.manage, an enabled app
and an App Data registration on every page. App signing alone is insufficient.
Core workspaces keep their exact installation flow. Denials return neutral
404. The approved read profile header does not select inventory.

Use status=staged exactly once. Optional limit is 1 through 100 (default 50).
Continue with both after_version (positive int32) and snapshot (64 lowercase
hex digits). Use decimal integers without leading zeros. Unknown, duplicate
or malformed parameters return 400.

- approved_head and all_head are the highest approved and highest stored
  versions respectively. Zero means absent.
- staged contains only manifest_version and checksum in ascending order.
  NStack checks the stored version and canonical manifest SHA-256 for both
  heads and every returned entry. Stop on 409 manifest_identity_mismatch.
- When next_after_version is null the scan is complete. Otherwise pass
  that number as after_version with the same snapshot. The token binds
  workspace, app and both heads. It conveys no authority.

The transaction shares the stage and approval lock. Stages append immutable
versions and approvals advance in order. A change to either head invalidates
continuations with 409 manifest_snapshot_changed. Discard accumulated pages
and restart without either continuation parameter.

This read reserves nothing. Use all_head as expected_manifest_version only
when intentionally staging a consecutive addition. Handle write conflicts by
reading again. Identical retries still replay and divergent reuse still fails.
