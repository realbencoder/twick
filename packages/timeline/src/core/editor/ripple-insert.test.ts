/**
 * rippleInsertAt: insert an outside clip into the main "Video" track at an exact time.
 *
 * Contract under test:
 * - The recording piece under `time` splits; the clip (a VideoElement flagged props.inserted === true)
 *   sits at [at, at + L].
 * - EVERYTHING at or after `at` on every track moves later by L (captions, layers, music, Visuals
 *   cards). Anything crossing `at` splits and its second half moves later: video/audio read on from
 *   the split point in their source; text, images and Visuals cards become two copies with the same
 *   content; a caption's words go to the side holding each word's midpoint.
 * - `time` inside an inserted block snaps to its nearer edge (an insert never splits an insert);
 *   `time` within one frame (1/30 s) of a piece edge snaps to that edge.
 * - One setTimelineData commit = one undo entry; a locked or missing main track refuses and changes
 *   nothing.
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/timeline/src/core/editor ripple-insert
 */
import { describe, it, expect } from "vitest";
import { TimelineEditor, TimelineOperationContext } from "./timeline.editor";
import { Track } from "../track/track";
import { TrackElement } from "../elements/base.element";
import { VideoElement } from "../elements/video.element";
import { AudioElement } from "../elements/audio.element";
import { CaptionElement } from "../elements/caption.element";
import { TextElement } from "../elements/text.element";
import { ImageElement } from "../elements/image.element";
import { isInsertedClip, INSERTED_CLIP_KEY, resolveInsertLandingTime } from "../../utils/inserted-clip";
import { ProjectJSON } from "../../types";

const REC_SRC = "https://example.com/recording.mp4";
const CLIP_SRC = "https://cdn.example.com/media/org-1/clip.mp4";
const CANVAS = { width: 1080, height: 1920 };
const L = 3;

/** Exposes the protected commit for seeding, nothing else. */
class TestEditor extends TimelineEditor {
  seed(tracks: Track[]): void {
    this.setTimelineData({ tracks, updatePlayerData: false });
  }
}

/** An editor whose history behaves like undo-redo-context (deep-cloned past/present). */
function makeEditor(contextId: string) {
  const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
  const history = {
    past: [] as ProjectJSON[],
    present: null as ProjectJSON | null,
    snapshots: 0,
  };
  const ctx: TimelineOperationContext = {
    contextId,
    setTotalDuration: () => {},
    setPresent: (data) => {
      history.snapshots++;
      if (history.present) history.past.push(history.present);
      history.present = clone(data);
    },
    handleUndo: () => {
      const prev = history.past.pop();
      if (!prev) return null;
      history.present = prev;
      return clone(prev);
    },
    handleRedo: () => null,
    handleResetHistory: () => {},
    updateChangeLog: () => {},
  };
  return { editor: new TestEditor(ctx), history };
}

function video(src: string, s: number, e: number, time: number): VideoElement {
  const el = new VideoElement(src, CANVAS);
  el.setStart(s);
  el.setEnd(e);
  el.setStartAt(time);
  return el;
}

/** The element the add flow hands over: probed, flagged, its picked range already applied. */
function insertClip(span = L, inPoint = 2): VideoElement {
  const el = video(CLIP_SRC, 0, span, inPoint);
  el.setProps({ ...el.getProps(), [INSERTED_CLIP_KEY]: true, fit: "fit", volume: 0.8 });
  el.setMediaDuration(10);
  return el;
}

function audio(s: number, e: number, time: number): AudioElement {
  const el = new AudioElement("https://example.com/music.mp3");
  el.setStart(s);
  el.setEnd(e);
  el.setStartAt(time);
  return el;
}

function caption(text: string, s: number, e: number, wordsMs: number[]): CaptionElement {
  const cap = new CaptionElement(text, s, e);
  cap.setProps({ ...(cap.getProps() ?? {}), wordsMs });
  return cap;
}

function text(t: string, s: number, e: number): TextElement {
  const el = new TextElement(t);
  el.setStart(s);
  el.setEnd(e);
  return el;
}

function track(name: string, type: string, els: TrackElement[]): Track {
  const t = new Track(name, type);
  const friend = t.createFriend();
  for (const el of els) friend.addElement(el, true);
  return t;
}

