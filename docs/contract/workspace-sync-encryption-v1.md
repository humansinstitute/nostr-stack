# NStack Workspace Sync Encryption v1 (`nstack-sync-v1`)

- **Contract ID:** `workspace-sync-encryption-v1`, capability token `workspace_sync_encryption_v1`
- **Status:** NStack implementation contract for parallel clients (Mac, CLI, web, agents). Approved scope: optional, fresh workspaces only.
- **Vectors:** `docs/contract/fixtures/workspace-sync-encryption-v1-vectors.json` (regenerate with `bun scripts/generate-sync-enc-vectors.ts`)
- **Reference code:** `src/crypto/sync-encryption.ts` (also the server's structural validators)
- **Relationship to E1:** independent. `workspace-encryption-e1` stays frozen and unchanged. A workspace is sync-encrypted when `flightdeck_pg_workspaces.encryption_epoch IS NOT NULL`; E1 workspaces use their own state table and never set this column. A workspace is never both.

## 1. Model

1. Absent/`null` `encryption_epoch` means plaintext legacy behaviour. Nothing about existing workspaces changes. There is no conversion route: encryption can only be chosen when a workspace is created (`POST /workspaces/sync-encrypted`).
2. One random 32-byte workspace key `K(e)` per epoch `e` (starting at 1). The server never sees any `K`.
3. `K(e)` is wrapped with NIP-44 v2 to each member's npub (people **and agents**) by a current key holder. The server stores wrapped keys and returns each member only their own.
4. Private fields are encrypted client-side with AES-256-GCM before they leave the process, and decrypted before they reach the normal local database. Server rows hold ciphertext envelopes plus the placeholder `[encrypted]` where a plaintext column exists.
5. NStack keeps structure: ids, parent/channel/thread links, membership, ACLs, revisions/row versions, authorship, timestamps, instruction signatures, mention recipients, attachment object ids, sizes and timing.
6. Removing a member marks the workspace `rotation_required`. Until a key holder publishes epoch `e+1` (new key wrapped to every remaining member), the server **rejects content writes** (`409 encryption_rotation_required`). Historical wrapped keys stay available for reading old content.
7. Stale writes (envelope epoch ≠ current epoch) are rejected with `409 stale_encryption_epoch`.
8. A client with no key for an epoch **waits** (shows nothing/pending, retries after a state refresh). It never falls back to plaintext and never sends plaintext.
9. Anything not listed in sections 4.5 to 4.10 is refused with `409 unsupported_crypto_capability` in a sync-encrypted workspace (fail closed). Reads of structure remain available; server-side `/search` is refused.

## 2. Primitives

| Item | Value |
| --- | --- |
| AEAD | AES-256-GCM, 32-byte key, **random 96-bit nonce per encryption** (CSPRNG), 128-bit tag appended: `ct = ciphertext \|\| tag16` |
| Key wrap | NIP-44 v2 (`nostr-tools` `nip44.v2`), standard padded base64 payload carried verbatim |
| Encodings | `base64url` unpadded canonical for `nonce`, `ct`, keys inside wrap text; NIP-44 payload is std base64 |
| UUIDs | lowercase canonical hyphenated |
| Epoch | positive integer (JSON number) |

Never reuse a nonce under one key. Production code must never accept a caller supplied nonce (only vector tests do). Random 96-bit nonces are safe for ~2^32 messages per key; rotate before that.

### 2.1 Envelope

```json
{ "v": 1, "alg": "A256GCM", "epoch": 1, "nonce": "<b64url 12 bytes>", "ct": "<b64url ciphertext||tag16>" }
```

Exactly these five keys. The server checks structure only (and `epoch`); it cannot verify `ct` authenticates.

### 2.2 AAD (authenticated, never transmitted)

UTF-8 of five lines joined by `\n`, no trailing newline:

```
nstack-sync-v1
<workspace_id>
<epoch decimal>
<type>
<context>
```

| `type` | `context` | Plaintext (UTF-8 JSON, then encrypted) |
| --- | --- | --- |
| `message` | `<channel_id>:<message_id>` | `{"v":1,"body":"...","metadata":{...}}` (attachment descriptors, labels, mention labels live here) |
| `doc` | `<channel_id>:<doc_id>` | `{"v":1,"title":"...","body":"..."}` |
| `task` | `<channel_id>:<task_id>` | `{"v":1,"title":"...","description":"...","metadata":{...}}` |
| `file` | `<storage_object_id>` | raw file bytes (blob container, section 2.4) |
| `comment` | `<parent_id>:<comment_id>` (task, doc or file id, then comment id) | `{"v":1,"body":"...","metadata":{...}}` |
| `thread` | `<channel_id>:<thread_id>` | `{"v":1,"title":"..."}` |
| `filemeta` | `<channel_id>:<file_id>` | `{"v":1,"display_name":"...","description":"...","mime":"...","size":N,...}` (file library record) |
| `folder` | `<channel_id>:<folder_id>` | `{"v":1,"title":"..."}` |
| `reaction` | `<target_id>:<reaction_id>` | `{"v":1,"emoji":"party"}` |
| `profile` | `<workspace_id>:<actor_id>` | `{"v":1,"display_name":"..."}` |

Every record id above (`message_id`, `doc_id`, `task_id`, `comment_id`, `thread_id`, `file_id`, `folder_id`, `reaction_id`) is a **client-allocated lowercase UUIDv4 sent as `id`** so the AAD is known before the request. A thread that the server creates for a chat message (`create_thread`) has a server-allocated id and no title ciphertext; standalone threads (4.7.5) are client-allocated and sealed. The same epoch appears in the envelope and AAD, so an envelope moved to another epoch, record, channel, workspace or type fails authentication.

### 2.3 Key wrap

Wrap plaintext (UTF-8, `\n` separated): `nstack-sync-v1-key`, `<workspace_id>`, `<epoch>`, `<b64url 32-byte key>`.
`wrapped_key = nip44.v2.encrypt(plaintext, conversationKey(wrapperSecret, recipientPubkey))`.
Recipient opens with `conversationKey(recipientSecret, wrapperPubkey)` using the `wrapper_npub` the server returns, then **must** verify workspace id and epoch in the plaintext match the request. The server checks only that `wrapped_key` is a well-formed NIP-44 v2 payload (version byte 2, length bounds).

### 2.4 Blob container (file bytes)

```
offset 0   8 bytes  ASCII "NSSYNC1" then 0x00
offset 8   4 bytes  epoch, uint32 big-endian
offset 12 12 bytes  nonce
offset 24  n bytes  ciphertext || tag16   (AAD type=file, context=<storage_object_id>)
```

The object id comes from `storage/prepare`, so prepare first, then encrypt, then upload. The server verifies magic, minimum length and that the epoch equals the current epoch (and not rotation-required) on upload and on complete. File name, MIME type, size and hash for the user live **inside the encrypted message plaintext** (`metadata.attachments`), never in storage metadata.

### 2.5 Signed instruction body

Chat messages must carry `message_signature` (existing kind 33358 format). In a sync-encrypted workspace the signed `body` string is **not the plaintext**:

```
body := "nstack-sync-v1:" + sha256_hex(canonical_envelope_json)
canonical_envelope_json := {"v":1,"alg":"A256GCM","epoch":E,"nonce":"..","ct":".."}   (this key order, no whitespace)
```

`event.content`, the `body_sha256` tag and wrapper `body_sha256` are computed over that string. This binds the signature to the exact ciphertext.

## 3. Test vectors

See the fixture JSON. Summary (all inputs are public test values):

- workspace `6f1f7c2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f`, channel `11111111-2222-4333-8444-555555555555`, message `aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`, `K(1)` = `0x42` repeated 32 times, nonce = `0x07` repeated 12 times.
- AAD (message, epoch 1) UTF-8: `nstack-sync-v1\n6f1f7c2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f\n1\nmessage\n11111111-2222-4333-8444-555555555555:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`
- Plaintext: `{"v":1,"body":"VECTOR-MARKER hello é 🙂","metadata":{}}`
- Envelope `ct` = `A8Arjo_AXtlBO4hJ_2EEKrAZW3Kv-AUEMj96ATpFfRhDhzoT3ZOF0t50Z6T48gUh5wveXU37xzr9eD7_BigiR47n5JLjXzXush8`; `sha256(canonical envelope)` = `4093049b1c8ad310310171a7b3b809221a041985878059ad79531e8394fb1378`; signed body = `nstack-sync-v1:4093049b…1378`.
- `record_types` in the fixture holds one sealed vector for each of `task`, `comment`, `reaction`, `profile`, `filemeta`, `thread`, `folder`, `doc` (same key and nonce, different AAD), and `invite` the secret to wrap/proof key derivation and the proof event tags (4.10).
- Key wrap alice→bob with fixed NIP-44 nonce, and a file blob vector, are in the fixture. The fixture also lists AADs that **must fail** (wrong epoch, wrong type).

## 4. Route reference

Base `https://<nstack>/api/v4/flightdeck-pg`, all NIP-98 authenticated like the existing typed routes. Examples abbreviated.

### 4.1 Create a fresh encrypted workspace

`POST /workspaces/sync-encrypted`

```json
{
  "workspace_id": "6f1f7c2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f",
  "name": "Workspace",
  "initial_scope_name": "General",
  "initial_channel_name": "general",
  "keys": [ { "npub": "npub1…creator", "wrapped_key": "<NIP-44 v2, self-wrapped>" } ]
}
```

Rules: `workspace_id` client-allocated UUIDv4. Names are neutral structural names (same neutral rule as E1: `Workspace`, `General`, `general`, `Channel N`, hex ids). `keys` must contain the creator. Optional extra npubs (already-known actors) are **not** added as members here; members are added with the normal member route and then given keys (4.3). Response `201` (`200` for an exact replay):

```json
{ "workspace_id": "…", "encryption": { "enabled": true, "protocol": "nstack-sync-v1", "epoch": 1, "rotation_required": false },
  "descriptor": { "…": "…", "capabilities": ["…","workspace_sync_encryption_v1"] },
  "groups": { "Admins": "…" }, "initial_scope_id": "…", "initial_channel_id": "…", "created": true, "replayed": false }
```

### 4.2 State

`GET /workspaces/:id/sync-encryption`

```json
{ "enabled": true, "protocol": "nstack-sync-v1", "epoch": 2, "rotation_required": false,
  "members_missing_key": ["npub1…"],
  "my_keys": [ { "epoch": 1, "wrapper_npub": "npub1…", "wrapped_key": "…", "created_at": "…" },
               { "epoch": 2, "wrapper_npub": "npub1…", "wrapped_key": "…", "created_at": "…" } ] }
```

A plaintext workspace returns `{"enabled": false, "epoch": null}`. Clients fetch this on connect, on `stale_encryption_epoch`, on SSE reconnect, and while waiting for a missing key.

### 4.3 Publish keys (invite / add member / backfill history)

`POST /workspaces/:id/sync-encryption/keys` (requires `workspace.invite`, except wrapping for yourself)

```json
{ "epoch": 1, "keys": [ { "npub": "npub1…new-member-or-agent", "wrapped_key": "…" } ] }
```

Recipients must already be workspace members. `epoch` must be ≤ the current epoch (late members receive **every** retained epoch so they can read history; send one request per epoch). Publishing again for the same recipient/epoch replaces the earlier wrap. Response `{ "epoch": 1, "stored": ["npub1…"] }`.

Add flow: add the member (normal `POST /members`), then a key holder publishes wraps for each retained epoch. Until then the new member sees ciphertext and **waits**.

### 4.4 Rotate (required after removal; optional anytime)

`POST /workspaces/:id/sync-encryption/rotate` (requires `workspace.manage`)

```json
{ "expected_epoch": 1, "epoch": 2, "keys": [ { "npub": "<every current member and agent>", "wrapped_key": "…" } ] }
```

`keys` must cover exactly the current member set. CAS on `expected_epoch`; `epoch` must equal `expected_epoch + 1`. Clears `rotation_required`. Old wraps remain.

### 4.5 Messages

`POST /workspaces/:id/channels/:channelId/messages`

```json
{
  "id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  "enc": { "v":1, "alg":"A256GCM", "epoch":1, "nonce":"BwcHBwcHBwcHBwcH", "ct":"…" },
  "message_signature": { "version":1, "signer_npub":"…", "body_sha256":"<sha256 of signed body>", "nostr_event":{ "kind":33358, "content":"nstack-sync-v1:<envelope sha>", "tags":[["protocol","flightdeck_pg_message_instruction"],["body_sha256","…"],["workspace_id","…"],["channel_id","…"]], "…":"…" } },
  "thread_id": null, "create_thread": false,
  "mentions": [ { "type":"agent", "npub":"npub1…agent" } ],
  "attachments": [ { "storage_object_id": "…" } ],
  "client_request_id": "…"
}
```

Allowed fields only: `id`, `enc`, `message_signature`, `thread_id`, `create_thread`, `mentions` (npub/type only, **no labels**), `attachments` (`storage_object_id` only), `client_request_id`, `origin_notification_id`. Any other field (`body`, `metadata`, `title`, `thread_title`…) → `422 plaintext_write_rejected`. `body` in responses is the literal `[encrypted]`; the envelope is returned as `metadata.sync_enc`. Mentioned agents are routed normally from the structural `mentions`; the agent fetches the ciphertext and decrypts with its own wrapped key.

`PATCH /workspaces/:id/messages/:messageId`: `{ "enc": {…}, "row_version": N, "message_signature": {…} }` (signature tags must carry `message_id` and `revision` = `row_version + 1`), same rules; the envelope must be re-sealed at the **current** epoch.

### 4.6 Files

1. `POST /workspaces/:id/storage/prepare` with exactly `{"file_name":"nstack-sync.bin","content_type":"application/octet-stream","size_bytes":N}` (optional `metadata` must be empty, never public). Response contains `object_id`, `upload_url` (the NStack API PUT; direct presigned PUT is disabled), `complete_url`.
2. Build the blob (2.4) bound to `object_id`; `PUT /api/v4/storage/:object_id` `{"base64_data":"…"}`; `POST /api/v4/storage/:object_id/complete`.
3. Attach: send the chat message with `attachments:[{storage_object_id}]`; descriptors (name, MIME, size, sha256) go in the encrypted message plaintext.
4. Download: authorised `GET content_url`, parse blob, decrypt with `K(blob.epoch)`.

### 4.7 Tasks, comments, docs, file library, threads, reactions

All of these accept **only** the fields listed here. Any other field (a clear `title`, `body`, `description`, `display_name`, `summary`, `emoji`, `metadata`, labels...) is `422 plaintext_write_rejected`. Responses use the normal typed shapes with the literal `[encrypted]` in each plaintext column and the envelope in `metadata.sync_enc` (reactions: top-level `sync_enc`, `emoji` = `[encrypted]`). The same envelope appears in record-sync snapshots and deltas, so a client opens `metadata.sync_enc` (or `enc` where it sends one) before it writes its normal local row.

Creates carry a client-allocated `id`, so the AAD is known before the request. Every envelope must be at the **current** epoch (`409 stale_encryption_epoch`) and is refused while a rotation is pending (`409 encryption_rotation_required`). Mentions are `{type, npub}` only, with no labels. Mentioned and assigned agents are routed normally from these structural fields.

**Edits are compare-and-set.** Every PATCH that carries `enc` must send `row_version` (alias `expected_row_version`; both may be sent only if equal). A stale value is rejected (`409`; for tasks `stale_row_version`) and the stored ciphertext is never overwritten. Encrypted edits never merge on the server.

| Surface | Route | Allowed fields |
| --- | --- | --- |
| Task create | `POST /channels/:channelId/tasks` | `id`, `enc` (type `task`), `state`, `priority`, `thread_id`, `mentions`, `assigned_to_npub(s)`, `parent_task_id`, `predecessor_task_ids`, `client_request_id`, `origin_notification_id` |
| Task edit | `PATCH /tasks/:taskId` | `enc` (optional), `row_version`/`expected_row_version`, `priority`, `thread_id`, `mentions`, `assigned_to_npub(s)`, `parent_task_id`, `predecessor_task_ids`, `origin_notification_id`. State changes use `POST /tasks/:id/state`, moves `POST /tasks/:id/move`, assignments `POST /tasks/:id/assignments` (structural, unchanged) |
| Task comment | `POST /tasks/:taskId/comments` | `id`, `enc` (type `comment`), `thread_id`, `mentions`, `origin_notification_id` |
| Doc comment | `POST /docs/:docId/comments` | `id`, `enc`, `parent_comment_id`, `mentions`, `origin_notification_id` |
| File comment | `POST /files/:fileId/comments` | same as doc comment |
| Comment resolve | `PATCH /docs|files/:id/comments/:commentId` | `comment_status`, `row_version`/`expected_row_version`. Comment text is immutable, so `enc` is refused here |
| Doc create | `POST /channels/:channelId/docs` | `id`, `enc` (type `doc`: the title), `storage_object_id`, `mentions`, `origin_notification_id` |
| Doc revision | `PATCH /docs/:docId` | `enc` (optional new title), `storage_object_id` (the new body blob), `row_version`/`expected_row_version`, `base_version_id`, `base_body_sha256_hex`, `base_available`, `lease_token`, `editor_session_id`, `mentions`, `archived`, `origin_notification_id` |
| File record | `POST /channels/:channelId/files` | `id`, `enc` (type `filemeta`), `storage_object_id`, `folder_id`, `origin_notification_id` |
| File record edit | `PATCH /files/:fileId` | `enc` (optional), `row_version`/`expected_row_version`, `folder_id`, `archived`, `origin_notification_id` |
| File version | `POST /files/:fileId/versions` | `base_version_id`, `storage_object_id`, `client_mutation_id`. A clear version `summary` is refused |
| Folder | `POST /channels/:channelId/file-folders`, `PATCH /file-folders/:folderId` | `id`, `enc` (type `folder`), `parent_folder_id`, `row_version`/`expected_row_version` |
| Standalone thread | `POST /channels/:channelId/threads` | `id`, `enc` (type `thread`), `source_message_id`. Thread adoption is not supported |
| Thread title edit | `PATCH /threads/:threadId` | `enc`, `row_version`/`expected_row_version` |
| Reaction | `POST /reactions` | `id`, `enc` (type `reaction`), `target_type`, `target_id`. Delete with `DELETE /reactions/:id` |

Structural-only routes stay available (ids, enumerations, versions; no client text): deletes of messages, tasks, docs, doc/file comments, files, folders, threads and reactions; `POST /tasks/:id/(move|state|assignments)`, `DELETE /tasks/:id/assignments/:actorId`, `POST /docs/:id/move`, doc recovery promote/discard, `PATCH /threads/:id/archive`, `POST /edit-leases/(acquire|renew|release)`.

#### 4.7.1 Docs and storage revisions

The doc body is an encrypted storage object (4.6): `prepare`, build the NSSYNC1 blob bound to that `object_id`, upload, complete, then create/patch the doc with `storage_object_id` and an `enc` carrying the title. A revision is a **new blob** (new object id) plus the compare-and-set fields the normal doc route already requires: `row_version`, `base_body_sha256_hex` (the SHA-256 of the **stored blob bytes**, which the uploader already computed for `complete`) and a valid edit `lease_token`. A stale base produces the normal non-head recovery version instead of a merge, because the server cannot merge ciphertext. Clients merge locally after decrypting both sides.

#### 4.7.2 Files

File names, MIME types, sizes and descriptions live in the `filemeta` envelope. Content is the 4.6 blob. Versions are new blobs.

#### 4.7.3 Reactions

The real emoji is inside the envelope. The server stores a fixed placeholder emoji for the legacy column constraint and does **not** de-duplicate encrypted reactions (it cannot compare them): the client toggles by deleting its own reaction id. The legacy per-(target, emoji, reactor) unique index excludes rows that carry `sync_enc`.

#### 4.7.4 Agents and notifications

Agents sign with their own identities and decrypt authorized record reads locally. In a sync-encrypted workspace, the [strict agent inbox](agent-notifications-v1.md) accepts access-profile changes, subscription creation, recovery and revocation, and acknowledgements. Polling and SSE carry addressing metadata and source identifiers only. The inbox never sends record envelopes, previews, attachment data or keys. Legacy context and attachment hydration return `409 unsupported_crypto_capability` for otherwise authorized requests. Fetch the source through its normal API and open its envelope with the recipient's workspace key.

The delivery profile grants no permissions. A member may set its own profile. Setting another member's profile requires workspace management authority. The subscriber signs for itself. Register before sending new work because a new subscription starts at creation time. Keep the same consumer ID on retries.

#### Automatic workspace groups

NStack automatically maintains system groups for sync-encrypted workspaces (a non-null `encryption_epoch`) and workspaces created after the migration. The migration sets `automatic_groups` to false for existing rows and changes the insert default to true. Replaying setup or restarting the server does not opt an existing plaintext or E1 workspace in. Those workspaces keep manual group administration, the original Workspace backfill and existing member API behavior.

Clients should disable direct membership and child-group edits only when `groups[].membership_managed === true` in the Flight Deck PG groups list or directory. A missing or false value keeps manual controls available subject to authorization. Group kind alone cannot distinguish the two policies. The server rejects edits under managed parents with `409 system_group_managed`.

In managed workspaces every member joins Workspace. Owners and administrators join Admins. A demotion removes only the Admins membership created automatically for that role. Existing direct and nested Admins grants survive reconciliation and role changes. Agent identities and humans with the agent role join Agents. Other humans join People. App roles and app or service identities join neither. Removing a member still cascades through the roster and requires the usual key rotation in encrypted workspaces.

Before upgrading, review effective grants to Agents and People in sync-encrypted workspaces, including permissions inherited through parent groups. Back up rosters and nested edges. Reconciliation replaces inconsistent direct memberships and removes child edges under managed Agents and People. Rolling back application code alone cannot restore them. Verify the access profile, subscription and a fresh addressed message using existing key wraps.

#### 4.7.5 Still refused

Server-side `/search`, canvases and artefacts, group creation/rename, workspace rename, `PATCH /me` and member `display_name` writes (use 4.9), scheduled work, App Data / v5 writes, multipart objects, thread branches and thread adoption from a message, conversion of existing workspaces.

### 4.8 Invites

Two ways to bring someone in, neither of which sends a secret to NStack.

**Known npub.** Add them as a member (`POST /members` or `POST /invites`, ids and roles only; a clear `display_name` is refused) and have a key holder publish NIP-44 wraps for every retained epoch (4.3). Until the wraps exist the new member (person or agent) waits.

**Confidential out-of-band invitation (secret link or code).** For someone whose npub is not known yet (see 4.10).

### 4.9 Encrypted display names

`PUT /workspaces/:id/sync-encryption/profiles/:actorId` `{ "enc": {...}, "row_version": N }` (type `profile`, context `<workspace_id>:<actor_id>`). Self, or `workspace.manage` for others. Creating omits `row_version`; replacing requires the current one (`409 stale_row_version`). `GET .../sync-encryption/profiles` returns `{profiles:[{actor_id, npub, enc, row_version, updated_at}]}` for current members. This is per workspace; the global actor `display_name` is never written, and clear `display_name` on `PATCH /me`, `PATCH /members/:id/profile`, `POST /members` and `POST /invites` is refused.

### 4.10 Out-of-band invitation binding

1. The inviter makes a random 32-byte `secret` and shares it out of band (private message or a URL fragment; never a path, query, body or header sent to NStack).
2. Both sides derive two independent key pairs: `HMAC-SHA256(secret, "nstack-sync-v1-invite-wrap\n<workspace_id>\n<invite_id>")` is the wrap secret key and `...-proof\n...` the proof secret key. Neither is an account or workspace signer.
3. `POST /workspaces/:id/sync-encryption/invites` (needs `workspace.invite`): `{ invite_id, wrap_pubkey, proof_pubkey, wraps: [{epoch, wrapped_key}...], expires_at? }`. `wrapped_key` is the normal 2.3 wrap from the inviter to `wrap_pubkey`; `wraps` must cover exactly epochs `1..current`. Expiry is at most 14 days (default 7). Refused while rotation is pending.
4. The invitee derives the same keys and calls `POST .../sync-encryption/invites/:invite_id/redeem` `{ "proof": <kind 33361 event signed by the proof key; tags protocol=nstack-sync-v1-invite, workspace_id, invite_id, actor_npub=<redeemer npub>; empty content; created_at within 10 minutes> }`, authenticated with the invitee's normal NIP-98 identity. The invitee need not be a member yet.
5. NStack verifies the proof, re-checks that the issuer still holds `workspace.invite`, enrols a new invitee as an ordinary workspace `member` with automatic group assignment (scope and channel grants still decide access) and returns `{wrapper_npub, wrap_pubkey, wraps}`. The invitee opens each wrap with the wrap secret key and `wrapper_npub`, verifies workspace id and epoch, then publishes a wrap of each key to its own npub (4.3, self wrap).
6. The invite is single-person: the first redeemer is recorded; a different npub is refused, the same npub may retry. Unknown, expired, revoked, taken-by-another and bad-proof requests all return the same `404 invite_not_found`. `POST .../invites/:invite_id/revoke` (issuer or `workspace.manage`) stops future redemption. Redeeming while a rotation is pending is `409 encryption_rotation_required`; the invitee receives only epochs wrapped at creation, so later epochs are published by a key holder (4.3).

Never put the secret, either derived secret key, or a label for the invitee in any request to NStack. The server stores only the two public keys, the wraps and timestamps.

### 4.9 Errors

| HTTP | `code` | Meaning | Client action |
| --- | --- | --- | --- |
| 422 | `plaintext_write_rejected` | forbidden plaintext/unknown field in an encrypted workspace | bug: fix client |
| 422 | `invalid_sync_envelope` / `invalid_sync_blob` / `invalid_wrapped_key` | malformed ciphertext container | bug: fix client |
| 409 | `stale_encryption_epoch` (`current_epoch`) | envelope/blob epoch ≠ current | refresh state, wait for/obtain `K(current)`, re-seal, retry |
| 409 | `encryption_rotation_required` | a member was removed; epoch not yet rotated | a `workspace.manage` holder rotates; others wait |
| 409 | `unsupported_crypto_capability` | route not implemented for encrypted workspaces | surface as unsupported; never retry in plaintext |
| 409 | `rotation_conflict` | `expected_epoch` mismatch | refresh state |
| 422 | `rotation_incomplete` | `keys` does not cover exactly the members | include every member and agent |
| 409 | `stale_row_version` | encrypted edit or profile write used an old `row_version` | re-read, re-merge locally, re-seal, retry |
| 404 | `invite_not_found` | invite unknown, expired, revoked, spent by someone else, or proof invalid | ask the inviter for a new invite |
| 409 | `invite_id_conflict` | invite id already used | generate a new id |

## 5. Server guarantees and limits

- Row bodies, thread titles/latest text, notification payloads, SSE/journal events, audit rows and storage metadata never contain content for this workspace type. Tests plant markers and scan every surface.
- The server cannot verify ciphertext authenticates, cannot validate decrypted fields, and cannot prevent a member who held a key from retaining it. Removal protects **future** content only (after rotation).
- Visible metadata: ids, membership, mention recipients, channel/thread structure, sizes, timing, `row_version`, attachment object ids.
- A malicious server can reorder, withhold or replay ciphertext; AAD prevents cross-record/epoch substitution but there is no external freshness witness. Channel/scope display names are neutral structural names in v1.
- Encrypted reactions are not de-duplicated by the server; encrypted edits never merge server-side.
- A race between a content write and a concurrent rotation is closed for chat messages inside one transaction; the other content surfaces check the epoch immediately before the handler runs, so a write that lands in that millisecond window after a rotation commits carries a now-stale epoch that clients detect (the envelope epoch is readable) and re-seal. Rotation after removal still protects only content written after it.
- Not supported yet (refused): search, canvases, artefacts, group creation and workspace/profile rename in clear, scheduled work, App Data/v5 writes, multipart objects, thread adoption, conversion of existing workspaces.
