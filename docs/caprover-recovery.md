# CapRover offline recovery job

This is source packaging for a **one-shot, nonroot job**, not an API or an activated
backup schedule. It opens no port and starts no NStack service, bot or runner.
The orchestrator deploys `deploy/caprover/Dockerfile.recovery` through the existing
owner-space deployment mechanism. It must not expose a Docker socket, host exec,
privileged packages, arbitrary entrypoint overrides or an operator HTTP endpoint.
The image contains PostgreSQL 16 clients and Bun, and runs as UID/GID `1000:1000`.

## Operator prerequisites

1. Use only a new installation without graph, bucket version history, bucket
   policies, object locks, nonprivate ACLs or unfinished multipart uploads. The
   job rejects unsupported states rather than producing a partial backup claim.
   This intentionally narrow format is not a general-purpose S3 migration tool.
2. Provision a **new random 32-byte raw recovery key** on a separate durable private
   volume/secret store. Preserve that key independently of source identity, source
   database and the encrypted recovery bucket. The job reads an existing private
   regular file (mode 0600), or accepts the orchestrator-retained recovery key in
   `NSTACK_RECOVERY_KEY_BASE64` and materializes a temporary private 0600 file.
   It never generates, logs or exports a service identity key or a recovery key. The separate key is necessary to recover the archive.
3. Provision an unversioned, private, dedicated recovery bucket outside the source
   installation's failure domain, with distinct credentials. Source storage
   credentials need bucket versioning/ACL/policy/multipart inspection, paginated
   listing and object read/ACL/tagging. Recovery transport credentials need those
   bucket inspection operations plus object put/get. A missing inspection operation
   is a capability blocker; do not bypass it. No bucket policy is supported in v1;
   use authenticated provider access controls for private buckets.
4. Stop/quiesce the fresh API **externally**, stop every other DB/S3 writer and
   settle uploads. Prove the hold through the existing orchestrator (for example,
   stopped replicas plus denied writer logins and zero remaining writer sessions).
   Keep it in force until encrypted upload and off-host readback finish. A SQL
   snapshot alone cannot make DB rows and S3 bytes coherent. The job cannot stop
   services or independently establish absence of every external writer.
5. Mount the complete private identity directory read-only, the whole deployment
   configuration as a private JSON file, the key read-only and the evidence file
   read-only. Deployment configuration must be an env map or an object whose
   `envVars` is an env map; include all configuration needed to reproduce this
   installation. Supply `GRAPH_ENABLED=false`. Identity must come from opaque
   files, not `SUPERBASED_SERVICE_NSEC` in configuration. Do not log those files.
6. Disable automatic restart for this finite job where supported, publish no domains/ports and
   allocate at least 1 GiB memory. Keep the protected configuration in the
   deployment secret surface. A failed restore can leave isolated partial
   resources: discard them and repeat with newly empty targets. There is no
   automatic destructive rollback or overwrite.

## Fixed job configuration

Set `NSTACK_RECOVERY_ACTION` to exactly `inspect`, `backup`, `verify` or `restore`. Provide
matching structured JSON in `NSTACK_RECOVERY_JOB_JSON` or mount `/run/recovery/job.json`.
No CLI arguments are accepted. Environment configuration is useful where the
existing owner-space deployment route supports env/volumes but not file upload.
The JSON is secret because it contains new resource credentials. Never commit or
print an operational configuration. The following is a shape with placeholders:

```json
{
  "action": "backup",
  "source": {
    "installation": "fresh-installation",
    "database": "postgres://new_admin:REDACTED@new-pg:5432/new_db",
    "storage": {
      "endpoint": "http://new-storage:8333",
      "bucket": "new-private",
      "region": "us-east-1",
      "accessKeyId": "REDACTED",
      "secretAccessKey": "REDACTED"
    },
    "identityDirectory": "/run/source-identity",
    "identitySha256": "<sha256 of the whole opaque identity.json file>",
    "configFile": "/run/source-config/deployment.json"
  },
  "transport": {
    "endpoint": "https://independent-private-recovery.example",
    "bucket": "recovery-private",
    "accessKeyId": "REDACTED",
    "secretAccessKey": "REDACTED"
  },
  "objectKey": "unique-recovery-point.encrypted",
  "keyFile": "/run/recovery-key/key",
  "holdFile": "/run/recovery-evidence/hold.json"
}
```

