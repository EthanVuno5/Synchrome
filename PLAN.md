# TabBridge — Product & Engineering Plan

> Status: Proposed — awaiting owner approval  
> Project codename: TabBridge (rename freely)  
> Initial target: macOS, Google Chrome + Brave, same device  
> Long-term direction: private, encrypted, cross-device browsing continuity

## 1. Product vision

Build a lightweight, local-first system that makes tabs from multiple Chromium-based browsers feel like one shared browsing workspace.

The user should be able to:
- See tabs open in Brave while using Chrome, and vice versa.
- Open a selected remote tab in the current browser with one action.
- Optionally mirror explicitly selected tabs between browsers.
- Configure exclusions, sync behavior, privacy, and device connections deeply.
- Later extend the same synchronization model to other devices without redesigning the core.

This is not a browser-history collector, cloud tab manager, or remote-control product.

### Product principles

1. Local-first: phase 1 must work with no account, server, or internet connection.
2. Privacy-minimal: collect only the tab metadata required for the chosen feature.
3. Event-driven: react to browser events; do not continuously poll all tabs.
4. User-controlled: no surprise tab creation, closing, or navigation.
5. Recoverable: reconcile state after browser restarts, service-worker suspension, or disconnects.
6. Small foundation: avoid heavyweight infrastructure until a demonstrated requirement exists.
7. Cross-browser: one extension codebase should target Chrome and Brave, with browser-specific packaging/configuration only where necessary.

## 2. Scope and non-goals

### Phase 1 — Same Mac, Chrome + Brave

In scope:
- One extension package/codebase installed separately in Chrome and Brave.
- Browser identity and profile identity.
- A local synchronization core.
- Shared Tab Shelf: discover tabs in the other browser.
- One-click open in the current browser.
- Optional selected-tab transfer.
- Optional live mirror mode, initially disabled.
- Exclusions, pause/resume, and basic settings.
- Local state and event log sufficient for debugging.
- macOS installation/uninstallation scripts and clear setup instructions.

Out of scope:
- Syncing cookies, login sessions, passwords, page contents, form values, downloads, history, or bookmarks.
- Reading page content or injecting content scripts.
- Incognito/private windows in the MVP.
- Cloud accounts, analytics, telemetry, remote APIs, or a hosted backend.
- Mobile browser support in phase 1.
- Automatic closing of tabs in another browser.
- Full browser profile migration.

### Phase 2 — Reliability and configuration

- Robust reconnect and state reconciliation.
- Tab groups and window-aware organization, if supported consistently.
- Per-domain and per-window rules.
- Configurable behavior for duplicate URLs.
- Better diagnostics, status page, export/import of settings.
- Optional allowlist mode and sensitive-URL protections.
- Packaging and signed/reproducible release workflow.

### Phase 3 — Cross-device

- Device identity and pairing flow.
- End-to-end encrypted transport.
- Explicit device trust/revocation.
- Conflict resolution and offline queues.
- User-selected transport: private LAN, Tailscale, or a minimal relay if necessary.
- No plaintext URL/title metadata at a relay.
- Android support only after a realistic browser/platform capability assessment.

## 3. User experience

### 3.1 Shared Tab Shelf — default mode

The extension popup presents:
- Tabs in this browser.
- Tabs available from other connected browsers.
- Browser/profile label for each tab.
- Title and hostname by default; full URL available on demand.
- A clear action to open the selected tab here.
- Search/filter for the available tab list.
- Sync status and last update.
- Pause/resume and settings access.

Opening a tab from another browser should create a new tab in the current browser. It should not close the source tab.

### 3.2 Selected-tab transfer

User can:
- Send the current tab to the other browser.
- Select multiple tabs and send them.
- Choose a destination browser/profile when more than one is connected.
- Use a keyboard shortcut and context-menu action where supported.

Transfer is explicit and should provide a small confirmation/status indicator.

### 3.3 Live Mirror — opt-in, later milestone

