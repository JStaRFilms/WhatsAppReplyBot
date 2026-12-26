# AI usage

The backend records OpenRouter attempts for replies, conversation summaries and voice transcription. This is separate from draft limits and the transcript cache. Tracking starts with the first call after upgrade. Existing drafts and transcripts contribute nothing.

## Storage and counting

`SqliteStore` adds `ai_usage` to each profile database. The primary key is `account_id, call_id`, with an index on `account_id, conversation_id`. Each row stores the physical conversation ID, local UUID, start time in Unix milliseconds (`started_at`), `purpose` (`reply`, `summary` or `asr`) and requested `model`. Nullable columns hold `prompt_tokens`, `completion_tokens`, `total_tokens` and `cost_usd`. The ledger stores no keys, provider IDs, prompts, message text, audio, results or error bodies.

After local checks, the adapter inserts one row immediately before fetch. Cache hits, shared work and replayed draft requests never reach that boundary twice. A new fetch counts separately. The first usage update with any valid field wins for that local call. A crash between insert and dispatch can leave an unconfirmed attempt. Rows last for the life of the database.

The adapter reads numeric `usage.cost` and integer `usage.prompt_tokens`, `completion_tokens` and `total_tokens` independently from bounded successful HTTP responses before validating the model output. Negative or malformed fields stay unknown. A reported zero is valid. Timeouts, HTTP failures, unreadable bodies and responses discarded before parsing leave unknown costs. We do not infer ASR charges from duration or apply catalog prices. SQLite sums USD as floating point, so these totals are not invoice reconciliation.

## Owner API

`GET /v1/ai-usage` returns totals for the active account. `GET /v1/conversations/:id/ai-usage` restricts them to the chat's current same-account history group. Both use the normal bearer and profile checks. Neither accepts an account selector.

The response contains `calls`, `knownCostUsd`, `unknownCostCalls` and `byPurpose`. Each purpose with calls has the same counts and cost plus `purpose` and `reportedTokens`, the sum of available total token counts. Sums are null when no values were reported. Show the unknown count alongside any partial spend.

## Dashboard

On mobile and desktop, choose **Show usage** in account settings or the chat permission sheet. The panel loads all three periods on demand. Select a period under **Calls by purpose** to change the breakdown. Dates follow the service's UTC clock. Switching profiles closes the results and clears edits.

Only account settings can change limits. Enter USD amounts or choose **Disable warning** or **Disable stop**, then **Save limits**. Clearing a field does not disable a limit. Saving reloads usage. **Refresh usage** discards edits and checks whether pending costs have arrived. Neither action requests a draft or retries a blocked call.

## Monthly spending controls

The original GET responses stay unchanged. These routes use the same owner authentication and active profile. They never call a model.

- `GET /v1/ai-usage/periods` returns `today`, `month` and `lifetime`, each in the original totals format. It includes `dayStart`, `dayEnd`, `monthStart` and `monthEnd` in Unix milliseconds. UTC calendar periods include the start and exclude the end. Calls count by dispatch start, even if they settle later.
- `GET /v1/conversations/:id/ai-usage/periods` returns the same periods for the current history group, without account limits.
- Only the account response includes `limits` with `warningUsd`, `stopUsd`, `warningReached` and `blockedReason`. Show the warning when reported monthly spend reaches the warning threshold. A warning alone never blocks. Show unknown calls separately, even when the warning is false.
- `POST /v1/ai-usage/limits` replaces both thresholds. Example: `{"requestId":"settings-1","warningUsd":5,"stopUsd":10,"expected":{"warningUsd":null,"stopUsd":null}}`. Send both previously displayed thresholds in `expected`. The write transaction rejects stale settings with `409 ai_limits_changed`; refresh and reapply the edit instead of retrying automatically. Each amount must be a positive finite USD number or `null` to disable. Both default to null. The warning cannot exceed the stop. Invalid settings return 422. The response echoes the two amounts. Replaying a request ID returns the original result without changing current settings. Changing its payload returns 409. Refresh the account periods after saving.

SQLite stores one `ai_limits` row per configured account and indexes `ai_usage` by account and start time. With a stop enabled, each OpenRouter reply, summary or transcription checks the current month's ledger and inserts its unknown-cost attempt in one immediate transaction. This includes earlier attempts made with limits off. No database lock spans the fetch. An active call blocks other calls on the account even across UTC midnight on the first of the month. The final admitted call can exceed the threshold because the provider reports its price only after dispatch. This is not an invoice cap.

Each attempt sets `ai_usage.active_until` using the host’s monotonic clock, even when the stop is off. UTC clock corrections cannot expire an active guard. Opening the database clears expired deadlines and deadlines beyond a full lease after a reboot. The adapter clears it when it records usage or exits without a usable response. After a crash, the guard expires 35 seconds after admission, the 30 second provider timeout plus 5 seconds of grace. Existing rows start with no active guard. Expiry never clears an unknown cost. Spend and finished unknowns count only in the month the call started. Account limits can therefore show `ai_cost_unknown` with zero calls this month while a previous month's call is still active.

`blockedReason` is null when admission is open. Otherwise an owner draft request that needs a new call returns HTTP 429 with the reason in `error`:

- `ai_monthly_limit`: reported spend reached the stop. Raise or disable it, or wait for the next UTC month.
- `ai_cost_unknown`: wait for an in-flight call to settle and refresh. Missing costs and interrupted calls may remain unknown for the month. Raising the threshold does not clear them. Wait for the next UTC month or explicitly set `stopUsd` to null with a fresh request ID to accept the risk.

A rejection records no provider attempt and never triggers automatic submission. A draft already in progress may have consumed a separate draft attempt or completed earlier calls. A blocked first transcription releases its unused reservation. A blocked retry keeps the previous unknown outcome and requires a fresh confirmation. Disabling the stop does not erase the ledger, retry rejected work, or bypass consent and chat permissions. Request a fresh draft after recovery.
