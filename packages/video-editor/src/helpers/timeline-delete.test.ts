/**
 * Deleting from the timeline (deleteItem's mutation, extracted as deleteTimelineItems so it runs
 * here against a real engine). Insert a clip into the video, Task B2: an inserted block is cut out
 * of EVERY track with rippleDeleteRanges([[start, end]]) (rippleRemoveElement only closes the main
 * track and the captions, so layers and music would stay late), and the whole delete is ONE undo
 * entry that restores the post-insert state exactly.
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers timeline-delete
 */
import { describe, it, expect, vi } from "vitest";
import {
  AudioElement,
  CaptionElement,
  INSERTED_CLIP_KEY,
  TextElement,
  TimelineEditor,
  Track,
  TrackElement,
  VideoElement,
} from "@twick/timeline";
import { deleteCanvasElement, deleteTimelineItems } from "./timeline-delete";

const REC_SRC = "https://example.com/recording.mp4";
const CLIP_SRC = "https://cdn.example.com/media/org-1/clip.mp4";
const CANVAS = { width: 1080, height: 1920 };

class TestEditor extends TimelineEditor {
  seed(tracks: Track[]): void {
    this.setTimelineData({ tracks, updatePlayerData: false });
  }
}

/** An editor whose history behaves like undo-redo-context (deep-cloned past/present). */
function makeEditor(contextId: string) {
  const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
  const history = { past: [] as unknown[], present: null as unknown, snapshots: 0 };
  const ctx = {
    contextId,
    setTotalDuration: () => {},
    setPresent: (data: unknown) => {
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

function insertClip(): VideoElement {
  const el = video(CLIP_SRC, 0, 3, 2);
  el.setProps({ ...el.getProps(), [INSERTED_CLIP_KEY]: true, fit: "fit", volume: 0.8 });
  el.setMediaDuration(10);
  return el;
}

function track(name: string, type: string, els: TrackElement[]): Track {
  const t = new Track(name, type);
  const friend = t.createFriend();
  for (const el of els) friend.addElement(el, true);
  return t;
}

const r = (n: number) => Math.round(n * 1000) / 1000;

const elementsOf = (editor: TimelineEditor, name: string): TrackElement[] => [
  ...editor.getTimelineData()!.tracks.find((t) => t.getName() === name)!.getElements(),
];

const media = (editor: TimelineEditor, name: string) =>
  elementsOf(editor, name).map((el) => [r(el.getStart()), r(el.getEnd()), r((el.getProps()?.time ?? 0) as number)]);

const spans = (editor: TimelineEditor, name: string) =>
  elementsOf(editor, name).map((el) => [r(el.getStart()), r(el.getEnd())]);

const captionsOf = (editor: TimelineEditor) =>
  elementsOf(editor, "Subtitles").map((c) => ({
    text: (c as CaptionElement).getText(),
    s: r(c.getStart()),
    e: r(c.getEnd()),
    words: ((c.getProps()?.wordsMs ?? []) as number[]).map(r),
  }));

const snapshot = (editor: TimelineEditor) =>
  JSON.parse(JSON.stringify(editor.getTimelineData()!.tracks.map((t) => t.serialize())));

/**
 * Task B1's scenario after its insert: main [A 0-5][I 5-8 time 2][A' 8-13 time 5]; overlay video
 * 3-5 time 1 and 8-10 time 3; text copies 4.5-5 and 8-8.5; captions "one two" 4-5 and "three four"
 * 8.2-9; music 0-5 and 8-13 time 5.
 */
function seedAfterInsert(contextId: string, opts: { mainLocked?: boolean; insertedValue?: unknown } = {}) {
  const made = makeEditor(contextId);
  const cap = new CaptionElement("one two three four", 4, 6);
  cap.setProps({ ...(cap.getProps() ?? {}), wordsMs: [4000, 4500, 5200, 5600] });
  const text = new TextElement("Follow me for tips");
  text.setStart(4.5);
  text.setEnd(5.5);
  const music = new AudioElement("https://example.com/music.mp3");
  music.setStart(0);
  music.setEnd(10);
  music.setStartAt(0);
  made.editor.seed([
    track("Overlay", "video", [video("https://example.com/broll.mp4", 3, 7, 1)]),
    track("Text", "element", [text]),
    track("Video", "video", [video(REC_SRC, 0, 10, 0)]),
    track("Subtitles", "caption", [cap]),
    track("Music", "audio", [music]),
  ]);
  expect(made.editor.rippleInsertAt(5, insertClip())).toEqual({ inserted: true, at: 5 });
  // rippleInsertAt refuses an unflagged clip, so a look-alike is made by changing the flag after.
  if (opts.insertedValue !== undefined) {
    const ins = elementsOf(made.editor, "Video")[1];
    ins.setProps({ ...ins.getProps(), [INSERTED_CLIP_KEY]: opts.insertedValue });
  }
  if (opts.mainLocked) {
    const main = made.editor.getTimelineData()!.tracks.find((t) => t.getName() === "Video")!;
    main.setProps({ ...main.getProps(), locked: true });
  }
  return made;
}

const insertOf = (editor: TimelineEditor) => elementsOf(editor, "Video")[1];

describe("deleteTimelineItems: an inserted block ripples back on every track", () => {
  it("cuts [start, end] out of every track, as ONE undo entry", () => {
    const { editor, history } = seedAfterInsert("del-insert");
    const snapshotsBefore = history.snapshots;

    expect(deleteTimelineItems(editor, [insertOf(editor)])).toEqual({ removed: 1, keptLocked: 0 });

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(media(editor, "Video")).toEqual([
      [0, 5, 0],
      [5, 10, 5],
    ]);
    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [5, 7, 3],
    ]);
    expect(media(editor, "Music")).toEqual([
      [0, 5, 0],
      [5, 10, 5],
    ]);
    expect(spans(editor, "Text")).toEqual([
      [4.5, 5],
      [5, 5.5],
    ]);
    expect(captionsOf(editor)).toEqual([
      { text: "one two", s: 4, e: 5, words: [4000, 4500] },
      { text: "three four", s: 5.2, e: 6, words: [5200, 5600] },
    ]);
  });

  it("one undo restores the post-insert state exactly", () => {
    const { editor } = seedAfterInsert("del-insert-undo");
    const afterInsert = snapshot(editor);

    deleteTimelineItems(editor, [insertOf(editor)]);
    editor.undo();

    expect(snapshot(editor)).toEqual(afterInsert);
  });

  it("a selection of the insert and a layer is still ONE undo entry, and undo restores it exactly", () => {
    const { editor, history } = seedAfterInsert("del-mixed");
    const afterInsert = snapshot(editor);
    const snapshotsBefore = history.snapshots;
    const secondTextCopy = elementsOf(editor, "Text")[1];

    expect(deleteTimelineItems(editor, [secondTextCopy, insertOf(editor)])).toEqual({
      removed: 2,
      keptLocked: 0,
    });

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(spans(editor, "Text")).toEqual([[4.5, 5]]);
    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [5, 7, 3],
    ]);
    editor.undo();
    expect(snapshot(editor)).toEqual(afterInsert);
  });

  it("a recording piece BEFORE the insert and the insert: the insert is cut first, where it is shown", () => {
    const { editor, history } = seedAfterInsert("del-piece-and-insert");
    const afterInsert = snapshot(editor);
    const snapshotsBefore = history.snapshots;
    const [a, ins] = elementsOf(editor, "Video");

    expect(deleteTimelineItems(editor, [a, ins])).toEqual({ removed: 2, keptLocked: 0 });

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    // The insert's [5, 8] leaves every track first (the layers' gap is where it is shown), then A
    // goes by rippleRemoveElement on the cut timeline: main and captions close up, layers stay.
    expect(media(editor, "Video")).toEqual([[0, 5, 5]]);
    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [5, 7, 3],
    ]);
    expect(captionsOf(editor)).toEqual([{ text: "three four", s: 0.2, e: 1, words: [200, 600] }]);
    editor.undo();
    expect(snapshot(editor)).toEqual(afterInsert);
  });

  it("the insert and the recording piece AFTER it: that piece is found again on the cut timeline", () => {
    const { editor, history } = seedAfterInsert("del-insert-and-next");
    const snapshotsBefore = history.snapshots;
    const [, ins, next] = elementsOf(editor, "Video");

    expect(deleteTimelineItems(editor, [ins, next])).toEqual({ removed: 2, keptLocked: 0 });

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(media(editor, "Video")).toEqual([[0, 5, 0]]);
    // The second caption sat over the next piece (5.2-6 once the insert left), so it went with it.
    expect(captionsOf(editor)).toEqual([{ text: "one two", s: 4, e: 5, words: [4000, 4500] }]);
  });

  it("a flagged clip that is NOT on the main track is not an insert block: nothing else moves", () => {
    const { editor } = seedAfterInsert("del-flagged-overlay");
    const overlayPiece = elementsOf(editor, "Overlay")[0];
    overlayPiece.setProps({ ...overlayPiece.getProps(), [INSERTED_CLIP_KEY]: true });

    expect(deleteTimelineItems(editor, [overlayPiece])).toEqual({ removed: 1, keptLocked: 0 });

    expect(media(editor, "Overlay")).toEqual([[8, 10, 3]]);
    expect(media(editor, "Video")).toEqual([
      [0, 5, 0],
      [5, 8, 2],
      [8, 13, 5],
    ]);
  });

  it("a recording piece still goes by rippleRemoveElement: layers stay where they are", () => {
    const { editor } = seedAfterInsert("del-recording");
    const a = elementsOf(editor, "Video")[0];

    expect(deleteTimelineItems(editor, [a])).toEqual({ removed: 1, keptLocked: 0 });

    expect(media(editor, "Video")).toEqual([
      [0, 3, 2],
      [3, 8, 5],
    ]);
    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [8, 10, 3],
    ]);
  });

  it("a piece whose props.inserted is the string 'true' is not an insert: rippleRemoveElement", () => {
    const { editor } = seedAfterInsert("del-stringy", { insertedValue: "true" });

    deleteTimelineItems(editor, [insertOf(editor)]);

    expect(media(editor, "Video")).toEqual([
      [0, 5, 0],
      [5, 10, 5],
    ]);
    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [8, 10, 3],
    ]);
  });

  it("a locked main track keeps the insert and commits nothing", () => {
    const { editor, history } = seedAfterInsert("del-locked", { mainLocked: true });
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;

    expect(deleteTimelineItems(editor, [insertOf(editor)])).toEqual({ removed: 0, keptLocked: 1 });

    expect(snapshot(editor)).toEqual(before);
    expect(history.snapshots).toBe(snapshotsBefore);
  });

  it("the main track itself is never deleted, and other tracks still are", () => {
    const { editor } = seedAfterInsert("del-tracks");
    const tracks = editor.getTimelineData()!.tracks;
    const main = tracks.find((t) => t.getName() === "Video")!;
    const text = tracks.find((t) => t.getName() === "Text")!;

    expect(deleteTimelineItems(editor, [main, text])).toEqual({ removed: 1, keptLocked: 0 });

    const names = editor.getTimelineData()!.tracks.map((t) => t.getName());
    expect(names).toContain("Video");
    expect(names).not.toContain("Text");
  });
});