Do not assume all tabs should be mirrored. The user must select a tab or enable a clearly scoped rule.

Initial safe semantics:
- A selected source tab can cause a corresponding destination tab to be created.
- Subsequent navigations of that source tab update its corresponding destination tab only while the mirror is enabled.
- Source-to-destination mapping is explicit.
- Do not mirror tab closure by default.
- Do not mirror active-tab selection by default.
- Provide a visible pause/stop control.
- Prevent loops with event IDs, source identity, destination mapping, and origin metadata.

Do not implement unrestricted two-way navigation mirroring until conflict behavior is specified and tested.

### 3.4 Sensible defaults

- Shared Tab Shelf: enabled.
- Automatic opening/mirroring: disabled.
- Incognito/private windows: excluded.
- Sensitive URL filtering: enabled.
- No page content, cookies, history, or credentials.
- No external network connections.
- No telemetry.
- No automatic source-tab closing.
- No automatic destination-tab closing.

## 4. Proposed architecture

### 4.1 High-level components

```text
Google Chrome extension ─┐
                         ├── Native Messaging ── local TabBridge host/broker
Brave extension ─────────┘                              │
                                                       ├── Sync engine
                                                       ├── Policy/filter engine
                                                       ├── SQLite state
                                                       └── Local IPC/event fan-out
```

Extension responsibilities:
- Observe tab lifecycle events.
- Build minimal tab snapshots.
- Apply local privacy filters before sending data.
- Receive remote tab snapshots and user actions.
- Render popup/options UI.
- Reconcile state after startup/reconnect.
- Never contain network transport or secret material for future device sync.

Core responsibilities:
- Identify browser/profile instances.
- Validate message schemas and limits.
- Maintain canonical tab state.
- Deduplicate events and handle ordering.
- Apply synchronization policies.
- Notify connected browser clients of relevant state changes.
- Persist state and diagnostics locally.
- Provide a stable protocol that can later support remote devices.

### 4.2 Native Messaging implementation note

Use Chrome/Chromium Native Messaging for extension-to-native communication. It launches a registered native host and exchanges length-prefixed JSON messages over stdin/stdout.

Important: a Native Messaging host may be launched separately for each extension connection. Do not assume that the Chrome and Brave extensions share one Python process or in-memory state.

Preferred design to validate:
- A small native-host adapter per browser connection.
- A single local core/broker process, started on demand or managed with macOS launchd.
- Host adapters communicate with the broker over a Unix domain socket.
- The broker owns SQLite and event fan-out.

Alternative for the earliest prototype:
- Each native host uses a shared SQLite database and a deliberately simple local coordination mechanism.
- Avoid high-frequency polling; prove whether the broker is needed with a minimal experiment.

The implementation agent must test the process lifecycle and IPC design before committing to it. Keep the extension-to-core protocol independent from the transport.

Native Messaging is not, by itself, an authenticated end-to-end secure channel. Use strict input validation, extension-origin allowlisting, bounded message sizes, and authenticated local IPC. Never expose an unauthenticated TCP listener.

### 4.3 Extension design

- Manifest V3.
- TypeScript.
- Minimal HTML/CSS UI; no UI framework unless a concrete need emerges.
- Background service worker for event handling.
- Popup for tab shelf and quick actions.
- Options page for configuration.
- Browser API wrapper to isolate any Chrome/Brave differences.
- One shared codebase; separate build targets only if required.

Service workers are ephemeral. Persist durable state and treat in-memory variables as disposable. Register event listeners synchronously at module top level. Reconcile from the browser's current tab list after startup and reconnection.

### 4.4 Core design

Recommended starting point:
- Python 3, standard library first.
- SQLite for durable state.
- Unix domain socket for local IPC.
- `launchd` only if a persistent broker proves necessary.
- Structured JSON messages.
- Explicit schema versioning.
- Small modules with clear boundaries.

Do not introduce Flask/FastAPI, Redis, Docker, a message broker, or an ORM in phase 1 without a demonstrated need. There is no need for a web server in the first version.

