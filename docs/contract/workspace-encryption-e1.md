# NStack Workspace Content Encryption Contract — E1 (Normative)

- **Contract ID:** `workspace-encryption-e1`
- **Status:** Freeze candidate rev 3 (C1-finalized: first JS/TS web + local-bot pilot scope; greenfield pinned encrypted genesis only, simple `409 unsupported_crypto_capability` refusal on any `standard -> encrypted/converting` conversion under `ENC-13`; incorporating independent protocol security review findings B1–B8, M1–M6, R1–R4, Q1/Q2/Q3/Q8/Q10/C1)
- **Date:** 2026-12-02
- **Specification Scope:** NStack Workspace Content Encryption Contract (`ENC-01` normative wire format, cryptographic derivations, verification gates, and compatibility matrix)
- **Executable Byte Fixtures:** `docs/contract/fixtures/workspace-encryption-e1-vectors.json`

---

## 1. Scope, Product Baseline, and Security Boundaries

NStack stores private workspace content as authenticated ciphertext. Authorized clients and trusted agent runtimes encrypt before transmitting and decrypt after fetching. This specification freezes the exact wire bytes, cryptographic derivations, Nostr event structures, authorization mappings, state transitions, receiver execution rules, error codes, and shared media chunk sub-contract required by all JS/TS, Swift, Kotlin, and Rust implementations.

### 1.1 Agreed Model (Non-Negotiable)

1. **One random 32-byte symmetric workspace key per epoch.** Long-lived by default with explicit manual rotation. Every new write in an encrypted workspace uses the active epoch (including replies in existing threads); historical immutable revisions retain their original epoch.
2. **Member-led sharing via existing `workspace.invite` permission.** Any key holder who holds NStack's existing `workspace.invite` permission deliberately wraps workspace epoch keys to a verified recipient's Nostr public key. Sharing propagates member to member; there is no separate key-administrator role or owner-approval gate.
3. **Historical keys on invite by default.** Invitations wrap all retained workspace epoch keys (`history_grant_mode = "all_retained"`) in bounded batches of up to 64 epochs per grant event unless explicitly restricted (`"current_only"` or `"selected"`).
4. **Membership alone grants no key.** A server-inserted member or hosting administrator cannot obtain an existing key without a key holder deliberately wrapping it. Clients accept epoch/policy transitions only with verifiable key-holder continuity and existing `workspace.manage` permission. Roll and recovery grants MUST target ONLY client-verified holders (§4.8.4), never an unverified server membership directory.
5. **Immediate API revocation; normal removal does not force rotation.** Removing a member immediately revokes API access (reads, writes, SSE/WebSocket streams, sync cursors, queued notifications, and storage download authorization). Previously downloaded content and keys remain usable by the removed member. Normal removal does not force an epoch roll.
6. **Manual rotation and known-compromise fence/roll are distinct.** Both map to existing NStack `workspace.manage` permission (no new key-admin role). Known-compromise response adds a transactional write/dispatch fence (`mode = "encrypted_paused"`, `compromise_fence = "fenced"`, advancing `minimum_content_generation`), optionally paired with an operator availability deny-all, followed by a recovery roll (`compromise_fence = "rolled"`).
7. **Automatic crypto; keys outside model context (subject to §9 custody isolation).** Apps, CLI, and MCP tools execute crypto transparently. Workspace keys never appear in prompts, tool arguments/outputs, or logs. Strong keys-outside-model isolation for local runtimes requires a separate custody process or OS account (§9.4); same-OS-user unrestricted shells MUST declare strong isolation unsupported.
8. **Accepted cryptographic limits (`M1`, `M2`, `M3`):**
   - A single epoch key provides no cryptographic isolation between channels/members within that epoch and no forward secrecy within an epoch.
   - **Freshness & completeness (`M3`):** Because record metadata and record context are delivered by NStack without a global external witness, E1 does NOT cryptographically guarantee freshness or completeness (latest revision, deletion visibility, or membership completeness) against a malicious host that withholds or replays older states.
   - **Equivocation & collusion (`M2`):** Clients persist pinned `E(epoch)` and `P(generation)` event IDs and MUST hard-fail with a security alert if the server ever presents a conflicting event ID at the same epoch or generation. However, because `workspace.manage` is server-attested, a malicious server colluding with a removed former holder of `K(n)` can fork an honest roll `K(n+1)` for partitioned clients until equivocation is observed. Rotation guarantees future secrecy against a removed member when the server is honest or after fork detection.
   - **Floor backdating (`M1`):** `minimum_content_generation` is enforced at write admission by NStack. Readers continue decrypting legitimate historical records from pre-fence generations. Without an independent timestamp witness, a colluding server and compromised-key holder can still inject records claiming a pre-fence generation.
   - Metadata (IDs, sizes, timing, pubkey relationships, and channel display name for push alerts) remains visible to NStack. Hosted mutable web code is trusted while active.
   - **First local-pilot scope & explicitly blocked capabilities (§8):** The first qualified pilot covers greenfield JS/TS web + local Autopilot bot workspaces starting directly at pinned encrypted genesis (`generation = "1"`, `mode = "encrypted_active"`) for `message`, `document`, and `task` core workflows. Scheduled execution (`scheduled_run` / `ENC-09`), shared media chunk/range streaming (`file`/`E1-chunk` / `ENC-08`), standalone thread creation (`thread` until route/client signed-`M` qualification), native iOS/Android runtimes (`ENC-06`/`ENC-07`), confidential cloud execution (`wmcloud` / `ENC-11`), and existing-workspace migration/conversion (any `standard -> encrypted_* / converting` transition or reverse conversion / `ENC-13`) remain explicitly **BLOCKED** (`409 unsupported_crypto_capability`) until separately qualified.

### 1.2 Existing NStack Permission Mapping (No New Roles)

| Cryptographic / Governance Operation | Required Existing NStack Permission | Additional Cryptographic Requirement |
|---|---|---|
| Share workspace epoch key(s) via `G` (`grant_reason="invite"`) | `workspace.invite` | Issuer holds every granted epoch key; two-way verified recipient/inviter binding (`oob_secret_hmac` or `interactive_fingerprint`) |
| Initialize / update Policy `P`, execute manual epoch roll `E`, or execute compromise fence/roll | `workspace.manage` | Issuer holds outgoing/previous epoch key (`prev_key_proof` / `active_key_proof`); monotonic `active_epoch`; transactional CAS over `expected_policy_generation` and `expected_membership_revision` |
| Author encrypted content `M` or executable agent instruction `I` | Existing family/channel/task/doc write & instruct ACLs | `event.pubkey` and `M[4]` / `I[13]` equal the resolved authenticated durable actor (`hex(auth.userNpub)`, §1.3) and persisted actor pubkey |
| Delete encrypted record `D` (`nstack-delete-v1`) | Existing author OR moderator delete ACL | `event.pubkey` and `D[14]` (`actor_pubkey`) equal the resolved authenticated durable actor (`hex(auth.userNpub)`, §1.3); original author signature NOT required for authorized moderation |
| Operator emergency availability deny-all | Hosting/platform operator boundary | Availability pause only; CANNOT modify policy generation, epoch, key commitments, or downgrade `mode` |

### 1.3 HTTP Transport Auth (`signerNpub`) vs Durable E1 Actor Identity (`userNpub`)

NStack HTTP authentication resolves NIP-98 requests to `ResolvedAuth = { signerNpub, userNpub }`:

1. **HTTP Transport Binding (`auth.signerNpub`):** NIP-98 verifies the HTTP request signature (`auth.signerNpub`) over the exact effective request URL, HTTP method, freshness window, and request payload body SHA-256 hash. For web clients using a registered workspace session key (`ws_key`), `auth.signerNpub` is the `ws_key` transport signer while `auth.userNpub` is the real user identity resolved via the registered `ws_key` mapping. Existing typed Flight Deck routes authorize `auth.userNpub`.
2. **Durable E1 Event Actor Binding (`auth.userNpub`):** Every signed E1 event (`M`, `D`, `I`, `E`, `P`, `IA`, `RP`, `G`, `PA`) is a durable cryptographic record whose `event.pubkey` and internal actor/author/issuer field (`M[4]`, `D[14]`, `I[13]`, `E[7]`, `P[13]`, `IA[4]`, `RP[5]`, `G[4]`, `PA[7]`) MUST equal the **resolved authenticated durable actor** (`hex(auth.userNpub)`), NOT the ephemeral HTTP workspace session transport key (`auth.signerNpub`) when a `ws_key` is in use. No E1 wire format or cryptographic derivation changes.
3. **Direct Bot Identity Non-Substitution:** For direct bot requests, `auth.userNpub == auth.signerNpub` and MUST remain the bot's own identity. Server admission and runtime adapters MUST NEVER substitute the workspace owner (or human owner) identity for a bot via owner-space delegation.
4. **Required Backend Integration Test Gate (`ENC-03`):** Before encrypted writers activate, NStack server tests MUST prove: (a) workspace-session HTTP auth (`auth.signerNpub = ws_key`, `auth.userNpub = real_user`) paired with a valid E1 signature by the true durable user (`event.pubkey == hex(auth.userNpub)`) is **ACCEPTED**; (b) a mismatched durable E1 author (including signing E1 with the `ws_key` transport key or another identity) is **REJECTED** fail-closed; and (c) direct bot requests keep `auth.userNpub == auth.signerNpub == bot` with zero owner substitution.

---

## 2. Canonical Encoding `J`, Field Grammar, and Primitives

No alternate encodings, optional algorithms, or heuristic format sniffing are permitted in E1.

### 2.1 Cryptographic Primitives

- **AEAD:** AES-256-GCM (NIST SP 800-38D), 32-byte key, 12-byte nonce, 16-byte (128-bit) authentication tag appended directly to ciphertext (`ciphertext || tag16`).
- **KDF:** HKDF-SHA256 (RFC 5869).
- **MAC:** HMAC-SHA256 (RFC 2104).
- **Hash:** SHA-256 (FIPS 180-4), hex-encoded lowercase (64 ASCII chars).
- **Signatures:** NIP-01 Nostr events (BIP-340 Schnorr over secp256k1, SHA-256 of canonical `[0, pubkey, created_at, kind, tags, content]`). Verifiers MUST recompute the NIP-01 event hash from the exact event fields and execute BIP-340 verification on a fresh uncached object — NEVER trusting a cached `verified` symbol/flag (`Opus B6`).
- **Asymmetric Key Wrapping:** NIP-44 v2 strictly for small key-bag payloads (`<= 65,535` bytes plaintext). Never used for bulk workspace content.

### 2.2 Deterministic Serializer `J(value)`

`J` serializes strictly typed nested arrays of validated strings into compact UTF-8 JSON:

