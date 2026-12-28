import {
  getStoredAudioSessions,
  saveStoredAudioSessions,
  type AudioDeviceInfo,
  type AudioSessionInfo,
  type AudioStateSnapshot,
} from "../shared/audio.js";

const OFFSCREEN_URL = "src/offscreen/offscreen.html";
let offscreenCreatePromise: Promise<void> | null = null;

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
  const res = await sendToOffscreen<{
    ok: boolean;
    unlocked?: boolean;
    devices?: AudioDeviceInfo[];
    sessions?: AudioSessionInfo[];
    error?: string;
  }>({ type: "get_state" });

  if (!res?.ok) {
    const stored = await getStoredAudioSessions();
    return { unlocked: false, devices: [], sessions: stored };
  }

  const sessions = res.sessions ?? [];
  await saveStoredAudioSessions(sessions);
  return {
    unlocked: Boolean(res.unlocked),
    devices: res.devices ?? [],
    sessions,
  };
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
      await saveStoredAudioSessions(startRes.sessions);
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
  return res;
}

export async function handleAudioTabRemoved(tabId: number): Promise<void> {
  if (!(await hasOffscreenDocument())) {
    const stored = await getStoredAudioSessions();
    const filtered = stored.filter((s) => s.tabId !== tabId);
    if (filtered.length !== stored.length) {
      await saveStoredAudioSessions(filtered);
    }
    return;
  }
  await stopTabRouting(tabId);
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
      void getAudioState().then((snapshot) => sendResponse({ ok: true, ...snapshot }));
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
    case "audio_offscreen_sessions_changed": {
      const sessions = Array.isArray(message.sessions)
        ? (message.sessions as AudioSessionInfo[])
        : [];
      void saveStoredAudioSessions(sessions).then(async () => {
        await closeOffscreenIfIdle(sessions);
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
