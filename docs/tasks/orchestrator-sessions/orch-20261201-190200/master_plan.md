# Otherme Master Orchestration Plan

- **Session ID:** `orch-20261201-190200`
- **Orchestrator:** Antigravity (Gemini 4 Neon)
- **Primary Coding Model:** GPT-6.2 Sol (`takomi` / `openai/gpt-6.2-sol`)
- **Hosting Strategy:** Headless VPS (`otherme.service` systemd user unit on `127.0.0.1:3210`) served privately via Tailscale Serve HTTPS (`https://vmi3718003.tailb6e2d3.ts.net:3210`).
- **Client Strategy:** Web app / PWA + Android APK (iterate on backend + web app first for fast VPS feedback loops while keeping React Native / Expo cross-platform clean for APK builds).
- **Baseline Commit:** `0f823fa` (`feat: add headless VPS launcher, gzip snapshots, stale-draft send, and WhatsApp fixes`, 615/615 tests passing).

## Skills Registry

| Skill | Absolute Path | Applies To |
| --- | --- | --- |
| `takomi` | `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/takomi/SKILL.md` | Orchestration, lifecycle gates |
| `engineering-principles` | `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/engineering-principles/SKILL.md` | All backend/core/script tasks |
| `code-intelligence` | `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/code-intelligence/SKILL.md` | Phase 2 root-cause debugging |
| `frontend-ui` | `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/frontend-ui/SKILL.md` | Phase 3 UI/UX passes |
| `unslop-gpt-ui` | `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/unslop-gpt-ui/SKILL.md` | Phase 3 UI copy audit |
| `security-audit` | `/home/dev/.takomi-code/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/skills/security-audit/SKILL.md` | Auth/Tailscale/privacy boundaries |

## Workflows Registry

| Phase | Workflow | Purpose |
| --- | --- | --- |
| Phase 1 | `vibe-build` / `mode-code` | VPS stability, stale-lock fix, reconnect hardening, web rebuild |
| Phase 2 | `mode-debug` / `vibe-build` | Fix missed incoming messages, idle/reopen gaps, contact names, daily reliability |
| Phase 3 | `vibe-design` / `vibe-build` | WhatsApp-dense UI/UX passes (web/PWA first, RN compatible) |
| Phase 4 | `mode-architect` / `vibe-build` | True "Otherme" AI features (writing profile, growing context/compaction, durable ASR, contact memory/insights, copilot) |

## Task Roadmap

| # | Phase | Task | Assigned Model | Status |
| --- | --- | --- | --- | --- |
| 01 | Phase 1 | VPS Stability, Stale Lock Recovery & Tailscale/Reconnect Hardening | GPT-6.2 Sol (`takomi`) | `done` |
| 01b | Phase 1 | Web Reload Performance, Immutable Asset Caching, Non-blocking Fonts & Snapshot Speed | GPT-6.2 Sol (`takomi`) | `done` |
| 02 | Phase 2 | Incoming Message Gaps, Reopen Sync Completeness, Two-Way Reactions/Edits/Deletes, Dismiss-All Drafts & Contact Names | GPT-6.2 Sol (`takomi`) + Direct UI | `done` |
| 02b | Phase 2 | Fix Device-Qualified JID Drops, Pre-Open Event Buffering, Zero-PII Sync Diagnostics & Review Tab Outdated Drafts UX | GPT-6.2 Sol (`takomi`) + Direct UI | `done` |
| 02c | Phase 2 | Decrypt Native WhatsApp `secretEncryptedMessage` Edits & Patch Baileys `deviceSentMessage` Secret Preservation | GPT-6.2 Sol (`takomi`) | `done` |
| 03 | Phase 2 | Daily-Use Reliability & Notifications (Web/PWA + Live Verification) | GPT-6.2 Sol (`takomi`) | `planned` |
| 04 | Phase 3 | UI/UX Polish Passes (Otherme UI Brief — Inbox, Conversation, Drafts, Desktop, Settings) | GPT-6.2 Sol (`takomi`) | `planned` |
| 05 | Phase 4 | True "Otherme" AI: Writing Profile, Growing Context & Compaction, Durable ASR | GPT-6.2 Sol (`takomi`) | `planned` |
| 06 | Phase 4 | Contact Memory, Insights & Smarter Assistant Copilot | GPT-6.2 Sol (`takomi`) | `planned` |
