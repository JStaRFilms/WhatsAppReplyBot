# Task 02b: Fix Device-Qualified JID Message Drops (`shouldIgnoreJid`), Pre-Open Buffering, Safe Sync Diagnostics & Dismiss-Stale API

## 🔧 Agent Setup (DO THIS FIRST)

### Workflow to Follow
> Follow `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/takomi/workflows/mode-code.md`.

### Prime Agent Context
> Read `docs/Coding_Guidelines.md`, `services/backend/src/whatsapp.ts`, `services/backend/src/whatsapp-normalize.ts`, and `services/backend/node_modules/@whiskeysockets/baileys/lib/Socket/messages-recv.js` lines 1585-1625 before editing.

### Required Skills
> Read `SKILL.md` before implementing:
>
> | Skill | Path | Why |
> | --- | --- | --- |
> | `engineering-principles` | `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/engineering-principles/SKILL.md` | Surgical, boundary-safe fixes |

---

## Objective

Fix the confirmed message-drop bug where live WhatsApp messages stopped being ingested (even while `WhatsApp: connected` stayed up for 7+ hours), add strictly privacy-safe sync diagnostics so we are never blind to Baileys drops/errors again, and add an account-wide `dismiss-stale` drafts endpoint for the Review tab.

**Scope Boundary:** `packages/core/` and `services/backend/` ONLY. Do NOT edit `apps/mobile/` (the orchestrator handles the Review tab UI directly after reviewing this pass).

---

## Confirmed Root Causes & Requirements

### 1. Fix `shouldIgnoreJid` & `receive()` Dropping Device-Qualified JIDs (`services/backend/src/whatsapp.ts`)
- **Confirmed Bug in Baileys `messages-recv.js:1591-1602`:**
  ```js
  const from = node.attrs.from;
  let ignoreJid = from;
  ...
  if (ignoreJid && ignoreJid !== S_WHATSAPP_NET && shouldIgnoreJid(ignoreJid)) {
      await sendMessageAck(node, type === 'message' ? NACK_REASONS.UnhandledError : undefined);
      return;
  }
  ```
- In `services/backend/src/whatsapp.ts:115`, `shouldIgnoreJid` is currently:
  `shouldIgnoreJid: jid => !directJid(jid)` where `directJid` is `/^(\d+)@(s\.whatsapp\.net|lid)$/`.
- **Why this drops real messages & sync notifications:**
  - Any device-qualified JID (`23480...:0@s.whatsapp.net`, `23480...:12@s.whatsapp.net`, `92861840...:1@lid`) — including messages from contacts' linked devices, echoes from your own phone, and peer/account/device `CB:notification` stanzas — does NOT match `/^(\d+)@(s\.whatsapp\.net|lid)$/`!
  - Baileys therefore **NACKs and drops those stanzas BEFORE decryption**, never emitting `messages.upsert` or processing the notification!
- **Fix cleanly:**
  - Update `shouldIgnoreJid` so it ignores ONLY non-direct chat domains (groups `@g.us`, broadcasts `@broadcast`, newsletters `@newsletter` — e.g. `isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)` or normalize with `jidNormalizedUser(jid)` while NEVER ignoring system/server JIDs like `s.whatsapp.net`, `0@s.whatsapp.net`, or device-qualified `@s.whatsapp.net` / `@lid` JIDs!).
  - In `receive(raw, source)` (`whatsapp.ts:476`), normalize `raw.key.remoteJid` with `jidNormalizedUser(raw.key.remoteJid)` BEFORE checking `directJid(...)`, so device-qualified `remoteJid` values are never silently discarded!
  - Also audit `messages.upsert`, `messaging-history.set`, and `contacts.*` to make sure no other path rejects a valid device-qualified JID (`:device`) before calling `jidNormalizedUser(...)`!

### 2. Audit Pre-`open` Event Dropping & Reconnect Catch-Up (`services/backend/src/whatsapp.ts`)
- Check `enqueueData(socket, ...)` (`whatsapp.ts:314-319`):
  - Currently `current()` requires `this.verifiedSocket === socket`, which is only set on `connection === 'open'`.
  - Audit whether Baileys can emit `messages.upsert`, `messaging-history.set`, `contacts.upsert`, or `lid-mapping.update` on `socket` slightly BEFORE `connection === 'open'` (for instance during initial offline queue flush or buffered event flush) and get silently discarded!
  - If events arrive on the active `this.socket === socket` while connecting (before `verifiedSocket` is set), wait safely for owner verification on that socket (or reject/drop ONLY if the socket closes or fails owner verification) — NEVER ingest for an unverified/wrong owner, and NEVER drop valid offline catch-up messages!
