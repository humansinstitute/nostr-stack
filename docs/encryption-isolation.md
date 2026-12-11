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
- The data phase applies the typed compatibility fixture to the new run-owned Postgres database before current migrations run. E1 uses the typed Flight Deck app. A normal empty NStack installation still starts in core mode.
- Container logs rotate at two 10 MiB files. Owned containers have memory, swap, CPU and PID limits. The restricted executor has its own 16 MiB tmpfs and a 4 GiB memory limit.
- Use `init <run> --deterministic-e1` to start the restricted deterministic executor without a local model, model weight or model network. Legacy model-backed runs still use `--with-model --e1-executor`.
- `--autopilot <repo>` and `--web <repo>` on `init` select other checkouts. Revisions are recorded in `run.json`.
- `egress-probe <run>` proves the enforced boundary, and `restart-autopilot <run>` restarts the Autopilot behind it (see below).
- After a Tower code change, run `stop <run> --only tower` then `up <run> --only tower`. Migrations re-run against the run database. `--only webA,webB` restarts the web servers. Use `down` for the whole stack.
- The first Autopilot image build takes several minutes. Later builds reuse the Docker cache.
- `openClients(run)` from `web-contexts.ts` gives end-to-end tests two signed-in-capable pages.

## Hosted pilot

Register two independent Autopilot managed web apps. Each app runs a copy of
`scripts/encryption-isolation/hosted-pilot.ts` from its own directory via a
`start` package script. Keep each operational `pilot.json` alongside it in
private, ignored handoff storage. The scripts use the assigned `PORT`.

- The `backend` manifest specifies `upstream`, the isolated loopback NStack
  URL, `origin`, its assigned HTTPS origin, `webOrigin`, the web app's
  assigned HTTPS origin, and `signerPubkeys`, the approved pilot actors'
  64-character hex public keys. The gateway preserves the exact public NIP-98
  URL and limits traffic to the pilot API. It admits device transports after
  NStack accepts root-signed registration. NStack verifies signatures, resource
  permissions and revocation on every request. The pilot uses authorized
  pulls and its ingress excludes query-token streams.
- The `web` manifest specifies `dist`, the exact static E1-enabled build
  directory. Build for the isolated app identity and the pilot HTTPS backend.
  Keep exactly one hosted build once qualification finishes.

Verify both HTTPS origins, CORS and signed access using generated identities
before delivering a known-recipient invitation privately. Confirm the exact
recipient proof from the holder UI before granting retained epochs. Preserve
the synthetic holder's sealed browser custody until pending human grants are
complete. Stop and unregister the two pilot apps before taking down the run.

For CLI qualification, the owned Autopilot replacement accepts
`--reasoner scripted-cli-v1` on a model-free restricted run. It uses the
existing `cli-v1` profile and a loopback-only scripted OpenAI-compatible
fixture at the run's allocated model port inside the Autopilot network
namespace. Qualify the actual bound CLI against the real backend and use
separate evidence for any provider-backed smoke.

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

`replace-autopilot <run>` activates a reviewed Autopilot source change on an existing run without `up` or `down`:
- `prepare --revision <commit> --expect-files src/a.ts[,...]` requires a descendant of the active revision whose diff changes only
  runtime sources under `src/` (tests and docs are ignored; dependency, lockfile, recipe, script, deletion or rename changes are
  refused); the required `--expect-files` pins the exact reviewed file set and refuses any other runtime file. It tags the exact recorded run image with an owned local base tag
  (`<run tag>-base-<id12>`, checked to name that image before and after the build; BuildKit cannot build FROM a bare image id) and
  builds a candidate tag `FROM` it plus those files (no `RUN`, `--network none`, `--pull=false`), then verifies, with short-lived network-none probe containers, the revision label, the
  same non-root user and uid/gid, Pi and Node versions, command, health check, workdir and env, and each copied file's hash and
  owner/mode (a modified file must match the run image; an added file must be root-owned 644). No run container changes.
