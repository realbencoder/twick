/**
 * Insert a clip into the video, Task B3: an insert pick builds a flagged VideoElement, probes it and
 * ripples it into the main track at the playhead (rippleInsertAt), one undo entry. These run the
 * real builder and the real engine (the timeline DIST); only the browser probe is stubbed.
 *
 * Binding notes covered here: only MP4, MOV or WebM is ever offered or inserted (content type,
 * else the url's extension); an insert's src is the stored media url a layer gets, never blob: or a
 * signed link; props.fileDuration is set from the probe on every insert. With the switch off every
 * layer add builds exactly the element it built before.
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers insert-clip
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CaptionElement,
  ElementSerializer,
  INSERTED_CLIP_KEY,
  TimelineEditor,
  Track,
  TrackElement,
  VideoElement,
  isInsertedClip,
} from "@twick/timeline";
import {
  INSERT_CLIP_ENABLED_FLAG,
  PICK_MEDIA_RANGE_BRIDGE,
  applyMediaRange,
  pickMediaRange,
  rangeOfPick,
  type PickedMediaRange,
} from "./media-range";
import {
  INSERT_CLIP_REFUSED_EVENT,
  addInsertedClip,
  buildInsertedClipElement,
  clampInsertVolume,
  contentTypeOf,
  insertClipElement,
  insertClipMessage,
  insertLandingAtPlayhead,
  insertOfferFor,
  isInsertableFormat,
  isStoredMediaUrl,
} from "./insert-clip";
import { isInsertPick } from "./media-range";
import { addDroppedUpload, createElementFromDrop } from "../hooks/use-timeline-drop";

const CANVAS = { width: 1080, height: 1920 };
const REC_SRC = "https://cdn.example.com/media/org-1/recording.mp4";
const CLIP = "https://cdn.example.com/media/org-1/0193abcd_clip.mp4";
const FILE_SECONDS = 12;

type W = EventTarget & Record<string, unknown>;
let win: W;
let events: Array<{ type: string; detail?: unknown }>;
let probeSeconds: number;
let probeFails: boolean;

beforeEach(() => {
  win = new EventTarget() as W;
  events = [];
  for (const type of ["twick-media-add-failed", INSERT_CLIP_REFUSED_EVENT]) {
    win.addEventListener(type, (e) => events.push({ type, detail: (e as CustomEvent).detail }));
  }
  vi.stubGlobal("window", win);
  probeSeconds = FILE_SECONDS;
  probeFails = false;
  // The browser probe (getVideoMeta needs a <video>). Mirrors updateVideoMeta: it sets the length,
  // and with updateFrame (the default) it overwrites frame.size with the contain-fit size, so a
  // builder that let the probe touch the frame would fail the full-canvas checks below.
  vi.spyOn(VideoElement.prototype, "updateVideoMeta").mockImplementation(async function (
    this: VideoElement,
    updateFrame: boolean = true
  ) {
    if (probeFails) throw new Error("the file did not load");
    if (updateFrame) this.setFrame({ ...(this.getFrame() ?? {}), size: [607.5, 1080] });
    this.setMediaDuration(probeSeconds);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const enableInsert = () => {
  win[INSERT_CLIP_ENABLED_FLAG] = true;
};

const refusals = () =>
  events.filter((e) => e.type === INSERT_CLIP_REFUSED_EVENT).map((e) => (e.detail as { reason: string }).reason);
const failures = () => events.filter((e) => e.type === "twick-media-add-failed").length;

const insertPick = (over: Partial<PickedMediaRange> = {}): PickedMediaRange => ({
  inSec: 2,
  outSec: 5,
  mode: "insert",
  fit: "fill",
  volume: 0.6,
  ...over,
});

/** The element's saved form without its random id. */
const json = (el: TrackElement) => {
  const j = el.accept(new ElementSerializer()) as Record<string, unknown>;
  delete j.id;
  return j;
};