For an env-only deployment, include optional `deploymentConfig` (the complete
JSON configuration object) and `hold` (the hold evidence object) directly in the
job JSON. The job materializes them in a private temporary directory and removes
that directory at completion. A supplied `NSTACK_RECOVERY_KEY_BASE64` must be a
canonical base64 encoding of exactly 32 bytes; it overrides `keyFile` only for
this process. Retain the original key durably and separately in the orchestrator
before starting the job. Secrets never enter the Docker build stage.

For CapRover services whose fixed restart policy cannot be disabled, set
`NSTACK_RECOVERY_KEEPALIVE=true`. The process runs exactly one action then stays
inert with no listener or polling; the manager stops/scales it after inspecting
the private result. Work deadline is cleared after the action. Each action first
creates an immutable private operation claim (`.started.json`). On restart, an
identical job may return its bound durable success but never executes the action
again. A failed, incomplete or mismatched operation fails closed; reconcile it
manually and use a fresh `operationId`/new isolated targets rather than retrying
mutation. `operationId` is an optional ASCII name (letters/digits/underscore/hyphen,
1–80 characters); status keys append it after the action name when supplied.
Changing credentials/config with the same operation identity is rejected.

When the existing deployment contract cannot mark a volume read-only, verify the
exact new source and separate target bindings externally. Recovery source file
access is code-enforced read-only, with identity/config fingerprints compared
before/after snapshot; no source writes or chmod/chown are performed by the job.
Prefer a platform read-only source mount when supported. This is not a sandbox
against a compromised container; no claim of a kernel-enforced read-only mount
is made on a broker that cannot express it.

To obtain the whole-file identity checksum without a remote readfile route, first
run fixed action `inspect` with the known source-volume mount, installation,
DB/S3 resource identities and private transport settings. It reads identity files
opaquely and writes only a sanitized identity SHA256/source resource binding to
`<objectKey>.inspect.result.json` in the private recovery bucket. It does not
perform a backup or claim a write hold. Use that returned SHA256 in source and
hold confirmations for subsequent backup/restore. `inspect` accepts an empty
input `identitySha256`, deriving it from the whole identity.json file internally.

Each action writes a private create-only `<objectKey>.<action>.result.json` on
success; a sanitized `<objectKey>.<action>.failed.json` is attempted on failure
only after transport privacy has been verified. Results contain no keys, file
contents, configuration or passwords. The orchestrator reads these through
normal authenticated S3, not a new operator route. An absent result is unknown
or failed, never proof of success. Use unique recovery point names. Logs contain
only action/completion or a generic failure. Deadline/termination kills active
job subprocesses; no automatic activation or runner startup follows success.

Database URLs have no query parameters. Use the normal new database administrator
credentials (role recovery needs database ownership and role creation), never host
execution. The archive uses `pg_dump --format=custom --no-owner --no-acl` against
PostgreSQL 16. Connection passwords are child environment variables, not argv.
No plaintext archive is written to disk or logs. Individual identity/config input
files remain on their protected volumes; isolated restored files are intentional
recovery outputs. Disable host core dumps/swap or use encrypted swap if protection
against host-memory spill is required; application-level in-memory encryption
cannot control host crash dumps or swap policy.

The hold JSON has this shape:

```json
{
  "version": 1,
  "source": "<targetConfirmation(source) SHA256>",
  "apiStopped": true,
  "allWritersStopped": true,
  "evidence": "<reference to independently verified orchestrator hold evidence>",
  "expiresAt": "<UTC timestamp at least five minutes in the future>"
}
```

`sourceIdentity` and `targetConfirmation` are exported from
`src/installation/caprover-recovery.ts`. Confirmation hashes bind installation name,
DB host/port/name, S3 origin/bucket, identity directory and expected whole-file
identity digest; credentials are excluded. Verify the expected source digest
independently from the stopped source. The job reads identity bytes opaquely and
never decodes or prints the seed/key. Hold evidence is rechecked before upload;
object listing/size/ETag is checked before and after extraction, but these checks
are not a substitute for the independently verified write hold.

## Restore

Set `action` and `NSTACK_RECOVERY_ACTION` to `restore`; use the original source
manifest identity and add `target`, `confirmTarget` and `platformRole` to the same
JSON. `target` has the same shape as source, with a distinct installation name,
DB name, bucket name and identity directory. The expected `identitySha256` is the
same saved source identity digest. The target confirmation is exactly
`targetConfirmation(target)`. `platformRole` names the reviewed, already provisioned
restricted connection role for the isolated restored database.

Provision an **empty, separately named PostgreSQL 16 database on a separate new server**, **empty private
unversioned bucket** and **empty real identity directory** exclusively for the
rehearsal. The target config path must be
`<target.identityDirectory>/deployment-config.json`. Never mount an existing
installation's volume. Do not start an API, expose the duplicate identity on a
public hostname or connect bots/runners. Keep all target writers stopped during
restore. The job validates all archive checksums and source identity before target
writes and checks all target resource emptiness before the first restore command.