const subtitlesOf = (editor: TimelineEditor) =>
  editor.getTimelineData()!.tracks.find((t) => t.getName() === "Subtitles")!;

const lockTrack = (editor: TimelineEditor, name: string) => {
  const t = editor.getTimelineData()!.tracks.find((tr) => tr.getName() === name)!;
  t.setProps({ ...(t.getProps() ?? {}), locked: true });
};

/** A subtitle the creator put over the insert (inside its span), added through the engine. */
async function addCaptionOverInsert(editor: TimelineEditor): Promise<CaptionElement> {
  const cap = new CaptionElement("over the clip", 6, 7);
  await editor.addElementToTrack(subtitlesOf(editor), cap);
  return subtitlesOf(editor).getElementById(cap.getId()) as CaptionElement;
}

describe("R21: deleting an inserted clip, read live; subtitles inside it; two at once; locks", () => {
  it("reads the insert's range from the LIVE element, not a stale copy of the selection", async () => {
    const { editor } = seedAfterInsert("del-live-range");
    const stale = insertOf(editor); // [5, 8] as selected
    // An edit that rebuilds every track (a cut before it) moves the live insert to [4, 7].
    await editor.rippleDeleteRanges([[1, 2]]);
    expect(spans(editor, "Video")).toEqual([
      [0, 1],
      [1, 4],
      [4, 7],
      [7, 12],
    ]);
    expect([stale.getStart(), stale.getEnd()]).toEqual([5, 8]);

    expect(deleteTimelineItems(editor, [stale])).toEqual({ removed: 1, keptLocked: 0 });

    // The live [4, 7] left, not the stale [5, 8] (which would have cut recording and kept a sliver).
    expect(media(editor, "Video")).toEqual([
      [0, 1, 0],
      [1, 4, 2],
      [4, 9, 5],
    ]);
    expect(elementsOf(editor, "Video").some((el) => el.getProps()?.[INSERTED_CLIP_KEY] === true)).toBe(false);
  });

  it("a selected subtitle inside the insert's span goes with it, and is still recorded as removed", async () => {
    const { editor, history } = seedAfterInsert("del-caption-inside");
    const inner = await addCaptionOverInsert(editor);
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;

    expect(deleteTimelineItems(editor, [insertOf(editor), inner])).toEqual({ removed: 2, keptLocked: 0 });

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(captionsOf(editor).map((c) => c.text)).toEqual(["one two", "three four"]);
    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toEqual([inner.getId()]);
    // One undo takes back the cut AND the record.
    editor.undo();
    expect(snapshot(editor)).toEqual(before);
    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toBeUndefined();
  });

  it("an unselected subtitle inside the span is cut with it but NOT recorded (a cut is not a removal)", async () => {
    const { editor } = seedAfterInsert("del-caption-inside-unselected");
    await addCaptionOverInsert(editor);

    deleteTimelineItems(editor, [insertOf(editor)]);

    expect(captionsOf(editor).map((c) => c.text)).toEqual(["one two", "three four"]);
    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toBeUndefined();
  });

  it("two inserts in one selection: one multi-range cut, every track, ONE undo entry", () => {
    const { editor, history } = seedAfterInsert("del-two-inserts");
    expect(editor.rippleInsertAt(11, insertClip())).toEqual({ inserted: true, at: 11 });
    expect(media(editor, "Video")).toEqual([
      [0, 5, 0],
      [5, 8, 2],
      [8, 11, 5],
      [11, 14, 2],
      [14, 16, 8],
    ]);
    const afterInserts = snapshot(editor);
    const snapshotsBefore = history.snapshots;
    const [, first, , second] = elementsOf(editor, "Video");

    expect(deleteTimelineItems(editor, [second, first])).toEqual({ removed: 2, keptLocked: 0 });

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(media(editor, "Video")).toEqual([
      [0, 5, 0],
      [5, 8, 5],
      [8, 10, 8],
    ]);
    expect(media(editor, "Music")).toEqual([
      [0, 5, 0],
      [5, 8, 5],
      [8, 10, 8],
    ]);
    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [5, 7, 3],
    ]);
    expect(captionsOf(editor)).toEqual([
      { text: "one two", s: 4, e: 5, words: [4000, 4500] },
      { text: "three four", s: 5.2, e: 6, words: [5200, 5600] },
    ]);
    editor.undo();
    expect(snapshot(editor)).toEqual(afterInserts);
  });

  it("a locked Subtitles track does not stop the ripple (other tracks' locks are ignored, like rippleInsertAt)", () => {
    const { editor, history } = seedAfterInsert("del-subs-locked");
    lockTrack(editor, "Subtitles");
    const snapshotsBefore = history.snapshots;

    expect(deleteTimelineItems(editor, [insertOf(editor)])).toEqual({ removed: 1, keptLocked: 0 });

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(media(editor, "Video")).toEqual([
      [0, 5, 0],
      [5, 10, 5],
    ]);
    expect(captionsOf(editor)).toEqual([
      { text: "one two", s: 4, e: 5, words: [4000, 4500] },
      { text: "three four", s: 5.2, e: 6, words: [5200, 5600] },
    ]);
  });

  it("a locked Subtitles track and a selected subtitle inside the span: it is gone, so it counts as removed and is recorded", async () => {
    const { editor } = seedAfterInsert("del-subs-locked-inner");
    const inner = await addCaptionOverInsert(editor);
    lockTrack(editor, "Subtitles");

    expect(deleteTimelineItems(editor, [insertOf(editor), inner])).toEqual({ removed: 2, keptLocked: 0 });

    expect(captionsOf(editor).map((c) => c.text)).toEqual(["one two", "three four"]);
    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toEqual([inner.getId()]);
  });

  it("a subtitle on a locked Subtitles track that is NOT inside the span is still kept", () => {
    const { editor } = seedAfterInsert("del-subs-locked-outer");
    lockTrack(editor, "Subtitles");
    const outer = elementsOf(editor, "Subtitles")[0];

    expect(deleteTimelineItems(editor, [insertOf(editor), outer])).toEqual({ removed: 1, keptLocked: 1 });

    expect(captionsOf(editor).map((c) => c.text)).toEqual(["one two", "three four"]);
    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toBeUndefined();
  });
});