describe("which files can be inserted", () => {
  it("the content type decides when it names a video type", () => {
    expect(isInsertableFormat("https://x/a", "video/mp4")).toBe(true);
    expect(isInsertableFormat("https://x/a", "video/quicktime")).toBe(true);
    expect(isInsertableFormat("https://x/a", "video/webm")).toBe(true);
    expect(isInsertableFormat("https://x/a", "VIDEO/MP4; codecs=avc1")).toBe(true);
    // A specific type that is not one of the three wins over a hopeful extension.
    expect(isInsertableFormat("https://x/a.mp4", "video/x-matroska")).toBe(false);
    expect(isInsertableFormat("https://x/a.mov", "video/x-msvideo")).toBe(false);
  });

  it("no content type (or a vague one) falls back to the url's extension", () => {
    for (const ct of [undefined, "", "video/*", "application/octet-stream"]) {
      expect(isInsertableFormat("https://cdn/x/clip.mp4", ct)).toBe(true);
      expect(isInsertableFormat("https://cdn/x/IMG_0001.MOV", ct)).toBe(true);
      expect(isInsertableFormat("https://cdn/x/screen.webm?v=2#t=1", ct)).toBe(true);
      expect(isInsertableFormat("https://cdn/x/clip.mkv", ct)).toBe(false);
      expect(isInsertableFormat("https://cdn/x/clip.avi", ct)).toBe(false);
      expect(isInsertableFormat("https://cdn/x/clip.m4v", ct)).toBe(false);
      expect(isInsertableFormat("https://cdn/x/clip", ct)).toBe(false);
      expect(isInsertableFormat("https://cdn/x.mp4/clip", ct)).toBe(false);
      expect(isInsertableFormat("blob:https://app/1234-5678", ct)).toBe(false);
    }
  });

  it("only a stored https url counts: never http:, blob:, data: or file:", () => {
    expect(isStoredMediaUrl(CLIP)).toBe(true);
    expect(isStoredMediaUrl(`${CLIP}?v=2`)).toBe(true);
    expect(isStoredMediaUrl("http://localhost:3000/media/org-1/a.mp4")).toBe(false);
    expect(isStoredMediaUrl("http://cdn.example.com/media/org-1/a.mp4")).toBe(false);
    expect(isStoredMediaUrl("blob:https://app.example.com/0f1e2d3c")).toBe(false);
    expect(isStoredMediaUrl("data:video/mp4;base64,AAAA")).toBe(false);
    expect(isStoredMediaUrl("file:///Users/me/clip.mp4")).toBe(false);
    expect(isStoredMediaUrl("not a url")).toBe(false);
  });

  it("never a signed link: S3 SigV4, S3 SigV2 or CloudFront, each key on its own too", () => {
    const S3 = "https://bucket.s3.amazonaws.com/media/org-1/a.mp4";
    const CF = "https://d111.cloudfront.net/media/org-1/a.mp4";
    // The three query forms as they come.
    expect(isStoredMediaUrl(`${S3}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=k&X-Amz-Signature=abc`)).toBe(false);
    expect(isStoredMediaUrl(`${S3}?AWSAccessKeyId=AKIA&Expires=1700000000&Signature=abc`)).toBe(false);
    expect(isStoredMediaUrl(`${CF}?Expires=1700000000&Signature=abc&Key-Pair-Id=K2`)).toBe(false);
    expect(isStoredMediaUrl(`${CF}?Policy=eyJ&Signature=abc&Key-Pair-Id=K2`)).toBe(false);
    // Each marking key alone, in any case, is enough.
    for (const key of [
      "X-Amz-Signature",
      "x-amz-credential",
      "AWSAccessKeyId",
      "Signature",
      "signature",
      "Key-Pair-Id",
      "Policy",
    ]) {
      expect(isStoredMediaUrl(`${CF}?${key}=x`)).toBe(false);
    }
    // A query that marks nothing is fine.
    expect(isStoredMediaUrl(`${CF}?Expires=1700000000&t=1`)).toBe(true);
  });

  it("contentTypeOf reads a MIME type from the item's metadata only", () => {
    expect(contentTypeOf({ metadata: { type: "video/mp4" } })).toBe("video/mp4");
    expect(contentTypeOf({ metadata: { contentType: "video/webm" } })).toBe("video/webm");
    expect(contentTypeOf({ metadata: { mimeType: "video/quicktime" } })).toBe("video/quicktime");
    expect(contentTypeOf({ metadata: { name: "a.mp4", source: "library" } })).toBeUndefined();
    expect(contentTypeOf({ metadata: { type: "video" } })).toBeUndefined();
    expect(contentTypeOf({})).toBeUndefined();
  });
});

describe("the hint (insert is offered)", () => {
  it("never with the switch off", () => {
    expect(insertOfferFor({ url: CLIP }).mode).toBeUndefined();
    expect(insertOfferFor({ url: CLIP }, "insert").mode).toBeUndefined();
    win[INSERT_CLIP_ENABLED_FLAG] = "true";
    expect(insertOfferFor({ url: CLIP }).mode).toBeUndefined();
  });

  it("switch on: an MP4/MOV/WebM stored file gets the hint; anything else gets none", () => {
    enableInsert();
    expect(insertOfferFor({ url: CLIP }).mode).toBe("layer");
    expect(insertOfferFor({ url: CLIP }, "insert").mode).toBe("insert");
    expect(insertOfferFor({ url: "https://cdn/x/noext", contentType: "video/mp4" }).mode).toBe("layer");
    expect(insertOfferFor({ url: "https://cdn/x/clip.mkv" }).mode).toBeUndefined();
    expect(insertOfferFor({ url: CLIP, contentType: "video/x-matroska" }).mode).toBeUndefined();
    expect(insertOfferFor({ url: "blob:https://app/abc", contentType: "video/mp4" }).mode).toBeUndefined();
    expect(insertOfferFor({ url: `${CLIP}?X-Amz-Signature=abc` }).mode).toBeUndefined();
  });
});