### 4.5 Suggested repository structure

```text
tabbridge/
├── AGENT.md
├── PLAN.md
├── README.md
├── .gitignore
├── docs/
│   ├── protocol.md
│   ├── security.md
│   └── decisions/
├── extension/
│   ├── manifest.json
│   ├── src/
│   │   ├── background/
│   │   ├── popup/
│   │   ├── options/
│   │   ├── shared/
│   │   └── platform/
│   ├── assets/
│   └── tests/
├── native/
│   ├── host/
│   ├── core/
│   ├── ipc/
│   ├── storage/
│   ├── policy/
│   └── tests/
├── scripts/
│   ├── install-macos.sh
│   ├── uninstall-macos.sh
│   └── dev-check.sh
└── data/                 # runtime only; gitignored
```

The agent may adjust this structure if a smaller layout is justified. Do not create empty folders/modules just to match the diagram.

## 5. Data model

Use stable opaque identifiers. Do not use a raw URL as a primary key.

### Browser instance
- `browser_instance_id`: random UUID persisted by the extension for this browser profile.
- `browser_family`: `chrome` or `brave` (reported label, not a security boundary).
- `profile_label`: user-configurable, non-sensitive label.
- `instance_created_at`.
- `last_seen_at`.
- `protocol_version`.

### Tab
- `tab_instance_id`: stable ID generated/maintained by the extension for the lifetime of a tab mapping; do not rely on browser tab IDs being globally unique.
- `browser_instance_id`.
- `window_local_id`: optional local window identifier.
- `url`: filtered URL, subject to policy.
- `title`: optional, filtered or truncated.
- `hostname`: derived for display/search.
- `is_active`: optional state; do not sync focus unless explicitly enabled.
- `is_pinned`: optional.
- `group_label`: optional future field.
- `last_updated_at`.
- `revision` or monotonic event sequence.
- `is_available`.

### Event
- `event_id`: UUID.
- `event_type`: `snapshot`, `tab_created`, `tab_updated`, `tab_removed`, `tab_activated`, `heartbeat`, `open_request`, `pause`, etc.
- `source_instance_id`.
- `tab_instance_id`, where relevant.
- `origin_event_id` / `causation_id` for loop prevention.
- `sequence`.
- `created_at`.
- `payload` with strict schema and size limits.

Persist only what is needed. Set a retention policy for removed-tab records and diagnostics. Avoid storing a permanent browsing history.

## 6. Synchronization semantics

### 6.1 Event sources

Use browser tab events such as:
- tab created
- tab updated (filter to relevant fields, especially URL/title/loading completion)
- tab removed
- tab activated only if a user setting needs it
- window removed/created only if needed for window context

Avoid reacting to every noisy update. Debounce/coalesce rapid URL/title changes. Do not run a full tabs query on every event.

### 6.2 Startup and recovery

On extension startup/reconnect:
1. Connect to the native host.
2. Send a full, filtered snapshot of eligible open tabs.
3. Core replaces/reconciles the state for that browser instance transactionally.
4. Core broadcasts the resulting shared state to other connected instances.
5. Extension records acknowledged sequence/version.
6. If disconnected, queue only the minimum necessary local changes or perform a fresh snapshot on reconnect.

A snapshot is the recovery mechanism; do not depend on receiving every event while the service worker or browser is stopped.

### 6.3 Loop prevention and conflicts

- Every event has a unique event ID.
- Every tab mapping identifies its source and destination.
- Destination-generated events caused by a mirror action carry causation metadata.
- Ignore already-seen events.
- Do not interpret a destination update as a new independent source change.
- Use per-tab revisions/sequences and timestamps as supporting metadata, not timestamps alone as a conflict algorithm.
- Define deterministic behavior for simultaneous navigation before enabling two-way mirror mode.

### 6.4 Duplicate URL behavior

Make this configurable:
- Always open a new tab (safest, predictable default).
- Focus an existing exact-URL tab.
- Ask the user.

