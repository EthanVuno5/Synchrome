# memory.md — TabBridge Project Memory & Agent Handoff

> **Last updated:** 2026-12-27  
> **Current State:** **Milestones 0, 1, 2, and 3 COMPLETE** (verified automatically + manually in Chrome & Brave). **Milestone 4 (Cross-Device) is PAUSED** until explicitly requested by the owner.  
> **Sources of truth:** [AGENT.md](AGENT.md) (workflow, permissions, guardrails) and [PLAN.md](PLAN.md) (product & engineering plan).

---

## 1. Environment & Tooling (Verified)

- **OS:** macOS `27.3.1` (Build `26C91`)
- **Python:** `3.13.7` (`/Library/Frameworks/Python.framework/Versions/3.13/bin/python3`; note macOS GUI apps have minimal `PATH` where `/usr/bin/python3` is `3.9.6`, so `install-macos.sh` pins the exact `python3` binary in `nm_host.sh` and all Python code stays 3.9+ compatible with `from __future__ import annotations`).
- **Node.js / npm:** `v26.3.0` / `11.16.0`
- **Target Browsers:** Google Chrome `159.0.8154.113`, Brave Browser `159.1.101.68`
- **Deterministic Extension ID:** `febgngpapfbjfaeepadcfiigiigbeang` (via `"key"` in `extension/manifest.json`)
- **Git:** Initialized with `.gitignore` (excludes `data/`, `node_modules/`, `extension/dist/`, `__pycache__/`, `*.db`, `*.sock`, `*.log`, `*.pem`).

---

## 2. Complete Repository File Map

```text
Chrome Sync Extension/
├── AGENT.md                                  # Agent rules, privacy guardrails, milestone workflow
├── PLAN.md                                   # Product & engineering plan (M0–M3 marked COMPLETE)
├── README.md                                 # End-user guide (setup, modes, shortcuts, settings, uninstall)
├── memory.md                                 # This handoff file
├── .gitignore
├── docs/
│   ├── protocol.md                           # Protocol v1 overview
│   ├── security.md                           # Phase 1 data minimization & IPC hardening
│   └── decisions/
│       ├── 0001-native-messaging-ipc.md      # Thin nm_host.py -> authenticated UDS -> single broker.py
│       └── 0002-opt-in-mirroring.md          # Mirroring ownership, causation_id, loop prevention
├── extension/
│   ├── manifest.json                         # MV3, fixed key, permissions: tabs, storage, nativeMessaging, contextMenus
│   ├── package.json                          # "type": "module", typescript 5.7.3, @types/chrome 0.0.287; `npm test`
│   ├── tsconfig.json                         # ES2022 + bundler, strict: true, outDir: ./dist
│   ├── tests/filter.test.mjs                 # 3 Node `node:test` unit tests for filter & domain normalization
│   └── src/
│       ├── shared/
│       │   ├── protocol.ts                   # All TS protocol v1 types, LocalBridgeStatus, TabBridgeSettings
│       │   ├── filter.ts                     # filterAndRedactTab(), isDomainExcluded() (incognito, OAuth, params)
│       │   └── settings.ts                   # getSettings(), saveSettings(), normalizeDomains(), normalizeHexColor()
│       ├── background/service_worker.ts      # Top-level listeners, connectNative, window ordering, transfer/move,
│       │                                     # 1-way/2-way/whole-browser mirrors, dynamic context menus, settings sync
│       ├── popup/
│       │   ├── popup.html                    # 4-mode UI (Shelf/Send/Move/Mirrors), profile boxes, light-forced select
│       │   └── popup.ts                      # Renders remote/local profile+window boxes, multi-select, mirror controls
│       └── options/
│           ├── options.html                  # Settings UI (enabled, showFullUrl, duplicatePolicy, profile, excludedDomains)
│           └── options.ts                    # Loads/saves settings, notifies SW (`settings_updated`), live storage listener
├── native/
│   ├── host/nm_host.py                       # Thin Native Messaging stdio <-> UDS adapter (stdout strictly for frames)
│   ├── core/
│   │   ├── auth.py                           # Runtime dir (~/Library/Application Support/TabBridge/data), 0600 ipc.secret, flock
│   │   ├── protocol.py                       # Strict v1 schema validation, MAX_MESSAGE_BYTES=256KB, validate_tab_url()
│   │   └── broker.py                         # selectors.DefaultSelector UDS broker, 5s idle auto-exit, routing & fan-out
│   ├── ipc/framing.py                        # 4-byte little-endian length-prefixed JSON framing for stdio & sockets
│   ├── storage/db.py                         # SQLite WAL store (instances, tabs, seen_events, mirrors, browser_mirrors, shared_settings)
│   └── tests/
│       ├── test_protocol.py                  # Schema & URL policy tests
│       ├── test_storage.py                   # Snapshot reconciliation, dedup, shared_settings version reset tests
│       ├── test_mirror.py                    # 1-way/2-way mirror, sequence, force sync, close-sync, browser_mirror tests
│       └── test_broker_integration.py        # Multi-host subprocess integration test over UDS
└── scripts/
    ├── install-macos.sh                      # Copies native/ to ~/Library/Application Support/TabBridge/ & registers manifests
    ├── uninstall-macos.sh                    # Removes manifests & runtime (--purge-data deletes data/ too)
    └── dev-check.sh                          # Runs `npm run typecheck && npm test` + `python3 -m unittest discover`
```

---

## 3. Architecture & Key Implementation Details