describe("buildInsertedClipElement", () => {
  it("builds a flagged, full-canvas element for the picked part with the fit and the volume", () => {
    enableInsert();
    const el = buildInsertedClipElement({ url: CLIP }, insertPick(), CANVAS)!;
    expect(el).toBeInstanceOf(VideoElement);
    expect(isInsertedClip(el)).toBe(true);
    expect(el.getProps()).toStrictEqual({
      src: CLIP,
      playbackRate: 1,
      time: 2,
      mediaFilter: "none",
      volume: 0.6,
      [INSERTED_CLIP_KEY]: true,
      fit: "fill",
    });
    expect(el.getStart()).toBe(0);
    expect(el.getEnd()).toBe(3);
    expect(el.getFrame()).toStrictEqual({ x: 0, y: 0, size: [1080, 1920] });
    expect(events).toEqual([]);
  });

  it("the volume is clamped into [0, 1]; missing or not a number is 1", () => {
    enableInsert();
    const vol = (volume: unknown) =>
      buildInsertedClipElement({ url: CLIP }, insertPick({ volume: volume as number }), CANVAS)!.getVolume();
    expect(vol(1.7)).toBe(1);
    expect(vol(-0.2)).toBe(0);
    expect(vol(0.42)).toBe(0.42);
    expect(vol(0)).toBe(0);
    expect(vol(undefined)).toBe(1);
    expect(vol(Number.NaN)).toBe(1);
    expect(vol(Number.POSITIVE_INFINITY)).toBe(1);
    expect(vol("0.5")).toBe(1);
    expect(clampInsertVolume(0.25)).toBe(0.25);
  });

  it("a file that is not MP4, MOV or WebM is refused with a logged reason, and nothing is built", () => {
    enableInsert();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(buildInsertedClipElement({ url: "https://cdn/x/clip.mkv" }, insertPick(), CANVAS)).toBeNull();
    expect(buildInsertedClipElement({ url: CLIP, contentType: "video/x-msvideo" }, insertPick(), CANVAS)).toBeNull();
    expect(refusals()).toEqual(["format", "format"]);
    expect(warn).toHaveBeenCalledTimes(2);
    const detail = events[0].detail as { reason: string; message: string };
    expect(detail.message).toBe(insertClipMessage("format"));
    expect(detail.message).toMatch(/MP4, MOV or WebM/);
    expect(failures()).toBe(0);
  });

  it("a blob: or signed src is refused with a plain message, never stored", () => {
    enableInsert();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      buildInsertedClipElement({ url: "blob:https://app.example.com/0f1e", contentType: "video/mp4" }, insertPick(), CANVAS)
    ).toBeNull();
    expect(buildInsertedClipElement({ url: `${CLIP}?X-Amz-Signature=abc` }, insertPick(), CANVAS)).toBeNull();
    expect(refusals()).toEqual(["not-stored", "not-stored"]);
    expect((events[0].detail as { message: string }).message).toBe(insertClipMessage("not-stored"));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("switch off: nothing is built (refused as disabled)", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(buildInsertedClipElement({ url: CLIP }, insertPick(), CANVAS)).toBeNull();
    expect(refusals()).toEqual(["disabled"]);
  });

  it("a pick that is not an insert with a real fit is a loud failure", () => {
    enableInsert();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(buildInsertedClipElement({ url: CLIP }, insertPick({ fit: undefined }), CANVAS)).toBeNull();
    expect(buildInsertedClipElement({ url: CLIP }, insertPick({ mode: "layer" }), CANVAS)).toBeNull();
    expect(failures()).toBe(2);
    expect(err).toHaveBeenCalledTimes(2);
    expect(refusals()).toEqual([]);
  });

  it("every user-facing message is plain: no em dash, no 'AI'", () => {
    for (const reason of ["format", "not-stored", "main-locked", "no-main-track", "too-short", "disabled"] as const) {
      const m = insertClipMessage(reason);
      expect(m.length).toBeGreaterThan(10);
      expect(m).not.toMatch(/—|–|\bAI\b/);
    }
  });
});

// ---- the engine half: probe, fileDuration, rippleInsertAt ----

class TestEditor extends TimelineEditor {
  seed(tracks: Track[]): void {
    this.setTimelineData({ tracks, updatePlayerData: false });
  }
}

