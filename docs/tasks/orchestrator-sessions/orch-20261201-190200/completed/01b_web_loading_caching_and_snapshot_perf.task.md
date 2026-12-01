# Task 01b: Fix Slow/Hanging Web Reloads, Asset Caching/Compression, Font Blocking & Snapshot Stall

## 🔧 Agent Setup (DO THIS FIRST)

### Workflow to Follow
> Follow `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/takomi/workflows/mode-code.md`.

### Prime Agent Context
> Read `docs/Coding_Guidelines.md` and inspect the files listed in Scope below before editing.

### Required Skills
> Read `SKILL.md` before implementing:
>
> | Skill | Path | Why |
> | --- | --- | --- |
> | `engineering-principles` | `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/engineering-principles/SKILL.md` | Fast, minimal, boundary-safe fixes |

---

## Objective

Fix the live issue where reloading the Otherme web app over Tailscale after being idle spins forever or takes many seconds to load.

## Confirmed Live Root Causes (Measured on VPS)

1. **Zero browser caching on 5.2 MB of immutable static assets (`services/backend/src/desktop.ts`)**:
   - `desktop.ts:52` sends `Cache-Control: no-store` on EVERY static asset, including content-hashed bundles (`/_expo/static/js/web/entry-<hash>.js` = **3.7 MB raw / 717 KB gzipped**) and four `.ttf` Inter fonts (**336 KB × 4 = 1.35 MB**).
   - Every reload forces the browser to re-download ~2.1 MB from scratch over Tailscale (146ms RTT).
   - Furthermore, `server.ts` does NOT gzip `font/ttf` (only `application/json|text/|image/svg+xml`), so all 1.35 MB of fonts transfer completely uncompressed.
   - And `desktop.ts` calls `readFileSync(file)` + `server.ts` calls synchronous `gzipSync` on the 3.7 MB JS file on every hit, blocking Node's event loop.

2. **Blank white screen blocked on 4 uncached `.ttf` fonts (`apps/mobile/app/_layout.tsx`)**:
   - `_layout.tsx:33` has `if (!loaded && !error) return null;`.
   - On web, this renders a completely blank/spinning page until all 4 uncompressed 336 KB `.ttf` font files finish downloading. If any font request stalls on a waking Tailscale/NAT link, the site appears completely dead.

3. **Synchronous 0.8s–1.2s event-loop freeze on every `/v1/snapshot` poll (`services/backend/src/server.ts` & `packages/core/src/store.ts`)**:
   - Measured live on loopback against the 4.7 MB SQLite DB:
     - `/v1/snapshot` raw (390 KB): **795 ms**
     - `/v1/snapshot` gzip (63 KB): **1,218 ms**
   - Because `snapshot()` + `ClientSnapshot.parse(...)` + `gzipSync(...)` all run synchronously on Node's single thread every 4 seconds per connected client, polling stalls static file serving and other HTTP requests!

## Requirements

### 1. Fast, Cached, Non-blocking Static Asset Serving (`services/backend/src/desktop.ts` & `services/backend/src/server.ts`)
- **Keep `Cache-Control: no-store`** on:
  - All HTML SPA routes (`/`, `/settings`, `/review`, `/assistant`, `/conversation/*`) so deploys immediately pick up new hashed bundles.
  - All `/v1/*` API and media routes (privacy invariant — never cache private chat data or media in shared/browser caches).
- **Immutable browser caching for hashed static assets** (`/_expo/static/*` and `/assets/*` with a content hash in the filename, e.g. `-[0-9a-f]{8,}\.` or `\.[0-9a-f]{8,}\.`):
  - Set `Cache-Control: public, max-age=31536000, immutable` (or `private, max-age=31536000, immutable` — `private, max-age=31536000, immutable` is great for a private app while giving full persistent browser disk cache!) + weak/strong `ETag` + `If-None-Match` -> `304 Not Modified`.
  - Non-hashed static assets like `/favicon.ico`: `Cache-Control: private, no-cache` + `ETag` + `304 Not Modified`.
