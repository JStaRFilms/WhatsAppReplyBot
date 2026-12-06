# Otherme

WhatsApp-like Expo client, Windows Node backend, SQLite and OpenRouter GPT-6 Luna.

## Daily use on this PC and Android

Install `.runtime/releases/Otherme-0.1.2.apk` over the existing Android app without
uninstalling it or clearing app data. Updating from 0.1.1 needs no backend restart
or account re-link. If upgrading from 0.1.0, update the backend and APK together;
old clients fail closed rather than accessing a different profile. Double-click
`Otherme.cmd` if the PC service is not running, and keep its status window open. The APK has embedded JS;
Metro and Expo Go are not needed. The launcher uses this PC's Node24 and existing
project dependencies, not a portable installer for other computers.

In phone Settings, use the PC Wi-Fi service URL, initially
`http://192.168.100.5:3210`, and the private token from `.runtime/owner-token.txt`.
Enter it once and Connect. The standalone app has separate secure storage from
Expo Go. Type Q in the PC status window to stop its own backend gracefully, or P
for a private pairing QR. An already-running service must match this account/token
before the launcher attaches; it will not stop a service it did not start.

The approved release certificate and APK contents are verified. Phone launch,
microphone/camera/speaker and background behavior still need owner checks.
Signing secrets stay in ignored `.env` and `.runtime/signing/`; back up both.
See `docs/features/Daily_Use_Build.md` for build evidence and limitations.

Settings now has **Use another number**, **Return to preserved profile**, and
**Repair this number**, each with explicit confirmation. A changed profile starts
disconnected with AI off. Original history is preserved separately. If prompted,
select **Continue with this profile**, then use Connect WhatsApp to pair it.
The regular inbox hides contact-only rows; search can still find them. Bottom tabs
now include the Android navigation inset. See `docs/features/Account_Switching.md`.

## Browser app in the current source

Batch1 browser support is implemented, but the combined release and final assets
are still pending visual integration and review. It is not part of the installed
0.1.2 Android update. Once the public assets are prepared, D in Otherme.cmd opens
`http://127.0.0.1:3210/` on this PC. The backend serves the app itself; daily use
needs no Metro or second service. A source checkout can rebuild the public assets
with `pnpm desktop:build` using its existing local tools.

The source uses separate Create profile, Switch profile, Link WhatsApp and Relink
this profile actions. It distinguishes PC authentication, profile acceptance,
WhatsApp connection and AI permission. Returning to the foreground refreshes reads
without replaying sends or approvals. Native Link can request a private QR on the
owning PC; P remains fallback. A viewer launch acknowledgment is not proof the QR
is visible. The browser renders its own QR without requesting another window.

Q now reports the shutdown drain phase. If exit cannot be verified, ownership and
the launcher lock remain. Do not delete the lock to bypass that condition. Actual
Windows viewer/browser and phone mic/keyboard behavior remain release checks.

## Development live connection

Use Node 24 and pnpm 10. Keep the PC awake and on the same trusted Wi-Fi as your
phone. The backend key belongs in the ignored `.env`, not the mobile app.

```sh
pnpm install
pnpm backend:live
```

In another terminal:

```sh
pnpm mobile:web
```

1. Open http://localhost:8081/settings on the PC and select **Connect**.
2. Select **Connect WhatsApp**. On your phone, open WhatsApp → Linked devices →
   Link a device and scan the QR on the PC.
3. Select **Enable AI** to permit paid OpenRouter drafting with selected chat
   context. Default eligible chats draft only. Automatic sends need an explicit
   contact mode and an active confirmed delegation limit.

Pairing uses unofficial Baileys and carries the previously accepted account risk.
History availability depends on WhatsApp. It is not a full-history guarantee.

If ports 3210 and 8081 are already in use, the services may already be running.
Open http://localhost:8081 instead of starting a second copy. Port 8081 is the app;
3210 is its backend. http://localhost:3210/v1/health checks backend availability.

## Android over Wi-Fi

Run `pnpm mobile` for Expo Go SDK 57, or connect Expo Go to the existing Metro
server. Settings defaults to the development host's address.

Use the **WiFi** service address printed by the backend, not a virtual adapter.
The address is `http://<PC-Wi-Fi-IP>:3210` and can change with DHCP. Check the
Wi-Fi IPv4 address with `ipconfig` if an old saved address stops working.
Enter the service token from `.runtime/owner-token.txt` in phone Settings and
select **Connect**. Keep the token private. It is not your OpenRouter key.

The phone browser can also use `http://<PC-Wi-Fi-IP>:8081/settings`. For Expo Go,
open `exp://<PC-Wi-Fi-IP>:8081`. Native behavior still needs owner-device testing. Windows Firewall may require allowing
Node on the private network. No firewall settings were changed automatically.
Do not expose these HTTP development servers to the internet.

