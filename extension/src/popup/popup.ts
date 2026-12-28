import {
  isAudioEligibleUrl,
  type AudioDeviceInfo,
  type AudioSessionInfo,
  type AudioStateSnapshot,
} from "../shared/audio.js";
import type {
  BrowserMirrorInfo,
  ConnectedPeer,
  LocalBridgeStatus,
  MirrorInfo,
  PendingDuplicateTransfer,
  RemoteTabItem,
  TabBridgeSettings,
} from "../shared/protocol.js";

interface ShelfDataResponse {
  status: LocalBridgeStatus | null;
  remoteTabs: RemoteTabItem[];
  connectedPeers: ConnectedPeer[];
  pendingDuplicates: PendingDuplicateTransfer[];
  mirrors: MirrorInfo[];
  browserMirrors: BrowserMirrorInfo[];
  settings: TabBridgeSettings;
}

interface LocalTabItem {
  id: number;
  title: string;
  hostname: string;
  active: boolean;
  windowId: number;
  windowNumber: number;
  isFocusedWindow: boolean;
  isFocusedTab: boolean;
}

type PopupMode = "shelf" | "send" | "move" | "mirrors" | "audio";

const badgeEl = document.getElementById("conn-badge") as HTMLSpanElement;
const pauseBtn = document.getElementById("btn-pause") as HTMLButtonElement;
const settingsBtn = document.getElementById("btn-settings") as HTMLButtonElement;
const targetPeerSelect = document.getElementById("target-peer") as HTMLSelectElement;
const sendCurrentBtn = document.getElementById("btn-send-current") as HTMLButtonElement;
const dupContainer = document.getElementById("dup-container") as HTMLDivElement;

const shelfModeBtn = document.getElementById("tab-shelf") as HTMLButtonElement;
const sendModeBtn = document.getElementById("tab-send") as HTMLButtonElement;
const moveModeBtn = document.getElementById("tab-move") as HTMLButtonElement;
const mirrorsModeBtn = document.getElementById("tab-mirrors") as HTMLButtonElement;
const audioModeBtn = document.getElementById("tab-audio") as HTMLButtonElement;

const searchInput = document.getElementById("search-input") as HTMLInputElement;
const multiBar = document.getElementById("multi-bar") as HTMLDivElement;
const selectAllChk = document.getElementById("chk-select-all") as HTMLInputElement;
const sendSelectedBtn = document.getElementById("btn-send-selected") as HTMLButtonElement;
const tabListEl = document.getElementById("tab-list") as HTMLDivElement;

const myProfileDot = document.getElementById("my-profile-dot") as HTMLSpanElement;
const myProfileText = document.getElementById("my-profile-text") as HTMLSpanElement;
const editProfileBtn = document.getElementById("btn-edit-profile") as HTMLButtonElement;
const profileEditForm = document.getElementById("profile-edit-form") as HTMLFormElement;
const inputProfileName = document.getElementById("input-profile-name") as HTMLInputElement;
const inputProfileColor = document.getElementById("input-profile-color") as HTMLInputElement;

const noticeEl = document.getElementById("notice") as HTMLDivElement;
const errorEl = document.getElementById("error") as HTMLDivElement;
const footerStatsEl = document.getElementById("footer-stats") as HTMLSpanElement;
const refreshBtn = document.getElementById("btn-refresh") as HTMLButtonElement;

let currentData: ShelfDataResponse | null = null;
let localTabs: LocalTabItem[] = [];
let audioState: AudioStateSnapshot | null = null;
let audioTabs: chrome.tabs.Tab[] = [];
let currentMode: PopupMode = "shelf";
const selectedTabIds = new Set<number>();

function setNotice(text: string): void {
  noticeEl.textContent = text;
  if (text) {
    setTimeout(() => {
      if (noticeEl.textContent === text) noticeEl.textContent = "";
    }, 2500);
  }
}

function getMyProfileInfo(): { instanceId: string; label: string; family: string; color: string } {
  const family = currentData?.status?.browserFamily ?? "chrome";
  const instanceId = currentData?.status?.browserInstanceId ?? "0000";
  const label = currentData?.settings.profileLabel || `${family}-default`;
  const color =
    currentData?.settings.profileColor || (family === "brave" ? "#ea580c" : "#2563eb");
  return { instanceId, label, family, color };
}

function renderStatus(status: LocalBridgeStatus | null, settings: TabBridgeSettings): void {
  const isPaused = !settings.enabled || Boolean(status?.paused);
  pauseBtn.textContent = isPaused ? "Resume" : "Pause";

  if (!status) {
    badgeEl.textContent = "Starting";
    badgeEl.className = "badge";
    footerStatsEl.textContent = "Waiting for initial sync…";
    errorEl.textContent = "";
    return;
  }

  if (isPaused) {
    badgeEl.textContent = "Paused";
    badgeEl.className = "badge paused";
  } else if (status.connected) {
    badgeEl.textContent = "Connected";
    badgeEl.className = "badge ok";
  } else {
    badgeEl.textContent = "Disconnected";
    badgeEl.className = "badge err";
  }

  footerStatsEl.textContent =
    `${status.connectedInstances} browser(s) · Local: ${status.localEligibleTabCount} · Remote: ${status.remoteTabCount}`;
  errorEl.textContent = status.lastError ?? "";

  const my = getMyProfileInfo();
  myProfileDot.style.backgroundColor = my.color;
  const focusedTab = localTabs.find((t) => t.isFocusedTab);
  myProfileText.textContent = focusedTab
    ? `${my.label} #${my.instanceId.slice(0, 4)} · Win ${focusedTab.windowNumber}: ${focusedTab.title}`
    : `This profile: ${my.label} · #${my.instanceId.slice(0, 4)}`;
  myProfileText.title = focusedTab
    ? `Focused tab in Window ${focusedTab.windowNumber}: ${focusedTab.title} (${focusedTab.hostname})`
    : "";
  if (profileEditForm.classList.contains("hidden")) {
    inputProfileName.value = settings.profileLabel;
    inputProfileColor.value = my.color;
  }
}

