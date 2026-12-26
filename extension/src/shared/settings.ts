import { DEFAULT_SETTINGS, type TabBridgeSettings } from "./protocol.js";

const STORAGE_SETTINGS = "tabbridge_settings";

export function normalizeDomains(rawList: string[]): string[] {
  const seen = new Set<string>();
  for (const entry of rawList) {
    const cleaned = entry.trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0]?.replace(/^\.+/, "") ?? "";
    if (cleaned) {
      seen.add(cleaned);
    }
  }
  return Array.from(seen).sort();
}

export async function getSettings(): Promise<TabBridgeSettings> {
  const stored = await chrome.storage.local.get(STORAGE_SETTINGS);
  const raw = stored[STORAGE_SETTINGS] as Partial<TabBridgeSettings> | undefined;
  if (!raw) {
    return { ...DEFAULT_SETTINGS };
  }
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_SETTINGS.enabled,
    profileLabel: typeof raw.profileLabel === "string" ? raw.profileLabel.slice(0, 64) : "",
    excludedDomains: Array.isArray(raw.excludedDomains)
      ? normalizeDomains(raw.excludedDomains.filter((d): d is string => typeof d === "string"))
      : [],
    showFullUrl: typeof raw.showFullUrl === "boolean" ? raw.showFullUrl : false,
  };
}

export async function saveSettings(patch: Partial<TabBridgeSettings>): Promise<TabBridgeSettings> {
  const current = await getSettings();
  const next: TabBridgeSettings = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    profileLabel:
      typeof patch.profileLabel === "string"
        ? patch.profileLabel.trim().slice(0, 64)
        : current.profileLabel,
    excludedDomains: Array.isArray(patch.excludedDomains)
      ? normalizeDomains(patch.excludedDomains)
      : current.excludedDomains,
    showFullUrl: typeof patch.showFullUrl === "boolean" ? patch.showFullUrl : current.showFullUrl,
  };
  await chrome.storage.local.set({ [STORAGE_SETTINGS]: next });
  return next;
}