## Sending and control

**Send reply** approves and sends a draft. Your sent messages start a five-minute
cooldown, reset by each new send. At expiry, unanswered messages can get a draft,
subject to the [daily draft limits](docs/features/Draft_Budget.md). Resume now
skips the timer without resetting the budget. The menu extends it or pauses
indefinitely.

A nonempty composer holds AI. Clearing it releases only the typing hold after ten
seconds. Your unsent text stays on this device and appears as Your draft. Only
composer occupancy goes to the backend. Typing in original WhatsApp remains
unobservable; an owner send starts the cooldown when its event reaches us.

A Needs you card clears after your accepted reply or explicit resumption. Typing
alone does not clear it. Handled dismisses a card without resuming automation.
Filter dots show new activity since your last visit. Avatar counters show unread
messages in Reply without sending WhatsApp read receipts. Recently opened chats
use cached history; initial history waits for bottom positioning. Swipe right to
quote, or hold to react. The composer emoji button opens a picker. A chat is marked
viewed only while visible, focused and at its newest messages.

Accepted transport handoff is not a delivery or read receipt. Unknown outcomes
are not retried. Never-reply contacts cannot be passed to AI. Historical sync
never triggers replies. The assistant supports review, drafting, contact-mode
changes and resumption commands; it is not a general-purpose tool planner yet.

The paperclip opens Gallery or Camera. Selected photos stay local until Send,
with an image preview and optional caption. Owner image sends use the same guarded
outbox and cooldown as text. Unknown outcomes are never automatically retried.

Voice notes have recording, local play/pause/delete preview and explicit Send.
Incoming eligible audio is transcribed with Gemini 3.8 Flash; GPT-6 Luna still
writes text replies. In the installed Android app, tap the mic once to record,
then Stop to preview. Recording stays local until Send. Native startup failures
release the recorder for retry and show feedback beside the mic. A phone browser
needs HTTPS to record; audio-file selection remains available on HTTP web. Audio is capped at 10MB and five minutes. FFmpeg is required.
Older notes already stored as unsupported remain unavailable. See
`docs/features/Voice_Notes.md` for privacy rules and device checks.

The composer uses a microphone when empty, Send with content and Stop while
recording. Resume applies acknowledged state without waiting for a full snapshot.
Original WhatsApp reactions are grouped by actor; reactions support valid single
Unicode emoji, including fire. Eligible automatic replies can show typing and
choose two to five messages, with five-second gaps. Each message uses a reply unit;
owner activity or uncertain outcomes cancel the remaining sequence.

AI waits for five seconds of quiet after the latest incoming message. New messages
reset that window. Draft generation is shared for one conversation turn; outdated
cards stay beside their source message and can be dismissed. AI can quote relevant
messages and sees labeled owner/contact/assistant reactions.

Images, stickers and GIFs now have authenticated previews and model image input.
Animation uses sampled frames, not full-video understanding. View-once, deleted
and expired media are excluded. Old or expired WhatsApp download links can still
be unavailable. GIF decoding needs FFmpeg on the Windows PATH.

Contact settings accept a custom reply count, 24/48-hour runs, an exact end date
or no expiry. Unlimited actions and extended runs require a risk acknowledgment
and exact confirmation. Reactions still consume units. You can pause at any time.

OpenRouter attribution defaults to Otherme with a local app URL and a
hidden-visibility request. Set OPENROUTER_APP_NAME and OPENROUTER_APP_URL in the
backend environment to change attribution. This does not publish the app.

## Offline preview

Stop the live backend, then use `pnpm backend` and `pnpm mobile:web`.
Preview data and live WhatsApp use separate SQLite files. The default preview
needs no API key and sends no real messages.

## Verification

```sh
pnpm typecheck
pnpm test
pnpm --filter @replybot/mobile exec expo export --platform web
```

For release0.1.2,190 focused tests, strict workspace typechecks, web export and
the actual signed Android build/verifier passed. Keyboard avoidance, bounded draft editing,
intelligent chat following and Latest are included. Physical keyboard and mic
behavior still require the owner to try the installed update. Browser checks
verified live Settings, authenticated connection and pairing QR rendering with
no page errors. Owner pairing, synthetic text generation and a paid synthetic
image-recognition request and a synthetic speech-transcription request are verified.
Browser checks cover live-preview
rendering and custom/unlimited/date-based grant confirmation. Real-device
gestures, image downloads and reply quality still need owner verification.

See `docs/features/Live_Integration.md` for implementation and review evidence.
Runtime data, WhatsApp credentials, tokens and `.env` remain ignored.
