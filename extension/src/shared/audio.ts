export interface AudioDeviceInfo {
  deviceId: string;
  label: string;
  isDefault: boolean;
}

export type AudioSessionStatus = "active" | "disconnected" | "error";

export interface AudioSessionInfo {
  tabId: number;
  sinkId: string;
  deviceLabel: string;
  status: AudioSessionStatus;
  error?: string;
  updatedAt: string;
}

export interface AudioStateSnapshot {
  unlocked: boolean;
  devices: AudioDeviceInfo[];
  sessions: AudioSessionInfo[];
}

export const STORAGE_AUDIO_SESSIONS = "synchrome_audio_sessions";

export async function getStoredAudioSessions(): Promise<AudioSessionInfo[]> {
  const res = await chrome.storage.local.get(STORAGE_AUDIO_SESSIONS);
  const raw = res[STORAGE_AUDIO_SESSIONS];
  return Array.isArray(raw) ? (raw as AudioSessionInfo[]) : [];
}

export async function saveStoredAudioSessions(sessions: AudioSessionInfo[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_AUDIO_SESSIONS]: sessions });
}

export function isAudioEligibleUrl(url: string | undefined): boolean {
  if (!url) return false;
  return url.startsWith("http://") || url.startsWith("https://");
}

export function findDisconnectedSessionTabIds(
  sessions: AudioSessionInfo[],
  validDeviceIds: Set<string>
): number[] {
  const disconnected: number[] = [];
  for (const s of sessions) {
    const isDefault = !s.sinkId || s.sinkId === "default";
    if (!isDefault && !validDeviceIds.has(s.sinkId) && s.status === "active") {
      disconnected.push(s.tabId);
    }
  }
  return disconnected;
}
