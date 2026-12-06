# Draft review and daily limits

Draft mode should leave one suggestion to review, even when a chat gets busy. Once a suggestion is ready, new incoming messages mark it stale without starting another model call. The owner can refresh it, dismiss it, or reply. The existing five-second reply window still groups incoming messages before the first draft. Sending to a new contact can enable Draft mode, but the send itself doesn't generate a draft.

## Limits

- Otherme can start automatic drafts while the contact's daily count is below five. The count includes explicit draft attempts, so requesting drafts early in the day also reduces what can run in the background.
- The owner can request one draft at a time up to ten total attempts per contact per day. This doesn't change the contact's mode, resume background drafting, or send a message.
- Switching modes doesn't reset usage. The limit resets at midnight UTC. The reset doesn't queue old messages or clear a draft that is still in review.
- `OTHERME_DAILY_BACKGROUND_DRAFT_LIMIT` optionally caps background attempts across all chats on the active account. It has no default yet. It doesn't block explicit draft requests. Auto-reply with a valid send grant still uses its own limits. If it falls back to drafting, the draft limits apply.

## Client contract

`GET /v1/conversations/:id/draft-budget` returns `attempts`, `automaticLimit`, `totalLimit`, `resetsAt` as Unix milliseconds, `accountBackgroundAttempts`, and `accountBackgroundLimit`. The account limit is `null` when unset. Budget status is separate from permissions and pauses.

Use the existing `POST /v1/conversations/:id/draft` with a `requestId` for both **Draft once** and **Refresh draft**. It returns an existing fresh draft without spending another attempt. If the draft is stale, a successful refresh replaces it. A failure leaves it in review. Reuse the same request ID when retrying the same action. At the explicit limit the API returns `429 contact_draft_limit`.

A draft with `reviewHold: true` and state `stale` still occupies the review slot. The client can compare its `triggerMessageId` with the latest incoming message to distinguish new messages from other reasons a draft became stale. Ordinary approval still requires a fresh draft. Existing stale-send and dismissal actions are unchanged. Historical stale drafts aren't reopened or deleted when the service upgrades.

## Server and SQLite

The reply window and cooldown jobs both use the same draft generator as the explicit request. The generator coalesces matching in-flight requests. It reserves an attempt before transcription or generation, so a failed provider call or a result dropped because the chat changed still counts. Reusing an existing draft or a completed request doesn't charge again.

SQLite stores counters in `draft_usage`, keyed by account, UTC day, and conversation. The reservation checks and updates the counters in one write transaction. Verified aliases share the contact's allowance. The next reservation prunes older usage rows for that account. The draft's `reviewHold` lives in its existing SQLite payload. Refresh replaces the old draft in the same transaction that saves the new one.