const r = (n: number) => Math.round(n * 1000) / 1000;

/**
 * A track's elements in RAW array order, deliberately NOT sorted here: track-base reads each clip's
 * drag bounds from its array neighbours and Track.fromJSON never re-sorts, so every expectation
 * below, written in time order, also pins the committed array order.
 */
function elementsOf(editor: TimelineEditor, name: string): TrackElement[] {
  const t = editor.getTimelineData()!.tracks.find((tr) => tr.getName() === name);
  if (!t) throw new Error(`no track ${name}`);
  return [...t.getElements()];
}

const rawStarts = (editor: TimelineEditor, name: string) =>
  elementsOf(editor, name).map((el) => r(el.getStart()));

/** [start, end, source in-point] per element, rounded to the millisecond. */
function media(editor: TimelineEditor, name: string): number[][] {
  return elementsOf(editor, name).map((el) => [
    r(el.getStart()),
    r(el.getEnd()),
    r((el.getProps()?.time ?? 0) as number),
  ]);
}

function mainLayout(editor: TimelineEditor): Array<[number, number, number, boolean]> {
  return elementsOf(editor, "Video").map((el) => [
    r(el.getStart()),
    r(el.getEnd()),
    r((el.getProps()?.time ?? 0) as number),
    isInsertedClip(el),
  ]);
}

function captionsOf(editor: TimelineEditor) {
  return elementsOf(editor, "Subtitles").map((c) => ({
    text: (c as CaptionElement).getText(),
    s: r(c.getStart()),
    e: r(c.getEnd()),
    words: ((c.getProps()?.wordsMs ?? []) as number[]).map((w) => Math.round(w * 1000) / 1000),
  }));
}

function snapshot(editor: TimelineEditor) {
  return JSON.parse(JSON.stringify(editor.getTimelineData()!.tracks.map((t) => t.serialize())));
}

/**
 * The brief's scenario: main [A 0-10 time 0]; caption "one two three four" 4-6 (words at 4, 4.5,
 * 5.2, 5.6); overlay video 3-7 time 1; text 4.5-5.5; music 0-10.
 */
function seedScenario(editor: TestEditor, opts: { mainLocked?: boolean } = {}) {
  const main = track("Video", "video", [video(REC_SRC, 0, 10, 0)]);
  if (opts.mainLocked) main.setProps({ locked: true });
  editor.seed([
    track("Overlay", "video", [video("https://example.com/broll.mp4", 3, 7, 1)]),
    track("Text", "element", [text("Follow me for tips", 4.5, 5.5)]),
    main,
    track("Subtitles", "caption", [
      caption("one two three four", 4, 6, [4000, 4500, 5200, 5600]),
    ]),
    track("Music", "audio", [audio(0, 10, 0)]),
  ]);
}

describe("isInsertedClip", () => {
  it("is true only for a video whose props.inserted is exactly true", () => {
    expect(INSERTED_CLIP_KEY).toBe("inserted");
    expect(isInsertedClip(insertClip())).toBe(true);
    expect(isInsertedClip(video(REC_SRC, 0, 1, 0))).toBe(false);

    const stringy = video(CLIP_SRC, 0, 1, 0);
    stringy.setProps({ ...stringy.getProps(), inserted: "true" });
    expect(isInsertedClip(stringy)).toBe(false);
    const numeric = video(CLIP_SRC, 0, 1, 0);
    numeric.setProps({ ...numeric.getProps(), inserted: 1 });
    expect(isInsertedClip(numeric)).toBe(false);

    const image = new ImageElement("https://example.com/a.png", CANVAS);
    image.setProps({ ...image.getProps(), inserted: true });
    expect(isInsertedClip(image)).toBe(false);

    expect(isInsertedClip(null)).toBe(false);
    expect(isInsertedClip(undefined)).toBe(false);
  });
});