1. Permitted value types: `string` and `array` (of strings or nested arrays). Objects, numbers, booleans, and `null` are FORBIDDEN.
2. Output contains zero insignificant whitespace, no UTF-8 BOM, and no trailing newline.
3. Every string inside `J` MUST consist solely of printable ASCII bytes `0x20..0x7E`, EXCLUDING `"` (`0x22`) and `\` (`0x5C`). Therefore `J` emits `"` + raw ASCII bytes + `"` with zero escape sequences. Forward slash `/` is NEVER escaped.
4. Parsers MUST reject: leading/trailing whitespace, non-compact whitespace, escape sequences inside structured strings, objects, numbers, booleans, `null`, wrong array arity, unknown enum values, or trailing bytes.
5. Implementations MUST use a small typed serializer/parser for `J` rather than default platform `JSONEncoder`/`JSON.stringify` on arbitrary objects.
6. User plaintext content lives OUTSIDE `J` (as opaque UTF-8/binary bytes encrypted by AEAD). Implementations MUST NOT apply Unicode normalization or line-ending translation after encryption; UI trimming/normalization occurs strictly pre-encrypt.

### 2.3 Canonical Field Types

| Type | Grammar / Validation Rule |
|---|---|
| `uuid` | Lowercase canonical 36-char hyphenated UUID (`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`). Newly created client-allocated IDs MUST be UUIDv4. |
| `pubkey_hex` | 64-char lowercase hex secp256k1 x-only public key (`^[0-9a-f]{64}$`). Any `npub` input MUST decode as canonical bech32 `npub`, re-encode identically, and convert to 64-char lowercase hex. |
| `sha256_hex` | 64-char lowercase hex SHA-256 digest (`^[0-9a-f]{64}$`). |
| `event_id` | 64-char lowercase hex NIP-01 event ID (`^[0-9a-f]{64}$`). |
| `b64url(N)` | RFC 4648 §5 unpadded base64url (`^[A-Za-z0-9_-]+$`) decoding to exact `N` bytes (or `>= N` when specified). Unused trailing bits in the final base64url character MUST be zero (non-canonical encodings MUST be rejected). |
| `nip44_b64` | **Sole base64 exception:** canonical standard padded base64 (`A-Z`, `a-z`, `0-9`, `+`, `/`, `=`) as returned by NIP-44 v2, carried verbatim and never re-encoded as base64url. |
| `decimal` | Unsigned base-10 integer string (`^(0|[1-9][0-9]*)$`, no leading zeros except `"0"`), value `<= 9007199254740991` (`2^53 - 1`). |
| `unix_seconds` | Positive UTC integer seconds (`^[1-9][0-9]*$`). |
| `namespace` / `family` | `^[a-z0-9][a-z0-9._:-]{0,127}$`. |
| `*_or_empty` | Either `""` or a valid value of the base type. `""` is FORBIDDEN in non-optional slots. |

### 2.4 Fail-Closed SDK Verification Boundary (`Opus B5`, `M4`)

Implementations MUST separate:
- **Structure-only parsers (`parse*`)**: validate wire encoding, field grammar, and NIP-01 signature only; NEVER treat a `parse*` call as authorization, continuity, or freshness approval.
- **Fail-closed security verifiers (`verify*` / `install*` / `decrypt*`)**: accept ALL required continuity, digest, pin, and authority parameters as **mandatory** inputs (no optional security parameters that silently skip verification).
- **Production encryption APIs (`M4`)**: MUST generate fresh CSPRNG salts, nonces, and NIP-44 nonces internally and MUST NOT expose caller-supplied nonce/salt override parameters. Deterministic nonce/salt injection belongs strictly in isolated test-vector-only helpers (e.g. `e1DeterministicVectorsOnly`).

---

## 3. Private Event Kinds & Protocol Tag Registry

E1 allocates three regular non-replaceable private Nostr kinds. These events are NEVER published to public relays and NEVER stored in NIP-01 addressable/replaceable tables. Historical `kind 33358` is retained strictly for Standard-mode v1 (`flightdeck_pg_message_instruction`) and is FORBIDDEN on new E1 encrypted writes.

Every E1 event MUST satisfy:
- `event.tags` has exact length `1` and equals `[["protocol", "<protocol_tag>"]]`. Extra tags or duplicate tags MUST be rejected.
- `event.content` parses as exact `J(...)` whose slot `[0]` (`label`) and slot `[1]` (`version`) match the table below.
- Fresh NIP-01 event hash (`id == getEventHash`) and BIP-340 Schnorr signature verify strictly without relying on any cached verification symbol (`Opus B6`).

| Kind | Exact `tags` | Content Label `[0]` | Version `[1]` | Structure | Authorized Signers |
|---|---|---|---|---|---|
| `9338` | `[["protocol","nstack-write-v1"]]` | `"nstack-write"` | `"1"` | Content Write Manifest `M` | Authenticated author (`event.pubkey == M[4]`) |
| `9338` | `[["protocol","nstack-delete-v1"]]` | `"nstack-delete"` | `"1"` | Content Delete Manifest `D` | Author OR authorized moderator (`event.pubkey == D[14]`) |
| `9339` | `[["protocol","nstack-instruction-v2"]]` | `"nstack-instruction"` | `"2"` | Executable Agent Instruction `I` | Authenticated author (`event.pubkey == I[13]`); strictly `agent` recipients |
| `9340` | `[["protocol","nstack-key-grant-v1"]]` | `"nstack-key-grant"` | `"1"` | Key Grant Envelope `G` | Key holder with `workspace.invite` (or `workspace.manage` for `epoch_roll`) |
| `9340` | `[["protocol","nstack-epoch-v1"]]` | `"nstack-epoch"` | `"1"` | Epoch Manifest `E` | Key holder with `workspace.manage` |
| `9340` | `[["protocol","nstack-policy-v1"]]` | `"nstack-policy"` | `"1"` | Workspace Policy `P` | Key holder with `workspace.manage` |
| `9340` | `[["protocol","nstack-invite-anchor-v1"]]` | `"nstack-invite-anchor"` | `"1"` | Invite Anchor `IA` | Key holder with `workspace.invite` |
| `9340` | `[["protocol","nstack-recipient-proof-v1"]]` | `"nstack-recipient-proof"` | `"1"` | Recipient Proof `RP` | Invited recipient (via typed `sign_recipient_proof` for bots) |
| `9340` | `[["protocol","nstack-participation-v1"]]` | `"nstack-participation"` | `"1"` | Participation Binding `PA` | Authorized DM/channel/scope principal |

> **Security note (`Opus N3`, `Opus B3/B4`):** `nstack-recipient-proof-v1` shares kind `9340` with governance events without allocating a fourth kind. An external signer allowing kind `9340` for a newcomer cannot forge `E` or `P` because those require verified `prev_key_proof` / `active_key_proof` under workspace keys; forging `IA` or `G` is prevented by two-way recipient pinning (§4.8.2) and client-verified holder sets (§4.8.4), NOT by kind gating alone. Autopilot's broker nonetheless isolates `sign_recipient_proof` as its own typed operation and denies raw kind `9340` signing.

---

## 4. Normative 0-Indexed Field Tables & Derivations

### 4.1 Content Header `H` (20 fields, indices `0..19`)

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-content"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2 | `suite` | `"HKDF-SHA256/AES-256-GCM"` | Exact literal |
| 3 | `workspace_uuid` | `uuid` | Target workspace UUID |
| 4 | `app_namespace` | `namespace` | e.g. `"flightdeck"` |
| 5 | `family` | `family` | e.g. `"message"`, `"thread"`, `"document"`, `"task"`, `"comment"`, `"file"`, `"file-manifest"`, `"ontology"`, `"recovery"`, `"runtime-state"` |
| 6 | `record_uuid` | `uuid` | Client-allocated UUIDv4 on create; immutable across updates |
| 7 | `revision_write_uuid` | `uuid` | Fresh client-allocated UUIDv4 per immutable write |
| 8 | `purpose` | enum | `record\|doc-body\|file\|recovery\|runtime-state\|ontology` |
| 9 | `epoch` | `decimal` | Active epoch (`>= 1`) at write time |
| 10 | `key_id` | `uuid` | Epoch key UUID from verified `E(epoch)` |
| 11 | `policy_generation` | `decimal` | Write admission requires `minimum_content_generation <= H[11] <= current generation` (`M1`); historical reads retain their original `H[11]` |
| 12 | `channel_uuid` | `uuid_or_empty` | Required for channel-scoped families; `""` when not applicable |
| 13 | `thread_uuid` | `uuid_or_empty` | Required non-empty when `thread_mode` is `root` or `reply`; MUST be `""` when `thread_mode == "none"` |
| 14 | `salt` | `b64url(32)` | Fresh 32-byte CSPRNG salt per encryption; abort on RNG failure |
| 15 | `nonce` | `b64url(12)` | Fresh 12-byte CSPRNG nonce per encryption; abort on RNG failure |
| 16 | `scope_uuid` | `uuid_or_empty` | Bound scope UUID when applicable |
| 17 | `parent_family` | `family_or_empty` | Required for child records (comments, versions, context items, message-rooted standalone threads) |
| 18 | `parent_record_uuid` | `uuid_or_empty` | Required iff `parent_family != ""` |
| 19 | `thread_mode` | enum | `none\|root\|reply` |

#### AEAD Key, AAD, and Container Bytes `B`

```text
K_content   = HKDF-SHA256(
                IKM  = workspace_epoch_key (32 bytes),
                salt = decode_b64url(H[14]) (32 bytes),
                info = UTF8(J(["nstack-content-key", "1", H])),
                L    = 32
              )
AAD_content = UTF8(J(["nstack-content-aad", "1", H]))
CT          = AES-256-GCM-Seal(key = K_content, nonce = decode_b64url(H[15]), plaintext, aad = AAD_content)
              // CT = ciphertext || tag16, byte length = plaintext.length + 16
