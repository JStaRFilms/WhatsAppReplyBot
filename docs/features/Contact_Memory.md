# Contact memory

The owner can save a proposed fact or preference from a direct chat and review it later. The service never extracts facts automatically. Saving memory does not authorize sharing it. A separate per-contact permission lets the reply model use confirmed entries. Memories stay out of summary requests and writing profiles and cannot grant send permission. On mobile and desktop, open the chat's reply rules and select **Contact memory**. Enable memory, then choose **Add from chat** to pick one loaded text message. Review the text and choose Fact or Preference before saving a proposal. Each entry links back to its source messages. Correcting a proposal leaves it pending. Reject removes it immediately. Delete and turning off memory ask for confirmation.

Memory in AI replies starts off. To share confirmed memories for this contact, choose **Use memories in replies**, then **Allow memories in replies**. Choose **Stop using memories in replies** to revoke permission without deleting anything. **Turn off memory** revokes permission and erases saved entries after confirmation.

The sheet reads the current collection when opened and keeps edits in component state only. It submits the displayed revision with each action. If the service cannot verify a change, reload before deciding whether to try again. Closing the sheet or switching chats or accounts discards unsaved edits.

## Owner API

Use the existing bearer token and active profile headers. Both routes require account model consent. A direct contact also needs its own memory opt-in, off by default. Verified WhatsApp aliases can read the canonical conversation. Send writes to its canonical ID. Unknown contacts, unverified LIDs, groups, excluded chats and never-reply chats cannot use memory. Manual control and quiet hours pause replies but still allow the owner to inspect and erase memory.

`GET /v1/conversations/:id/memories` returns `{ consent, revision, memories }`. Each entry has `id`, `kind`, `text`, `sourceIds`, `status` and `updatedAt` in milliseconds. Use the source message IDs to inspect the evidence in chat history.

For a reply permission control, append `?replyConsent=1` to **both** GET and POST. Parse the response with `ContactMemoriesWithReplyConsent` from `@replybot/core/api`. It adds `replyConsent: boolean` to the collection. Without the query parameter, both routes keep the original strict response shape. A missing field means the server does not report this permission. Do not infer it from `consent` or confirmation status.

`POST` to the same URL returns the current collection. Send a unique `requestId`, the collection's `expectedRevision` and one action:

| action | Additional fields | Effect |
| --- | --- | --- |
| `consent` | `consent`: boolean | Enable memory or erase all entries and disable it. |
| `reply_consent` | `consent`: boolean | Allow or stop use of confirmed entries in AI replies. Requires memory consent. Turning this off keeps saved entries. |
| `propose` | `kind`: `fact` or `preference`, `text`, `sourceIds`, `sourceVersions` | Create a `proposed` entry. |
| `correct` | `id`, `text` | Replace text without changing status or evidence. |
| `confirm` | `id` | Mark a proposal `confirmed`. |
| `reject` | `id` | Erase a proposal. |
| `delete` | `id` | Erase an entry in either state. |

Text must be nonblank plain text, at most 500 code points and 1,500 UTF-8 bytes. A contact can have 100 entries. Each proposal must cite 1 to 8 distinct, available text messages written by the contact or owner in this chat. The service checks provenance, not whether the text logically follows from the messages. No summaries or other memories can be sources.

For each source ID, send the lowercase SHA-256 hex digest of the UTF-8 bytes of `JSON.stringify([id, text, editedAt ?? null])` in the same position in `sourceVersions`. Use the original message the owner reviewed, not the proposal text. The write transaction checks each version before claiming that source. On `409 memory_source_changed`, refresh chat history and review the edited message before proposing again.

On `409 memory_revision_conflict`, read again before applying a change. For transport retries reuse the exact request. `api_requests` stores a request hash and revision, never the memory body. Replays return current state after access checks. A reused ID with different content returns `409 request_id_conflict`.

## Reply permission

For example, POST `{"action":"reply_consent","consent":true,"requestId":"enable-replies-42","expectedRevision":3}` to `/v1/conversations/:id/memories?replyConsent=1`. Use the latest collection revision and a fresh request ID. The permission covers existing and future confirmed entries in this chat, including owner corrections. Without storage consent the service returns `403 memory_consent_required`. Turning off storage, account revocation, exclusion, never-reply and reassignment reset reply permission. Existing databases start with reply permission off.

After transcript, style and summary selection, the backend rechecks evidence even for messages outside the active session. It adds at most eight recently updated confirmed entries to the existing reply request, subject to a 4,096 UTF-8 byte limit on the serialized array and the remaining request budget. Each entry contains only `kind` and `text`. The system policy treats it as untrusted background. Evidence IDs are not attached to memories. The transcript can still include the original messages and their ordinary IDs. There is no extra model call.

Changing reply permission or editing the collection while enabled invalidates in-flight replies, stales pending drafts and cancels queued AI sends. Source loss advances the source epoch, which the service rechecks before accepting generation results, approval and dispatch. A draft that used memories cannot use the stale-send override after its memory revision changes. Revocation cannot recall a request already sent or erase wording already copied into replies or drafts.

## Offline proposal checks

Automatic proposals are off. Only an internal, revision-checked setter can grant separate permission for a contact with memory enabled. There is no route, user control, background worker or provider call. Neither storage nor reply permission enables tracking. The setter checks `contact_memory.proposal_revision`. Toggling proposals advances only that revision, so queued replies stay valid. Storage consent changes, reassignment and alias merges invalidate pending proposal decisions, even before the first opt-in.

After opt-in, `memory_proposal_sessions` keeps one row per account and canonical chat. It records the consent and session generations, observation time, idle deadline, ordered message IDs and decision state. Live human media extends the deadline without supplying text. A new message after an hour of inactivity replaces the previous session, even if nobody checked it. Restart does not run a check. Alias changes and memory revocation clear the permission and session.

An explicit offline check applies current automatic reply restrictions and rechecks the original sources and claims. It requires substantive contact text. Without the WhatsApp evidence reader, the check skips protobuf sources because it cannot verify their expiry. The word threshold is provisional and needs owner approval before activation. A decision clears candidate IDs and closes the generation without claiming evidence or saving a proposal. Only the caller receives the eligible IDs and evidence digest. SQLite retains no extra text or content digest for these checks.

## Storage and erasure

`Workflow` validates the request and runs `ContactMemoryStore` changes in the existing SQLite request transaction. `contact_memory` stores the collection and proposal consent revisions, separate `consent` and `reply_consent` bits and a JSON collection per account and canonical conversation. Each entry carries source fingerprints internally. The service checks every source on inspection and mutation, and rechecks on source edits, deletion and alias changes. An unavailable, conflicting, view-once, expired or changed source invalidates the entire dependent entry, even after confirmation. Time-only expiry is cleaned up on next access, not by a timer.

Exclusion, never-reply, contact reassignment and account consent revocation clear affected entries and revoke contact consent. Reassignment advances the revision even before the first opt-in or while memory is off, so an old Enable request cannot grant consent for a new contact. Profile suspension uses the account revocation path. Re-enabling does not restore text. `memory_source_claims` retains only account, conversation and a digest of each claimed transport ID. A message can support one proposal for its lifetime, even after rejection or deletion. This prevents reusing the same evidence under another alias or in a different combination. It does not detect equivalent statements in new messages.

Erasure removes the current record, not the underlying chat messages. There is no memory version archive or summary backfill. Restoring an older database backup can roll back erasure and suppression. This implementation does not rewrite backups or guarantee physical disk erasure.
