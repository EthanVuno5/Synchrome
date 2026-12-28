import {
  clampAudioVolume,
  clampDelayMs,
  createDefaultEqState,
  getStoredAudioSessions,
  getStoredMasterVolumes,
  getStoredMixPresets,
  normalizeEqState,
  saveStoredAudioSessions,
  saveStoredMasterVolumes,
  saveStoredMixPresets,
  type AudioDeviceInfo,
  type AudioMixPreset,
  type AudioMixPresetOutput,
  type AudioSessionInfo,
  type AudioStateSnapshot,
  type MasterOutputVolume,
  type RemoteAudioSessionItem,
} from "../shared/audio.js";
import type { AudioControlCommand } from "../shared/protocol.js";

const OFFSCREEN_URL = "src/offscreen/offscreen.html";
const STORAGE_PREVIOUSLY_ROUTED_TABS = "synchrome_previously_routed_tabs";
const STORAGE_CACHED_DEVICES = "synchrome_cached_audio_devices";
let offscreenCreatePromise: Promise<void> | null = null;
let prefsPublisher:
  | ((mixPresets: AudioMixPreset[], masterVolumes: Record<string, MasterOutputVolume>) => void)
  | null = null;

export function setAudioPrefsPublisher(
  publisher: (mixPresets: AudioMixPreset[], masterVolumes: Record<string, MasterOutputVolume>) => void
): void {
  prefsPublisher = publisher;
}

async function publishAudioPrefs(): Promise<void> {
  if (!prefsPublisher) return;
  const [presets, masters] = await Promise.all([getStoredMixPresets(), getStoredMasterVolumes()]);
  prefsPublisher(presets, masters);
}

export async function publishAudioPrefsIfNonEmpty(): Promise<void> {
  if (!prefsPublisher) return;
  const [presets, masters] = await Promise.all([getStoredMixPresets(), getStoredMasterVolumes()]);
  if (presets.length === 0 && Object.keys(masters).length === 0) return;
  prefsPublisher(presets, masters);
}

export async function applySharedAudioPrefs(
  mixPresets: AudioMixPreset[],
  masterVolumes: Record<string, MasterOutputVolume>
): Promise<void> {
  await Promise.all([saveStoredMixPresets(mixPresets), saveStoredMasterVolumes(masterVolumes)]);
  if (await hasOffscreenDocument()) {
    await chrome.runtime
      .sendMessage({
        target: "offscreen_audio",
        type: "sync_master_volumes",
        masterVolumes,
      })
      .catch(() => {});
  }
}

async function getPreviouslyRoutedTabIds(): Promise<number[]> {
  const res = await chrome.storage.session.get(STORAGE_PREVIOUSLY_ROUTED_TABS);
  const raw = res[STORAGE_PREVIOUSLY_ROUTED_TABS];
  return Array.isArray(raw) ? raw.filter((id): id is number => typeof id === "number") : [];
}

async function addPreviouslyRoutedTabId(tabId: number): Promise<void> {
  const ids = await getPreviouslyRoutedTabIds();
  if (!ids.includes(tabId)) {
    await chrome.storage.session.set({
      [STORAGE_PREVIOUSLY_ROUTED_TABS]: [...ids, tabId],
    });
  }
}

async function removePreviouslyRoutedTabId(tabId: number): Promise<void> {
  const ids = await getPreviouslyRoutedTabIds();
  const next = ids.filter((id) => id !== tabId);
  if (next.length !== ids.length) {
    await chrome.storage.session.set({
      [STORAGE_PREVIOUSLY_ROUTED_TABS]: next,
    });
  }
}
let statePublisher:
  | ((devices: AudioDeviceInfo[], sessions: RemoteAudioSessionItem[]) => void)
  | null = null;

export function setAudioStatePublisher(
  publisher: (devices: AudioDeviceInfo[], sessions: RemoteAudioSessionItem[]) => void
): void {
  statePublisher = publisher;
}

