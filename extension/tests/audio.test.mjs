import assert from "node:assert/strict";
import test from "node:test";
import { findDisconnectedSessionTabIds, isAudioEligibleUrl } from "../dist/shared/audio.js";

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
