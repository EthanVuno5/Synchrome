export const EQ_BAND_FREQUENCIES = [
  32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000,
] as const;

export const EQ_BAND_LABELS = [
  "32",
  "64",
  "125",
  "250",
  "500",
  "1k",
  "2k",
  "4k",
  "8k",
  "16k",
] as const;

export const EQ_PRESETS: Record<string, readonly number[]> = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  "Bass Boost": [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  Vocal: [-2, -2, -1, 1, 3, 4, 4, 3, 1, 0],
  "Treble Boost": [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
  Podcast: [-3, -2, 0, 2, 3, 3, 2, 1, -1, -2],
};

export interface AudioEqState {
  enabled: boolean;
  preset: string;
  gains: number[];
}

export interface AudioDeviceInfo {
  deviceId: string;
  label: string;
  isDefault: boolean;
}

export type AudioSessionStatus = "active" | "disconnected" | "error" | "stopped";

export interface AudioOutputTarget {
  sinkId: string;
  deviceLabel: string;
  delayMs: number;
  volume?: number;
  status: AudioSessionStatus;
  error?: string;
}

export interface AudioSessionInfo {
  tabId: number;
  sinkId: string;
  deviceLabel: string;
  outputs?: AudioOutputTarget[];
  volume: number;
  muted: boolean;
  eq: AudioEqState;
  status: AudioSessionStatus;
  error?: string;
  updatedAt: string;
}

export interface MasterOutputVolume {
  volume: number;
  muted: boolean;
}

export interface AudioMixPresetOutput {
  sinkId: string;
  deviceLabel: string;
  delayMs: number;
  volume: number;
}

export interface AudioMixPreset {
  id: string;
  name: string;
  outputs: AudioMixPresetOutput[];
  volume: number;
  muted: boolean;
  eq: AudioEqState;
  updatedAt: string;
}

export interface AudioStateSnapshot {
  unlocked: boolean;
  devices: AudioDeviceInfo[];
  sessions: AudioSessionInfo[];
  masterVolumes?: Record<string, MasterOutputVolume>;
  mixPresets?: AudioMixPreset[];
}

export interface RemoteAudioSessionItem extends AudioSessionInfo {
  title: string;
  hostname: string;
}

export interface RemoteAudioPeerState {
  instance_id: string;
  browser_family: "chrome" | "brave" | "chromium";
  profile_label: string;
  profile_color: string;
  devices: AudioDeviceInfo[];
  sessions: RemoteAudioSessionItem[];
}

export const STORAGE_AUDIO_SESSIONS = "synchrome_audio_sessions";
export const STORAGE_REMOTE_AUDIO_PEERS = "synchrome_remote_audio_peers";
export const STORAGE_MASTER_VOLUMES = "synchrome_master_volumes";
export const STORAGE_MIX_PRESETS = "synchrome_mix_presets";

export async function getStoredMixPresets(): Promise<AudioMixPreset[]> {
  const res = await chrome.storage.local.get(STORAGE_MIX_PRESETS);
  const raw = res[STORAGE_MIX_PRESETS];
  return Array.isArray(raw) ? (raw as AudioMixPreset[]) : [];
}

export async function saveStoredMixPresets(presets: AudioMixPreset[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_MIX_PRESETS]: presets });
}

export async function getStoredMasterVolumes(): Promise<Record<string, MasterOutputVolume>> {
  const res = await chrome.storage.local.get(STORAGE_MASTER_VOLUMES);
  const raw = res[STORAGE_MASTER_VOLUMES];
  return raw && typeof raw === "object" ? (raw as Record<string, MasterOutputVolume>) : {};
}

export async function saveStoredMasterVolumes(
  volumes: Record<string, MasterOutputVolume>
): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_MASTER_VOLUMES]: volumes });
}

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

export function clampAudioVolume(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 1;
  }
  return Math.min(1, Math.max(0, value));
}

export function clampDelayMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.round(Math.min(1000, Math.max(0, value)));
}

export function clampEqGain(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.min(12, Math.max(-12, value));
}

export function createDefaultEqState(): AudioEqState {
  return {
    enabled: false,
    preset: "Flat",
    gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

export function normalizeEqState(raw: unknown): AudioEqState {
  if (!raw || typeof raw !== "object") {
    return createDefaultEqState();
  }
  const obj = raw as Partial<AudioEqState>;
  const rawGains = Array.isArray(obj.gains) ? obj.gains : [];
  const gains = EQ_BAND_FREQUENCIES.map((_, idx) => clampEqGain(rawGains[idx]));
  const preset =
    typeof obj.preset === "string" && obj.preset.trim()
      ? obj.preset.trim().slice(0, 32)
      : "Flat";
  return {
    enabled: Boolean(obj.enabled),
    preset,
    gains,
  };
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
