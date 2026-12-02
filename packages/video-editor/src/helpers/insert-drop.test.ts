/**
 * Insert a clip into the video, Task B4: dragging a library VIDEO tile onto the video track.
 * - While dragging (the payload is unreadable until the drop), the tile's kind rides as an extra
 *   drag type, so the timeline can tell a video from an image or a sound over the video track.
 * - Over the video track, with the host's switch on, a video shows the insert caret; images and
 *   sounds stay rejected there, and with the switch off nothing changes at all.
 * - The drop asks the picker with the insert hint (or, for a file that cannot be inserted, the
 *   reason: R23), and an insert pick goes into the video at the drop time (one undo entry); any
 *   other pick is today's layer add.
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers insert-drop
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ImageElement,
  INSERTED_CLIP_KEY,
  TimelineEditor,
  Track,
  TrackElement,
  VideoElement,
  isInsertedClip,
} from "@twick/timeline";
import { INSERT_CLIP_ENABLED_FLAG, PICK_MEDIA_RANGE_BRIDGE, pickMediaRange, type PickedMediaRange } from "./media-range";
import { INSERT_CLIP_REFUSED_EVENT } from "./insert-clip";
import { TIMELINE_DROP_MEDIA_TYPE } from "./constants";
import {
  TIMELINE_DROP_KIND_PREFIX,
  draggedMediaKind,
  offersInsertDrop,
  setTimelineDropMedia,
  timelineDragOver,
  timelineDropKindType,
  timelineDropPickItem,
} from "./insert-drop";
import { addDroppedUpload, dropMediaOnTimeline, resolveDroppedMediaUrl, settleDroppedAdd } from "../hooks/use-timeline-drop";

const CANVAS = { width: 1080, height: 1920 };
const REC = "https://cdn.example.com/media/org-1/recording.mp4";
const CLIP = "https://cdn.example.com/media/org-1/0193abcd_clip.mp4";

type W = EventTarget & Record<string, unknown>;
let win: W;
let events: Array<{ type: string; detail?: unknown }>;

beforeEach(() => {
  win = new EventTarget() as W;
  events = [];
  for (const type of ["twick-media-add-failed", INSERT_CLIP_REFUSED_EVENT]) {
    win.addEventListener(type, (e) => events.push({ type, detail: (e as CustomEvent).detail }));
  }
  vi.stubGlobal("window", win);
  // The browser probe (needs a <video>): a 12 s file; with updateFrame it would resize the frame.
  vi.spyOn(VideoElement.prototype, "updateVideoMeta").mockImplementation(async function (
    this: VideoElement,
    updateFrame: boolean = true
  ) {
    if (updateFrame) this.setFrame({ ...(this.getFrame() ?? {}), size: [607.5, 1080] });
    this.setMediaDuration(12);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const enableInsert = () => {
  win[INSERT_CLIP_ENABLED_FLAG] = true;
};

function makeTrack(name: string, type: string, els: TrackElement[] = [], props?: Record<string, unknown>): Track {
  const t = new Track(name, type);
  const friend = t.createFriend();
  for (const el of els) friend.addElement(el, true);
  if (props) t.setProps({ ...(t.getProps() ?? {}), ...props });
  return t;
}

function video(src: string, s: number, e: number, time = 0): VideoElement {
  const el = new VideoElement(src, CANVAS);
  el.setStart(s);
  el.setEnd(e);
  el.setStartAt(time);
  return el;
}

describe("the tile's kind rides as a drag type (readable while dragging)", () => {
  it("setTimelineDropMedia writes today's payload, unchanged, plus the kind", () => {
    const set: Array<[string, string]> = [];
    const payload = { type: "video" as const, url: CLIP, needsProxy: false, name: "pexels-7.mp4" };
    setTimelineDropMedia({ setData: (f: string, d: string) => set.push([f, d]) }, payload);
    expect(set).toEqual([
      [TIMELINE_DROP_MEDIA_TYPE, JSON.stringify({ type: "video", url: CLIP, needsProxy: false, name: "pexels-7.mp4" })],
      ["application/x-twick-media-kind-video", "video"],
    ]);
    expect(timelineDropKindType("image")).toBe(`${TIMELINE_DROP_KIND_PREFIX}image`);
  });

  it("draggedMediaKind reads it back from the drag's types, and only a known kind", () => {
    expect(draggedMediaKind([TIMELINE_DROP_MEDIA_TYPE, "application/x-twick-media-kind-video"])).toBe("video");
    expect(draggedMediaKind([TIMELINE_DROP_MEDIA_TYPE, "application/x-twick-media-kind-image"])).toBe("image");
    expect(draggedMediaKind([TIMELINE_DROP_MEDIA_TYPE, "application/x-twick-media-kind-audio"])).toBe("audio");
    expect(draggedMediaKind([TIMELINE_DROP_MEDIA_TYPE, "application/x-twick-media-kind-gif"])).toBeNull();
    expect(draggedMediaKind([TIMELINE_DROP_MEDIA_TYPE])).toBeNull();
    expect(draggedMediaKind(["Files"])).toBeNull();
    expect(draggedMediaKind([])).toBeNull();
    expect(draggedMediaKind(undefined)).toBeNull();
  });
});

describe("offersInsertDrop: switch on, a video, the unlocked video track", () => {
  const main = () => makeTrack("Video", "video", [video(REC, 0, 10)]);

  it("only with the switch exactly on", () => {
    expect(offersInsertDrop(main(), "video")).toBe(false);
    win[INSERT_CLIP_ENABLED_FLAG] = "true";
    expect(offersInsertDrop(main(), "video")).toBe(false);
    enableInsert();
    expect(offersInsertDrop(main(), "video")).toBe(true);
  });

  it("never for an image, a sound or an unknown kind", () => {
    enableInsert();
    expect(offersInsertDrop(main(), "image")).toBe(false);
    expect(offersInsertDrop(main(), "audio")).toBe(false);
    expect(offersInsertDrop(main(), null)).toBe(false);
  });

  it("never off the video track, never on a locked one, never with no track", () => {
    enableInsert();
    expect(offersInsertDrop(makeTrack("Overlay", "video"), "video")).toBe(false);
    expect(offersInsertDrop(makeTrack("Video", "video", [], { locked: true }), "video")).toBe(false);
    expect(offersInsertDrop(null, "video")).toBe(false);
  });
});

describe("timelineDragOver: what a drag over a row shows", () => {
  const main = () => makeTrack("Video", "video", [video(REC, 0, 10)]);
  const caption = () => makeTrack("Subtitles", "caption");
  const scene = () => makeTrack("Scenes", "scene");
  const overlay = () => makeTrack("Overlay", "video");

  it("switch off: exactly today (the video track, subtitles and scenes reject; other rows preview)", () => {
    for (const kind of ["video", "image", "audio", null] as const) {
      expect(timelineDragOver(main(), kind)).toBe("reject");
      expect(timelineDragOver(caption(), kind)).toBe("reject");
      expect(timelineDragOver(scene(), kind)).toBe("reject");
      expect(timelineDragOver(overlay(), kind)).toBe("preview");
      expect(timelineDragOver(null, kind)).toBe("preview");
    }
  });

  it("switch on: a video over the video track shows the insert caret; nothing else changes", () => {
    enableInsert();
    expect(timelineDragOver(main(), "video")).toBe("insert");
    expect(timelineDragOver(main(), "image")).toBe("reject");
    expect(timelineDragOver(main(), "audio")).toBe("reject");
    expect(timelineDragOver(main(), null)).toBe("reject");
    expect(timelineDragOver(caption(), "video")).toBe("reject");
    expect(timelineDragOver(overlay(), "video")).toBe("preview");
    expect(timelineDragOver(makeTrack("Video", "video", [], { locked: true }), "video")).toBe("reject");
  });
});

describe("timelineDropPickItem: what the picker is asked on a timeline drop (R23)", () => {
  const main = () => makeTrack("Video", "video", [video(REC, 0, 10)]);

  it("switch off: today's request, byte for byte", () => {
    expect(timelineDropPickItem(main(), { url: CLIP }, 4)).toStrictEqual({ url: CLIP });
    expect(timelineDropPickItem(main(), { url: "https://cdn/x/clip.mkv" }, 4)).toStrictEqual({
      url: "https://cdn/x/clip.mkv",
    });
  });

  it("switch on, the video track, an insertable file: the insert hint and where it lands", () => {
    enableInsert();
    expect(timelineDropPickItem(main(), { url: CLIP }, 4.25)).toStrictEqual({ url: CLIP, mode: "insert", insertAt: 4.25 });
    // The landing, not the raw drop time: past the end of the video it lands at the end.
    expect(timelineDropPickItem(main(), { url: CLIP }, 40)).toStrictEqual({ url: CLIP, mode: "insert", insertAt: 10 });
  });

  it("switch on, the video track, a file that cannot be inserted: the reason, never the hint", () => {
    enableInsert();
    expect(timelineDropPickItem(main(), { url: "https://cdn/x/clip.mkv" }, 4)).toStrictEqual({
      url: "https://cdn/x/clip.mkv",
      insertBlocked: "format",
    });
    expect(timelineDropPickItem(main(), { url: "blob:https://app/abc" }, 4)).toStrictEqual({
      url: "blob:https://app/abc",
      insertBlocked: "source",
    });
  });

  it("switch on, any other row (or a locked video track): today's request, no hint and no reason", () => {
    enableInsert();
    expect(timelineDropPickItem(makeTrack("Overlay", "video"), { url: CLIP }, 4)).toStrictEqual({ url: CLIP });
    expect(timelineDropPickItem(null, { url: CLIP }, 4)).toStrictEqual({ url: CLIP });
    expect(timelineDropPickItem(makeTrack("Video", "video", [], { locked: true }), { url: CLIP }, 4)).toStrictEqual({
      url: CLIP,
    });
  });

  it("the request reaches the host as built (pickMediaRange sends the hint or the reason, never both)", async () => {
    enableInsert();
    const bridge = vi.fn(async () => null);
    win[PICK_MEDIA_RANGE_BRIDGE] = bridge;
    await pickMediaRange(timelineDropPickItem(main(), { url: CLIP }, 6));
    await pickMediaRange(timelineDropPickItem(main(), { url: "https://cdn/x/clip.mkv" }, 6));
    expect(bridge.mock.calls).toEqual([
      [{ url: CLIP, mode: "insert", insertAt: 6 }],
      [{ url: "https://cdn/x/clip.mkv", insertBlocked: "format" }],
    ]);
  });
});

/** A real editor: main [rec 0-10], an overlay row with b-roll 2-4, subtitles empty. */
let ctxN = 0;
function seededEditor(opts: { mainLocked?: boolean } = {}) {
  const history = { snapshots: 0 };
  const ctx = {
    contextId: `insert-drop-${ctxN++}`,
    setTotalDuration: () => {},
    setPresent: () => {
      history.snapshots++;
    },
    handleUndo: () => null,
    handleRedo: () => null,
    handleResetHistory: () => {},
    updateChangeLog: () => {},
  };
  class Seedable extends TimelineEditor {
    seed(tracks: Track[]) {
      this.setTimelineData({ tracks, updatePlayerData: false });
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const editor = new Seedable(ctx as any);
  editor.seed([
    makeTrack("Overlay", "video", [video("https://cdn.example.com/media/org-1/broll.mp4", 2, 4, 1)]),
    makeTrack("Video", "video", [video(REC, 0, 10)], opts.mainLocked ? { locked: true } : undefined),
    makeTrack("Subtitles", "caption"),
  ]);
  history.snapshots = 0;
  const trackOf = (name: string) => editor.getTimelineData()!.tracks.find((t) => t.getName() === name)!;
  const spans = (name: string) =>
    trackOf(name)
      .getElements()
      .map((el) => [Math.round(el.getStart() * 1000) / 1000, Math.round(el.getEnd() * 1000) / 1000]);
  return { editor, history, trackOf, spans };
}

describe("dropMediaOnTimeline: an insert pick goes into the video at the drop time", () => {
  const insertRange: PickedMediaRange = { inSec: 1, outSec: 4, mode: "insert", fit: "fill", volume: 0.5 };

  it("inserts at the drop time, ripples every track, one undo entry, and selects the clip", async () => {
    enableInsert();
    const { editor, history, trackOf, spans } = seededEditor();
    const selected: TrackElement[] = [];
    await dropMediaOnTimeline(
      editor,
      { track: trackOf("Video"), timeSec: 6.25, type: "video", url: CLIP, range: insertRange },
      CANVAS,
      (el) => selected.push(el)
    );
    expect(spans("Video")).toEqual([
      [0, 6.25],
      [6.25, 9.25],
      [9.25, 13],
    ]);
    const inserted = trackOf("Video").getElements()[1];
    expect(isInsertedClip(inserted)).toBe(true);
    expect((inserted.getProps() as Record<string, unknown>).fit).toBe("fill");
    expect((inserted.getProps() as Record<string, unknown>).volume).toBe(0.5);
    expect(inserted.getProps()?.src).toBe(CLIP);
    // The b-roll ended before the drop time: it stays where it is.
    expect(spans("Overlay")).toEqual([[2, 4]]);
    expect(history.snapshots).toBe(1);
    expect(selected).toEqual([inserted]);
    // No new row was made for it.
    expect(editor.getTimelineData()!.tracks.map((t) => t.getName())).toEqual(["Overlay", "Video", "Subtitles"]);
    expect(events).toEqual([]);
  });

  it("the drop time is used as given; the engine's own landing applies (inside another insert: its edge)", async () => {
    enableInsert();
    const { editor, trackOf, spans } = seededEditor();
    await dropMediaOnTimeline(editor, { track: trackOf("Video"), timeSec: 6, type: "video", url: CLIP, range: insertRange }, CANVAS, () => {});
    await dropMediaOnTimeline(editor, { track: trackOf("Video"), timeSec: 7, type: "video", url: CLIP, range: insertRange }, CANVAS, () => {});
    // The second drop at 7 fell inside the first insert [6, 9] and landed at its nearer edge, 6.
    expect(spans("Video")).toEqual([
      [0, 6],
      [6, 9],
      [9, 12],
      [12, 16],
    ]);
  });

  it("a locked video track: refused with words, nothing changes, no new row", async () => {
    enableInsert();
    const { editor, history, trackOf, spans } = seededEditor({ mainLocked: true });
    const selected: TrackElement[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await dropMediaOnTimeline(editor, { track: trackOf("Video"), timeSec: 5, type: "video", url: CLIP, range: insertRange }, CANVAS, (el) => selected.push(el));
    expect(spans("Video")).toEqual([[0, 10]]);
    expect(history.snapshots).toBe(0);
    expect(selected).toEqual([]);
    expect(events.map((e) => (e.detail as { reason?: string })?.reason)).toEqual(["main-locked"]);
    expect(editor.getTimelineData()!.tracks).toHaveLength(3);
  });

  it("a Play on top pick dropped on the video track is today's layer add (a new row, muted)", async () => {
    enableInsert();
    const { editor, trackOf, spans } = seededEditor();
    const selected: TrackElement[] = [];
    await dropMediaOnTimeline(
      editor,
      { track: trackOf("Video"), timeSec: 5, type: "video", url: CLIP, range: { inSec: 1, outSec: 4, mode: "layer" } },
      CANVAS,
      (el) => selected.push(el)
    );
    expect(spans("Video")).toEqual([[0, 10]]);
    const tracks = editor.getTimelineData()!.tracks;
    expect(tracks).toHaveLength(4);
    const added = selected[0] as VideoElement;
    expect(isInsertedClip(added)).toBe(false);
    expect(added.getProps()?.[INSERTED_CLIP_KEY]).toBeUndefined();
    expect([added.getStart(), added.getEnd()]).toEqual([5, 8]);
    expect(added.getVolume()).toBe(0);
  });

  it("an image dropped on the video track is still rejected there (a new row), switch on", async () => {
    enableInsert();
    // The browser image probe (needs an <img>).
    vi.spyOn(ImageElement.prototype, "updateImageMeta").mockResolvedValue(undefined as never);
    const { editor, trackOf, spans } = seededEditor();
    const selected: TrackElement[] = [];
    await dropMediaOnTimeline(
      editor,
      { track: trackOf("Video"), timeSec: 5, type: "image", url: "https://cdn.example.com/media/org-1/a.png" },
      CANVAS,
      (el) => selected.push(el)
    );
    expect(spans("Video")).toEqual([[0, 10]]);
    expect(selected[0]).toBeInstanceOf(ImageElement);
    expect(editor.getTimelineData()!.tracks).toHaveLength(4);
  });
});

describe("one terminal event per add (review M6): a failed insert is never settled twice", () => {
  /** The host's counter (twick-editor.tsx): started +1; done or failed -1, each a terminal. */
  function hostCounter() {
    const seen: string[] = [];
    let inFlight = 0;
    let lowest = 0;
    for (const type of ["twick-media-add-started", "twick-media-add-done", "twick-media-add-failed", INSERT_CLIP_REFUSED_EVENT]) {
      win.addEventListener(type, () => {
        seen.push(type.replace("twick-media-add-", "").replace("twick-insert-clip-", ""));
        if (type === "twick-media-add-started") inFlight++;
        if (type === "twick-media-add-done" || type === "twick-media-add-failed") inFlight--;
        lowest = Math.min(lowest, inFlight);
      });
    }
    return { seen, inFlight: () => inFlight, lowest: () => lowest };
  }

  /** A Public drag's add as the drop hooks run it: proxy (started), add, then settle. */
  async function publicDrop(editor: TimelineEditor, track: Track, range: PickedMediaRange) {
    win.__twick_proxy_media = async () => CLIP;
    const url = await resolveDroppedMediaUrl({ type: "video", url: "https://videos.pexels.com/v/7.mp4", needsProxy: true });
    expect(url).toBe(CLIP);
    const result = await dropMediaOnTimeline(editor, { track, timeSec: 5, type: "video", url: url!, range }, CANVAS, () => {});
    settleDroppedAdd(true, result);
    return result;
  }

  const insertRange: PickedMediaRange = { inSec: 1, outSec: 4, mode: "insert", fit: "fit", volume: 1 };

  it("an insert whose clip fails to load: started, failed, and NO done (the counter settles once)", async () => {
    enableInsert();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(VideoElement.prototype.updateVideoMeta).mockImplementationOnce(async () => {
      throw new Error("the file did not load");
    });
    const counter = hostCounter();
    const { editor, trackOf } = seededEditor();

    expect(await publicDrop(editor, trackOf("Video"), insertRange)).toBe("failed");

    expect(counter.seen).toEqual(["started", "failed"]);
    expect(counter.inFlight()).toBe(0);
    expect(counter.lowest()).toBe(0);
  });

  it("an insert that lands: started, done", async () => {
    enableInsert();
    const counter = hostCounter();
    const { editor, trackOf } = seededEditor();

    expect(await publicDrop(editor, trackOf("Video"), insertRange)).toBeUndefined();

    expect(counter.seen).toEqual(["started", "done"]);
    expect(counter.inFlight()).toBe(0);
  });

  it("a refused insert (guidance, not a failure): started, refused, done", async () => {
    enableInsert();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const counter = hostCounter();
    const { editor, trackOf } = seededEditor({ mainLocked: true });

    expect(await publicDrop(editor, trackOf("Video"), insertRange)).toBeUndefined();

    expect(counter.seen).toEqual(["started", "refused", "done"]);
    expect(counter.inFlight()).toBe(0);
  });

  it("settleDroppedAdd: done only for a proxied add that did not announce a failure", () => {
    const counter = hostCounter();
    settleDroppedAdd(false, undefined);
    settleDroppedAdd(true, "failed");
    settleDroppedAdd(undefined, undefined);
    expect(counter.seen).toEqual([]);
    settleDroppedAdd(true, undefined);
    expect(counter.seen).toEqual(["done"]);
  });

  it("addDroppedUpload with no picker: an add that announced its failure is not settled again", async () => {
    const counter = hostCounter();
    await addDroppedUpload({ type: "video", url: CLIP, name: "clip.mp4" }, async () => {
      window.dispatchEvent(new CustomEvent("twick-media-add-failed"));
      return "failed";
    });
    await addDroppedUpload({ type: "image", url: "https://cdn.example.com/a.png", name: "a.png" }, async () => undefined);
    expect(counter.seen).toEqual(["failed", "done"]);
  });
});