- `activate --image <sha256:id> --confirm-quiesced` (a prepared or backed-up image of the run) backs up `run.json`, `state.json`
  and a tag on the current image first, then replaces only the owned Autopilot container (without `-v`, so the data volume stays)
  and its sidecar, with the arguments shared with `up`. If any check after the start fails (internal IP changed, health, Tower,
  Pi/Node, model), it stops the replacement and its sidecar and leaves the broker, the run image tag, `state.json` image and `run.json` unchanged.
  Only after all checks pass does it move the run image tag and record the new image id, revision and activation history.
- `activate --image <recorded run image> --recover --confirm-quiesced` brings the Autopilot back on the recorded run image after a
  failed activation (the container may be absent); nothing is retagged and the recorded revision stays. Rollback after a successful
  activation is `activate --image <backup image>`.
- Docker cannot pin the internal IP on the run's auto-assigned subnet, so the replacement normally, but not provably, reuses it;
  qualify the helper on a throwaway run first. `--confirm-quiesced` is the operator's attestation: activation restarts the Autopilot,
  which restores persisted custody at boot, so quiesce bot work before and verify the bot's lock state through the supported control
  afterwards (the harness has no owner control access).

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

### Real-browser workflow runner (`workflow/run.ts`)

The runner drives the encrypted collaboration flow through the normal web UI in fresh run-owned Chrome profiles. It never starts or restarts services; bring the stack up first with `up`. Initialise pilot runs with the web feature flag, for example `init <run> --web <isolated checkout> --web-define VITE_E1_PILOT=1`.

```bash
bun scripts/encryption-isolation/workflow/run.ts plan <run>         # read-only: guard, gates, selector coverage
bun scripts/encryption-isolation/workflow/run.ts milestone1 <run>   # two-browser encrypted flow + privacy scan
bun scripts/encryption-isolation/workflow/run.ts scan <run>         # server-side canary scan only
bun scripts/encryption-isolation/workflow/run.ts identities <run>   # read-only durable-identity precondition
bun scripts/encryption-isolation/workflow/run.ts failures <run>     # F.1-F.3: tamper, lost accepted write, crash during rotation
bun scripts/encryption-isolation/workflow/run.ts milestone2 <run>   # real bot (M2.0-M2.3), then F.6 stale, F.4 restart mid-claim, F.5 queued revocation
bun scripts/encryption-isolation/enc-iso.ts model-hold <run> hold|release|status
```

- **Milestone 2 (real bot).** It needs a `--with-model --e1-executor` run and the `ap` and `model` gates. Steps, in order:
  - **M2.0 boot gate:** checks the restricted-executor flag, the pinned model env, the private executor tmpfs (`noexec`, mode 0700), no swap, `pi` and `node` present, no deterministic executor, and passing model-smoke evidence after the current AP start.
  - **M2.1 bot join:**
    1. A invites the bot as an agent through the normal Encryption invite form (`e1-invite-kind-agent`). This also creates the membership, and the bot must be an `agent` actor (read-only SQL).
    2. The `wm-e1-invite` v1 token is read from the link fragment and checked against the shared contract and the run.
    3. The bot's AP subscription is created through the supported `POST /api/agent-chat/nstack-connect`, with the workspace's public fields taken read-only from the run Tower's workspace row. The AP verifies them itself with a bot-signed `GET /descriptor`.
    4. Exactly one active subscription for the bot and workspace on the run Tower must be observed before `accept-invite` (token and body over stdin only, keys exactly `botNpub` and `inviteToken`).
    5. The holder confirms the exact bot npub, and the AP poll self-installs the grant.
  - **M2.2 the bot answers from the thread:**
    - **Setup:** the bot is paused with the control-plane `lock`. A starts a thread with a neutral root, posts the private fact as a reply, then asks a fixed question that excludes it, mentioning the bot through the normal picker.
    - **Before release:** the harness recomputes the expected `thread_read` digest from Tower revisions (read-only SQL), then releases the bot with `restore`.
    - **Pass:** exactly one verified bot reply carrying the fact. The binding judge must also pass: exactly one completed claim and one `e1-exec` session in the window, the `[workspace-e1-tool]` audit bound to that claim's `execution_id`/`instruction_uuid`, a digest match, and the broker `identity.read` count equal to the audit count. The audit actions must be `thread_read` only. The vendored ENC-03 read-only emission counts must show no bot instructions, no agent-inbox notifications and exactly one reply revision with no signed mentions. Human notifications are judged event-bound by the notification oracle (`workflow/sql/m2-bot-notification-oracle.sql`, `workflow/notification-oracle.ts`), bound to the reply's outbox event and rule event, never by `created_at`: exactly one neutral `chat_thread` item per eligible human channel reader (current member, live `channel:<C>:thread` access, no agent profile, not the bot) with the `New activity in <channel>` template, an empty body and no context title; push delivery rows per reader in Tower's decision order (one skipped row for mentions-only, preference off or no active subscription, otherwise one row per active subscription), titled `Flight Deck` with the body `New encrypted activity in <channel>`, exactly the allowed payload keys and opaque reply ids, and zero canary hits. Any mention, DM, unknown category, agent or ineligible recipient, duplicate, stray bot-triggered row or unverifiable condition fails.
  - **M2.3 egress after restart:** an ownership-verified `restart-autopilot`, a later `StartedAt`, and a fresh egress probe.
