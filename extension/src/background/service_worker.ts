import { filterAndRedactTab } from "../shared/filter.js";
import {
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  type BrowserFamily,
  type ConnectedPeer,
  type InboundMessage,
  type LocalBridgeStatus,
  type OutboundMessage,
  type PendingDuplicateTransfer,
  type RedactedTab,
  type RemoteTabItem,
} from "../shared/protocol.js";
import { getSettings, saveSettings } from "../shared/settings.js";

const STORAGE_INSTANCE_ID = "tabbridge_instance_id";
const STORAGE_SEQUENCE = "tabbridge_sequence";
const STORAGE_STATUS = "tabbridge_status";
const STORAGE_TAB_IDS = "tabbridge_tab_ids";
const STORAGE_REMOTE_TABS = "tabbridge_remote_tabs";
const STORAGE_CONNECTED_PEERS = "tabbridge_connected_peers";
const STORAGE_PENDING_DUPS = "tabbridge_pending_duplicates";
const STORAGE_SEEN_DELIVERIES = "tabbridge_seen_deliveries";
const STORAGE_PENDING_MOVES = "tabbridge_pending_moves";

const CONTEXT_MENU_SEND_TAB = "tabbridge-send-current-tab";
const CONTEXT_MENU_MOVE_TAB = "tabbridge-move-current-tab";

let nativePort: chrome.runtime.Port | null = null;
let pendingSnapshotTimer: number | null = null;
const pendingMovesInMemory = new Map<string, number[]>();

async function detectBrowserFamily(): Promise<BrowserFamily> {
  const nav = navigator as Navigator & { brave?: { isBrave?: () => Promise<boolean> } };
  try {
    if (nav.brave && typeof nav.brave.isBrave === "function") {
      const isBrave = await nav.brave.isBrave();
      if (isBrave) return "brave";
    }
  } catch {
    // Fallback to userAgent check
  }
  if (navigator.userAgent.includes("Brave")) {
    return "brave";
  }
  return "chrome";
}

async function getOrCreateInstanceId(): Promise<string> {
  const stored = await chrome.storage.local.get(STORAGE_INSTANCE_ID);
  const existing = stored[STORAGE_INSTANCE_ID];
  if (typeof existing === "string" && existing.length > 0) {
    return existing;
  }
  const created = crypto.randomUUID();
  await chrome.storage.local.set({ [STORAGE_INSTANCE_ID]: created });
  return created;
}

async function nextSequence(): Promise<number> {
  const stored = await chrome.storage.local.get(STORAGE_SEQUENCE);
  const current = typeof stored[STORAGE_SEQUENCE] === "number" ? stored[STORAGE_SEQUENCE] : 0;
  const next = current + 1;
  await chrome.storage.local.set({ [STORAGE_SEQUENCE]: next });
  return next;
}

async function updateStatus(patch: Partial<LocalBridgeStatus>): Promise<LocalBridgeStatus> {
  const stored = await chrome.storage.local.get(STORAGE_STATUS);
  const instanceId = await getOrCreateInstanceId();
  const family = await detectBrowserFamily();
  const settings = await getSettings();
  const current: LocalBridgeStatus = (stored[STORAGE_STATUS] as LocalBridgeStatus | undefined) ?? {
    browserInstanceId: instanceId,
    browserFamily: family,
    connected: false,
    paused: !settings.enabled,
    lastEventType: "init",
    lastUpdatedAt: new Date().toISOString(),
    hostPid: null,
    brokerPid: null,
    connectedInstances: 0,
    localEligibleTabCount: 0,
    remoteTabCount: 0,
    lastError: null,
  };
  const updated: LocalBridgeStatus = {
    ...current,
    ...patch,
    paused: patch.paused ?? !settings.enabled,
    lastUpdatedAt: new Date().toISOString(),
  };
  await chrome.storage.local.set({ [STORAGE_STATUS]: updated });
  return updated;
}

