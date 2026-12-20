# Unified Apps reference client

This example owns its application schema. It uses existing NStack APIs without adding server routes, migrations or permissions. See [fixtures.json](fixtures.json) for synthetic cross-client vectors. These are test inputs only. A new library starts empty. The example performs no installation, publishing, blob deletion, execution or authority changes.

## R1 personal library

Use [account-private records](../../docs/contract/account-private-records.md) with direct account NIP-98, including the exact body hash for PUT. Use the native protected signer or a provider supporting NIP-44 v2 self-encryption. The in-memory secret in the test client is for ephemeral test identities. No workspace key, delegated agent, plaintext or alternate transport fallback.

* GET `/api/v4/user/private/ambulando_apps_v1`. Follow every next_after with ?after= until null. Only a complete successful read lacking library means revision "0". Never replace cached choices with an empty set on errors.
* PUT `/api/v4/user/private/ambulando_apps_v1/library` with exactly expected_revision (decimal string) and ciphertext (standard base64). The single encrypted document makes reorder and migration atomic. It occupies one of 1,024 account slots. Limit the whole serialized plaintext to 65,535 UTF-8 bytes, including removed entries. Measure actual bytes before writing. Keep oversize drafts local and surface capacity errors. Do not split, truncate or silently discard tombstones.
* Bind schema 1, canonical HTTPS service origin without trailing slash, owner npub, namespace, key, next decimal revision and a fresh UUID op_id inside the ciphertext. Match all bindings against the request and response. Reject invalid data and retain the last good copy. Preserve the pending operation ID across uncertain delivery. Re-read before retrying. Matching operation and content confirm success. On 409 or other divergence retain both versions for review and save a reconciled draft against the observed revision. Never resubmit a stale draft with a refreshed revision.
* Scope durable cache, pending operations and in-flight responses by service and account across workspace switches. Cancel and discard stale responses on identity changes. Pull at sign-in, foreground, reconnect, after writes and periodically from the beginning. No push stream exists for this primitive. Use the client sync owner and observable local store. Keep device installation state separate.

### Entry rules

Use the exact fields in fixtures.snapshot. Definition is a descriptive snapshot. Always resolve launch authorization, publisher trust and installation against the current source. IDs use kind, a colon and an immutable ref. Web and public NSite refs use the original normalized HTTPS URL (WHATWG serialization, lowercase host, omit default port, preserve path, query and fragment). Reject credentials, secret-bearing links and invalid addresses before persistence. The example checks common sensitive patterns. Legacy readers must flag unknown signed or private links for review. Revalidate NSite aliases and publisher identity on every launch including destination overrides.

Built-ins use goals, workspace-report or daily-metrics. Files use workspaceUUID/fileUUID. Napplets and WApps use workspaceUUID/stableSourceID. Check current membership and source ACLs on every access. Keep an unavailable personal reference inactive for launch when access is lost. Never copy credentials, private file content or installation grants into a definition.

Missing overrides inherit. Empty description is explicit. A null thumbnail_url clears even a publisher thumbnail. Only web and NSite allow HTTPS destination overrides. Preserve order and overrides on approved definition updates. Sort each visible state by nonnegative integer order then UTF-8 ID bytes. Archive and restore change only state. Removal keeps a removed tombstone outside both lists. Only explicit Add revives it. Preserve the underlying site, files, blobs, grants, installations and app data.

### Migration

Normalize legacy records locally to {intent, entry, privateSite?, verifiedPrivateFile?}. Keep their original data until confirmed. Only explicit actions qualify. Convert prior thumbnail-hide flags to null. Never infer choice from availability, installation, workspace membership or a prechecked toggle. Ignore generated agent and default rows. A deliberately added agent URL is an ordinary web link. Match the stable identity before applying a changed destination. Route ambiguous original IDs, competing customizations, unverifiable private sites and installed runtime napplets to local review. Private sites need stable file identity and preserved private verification. Repeated identical candidates collapse. Existing remote tombstones win. Save only changed entries and preserve review items separately. See migrate, choose, change and ordered in library.mjs.

## R2 workspace offers

Use [org-data v1](../../docs/contract/org-data-v1.md) only where supported. Org-data is server-readable. Publish only shareable metadata. E1 mutation restrictions still apply. Require the exact workspace app header, membership, workspace.read and org_data.read. Curation requires org_data.write and org_data.schema. Check effective grants including inherited People access. Losing a direct grant can leave a valid group grant.

1. GET catalogue on the authorized workspace. An authorized curator may explicitly POST types with fixtures.offerType. Reject schema or access drift. Never bootstrap unrelated types.
2. GET types/ambulando_app_offers_v1/records through all cursor pages. Validate workspace, type and definitions. Reject duplicate IDs. Reauthorize before Add and evict discovery data on revocation.
3. POST fixtures.offer to create. PATCH the record with complete values and numeric expected_revision. DELETE with expected_revision withdraws only the offer. Re-read on conflict. The definition field is a JSON string up to 10,000 UTF-16 code units.
4. Only an explicit personal choice enters R1. No permission, trust, installation or update is implied by an offer. Withdrawal does not remove personal records.

## R3 reviewed GitHub releases

The bundled catalogue is empty. Its exact SHA-256 is
`4d40c29976b0ea0e488ae9c002aaf22f867f31e9d6b9a3e8e535979d7300df4c`.
Distribute a new trusted pin independently through a reviewed client release. Never accept a digest supplied by the downloaded catalogue or an offer. Review publisher, source, exact commit, functionality, capabilities, compatibility and artifact bytes before approving each version. Never reassign a released version to different bytes.

Each schema 1 releases item contains definition, commit (40 lowercase hex), path, sha256 (64 lowercase hex) and platforms (supported client identifiers). GitHub ref is lowercase owner/repo/app, publisher is owner and version is major.minor.patch. Use the same verification directly or via an offer. Match the entire approved definition. Require explicit consent for each Add or update. Reject every nonempty permission request in this profile. Fetch only the pinned raw GitHub path with redirects and credentials disabled. Verify the digest again on cached bytes before launch.

The initial profile accepts a single UTF-8 .html document up to 512 KiB with only the inert, attribute-free tags listed in staticDocument. The host must sandbox it with no privileges, network, navigation, scripting, storage or native bridge. Disable launch where these safeguards cannot be enforced. The reference returns verified bytes only. Keep the previous verified installation and overrides on failure.

## Validation

From the repository root, point both variables at an isolated disposable loopback PostgreSQL cluster with database creation rights, using a port other than 5432. Run separately because the suites set process-wide database handles.

```sh
UNIFIED_TEST_PORT=56317 bun --env-file=.env.example test ./examples/unified-apps/contract.test.mjs
ORG_DATA_TEST_PORT=56317 bun --env-file=.env.example test ./tests/org-data.test.ts
```

The private-record test uses temporary tables and real signed Hono requests. The org-data suite creates and drops a test database. Release HTTP responses are fixtures. No client build, activation or marketplace approval is performed.