Normalize URLs carefully. Do not strip query strings or fragments indiscriminately because they can be semantically important. Sensitive query parameters should be redacted or the whole URL excluded according to policy.

## 7. Privacy and security requirements

### 7.1 Data minimization

Never request or collect:
- Cookies.
- Passwords or credentials.
- Page DOM or text.
- Form values.
- Browsing history.
- Downloads.
- Bookmarks.
- Network traffic.
- Screenshots.
- Clipboard contents.

The MVP should not need content scripts, `debugger`, `webRequest`, broad host permissions, or access to all websites.

### 7.2 Permission strategy

Start with the smallest permission set that supports the agreed UI and tab metadata. Evaluate `tabs`, `storage`, `nativeMessaging`, and optional permissions individually against current browser API behavior.

Important nuance: the `tabs` permission is relevant to reading sensitive tab properties such as URL/title; tab-management APIs themselves have broader availability. Do not request `history`, `cookies`, `webRequest`, `debugger`, or `<all_urls>` without a separately approved requirement.

If feasible, request sensitive permissions only when the user enables the corresponding feature. Document any permission that cannot be made optional and why.

### 7.3 Sensitive URL policy

Default deny or redact likely sensitive URL patterns, including:
- URLs containing access tokens, OAuth codes, session identifiers, or credentials.
- Password-reset and authentication callback URLs.
- Browser-internal URLs and extension pages.
- `file:`, `data:`, `javascript:`, and other non-HTTP(S) schemes unless explicitly supported.
- User-defined excluded domains and patterns.

Implement a policy layer before data leaves the extension. The core must validate policy again. Provide a clear local-only warning: even a URL/title can contain private information.

Never log full URLs by default. Diagnostics should use event IDs, browser labels, error codes, and redacted hostnames where appropriate.

### 7.4 Native host and local IPC hardening

- Native host manifest `allowed_origins` must list only the actual extension IDs.
- Use a stable extension key/build process so IDs are predictable; verify Chrome and Brave IDs independently.
- Validate every message against a strict schema.
- Reject unknown message types and unexpected fields.
- Bound message sizes and string lengths.
- Use request IDs and protocol versions.
- Do not execute commands, shell strings, or arbitrary paths received from an extension.
- Restrict Unix socket permissions to the current user.
- Authenticate local IPC peers with an unpredictable per-install secret or equivalent OS-backed mechanism; protect secret file permissions.
- Do not expose a local TCP/HTTP server.
- Keep stdout exclusively for Native Messaging protocol frames; send diagnostics to stderr or a rotating local log.
- Ensure errors cannot leak private URLs.
- Protect SQLite and configuration files with user-only permissions where practical.

### 7.5 Supply-chain and release safety

- Pin dependencies and keep them minimal.
- No remotely hosted executable code.
- Review every dependency and update.
- Build locally from source.
- Do not auto-update a native executable from an untrusted endpoint.
- Provide uninstall steps that remove the native host registration and optionally preserve/delete user data with explicit choice.

## 8. Performance budget and operating behavior

Targets, to be measured rather than claimed:
- No periodic full-tab polling during normal operation.
- No content scripts injected into websites.
- No continuous network traffic in phase 1.
- Idle core should sleep or remain low-activity; do not keep a busy loop.
- Coalesce bursts of tab updates.
- Persist only meaningful changes.
- Popup should render quickly from cached local state.
- Reconciliation should be bounded and occur on startup/reconnect or explicit refresh.

Measure:
- Idle CPU and memory for each extension and the core.
- Event-to-popup update latency.
- Event-to-open action latency.
- Behavior with 50, 100, and 200 open tabs.
- CPU behavior during rapid navigation and tab churn.

Do not optimize prematurely; record a baseline and investigate measurable regressions.

## 9. Build milestones

### Milestone 0 — Verify assumptions and spike the bridge *(COMPLETE — verified in Chrome & Brave)*