function getSafeHostname(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.slice(0, 253);
  } catch {
    return "";
  }
}

async function enrichSessionsForPeer(
  sessions: AudioSessionInfo[]
): Promise<RemoteAudioSessionItem[]> {
  return Promise.all(
    sessions.map(async (s) => {
      try {
        const tab = await chrome.tabs.get(s.tabId);
        return {
          ...s,
          title: (tab.title || "Untitled").slice(0, 256),
          hostname: getSafeHostname(tab.url),
        };
      } catch {
        return { ...s, title: `Tab ${s.tabId}`, hostname: "" };
      }
    })
  );
}

let publishTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePublishAudioState(): void {
  if (!statePublisher) return;
  if (publishTimer !== null) return;
  publishTimer = setTimeout(() => {
    publishTimer = null;
    void publishCurrentAudioState();
  }, 80);
}

export async function publishCurrentAudioState(): Promise<void> {
  if (!statePublisher) return;
  let devices: AudioDeviceInfo[] = [];
  let activeSessions: AudioSessionInfo[] = [];
  if (await hasOffscreenDocument()) {
    const snap = await getAudioState();
    devices = snap.devices;
    activeSessions = snap.sessions;
    if (devices.length > 0) {
      await chrome.storage.session.set({ [STORAGE_CACHED_DEVICES]: devices });
    }
  } else {
    const cached = await chrome.storage.session.get(STORAGE_CACHED_DEVICES);
    devices = Array.isArray(cached[STORAGE_CACHED_DEVICES])
      ? (cached[STORAGE_CACHED_DEVICES] as AudioDeviceInfo[])
      : [];
  }

  const activeIds = new Set(activeSessions.map((s) => s.tabId));
  const prevIds = await getPreviouslyRoutedTabIds();
  const stoppedSessions: AudioSessionInfo[] = prevIds
    .filter((id) => !activeIds.has(id))
    .map((id) => ({
      tabId: id,
      sinkId: "",
      deviceLabel: "System Default",
      volume: 1,
      muted: false,
      eq: createDefaultEqState(),
      status: "stopped",
      updatedAt: new Date().toISOString(),
    }));

  const enriched = await enrichSessionsForPeer([...activeSessions, ...stoppedSessions]);
  statePublisher(devices, enriched);
}

async function hasOffscreenDocument(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) return;
  if (offscreenCreatePromise) {
    await offscreenCreatePromise;
    return;
  }
  offscreenCreatePromise = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: [
        chrome.offscreen.Reason.USER_MEDIA,
        chrome.offscreen.Reason.AUDIO_PLAYBACK,
      ],
      justification:
        "Per-tab audio output routing via Web Audio AudioContext.setSinkId().",
    })
    .then(async () => {
      const masterVolumes = await getStoredMasterVolumes();
      await chrome.runtime
        .sendMessage({
          target: "offscreen_audio",
          type: "sync_master_volumes",
          masterVolumes,
        })
        .catch(() => {});
    })
    .finally(() => {
      offscreenCreatePromise = null;
    });
  await offscreenCreatePromise;
}

async function closeOffscreenIfIdle(sessions: AudioSessionInfo[]): Promise<void> {
  if (sessions.length > 0) return;
  if (await hasOffscreenDocument()) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

async function sendToOffscreen<T>(payload: Record<string, unknown>): Promise<T> {
  await ensureOffscreenDocument();
  return (await chrome.runtime.sendMessage({
    target: "offscreen_audio",
    ...payload,
  })) as T;
}

function getMediaStreamId(tabId: number): Promise<string> {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      if (chrome.runtime.lastError || !streamId) {
        reject(
          new Error(
            chrome.runtime.lastError?.message ||
              "Failed to obtain tab audio capture stream."
          )
        );
        return;
      }
      resolve(streamId);
    });
  });
}

