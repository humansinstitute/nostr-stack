# CapRover core App Data and explicit app installation

A fresh API starts an app-neutral core. Generic persistence infrastructure is installed separately from every application's schema: startup must not register Ambulando, approve a bundled manifest, create its domain tables or silently activate compatibility-family authority.

## Fresh core setup

Use a new API replica, private persistent `/run/nstack` volume and dedicated new database. Keep `ADMIN_NPUB` and `FD_PG_CREATOR_NPUB` equal to the explicitly configured human owner. Configure the normal `DB_*`, storage and public origin values. The installer generates its own service identity and an app-neutral workspace with owner membership.

`setupCoreAppData` creates restricted `nstack_app_owner` and `nstack_app_runtime` logins, installs the generic schema and verifies actual role restrictions. Its protected mode-0600 `/run/nstack/core-app-data-credentials.json` binds independent generated credentials to the exact database target and an ownership marker. Restart reuses and verifies them, including after an interrupted infrastructure setup. It refuses unknown pre-existing roles, unsafe role flags/memberships, credential loss/corruption or target changes rather than adopting or rotating them. The process receives `NSTACK_APP_DATA_PROVISIONER_URL` and `NSTACK_APP_DATA_RUNTIME_URL` in memory; neither is an app's signing identity or a client credential.

`NSTACK_FRESH_APP_DATA=true` and `FD_PG_APP_NPUB` are not needed to enable this fresh core path. The core path does not import an Ambulando release file or use a temporary agent `workspace.manage` grant. There is no preinstalled app and no automatic v5.2 or read-position-family activation.

## Owner-approved applications and upgrades

The app carries its declarative schema and public namespace identity. After backend connection and workspace selection:

1. Read the authenticated core capabilities and app installation status. Missing configuration/readiness is a failure to resolve, not permission to switch to another storage path.
2. POST the app manifest to `installation/preview`. Review the exact workspace/app, target version/hash, previous version/hash and table/field/index/policy additions. This read-only review creates no registration or app tables.
3. Explicitly sign POST `installation` with that exact manifest, `manifest_sha256`, `expected_version` and `expected_sha256`. Registration, compilation and approval evidence commit atomically; no arbitrary client SQL is accepted.
4. On a lost answer, retry the same approved body. On a stale base or changed schema, review again. Cancellation sends no installation request. Routine additive app upgrades use a new app-owned manifest through the same API without an NStack rebuild.

See [the versioned contract](contract/core-app-installation-v1.md). Source support and fixture checks do not by themselves establish that an installed Ambulando client exposes every new flow; native/client acceptance remains part of delivery.

## Existing installation compatibility

A supported existing legacy installation retains its tables, canonical records/history, compatibility routes, markers and credentials. Its previous explicit `NSTACK_FRESH_APP_DATA` path remains compatibility/recovery behavior for that installation, not the fresh-install procedure. Historical `app-data-credentials.json` / `app-data-initialized.json`, exact temporary-grant recovery and resource-view-state authority must not be relabelled, regenerated or silently migrated. Partial legacy schemas require explicit recovery; attaching an old database to a new private setup volume does not authorize adoption.

## Validation

Use task-owned isolated PostgreSQL and API resources. The core suites `core-schema`, `core-workspaces`, `core-app-data-setup`, `app-data-core-installation` and the real console suites verify no app domain/registration before approval, exact authorization, cancel/stale/retry/rollback, independent schema upgrades and existing-data preservation. `tests/core-startup.test.ts` opt-in Docker validation rebuilds the source, runs the actual entrypoint, creates a workspace/app through signed requests, restarts only its task-owned API and checks identity, credentials and data retention. Its synthetic S3 readiness fixture is not actual provider validation.

The historical `caprover-app-data-setup` suite covers only the explicit compatibility path on a deliberately bootstrapped legacy fixture. Initializing an empty database with current `db:init` produces core, not that old app fixture. Neither suite authorizes shared runtime activation; deployment/public HTTPS and storage checks remain manager-reviewed acceptance steps.

## Runtime identity and backup hold

The fixed API entrypoint repairs ownership only inside its private `/run/nstack` mount, preserves directory mode 0700/file mode 0600, then runs the API as `bun` UID/GID 1000. This also adopts this **new installation's** previously root-owned private volume without changing identity. A nonprivileged recovery job can use the same UID with a read-only source mount.

For a coordinated offline backup barrier, set `NSTACK_MAINTENANCE_HOLD=true` and `NSTACK_MAINTENANCE_NONCE` to an explicit 16–128 character string containing only letters, digits, underscore or hyphen. The process starts only a fixed HTTP responder before identity/database/storage initialization or background runners. `/health` returns HTTP 503 and `{"status":"maintenance","maintenance_hold":true,"nonce":"<configured nonce>"}`; all other paths return 503 without exposing the nonce. Confirm that exact nonce and termination of previous writer replicas before taking a backup. This local flag alone does not prove remote replicas have stopped. Remove the hold (or set it to `false`) to resume normal startup. It never executes caller-supplied commands.
