# Native Forgejo authorization migration (historical integration)

This guide applies to existing Forgejo installations. Fresh NStack source uses
GRasp for private Git; see [current Git operations](grasp.md). Do not apply this
migration to a new setup or infer that source changes activated a running service.

## Inventory and pause old writers

Inventory provider instances, ingress, scheduled jobs, membership reconcilers and
managed launchers. Record exact versions and configuration privately. Disable old
writers before changing authentication so a retired reconciler cannot restore
obsolete permissions. Do not stop unrelated shared services.

## Back up and map identities privately

Take verified database, volume and configuration backups. Export native account
IDs, external login subjects, organization/team membership and repository grants
through supported read-only tools. Keep these exports and account correlations
in ignored operator evidence, never public documentation.

Use immutable identity subjects, not display names, to match existing accounts.
Verify each previous subject still resolves to the same native account ID. Preserve
existing mappings through actor deletion and later registration. Authentication
migration must not import permissions, create duplicate users or transfer ownership.
Never edit provider SQL to manufacture an identity or permission mapping.

## Apply authentication configuration

Use the provider's supported configuration and APIs. Keep Nostr authentication
separate from native repository authorization. Remove obsolete OIDC/proxy routes
only after inventory and backup; retain rollback configuration privately. Avoid
publishing resolved Compose environments, credentials or identity exports.

## Recover an explicitly approved grant

If an existing account needs a missing native grant, obtain the owner's exact
account/repository/role approval. Preview the change, use a supported native API,
and read it back. Do not elevate all users or reconstruct roles from display names.
Record approval and results in private operational evidence.

## Verify and roll back

Verify existing-account sign-in, stable account mapping, authorized read/write,
denied access and the actual intended client runtime. Confirm old writers remain
stopped. Source tests or a synthetic account alone do not prove real-client rollout.
If verification fails, restore the backed-up configuration and data using the
installation's reviewed rollback procedure. Retire old volumes or jobs only after
owner acceptance and the agreed backup retention period.
