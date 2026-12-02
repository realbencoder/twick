/**
 * The picker bridge (window.__twick_pick_media_range) carries the add mode, the fit and the volume.
 * Insert a clip into the video, Task B3: the fork sends a `mode` hint only when the host has
 * switched insert on (window.__twick_insert_clip_enabled === true); an answer's `mode`, `fit` and
 * `volume` ride through pickMediaRange and rangeOfPick untouched; an insert without a real fit, or
 * an insert this add never offered, is a loud cancel. With the switch off the request and the pick
 * are exactly what they were before.
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers media-range
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INSERT_CLIP_ENABLED_FLAG,
  PICK_MEDIA_RANGE_BRIDGE,
  isInsertClipEnabled,
  isInsertPick,
  pickMediaRange,
  rangeOfPick,
  type MediaRangePick,
} from "./media-range";

type W = EventTarget & Record<string, unknown>;
let win: W;
let events: string[];

beforeEach(() => {
  win = new EventTarget() as W;
  events = [];
  win.addEventListener("twick-media-add-failed", () => events.push("failed"));
  vi.stubGlobal("window", win);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const URL_MP4 = "https://cdn.example.com/media/org-1/abc_clip.mp4";

/** Installs a bridge answering `answer` and returns the spy (every request it saw). */
function bridge(answer: unknown) {
  const fn = vi.fn(async (_item: unknown) => (typeof answer === "function" ? answer() : answer));
  win[PICK_MEDIA_RANGE_BRIDGE] = fn;
  return fn;
}

const enableInsert = () => {
  win[INSERT_CLIP_ENABLED_FLAG] = true;
};

describe("the insert switch", () => {
  it("is on only for exactly true", () => {
    expect(isInsertClipEnabled()).toBe(false);
    for (const v of ["true", 1, {}, "yes"]) {
      win[INSERT_CLIP_ENABLED_FLAG] = v;
      expect(isInsertClipEnabled()).toBe(false);
    }
    win[INSERT_CLIP_ENABLED_FLAG] = true;
    expect(isInsertClipEnabled()).toBe(true);
  });
});

