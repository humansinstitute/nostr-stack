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
| Autopilot | Autopilot's supported `scripts/isolated-test` image, built from a `git archive` of the recorded commit and run directly as `enc-iso-<run>-ap` | **only** on the run's `--internal` network `enc-iso-<run>-int`; no published ports; all capabilities dropped; `no-new-privileges`; dead DNS resolver; labelled data volume `enc-iso-<run>-ap-data`; generated admin and bot identities; recipe overlays recorded in `run.json` |
| Egress broker | `oven/bun` container `enc-iso-<run>-egress-broker` on the internal network and the owned bridge `enc-iso-<run>-egress` | the Autopilot's only path out: fixed forwards to the run's own Tower, S3 and relay ports, plus the single inbound Autopilot API port; non-root; read-only; all capabilities dropped |
| Loopback sidecar | `oven/bun` container `enc-iso-<run>-ap-fwd` sharing the Autopilot network namespace | keeps the canonical `http://127.0.0.1:<port>` URLs working by relaying them to the broker; non-root; all capabilities dropped |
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
- `egress-probe <run>` proves the enforced boundary, and `restart-autopilot <run>` restarts the Autopilot behind it (see below).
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
- **Docker config for the build.** Container builds use a run-owned `DOCKER_CONFIG` that holds only CLI plugin directories, plus an explicit `DOCKER_HOST`. Host registry credentials are never consulted, and the host credential helper cannot block the build on a Keychain prompt.
- **Network-enforced egress (topology `egress-v1`).** See the next section. Older runs created before this revision (no `topology` in `run.json`) keep the earlier compose topology. That topology is **not** network-enforced and must not be used for real models or tools. Their teardown stays exact.

### Enforced egress boundary (`egress-v1`)

Configured URLs or proxy variables cannot be trusted: a shell, a raw socket or a model tool can ignore them. The boundary is therefore placed where the agent cannot change it:

1. **Internal network.** The Autopilot container joins only a Docker `--internal` network. Docker gives that network no gateway route, no access to the host or `host.docker.internal`, no internet and no external DNS. The container also gets `--dns 127.0.0.1`. Enforcement sits in Docker's networking outside the container namespace: a probe container **with** `NET_ADMIN` that rewrites its default route to the gateway still cannot leave.
2. **Broker.** A separate broker container is attached to both the internal network and an owned bridge. It runs `forwarder.ts` with a fixed rule list derived only from `run.json` by `egressPlan()`:
   - outbound: the run's Tower, S3 and relay ports to `host.docker.internal:<same port>`, pinned with `--add-host …:host-gateway` (no DNS involved);
   - inbound: `127.0.0.1:<autopilot port>` on the host to the Autopilot's internal IP, port 3600.

   Live ports, out-of-range ports, Postgres and the web ports are refused. The forwarder only copies TCP bytes: there is no CONNECT, no protocol parsing and no caller-chosen destination. An HTTP redirect cannot be followed, because the Autopilot can reach no other host.
3. **Canonical URLs unchanged.** The loopback sidecar in the Autopilot namespace serves `127.0.0.1:<run port>` and relays to the broker. Signed NIP-98 URLs and `Host` headers stay byte-identical: a signature for the canonical URL authenticates, and a signature for another host is rejected.
4. **Provider path disabled.** There is no provider rule, and `providerEgressRule()` refuses any configuration until a dedicated test key and an exact upstream are approved and qualified. No host credential is mounted or forwarded, so there is nothing to fall back to.

The policy is container network configuration, so it persists across restarts. `restart-autopilot <run>` restarts the Autopilot (its internal IP must not change) and recreates the sidecar.

`egress-probe <run>` makes real connection attempts from inside the Autopilot container and fails (exit 4) on any unexpected result. It writes `evidence/egress-probe-*.json`. It runs three passes:
- **as the Autopilot user.** Allowed: Tower over HTTP, S3, relay, and the broker directly. Blocked:
  - Postgres;
  - live 3100/3256/3600/7777/9010 on loopback, at the broker, via `host.docker.internal`, the host-gateway IP and the internal gateway;
  - the run's own ports directly on the host gateway (a broker bypass);
  - each sibling run's Tower, storage, relay, Autopilot API and database ports;
  - raw IPs, public HTTP and HTTPS, and DNS.

  Also: `CONNECT` is not tunnelled, and `HTTPS_PROXY` aimed at the broker fails.
- **as root** in the Autopilot container, after a route change (refused: capabilities dropped).
- **from an owned throwaway container with `NET_ADMIN`** after a successful route rewrite.

### Local model service (`init <run> --with-model`)

A credential-free inference endpoint for egress-v1 runs. Nothing about it is configurable at runtime.

