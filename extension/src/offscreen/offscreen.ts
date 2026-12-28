import {
  EQ_BAND_FREQUENCIES,
  clampAudioVolume,
  clampDelayMs,
  createDefaultEqState,
  normalizeEqState,
  type AudioDeviceInfo,
  type AudioEqState,
  type AudioOutputTarget,
  type AudioSessionInfo,
  type AudioSessionStatus,
  type MasterOutputVolume,
} from "../shared/audio.js";

interface SinkableAudioContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

interface OutputPipeline {
  key: string;
  sinkId: string;
  deviceLabel: string;
  delayMs: number;
  volume: number;
  status: AudioSessionStatus;
  error?: string;
  ctx: SinkableAudioContext;
  source: MediaStreamAudioSourceNode;
  eqFilters: BiquadFilterNode[];
  delayNode: DelayNode;
  gainNode: GainNode;
}

interface ActiveTabAudioSession {
  tabId: number;
  stream: MediaStream;
  pipelines: Map<string, OutputPipeline>;
  volume: number;
  muted: boolean;
  eq: AudioEqState;
  updatedAt: string;
}

const sessions = new Map<number, ActiveTabAudioSession>();
let masterVolumes: Record<string, MasterOutputVolume> = {};

function getMasterForSink(sinkId: string): MasterOutputVolume {
  const entry = masterVolumes[sinkKey(sinkId)];
  return entry ?? { volume: 1, muted: false };
}

function effectiveGainFor(s: ActiveTabAudioSession, p: OutputPipeline): number {
  const master = getMasterForSink(p.sinkId);
  if (s.muted || master.muted) return 0;
  return s.volume * p.volume * clampAudioVolume(master.volume);
}

function applyPipelineGain(s: ActiveTabAudioSession, p: OutputPipeline): void {
  p.gainNode.gain.setValueAtTime(effectiveGainFor(s, p), p.ctx.currentTime);
}

function sinkKey(sinkId: string): string {
  return sinkId || "default";
}

let cachedDeviceList: { unlocked: boolean; devices: AudioDeviceInfo[] } | null = null;

async function enumerateOutputDevices(forceRefresh = false): Promise<{
  unlocked: boolean;
  devices: AudioDeviceInfo[];
}> {
  if (!forceRefresh && cachedDeviceList && cachedDeviceList.unlocked) {
    return cachedDeviceList;
  }
  const all = await navigator.mediaDevices.enumerateDevices();
  const outputs = all.filter((d) => d.kind === "audiooutput");
  const unlocked = outputs.some((d) => Boolean(d.deviceId && d.label));
  const physicalOutputs = outputs.filter((d) => d.deviceId && d.deviceId !== "default");
  const sourceList = physicalOutputs.length > 0 ? physicalOutputs : outputs;
  const devices: AudioDeviceInfo[] = sourceList.map((d) => ({
    deviceId: d.deviceId,
    label:
      d.label ||
      (d.deviceId === "default" || !d.deviceId
        ? "System Default"
        : `Output (${d.deviceId.slice(0, 8)})`),
    isDefault: d.deviceId === "default" || d.deviceId === "",
  }));
  cachedDeviceList = { unlocked, devices };
  return cachedDeviceList;
}

function rewirePipeline(
  source: MediaStreamAudioSourceNode,
  eqFilters: BiquadFilterNode[],
  delayNode: DelayNode,
  gainNode: GainNode,
  destination: AudioDestinationNode,
  eqEnabled: boolean
): void {
  try {
    source.disconnect();
  } catch {}
  for (const f of eqFilters) {
    try {
      f.disconnect();
    } catch {}
  }
  try {
    delayNode.disconnect();
  } catch {}
  try {
    gainNode.disconnect();
  } catch {}

  let prev: AudioNode = source;
  if (eqEnabled) {
    for (const filter of eqFilters) {
      prev.connect(filter);
      prev = filter;
    }
  }
  prev.connect(delayNode);
  delayNode.connect(gainNode);
  gainNode.connect(destination);
}

