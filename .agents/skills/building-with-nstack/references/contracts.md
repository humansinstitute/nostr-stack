# Selecting and verifying a contract

## Resolve authoritative sources outside this checkout

The source links below are pinned to the revision used to prepare this skill. They work independently of the skill's install directory. For new work, compare the target instance's version and current maintained contracts with that baseline; prefer a matching source checkout supplied by the project. Paths in code spans are relative to that NStack source root, never to the consuming app. Bundled examples describe decisions, not an SDK. Source availability is separate from instance activation.

## Connection and authentication

Use the app's configured instance URL (user-selected or fixed). Inspect `/.well-known/nstack.json` for the public service catalogue and `/openapi.json` for the HTTP surface; `/health` is only liveness. Resolve workspace identifiers and the chosen API's registration/permissions explicitly. A legacy `connection_token` is a connection/bootstrap contract, not universal authorisation for every API; keep it out of logs and tracked source.

NIP-98 uses kind 27235, `Authorization: Nostr <base64 event>`, a fresh timestamp, and `u`/`method` tags for the exact effective URL (including query) and method. Bind mutation payloads with SHA-256 of the exact bytes sent, using the chosen route's rules (v5 also requires JSON DELETE binding). Serialise once, sign that body, send it unchanged. Use the available user signer or agent's scoped broker, preserve custody, and avoid forwarding signed requests through redirects. Authenticated does not mean authorised; server ACL checks still apply. Legacy resolved workspace-key identity and exact-signer APIs differ: inspect the route rather than substituting the owner.

## Choose data by authority and semantics

| Surface | Current useful contract | Selection limit |
| --- | --- | --- |
| App Data v5 | `/api/v5/workspaces/{workspaceId}/apps/{appNpub}/`; registration, approved manifests, typed rows, CAS/idempotency, bounded query/sync | Opt-in candidate with separately installed roles/configuration; not production migration clearance or generic encrypted-app support |
| Native relational v1 | `/api/v4/workspaces/{ownerNpub}/apps/{appNpub}/db/native-v1/{workspaceId}`; registered table policy, atomic batch, snapshot generation | Caller identity plus verified grants; schema/policy evolution and recovery gates matter |
| Private app rows v1 | `/api/v4/flightdeck-pg/workspaces/{workspaceId}/apps/{dataAppNpub}/rows-v1/{collection}/{action}` | POST actions, owner-issued per-collection grants; routing app header differs from data app |
| Org-data v1 | `/api/v4/flightdeck-pg/workspaces/{workspaceId}/org-data`; catalogue, scalar typed records, audit and static napplets | Existing Wingman workspace/routing identity and dedicated org-data permissions; not an arbitrary app namespace API |

Inspect legacy app-db and napplet contracts before reusing an existing app. Trusted app-signed SQL CRUD does not establish end-user row ACLs. Existing typed Flight Deck contracts remain supported; a new app is not permission to migrate them.

For v5, check signed GET `capabilities` under the exact workspace/app base before choosing it: `ready`, bindings, limits and features are evidence, while 503 is an unavailable/configuration error, not “not installed” or permission to switch write paths. A manager approves the exact registration and staged manifest through current APIs. Current schema approval is a concrete contract, distinct from future signed publisher/version-upgrade tooling.

V5 row writes use `client_mutation_id` and `expected_row_version`; POST/PATCH/DELETE use `tables/{table}/rows/{key}`. POST `tables/{table}/query` and POST `sync` have their own bounded envelopes and opaque actor/app-bound cursors. Preserve decimal-string versions. On stale CAS, reconcile the visible current row rather than overwrite. On sync `access_changed`, restart with the documented cache discard. Native-v1 instead requires one generation across all snapshot pages and tables; `snapshot_changed` means discard the partial snapshot. Never mix cursor families.

Org-data requires workspace membership, `workspace.read`, `org_data.read` and the relevant dedicated write/schema permission; agents have no default org-data authority. Record PATCH replaces complete `values` and takes `expected_revision`. Paginate `types/{typeKey}/records`; the atomic `snapshot` fails above its ceiling. Audit history is schema-admin restricted. These server-readable typed values are not evidence of client-encrypted domain validation.

