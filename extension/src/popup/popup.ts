import type {
  ConnectedPeer,
  LocalBridgeStatus,
  PendingDuplicateTransfer,
  RemoteTabItem,
  TabBridgeSettings,
} from "../shared/protocol.js";

interface ShelfDataResponse {
  status: LocalBridgeStatus | null;
  remoteTabs: RemoteTabItem[];
  connectedPeers: ConnectedPeer[];
  pendingDuplicates: PendingDuplicateTransfer[];
  settings: TabBridgeSettings;
}

interface LocalTabItem {
  id: number;
  title: string;
  hostname: string;
  active: boolean;
}

const badgeEl = document.getElementById("conn-badge") as HTMLSpanElement;
const pauseBtn = document.getElementById("btn-pause") as HTMLButtonElement;
const settingsBtn = document.getElementById("btn-settings") as HTMLButtonElement;
const targetPeerSelect = document.getElementById("target-peer") as HTMLSelectElement;
const sendCurrentBtn = document.getElementById("btn-send-current") as HTMLButtonElement;
const moveModeChk = document.getElementById("chk-move-mode") as HTMLInputElement;
const dupContainer = document.getElementById("dup-container") as HTMLDivElement;

const shelfModeBtn = document.getElementById("tab-shelf") as HTMLButtonElement;
const sendModeBtn = document.getElementById("tab-send") as HTMLButtonElement;
const shelfView = document.getElementById("view-shelf") as HTMLElement;
const sendView = document.getElementById("view-send") as HTMLElement;

const searchInput = document.getElementById("search-input") as HTMLInputElement;
const tabListEl = document.getElementById("tab-list") as HTMLDivElement;
const myProfileDot = document.getElementById("my-profile-dot") as HTMLSpanElement;
const myProfileText = document.getElementById("my-profile-text") as HTMLSpanElement;
const editProfileBtn = document.getElementById("btn-edit-profile") as HTMLButtonElement;
const profileEditForm = document.getElementById("profile-edit-form") as HTMLFormElement;
const inputProfileName = document.getElementById("input-profile-name") as HTMLInputElement;
const inputProfileColor = document.getElementById("input-profile-color") as HTMLInputElement;
const localTabListEl = document.getElementById("local-tab-list") as HTMLUListElement;
const selectAllChk = document.getElementById("chk-select-all") as HTMLInputElement;
const sendSelectedBtn = document.getElementById("btn-send-selected") as HTMLButtonElement;

const noticeEl = document.getElementById("notice") as HTMLDivElement;
const errorEl = document.getElementById("error") as HTMLDivElement;
const footerStatsEl = document.getElementById("footer-stats") as HTMLSpanElement;
const refreshBtn = document.getElementById("btn-refresh") as HTMLButtonElement;

let currentData: ShelfDataResponse | null = null;
let localTabs: LocalTabItem[] = [];
const selectedTabIds = new Set<number>();

function setNotice(text: string): void {
  noticeEl.textContent = text;
  if (text) {
    setTimeout(() => {
      if (noticeEl.textContent === text) noticeEl.textContent = "";
    }, 2500);
  }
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

  const family = status.browserFamily;
  const label = settings.profileLabel || `${family}-default`;
  const sig = status.browserInstanceId.slice(0, 4);
  const color = settings.profileColor || (family === "brave" ? "#ea580c" : "#2563eb");
  myProfileDot.style.backgroundColor = color;
  myProfileText.textContent = `This profile: ${label} · #${sig}`;
  if (profileEditForm.classList.contains("hidden")) {
    inputProfileName.value = settings.profileLabel;
    inputProfileColor.value = color;
  }
}

function renderPeers(peers: ConnectedPeer[]): void {
  const prevValue = targetPeerSelect.value;
  targetPeerSelect.replaceChildren();

  if (peers.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No destination browser connected";
    targetPeerSelect.appendChild(opt);
    targetPeerSelect.disabled = true;
    sendCurrentBtn.disabled = true;
    return;
  }

  targetPeerSelect.disabled = false;
  sendCurrentBtn.disabled = false;
  for (const peer of peers) {
    const opt = document.createElement("option");
    opt.value = peer.instance_id;
    const sig = peer.instance_id.slice(0, 4);
    opt.textContent = `To: ${peer.profile_label} #${sig} (${peer.browser_family})`;
    targetPeerSelect.appendChild(opt);
  }
  if (peers.some((p) => p.instance_id === prevValue)) {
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

function renderTabs(remoteTabs: RemoteTabItem[], settings: TabBridgeSettings): void {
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

  tabListEl.replaceChildren();

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = query
      ? "No remote tabs match your filter."
      : "No remote tabs available from other profiles yet.";
    tabListEl.appendChild(empty);
    return;
  }

  // Group remote tabs by owning browser profile (source_instance_id)
  const groups = new Map<
    string,
    {
      instanceId: string;
      label: string;
      family: string;
      color: string;
      tabs: RemoteTabItem[];
    }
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
    const box = document.createElement("div");
    box.className = "profile-box";
    box.style.borderColor = group.color;

    const header = document.createElement("div");
    header.className = "profile-box-header";
    header.style.background = `color-mix(in srgb, ${group.color} 14%, transparent)`;

    const titleWrap = document.createElement("div");
    titleWrap.className = "profile-box-title";

    const dot = document.createElement("span");
    dot.className = "color-dot";
    dot.style.backgroundColor = group.color;

    const nameEl = document.createElement("span");
    nameEl.textContent = `${group.label} #${group.instanceId.slice(0, 4)}`;

    const pill = document.createElement("span");
    pill.className = `browser-pill ${group.family === "brave" ? "brave" : ""}`;
    pill.textContent = group.family;

    titleWrap.append(dot, nameEl, pill);

    const countEl = document.createElement("span");
    countEl.className = "profile-box-count";
    countEl.textContent = `${group.tabs.length} tab${group.tabs.length === 1 ? "" : "s"}`;

    header.append(titleWrap, countEl);

    const ul = document.createElement("ul");
    ul.className = "profile-box-tabs";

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
      metaEl.textContent = settings.showFullUrl ? tab.url : tab.hostname;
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

    box.append(header, ul);
    tabListEl.appendChild(box);
  }
}