describe("rippleInsertAt: the brief's scenario (L = 3 at time 5)", () => {
  it("splits the recording and puts the clip between the halves", () => {
    const { editor } = makeEditor("ins-main");
    seedScenario(editor);
    const clip = insertClip();

    expect(editor.rippleInsertAt(5, clip)).toEqual({ inserted: true, at: 5 });

    expect(mainLayout(editor)).toEqual([
      [0, 5, 0, false],
      [5, 8, 2, true],
      [8, 13, 5, false],
    ]);
    const placed = elementsOf(editor, "Video")[1];
    expect(placed.getId()).toBe(clip.getId());
    expect(placed.getProps()?.src).toBe(CLIP_SRC);
    expect(placed.getProps()?.fit).toBe("fit");
    expect(placed.getProps()?.volume).toBe(0.8);
    // The array is in time order (the keystone invariant the ripple and duration math rely on).
    const starts = editor
      .getTimelineData()!
      .tracks.find((t) => t.getName() === "Video")!
      .getElements()
      .map((e) => e.getStart());
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  it("splits the caption: each word goes to the side holding its midpoint; the second half moves later", () => {
    const { editor } = makeEditor("ins-caption");
    seedScenario(editor);
    editor.rippleInsertAt(5, insertClip());

    expect(captionsOf(editor)).toEqual([
      { text: "one two", s: 4, e: 5, words: [4000, 4500] },
      { text: "three four", s: 8.2, e: 9, words: [8200, 8600] },
    ]);
  });

  it("splits the overlay video; its second half reads on from the split point in its source", () => {
    const { editor } = makeEditor("ins-overlay");
    seedScenario(editor);
    editor.rippleInsertAt(5, insertClip());

    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [8, 10, 3],
    ]);
  });

  it("turns the text overlay into two copies with the same text", () => {
    const { editor } = makeEditor("ins-text");
    seedScenario(editor);
    editor.rippleInsertAt(5, insertClip());

    const texts = elementsOf(editor, "Text");
    expect(texts.map((t) => [r(t.getStart()), r(t.getEnd())])).toEqual([
      [4.5, 5],
      [8, 8.5],
    ]);
    expect(texts.map((t) => (t as TextElement).getText())).toEqual([
      "Follow me for tips",
      "Follow me for tips",
    ]);
  });

  it("splits the music; the second half's source offset advances", () => {
    const { editor } = makeEditor("ins-music");
    seedScenario(editor);
    editor.rippleInsertAt(5, insertClip());

    expect(media(editor, "Music")).toEqual([
      [0, 5, 0],
      [8, 13, 5],
    ]);
  });

  it("is ONE commit: one undo restores the original JSON exactly", () => {
    const { editor, history } = makeEditor("ins-undo");
    seedScenario(editor);
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;

    expect(editor.rippleInsertAt(5, insertClip()).inserted).toBe(true);
    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(snapshot(editor)).not.toEqual(before);

    editor.undo();
    expect(snapshot(editor)).toEqual(before);
  });
});

