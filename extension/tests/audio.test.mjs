import assert from "node:assert/strict";
import test from "node:test";
import {
  clampAudioVolume,
  clampDelayMs,
  clampEqGain,
  findDisconnectedSessionTabIds,
  isAudioEligibleUrl,
  normalizeEqState,
} from "../dist/shared/audio.js";

test("isAudioEligibleUrl allows http/https and rejects internal/non-web URLs", () => {
  assert.equal(isAudioEligibleUrl("https://www.youtube.com/watch?v=123"), true);
  assert.equal(isAudioEligibleUrl("http://localhost:3000"), true);
  assert.equal(isAudioEligibleUrl("chrome://settings"), false);
  assert.equal(isAudioEligibleUrl("chrome-extension://abc/popup.html"), false);
  assert.equal(isAudioEligibleUrl("file:///tmp/test.mp3"), false);
  assert.equal(isAudioEligibleUrl(undefined), false);
});

test("findDisconnectedSessionTabIds detects missing non-default sinks without touching default", () => {
  const sessions = [
    {
      tabId: 1,
      sinkId: "default",
      deviceLabel: "System Default",
      status: "active",
      updatedAt: "2026-12-28T00:00:00.000Z",
    },
    {
      tabId: 2,
      sinkId: "dev-headphones",
      deviceLabel: "External Headphones",
      status: "active",
      updatedAt: "2026-12-28T00:00:00.000Z",
    },
    {
      tabId: 3,
      sinkId: "dev-speakers",
      deviceLabel: "MacBook Pro Speakers",
      status: "active",
      updatedAt: "2026-12-28T00:00:00.000Z",
    },
    {
      tabId: 4,
      sinkId: "dev-missing-already",
      deviceLabel: "BT Headset",
      status: "disconnected",
      updatedAt: "2026-12-28T00:00:00.000Z",
    },
  ];
  const valid = new Set(["default", "dev-speakers"]);
  assert.deepEqual(findDisconnectedSessionTabIds(sessions, valid), [2]);
});

test("clampAudioVolume clamps to [0, 1] and defaults invalid values to 1", () => {
  assert.equal(clampAudioVolume(0.5), 0.5);
  assert.equal(clampAudioVolume(0), 0);
  assert.equal(clampAudioVolume(-0.2), 0);
  assert.equal(clampAudioVolume(1.8), 1);
  assert.equal(clampAudioVolume(Number.NaN), 1);
  assert.equal(clampAudioVolume("0.5"), 1);
});

test("clampEqGain and normalizeEqState enforce 10 bands in [-12, 12]", () => {
  assert.equal(clampEqGain(15), 12);
  assert.equal(clampEqGain(-20), -12);
  assert.equal(clampEqGain("bad"), 0);
  const eq = normalizeEqState({ enabled: true, preset: "Bass Boost", gains: [20, -15, 3] });
  assert.equal(eq.enabled, true);
  assert.equal(eq.preset, "Bass Boost");
  assert.equal(eq.gains.length, 10);
  assert.equal(eq.gains[0], 12);
  assert.equal(eq.gains[1], -12);
  assert.equal(eq.gains[2], 3);
  assert.equal(eq.gains[9], 0);
});

test("clampDelayMs clamps to [0, 1000] integer ms", () => {
  assert.equal(clampDelayMs(150.6), 151);
  assert.equal(clampDelayMs(-10), 0);
  assert.equal(clampDelayMs(2500), 1000);
  assert.equal(clampDelayMs("bad"), 0);
});
