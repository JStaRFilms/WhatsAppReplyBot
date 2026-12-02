# Task 02c: Fix Native WhatsApp `secretEncryptedMessage` Edits & `deviceSentMessage` Secret Loss

## Context & Verified Root Cause
Live testing on the VPS (`otherme.service`) after Task 02b confirmed:
- Incoming messages, two-way reactions, and two-way deletes now work cleanly.
- Editing a message from Otherme reflects on WhatsApp.
- **Bug 1 (Native WhatsApp edits don't apply & create blank phantom bubbles):** Modern WhatsApp delivers message edits as `message.secretEncryptedMessage` with `secretEncType === proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT` (`2`), `targetMessageKey`, `encPayload`, and `encIv`. Because `services/backend/src/whatsapp.ts` (`receiveMutation`) and `services/backend/src/whatsapp-normalize.ts` (`normalizeWhatsApp`) did not recognize `secretEncryptedMessage`, every WhatsApp-originated edit fell through to `receiveContent` -> `normalizeWhatsApp`, creating a **blank message bubble (`text: ""`, `contentState: "complete"`)** instead of updating the target message.
- **Bug 2 (Phone-sent live outbound messages lose `messageSecret`):** In `@whiskeysockets/baileys@7.0.0-rc14` (`lib/Utils/decode-wa-message.js:267`), Baileys runs:
  ```js
  let msg = proto.Message.decode(e2eType !== 'plaintext' ? unpadRandomMax16(msgBuffer) : msgBuffer);
  msg = msg.deviceSentMessage?.message || msg;
  ```
  When the user's phone sends a message, WhatsApp sends `{ deviceSentMessage: { destinationJid, message: { ... } }, messageContextInfo: { messageSecret: <32 bytes>, ... } }`. Unwrapping `msg.deviceSentMessage.message` discards the outer `msg.messageContextInfo` (including `messageSecret`). Live DB stats proved `live_in: 8/8`, `backfill_in: 39/39`, `backfill_out: 36/36` have `messageSecret`, while `live_out: 0/14` have `messageSecret`. Without `messageSecret`, any later WhatsApp edit to a phone-sent message cannot be decrypted.

## Scope & Requirements

### 1. Patch `@whiskeysockets/baileys@7.0.0-rc14` via `pnpm.patchedDependencies`
- Create a minimal patch `patches/@whiskeysockets__baileys@7.0.0-rc14.patch` and register it under `pnpm.patchedDependencies` in root `package.json`.
- In `lib/Utils/decode-wa-message.js` around line 267, when `msg.deviceSentMessage?.message` is present, preserve the outer `msg.messageContextInfo` by merging it into the unwrapped inner message's `messageContextInfo` (preserving inner fields if present, and keeping `messageSecret` from inner or outer).
- Ensure `scripts/prepare-android-copy.mjs` includes `'patches/@whiskeysockets__baileys@7.0.0-rc14.patch'` if needed so a fresh `pnpm install` in the Android copy works and `pnpm test:packaging` passes cleanly.
- Apply the patch with pnpm (`pnpm install --offline` or appropriate pnpm command) and verify `services/backend/node_modules/@whiskeysockets/baileys/lib/Utils/decode-wa-message.js` contains the patched unwrap logic cleanly without dirtying unrelated lockfile entries.

### 2. Preserve/Upgrade Missing `messageSecret` on Existing `wa_messages`
- In `services/backend/src/whatsapp.ts` (`receiveContent` when `existing` already exists and passes `eventIdentity` without conflict/view-once/expiry issues):
  - If `original` exists in `wa_messages` without a `messageSecret` (`!original.message?.messageContextInfo?.messageSecret && !original.messageSecret`), and the incoming verified `raw` DOES carry a `messageSecret` (`raw.message?.messageContextInfo?.messageSecret` or `raw.messageSecret`), upgrade the stored `wa_messages` entry to preserve `messageSecret` (keeping existing message text/edits untouched).

### 3. Decrypt `secretEncryptedMessage` (`MESSAGE_EDIT`) & Never Store It as a Blank Message
- In `services/backend/src/whatsapp-normalize.ts`:
  - Reject `content.secretEncryptedMessage` alongside `protocolMessage` and `reactionMessage` (`if (!content || content.protocolMessage || content.reactionMessage || content.secretEncryptedMessage) return null;`) so a `secretEncryptedMessage` can NEVER become a blank message bubble on any code path.
- In `services/backend/src/whatsapp.ts` (and optionally a clean helper module such as `services/backend/src/whatsapp-secret-edit.ts`):
  - In `receiveMutation()`: detect `secretEncryptedMessage` (`normalizeMessageContent(message)?.secretEncryptedMessage ?? message?.secretEncryptedMessage`).
  - If present, ALWAYS return `'handled'` so it never falls through to `receiveContent`.
  - When `secretEncType === proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT` and `encPayload?.length && encIv?.length && targetMessageKey?.id`:
    - Resolve `chat = this.scopedChat(key, targetMessageKey)`.
    - Look up the target's stored `WAMessage` across the verified history group (via `this.raw(chat, targetMessageKey.id)`).
    - Extract `messageSecret = targetRaw?.message?.messageContextInfo?.messageSecret ?? targetRaw?.messageSecret`. If missing, log zero-PII `console.warn('WhatsApp secret edit skipped.', { reason: 'missing_message_secret' })` and return `'handled'`.
    - Build bounded unique normalized JID candidates for `(origSender, editor)`:
      - When `key.fromMe === true` (owner edit): normalized `[this.socket?.user?.id, this.socket?.user?.lid]`.
      - When `key.fromMe === false` (contact edit): normalized `[key.remoteJid, key.remoteJidAlt, targetMessageKey.remoteJid, targetMessageKey.remoteJidAlt, chat, ...this.flow.store.historyGroup(this.flow.accountId, chat).memberIds]`.
    - Derive key using WhatsApp's `Message Edit` message-secret KDF (same HMAC-SHA256 structure as Baileys' `decryptPollVote` / `decryptEventResponse`):
      - `sign = Buffer.concat([Buffer.from(targetId), Buffer.from(origSender), Buffer.from(editor), Buffer.from('Message Edit'), new Uint8Array([1])])`
      - `key0 = hmacSign(Buffer.from(messageSecret), new Uint8Array(32), 'sha256')`
      - `decKey = hmacSign(sign, key0, 'sha256')`
      - Decrypt with AES-256-GCM (`aesDecryptGCM(Buffer.from(encPayload), decKey, Buffer.from(encIv), aad)`), trying `aad = Buffer.alloc(0)` first (standard `MESSAGE_EDIT` AAD) and `Buffer.from(\`${targetId}\u0000${editor}\`)` as fallback, trying `origSender === editor` pairs first then cross PN/LID pairs.
    - If decryption fails across all candidates, log zero-PII `console.warn('WhatsApp secret edit skipped.', { reason: 'decrypt_failed' })` and return `'handled'`.
    - Decode `proto.Message.decode(decrypted)`:
      - Extract inner edited content whether wrapped in `protocolMessage.editedMessage`, `editedMessage.message`, or direct `conversation` / `extendedTextMessage.text` (via `normalizeMessageContent`).
      - Extract `editedAt` preferring inner `protocolMessage.timestampMs` (ms precision), then `timestamp * 1000`, then `this.clock()`.
      - Validate non-empty text (<= 100,000 chars) and no media (`imageMessage`, `videoMessage`, `documentMessage`).
      - Apply via `this.flow.observeEdit(chat, targetMessageKey.id, text, editedAt, key.fromMe)`.
      - Note on rapid edit after an Otherme edit: if `observeEdit` sees `editedAt` in whole seconds (from `raw.messageTimestamp * 1000`) while `existing.editedAt` was set milliseconds earlier in the same second by Otherme (or slightly ahead by minor clock skew on a live edit), check whether `protocolMessage.timestampMs` is present inside the decrypted payload; if absent and `timestamp` is whole-second precision matching the same second as `existing.editedAt`, avoid silently dropping a live newer edit because of second-truncation! (Keep replay monotonicity intact so older replays never overwrite newer edits.)