function getCapturedTabs(): Promise<chrome.tabCapture.CaptureInfo[]> {
  return new Promise((resolve) => {
    chrome.tabCapture.getCapturedTabs((infos) => {
      if (chrome.runtime.lastError || !Array.isArray(infos)) {
        resolve([]);
        return;
      }
      resolve(infos);
    });
  });
}

export async function getAudioState(): Promise<AudioStateSnapshot> {
  const [res, masterVolumes, mixPresets] = await Promise.all([
    sendToOffscreen<{
      ok: boolean;
      unlocked?: boolean;
      devices?: AudioDeviceInfo[];
      sessions?: AudioSessionInfo[];
      error?: string;
    }>({ type: "get_state" }),
    getStoredMasterVolumes(),
    getStoredMixPresets(),
  ]);

  if (!res?.ok) {
    const stored = await getStoredAudioSessions();
    return { unlocked: false, devices: [], sessions: stored, masterVolumes, mixPresets };
  }

  const sessions = res.sessions ?? [];
  const devices = res.devices ?? [];
  await saveStoredAudioSessions(sessions);
  if (devices.length > 0) {
    await chrome.storage.session.set({ [STORAGE_CACHED_DEVICES]: devices });
  }
  if (sessions.length === 0) {
    await closeOffscreenIfIdle(sessions);
  }
  return {
    unlocked: Boolean(res.unlocked),
    devices,
    sessions,
    masterVolumes,
    mixPresets,
  };
}

export async function saveMixPreset(raw: {
  tabId?: number;
  name: string;
  outputs: AudioMixPresetOutput[];
  volume: number;
  muted: boolean;
  eq: unknown;
}): Promise<{ ok: boolean; presets: AudioMixPreset[]; preset?: AudioMixPreset; error?: string }> {
  const name = raw.name.trim().slice(0, 48);
  if (!name) {
    return { ok: false, presets: await getStoredMixPresets(), error: "Enter a preset name." };
  }

  let sourceOutputs = raw.outputs;
  let sourceVolume = raw.volume;
  let sourceMuted = raw.muted;
  let sourceEq = raw.eq;

  if (typeof raw.tabId === "number" && raw.tabId > 0) {
    const snap = await getAudioState();
    const live = snap.sessions.find((s) => s.tabId === raw.tabId);
    if (live) {
      sourceOutputs =
        live.outputs && live.outputs.length > 0
          ? live.outputs.map((o) => ({
              sinkId: o.sinkId,
              deviceLabel: o.deviceLabel,
              delayMs: o.delayMs ?? 0,
              volume: o.volume ?? 1,
            }))
          : [
              {
                sinkId: live.sinkId,
                deviceLabel: live.deviceLabel,
                delayMs: 0,
                volume: 1,
              },
            ];
      sourceVolume = live.volume;
      sourceMuted = live.muted;
      sourceEq = live.eq;
    }
  }

  const outputs: AudioMixPresetOutput[] = sourceOutputs.slice(0, 16).map((o) => ({
    sinkId: String(o.sinkId || ""),
    deviceLabel: String(o.deviceLabel || "System Default").slice(0, 128),
    delayMs: clampDelayMs(o.delayMs),
    volume: clampAudioVolume(o.volume),
  }));
  if (outputs.length === 0) {
    return { ok: false, presets: await getStoredMixPresets(), error: "No outputs to save." };
  }
  const presets = await getStoredMixPresets();
  const existingIdx = presets.findIndex((p) => p.name.toLowerCase() === name.toLowerCase());
  const preset: AudioMixPreset = {
    id: existingIdx >= 0 ? presets[existingIdx]!.id : crypto.randomUUID(),
    name,
    outputs,
    volume: clampAudioVolume(sourceVolume),
    muted: Boolean(sourceMuted),
    eq: normalizeEqState(sourceEq),
    updatedAt: new Date().toISOString(),
  };
  if (existingIdx >= 0) {
    presets[existingIdx] = preset;
  } else {
    presets.push(preset);
  }
  await saveStoredMixPresets(presets);
  void publishAudioPrefs();
  return { ok: true, presets, preset };
}

