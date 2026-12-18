# NStack Agent Guide

Use this file for work inside this repository (historically `wingman-tower/`). Keep `agents.md` and `claude.md` identical.

## What this repo owns

NStack (Nostr Stack) is your shared business and agent memory. This repository owns its standalone service.

It owns:

- workspace creation, listing, and recovery
- group creation, membership, wrapped keys, and epoch rotation
- record sync, fetch, and visibility rules
- SSE real-time change notifications to connected clients
- storage prepare/upload/complete/read metadata
- service identity, NIP-98 auth, and OpenAPI output
- schema and runtime migrations

It does not own:

- browser materialization or UX
- CLI-specific local state
- app-specific translation of payload data into local UI rows
- optional Flight Logs memory behavior

## Pluggable application boundary

NStack is a reusable backend for independent apps. Apps own domain tables/collections, schemas and business rules in their own namespace. Before adding a route, table, migration or shared contract, read the installed `wingman-be-free-platform` skill and `references/pluggable-app-boundary.md`; inspect existing app DB, org-data, napplet and storage contracts first. Extend NStack for a demonstrated reusable capability gap, with server-enforced authorization, isolation, validation and concurrency guarantees. Existing typed Flight Deck APIs remain supported; this direction does not claim generic parity or authorize a migration.

Before NStack development that affects app integration, namespaces, authentication/permissions, data/storage contracts, replication or encryption, read [building-with-nstack](.agents/skills/building-with-nstack/SKILL.md) and its relevant references. Apply its architectural principles to backend changes as well as independent app integrations. Include this requirement in delegated work briefs. The repository copy is authoritative; an installed copy must not override newer repository guidance.

## Read this first

- repo purpose: `README.md`
- backend contract types: `src/types.ts`
- public API surface: `src/openapi.ts`

## Code map

- `src/server.ts`: assembles the Hono app and registers routes
- `src/routes/`: route handlers by domain
- `src/routes/stream.ts`: SSE stream endpoint for real-time change notifications
- `src/services/`: business logic and DB-facing behavior
- `src/sse-hub.ts`: in-memory SSE fan-out hub with size-based ring buffer for replay
- `src/schema/`: bootstrap SQL, runtime schema checks, migrations, replay tools
- `src/auth.ts`: NIP-98 verification and workspace session key resolution
- `src/service-identity.ts`, `src/identity.ts`: service identity helpers
- `src/config.ts`: env-driven runtime config
- `tests/`: contract and behavior coverage
- `docs/prod-deploy.md`: deployment notes
- `docs/design/sync_progress.md`: sync-specific design notes
- `docs/sorage_current.md`: current storage notes

## Ownership by area

- workspace APIs and defaults: `src/routes/workspaces.ts`, `src/services/workspaces.ts`
- group APIs and rotation: `src/routes/groups.ts`, `src/services/groups.ts`
- record sync/fetch/summary: `src/routes/records.ts`, `src/services/records.ts`
- SSE real-time updates: `src/routes/stream.ts`, `src/sse-hub.ts`
- storage ACLs and blob metadata: `src/routes/storage.ts`, `src/services/storage.ts`
- optional sync encryption (`nstack-sync-v1`, fresh workspaces only, independent of frozen E1; server stores opaque envelopes and wrapped keys, never keys): `src/crypto/sync-encryption.ts`, `src/services/workspace-sync-encryption.ts`, `src/services/workspace-sync-presence.ts`, `src/services/sync-enc-content.ts` (per-surface field allowlist and body rewrite for tasks, comments, docs, file library, threads, reactions), `src/services/workspace-sync-members.ts` (encrypted display names, out-of-band invite bindings), `src/routes/workspace-sync-encryption.ts` (routes plus fail-closed guard), `src/schema/workspace-sync-encryption-v1.sql`, contract `docs/contract/workspace-sync-encryption-v1.md`, vectors `docs/contract/fixtures/workspace-sync-encryption-v1-vectors.json`
- admin and table viewer: `src/routes/admin.ts`, `src/admin-token.ts`
- invited onboarding, capped invitations and funded provisioning: `src/routes/onboarding.ts`, `src/services/onboarding.ts`, `src/schema/onboarding-v1.ts`, contract `docs/contract/onboarding-v1.md`
- shared funding settlement, Stripe refund/dispute reconciliation, checkout terminal holds and the provider-neutral Lightning port: `src/services/hosting-funding.ts`, `src/services/hosting-stripe.ts`, `src/services/hosting-lightning.ts`, `src/schema/hosting-funding-v1.ts`, contract `docs/contract/funding-reversals-v1.md`
- strict agent notification inbox and notification-only delivery classification: `src/routes/agent-notifications.ts`, `src/services/agent-notifications.ts`, `src/services/agent-notification-projector.ts`, `src/schema/agent-notifications-v1.sql`, contract `docs/contract/agent-notifications-v1.md`
- typed-family authority moved to App Data (`resource_view_state` only): `src/services/generic-family-compat.ts`, `scripts/generic-family-activate.ts`, contract `docs/contract/generic-family-compat-v1.md`

