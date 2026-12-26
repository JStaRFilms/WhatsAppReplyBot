# Owner message search

Build plan. Search is a manual history tool, separate from the assistant and the inbox name filter. The owner can search the current WhatsApp profile from Chats or limit a search to one conversation. AI exclusions do not hide messages from the owner. Search grants no model access.

## What matches

Match literal text without regard to case. Include stored incoming and sent messages, including AI-written replies, and preserve the recorded authorship. Never search drafts, pending sends, quotes as separate evidence, summaries, memories, attachments, captions, transcripts, reactions, status replies or disappearing messages. Omit deleted, view-once, incomplete, conflicting or unverifiable sources. Deduplicate only across verified identities within the active account. Stored history may be incomplete.

## Requests and storage

Clients negotiate `messageSearch=1` alongside history paging. Both endpoints require owner authentication and the active profile. They use read-only POSTs with JSON bodies so queries stay out of URLs. Never log or persist queries, snippets or search results. No model, media, WhatsApp sync, typing or viewed requests are part of search.

- `/v1/message-search` accepts `query`, optional `conversationId` and optional `cursor`. Return up to 20 newest-first hits with short excerpts, source identity, direction, authorship and time. A continuation can exist even if no hit was found in the rows scanned. Report incomplete coverage separately.
- `/v1/message-search/open` accepts the canonical conversation ID, physical member ID, message ID, source epoch and opaque source version. Recheck the exact source against current SQLite evidence and return a fresh history window. If the source changed or became unavailable, do not substitute a nearby message.

Use the existing profile database and history evidence. Do not copy message bodies into a search table or external index.

## Interaction

Search opens over the inbox and conversation on desktop and over the active screen on Android. Submit explicitly. Keep the query and hits in memory only. Discard stale responses and clear private state on dismissal, backgrounding and session changes. Opening a result is a separate action. Keep the cover in place until the requested message is positioned. Never load the latest chat as a fallback. Only after the source is visible may ordinary local viewed tracking resume. An old window must not clear newer unread messages.