function renderPeers(peers: ConnectedPeer[], remoteTabs: RemoteTabItem[]): void {
  const prevValue = targetPeerSelect.value;
  targetPeerSelect.replaceChildren();

  // Collect unique local windows ordered 1, 2, ...
  const localWins = new Map<number, { windowId: number; windowNumber: number; isFocused: boolean }>();
  for (const t of localTabs) {
    if (!localWins.has(t.windowNumber)) {
      localWins.set(t.windowNumber, {
        windowId: t.windowId,
        windowNumber: t.windowNumber,
        isFocused: t.isFocusedWindow,
      });
    }
  }
  const winList = Array.from(localWins.values()).sort((a, b) => a.windowNumber - b.windowNumber);

  // Collect unique remote windows per peer ordered 1, 2, ...
  const peerWindows = new Map<string, number[]>();
  for (const rt of remoteTabs) {
    const wNum = rt.window_local_id ?? 1;
    const list = peerWindows.get(rt.source_instance_id) ?? [];
    if (!list.includes(wNum)) list.push(wNum);
    peerWindows.set(rt.source_instance_id, list);
  }
  for (const list of peerWindows.values()) {
    list.sort((a, b) => a - b);
  }

  if (peers.length === 0 && winList.length <= 1) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No destination browser or other window";
    targetPeerSelect.appendChild(opt);
    targetPeerSelect.disabled = true;
    sendCurrentBtn.disabled = true;
    return;
  }

  targetPeerSelect.disabled = false;
  sendCurrentBtn.disabled = false;
  for (const peer of peers) {
    const sig = peer.instance_id.slice(0, 4);
    const label = `${peer.profile_label} #${sig} (${peer.browser_family})`;
    const rWins = peerWindows.get(peer.instance_id) ?? [];
    if (rWins.length > 1) {
      const group = document.createElement("optgroup");
      group.label = label;
      for (const wNum of rWins) {
        const opt = document.createElement("option");
        opt.value = `${peer.instance_id}@win:${wNum}`;
        opt.textContent = `To: ${peer.profile_label} #${sig} · Window ${wNum}`;
        group.appendChild(opt);
      }
      targetPeerSelect.appendChild(group);
    } else {
      const opt = document.createElement("option");
      opt.value = peer.instance_id;
      opt.textContent = `To: ${label}`;
      targetPeerSelect.appendChild(opt);
    }
  }
  if (winList.length > 1) {
    const my = getMyProfileInfo();
    const group = document.createElement("optgroup");
    group.label = `This profile (${my.label} #${my.instanceId.slice(0, 4)})`;
    for (const w of winList) {
      const opt = document.createElement("option");
      opt.value = `win:${w.windowId}`;
      opt.textContent = `To: Window ${w.windowNumber}${w.isFocused ? " (Current)" : ""}`;
      group.appendChild(opt);
    }
    targetPeerSelect.appendChild(group);
  }
  const allOptions = Array.from(targetPeerSelect.options).map((o) => o.value);
  if (allOptions.includes(prevValue)) {
    targetPeerSelect.value = prevValue;
  }
}

function renderPendingDuplicates(pending: PendingDuplicateTransfer[]): void {
  dupContainer.replaceChildren();
  if (pending.length === 0) {
    dupContainer.classList.add("hidden");
    return;
  }
  dupContainer.classList.remove("hidden");
  const item = pending[0];
  if (!item) return;

  const banner = document.createElement("div");
  banner.className = "dup-banner";

  const msg = document.createElement("div");
  msg.textContent = `Incoming tab from ${item.source_profile_label} is already open: ${item.title}`;

  const actions = document.createElement("div");
  actions.className = "row-actions";

  const focusBtn = document.createElement("button");
  focusBtn.type = "button";
  focusBtn.textContent = "Focus Existing";
  focusBtn.addEventListener("click", () => {
    void chrome.runtime
      .sendMessage({
        action: "resolve_duplicate",
        resolution: "focus",
        pendingId: item.id,
        existingTabId: item.existingTabId,
        existingWindowId: item.existingWindowId,
      })
      .then(() => void loadShelf());
  });

  const openNewBtn = document.createElement("button");
  openNewBtn.type = "button";
  openNewBtn.textContent = "Open New";
  openNewBtn.addEventListener("click", () => {
    void chrome.runtime
      .sendMessage({
        action: "resolve_duplicate",
        resolution: "open_new",
        pendingId: item.id,
        url: item.url,
      })
      .then(() => void loadShelf());
  });

  const dismissBtn = document.createElement("button");
  dismissBtn.type = "button";
  dismissBtn.textContent = "Dismiss";
  dismissBtn.addEventListener("click", () => {
    void chrome.runtime
      .sendMessage({
        action: "resolve_duplicate",
        resolution: "dismiss",
        pendingId: item.id,
      })
      .then(() => void loadShelf());
  });

  actions.append(focusBtn, openNewBtn, dismissBtn);
  banner.append(msg, actions);
  dupContainer.appendChild(banner);
}