describe("rippleInsertAt: where the clip lands", () => {
  it("time = 0 puts the insert first and shifts everything by L", () => {
    const { editor } = makeEditor("ins-zero");
    seedScenario(editor);

    expect(editor.rippleInsertAt(0, insertClip())).toEqual({ inserted: true, at: 0 });

    expect(mainLayout(editor)).toEqual([
      [0, 3, 2, true],
      [3, 13, 0, false],
    ]);
    expect(captionsOf(editor)).toEqual([
      { text: "one two three four", s: 7, e: 9, words: [7000, 7500, 8200, 8600] },
    ]);
    expect(media(editor, "Overlay")).toEqual([[6, 10, 1]]);
    expect(elementsOf(editor, "Text").map((t) => [r(t.getStart()), r(t.getEnd())])).toEqual([
      [7.5, 8.5],
    ]);
    expect(media(editor, "Music")).toEqual([[3, 13, 0]]);
  });

  it("time = end appends and moves nothing else; a time past the end clamps to it", () => {
    for (const [i, time] of [10, 12].entries()) {
      const { editor } = makeEditor(`ins-end-${i}`);
      seedScenario(editor);

      expect(editor.rippleInsertAt(time, insertClip())).toEqual({ inserted: true, at: 10 });

      expect(mainLayout(editor)).toEqual([
        [0, 10, 0, false],
        [10, 13, 2, true],
      ]);
      expect(captionsOf(editor)).toEqual([
        { text: "one two three four", s: 4, e: 6, words: [4000, 4500, 5200, 5600] },
      ]);
      expect(media(editor, "Overlay")).toEqual([[3, 7, 1]]);
      expect(elementsOf(editor, "Text").map((t) => [r(t.getStart()), r(t.getEnd())])).toEqual([
        [4.5, 5.5],
      ]);
      expect(media(editor, "Music")).toEqual([[0, 10, 0]]);
    }
  });

  it("time inside an inserted block snaps to its nearer edge and never splits it", () => {
    const seedWithInsert = (contextId: string) => {
      const { editor } = makeEditor(contextId);
      const existing = insertClip(3, 2);
      existing.setStart(5);
      existing.setEnd(8);
      editor.seed([
        track("Video", "video", [video(REC_SRC, 0, 5, 0), existing, video(REC_SRC, 8, 13, 5)]),
      ]);
      return { editor, existing };
    };

    // 6 is 1 s from the block's start, 2 s from its end: the start wins.
    {
      const { editor, existing } = seedWithInsert("ins-in-insert-start");
      expect(editor.rippleInsertAt(6, insertClip(2, 0))).toEqual({ inserted: true, at: 5 });
      expect(mainLayout(editor)).toEqual([
        [0, 5, 0, false],
        [5, 7, 0, true],
        [7, 10, 2, true],
        [10, 15, 5, false],
      ]);
      expect(elementsOf(editor, "Video")[2].getId()).toBe(existing.getId());
    }
    // 7.5 is nearer the block's end.
    {
      const { editor, existing } = seedWithInsert("ins-in-insert-end");
      expect(editor.rippleInsertAt(7.5, insertClip(2, 0))).toEqual({ inserted: true, at: 8 });
      expect(mainLayout(editor)).toEqual([
        [0, 5, 0, false],
        [5, 8, 2, true],
        [8, 10, 0, true],
        [10, 15, 5, false],
      ]);
      expect(elementsOf(editor, "Video")[1].getId()).toBe(existing.getId());
    }
  });

  it("never splits an insert, even on a malformed main track where the snap cannot see it", () => {
    const { editor, history } = makeEditor("ins-malformed");
    const existing = insertClip(3, 2);
    existing.setStart(5);
    existing.setEnd(8);
    // A overlaps the insert, so 5.5 resolves inside A (not the insert) and is kept as is.
    editor.seed([
      track("Video", "video", [video(REC_SRC, 0, 6, 0), existing, video(REC_SRC, 8, 13, 6)]),
    ]);
    const before = snapshot(editor);
    const n = history.snapshots;

    expect(editor.rippleInsertAt(5.5, insertClip()).inserted).toBe(false);
    expect(snapshot(editor)).toEqual(before);
    expect(history.snapshots).toBe(n);
  });

  it("time within one frame (1/30 s) of a piece edge snaps to the edge; further in, it splits", () => {
    const run = (contextId: string, time: number) => {
      const { editor } = makeEditor(contextId);
      editor.seed([
        track("Video", "video", [video(REC_SRC, 0, 5, 0), video(REC_SRC, 5, 10, 20)]),
      ]);
      const result = editor.rippleInsertAt(time, insertClip());
      return { result, layout: mainLayout(editor) };
    };
    const atFive = [
      [0, 5, 0, false],
      [5, 8, 2, true],
      [8, 13, 20, false],
    ];
    // Just after the shared edge (inside B) and just before it (inside A).
    expect(run("snap-after", 5.02)).toEqual({ result: { inserted: true, at: 5 }, layout: atFive });
    expect(run("snap-before", 4.98)).toEqual({ result: { inserted: true, at: 5 }, layout: atFive });
    // Near the start of the video and near its end.
    expect(run("snap-zero", 0.02)).toEqual({
      result: { inserted: true, at: 0 },
      layout: [
        [0, 3, 2, true],
        [3, 8, 0, false],
        [8, 13, 20, false],
      ],
    });
    expect(run("snap-end", 9.99)).toEqual({
      result: { inserted: true, at: 10 },
      layout: [
        [0, 5, 0, false],
        [5, 10, 20, false],
        [10, 13, 2, true],
      ],
    });
    // 0.05 s in is more than a frame: B splits there, its second half reading on in its source.
    expect(run("no-snap", 5.05)).toEqual({
      result: { inserted: true, at: 5.05 },
      layout: [
        [0, 5, 0, false],
        [5, 5.05, 20, false],
        [5.05, 8.05, 2, true],
        [8.05, 13, 20.05, false],
      ],
    });
  });
});