function makeEditor(contextId: string) {
  const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
  const history = { snapshots: 0 };
  const ctx = {
    contextId,
    setTotalDuration: () => {},
    setPresent: (_data: unknown) => {
      history.snapshots++;
      clone(_data);
    },
    handleUndo: () => null,
    handleRedo: () => null,
    handleResetHistory: () => {},
    updateChangeLog: () => {},
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { editor: new TestEditor(ctx as any), history };
}

function video(src: string, s: number, e: number, time: number): VideoElement {
  const el = new VideoElement(src, CANVAS);
  el.setStart(s);
  el.setEnd(e);
  el.setStartAt(time);
  return el;
}

function track(name: string, type: string, els: TrackElement[]): Track {
  const t = new Track(name, type);
  const friend = t.createFriend();
  for (const el of els) friend.addElement(el, true);
  return t;
}

const r = (n: number) => Math.round(n * 1000) / 1000;
const mainOf = (editor: TimelineEditor) =>
  editor.getTimelineData()!.tracks.find((t) => t.getName() === "Video")!;
const media = (editor: TimelineEditor, name: string) =>
  editor
    .getTimelineData()!
    .tracks.find((t) => t.getName() === name)!
    .getElements()
    .map((el) => [r(el.getStart()), r(el.getEnd()), r((el.getProps()?.time ?? 0) as number)]);
const snapshot = (editor: TimelineEditor) =>
  JSON.parse(JSON.stringify(editor.getTimelineData()!.tracks.map((t) => t.serialize())));

function seeded(contextId: string, opts: { mainLocked?: boolean; noMain?: boolean } = {}) {
  const made = makeEditor(contextId);
  const cap = new CaptionElement("one two three four", 3, 5);
  const main = track("Video", "video", [video(REC_SRC, 0, 10, 0)]);
  if (opts.mainLocked) main.setProps({ ...main.getProps(), locked: true });
  made.editor.seed([
    track("Subtitles", "caption", [cap]),
    track("Overlay", "video", [video("https://cdn.example.com/media/org-1/broll.mp4", 3, 7, 1)]),
    ...(opts.noMain ? [] : [main]),
  ]);
  made.history.snapshots = 0;
  return made;
}

describe("addInsertedClip: probe, fileDuration, rippleInsertAt at the playhead", () => {
  it("inserts the picked part at the time given, with fileDuration from the probe, in ONE undo entry", async () => {
    enableInsert();
    const { editor, history } = seeded("b3-insert-1");
    const outcome = await addInsertedClip(editor, { url: CLIP }, insertPick(), CANVAS, 4);
    expect(outcome.inserted).toBe(true);
    if (!outcome.inserted) return;
    expect(outcome.at).toBe(4);
    expect(media(editor, "Video")).toEqual([
      [0, 4, 0],
      [4, 7, 2],
      [7, 13, 4],
    ]);
    // Every other track rippled later by the clip's length.
    expect(media(editor, "Overlay")).toEqual([
      [3, 4, 1],
      [7, 10, 2],
    ]);
    const placed = mainOf(editor).getElements()[1] as VideoElement;
    expect(placed).toBe(outcome.element);
    expect(isInsertedClip(placed)).toBe(true);
    expect(placed.getProps()).toMatchObject({
      src: CLIP,
      [INSERTED_CLIP_KEY]: true,
      fit: "fill",
      volume: 0.6,
      time: 2,
      fileDuration: FILE_SECONDS,
    });
    // The probe never resized it: an insert fills the canvas and props.fit says how.
    expect(placed.getFrame()).toStrictEqual({ x: 0, y: 0, size: [1080, 1920] });
    expect(history.snapshots).toBe(1);
    expect(events).toEqual([]);
  });

  it("fileDuration is saved in props, so it survives a save and reload", async () => {
    enableInsert();
    const { editor } = seeded("b3-insert-reload");
    await addInsertedClip(editor, { url: CLIP }, insertPick(), CANVAS, 4);
    const saved = snapshot(editor).find((t: { name: string }) => t.name === "Video");
    expect(saved.elements[1].props.fileDuration).toBe(FILE_SECONDS);
    expect(saved.elements[1].props[INSERTED_CLIP_KEY]).toBe(true);
  });

  it("a picked part running past the file is cut to the file, as a layer is", async () => {
    enableInsert();
    probeSeconds = 4;
    const { editor } = seeded("b3-insert-cut");
    const outcome = await addInsertedClip(editor, { url: CLIP }, insertPick({ inSec: 2, outSec: 7 }), CANVAS, 4);
    expect(outcome.inserted).toBe(true);
    expect(media(editor, "Video")).toEqual([
      [0, 4, 0],
      [4, 6, 2],
      [6, 12, 4],
    ]);
  });

  it("an unknown file length (a probe answering Infinity) still inserts, with no fileDuration", async () => {
    enableInsert();
    probeSeconds = Number.POSITIVE_INFINITY;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { editor } = seeded("b3-insert-inf");
    const outcome = await addInsertedClip(editor, { url: CLIP }, insertPick(), CANVAS, 4);
    expect(outcome.inserted).toBe(true);
    const placed = mainOf(editor).getElements()[1];
    expect(placed.getProps()?.fileDuration).toBeUndefined();
    expect(placed.getEnd() - placed.getStart()).toBeCloseTo(3, 6);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a locked video track is refused with words; nothing changes and no undo entry is written", async () => {
    enableInsert();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { editor, history } = seeded("b3-insert-locked", { mainLocked: true });
    const before = snapshot(editor);
    const outcome = await addInsertedClip(editor, { url: CLIP }, insertPick(), CANVAS, 4);
    expect(outcome).toEqual({ inserted: false, failed: false });
    expect(refusals()).toEqual(["main-locked"]);
    expect(snapshot(editor)).toEqual(before);
    expect(history.snapshots).toBe(0);
    expect(warn).toHaveBeenCalled();
    // Refused before the probe: no file is fetched for an insert that cannot land.
    expect(VideoElement.prototype.updateVideoMeta).not.toHaveBeenCalled();
  });

  it("the video track locked while the clip loads: refused with words (read again after the probe)", async () => {
    enableInsert();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { editor, history } = seeded("b3-insert-locked-late");
    const probe = VideoElement.prototype.updateVideoMeta as unknown as ReturnType<typeof vi.fn>;
    const realProbe = probe.getMockImplementation()!;
    probe.mockImplementation(async function (this: VideoElement, updateFrame?: boolean) {
      const main = mainOf(editor);
      main.setProps({ ...main.getProps(), locked: true });
      return realProbe.call(this, updateFrame);
    });
    const outcome = await addInsertedClip(editor, { url: CLIP }, insertPick(), CANVAS, 4);
    expect(outcome).toEqual({ inserted: false, failed: false });
    expect(refusals()).toEqual(["main-locked"]);
    expect(failures()).toBe(0);
    expect(err).not.toHaveBeenCalled();
    expect(history.snapshots).toBe(0);
  });

  it("no video track is refused with words", async () => {
    enableInsert();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { editor, history } = seeded("b3-insert-nomain", { noMain: true });
    const outcome = await addInsertedClip(editor, { url: CLIP }, insertPick(), CANVAS, 4);
    expect(outcome).toEqual({ inserted: false, failed: false });
    expect(refusals()).toEqual(["no-main-track"]);
    expect(history.snapshots).toBe(0);
  });

  it("a file that fails to load is a loud failure; nothing changes", async () => {
    enableInsert();
    probeFails = true;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { editor, history } = seeded("b3-insert-probe-fail");
    const before = snapshot(editor);
    const outcome = await addInsertedClip(editor, { url: CLIP }, insertPick(), CANVAS, 4);
    expect(outcome).toEqual({ inserted: false, failed: true });
    expect(failures()).toBe(1);
    expect(err).toHaveBeenCalled();
    expect(snapshot(editor)).toEqual(before);
    expect(history.snapshots).toBe(0);
  });

  it("less than one frame of the file left after the in-point is refused as too short", async () => {
    enableInsert();
    probeSeconds = 2.01;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { editor, history } = seeded("b3-insert-short");
    const outcome = await addInsertedClip(editor, { url: CLIP }, insertPick({ inSec: 2, outSec: 5 }), CANVAS, 4);
    expect(outcome).toEqual({ inserted: false, failed: false });
    expect(refusals()).toEqual(["too-short"]);
    expect(history.snapshots).toBe(0);
  });

  it("the switch turned off before the insert lands: refused, nothing changes", async () => {
    enableInsert();
    const el = buildInsertedClipElement({ url: CLIP }, insertPick(), CANVAS)!;
    win[INSERT_CLIP_ENABLED_FLAG] = false;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { editor, history } = seeded("b3-insert-off");
    const outcome = await insertClipElement(editor, el, 4);
    expect(outcome).toEqual({ inserted: false, failed: false });
    expect(refusals()).toEqual(["disabled"]);
    expect(history.snapshots).toBe(0);
  });

  it("insertClipElement refuses an element that is not flagged as an insert (loud)", async () => {
    enableInsert();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { editor, history } = seeded("b3-insert-unflagged");
    const outcome = await insertClipElement(editor, video(CLIP, 0, 3, 2), 4);
    expect(outcome).toEqual({ inserted: false, failed: true });
    expect(failures()).toBe(1);
    expect(err).toHaveBeenCalled();
    expect(history.snapshots).toBe(0);
    expect(VideoElement.prototype.updateVideoMeta).not.toHaveBeenCalled();
  });

  it("insertClipElement checks the src again: a flagged clip on a blob:, http: or signed url is refused, never stored", async () => {
    enableInsert();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { editor, history } = seeded("b3-insert-src-recheck");
    const before = snapshot(editor);
    for (const src of [
      "blob:https://app.example.com/0f1e",
      "http://cdn.example.com/media/org-1/clip.mp4",
      `${CLIP}?Expires=1&Signature=abc&Key-Pair-Id=K2`,
    ]) {
      const flagged = video(src, 0, 3, 2);
      flagged.setProps({ ...flagged.getProps(), [INSERTED_CLIP_KEY]: true, fit: "fit", volume: 1 });
      const outcome = await insertClipElement(editor, flagged, 4);
      expect(outcome).toEqual({ inserted: false, failed: false });
    }
    expect(refusals()).toEqual(["not-stored", "not-stored", "not-stored"]);
    expect(snapshot(editor)).toEqual(before);
    expect(history.snapshots).toBe(0);
    expect(VideoElement.prototype.updateVideoMeta).not.toHaveBeenCalled();
  });

  it("the outcome says where the clip actually landed (a time a hair from a cut snaps to it)", async () => {
    enableInsert();
    const { editor } = seeded("b3-insert-snap");
    // 9.99 s is under one frame from the recording's end at 10 s, so rippleInsertAt puts it at 10.
    const outcome = await addInsertedClip(editor, { url: CLIP }, insertPick(), CANVAS, 9.99);
    expect(outcome.inserted).toBe(true);
    if (!outcome.inserted) return;
    expect(outcome.at).toBe(10);
    expect(outcome.element.getStart()).toBe(10);
  });

  it("an engine that throws is a loud failure, never a rejection", async () => {
    enableInsert();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { editor, history } = seeded("b3-insert-throws");
    vi.spyOn(editor, "rippleInsertAt").mockImplementation(() => {
      throw new Error("engine broke");
    });
    const outcome = await addInsertedClip(editor, { url: CLIP }, insertPick(), CANVAS, 4);
    expect(outcome).toEqual({ inserted: false, failed: true });
    expect(failures()).toBe(1);
    expect(err).toHaveBeenCalled();
    expect(history.snapshots).toBe(0);
  });
});

describe("addDroppedUpload (OS file drops) carries the hint and the insert pick", () => {
  it("with a hint, the picker gets it and add() gets the whole insert pick", async () => {
    enableInsert();
    const bridge = vi.fn(async () => ({ inSec: 1, outSec: 4, mode: "insert", fit: "blur", volume: 0.3 }));
    win[PICK_MEDIA_RANGE_BRIDGE] = bridge;
    const adds: unknown[] = [];
    await addDroppedUpload(
      { type: "video", url: CLIP, name: "clip.mp4" },
      async (range) => {
        adds.push(range);
      },
      "layer"
    );
    expect(bridge.mock.calls[0]).toEqual([{ url: CLIP, name: "clip.mp4", mode: "layer" }]);
    expect(adds).toStrictEqual([{ inSec: 1, outSec: 4, mode: "insert", fit: "blur", volume: 0.3 }]);
  });

  it("switch off: the request is today's, even with a hint, and an insert answer lands as today's layer range (R24)", async () => {
    const bridge = vi.fn(async () => ({ inSec: 1, outSec: 4, mode: "insert", fit: "blur" }));
    win[PICK_MEDIA_RANGE_BRIDGE] = bridge;
    const adds: unknown[] = [];
    await addDroppedUpload(
      { type: "video", url: CLIP, name: "clip.mp4" },
      async (range) => {
        adds.push(range);
      },
      "layer"
    );
    expect(bridge.mock.calls[0]).toEqual([{ url: CLIP, name: "clip.mp4" }]);
    expect(adds).toStrictEqual([{ inSec: 1, outSec: 4 }]);
    expect(events).toEqual([]);
  });

  it("switch on but no hint (a path that does not offer insert): an insert answer adds nothing", async () => {
    enableInsert();
    const bridge = vi.fn(async () => ({ inSec: 1, outSec: 4, mode: "insert", fit: "blur" }));
    win[PICK_MEDIA_RANGE_BRIDGE] = bridge;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const adds: unknown[] = [];
    await addDroppedUpload({ type: "video", url: CLIP, name: "clip.mp4" }, async (range) => {
      adds.push(range);
    });
    expect(bridge.mock.calls[0]).toEqual([{ url: CLIP, name: "clip.mp4" }]);
    expect(adds).toEqual([]);
    expect(err).toHaveBeenCalledTimes(1);
  });
});

describe("switch off: a layer add builds exactly today's element", () => {
  /** Today's two builders, verbatim: the drop paths' createElementFromDrop and the panel's addNewElement. */
  const todayDrop = (url: string, range?: { inSec: number; outSec: number }) => {
    const el = new VideoElement(url, CANVAS);
    el.setVolume(0);
    if (range) applyMediaRange(el, range);
    return el;
  };
  const todayPanel = (url: string, range?: { inSec: number; outSec: number }) => {
    const el = new VideoElement(url, CANVAS);
    el.setProps({ ...el.getProps(), volume: 0 });
    if (range) applyMediaRange(el, range);
    return el;
  };

  it("a picked part and a whole clip, deep-equal to before", async () => {
    win[PICK_MEDIA_RANGE_BRIDGE] = vi.fn(async () => ({ inSec: 2, outSec: 7 }));
    const pick = await pickMediaRange({ url: CLIP, ...insertOfferFor({ url: CLIP }) });
    const range = rangeOfPick(pick);
    expect(json(createElementFromDrop("video", CLIP, CANVAS, range))).toStrictEqual(json(todayDrop(CLIP, { inSec: 2, outSec: 7 })));
    expect(json(createElementFromDrop("video", CLIP, CANVAS, range))).toStrictEqual(json(todayPanel(CLIP, { inSec: 2, outSec: 7 })));
    expect(json(createElementFromDrop("video", CLIP, CANVAS, undefined))).toStrictEqual(json(todayDrop(CLIP)));
    expect(events).toEqual([]);
  });

  it("switch on, a Play on top pick (mode layer) is still today's element", async () => {
    enableInsert();
    win[PICK_MEDIA_RANGE_BRIDGE] = vi.fn(async () => ({ inSec: 2, outSec: 7, mode: "layer" }));
    const pick = await pickMediaRange({ url: CLIP, ...insertOfferFor({ url: CLIP }) });
    expect(json(createElementFromDrop("video", CLIP, CANVAS, rangeOfPick(pick)))).toStrictEqual(
      json(todayDrop(CLIP, { inSec: 2, outSec: 7 }))
    );
  });

  it("R24, switch off: an answer with mode null or mode insert (fit, volume) is today's layer element", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const answer of [
      { inSec: 2, outSec: 7, mode: null, fit: "fill", volume: 0.5 },
      { inSec: 2, outSec: 7, mode: "insert", fit: "fill", volume: 0.5 },
      { inSec: 2, outSec: 7, mode: "insert" },
    ]) {
      for (const hint of [undefined, "layer", "insert"] as const) {
        win[PICK_MEDIA_RANGE_BRIDGE] = vi.fn(async () => answer);
        const pick = await pickMediaRange({ url: CLIP, ...(hint ? { mode: hint } : {}) });
        // The panel's own test (useMediaPanel): never an insert, so it builds the layer.
        expect(isInsertPick(pick)).toBe(false);
        expect(json(createElementFromDrop("video", CLIP, CANVAS, rangeOfPick(pick)))).toStrictEqual(
          json(todayDrop(CLIP, { inSec: 2, outSec: 7 }))
        );
        expect(json(createElementFromDrop("video", CLIP, CANVAS, rangeOfPick(pick)))).toStrictEqual(
          json(todayPanel(CLIP, { inSec: 2, outSec: 7 }))
        );
      }
    }
    expect(events).toEqual([]);
    expect(err).not.toHaveBeenCalled();
  });

  it("R24, switch on: an unknown mode is a layer, and builds today's layer element", async () => {
    enableInsert();
    for (const mode of [null, "", "Layer", "replace"]) {
      win[PICK_MEDIA_RANGE_BRIDGE] = vi.fn(async () => ({ inSec: 2, outSec: 7, mode, fit: "fill", volume: 0.5 }));
      const pick = await pickMediaRange({ url: CLIP, ...insertOfferFor({ url: CLIP }) });
      expect(isInsertPick(pick)).toBe(false);
      expect(json(createElementFromDrop("video", CLIP, CANVAS, rangeOfPick(pick)))).toStrictEqual(
        json(todayDrop(CLIP, { inSec: 2, outSec: 7 }))
      );
    }
    expect(events).toEqual([]);
  });

  it("R24, switch on: an insert answer the request never offered is a cancel", async () => {
    enableInsert();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    win[PICK_MEDIA_RANGE_BRIDGE] = vi.fn(async () => ({ inSec: 2, outSec: 7, mode: "insert", fit: "fill" }));
    // A file that cannot be inserted gets no hint.
    const pick = await pickMediaRange({ url: CLIP, ...insertOfferFor({ url: "https://cdn/x/clip.mkv" }) });
    expect(pick).toEqual({ kind: "cancel" });
    expect(failures()).toBe(1);
    expect(err).toHaveBeenCalledTimes(1);
  });
});