export async function deleteMixPreset(
  presetId: string
): Promise<{ ok: boolean; presets: AudioMixPreset[] }> {
  const presets = await getStoredMixPresets();
  const next = presets.filter((p) => p.id !== presetId);
  await saveStoredMixPresets(next);
  void publishAudioPrefs();
  return { ok: true, presets: next };
}

export async function applyMixPreset(
  tabId: number,
  presetId: string
): Promise<{ ok: boolean; error?: string }> {
  const [snap, presets] = await Promise.all([getAudioState(), getStoredMixPresets()]);
  const preset = presets.find((p) => p.id === presetId);
  if (!preset) {
    return { ok: false, error: "Mix preset not found." };
  }

  const resolvedOutputs: Array<{ sinkId: string; deviceLabel: string; delayMs: number; volume: number }> = [];
  for (const saved of preset.outputs) {
    const byId = snap.devices.find((d) => d.deviceId === saved.sinkId);
    const byLabel = snap.devices.find((d) => d.label === saved.deviceLabel);
    const isDefaultSaved =
      saved.sinkId === "" || saved.sinkId === "default" || saved.deviceLabel === "System Default";
    const match =
      byId ??
      byLabel ??
      (isDefaultSaved ? (snap.devices[0] ?? { deviceId: "", label: "System Default" }) : undefined);
    if (match) {
      resolvedOutputs.push({
        sinkId: match.deviceId,
        deviceLabel: match.label,
        delayMs: saved.delayMs,
        volume: saved.volume,
      });
    }
  }
  if (resolvedOutputs.length === 0) {
    return { ok: false, error: "None of the saved output devices are currently connected." };
  }

  const first = resolvedOutputs[0]!;
  const hasLiveSession = snap.sessions.some((s) => s.tabId === tabId);
  if (!hasLiveSession) {
    const startRes = await startOrSwitchTabRouting(tabId, first.sinkId, first.deviceLabel);
    if (!startRes.ok) {
      return { ok: false, error: startRes.error ?? "Failed to apply mix preset." };
    }
  }

  const applyRes = await sendToOffscreen<{
    ok: boolean;
    sessions?: AudioSessionInfo[];
    error?: string;
  }>({
    type: "apply_preset",
    tabId,
    outputs: resolvedOutputs,
    volume: preset.volume,
    muted: preset.muted,
    eq: preset.eq,
  });
  if (!applyRes?.ok) {
    return { ok: false, error: applyRes?.error ?? "Failed to apply mix preset." };
  }
  if (applyRes.sessions) {
    await saveStoredAudioSessions(applyRes.sessions);
    void publishCurrentAudioState();
  }
  return { ok: true };
}

export async function setMasterOutputVolume(
  sinkId: string,
  rawVolume: unknown
): Promise<{ ok: boolean }> {
  const key = sinkId || "default";
  const volume = clampAudioVolume(rawVolume);
  const all = await getStoredMasterVolumes();
  const prev = all[key] ?? { volume: 1, muted: false };
  all[key] = { volume, muted: volume > 0 ? false : prev.muted };
  await saveStoredMasterVolumes(all);
  if (await hasOffscreenDocument()) {
    await sendToOffscreen({ type: "set_master_volume", sinkId, volume });
  }
  void publishAudioPrefs();
  return { ok: true };
}

export async function setMasterOutputMute(
  sinkId: string,
  muted: boolean
): Promise<{ ok: boolean }> {
  const key = sinkId || "default";
  const all = await getStoredMasterVolumes();
  const prev = all[key] ?? { volume: 1, muted: false };
  all[key] = { volume: prev.volume, muted: Boolean(muted) };
  await saveStoredMasterVolumes(all);
  if (await hasOffscreenDocument()) {
    await sendToOffscreen({ type: "set_master_mute", sinkId, muted: Boolean(muted) });
  }
  void publishAudioPrefs();
  return { ok: true };
}

