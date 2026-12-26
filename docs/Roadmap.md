# Otherme roadmap

## What the owner is testing

Otherme is JStar Studios’ personal WhatsApp client. The owner is testing signed
Android 0.1.5 (version code 6). Public HTTPS sign-in and generic Android push
notifications run on the VPS. The phone needs neither Metro nor an awake Windows
PC. Tailscale is a fallback. The Windows launcher remains manual.

The daily-driver branch merged in [PR #2](https://github.com/JStaRFilms/WhatsAppReplyBot/pull/2).
It includes email-first sign-in, a smaller chat header, contact controls, swipe
and hold for AI pauses, day dividers, private notification previews and portrait
MP4 playback. A merge does not update the installed app or deploy the service.

## Next phone check

Keep collecting feedback on 0.1.5. When the owner requests the next build,
use 0.1.6 and the original signing key. Check lock-screen privacy, replacing
notifications per chat, tapping through to the right account, swipe gestures,
microphone capture, typing presence and playback on the phone. Synthetic tests
cannot confirm how Android or the device vendor handles these.

Keep model keys, owner credentials, SQLite and WhatsApp sessions out of build
archives. Keep Firebase billing off. Do not change startup or firewall settings
as part of a client release.

## Reliability still needing real-device evidence

Delivery/read reconciliation is not complete. Transport acceptance is not proof
of delivery. Test service restarts, Wi-Fi changes, foreground/background transitions,
paired-session recovery and unknown outcomes without blind resend. Native WhatsApp
typing detection and complete historical sync are not promised. Historical voice
rows already marked unsupported are not currently rewritten.

## Merged work and next steps

1. **Daily use.** The Echo launcher and web icons, video viewer priority and
   owner-confirmed voice transcription retry are merged. Verify linking and
   relinking across profiles. Video still requires a full download and is
   limited to 10 MiB MP4 files.
2. **Spending.** [AI usage](features/AI_Usage.md) shows reported costs by account,
   chat and purpose for today, this month and recorded history. Missing costs
   stay unknown. Optional monthly stops block new calls at the threshold or
   while costs are unknown. The last call can exceed the threshold.
3. **Memory.** [Conversation continuity](features/Conversation_Context_and_Writing_Profile.md)
   uses one rolling summary per chat. [Contact memory](features/Contact_Memory.md)
   stores facts and preferences with evidence the owner can inspect, correct
   or erase. Using confirmed entries in replies requires separate permission.
   Session-end suggestions are still in development. Automatic learning is off.
4. **Contact details.** Add [Insights](features/Contact_Insights_and_Activity_Log.md)
   alongside Contact memory and Conversation continuity. Keep reply rules as
   the default view. Show recorded messages by direction and authorship, recent
   activity without message text, and coverage limits. Do not infer interventions
   from routine manual sends or edited drafts. Add contact-specific writing
   style and instructions separately from account profiles.
5. **Assistant.** Add search, digests, reminders and commitment tracking.
   Bound delegated tasks by objective, allowed actions and stopping conditions.
   Hand control back to the owner and report what actually happened.
6. **Scheduling.** Propose calendar entries and time-zone-aware greetings.
   Require explicit approval of recipients, timing and content before scheduling.
7. **Attachments and personalization.** Explore larger videos with bounded
   storage, stickers, GIF search, documents, camera capture, contact sharing
   and wallpaper. Raising the video cap alone can exhaust the download budget.
8. **Feasibility checks.** Assess status publishing, calls and generated media
   against transport support, privacy and cost before promising them.

Commercial billing, licensing and multi-owner hosting belong to a separate product.