| Item | Pinned value |
|---|---|
| Image | `ghcr.io/ggml-org/llama.cpp@sha256:7749304db2a3d77d469eaebd7c7d094a54e132ad3e060955531bca4cdcba0373` (OCI index; arm64 manifest `sha256:f86f4dc5eddc307ca5f55299037269b2f6fb5dc8b90253d426e9e7ceb1d5b1a4`). Source: https://github.com/ggml-org/llama.cpp |
| Weights | `Qwen/Qwen2.5-1.5B-Instruct-GGUF` at commit `91cad51170dc346986eccefdc2dd33a9da36ead9`, file `qwen2.5-1.5b-instruct-q4_k_m.gguf`, 1117320736 bytes, sha256 `6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e`, Apache-2.0 |

1. **Bootstrap, separate from any agent connection.** `model-fetch <run>` streams the fixed URL on the host into a uniquely named partial file. The exact byte size is enforced while streaming and the SHA-256 at the end; only a verified file is atomically renamed into the cache. Any failure removes only that download's own partial, so concurrent runs cannot delete or replace each other's downloads. The hash is checked again after the file is cloned into the run. Verified weights are kept in `tmp/encryption-isolation/_cache/models/<sha256>.gguf` and APFS-cloned per run. The runtime never downloads anything.
2. **Runtime.** `enc-iso-<run>-model` runs these server options: `--model` (fixed file), `--alias`, `--api-key-file`, `--jinja`, `--no-webui`, `--no-ui-mcp-proxy` and `--no-slots`. Property mutation (`--props`), metrics, slot-save, router, `-hf` and `--model-url` stay off. The container:
   - joins only the run's `--internal` network;
   - has a read-only root filesystem and read-only weights;
   - drops all capabilities and sets `no-new-privileges`;
   - runs as uid 65534 with a dead DNS resolver;
   - is capped at 3 GB memory with no swap, 3 CPUs and 256 pids;
   - gets no `LLAMA_ARG_*` environment.

   The per-run key is a random file mounted read-only. It is not a provider credential and never appears in argv.
3. **Fixed endpoint.** The sidecar maps `127.0.0.1:<model port>` inside the Autopilot to the model's internal IP. The Autopilot receives `ENC_ISO_MODEL_BASE_URL`, `ENC_ISO_MODEL_ID` and `ENC_ISO_MODEL_KEY_FILE` (a read-only mount) for the runtime-owned Pi provider seam. The model has no published port and no egress.
4. **Proof.** `egress-probe` adds checks that:
   - `/v1/models` returns 200 with the key and 401 without it;
   - property mutation via `POST /props` is disabled (501); read-only `GET /props` remains available with the key and was not further restricted;
   - the web UI, `/slots`, `/metrics`, router load and Ollama-style `/api/pull` / `/api/delete` all return non-2xx;
   - a probe container sharing the model's network namespace finds the host, raw IPs, public HTTPS and DNS blocked.

   `model-smoke <run>` sends a plain completion and a tool-call completion from inside the Autopilot. It fails unless the plain reply is exactly "pong" with finish reason `stop`, and the tool reply ends with `tool_calls` naming `get_time`. That is **standalone setup evidence only**. It is not the Pi agent path, and it never counts as encrypted-bot completion.
5. **Teardown.** `down` removes the model container and the run's weights copy. The verified cache stays. Delete `tmp/encryption-isolation/_cache/models/` when no runs need it.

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

Real model inference is a separate gate (H5). It also requires the `egress-v1` topology and a passing `egress-probe`. The supported inference-only route is Autopilot credits mode, in which the agent receives only a session-bound proxy token. It needs a dedicated spend-capped provider key that must not be copied from the live instance. On a shared macOS user, a claude agent with no token can fall back to the operator's Keychain login. Do not enable a model in this stack until a dedicated credential is approved and the fallback is closed.

Workspace creation, the Agent Connect import of the Autopilot bot and the encrypted workflow itself are follow-on steps. They use the run URLs and identities from `run.json` and the Autopilot helper (`docker exec <container> bun scripts/isolated-test/api.ts …`).

## Validation

```bash
bun test ./scripts/encryption-isolation/harness.test.ts
bun scripts/encryption-isolation/enc-iso.ts init <run> [--with-model] && bun scripts/encryption-isolation/enc-iso.ts model-fetch <run>   # model runs only
bun scripts/encryption-isolation/enc-iso.ts up <run>
bun scripts/encryption-isolation/enc-iso.ts model-smoke <run>   # model runs only; standalone setup evidence
bun scripts/encryption-isolation/enc-iso.ts status <run>
bun scripts/encryption-isolation/enc-iso.ts egress-probe <run>        # must report 0 failures
bun scripts/encryption-isolation/enc-iso.ts restart-autopilot <run> && bun scripts/encryption-isolation/enc-iso.ts egress-probe <run>
bun scripts/encryption-isolation/web-contexts.ts <run>
bun scripts/encryption-isolation/enc-iso.ts down <run>   # inspect evidence/live-diff.json
```

## Cleanup

`down` removes run containers, anonymous volumes, the network, the run Autopilot image, the exported
source and the Vite cache. It keeps `tmp/encryption-isolation/<run>/` (evidence and private secrets)
for review. Delete that directory afterwards. Docker build cache from the Autopilot image is shared
host cache; prune it only after checking that no concurrent work needs it.