- **Evidence reading rules.**
  - **Audit records:** read only from the AP daily log files, windowed by byte position (no dedupe). A record counts only when it starts a line as `<ISO>Z [INFO] [workspace-e1-tool] {` (or `[capability-broker]`), ends at its own closing brace, and has exactly the audit entry's keys.
  - **Claim binding:** the completed claim must be for the instruction the harness asked.
  - **Clocks:** `t0` for Tower row windows comes from the run Postgres clock. Gate hold times come from the gate's own clock.
- **Failure scenarios (bot):** these use the `lock`/`restore` pause and the model hold gate. There are no sleep races: waits use bounded polling on Tower instruction rows, AP claim and outcome rows and rendered rows, and duplicate checks keep a fixed observation window.
  - **F.6b:** a policy roll after admission while the bot is paused; it must be refused, with no claim and no reply.
  - **F.6a:** a question composed offline while the same identity rolls the key on a second device (restored from backup, so the bot keeps its grant). Tower refuses the old-generation write (409 `authority_changed`) and never records it; Tower's `instruction_stale` means time expiry only, never a roll. After a receipt check (404), the web re-seals the content under the new key on its next retry with NO instruction: exactly one revision of the question at the rolled generation and epoch, zero instructions, and no claim, outcome, model connection or reply. The local withheld notice (`e1-withheld-instruction`) must be on that row, with no server stale notice. One "Ask again" (`e1-withheld-ask-again`) must produce exactly one admitted deferred initial instruction (empty parent) bound to that message, a completed claim and exactly one reply. This needs web 2811 (WEB44).
  - **F.4:** the claim is observed under hold, then the AP restarts (fresh egress); the same `execution_id` must complete once at a higher lease.
  - **F.5:** the instruction is observed queued, then the bot is removed; there must be no claim, no model connection and no reply.
- **Failure scenarios (UI):** F.1 tampers pulled rows (ciphertext, author, route, metadata). F.2 loses the response to an accepted write; reconciliation must leave exactly one revision and one row. F.3 closes the browser after an accepted rotation POST whose response was withheld; the retry must replay identical bytes, and the generation must advance exactly once. All injections are made at the HTTP layer by the harness and are labelled as such.
- **Model hold gate.** `enc-iso-<run>-model-hold` (`model-hold.ts`) is a fixed-target forwarder in front of llama.cpp. The sidecar maps the canonical model port to it.
  - **Networks:** the model joins only a model-only `--internal` network (`enc-iso-<run>-model-int`). The gate joins that network and the Autopilot's internal network. The egress probe proves the model's direct address is blocked from the Autopilot, with and without the key.
  - **Control:** only container signals on the exact owned container (`USR1` hold, `USR2` release); `model-hold` waits for the gate to confirm the new state.
  - **Logging:** only `{seq, received_at, held_at, released_at, status}` per connection. No bodies, lengths or digests.
  - **Scope:** it is a test control, not a security boundary. The egress probe also proves that the gate's namespace has no egress.