export async function startOrSwitchTabRouting(
  tabId: number,
  sinkId: string,
  deviceLabel: string
): Promise<{ ok: boolean; sessions?: AudioSessionInfo[]; error?: string }> {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "Invalid tab ID." };
  }

  // If the tab already has an active/disconnected session in offscreen, switch sink directly
  // (works even when the tab is currently in the background).
  if (await hasOffscreenDocument()) {
    const stateRes = await sendToOffscreen<{
      ok: boolean;
      sessions?: AudioSessionInfo[];
    }>({ type: "get_state" });
    const existing = stateRes?.sessions?.find((s) => s.tabId === tabId);
    if (existing) {
      const switchRes = await sendToOffscreen<{
        ok: boolean;
        sessions?: AudioSessionInfo[];
        error?: string;
      }>({
        type: "set_sink",
        tabId,
        sinkId,
        deviceLabel,
      });
      if (switchRes?.ok && switchRes.sessions) {
        await saveStoredAudioSessions(switchRes.sessions);
        void publishCurrentAudioState();
      }
      return switchRes;
    }
  }

  // New capture requires activeTab invocation on the target tab.
  try {
    const streamId = await getMediaStreamId(tabId);
    const startRes = await sendToOffscreen<{
      ok: boolean;
      sessions?: AudioSessionInfo[];
      error?: string;
    }>({
      type: "start",
      tabId,
      streamId,
      sinkId,
      deviceLabel,
    });
    if (startRes?.ok && startRes.sessions) {
      await addPreviouslyRoutedTabId(tabId);
      await saveStoredAudioSessions(startRes.sessions);
      void publishCurrentAudioState();
    }
    return startRes;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const friendly = rawMsg.includes("activeTab")
      ? "Switch to this tab and open Synchrome on it first to start audio routing."
      : rawMsg;
    return { ok: false, error: friendly };
  }
}

export async function setTabOutputVolume(
  tabId: number,
  sinkId: string,
  rawVolume: unknown
): Promise<{ ok: boolean; sessions?: AudioSessionInfo[]; error?: string }> {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "Invalid tab ID." };
  }
  if (!(await hasOffscreenDocument())) {
    return { ok: false, error: "No active audio session for this tab." };
  }
  const volume = clampAudioVolume(rawVolume);
  const res = await sendToOffscreen<{
    ok: boolean;
    sessions?: AudioSessionInfo[];
    error?: string;
  }>({
    type: "set_output_volume",
    tabId,
    sinkId,
    volume,
  });
  if (res?.ok && res.sessions) {
    await saveStoredAudioSessions(res.sessions);
    schedulePublishAudioState();
  }
  return res;
}

export async function setTabAudioVolume(
  tabId: number,
  rawVolume: unknown
): Promise<{ ok: boolean; sessions?: AudioSessionInfo[]; error?: string }> {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "Invalid tab ID." };
  }
  if (!(await hasOffscreenDocument())) {
    return { ok: false, error: "No active audio session for this tab." };
  }
  const volume = clampAudioVolume(rawVolume);
  const res = await sendToOffscreen<{
    ok: boolean;
    sessions?: AudioSessionInfo[];
    error?: string;
  }>({
    type: "set_volume",
    tabId,
    volume,
  });
  if (res?.ok && res.sessions) {
    await saveStoredAudioSessions(res.sessions);
    schedulePublishAudioState();
  }
  return res;
}

export async function setTabAudioMute(
  tabId: number,
  muted: boolean
): Promise<{ ok: boolean; sessions?: AudioSessionInfo[]; error?: string }> {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "Invalid tab ID." };
  }
  if (!(await hasOffscreenDocument())) {
    return { ok: false, error: "No active audio session for this tab." };
  }
  const res = await sendToOffscreen<{
    ok: boolean;
    sessions?: AudioSessionInfo[];
    error?: string;
  }>({
    type: "set_mute",
    tabId,
    muted: Boolean(muted),
  });
  if (res?.ok && res.sessions) {
    await saveStoredAudioSessions(res.sessions);
    void publishCurrentAudioState();
  }
  return res;
}