function createProfileBox(
  label: string,
  sig: string,
  family: string,
  color: string,
  countText: string
): { box: HTMLDivElement; ul: HTMLUListElement } {
  const box = document.createElement("div");
  box.className = "profile-box";
  box.style.borderColor = color;

  const header = document.createElement("div");
  header.className = "profile-box-header";
  header.style.background = `color-mix(in srgb, ${color} 14%, transparent)`;

  const titleWrap = document.createElement("div");
  titleWrap.className = "profile-box-title";

  const dot = document.createElement("span");
  dot.className = "color-dot";
  dot.style.backgroundColor = color;

  const nameEl = document.createElement("span");
  nameEl.textContent = sig ? `${label} #${sig}` : label;

  const pill = document.createElement("span");
  pill.className = `browser-pill ${family === "brave" ? "brave" : ""}`;
  pill.textContent = family;

  titleWrap.append(dot, nameEl, pill);

  const countEl = document.createElement("span");
  countEl.className = "profile-box-count";
  countEl.textContent = countText;

  header.append(titleWrap, countEl);

  const ul = document.createElement("ul");
  ul.className = "profile-box-tabs";

  box.append(header, ul);
  return { box, ul };
}

function renderShelfMode(remoteTabs: RemoteTabItem[], settings: TabBridgeSettings): void {
  const query = searchInput.value.trim().toLowerCase();
  const filtered = query
    ? remoteTabs.filter(
        (t) =>
          t.title.toLowerCase().includes(query) ||
          t.hostname.toLowerCase().includes(query) ||
          t.browser_family.toLowerCase().includes(query) ||
          t.profile_label.toLowerCase().includes(query)
      )
    : remoteTabs;

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = query
      ? "No remote tabs match your filter."
      : "No remote tabs available from other profiles yet.";
    tabListEl.appendChild(empty);
    return;
  }

  const groups = new Map<
    string,
    { instanceId: string; label: string; family: string; color: string; tabs: RemoteTabItem[] }
  >();
  for (const tab of filtered) {
    const existing = groups.get(tab.source_instance_id);
    if (existing) {
      existing.tabs.push(tab);
    } else {
      const defaultColor = tab.browser_family === "brave" ? "#ea580c" : "#2563eb";
      groups.set(tab.source_instance_id, {
        instanceId: tab.source_instance_id,
        label: tab.profile_label || tab.browser_family,
        family: tab.browser_family,
        color: tab.profile_color || defaultColor,
        tabs: [tab],
      });
    }
  }

  for (const group of groups.values()) {
    const { box, ul } = createProfileBox(
      group.label,
      group.instanceId.slice(0, 4),
      group.family,
      group.color,
      `${group.tabs.length} tab${group.tabs.length === 1 ? "" : "s"}`
    );

    for (const tab of group.tabs) {
      const li = document.createElement("li");
      li.className = "tab-item";

      const info = document.createElement("div");
      info.className = "tab-info";

      const titleEl = document.createElement("div");
      titleEl.className = "tab-title";
      titleEl.textContent = tab.title || tab.hostname;
      titleEl.title = settings.showFullUrl ? tab.url : `${tab.title}\n${tab.hostname}`;

      const metaEl = document.createElement("div");
      metaEl.className = "tab-meta";
      const winPrefix = tab.window_local_id ? `Win ${tab.window_local_id} · ` : "";
      metaEl.textContent = `${winPrefix}${settings.showFullUrl ? tab.url : tab.hostname}`;
      info.append(titleEl, metaEl);

      const actions = document.createElement("div");
      actions.className = "row-actions";

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.textContent = "Open";
      openBtn.addEventListener("click", () => {
        void chrome.runtime
          .sendMessage({ action: "open_remote_tab", url: tab.url })
          .then((res: { ok: boolean; needsConfirm?: boolean; existingTabId?: number; existingWindowId?: number }) => {
            if (res?.needsConfirm && typeof res.existingTabId === "number") {
              actions.replaceChildren();
              const focusBtn = document.createElement("button");
              focusBtn.type = "button";
              focusBtn.textContent = "Focus";
              focusBtn.addEventListener("click", () => {
                void chrome.runtime.sendMessage({
                  action: "resolve_duplicate",
                  resolution: "focus",
                  existingTabId: res.existingTabId,
                  existingWindowId: res.existingWindowId,
                });
              });
              const newBtn = document.createElement("button");
              newBtn.type = "button";
              newBtn.textContent = "New";
              newBtn.addEventListener("click", () => {
                void chrome.runtime.sendMessage({
                  action: "resolve_duplicate",
                  resolution: "open_new",
                  url: tab.url,
                });
              });
              actions.append(focusBtn, newBtn);
            }
          });
      });

      actions.appendChild(openBtn);
      li.append(info, actions);
      ul.appendChild(li);
    }

    tabListEl.appendChild(box);
  }
}

