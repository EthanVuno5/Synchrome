import {
  findDisconnectedSessionTabIds,
  type AudioDeviceInfo,
  type AudioSessionInfo,
  type AudioSessionStatus,
} from "../shared/audio.js";

interface SinkableAudioContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

interface ActiveTabAudioSession {
  tabId: number;
  stream: MediaStream;
  ctx: SinkableAudioContext;
  source: MediaStreamAudioSourceNode;
  sinkId: string;
  deviceLabel: string;
  status: AudioSessionStatus;
  error?: string;
  updatedAt: string;
}

const sessions = new Map<number, ActiveTabAudioSession>();

async function enumerateOutputDevices(): Promise<{ unlocked: boolean; devices: AudioDeviceInfo[] }> {
  const all = await navigator.mediaDevices.enumerateDevices();
  const outputs = all.filter((d) => d.kind === "audiooutput");
  const unlocked = outputs.some((d) => Boolean(d.deviceId && d.label));
  const devices: AudioDeviceInfo[] = outputs.map((d) => ({
    deviceId: d.deviceId,
    label: d.label || (d.deviceId === "default" || !d.deviceId ? "System Default" : `Output (${d.deviceId.slice(0, 8)})`),
    isDefault: d.deviceId === "default" || d.deviceId === "",
  }));
  return { unlocked, devices };
}

function serializeSessions(): AudioSessionInfo[] {
  return Array.from(sessions.values()).map((s) => ({
    tabId: s.tabId,
    sinkId: s.sinkId,
    deviceLabel: s.deviceLabel,
    status: s.status,
    error: s.error,
    updatedAt: s.updatedAt,
  }));
}

function notifyBackgroundSessionsChanged(): void {
  void chrome.runtime
    .sendMessage({
      action: "audio_offscreen_sessions_changed",
      sessions: serializeSessions(),
    })
    .catch(() => {
      // Service worker may be waking up or idle; ignore transient send errors.
    });
}

async function stopSession(tabId: number): Promise<void> {
  const existing = sessions.get(tabId);
  if (!existing) return;
  sessions.delete(tabId);
  try {
    existing.source.disconnect();
  } catch {}
  for (const track of existing.stream.getTracks()) {
    try {
      track.stop();
    } catch {}
  }
  try {
    await existing.ctx.close();
  } catch {}
}

async function startSession(
  tabId: number,
  streamId: string,
  sinkId: string,
  deviceLabel: string
): Promise<AudioSessionInfo> {
  await stopSession(tabId);

  const constraints = {
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  } as unknown as MediaStreamConstraints;

  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  const ctx = new AudioContext() as SinkableAudioContext;

  try {
    if (sinkId && sinkId !== "default" && typeof ctx.setSinkId === "function") {
      await ctx.setSinkId(sinkId);
    }
    const source = ctx.createMediaStreamSource(stream);
    source.connect(ctx.destination);
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const session: ActiveTabAudioSession = {
      tabId,
      stream,
      ctx,
      source,
      sinkId,
      deviceLabel: deviceLabel || "System Default",
      status: "active",
      updatedAt: new Date().toISOString(),
    };
    sessions.set(tabId, session);

    for (const track of stream.getTracks()) {
      track.addEventListener("ended", () => {
        if (sessions.get(tabId) === session) {
          void stopSession(tabId).then(() => notifyBackgroundSessionsChanged());
        }
      });
    }

    return {
      tabId: session.tabId,
      sinkId: session.sinkId,
      deviceLabel: session.deviceLabel,
      status: session.status,
      updatedAt: session.updatedAt,
    };
  } catch (err) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {}
    }
    try {
      await ctx.close();
    } catch {}
    throw err;
  }
}

async function setSessionSink(
  tabId: number,
  sinkId: string,
  deviceLabel: string
): Promise<AudioSessionInfo> {
  const session = sessions.get(tabId);
  if (!session) {
    throw new Error("No active audio session for this tab.");
  }
  if (typeof session.ctx.setSinkId !== "function") {
    throw new Error("AudioContext.setSinkId is not supported in this browser.");
  }
  const targetSink = sinkId === "default" ? "" : sinkId;
  await session.ctx.setSinkId(targetSink);
  if (session.ctx.state === "suspended") {
    await session.ctx.resume();
  }
  session.sinkId = sinkId;
  session.deviceLabel = deviceLabel || "System Default";
  session.status = "active";
  session.error = undefined;
  session.updatedAt = new Date().toISOString();

  return {
    tabId: session.tabId,
    sinkId: session.sinkId,
    deviceLabel: session.deviceLabel,
    status: session.status,
    updatedAt: session.updatedAt,
  };
}

async function handleDeviceChange(): Promise<void> {
  const { devices } = await enumerateOutputDevices();
  const validIds = new Set(devices.map((d) => d.deviceId));
  const disconnectedIds = findDisconnectedSessionTabIds(serializeSessions(), validIds);
  let changed = false;

  for (const tabId of disconnectedIds) {
    const session = sessions.get(tabId);
    if (!session) continue;
    // Do not silently redirect audio to another device on disconnect.
    session.status = "disconnected";
    session.error = `Output device "${session.deviceLabel}" disconnected.`;
    session.updatedAt = new Date().toISOString();
    try {
      if (session.ctx.state === "running") {
        await session.ctx.suspend();
      }
    } catch {}
    changed = true;
  }

  if (changed) {
    notifyBackgroundSessionsChanged();
  } else {
    void chrome.runtime
      .sendMessage({ action: "audio_offscreen_devices_changed", devices })
      .catch(() => {});
  }
}

if (navigator.mediaDevices && "ondevicechange" in navigator.mediaDevices) {
  navigator.mediaDevices.addEventListener("devicechange", () => {
    void handleDeviceChange();
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (message?.target !== "offscreen_audio") return false;

  void (async () => {
    try {
      switch (message.type) {
        case "get_state": {
          const { unlocked, devices } = await enumerateOutputDevices();
          sendResponse({
            ok: true,
            unlocked,
            devices,
            sessions: serializeSessions(),
          });
          return;
        }
        case "start": {
          const tabId = Number(message.tabId);
          const streamId = String(message.streamId || "");
          const sinkId = String(message.sinkId || "");
          const deviceLabel = String(message.deviceLabel || "System Default");
          if (!Number.isInteger(tabId) || tabId <= 0 || !streamId) {
            sendResponse({ ok: false, error: "Invalid tabId or streamId." });
            return;
          }
          const session = await startSession(tabId, streamId, sinkId, deviceLabel);
          sendResponse({ ok: true, session, sessions: serializeSessions() });
          return;
        }
        case "set_sink": {
          const tabId = Number(message.tabId);
          const sinkId = String(message.sinkId || "");
          const deviceLabel = String(message.deviceLabel || "System Default");
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: "Invalid tabId." });
            return;
          }
          const session = await setSessionSink(tabId, sinkId, deviceLabel);
          sendResponse({ ok: true, session, sessions: serializeSessions() });
          return;
        }
        case "stop": {
          const tabId = Number(message.tabId);
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: "Invalid tabId." });
            return;
          }
          await stopSession(tabId);
          sendResponse({ ok: true, sessions: serializeSessions() });
          return;
        }
        default:
          sendResponse({ ok: false, error: "Unknown offscreen audio command." });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();

  return true;
});