1. **macOS TCC Constraint (Why `install-macos.sh` copies `native/`):**
   - Chrome/Brave GUI child processes cannot reliably execute scripts inside `~/Documents/`. Therefore `install-macos.sh` copies `native/` to `~/Library/Application Support/TabBridge/native/`, writes `nm_host.sh` (pinning `python3` and `TABBRIDGE_DATA_DIR=~/Library/Application Support/TabBridge/data`), and registers `com.tabbridge.host.json` in both Chrome and Brave `NativeMessagingHosts/` pointing to `nm_host.sh`.
   - **Rule:** Whenever `native/` is modified, run `./scripts/install-macos.sh` (and `pkill -f native.core.broker` if restarting a live broker).
2. **Process Lifecycle & Idle Auto-Exit:**
   - Each browser connection spawns its own `nm_host.py`. Both connect over `broker.sock` (`0600`) authenticated with `ipc.secret` (`0600`, `fcntl.flock` around creation & broker spawn).
   - `broker.py` uses `selectors.DefaultSelector()` (no busy loops) and **auto-exits 5 seconds after the last browser disconnects** (`idle_exit_seconds=5.0`).
   - Closed, paused, and offline tabs are **`DELETE`d immediately** from `tabbridge.db` (`seen_events` keeps UUIDs for 7 days).
3. **Concurrency & Loop Prevention Guards in `service_worker.ts`:**
   - `inboundMessageQueue` serializes all `port.onMessage` handling so `mirror_deliver` (`mode: "close"`/`"update"`) never races with `mirror_state`.
   - `suppressedMirrorNavigations` (5s TTL) prevents 2-way mirror echo loops; `suppressedMirrorCloses` + `closingMirrorTabIds` prevent `Sync Close` loops and stop `ensureBrowserMirrorTabs()` from reopening closing tabs.
   - `inFlightMirrorStarts` (cleared on `mirror_state`, `error`, or 5s TTL) prevents duplicate mirror creation.
   - `last_sequence` (source) and `last_target_sequence` (target) are tracked separately in `mirrors` so 2-way sequences never collide.
   - `getOrAssignTabInstanceId()` preserves existing tab IDs in `tabbridge_tab_ids` (never overwrite with a 1-tab map).
4. **Window Numbering & Same-Profile Transfers:**
   - `getWindowNumberMap()` maintains `tabbridge_window_order` (`1, 2, ...` by opening order) for normal windows and stores `windowNumber` in `RedactedTab.window_local_id`.
   - Remote window targeting uses `<instance_id>@win:<num>` (parsed in `broker.py` `_handle_transfer` -> `target_window_number`).
   - Same-profile window targeting uses `win:<chromeWindowId>` (handled locally in `service_worker.ts`, with local mirrors stored in `tabbridge_local_mirrors` prefixed `local:`).
5. **Cross-Browser Shared Settings (`shared_settings`):**
   - `excludedDomains`, `showFullUrl`, and `duplicatePolicy` sync across all connected profiles via `settings_update` / `shared_settings`. `profileLabel`, `profileColor`, and `enabled` (Pause/Resume) stay per-profile.
   - `shared_settings.version` increments on each save and **auto-resets to `0`** (along with all `instances.last_settings_version = 0`) once all known profiles in `instances` have synced. Brand-new profiles still receive custom settings once on their first `hello`.

---

## 4. Protocol v1 Message Types

- **Extension → Core:** `hello`, `ping`, `snapshot`, `pause`, `get_state`, `transfer_request`, `mirror_start`, `mirror_bind`, `mirror_update`, `mirror_control` (`pause`|`resume`|`unpair`|`tab_closed`|`focus_target`|`toggle_two_way`|`toggle_focus`|`toggle_sync_close`), `browser_mirror_start`, `browser_mirror_control`, `settings_update`.
- **Core → Extension:** `ack`, `pong`, `remote_state` (includes `connected_peers` + `remote_tabs`), `transfer_deliver`, `mirror_deliver` (`open`|`update`|`close`|`focus`), `mirror_state` (includes `mirrors` + `browser_mirrors`), `shared_settings`, `error`.

---

## 5. Verification & Milestone Checklist

- `./scripts/dev-check.sh`: TypeScript `tsc --noEmit`, `tsc`, **3/3** Node unit tests (`extension/tests/filter.test.mjs`), **16/16** Python unit/integration tests (`native/tests/`).
- [x] **Milestone 0:** Native Messaging + UDS broker proven in Chrome & Brave.
- [x] **Milestone 1:** Shared Tab Shelf MVP + SQLite + Privacy filtering + Pause/Resume.
- [x] **Milestone 2:** Send/Move (single, multi-select, clickable rows, shortcuts, dynamic context menus, Open link in…, same-profile windows, duplicate policy).
- [x] **Milestone 3:** Opt-in 1-Way / 2-Way / Whole-Browser Mirroring + Sync Now, Focus, Auto-Focus, Sync Close.
- [ ] **Milestone 4 (PAUSED):** Cross-device sync. Do **not** implement until explicitly requested by the owner; must start with a threat model, pairing/key-management/revocation design, and E2E encrypted transport ADR.

---

## 6. Immediate Next Steps for Future Agents

1. **Do NOT start Milestone 4** unless the owner explicitly asks for cross-device sync.
2. **If asked to harden or polish Phase 1–3:**
   - Run `./scripts/dev-check.sh` before and after any edits.
   - Consider implementing incremental tab deltas (`tab_created`/`tab_updated`/`tab_removed`) if benchmarking 150–200+ tabs shows snapshot overhead.
   - Measure and record idle CPU/RAM + 50/100/200-tab latency baselines (per `PLAN.md` §8 / `AGENT.md` §12).
   - Never commit or push to Git unless the owner explicitly asks.