function updateSendSelectedButton(): void {
  const count = selectedTabIds.size;
  const verb = moveModeChk.checked ? "Move" : "Send";
  sendCurrentBtn.textContent = `${verb} Current Tab`;
  sendSelectedBtn.textContent = `${verb} Selected (${count})`;
  sendSelectedBtn.disabled = count === 0 || targetPeerSelect.disabled;
}

function renderLocalTabs(): void {
  localTabListEl.replaceChildren();
  if (localTabs.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "No eligible tabs in this window.";
    localTabListEl.appendChild(empty);
    updateSendSelectedButton();
    return;
  }

  for (const tab of localTabs) {
    const li = document.createElement("li");
    li.className = "tab-item";

    const label = document.createElement("label");
    label.style.display = "flex";
    label.style.alignItems = "center";
    label.style.gap = "8px";
    label.style.width = "100%";
    label.style.cursor = "pointer";

    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = selectedTabIds.has(tab.id);
    chk.addEventListener("change", () => {
      if (chk.checked) {
        selectedTabIds.add(tab.id);
      } else {
        selectedTabIds.delete(tab.id);
      }
      selectAllChk.checked = selectedTabIds.size === localTabs.length && localTabs.length > 0;
      updateSendSelectedButton();
    });

    const info = document.createElement("div");
    info.className = "tab-info";

    const titleEl = document.createElement("div");
    titleEl.className = "tab-title";
    titleEl.textContent = tab.active ? `• ${tab.title}` : tab.title;

    const metaEl = document.createElement("div");
    metaEl.className = "tab-meta";
    metaEl.textContent = tab.hostname;

    info.append(titleEl, metaEl);
    label.append(chk, info);
    li.appendChild(label);
    localTabListEl.appendChild(li);
  }
  updateSendSelectedButton();
}

function renderAll(data: ShelfDataResponse): void {
  currentData = data;
  renderStatus(data.status, data.settings);
  renderPeers(data.connectedPeers);
  renderPendingDuplicates(data.pendingDuplicates);
  renderTabs(data.remoteTabs, data.settings);
  updateSendSelectedButton();
}

async function loadShelf(): Promise<void> {
  const data = (await chrome.runtime.sendMessage({
    action: "get_shelf_data",
  })) as ShelfDataResponse;
  renderAll(data);
}

async function loadLocalTabs(): Promise<void> {
  const res = (await chrome.runtime.sendMessage({ action: "get_local_tabs" })) as {
    tabs: LocalTabItem[];
  };
  localTabs = res.tabs ?? [];
  renderLocalTabs();
}

shelfModeBtn.addEventListener("click", () => {
  shelfModeBtn.classList.add("active");
  sendModeBtn.classList.remove("active");
  shelfView.classList.remove("hidden");
  sendView.classList.add("hidden");
});

sendModeBtn.addEventListener("click", () => {
  sendModeBtn.classList.add("active");
  shelfModeBtn.classList.remove("active");
  sendView.classList.remove("hidden");
  shelfView.classList.add("hidden");
  void loadLocalTabs();
});

selectAllChk.addEventListener("change", () => {
  selectedTabIds.clear();
  if (selectAllChk.checked) {
    for (const tab of localTabs) {
      selectedTabIds.add(tab.id);
    }
  }
  renderLocalTabs();
});

moveModeChk.addEventListener("change", () => {
  updateSendSelectedButton();
});

sendCurrentBtn.addEventListener("click", () => {
  const move = moveModeChk.checked;
  void chrome.runtime
    .sendMessage({
      action: "send_current_tab",
      targetInstanceId: targetPeerSelect.value,
      move,
    })
    .then((res: { ok: boolean; error?: string }) => {
      if (res?.ok) {
        setNotice(move ? "Moved current tab" : "Sent current tab");
      } else {
        errorEl.textContent = res?.error ?? "Transfer failed";
      }
    });
});

sendSelectedBtn.addEventListener("click", () => {
  const ids = Array.from(selectedTabIds);
  const move = moveModeChk.checked;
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
        renderLocalTabs();
        setNotice(`${move ? "Moved" : "Sent"} ${res.count ?? ids.length} tab(s)`);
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
  if (currentData) {
    renderTabs(currentData.remoteTabs, currentData.settings);
  }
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
    .then(() => setTimeout(() => void loadShelf(), 120));
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (
    areaName === "local" &&
    (changes["tabbridge_status"] ||
      changes["tabbridge_remote_tabs"] ||
      changes["tabbridge_connected_peers"] ||
      changes["tabbridge_pending_duplicates"] ||
      changes["tabbridge_settings"])
  ) {
    void loadShelf();
  }
});

void loadShelf();