function serializeSession(s: ActiveTabAudioSession): AudioSessionInfo {
  const outputs: AudioOutputTarget[] = Array.from(s.pipelines.values()).map((p) => ({
    sinkId: p.sinkId,
    deviceLabel: p.deviceLabel,
    delayMs: p.delayMs,
    volume: p.volume,
    status: p.status,
    error: p.error,
  }));
  const primary = outputs[0];
  const anyDisconnected = outputs.some((o) => o.status === "disconnected");
  return {
    tabId: s.tabId,
    sinkId: primary?.sinkId ?? "",
    deviceLabel: primary?.deviceLabel ?? "System Default",
    outputs,
    volume: s.volume,
    muted: s.muted,
    eq: s.eq,
    status: anyDisconnected ? "disconnected" : (primary?.status ?? "active"),
    error: outputs.find((o) => o.error)?.error,
    updatedAt: s.updatedAt,
  };
}

function serializeSessions(): AudioSessionInfo[] {
  return Array.from(sessions.values()).map(serializeSession);
}

function notifyBackgroundSessionsChanged(): void {
  void chrome.runtime
    .sendMessage({
      action: "audio_offscreen_sessions_changed",
      sessions: serializeSessions(),
    })
    .catch(() => {});
}

async function createOutputPipeline(
  stream: MediaStream,
  sinkId: string,
  deviceLabel: string,
  volume: number,
  muted: boolean,
  eq: AudioEqState,
  delayMs: number
): Promise<OutputPipeline> {
  const ctx = new AudioContext() as SinkableAudioContext;
  try {
    if (sinkId && sinkId !== "default" && typeof ctx.setSinkId === "function") {
      await ctx.setSinkId(sinkId);
    }
    const source = ctx.createMediaStreamSource(stream);
    const eqFilters = EQ_BAND_FREQUENCIES.map((freq, idx) => {
      const filter = ctx.createBiquadFilter();
      filter.type =
        idx === 0
          ? "lowshelf"
          : idx === EQ_BAND_FREQUENCIES.length - 1
            ? "highshelf"
            : "peaking";
      filter.frequency.value = freq;
      filter.Q.value = 1.4;
      filter.gain.value = eq.enabled ? (eq.gains[idx] ?? 0) : 0;
      return filter;
    });

    const delayNode = ctx.createDelay(1.0);
    delayNode.delayTime.value = clampDelayMs(delayMs) / 1000;

    const gainNode = ctx.createGain();
    const outVol = 1;
    const master = getMasterForSink(sinkId);
    gainNode.gain.value = muted || master.muted ? 0 : volume * outVol * clampAudioVolume(master.volume);

    rewirePipeline(
      source,
      eqFilters,
      delayNode,
      gainNode,
      ctx.destination,
      eq.enabled
    );

    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    return {
      key: sinkKey(sinkId),
      sinkId,
      deviceLabel: deviceLabel || "System Default",
      delayMs: clampDelayMs(delayMs),
      volume: outVol,
      status: "active",
      ctx,
      source,
      eqFilters,
      delayNode,
      gainNode,
    };
  } catch (err) {
    try {
      await ctx.close();
    } catch {}
    throw err;
  }
}

async function closeOutputPipeline(p: OutputPipeline): Promise<void> {
  try {
    p.source.disconnect();
  } catch {}
  for (const f of p.eqFilters) {
    try {
      f.disconnect();
    } catch {}
  }
  try {
    p.delayNode.disconnect();
  } catch {}
  try {
    p.gainNode.disconnect();
  } catch {}
  try {
    await p.ctx.close();
  } catch {}
}