- **Restricted executor launch.** `--e1-executor` adds a private `noexec,nosuid,nodev` 16 MiB tmpfs (mode 0700, owned by the image runtime user) at `/app/data/workspace-e1-executor`, and sets `--memory` equal to `--memory-swap` (no swap). No content exemption exists anywhere in the scan.

- **Durable identities first.** Every synthetic npub the workflow exposes (A, B, C and the bot) must already be a durable Tower identity, meaning a `user_profiles` or `flightdeck_pg_actors` row, before it appears in an invitation. Otherwise the npub could be pre-claimed as someone's workspace key.
  - This is a fixture precondition, not a proof-of-possession fix.
  - The runner verifies it and refuses `milestone1` until the rows exist.
  - `run.ts bootstrap-identities <run>` provisions them. This is an approved test-fixture step, not the product identity flow.
    - **Guards before any write:** it refuses unless the run guard and the milestone-1 gates pass and the Postgres container is the exact owned one.
    - **What it writes:** in one transaction it checks that the Tower schema exists, refuses if any of the run's synthetic npubs is already registered as a workspace key, then inserts missing `user_profiles` rows with `ON CONFLICT DO NOTHING`. This is the same as `ensureUserProfile`.
    - **What it never does:** update an existing identity or write actors. An npub that already has an actor row, such as the bot's agent actor, is already durable: it is skipped and reported, and never gets a second, human profile. It takes no npub arguments and passes only public npubs.
    - **Evidence:** it verifies the result read-only and writes `evidence/identity-bootstrap-*.json` (labels, inserted versus already present, provenance).
- **Connecting.** Browsers connect directly to the run Tower URL by default. The web client uses an absolute base URL and Tower allows CORS. `--connect-url origin` uses the same-origin `/api` proxy instead.
- **Invite recipients open the workspace manually (known limitation).** Accepting an invite does not open the invited workspace: the web app never adopts a workspace from an invite, because the invite's Tower host is chosen by the inviter and is not trusted. An "Open workspace" step after joining is a later ENC05 product feature; there is no new wire contract for it. Until then, M1.3 (B) and M1.6 (C) do what a user would do with existing controls:
  1. **Trust decision before Connect.** `trustInviteForConnect` declines, before touching any control, unless the invite names the run's Tower origin (`--connect-url` target, or the inviter's origin with `origin`), the created workspace UUID and the inviting holder. The driver connects only to its own configured Tower URL, never to the URL in the token.
  2. **Accept**, then normal Connect: "Add workspace..." in the sidebar workspace switcher reopens Connect after the invite landing closed it. Enter the trusted Tower URL; the workspace step must show the recipient's npub; select the single row whose `data-workspace-id` is the exact UUID, or the access gate's exact row. The visual first row or a sole row is never assumed.
  3. **Lock check only with the composer open.** Deck > New thread (single scope/channel chooser when shown). Inside the open create panel, `e1-composer-locked` must be visible and the thread composer `contenteditable="false"`; the panel is then closed normally.
  4. **After the grant (M1.4):** the banner's Check access while it is still shown, otherwise Settings > Encryption Check access.

  No store injection, backend seeding or API shortcut is used, and access control and grants are unchanged. Whether a member without a grant sees exactly one writable channel in the chooser depends on the workspace and is reported by the step if not.
- **Documents are opened by row identity.**
  - An encrypted document's Docs list title is decrypted only when the document is opened, so with a known document id the driver clicks the single visible `.doc-item[data-doc-row-type="document"][data-doc-row-id=<id>]` row (public ids only).
  - Only the opened, verified header (exact id, author), the exact title and the body count as proof; the list row is never trusted for content.
  - Requires a web build that renders these row attributes; on older builds the dependent steps are blocked by the selector contract.