Restore uses `pg_restore --no-owner --no-acl --single-transaction --exit-on-error`
then the existing `scripts/app-data-recover.ts` when an App Data registry exists.
That procedure restores documented compiled namespace ownership and grants; adopted
bindings remain unsupported and require separate reviewed recovery. Source role
passwords are not backed up by pg_dump; the complete encrypted identity directory
preserves the native credential file used by this explicit offline adoption. For native CapRover credentials, the explicit offline restore validates the
archived `app-data-credentials.json` source host/database binding and fixed v1
format, validates nonprivileged engine roles, restores their LOGIN passwords
from that encrypted file and verifies actual restricted logins. It changes only
that credential file’s target host/database binding to the confirmed isolated
target; workspace/identity markers remain byte-for-byte intact. This is an
explicit recovery adoption, not ordinary API startup adoption. The source
archive retains its original bytes. No password appears in results or logs. The opaque original config is
stored for review, **not applied** to the restore target. Point isolated probes to
new DB/S3 resources explicitly.

After success, verify private anonymous denial, object checksums/metadata, expected
DB rows, role/grant restrictions and future writes with isolated credentials. The
job reads back each restored object checksum. It writes private identity/config
files last and never starts any service. A success record contains action, counts, encrypted byte size and encrypted
SHA256. Restore also reports verified restricted-role/login booleans and fixed
workspace, generic-family authority, typed resource-view-state and native logical
resource-view-state row counts; it accepts no SQL or arbitrary query input. A failure emits a generic error
without child stderr, URLs, secret configuration or archive data.

`verify` downloads, authenticates/decrypts and validates the complete archive against
the expected source identity; it performs no restore. `backup` always reads back
its uploaded bytes, compares encrypted SHA256, decrypts and validates them before
reporting success. Upload is create-only (`If-None-Match: *`); use a unique point
name and a provider that enforces this condition.

## Fixed limits and verification

V1 limits: 1,000 objects, 16 MiB per object, 32 MiB aggregate object bytes,
64 MiB custom DB dump, 64 identity files of at most 1 MiB each, eight directory
levels, 128 directory nodes, 1 MiB config/job/evidence files and 128 MiB serialized
plaintext archive. Base64/manifest overhead counts toward archive size. There is
one five-minute process deadline. Other source client-backend DB sessions,
including idle sessions, cause backup rejection at both snapshot boundaries. Encryption is AES-256-GCM with a random 96-bit
nonce and authenticated format marker. Identity/config/object/DB components carry
SHA256 digests inside the authenticated manifest. S3 object user metadata, tags,
content type, encoding, disposition, language, cache control and expiry are saved.
No version history, ACL replication, bucket policy replication, graph or external
service data is claimed. Restore creates only private objects using target defaults.

Run the targeted unit tests:

```sh
bun test tests/caprover-recovery.test.ts
```

Run the explicit isolated local integration rehearsal:

```sh
NSTACK_RECOVERY_INTEGRATION=1 bun test tests/caprover-recovery.test.ts tests/caprover-recovery.integration.test.ts
```

It requires Docker, local Bun dependencies and PostgreSQL 16 `pg_dump`/`pg_restore`
on PATH. It creates only uniquely named task-owned PG16/MinIO containers and local
temporary files, destroys those fixtures in `finally`, and uses no shared NStack
runtime. It proves a writer-login hold, encrypted byte readback/decrypt, 105-object
pagination, private object metadata/checksum/access, isolated DB rows, existing App
Data recovery ownership/grants and future owner writes through an actual LOGIN; runtime LOGIN read succeeds
and direct writes fail. It rejects tamper, wrong
key, mismatched confirmation, nonempty DB/S3/identity, graph and versioned buckets.
It does not claim full native API mutation authorization or live CapRover/provider
acceptance. Build and rehearse the actual job image with `NSTACK_RECOVERY_IMAGE=<local-image>`
added to the integration command. The image path adds backup/verify/restore under
UID1000, all capabilities dropped and no-new-privileges, new source/target named
volumes, private-object checks and an actual restored runtime LOGIN. Its fixture
initializer may run root only to assign the new disposable input volume UID;
the recovery job never does. On Docker Desktop it uses host.docker.internal to
reach the isolated localhost-published fixture ports. Manager acceptance still requires the
local NStack rebuild/live smoke checks prescribed by AGENTS after accepting source
changes; the source worker does not restart the shared runtime.
