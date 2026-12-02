# Disposable encryption-isolation stack (ENC-12)

A reproducible, run-owned NStack + Autopilot + two-web-client environment for encrypted-workspace
work. It runs the real Tower code, the real Autopilot server/broker/dispatch path and the current
Ambulando web checkout against synthetic identities and content. It never touches the live Tower
compose project, its volumes or env files, the live Autopilot checkout data, or live ports.

This document covers the environment only. It does not define or approve the encryption contract
(`docs/contract/workspace-encryption-e1.md`, ENC-01).

## Components

| Part | How it runs | Isolation |
| --- | --- | --- |
| Postgres | `docker run postgres:16-alpine`, container `enc-iso-<run>-pg` | anonymous volume, `127.0.0.1:<port>`, generated credentials |
| Storage | `docker run nstack-seaweedfs:4.55-nstack.1`, `enc-iso-<run>-s3` | anonymous volume, generated app/admin/JWT keys, run bucket + sentinel |
| Relay | pinned `nostr-rs-relay`, `enc-iso-<run>-relay` | anonymous volume, publish limited to synthetic users |
| Tower | host `bun` from this checkout via `tower-launcher.ts` | bound to `127.0.0.1` only, explicit env file, fresh service key |
| Autopilot | Autopilot's supported `scripts/isolated-test` image, compose project `enc-iso-<run>-ap` | built from `git archive` of the recorded commit, new volume, own HOME/data, generated admin and bot identities, recipe overlays recorded in `run.json` |
| Forwarder | `oven/bun` sidecar `enc-iso-<run>-ap-fwd` sharing the Autopilot network namespace | makes the canonical `http://127.0.0.1:<port>` URLs work inside the container |
| Web A / Web B | Vite dev servers for the web checkout via `web-server.mjs` | two origins (two ports), loopback only, `/api` proxied to the run Tower, run-owned cache |
| Browser clients | `web-contexts.ts` (Playwright, installed Chrome) | separate persistent profiles per origin; NIP-07 signer per synthetic user, keys stay in the harness process |

Every service has one canonical loopback URL shared by browsers, host scripts and the Autopilot
container. Ports come from `47100-47999` and skip live ports and current listeners.

All Docker resources are named `enc-iso-<run>-*` and labelled `io.nstack.enc-iso.run=<run>`.
Runtime state lives in the ignored `tmp/encryption-isolation/<run>/` directory:

- `run.json`: public configuration, ports, URLs, npubs and source revisions.
- `private/` (0700): `secrets.json` and per-service env files (0600). Never paste these into reviews, tasks or prompts.
- `logs/`: Tower, migrations, storage init and web logs.
- `evidence/`: preflight results, live snapshots before/after, the live diff and client screenshots.
- `home/`, `browsers/`, `web-env/`, `web-cache/`: run-owned process homes, browser profiles and the Vite env/cache.

## Usage

Run these from the Tower checkout:

```bash
bun scripts/encryption-isolation/enc-iso.ts init <run>        # allocate ports, generate identities/secrets
bun scripts/encryption-isolation/enc-iso.ts preflight <run>   # must pass before anything starts
bun scripts/encryption-isolation/enc-iso.ts up <run>          # preflight + live snapshot + data, tower, autopilot, web
bun scripts/encryption-isolation/enc-iso.ts status <run>
bun scripts/encryption-isolation/web-contexts.ts <run> [--headed] [--hold]
bun scripts/encryption-isolation/enc-iso.ts down <run>        # stop run processes, remove run containers/volumes/image, diff live
```

- `up <run> --only data,tower,autopilot,web` starts individual parts. Pass `data` first; it runs preflight and the pre-snapshot.
- `--autopilot <repo>` and `--web <repo>` on `init` select other checkouts. Revisions are recorded in `run.json`.
- After a Tower code change, run `stop <run> --only tower` then `up <run> --only tower`. Migrations re-run against the run database. `--only webA,webB` restarts the web servers. Use `down` for the whole stack.
- The first Autopilot image build takes several minutes. Later builds reuse the Docker cache.
- `openClients(run)` from `web-contexts.ts` gives end-to-end tests two signed-in-capable pages.

## Isolation guarantees and how they are enforced