- **Composer attachments, not Files (known limit).**
  - M1.3 and M1.6 assert the workspace composer attachment control inside the open New thread composer: the reply attachment input is present and disabled.
  - Unrelated file inputs (Connect QR scan, personal WApp image, workspace avatar) are not counted.
  - The Files section upload is not UI-guarded in encrypted workspaces; refusal is enforced by the central E1 request gate. No runtime file or media upload is qualified by this workflow.
- **Check access finishes the manual sync through its normal close.**
  - A SUCCESSFUL Check access (the banner hides, or the card reads "This device holds the current workspace key.") starts a manual full sync (`syncE1Access` → `syncNow`). Its "Full workspace sync" modal stays open after completion and intercepts every click.
  - The driver waits (bounded) for it and closes it once through its × only after a clean completion: the label reads "Full sync complete.", no sync error is shown and no family row is in error.
  - Any other terminal state, or a missing modal after a known success, fails with the modal left open.
  - A Check access error is reported verbatim.
  - There is no forced click and no store write.
  - After the grant (M1.4), the encryption card must read "Key held on this device" before any further B step. B's status reads "Locked" after a boot until Check access.
- **Original message (M1.4, M1.7, M1.9).** The exact original record is opened through its thread's Deck Inbox CHAT card. The Inbox keeps one card per thread, so an older original keeps its own card after later threads, such as the post-roll message. The driver waits, within the step budget, for exactly one visible chat card that SHOWS the expected text (before decryption a click no-ops), clicks it once, then requires the exact record id, `verified`, by the author.
  - There is no reload or captured-URL fallback: a Deck send never writes the thread into the route (`syncRoute: false`).
  - Failures name the stage, the route (path and UUID values only) and the record's rendered state, never content.
  - Recent channels shows only a channel's latest thread, so it is used only for that (M1.8), and also only once its row shows the expected text.
- **Restricted executor.** For the bot milestone, initialise with `--with-model --e1-executor`. The Autopilot then gets `WINGMAN_E1_RESTRICTED_EXECUTOR_HOST=1`, which means no native agent sessions on that instance. `up` checks that `pi` and `node` resolve inside the image.

- **Run guard.** Only `egress-v1` runs are accepted. The web source must be the gated isolated checkout, never the canonical live-watched one (a symlink to it counts as the canonical one).
- **Gates.** `private/gates.json` (`{version:1, components:{api,web,ap,model}}`) is written by whoever qualifies the components, not by the runner. Each component pins a full commit and, optionally, the `git diff HEAD --binary` sha256, the exact untracked files with their hashes, a branch and pathspecs. Any edit after qualification refuses the milestone. Milestone 2 also needs the `ap` and `model` gates, a `--with-model` run and passing model egress evidence.
- **UI contract.** `workflow/contract.ts` names every selector. `plan` reports the missing ones, and each step that depends on one is recorded as `blocked`, never worked around. Steps whose prerequisites did not pass are blocked too.
- **Signer.** The signer is an injected NIP-07 test provider in the runner process, bound to the profile's origin. Calls are audited by operation and kind only. It is not a qualified wallet extension.
- **Privacy.** Per-run random canaries live in `private/canaries.json`; evidence refers to them only by sha256.
  - **Needles.** Each canary `enciso <label> <24 hex>` yields its full phrase, its `enciso <label>` prefix (truncated previews) and the head and tail 16 hex of the suffix (search lexemes, partial copies).
  - **Encodings.** Each needle is searched raw, JSON-escaped, URL- or form-encoded and as hex (all case-insensitive), and as exact base64/base64url at all three alignments.
  - **Normalised views.** Content is also searched after bounded normalisation: `\uXXXX` and HTML entities decoded, NBSP folded, UTF-16LE views, and gzip members inflated (tolerant of truncation and trailing bytes).
  - **Limit.** This detects copies and common encodings, not semantic exfiltration (a paraphrase, a summary or a re-encryption).
