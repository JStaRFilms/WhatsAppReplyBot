# Catch-up

Catch-up helps the owner find conversations worth checking. `no_later_reply_found` means the backend found no later reply in recorded history. It does not mean the owner owes a reply, or that WhatsApp has no reply.

## Request and data flow

Ask for `/v1/session?capabilities=1&catchUp=1` and check for `capabilities.catchUp: true`. `ApiClient.catchUp` sends an authenticated JSON POST to `/v1/reviews` for the active profile. The backend rechecks the public session and active profile after parsing the body.

Supply `clientRequestId` of 1 to 128 characters and one of these windows:

- `lookbackHours` of 5, 24, 168 or 720. The window ends at the server's `asOf`, regardless of the device clock.
- `start` inclusive and `end` exclusive in nonnegative UTC epoch milliseconds, both safe integers. The window must have positive duration, span at most 30 days and end no later than `asOf`.

Invalid input returns HTTP 422 `invalid_review_input`. A failed history read returns HTTP 503 `review_unavailable`.

`SqliteStore.catchUp` reads one snapshot of the active account using existing message and identity records. The schema is unchanged. The server stores neither the request ID nor the digest. Repeating a request reads history again. Unlike persisted assistant commands, this read creates no job, draft or audit record. It does not invoke models, sync WhatsApp, send messages, mark chats viewed or change permissions. Legacy review and automatic reply handling are separate.

## Coverage

The digest includes `start`, `end`, `asOf` and up to 20 newest-first items, one per conversation. Each item contains only conversation and message IDs, the inbound timestamp and the reason. Candidates require verified contact-written inbound text without media. The reader checks outbound activity through `asOf`, even after the selected window. A reaction alone does not count as a reply. Ambiguous reply order can suppress a candidate.

`excludedActivity` counts distinct recorded transport events per excluded or never-reply conversation in the scanned window. It includes both directions and reveals no source IDs for those conversations. It is not an unread count.

`incompleteHistory` is always true because local history can have gaps. The reader checks at most 500 window rows and a separate shared budget of 500 activity rows, plus lookahead. `partial` flags limits or uncertainty such as conflicting sources, unresolved identities or tied reply times. Counts and items can be incomplete. An empty digest does not establish that every conversation has a reply.