```

Container framing `B` is strictly determined by `H[8]` (`purpose`) — no format sniffing:

- **Inline framing (`purpose` in `record`, `recovery`, `runtime-state`, `ontology`):**
  - `B = UTF8(J([H, b64url(CT)]))`
  - Maximum plaintext size: **262,144 bytes (256 KiB)**.
  - Parsers MUST reject inline containers exceeding `354,000` raw bytes BEFORE base64url decoding (minor DoS cap: `ceil((262144 + 16) * 4 / 3) + 4096 + 64`).
- **Binary whole-object framing (`purpose` in `doc-body`, `file`):**
  - `header_bytes = UTF8(J(H))` (maximum **4,096 bytes**).
  - `B = ASCII("NSTKE1B!") || uint32_be(header_bytes.length) || header_bytes || CT`
  - Maximum plaintext size: **16,777,216 bytes (16 MiB)** (larger files/audio require `E1-chunk` in §7).
  - Zero trailing bytes allowed.
- `content_digest = SHA256_hex(B)` hashes the exact container bytes `B`.

**Fail-Closed Decrypt Rule (`Opus B5`):** On decrypt, the caller MUST supply BOTH:
1. `expectedContentDigest` (mandatory `sha256_hex` from verified manifest `M[3]` or verified immutable storage ref) — verified in constant time against `SHA256_hex(B)` BEFORE decrypting; AND
2. `expectedContext` (`workspace_uuid, app_namespace, family, record_uuid, revision_write_uuid, purpose, channel_uuid, thread_uuid, scope_uuid, parent_family, parent_record_uuid, thread_mode`) — verified against `H` BEFORE returning plaintext.

### 4.2 Content Write Manifest `M` (`kind 9338`, `["protocol","nstack-write-v1"]`, 11 fields `0..10`)

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-write"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2 | `header` | `H` | Exact 20-element array matching container `B` |
| 3 | `content_digest` | `sha256_hex` | Exact `SHA256_hex(B)` |
| 4 | `author_pubkey` | `pubkey_hex` | MUST equal `event.pubkey` and resolved authenticated durable actor (`hex(auth.userNpub)`, §1.3) |
| 5 | `previous_revision_id` | `uuid_or_empty` | `""` iff `operation == "create"`; non-empty prior `revision_write_uuid` iff `operation == "update"` |
| 6 | `base_row_version` | `decimal_or_empty` | `""` iff `operation == "create"`; `>= 1` iff `operation == "update"` |
| 7 | `operation` | enum | `create\|update` ONLY (`delete` is FORBIDDEN here) |
| 8 | `operation_uuid` | `uuid` | Client-allocated idempotency operation UUID |
| 9 | `attachment_refs` | `array` | Sorted unique array of `[file_uuid, immutable_version_uuid, ciphertext_digest]`, lexicographically sorted by `(col0, col1, col2)` ASCII byte order; `[]` when none |
| 10 | `notify_pubkeys` | `array` | Sorted unique array of `pubkey_hex` for **label-free human notification routing ONLY** (`[]` when none). Explicit optional metadata disclosure (`Neon R-1`). NEVER treated as executable agent instructions. |

**Thread & Standalone Thread Rules (`Opus F5`, `Opus N2`):**
- Message root: client allocates UUIDv4 `record_uuid` and UUIDv4 `thread_uuid`, sets `H[5]="message"`, `H[13]=thread_uuid`, `H[19]="root"`. Server atomically creates `(workspace, channel, thread_id, source_message_id=record_uuid)`.
- Unthreaded channel message: `H[13]=""`, `H[19]="none"`. Server and receivers forbid promoting a `none` message into a thread root/reply via unsigned mutation.
- Standalone / announcement thread (`POST .../threads` or workroom announcement thread): uses `H[5]="thread"`, `H[8]="record"`, `H[6]=thread_uuid`, `H[13]=thread_uuid`, `H[19]="root"`, `H[17]="message"` (when branching from an existing message, else `""`), `H[18]=source_message_uuid` (else `""`). Encrypted payload carries `{ "title": "..." }`; server stores `threads.title = null` and verifies `source_message_id === H[18]`. Until a route/client implements this signed thread-family `M`, standalone/announcement thread creation MUST fail closed with `409 unsupported_crypto_capability`.

### 4.3 Content Delete Manifest `D` (`kind 9338`, `["protocol","nstack-delete-v1"]`, 18 fields `0..17`)

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-delete"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2 | `workspace_uuid` | `uuid` | Target workspace |
| 3 | `app_namespace` | `namespace` | App namespace |
| 4 | `family` | `family` | Target family |
| 5 | `record_uuid` | `uuid` | Target record |
| 6 | `target_revision_id` | `uuid` | Exact target `revision_write_uuid` being tombstoned |
| 7 | `target_content_digest` | `sha256_hex` | Exact `SHA256_hex(B)` of target revision |
| 8 | `scope_uuid` | `uuid_or_empty` | Bound scope |
| 9 | `parent_family` | `family_or_empty` | Bound parent family |
| 10 | `parent_record_uuid` | `uuid_or_empty` | Bound parent record |
| 11 | `channel_uuid` | `uuid_or_empty` | Bound channel |
| 12 | `thread_uuid` | `uuid_or_empty` | Bound thread |
| 13 | `thread_mode` | enum | `none\|root\|reply` |
| 14 | `actor_pubkey` | `pubkey_hex` | MUST equal `event.pubkey` and resolved authenticated durable actor (`hex(auth.userNpub)`, author OR authorized moderator; §1.3) |
| 15 | `policy_generation` | `decimal` | Active policy generation |
| 16 | `active_epoch` | `decimal` | Active epoch (`>= 1`) |
| 17 | `operation_uuid` | `uuid` | Idempotency operation UUID |

### 4.4 Executable Agent Instruction `I` (`kind 9339`, `["protocol","nstack-instruction-v2"]`, 26 fields `0..25`)

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-instruction"` | Exact literal |
| 1 | `version` | `"2"` | Exact literal |
| 2 | `workspace_uuid` | `uuid` | MUST match `M.H[3]` |
| 3 | `app_namespace` | `namespace` | MUST match `M.H[4]` |
| 4 | `family` | `family` | MUST match `M.H[5]` |
| 5 | `record_uuid` | `uuid` | MUST match `M.H[6]` |
| 6 | `revision_write_uuid` | `uuid` | MUST match `M.H[7]` |
| 7 | `channel_uuid` | `uuid_or_empty` | MUST match `M.H[12]` |
| 8 | `thread_uuid` | `uuid_or_empty` | MUST match `M.H[13]` |
| 9 | `scope_uuid` | `uuid_or_empty` | MUST match `M.H[16]` |
| 10 | `parent_family` | `family_or_empty` | MUST match `M.H[17]` |
| 11 | `parent_record_uuid` | `uuid_or_empty` | MUST match `M.H[18]` |
| 12 | `thread_mode` | enum | MUST match `M.H[19]` |
| 13 | `author_pubkey` | `pubkey_hex` | MUST equal `event.pubkey`, resolved authenticated durable actor (`hex(auth.userNpub)`, §1.3), AND `M[4]` in the first local pilot. Cross-author scheduled runs are explicitly **BLOCKED** (`409 unsupported_crypto_capability`) until `ENC-09` unlocks §4.4.2 |
| 14 | `recipients` (`R`) | `array` | Non-empty sorted unique array of `[recipient_type, recipient_pubkey_hex, address_kind, authority_ref_or_empty]`; **`recipient_type` MUST strictly be `"agent"` (`Neon R-1`)**; sorted lexicographically by `(col0, col1, col2, col3)` |
| 15 | `instruction_uuid` | `uuid` | Unique instruction UUID |
| 16 | `operation_uuid` | `uuid` | Unique instruction admission operation UUID |
| 17 | `policy_generation` | `decimal` | MUST equal `M.H[11]` on initial send (`I[24] == ""`); on explicit same-author resend (`I[24] != ""`, `I[13] == M[4]`, `I[25] == ""`) over already-accepted `M`, MUST satisfy `M.H[11] <= I[17] <= current_policy_generation` (`Opus B7`, rev 3 alignment) |
| 18 | `epoch` | `decimal` | MUST match `M.H[9]` |
| 19 | `key_id` | `uuid` | MUST match `M.H[10]` |
| 20 | `content_digest` | `sha256_hex` | MUST match `M[3]` (`SHA256_hex(B)`) |
| 21 | `m_event_id` | `event_id` | Exact NIP-01 `event.id` of the signed `M` event |
| 22 | `created_seconds` | `unix_seconds` | MUST equal `String(event.created_at)` |
| 23 | `expires_seconds` | `unix_seconds` | MUST satisfy `created < expires <= created + 86400` |
| 24 | `parent_instruction_uuid` | `uuid_or_empty` | Prior `instruction_uuid` on explicit same-author resend after terminal `instruction_stale` (`I[13] == M[4]`, `I[25] == ""`). MUST NEVER act as a scheduled-definition link in the first local pilot (reserved for `ENC-09` §4.4.2) |
| 25 | `trigger_revision` | `uuid_or_empty` | MUST be `""` in the first local pilot; any non-empty `I[25]` rejects fail-closed with `409 unsupported_crypto_capability` at both receiver/SDK and server admission until `ENC-09` unlocks §4.4.2 |

#### Allowed `address_kind` Values and Trusted Receiver Checks

| `address_kind` | `authority_ref` | Trusted Receiver Verification (Post-Decrypt) |
|---|---|---|
| `explicit_mention` | `""` | Visible canonical `@[...](mention:agent:<npub>)` decoded via canonical bech32 roundtrip to lowercase hex AND decrypted structured `mentions` match `(agent, recipient_pubkey)`. |
| `inherited_thread` | `parent_instruction_uuid` | No fabricated visible tag; verified persisted parent `I` (`instruction_uuid == authority_ref`) and current thread/channel membership authorize recipient. |
| `direct_message` | `PA_event_id` | Verified signed `nstack-participation-v1` (`binding_kind="direct_message"`) for `channel_uuid`, exact DM participant set, and current ACL. |
| `task_assigned` | `task_uuid` | Decrypted signed task assignment field (`assigned_agent_pubkey`) matches `recipient_pubkey` and current task policy authorizes execution. |
| `invocation` | `invocation_uuid` | Decrypted encrypted payload includes `{ "invocation": { "invocation_uuid", "target_family", "target_record_uuid", "target_revision_id", "invoker_pubkey", "agent_pubkey" } }` matching `authority_ref`, `I[13]`, `recipient_pubkey`, and current command permission. |
| `document_review` | `doc_uuid` | Signed review request binds recipient and exact source revision with current doc read/instruct permission. |
| `self_mention` | `origin_notification_uuid` | Visible canonical agent tag required AND decrypted encrypted payload includes `{ "self_origin": { "origin_notification_uuid", "origin_generation", "origin_revision_id" } }` matching `authority_ref`, verified live origin notification, generation, and exact revision self-address policy. |
| `channel_override` | `PA_event_id` | Verified signed `nstack-participation-v1` (`binding_kind="channel_override"`) bound to `channel_uuid`, `recipient_pubkey`, issuer, and current config generation. |
| `scope_override` | `PA_event_id` | Verified signed `nstack-participation-v1` (`binding_kind="scope_override"`) bound to `scope_uuid` and current descendant resource ACL (never expands into inaccessible channels). |

#### 4.4.1 Normative Receiver Execution Checklist (`Opus B7`, `Opus R1–R4 / Q2, Q3, Q10`)

Before executing ANY encrypted agent instruction, the trusted receiver runtime MUST pass ALL seven checks fail-closed:

1. **Cryptographic & Digest Binding:** Freshly verify NIP-01 hashes & BIP-340 Schnorr signatures on both `I` and `M` (`Opus B6`). Compute `SHA256_hex(B)` over the fetched container bytes and assert `SHA256_hex(B) == M[3] == I[20]` and `I[21] == M.id`.
2. **Exact Header Agreement & Same-Author Resend Rule (`Opus B7`, Minor):** Assert ALL of `I[2..12]` (`workspace_uuid`, `app_namespace`, `family`, `record_uuid`, `revision_write_uuid`, `channel_uuid`, `thread_uuid`, `scope_uuid`, `parent_family`, `parent_record_uuid`, `thread_mode`) AND `I[18..19]` (`epoch`, `key_id`) equal `M.H`. Assert `I[13] == M[4]`. On initial send (`I[24] == ""`), assert `I[17] == M.H[11]`. On explicit same-author resend (`I[24] != ""`, `I[13] == M[4]`, `I[25] == ""`), require `current_policy_generation` and assert `M.H[11] <= I[17] <= current_policy_generation`.
3. **Target Membership & Post-Decrypt Addressing Validation (`Opus R4 / Q10`):** Assert the receiver's own `pubkey_hex` appears in `I[14]` (`R`) with `recipient_type == "agent"`. Decrypt container `B` BEFORE calling `claimExecution`, validate the §4.4 `address_kind` post-decrypt consistency rule BEFORE claiming via mandatory `verifyAddressing(ctx: E1AddressingContext)`, and pass the verified decrypted `plaintext` (plus extracted `visibleMentionPubkeys`, never key material) into both `verifyAddressing` and `checkCurrentAuthority`:
   - For `explicit_mention`: the SDK built-in check (`extractVisibleAgentMentionPubkeys`) requires the UTF-8 decrypted plaintext to contain a visible canonical `@[...](mention:agent:<npub>)` tag whose `<npub>` decodes via canonical bech32 roundtrip to lowercase hex equal to `selfPubkey`; `verifyAddressing` additionally validates structured recipient representations (e.g. `mentions`) and all non-mention address kinds. Hidden or missing mentions (or `verifyAddressing !== true`) MUST reject with `422 invalid_e1_envelope` before any claim is recorded.
   - For all other enabled `address_kind` values, the receiver MUST validate the corresponding §4.4 post-decrypt binding with the verified `plaintext` before claiming.
