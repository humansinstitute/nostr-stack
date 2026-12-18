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
9. Anything not listed in section 7 is refused with `409 unsupported_crypto_capability` in a sync-encrypted workspace (fail closed). Reads of structure remain available; server-side `/search` is refused.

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

`message_id`/`doc_id`/`task_id` are **client-allocated UUIDv4 sent as `id`** so the AAD is known before the request. `thread_id` is deliberately not in the AAD (the server allocates threads). The same epoch appears in the envelope and AAD, so an envelope moved to another epoch, record, channel, workspace or type fails authentication.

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

### 4.7 Docs and tasks (not yet available: fail closed)

Docs (storage-backed bodies, server-side edit sessions and merges) and tasks (titles, descriptions, comments) are **not implemented in this release**. In a sync-encrypted workspace every doc, task, comment, thread-title, reaction, canvas, group-creation and profile write returns `409 unsupported_crypto_capability`, so no plaintext can be stored through them. The reserved wire shape, for parallel client work, is the AAD types `doc` and `task` in 2.2 with `{ "id": "<uuid>", "enc": {…} }` plus structural fields. Clients must treat these surfaces as unsupported and must not offer them in an encrypted workspace.

### 4.8 Invites

No route accepts an invite secret. A secret invite link is a client-side concern: the secret is generated and kept by clients and is never sent to NStack. To bring someone in, add them as a member (`POST /members` or `POST /invites`, which carry ids and roles only) and have a key holder publish NIP-44 wraps for every retained epoch (4.3). Until the wraps exist the new member (person or agent) waits.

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

## 5. Server guarantees and limits

- Row bodies, thread titles/latest text, notification payloads, SSE/journal events, audit rows and storage metadata never contain content for this workspace type. Tests plant markers and scan every surface.
- The server cannot verify ciphertext authenticates, cannot validate decrypted fields, and cannot prevent a member who held a key from retaining it. Removal protects **future** content only (after rotation).
- Visible metadata: ids, membership, mention recipients, channel/thread structure, sizes, timing, `row_version`, attachment object ids.
- A malicious server can reorder, withhold or replay ciphertext; AAD prevents cross-record/epoch substitution but there is no external freshness witness. Channel/scope display names are neutral structural names in v1.
- Not supported yet (refused): search, standalone threads, thread title edits, reactions, comments, file-library records, canvases, artefacts, scheduled work, App Data/v5 writes, conversion of existing workspaces.