async function mapTabIds(tabs: chrome.tabs.Tab[]): Promise<Record<string, string>> {
  const stored = await chrome.storage.local.get(STORAGE_TAB_IDS);
  const existing = (stored[STORAGE_TAB_IDS] as Record<string, string> | undefined) ?? {};
  const nextMap: Record<string, string> = {};
  for (const tab of tabs) {
    if (typeof tab.id === "number") {
      const key = String(tab.id);
      nextMap[key] = existing[key] ?? crypto.randomUUID();
    }
  }
  await chrome.storage.local.set({ [STORAGE_TAB_IDS]: nextMap });
  return nextMap;
}

function ensurePort(): chrome.runtime.Port {
  if (nativePort) {
    return nativePort;
  }
  const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  port.onMessage.addListener((raw: unknown) => {
    void handleNativeMessage(raw as InboundMessage);
  });
  port.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime.lastError?.message ?? "Native host disconnected";
    nativePort = null;
    void updateStatus({ connected: false, lastError: errMsg });
  });
  nativePort = port;
  return port;
}

function sendToNative(message: OutboundMessage): void {
  const port = ensurePort();
  port.postMessage(message);
}

async function markDeliverySeen(eventId: string): Promise<boolean> {
  const stored = await chrome.storage.local.get(STORAGE_SEEN_DELIVERIES);
  const list = (stored[STORAGE_SEEN_DELIVERIES] as string[] | undefined) ?? [];
  if (list.includes(eventId)) {
    return false;
  }
  const next = [...list.slice(-99), eventId];
  await chrome.storage.local.set({ [STORAGE_SEEN_DELIVERIES]: next });
  return true;
}

async function updateBadge(count: number): Promise<void> {
  await chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
  if (count > 0) {
    await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
  }
}

async function openUrlWithPolicy(
  url: string,
  meta?: {
    sourceBrowserFamily: BrowserFamily;
    sourceProfileLabel: string;
    hostname: string;
    title: string;
  },
  allowInlineAsk = false
): Promise<{
  ok: boolean;
  needsConfirm?: boolean;
  existingTabId?: number;
  existingWindowId?: number;
  error?: string;
}> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: "Invalid URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Disallowed URL scheme" };
  }

  const settings = await getSettings();
  if (settings.duplicatePolicy !== "always_new") {
    const existingTabs = await chrome.tabs.query({});
    const match = existingTabs.find((t) => !t.incognito && t.url === url && typeof t.id === "number");
    if (match && typeof match.id === "number") {
      if (settings.duplicatePolicy === "focus_existing") {
        await chrome.tabs.update(match.id, { active: true });
        await chrome.windows.update(match.windowId, { focused: true });
        return { ok: true };
      }
      if (settings.duplicatePolicy === "ask") {
        if (allowInlineAsk) {
          return {
            ok: true,
            needsConfirm: true,
            existingTabId: match.id,
            existingWindowId: match.windowId,
          };
        }
        const stored = await chrome.storage.local.get(STORAGE_PENDING_DUPS);
        const queue = (stored[STORAGE_PENDING_DUPS] as PendingDuplicateTransfer[] | undefined) ?? [];
        queue.push({
          id: crypto.randomUUID(),
          source_browser_family: meta?.sourceBrowserFamily ?? "chrome",
          source_profile_label: meta?.sourceProfileLabel ?? "remote",
          hostname: meta?.hostname ?? parsed.hostname,
          url,
          title: meta?.title ?? parsed.hostname,
          existingTabId: match.id,
          existingWindowId: match.windowId,
        });
        await chrome.storage.local.set({ [STORAGE_PENDING_DUPS]: queue });
        await updateBadge(queue.length);
        return { ok: true };
      }
    }
  }

  await chrome.tabs.create({ url, active: true });
  return { ok: true };
}