## Integration boundaries

NStack is the source of truth for these shared seams:

- `connection_token`
- workspace owner identity
- group ID versus `group_npub` epoch semantics
- record sync request and response shapes
- storage metadata and `content_url`
- NIP-98 auth expectations

When any of those change:

- update Flight Deck and Yoke in the same pass
- update `src/openapi.ts`
- update `src/types.ts`
- update or add tests that lock the new behavior

## Design rules

- Keep NStack schema-light for records. App meaning belongs in client translators.
- Use stable group UUIDs for durable ACL and membership logic.
- Treat `group_npub` as rotating crypto identity (encryption, write proofs), not the durable group key.
- Keep workspace, group, and storage boundaries explicit. Do not infer across them implicitly.
- Public storage access must remain opt-in and explicit.
- Any new route should have an OpenAPI entry unless there is a strong reason not to.

## Where to look for common tasks

- add a new endpoint:
  - route in `src/routes/`
  - service logic in `src/services/`
  - types in `src/types.ts`
  - OpenAPI in `src/openapi.ts`
  - tests in `tests/`
- change DB shape:
  - `src/schema/001_init.sql`
  - `src/schema/ensure-runtime-schema.ts`
  - `src/schema/run-migrations.ts` if needed
- change auth behavior:
  - `src/auth.ts`
  - affected route tests

## Things to avoid

- Do not put Flight Deck-specific local row shapes into NStack responses unless they are part of the shared contract.
- Do not make Flight Logs mandatory for normal workspace operations.
- Do not change field names across routes casually; Flight Deck and Yoke depend on stable naming.
- Do not add client-only convenience semantics to storage or record services without updating both clients.

## Validation

- NStack tests exercise the Docker-backed runtime and database. After any NStack
  source or schema change, rebuild and restart the local NStack container before
  running tests; otherwise tests may run against stale code or schema and fail
  misleadingly:

- For delegated implementation work, a worker may be told not to disrupt the
  shared runtime. That restriction applies only to the worker turn: the
  supervising manager must rebuild/restart local NStack and run the live smoke
  checks after accepting the change. Do not treat a passing source-only worker
  suite as completion of local NStack validation.

```bash
./rebuild_deploy_docker.sh
curl http://127.0.0.1:3100/health
```

- `bun --env-file=.env.example test` (Bun loads the file itself; nothing is
  shell-executed). `.env.example` leaves `ADMIN_NPUB` and `FLIGHT_DECK_PG_APP_NPUB`
  empty: the `bun test` preload fills only unset ones with run-local identities.
  Runtime startup and non-test processes still require explicit values.

For local authenticated integration tests, use the shared identity in `../tmp/nsec.md`.

## Deployment (dev)

NStack runs locally via Docker Compose with `.env.prod`:

```bash
./rebuild_deploy_docker.sh
```

Health check: `curl http://127.0.0.1:3100/health`

This rebuild-and-restart step is required after NStack code or schema changes,
including before validation. This is a Bun runtime — no separate compile step.
Docker builds from source directly.

## Conventional Commits

- Every commit must follow [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/).
- Use `<type>[optional scope][!]: <description>`, with an optional body and footer(s).
- Use `feat` for new features and `fix` for bug fixes. Other suitable types include `docs`, `refactor`, `test`, `build`, `ci`, `chore`, `perf`, `style`, and `revert`.
- Mark breaking changes with `!` before `:` and/or a `BREAKING CHANGE: <description>` footer.
- Keep unrelated changes in separate commits whenever practical.

