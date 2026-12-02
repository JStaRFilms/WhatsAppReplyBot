# Task 02: WhatsApp Sync Completeness, Two-Way Reactions/Edits/Deletes, Contact Names & Dismiss-All-Drafts API

## 🔧 Agent Setup (DO THIS FIRST)

### Workflow to Follow
> Follow `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/takomi/workflows/mode-code.md`.

### Prime Agent Context
> Read `docs/Coding_Guidelines.md`, `docs/issues/Incoming_Message_Gaps_Investigation.md`, and inspect every file listed in Scope before making edits.

### Required Skills
> Read each skill's `SKILL.md` before implementing:
>
> | Skill | Path | Why |
> | --- | --- | --- |
> | `engineering-principles` | `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/engineering-principles/SKILL.md` | Strict safety boundaries, clean atomic changes |

---

## Objective

Fix the confirmed real-world WhatsApp reliability gaps and add the missing core/backend messaging capabilities so Otherme stays faithfully synchronized with native WhatsApp in both directions.

**Scope Boundary:** This task covers **`packages/core/`** and **`services/backend/`** (plus any minimal API type exports in `packages/core/src/api.ts` and `packages/core/src/contracts.ts`). Do NOT touch `apps/mobile/` UI components (the orchestrator handles all UI/visual work directly after reviewing this backend pass).

---

## Requirements (5 Concrete Areas)

### 1. Incoming Message Gaps & Baileys Decryption / Sync Reliability (`services/backend/src/whatsapp.ts`)
- Owner reports:
  1. When Otherme isn't opened for a while (even while the VPS server is running), messages don't all arrive completely.
  2. Sometimes messages never reach Otherme even while the app is open.
- Confirmed smoking guns in `services/backend/src/whatsapp.ts:113-114`:
  - `maxMsgRetryCount: 0` — Baileys NEVER requests a retry when Signal decryption fails (Bad MAC / prekey desync), silently dropping messages!
  - `enableAutoSessionRecreation: false` — Baileys NEVER recreates stale Signal sessions when a contact re-keys, causing sustained silent message drops!
  - `enableRecentMessageCache: false` — prevents Baileys' built-in retry/recent cache from helping retry handshakes!
- Audit and fix:
  - Enable bounded safe message retry (`maxMsgRetryCount: 5`), `enableAutoSessionRecreation: true`, and `enableRecentMessageCache: true` (verify Baileys' exact option types/semantics in `node_modules/@whiskeysockets/baileys` so we don't leak unbounded memory or break `getMessage`!).
  - Audit `messaging-history.set`, `messages.upsert` (`notify` vs `append`), and `messages.update` to ensure messages arriving during reconnects/idle periods are ingested cleanly (preserving the invariant that historical backfill/replay NEVER triggers AI replies or fake unread inflation).
  - Verify `saveMessage` / `saveWaMessage` / alias merging always bumps `historyVersion` (`history_group_state`) so clients polling `/v1/snapshot` immediately detect new/updated messages and refresh their cached chat history!
  - **Live VPS `code: 500` disconnect bug observed in production logs (`services/backend/src/whatsapp.ts`):** After ~2 hours connected, WhatsApp closed with `{ code: 500, conflict: false }` and permanently stopped reconnecting (`whatsapp: error`). In Baileys, `getCodeFromWSError()` defaults ANY unrecognized WebSocket/TLS/stream error to `statusCode = 500`, which collides with `DisconnectReason.badSession = 500`! Fix `whatsapp.ts` so a WebSocket/stream `500` (e.g., `WebSocket Error (...)` or non-`badSession` `500`, or bounded retries on `500` up to e.g. 5 consecutive attempts before stopping) recovers automatically instead of permanently disconnecting the VPS on a transient network error, while genuine `loggedOut` (`401`), `conflict` (`440`), `forbidden` (`403`), and repeated/explicit `badSession` still fail closed!

