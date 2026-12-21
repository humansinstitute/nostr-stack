# Ambulando v7 agent editing

The existing Ambulando manifest stays installed. For the workspace app, the
current Chief of Staff may read the workspace owner's agent_machines,
agent_status and agent_editions and submit agent_editions. Owners retain
their own access. The machine still controls its drafting opt-in and the
owner reviews the proposal. An edition alone never authorizes execution.
The agent_grants table remains available for routine_trigger_consents.
No routine or execution authority follows from designation.

NStack resolves the unique active assignment channel and File in the
workspace. It verifies the current version, storage digest, envelope,
workspace, app, owner and assigned member identity. Channel, File and
version authors must still be the owner or have workspace.manage.
File mutations and delegation checks coordinate through a workspace
transaction lock. The App Data role gains no File privileges.
The sync access fingerprint includes the effective assignment version.
Clients must discard their projection and resnapshot on access_changed,
including the first sync with a pre-upgrade v7 cursor.

## Rolling out the server

Use a single cutover after draining old writers. Older processes ignore
the designation lock and still authorize legacy grants. Verify all API
instances serve the intended revision and use the same database for
platform and App Data connections. This change requires no schema install
or grant edits. Review any other pending release migrations separately.

Check health and use read-only requests to compare owner, designated
agent and ordinary member machine visibility. Check that earlier cursors
reset and routine visibility is unchanged. Exercise draft submission,
reassignment and revocation only on disposable fixtures. If verification
fails, suspend delegated traffic before rollback because the previous
server restores grant-based access.

## Delegated writes

The assignment channel needs one active principal with channel.read,
file.read and file.write together. Every file.write, channel.manage or
channel.grants.manage principal must be a manager or a system group with
nonempty, manager-only effective membership, including nested groups.
Revoked grants count toward neither access nor disqualification.

For a delegated create, the server checks revision one, empty base, a new
owner-scoped agent ID and exactly one live owner-authored machine row
for the binding with a matching payload and offered set to true. An edit
instead requires a stored non-backup base for that owner, agent, workspace
and binding, and the next revision number. This permits editing after the
owner disables creation. The check does not resolve competing branches.
Owner writes bypass both delegation checks. The v7 payloads are JSON.
An opaque assignment cannot establish delegation.
