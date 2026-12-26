import { getSettings, saveSettings } from "../shared/settings.js";

const form = document.getElementById("settings-form") as HTMLFormElement;
const enabledEl = document.getElementById("opt-enabled") as HTMLInputElement;
const fullUrlEl = document.getElementById("opt-full-url") as HTMLInputElement;
const profileEl = document.getElementById("opt-profile") as HTMLInputElement;
const excludedEl = document.getElementById("opt-excluded") as HTMLTextAreaElement;
const saveStatusEl = document.getElementById("save-status") as HTMLSpanElement;

async function load(): Promise<void> {
  const settings = await getSettings();
  enabledEl.checked = settings.enabled;
  fullUrlEl.checked = settings.showFullUrl;
  profileEl.value = settings.profileLabel;
  excludedEl.value = settings.excludedDomains.join("\n");
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const excludedDomains = excludedEl.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  void saveSettings({
    enabled: enabledEl.checked,
    showFullUrl: fullUrlEl.checked,
    profileLabel: profileEl.value,
    excludedDomains,
  })
    .then(() => chrome.runtime.sendMessage({ action: "settings_updated" }))
    .then(() => {
      saveStatusEl.textContent = "Saved";
      setTimeout(() => {
        saveStatusEl.textContent = "";
      }, 2000);
    });
});

void load();
