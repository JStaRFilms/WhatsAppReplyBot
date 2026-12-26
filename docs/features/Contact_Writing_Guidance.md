# Contact writing guidance

The owner can save private writing instructions for one direct chat and separately allow their use in replies. Guidance is independent of contact memory, summaries and account writing preferences. Saving does not call a model. Only opted-in replies send the saved instructions to the configured model provider.

## Owner API

Use the existing bearer token and active profile headers for `/v1/conversations/:id/writing-guidance?contactId=<displayed-contact-id>`. A mismatch returns 409, including on replay. Both methods require account model consent and an eligible direct chat. A verified WhatsApp alias can read the canonical chat. Writes require the canonical ID. Exclusion or Never reply on any member blocks access. Manual control and quiet hours still allow editing.

- GET returns `{text, revision, replyEnabled}`. The initial state is empty text, revision 0 and use off.
- POST requires exactly `{text, expectedRevision, replyEnabled, requestId}` and returns the current GET shape. Use the revision last read and a fresh request ID for each change. Text accepts up to 1,000 Unicode code points and 2,000 UTF-8 bytes under the same plain text rules as account instructions. Enabling requires nonblank text. To clear, send empty text with `replyEnabled: false`.

Invalid input returns 422. A stale revision or reused request ID with different input returns 409. `Workflow.request` serializes writes in a SQLite `BEGIN IMMEDIATE` transaction. It saves the payload hash and revision receipt, never the guidance text. An exact retry reads current authorized state without repeating the change. The text stays out of snapshots and logs.

## Contact editor

Clients request `writingGuidance=1` during capability discovery. The reply-rules sheet offers Writing guidance only for supported contacts. Saving text and allowing its use are separate actions. Turning use off retains the text. Clearing requires confirmation. Within the running app, an unconfirmed change stays flagged across reconnects to the same service, profile revision and contact. Reload checks the revision without resubmitting. Explicitly turning use off can block a delayed opt-in.

## Storage and retention

`contact_writing_guidance` uses the account and physical conversation IDs as its composite primary and foreign key. Only the canonical row holds text and the `reply_enabled` flag. `revision` protects owner edits. Policy and identity changes advance it even when no record existed, so delayed first saves cannot restore use. Existing accounts start without guidance regardless of other permissions.

Suspension, profile switching, account consent loss, exclusion and Never reply turn use off but retain the text. Restoring access never enables it. A verified join retains only canonical text, disables use and advances both identities' fences. Reassigning a contact erases the canonical text. Clearing or erasing preserves the counters.

## Reply generation and delivery

`store.guidance.generation(accountId, canonicalId)` reads a durable integer, initially zero. Enabling, changing enabled text, disabling, joining or reassigning advances it. Disabled edits and identical saves do not. Effective owner changes invalidate current AI work while preserving owner messages.

For an eligible remote reply, the backend adds the canonical chat's enabled text as JSON in the system message. Contact tone and wording take priority over general style defaults. They cannot change identity, hard boundaries, permissions or send policy. Guidance counts toward the 32,000-byte input limit during context selection, compaction planning and final request serialization. If mandatory input cannot fit, generation stops rather than shortening the instructions. The backend does not add guidance to summary or transcription requests, examples or snapshots.

Drafts and AI-derived outbox records store the generation in their SQLite JSON payloads, even when use is off. Older records without a marker count as generation zero. The backend checks it before reusing work, around provider calls, at draft commit, on edit or approval, and before each queued component. Send stale takes manual control but retains the draft's generation. Changes cannot recall an accepted or in-flight send and do not retry an uncertain one. Text the owner writes independently remains eligible.
