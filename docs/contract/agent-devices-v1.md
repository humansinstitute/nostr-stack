# Agent device registration v1

NStack records which device identity hosts each agent in a workspace. A human
workspace manager authorizes every registration. The agent key and the device
key each sign the exact registration statement, so neither can be enrolled
without its own consent. An agent has at most one active device per workspace.
Moving it to another device requires an explicit transfer. That transfer
revokes the old device in the same transaction.

A registration **grants no access**. Membership and permission grants are
unchanged. Routine and execution devices (`execution-v1.md`, `/execution/devices`)
and user workspace session keys are also unchanged. Agents keep acting with
their own keys exactly as before, and legacy clients that never register a
device are unaffected. A registration is an authoritative, verifiable record
of placement. Clients such as Ambulando CLI and Desktop use it to bind an agent
to a machine and to refuse a stale machine.

## Identities

| Identity | Signs | Rule |
|---|---|---|
| Human manager | NIP-98 for challenge, register, transfer, revoke | Human actor and workspace member holding `workspace.manage`. Their own delegated workspace session key resolves to them. Agents, apps and services are refused (`human_owner_required`). |
| Agent | `agent_proof`, `/self` NIP-98 | Actor kind `agent` and current workspace member. Must sign directly; a delegated key is never accepted. |
| Device | `device_proof`, `/attest` NIP-98 | Independent key. It must not be any actor npub, a historic actor npub (`actor_identity_history`) or a user workspace session key. It must also differ from the agent key. The same device key may also be a routine/execution device. |

## Routes

Base: `/api/v4/flightdeck-pg/workspaces/{workspaceId}/agent-devices`.

Every mutation uses a strict NIP-98 kind 27235 event. It needs exact `u` and
`method` tags, a `payload` tag holding the sha256 of the exact body bytes, and
an age of at most 60 s. Errors are `{error, code, message, fields?}`.

| Method and path | Signer | Body | Success |
|---|---|---|---|
| `POST /challenge` | manager | `{}` | 201 `{nonce, expires_at, tower_service_npub, workspace_id}` |
| `POST /` | manager | `{action:"register", agent_npub, device_npub, device_name, nonce, agent_proof, device_proof}` | 201 `{agent_device}` |
| `POST /{registrationId}/transfer` | manager | `{device_npub, device_name, nonce, agent_proof, device_proof}` | 201 `{agent_device, previous}` |
| `POST /{registrationId}/revoke` | manager | `{}` | 200 `{agent_device}` |
| `GET /?agent_npub=&include_revoked=true` | member with `workspace.read` | none | 200 `{agent_devices:[...]}`; newest first, at most 500 |
| `GET /attest?agent_npub=` | device key, directly | none | 200 `{agent_device}`, else neutral 404 `unavailable` |
| `GET /self` | agent key, directly | none | 200 `{agent_device \| null}`, 404 `unavailable` if not an agent member |

The nonce is 32 random bytes as hex. It is single use, valid for 120 s and
bound to the workspace and the issuing manager. A failed request rolls back, so
it does not consume the nonce.

`device_name` is 1-80 characters, trimmed, with no control or format characters.
Unknown body fields are rejected with 400.

`agent_device`:

```json
{"id":"uuid","workspace_id":"uuid","agent_actor_id":"uuid","agent_npub":"npub1…","device_npub":"npub1…",
 "device_name":"Pete's MacBook Air","status":"active|revoked","registered_by_actor_id":"uuid",
 "registered_at":"…","previous_registration_id":"uuid|null","revoked_at":"…|null",
 "revoked_by_actor_id":"uuid|null","revoke_reason":"revoked|transferred|null","superseded_by":"uuid|null"}
```

## Proofs

`agent_proof` and `device_proof` are complete signed Nostr events with exactly
these fields: `id, pubkey, kind, created_at, tags, content, sig`. Each must
have:

- `kind` 27236 and `tags` `[]`;
- `created_at` within 60 s of the server clock;
- `pubkey` equal to the hex key of the agent or device, respectively;
- `content` equal to the lowercase hex `sha256` of the UTF-8 bytes of `JSON.stringify(statement)`.

The statement is:

```text
["nstack.agent-device.v1", role, tower_service_npub, workspace_id, action,
 agent_npub, device_npub, device_name, nonce, previous_registration_id]
```

- `role` is `"agent"` or `"device"`, so one signature cannot serve as the other.
- `action` is `"register"` or `"transfer"`.
- `previous_registration_id` is `null` for register and the path `registrationId`
  for transfer.
- `tower_service_npub` and `workspace_id` are the values returned by the challenge.

Because the nonce is in the statement, a proof is valid for one request only.
Each proof event id is also unique in storage.

## Rules

- **One active device per agent per workspace.** This is enforced by a partial
  unique index. Registering while one is active returns `409 active_device_exists`.
- **Transfer.** `registrationId` must be the agent's active registration;
  otherwise the route returns `409 registration_not_active`. The old row becomes
  `revoked` with `revoke_reason "transferred"` and `superseded_by` pointing to
  the new row. The new row has `previous_registration_id` set. Both happen in
  one transaction under the agent's membership lock. The old device does not
  sign, so a lost machine can be replaced. Transferring to the same device
  returns `409 same_device`.
- **Revocation** is permanent. A later registration creates a new row.
- **Old device denial.** `/attest` succeeds only when all of these hold:
  - the signer is the device of the active registration;
  - the agent is still a member with actor kind `agent`;
  - the agent's current npub equals the registered npub.

  Revoked, transferred-away and unknown devices get the same 404, as do removed
  agents, rotated agents and delegated keys.
- **History.** Rows are immutable apart from a single revocation. They cannot
  be deleted except with the workspace or the agent actor. A database trigger
  enforces this.

## Client flow (Ambulando CLI)

1. The device generates or loads its persistent Nostr device key in its vault.
2. The owner's session calls `POST /challenge`.
3. The agent key and the device key each sign the statement locally. Neither
   private key leaves its custodian.
4. The owner's session submits `POST /` (or `/transfer`).
5. At startup, the device checks `GET /attest?agent_npub=…`. On a 404 it stops
   acting as that agent on that machine.

## Not covered

- Server-side enforcement of device placement on ordinary agent API calls. That
  would change existing grants and legacy clients, which this contract
  deliberately avoids.
- Record-sync replication of registrations; use the list route.
- E1 encrypted workspaces. The existing fail-closed E1 route guard applies.