describe("R21: the canvas right-click Delete goes through the same delete (deleteCanvasElement)", () => {
  it("an inserted clip deleted on the canvas ripples back on every track, ONE undo entry", () => {
    const { editor, history } = seedAfterInsert("canvas-insert");
    const afterInsert = snapshot(editor);
    const snapshotsBefore = history.snapshots;

    expect(deleteCanvasElement(editor, insertOf(editor).getId())).toBe("deleted");

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(media(editor, "Video")).toEqual([
      [0, 5, 0],
      [5, 10, 5],
    ]);
    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [5, 7, 3],
    ]);
    expect(media(editor, "Music")).toEqual([
      [0, 5, 0],
      [5, 10, 5],
    ]);
    editor.undo();
    expect(snapshot(editor)).toEqual(afterInsert);
  });

  it("a locked track keeps the element: 'locked', nothing commits", () => {
    const { editor, history } = seedAfterInsert("canvas-locked", { mainLocked: true });
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;

    expect(deleteCanvasElement(editor, insertOf(editor).getId())).toBe("locked");

    expect(snapshot(editor)).toEqual(before);
    expect(history.snapshots).toBe(snapshotsBefore);
  });

  it("an id on no track: 'missing', nothing commits", () => {
    const { editor, history } = seedAfterInsert("canvas-missing");
    const snapshotsBefore = history.snapshots;
    expect(deleteCanvasElement(editor, "e-not-there")).toBe("missing");
    expect(history.snapshots).toBe(snapshotsBefore);
  });

  it("a subtitle is recorded as removed in the same undo entry, as before", () => {
    const { editor, history } = seedAfterInsert("canvas-subtitle");
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;
    const cap = elementsOf(editor, "Subtitles")[0];

    expect(deleteCanvasElement(editor, cap.getId())).toBe("deleted");

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(captionsOf(editor).map((c) => c.text)).toEqual(["three four"]);
    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toEqual([cap.getId()]);
    editor.undo();
    expect(snapshot(editor)).toEqual(before);
  });

  it("a recording piece still goes by rippleRemoveElement: layers stay where they are, ONE undo entry", () => {
    const { editor, history } = seedAfterInsert("canvas-recording");
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;
    expect(deleteCanvasElement(editor, elementsOf(editor, "Video")[0].getId())).toBe("deleted");
    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(media(editor, "Video")).toEqual([
      [0, 3, 2],
      [3, 8, 5],
    ]);
    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [8, 10, 3],
    ]);
    editor.undo();
    expect(snapshot(editor)).toEqual(before);
  });

  it("an inserted clip whose cut does not land: 'failed', nothing changes (the caller keeps the selection)", () => {
    const { editor, history } = seedAfterInsert("canvas-failed");
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;
    // The engine answers without committing (as a refused cut does).
    vi.spyOn(editor, "rippleDeleteRanges").mockImplementation(async () => {});

    expect(deleteCanvasElement(editor, insertOf(editor).getId())).toBe("failed");

    expect(snapshot(editor)).toEqual(before);
    expect(history.snapshots).toBe(snapshotsBefore);
  });
});