### 4. Tests & Verification
- Add focused tests in `services/backend/test/whatsapp-sync.test.ts` (and/or a new test file) covering:
  1. `decryptMessageNode` / Baileys `decode-wa-message.js` patch preserves outer `messageContextInfo.messageSecret` when unwrapping `deviceSentMessage`.
  2. `secretEncryptedMessage` (`MESSAGE_EDIT`) decrypts and updates an existing owner message (both PN and LID JIDs, empty AAD and null-delimited AAD) and an existing contact message in-place with `editedAt`, without creating any extra or blank message.
  3. Editing a message via Otherme (`mutateOwnerMessage`) and then editing it again via `secretEncryptedMessage` from WhatsApp updates the original message cleanly in-place with zero duplicate/blank bubbles (including when `messageTimestamp` is whole-second precision).
  4. Undecryptable `secretEncryptedMessage` (missing `messageSecret`, wrong key, or `EVENT_EDIT`) never creates a blank message and emits only zero-PII logs.
  5. `normalizeWhatsApp` returns `null` for `secretEncryptedMessage`.
  6. Backfill/echo carrying `messageSecret` upgrades an existing stored `wa_messages` row that lacked `messageSecret`.
- Run:
  - `pnpm typecheck`
  - `pnpm test`
  - `git diff --check`

## Constraints
- Do NOT modify `apps/mobile/`, `.runtime/`, `.env`, or restart `otherme.service`.
- Do NOT inspect or print private runtime data (message text, JIDs, phone numbers, tokens).
- Keep code clean, idiomatic, minimal, and strictly zero-PII in all diagnostics.
