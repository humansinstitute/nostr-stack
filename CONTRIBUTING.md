# Contributing to NStack

Use Git, Bun 1.4.4 and Docker with Compose v2. Read the
[setup guide](docs/nstack-setup.md) for resource requirements and supported hosts.

```sh
bun install --frozen-lockfile
cp .env.example .env
```

Configure your own administrator identity, Postgres and S3-compatible storage in
`.env` before `bun run db:init` and `bun run dev`. Bun loads the env file; do not
source it in a shell. Never reuse production credentials for tests. For a complete
local installation use `bun run nstack:setup <installation-name>` instead.

## Checks

The public CI subset needs Python 3 and Gitleaks 8.30.x in addition to Bun and
Git. It requires no database or service credentials:

```sh
bun run docs:check
bun run test:public
bun run privacy:check
```

The full suite exercises Docker-backed NStack, Postgres, authentication and
storage. An unconfigured host cannot run it successfully. After backend source or
schema changes, rebuild and restart your **own disposable local runtime** before
running integration tests so they do not exercise stale code:

```sh
./rebuild_deploy_docker.sh
curl http://127.0.0.1:3100/health
bun --env-file=.env.example test
```

The rebuild script uses `.env.prod`; configure it for your local installation
first. Do not restart a shared runtime without its owner's authorization.
The test preload fills unset administrator and app identities with run-local
identities; runtime startup still requires explicit configuration. Tests may
modify their configured databases: inspect connection settings and individual
suite requirements before running them. Browser tests also need Playwright and
any sidecars documented by the suite. CI's source checks do not replace these
integration checks, a fresh installation, or device acceptance.

## Changes and review

Read [repository instructions](agents.md), keep shared types/OpenAPI and affected
client contracts aligned, and add meaningful behavioral coverage for changes.
Keep app business rules in app namespaces. Preserve the
[compatibility names](docs/branding-compatibility.md) and legal attribution.
Use Conventional Commits, such as `fix(storage): validate upload ownership`.
Describe the problem, behavior, validation and remaining activation requirements
in your pull request. Keep unrelated changes separate.

## Privacy and disposable outputs

Never commit credentials, real customer fixtures, logs, recovery files or
operator handoffs. Use synthetic fixtures and placeholder endpoints. Verify
`git check-ignore` and `git ls-files` before writing private evidence under
`tmp/docs/handoffs/`. Ignore rules do not erase history. The privacy gate scans
tracked working files, including binary bytes, and fails if its required scanner
is missing. Install Gitleaks 8.30.x for the history/staged scan; see the workflow.
A local ignored `.public-source-denylist` can extend checks with private markers;
CI cannot see that file. Scanner success is not proof of absence of private data.
Follow [SECURITY.md](SECURITY.md) for reporting. Remove task-owned disposable
outputs and stop task-owned test processes after checks; preserve shared data.
