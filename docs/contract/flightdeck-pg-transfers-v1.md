# Flight Deck PG channel transfers

Use the existing NIP-98 authentication and payload hashing rules. The base path B is
`/api/v4/flightdeck-pg/workspaces/{workspaceId}/channels/{channelId}/objects`.
The server checks workspace membership and current channel or File write permission on upload operations.
Encrypted workspaces cannot use this protocol. Never retry encrypted content as plaintext.

| Request relative to B | Operation |
| --- | --- |
| GET /capabilities | Find `app-resource-multipart.v1` version 1 in `features`. Require `ready` and honor `part_bytes`, `max_bytes`, `url_seconds` and `session_seconds`. |
| POST /multipart | Send a stable UUID `client_mutation_id`, `file_name`, `content_type`, `size_bytes` and `sha256_hex`. Send null for unknown length or digest. Retry with the identical body. |
| GET /multipart/{objectId} | Reconcile uploaded parts before resuming. |
| POST /multipart/{objectId}/parts | Send one-based `part_number`, `size_bytes` and `sha256_hex`. PUT exactly the part bytes to the returned `url` with the returned `headers` and no NIP-98 authorization. Repeat the POST to renew the same part. |
| POST /multipart/{objectId}/complete | Send final `size_bytes` and `sha256_hex`. Repeat the same request after a lost response or while verifying. |
| DELETE /multipart/{objectId} | Abort without a body. |
| GET /{objectId} | Read a linked object with the current channel ACL. Optional single byte range, including open-ended and suffix ranges. |

SHA-256 values in JSON are lowercase hex. The signed PUT checksum header uses base64.
Use full parts except the final part. For unknown sizes, sign in sequence. A short part ends the stream.
Treat signed URLs as private and temporary.

Session responses include `object_id`, `state`, `part_bytes`, `max_bytes`, `size_bytes`,
`sha256_hex`, `expires_at`, `completed_at` and `parts`. Only a GET in the uploading
state gives the authoritative part list, with part number, byte count and digest.
States are uploading, verifying, completed, aborted, expired and failed.

Only completed objects can be attached. The uploader supplies the returned UUID as
`metadata.attachments[].storage_object_id` on a message or `storage_object_id` on a
File create or replacement version in the bound channel. Existing message signatures
and File base version checks still apply. Linking checks stored size and provider ETag.
Completion alone grants no channel read access.

The private v4 storage content endpoint also supports linked channel transfers.
Multipart File object and version endpoints stream binary bytes, with a SHA-256
ETag and version ID. Legacy File object responses retain their existing JSON format.
Use the version endpoint for historical versions. Expect 206 for a valid range,
416 for an invalid range and 304 for a matching If-None-Match.

## Audio notes

Upload with a lowercase audio MIME type such as `audio/mp4` without parameters.
Once completed, the uploader posts to
`/api/v4/flightdeck-pg/workspaces/{workspaceId}/channels/{channelId}/audio-notes`
with `storage_object_id`, matching `mime_type` and exact `size_bytes`. Omit
`media_encryption`. The server compares the declared type and verified length
with the persisted note. It does not decode the audio. Publication requires
`audio_note.write` or `channel.write`. Keep existing thread, recording metadata,
transcript fields and duplicate recovery. A second publication returns 409.

For a multipart note, GET the returned `audio_note.media.route` or B/{objectId}
with NIP-98 and current `audio_note.read` or `channel.read` authority. Both
stream binary data. A matching SHA-256 ETag in If-None-Match returns 304.
If-Range with a stale ETag returns the full stream. Sign each seek request.
Legacy notes, including legacy encrypted media, retain the base64 JSON response
on the note media route. E1 workspaces do not support this multipart flow.
