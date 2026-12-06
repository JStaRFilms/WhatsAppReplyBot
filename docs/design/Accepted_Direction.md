# Accepted app direction

The owner chose V2, the WhatsApp-like messaging direction, for implementation.
Keep compact chat rows, normal message bubbles, quoted replies, inline drafts,
small permission controls and a separate assistant conversation. Do not redesign
around a dashboard. Use an independent charcoal/blue palette, not WhatsApp green.

Both light and dark modes are required. Default to the device theme and allow an
explicit override. Keep structure identical across themes. Theme colors are
semantic tokens so the client does not duplicate screens or hard-code green.

Paper's MCP quota is exhausted. The owner explicitly asked to leave Paper alone
and continue building. No more Paper tool calls or paid upgrades. The second row
in Paper and docs/design/whatsapp-v2.html are the design references. The local
preview completes the assistant body that could not be finished in Paper.

All mockup content is synthetic. Demo approval states are simulations, not real
WhatsApp receipts or delegation. Live integration remains gated. The runnable
client must show its actual backend/demo state and never claim a connected phone.

## Chat First desktop update

The owner approved [Otherme · Chat first](https://doop.design/c/zD7O0jmGDo) for
wide web layouts. The page uses a slim navigation rail, with Chats or Review in
the list column. Both open the same full-width conversation on the right. Drafts
and reply notices sit above the composer. Contact rules open in a dialog, and
Settings has its own Account & connection and AI instructions sections.

Keep the current mobile layout below the desktop breakpoint and in the native
app. Desktop dark mode uses the charcoal and slate-blue colors from the canvas;
light mode follows the existing preference. The draft dock reads the active
chat's [backend budget](../features/Draft_Budget.md) and never resumes automation
when the owner requests one draft.

On desktop, the composer grows as text wraps or gains new lines. Enter sends;
Shift+Enter inserts a new line. Long drafts scroll within the composer. The
reaction button opens a quick tray next to its message, with a searchable picker
behind the plus button. The native app keeps its existing composer and reactions.

Chats shows the current reply status, such as Auto-reply or Cooldown. Draft
status belongs in Review. Old drafts don't open automatically in Chats, and
focusing the regular composer hides open draft details. A missing source blocks
sending the draft, but it doesn't prevent dismissal.

On desktop and mobile, keep stale drafts in one Suggested reply card. When newer
messages arrive, show “Newer messages aren’t in this draft.” above the reply.
Make **Update draft** the primary action when drafting is allowed, with **Send
anyway** when the draft can be sent and **Dismiss** in the same card. **Edit**
stays available only on pending drafts because the service rejects stale edits.

## Writing Profile and conversation continuity

On mobile detail pages, put Back in the header beside a plain, noninteractive
single-line title. Center the two vertically. Don't add a bottom Done button
for a page that only needs Back. Keep actions and their confirmations beside
the content they affect.

The [Writing Profile](https://doop.design/i/e6NTcwRPrb.png?scale=1) is under
Settings on mobile and AI instructions on desktop. Show the active WhatsApp
profile as quiet text, without a status pill. Copy extraction prompt fetches the
prompt from the PC. If clipboard access fails, show the prompt for manual copy.
Count both characters and UTF-8 bytes against the 12,000-character and 24,000-byte
limits. Put Save profile next to the editor. Keep Reload saved profile and Clear
editor in the overflow menu. Clear editor changes only local text. If another
client saves first, keep the unsaved edits, block Save, and put Reload saved
profile in the warning itself.

Explain that the profile is stored on the PC and the saved text goes with
eligible AI reply requests. Warn against pasting secrets. Saving makes pending
AI drafts outdated and cancels unsent AI replies. It doesn't change permissions
or resume paused chats. Style examples come from up to 10 verified messages the
owner wrote in that chat.

Open [Conversation continuity](https://doop.design/i/uJuviNqHOn.png?scale=1)
from the chat header's reply rules, not from the timeline. Use quiet session
metadata: active or idle, the current message count, a 60-minute idle boundary,
and a seed of up to 50 recent eligible messages. Avoid summary status pills.
Show an ellipsized summary preview and a labeled full-row chevron to
[expand it](https://doop.design/i/R1yjsO_80E.png?scale=1) into scrollable text
with the covered message count and update time. Keep Reset summary and its
inline confirmation next to the summary. Reset makes pending AI drafts outdated
but leaves WhatsApp messages and reply rules untouched. Without a summary,
show a plain-text explanation. Don't add long-term per-contact memories.