export async function setTabAudioEq(
  tabId: number,
  rawEq: unknown
): Promise<{ ok: boolean; sessions?: AudioSessionInfo[]; error?: string }> {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "Invalid tab ID." };
  }
  if (!(await hasOffscreenDocument())) {
    return { ok: false, error: "No active audio session for this tab." };
  }
  const eq = normalizeEqState(rawEq);
  const res = await sendToOffscreen<{
    ok: boolean;
    sessions?: AudioSessionInfo[];
    error?: string;
  }>({
    type: "set_eq",
    tabId,
    eq,
  });
  if (res?.ok && res.sessions) {
    await saveStoredAudioSessions(res.sessions);
    schedulePublishAudioState();
  }
  return res;
}

export async function addTabAudioOutput(
  tabId: number,
  sinkId: string,
  deviceLabel: string
): Promise<{ ok: boolean; sessions?: AudioSessionInfo[]; error?: string }> {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "Invalid tab ID." };
  }
  if (!(await hasOffscreenDocument())) {
    return startOrSwitchTabRouting(tabId, sinkId, deviceLabel);
  }
  const res = await sendToOffscreen<{
    ok: boolean;
    sessions?: AudioSessionInfo[];
    error?: string;
  }>({
    type: "add_output",
    tabId,
    sinkId,
    deviceLabel,
  });
  if (res?.ok && res.sessions) {
    await saveStoredAudioSessions(res.sessions);
    void publishCurrentAudioState();
  }
  return res;
}

export async function removeTabAudioOutput(
  tabId: number,
  sinkId: string
): Promise<{ ok: boolean; sessions?: AudioSessionInfo[]; error?: string }> {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "Invalid tab ID." };
  }
  if (!(await hasOffscreenDocument())) {
    return { ok: true, sessions: [] };
  }
  const res = await sendToOffscreen<{
    ok: boolean;
    sessions?: AudioSessionInfo[];
    error?: string;
  }>({
    type: "remove_output",
    tabId,
    sinkId,
  });
  const nextSessions = res?.sessions ?? [];
  await saveStoredAudioSessions(nextSessions);
  await closeOffscreenIfIdle(nextSessions);
  void publishCurrentAudioState();
  return res;
}

export async function setTabAudioDelay(
  tabId: number,
  sinkId: string,
  rawDelayMs: unknown
): Promise<{ ok: boolean; sessions?: AudioSessionInfo[]; error?: string }> {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "Invalid tab ID." };
  }
  if (!(await hasOffscreenDocument())) {
    return { ok: false, error: "No active audio session for this tab." };
  }
  const delayMs = clampDelayMs(rawDelayMs);
  const res = await sendToOffscreen<{
    ok: boolean;
    sessions?: AudioSessionInfo[];
    error?: string;
  }>({
    type: "set_delay",
    tabId,
    sinkId,
    delayMs,
  });
  if (res?.ok && res.sessions) {
    await saveStoredAudioSessions(res.sessions);
    schedulePublishAudioState();
  }
  return res;
}

