# memory.md — TabBridge Project Memory & Handoff

> **Last updated:** 2026-12-27  
> **Status:** Milestones 0, 1, 2, and 3 Complete (verified in Chrome & Brave); Milestone 4 paused until explicitly requested  
> **Sources of truth:** [AGENT.md](AGENT.md) (agent workflow & guardrails) and [PLAN.md](PLAN.md) (product & engineering plan). If they conflict, stop and ask the owner.

---

## 1. Project Overview

**TabBridge** (codename) is a privacy-first, local-first tab continuity system for **Google Chrome** and **Brave** on **macOS** (Phase 1: same machine).

- **Goal:** Make tabs across Chromium-based browsers feel like one shared workspace without cloud accounts, telemetry, or content scripts.
- **Core Stack:**
  - **Extension:** TypeScript + Manifest V3, minimal HTML/CSS UI (no heavy UI frameworks).
  - **Local Core / Native Host:** Python 3 (stdlib first), SQLite for durable state, Unix domain socket for local IPC/fan-out (if separate host processes require a broker).
- **Phase 1 Default Mode:** **Shared Tab Shelf** (view remote tabs, one-click open locally without closing source tab). Selected-tab transfer (M2) and opt-in one-way live mirroring (M3) come later. Cross-device encrypted sync (M4) is out of scope until explicitly requested.

---

## 2. Verified Environment & Repo State

Checked on `2026-12-27` (read-only):
- **OS:** macOS `27.3.1` (Build `26C91`)
- **Python:** `3.13.7`
- **Node.js / npm:** `v26.3.0` / `11.16.0`
- **Google Chrome:** `159.0.8154.113` (`/Applications/Google Chrome.app`)
- **Brave Browser:** `159.1.101.68` (`/Applications/Brave Browser.app`)
- **Git:** Not yet initialized (`not a git repository`).

---

## 3. File Structure

### Current files
```text
Chrome Sync Extension/
├── AGENT.md      # Agent rules, permissions, guardrails, milestone workflow
├── PLAN.md       # Full product & engineering plan (status: Proposed)
└── memory.md     # This file (project state, checklist, quick reference)
```

### Planned layout (from `PLAN.md` §4.5 — create only as needed, no empty placeholders)
```text
tabbridge/
├── AGENT.md, PLAN.md, README.md, memory.md, .gitignore
├── docs/          # protocol.md, security.md, decisions/ (ADRs)
├── extension/     # manifest.json, src/{background,popup,options,shared,platform}/, assets/, tests/
├── native/        # host/, core/, ipc/, storage/, policy/, tests/
├── scripts/       # install-macos.sh, uninstall-macos.sh, dev-check.sh
└── data/          # runtime only; MUST be gitignored
```

---

## 4. Progress Checklist

### Pre-Milestone 0
- [x] `AGENT.md` and `PLAN.md` authored
- [x] Environment & browser versions verified
- [x] `memory.md` created
- [x] Git repository & `.gitignore` initialized (must ignore runtime `data/`, build outputs, secrets, venvs)

### Milestone 0 — Verify Assumptions & Spike the Bridge *(COMPLETE)*
- [x] Build MV3 extension spike (`extension/manifest.json`, `src/background/service_worker.ts`, `src/popup/`, `src/shared/`) with deterministic key (`febgngpapfbjfaeepadcfiigiigbeang`)
- [x] Build Python native host adapter (`native/host/nm_host.py`) and UDS broker (`native/core/broker.py`) with strict v1 schema validation and `0600` IPC secret auth
- [x] Verify two separate host processes sharing one broker + fan-out + schema validation via `scripts/dev-check.sh` (TypeScript build + 8 Python tests passed)
- [x] Create `scripts/install-macos.sh`, `scripts/uninstall-macos.sh`, and ADR [docs/decisions/0001-native-messaging-ipc.md](docs/decisions/0001-native-messaging-ipc.md)
- [x] Owner approval & run `scripts/install-macos.sh` (installed Chrome & Brave `NativeMessagingHosts/com.tabbridge.host.json` + runtime in `~/Library/Application Support/TabBridge`)
- [x] Manual verification: loaded unpacked `extension/` in Chrome (`159.0.8154.113`) and Brave (`159.1.101.68`); both show Connected and status correctly

### Milestone 1 — Shared Tab Shelf MVP *(COMPLETE)*
- [x] Shared extension codebase & build scripts (`extension/src/{background,popup,options,shared}/`)
- [x] Browser/profile identity (`browser_instance_id`, `browser_family`, `profile_label`)
- [x] Tab event capture + local privacy/URL filtering (incognito, sensitive paths/params, user `excludedDomains`)
- [x] Startup/reconnect full-snapshot reconciliation
- [x] Local core state in SQLite (`native/storage/db.py`) with event deduplication & 7-day retention pruning
- [x] Shared Tab Shelf popup (`extension/src/popup/`) with search/filter, browser pills, and one-click local open (source stays open)
- [x] Pause/resume & excluded-domain settings (`extension/src/options/`)
- [x] Minimal diagnostics (no raw URLs) + docs (`README.md`, `docs/protocol.md`, `docs/security.md`) + 9/9 automated tests (`./scripts/dev-check.sh`)
- [x] Manual verification in Chrome & Brave (open/close/navigate tabs, click Open, pause/resume, exclude domain, incognito)