4. **Execution Expiry (Distinct from Admission Freshness):** Server admission enforces `now - created <= 300s`, `created - now <= 60s`, and `now <= expires`. Receiver execution enforces **`created - 60 <= now <= expires`** (NOT the 300s first-admission window), rejecting outside this window with `409 instruction_stale` BEFORE calling `claimExecution`. Consequently, past expiry (`now > expires`), even a previously `completed` redelivery returns `409 instruction_stale` from `verifyInstructionForExecution`; post-TTL receipt/result readback belongs on a separate read-only recovery lookup path rather than re-entering the execution verifier.
5. **Resumable Execution with At-Most-Once External Effects (`Opus R2 / Q3`):**
   > Receivers provide at-most-once external effects with resumable execution. A crash after claim resumes the same claim within TTL, reconciling recorded effect intents by receipt. It never re-runs an effect whose receipt exists, and it never auto-retries an effect without receipt support.

   - Durable claim records are keyed by `(workspace_uuid, instruction_uuid)` (future `ENC-09` scheduled runs add `(workspace_uuid, I_def[15], run_slot)`) and store `{ execution_id, workspace_uuid, instruction_uuid, instruction_event_id, runtime_id, lease_generation, started_at, state: "claimed" | "completed", result_ref? }`. Callers MUST supply their trusted `runtimeId` from persistent local runtime configuration (never from the server and never an ephemeral process ID; `runtimeId` MUST remain stable across restarts of the same runtime, otherwise post-crash `resume` will fail with `409 idempotency_conflict`).
   - `claimExecution` MUST return one of five structured dispositions (`E1ExecutionClaimResult`):
     - `claimed`: no prior record → persist `state="claimed"` with `lease_generation = 1`, same `runtime_id`, and fresh UUID `execution_id`; SDK returns `{ disposition: "claimed", claim, plaintext }`.
     - `resume`: existing `state="claimed"` record with the same `runtime_id` AND `instruction_event_id` AND `now <= expires` → atomically increment `lease_generation` (`>= 2`, fencing token), re-verify live authority (step 6), and return `{ disposition: "resume", claim, plaintext }` so the runtime attaches to `execution_id` and reconciles recorded effect intents.
     - `completed`: existing `state="completed"` with non-empty `result_ref` (within TTL, since step 4 rejects past-TTL deliveries with `409 instruction_stale` before `claimExecution`) → SDK returns `{ disposition: "completed", claim, resultRef }` WITHOUT `plaintext` and without executing again (NOT an error). Post-TTL receipt/result readback uses a separate read-only recovery lookup path.
     - `conflict`: different `instruction_event_id` for the same `instruction_uuid`, OR a live lease held by another `runtime_id` → reject with `409 idempotency_conflict`.
     - `expired`: in-progress claim with `now > expires` → start NO new effects, reconcile pending intents, mark `failed_expired`, and reject with `409 instruction_stale`.
   - **External-effect intent & fencing protocol:**
     1. Before each sensitive side-effect, persist an intent `{ effect_key = computeEffectKey(workspace_uuid, instruction_uuid, step_id) = SHA256_hex(J(["nstack-effect-key","1",workspace_uuid,instruction_uuid,step_id])), params_digest, operation_uuid, lease_generation }`, allocating `operation_uuid` (UUIDv4) once before sending.
     2. Execute the effect with `operation_uuid` as its idempotency key, then mark `done` with its receipt.
     3. On `resume`: skip `done` intents; for pending intents with receipt lookup (e.g. NStack `operation_uuid` per §5.3), reconcile by receipt first and resend identical bytes ONLY if the target definitively has no receipt; mark effects without idempotency/receipt support (email, payments, third-party APIs) `uncertain` and NEVER auto-retry without explicit human confirmation.
     4. Writers MUST check their `lease_generation` via `assertExecutionLeaseCurrent({ heldLeaseGeneration, persistedLeaseGeneration })` against the persisted claim; a stale worker whose `lease_generation` is behind the stored generation MUST refuse to perform effects (`409 idempotency_conflict`).
     5. The final reply is itself an effect: persist its intent and `operation_uuid`, and mark the claim `completed` with `result_ref` ONLY after its receipt is confirmed. (Effect intent persistence, receipt lookup, and `uncertain` handling are mandatory `ENC-04`/`ENC-09` runtime gates; the stateless crypto SDK alone does not provide exactly-once arbitrary external effects.)
6. **Live Authority Recheck & Bot-Authored Standing (`Opus Q2 residual`, Minor):**
   - Re-verify current source author standing, non-deleted/latest instruction revision, and receiver ACL for the exact `address_kind` before execution (both initial `claimed` AND `resume`) AND immediately before every sensitive tool write/side-effect.
   - **ENC-04/09 runtime gate (Minor):** Per-tool-action rechecks after initial `verifyInstructionForExecution` cannot be enforced inside the stateless crypto SDK alone; they are a mandatory `ENC-04`/`ENC-09` Autopilot runtime enforcement gate.
   - **Residual bot-authored `M` authority rule (`Opus Q2 residual`):** A bot MAY author its own `M` (for instance copying or quoting human text) and sign a same-author `I` instructing another agent. That is an ordinary bot-authored instruction carrying strictly the **bot's** (`M.author_pubkey == I.author_pubkey`) authority — NEVER the original human's authority. Receivers and `checkCurrentAuthority` MUST evaluate the standing of `M.author_pubkey` and MUST NEVER attribute bot-authored content to a quoted human.
7. **Scheduled-Run Execution — EXPLICITLY BLOCKED in First Local Pilot (`Opus R1 / Q2`):**
   - Scheduled execution is **BLOCKED fail-closed** in the first local pilot until `ENC-09` implements and independently qualifies §4.4.2.
   - Both the receiver/SDK (`verifyInstructionEvent`, `verifyInstructionForExecution` — authoritative) AND NStack server admission (defense in depth) MUST reject with **`409 unsupported_crypto_capability`** whenever ANY of the following holds:
     1. `I[25]` (`trigger_revision`) is non-empty (even when `I.author_pubkey == M.author_pubkey`);
     2. `I.author_pubkey != M.author_pubkey` (zero cross-author exception path, including when `I[24]` is non-empty);
     3. Any legacy/scheduled opt-in flag or definition binding parameter (`allowScheduledBotMismatch`, `scheduledDefinition`) is supplied.
   - Blocking only at server admission or by caller convention is NOT compliant; the SDK/receiver refusal is mandatory.

#### 4.4.2 Preserved Future Schema: Scheduled-Run Two-Shape Binding (Structure-Only, BLOCKED Until `ENC-09`)

> **Status: BLOCKED (`409 unsupported_crypto_capability`) in the first local pilot.** This section preserves the exact structure and security requirements reviewed under `Opus R1` so `ENC-09` can unlock scheduled execution only together with full verification and tests.

When `ENC-09` unlocks `scheduled_run` (updating capability state from `blocked` to `enabled`), ONLY two run shapes are valid; all other shapes (including any unrelated human-authored `M != M_def`) MUST reject:

- **Shape A (Execute Definition Directly — no child `M`):** Run `I` targets `M_def` directly (`I[21] == M_def.id`, `I[2..12] == M_def.H[...]`, `I[18..20] == M_def` epoch/key_id/digest, `I[24] == I_def[15]`, `I[25] == M_def.H[7]`, `M_def.H[11] <= I[17] <= current_policy_generation`).
- **Shape B (Scheduler-Authored Child Run Record `M_run`):** `M_run.author == I.author == scheduler`; signed header `M_run.H` links to `M_def` (`parent_family == M_def.H.family`, `parent_record_uuid == M_def.H.record_uuid`, identical `workspace_uuid`/`app_namespace`/`channel_uuid`/`scope_uuid`/`thread_uuid`, `thread_mode = "reply"` when `M_def` is threaded); decrypted `M_run` payload carries `{ definition_revision: M_def.H[7], definition_instruction_uuid: I_def[15], run_slot: <scheduled unix seconds> }` matching `I[25]`, `I[24]`, and the schedule; `I[25] == M_def.H[7]`.
- **Mandatory invariants for BOTH shapes in `ENC-09`:**
  1. Decrypted `M_def` payload pins `scheduler_bot_pubkey == I[13]` (`I_def` addressing is necessary but not sufficient).
  2. Every `agent` recipient in run `I[14]` MUST be either the scheduler itself or explicitly listed in decrypted `M_def.run_recipients` (a scheduler cannot add executors).
  3. Liveness callback confirms `M_def` is the latest non-deleted revision, `I_def` is active/non-revoked, and the definition author still holds instruct permission at run time.
  4. Slot idempotency keys claims on `(workspace_uuid, I_def[15], run_slot)` in addition to `(workspace_uuid, instruction_uuid)`.
  5. Required `ENC-09` negative test gate: unrelated human `M` (Q2), child `M` with wrong parent/channel, scheduler mismatch vs decrypted pin, executor not named in definition, stale/deleted definition revision, and duplicate `run_slot`.

**Additional `I` Rules (`Neon R-1`, `Opus F6`, `Minor`):**
- **Complete `R` + Edit-Delta Key:** `R` carries the complete active agent address set for the revision (mirrored verbatim inside the encrypted payload). On record updates, NStack computes the newly addressed set `R_new \ R_prev` keyed strictly on `(recipient_type, recipient_pubkey_hex)`. Changing `address_kind` or `authority_ref` for an already-addressed agent does NOT re-trigger execution. Removing an agent from `R` on a later edit prevents future admissions but does NOT retroactively cancel an already-admitted `I` (live head/revision recheck in step 6 handles supersession).
- **Split Receipts & Deferred Local `I` Signing:** `M` and `I` have separate durable receipts. `M` has no age limit (subject to active epoch and `minimum_content_generation`). If `I` fails admission freshness, `M` may still succeed while `I` records terminal `409 instruction_stale`. A client with a local signer MAY freeze `(B, M)` offline and generate/sign `I` at first transmission attempt over that exact `M.id`. An already-signed `I` that expires before admission still requires explicit user resend.
- **Human Notification Separation:** Human mentions use `M[10]` (`notify_pubkeys`), never `kind 9339` `I`.

### 4.5 Signed Participation Binding `PA` (`kind 9340`, `["protocol","nstack-participation-v1"]`, 13 fields `0..12`)

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-participation"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2 | `workspace_uuid` | `uuid` | Workspace UUID |
| 3 | `participation_uuid` | `uuid` | Stable participation binding UUID |
| 4 | `binding_kind` | enum | `direct_message\|channel_override\|scope_override` |
| 5 | `target_resource_uuid` | `uuid` | Channel UUID or Scope UUID |
| 6 | `participant_pubkeys` | `array` | Non-empty sorted unique `pubkey_hex[]` |
| 7 | `issuer_pubkey` | `pubkey_hex` | MUST equal `event.pubkey` |
| 8 | `policy_generation` | `decimal` | Policy generation at issuance |
| 9 | `config_generation` | `decimal` | Monotonic participation revision (`>= 1`) |
| 10 | `created_seconds` | `unix_seconds` | MUST equal `String(event.created_at)` |
| 11 | `expires_seconds` | `unix_seconds_or_empty` | Optional expiry (`> created` if present) |
| 12 | `operation_uuid` | `uuid` | Idempotency UUID |

### 4.6 Epoch Manifest `E` (`kind 9340`, `["protocol","nstack-epoch-v1"]`, 10 fields `0..9`)

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-epoch"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2 | `workspace_uuid` | `uuid` | Workspace UUID |
| 3 | `epoch` | `decimal` | Monotonic integer (`>= 1`) |
| 4 | `key_id` | `uuid` | Fresh random UUIDv4 for this epoch key |
| 5 | `key_commitment` | `b64url(32)` | `commit(K_epoch)` |
| 6 | `previous_epoch_digest` | `event_id_or_empty` | `""` iff `epoch == "1"`; else exact `E(epoch-1).id` |
| 7 | `issuer_pubkey` | `pubkey_hex` | MUST equal `event.pubkey`; requires `workspace.manage` |
| 8 | `operation_uuid` | `uuid` | Idempotency UUID |
| 9 | `prev_key_proof` | `b64url(32)_or_empty` | `""` iff `epoch == "1"`; else HMAC proof under `K_(epoch-1)` |

#### Key Commitment & Continuity Proof Derivations (`Opus F1/F2`, `Neon R-4/R-5`)

```text
ZERO_SALT_32 = 32 bytes of 0x00

commit(K) = b64url(HKDF-SHA256(
              IKM  = K (32 bytes),
              salt = ZERO_SALT_32,
              info = UTF8(J(["nstack-key-commit", "1", workspace_uuid, epoch, key_id])),
              L    = 32
            ))

// For epoch > 1 (previous_key_id is E(epoch-1)[4] from verified predecessor event E(epoch-1)):
Kproof    = HKDF-SHA256(
              IKM  = previous_epoch_key (32 bytes),
              salt = ZERO_SALT_32,
              info = UTF8(J(["nstack-epoch-proof", "1", workspace_uuid, epoch, previous_key_id])),
              L    = 32
            )
E0        = [E[0], E[1], E[2], E[3], E[4], E[5], E[6], E[7], E[8], ""]
prev_key_proof = b64url(HMAC-SHA256(key = Kproof, message = UTF8(J(E0))))
```

