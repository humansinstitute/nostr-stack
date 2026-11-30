# Workspace copy v1 (operator tool; no server route)

`scripts/workspace-copy.ts` copies one Flight Deck PG workspace into a **new, separately owned workspace**, optionally in a
different NStack database (a test copy, a migration rehearsal, an isolated candidate instance). It is an operator tool run from
a checkout against explicit database URLs. It adds no route, table the server reads, or runtime behaviour; the only tables it
creates are its own provenance tables.

```
WORKSPACE_COPY_SOURCE_URL=postgres://… WORKSPACE_COPY_DEST_URL=postgres://… \
  bun scripts/workspace-copy.ts dry-run --source <uuid> --name Winns [--owner <npub>] [--owner-only [--include-member <npub>]…] \
      [--allow-missing-table <schema.table>]… [--exclude-table <schema.table>]… [--blob-target-dir <dir>] [--report <file>]
  bun scripts/workspace-copy.ts run      (same arguments; commits only when every check passes)
  bun scripts/workspace-copy.ts rollback --dest <uuid> [--blob-target-dir <dir>]
```

Object storage credentials come from the usual `STORAGE_S3_*` environment, or per side from
`WORKSPACE_COPY_SOURCE_S3_*` / `WORKSPACE_COPY_DEST_S3_*` (`ENDPOINT`, `ACCESS_KEY`, `SECRET_KEY`, `BUCKET`, `REGION`) when source and
destination are different NStack instances. `--blob-target-dir` writes the destination bytes
to a directory instead of S3 (rehearsals).

## Guarantees

- **Source is never written.** The source session is one `REPEATABLE READ READ ONLY` transaction (database-enforced): a
  single consistent snapshot, no writes of any kind, temp objects included. Updates/deletes on the destination must name the
  destination workspace id or the tool refuses to run them.
- **Real owner.** The destination `workspace_owner_npub` is `--owner` (default: the source owner). The owner must already be a
  source member; the tool never invents membership. The run fails unless the owner reads back as `owner` role and member of
  `Admins`. By default every source member, group membership and grant is carried (access parity: no one gains or loses access, nothing
  depending on a member is dropped; the copy stays as private as the source and nothing automated runs, because agent connections
  are not copied). `--owner-only` (optionally with `--include-member`) keeps only those principals; their dependants are
  removed and counted by table (closure) — a reduction, never a silent drop.
- **Collision-safe remapping.** Every copied row id (and every id embedded in text/json/uuid[] columns, including json object
  keys) is mapped by a deterministic hash of `(destination workspace id, source id)`. Actors and global registries keep their
  ids. The full map is stored in `workspace_copy_id_map`; runs in `workspace_copy_runs`. Destination id derives from
  `(source id, name)`, so repeating a run addresses the same workspace.
- **Exact verification before commit.** Each copied table is staged raw, remapped, and inserted only where the primary key is
  absent. Then, per table: every staged row must exist in the destination with identical content or be accounted for in the
  removed-by-closure ledger (`missing` and `mismatched` must be 0 on a first run, destination count must equal staged minus
  removed); no destination foreign key may dangle; no source id of a copied row may remain in remapped content; the owner is
  read back. Any failure rolls the destination transaction back and exits non-zero.
- **Repeat safe.** A second run inserts only rows the destination lacks, never overwrites destination edits, never deletes, and
  re-verifies every object's bytes.
- **Rollback.** `rollback` removes a destination that carries copy provenance (rows, id map, object rows and bytes). It refuses
  any workspace that is not a copy.

## Content policy

| Class | Treatment |
| --- | --- |
| Customer content, relations, history, ACL (scopes, channels, groups, grants, threads, messages, tasks, comments, docs and every version/recovery row, files, folders, audio notes, canvases, context tree, daily notes, org data, napplet data, personal ordering/pins/view state, workrooms, Goals native policies and the Ambulando Goals relational schema) | Copied, remapped |
| Signed instruction messages (`metadata.agent_instruction_signature`) | **Byte-identical** body and metadata. The signature binds the original workspace/channel/thread/body, so in the copy it is inert and verifiably not a fresh instruction. Nested signed Nostr events in json are never rewritten |
| napplet bundles/releases/installations | Only `workspace_id` re-addressed; hashed payloads identical |
| Object bytes | **Copied** to a new key per destination object (never shared, so deleting in one workspace cannot remove the other's bytes). Source and target are sha256-verified on every run. Document-like json/markdown content (`REWRITE_CONTENT_TYPES`) has embedded ids re-addressed (same length; new hash and size recorded on the object row) except bodies bound by hash to recovery rows. All other content, signed json and html stays identical; references left inside are counted |
| Derived/per-device sync state (record journal/current/heads/cursors/clients) | Not copied; the destination projection is rebuilt with the server's own emit function |
| Telemetry, queues, leases, agent connections/workspace agents, notifications, outbox, audit, receipts, feed cursors/receipts, external publications and repository bindings | Excluded, listed with reason and source row count in the report |
| Reader feed subscriptions and item states, personal wapps and the wapp installation rows they reference | Copied as ordinary customer data. Tower itself never fetches a feed; installation rows are inert descriptive metadata (publishing grants, destinations, intents and origin transitions stay excluded) |
| Owner-keyed namespaces shared across a same-owner's workspaces (`workspace_apps`, app rows, registered-app storage) | Not copied; documented isolation limit (see below) |

A table that has a `workspace_id` column and rows for the source but is in neither the copied nor the excluded list aborts the
run (fail closed), so a schema addition cannot be silently dropped or copied.

`--exclude-table` removes a copied table from the typed copy when its family is generic-authoritative in the destination, so there
is exactly one writable source; it is listed under `excluded` with that reason.

## Destination schema skew

The destination schema may be newer than the source. Known accommodations are applied and reported in `schema_adaptations`:
`idx_fd_task_single_assignee` is dropped only when the source has tasks with several active assignees and no primary (the same
unresolved-history exception `task_single_assignee_v1` preserves); the guard trigger still blocks new ones. The destination must
already contain every copied table; the Ambulando Goals relational schema is installed from the source with
`pg_dump -s -n <schema>` before the copy (or listed in `--allow-missing-table`, which is reported). Permission-registry rows
the source registered lazily are copied to the destination registry.

## Preserved entity ids (`--preserve-entity-ids`)

For an independent, otherwise empty destination NStack (its own database and object store) the copy can keep every row id and
change only the workspace id. Immutable signed history, native mention links and attention maps then resolve to the same entities
in the copy without altering any signature. The run is refused when the destination already holds any other workspace, and the
operator must supply a destination object store that is not the source store (`WORKSPACE_COPY_DEST_S3_*`). Set
`WORKSPACE_COPY_DEST_TOWER_SERVICE_NPUB` to the destination instance's service npub so the workspace routes to its own service.
Object keys are rebuilt from the (unchanged) ids in the destination store; bodies containing only unchanged ids stay byte-identical.
Do not use it for a same-instance copy.

## Known limits

- Owner-keyed namespaces are shared by every workspace with the same owner npub on one NStack. In a **separate** NStack
  instance they are independent; on the same instance a copy shares them with the source.
- Document and Goals content references are re-addressed only for the listed content types.
- By default every source member is carried (see Guarantees); only `--owner-only` removes members, and then reports every dependant it
  removed. Authored content always keeps its actor ids.