### Milestone 2 — Selected-Tab Transfer & Usability *(COMPLETE)*
- [x] Send current tab action (popup **Send Current Tab**, context menu **Send tab to other browser**, shortcut `Cmd+Shift+Y` / `Alt+Shift+T`)
- [x] Opt-in **Move mode** (popup **Move mode** toggle, context menu **Move tab to other browser (close here)**, command `move-current-tab`; closes source tab only after `ack`)
- [x] Profile-grouped colored boxes + `#xxxx` short signatures in popup header, destination selector, and box headers
- [x] Multi-select transfer (**Send Multiple** tab in popup with Select All + **Send Selected**)
- [x] Destination browser/profile selector (`connected_peers` from `remote_state`)
- [x] Configurable duplicate URL policy (`always_new`, `focus_existing`, `ask` with inline prompt & queued badge)
- [x] Transfer deduplication (`event_id` in SQLite `seen_events` + `tabbridge_seen_deliveries` in extension)
- [x] Immediate `DELETE` for closed/paused/disconnected tabs in SQLite + 5s idle auto-exit in `broker.py`
- [x] Automated checks passing (`./scripts/dev-check.sh`: TypeScript build + 11/11 Python tests)
- [x] Manual verification in Chrome & Brave (transfer single/multiple tabs, move mode, profile boxes/signatures, duplicate policy)

### Milestone 3 — Opt-In Mirroring *(COMPLETE)*
- [x] ADR [docs/decisions/0002-opt-in-mirroring.md](docs/decisions/0002-opt-in-mirroring.md) specifying one-way selected-tab mirror semantics
- [x] SQLite `mirrors` table with explicit source/target mapping, ownership check, `event_id` deduplication, and monotonic `sequence`
- [x] Protocol messages (`mirror_start`, `mirror_bind`, `mirror_update`, `mirror_control`, `mirror_deliver`, `mirror_state`) with `causation_id` loop prevention
- [x] Popup **Mirrors** view (**Mirror Current Tab**, **Pause/Resume**, **Unpair**); no automatic tab closure
- [x] Automated checks passing (`./scripts/dev-check.sh`: TypeScript build + 14/14 Python tests)
- [x] Manual verification in Chrome & Brave (mirror tab, navigate source, pause/resume, unpair)

### Milestone 4 — Cross-Device *(Blocked until explicitly requested)*
- [ ] Threat model, device identity/pairing/revocation, E2E encrypted transport, offline queue

---

## 5. Non-Negotiable Guardrails (Quick Reference)

1. **Privacy & Data Minimization:**
   - **Never** collect: cookies, passwords/credentials, auth state, page DOM/text, form values, screenshots, clipboard, browsing history, downloads, bookmarks, network traffic, keystrokes.
   - **Exclude** incognito/private windows in MVP.
   - **Never log full URLs by default** (use event IDs, browser labels, error codes, redacted hostnames).
   - **Forbidden permissions** without explicit owner approval: `cookies`, `history`, `webRequest`, `debugger`, `<all_urls>`, content scripts.
2. **Offline / Local-Only (Phase 1):**
   - No external network requests, cloud sync, analytics, telemetry, or exposed TCP/HTTP listeners.
3. **Native Messaging & IPC Security:**
   - Treat extension messages as untrusted; validate `protocol_version`, message type, fields, lengths, and payload size; reject unknown fields/types.
   - **Keep `stdout` exclusively for Native Messaging frames**; log to `stderr` or a rotating local file.
   - Restrict Unix socket, secret, and SQLite permissions to current user (`0600`/`0700`); authenticate local IPC peers.
   - Never execute shell strings or arbitrary paths from IPC; never store long-lived secrets in extension source.
4. **MV3 Reliability & Performance:**
   - Register listeners synchronously at module top level; persist required state (service workers suspend/restart anytime).
   - Event-driven only: no periodic full-tab polling, no busy loops, coalesce rapid updates, reconcile via snapshot on startup/reconnect.
   - Never auto-close source or destination tabs.
5. **Owner Approval Required Before:**
   - Destructive actions / overwriting existing work; global installs or shell/profile edits; registering `launchd` jobs or native messaging manifests (explain exact paths first); opening network ports; adding cloud/telemetry/broad permissions/incognito collection/auto-close/two-way mirroring; committing/pushing to Git.

---

## 6. Key Architecture Notes for Next Agent

- **Process Model Risk:** Chrome and Brave Native Messaging likely spawn separate native-host processes per extension connection. Prove this in Milestone 0 before writing full core logic; prefer thin per-connection host adapters talking over an authenticated Unix domain socket to a single local broker owning SQLite.
- **Transport-Independent Protocol:** Keep extension ↔ core JSON schemas decoupled from Native Messaging/UDS so Phase 3 remote transport can reuse the sync model.
- **Identifiers:** Never use raw URLs as primary keys. Use opaque UUIDs (`browser_instance_id`, `tab_instance_id`, `event_id`, `origin_event_id`/`causation_id`) + monotonic `sequence` / `revision`.
- **Dependencies:** Keep minimal and pinned. Use project-local Python venv and project-local Node deps. No Flask/FastAPI/React/Redis/Docker/ORM unless a concrete need is proven and recorded.

---

## 7. Immediate Next Step

Start **Milestone 0**:
1. Initialize `.gitignore` (and `git init` if desired/appropriate — confirm before committing).
2. Create the smallest MV3 extension + Python Native Messaging host spike.
3. Verify loading in Chrome (`159.0.8154.113`) and Brave (`159.1.101.68`), inspect their extension IDs, and test the native-host process lifecycle + Unix socket fan-out.
4. Document the IPC decision in `docs/decisions/` and update this `memory.md` and `PLAN.md`.
