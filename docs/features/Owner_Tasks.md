# Private tasks

## Owner choices

The owner can turn a message they wrote or a contact sent into one or more personal tasks. This works in direct chats, including excluded and Never reply chats. Saving a task grants no AI permission. Erasing contact memory or changing reply permissions does not erase tasks.

Tasks are an in-app list, not notifications. No background job, calendar write, message, model call or automatic completion follows a save. Done items stay until deleted, subject to the same source protections as open items.

## Conversation and Review

Choose **Add task** on a verified human-written text message, write the task and optionally enter a local date and time. The editor shows the local UTC offset before Save. Skipped or repeated local times require a different time. Store an absolute instant so changing time zones changes the display, not the deadline.

Review separates open items into Overdue (due at or before server time), Upcoming and Undated. Done is separate. The owner can correct text, change or remove a deadline, complete, reopen or delete. A later WhatsApp reply is not evidence that the task is done.

## API and storage design

The mobile and desktop client requests `tasks=1` alongside `capabilities=1` at session discovery. Only show task actions when the server advertises `tasks: true`. All routes require the authenticated active profile. The server derives the account, never the request body.

- `POST /v1/tasks/source` checks the displayed message digest, canonical contact and physical message identity before returning a source version. Save checks the source again inside the write transaction.
- `POST /v1/tasks/list` reads one group at a time, up to 20 items per page. The cursor continues the same account, group and server-time boundary.
- `POST /v1/tasks` creates, updates, completes, reopens or deletes. Changes to existing items require the expected revision. A retry of an uncertain save must use the original request ID and payload. The receipt contains only the task ID, revision and deletion flag. Replaying a request cannot restore erased text.

SQLite `owner_tasks` holds the account and task IDs, canonical chat and contact, physical member, message and transport IDs, identity generation, evidence fingerprint, owner text, optional deadline, completion and creation times, and revision. The fingerprint must survive restarts. Each deletion changes an opaque account-level value in the next snapshot so Review can discard stale text without receiving task IDs or content. Do not copy message excerpts into tasks or task text into general snapshots, assistant history, prompts, draft storage, logs or request receipts.

## When a source changes

Verify the original event across mapped identities, including restrictions on aliases without their own chat row. Media, status replies, disappearing messages, ambiguous authorship, assistant-written replies and unverifiable evidence are not eligible. A reaction on ordinary text does not change who wrote it.

SQLite `outbox_transports` indexes component positions and transport IDs by account and chat without copying text. Startup indexes older sends once. SQLite triggers maintain the index on writes.

`task_source_restrictions` records the account, chat member, transport ID and sender direction of a scoped WhatsApp edit or a replay with explicit bot metadata. Preflight checks all mapped members, even if the edit arrived before the original or could not be decrypted. This marker stores no text and does not change history or AI behavior.

Erase linked items, including Done items, when the source is edited, deleted, restricted, lost or no longer attributable to the same contact. Recheck on access for changes such as expiry. Reject an old confirmation even if a reassigned chat later returns to its former contact. A reaction, receipt or AI permission change alone is not a source change.