**Post-Join Continuity & Equivocation Rule (`Neon R-4`, `Opus M2`):**
- A client joining at pinned anchor epoch `N > 1` (even under `current_only`, without keys or grant edges for epochs `1..N-1`) validates a subsequent roll `E(N+1)` issued by ANY existing holder `B` by verifying fail-closed via `verifyEpochTransition`: (1) `E(N+1)[6] == E(N).id`, (2) `prev_key_proof` under `K_N` with `previous_key_id = E(N)[4]`, (3) fresh NIP-01 signature by `B`, and (4) `B`'s current `workspace.manage` permission.
- Clients MUST persist pinned `E(n).id` per epoch and hard-fail with an equivocation alert if a different event ID is ever presented for an already-pinned epoch `n`.

### 4.7 Workspace Policy `P` (`kind 9340`, `["protocol","nstack-policy-v1"]`, 16 fields `0..15`)

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-policy"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2 | `workspace_uuid` | `uuid` | Workspace UUID |
| 3 | `generation` | `decimal` | Strictly monotonic (`prev.generation + 1`) |
| 4 | `previous_policy_digest` | `event_id_or_empty` | `""` iff `generation == "1"`; else exact `P(generation-1).id` |
| 5 | `mode` | enum | `standard\|encrypted_active\|encrypted_paused\|converting` (`converting` semantics deferred to `ENC-13`) |
| 6 | `active_epoch` | `decimal_or_empty` | `""` ONLY at `standard` genesis; else `>= 1` and **STRICTLY NON-DECREASING across every `P` transition (`Opus B1`)** |
| 7 | `key_id` | `uuid_or_empty` | `""` ONLY at `standard` genesis; else MUST match pinned `E(active_epoch)[4]` (`Opus B1`) |
| 8 | `epoch_manifest_digest` | `event_id_or_empty` | `""` ONLY at `standard` genesis; else MUST match pinned `E(active_epoch).id` (`Opus B1`) |
| 9 | `capability_set_digest` | `sha256_hex` | `SHA256_hex(UTF8(J(["nstack-capabilities","1",sorted_rows])))` |
| 10 | `minimum_content_generation` | `decimal` | Monotonic (`>= prev.minimum_content_generation`, `<= generation`) |
| 11 | `history_grant_mode` | enum | `all_retained\|current_only\|selected` (default `"all_retained"`) |
| 12 | `compromise_fence` | enum | `none\|fenced\|rolled` |
| 13 | `issuer_pubkey` | `pubkey_hex` | MUST equal `event.pubkey`; requires `workspace.manage` |
| 14 | `operation_uuid` | `uuid` | Idempotency UUID |
| 15 | `active_key_proof` | `b64url(32)_or_empty` | `""` ONLY at `standard` genesis; else HMAC proof under bound epoch key |

#### Policy Proof, Anti-Rollback, Anti-Downgrade, and Pin Composition (`Opus B1`, `Opus B2`, `Opus R3/Q1/Q8`, `Opus F10`, `Neon R-2`, `M2`)

```text
Kpolicy = HKDF-SHA256(
            IKM  = bound_epoch_key (32 bytes),
            salt = ZERO_SALT_32,
            info = UTF8(J(["nstack-policy-proof", "1", workspace_uuid, active_epoch, key_id])),
            L    = 32
          )
P0      = [P[0..14], ""]
active_key_proof = b64url(HMAC-SHA256(key = Kpolicy, message = UTF8(J(P0))))
```

1. **Standalone Standard Genesis Rule (`Neon R-2`, `Opus C1`):** `P[6..8] == ""` and `P[15] == ""` is valid **IF AND ONLY IF** `generation == "1"` AND `previous_policy_digest == ""` AND `mode == "standard"`. Standalone `standard` genesis is supported ONLY for standard workspaces (bootstrapped via `explicit_pin { policyEventId, epochEventId: "" }` or re-verified via `pinnedPolicyHead`).
2. **Simple Refusal of Conversion & No Plaintext Downgrade in E1 (`Opus B2`, `Opus C1`, `ENC-13`):**
   - **Standard → Encrypted / Converting BLOCKED (`Opus C1`, `ENC-13`):** Any policy transition advancing from `prev.mode == "standard"` to `encrypted_active`, `encrypted_paused`, or `converting` MUST fail closed with **`409 unsupported_crypto_capability`** (no override, even for the workspace owner). No existing-workspace migration or conversion is authorized in E1. Greenfield encrypted workspaces MUST start directly at **pinned encrypted genesis** (`generation == "1"`, `previous_policy_digest == ""`, `mode == "encrypted_active"`, `active_epoch == "1"`, `active_key_proof` under `K_1`, bootstrapped via `explicit_pin { policyEventId: P(1).id, epochEventId: E(1).id }` for the creator and `invite_anchor` for joiners). Fresh workspace policy creation does NOT convert legacy plaintext data; enforcing that the workspace is genuinely empty and initialized atomically is a mandatory server admission gate (`ENC-03`).
   - **Encrypted → Standard / Converting BLOCKED (`Opus B2`):** Once a workspace is in `encrypted_active` or `encrypted_paused`, clients and verifiers MUST **REJECT** any non-genesis `standard` policy AND any `encrypted_* -> converting` transition — even if signed by an actor holding the outgoing epoch key (because ordinary removal does not rotate keys, so a removed former holder colluding with the host could otherwise forge a downgrade). Returning an encrypted workspace to plaintext is NEVER an automatic policy transition; it requires a separately authorized, locally user-confirmed conversion protocol deferred to `ENC-13`.
3. **Strict Monotonic `active_epoch` (`Opus B1`):** Across every encrypted `P` transition, `Number(P.active_epoch) >= Number(prevP.active_epoch)` AND `Number(P.active_epoch) >= client.highest_verified_epoch`. Any `P` attempting to bind an older/retired epoch (e.g. re-binding Epoch 1 after a compromise roll to Epoch 2) MUST be rejected with `stale_epoch`, even with a valid proof under the old key. When `active_epoch` is unchanged, `P.key_id` and `P.epoch_manifest_digest` MUST remain unchanged and MUST match the client's pinned `E(active_epoch)` event (`Opus M2`).
4. **Epoch-Advance Chain Verification inside Policy Verification (`Opus R3 / Q1`):** Whenever `P` advances `active_epoch` relative to its encrypted predecessor `prevP` (`Number(P.active_epoch) > Number(prevP.active_epoch)`), proving only the new key via `P[15]` (`active_key_proof`) is INSUFFICIENT. `verifyPolicyManifestEvent` MUST ALSO verify that `boundEpochEvent` (`E(next)`) cryptographically chains from `prevP`'s bound epoch (`previousEpochEvent` matching `prevP[8]` under `previousEpochKey` matching `prevP[7]` and `prevE`'s key commitment) via `verifyEpochManifestEvent` (`prev_key_proof`, or contiguous chain across intermediate epochs). A policy advancing to an attacker-keyed `E'(next)` whose `prev_key_proof` is not valid under the outgoing epoch key MUST be rejected directly by `verifyPolicyManifestEvent` with `422 invalid_e1_envelope`.
5. **Pinned Epoch & Policy Head Enforcement (`Opus R3 / Q8`, `M2`):** Clients MUST persist pinned epoch event IDs (`pinnedEpochEventIds: ReadonlyMap<string, string>`) and their pinned policy head (`pinnedPolicyHead: { generation, id } | null`) and supply them mandatorily to `verifyPolicyManifestEvent(event, opts: E1PolicyVerifyOptions)`.
   - When `pinnedPolicyHead` is `null` (first-trust genesis/join), explicit `bootstrap` trust MUST be provided: either `{ kind: "invite_anchor", pin: { inviter_pubkey, anchor_event_id }, anchorEvent }` (requiring `P.id == IA[8]`, `E.id == IA[9]`, `E.commit == IA[10]`) or `{ kind: "explicit_pin", policyEventId, epochEventId }` (creator genesis / verified OOB; `epochEventId == ""` only for standard genesis). Implicit encrypted-genesis trust is FORBIDDEN.
   - If `P.active_epoch` is already present in `pinnedEpochEventIds` and `P[8]` (`epoch_manifest_digest`) or `boundEpochEvent.id` differs from the pinned event ID (including a competing encrypted genesis `P(1)/E'(1)` for the same workspace), `verifyPolicyManifestEvent` MUST hard-fail with `422 invalid_e1_envelope` (`Equivocation: ...`; clients MUST surface a security alert; introducing a dedicated machine error code is a non-blocking future refinement).
   - If `P.generation` matches `pinnedPolicyHead.generation` with a different `P.id`, `verifyPolicyManifestEvent` MUST hard-fail with `422 invalid_e1_envelope` (`Equivocation: ...`). Skipping generations or presenting a generation older than `pinnedPolicyHead.generation` MUST also reject with `422 invalid_e1_envelope`.
   - On epoch advance over an encrypted predecessor, `previousEpochEvent`, `previousEpochKey`, and (for multi-epoch jumps) ascending `intermediateEpochs` are mandatory; on success, the caller persists the new `pinnedPolicyHead` and pins `P.active_epoch -> P[8]` plus any verified intermediate epochs.
6. **Compromise Fence Distinction:**
   - `compromise_fence == "none"`: ordinary state or normal manual rotation.
   - `compromise_fence == "fenced"`: requires `mode == "encrypted_paused"` and `minimum_content_generation == generation`; blocks all new content writes and executable admissions until a recovery roll.
   - `compromise_fence == "rolled"`: requires `mode == "encrypted_active"`, `active_epoch > prev.active_epoch`, and `minimum_content_generation == generation`.

#### Capability Set Structure (`nstack-capabilities`)

```text
CAP = ["nstack-capabilities", "1", [
  [component_id, family, content_version, instruction_version, max_plaintext_bytes_decimal, state],
  ...
]]
// state in {"enabled", "reader_only", "disabled", "blocked"}
// rows sorted unique lexicographically by (component_id, family)
capability_set_digest = SHA256_hex(UTF8(J(CAP)))
```

### 4.8 Invite Anchor `IA`, Recipient Proof `RP`, and Key Grant `G` (`Opus N1`, `Opus N3`, `Opus B3`, `Opus B4`, `Neon R-3`, `M6`)

#### 4.8.1 Invite Anchor `IA` (`kind 9340`, `["protocol","nstack-invite-anchor-v1"]`, 13 fields `0..12`)

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-invite-anchor"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2 | `workspace_uuid` | `uuid` | Workspace UUID |
| 3 | `invitation_uuid` | `uuid` | Invitation UUID |
| 4 | `inviter_pubkey` | `pubkey_hex` | MUST equal `event.pubkey`; requires `workspace.invite` |
| 5 | `recipient_pubkey` | `pubkey_hex_or_empty` | Required non-empty iff `anchor_mode == "known_recipient"`; MUST be `""` iff `anchor_mode == "open_onboarding"` |
| 6 | `anchor_mode` | enum | `known_recipient\|open_onboarding` (`Neon R-3`) |
| 7 | `binding_mode` | enum | `oob_secret_hmac\|interactive_fingerprint` (`Opus N1`) |
| 8 | `policy_digest` | `event_id` | Current `P_event.id` |
| 9 | `epoch_manifest_digest` | `event_id` | Current `E(active_epoch).id` |
| 10 | `key_commitment` | `b64url(32)` | `commit(K_active)` |
| 11 | `expires_seconds` | `unix_seconds` | Anchor expiration |
| 12 | `recipient_challenge` | `b64url(32)` | Fresh single-use 32-byte CSPRNG challenge |