function renderLocalBoxMode(mode: "send" | "move" | "mirrors"): void {
  const query = searchInput.value.trim().toLowerCase();
  const filtered = query
    ? localTabs.filter(
        (t) =>
          t.title.toLowerCase().includes(query) ||
          t.hostname.toLowerCase().includes(query)
      )
    : localTabs;

  // In Mirrors mode, show Whole-Browser Mirror card + Active Mirrors card first
  if (mode === "mirrors") {
    const my = getMyProfileInfo();
    const browserMirrors = currentData?.browserMirrors ?? [];
    const { box: bmBox, ul: bmUl } = createProfileBox(
      "Whole-Browser Mirror",
      "",
      my.family,
      "#0d9488",
      `${browserMirrors.length} rule${browserMirrors.length === 1 ? "" : "s"}`
    );
    const bmStartLi = document.createElement("li");
    bmStartLi.className = "tab-item";
    const bmInfo = document.createElement("div");
    bmInfo.className = "tab-info";
    const bmTitle = document.createElement("div");
    bmTitle.className = "tab-title";
    bmTitle.textContent = "Mirror all eligible tabs in this browser";
    const bmMeta = document.createElement("div");
    bmMeta.className = "tab-meta";
    bmMeta.textContent = "New and existing tabs auto-mirror to destination";
    bmInfo.append(bmTitle, bmMeta);
    const bmBtn = document.createElement("button");
    bmBtn.type = "button";
    bmBtn.className = "primary";
    const alreadyActiveForTarget = browserMirrors.some(
      (bm) => bm.source_instance_id === my.instanceId && bm.target_instance_id === targetPeerSelect.value
    );
    bmBtn.textContent = alreadyActiveForTarget ? "Active" : "Start";
    bmBtn.disabled = targetPeerSelect.disabled || alreadyActiveForTarget;
    bmBtn.addEventListener("click", () => {
      void chrome.runtime
        .sendMessage({
          action: "browser_mirror_start",
          targetInstanceId: targetPeerSelect.value,
        })
        .then((res: { ok: boolean; error?: string }) => {
          if (res?.ok) {
            setNotice("Whole-browser mirror started");
            setTimeout(() => void loadShelf(), 150);
          } else {
            errorEl.textContent = res?.error ?? "Failed to start";
          }
        });
    });
    bmStartLi.append(bmInfo, bmBtn);
    bmUl.appendChild(bmStartLi);

    for (const bm of browserMirrors) {
      const li = document.createElement("li");
      li.className = "mirror-card";
      const info = document.createElement("div");
      info.className = "tab-info";
      const isSource = bm.source_instance_id === my.instanceId;
      const tEl = document.createElement("div");
      tEl.className = "tab-title";
      const arrow = bm.is_two_way ? "⇄" : isSource ? "→" : "←";
      const peerLabel = isSource ? bm.target_profile_label : bm.source_profile_label;
      tEl.textContent = `${arrow} ${peerLabel} (All Tabs)`;
      const mEl = document.createElement("div");
      mEl.className = "tab-meta";
      mEl.textContent = bm.is_paused ? "Paused · applies to all tabs" : "Active · applies to all tabs";
      info.append(tEl, mEl);

      const acts = document.createElement("div");
      acts.className = "mirror-controls";
      const pBtn = document.createElement("button");
      pBtn.type = "button";
      pBtn.textContent = bm.is_paused ? "Resume" : "Pause";
      pBtn.addEventListener("click", () => {
        void chrome.runtime
          .sendMessage({
            action: "browser_mirror_control",
            ruleId: bm.rule_id,
            controlAction: bm.is_paused ? "resume" : "pause",
          })
          .then(() => setTimeout(() => void loadShelf(), 120));
      });
      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.textContent = "Stop";
      stopBtn.addEventListener("click", () => {
        void chrome.runtime
          .sendMessage({
            action: "browser_mirror_control",
            ruleId: bm.rule_id,
            controlAction: "unpair",
          })
          .then(() => setTimeout(() => void loadShelf(), 120));
      });
      const twoWayBtn = document.createElement("button");
      twoWayBtn.type = "button";
      twoWayBtn.textContent = bm.is_two_way ? "2-Way: On" : "2-Way: Off";
      if (bm.is_two_way) twoWayBtn.className = "chip-on";
      twoWayBtn.addEventListener("click", () => {
        void chrome.runtime
          .sendMessage({
            action: "browser_mirror_control",
            ruleId: bm.rule_id,
            controlAction: "toggle_two_way",
          })
          .then(() => setTimeout(() => void loadShelf(), 120));
      });
      const autoFocusBtn = document.createElement("button");
      autoFocusBtn.type = "button";
      autoFocusBtn.textContent = bm.focus_on_update ? "Auto-Focus: On" : "Auto-Focus: Off";
      if (bm.focus_on_update) autoFocusBtn.className = "chip-on";
      autoFocusBtn.addEventListener("click", () => {
        void chrome.runtime
          .sendMessage({
            action: "browser_mirror_control",
            ruleId: bm.rule_id,
            controlAction: "toggle_focus",
          })
          .then(() => setTimeout(() => void loadShelf(), 120));
      });
      const syncCloseBtn = document.createElement("button");
      syncCloseBtn.type = "button";
      syncCloseBtn.textContent = bm.sync_close ? "Sync Close: On" : "Sync Close: Off";
      if (bm.sync_close) syncCloseBtn.className = "chip-on";
      syncCloseBtn.addEventListener("click", () => {
        void chrome.runtime
          .sendMessage({
            action: "browser_mirror_control",
            ruleId: bm.rule_id,
            controlAction: "toggle_sync_close",
          })
          .then(() => setTimeout(() => void loadShelf(), 120));
      });
      acts.append(pBtn, stopBtn, twoWayBtn, autoFocusBtn, syncCloseBtn);
      li.append(info, acts);
      bmUl.appendChild(li);
    }
    tabListEl.appendChild(bmBox);

    const mirrors = currentData?.mirrors ?? [];
    if (mirrors.length > 0) {
      const my = getMyProfileInfo();
      const { box, ul } = createProfileBox(
        "Active Mirrors",
        "",
        my.family,
        "#7c3aed",
        `${mirrors.length} active`
      );
      for (const m of mirrors) {
        const li = document.createElement("li");
        li.className = "mirror-card";

        const info = document.createElement("div");
        info.className = "tab-info";

        const isSource = m.source_instance_id === my.instanceId;
        const titleEl = document.createElement("div");
        titleEl.className = "tab-title";
        titleEl.textContent = m.last_title || m.last_hostname;

        const metaEl = document.createElement("div");
        metaEl.className = "tab-meta";
        const statusLabel = m.is_paused ? "Paused" : "Active";
        const arrow = m.is_two_way ? "⇄" : isSource ? "→" : "←";
        const peerLabel = isSource ? m.target_profile_label : m.source_profile_label;
        metaEl.textContent = `${statusLabel} · ${arrow} ${peerLabel} (${m.last_hostname})`;

        info.append(titleEl, metaEl);

        const actions = document.createElement("div");
        actions.className = "mirror-controls";

        const syncBtn = document.createElement("button");
        syncBtn.type = "button";
        syncBtn.textContent = "Sync Now";
        syncBtn.addEventListener("click", () => {
          void chrome.runtime
            .sendMessage({ action: "mirror_sync_now", mirrorId: m.mirror_id })
            .then((res: { ok: boolean; error?: string }) => {
              if (res?.ok) setNotice("Synced mirror");
              else errorEl.textContent = res?.error ?? "Sync failed";
            });
        });

        const focusBtn = document.createElement("button");
        focusBtn.type = "button";
        focusBtn.textContent = "Focus";
        focusBtn.addEventListener("click", () => {
          void chrome.runtime
            .sendMessage({ action: "mirror_focus_tab", mirrorId: m.mirror_id })
            .then((res: { ok: boolean; error?: string }) => {
              if (!res?.ok) errorEl.textContent = res?.error ?? "Tab not open here";
            });
        });

        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.textContent = m.is_paused ? "Resume" : "Pause";
        toggleBtn.addEventListener("click", () => {
          void chrome.runtime
            .sendMessage({
              action: "mirror_control",
              mirrorId: m.mirror_id,
              controlAction: m.is_paused ? "resume" : "pause",
            })
            .then(() => setTimeout(() => void loadShelf(), 120));
        });

        const unpairBtn = document.createElement("button");
        unpairBtn.type = "button";
        unpairBtn.textContent = "Unpair";
        unpairBtn.addEventListener("click", () => {
          void chrome.runtime
            .sendMessage({
              action: "mirror_control",
              mirrorId: m.mirror_id,
              controlAction: "unpair",
            })
            .then(() => setTimeout(() => void loadShelf(), 120));
        });

        const twoWayBtn = document.createElement("button");
        twoWayBtn.type = "button";
        twoWayBtn.textContent = m.is_two_way ? "2-Way: On" : "2-Way: Off";
        if (m.is_two_way) twoWayBtn.className = "chip-on";
        twoWayBtn.addEventListener("click", () => {
          void chrome.runtime
            .sendMessage({
              action: "mirror_control",
              mirrorId: m.mirror_id,
              controlAction: "toggle_two_way",
            })
            .then(() => setTimeout(() => void loadShelf(), 120));
        });

        const autoFocusBtn = document.createElement("button");
        autoFocusBtn.type = "button";
        autoFocusBtn.textContent = m.focus_on_update ? "Auto-Focus: On" : "Auto-Focus: Off";
        if (m.focus_on_update) autoFocusBtn.className = "chip-on";
        autoFocusBtn.addEventListener("click", () => {
          void chrome.runtime
            .sendMessage({
              action: "mirror_control",
              mirrorId: m.mirror_id,
              controlAction: "toggle_focus",
            })
            .then(() => setTimeout(() => void loadShelf(), 120));
        });

        const syncCloseBtn = document.createElement("button");
        syncCloseBtn.type = "button";
        syncCloseBtn.textContent = m.sync_close ? "Sync Close: On" : "Sync Close: Off";
        if (m.sync_close) syncCloseBtn.className = "chip-on";
        syncCloseBtn.addEventListener("click", () => {
          void chrome.runtime
            .sendMessage({
              action: "mirror_control",
              mirrorId: m.mirror_id,
              controlAction: "toggle_sync_close",
            })
            .then(() => setTimeout(() => void loadShelf(), 120));
        });

        actions.append(
          syncBtn,
          focusBtn,
          toggleBtn,
          unpairBtn,
          twoWayBtn,
          autoFocusBtn,
          syncCloseBtn
        );
        li.append(info, actions);
        ul.appendChild(li);
      }
      tabListEl.appendChild(box);
    }
  }

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = query
      ? "No local tabs match your filter."
      : "No eligible tabs in this window.";
    tabListEl.appendChild(empty);
    return;
  }

  const my = getMyProfileInfo();
  const verb = mode === "move" ? "Move" : mode === "mirrors" ? "Mirror" : "Send";

  // Group local tabs by Window 1, 2, ... in order of opening
  const winGroups = new Map<
    number,
    { windowNumber: number; isFocusedWindow: boolean; tabs: LocalTabItem[] }
  >();
  for (const tab of filtered) {
    const existing = winGroups.get(tab.windowNumber);
    if (existing) {
      existing.tabs.push(tab);
    } else {
      winGroups.set(tab.windowNumber, {
        windowNumber: tab.windowNumber,
        isFocusedWindow: tab.isFocusedWindow,
        tabs: [tab],
      });
    }
  }

  for (const wg of Array.from(winGroups.values()).sort((a, b) => a.windowNumber - b.windowNumber)) {
    const { box, ul } = createProfileBox(
      `${my.label}`,
      `${my.instanceId.slice(0, 4)} · Window ${wg.windowNumber}${wg.isFocusedWindow ? " (Current)" : ""}`,
      my.family,
      my.color,
      `${wg.tabs.length} tab${wg.tabs.length === 1 ? "" : "s"}`
    );

    for (const tab of wg.tabs) {
      const li = document.createElement("li");
      li.className = tab.isFocusedTab ? "tab-item focused-tab" : "tab-item";

      if (mode === "send" || mode === "move") {
        li.classList.add("selectable");
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.checked = selectedTabIds.has(tab.id);
        const setChecked = (checked: boolean): void => {
          chk.checked = checked;
          if (checked) {
            selectedTabIds.add(tab.id);
          } else {
            selectedTabIds.delete(tab.id);
          }
          selectAllChk.checked = selectedTabIds.size === localTabs.length && localTabs.length > 0;
          updateActionButtons();
        };
        chk.addEventListener("change", () => setChecked(chk.checked));
        li.addEventListener("click", (event) => {
          const target = event.target as HTMLElement | null;
          if (target?.closest("button") || target === chk) return;
          setChecked(!chk.checked);
        });
        li.appendChild(chk);
      }

      const info = document.createElement("div");
      info.className = "tab-info";

      const titleEl = document.createElement("div");
      titleEl.className = "tab-title";
      if (tab.isFocusedTab) {
        const pill = document.createElement("span");
        pill.className = "focus-pill";
        pill.textContent = "Focused";
        titleEl.append(pill, document.createTextNode(tab.title));
      } else {
        titleEl.textContent = tab.active ? `• ${tab.title}` : tab.title;
      }

      const metaEl = document.createElement("div");
      metaEl.className = "tab-meta";
      metaEl.textContent = tab.hostname;
      info.append(titleEl, metaEl);

      const actions = document.createElement("div");
      actions.className = "row-actions";

      const actionBtn = document.createElement("button");
      actionBtn.type = "button";
      actionBtn.textContent = verb;
      actionBtn.disabled = targetPeerSelect.disabled;
      actionBtn.addEventListener("click", () => {
        if (mode === "mirrors") {
          void chrome.runtime
            .sendMessage({
              action: "mirror_tab",
              tabId: tab.id,
              targetInstanceId: targetPeerSelect.value,
            })
            .then((res: { ok: boolean; error?: string }) => {
              if (res?.ok) {
                setNotice("Mirror started");
                setTimeout(() => void loadShelf(), 150);
              } else {
                errorEl.textContent = res?.error ?? "Mirror failed";
              }
            });
        } else {
          const isMove = mode === "move";
          void chrome.runtime
            .sendMessage({
              action: "send_tabs",
              tabIds: [tab.id],
              targetInstanceId: targetPeerSelect.value,
              move: isMove,
            })
            .then((res: { ok: boolean; error?: string }) => {
              if (res?.ok) {
                setNotice(isMove ? "Moved tab" : "Sent tab");
                setTimeout(() => void loadLocalTabs(), 150);
              } else {
                errorEl.textContent = res?.error ?? "Transfer failed";
              }
            });
        }
      });

      actions.appendChild(actionBtn);
      li.append(info, actions);
      ul.appendChild(li);
    }

    tabListEl.appendChild(box);
  }
}