describe("rippleInsertAt: captions", () => {
  it("a straddling word whose midpoint is after the insert goes to the second half", () => {
    const { editor } = makeEditor("cap-mid-second");
    editor.seed([
      track("Video", "video", [video(REC_SRC, 0, 10, 0)]),
      // "beta" runs 4.9 to 5.6: its midpoint (5.25) is after 5, so it moves with "gamma".
      track("Subtitles", "caption", [caption("alpha beta gamma", 4, 6, [4000, 4900, 5600])]),
    ]);
    editor.rippleInsertAt(5, insertClip());

    expect(captionsOf(editor)).toEqual([
      { text: "alpha", s: 4, e: 4.9, words: [4000] },
      { text: "beta gamma", s: 8, e: 9, words: [8000, 8600] },
    ]);
  });

  /** Insert L=3 at 5 over a 0-10 recording with these captions; return the caption track. */
  const runCaptions = (contextId: string, caps: CaptionElement[]) => {
    const { editor } = makeEditor(contextId);
    editor.seed([
      track("Video", "video", [video(REC_SRC, 0, 10, 0)]),
      track("Subtitles", "caption", caps),
    ]);
    expect(editor.rippleInsertAt(5, insertClip()).inserted).toBe(true);
    return editor;
  };

  it("legacy word timings stored in SECONDS split the same way and stay in seconds", () => {
    const editor = runCaptions("cap-seconds", [
      caption("one two three four", 4, 6, [4, 4.5, 5.2, 5.6]),
    ]);
    expect(captionsOf(editor)).toEqual([
      { text: "one two", s: 4, e: 5, words: [4, 4.5] },
      { text: "three four", s: 8.2, e: 9, words: [8.2, 8.6] },
    ]);
  });

  it("word timings held only in metadata.wordsMs are partitioned and moved there", () => {
    const cap = new CaptionElement("one two three four", 4, 6);
    cap.setMetadata({ wordsMs: [4000, 4500, 5200, 5600] });
    const editor = runCaptions("cap-meta", [cap]);
    const pieces = elementsOf(editor, "Subtitles");
    expect(
      pieces.map((c) => ({
        text: (c as CaptionElement).getText(),
        s: r(c.getStart()),
        e: r(c.getEnd()),
        meta: ((c.getMetadata()?.wordsMs ?? []) as number[]).map((w) => Math.round(w)),
        props: c.getProps()?.wordsMs,
      }))
    ).toEqual([
      { text: "one two", s: 4, e: 5, meta: [4000, 4500], props: undefined },
      { text: "three four", s: 8.2, e: 9, meta: [8200, 8600], props: undefined },
    ]);
  });

  it("a side shorter than one frame folds into the other (no sliver captions)", () => {
    // "aa" (4.98 to 5.0) is first by midpoint, but its piece would be 0.02 s: all go after the clip.
    expect(captionsOf(runCaptions("cap-fold-first", [
      caption("aa bb cc", 4.98, 6, [4980, 5000, 5500]),
    ]))).toEqual([{ text: "aa bb cc", s: 8, e: 9, words: [8000, 8000, 8500] }]);
    // "cc" (5.0 to 5.02) is second by midpoint, but its piece would be 0.02 s: all end at the clip.
    expect(captionsOf(runCaptions("cap-fold-second", [
      caption("aa bb cc", 4, 5.02, [4000, 4500, 5000]),
    ]))).toEqual([{ text: "aa bb cc", s: 4, e: 5, words: [4000, 4500, 5000] }]);
  });

  it("without word timings: the splitter's even split, second half after the clip", () => {
    expect(captionsOf(runCaptions("cap-plain-split", [
      new CaptionElement("one two three four", 4, 6),
    ]))).toEqual([
      { text: "one two", s: 4, e: 5, words: [] },
      { text: "three four", s: 8, e: 9, words: [] },
    ]);
  });

  it("without word timings, a caption the splitter refuses goes whole to its midpoint side, never over the clip", () => {
    // Midpoint 5 (at the insert): after the clip, its head trimmed to where the clip ends.
    expect(captionsOf(runCaptions("cap-plain-after", [new CaptionElement("hello", 4, 6)]))).toEqual([
      { text: "hello", s: 8, e: 9, words: [] },
    ]);
    // Midpoint 4.25: before the clip, ending at the insert.
    expect(captionsOf(runCaptions("cap-plain-before", [new CaptionElement("hello", 3, 5.5)]))).toEqual([
      { text: "hello", s: 3, e: 5, words: [] },
    ]);
  });

  it("captions before the insert stay; captions at or after it move later whole", () => {
    const { editor } = makeEditor("cap-before-after");
    editor.seed([
      track("Video", "video", [video(REC_SRC, 0, 10, 0)]),
      track("Subtitles", "caption", [
        caption("early one", 1, 2, [1000, 1500]),
        caption("ends at it", 4, 5, [4000, 4300, 4600]),
        caption("starts at it", 5, 6, [5000, 5300, 5600]),
        caption("late one", 7, 8, [7000, 7500]),
      ]),
    ]);
    editor.rippleInsertAt(5, insertClip());

    expect(captionsOf(editor)).toEqual([
      { text: "early one", s: 1, e: 2, words: [1000, 1500] },
      { text: "ends at it", s: 4, e: 5, words: [4000, 4300, 4600] },
      { text: "starts at it", s: 8, e: 9, words: [8000, 8300, 8600] },
      { text: "late one", s: 10, e: 11, words: [10000, 10500] },
    ]);
  });
});

