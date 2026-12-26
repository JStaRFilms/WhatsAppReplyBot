# Contact insights and activity log

## Recorded messages

`GET /v1/conversations/:id/insights` requires owner authentication and the active profile headers when profiles are enabled. A missing conversation in this account returns 404. The backend reads the current verified history group once. It does not mark messages viewed, fetch media, change permissions, call a model or write data. There is no new table, migration or client screen.

Use `ContactInsights` from `@replybot/core/api`. The response contains:

- `asOf`: server time in Unix milliseconds. Today and month start at UTC midnight on the first applicable day, inclusive. All periods include occurrences through `asOf` and exclude future messages.
- `today`, `month`, `recorded`: each has `total`, `byDirection` with `inbound` and `outbound`, and `byAuthorship` with `owner_written`, `assistant_written`, `owner_edited_assistant`, `contact_written` and `unknown`. Each breakdown sums to the total. Show stored authorship after edits. Approval alone does not make an assistant message owner-written.
- `recent`: up to 20 eligible messages, newest occurrence first, with descending internal ID as the tie breaker. Each entry has only `occurredAt`, `direction`, `authorship` and `receipt`. An independently observed outbound receipt is `sent`, `delivered` or `read`. Null means inbound, missing, ambiguous or not checked. The backend checks receipts across all mapped aliases, including those without a conversation row. It skips receipt checks above 100 scoped outboxes or at eight or more mappings. Acceptance does not imply delivery, and receipt evidence does not settle uncertain sends.
- `coverage`: `recorded` means the backend checked all stored rows through `asOf`, not that WhatsApp supplied every message. `partial` means **all counts are lower bounds** and recent activity may be incomplete. Never display partial zeros as proof of no activity. The read stops after the newest 500 physical rows plus one lookahead. At eight or more alias mappings it returns partial zeros and no activity rather than evaluate incomplete restrictions.

The store merges indexed message cursors and checks all copies of each transport ID across the group. Only the earliest physical copy counts. History source checks exclude deleted, view-once, expired and conflicting records, including raw-only restrictions. Partial messages do not count. Recorded sequence components count separately. Outboxes and reaction updates add no messages. Refresh rather than caching this response because edits, expiry and alias changes can alter results.

## Separate and deferred work

Use `GET /v1/conversations/:id/ai-usage/periods` for chat usage and `GET /v1/ai-usage/periods` for account usage and limits. See [AI usage](AI_Usage.md) for tracking dates and unknown costs.

On mobile and desktop, select the chat name or avatar, then Insights. Reply rules remain the default. The sheet requests fresh counts on entry and refresh. Today, This month and Recorded filter the breakdowns and up to five recent records using server time. Partial periods with no verified records show an insufficient history notice instead of zeros. Chat AI usage stays in reply rules.

A separate contact screen and broader activity log remain deferred. There is no historical intervention count. Draft edits, manual sends, pauses, cancelled components and handover resolutions describe different actions. Agree with the owner on what counts and on retention and deletion before collecting events. Do not infer transition times from current state or duplicate message bodies, media, prompts or credentials in logs.