/** Main [rec 0-5][rec 5-10], an empty Subtitles track, then a subtitle at 6-7 inside the second piece. */
async function seedNoInsert(contextId: string, subtitlesLocked: boolean) {
  const made = makeEditor(contextId);
  made.editor.seed([
    track("Video", "video", [video(REC_SRC, 0, 5, 0), video(REC_SRC, 5, 10, 5)]),
    track("Subtitles", "caption", []),
  ]);
  const inner = await addCaptionOverInsert(made.editor);
  if (subtitlesLocked) lockTrack(made.editor, "Subtitles");
  const piece = elementsOf(made.editor, "Video")[1];
  return { ...made, inner, piece };
}

describe("no insert in the delete: the shipped delete's counts and records exactly (2a2edf4 deleteItem)", () => {
  it("[recording piece, a subtitle inside it], unlocked: removed 2, the subtitle recorded though the piece's ripple took it first", async () => {
    const { editor, piece, inner } = await seedNoInsert("noins-unlocked", false);
    expect(deleteTimelineItems(editor, [piece, inner])).toEqual({ removed: 2, keptLocked: 0 });
    expect(elementsOf(editor, "Subtitles")).toHaveLength(0);
    // A later give-back over that footage must not bring back a subtitle the creator deleted.
    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toEqual([inner.getId()]);
  });

  it("[recording piece, a subtitle inside it], Subtitles locked: removed 1, kept 1, nothing recorded", async () => {
    const { editor, piece, inner } = await seedNoInsert("noins-locked", true);
    expect(deleteTimelineItems(editor, [piece, inner])).toEqual({ removed: 1, keptLocked: 1 });
    expect(elementsOf(editor, "Subtitles")).toHaveLength(0);
    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toBeUndefined();
  });

  it("[the subtitle first, then the piece], unlocked: it is live at its turn, so it is recorded (as today)", async () => {
    const { editor, piece, inner } = await seedNoInsert("noins-unlocked-rev", false);
    expect(deleteTimelineItems(editor, [inner, piece])).toEqual({ removed: 2, keptLocked: 0 });
    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toEqual([inner.getId()]);
  });

  it("[the subtitle first, then the piece], Subtitles locked: kept 1, removed 1, nothing recorded (as today)", async () => {
    const { editor, piece, inner } = await seedNoInsert("noins-locked-rev", true);
    expect(deleteTimelineItems(editor, [inner, piece])).toEqual({ removed: 1, keptLocked: 1 });
    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toBeUndefined();
  });

  it("with an insert in the delete, a selected subtitle the cut did NOT take keeps the shipped rules (unlocked: recorded)", async () => {
    // A subtitle already gone BEFORE this delete (a cut removed it; the selection is stale): not
    // taken by this batch's insert cut, so the shipped path: lock first, then counted removed and
    // recorded (the creator selected it and pressed Delete).
    const { editor } = seedAfterInsert("ins-stale-caption");
    const goneEarlier = elementsOf(editor, "Subtitles")[0]; // "one two" 4-5
    await editor.rippleDeleteRanges([[3.9, 5]]);
    expect(subtitlesOf(editor).getElementById(goneEarlier.getId())).toBeUndefined();

    expect(deleteTimelineItems(editor, [insertOf(editor), goneEarlier])).toEqual({ removed: 2, keptLocked: 0 });

    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toEqual([goneEarlier.getId()]);
  });

  it("the same stale subtitle on a LOCKED Subtitles track: kept (lock first), nothing recorded", async () => {
    const { editor } = seedAfterInsert("ins-stale-caption-locked");
    const goneEarlier = elementsOf(editor, "Subtitles")[0];
    await editor.rippleDeleteRanges([[3.9, 5]]);
    lockTrack(editor, "Subtitles");

    expect(deleteTimelineItems(editor, [insertOf(editor), goneEarlier])).toEqual({ removed: 1, keptLocked: 1 });

    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toBeUndefined();
  });

  it("with an insert in the delete and Subtitles locked, a selected subtitle outside its span is still kept", async () => {
    const { editor } = seedAfterInsert("ins-locked-outer-2");
    const inner = await addCaptionOverInsert(editor);
    lockTrack(editor, "Subtitles");
    const outer = elementsOf(editor, "Subtitles").find((c) => (c as CaptionElement).getText() === "one two")!;

    expect(deleteTimelineItems(editor, [insertOf(editor), inner, outer])).toEqual({ removed: 2, keptLocked: 1 });

    expect(subtitlesOf(editor).getProps()?.removedSourceIds).toEqual([inner.getId()]);
    expect(captionsOf(editor).map((c) => c.text)).toEqual(["one two", "three four"]);
  });
});

