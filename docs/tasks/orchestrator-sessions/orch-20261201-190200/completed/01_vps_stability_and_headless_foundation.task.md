# Task 01: VPS Stability, Stale Lock Recovery & Tailscale/Reconnect Hardening

## 🔧 Agent Setup (DO THIS FIRST)

### Workflow to Follow
> Follow `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/takomi/workflows/mode-code.md` (read it first if available).

### Prime Agent Context
> Read `README.md`, `docs/Coding_Guidelines.md`, and inspect the exact files listed in Scope below before making edits.

### Required Skills
> Read each skill's `SKILL.md` before implementing:
>
> | Skill | Path | Why |
> | --- | --- | --- |
> | `engineering-principles` | `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/engineering-principles/SKILL.md` | Clean, minimal, boundary-safe code changes |

---

## Objective

Make Otherme's headless VPS deployment (running via `systemd --user` `otherme.service` on `127.0.0.1:3210` behind Tailscale Serve HTTPS) rock-solid, self-healing on restarts, and resilient over Tailscale connections — without breaking any existing safety invariants or local PC launcher tests.

## Background & Confirmed Issues

1. **Stale `launcher.lock` crash loop on VPS restarts (`scripts/start-otherme.mjs`)**:
   - `start-otherme.mjs` creates `.runtime/launcher.lock` as a 0-byte file via `openSync(lockPath, 'wx', 0o600)`.
   - On `otherme.service` crash/SIGKILL/unclean reboot, `.runtime/launcher.lock` stays on disk and blocks every subsequent systemd restart permanently with:
     `Another launcher is open or its lock remains after a crash. Ownership could not be verified. Nothing was started or removed.`
   - Also, when the backend child exits unexpectedly in `--headless` mode, verify the launcher exits with a non-zero exit code (unless `stopRequested` via `SIGTERM`/`SIGINT`) so `systemd`'s `Restart=on-failure` actually restarts it cleanly!
   - Also in `--headless` mode, `start-otherme.mjs` still logs Windows/LAN instructions (`Use your Wi-Fi adapter address. DHCP may change it... Type Q and press Enter...`). Make headless logging accurate and concise.

2. **Connection & WhatsApp stability audit over Tailscale Serve**:
   - The owner reports the current Tailscale + VPS setup feels unstable.
   - Audit and fix real stability weaknesses in:
     - `services/backend/src/whatsapp.ts`: Baileys long-running VPS reconnect behavior (transient disconnects, stream/keepalive drops, backoff, ensuring we reconnect cleanly on recoverable disconnects while NEVER reconnecting after logged-out/conflict/bad-session, and cleanly clearing timers on stop).
     - `services/backend/src/server.ts`: HTTP server timeouts/keepalive/CORS/IP checks when proxied via Tailscale Serve (`127.0.0.1:3210` with `OTHERME_ALLOWED_ORIGINS`).
     - `apps/mobile/lib/api.ts`, `apps/mobile/lib/app-state.tsx`, `apps/mobile/lib/foreground.web.ts`: client polling, request timeouts, transient network error handling, and tab/app foreground recovery so brief Tailscale hiccups or sleeping tabs recover smoothly instead of flapping offline or stalling.
   - Do NOT invent speculative big rewrites or add external dependencies unless strictly justified. Fix actual, concrete issues found in the code and report every finding clearly.

3. **VPS-accurate connection UI copy (light touch, non-breaking)**:
   - Inspect `apps/mobile/app/(tabs)/settings.tsx` (and any related connection strings) where hardcoded "PC service / Windows PC / trusted Wi-Fi" phrasing misleads a VPS+Tailscale user, ONLY if changing it keeps tests clean (update any affected tests explicitly if needed). Be careful not to break accessibility labels or test selectors unnecessarily.

## Scope & Files to Inspect

- `scripts/start-otherme.mjs`
- `scripts/launcher-service.mjs`
- `scripts/test/launcher.test.mjs`, `scripts/test/profile-launcher.test.mjs`
- `services/backend/src/index.ts`, `services/backend/src/server.ts`, `services/backend/src/whatsapp.ts`
- `apps/mobile/lib/api.ts`, `apps/mobile/lib/app-state.tsx`, `apps/mobile/lib/foreground.web.ts`
- `apps/mobile/app/(tabs)/settings.tsx`

## Safety & Invariant Constraints (STRICT)

- **NEVER** forcibly kill another process (`kill -9` / PID kill of unknown processes) or bypass verified backend drain on graceful stop.
- **Stale lock recovery rules:**
  - Store JSON metadata in `launcher.lock`: `{ pid, rootId, instanceId, startedAt, headless }`.
  - When `EEXIST` occurs during startup (remember `ensureService` has already verified no live backend is listening on port 3210 before calling `start()`):
    - Parse the lock file.
    - If `pid` is a positive integer and `process.kill(pid, 0)` succeeds (or throws `EPERM`), the lock holder is **alive** -> FAIL CLOSED (do not remove lock).
    - If `pid` is dead (`ESRCH`) AND `rootId` matches this checkout (or if `--headless` and the lock is a legacy 0-byte empty file left from an older crash while port 3210 is unoccupied), unlink the stale lock and retry `openSync(lockPath, 'wx', 0o600)` once. If the retry hits `EEXIST`, another launcher won the race -> FAIL CLOSED.
  - Extract the lock acquisition/release helper into a testable module (e.g., `scripts/launcher-lock.mjs` or inside `scripts/launcher-service.mjs`) so unit tests exercise every branch cleanly!
- **NEVER** read, print, modify, or commit `.env`, `.runtime/owner-token.txt`, `.runtime/whatsapp-auth`, or `.runtime/whatsapp.sqlite`.
- **NEVER** trigger real WhatsApp sends, paid OpenRouter calls, or restart `otherme.service` (the orchestrator handles restarting the live systemd service after reviewing your changes).

## Definition of Done

1. Stale `launcher.lock` recovery implemented cleanly with unit tests covering:
   - Fresh lock acquisition writes metadata and cleans up on release.
   - Live holder PID is refused (fail closed).
   - Dead holder PID (`ESRCH`) with matching `rootId` is reclaimed safely.
   - Legacy 0-byte lock in headless mode is reclaimed safely; in non-headless mode it remains fail-closed.
   - Unexpected child exit in `--headless` mode exits non-zero so systemd restarts cleanly.
2. Concrete stability findings in `whatsapp.ts`, `server.ts`, and `app-state.tsx`/`api.ts` fixed with focused tests.
3. `pnpm typecheck` passes with 0 errors.
4. `pnpm test` passes 100% (all core, backend, mobile, and packaging suites).
5. `pnpm desktop:build` succeeds and updates `apps/mobile/dist`.
6. Concise summary of all root causes found, exact files changed, tests added, and verification output.
