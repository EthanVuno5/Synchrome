# TabBridge

**TabBridge** lets you share, move, and mirror open tabs between **Google Chrome**, **Brave**, and multiple browser profiles or windows on your Mac — **100% locally**, with no cloud account, no servers, and no tracking.

---

## Privacy Promise (Plain & Simple)

- **Stays on your Mac:** Zero internet servers, zero accounts, zero analytics.
- **What is never touched:** Cookies, passwords, logins, page text, form inputs, browsing history, downloads, bookmarks, or Incognito/Private windows.
- **Automatic protection:** Browser-internal pages (`chrome://`, `brave://`), local files, and login/OAuth callback URLs are automatically hidden, and sensitive URL tokens are redacted.

---

## Quick Setup (macOS)

1. **Build the extension** (one-time):
   ```bash
   cd extension && npm install && npm run build
   ```
2. **Install the local bridge** (registers TabBridge for Chrome and Brave inside your user `~/Library/Application Support/` folder — no system-wide changes):
   ```bash
   ./scripts/install-macos.sh
   ```
3. **Load the extension in your browsers:**
   - Open `chrome://extensions` in **Google Chrome** (and/or `brave://extensions` in **Brave**).
   - Turn on **Developer mode** (top-right toggle).
   - Click **Load unpacked** and select the `extension/` folder.
   - Repeat for any additional Chrome or Brave profiles you want to connect.
4. **Pin the icon:** Click the puzzle-piece icon in the browser toolbar and pin **TabBridge** for quick access.

---

## Understanding Profiles, Signatures & Windows

When you use multiple Chrome or Brave profiles (or multiple windows in the same profile):
- **Profile Name & Color:** Click **Edit Profile** at the top of the TabBridge popup to give each profile a name (e.g., *Work*, *Personal*) and pick a color theme. Each profile's tabs appear inside a matching colored box.
- **4-Character Signature (`#xxxx`):** Every profile gets a short unique ID (such as `#e55e`) shown next to its name so you can always tell profiles apart even if two profiles share the same name.
- **Numbered Windows (`Window 1, 2, …`):** Windows inside a profile are numbered `1, 2, …` in the order they were opened.
- **Focused Tab:** The top bar displays your currently focused window and tab, and the active tab in your current window is highlighted with a **Focused** badge.

---

## Features & How to Use Them

### 1. The 4 Modes in the Popup

Choose a destination browser/profile (or another window in the same profile) from the **`To:`** dropdown at the top, then pick one of the 4 mode tabs:

| Mode | What it does | Best for |
| :--- | :--- | :--- |
| **Shelf** | Lists open tabs from your other connected browsers/profiles. Click **Open** on any tab to open a copy here (the original tab stays open). | Browsing what's open in another browser without switching windows. |
| **Send** | Copies tabs to the destination browser/window **while keeping them open here**. Click **Send Current Tab**, click **Send** on any row, or click anywhere on multiple tab rows to select them and click **Send Selected**. | Sharing a reference page to another profile while keeping your place. |
| **Move** | Sends tabs to the destination browser/window and **closes them here** once delivered. Works for **Move Current Tab**, single-row **Move**, or multi-select **Move Selected** (click anywhere on a row to check/uncheck it). | Cleaning up or relocating tabs from one browser/window to another. |
| **Mirrors** | Keeps tabs in sync automatically. | Watching live docs/dashboards across browsers or keeping two windows in lockstep. |

### 2. Mirrors Mode Controls

In the **Mirrors** tab you can mirror **individual tabs** (click **Mirror** on any row or **Mirror Current Tab**) or your **whole browser** (click **Start** in the **Whole-Browser Mirror** card to mirror all existing and future tabs):

- **Sync Now:** Immediately re-pushes the current URL to the paired tab (handy if you clicked away on the target tab and want to snap it back).
- **Focus:** Jumps directly to the paired target tab and brings its window forward.
- **Pause / Resume:** Temporarily pauses updates without unpairing.
- **Unpair / Stop:** Ends the mirror (stopping **Whole-Browser Mirror** stops all paired tabs from that rule).
- **2-Way (`On / Off`):** Off by default (Source → Destination only). Turn **On** if you want navigating in *either* tab to update the other.
- **Auto-Focus (`On / Off`):** Off by default. Turn **On** to automatically bring the paired tab/window to the front whenever a mirrored tab opens or updates.
- **Sync Close (`On / Off`):** Off by default. Turn **On** if closing either paired tab should also close the other tab and remove the mirror.

### 3. Right-Click Menus

Right-click **anywhere on a webpage** or on the **TabBridge toolbar icon**:
- **Move tab to… (shortcut):** Moves the current tab to the chosen profile (or specific window if that profile has 2+ windows) and closes it here.
- **Send tab to…:** Copies the current tab to the chosen profile/window.

Right-click **any link (URL)** on a webpage:
- **Open link in…:** Opens that link directly in your chosen browser/profile/window without opening it in your current browser.

*(Note: Chrome and Brave do not allow extensions to add items to the top tab-strip right-click menu, so page/link/toolbar-icon menus and keyboard shortcuts are used instead.)*

### 4. Keyboard Shortcuts

- **Move current tab:** `Command + Shift + Y` on macOS (`Alt + Shift + T` on Windows/Linux).
- **Customize shortcuts:** Open `chrome://extensions/shortcuts` (Chrome) or `brave://extensions/shortcuts` (Brave) to view or change shortcuts for **Move current tab** and **Send current tab**.

### 5. Settings (Automatically Synced Across Profiles)

Click **Settings** in the popup to configure:
- **Enable tab sharing:** Pause or resume sharing for this profile.
- **Profile label & theme color:** Local to each profile.
- **Duplicate URL policy** *(synced across all profiles)*:
  - *Always open a new tab* (default)
  - *Focus existing tab if already open*
  - *Ask before opening duplicate URL*
- **Show full URLs in the Shared Tab Shelf** *(synced)*: Off by default (shows title + hostname).
- **Excluded domains** *(synced)*: One domain per line (e.g. `mail.google.com`). Matching domains and their subdomains never leave your browser.

---

## Development & Troubleshooting

- **Run all automated checks** (TypeScript typecheck/build, Node unit tests, Python unit & integration tests):
  ```bash
  ./scripts/dev-check.sh
  ```
- **After editing `native/` Python files**, update the installed runtime:
  ```bash
  ./scripts/install-macos.sh
  ```
- **Logs & runtime data:** Stored locally with `0600`/`0700` user-only permissions in `~/Library/Application Support/TabBridge/data/` (`host.log`, `broker.log`, `tabbridge.db`, `broker.sock`). Raw URLs are never logged.

---

## Uninstall

```bash
./scripts/uninstall-macos.sh              # Removes browser manifests and native host runtime
./scripts/uninstall-macos.sh --purge-data # Also deletes ~/Library/Application Support/TabBridge completely
```