async function handleNativeMessage(msg: InboundMessage): Promise<void> {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "ack" || msg.type === "pong") {
    if (msg.type === "ack" && msg.event_id) {
      let tabIdsToClose = pendingMovesInMemory.get(msg.event_id);
      if (tabIdsToClose) {
        pendingMovesInMemory.delete(msg.event_id);
      }
      const storedMoves = await chrome.storage.local.get(STORAGE_PENDING_MOVES);
      const pending = (storedMoves[STORAGE_PENDING_MOVES] as Record<string, number[]> | undefined) ?? {};
      if (!tabIdsToClose && Array.isArray(pending[msg.event_id])) {
        tabIdsToClose = pending[msg.event_id];
      }
      if (pending[msg.event_id]) {
        delete pending[msg.event_id];
        await chrome.storage.local.set({ [STORAGE_PENDING_MOVES]: pending });
      }
      if (Array.isArray(tabIdsToClose) && tabIdsToClose.length > 0) {
        try {
          await chrome.tabs.remove(tabIdsToClose);
        } catch (err) {
          await updateStatus({ lastError: `Could not close moved tab: ${String(err)}` });
        }
      }
    }
    await updateStatus({
      connected: true,
      lastEventType: msg.type,
      hostPid: msg.host_pid,
      brokerPid: msg.broker_pid,
      connectedInstances: msg.connected_instances,
      remoteTabCount: msg.remote_tab_count,
      lastError: null,
    });
  } else if (msg.type === "remote_state") {
    await chrome.storage.local.set({
      [STORAGE_REMOTE_TABS]: msg.remote_tabs,
      [STORAGE_CONNECTED_PEERS]: msg.connected_peers ?? [],
    });
    await updateStatus({
      connected: true,
      lastEventType: "remote_state",
      hostPid: msg.host_pid,
      brokerPid: msg.broker_pid,
      connectedInstances: msg.connected_instances,
      remoteTabCount: msg.remote_tabs.length,
      lastError: null,
    });
  } else if (msg.type === "transfer_deliver") {
    const isNew = await markDeliverySeen(msg.event_id);
    if (!isNew) return;
    for (const tab of msg.tabs) {
      await openUrlWithPolicy(tab.url, {
        sourceBrowserFamily: msg.source_browser_family,
        sourceProfileLabel: msg.source_profile_label,
        hostname: tab.hostname,
        title: tab.title,
      });
    }
  } else if (msg.type === "error") {
    await updateStatus({
      lastEventType: "error",
      lastError: `${msg.code}: ${msg.message}`,
    });
  }
}

async function syncState(): Promise<LocalBridgeStatus> {
  const instanceId = await getOrCreateInstanceId();
  const family = await detectBrowserFamily();
  const settings = await getSettings();
  const profileLabel = settings.profileLabel || `${family}-default`;
  const profileColor = settings.profileColor || (family === "brave" ? "#ea580c" : "#2563eb");

  sendToNative({
    protocol_version: PROTOCOL_VERSION,
    type: "hello",
    event_id: crypto.randomUUID(),
    source_instance_id: instanceId,
    browser_family: family,
    profile_label: profileLabel,
    profile_color: profileColor,
    created_at: new Date().toISOString(),
  });

  if (!settings.enabled) {
    sendToNative({
      protocol_version: PROTOCOL_VERSION,
      type: "pause",
      event_id: crypto.randomUUID(),
      source_instance_id: instanceId,
      paused: true,
      created_at: new Date().toISOString(),
    });
    return updateStatus({
      browserInstanceId: instanceId,
      browserFamily: family,
      paused: true,
      localEligibleTabCount: 0,
      lastEventType: "paused",
    });
  }

  const allTabs = await chrome.tabs.query({});
  const idMap = await mapTabIds(allTabs);
  const redactedTabs: RedactedTab[] = [];
  for (const tab of allTabs) {
    if (typeof tab.id !== "number") continue;
    const tabInstanceId = idMap[String(tab.id)];
    if (!tabInstanceId) continue;
    const filtered = filterAndRedactTab(tab, tabInstanceId, settings.excludedDomains);
    if (filtered) {
      redactedTabs.push(filtered);
    }
  }

  const seq = await nextSequence();
  sendToNative({
    protocol_version: PROTOCOL_VERSION,
    type: "snapshot",
    event_id: crypto.randomUUID(),
    source_instance_id: instanceId,
    sequence: seq,
    created_at: new Date().toISOString(),
    tabs: redactedTabs,
  });

  return updateStatus({
    browserInstanceId: instanceId,
    browserFamily: family,
    paused: false,
    localEligibleTabCount: redactedTabs.length,
    lastEventType: "snapshot_sent",
  });
}