## Active session queue handling

For Autopilot work, read the installed `wingman-sessions` skill; for Flight Deck tasks or supervised dispatch also read `flight-deck-workflow` and its dispatch reference before updates/briefs. Local entrypoints: `$CODEX_HOME/skills/wingman-sessions/SKILL.md` and `$CODEX_HOME/skills/flight-deck-workflow/SKILL.md`; use the harness’s installed equivalents when available.

Check your own queue before starting, at milestones/decisions, validation and handoff: `bun $AUTOPILOT_REPO/clis/wingman.ts session queue list`. Read complete items and referenced authoritative records. Immediately consume only exact revisions incorporated into context/plan with `session queue consume <id> --revision <read-revision> --reason <incorporation-reason>`. Consumption is not completion: retain unfinished obligations on the task/plan; leave unrelated/unincorporated/newer items pending. If consume is denied, use the skill’s verified alias-compatible acknowledge fallback and report the gap. Preserve conflict and uncertain-delivery safeguards; never clear blindly or consume merely to suppress turns.

Every worker brief includes manager session ID, Autopilot location/connection, exact supported communication command and task/report destination. Workers ask questions; managers retain worker IDs, check their own queue and worker progress, and answer the exact worker. Use authorized `bun <autopilot-checkout>/clis/sessions.ts send <target-session-id> "<worker session/task; decision; recommendation; blocking status>" --bot-crypto --json`; queue-add only when specifically authorized. Sending may queue while busy; no immediate interrupt guarantee. Continue independent work while awaiting answers and pause dependent decisions.

Own queue management never authorizes consuming another session’s queue. Callback inboxes remain separate: review evidence and follow up, then acknowledge/close only reviewed callbacks. No runtime injection, scope bypass or background polling is implied; recheck before handoff.

## Branding compatibility

Retain machine names documented in `docs/branding-compatibility.md`. Product copy
uses NStack; branding changes do not authorize API, configuration, identity, data
or runtime renames. Existing integrations remain supported.

<!-- post-work-cleanup:v1 -->
## Build, simulator and test cleanup

Before declaring build/test work complete, remove the disposable outputs created by the task: temporary build trees, test results, simulator clones, emulator snapshots and scratch downloads. Shut down task-owned test devices and processes when finished. Preserve source, signing material, release deliverables, required evidence, installed user data and anything used by concurrent work. Check ownership and active processes before deleting shared caches or devices; use supported simulator/emulator tooling. Measure disk space before and after cleanup and report what was reclaimed, what remains and why. Cleanup is part of completion; workers must include it in their handoff. Retain large caches or test environments only with an explicit reason and a cleanup owner/time.
<!-- /post-work-cleanup:v1 -->


<!-- worktree-lifecycle:v1 -->
## Agent worktrees

- Create temporary Git worktrees under `~/.worktrees/<project>/<repo>-<task-id>/` with a unique task ID. For Ambulando use `~/.worktrees/ambulando/`. Keep `~/code/ambulando/` limited to the primary `android`, `native-ip` and `sol` repositories. Keep temporary clones and checkouts outside the project tree.
- At task completion, automatically remove the task's linked checkout with `git worktree remove` once its changes are merged into the intended integration branch. Check for staged, unstaged, untracked and ignored files first. Preserve deliverables, handoffs and local configuration. Never delete a branch as part of checkout cleanup.
- During housekeeping, inventory linked checkouts with `git worktree list --porcelain`. Remove abandoned worktrees older than seven days (168 hours from checkout creation, not commit age). Verify the creation time from the linked checkout's Git metadata. Exclude primary repositories, locked worktrees and live builds, processes or sessions. Flag uncertain age or ownership for review.
- Flag outstanding edits or unmerged commits for owner review. Before retiring an abandoned checkout, preserve its HEAD in a durable local recovery ref and verify a private recovery archive outside the project containing the index, local changes and any unique files. If recovery or inactivity cannot be verified, leave it in place. Report removals, retained paths, ages and recovery locations.
<!-- /worktree-lifecycle:v1 -->