- **Live compose project, volumes and image tags.** The live project, its volumes and its image tags are never used. Nothing reads `.env.prod` or `docker-compose.prod.yml`. Containers are created only through an owned-name guard, and `rebuild_deploy_docker.sh` is never called; it deploys the live stack.
- **Production credentials.** Preflight checks that no production credential is present. The Tower env is an explicit allowlist with no push, Forgejo, App Data, Stripe, model-provider or FIPS keys, and the unit tests cover it. Push alerts are off; relay, blossom and grasp integrations are off.
- **Tower service key.** Tower writes a generated service key into `<checkout>/.env` when none is supplied, and Bun would load that file on later runs. The launcher always supplies the run key and refuses to start if a checkout `.env` or `.env.local` exists. `up` re-checks afterwards.
- **Tower binding.** Started directly, Tower's default export listens on every interface. The launcher serves the same `fetch` on `127.0.0.1`, and `up` verifies the binding with `lsof`.
- **Secrets in argv.** Secrets never appear in argv. `run-env.ts` starts each module as a child with exactly the env file's variables, and Docker receives `--env-file`.
- **Autopilot data paths.** Autopilot's `data/` stores are tied to its checkout, so the harness never runs Autopilot from a checkout. It builds the supported isolated image from a `git archive` export and refuses anything under `data/` except `.gitkeep`. It never mounts host directories, never writes global goose/opencode config and never shares `~/.wingmen` or `~/.pm2`.
- **Web client.** By default the web checkout's Vite config binds every interface and proxies `/api` to the live `127.0.0.1:3100`. `web-server.mjs` overrides both, runs from the run env directory so the checkout's `.env.local` is never loaded, and fails unless bound to loopback.
- **Exact ownership.** Docker names are an exact generated set, never a prefix, so run `abc` can never claim `enc-iso-abc-def-*`. Every container, network and image ID is recorded in `state.json` when it is created. Teardown removes a resource only when its live name, ID and label all match: `io.nstack.enc-iso.run=<run>`, or the exact compose project for the Autopilot container. Mismatches are left untouched and reported, and `down` exits with status 3.
- **Process identity.** Each run process carries `--enc-iso-owner=<absolute run dir>` as an exact argv token, and its PID and start time are recorded. A process is stopped only when the PID, start time and token all match. A recycled PID or a sibling run never matches. Unit tests and a live decoy test (a sibling-run container and process both survived `down`) cover this.
- **Live diff.** `down` writes a post-snapshot. `evidence/live-diff.json` must report every pre-existing container unchanged (same name, ID and image), and `down` exits with status 2 otherwise.
- **Docker config for the build.** Compose builds use a run-owned `DOCKER_CONFIG` that holds only CLI plugin directories, plus an explicit `DOCKER_HOST`. Host registry credentials are never consulted, and the host credential helper cannot block the build on a Keychain prompt.
- **Not network-enforced.** Isolation is enforced by configuration, not by the network. The Autopilot container is configured only with run URLs (the live `127.0.0.1:3100` is unreachable inside it), but Docker Desktop's `host.docker.internal` gateway can still reach host ports. The deterministic test model makes no outbound calls. Add an egress policy before running a real model or tools that browse.

### Autopilot build-recipe overlay

At Autopilot `3c4c46d`, the isolated-test build recipe has drifted from its source:

- The Dockerfile copies `clis/`, which its dockerignore excludes.
- `bun install` needs `patches/` for `patchedDependencies`, but the recipe never copies it.

The harness repairs only the build recipe in its exported copy. It adds `!clis/**` and `!patches/**` to the dockerignore and `COPY patches ./patches` before install. Each change is recorded under `autopilotSourceOverlays` in `run.json`. Application source and the Autopilot repo are unchanged. Once Autopilot fixes the recipe, the overlay detects that and does nothing.

## Real versus simulated

| Real | Simulated or limited |
| --- | --- |
| Tower code from the current checkout, Postgres schema via `src/schema/run-migrations.ts`, SeaweedFS storage with sentinel and read/write probe | The model is Autopilot's deterministic Pi ACP executable (`Isolated release test reply. Prompt SHA-256: …`) |
| Autopilot server, broker vault, default profile, Tower subscription consumer, dispatch, session binding and signed reply publisher | Graph, blossom, grasp, push and billing are disabled |
| Web client from the current checkout; Chrome contexts with real NIP-07 signing and NIP-44 | Tower runs on the host, not in its production image |

Real model inference is a separate gate (H5). The supported inference-only route is Autopilot credits mode, in which the agent receives only a session-bound proxy token. It needs a dedicated spend-capped provider key that must not be copied from the live instance. On a shared macOS user, a claude agent with no token can fall back to the operator's Keychain login. Do not enable a model in this stack until a dedicated credential is approved and the fallback is closed.

Workspace creation, the Agent Connect import of the Autopilot bot and the encrypted workflow itself are follow-on steps. They use the run URLs and identities from `run.json` and the Autopilot helper (`docker exec <container> bun scripts/isolated-test/api.ts …`).

## Validation

```bash
bun test ./scripts/encryption-isolation/harness.test.ts
bun scripts/encryption-isolation/enc-iso.ts init <run> && bun scripts/encryption-isolation/enc-iso.ts up <run>
bun scripts/encryption-isolation/enc-iso.ts status <run>
bun scripts/encryption-isolation/web-contexts.ts <run>
bun scripts/encryption-isolation/enc-iso.ts down <run>   # inspect evidence/live-diff.json
```

## Cleanup

`down` removes run containers, anonymous volumes, the network, the run Autopilot image, the exported
source and the Vite cache. It keeps `tmp/encryption-isolation/<run>/` (evidence and private secrets)
for review. Delete that directory afterwards. Docker build cache from the Autopilot image is shared
host cache; prune it only after checking that no concurrent work needs it.
