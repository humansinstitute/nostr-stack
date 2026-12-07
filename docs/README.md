# NStack documentation

Choose a path below. Current guides describe supported source behavior; they do
not establish that a particular running installation has activated it.

## Run NStack

- [Setup, requirements and recovery](nstack-setup.md): start here.
- [Launcher archives and removal](nstack-launcher.md)
- [Release and platform status](status.md)
- [Services and discovery](nstack-services.md) and [optional modules](nstack-modules.md)
- [Production deployment](prod-deploy.md), [CapRover](caprover-deploy.md)
- [Backups and restore](backup-and-restore.md), [storage migration](storage-migration.md)
- [Optional FIPS ingress](fips-ingress.md), [GRasp operations](grasp.md)

## Build an app

- [Integration guidance](../.agents/skills/building-with-nstack/SKILL.md): namespaces,
  identity, local replication and private storage.
- [OpenAPI source](../src/openapi.ts) and [shared types](../src/types.ts)
- [Core app installation](contract/core-app-installation-v1.md)
- [Instance connection](contract/instance-connection-v1.md)
- [Record sync design](design/sync_progress.md)
- [Encryption isolation](encryption-isolation.md)

The [contract directory](contract/) contains versioned specifications and
implementation notes. Read each document's status and activation gates; a filename
or version number alone is not an implementation guarantee. Flight Deck-specific
contracts describe compatibility integrations, not prerequisites for independent apps.

## Contribute

- [Development and validation](../CONTRIBUTING.md)
- [Security reporting and prevention](../SECURITY.md)
- [Branding and retained machine names](branding-compatibility.md)
- [Changelog](../CHANGELOG.md) and [license](../LICENSE)

## Proposals and historical context

[SBIPS](../SBIPS/) contains protocol drafts, not ratified standards.
[Design notes](design/) record design context; verify claims against source and
tests. Documents explicitly marked proposed, draft, historical, migration or
proof-of-concept are not current deployment instructions. For example,
[WApp feed proposal](contract/wapp-feed-v1-proposed.md) is distinct from its
[implemented T1 source API](contract/wapp-feed-t1-api.md).

Legacy integration and migration documents remain available for existing users.
Use the current setup guide for a new standalone installation. Operational run
reports and private deployment evidence belong in ignored local handoffs, never
in this public documentation tree.
