# Remote approval v1
Add agent_remote_events to next Ambulando manifest, preserving v7 tables. Use the exact [table definition](agent_remote_events.json) in the Ambulando namespace with its existing agent_machines and agent_grants tables. Deploy guarded server first, drain older writers. No v7 fallback.

## Signed App Data requests

NIP-98 POST `/api/v5/workspaces/{workspace_uuid}/apps/{app_npub}/tables/agent_remote_events/rows/{event_uuid}`

```json
{"client_mutation_id":"11111111-1111-4111-8111-111111111111","expected_row_version":"0","data":{"owner_id":"22222222-2222-4222-8222-222222222222","agent_id":"33333333-3333-4333-8333-333333333333","previous_id":"","revision_no":1,"action":"propose","reason":"","spec":{"machine_binding_id":"44444444-4444-4444-8444-444444444444","name":"Scout","harness":"codex","model_id":"example","instructions":"Research only","working_folder":"/Users/me/scout","folders":[{"path":"/Users/me/scout","mode":"read_only"}],"internet":"off","instructors":[]}}}
```

Owner approval with a fresh event UUID, assuming the proposal used event UUID 66666666-6666-4666-8666-666666666666.

```json
{"client_mutation_id":"55555555-5555-4555-8555-555555555555","expected_row_version":"0","data":{"owner_id":"22222222-2222-4222-8222-222222222222","agent_id":"33333333-3333-4333-8333-333333333333","previous_id":"66666666-6666-4666-8666-666666666666","revision_no":1,"action":"approve","reason":"","spec":null}}
```

POST same table /query with {} (replace /rows/{event_uuid}), paginate rows, reconstruct by previous_id (exact preceding event UUID, never timestamp). Insert returns 200 row. Retry identical bytes and mutation ID. 404 denied, 409 conflict refresh, 4xx invalid.

## Authorization and ordering

owner_id is workspace owner actor UUID. New agent UUID. Current CoS propose -> owner approve/reject/request_changes -> only request_changes allows propose revision+1. Approved waits offline until owner-signed target claim or owner revoke. claim -> provisioned or failed. All non-propose events spec null, same revision, previous_id current head. reason required request_changes/failed (500 max), provisioned reason is local agent npub. Terminal failed requires local reconciliation. Persist claim ID before sending, reconcile locally by agent_id, never replay provisioning. Owner signer represents host, local binding/opt-in/path enforcement mandatory. Server checks unique offered owner machine and current proposer designation on approve and claim. No agent execution from legacy status.

Spec required nonblank name <=80, model_id <=128, instructions <=8192, absolute working_folder <=1024 explicitly listed in folders, v7 harness/internet/folders/instructors enums and limits. No secrets.

Use canonical lowercase UUIDs. The spec limit is 32768 bytes. Folder paths must be unique absolute paths with no empty, dot or parent segments or NUL. Instructors are Nostr npubs. Review every field from the immutable proposal, including the machine binding, before signing its successor. A changed proposal contains the entire replacement spec. Reset projections on access changes as described in [designation](ambulando-agent-designation.md).

## Host recovery

The claim is the point after which revocation cannot cancel local work. Only the target should send it. All owner devices have the same signing authority. The v7 offer has no independent host signing key. A valid claim proves owner authorization and ordering, not machine identity. Claims never expire or transfer. A replayed response confirms the original event only. Fetch the chain before recovery and check for a terminal result. Use a durable local journal and serialize local creation by workspace and agent UUID, retaining the original identity across crashes. Keep credentials local. Recheck the local offer, resolved filesystem paths including symlinks, access policy, harness and model availability before provisioning. Report sanitized errors. Neither a proposal nor approval alone permits provisioning.

Install only on a guarded server using an empty new table. Never import or adopt prior events. Disable writers before rolling back to a server without enforcement. No manifest installation, client upgrade or runtime migration happens automatically.