async function stopSession(tabId: number): Promise<void> {
  const existing = sessions.get(tabId);
  if (!existing) return;
  sessions.delete(tabId);
  await Promise.all(Array.from(existing.pipelines.values()).map(closeOutputPipeline));
  for (const track of existing.stream.getTracks()) {
    try {
      track.stop();
    } catch {}
  }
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
  const eq = createDefaultEqState();
  try {
    const pipeline = await createOutputPipeline(stream, sinkId, deviceLabel, 1, false, eq, 0);
    const session: ActiveTabAudioSession = {
      tabId,
      stream,
      pipelines: new Map([[pipeline.key, pipeline]]),
      volume: 1,
      muted: false,
      eq,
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

    return serializeSession(session);
  } catch (err) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {}
    }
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
  const key = sinkKey(sinkId);
  const first = Array.from(session.pipelines.values())[0];
  if (session.pipelines.size === 1 && first) {
    if (typeof first.ctx.setSinkId !== "function") {
      throw new Error("AudioContext.setSinkId is not supported in this browser.");
    }
    await first.ctx.setSinkId(sinkId === "default" ? "" : sinkId);
    if (first.ctx.state === "suspended") {
      await first.ctx.resume();
    }
    session.pipelines.delete(first.key);
    first.key = key;
    first.sinkId = sinkId;
    first.deviceLabel = deviceLabel || "System Default";
    first.status = "active";
    first.error = undefined;
    session.pipelines.set(key, first);
  } else {
    const kept = session.pipelines.get(key);
    if (kept) {
      const toClose = Array.from(session.pipelines.values()).filter((p) => p.key !== key);
      await Promise.all(toClose.map(closeOutputPipeline));
      session.pipelines.clear();
      session.pipelines.set(key, kept);
    } else {
      const pipeline = await createOutputPipeline(
        session.stream,
        sinkId,
        deviceLabel,
        session.volume,
        session.muted,
        session.eq,
        0
      );
      await Promise.all(Array.from(session.pipelines.values()).map(closeOutputPipeline));
      session.pipelines.clear();
      session.pipelines.set(pipeline.key, pipeline);
    }
  }
  session.updatedAt = new Date().toISOString();
  return serializeSession(session);
}

async function addSessionOutput(
  tabId: number,
  sinkId: string,
  deviceLabel: string
): Promise<AudioSessionInfo> {
  const session = sessions.get(tabId);
  if (!session) {
    throw new Error("No active audio session for this tab.");
  }
  const key = sinkKey(sinkId);
  if (session.pipelines.has(key)) {
    return serializeSession(session);
  }
  const pipeline = await createOutputPipeline(
    session.stream,
    sinkId,
    deviceLabel,
    session.volume,
    session.muted,
    session.eq,
    0
  );
  session.pipelines.set(key, pipeline);
  session.updatedAt = new Date().toISOString();
  return serializeSession(session);
}

async function removeSessionOutput(tabId: number, sinkId: string): Promise<AudioSessionInfo | null> {
  const session = sessions.get(tabId);
  if (!session) return null;
  const key = sinkKey(sinkId);
  const existing = session.pipelines.get(key);
  if (!existing) return serializeSession(session);
  session.pipelines.delete(key);
  await closeOutputPipeline(existing);
  if (session.pipelines.size === 0) {
    await stopSession(tabId);
    return null;
  }
  session.updatedAt = new Date().toISOString();
  return serializeSession(session);
}

function setSessionDelay(tabId: number, sinkId: string, rawDelayMs: unknown): AudioSessionInfo {
  const session = sessions.get(tabId);
  if (!session) {
    throw new Error("No active audio session for this tab.");
  }
  const pipeline = session.pipelines.get(sinkKey(sinkId));
  if (!pipeline) {
    throw new Error("Output target not found for this tab.");
  }
  const delayMs = clampDelayMs(rawDelayMs);
  pipeline.delayMs = delayMs;
  pipeline.delayNode.delayTime.setTargetAtTime(delayMs / 1000, pipeline.ctx.currentTime, 0.015);
  session.updatedAt = new Date().toISOString();
  return serializeSession(session);
}

