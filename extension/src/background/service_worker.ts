import { filterAndRedactTab } from "../shared/filter.js";
import {
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  type BrowserFamily,
  type BrowserMirrorInfo,
  type ConnectedPeer,
  type InboundMessage,
  type LocalBridgeStatus,
  type MirrorAction,
  type MirrorInfo,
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
const STORAGE_MIRRORS = "tabbridge_mirrors";
const STORAGE_BROWSER_MIRRORS = "tabbridge_browser_mirrors";
const STORAGE_MIRROR_TARGETS = "tabbridge_mirror_targets";
const STORAGE_MIRROR_SEQS = "tabbridge_mirror_sequences";

const CONTEXT_MENU_SEND_PARENT = "tabbridge-send-menu";
const CONTEXT_MENU_MOVE_PARENT = "tabbridge-move-menu";
const CONTEXT_MENU_SEND_PREFIX = "tabbridge-send-to:";
const CONTEXT_MENU_MOVE_PREFIX = "tabbridge-move-to:";

let nativePort: chrome.runtime.Port | null = null;
let pendingSnapshotTimer: number | null = null;
let menuRebuildQueue: Promise<void> = Promise.resolve();
let inboundMessageQueue: Promise<void> = Promise.resolve();
const pendingMovesInMemory = new Map<string, number[]>();
const suppressedMirrorNavigations = new Map<number, { url: string; expiresAt: number }>();
const suppressedMirrorCloses = new Set<number>();
const closingMirrorTabIds = new Set<number>();
const inFlightMirrorStarts = new Set<string>();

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
    inboundMessageQueue = inboundMessageQueue
      .then(() => handleNativeMessage(raw as InboundMessage))
      .catch(() => undefined);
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
    const peers = msg.connected_peers ?? [];
    await chrome.storage.local.set({
      [STORAGE_REMOTE_TABS]: msg.remote_tabs,
      [STORAGE_CONNECTED_PEERS]: peers,
    });
    rebuildContextMenus(peers);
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
  } else if (msg.type === "mirror_state") {
    inFlightMirrorStarts.clear();
    await chrome.storage.local.set({
      [STORAGE_MIRRORS]: msg.mirrors,
      [STORAGE_BROWSER_MIRRORS]: msg.browser_mirrors ?? [],
    });
    void ensureBrowserMirrorTabs();
  } else if (msg.type === "shared_settings") {
    const before = await getSettings();
    const after = await saveSettings({
      excludedDomains: msg.excluded_domains,
      showFullUrl: msg.show_full_url,
      duplicatePolicy: msg.duplicate_policy,
    });
    const domainsChanged =
      JSON.stringify(before.excludedDomains) !== JSON.stringify(after.excludedDomains);
    if (domainsChanged && after.enabled) {
      await syncState();
    }
  } else if (msg.type === "mirror_deliver") {
    const isNew = await markDeliverySeen(msg.causation_id);
    if (!isNew) return;
    const stored = await chrome.storage.local.get([
      STORAGE_MIRROR_TARGETS,
      STORAGE_MIRRORS,
      STORAGE_TAB_IDS,
    ]);
    const targetMap = (stored[STORAGE_MIRROR_TARGETS] as Record<string, number> | undefined) ?? {};
    const mirrors = (stored[STORAGE_MIRRORS] as MirrorInfo[] | undefined) ?? [];
    const idMap = (stored[STORAGE_TAB_IDS] as Record<string, string> | undefined) ?? {};

    const resolveLocalTabId = (): number | undefined => {
      if (typeof targetMap[msg.mirror_id] === "number") {
        return targetMap[msg.mirror_id];
      }
      if (msg.target_tab_instance_id) {
        const directEntry = Object.entries(idMap).find(
          ([, instTabId]) => instTabId === msg.target_tab_instance_id
        );
        if (directEntry) return Number(directEntry[0]);
        const numericId = Number(msg.target_tab_instance_id);
        if (Number.isInteger(numericId) && numericId > 0) return numericId;
      }
      const mirror = mirrors.find((m) => m.mirror_id === msg.mirror_id);
      if (mirror) {
        const entry = Object.entries(idMap).find(
          ([, instTabId]) => instTabId === mirror.source_tab_instance_id
        );
        if (entry) return Number(entry[0]);
      }
      return undefined;
    };

    if (msg.mode === "focus") {
      const localTabId = resolveLocalTabId();
      if (typeof localTabId === "number") {
        const focusedTab = await chrome.tabs.update(localTabId, { active: true }).catch(() => null);
        if (focusedTab) {
          await chrome.windows.update(focusedTab.windowId, { focused: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (msg.mode === "close") {
      const localTabId = resolveLocalTabId();
      if (typeof localTabId === "number") {
        suppressedMirrorCloses.add(localTabId);
        closingMirrorTabIds.add(localTabId);
        delete targetMap[msg.mirror_id];
        await chrome.storage.local.set({ [STORAGE_MIRROR_TARGETS]: targetMap });
        await chrome.tabs.remove(localTabId).catch(() => {
          closingMirrorTabIds.delete(localTabId);
        });
      }
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(msg.url);
    } catch {
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return;
    }
    if (msg.mode === "open") {
      const created = await chrome.tabs.create({
        url: msg.url,
        active: Boolean(msg.focus_on_update),
      });
      if (typeof created.id === "number") {
        if (msg.focus_on_update) {
          await chrome.windows.update(created.windowId, { focused: true }).catch(() => undefined);
        }
        targetMap[msg.mirror_id] = created.id;
        await chrome.storage.local.set({ [STORAGE_MIRROR_TARGETS]: targetMap });
        const instanceId = await getOrCreateInstanceId();
        sendToNative({
          protocol_version: PROTOCOL_VERSION,
          type: "mirror_bind",
          event_id: crypto.randomUUID(),
          source_instance_id: instanceId,
          mirror_id: msg.mirror_id,
          target_tab_instance_id: String(created.id),
          created_at: new Date().toISOString(),
        });
      }
    } else if (msg.mode === "update") {
      const localTabId = resolveLocalTabId();
      if (typeof localTabId === "number") {
        suppressedMirrorNavigations.set(localTabId, {
          url: msg.url,
          expiresAt: Date.now() + 5000,
        });
        const updateProps: chrome.tabs.UpdateProperties = { url: msg.url };
        if (msg.focus_on_update) {
          updateProps.active = true;
        }
        const updatedTab = await chrome.tabs.update(localTabId, updateProps).catch(() => null);
        if (updatedTab && msg.focus_on_update) {
          await chrome.windows.update(updatedTab.windowId, { focused: true }).catch(() => undefined);
        }
      }
    }
  } else if (msg.type === "error") {
    inFlightMirrorStarts.clear();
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

async function getOrAssignTabInstanceId(tabId: number): Promise<string> {
  const stored = await chrome.storage.local.get(STORAGE_TAB_IDS);
  const existing = (stored[STORAGE_TAB_IDS] as Record<string, string> | undefined) ?? {};
  const key = String(tabId);
  if (existing[key]) {
    return existing[key];
  }
  const created = crypto.randomUUID();
  existing[key] = created;
  await chrome.storage.local.set({ [STORAGE_TAB_IDS]: existing });
  return created;
}

async function startMirrorForTab(
  tabId: number,
  targetInstanceId: string
): Promise<{ ok: boolean; error?: string }> {
  if (!targetInstanceId) {
    return { ok: false, error: "Select a destination browser first." };
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || typeof tab.id !== "number") {
    return { ok: false, error: "Tab not found" };
  }
  const settings = await getSettings();
  const tabInstanceId = await getOrAssignTabInstanceId(tab.id);
  const filtered = filterAndRedactTab(tab, tabInstanceId, settings.excludedDomains);
  if (!filtered) {
    return { ok: false, error: "Tab is excluded or private and cannot be mirrored." };
  }
  const instanceId = await getOrCreateInstanceId();
  const storedMirrors = await chrome.storage.local.get(STORAGE_MIRRORS);
  const mirrors = (storedMirrors[STORAGE_MIRRORS] as MirrorInfo[] | undefined) ?? [];
  const exists = mirrors.some(
    (m) =>
      m.source_instance_id === instanceId &&
      m.source_tab_instance_id === tabInstanceId &&
      m.target_instance_id === targetInstanceId
  );
  const key = `${tabInstanceId}->${targetInstanceId}`;
  if (exists || inFlightMirrorStarts.has(key)) {
    return { ok: true };
  }
  inFlightMirrorStarts.add(key);
  setTimeout(() => inFlightMirrorStarts.delete(key), 5000);

  sendToNative({
    protocol_version: PROTOCOL_VERSION,
    type: "mirror_start",
    event_id: crypto.randomUUID(),
    source_instance_id: instanceId,
    target_instance_id: targetInstanceId,
    mirror_id: crypto.randomUUID(),
    created_at: new Date().toISOString(),
    tab: filtered,
  });
  return { ok: true };
}

async function ensureBrowserMirrorTabs(): Promise<void> {
  const settings = await getSettings();
  if (!settings.enabled) return;
  const instanceId = await getOrCreateInstanceId();
  const stored = await chrome.storage.local.get([
    STORAGE_BROWSER_MIRRORS,
    STORAGE_MIRRORS,
    STORAGE_MIRROR_TARGETS,
  ]);
  const rules = (stored[STORAGE_BROWSER_MIRRORS] as BrowserMirrorInfo[] | undefined) ?? [];
  const activeRules = rules.filter((r) => !r.is_paused && r.source_instance_id === instanceId);
  if (activeRules.length === 0) return;

  const mirrors = (stored[STORAGE_MIRRORS] as MirrorInfo[] | undefined) ?? [];
  const targetMap = (stored[STORAGE_MIRROR_TARGETS] as Record<string, number> | undefined) ?? {};
  const targetLocalTabIds = new Set(Object.values(targetMap));

  const allTabs = await chrome.tabs.query({});
  const idMap = await mapTabIds(allTabs);

  for (const rule of activeRules) {
    for (const tab of allTabs) {
      if (typeof tab.id !== "number") continue;
      if (targetLocalTabIds.has(tab.id) || closingMirrorTabIds.has(tab.id)) continue;
      const tabInstId = idMap[String(tab.id)];
      if (!tabInstId) continue;
      const alreadyMirrored = mirrors.some(
        (m) =>
          m.source_instance_id === instanceId &&
          m.source_tab_instance_id === tabInstId &&
          m.target_instance_id === rule.target_instance_id
      );
      const key = `${tabInstId}->${rule.target_instance_id}`;
      if (alreadyMirrored || inFlightMirrorStarts.has(key)) continue;
      const filtered = filterAndRedactTab(tab, tabInstId, settings.excludedDomains);
      if (!filtered) continue;

      inFlightMirrorStarts.add(key);
      setTimeout(() => inFlightMirrorStarts.delete(key), 5000);
      sendToNative({
        protocol_version: PROTOCOL_VERSION,
        type: "mirror_start",
        event_id: crypto.randomUUID(),
        source_instance_id: instanceId,
        target_instance_id: rule.target_instance_id,
        mirror_id: crypto.randomUUID(),
        created_at: new Date().toISOString(),
        tab: filtered,
      });
    }
  }
}

async function startMirrorForCurrentTab(
  targetInstanceId: string
): Promise<{ ok: boolean; error?: string }> {
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!activeTab || typeof activeTab.id !== "number") {
    return { ok: false, error: "No active tab found" };
  }
  return startMirrorForTab(activeTab.id, targetInstanceId);
}

async function findLocalTabIdForMirror(mirrorId: string): Promise<number | null> {
  const instanceId = await getOrCreateInstanceId();
  const stored = await chrome.storage.local.get([
    STORAGE_MIRRORS,
    STORAGE_MIRROR_TARGETS,
    STORAGE_TAB_IDS,
  ]);
  const mirrors = (stored[STORAGE_MIRRORS] as MirrorInfo[] | undefined) ?? [];
  const targetMap = (stored[STORAGE_MIRROR_TARGETS] as Record<string, number> | undefined) ?? {};
  const idMap = (stored[STORAGE_TAB_IDS] as Record<string, string> | undefined) ?? {};

  const mirror = mirrors.find((m) => m.mirror_id === mirrorId);
  if (!mirror) return null;
  if (mirror.target_instance_id === instanceId && typeof targetMap[mirrorId] === "number") {
    return targetMap[mirrorId] ?? null;
  }
  if (mirror.source_instance_id === instanceId) {
    const entry = Object.entries(idMap).find(
      ([, instTabId]) => instTabId === mirror.source_tab_instance_id
    );
    if (entry) return Number(entry[0]);
  }
  return null;
}

async function maybeSendMirrorUpdate(
  tabId: number,
  force = false,
  onlyMirrorId?: string
): Promise<boolean> {
  const settings = await getSettings();
  if (!settings.enabled && !force) return false;
  const instanceId = await getOrCreateInstanceId();
  const stored = await chrome.storage.local.get([
    STORAGE_MIRRORS,
    STORAGE_TAB_IDS,
    STORAGE_MIRROR_TARGETS,
    STORAGE_MIRROR_SEQS,
  ]);
  const mirrors = (stored[STORAGE_MIRRORS] as MirrorInfo[] | undefined) ?? [];
  const idMap = (stored[STORAGE_TAB_IDS] as Record<string, string> | undefined) ?? {};
  const targetMap = (stored[STORAGE_MIRROR_TARGETS] as Record<string, number> | undefined) ?? {};
  const tabInstanceId = idMap[String(tabId)] ?? String(tabId);

  const matching = mirrors.filter((m) => {
    if (onlyMirrorId && m.mirror_id !== onlyMirrorId) return false;
    if (m.is_paused && !force) return false;
    const isSource = m.source_instance_id === instanceId && m.source_tab_instance_id === tabInstanceId;
    const isTwoWayTarget =
      m.is_two_way && m.target_instance_id === instanceId && targetMap[m.mirror_id] === tabId;
    return isSource || isTwoWayTarget;
  });
  if (matching.length === 0) return false;

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return false;

  if (!force) {
    const suppressed = suppressedMirrorNavigations.get(tabId);
    if (suppressed && suppressed.expiresAt > Date.now() && suppressed.url === tab.url) {
      suppressedMirrorNavigations.delete(tabId);
      return false;
    }
  }

  const filtered = filterAndRedactTab(tab, tabInstanceId, settings.excludedDomains);
  if (!filtered) return false;

  const seqMap = (stored[STORAGE_MIRROR_SEQS] as Record<string, number> | undefined) ?? {};
  for (const m of matching) {
    const nextSeq = (seqMap[m.mirror_id] ?? 0) + 1;
    seqMap[m.mirror_id] = nextSeq;
    sendToNative({
      protocol_version: PROTOCOL_VERSION,
      type: "mirror_update",
      event_id: crypto.randomUUID(),
      source_instance_id: instanceId,
      mirror_id: m.mirror_id,
      sequence: nextSeq,
      force,
      created_at: new Date().toISOString(),
      tab: filtered,
    });
  }
  await chrome.storage.local.set({ [STORAGE_MIRROR_SEQS]: seqMap });
  return true;
}

async function handleMirrorTabClosed(closedTabId: number): Promise<void> {
  closingMirrorTabIds.delete(closedTabId);
  if (suppressedMirrorCloses.has(closedTabId)) {
    suppressedMirrorCloses.delete(closedTabId);
    return;
  }
  const instanceId = await getOrCreateInstanceId();
  const stored = await chrome.storage.local.get([
    STORAGE_MIRRORS,
    STORAGE_TAB_IDS,
    STORAGE_MIRROR_TARGETS,
  ]);
  const mirrors = (stored[STORAGE_MIRRORS] as MirrorInfo[] | undefined) ?? [];
  const idMap = (stored[STORAGE_TAB_IDS] as Record<string, string> | undefined) ?? {};
  const targetMap = (stored[STORAGE_MIRROR_TARGETS] as Record<string, number> | undefined) ?? {};
  const tabInstanceId = idMap[String(closedTabId)];

  for (const m of mirrors) {
    const isSource = Boolean(
      tabInstanceId && m.source_instance_id === instanceId && m.source_tab_instance_id === tabInstanceId
    );
    const isTarget = m.target_instance_id === instanceId && targetMap[m.mirror_id] === closedTabId;
    if (isSource || isTarget) {
      if (isTarget) {
        delete targetMap[m.mirror_id];
        await chrome.storage.local.set({ [STORAGE_MIRROR_TARGETS]: targetMap });
      }
      sendToNative({
        protocol_version: PROTOCOL_VERSION,
        type: "mirror_control",
        event_id: crypto.randomUUID(),
        source_instance_id: instanceId,
        mirror_id: m.mirror_id,
        action: "tab_closed",
        created_at: new Date().toISOString(),
      });
    }
  }
}

function scheduleSnapshot(): void {
  if (pendingSnapshotTimer !== null) {
    clearTimeout(pendingSnapshotTimer);
  }
  pendingSnapshotTimer = setTimeout(() => {
    pendingSnapshotTimer = null;
    void getSettings().then((settings) => {
      if (settings.enabled) {
        void syncState().then(() => ensureBrowserMirrorTabs());
      }
    });
  }, 250) as unknown as number;
}

function rebuildContextMenus(peers: ConnectedPeer[]): void {
  menuRebuildQueue = menuRebuildQueue.then(
    () =>
      new Promise<void>((resolve) => {
        chrome.contextMenus.removeAll(() => {
          const contexts: [chrome.contextMenus.ContextType, ...chrome.contextMenus.ContextType[]] = [
            "page",
            "action",
          ];
          chrome.contextMenus.create({
            id: CONTEXT_MENU_SEND_PARENT,
            title: "Send tab to…",
            contexts,
          });
          chrome.contextMenus.create({
            id: CONTEXT_MENU_MOVE_PARENT,
            title: "Move tab to… (close here)",
            contexts,
          });

          if (peers.length === 0) {
            chrome.contextMenus.create({
              id: `${CONTEXT_MENU_SEND_PREFIX}none`,
              parentId: CONTEXT_MENU_SEND_PARENT,
              title: "No destination browser connected",
              enabled: false,
              contexts,
            });
            chrome.contextMenus.create({
              id: `${CONTEXT_MENU_MOVE_PREFIX}none`,
              parentId: CONTEXT_MENU_MOVE_PARENT,
              title: "No destination browser connected",
              enabled: false,
              contexts,
            });
          } else {
            for (const peer of peers) {
              const label = `${peer.profile_label} #${peer.instance_id.slice(0, 4)} (${peer.browser_family})`;
              chrome.contextMenus.create({
                id: `${CONTEXT_MENU_SEND_PREFIX}${peer.instance_id}`,
                parentId: CONTEXT_MENU_SEND_PARENT,
                title: label,
                contexts,
              });
              chrome.contextMenus.create({
                id: `${CONTEXT_MENU_MOVE_PREFIX}${peer.instance_id}`,
                parentId: CONTEXT_MENU_MOVE_PARENT,
                title: label,
                contexts,
              });
            }
          }
          resolve();
        });
      })
  );
}

// Register all listeners synchronously at module top level (MV3 requirement).
chrome.runtime.onInstalled.addListener(() => {
  rebuildContextMenus([]);
  void syncState();
});

chrome.runtime.onStartup.addListener(() => {
  void chrome.storage.local.get(STORAGE_CONNECTED_PEERS).then((res) => {
    const peers = (res[STORAGE_CONNECTED_PEERS] as ConnectedPeer[] | undefined) ?? [];
    rebuildContextMenus(peers);
  });
  void syncState();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const menuId = String(info.menuItemId);
  const isSend = menuId.startsWith(CONTEXT_MENU_SEND_PREFIX);
  const isMove = menuId.startsWith(CONTEXT_MENU_MOVE_PREFIX);
  if (!isSend && !isMove) return;

  const targetId = menuId.slice(
    isSend ? CONTEXT_MENU_SEND_PREFIX.length : CONTEXT_MENU_MOVE_PREFIX.length
  );
  if (!targetId || targetId === "none") return;

  if (tab && typeof tab.id === "number") {
    void sendTabsToRemote([tab.id], targetId, isMove);
  } else {
    void sendCurrentTab(targetId, isMove);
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

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    void maybeSendMirrorUpdate(tabId);
  }
  if (changeInfo.url || changeInfo.title || changeInfo.status === "complete") {
    scheduleSnapshot();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void handleMirrorTabClosed(tabId);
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
        STORAGE_MIRRORS,
        STORAGE_BROWSER_MIRRORS,
      ]),
      getSettings(),
    ]).then(([stored, settings]) => {
      sendResponse({
        status: (stored[STORAGE_STATUS] as LocalBridgeStatus | undefined) ?? null,
        remoteTabs: (stored[STORAGE_REMOTE_TABS] as RemoteTabItem[] | undefined) ?? [],
        connectedPeers: (stored[STORAGE_CONNECTED_PEERS] as ConnectedPeer[] | undefined) ?? [],
        pendingDuplicates:
          (stored[STORAGE_PENDING_DUPS] as PendingDuplicateTransfer[] | undefined) ?? [],
        mirrors: (stored[STORAGE_MIRRORS] as MirrorInfo[] | undefined) ?? [],
        browserMirrors: (stored[STORAGE_BROWSER_MIRRORS] as BrowserMirrorInfo[] | undefined) ?? [],
        settings,
      });
    });
    return true;
  }

  if (message?.action === "browser_mirror_start") {
    const target = typeof message.targetInstanceId === "string" ? message.targetInstanceId : "";
    if (!target) {
      sendResponse({ ok: false, error: "Select a destination browser first." });
      return true;
    }
    void getOrCreateInstanceId().then((instanceId) => {
      sendToNative({
        protocol_version: PROTOCOL_VERSION,
        type: "browser_mirror_start",
        event_id: crypto.randomUUID(),
        source_instance_id: instanceId,
        target_instance_id: target,
        rule_id: crypto.randomUUID(),
        created_at: new Date().toISOString(),
      });
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message?.action === "browser_mirror_control" && typeof message.ruleId === "string") {
    const action = message.controlAction as
      | "pause"
      | "resume"
      | "unpair"
      | "toggle_two_way"
      | "toggle_focus"
      | "toggle_sync_close";
    void getOrCreateInstanceId().then((instanceId) => {
      sendToNative({
        protocol_version: PROTOCOL_VERSION,
        type: "browser_mirror_control",
        event_id: crypto.randomUUID(),
        source_instance_id: instanceId,
        rule_id: message.ruleId,
        action,
        created_at: new Date().toISOString(),
      });
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message?.action === "mirror_current_tab") {
    const target = typeof message.targetInstanceId === "string" ? message.targetInstanceId : "";
    void startMirrorForCurrentTab(target).then(sendResponse);
    return true;
  }

  if (message?.action === "mirror_tab" && typeof message.tabId === "number") {
    const target = typeof message.targetInstanceId === "string" ? message.targetInstanceId : "";
    void startMirrorForTab(message.tabId, target).then(sendResponse);
    return true;
  }

  if (message?.action === "mirror_control" && typeof message.mirrorId === "string") {
    const action = message.controlAction as MirrorAction;
    void getOrCreateInstanceId().then((instanceId) => {
      sendToNative({
        protocol_version: PROTOCOL_VERSION,
        type: "mirror_control",
        event_id: crypto.randomUUID(),
        source_instance_id: instanceId,
        mirror_id: message.mirrorId,
        action,
        created_at: new Date().toISOString(),
      });
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message?.action === "mirror_sync_now" && typeof message.mirrorId === "string") {
    void (async () => {
      const tabId = await findLocalTabIdForMirror(message.mirrorId);
      if (typeof tabId !== "number") {
        sendResponse({ ok: false, error: "Paired tab is not open in this browser." });
        return;
      }
      const ok = await maybeSendMirrorUpdate(tabId, true, message.mirrorId);
      sendResponse(ok ? { ok: true } : { ok: false, error: "Could not sync this tab." });
    })();
    return true;
  }

  if (message?.action === "mirror_focus_tab" && typeof message.mirrorId === "string") {
    void (async () => {
      const instanceId = await getOrCreateInstanceId();
      const stored = await chrome.storage.local.get(STORAGE_MIRRORS);
      const mirrors = (stored[STORAGE_MIRRORS] as MirrorInfo[] | undefined) ?? [];
      const mirror = mirrors.find((m) => m.mirror_id === message.mirrorId);
      if (!mirror) {
        sendResponse({ ok: false, error: "Mirror not found." });
        return;
      }
      if (mirror.target_instance_id === instanceId) {
        const tabId = await findLocalTabIdForMirror(message.mirrorId);
        if (typeof tabId !== "number") {
          sendResponse({ ok: false, error: "Target tab is not open." });
          return;
        }
        const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
        if (tab) {
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
        }
        sendResponse({ ok: Boolean(tab) });
        return;
      }
      sendToNative({
        protocol_version: PROTOCOL_VERSION,
        type: "mirror_control",
        event_id: crypto.randomUUID(),
        source_instance_id: instanceId,
        mirror_id: message.mirrorId,
        action: "focus_target",
        created_at: new Date().toISOString(),
      });
      sendResponse({ ok: true });
    })();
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

  if (message?.action === "settings_updated") {
    void (async () => {
      try {
        const instanceId = await getOrCreateInstanceId();
        const settings = await getSettings();
        sendToNative({
          protocol_version: PROTOCOL_VERSION,
          type: "settings_update",
          event_id: crypto.randomUUID(),
          source_instance_id: instanceId,
          excluded_domains: settings.excludedDomains,
          show_full_url: settings.showFullUrl,
          duplicate_policy: settings.duplicatePolicy,
          created_at: new Date().toISOString(),
        });
        const status = await syncState();
        sendResponse({ ok: true, status });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message?.action === "snapshot") {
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
