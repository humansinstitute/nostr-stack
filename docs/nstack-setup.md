# Start a fresh NStack

For the ordinary Git-clone workflow, install Git, host Bun 1.4.4 and Docker with
Compose, then run from a permanent folder:

```sh
git clone https://github.com/humansinstitute/nostr-stack.git
cd nostr-stack
bun install --frozen-lockfile
bun run nstack:setup my-nstack
```

No storage flag or authored env file is needed. Fresh bundled storage is
**SeaweedFS exclusively**. Existing MinIO data is detected and blocked safely;
see [existing MinIO installations](#existing-minio-installations) before rerunning
an older installation. Explicit external-S3 configuration remains supported.

The [rc.7 experimental archive](https://github.com/humansinstitute/nostr-stack/releases/tag/nstack-setup-v0.1.0-rc.7)
is a historical alternative with its own validation limits; it is unchanged by
current source updates. Follow the [checksum/extraction instructions](nstack-launcher.md), then:

```sh
./nstack verify
./nstack setup my-installation
./nstack recovery my-installation
```

Docker Desktop on macOS Apple Silicon, or Docker Engine with a recent Compose v2
plugin on Linux arm64 (glibc), must already be running. The packaged runtime needs
no host Bun, Node or Git; Git-clone setup requires host Bun and Git. You can assign an administrator npub with the one-time setup code; signing with that identity is required for later administrator login.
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

The clone command (`bun run nstack:setup <project>`) and launcher use the same
SeaweedFS-only bundled setup path. Both select the SeaweedFS Compose profile and build the pinned patched
storage image and records its immutable image ID. **Do not use a bare Compose
`up --build` command**: it does not select or build the storage profile. The
launcher is the supported beginner path.

Interactive terminal setup completion also prints the unused one-time code, after
readiness and helper registration succeed. Redirected/noninteractive output,
recovery output and service/container logs omit it. Claimed or environment-managed
installations never print a new code.

Enter it in the setup screen and choose a browser extension, an nsec entered only
in this browser, or a public npub to assign. Review the full npub and the profile
card before confirming. The browser uses locally bundled, locked Applesauce to
fetch signed public profiles from relays; unavailable or slow profiles show an
explicit fallback. Names and pictures are self-published, so verify the full npub.
Entered nsecs are never saved or sent to NStack/relays and are cleared on cancel,
completion or leaving the page. Public npub assignment requires the protected
setup code, without a signature at assignment time; later administrator login
still requires that identity's signer. The claim is atomic and cannot be repeated.
An accepted claim opens the workspace console. The extension reconnects there
and approves a fresh administrator request; connecting a signer alone does not
prove a claim was accepted. Nsec and npub users sign in again in the console
using the assigned identity (extension or browser-local nsec). No key, code or
authentication token is transferred through navigation or browser storage.
Revisiting `/setup` after a durable claim opens the console instead of offering
another claim. If submission times out, check status before retrying: the request
may already have been saved. Create a workspace from the console after signing in.
Instance ownership does not imply workspace membership or automatic app registration.

If signing returns to a fresh setup page, do not reset the installation or claim
again until its status is known. Record the browser/app name and version, the
address origin (scheme, host and port only), and whether you approved connection
or event signing. On that same origin, read `/version` and
`/api/v4/installation/status`; report the build revision and only the `claimed`
and `claim_available` booleans. If the browser has a Network panel, record only
whether `POST /api/v4/installation/claim` appeared and its HTTP status. Do not
export a HAR or copy request headers, bodies, signatures, keys or the local code.
A signed event alone is not evidence of an accepted or persisted claim.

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

## Run the API from source

`bun run nstack:setup` is the supported path. Contributors can also run the API
directly against their own Postgres and S3-compatible storage (the `DB_*` and
`STORAGE_S3_*` settings):

```sh
cp .env.example .env   # then set ADMIN_NPUB to your own administrator npub
bun run db:init
bun run dev            # or: bun run start
```

- `ADMIN_NPUB` is the person who administers this NStack. The template leaves it
  empty, so startup fails until you set your own npub.
- `FLIGHT_DECK_PG_APP_NPUB` names an installed Flight Deck/Ambulando app schema
  namespace. It is an app identity, not a person, and stays empty for generic
  NStack.
- Bun loads `.env` itself. Values need no shell quoting and are never executed.
  Variables already set in your shell take precedence over `.env`.
- `dev` and `start` listen on `COWORKER_BE_PORT` (default 3100). They ignore
  `PORT` from `.env`; running `bun src/index.ts` directly uses `PORT`.
- Startup prints the console URL from `SUPERBASED_DIRECT_HTTPS_URL`. Without it,
  startup prints the `/ui` path and the listening port.
- `bun run nstack:smoke` also needs the relay and Blossom sidecars (see
  [NStack services](nstack-services.md)). Without them, check `GET /health`.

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
upstream runtime signing does not sign the launcher. It retains the private local recovery file and prints an unused claim code only at interactive setup completion; service secrets
are never printed to the terminal. It does not read or replace existing host keys.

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

## Existing SeaweedFS installations

Rerun setup with the exact same project and Docker context after pulling source
and installing the locked dependencies. It preserves identity, credentials,
administrator, workspaces and stored bytes. The final **SUCCESS**, **NEXT STEPS**
and **PERSISTENCE** blocks appear only after health, actual provider, private
recovery save and helper registration succeed. Non-TTY and `NO_COLOR` output keep
the same headings and full URLs without terminal escapes. Already claimed
installations direct you to the existing administrator signer.

## Existing MinIO installations

Current setup **does not install, build, restart or silently migrate MinIO**.
It blocks legacy markers/volumes before changing services. It never treats a
new installation name as a migration. Historical rc.7 still retained a legacy
MinIO branch; this source change does not replace that archive.

For an existing MinIO `my-nstack` installation, leave its running containers,
volumes, old source folder, helper and `nstack-my-nstack-setup.txt` in place.
In that folder and the **same Docker context**, the safe next command is:

```sh
bun run nstack:recovery my-nstack
```

Open the URL recovery prints (normally <http://127.0.0.1:3101/ui>).
If unclaimed, read the code **locally from the private recovery file**, connect
your Nostr signer and claim administration. If already claimed, use that existing
signer. Recovery only reads the running installation and refreshes its private
file; it does not migrate or restart it. If stopped, retain the old version and
have the operator inspect the exact Docker context, labels and mounts before
restarting from its original configuration.

Then:

1. Arrange a reviewed migration with protected backups of database, object bytes,
   bootstrap identity, credentials and claims, bound to the exact Docker daemon,
   volumes and project. Do not post credentials or recovery contents.
2. See [storage migration](storage-migration.md). Its production env orchestrator
   is **not a verified one-command migration for generated setup installations**.
   Do not run its cutover against `my-nstack` by guessing an env file or marker.
   Setup installations need separately validated backup/copy/compare/cutover steps,
   including owner access and every stored object, before the provider changes.
3. Keep the old volumes and protected backup until verification and retention
   review complete. Do not run `down -v`, `--purge`, change `storage-provider.json`,
   or point SeaweedFS at the MinIO volume. A new name starts a separate empty
   installation and does not carry over ownership or data.

Pulling current source does not alter a running installation. Its setup rerun will
block legacy state safely. Production provider inference, S3 APIs, and the
explicit migration/rollback tools retain legacy compatibility; removing those is
a separate migration decision, not part of ordinary clone setup.

### Applying settings and checking a missing connection QR

A ready host daemon is separate from an applied, listening NStack route. In
**Services and setup**, select **Validate and apply**, review the settings in the
page, then select **Apply settings**. Cancellation sends no change. The dialog
shows signer/submission progress and the controller's queued state; saving a
setting does not establish transport readiness.

After this installation reconnects, select **Check apply status**. The dialog
reports committed, pending, rolled back, or recovery required. If submission was
interrupted, check status before retrying so an uncertain response does not cause
an unnecessary second apply. A previous committed operation does not establish
that a new submission succeeded.

Once committed, **Show connection QR / code** checks current transport metadata.
FIPS needs a fresh matching host observation and a listening dedicated ingress;
HTTPS is advertised only when explicitly configured. Neither a ready daemon nor
a controller commit alone creates a QR, and local readiness does not prove remote
mesh reachability. Keep the existing installation name, identity and data when
updating source; do not purge or reinstall to troubleshoot a missing QR.

The repeatable browser/controller regression uses a disposable source image:

```sh
docker build -t nstack-apply-test:local .
NSTACK_APPLY_TEST_IMAGE=nstack-apply-test:local bun test ./tests/installation-settings-runtime.browser.test.ts
docker image rm nstack-apply-test:local
```

Set `CHROME_PATH` if Playwright needs an installed Chromium executable. The test
removes its own container and private temporary settings. It exercises real
installation routes, a controller commit, container restart, dedicated socket,
signed proof/authentication and rendered PNG decoding. Host/TUN observations are
simulated; it does not modify or verify a real FIPS daemon or remote mesh.