- Also check `syncFullHistory` / `shouldSyncHistoryMessage` and Baileys' `offlineNodeProcessor` behavior on reconnects so messages received during brief disconnects or idle periods are never lost.

### 3. Privacy-Safe Sync Diagnostics (`services/backend/src/whatsapp.ts`)
- Currently `logger: pino({ level: 'silent' })` and `enqueue()`'s silent `.catch(() => { ... })` hide ALL Baileys decryption errors, Bad MACs, stream failures, and event-processing exceptions!
- Add strictly privacy-safe operational logging (NEVER log message text, phone numbers, JIDs, contact names, media URLs, tokens, or cryptographic keys!):
  1. In `enqueue()` catch block: log safe error metadata (`console.error('WhatsApp event error.', { name, code, message })` with JIDs/digits scrubbed!).
  2. Replace `pino({ level: 'silent' })` with a minimal Baileys-compatible logger (or pino custom stream/hook) that emits ONLY `warn`/`error` level messages with safe sanitized message strings (redacting any `@s.whatsapp.net`, `@lid`, `@g.us`, digit sequences >= 7 chars, or Buffer/key objects — e.g. only logging the Baileys log `msg` string and error `message`/`statusCode`).
  3. Log a concise, zero-PII batch counter on `messages.upsert` and `messaging-history.set` when `messages.length > 0` (e.g. `console.info('WhatsApp sync.', { event: 'upsert', type: event.type, total, stored, skipped })` — NO JIDs, NO text, NO IDs!).

### 4. Account-Wide Dismiss Stale Drafts Endpoint (`packages/core/` & `services/backend/src/server.ts`)
- Add `flow.dismissStaleDrafts(requestId)` in `packages/core/src/workflow.ts` and expose `POST /v1/drafts/dismiss-stale` in `services/backend/src/server.ts`:
  - Request: `{ requestId }` (1–96 chars, idempotent via `requestId`, `409 request_id_conflict` on payload mismatch).
  - Atomically dismisses ALL `stale` drafts across the active account (`accountId`), leaving `pending`, `needs_owner`, and outbox sends untouched!
  - Response: `DismissAllDraftsResult` (`{ dismissedCount: number, draftIds: string[] }`).

---

## Scope & Files to Inspect

- `services/backend/src/whatsapp.ts`, `services/backend/src/whatsapp-normalize.ts`, `services/backend/src/server.ts`
- `packages/core/src/workflow.ts`, `packages/core/src/api.ts`
- `services/backend/test/whatsapp-sync.test.ts`, `services/backend/test/message-mutations-api.test.ts`, `packages/core/test/message-mutations.test.ts`

## Safety & Invariant Constraints (STRICT)

- **ZERO PII in logs:** NEVER log message bodies, phone numbers, JIDs, contact names, tokens, or Signal/auth keys. Add a unit test verifying the sanitized Baileys logger strips JIDs and phone numbers!
- **Owner lock invariant:** Pre-open event buffering must STILL strictly fail closed if owner identity verification fails or mismatches — never ingest a single message for a wrong owner!
- **DO NOT** touch `apps/mobile/`, `.env`, `.runtime/*`, git commit, or `otherme.service`.

## Definition of Done

1. `shouldIgnoreJid` and `receive()` properly allow device-qualified `@s.whatsapp.net` and `@lid` JIDs (and system notifications) while still ignoring groups, broadcasts, and newsletters.
2. Pre-open events on an active socket wait for owner verification instead of being silently dropped, while still failing closed on mismatch/close.
3. Privacy-safe diagnostic logging captures Baileys warnings/errors, `enqueue` errors, and upsert/history batch counts with PII redaction tested.
4. `POST /v1/drafts/dismiss-stale` implemented idempotently with tests.
5. `pnpm typecheck` and `pnpm test` pass 100%.
6. Concise summary of exact root causes fixed, files changed, API contract confirmation, and test results.