Tasks:
1. [x] Inspect the current repository and environment.
2. [x] Confirm macOS version, Python version, Node/package manager availability, and target Chrome/Brave versions without changing the machine.
3. [x] Verify both browsers can load the same unpacked Manifest V3 extension (built with deterministic ID `febgngpapfbjfaeepadcfiigiigbeang`).
4. [x] Build a tiny extension that reads eligible tab metadata and logs a redacted snapshot locally.
5. [x] Register a minimal Native Messaging host for each browser (`scripts/install-macos.sh` installed Chrome & Brave manifests); verified live in both browsers.
6. [x] Verify actual extension IDs and `allowed_origins` (deterministic key in `extension/manifest.json`).
7. [x] Test whether a native host process is launched separately per browser connection (verified in `native/tests/test_broker_integration.py` and live browsers).
8. [x] Test a minimal Unix domain socket broker or another justified local fan-out design (verified in `native/tests/test_broker_integration.py` and live browsers).
9. [x] Record findings and revise architecture if needed (`docs/decisions/0001-native-messaging-ipc.md`).

Acceptance:
- Both browsers can independently connect to the native host.
- No network access is required.
- Messages are schema-validated.
- The architecture accounts for separate host processes.
- A short architecture decision record documents the chosen IPC lifecycle.

### Milestone 1 — Shared Tab Shelf MVP *(COMPLETE — verified in Chrome & Brave)*

Tasks:
1. [x] Create the shared extension codebase and build scripts.
2. [x] Implement browser/profile identity.
3. [x] Implement tab event capture and privacy filtering.
4. [x] Implement startup/reconnect snapshot reconciliation.
5. [x] Implement local core state and fan-out (`native/storage/db.py` + `native/core/broker.py`).
6. [x] Implement popup showing tabs from the other browser.
7. [x] Implement one-click open in the current browser.
8. [x] Add pause/resume and basic excluded-domain settings (`extension/src/options/`).
9. [x] Add minimal diagnostics without raw URL logging (`README.md`, `docs/protocol.md`, `docs/security.md`).

Acceptance:
- A tab opened in Brave appears in Chrome's shelf promptly, and vice versa.
- Closing a tab removes it from the shared availability list after reconciliation/event processing.
- Clicking a remote tab opens it locally without closing the source.
- Browser restart and extension service-worker suspension recover correctly.
- Private windows are excluded.
- Excluded/sensitive URLs do not leave the extension.
- No remote server or third-party request occurs.
- No continuous polling loop is present.

### Milestone 2 — Selected-tab transfer and usability *(COMPLETE — verified in Chrome & Brave)*

Tasks:
1. [x] Add send-current-tab action.
2. [x] Add multi-select transfer.
3. [x] Add optional keyboard shortcut and context menu (`Command+Shift+Y` / `Alt+Shift+T`, `contextMenus`).
4. [x] Add destination selection if multiple browser profiles exist (`connected_peers`).
5. [x] Add duplicate URL policy (`always_new`, `focus_existing`, `ask`).
6. [x] Add clear connection/status indicators.

Acceptance:
- User can transfer one tab or a selection in a few actions.
- Transfer does not create loops.
- Failure states are visible and recoverable.
- Source tabs remain open.

### Milestone 3 — Opt-in mirroring *(COMPLETE — verified in Chrome & Brave)*

Only begin after Milestone 1 and 2 are stable.

Tasks:
1. [x] Specify exact mirror semantics in a decision record (`docs/decisions/0002-opt-in-mirroring.md`).
2. [x] Implement one-way selected-tab mirroring first.
3. [x] Add source/destination mapping and event causation IDs.
4. [x] Add pause/stop and explicit unpair.
5. [x] Add loop, duplicate, crash, and simultaneous-navigation tests (`native/tests/test_mirror.py`).

Acceptance:
- Only explicitly selected tabs mirror.
- A mirrored update cannot bounce indefinitely between browsers.
- Stopping a mirror stops subsequent updates.
- No tab closes automatically.
- Conflicts are deterministic and visible.

### Milestone 4 — Cross-device design and prototype

