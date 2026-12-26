# TabBridge Security & Privacy Model (Phase 1)

## Data Minimization
- **Collected:** Opaque `browser_instance_id`, `tab_instance_id`, `browser_family`, `profile_label`, filtered `url`, truncated `title`, `hostname`, `is_pinned`, and event timestamps/IDs.
- **Never collected:** Cookies, passwords/credentials, page DOM/text, form values, screenshots, clipboard, browsing history, downloads, bookmarks, or network traffic.
- **Private/Incognito windows:** Excluded in the extension before any message is constructed.

## URL Filtering (Defense in Depth)
1. **Extension (`extension/src/shared/filter.ts`):** Drops non-HTTP(S) schemes, embedded credentials, sensitive auth paths (`/oauth`, `/callback`, `/auth/`, `/reset-password`, `/magic-link`), and user-excluded domains; redacts sensitive query parameters (`token`, `access_token`, `code`, `state`, `session`, `key`, `secret`, `password`, `jwt`, etc.).
2. **Core (`native/core/protocol.py`):** Re-validates URL scheme, length, embedded credentials, and sensitive path hints on every incoming snapshot.

## Local IPC & Storage Hardening
- **No network listeners:** Phase 1 uses zero TCP/HTTP ports and makes zero external requests.
- **Native Messaging allowlist:** `com.tabbridge.host.json` restricts `allowed_origins` to `chrome-extension://febgngpapfbjfaeepadcfiigiigbeang/`.
- **Unix Domain Socket & SQLite:** Stored under `~/Library/Application Support/TabBridge/data/` (`0700` dir; `0600` socket, SQLite DB, logs, and `ipc.secret`). Every UDS client must authenticate via `ipc_auth` using `hmac.compare_digest`.
- **Logging:** `stdout` is strictly reserved for Native Messaging frames. Logs are written to `0600` rotating files without raw URLs.