describe("the mode hint", () => {
  it("switch off: the request is exactly today's, even when a caller passes a hint", async () => {
    const pick = bridge({ inSec: 1, outSec: 2 });
    await pickMediaRange({ url: URL_MP4 });
    await pickMediaRange({ url: URL_MP4, name: "clip.mp4" });
    await pickMediaRange({ url: URL_MP4, name: "clip.mp4", mode: "layer" });
    await pickMediaRange({ url: URL_MP4, mode: "insert" });
    await pickMediaRange({ url: URL_MP4, name: "", mode: undefined });
    expect(pick.mock.calls.map((c) => c[0])).toStrictEqual([
      { url: URL_MP4 },
      { url: URL_MP4, name: "clip.mp4" },
      { url: URL_MP4, name: "clip.mp4" },
      { url: URL_MP4 },
      { url: URL_MP4 },
    ]);
  });

  it("switch on: the hint goes over as given; no hint means no mode key", async () => {
    enableInsert();
    const pick = bridge({ inSec: 1, outSec: 2 });
    await pickMediaRange({ url: URL_MP4, name: "clip.mp4", mode: "layer" });
    await pickMediaRange({ url: URL_MP4, mode: "insert" });
    await pickMediaRange({ url: URL_MP4 });
    expect(pick.mock.calls.map((c) => c[0])).toStrictEqual([
      { url: URL_MP4, name: "clip.mp4", mode: "layer" },
      { url: URL_MP4, mode: "insert" },
      { url: URL_MP4 },
    ]);
  });

  it("a hint that is not layer or insert is never sent", async () => {
    enableInsert();
    const pick = bridge({ inSec: 1, outSec: 2 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await pickMediaRange({ url: URL_MP4, mode: "zoom" as any });
    expect(pick.mock.calls[0][0]).toStrictEqual({ url: URL_MP4 });
  });
});

describe("mode, fit and volume ride through", () => {
  it("an insert pick round-trips through pickMediaRange and rangeOfPick", async () => {
    enableInsert();
    bridge({ inSec: 2, outSec: 7, mode: "insert", fit: "blur", volume: 0.42 });
    const pick = await pickMediaRange({ url: URL_MP4, mode: "layer" });
    expect(pick).toStrictEqual({ kind: "range", inSec: 2, outSec: 7, mode: "insert", fit: "blur", volume: 0.42 });
    expect(rangeOfPick(pick)).toStrictEqual({ inSec: 2, outSec: 7, mode: "insert", fit: "blur", volume: 0.42 });
    expect(isInsertPick(pick)).toBe(true);
    expect(isInsertPick(rangeOfPick(pick))).toBe(true);
    expect(events).toEqual([]);
  });

  it("each fit survives; volume is carried untouched (clamped only when the element is built)", async () => {
    enableInsert();
    for (const fit of ["fit", "fill", "blur"] as const) {
      bridge({ inSec: 0, outSec: 3, mode: "insert", fit, volume: 1.7 });
      expect(await pickMediaRange({ url: URL_MP4, mode: "insert" })).toStrictEqual({
        kind: "range",
        inSec: 0,
        outSec: 3,
        mode: "insert",
        fit,
        volume: 1.7,
      });
    }
    bridge({ inSec: 0, outSec: 3, mode: "insert", fit: "fill" });
    expect(await pickMediaRange({ url: URL_MP4, mode: "insert" })).toStrictEqual({
      kind: "range",
      inSec: 0,
      outSec: 3,
      mode: "insert",
      fit: "fill",
    });
  });

  it("a layer pick carries its mode and is not an insert", async () => {
    enableInsert();
    bridge({ inSec: 1, outSec: 4, mode: "layer" });
    const pick = await pickMediaRange({ url: URL_MP4, mode: "layer" });
    expect(pick).toStrictEqual({ kind: "range", inSec: 1, outSec: 4, mode: "layer" });
    expect(rangeOfPick(pick)).toStrictEqual({ inSec: 1, outSec: 4, mode: "layer" });
    expect(isInsertPick(pick)).toBe(false);
  });

  it("today's answer is today's pick and today's range, key for key", async () => {
    for (const on of [false, true]) {
      win[INSERT_CLIP_ENABLED_FLAG] = on;
      bridge({ inSec: 2, outSec: 7 });
      const pick = await pickMediaRange({ url: URL_MP4, mode: "layer" });
      expect(pick).toStrictEqual({ kind: "range", inSec: 2, outSec: 7 });
      expect(rangeOfPick(pick)).toStrictEqual({ inSec: 2, outSec: 7 });
      expect(isInsertPick(pick)).toBe(false);
    }
    expect(rangeOfPick({ kind: "whole" })).toBeUndefined();
    expect(rangeOfPick({ kind: "cancel" })).toBeUndefined();
  });

  it("isInsertPick needs mode insert AND a real fit", () => {
    const base = { kind: "range" as const, inSec: 0, outSec: 2 };
    expect(isInsertPick({ ...base, mode: "insert", fit: "fit" })).toBe(true);
    expect(isInsertPick({ ...base, mode: "insert" } as MediaRangePick)).toBe(false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(isInsertPick({ ...base, mode: "insert", fit: "zoom" } as any)).toBe(false);
    expect(isInsertPick({ ...base, mode: "layer", fit: "fit" })).toBe(false);
    expect(isInsertPick(undefined)).toBe(false);
    expect(isInsertPick({ kind: "whole" })).toBe(false);
  });
});

describe("loud cancels", () => {
  const loud = async (answer: unknown, mode?: "layer" | "insert") => {
    events = [];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    bridge(answer);
    const pick = await pickMediaRange({ url: URL_MP4, ...(mode ? { mode } : {}) });
    const logged = err.mock.calls.length;
    err.mockRestore();
    return { pick, logged };
  };

  it("an insert with no fit, or a fit that is not fit/fill/blur, is a cancel: logged, one failed event", async () => {
    enableInsert();
    for (const answer of [
      { inSec: 0, outSec: 3, mode: "insert" },
      { inSec: 0, outSec: 3, mode: "insert", fit: "zoom" },
      { inSec: 0, outSec: 3, mode: "insert", fit: null },
      { inSec: 0, outSec: 3, mode: "insert", fit: "FIT" },
    ]) {
      const { pick, logged } = await loud(answer, "layer");
      expect(pick).toEqual({ kind: "cancel" });
      expect(logged).toBe(1);
      expect(events).toEqual(["failed"]);
    }
  });

  it("switch on: an insert this add did not offer (no hint sent) is a cancel", async () => {
    // The file cannot be inserted, or the path never offers it, so no hint went over.
    enableInsert();
    const unoffered = await loud({ inSec: 0, outSec: 3, mode: "insert", fit: "fit" });
    expect(unoffered.pick).toEqual({ kind: "cancel" });
    expect(unoffered.logged).toBe(1);
    expect(events).toEqual(["failed"]);
  });
});

describe("Ruling R24: the switch decides how much of the answer is read", () => {
  const quiet = async (answer: unknown, mode?: "layer" | "insert") => {
    events = [];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    bridge(answer);
    const pick = await pickMediaRange({ url: URL_MP4, ...(mode ? { mode } : {}) });
    const logged = err.mock.calls.length;
    err.mockRestore();
    return { pick, logged };
  };

  it("switch off: only inSec and outSec are judged; any mode (insert too), fit or volume is ignored", async () => {
    for (const extra of [
      { mode: null, fit: "fill", volume: 0.5 },
      { mode: "insert", fit: "fill", volume: 0.5 },
      { mode: "insert" },
      { mode: "layer", fit: "zoom" },
      { mode: "", volume: "loud" },
      { mode: "Layer" },
      { mode: "replace", fit: "blur" },
    ]) {
      for (const hint of [undefined, "layer", "insert"] as const) {
        const { pick, logged } = await quiet({ inSec: 2, outSec: 7, ...extra }, hint);
        expect(pick).toStrictEqual({ kind: "range", inSec: 2, outSec: 7 });
        expect(isInsertPick(pick)).toBe(false);
        expect(rangeOfPick(pick)).toStrictEqual({ inSec: 2, outSec: 7 });
        expect(logged).toBe(0);
        expect(events).toEqual([]);
      }
    }
  });

  it("switch on: a mode that is not layer or insert (null, '', 'Layer', 'replace') counts as missing: a layer", async () => {
    enableInsert();
    for (const mode of [null, "", "Layer", "replace", 1]) {
      const { pick, logged } = await quiet({ inSec: 1, outSec: 4, mode, fit: "fill", volume: 0.5 }, "layer");
      expect(pick).toStrictEqual({ kind: "range", inSec: 1, outSec: 4, fit: "fill", volume: 0.5 });
      expect(isInsertPick(pick)).toBe(false);
      expect(logged).toBe(0);
      expect(events).toEqual([]);
    }
  });

  it("today's refusals still hold with the new fields present, switch off or on", async () => {
    for (const on of [false, true]) {
      win[INSERT_CLIP_ENABLED_FLAG] = on;
      for (const answer of [
        { inSec: 5, outSec: 5, mode: "insert", fit: "fit" },
        { inSec: -1, outSec: 3, mode: "layer" },
        { inSec: 0, outSec: Number.NaN, mode: "insert", fit: "fill" },
      ]) {
        const { pick, logged } = await quiet(answer, "layer");
        expect(pick).toEqual({ kind: "cancel" });
        expect(logged).toBe(1);
        expect(events).toEqual(["failed"]);
      }
    }
  });
});
