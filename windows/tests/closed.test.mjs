// The closed island (src/core/closed.ts): what stays at the top of the screen
// once the island is folded, where a Mac has its notch.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLOSED_ISLANDS, CLOSED_MAX_W, CLOSED_MIN_W, CLOSED_PAD, closedContent, closedIsland, closedWidth,
} from "../src/core/closed.ts";
import { islandContainsPoint, islandOrigin, islandSize } from "../src/core/layout.ts";
import { Tracked } from "../src/core/anim.ts";

test("a left island keeps its center as it unfolds toward the right", () => {
  const compact = islandSize("compact", "overview", 0, "left");
  assert.deepEqual(compact, { w: 50, h: 50 });
  assert.deepEqual(islandSize("hidden", "overview", 0, "left"), { w: 0, h: 50 });
  const compactOrigin = islandOrigin("left", compact, { w: 720, h: 320 });
  assert.equal(compactOrigin.x, 0);
  assert.equal(compactOrigin.y + compact.h / 2, 160);
  assert.deepEqual(islandOrigin("left", { w: 640, h: 220 }, { w: 720, h: 320 }), { x: 0, y: 50 });
  assert.deepEqual(islandOrigin("top", { w: 640, h: 220 }, { w: 720, h: 320 }), { x: 40, y: 0 });
});

test("Taiga alone grows within the available viewport", () => {
  const viewport = { w: 790, h: 300 };
  assert.deepEqual(islandSize("expanded", "overview", 0, "top", true, viewport), { w: 790, h: 300 });
  assert.deepEqual(islandSize("expanded", "overview", 0, "top", false, viewport), { w: 640, h: 220 });
  assert.deepEqual(islandSize("expanded", "note", 0, "left", true, viewport), { w: 640, h: 160 });
});

test("hover uses both edges of the side panel and the visible corners of the bubble", () => {
  const panel = { x: 0, y: 50, w: 640, h: 220 };
  assert.equal(islandContainsPoint(panel, 20, 20, 14), false);
  assert.equal(islandContainsPoint(panel, 20, 50, 14), true);
  const bubble = { x: 0, y: 135, w: 50, h: 50 };
  assert.equal(islandContainsPoint(bubble, 2, 137, 0, 25, "round"), false);
  assert.equal(islandContainsPoint(bubble, 25, 160, 0, 25, "round"), true);
  assert.equal(islandContainsPoint(bubble, 2, 137, 0, 14, "left"), true);
});

test("a repeated geometry update does not restart a fold already targeting that size", () => {
  const width = new Tracked(640);
  width.curveTowards(50, 340, 0);
  width.step(0.05, 220);
  width.curveTowards(50, 340, 220);
  width.step(0.05, 340);
  assert.equal(width.value, 50);
  assert.equal(width.animating, false);
});

const NOW = new Date(2026, 10, 2, 20, 28);
const input = (over = {}) => ({ now: NOW, locale: "en-GB", planUsage: null, music: null, ...over });

test("an unknown or missing choice reads as Mochi, the Mac's own look", () => {
  assert.equal(closedIsland(undefined), "mochi");
  assert.equal(closedIsland("sparkles"), "mochi");
  for (const style of CLOSED_ISLANDS) assert.equal(closedIsland(style), style);
});

test("Mochi, the empty island and no island show no line", () => {
  for (const style of ["mochi", "empty", "hidden"]) assert.equal(closedContent(style, input()), null);
});

test("the time, and the date with it", () => {
  assert.deepEqual(closedContent("time", input()), { text: "20:28", dot: null, note: false });
  const both = closedContent("datetime", input());
  assert.match(both.text, /2 Nov/);
  assert.match(both.text, /20:28$/);
});

test("Claude's usage with its colour, the time while there are no numbers yet", () => {
  assert.equal(closedContent("claude", input()).text, "20:28");
  const planUsage = {
    fiveHour: { usedPct: 48, resetsAt: NOW.getTime() + 3_600_000 },
    sevenDay: { usedPct: 20, resetsAt: NOW.getTime() + 86_400_000 },
    updatedAt: NOW.getTime(),
  };
  const shown = closedContent("claude", input({ planUsage }));
  assert.equal(shown.text, "Claude 48%");
  assert.equal(shown.dot, "#22C55E");
});

test("what plays, with its note; the time when nothing plays", () => {
  assert.equal(closedContent("music", input()).text, "20:28");
  const shown = closedContent("music", input({ music: { title: "Midnight City", artist: "M83" } }));
  assert.deepEqual(shown, { text: "Midnight City · M83", dot: null, note: true });
  assert.equal(closedContent("music", input({ music: { title: "Intro", artist: "" } })).text, "Intro");
});

test("the island is as wide as its line, within bounds", () => {
  assert.equal(closedWidth(0), CLOSED_MIN_W);
  assert.equal(closedWidth(Number.NaN), CLOSED_MIN_W);
  assert.equal(closedWidth(100), 100 + CLOSED_PAD * 2);
  assert.equal(closedWidth(100, 12), 112 + CLOSED_PAD * 2);
  assert.equal(closedWidth(5000), CLOSED_MAX_W);
});
