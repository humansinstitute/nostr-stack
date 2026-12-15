# App Data channel approvals

This opt-in policy lets a publisher approve a particular article edition or a finance
reviewer approve an expense submission. Each app defines its own bounded payload schema.
Both use the existing App Data registration, stage, approve, row, batch, query and sync
operations. No core resource grant, typed Flight Deck role or channel permission changes.

## Declaration

See the two working manifests in [the disposable PostgreSQL test](../../scripts/test-channel-approval.mjs).
Names are local to the app. All three tables use global UUID primary keys,
`policy.mode: "container"` and a read verb mapped to `channel.read`. Channel readers
can see the assignment and decision metadata. Avoid private payloads unless the app
has a reviewed encryption and verification design.

| Table | Columns in addition to UUID id | Policy and constraints |
|---|---|---|
| editions | required bounded JSON `payload` | IH with a normal insert verb. No foreign keys. Include every approval-relevant input in the payload. |
| assignments | immutable UUID `grantee_id` | MR with `approval: {kind:"grant", decisions:"decisions"}`. Index beginning with grantee_id. |
| decisions | immutable UUIDs `grant_id` and `version_id`, immutable text `payload_sha256` with max_len 64 | MR with `approval: {kind:"decision", grants:"assignments", versions:"editions"}`. Restrict foreign keys to the respective ids and unique version_id. |

The two MR policies replace all ordinary mutation verbs. The engine rejects
extra columns, reuse of a grant family by another decision family, history import
or adoption of the protected MR tables, and core workspace installation.
Channel staging retains the existing authorization rules. Approval by a workspace
manager must supply both `manifest_version` and the reviewed `manifest_sha256`
for any manifest containing this policy, even on replay. Old channel manifests
still support version-only approval. A supplied digest must always match.

## Authority and transitions

1. A current channel reader with explicit `channel.grants.manage` creates an
   assignment for a different workspace member. One live assignment per actor,
   app, workspace, family and channel. Tombstone to revoke. Reassignment gets a new id.
2. A writer inserts a new immutable edition. The reviewer checks that exact id and
   JSON. Compute lowercase SHA-256 over UTF-8 JSON using the App Data digest
   (recursive sorted object keys, preserved array order, JavaScript JSON serialization).
3. The assigned actor must have current channel read access and must differ from the
   edition creator. Insert a decision naming the exact live assignment, edition and
   payload digest. The service checks both parent rows in the same namespace and
   channel, recomputes the digest and records the actor. General write authority
   grants no approval authority. Assignment confers neither write nor grant management.
4. No PATCH is allowed. Only the original decision actor with a still-live assignment
   can tombstone their decision. Revoke decisions before removing that assignment if
   an explicit withdrawal is required. Assignment removal prevents further decisions.
   It preserves historical decisions. The unique version constraint survives withdrawal.
   Submit a new edition for another decision.

Each mutation runs inside the workspace and app transaction with the authority lock.
CAS, one receipt per actor and mutation id, atomic batch rollback and current read ACLs
apply. A replay cannot restore a tombstone. A receipt is historical evidence.
Use the live decision for the exact edition, never a writer-set pointer. Approval
does not authorize execution, choose the latest edition, or enforce a downstream
job transition. A consumer requiring continuing authority must check the live grant
and decision atomically with that action before enabling it.

## Compatibility and validation

Use reviewed version **and** checksum pairs. The consumer helper
`requireReadPair` in `src/app-data/read-profile.ts` checks a capabilities response
against caller-supplied pins. It grants no access. Check headerless discovery and
the explicit selection separately. Retain the original profile, body and mutation id
on an uncertain retry. Hold an unverified or unsafe profile. A CAS conflict requires
a fresh read and a new intent. An additive enum expansion can still make an earlier
read profile unsafe.

Before proposing a successor, inventory staged and approved manifests separately.
Verify the actual active digest, every predecessor and all supported read projections.
Preserve existing declarations and legacy selection. Add new table names and aliases
only on a reviewed successor. A matching version number alone cannot identify a
lineage. Obtain separate approval for engine rollout, client compatibility and
manifest activation. Older engines cannot safely manage these declarations.

Run `bun --no-env-file scripts/test-channel-approval.mjs` with PostgreSQL 16 tools on
PATH. The script creates and removes its own password-protected cluster. Optional
positional arguments are the native TypedInbox source directory, a historical
provider draft JSON and a competing application release JSON. These are read-only
inputs to isolated checks. The script never signs requests or targets an existing
server. Runtime database credentials and the internal SQL writer remain trusted
server infrastructure. Clients use authenticated service operations.