#### 4.8.2 Two-Way Recipient & Inviter Binding (`Opus N1`, `Opus B3`, `M6`)

In `oob_secret_hmac` mode, the out-of-band invite token delivered over an **operator-independent channel** (copy-link URL fragment, QR code, or existing E2E channel — **host-sent email is DISQUALIFIED**) MUST carry the full 5-tuple:

```text
oob_invite_token = {
  inviter_pubkey,        // pins inviter identity (prevents host impersonation)
  anchor_event_id,       // pins exact IA.id
  epoch_manifest_digest, // pins exact E(active).id
  key_commitment,        // pins exact commit(K_active)
  invite_secret          // 32 random bytes authenticating recipient proof
}
```

In `interactive_fingerprint` mode, BOTH sides interactively verify fingerprints out-of-band: the recipient confirms `(inviter_pubkey, anchor_event_id, key_commitment)` and the inviter confirms `RP.recipient_pubkey`.

**Recipient Proof `RP` (`kind 9340`, `["protocol","nstack-recipient-proof-v1"]`, 11 fields `0..10`):**

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-recipient-proof"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2 | `workspace_uuid` | `uuid` | MUST match `IA[2]` |
| 3 | `invitation_uuid` | `uuid` | MUST match `IA[3]` |
| 4 | `inviter_pubkey` | `pubkey_hex` | MUST match `IA[4]` |
| 5 | `recipient_pubkey` | `pubkey_hex` | MUST equal `event.pubkey`; if `IA[6]=="known_recipient"` MUST equal `IA[5]` |
| 6 | `anchor_event_id` | `event_id` | Exact `IA.id` |
| 7 | `policy_digest` | `event_id` | MUST match `IA[8]` |
| 8 | `recipient_challenge` | `b64url(32)` | MUST match `IA[12]` |
| 9 | `expires_seconds` | `unix_seconds` | MUST satisfy `created_at < expires <= IA[11]` |
| 10 | `oob_binding_mac` | `b64url(32)_or_empty` | Required non-empty iff `IA[7]=="oob_secret_hmac"`; MUST be `""` iff `IA[7]=="interactive_fingerprint"` |

```text
Kinvite         = HKDF-SHA256(
                    IKM  = invite_secret (32 bytes),
                    salt = ZERO_SALT_32,
                    info = UTF8(J(["nstack-invite-binding", "1", workspace_uuid, invitation_uuid, anchor_event_id])),
                    L    = 32
                  )
RP0             = [RP[0..9], ""]
oob_binding_mac = b64url(HMAC-SHA256(key = Kinvite, message = UTF8(J(RP0))))
```

- **Inviter Gate & Single-Use Challenge Consumption (`Opus N1`, `M6`):** Before wrapping `G`, the inviter verifies `RP` signature, `anchor_event_id`, non-expiry, and `oob_binding_mac` (or explicit interactive fingerprint confirmation). The inviter persists `(invitation_uuid, recipient_challenge)` state locally and consumes it atomically when issuing `G`: an idempotent retry with the exact same `(invitation_uuid, recipient_proof_event_id)` returns the already-issued `G`; any attempt to reuse the challenge with a different `RP.id` or `recipient_pubkey` MUST be rejected.
- **Recipient Gate (`Opus B3`, Minor):** Before installing any `invite` grant `G`, the newcomer MUST verify:
  1. `IA.id == oob.anchor_event_id`, `IA.inviter_pubkey == oob.inviter_pubkey`, `IA.epoch_manifest_digest == oob.epoch_manifest_digest`, `IA.key_commitment == oob.key_commitment`;
  2. `G.issuer_pubkey == IA.inviter_pubkey`;
  3. `G[6] == IA[3]` (`invitation_uuid`) AND `G[7] == RP.id` (`recipient_proof_event_id`);
  4. **IA expiry (`Minor`):** `RP.created_at < RP.expires <= IA.expires_seconds`, `G.created_seconds <= IA.expires_seconds`, and when a live clock `nowSeconds` is supplied on recipient install, `nowSeconds <= IA.expires_seconds` (inviter-side issuance additionally enforces `nowSeconds <= IA.expires_seconds` and `nowSeconds <= RP.expires_seconds`);
  5. Every granted epoch hash-chains cleanly back from `IA[9]` (`epoch_manifest_digest`) and matches `IA[10]` (`key_commitment`). Note: the server-supplied epoch map passed to `unwrapAndVerifyKeyGrant` (candidate epoch events, historically named `verifiedEpochEventsByEpoch` or `candidateEpochEventsByEpoch`) is **untrusted server input**; trust comes strictly from the pinned `IA[9]` head, backward hash-chaining, `prev_key_proof`, and `commit(K)` verification.

#### 4.8.3 Key Grant `G` (`kind 9340`, `["protocol","nstack-key-grant-v1"]`, 13 fields `0..12`) & Inner `nstack-key-bag` (`0..11`)

Outer `G`:

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-key-grant"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2 | `workspace_uuid` | `uuid` | Workspace UUID |
| 3 | `recipient_pubkey` | `pubkey_hex` | Exact recipient identity pubkey (NIP-44 peer) |
| 4 | `issuer_pubkey` | `pubkey_hex` | MUST equal `event.pubkey` (NIP-44 sender) |
| 5 | `grant_uuid` | `uuid` | Unique grant UUID |
| 6 | `invitation_uuid` | `uuid_or_empty` | Required non-empty iff `grant_reason == "invite"`; MUST be `""` otherwise |
| 7 | `recipient_proof_event_id` | `event_id_or_empty` | Required non-empty (`RP.id`) iff `grant_reason == "invite"`; MUST be `""` otherwise |
| 8 | `grant_reason` | enum | `invite\|epoch_roll\|recovery_rewrap` |
| 9 | `policy_generation` | `decimal` | Policy generation at grant issuance |
| 10 | `created_seconds` | `unix_seconds` | MUST equal `String(event.created_at)` |
| 11 | `epoch_entries` | `array` | `1..64` entries `[epoch, key_id, key_commitment, epoch_manifest_digest]`, strictly ascending numeric `epoch`, unique `key_id` |
| 12 | `nip44_ciphertext` | `nip44_b64` | NIP-44 v2 ciphertext encrypted between exact `issuer_pubkey` and `recipient_pubkey` |

Inner `KB` (plaintext UTF-8 bytes of `G[12]`, serialized via `J`):

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-key-bag"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2..10 | (mirrors `G[2..10]`) | exact match | Every field `2..10` MUST equal outer `G[2..10]` byte-for-byte |
| 11 | `key_entries` | `array` | Exact same length & order as `G[11]`; each entry `[epoch, key_id, key_commitment, epoch_manifest_digest, key_b64url32]` |

#### 4.8.4 Roll & Recovery Recipient Rules (`Opus B3`, `Opus B4`)

1. **Client-Verified Holder Set (Issuer Gate):** When issuing `epoch_roll` or `recovery_rewrap` grants `G`, the issuer's client MUST select recipients strictly from its **client-verified holder set** (identities backed by a locally verified `IA`+`RP`+`G` lineage or prior verified roll lineage, intersected with current authorized workspace members — NEVER populated from server-asserted membership). A server-inserted member absent from the verified holder set MUST NEVER receive an `epoch_roll` or `recovery_rewrap` grant; onboarding a new identity requires the full `invite` (`IA`/`RP` + two-way OOB/interactive) gate.
2. **Roll Recipient Continuity:** Upon receiving an `epoch_roll` grant `G`, the recipient MUST forward-verify every contiguous new epoch `E(k+1)` using `verifyEpochManifestEvent` under its OWN held `K(k)` and pinned `E(k)` BEFORE installing any rolled key.
3. **Recovery Rewrap Recipient Pin:** Upon receiving a `recovery_rewrap` grant `G`, the recipient MUST authenticate `G.issuer_pubkey` and backward epoch hash-chain lineage against an explicit out-of-band recovery pin `{ issuer_pubkey, anchor_epoch_event_id }` from the owner's recovery configuration (never trusting the server as a trust root).
4. **Atomic Bag Verification:** For every entry `i` in `KB[11]`, verify exact tuple match with `G[11][i]`, verify mandatory `E(epoch)` event digest & commitment, and recompute `commit(decode_b64url(key_b64url32)) == key_commitment`. If ANY entry fails, reject the ENTIRE `G` atomically without partial install.

---

## 5. Request Idempotency Digests & Split Receipts

### 5.1 `nstack-content-request` (17 fields `0..16`)

```text
content_request_digest = SHA256_hex(UTF8(J([
  "nstack-content-request", "1",
  workspace_uuid, app_namespace, family, record_uuid, revision_write_uuid,
  scope_uuid, parent_family, parent_record_uuid, channel_uuid, thread_uuid, thread_mode,
  content_digest, m_event_id, attachment_refs, notify_pubkeys
])))
```

### 5.2 `nstack-instruction-request` (4 fields `0..3`)

```text
instruction_request_digest = SHA256_hex(UTF8(J([
  "nstack-instruction-request", "1",
  m_event_id, i_event_id
])))
```

### 5.3 Receipt & Transactional Fence Semantics

- Scoped by `(workspace_uuid, app_namespace, author_pubkey, operation_uuid)`.
- Same `operation_uuid` + identical digest returns the stored canonical receipt (idempotent retry after lost ack).
- Same `operation_uuid` + different digest returns `409 idempotency_conflict`.
- Create with an existing `(workspace_uuid, record_uuid)` under another operation/actor returns `409 record_id_conflict`.
- Mutating requests carry `expected_policy_generation` and `expected_membership_revision` (or `grant_generation`). NStack locks and rechecks membership, resource ACL, policy generation, and active epoch in the SAME commit transaction, returning `409 authority_changed` on race.
- `409 stale_epoch` returns definite rejection plus signed current `P` and `E` events so the client can verify continuity (`verifyEpochTransition` + `verifyPolicyTransition`), refresh its epoch, and re-encrypt under new `(revision_write_uuid, operation_uuid)` while preserving the local draft.

---

## 6. Clear Metadata Allowlist & Machine Error Codes

### 6.1 Clear Metadata Allowlist (ACL-Protected)

Only these fields may remain clear on NStack for encrypted workspaces; all arbitrary/unknown app fields default private inside ciphertext:

- Protocol/schema versions, encryption suite, `epoch`, `key_id`, `policy_generation`.
- Stable UUIDs: workspace, app namespace, scope, channel, thread, record, `revision_write_uuid`, `operation_uuid`, `instruction_uuid`, parent IDs, storage object/version IDs.
- `actor_pubkey`, canonical `recipient_pubkey` (no display labels), existing ACL/membership/group IDs.
- Row/CAS/activity/sync versions, tombstones, server timestamps, ciphertext byte sizes, `SHA256(B)` digests, queue state/attempt/expiry.
- Minimal family enums declared in schema: `artefact_kind` (`excalidraw|html|system-flow`), `thread_mode` (`none|root|reply`), structural task `state`, App Data `resource_view_state` (principal/resource UUID, viewed version/activity cursor, read timestamp — zero titles/snippets), `ArtefactChatContext` (authorized Doc/File UUIDs, immutable version IDs, revision kind, ciphertext digest — zero titles/paths/snippets).
- External push notifications (APNs/FCM/UnifiedPush): channel display name + opaque IDs ONLY; zero message prose, task/doc titles, `context_title`, or attachment filenames.

### 6.2 Normative Error Codes

