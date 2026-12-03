# Existing source messages and canonical conversations

The existing channel thread creation operation can atomically adopt an existing, threadless plaintext message as its source. This closes a consistency gap for conversation clients and automated reporting tools that have retained a standalone channel message. It preserves the original message ID, author, body, attachments, mention metadata and signed instruction provenance. It introduces no new table, enum or endpoint and leaves the legacy source-reference operation unchanged.

Clients must discover `pg_thread_source_adoption_v1` in the top-level `capabilities` array of authenticated `GET /api/v4/flightdeck-pg/service` or `GET /api/v4/flightdeck-pg/workspaces/:workspaceId/descriptor` **before writing**. Older servers ignore the opt-in fields and could otherwise create an empty source-reference thread. Absence is an unsupported capability; do not try the mutation and infer support from its response.

Send the existing operation:

```json
{
  "title": "Conversation title",
  "source_message_id": "<existing-message-uuid>",
  "adopt_source_message": true,
  "source_row_version": 2
}
```

The route remains `POST /api/v4/flightdeck-pg/workspaces/:workspaceId/channels/:channelId/threads`. Normal membership and `channel.write` authorization apply, including a fresh check inside the transaction. The source must be active in that exact workspace and channel. A source row lock serializes adoption attempts; a stale revision returns `409 stale_row_version` without creating a thread. A single existing non-branch source-reference thread is reused with its identity and title intact; ambiguous or branch references are refused. Archived source references return `409 source_thread_unavailable` without changing the active source; restore that conversation before adoption. An existing reply is never moved or reparented.

A successful `201` returns `thread`, the newly routed `message`, `outbox`, `message_outbox`, `view_state_outbox`, and the audit for `thread.source_adopt`. The source revision increases once. Message/thread sync events and thread activity are transactional; no message-created event or new instruction is fabricated. Concurrent adoption and lost-response retries return `200`, the same canonical thread/source, and `idempotent_replay: true`, without new events or another revision. A retry does not overwrite a subsequently edited title or message body.

Original signed content remains historical author provenance; routing adoption is a separate audited action by the authorized channel writer. It does not fabricate a new author signature. E1 source messages are refused with `409 encrypted_source_adoption_unsupported` because their signed encrypted routing cannot be changed through this operation.

Source validation uses signed HTTP requests against an in-process source app and a task-owned disposable PostgreSQL instance. Live service activation and smoke checks require a separately authorized platform rollout; source presence does not establish availability.
