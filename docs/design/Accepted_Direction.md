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