## Blob lifecycle and encryption gates

Legacy storage: POST `/api/v4/storage/prepare`, upload using the returned descriptor/URL, then POST `/api/v4/storage/{objectId}/complete`. Keep the returned object ID and `content_url`; do not fabricate provider paths or store short-lived presigned URLs as durable identity. Inspect `PrepareStorageInput` and completion requirements before sending. `owner_npub` here identifies the workspace ownership partition, not the current user. Stable group UUIDs in `owner_group_id` and `access_group_ids` differ from rotating crypto `group_npub` epochs. PG workspace storage has its own permission/binding route; do not assume legacy membership grants equivalent PG access.

Choose `is_public:true` only for intended public assets. A private ACL controls fetching, not provider confidentiality. Encrypt private bytes locally with a verified supported format/key lifecycle, minimise exposed names/MIME/metadata, and decrypt/authenticate locally after authorised fetch. Generic storage does not encrypt for the app.

E1's maintained matrix currently qualifies a JS/TS local pilot for messages, documents and tasks, with encryption default off and review gates. Native iOS/Android, E1-chunk media, standalone threads, scheduled runs, cloud runtime and existing-workspace conversion remain blocked in that matrix. Vector verifiers do not prove full native client support. `src/routes/workspace-e1-guard.ts` blocks mutations outside its allowlist, including generic v5 and org-data writes in E1 workspaces. Follow current client/server capability checks and `unsupported_crypto_capability`; no automatic plaintext fallback. Binary document storage support is not generic encrypted media support.

## History and recovery

Verify the selected contract separately: v5 DELETE creates a tombstone and physical deletion is unavailable; org-data has restricted before/after audit; native-v1 documents frozen SQL/export/forward-repair gates. None establishes universal undo, restore, backup or private-key recovery. Preserve unknown compatible fields and quarantine invalid decrypted/domain rows without crashing the entire sync where possible. Report missing recovery rather than inventing a restore endpoint.

## Source map

Read the relevant row's contract and implementation when selecting or changing an integration. Recheck implementation when docs disagree; record the discrepancy and avoid claiming unverified behaviour.

- [README.md](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/README.md)
- [src/server.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/server.ts)
- [src/openapi.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/openapi.ts)
- [src/types.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/types.ts)
- [src/auth.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/auth.ts)
- [docs/nstack-services.md](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/docs/nstack-services.md)
- [docs/contract/app-data-v5.md](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/docs/contract/app-data-v5.md)
- [src/routes/app-data.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/routes/app-data.ts)
- [src/app-data/service.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/app-data/service.ts)
- [docs/contract/app-db-native-v1.md](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/docs/contract/app-db-native-v1.md)
- [src/routes/app-db.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/routes/app-db.ts)
- [docs/contract/app-rows-v1.md](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/docs/contract/app-rows-v1.md)
- [docs/contract/org-data-v1.md](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/docs/contract/org-data-v1.md)
- [src/routes/org-data.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/routes/org-data.ts)
- [src/services/org-data.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/services/org-data.ts)
- [docs/contract/napplet-runtime-v1.md](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/docs/contract/napplet-runtime-v1.md)
- [docs/sorage_current.md](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/docs/sorage_current.md)
- [src/routes/storage.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/routes/storage.ts)
- [src/services/storage.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/services/storage.ts)
- [docs/contract/workspace-encryption-e1.md](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/docs/contract/workspace-encryption-e1.md)
- [src/routes/workspace-e1-guard.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/routes/workspace-e1-guard.ts)
- [src/services/workspace-e1-store.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/services/workspace-e1-store.ts)
- [src/crypto/workspace-e1.ts](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/src/crypto/workspace-e1.ts)
- [SBIPS/SBIP-0008-connection-tokens-and-service-discovery.md](https://github.com/humansinstitute/nostr-stack/blob/1254a1e5d33cdc7684f57ec0612980bd26be599c/SBIPS/SBIP-0008-connection-tokens-and-service-discovery.md)
