import { filterAndRedactTab } from "../shared/filter.js";
import {
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  type BrowserFamily,
  type InboundMessage,
  type LocalBridgeStatus,
  type OutboundMessage,
  type RedactedTab,
  type RemoteTabItem,
} from "../shared/protocol.js";
import { getSettings, saveSettings } from "../shared/settings.js";

const STORAGE_INSTANCE_ID = "tabbridge_instance_id";
const STORAGE_SEQUENCE = "tabbridge_sequence";
const STORAGE_STATUS = "tabbridge_status";
const STORAGE_TAB_IDS = "tabbridge_tab_ids";
const STORAGE_REMOTE_TABS = "tabbridge_remote_tabs";

let nativePort: chrome.runtime.Port | null = null;
let pendingSnapshotTimer: number | null = null;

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

async function handleNativeMessage(msg: InboundMessage): Promise<void> {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "ack" || msg.type === "pong") {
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
    await chrome.storage.local.set({ [STORAGE_REMOTE_TABS]: msg.remote_tabs });
    await updateStatus({
      connected: true,
      lastEventType: "remote_state",
      hostPid: msg.host_pid,
      brokerPid: msg.broker_pid,
      connectedInstances: msg.connected_instances,
      remoteTabCount: msg.remote_tabs.length,
      lastError: null,
    });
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

  sendToNative({
    protocol_version: PROTOCOL_VERSION,
    type: "hello",
    event_id: crypto.randomUUID(),
    source_instance_id: instanceId,
    browser_family: family,
    profile_label: profileLabel,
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
  void syncState();
});

chrome.runtime.onStartup.addListener(() => {
  void syncState();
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
      chrome.storage.local.get([STORAGE_STATUS, STORAGE_REMOTE_TABS]),
      getSettings(),
    ]).then(([stored, settings]) => {
      sendResponse({
        status: (stored[STORAGE_STATUS] as LocalBridgeStatus | undefined) ?? null,
        remoteTabs: (stored[STORAGE_REMOTE_TABS] as RemoteTabItem[] | undefined) ?? [],
        settings,
      });
    });
    return true;
  }

  if (message?.action === "open_remote_tab" && typeof message.url === "string") {
    void (async () => {
      try {
        const parsed = new URL(message.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          sendResponse({ ok: false, error: "Disallowed URL scheme" });
          return;
        }
        await chrome.tabs.create({ url: message.url, active: true });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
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