async function sendTabsToRemote(
  tabIds: number[],
  targetInstanceId = "",
  move = false
): Promise<{ ok: boolean; count?: number; moved?: boolean; error?: string }> {
  const settings = await getSettings();
  const instanceId = await getOrCreateInstanceId();
  const allTabs = await chrome.tabs.query({});
  const idMap = await mapTabIds(allTabs);

  const selected = allTabs.filter(
    (t) => typeof t.id === "number" && tabIds.includes(t.id)
  );
  const redacted: RedactedTab[] = [];
  const sourceTabIds: number[] = [];
  for (const tab of selected) {
    if (typeof tab.id !== "number") continue;
    const tabInstanceId = idMap[String(tab.id)] ?? crypto.randomUUID();
    const filtered = filterAndRedactTab(tab, tabInstanceId, settings.excludedDomains);
    if (filtered) {
      redacted.push(filtered);
      sourceTabIds.push(tab.id);
    }
  }

  if (redacted.length === 0) {
    return {
      ok: false,
      error: "Selected tab(s) are excluded or private and cannot be shared.",
    };
  }

  const eventId = crypto.randomUUID();
  const limitedTabs = redacted.slice(0, 50);
  const limitedSourceIds = sourceTabIds.slice(0, 50);

  if (move) {
    pendingMovesInMemory.set(eventId, limitedSourceIds);
    const storedMoves = await chrome.storage.local.get(STORAGE_PENDING_MOVES);
    const pending = (storedMoves[STORAGE_PENDING_MOVES] as Record<string, number[]> | undefined) ?? {};
    pending[eventId] = limitedSourceIds;
    await chrome.storage.local.set({ [STORAGE_PENDING_MOVES]: pending });
  }

  sendToNative({
    protocol_version: PROTOCOL_VERSION,
    type: "transfer_request",
    event_id: eventId,
    source_instance_id: instanceId,
    target_instance_id: targetInstanceId,
    created_at: new Date().toISOString(),
    tabs: limitedTabs,
  });
  return { ok: true, count: limitedTabs.length, moved: move };
}

async function sendCurrentTab(
  targetInstanceId = "",
  move = false
): Promise<{ ok: boolean; moved?: boolean; error?: string }> {
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!activeTab || typeof activeTab.id !== "number") {
    return { ok: false, error: "No active tab found" };
  }
  return sendTabsToRemote([activeTab.id], targetInstanceId, move);
}

function scheduleSnapshot(): void {
  if (pendingSnapshotTimer !== null) {
    clearTimeout(pendingSnapshotTimer);
  }
  pendingSnapshotTimer = setTimeout(() => {
    pendingSnapshotTimer = null;
    void getSettings().then((settings) => {
      if (settings.enabled) {
        void syncState();
      }
    });
  }, 250) as unknown as number;
}

// Register all listeners synchronously at module top level (MV3 requirement).
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_SEND_TAB,
      title: "Send tab to other browser",
      contexts: ["page"],
    });
    chrome.contextMenus.create({
      id: CONTEXT_MENU_MOVE_TAB,
      title: "Move tab to other browser (close here)",
      contexts: ["page"],
    });
  });
  void syncState();
});

chrome.runtime.onStartup.addListener(() => {
  void syncState();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || typeof tab.id !== "number") return;
  if (info.menuItemId === CONTEXT_MENU_SEND_TAB) {
    void sendTabsToRemote([tab.id], "", false);
  } else if (info.menuItemId === CONTEXT_MENU_MOVE_TAB) {
    void sendTabsToRemote([tab.id], "", true);
  }
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "send-current-tab") {
    void sendCurrentTab("", false);
  } else if (command === "move-current-tab") {
    void sendCurrentTab("", true);
  }
});

chrome.tabs.onCreated.addListener(() => {
  scheduleSnapshot();
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.title || changeInfo.status === "complete") {
    scheduleSnapshot();
  }
});