describe("R23: a file that cannot be inserted says why (insertBlocked), never with the hint", () => {
  it("insertOfferFor: switch off, nothing at all", () => {
    expect(insertOfferFor({ url: CLIP })).toStrictEqual({});
    expect(insertOfferFor({ url: "https://cdn/x/clip.mkv" }, "insert")).toStrictEqual({});
    expect(insertOfferFor({ url: "blob:https://app/abc" })).toStrictEqual({});
    win[INSERT_CLIP_ENABLED_FLAG] = "true";
    expect(insertOfferFor({ url: "https://cdn/x/clip.mkv" })).toStrictEqual({});
  });

  it("insertOfferFor, switch on: an eligible file still gets the hint, as before", () => {
    enableInsert();
    expect(insertOfferFor({ url: CLIP })).toStrictEqual({ mode: "layer" });
    expect(insertOfferFor({ url: CLIP }, "insert")).toStrictEqual({ mode: "insert" });
    expect(insertOfferFor({ url: "https://cdn/x/noext", contentType: "video/webm" })).toStrictEqual({ mode: "layer" });
  });

  it("insertOfferFor, switch on: the format reason (not MP4, MOV or WebM)", () => {
    enableInsert();
    expect(insertOfferFor({ url: "https://cdn/x/clip.mkv" })).toStrictEqual({ insertBlocked: "format" });
    expect(insertOfferFor({ url: CLIP, contentType: "video/x-msvideo" }, "insert")).toStrictEqual({
      insertBlocked: "format",
    });
  });

  it("insertOfferFor, switch on: the source reason (blob:, http:, a signed link)", () => {
    enableInsert();
    expect(insertOfferFor({ url: "blob:https://app/abc", contentType: "video/mp4" })).toStrictEqual({
      insertBlocked: "source",
    });
    expect(insertOfferFor({ url: "http://cdn.example.com/media/o/a.mp4" })).toStrictEqual({ insertBlocked: "source" });
    expect(insertOfferFor({ url: `${CLIP}?X-Amz-Signature=abc` }, "insert")).toStrictEqual({ insertBlocked: "source" });
    // Both wrong: the source is named (the builder checks it first, so the two agree).
    expect(insertOfferFor({ url: "blob:https://app/clip.mkv" })).toStrictEqual({ insertBlocked: "source" });
  });

  it("pickMediaRange: switch on, the reason goes over instead of the hint", async () => {
    enableInsert();
    const bridge = vi.fn(async () => null);
    win[PICK_MEDIA_RANGE_BRIDGE] = bridge;
    await pickMediaRange({ url: CLIP, name: "clip.mkv", insertBlocked: "format" });
    await pickMediaRange({ url: CLIP, insertBlocked: "source" });
    await pickMediaRange({ url: CLIP, mode: "layer" });
    expect(bridge.mock.calls).toEqual([
      [{ url: CLIP, name: "clip.mkv", insertBlocked: "format" }],
      [{ url: CLIP, insertBlocked: "source" }],
      [{ url: CLIP, mode: "layer" }],
    ]);
  });

  it("pickMediaRange: never both; a reason wins over a hint handed with it, and an insert answer is then a cancel", async () => {
    enableInsert();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const bridge = vi.fn(async () => ({ inSec: 1, outSec: 3, mode: "insert", fit: "fit" }));
    win[PICK_MEDIA_RANGE_BRIDGE] = bridge;
    const pick = await pickMediaRange({ url: CLIP, mode: "insert", insertBlocked: "format" });
    expect(bridge.mock.calls).toEqual([[{ url: CLIP, insertBlocked: "format" }]]);
    expect(pick).toEqual({ kind: "cancel" });
    expect(failures()).toBe(1);
    expect(err).toHaveBeenCalledTimes(1);
  });

  it("pickMediaRange: a blocked request still adds a Play on top pick", async () => {
    enableInsert();
    win[PICK_MEDIA_RANGE_BRIDGE] = vi.fn(async () => ({ inSec: 1, outSec: 3, mode: "layer" }));
    const pick = await pickMediaRange({ url: CLIP, insertBlocked: "source" });
    expect(pick).toEqual({ kind: "range", inSec: 1, outSec: 3, mode: "layer" });
  });

  it("pickMediaRange: switch off, no reason is sent (today's request), and an unknown reason is never sent", async () => {
    const bridge = vi.fn(async () => null);
    win[PICK_MEDIA_RANGE_BRIDGE] = bridge;
    await pickMediaRange({ url: CLIP, insertBlocked: "format" });
    enableInsert();
    await pickMediaRange({ url: CLIP, insertBlocked: "nope" as never });
    expect(bridge.mock.calls).toEqual([[{ url: CLIP }], [{ url: CLIP }]]);
  });

  it("addDroppedUpload takes the whole offer: the reason reaches the picker", async () => {
    enableInsert();
    const bridge = vi.fn(async () => ({ inSec: 1, outSec: 4, mode: "layer" }));
    win[PICK_MEDIA_RANGE_BRIDGE] = bridge;
    const adds: unknown[] = [];
    await addDroppedUpload(
      { type: "video", url: "https://cdn.example.com/media/o/clip.avi", name: "clip.avi" },
      async (range) => {
        adds.push(range);
      },
      insertOfferFor({ url: "https://cdn.example.com/media/o/clip.avi", contentType: "video/x-msvideo" })
    );
    expect(bridge.mock.calls[0]).toEqual([
      { url: "https://cdn.example.com/media/o/clip.avi", name: "clip.avi", insertBlocked: "format" },
    ]);
    expect(adds).toStrictEqual([{ inSec: 1, outSec: 4, mode: "layer" }]);
  });
});