### 2. Two-Way Reaction Sync & Reaction Removal (`services/backend/src/whatsapp.ts`, `packages/core/src/workflow.ts`, `packages/core/src/store.ts`, `services/backend/src/server.ts`)
- Owner report: "If I react to a message in Otherme, then go to WhatsApp and delete/change the reaction, it doesn't update. Only stuff done in Otherme is noted."
- Audit the FULL reaction sync path:
  - Check `whatsapp.ts` (`messages.reaction` + `receive` `reactionMessage` + `receiveReaction`):
    - Handle empty-string reaction removal (`reaction.text === ''` or `null`) from BOTH `messages.reaction` and `messages.upsert` (`reactionMessage`) for both owner (`fromMe: true`) and contact (`fromMe: false`).
    - Handle LID/phone alias mismatches between `key.remoteJid` and `reaction.key.remoteJid` (when one is LID and the other is canonical phone JID, canonicalize both before rejecting!).
    - Handle phone-vs-VPS clock skew gracefully (when a newer `transportId` arrives live from WhatsApp with `senderTimestampMs` slightly behind VPS `clock()`, ensure a genuine live unreact/re-react is NOT silently discarded by `previous.occurredAt > observation.occurredAt`!).
    - Check if `observeReaction` bumps `historyVersion` so clients see reaction additions, changes, AND removals immediately without hard-reloading!
  - Also allow the owner to **remove their own reaction** from Otherme via the API (e.g., `emoji: ''` or explicit `removeReaction` action / endpoint — keep existing `Action` schema strict for AI so AI still only emits valid single Unicode emoji, while allowing owner manual reaction removal cleanly!).

### 3. Two-Way Message Edits & Deletes (`packages/core/`, `services/backend/`)
- Owner reports:
  - "If I go to WhatsApp and edit a message, it doesn't reflect in Otherme."
  - "Include the ability to edit messages in Otherme if possible, and I should be able to delete messages."
- **Inbound edits from WhatsApp (`services/backend/src/whatsapp.ts`, `packages/core/src/workflow.ts`, `packages/core/src/contracts.ts`):**
  - Handle WhatsApp message edits arriving via BOTH `messages.update` (`update.message?.protocolMessage?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT` / `editedMessage`) AND `messages.upsert` (`editedMessage` / `protocolMessage` with `MESSAGE_EDIT`).
  - **BUG TO FIX FIRST:** `whatsapp.ts:253-254` currently checks `const revoked = update.message?.protocolMessage?.key; if (revoked?.remoteJid && revoked.id) this.erase(...)` WITHOUT checking `protocolMessage.type === REVOKE`! Fix that so ONLY `REVOKE` (`proto.Message.ProtocolMessage.Type.REVOKE`) erases a message, and `MESSAGE_EDIT` updates the stored message's text + sets `editedAt` (optional timestamp on `Message` contract) + bumps `historyVersion` + stales pending drafts if appropriate (NEVER retriggering automatic AI replies on an edit or corrupting outbox accounting!).
  - Ensure inbound `REVOKE` (delete for everyone from WhatsApp) works cleanly across both `messages.update` and `messages.upsert` (protocolMessage `REVOKE`), across LID/phone aliases, and bumps `historyVersion` so deleted messages update immediately on connected clients.
- **Outbound Edit from Otherme (`POST /v1/conversations/:id/messages/:messageId/edit`):**
  - Owner-only authenticated endpoint, scoped to active profile/account, accepting `{ requestId, text }` (non-empty trimmed text <= 4000 chars).
  - Verify the target message exists in the conversation's verified history group, is an **outbound text message** (sent by owner or AI on this account, not deleted/revoked, has a valid physical WhatsApp `key` in `wa_messages`), and WhatsApp is connected (or demo mode simulates cleanly).
  - Dispatch via Baileys: `socket.sendMessage(targetJid, { text, edit: targetKey })`.
  - On accepted dispatch, update the message text + `editedAt` in SQLite (preserving original provenance / marking owner edit safely), bump `historyVersion`, start/refresh owner cooldown if appropriate (never silently retrying uncertain outcomes!).
- **Outbound Delete ("Delete for everyone") from Otherme (`POST /v1/conversations/:id/messages/:messageId/delete`):**
  - Owner-only authenticated endpoint, scoped to active profile/account, accepting `{ requestId }`.
  - Verify target message exists in the conversation's verified history group, is an **outbound message** with a valid physical WhatsApp `key` in `wa_messages`, and WhatsApp is connected (or demo mode simulates cleanly).
  - Dispatch via Baileys: `socket.sendMessage(targetJid, { delete: targetKey })`.
  - On accepted dispatch, mark the message deleted/erased via the same clean tombstone/erase path + bump `historyVersion` so all clients reflect deletion immediately (and suppress ASR/media access cleanly!).