export async function executeRemoteAudioControl(
  tabId: number,
  command: AudioControlCommand,
  payload: Record<string, unknown>
): Promise<void> {
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  switch (command) {
    case "set_sink": {
      const sinkId = typeof payload.sinkId === "string" ? payload.sinkId : "";
      const deviceLabel =
        typeof payload.deviceLabel === "string" ? payload.deviceLabel : "System Default";
      await startOrSwitchTabRouting(tabId, sinkId, deviceLabel);
      return;
    }
    case "add_output": {
      const sinkId = typeof payload.sinkId === "string" ? payload.sinkId : "";
      const deviceLabel =
        typeof payload.deviceLabel === "string" ? payload.deviceLabel : "System Default";
      await addTabAudioOutput(tabId, sinkId, deviceLabel);
      return;
    }
    case "remove_output": {
      const sinkId = typeof payload.sinkId === "string" ? payload.sinkId : "";
      await removeTabAudioOutput(tabId, sinkId);
      return;
    }
    case "set_delay": {
      const sinkId = typeof payload.sinkId === "string" ? payload.sinkId : "";
      await setTabAudioDelay(tabId, sinkId, payload.delayMs);
      return;
    }
    case "set_output_volume": {
      const sinkId = typeof payload.sinkId === "string" ? payload.sinkId : "";
      await setTabOutputVolume(tabId, sinkId, payload.volume);
      return;
    }
    case "set_volume":
      await setTabAudioVolume(tabId, payload.volume);
      return;
    case "set_mute":
      await setTabAudioMute(tabId, Boolean(payload.muted));
      return;
    case "set_eq":
      await setTabAudioEq(tabId, payload.eq);
      return;
    case "apply_preset":
      await applyMixPreset(tabId, String(payload.presetId || ""));
      return;
    case "stop":
      await stopTabRouting(tabId);
      return;
  }
}

export async function stopTabRouting(
  tabId: number
): Promise<{ ok: boolean; sessions?: AudioSessionInfo[]; error?: string }> {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "Invalid tab ID." };
  }
  if (!(await hasOffscreenDocument())) {
    await saveStoredAudioSessions([]);
    return { ok: true, sessions: [] };
  }
  const res = await sendToOffscreen<{
    ok: boolean;
    sessions?: AudioSessionInfo[];
    error?: string;
  }>({
    type: "stop",
    tabId,
  });
  const nextSessions = res?.sessions ?? [];
  await saveStoredAudioSessions(nextSessions);
  await closeOffscreenIfIdle(nextSessions);
  void publishCurrentAudioState();
  return res;
}

export async function handleAudioCaptureStopped(tabId: number): Promise<void> {
  if (!(await hasOffscreenDocument())) {
    const stored = await getStoredAudioSessions();
    const filtered = stored.filter((s) => s.tabId !== tabId);
    if (filtered.length !== stored.length) {
      await saveStoredAudioSessions(filtered);
    }
    void publishCurrentAudioState();
    return;
  }
  await stopTabRouting(tabId);
}

export async function handleAudioTabRemoved(tabId: number): Promise<void> {
  await removePreviouslyRoutedTabId(tabId);
  await handleAudioCaptureStopped(tabId);
}

export async function reconcileOrphanedAudioSessions(): Promise<void> {
  const captured = await getCapturedTabs();
  const activeTabIds = new Set(
    captured
      .filter((c) => c.status === "active" || c.status === "pending")
      .map((c) => c.tabId)
  );
  const stored = await getStoredAudioSessions();
  const remaining = stored.filter((s) => activeTabIds.has(s.tabId));
  if (remaining.length !== stored.length) {
    await saveStoredAudioSessions(remaining);
  }
  await closeOffscreenIfIdle(remaining);
}

