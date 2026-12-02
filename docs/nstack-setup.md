# Start a fresh NStack

Use the [rc.7 SeaweedFS experimental preview](https://github.com/humansinstitute/nostr-stack/releases/tag/nstack-setup-v0.1.0-rc.7).
Read its validation limits and follow the
[checksum and extraction instructions](nstack-launcher.md), then run:

```sh
./nstack verify
./nstack setup my-installation
./nstack recovery my-installation
```

Docker Desktop on macOS Apple Silicon, or Docker Engine with a recent Compose v2
plugin on Linux arm64 (glibc), must already be running. The packaged runtime needs
no host Bun, Node or Git. A Nostr signer is needed to claim administration.
Allow several minutes for the first build, working network access and substantial
Docker disk space. SeaweedFS has a 2 GiB memory limit and a two-CPU limit; the Go
source build needs additional memory and disk. A small Docker allocation may fail
or take much longer. Registry/network errors are reported; retry the same name.

Cold source/module downloads can take many minutes. Storage compilation runs one
package at a time to reduce peak memory. Read the
[Docker version caveat](nstack-launcher.md#cold-builds-and-retry-safety)
before experimenting on a shared Docker host.

Run one setup project at a time per host. The bundle also binds fixed helper port
43111; changing `NSTACK_LOCAL_PORT` does not avoid that helper-port collision.
Stop the previous setup project before starting a second one, retaining its data.

Open the local URL printed by setup (normally <http://127.0.0.1:3101/ui>).
Recovery reports the actual URL and private `nstack-my-installation-setup.txt` file,
which contains the unused one-time code. Keep the extracted folder in place.

The launcher selects the SeaweedFS Compose profile, builds the pinned patched
storage image and records its immutable image ID. **Do not use a bare Compose
`up --build` command**: it does not select or build the storage profile. The
launcher is the supported beginner path.

Enter it in the setup screen, connect your Nostr signer, and confirm that identity
as installation administrator. The signed claim is atomic and cannot be repeated.
Create a workspace from the existing console after claiming. Instance ownership
does not imply workspace membership or automatic app registration.

Use `NSTACK_LOCAL_PORT=...` to select a different local port. Database and storage
admin ports are private. The bootstrap volume contains secrets: back it up with
normal protected-volume procedures, never publish it. `down` retains data;
`down -v` destroys it and is only appropriate for explicitly disposable installs.
Recreation with the same project reuses all credentials, identity and ownership.

FIPS desired state defaults on, but this first installation milestone reports it
as unverified until a host daemon and ingress have been validated. HTTPS is
optional. Open **Services and setup** after connecting your administrator
signer. Settings apply restarts only this installation’s NStack API. A durable
controller verifies health and, when configured, a nonce-signed identity proof
through the HTTPS origin. Failed changes restore previous working settings.
Replaying a signed apply request returns the same operation without another
restart. Interrupted operations roll back; **Retry recovery** handles a transient
rollback failure. Explicit env settings are locked. Generated credential overrides
are rejected: use the existing env deployment until an explicit adoption is reviewed.

SeaweedFS remains private. Same-origin authenticated NStack upload/content routes carry
file bytes; no public storage admin endpoint is required. Workspace administrators
can display a signed app-independent QR from a typed workspace card. A configured
HTTPS/FIPS route is required for QR generation; local HTTP alone is not published.

Optional graph/relay/Blossom/private Git modules now have typed configuration, isolated lifecycle and probes. Published images provision from a fixed digest catalogue. Private Git still requires the reviewed image distribution; a missing image is shown honestly and never replaced by unpatched upstream. All-service remote/device acceptance and owner mobile release remain explicit gates. Local
startup or configuration alone does not establish remote transport readiness.

## Controller security boundary

Only the controller container mounts the Docker socket. It exposes no network API
and accepts only validated typed settings through a shared journal. It resolves
exactly one container by the installation Compose project plus `service=tower`
labels and can restart that container. NStack receives no socket, image selection,
command execution, arbitrary mount or service selector. Controller state uses a
SQLite transaction and signed-event ID for durable enqueue/idempotency; restart
recovery restores prior settings before trying again. Keep the project identity
stable and do not attach this bundle to existing deployment volumes.

## Host transport helper

The launcher starts local administration. For automatic host
FIPS discovery, UI-driven installation through normal OS authorization, and
service route supervision, use the [self-contained host launcher](nstack-launcher.md)
with `./nstack setup <project>`. It includes a verified Bun runtime and clean
Compose build source; no host Bun/Git installation or env editing is required.
Source developers can still use `bun run nstack:setup` (or run
`bun scripts/nstack-host.ts supervise <project>` alongside an already-started
bundle). The launcher installs a per-project launchd user agent (macOS) or systemd user service (Linux) using a hash-named source snapshot, so closing the terminal does not stop FIPS routes. User services restart on login; Linux operation before login requires the operator’s explicit linger policy. The source launcher requires host Bun and Docker; the packaged launcher uses
its included runtime. Archives are unsigned candidates pending release review;
upstream runtime signing does not sign the launcher. It prints the local
claim code only when unclaimed. It does not read or replace existing host keys.

A healthy existing persistent daemon is reused. A missing runtime can be installed
from checksum-verified Linux/macOS packages after an administrator's explicit UI
action and OS authorization. An existing but stopped/denied/uninspectable daemon
is **not** reinstalled: repair its control access and recheck. Installer exit status
alone never establishes readiness. Linux requires its normal supported desktop
administrator authorization; headless/OS differences remain explicit deployment
requirements. Current host validation covers macOS reuse, not a fresh Linux host.

The normal UI populates daemon identity/address from validated public host status.
Advanced values remain inspectable. Each enabled user-facing module gets its own
FIPS service port and root route; internal graph/Postgres/SeaweedFS administration
stays private. FIPS and HTTPS metadata are independent. Same-host ingress/protocol
checks do not prove reachability from another device. See the
[packaged shell contract](nstack-shell.md) for FIPS-only administration UI.

Manage only this installation’s helper with:

```sh
bun scripts/nstack-host-service.ts status <project>
bun scripts/nstack-host-service.ts start <project>
bun scripts/nstack-host-service.ts stop <project>
bun scripts/nstack-host-service.ts uninstall <project>
```

Stop/uninstall does not stop the shared FIPS daemon or remove installation data.
Re-run the launcher or `install` after an approved source update to select a new
hash-named runner snapshot. macOS user-agent persistence is checked separately
from fresh Linux/systemd or reboot acceptance.

### Remove test installations

Use `bun run nstack:rm <project> --dry-run` to inspect the exact project, then
`bun run nstack:rm <project>` to uninstall its helper and containers/networks while
retaining data and identity. `bun run nstack:setup <project>` recreates services
with that data. Explicit `--purge` permanently deletes verified exclusive volumes,
data, credentials, identity and matching private recovery files. No default name
is accepted. The same name across archives and clones is **one installation**,
not separate versions. See [removal details and examples](nstack-launcher.md#remove-an-old-test-installation).

## Existing installations

This preview is qualified for fresh SeaweedFS installations. It is not an
automatic MinIO-to-SeaweedFS upgrade. The launcher detects existing durable
provider state and keeps legacy MinIO projects on MinIO; it refuses conflicting
provider overrides. Never attach fresh volumes to an existing production project,
rename a project to adopt data, or delete volumes to force a provider change.
Keep the old archive and protected backups for recovery. A storage migration needs
its separately reviewed migration procedure and validation.