async function applySessionPreset(
  tabId: number,
  outputs: Array<{ sinkId: string; deviceLabel: string; delayMs: number; volume: number }>,
  volume: number,
  muted: boolean,
  rawEq: unknown
): Promise<AudioSessionInfo> {
  const session = sessions.get(tabId);
  if (!session) {
    throw new Error("No active audio session for this tab.");
  }
  const eq = normalizeEqState(rawEq);
  const vol = clampAudioVolume(volume);
  session.volume = vol;
  session.muted = Boolean(muted);
  session.eq = eq;

  const newPipelines = new Map<string, OutputPipeline>();
  for (const out of outputs) {
    const key = sinkKey(out.sinkId);
    if (newPipelines.has(key)) continue;
    const pipeline = await createOutputPipeline(
      session.stream,
      out.sinkId,
      out.deviceLabel,
      vol,
      session.muted,
      eq,
      out.delayMs
    );
    pipeline.volume = clampAudioVolume(out.volume);
    applyPipelineGain(session, pipeline);
    newPipelines.set(key, pipeline);
  }

  if (newPipelines.size === 0) {
    throw new Error("No valid output devices in preset.");
  }

  await Promise.all(Array.from(session.pipelines.values()).map(closeOutputPipeline));
  session.pipelines = newPipelines;
  session.updatedAt = new Date().toISOString();
  return serializeSession(session);
}

function setSessionVolume(tabId: number, rawVolume: unknown): AudioSessionInfo {
  const session = sessions.get(tabId);
  if (!session) {
    throw new Error("No active audio session for this tab.");
  }
  const volume = clampAudioVolume(rawVolume);
  session.volume = volume;
  if (volume > 0 && session.muted) {
    session.muted = false;
  }
  for (const p of session.pipelines.values()) {
    applyPipelineGain(session, p);
  }
  session.updatedAt = new Date().toISOString();
  return serializeSession(session);
}

function setSessionOutputVolume(tabId: number, sinkId: string, rawVolume: unknown): AudioSessionInfo {
  const session = sessions.get(tabId);
  if (!session) {
    throw new Error("No active audio session for this tab.");
  }
  const pipeline = session.pipelines.get(sinkKey(sinkId));
  if (!pipeline) {
    throw new Error("Output target not found for this tab.");
  }
  const outVol = clampAudioVolume(rawVolume);
  pipeline.volume = outVol;
  applyPipelineGain(session, pipeline);
  session.updatedAt = new Date().toISOString();
  return serializeSession(session);
}

function setSessionMute(tabId: number, muted: boolean): AudioSessionInfo {
  const session = sessions.get(tabId);
  if (!session) {
    throw new Error("No active audio session for this tab.");
  }
  session.muted = muted;
  for (const p of session.pipelines.values()) {
    applyPipelineGain(session, p);
  }
  session.updatedAt = new Date().toISOString();
  return serializeSession(session);
}

function setSessionEq(tabId: number, rawEq: unknown): AudioSessionInfo {
  const session = sessions.get(tabId);
  if (!session) {
    throw new Error("No active audio session for this tab.");
  }
  const wasEnabled = session.eq.enabled;
  const eq = normalizeEqState(rawEq);
  session.eq = eq;
  for (const p of session.pipelines.values()) {
    const now = p.ctx.currentTime;
    p.eqFilters.forEach((filter, idx) => {
      const targetGain = eq.enabled ? (eq.gains[idx] ?? 0) : 0;
      filter.gain.setValueAtTime(targetGain, now);
    });
    if (wasEnabled !== eq.enabled) {
      rewirePipeline(
        p.source,
        p.eqFilters,
        p.delayNode,
        p.gainNode,
        p.ctx.destination,
        eq.enabled
      );
    }
  }
  session.updatedAt = new Date().toISOString();
  return serializeSession(session);
}

