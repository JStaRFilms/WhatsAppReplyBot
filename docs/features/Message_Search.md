# Owner message search

Search is a manual history tool, separate from the assistant and the inbox name filter. The owner can search the current WhatsApp profile from Chats or limit a search to one conversation. AI exclusions do not hide messages from the owner. Search grants no model access.

## What matches

Match literal text without regard to case. Include stored incoming and sent messages, including AI-written replies, and preserve the recorded authorship. Never search drafts, pending sends, quotes as separate evidence, summaries, memories, attachments, captions, transcripts, reactions, status replies or disappearing messages. Omit deleted, view-once, incomplete, conflicting or unverifiable sources. Deduplicate only across verified identities within the active account. Stored history may be incomplete.

## Requests and storage

Clients request `/v1/session?capabilities=1&messageSearch=1` to discover `messageSearch: true`. History paging has its own capability. Both endpoints require owner authentication and the active profile. They use read-only POSTs with JSON bodies so queries stay out of URLs. Never log or persist queries, snippets or search results. No model, media, WhatsApp sync, typing or viewed requests are part of search.

- `/v1/message-search` accepts `query`, optional `conversationId` and optional `cursor`. Return up to 20 newest-first hits with short excerpts, source identity, direction, authorship and time. A continuation can exist even if no hit was found in the rows scanned. Report incomplete coverage separately.
- `/v1/message-search/open` accepts the canonical conversation ID, physical member ID, message ID, source epoch and opaque source version. Recheck the exact source against current SQLite evidence and return a fresh history window. If the source changed or became unavailable, do not substitute a nearby message.

The server trims the query and accepts 1 to 128 Unicode code points, up to 512 UTF-8 bytes. Matching uses Unicode case-insensitive literal text. A snippet contains at most 240 code points. Invalid requests and cursors return `invalid_search_input` or `invalid_search_cursor` with HTTP 422. A stale open returns `search_source_changed` with HTTP 409. Storage failures return `search_unavailable` with HTTP 503.

Each search reads a SQLite snapshot. `message_search_time` indexes account, message time and ID. `message_search_fence` indexes account with SQLite's implicit row ID. Selected chats merge `message_paging` branches for the canonical chat and up to seven verified aliases. Each branch seeks remaining IDs at the cursor time before seeking older times. Search checks at most 500 physical rows plus lookahead, even when nothing matches. `partial` flags gaps such as unverifiable membership or conflicting copies on the current page. Clients should retain that warning across pages. A completed scan covers only stored history.

`message_search_epochs` stores one invalidation counter per account. Edits, deletions, raw restrictions, duplicate events and membership changes invalidate cursors. Ordinary inserts stay outside the original row fence. Raw replacements preserve a prior search restriction in `wa_messages.payload.historySearchRestricted`. No table or index stores query text or copies message bodies. The server signs cursors and source versions with a process-local key. Restarting the service requires a new search.

Open checks the physical representative, current copies, raw evidence, contact identities, membership and group source epoch again. It returns up to 24 earlier and 24 later history messages around the exact source, with ordinary history paging cursors. This bounded read does not load outbox receipts or initiate viewed tracking.

## Interaction

Search opens over the inbox and conversation on desktop and over the active screen on Android. Submit explicitly. Keep the query and hits in memory only. Discard stale responses and clear private state on dismissal, backgrounding and session changes. Opening a result is a separate action. Keep the cover in place until the requested message is positioned. For a different chat, the client tags each push with a random `nav` ID and clears it after reveal. Cancelled IDs stay in memory until the account session ends so a delayed push returns without affecting ordinary visits to the same chat. Never load the latest chat as a fallback. Only after the source is visible may ordinary local viewed tracking resume. An old window must not clear newer unread messages.
