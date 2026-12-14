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