/**
 * An insert already in place (main [rec 0-5][insert 5-8][rec 8-13 time 5]) with, on other tracks, a
 * music bed spanning it (2-11) and a b-roll crossing its end (6.5-9). Seeded directly: rippleInsertAt
 * would have split the bed at the insert.
 */
function seedWithBed(contextId: string, opts: { bedLocked?: boolean } = {}) {
  const made = makeEditor(contextId);
  const ins = insertClip();
  ins.setStart(5);
  ins.setEnd(8);
  const bed = new AudioElement("https://example.com/bed.mp3");
  bed.setStart(2);
  bed.setEnd(11);
  bed.setStartAt(0);
  made.editor.seed([
    track("Broll", "video", [video("https://example.com/broll.mp4", 6.5, 9, 1)]),
    track("Video", "video", [video(REC_SRC, 0, 5, 0), ins, video(REC_SRC, 8, 13, 5)]),
    track("Bed", "audio", [bed]),
  ]);
  if (opts.bedLocked) lockTrack(made.editor, "Bed");
  return made;
}

describe("an insert deleted with a selected element on another track that spans or crosses it (review M3)", () => {
  it("a music bed spanning the insert is deleted, not split into two halves that stay; ONE undo entry", () => {
    const { editor, history } = seedWithBed("bed-spans");
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;
    const bed = elementsOf(editor, "Bed")[0];

    expect(deleteTimelineItems(editor, [insertOf(editor), bed])).toEqual({ removed: 2, keptLocked: 0 });

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(elementsOf(editor, "Bed")).toHaveLength(0);
    expect(media(editor, "Video")).toEqual([
      [0, 5, 0],
      [5, 10, 5],
    ]);
    editor.undo();
    expect(snapshot(editor)).toEqual(before);
  });

  it("a b-roll crossing the insert's end is deleted (not left trimmed)", () => {
    const { editor } = seedWithBed("broll-crosses");
    const broll = elementsOf(editor, "Broll")[0];

    expect(deleteTimelineItems(editor, [broll, insertOf(editor)])).toEqual({ removed: 2, keptLocked: 0 });

    expect(elementsOf(editor, "Broll")).toHaveLength(0);
  });

  it("a music bed on a LOCKED track: kept and counted kept (the ripple still cuts the insert's span out of it)", () => {
    const { editor } = seedWithBed("bed-locked", { bedLocked: true });
    const bed = elementsOf(editor, "Bed")[0];

    expect(deleteTimelineItems(editor, [insertOf(editor), bed])).toEqual({ removed: 1, keptLocked: 1 });

    expect(spans(editor, "Bed")).toEqual([
      [2, 5],
      [5, 8],
    ]);
  });

  it("an unselected bed is only cut, as before", () => {
    const { editor } = seedWithBed("bed-unselected");

    expect(deleteTimelineItems(editor, [insertOf(editor)])).toEqual({ removed: 1, keptLocked: 0 });

    expect(spans(editor, "Bed")).toEqual([
      [2, 5],
      [5, 8],
    ]);
    expect(spans(editor, "Broll")).toEqual([[5, 6]]);
  });
});