- **In-memory asset cache + pre-compression in `desktop.ts`**:
  - Cache validated static asset buffers (raw + pre-gzipped for compressible types: `.js`, `.css`, `.svg`, `.ttf`, `.otf`) keyed by `(resolvedPath, mtimeMs, size)` with a bounded cap (e.g., max entries / max total bytes like 32 MB) so `pnpm desktop:build` immediately invalidates stale entries while repeat loads never hit `readFileSync` or `gzipSync`!
  - Preserve ALL existing symlink, hidden-path, path-traversal, and route-prefix security checks in `desktop.ts`.
- **Non-blocking compression in `server.ts`**:
  - Replace synchronous `gzipSync` in `onSend` with async `gzip` (`promisify(zlib.gzip)`) so compressing API responses never blocks the Node event loop, and include `font/ttf` / `font/otf` if not already pre-compressed by `desktop.ts`.

### 2. Unblock Web First Paint from Font Loading (`apps/mobile/app/_layout.tsx`)
- On web (`process.env.EXPO_OS === 'web'` or `Platform.OS === 'web'`), do NOT return `null` while `useFonts` is loading! Render immediately so the app shell paints right away with system sans-serif fallback while Inter loads in the background.
- Keep native behavior intact (or safe) and verify all mobile tests still pass.

### 3. Eliminate the 0.8s–1.2s `/v1/snapshot` Event-Loop Stall (`services/backend/src/server.ts` & `packages/core/src/store.ts`)
- Investigate why `snapshot()` takes ~800ms on a multi-thousand-contact / multi-hundred-KB snapshot (e.g. `ClientSnapshot.parse(...)` re-validating every already-validated object on every poll, repeated `historyGroup`/`effectiveConversation` loops, `sqlite` hot-path work, etc.).
- Optimize the hot path safely (e.g., avoid redundant full-tree `Zod.parse` re-validation or repeated per-conversation lookups where already typed/validated, AND/OR add safe short-lived/version-keyed snapshot serialization caching invalidated on any store mutation, WhatsApp state change, consent change, or active cooldown/permitted-hours transition).
- Be super careful with correctness: NEVER serve stale snapshot data after ANY write, incoming WhatsApp event, receipt, draft, outbox, view, consent, instruction, contact-name, or time-dependent state change (like cooldown expiry or permitted-hours boundary)! Keep `serverTime: now()` accurate (or update it cheaply) and keep `Cache-Control: no-store` on `/v1/snapshot`.
- Verify with a synthetic benchmark test (e.g. in `sparse-snapshot.test.ts`) that snapshot building + serialization + gzipping is dramatically faster and does not regress any contract/security behavior.

## Scope & Files to Inspect

- `services/backend/src/desktop.ts`
- `services/backend/src/server.ts`
- `packages/core/src/store.ts`, `packages/core/src/workflow.ts`
- `apps/mobile/app/_layout.tsx`, `apps/mobile/lib/theme.ts`
- `services/backend/test/desktop.test.ts`, `services/backend/test/exported-assets.test.ts`, `services/backend/test/sparse-snapshot.test.ts`

## Safety Constraints (STRICT)

- NEVER touch `.env`, `.runtime/owner-token.txt`, `.runtime/whatsapp-auth`, or `.runtime/whatsapp.sqlite` (do not read private chats!).
- NEVER relax `Cache-Control: no-store` on `/v1/*` routes or HTML SPA routes.
- NEVER relax path-traversal, symlink, or hidden-path security checks in `desktop.ts`.
- Do NOT commit or restart `otherme.service` (orchestrator will review, commit, and restart live).

## Definition of Done

1. Hashed static assets serve with `immutable` caching, `ETag`/`304`, in-memory pre-gzipped buffers (including `.js` and `.ttf`), while HTML SPA routes and `/v1/*` keep `no-store`.
2. Async `gzip` replaces blocking `gzipSync` on the hot `onSend` path.
3. Web no longer returns `null` / blank screen while fonts load.
4. `/v1/snapshot` hot path is measurably faster without sacrificing freshness or correctness.
5. Focused tests added/updated for caching headers, `304`, font/JS compression, web first-paint, and snapshot speed/freshness.
6. `pnpm typecheck`, `pnpm test`, and `pnpm desktop:build` all pass 100%.