| HTTP Status | Machine `code` | Meaning |
|---|---|---|
| `409` | `record_id_conflict` | Client-allocated `record_uuid` or `thread_uuid` already exists under another operation/actor |
| `409` | `idempotency_conflict` | Reused `operation_uuid` with different request digest, or conflicting execution claim (`conflict` state: different `instruction_event_id` or another runtime's live lease) |
| `409` | `stale_epoch` | Write/delete/instruction epoch or policy generation is behind active epoch / `minimum_content_generation` |
| `409` | `instruction_stale` | Terminal rejection of expired/non-fresh `I` (independent of accepted `M`) or expired in-progress execution claim (`expired` state) |
| `409` | `authority_changed` | Transactional `expected_policy_generation` or `expected_membership_revision`/`grant_generation` fence failed, or live receiver authority check returned false |
| `409` | `unsupported_crypto_capability` | Route, family, `scheduled_run`, media chunk/range mode, standalone thread, native runtime, conversion, or cloud path is blocked or not enabled/qualified for E1 |
| `409` | `missing_epoch_key` | Local client/agent does not hold the unwrapped key for the record's epoch |
| `409` | `recipient_unverified` | Inviter or recipient refused `G` because two-way identity/OOB/fingerprint verification failed |
| `422` | `plaintext_write_rejected` | Plaintext payload or forbidden encrypted→`standard` downgrade rejected in an encrypted workspace |
| `422` | `invalid_e1_envelope` | Malformed `J`, bad kind/tag/label/signature/digest/AAD/base64url/sort/size/continuity |

---

## 7. Shared Media Chunk/Range Wire Sub-Contract (`E1-chunk`, Consumed by `ENC-08`)

Large files and audio attachments (`> 16 MiB` or requiring authenticated range playback) use `E1-chunk` rather than whole-object `NSTKE1B!`. Until `ENC-08` and consumer adapters are implemented, encrypted media routes requiring chunk/range playback MUST return `409 unsupported_crypto_capability`.

**Nonce/Salt Uniqueness Rule (`Opus M4`):** Producers MUST allocate a fresh random `file_salt` (32 bytes) and fresh `immutable_version_uuid` per distinct plaintext upload. Reusing `(file_salt, immutable_version_uuid)` across different plaintext bytes (including edited retries) is FORBIDDEN because per-chunk keys and nonces are deterministically derived from them.

### 7.1 Chunk Manifest `CM` (13 fields `0..12`, encrypted as inline `family="file-manifest"`, `purpose="record"`)

| Index | Field | Type / Value | Rules |
|---|---|---|---|
| 0 | `label` | `"nstack-chunk-manifest"` | Exact literal |
| 1 | `version` | `"1"` | Exact literal |
| 2 | `workspace_uuid` | `uuid` | Workspace UUID |
| 3 | `file_uuid` | `uuid` | Stable file record UUID |
| 4 | `immutable_version_uuid` | `uuid` | Immutable file version UUID |
| 5 | `epoch` | `decimal` | Active epoch (`>= 1`) |
| 6 | `key_id` | `uuid` | Epoch key UUID |
| 7 | `policy_generation` | `decimal` | Policy generation |
| 8 | `chunk_size_bytes` | `decimal` | Plaintext chunk size (`65536..4194304`, default `262144`) |
| 9 | `total_plaintext_bytes` | `decimal` | Exact total plaintext byte length (`>= 1`) |
| 10 | `chunk_count` | `decimal` | `ceil(total_plaintext_bytes / chunk_size_bytes)` (`1..65536`) |
| 11 | `file_salt` | `b64url(32)` | Fresh 32-byte CSPRNG salt for this file version |
| 12 | `chunks_digest` | `sha256_hex` | `SHA256_hex(UTF8(J(["nstack-chunk-digests", "1", [chunk_0_ct_sha256, ...]])))` |

### 7.2 Per-Chunk AEAD Derivation & Binary Storage Framing (`Opus M5`)

For each chunk `idx` (`0 <= idx < chunk_count`), with `is_final = (idx == chunk_count - 1) ? "1" : "0"` and `chunk_plaintext_bytes` equal to `chunk_size_bytes` for all non-final chunks and `total_plaintext_bytes - idx * chunk_size_bytes` for the final chunk:

```text
K_chunk   = HKDF-SHA256(
              IKM  = workspace_epoch_key (32 bytes),
              salt = decode_b64url(file_salt) (32 bytes),
              info = UTF8(J(["nstack-chunk-key", "1", workspace_uuid, file_uuid, immutable_version_uuid, epoch, key_id, String(idx)])),
              L    = 32
            )
N_chunk   = HKDF-SHA256(
              IKM  = workspace_epoch_key (32 bytes),
              salt = decode_b64url(file_salt) (32 bytes),
              info = UTF8(J(["nstack-chunk-nonce", "1", workspace_uuid, file_uuid, immutable_version_uuid, epoch, key_id, String(idx)])),
              L    = 12
            )
AAD_chunk = UTF8(J([
              "nstack-chunk-aad", "1",
              workspace_uuid, file_uuid, immutable_version_uuid, epoch, key_id,
              String(idx), String(chunk_count), String(chunk_plaintext_bytes), String(total_plaintext_bytes), is_final
            ]))
CT_idx    = AES-256-GCM-Seal(key = K_chunk, nonce = N_chunk, plaintext_idx, aad = AAD_chunk)
            // byte length = chunk_plaintext_bytes + 16
```

- **Storage container:** `ASCII("NSTKE1C!") || uint32_be(header_bytes.length) || header_bytes || CT_0 || CT_1 || ... || CT_(chunk_count-1)` where `header_bytes = UTF8(J(["nstack-chunk-stream", "1", workspace_uuid, file_uuid, immutable_version_uuid, chunk_size_bytes, chunk_count, chunks_digest]))`.
- **Authenticated range read (`Opus M5`):** Range readers MUST validate all manifest UUID fields and enforce `0 <= startIndex <= endIndexInclusive < chunk_count` (integers only). Given byte offset `chunk_offset = 8 + 4 + header_bytes.length + idx * (chunk_size_bytes + 16)`, each fetched chunk is authenticated directly by AES-256-GCM under `(K_chunk, N_chunk, AAD_chunk)` which cryptographically binds `(workspace, file, version, epoch, key_id, idx, chunk_count, chunk_plaintext_bytes, total_plaintext_bytes, is_final)`. Callers holding the per-chunk ciphertext digest list MAY additionally supply `chunkDigests`, which verifiers check against `chunks_digest` and against each read chunk's SHA-256 ciphertext digest. Full-stream reads additionally verify `chunks_digest` over all chunks. Reordering, truncation, extension, or chunk substitution fails AEAD verification.

---

## 8. Compatibility Matrix, First Local-Pilot Gate & Truthful Per-Language Coverage

### 8.1 Participant & Feature Capability Matrix (First Local Pilot vs Blocked Scope)

Capabilities not explicitly qualified for the first JS/TS local pilot MUST fail closed with `409 unsupported_crypto_capability` (at both client/SDK and server admission where applicable). Preserved future wire schemas (§4.2 standalone threads, §4.4.2 scheduled runs, §7 `E1-chunk` media) remain **structure-only and unavailable** until their dedicated ENC tasks pass independent review.

| Component / Capability | Standard / Legacy Plaintext | E1 Read | E1 Write / Dispatch | First Local-Pilot Status & Failure Behavior |
|---|---|---|---|---|
| `ambulando-web` (`message`, `document`, `task`) | Supported (zero regression) | Supported | Supported (JS/TS pilot) | **Enabled** in first local pilot (encryption default off; subject to independent re-review) |
| `autopilot-local` (`message`, `document`, `task`) | Supported (zero regression) | Supported | Supported (JS/TS pilot) | **Enabled** in first local pilot (same-author `I`, Q10 post-decrypt mention check, R2 resumable claims) |
| `scheduled_run` (any component) | Legacy only | **Blocked (`ENC-09`)** | **Blocked (`ENC-09`)** | **BLOCKED (`409 unsupported_crypto_capability`)** at receiver/SDK + server admission; R1 two-shape schema preserved in §4.4.2 |
| `thread` (standalone / announcement thread) | Supported | **Blocked** | **Blocked** | **BLOCKED (`409 unsupported_crypto_capability`)** until signed `family="thread"` `M` route & client qualify (§4.2) |
| `file` / `E1-chunk` media streaming | Supported | **Blocked (`ENC-08`)** | **Blocked (`ENC-08`)** | **BLOCKED (`409 unsupported_crypto_capability`)** until `ENC-08` qualifies (§7) |
| `native-ios` (Swift) | Supported | **Blocked (`ENC-06`)** | **Blocked (`ENC-06`)** | **BLOCKED (`409 unsupported_crypto_capability`)**; no BIP-340/NIP-44 adapter or full Swift parity until `ENC-06` |
| `native-android` (Kotlin) | Supported | **Blocked (`ENC-07`)** | **Blocked (`ENC-07`)** | **BLOCKED (`409 unsupported_crypto_capability`)**; no NIP-44 adapter or full Android runtime until `ENC-07` |
| `wmcloud` (Cloud runtime) | Supported | **Blocked (`ENC-11`)** | **Blocked (`ENC-11`)** | **BLOCKED (`409 unsupported_crypto_capability`)** across BOTH cloud admission validators until `ENC-11` |
| `converting` (existing-workspace conversion / downgrade) | N/A | **Blocked (`ENC-13`)** | **Blocked (`ENC-13`)** | **BLOCKED (`Opus C1`)**; any `standard -> encrypted_* / converting` returns `409 unsupported_crypto_capability` (no override); non-genesis `standard` & `encrypted_* -> converting` rejected fail-closed (§4.7); greenfield pilot starts directly at pinned encrypted genesis |
| Legacy client / CLI / unknown version | Supported (standard only) | Unsupported / Reject | Unsupported / Reject | Explicit error (`409 unsupported_crypto_capability` / `422 invalid_e1_envelope`); NEVER falls back to plaintext |

### 8.2 Truthful Per-Language Vector Verifier Coverage (`Opus B8`)

Passing `scripts/verify-e1-all-languages.sh` verifies wire compatibility at the exact capability level listed below; it does **NOT** claim full native client parity before `ENC-06`/`ENC-07`. Custom secp256k1/BIP-340 curve arithmetic is **PROHIBITED** in all languages; only vetted platform/cryptographic libraries are allowed.

| Language / Runner | AEAD / HKDF / HMAC / SHA-256 / `J` / Framing | NIP-01 Event ID | BIP-340 Schnorr Verify | NIP-44 v2 Grant Decrypt | Named Negative Fixtures | Full SDK Policy / Keyring / Receiver Gate | Truthful Qualification Status |
|---|---|---|---|---|---|---|---|
| **JS/TS** (`bun test` + `nostr-tools`) | **YES** | **YES** | **YES** (uncached fresh NIP-01) | **YES** | **ALL 32/32** | **YES** (`workspace-e1.ts`, `keyring.ts`, `security.test.ts`, `vectors.test.ts`, `keyring.test.ts`) | **First local-pilot target** (subject to independent re-review) |
| **Rust** (`aes-gcm`, `hkdf`, `hmac`, `sha2`, `k256`, `nostr::nip44`) | **YES** | **YES** | **YES** (vetted `k256`) | **YES** (vetted `nostr::nip44`) | **ALL 32/32** | Wire/structural/continuity checks only (no full client keyring) | Cross-language wire + Schnorr + NIP-44 vector verifier |
| **Kotlin** (JDK `javax.crypto` + `fr.acinq.secp256k1` JNI) | **YES** | **YES** | **YES** (vetted `fr.acinq.secp256k1` JNI) | **NO** (deferred to `ENC-07`; covered by JS & Rust) | **ALL 32/32** | Wire/structural/continuity checks only (no full client keyring) | Cross-language wire + Schnorr verifier; native runtime blocked (`ENC-07`) |
| **Swift** (Apple `CryptoKit`) | **YES** (`CryptoKit`) | **YES** | **NO** (deferred to `ENC-06` vetted `swift-secp256k1` SPM; custom arithmetic forbidden) | **NO** (deferred to `ENC-06`; covered by JS & Rust) | **ALL 32/32** (primitive/ID/structural checks) | Primitives, NIP-01 IDs, and structural/continuity checks ONLY | **Primitives/IDs/structural verifier ONLY — NO full Swift crypto parity until `ENC-06`** |

---

## 9. Autopilot Broker & Custody Boundary (Hard Gate Before Any Bot Grant — `Opus F3/F8/N3`, `Neon R-6`)

Before ANY E1 workspace key grant is issued to a bot:

1. **Dedicated typed broker operations:**
   - `install_workspace_grant`: verifies `G`, two-way `IA`/`RP`/holder graph, `E`, `P`, and `commit(K)` inside broker custody; installs keys into custody storage; returns ONLY `{ workspace_id, epochs_installed, key_ids, status, custodyIsolation }` — NEVER key material.
   - `sign_recipient_proof`: signs ONLY `kind 9340` `nstack-recipient-proof-v1` after validating anchor binding (`Opus N3`).
   - Typed E1 signing operations for `write` (`9338`), `delete` (`9338`), `instruction` (`9339`), `invite-anchor`/`grant`/`epoch`/`policy`/`participation` (`9340`) execute ONLY after context and authority validation.
2. **Generic `nip44_decrypt` block (`Opus F3`):** Generic model-visible `nip44_decrypt` (including `decryptPeers: "*"`) MUST reject any E1 grant ciphertext (by registered grant digest/purpose) AND defensively reject any decrypted payload beginning with `["nstack-` BEFORE returning output.
3. **Generic signing/publishing/secret deny-list (`Neon R-6`):** Kinds `9338`, `9339`, `9340` AND any `protocol` tag starting with `nstack-` or content starting with `["nstack-` MUST be unconditionally denied across `nostr_sign_event`, `nostr_publish_event`, `use_secret(operation="sign")` (including `kindMode="all"`), raw broker CLI, `ApplicationSigner`, and `allowAnyKind`.
4. **Process/OS custody isolation (`Opus F8`):** Claiming strong keys-outside-model isolation requires the custody broker/keyring to run in a separate protected process or OS account inaccessible to the model shell. A same-OS-user unrestricted shell MUST explicitly declare strong shell-isolation unsupported (while still enforcing zero key exposure through tools, prompts, and logs).

---

## 10. Retained Security Findings Traceability Matrix (`Opus B8`, rev 3)

Every fixture key listed below exists verbatim in `docs/contract/fixtures/workspace-encryption-e1-vectors.json` and is verified by the named runners at the exact per-language coverage declared in §8.2.

| Finding ID | Requirement Closed | Normative Section | Exact Fixture / Gate Mapping |
|---|---|---|---|
| `Opus F1` / `B1` | Epoch/policy key-holder continuity (`prev_key_proof`, `active_key_proof`), monotonic `active_epoch` | §4.6, §4.7 | `epochs.epoch_2_event`, `named_negatives.neg_epoch_bad_prev_proof`, `named_negatives.neg_policy_bad_active_proof`, `named_negatives.neg_policy_epoch_rollback` |
| `Opus R3` / `Q1` / `Q8` / `M2` | Policy epoch-advance verifies `E(next)` chain under outgoing key; pinned `E(epoch)` & policy head reject same-epoch/same-generation forks | §4.6, §4.7 | `named_negatives.neg_policy_unchained_epoch_advance`, `named_negatives.neg_policy_competing_genesis_fork`, `tests/workspace-e1-security.test.ts`, `tests/workspace-e1-vectors.test.ts`, `tests/workspace-e1-keyring.test.ts` |
| `Opus F2` | Key commitment `commit(K)` pinned in `E`, `G`, `KB` | §4.6, §4.8 | `grants.invite_history_bag`, `named_negatives.neg_grant_key_equivocation` |
| `Opus F3` | Generic `nip44_decrypt` rejects E1 grants; dedicated `install_workspace_grant` | §9.1, §9.2 | **ENC-04/09 gate (no static vector)** — Autopilot broker negative suite |
| `Opus F4` / `Neon 3` | Regular private kinds `9338`/`9339`/`9340`; exact 1-tag protocol binding; `33358` v1-only | §3 | `named_negatives.neg_wrong_kind`, `named_negatives.neg_extra_tag`, `named_negatives.neg_label_mismatch` |
| `Opus F5` / `Neon 1,2` | Client UUIDv4 `record_uuid`/`thread_uuid`, `thread_mode=none\|root\|reply`, no promotion | §4.1, §4.2, §5.3 | `inline_message_root`, `inline_message_unthreaded`, `named_negatives.neg_thread_mode_mismatch` |
| `Opus F6` / `B7` / `R2` / `Q3` | Split `M`/`I` receipts, `instruction_stale`, same-author resend `M.H[11] <= I[17] <= current`, resumable claim state machine (`claimed`/`resume`/`completed`/`conflict`/`expired`) with at-most-once external effects | §4.4, §4.4.1, §5.1–§5.3 | `inline_message_root`, `instruction_same_author_resend`, `receipt_digests`, `named_negatives.neg_instruction_policy_gen_mismatch`, JS SDK resume/completed/conflict/expired tests (`tests/workspace-e1-vectors.test.ts`, `tests/workspace-e1-security.test.ts`) |
| `Opus R4` / `Q10` | Post-decrypt addressing validation (`explicit_mention` visible canonical `@[...](mention:agent:<npub>)` match + plaintext passed to authority check before claim) | §4.4, §4.4.1.3 | `inline_message_root` (valid visible canonical mention), `named_negatives.neg_explicit_mention_missing_in_body` |
| `Opus F7` / `Neon 8.7` | Delete manifest `D` with `actor_pubkey` (author or moderator), no `delete` in `M` | §4.2, §4.3 | `delete_moderator`, `named_negatives.neg_write_delete_op` |
| `Opus F8` | Separate custody process/OS account required for strong isolation claim | §1.1, §9.4 | **ENC-04/09 gate (no static vector)** — Autopilot custody isolation disclosure & test |
| `Opus F9` / `R1` / `Q2` | Scheduled runs **EXPLICITLY BLOCKED** (`409 unsupported_crypto_capability`) in first local pilot at receiver/SDK + server admission; R1 two-shape schema preserved structure-only for `ENC-09`; residual bot-authored `M` standing documented | §4.4.1.6, §4.4.1.7, §4.4.2, §8.1 | `capabilities.rows` (`scheduled_run=blocked`), `scheduled_run_future_enc09_structure` (blocked/structure-only), `named_negatives.neg_scheduled_unbound_mismatch`, `named_negatives.neg_scheduled_run_blocked_q2`, `named_negatives.neg_scheduled_trigger_revision_same_author_blocked`, `named_negatives.neg_cross_author_resend_rejected` |
| `Opus F10` / `M1` | `minimum_content_generation` monotonic floor & write-admission semantics | §1.1, §4.7 | `policies.p3_compromise_fence`, `policies.p4_compromise_roll`, `named_negatives.neg_policy_epoch_rollback` |
| `Opus F11` / `Neon 8.2,8.4` | Deterministic `J`, canonical base64url, `NSTKE1B!` framing, NIP-44 padded base64 exception | §2.2, §2.3, §4.1 | `binary_doc_body`, `named_negatives.neg_noncanonical_b64url`, `named_negatives.neg_json_escape`, `named_negatives.neg_trailing_bytes`, `named_negatives.neg_tampered_ciphertext_bit`, `named_negatives.neg_wrong_workspace_context` |
| `Opus N1` / `B3` / `B4` / `M6` | Two-way OOB `invite_secret` + inviter/anchor/commitment pin OR interactive fingerprint; verified holder set for roll/recovery; single-use challenge consumption; recipient-side IA expiry | §4.8 | `invites.known_oob`, `named_negatives.neg_host_substituted_recipient`, `named_negatives.neg_host_impersonates_inviter`, `tests/workspace-e1-keyring.test.ts` |
| `Opus N2` | Standalone/announcement thread family `M` (`parent_family=message`, `parent_record=source_message_id`, encrypted title) — blocked until route/client qualified | §4.2, §8.1 | `standalone_thread_root`, `named_negatives.neg_thread_rebinding`, `capabilities.rows` (`thread=blocked`) |
| `Opus N3` | Explicit `sign_recipient_proof` broker operation; kind `9340` security note | §3, §4.8, §9.1 | **ENC-04/09 gate (no static vector)** + `invites.known_oob.proof_event` |
| `Opus B5` / `B6` | Split `parse*` vs fail-closed `verify*` APIs; uncached fresh NIP-01 hash + BIP-340 verify | §2.1, §2.4 | JS SDK security & vector regression suites (`tests/workspace-e1-security.test.ts`, `tests/workspace-e1-vectors.test.ts`) |
| `Neon R-1` | `I.R` strictly `agent`; label-free `M[10]` `notify_pubkeys`; edit delta `(type,pubkey)`; signed `PA` | §4.2, §4.4, §4.5 | `inline_message_root`, `participation_dm_binding`, `named_negatives.neg_person_in_instruction` |
| `Neon R-2` / `B2` / `Opus C1` | Standalone `standard` genesis valid only for standard workspaces; greenfield encrypted workspaces start directly at pinned encrypted genesis; ANY `standard -> encrypted_* / converting` refuses with `409 unsupported_crypto_capability` (`ENC-13`); `encrypted_* -> standard` downgrade rejected fail-closed | §1.1, §4.7, §8.1 | `policies.standalone_standard_genesis`, `policies.p1_encrypted_genesis`, `policies.p2_same_epoch_policy_update`, `named_negatives.neg_policy_standard_to_encrypted_conversion`, `named_negatives.neg_policy_forged_downgrade`, `tests/workspace-e1-keyring.test.ts` |
| `Neon R-3` | `known_recipient` vs `open_onboarding` invite anchors | §4.8 | `invite_open_onboarding` |
| `Neon R-4` | Multi-epoch historical key bag + post-join Epoch `N>1` continuity across inviter branches | §4.6, §4.8 | `grants.invite_history_bag`, `epoch_post_join_continuity` |
| `Neon R-5` / `Opus B8` | 0-indexed field tables, `attachment_refs` tuple sort, `previous_key_id` in `Kproof`, truthful 4-lang vectors (Swift primitives/IDs/structural only until `ENC-06`) | §4, §7, §8.2, fixtures | `named_negatives.neg_unsorted_attachment_refs`, all 4 verifiers (`scripts/verify-e1-all-languages.sh`) |
| `Neon R-6` | Deny `9338/9339/9340` + `nstack-*` across `nostr_sign_event`, `nostr_publish_event`, `use_secret(sign)`, CLI, `ApplicationSigner`, `allowAnyKind` | §9.3 | **ENC-04/09 gate (no static vector)** — Autopilot per-route negative suite |
| `Neon R-7` | Confidential cloud enclave crash-retry (fresh verifier nonce, fresh quote + ephemeral X25519 key, witness, superseding lease) | §1.1, §8.1 | **blocked (`ENC-11`)** |
| `ENC-01/08` Media / `M4` / `M5` | `E1-chunk` manifest + per-chunk AEAD (`NSTKE1C!`), range bounds, salt/version uniqueness — blocked until `ENC-08` | §7, §8.1 | `media_chunk_stream_2chunks`, `named_negatives.neg_chunk_reorder`, `named_negatives.neg_chunk_truncate`, `named_negatives.neg_chunk_bad_range`, `capabilities.rows` (`file=blocked`) |
| `ENC-03` Auth Binding | HTTP NIP-98 transport (`auth.signerNpub`, incl. registered `ws_key`) vs durable E1 actor (`event.pubkey == M/D/I actor == hex(auth.userNpub)`); direct bot `userNpub == signerNpub` with zero owner substitution | §1.2, §1.3, §4.2–§4.4 | **ENC-03 backend test gate (no wire/SDK change)** — `ws_key` HTTP auth + true durable user E1 signature accepted; wrong durable author / `ws_key`-signed E1 / bot owner substitution rejected |
