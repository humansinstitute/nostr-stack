# Release and platform status

Status checked on 2026-12-07. The source package version is `0.2.0`; that is
separate from the experimental launcher release series.

The latest published launcher preview is
[rc.7](https://github.com/humansinstitute/nostr-stack/releases/tag/nstack-setup-v0.1.0-rc.7),
published 2026-12-02 and marked prerelease. It bundles SeaweedFS. rc.6 bundled
MinIO; existing MinIO installations require the documented migration planning.

| Path / platform | Status and limits |
| --- | --- |
| Git clone with host Bun 1.4.4 and Docker Compose | Current setup path; see resource and Docker caveats in the setup guide. |
| Launcher: macOS Apple Silicon | Experimental preview archive. |
| Launcher: Linux arm64, glibc | Experimental preview; Linux validation is container-based. |
| Other architectures / Windows | No supported launcher archive claimed here. |
| Existing deployments | Source changes do not establish live activation or migrate data. |

See [launcher verification and caveats](nstack-launcher.md),
[setup and recovery](nstack-setup.md) and [module gates](nstack-modules.md).
These statements are release/source facts, not a new claim of fresh-install,
hosted CI, remote device or production validation. There is no stable-release or
security-support promise. Check release notes before adopting a preview.