/** Production payload shapes (the app's buildCutawayElementSpec): keyed on sourceId. */
const statCard = (sourceId: string) => ({
  v: 1,
  template: "stat_card",
  presentation: "overlay",
  params: { value: "3x", label: "more replies" },
  anchorsMs: [0, 600],
  sourceId,
});
const zoomCard = (sourceId: string) => ({
  v: 1,
  template: "emphasis_zoom",
  zoom: { peakScale: 1.16, rampMs: 100 },
  sourceId,
});
const brollCard = (sourceId: string) => ({ v: 1, template: "broll", sourceId });

function card(s: number, e: number, payload: Record<string, unknown>): TextElement {
  const el = text("3x more replies", s, e);
  el.setProps({ ...el.getProps(), cutaway: payload });
  return el;
}

/** [start, end, payload sourceId] per element on the Cutaways track, in raw array order. */
function cards(editor: TimelineEditor) {
  return elementsOf(editor, "Cutaways").map((c) => [
    r(c.getStart()),
    r(c.getEnd()),
    (c.getProps()?.cutaway as { sourceId?: string } | undefined)?.sourceId ?? null,
  ]);
}

describe("rippleInsertAt: Visuals cards are never copied", () => {
  const run = (contextId: string, crossing: TrackElement) => {
    const { editor } = makeEditor(contextId);
    editor.seed([
      track("Cutaways", "element", [card(1, 3, zoomCard("sug-0")), crossing, card(11, 12, statCard("sug-9"))]),
      track("Video", "video", [video(REC_SRC, 0, 20, 0)]),
    ]);
    expect(editor.rippleInsertAt(5, insertClip()).inserted).toBe(true);
    return editor;
  };

  it("a card crossing the insert ends at it: one element, same payload; cards before and after as before", () => {
    // 1.5 s plays before the insert.
    const editor = run("card-trim", card(3.5, 6.5, statCard("sug-1")));
    expect(cards(editor)).toEqual([
      [1, 3, "sug-0"],
      [3.5, 5, "sug-1"],
      [14, 15, "sug-9"],
    ]);
    expect(elementsOf(editor, "Cutaways")[1].getProps()?.cutaway).toEqual(statCard("sug-1"));
  });

  it("exactly one second before the insert still keeps the head", () => {
    const editor = run("card-trim-1s", card(4, 6.5, statCard("sug-1")));
    expect(cards(editor)).toEqual([
      [1, 3, "sug-0"],
      [4, 5, "sug-1"],
      [14, 15, "sug-9"],
    ]);
  });

  it("a card starting less than 1 s before the insert moves whole after the clip, its length kept", () => {
    const editor = run("card-move", card(4.4, 6.5, statCard("sug-1")));
    expect(cards(editor)).toEqual([
      [1, 3, "sug-0"],
      [8, 10.1, "sug-1"],
      [14, 15, "sug-9"],
    ]);
    expect(elementsOf(editor, "Cutaways")[1].getProps()?.cutaway).toEqual(statCard("sug-1"));
  });

  it("a card moved after the clip never overlaps the next element on its track: its end is clamped there", () => {
    const { editor } = makeEditor("card-move-clamp");
    editor.seed([
      track("Cutaways", "element", [card(4.4, 6.5, statCard("sug-1")), card(6.9, 7.5, zoomCard("sug-2"))]),
      track("Video", "video", [video(REC_SRC, 0, 20, 0)]),
    ]);
    editor.rippleInsertAt(5, insertClip());
    // Moved whole it would run 8 to 10.1; the next card now starts at 9.9.
    expect(cards(editor)).toEqual([
      [8, 9.9, "sug-1"],
      [9.9, 10.5, "sug-2"],
    ]);
  });

  it("when the clamp would leave the moved card under one frame, it ends at the insert instead", () => {
    const { editor } = makeEditor("card-move-drop");
    editor.seed([
      // 0.5 s head, so it would move; but the next card would start 0.02 s after it.
      track("Cutaways", "element", [card(4.5, 5.01, statCard("sug-1")), card(5.02, 6, zoomCard("sug-2"))]),
      track("Video", "video", [video(REC_SRC, 0, 20, 0)]),
    ]);
    editor.rippleInsertAt(5, insertClip());
    expect(cards(editor)).toEqual([
      [4.5, 5, "sug-1"],
      [8.02, 9, "sug-2"],
    ]);
  });

  it("a b-roll card (a video carrying props.cutaway) is trimmed or moved, never split", () => {
    const broll = (s: number) => {
      const el = video("https://cdn.example.com/media/org-1/broll.mp4", s, 7, 2);
      el.setProps({ ...el.getProps(), cutaway: brollCard("sug-3") });
      return el;
    };
    const trimmed = run("broll-trim", broll(3));
    expect(media(trimmed, "Cutaways")).toEqual([
      [1, 3, 0],
      [3, 5, 2],
      [14, 15, 0],
    ]);
    const moved = run("broll-move", broll(4.5));
    expect(media(moved, "Cutaways")).toEqual([
      [1, 3, 0],
      [8, 10.5, 2],
      [14, 15, 0],
    ]);
  });

  it("a plain image (no payload) crossing the insert still becomes two copies", () => {
    const { editor } = makeEditor("image-copies");
    const image = new ImageElement("https://example.com/shot.png", CANVAS);
    image.setStart(4.5);
    image.setEnd(6.5);
    editor.seed([
      track("Video", "video", [video(REC_SRC, 0, 10, 0)]),
      track("Images", "element", [image]),
    ]);
    editor.rippleInsertAt(5, insertClip());
    expect(elementsOf(editor, "Images").map((i) => [r(i.getStart()), r(i.getEnd())])).toEqual([
      [4.5, 5],
      [8, 9.5],
    ]);
  });
});

