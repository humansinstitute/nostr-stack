# Account-private records

Use this primitive for cross-device settings or encrypted host snapshots, edits
and acknowledgements. App Data, private app rows, org data and app storage
require workspace or registration context. Hosted identity backup is publicly
readable. Neither model fits an account-wide private mailbox.

Each request requires direct NIP-98 for the exact method and URL including
query. A resolved workspace key receives 403. The signing account alone owns
the namespace. A namespace grants no rights and does not identify a trusted
binary. Scope caches, pending writes and network responses to service and
account. Stop outstanding work on account change.

* GET `/api/v4/user/private/{namespace}` returns `{items,next_after}`.
  Start without a cursor. Append `?after={next_after}` until null. Each page
  contains at most 16 items ordered by ASCII key. Restart from the beginning
  on reconnect and periodically to discover earlier inserts and replacements.
* PUT `/api/v4/user/private/{namespace}/{key}` accepts exactly
  `{"expected_revision":"0","ciphertext":"…"}`. Sign the SHA-256 payload
  hash of the exact body within 60 seconds. Zero creates. Otherwise send the
  last observed positive decimal string. Success returns HTTP 200 and one
  item with key, ciphertext, decimal string revision and UTC updated_at.
  A 409 requires re-reading and reconciling, including after uncertain delivery.
  Compare a stable encrypted operation ID before retrying.
* Namespace and key match `^[a-z0-9][a-z0-9_-]{0,63}$`. Use opaque identifiers.
  Each signer has 1024 keys across namespaces. New keys beyond this return
  429. Reuse bounded slots. Updates remain available. No delete, history,
  push stream or atomic multi-key transaction is provided.
* Encode NIP-44 v2 self-encryption as canonical standard base64, 132–87472
  characters. Request bodies above 90000 bytes return 413. Invalid framing
  or extra fields return 400. The service sees identifiers, size, timing and
  revisions. It cannot authenticate the MAC or inspect plaintext.

Bind service, owner, namespace, key and intended next revision inside the
authenticated encrypted payload. Reject mismatches before use. Never include
credentials or permission changes. For host sync, use separate stable slots
for snapshot, pending edit and acknowledgement. The host must verify the
existing local identity, allowed profile fields, edit ID and base local version
under its local write lock. Preserve local changes on conflict. Acknowledge
only after durable local application or conflict detection. A successful PUT
alone never proves host application.

Activate through normal migration and API restart on each selected service.
Check both OpenAPI paths and exercise a signed round trip. An unavailable
route or signer must leave private edits local with no plaintext fallback.