chrome.tabs.onRemoved.addListener(() => {
  scheduleSnapshot();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.action === "get_shelf_data") {
    void Promise.all([
      chrome.storage.local.get([
        STORAGE_STATUS,
        STORAGE_REMOTE_TABS,
        STORAGE_CONNECTED_PEERS,
        STORAGE_PENDING_DUPS,
      ]),
      getSettings(),
    ]).then(([stored, settings]) => {
      sendResponse({
        status: (stored[STORAGE_STATUS] as LocalBridgeStatus | undefined) ?? null,
        remoteTabs: (stored[STORAGE_REMOTE_TABS] as RemoteTabItem[] | undefined) ?? [],
        connectedPeers: (stored[STORAGE_CONNECTED_PEERS] as ConnectedPeer[] | undefined) ?? [],
        pendingDuplicates:
          (stored[STORAGE_PENDING_DUPS] as PendingDuplicateTransfer[] | undefined) ?? [],
        settings,
      });
    });
    return true;
  }

  if (message?.action === "get_local_tabs") {
    void (async () => {
      const settings = await getSettings();
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const items: Array<{ id: number; title: string; hostname: string; active: boolean }> = [];
      for (const tab of tabs) {
        if (typeof tab.id !== "number") continue;
        const filtered = filterAndRedactTab(tab, String(tab.id), settings.excludedDomains);
        if (filtered) {
          items.push({
            id: tab.id,
            title: filtered.title,
            hostname: filtered.hostname,
            active: Boolean(tab.active),
          });
        }
      }
      sendResponse({ tabs: items });
    })();
    return true;
  }

  if (message?.action === "send_tabs" && Array.isArray(message.tabIds)) {
    const ids = message.tabIds.filter((id: unknown): id is number => typeof id === "number");
    const target = typeof message.targetInstanceId === "string" ? message.targetInstanceId : "";
    const move = Boolean(message.move);
    void sendTabsToRemote(ids, target, move).then(sendResponse);
    return true;
  }

  if (message?.action === "send_current_tab") {
    const target = typeof message.targetInstanceId === "string" ? message.targetInstanceId : "";
    const move = Boolean(message.move);
    void sendCurrentTab(target, move).then(sendResponse);
    return true;
  }

  if (message?.action === "open_remote_tab" && typeof message.url === "string") {
    void openUrlWithPolicy(message.url, undefined, true).then(sendResponse);
    return true;
  }

  if (message?.action === "resolve_duplicate") {
    void (async () => {
      const resolution = message.resolution as "focus" | "open_new" | "dismiss";
      if (resolution === "focus" && typeof message.existingTabId === "number") {
        await chrome.tabs.update(message.existingTabId, { active: true });
        if (typeof message.existingWindowId === "number") {
          await chrome.windows.update(message.existingWindowId, { focused: true });
        }
      } else if (resolution === "open_new" && typeof message.url === "string") {
        await chrome.tabs.create({ url: message.url, active: true });
      }
      if (typeof message.pendingId === "string") {
        const stored = await chrome.storage.local.get(STORAGE_PENDING_DUPS);
        const queue = (stored[STORAGE_PENDING_DUPS] as PendingDuplicateTransfer[] | undefined) ?? [];
        const next = queue.filter((q) => q.id !== message.pendingId);
        await chrome.storage.local.set({ [STORAGE_PENDING_DUPS]: next });
        await updateBadge(next.length);
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message?.action === "set_paused" && typeof message.paused === "boolean") {
    void saveSettings({ enabled: !message.paused })
      .then(() => syncState())
      .then((status) => sendResponse({ ok: true, status }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message?.action === "update_profile") {
    void saveSettings({
      profileLabel: typeof message.profileLabel === "string" ? message.profileLabel : undefined,
      profileColor: typeof message.profileColor === "string" ? message.profileColor : undefined,
    })
      .then(() => syncState())
      .then((status) => sendResponse({ ok: true, status }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message?.action === "settings_updated" || message?.action === "snapshot") {
    void syncState()
      .then((status) => sendResponse({ ok: true, status }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message?.action === "refresh_remote") {
    void (async () => {
      try {
        const instanceId = await getOrCreateInstanceId();
        sendToNative({
          protocol_version: PROTOCOL_VERSION,
          type: "get_state",
          event_id: crypto.randomUUID(),
          source_instance_id: instanceId,
          created_at: new Date().toISOString(),
        });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  return false;
});
