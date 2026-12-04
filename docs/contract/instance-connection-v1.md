# NStack instance connection v1

Frozen additive contract. Identifies a backend before workspace selection. It grants
no identity, membership, workspace access or app/schema approval. Independent
consumers include Android, Mac and the thin JS consumer in the tests. Existing
workspace-v3 and installation identity-proof remain unchanged.

## Wire bytes

`nstack:instance:v1:` followed by unpadded canonical base64url of UTF-8 JSON of a
signed Nostr event. Maximum **2200 bytes for the entire code** (also the QR limit).
No whitespace, BOM, duplicate keys, unknown fields, noncanonical encoding or
invalid UTF-8. JSON strings use standard JSON.stringify escaping, no ASCII-only
escaping or Unicode normalization. Object keys have exactly the following order:

Event: `kind,created_at,tags,content,pubkey,id,sig`. Kind **30383**, integer
nonnegative created_at (seconds), exact tags
`[["d","nstack-instance-connection-v1"]]`. No expiry on this locator; reject a
timestamp more than 300 seconds in the future. Verify NIP-01 ID/signature and
require pubkey encoded as canonical lowercase checksummed npub = service_npub.

Content is a JSON **string**, serializing keys in this exact order:

```json
{"type":"nstack-instance","version":1,"service_npub":"npub1…","transports":{"fips":{"peer_npub":"npub1…","host":"npub1….fips","port":43111},"https":{"url":"https://nstack.example"}},"policy":{"preferred":"fips","fallback":"none"}}
```

`transports` has `fips` then `https`, omitting absent transports. At least one is
required. FIPS keys: `peer_npub,host,port`; peer is canonical npub, host is exactly
`<peer_npub>.fips`, port integer 1–65535. HTTPS keys: `url`; strict canonical HTTPS
origin only, no credentials/path/query/fragment/trailing slash/default-port alias.
International hostnames use the URL-standard ASCII/punycode origin. No arbitrary
Unicode name field is permitted. policy keys: `preferred,fallback`; preferred is
`fips` whenever present, otherwise `https`; fallback is always `none`.

Canonical FIPS HTTP origin is `new URL("http://"+host+":"+port).origin` (port80
is omitted). Clients retain explicit chosen transport and pinned peer; failure,
denial or mismatched identity never silently switches transport/backend/workspace.
QR encodes exactly the copied code, error correction M, quiet margin4. PNGs and
independently signed events/code/proof vectors (including canonical port80) live in
`tests/fixtures/instance-connection-v1/`; the generator imports no production codec.

## Public endpoint and readiness

GET `/api/v4/installation/connection-envelope`, unauthenticated, no workspace.
Cache-Control no-store. 200 JSON `{version:1,envelope,qr:{available:true,png_data_url},status}`.
Nothing usable: 409 `{error:"instance_connection_unavailable",status}`. No code or
QR when unavailable. Signing/encoding failure:503 safe generic error, no secrets.
Status: `fips:{state:"locally_ready"|"unavailable",message}`, HTTPS
`{state:"configured"|"unavailable",message}`, `remote_reachability:"not_verified"`.
Use only current runtime operator settings; never pending desired settings,
request Host, browser origin or arbitrary service descriptors. FIPS requires a
successful dedicated ingress bind matching current config. Host-managed setups
also require host-status heartbeat age 0–15000ms, state ready, matching peer and
mesh address, ingress listening. Manual ingress needs no helper. Valid HTTPS can
stand alone when FIPS unavailable; explain this explicitly. Local readiness is
not end-to-end reachability.

## Mandatory fresh selected-route proof

Before attaching/persisting, choose the route explicitly (initial preference above),
create a cryptographically random 32-byte lowercase hex nonce, and request that
route's **existing** public GET
`/api/v4/installation/identity-proof?nonce=<64hex>` without redirects or auth.
Response `{proof:<event>}` remains unchanged: kind **30384**, exact d tag
`nstack-connection-challenge-v1`, signed by locator service. Content contains
exactly `nonce,service_npub,request_url,expires_at`. Require nonce and exact original
request URL equality, signer/service match, integer created_at within now-60 to
now+5, integer expires_at >now and <=now+60, and expires_at >=created_at.
Proof is live; fixture historical proofs validate using their documented clock.
Reject bad signature/nonce/stale proof/wrong URL/service. Preserve original URL,
method and exact body bytes for subsequent NIP-98 requests through selected
transport. This route authenticates the backend only. Sign-in, authorized workspace
list/create/select, and separate app schema review follow in the client.

## Independent consumers and disposable verification

`examples/instance-connect.mjs` is a thin JS consumer with no NStack module imports.
It verifies the locator and fresh proof; callers supply an approved pinned FIPS
transport and explicitly select a mode. It performs no workspace or schema grants.

`INSTANCE_CORE_FIXTURE=1 bun test ./tests/instance-connection-core.test.ts` starts
owned loopback/Docker PostgreSQL instances and runs the actual production app,
core schema and App Data installer. It covers FIPS-only, dual selected FIPS, dual
selected HTTPS and HTTPS-only, then deletes its containers/volumes/private state.
The injected test transport preserves the logical signed URL and exact body;
it does not establish real mesh, remote HTTPS or device reachability.

Native test harnesses can run, from the NStack checkout:

```sh
INSTANCE_FIXTURE_MODE=dual INSTANCE_FIXTURE_SELECTED=https   bun tests/helpers/instance-core-runtime.ts start   <absolute-repo-path>/tmp/docs/handoffs/<unique-owned-fixture>
```

Read `ready.json` for the loopback socket and exact `signing_origin`. Public
connection-envelope and identity-proof work before binding a synthetic owner.
POST `/__fresh_core_fixture/owner` with `{owner_npub}` binds that test signer once;
then use actual signed v5 workspace and app installation APIs. The test harness
maps the selected logical origin to the loopback socket without changing signing
bytes. `INSTANCE_FIXTURE_MODE` accepts fips-only/dual/https-only, and selection
accepts only an advertised transport. Owner binding is fixture-only, never a new
production route. Use `audit` and `stop` instead of `start` with the same directory
to capture receipts and remove the owned container/volume/private material.
Each harness owns its processes, test data and cleanup; preserve other fixtures.

Source fixture validation does not replace the required manager-owned rebuilt
NStack runtime smoke after separately authorized activation.