function updateActionButtons(): void {
  const count = selectedTabIds.size;
  if (currentMode === "move") {
    sendCurrentBtn.textContent = "Move Current Tab";
    sendSelectedBtn.textContent = `Move Selected (${count})`;
  } else if (currentMode === "mirrors") {
    sendCurrentBtn.textContent = "Mirror Current Tab";
  } else {
    sendCurrentBtn.textContent = "Send Current Tab";
    sendSelectedBtn.textContent = `Send Selected (${count})`;
  }
  sendSelectedBtn.disabled = count === 0 || targetPeerSelect.disabled;
  multiBar.classList.toggle("hidden", currentMode !== "send" && currentMode !== "move");
}

function renderActiveView(): void {
  if (!currentData) return;
  updateActionButtons();
  tabListEl.replaceChildren();
  if (currentMode === "shelf") {
    renderShelfMode(currentData.remoteTabs, currentData.settings);
  } else if (currentMode === "audio") {
    renderAudioMode();
  } else {
    renderLocalBoxMode(currentMode);
  }
}

function isAudioEligibleTab(tab: chrome.tabs.Tab): boolean {
  return typeof tab.id === "number" && !tab.incognito && isAudioEligibleUrl(tab.url);
}

function getHostname(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

async function unlockAudioDevices(): Promise<void> {
  // Chrome immediately dismisses getUserMedia permission prompts inside extension popups,
  // so open the extension's Options tab (same origin) to show the browser prompt cleanly.
  await chrome.tabs.create({
    url: chrome.runtime.getURL("src/options/options.html#audio-unlock"),
  });
}

async function loadAudioState(): Promise<void> {
  const [stateRes, tabs, currentWin] = await Promise.all([
    chrome.runtime.sendMessage({ action: "audio_get_state" }) as Promise<
      AudioStateSnapshot & { ok?: boolean }
    >,
    chrome.tabs.query({ windowType: "normal" }),
    chrome.windows.getLastFocused().catch(() => null),
  ]);
  const focusedWinId = currentWin?.id ?? -1;
  audioState = {
    unlocked: Boolean(stateRes?.unlocked),
    devices: stateRes?.devices ?? [],
    sessions: stateRes?.sessions ?? [],
  };
  const sessionMap = new Map<number, AudioSessionInfo>(
    audioState.sessions.map((s) => [s.tabId, s])
  );
  audioTabs = tabs
    .filter(isAudioEligibleTab)
    .sort((a, b) => {
      const aActive = a.active && a.windowId === focusedWinId ? 1 : 0;
      const bActive = b.active && b.windowId === focusedWinId ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const aRouted = sessionMap.has(a.id!) ? 1 : 0;
      const bRouted = sessionMap.has(b.id!) ? 1 : 0;
      if (aRouted !== bRouted) return bRouted - aRouted;
      const aAudible = a.audible ? 1 : 0;
      const bAudible = b.audible ? 1 : 0;
      if (aAudible !== bAudible) return bAudible - aAudible;
      return (a.index ?? 0) - (b.index ?? 0);
    });
  if (currentMode === "audio") {
    renderActiveView();
  }
}

function renderAudioMode(): void {
  const state = audioState ?? { unlocked: false, devices: [], sessions: [] };
  const sessionMap = new Map<number, AudioSessionInfo>(
    state.sessions.map((s) => [s.tabId, s])
  );
  const devices: AudioDeviceInfo[] =
    state.devices.length > 0
      ? state.devices
      : [{ deviceId: "", label: "System Default", isDefault: true }];

  if (!state.unlocked) {
    const banner = document.createElement("div");
    banner.className = "audio-banner";
    const text = document.createElement("span");
    text.textContent =
      "To list speakers & headphones, Chrome requires a one-time microphone permission prompt. Synchrome closes the mic immediately and never records.";
    const unlockBtn = document.createElement("button");
    unlockBtn.type = "button";
    unlockBtn.className = "primary";
    unlockBtn.textContent = "Unlock Output Devices";
    unlockBtn.addEventListener("click", () => {
      void unlockAudioDevices();
    });
    banner.appendChild(text);
    banner.appendChild(unlockBtn);
    tabListEl.appendChild(banner);
  }

  const query = searchInput.value.trim().toLowerCase();
  const visible = audioTabs.filter((t) => {
    if (!query) return true;
    const title = (t.title ?? "").toLowerCase();
    const host = getHostname(t.url).toLowerCase();
    return title.includes(query) || host.includes(query);
  });

  if (visible.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = query
      ? "No tabs match your filter."
      : "No eligible HTTP(S) tabs open for audio routing.";
    tabListEl.appendChild(empty);
    return;
  }

  for (const tab of visible) {
    const tabId = tab.id!;
    const session = sessionMap.get(tabId);
    const row = document.createElement("div");
    row.className = session ? "audio-row active-route" : "audio-row";

    const head = document.createElement("div");
    head.className = "audio-row-head";

    const meta = document.createElement("div");
    meta.className = "tab-meta";
    const titleEl = document.createElement("div");
    titleEl.className = "tab-title";
    titleEl.textContent = (tab.active ? "● " : "") + (tab.title || "Untitled");
    const subEl = document.createElement("div");
    subEl.className = "tab-sub";
    subEl.textContent = getHostname(tab.url);
    meta.appendChild(titleEl);
    meta.appendChild(subEl);

    const statusBadge = document.createElement("span");
    if (session?.status === "disconnected") {
      statusBadge.className = "audio-status disconnected";
      statusBadge.textContent = "Disconnected";
    } else if (session?.status === "active") {
      statusBadge.className = "audio-status routed";
      statusBadge.textContent = `Routed: ${session.deviceLabel}`;
    } else if (tab.audible) {
      statusBadge.className = "audio-status";
      statusBadge.textContent = "Playing";
    } else {
      statusBadge.className = "audio-status";
      statusBadge.textContent = "Normal";
    }

    head.appendChild(meta);
    head.appendChild(statusBadge);
    row.appendChild(head);

    if (session?.error) {
      const errLine = document.createElement("div");
      errLine.className = "error";
      errLine.textContent = session.error;
      row.appendChild(errLine);
    }

    const controls = document.createElement("div");
    controls.className = "audio-row-controls";

    const select = document.createElement("select");
    select.setAttribute("aria-label", `Output device for ${tab.title || "tab"}`);
    for (const dev of devices) {
      const opt = document.createElement("option");
      opt.value = dev.deviceId;
      opt.textContent = dev.label;
      if (session && session.sinkId === dev.deviceId) {
        opt.selected = true;
      }
      select.appendChild(opt);
    }

    const applySelectedOutput = (): void => {
      errorEl.textContent = "";
      const chosenOpt = select.selectedOptions[0];
      const sinkId = select.value;
      const deviceLabel = chosenOpt?.textContent || "System Default";
      void chrome.runtime
        .sendMessage({
          action: "audio_route_tab",
          tabId,
          sinkId,
          deviceLabel,
        })
        .then((res: { ok?: boolean; error?: string }) => {
          if (res?.ok) {
            setNotice(`Routed to ${deviceLabel}`);
            void loadAudioState();
          } else {
            errorEl.textContent = res?.error ?? "Failed to route tab audio.";
          }
        });
    };

    select.addEventListener("change", applySelectedOutput);
    controls.appendChild(select);

    if (!session) {
      const routeBtn = document.createElement("button");
      routeBtn.type = "button";
      routeBtn.className = "primary";
      routeBtn.textContent = "Route";
      routeBtn.addEventListener("click", applySelectedOutput);
      controls.appendChild(routeBtn);
    }

    if (session?.status === "disconnected") {
      const restoreBtn = document.createElement("button");
      restoreBtn.type = "button";
      restoreBtn.className = "primary";
      restoreBtn.textContent = "Restore Default";
      restoreBtn.addEventListener("click", () => {
        errorEl.textContent = "";
        void chrome.runtime
          .sendMessage({
            action: "audio_route_tab",
            tabId,
            sinkId: "",
            deviceLabel: "System Default",
          })
          .then((res: { ok?: boolean; error?: string }) => {
            if (res?.ok) {
              setNotice("Restored System Default output");
              void loadAudioState();
            } else {
              errorEl.textContent = res?.error ?? "Failed to restore default output.";
            }
          });
      });
      controls.appendChild(restoreBtn);
    }

    if (session) {
      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.textContent = "Stop";
      stopBtn.addEventListener("click", () => {
        errorEl.textContent = "";
        void chrome.runtime
          .sendMessage({ action: "audio_stop_tab", tabId })
          .then((res: { ok?: boolean; error?: string }) => {
            if (res?.ok) {
              setNotice("Stopped routing; normal playback restored");
              void loadAudioState();
            } else {
              errorEl.textContent = res?.error ?? "Failed to stop routing.";
            }
          });
      });
      controls.appendChild(stopBtn);
    }

    row.appendChild(controls);
    tabListEl.appendChild(row);
  }
}

function renderAll(data: ShelfDataResponse): void {
  currentData = data;
  renderStatus(data.status, data.settings);
  renderPeers(data.connectedPeers, data.remoteTabs);
  renderPendingDuplicates(data.pendingDuplicates);
  renderActiveView();
}

async function loadShelf(): Promise<void> {
  const [data, localRes] = await Promise.all([
    chrome.runtime.sendMessage({ action: "get_shelf_data" }) as Promise<ShelfDataResponse>,
    chrome.runtime.sendMessage({ action: "get_local_tabs" }) as Promise<{ tabs: LocalTabItem[] }>,
  ]);
  localTabs = localRes?.tabs ?? [];
  renderAll(data);
}

async function loadLocalTabs(): Promise<void> {
  const res = (await chrome.runtime.sendMessage({ action: "get_local_tabs" })) as {
    tabs: LocalTabItem[];
  };
  localTabs = res.tabs ?? [];
  renderActiveView();
}

function setMode(mode: PopupMode): void {
  currentMode = mode;
  shelfModeBtn.classList.toggle("active", mode === "shelf");
  sendModeBtn.classList.toggle("active", mode === "send");
  moveModeBtn.classList.toggle("active", mode === "move");
  mirrorsModeBtn.classList.toggle("active", mode === "mirrors");
  audioModeBtn.classList.toggle("active", mode === "audio");

  if (mode === "shelf") {
    renderActiveView();
  } else if (mode === "audio") {
    void loadAudioState();
  } else {
    void loadLocalTabs();
  }
}

shelfModeBtn.addEventListener("click", () => setMode("shelf"));
sendModeBtn.addEventListener("click", () => setMode("send"));
moveModeBtn.addEventListener("click", () => setMode("move"));
mirrorsModeBtn.addEventListener("click", () => setMode("mirrors"));
audioModeBtn.addEventListener("click", () => setMode("audio"));

selectAllChk.addEventListener("change", () => {
  selectedTabIds.clear();
  if (selectAllChk.checked) {
    for (const tab of localTabs) {
      selectedTabIds.add(tab.id);
    }
  }
  renderActiveView();
});

sendCurrentBtn.addEventListener("click", () => {
  if (currentMode === "mirrors") {
    void chrome.runtime
      .sendMessage({
        action: "mirror_current_tab",
        targetInstanceId: targetPeerSelect.value,
      })
      .then((res: { ok: boolean; error?: string }) => {
        if (res?.ok) {
          setNotice("Mirror started");
          setTimeout(() => void loadShelf(), 150);
        } else {
          errorEl.textContent = res?.error ?? "Mirror failed";
        }
      });
    return;
  }

  const move = currentMode === "move";
  void chrome.runtime
    .sendMessage({
      action: "send_current_tab",
      targetInstanceId: targetPeerSelect.value,
      move,
    })
    .then((res: { ok: boolean; error?: string }) => {
      if (res?.ok) {
        setNotice(move ? "Moved current tab" : "Sent current tab");
        if (move) setTimeout(() => void loadLocalTabs(), 150);
      } else {
        errorEl.textContent = res?.error ?? "Transfer failed";
      }
    });
});

sendSelectedBtn.addEventListener("click", () => {
  const ids = Array.from(selectedTabIds);
  const move = currentMode === "move";
  void chrome.runtime
    .sendMessage({
      action: "send_tabs",
      tabIds: ids,
      targetInstanceId: targetPeerSelect.value,
      move,
    })
    .then((res: { ok: boolean; count?: number; error?: string }) => {
      if (res?.ok) {
        selectedTabIds.clear();
        selectAllChk.checked = false;
        setNotice(`${move ? "Moved" : "Sent"} ${res.count ?? ids.length} tab(s)`);
        setTimeout(() => void loadLocalTabs(), 150);
      } else {
        errorEl.textContent = res?.error ?? "Transfer failed";
      }
    });
});

editProfileBtn.addEventListener("click", () => {
  profileEditForm.classList.toggle("hidden");
});

profileEditForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void chrome.runtime
    .sendMessage({
      action: "update_profile",
      profileLabel: inputProfileName.value,
      profileColor: inputProfileColor.value,
    })
    .then(() => {
      profileEditForm.classList.add("hidden");
      setNotice("Profile updated");
      setTimeout(() => void loadShelf(), 120);
    });
});