export function handleAudioRuntimeMessage(
  message: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
): boolean {
  if (sender.id !== chrome.runtime.id) return false;

  switch (message.action) {
    case "audio_get_state": {
      void Promise.all([getAudioState(), getPreviouslyRoutedTabIds()]).then(
        ([snapshot, prevIds]) =>
          sendResponse({
            ok: true,
            ...snapshot,
            previouslyRoutedTabIds: prevIds,
          })
      );
      return true;
    }
    case "audio_route_tab": {
      const tabId = Number(message.tabId);
      const sinkId = typeof message.sinkId === "string" ? message.sinkId : "";
      const deviceLabel =
        typeof message.deviceLabel === "string" ? message.deviceLabel.slice(0, 128) : "System Default";
      void startOrSwitchTabRouting(tabId, sinkId, deviceLabel).then((res) => sendResponse(res));
      return true;
    }
    case "audio_stop_tab": {
      const tabId = Number(message.tabId);
      void stopTabRouting(tabId).then((res) => sendResponse(res));
      return true;
    }
    case "audio_add_output": {
      const tabId = Number(message.tabId);
      const sinkId = typeof message.sinkId === "string" ? message.sinkId : "";
      const deviceLabel =
        typeof message.deviceLabel === "string" ? message.deviceLabel.slice(0, 128) : "System Default";
      void addTabAudioOutput(tabId, sinkId, deviceLabel).then((res) => sendResponse(res));
      return true;
    }
    case "audio_remove_output": {
      const tabId = Number(message.tabId);
      const sinkId = typeof message.sinkId === "string" ? message.sinkId : "";
      void removeTabAudioOutput(tabId, sinkId).then((res) => sendResponse(res));
      return true;
    }
    case "audio_set_delay": {
      const tabId = Number(message.tabId);
      const sinkId = typeof message.sinkId === "string" ? message.sinkId : "";
      void setTabAudioDelay(tabId, sinkId, message.delayMs).then((res) => sendResponse(res));
      return true;
    }
    case "audio_set_output_volume": {
      const tabId = Number(message.tabId);
      const sinkId = typeof message.sinkId === "string" ? message.sinkId : "";
      void setTabOutputVolume(tabId, sinkId, message.volume).then((res) => sendResponse(res));
      return true;
    }
    case "audio_set_master_volume": {
      const sinkId = typeof message.sinkId === "string" ? message.sinkId : "";
      void setMasterOutputVolume(sinkId, message.volume).then((res) => sendResponse(res));
      return true;
    }
    case "audio_set_master_mute": {
      const sinkId = typeof message.sinkId === "string" ? message.sinkId : "";
      void setMasterOutputMute(sinkId, Boolean(message.muted)).then((res) => sendResponse(res));
      return true;
    }
    case "audio_save_mix_preset": {
      void saveMixPreset({
        tabId: Number(message.tabId || 0),
        name: String(message.name || ""),
        outputs: Array.isArray(message.outputs) ? (message.outputs as AudioMixPresetOutput[]) : [],
        volume: Number(message.volume ?? 1),
        muted: Boolean(message.muted),
        eq: message.eq,
      }).then((res) => sendResponse(res));
      return true;
    }
    case "audio_delete_mix_preset": {
      void deleteMixPreset(String(message.presetId || "")).then((res) => sendResponse(res));
      return true;
    }
    case "audio_apply_mix_preset": {
      const tabId = Number(message.tabId);
      void applyMixPreset(tabId, String(message.presetId || "")).then((res) => sendResponse(res));
      return true;
    }
    case "audio_set_volume": {
      const tabId = Number(message.tabId);
      void setTabAudioVolume(tabId, message.volume).then((res) => sendResponse(res));
      return true;
    }
    case "audio_set_mute": {
      const tabId = Number(message.tabId);
      void setTabAudioMute(tabId, Boolean(message.muted)).then((res) => sendResponse(res));
      return true;
    }
    case "audio_set_eq": {
      const tabId = Number(message.tabId);
      void setTabAudioEq(tabId, message.eq).then((res) => sendResponse(res));
      return true;
    }
    case "audio_offscreen_sessions_changed": {
      const sessions = Array.isArray(message.sessions)
        ? (message.sessions as AudioSessionInfo[])
        : [];
      void saveStoredAudioSessions(sessions).then(async () => {
        await closeOffscreenIfIdle(sessions);
        await publishCurrentAudioState();
        sendResponse({ ok: true });
      });
      return true;
    }
    case "audio_offscreen_devices_changed": {
      sendResponse({ ok: true });
      return false;
    }
    default:
      return false;
  }
}
