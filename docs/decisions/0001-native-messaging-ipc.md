# ADR 0001: Native Messaging Process Lifecycle & Local UDS Broker

- **Status:** Accepted (Milestone 0)
- **Date:** 2026-12-27

## Context

Google Chrome and Brave launch Native Messaging hosts as child processes communicating over `stdin`/`stdout` with 4-byte little-endian length-prefixed JSON frames. Because Chrome and Brave are separate browser applications, each browser connection spawns its own native-host process.

## Decision

1. **Thin Native Messaging Host Adapter (`native/host/nm_host.py`):**
   - Each browser connection runs a lightweight Python adapter that reads/writes Native Messaging frames on `stdin`/`stdout` and bridges them to a local Unix domain socket (`data/broker.sock`).
   - `stdout` is strictly reserved for Native Messaging frames; logs go to `data/host.log` (`0600`).
2. **Single On-Demand UDS Broker (`native/core/broker.py`):**
   - Rather than sharing state via polling on SQLite or Python globals, a single event-driven `selectors.DefaultSelector` broker owns canonical tab state and event fan-out.
   - If the broker is not running when a host adapter starts, the adapter acquires `data/broker.lock` (`fcntl.flock`) and spawns the broker detached (`start_new_session=True`), avoiding `launchd` setup in Milestone 0.
3. **Local IPC Authentication & Permissions:**
   - `data/` is `0700`; `broker.sock`, `ipc.secret`, and logs are `0600`.
   - Every UDS client must authenticate with `ipc_auth` using the per-install 256-bit secret in `data/ipc.secret` (verified with `hmac.compare_digest`).
4. **Deterministic Extension ID:**
   - `extension/manifest.json` includes an explicit `"key"` so Chrome and Brave compute the identical extension ID (`febgngpapfbjfaeepadcfiigiigbeang`) for `allowed_origins`.

## Verification

- Verified automatically via `native/tests/test_broker_integration.py`: two separate `nm_host.py` subprocesses (distinct `host_pid`s) connect to one shared `broker.py` (`broker_pid`), exchange bidirectional length-prefixed frames, and fan out `remote_state` updates.
- Unauthenticated UDS connections are rejected immediately.