describe("M6: the outcome says whether the insert announced a FAILURE (settled the add) or a refusal", () => {
  it("a pick that is not an insert (built nothing, announced add-failed): failed true", async () => {
    enableInsert();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { editor } = seeded("m6-not-insert");
    const outcome = await addInsertedClip(editor, { url: CLIP }, { inSec: 1, outSec: 3 }, CANVAS, 4);
    expect(outcome).toEqual({ inserted: false, failed: true });
    expect(failures()).toBe(1);
  });

  it("a builder refusal (format, not stored, switch off): failed false, and no add-failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { editor } = seeded("m6-refusals");
    expect(await addInsertedClip(editor, { url: CLIP }, insertPick(), CANVAS, 4)).toEqual({ inserted: false, failed: false });
    enableInsert();
    expect(await addInsertedClip(editor, { url: "https://cdn/x/clip.mkv" }, insertPick(), CANVAS, 4)).toEqual({
      inserted: false,
      failed: false,
    });
    expect(await addInsertedClip(editor, { url: "blob:https://app/abc" }, insertPick(), CANVAS, 4)).toEqual({
      inserted: false,
      failed: false,
    });
    expect(failures()).toBe(0);
    expect(refusals()).toEqual(["disabled", "format", "not-stored"]);
  });
});

