# TabBridge

Privacy-first, local-first tab continuity between **Google Chrome** and **Brave** on macOS.

## Features (Milestone 1 — Shared Tab Shelf)
- View open tabs from Brave inside Chrome, and vice versa.
- One-click **Open** in the current browser without closing the source tab.
- Filter remote tabs by title, domain, or browser/profile label.
- **Pause / Resume** sync and configure **Excluded domains** in Settings.
- Strictly local-only: no cloud account, no telemetry, no content scripts, no incognito tabs.

## Permissions Used
- `tabs`: Read tab URLs/titles (after local filtering) and open selected remote tabs.
- `storage`: Persist local instance ID, cached shelf state, and user settings.
- `nativeMessaging`: Communicate with the local Python host/broker over stdin/stdout.

## Setup (macOS)
1. Build the extension:
   ```bash
   cd extension && npm install && npm run build
   ```
2. Install the Native Messaging host runtime and Chrome/Brave manifests:
   ```bash
   ./scripts/install-macos.sh
   ```
3. Load `extension/` as an unpacked extension in both `chrome://extensions` and `brave://extensions` (Developer mode enabled).

## Development Checks
```bash
./scripts/dev-check.sh
```

## Uninstall
```bash
./scripts/uninstall-macos.sh            # Removes manifests and host runtime
./scripts/uninstall-macos.sh --purge-data # Also deletes ~/Library/Application Support/TabBridge
```
