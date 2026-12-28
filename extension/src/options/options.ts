import type { DuplicatePolicy } from "../shared/protocol.js";
import { getSettings, saveSettings } from "../shared/settings.js";

const form = document.getElementById("settings-form") as HTMLFormElement;
const enabledEl = document.getElementById("opt-enabled") as HTMLInputElement;
const fullUrlEl = document.getElementById("opt-full-url") as HTMLInputElement;
const dupPolicyEl = document.getElementById("opt-duplicate-policy") as HTMLSelectElement;
const profileEl = document.getElementById("opt-profile") as HTMLInputElement;
const profileColorEl = document.getElementById("opt-profile-color") as HTMLInputElement;
const excludedEl = document.getElementById("opt-excluded") as HTMLTextAreaElement;
const saveStatusEl = document.getElementById("save-status") as HTMLSpanElement;
const unlockAudioBtn = document.getElementById("btn-unlock-audio") as HTMLButtonElement;
const audioUnlockStatusEl = document.getElementById("audio-unlock-status") as HTMLSpanElement;

async function refreshAudioUnlockStatus(): Promise<void> {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const outputs = devs.filter((d) => d.kind === "audiooutput" && d.deviceId && d.label);
    if (outputs.length > 0) {
      audioUnlockStatusEl.textContent = `Unlocked (${outputs.map((d) => d.label).join(", ")})`;
      audioUnlockStatusEl.style.color = "#166534";
    } else {
      audioUnlockStatusEl.textContent = "Locked — click Unlock Output Devices and allow the prompt.";
      audioUnlockStatusEl.style.color = "#64748b";
    }
  } catch (err) {
    audioUnlockStatusEl.textContent = err instanceof Error ? err.message : String(err);
    audioUnlockStatusEl.style.color = "#991b1b";
  }
}

unlockAudioBtn.addEventListener("click", () => {
  void (async () => {
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      audioUnlockStatusEl.textContent =
        err instanceof Error ? `Unlock failed: ${err.message}` : "Unlock denied.";
      audioUnlockStatusEl.style.color = "#991b1b";
      return;
    } finally {
      if (stream) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {}
        }
      }
    }
    await refreshAudioUnlockStatus();
  })();
});

async function load(): Promise<void> {
  const settings = await getSettings();
  enabledEl.checked = settings.enabled;
  fullUrlEl.checked = settings.showFullUrl;
  dupPolicyEl.value = settings.duplicatePolicy;
  profileEl.value = settings.profileLabel;
  profileColorEl.value = settings.profileColor || "#2563eb";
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
    duplicatePolicy: dupPolicyEl.value as DuplicatePolicy,
    profileLabel: profileEl.value,
    profileColor: profileColorEl.value,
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

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes["tabbridge_settings"]) {
    void load();
void refreshAudioUnlockStatus();
  }
});

void load();
void refreshAudioUnlockStatus();