describe("insertAt: where the clip will land, sent only with the insert hint", () => {
  const at = (v: number | undefined) => vi.fn(() => v);

  it("insertOfferFor: switch off, nothing, and the landing time is never even read", () => {
    const getter = at(4);
    expect(insertOfferFor({ url: CLIP }, "layer", getter)).toStrictEqual({});
    expect(getter).not.toHaveBeenCalled();
  });

  it("insertOfferFor, switch on, an eligible file: the hint and the landing time", () => {
    enableInsert();
    expect(insertOfferFor({ url: CLIP }, "layer", at(4.5))).toStrictEqual({ mode: "layer", insertAt: 4.5 });
    expect(insertOfferFor({ url: CLIP }, "insert", at(0))).toStrictEqual({ mode: "insert", insertAt: 0 });
    // No getter, or no usable answer: the hint alone.
    expect(insertOfferFor({ url: CLIP })).toStrictEqual({ mode: "layer" });
    for (const v of [undefined, NaN, Infinity, -1]) {
      expect(insertOfferFor({ url: CLIP }, "layer", at(v))).toStrictEqual({ mode: "layer" });
    }
  });

  it("insertOfferFor, switch on, a file that cannot be inserted: the reason only (no landing time read)", () => {
    enableInsert();
    const getter = at(4);
    expect(insertOfferFor({ url: "https://cdn/x/clip.mkv" }, "layer", getter)).toStrictEqual({ insertBlocked: "format" });
    expect(insertOfferFor({ url: "blob:https://app/a" }, "layer", getter)).toStrictEqual({ insertBlocked: "source" });
    expect(getter).not.toHaveBeenCalled();
  });

  it("pickMediaRange sends insertAt only together with the hint", async () => {
    const bridge = vi.fn(async () => null);
    win[PICK_MEDIA_RANGE_BRIDGE] = bridge;
    // Switch off: today's request, even when a caller hands it both.
    await pickMediaRange({ url: CLIP, mode: "layer", insertAt: 3 });
    enableInsert();
    await pickMediaRange({ url: CLIP, mode: "layer", insertAt: 3 });
    // No hint (a path that does not offer insert): never sent.
    await pickMediaRange({ url: CLIP, insertAt: 3 });
    // A reason instead of the hint: never sent.
    await pickMediaRange({ url: CLIP, mode: "insert", insertBlocked: "format", insertAt: 3 });
    // Not a usable time: never sent.
    await pickMediaRange({ url: CLIP, mode: "insert", insertAt: NaN });
    await pickMediaRange({ url: CLIP, mode: "insert", insertAt: -2 });
    expect(bridge.mock.calls).toEqual([
      [{ url: CLIP }],
      [{ url: CLIP, mode: "layer", insertAt: 3 }],
      [{ url: CLIP }],
      [{ url: CLIP, insertBlocked: "format" }],
      [{ url: CLIP, mode: "insert" }],
      [{ url: CLIP, mode: "insert" }],
    ]);
  });

  it("insertLandingAtPlayhead: the engine's landing for the playhead (the controller's time first)", () => {
    const { editor } = seeded("landing-playhead");
    // Main [rec 0-10]: inside a piece the exact time; past the end, the end.
    expect(insertLandingAtPlayhead(editor, () => 4.25)).toBe(4.25);
    expect(insertLandingAtPlayhead(editor, () => 30)).toBe(10);
    expect(insertLandingAtPlayhead(editor, () => 9.99)).toBe(10);
    win.__webcodecs_controller = { getCurrentTimeSec: () => 2.5 };
    vi.stubGlobal("__webcodecs_controller", win.__webcodecs_controller);
    expect(insertLandingAtPlayhead(editor, () => 7)).toBe(2.5);
  });

  it("insertLandingAtPlayhead: no video track, no landing time", () => {
    const { editor } = seeded("landing-no-main", { noMain: true });
    expect(insertLandingAtPlayhead(editor, () => 3)).toBeUndefined();
  });
});