describe("rippleInsertAt: every track's array stays in start order", () => {
  it("a crossing element followed by later ones, on a caption track and a Cutaways track", () => {
    const { editor } = makeEditor("order");
    editor.seed([
      track("Cutaways", "element", [
        video("https://cdn.example.com/media/org-1/broll.mp4", 3, 6, 0), // plain b-roll: splits
        card(6, 7, statCard("sug-1")),
        card(7.5, 8, zoomCard("sug-2")),
        new ImageElement("https://example.com/shot.png", CANVAS).setStart(9).setEnd(9.5),
      ]),
      track("Video", "video", [video(REC_SRC, 0, 20, 0)]),
      track("Subtitles", "caption", [
        caption("one two three four", 4, 6, [4000, 4500, 5200, 5600]),
        caption("next words", 6, 7, [6000, 6500]),
        caption("more", 7, 8, [7000]),
      ]),
    ]);
    editor.rippleInsertAt(5, insertClip());

    expect(rawStarts(editor, "Cutaways")).toEqual([3, 8, 9, 10.5, 12]);
    expect(rawStarts(editor, "Subtitles")).toEqual([4, 8.2, 9, 10]);
    expect(rawStarts(editor, "Video")).toEqual([0, 5, 8]);
  });

  it("a track that takes no new piece but moves one element past another is re-sorted too", () => {
    const { editor } = makeEditor("order-no-add");
    editor.seed([
      track("Video", "video", [video(REC_SRC, 0, 10, 0)]),
      // X crosses 5 with a 0.02 s head (under a frame): not split, it moves whole (midpoint after
      // 5). Y ends within the tolerance of 5 and stays. X was first in the array; now it is later.
      track("Overlay", "video", [
        video("https://example.com/x.mp4", 4.98, 6, 0),
        video("https://example.com/y.mp4", 4.99, 5.004, 0),
      ]),
    ]);
    editor.rippleInsertAt(5, insertClip());

    expect(rawStarts(editor, "Overlay")).toEqual([4.99, 7.98]);
  });
});