- **Scanned sources.** Every expected source is listed with a status. A required source that cannot be read (missing container, non-zero exit, timeout) fails the milestone; `scan` exits 9.
  - **Required in milestone 1:**
    - `pg_dump` and raw PGDATA;
    - every S3 object through the API, and the raw storage volume;
    - the relay database;
    - Postgres, storage and relay container logs;
    - the Tower, migrations and web host logs.
  - **Milestone 2 only (`not_applicable` in milestone 1):**
    - the Autopilot data and temp directories;
    - the Autopilot, broker, sidecar and model logs;
    - the model filesystem. It is verified read-only (no persistent prompt or slot cache), otherwise recorded `not_scanned` and failed.
  - **Transient exemption.** No hit is exempt in milestone 1. In milestone 2 only an agreed executor path that `docker inspect` reports as tmpfs is reported instead of failed; none is agreed yet.
- **Key markers.** Plaintext key-bag and recovery markers (`nstack-key-bag`, `key_b64url`, `nstack-recovery-v1`) must be absent from every server-side source, raw or base64. The first two must also be absent from browser storage and the DOM.
- **Local and browser checks.**
  - Locked and no-grant profiles are checked through the DOM, localStorage, sessionStorage, IndexedDB, CacheStorage, OPFS and cookies.
  - Request bodies are captured as bytes, together with sent WebSocket frames and every non-GET request.
  - Invitation fragments, backups and passphrases stay in memory, are scrubbed from errors, are masked in screenshots and must never appear in any request.
- **Revocation.** The removed member must get no fresh 2xx naming any protected identifier: the workspace UUID, or a record, document or storage id seen for that workspace before removal. It must also get at least one denial. Public service paths are excluded, and other successful responses are recorded for review.
  - If streams were used, the step fails until a dedicated stream probe exists. The E1 UI is pull-only, so streams are normally `not_exercised`.
  - Removal must not roll the key: no policy POST afterwards, and the holder's observed policy generation is unchanged.
- **Source binding.** Gated fingerprints are re-observed at the end of a run, and any change fails it.
  - **API gate coverage.** A path-scoped API gate must cover everything the run Tower loads: `src`, `package.json`, `bun.lock`, `bunfig.toml` and `tsconfig.json`.
  - **Path-scoped gates** (for example the API with the paths above): unrelated commits may land, but the qualified commit must be an ancestor of HEAD, the gated paths must have no committed diff since it, and the working tree must match the gated diff and untracked set. Gates without paths keep exact HEAD equality.
  - **The run Tower** must have started after the newest modification of any gated API file, so the loaded source is the gated source. Otherwise restart it with `stop`/`up --only tower`.
  - **The Autopilot** image revision recorded in `run.json` must equal the `ap` gate commit, and in milestone 2 the running container must use the exact recorded image ID. The `ap` and `model` gates must be the run's Autopilot and Tower sources, and the web gate must pin its branch. Milestone-2 egress evidence must be complete, failure-free and newer than the exact Autopilot container's start.
- **`plan` writes nothing.** Interrupted runs list every unexecuted step as blocked or untested.
- **Evidence.** Each run writes to `evidence/workflow-<timestamp>/`: `results.json` (per-step status), signer audits, requests and responses, `server-scan.json`, masked screenshots and a live-container diff.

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
bun scripts/encryption-isolation/enc-iso.ts replace-autopilot <run> prepare --revision <commit> --expect-files <src files>   # then activate --image <id> --confirm-quiesced (or --recover)
bun scripts/encryption-isolation/web-contexts.ts <run>
bun scripts/encryption-isolation/enc-iso.ts down <run>   # inspect evidence/live-diff.json
```

## Cleanup

`down` removes run containers, anonymous volumes, the network, the run Autopilot image, the exported
source and the Vite cache. It keeps `tmp/encryption-isolation/<run>/` (evidence and private secrets)
for review. Delete that directory afterwards. Docker build cache from the Autopilot image is shared
host cache; prune it only after checking that no concurrent work needs it.
