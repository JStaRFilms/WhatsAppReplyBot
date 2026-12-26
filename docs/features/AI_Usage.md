# AI usage

The Windows backend records OpenRouter attempts for replies, conversation summaries and voice transcription. This is separate from draft limits and the transcript cache. No client or UI change is required. Tracking starts with the first call after upgrade. Existing drafts and transcripts contribute nothing.

## Storage and counting

`SqliteStore` adds `ai_usage` to each profile database. The primary key is `account_id, call_id`, with an index on `account_id, conversation_id`. Each row stores the physical conversation ID, local UUID, start time in Unix milliseconds (`started_at`), `purpose` (`reply`, `summary` or `asr`) and requested `model`. Nullable columns hold `prompt_tokens`, `completion_tokens`, `total_tokens` and `cost_usd`. The ledger stores no keys, provider IDs, prompts, message text, audio, results or error bodies.

After local checks, the adapter inserts one row immediately before fetch. Cache hits, shared work and replayed draft requests never reach that boundary twice. A new fetch counts separately. The first usage update with any valid field wins for that local call. A crash between insert and dispatch can leave an unconfirmed attempt. Rows last for the life of the database.

The adapter reads numeric `usage.cost` and integer `usage.prompt_tokens`, `completion_tokens` and `total_tokens` independently from bounded successful HTTP responses before validating the model output. Negative or malformed fields stay unknown. A reported zero is valid. Timeouts, HTTP failures, unreadable bodies and responses discarded before parsing leave unknown costs. We do not infer ASR charges from duration or apply catalog prices. SQLite sums USD as floating point, so these totals are not invoice reconciliation.

## Owner API

`GET /v1/ai-usage` returns totals for the active account. `GET /v1/conversations/:id/ai-usage` restricts them to the chat's current same-account history group. Both use the normal bearer and profile checks. Neither accepts an account selector.

The response contains `calls`, `knownCostUsd`, `unknownCostCalls` and `byPurpose`. Each purpose with calls has the same counts and cost plus `purpose` and `reportedTokens`, the sum of available total token counts. Sums are null when no values were reported. Show the unknown count alongside any partial spend.
