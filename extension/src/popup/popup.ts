import type {
  LocalBridgeStatus,
  RemoteTabItem,
  TabBridgeSettings,
} from "../shared/protocol.js";

interface ShelfDataResponse {
  status: LocalBridgeStatus | null;
  remoteTabs: RemoteTabItem[];
  settings: TabBridgeSettings;
}

const badgeEl = document.getElementById("conn-badge") as HTMLSpanElement;
const pauseBtn = document.getElementById("btn-pause") as HTMLButtonElement;
const settingsBtn = document.getElementById("btn-settings") as HTMLButtonElement;
const searchInput = document.getElementById("search-input") as HTMLInputElement;
const tabListEl = document.getElementById("tab-list") as HTMLUListElement;
const footerStatsEl = document.getElementById("footer-stats") as HTMLSpanElement;
const refreshBtn = document.getElementById("btn-refresh") as HTMLButtonElement;
const errorEl = document.getElementById("error") as HTMLDivElement;

let currentData: ShelfDataResponse | null = null;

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
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = query
      ? "No remote tabs match your filter."
      : "No remote tabs available from other browsers yet.";
    tabListEl.appendChild(empty);
    return;
  }

  for (const tab of filtered) {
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

    const pill = document.createElement("span");
    pill.className = `browser-pill ${tab.browser_family === "brave" ? "brave" : ""}`;
    pill.textContent = tab.profile_label || tab.browser_family;

    const hostText = document.createTextNode(
      settings.showFullUrl ? tab.url : tab.hostname
    );
    metaEl.appendChild(pill);
    metaEl.appendChild(hostText);

    info.appendChild(titleEl);
    info.appendChild(metaEl);

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.textContent = "Open";
    openBtn.addEventListener("click", () => {
      void chrome.runtime.sendMessage({ action: "open_remote_tab", url: tab.url });
    });

    li.appendChild(info);
    li.appendChild(openBtn);
    tabListEl.appendChild(li);
  }
}

function renderAll(data: ShelfDataResponse): void {
  currentData = data;
  renderStatus(data.status, data.settings);
  renderTabs(data.remoteTabs, data.settings);
}

async function loadShelf(): Promise<void> {
  const data = (await chrome.runtime.sendMessage({
    action: "get_shelf_data",
  })) as ShelfDataResponse;
  renderAll(data);
}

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
    (changes["tabbridge_status"] || changes["tabbridge_remote_tabs"] || changes["tabbridge_settings"])
  ) {
    void loadShelf();
  }
});

void loadShelf();