### 4. Dismiss All Drafts for a Chat (`packages/core/src/workflow.ts`, `services/backend/src/server.ts`)
- Owner report: "There should be an option somewhere to dismiss all drafts from a particular chat, especially if it has compounded."
- Add `flow.dismissAllDrafts(conversationId, requestId)` in `packages/core/src/workflow.ts` and expose `POST /v1/conversations/:id/drafts/dismiss-all` in `services/backend/src/server.ts`:
  - Atomically (idempotent via `requestId`) dismisses all `pending` and `stale` drafts belonging to the conversation's verified history group (does NOT alter `needs_owner` unless appropriate? Wait: let's support optional `includeNeedsOwner?: boolean`, defaulting to dismissing `pending` and `stale` — actually dismissing `pending`, `stale`, AND `needs_owner` drafts? No, keep `needs_owner` separate OR allow dismissing `pending` + `stale` + `needs_owner` explicitly? Better: default dismisses `pending` and `stale` drafts, and returns `{ dismissedCount, draftIds }` so UI shows clear feedback!).
  - Never cancels already-dispatched/unknown outbox sends.

### 5. Contact Names Resolution Audit (`services/backend/src/whatsapp.ts`, `packages/core/src/store.ts`)
- Owner report: "then I think contact names is another issue too."
- Audit how contact display names flow from:
  1. `messaging-history.set` (`contacts` array!) — check whether `whatsapp.ts` processes `contacts` emitted in `messaging-history.set`!
  2. `contacts.upsert` and `contacts.update` (`name`, `notify`, `verifiedName`, `lid`, `phoneNumber`).
  3. `messages.upsert` (`pushName`) and LID-to-phone alias resolution (`wa_aliases`).
  4. `store.ts` contact-name priority (`wa_saved` vs `phone_matched` vs `wa_notify` vs raw phone/LID) and `contactNamesEnabled` behavior!
- Fix any confirmed gaps (e.g., if `messaging-history.set` contacts aren't ingested, or if LID contacts lose their name when canonicalized to phone JID or vice versa, or if saved WhatsApp names aren't applied cleanly when `contact_names` is enabled/disabled) while strictly preserving existing privacy tests in `services/backend/test/release-extension.test.ts` and `review38` tests!

---

## Scope & Files to Inspect

- `packages/core/src/contracts.ts`, `packages/core/src/api.ts`
- `packages/core/src/store.ts`, `packages/core/src/workflow.ts`
- `services/backend/src/whatsapp.ts`, `services/backend/src/whatsapp-normalize.ts`, `services/backend/src/server.ts`
- Existing tests under `packages/core/test/` and `services/backend/test/`

## Safety & Invariant Constraints (STRICT)

- **DO NOT** touch `apps/mobile/` UI files (orchestrator will wire the UI cleanly after reviewing your API & core pass).
- **DO NOT** read, print, modify, or commit `.env`, `.runtime/owner-token.txt`, `.runtime/whatsapp-auth`, or `.runtime/whatsapp.sqlite`.
- **DO NOT** trigger real WhatsApp sends, paid OpenRouter calls, or restart `otherme.service`.
- **DO NOT** weaken any existing privacy, consent, outbox-unknown-outcome, or historical-no-auto-reply invariants.
- **DO NOT** commit (orchestrator will review, wire UI, verify, commit, and restart live).

## Definition of Done

1. Baileys retry/session-recreation/recent-cache flags enabled safely with verified bounds + historyVersion bumps audited.
2. Two-way reaction sync works for adding, changing, and **removing** reactions from native WhatsApp (including LID aliases and phone/VPS clock skew) + API support for removing own reaction from Otherme.
3. Inbound WhatsApp edits (`MESSAGE_EDIT`) and revokes (`REVOKE`) sync cleanly across `messages.update` and `messages.upsert` with `historyVersion` bumps; outbound `edit` and `delete` endpoints work cleanly for own messages.
4. `POST /v1/conversations/:id/drafts/dismiss-all` implemented atomically and idempotently.
5. Contact names ingestion/resolution audited and any confirmed bugs fixed without breaking existing privacy/review38 tests.
6. Focused unit/integration tests added for all 5 areas in `packages/core/test/` and `services/backend/test/`.
7. `pnpm typecheck` and `pnpm test` pass 100%.
8. Concise report listing exact root causes found, new/updated API endpoints + request/response shapes (so the orchestrator can wire the UI immediately), files changed, and test counts.
