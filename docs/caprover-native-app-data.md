# Fresh CapRover native App Data

The fresh API entrypoint supports an explicit, one-installation App Data setup before serving requests. This is a new-install operation, not an upgrade or content migration. Existing services and endpoint authentication are unchanged.

Set `NSTACK_FRESH_APP_DATA=true` on the **new API only**. Keep these existing fresh-install settings:

- `ADMIN_NPUB` and `FD_PG_CREATOR_NPUB`: the same human workspace owner.
- `FD_PG_APP_NPUB`: the intended Ambulando app namespace.
- `FD_PG_SECOND_ACTOR_NPUB` and `FD_PG_SECOND_ACTOR_DISPLAY_NAME`: the deliberately enrolled setup agent. It remains in Agents, not Admins.
- `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`: the dedicated new platform database and its installation operator connection.
- A private persistent `/run/nstack` volume belonging exclusively to this new API replica. Preserve it together with the database in recovery backups.

Do not supply App Data passwords or copy credentials from another installation. Setup generates independent 256-bit passwords in mode-0600 `/run/nstack/app-data-credentials.json`, binds them to the database host/name, and installs restricted `nstack_app_owner` and `nstack_app_runtime` logins. The entrypoint supplies `NSTACK_APP_DATA_PROVISIONER_URL` and `NSTACK_APP_DATA_RUNTIME_URL` to the API in process memory. Credentials are never logged. The platform database connection remains separate from both engine connections.

The setup uses `scripts/app-data-install.ts`, insert-only workspace app registration, and the existing App Data registration/stage/approve services for the bundled reviewed Ambulando v5.2 manifest. Those services execute as the configured setup agent using one exact temporary actor-level `workspace.manage` grant, recorded as created by that agent. A `finally` block revokes the grant before startup can complete. An interrupted setup reuses its persisted grant ID and identical manifest checksum; unrelated grants and disabled app registrations are preserved. No human signer is impersonated, and no HTTP authorization bypass is added.

Only `resource_view_state` authority is activated through `activateGenericFamily`. A new installation has zero typed history and an empty import ledger, so there are no images to pass to `importRows`; existing typed history is refused rather than silently migrated. Native and compatibility read-position writes then share the same generic table. Other typed families remain supported through their existing contracts.

Successful setup writes `/run/nstack/app-data-initialized.json`. Repeat startup verifies the configured workspace, role restrictions and generic authority, without rerunning workspace defaults or resetting data/passwords. Additional workspaces may be created later. Missing credentials for existing engine roles, a changed owner/app/operator/manifest, unsafe role memberships or elevated database privileges fail closed and require an explicit operator adoption/recovery decision. Preserve the flag on subsequent starts; removing it does not configure native engine connections.

## Validation

`tests/caprover-app-data-setup.test.ts` accepts only an explicit task-owned local PostgreSQL URL named `/app_data_fresh_fixture` via `APP_DATA_FRESH_FIXTURE_URL`. Initialize that empty database with `bun run db:init`, then run:

```sh
bun test ./tests/caprover-app-data-setup.test.ts ./tests/caprover-runtime.test.ts
```

Run in a newly rebuilt task-owned API container for runtime evidence. Checks cover signed native writes/snapshot, signed compatibility read-position writes/record snapshot, personal-row isolation, runtime SQL/role denial, temporary grant revocation, interruptions after staging/approval/activation/revocation, and repeat startup after another workspace and user edits. They also reject elevated roles on a later startup. Production activation still requires the manager's new API deployment and public smoke checks after storage is healthy.

## Runtime identity and backup hold

The fixed API entrypoint repairs ownership only inside its private `/run/nstack` mount, preserves directory mode 0700/file mode 0600, then runs the API as `bun` UID/GID 1000. This also adopts this **new installation's** previously root-owned private volume without changing identity. A nonprivileged recovery job can use the same UID with a read-only source mount.

For a coordinated offline backup barrier, set `NSTACK_MAINTENANCE_HOLD=true` and `NSTACK_MAINTENANCE_NONCE` to an explicit 16–128 character string containing only letters, digits, underscore or hyphen. The process starts only a fixed HTTP responder before identity/database/storage initialization or background runners. `/health` returns HTTP 503 and `{"status":"maintenance","maintenance_hold":true,"nonce":"<configured nonce>"}`; all other paths return 503 without exposing the nonce. Confirm that exact nonce and termination of previous writer replicas before taking a backup. This local flag alone does not prove remote replicas have stopped. Remove the hold (or set it to `false`) to resume normal startup. It never executes caller-supplied commands.