async function handleDeviceChange(): Promise<void> {
  const { devices } = await enumerateOutputDevices(true);
  const validIds = new Set(devices.map((d) => d.deviceId));
  let changed = false;

  for (const session of sessions.values()) {
    for (const p of session.pipelines.values()) {
      const isDefaultSink = !p.sinkId || p.sinkId === "default";
      if (!isDefaultSink && !validIds.has(p.sinkId) && p.status === "active") {
        p.status = "disconnected";
        p.error = `Output device "${p.deviceLabel}" disconnected.`;
        session.updatedAt = new Date().toISOString();
        try {
          if (p.ctx.state === "running") {
            await p.ctx.suspend();
          }
        } catch {}
        changed = true;
      }
    }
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
        case "add_output": {
          const tabId = Number(message.tabId);
          const sinkId = String(message.sinkId || "");
          const deviceLabel = String(message.deviceLabel || "System Default");
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: "Invalid tabId." });
            return;
          }
          const session = await addSessionOutput(tabId, sinkId, deviceLabel);
          sendResponse({ ok: true, session, sessions: serializeSessions() });
          return;
        }
        case "remove_output": {
          const tabId = Number(message.tabId);
          const sinkId = String(message.sinkId || "");
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: "Invalid tabId." });
            return;
          }
          const session = await removeSessionOutput(tabId, sinkId);
          sendResponse({ ok: true, session, sessions: serializeSessions() });
          return;
        }
        case "set_delay": {
          const tabId = Number(message.tabId);
          const sinkId = String(message.sinkId || "");
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: "Invalid tabId." });
            return;
          }
          const session = setSessionDelay(tabId, sinkId, message.delayMs);
          sendResponse({ ok: true, session, sessions: serializeSessions() });
          return;
        }
        case "set_volume": {
          const tabId = Number(message.tabId);
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: "Invalid tabId." });
            return;
          }
          const session = setSessionVolume(tabId, message.volume);
          sendResponse({ ok: true, session, sessions: serializeSessions() });
          return;
        }
        case "set_output_volume": {
          const tabId = Number(message.tabId);
          const sinkId = String(message.sinkId || "");
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: "Invalid tabId." });
            return;
          }
          const session = setSessionOutputVolume(tabId, sinkId, message.volume);
          sendResponse({ ok: true, session, sessions: serializeSessions() });
          return;
        }
        case "set_mute": {
          const tabId = Number(message.tabId);
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: "Invalid tabId." });
            return;
          }
          const session = setSessionMute(tabId, Boolean(message.muted));
          sendResponse({ ok: true, session, sessions: serializeSessions() });
          return;
        }
        case "set_eq": {
          const tabId = Number(message.tabId);
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: "Invalid tabId." });
            return;
          }
          const session = setSessionEq(tabId, message.eq);
          sendResponse({ ok: true, session, sessions: serializeSessions() });
          return;
        }
        case "set_master_volume": {
          const key = sinkKey(String(message.sinkId || ""));
          const prev = masterVolumes[key] ?? { volume: 1, muted: false };
          const vol = clampAudioVolume(message.volume);
          masterVolumes[key] = { volume: vol, muted: vol > 0 ? false : prev.muted };
          for (const s of sessions.values()) {
            const p = s.pipelines.get(key);
            if (p) applyPipelineGain(s, p);
          }
          sendResponse({ ok: true });
          return;
        }
        case "set_master_mute": {
          const key = sinkKey(String(message.sinkId || ""));
          const prev = masterVolumes[key] ?? { volume: 1, muted: false };
          masterVolumes[key] = { volume: prev.volume, muted: Boolean(message.muted) };
          for (const s of sessions.values()) {
            const p = s.pipelines.get(key);
            if (p) applyPipelineGain(s, p);
          }
          sendResponse({ ok: true });
          return;
        }
        case "sync_master_volumes": {
          if (message.masterVolumes && typeof message.masterVolumes === "object") {
            masterVolumes = message.masterVolumes as Record<string, MasterOutputVolume>;
            for (const s of sessions.values()) {
              for (const p of s.pipelines.values()) {
                applyPipelineGain(s, p);
              }
            }
          }
          sendResponse({ ok: true });
          return;
        }
        case "apply_preset": {
          const tabId = Number(message.tabId);
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: "Invalid tabId." });
            return;
          }
          const outputs = Array.isArray(message.outputs)
            ? (message.outputs as Array<{
                sinkId: string;
                deviceLabel: string;
                delayMs: number;
                volume: number;
              }>)
            : [];
          const session = await applySessionPreset(
            tabId,
            outputs,
            Number(message.volume ?? 1),
            Boolean(message.muted),
            message.eq
          );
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