describe("rippleInsertAt: refusals change nothing", () => {
  it("a locked main track returns {inserted:false}", () => {
    const { editor, history } = makeEditor("refuse-locked");
    seedScenario(editor, { mainLocked: true });
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;

    expect(editor.rippleInsertAt(5, insertClip()).inserted).toBe(false);
    expect(snapshot(editor)).toEqual(before);
    expect(history.snapshots).toBe(snapshotsBefore);
  });

  it("no main track, an unflagged element, or a zero-length clip is refused", () => {
    {
      const { editor, history } = makeEditor("refuse-no-main");
      editor.seed([track("Overlay", "video", [video(REC_SRC, 0, 10, 0)])]);
      const before = snapshot(editor);
      const n = history.snapshots;
      expect(editor.rippleInsertAt(5, insertClip()).inserted).toBe(false);
      expect(snapshot(editor)).toEqual(before);
      expect(history.snapshots).toBe(n);
    }
    {
      const { editor, history } = makeEditor("refuse-unflagged");
      seedScenario(editor);
      const before = snapshot(editor);
      const n = history.snapshots;
      expect(editor.rippleInsertAt(5, video(CLIP_SRC, 0, 3, 0)).inserted).toBe(false);
      expect(snapshot(editor)).toEqual(before);
      expect(history.snapshots).toBe(n);
    }
    {
      const { editor, history } = makeEditor("refuse-empty-clip");
      seedScenario(editor);
      const before = snapshot(editor);
      const n = history.snapshots;
      expect(editor.rippleInsertAt(5, insertClip(0)).inserted).toBe(false);
      expect(snapshot(editor)).toEqual(before);
      expect(history.snapshots).toBe(n);
    }
  });
});

describe("resolveInsertLandingTime: the one landing rule (rippleInsertAt and the editor's caret)", () => {
  /** Main [rec 0-5][insert 5-8][rec 8-12], handed over in any order. */
  const main = () => {
    const ins = video(CLIP_SRC, 5, 8, 2);
    ins.setProps({ ...ins.getProps(), [INSERTED_CLIP_KEY]: true, fit: "fit" });
    return [video(REC_SRC, 0, 5, 0), ins, video(REC_SRC, 8, 12, 5)];
  };

  it("the exact time, the insert's nearer edge, a piece's edge within one frame, the end, 0", () => {
    expect(resolveInsertLandingTime(main(), 2.37)).toBe(2.37);
    expect(resolveInsertLandingTime(main(), 6.4)).toBe(5);
    expect(resolveInsertLandingTime(main(), 7.1)).toBe(8);
    expect(resolveInsertLandingTime(main(), 4.99)).toBe(5);
    expect(resolveInsertLandingTime(main(), 0.01)).toBe(0);
    expect(resolveInsertLandingTime(main(), 40)).toBe(12);
    expect(resolveInsertLandingTime(main(), -1)).toBe(0);
    expect(resolveInsertLandingTime([], 3)).toBe(0);
  });

  it("reads the elements in start order, whatever order they come in", () => {
    const reversed = main().reverse();
    expect(resolveInsertLandingTime(reversed, 6.4)).toBe(5);
    expect(resolveInsertLandingTime(reversed, 4.99)).toBe(5);
    expect(resolveInsertLandingTime(reversed, 40)).toBe(12);
  });
});