Do not implement until local protocol and state model are stable.

Tasks:
1. Define device identity, pairing, trust, and revocation.
2. Threat-model compromised devices and relays.
3. Choose encrypted transport and key-management approach.
4. Define offline queue, ordering, conflict handling, and device removal.
5. Prototype on two user-controlled devices.
6. Ensure relays cannot read URLs/titles if a relay is used.

Acceptance:
- Pairing requires explicit user action.
- Device revocation prevents future synchronization.
- Data is encrypted in transit and at rest where applicable.
- No cloud account is required unless the user explicitly chooses a relay/account model.

## 10. Testing strategy

### Unit tests
- URL policy and sensitive parameter redaction.
- Message schema validation and size limits.
- Event deduplication.
- Sequence/revision handling.
- Source/destination mapping.
- Duplicate URL policy.
- State reconciliation.

### Integration tests
- Chrome extension ↔ native host.
- Brave extension ↔ native host.
- Both browser instances connected simultaneously.
- Core/broker restart.
- Extension service-worker restart.
- Browser restart.
- Rapid create/update/remove sequences.
- Native host malformed input and oversized messages.

### Manual acceptance tests
- Open a tab in Brave; observe it in Chrome.
- Open a tab in Chrome; observe it in Brave.
- Open a remote tab; verify source remains open.
- Navigate a source tab; verify shelf updates.
- Close a source tab; verify stale state is removed.
- Pause sync; verify no new events are shared.
- Exclude a domain; verify no URL/title leaves the extension.
- Open private window; verify it is not included.
- Disconnect/restart core; verify recovery.
- Run with many tabs and observe CPU/memory.

## 11. Configuration model

Keep settings local in phase 1. Proposed settings:
- `sync_mode`: `shelf` | `selected_mirror`
- `enabled`: boolean
- `include_private_windows`: fixed false for MVP
- `excluded_domains`: string array
- `sensitive_url_policy`: `exclude` | `redact`
- `duplicate_policy`: `always_new` | `focus_existing` | `ask`
- `show_full_url`: boolean
- `sync_active_tab`: false by default
- `mirror_tab_closure`: false and not exposed until explicitly designed
- `diagnostics_enabled`: false by default
- `retention_days`: short bounded retention for tombstones/logs

Validate configuration and version it. Do not silently change user preferences during migrations.

## 12. Documentation and decisions

Maintain:
- `README.md`: purpose, setup, development, uninstall.
- `PLAN.md`: this plan; update status as work progresses.
- `AGENT.md`: implementation behavior and guardrails.
- `docs/protocol.md`: message schema and protocol version.
- `docs/security.md`: data flow, threat model, permissions, sensitive URL handling.
- `docs/decisions/`: concise architecture decision records.

Each milestone completion should include:
- What changed.
- Files changed.
- Tests run and results.
- Known limitations.
- Next milestone.
- Any decision requiring owner input.

## 13. Technical references

Use current official documentation as the source of truth; verify exact API behavior against the installed browser versions.

- Chrome Extensions API reference: https://developer.chrome.com/docs/extensions/reference/api/
- Tabs API: https://developer.chrome.com/docs/extensions/reference/api/tabs
- Extension permissions: https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions
- Native Messaging: https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
- Manifest V3 service workers: https://developer.chrome.com/docs/extensions/develop/migrate/to-service-workers
- Brave extensions support: https://support.brave.com/hc/en-us/articles/360017909112-How-can-I-add-extensions-to-Brave

---

## Initial owner decisions

The implementation agent may proceed with the safe defaults in this plan unless the owner changes them:

1. Product name: TabBridge is temporary.
2. Default mode: Shared Tab Shelf, not automatic mirroring.
3. Platform: macOS first.
4. Browsers: Chrome and Brave.
5. Privacy: local-only, no telemetry, no cloud, no content scripts.
6. Private windows: excluded.
7. Source tabs are never closed automatically.
8. Cross-device sync is a later phase, not an MVP dependency.