searchInput.addEventListener("input", () => {
  renderActiveView();
});

pauseBtn.addEventListener("click", () => {
  const currentlyPaused = !currentData?.settings.enabled;
  void chrome.runtime
    .sendMessage({ action: "set_paused", paused: !currentlyPaused })
    .then(() => setTimeout(() => void loadShelf(), 120));
});

settingsBtn.addEventListener("click", () => {
  void chrome.runtime.openOptionsPage();
});

refreshBtn.addEventListener("click", () => {
  void chrome.runtime
    .sendMessage({ action: "snapshot" })
    .then(() => chrome.runtime.sendMessage({ action: "refresh_remote" }))
    .then(() => {
      if (currentMode !== "shelf") void loadLocalTabs();
      setTimeout(() => void loadShelf(), 120);
    });
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes["synchrome_audio_sessions"] && currentMode === "audio") {
    void loadAudioState();
  }
  if (
    areaName === "local" &&
    (changes["tabbridge_status"] ||
      changes["tabbridge_remote_tabs"] ||
      changes["tabbridge_connected_peers"] ||
      changes["tabbridge_pending_duplicates"] ||
      changes["tabbridge_mirrors"] ||
      changes["tabbridge_local_mirrors"] ||
      changes["tabbridge_browser_mirrors"] ||
      changes["tabbridge_settings"])
  ) {
    void loadShelf();
  }
});

void loadShelf();
