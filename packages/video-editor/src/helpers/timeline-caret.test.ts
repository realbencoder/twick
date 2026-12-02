/**
 * Insert a clip into the video, Task B4: the two orange carets on the main track.
 * - The INSERT caret (a library video dragged over the video track) sits where rippleInsertAt will
 *   put the clip: the exact drop time, with the engine's own landing rules only (past the end: the
 *   end; within one frame of a piece edge: that edge; inside another insert: its nearer edge). Both
 *   read the one exported resolver (resolveInsertLandingTime); the parity test against the real
 *   engine's answer, time by time, fails if rippleInsertAt ever stops delegating to it.
 * - The REORDER caret never shows for an inserted clip (the engine refuses to reorder one).
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers timeline-caret
 */
import { describe, expect, it } from "vitest";
import { INSERTED_CLIP_KEY, TimelineEditor, Track, VideoElement, type TrackElement } from "@twick/timeline";
import { insertLandingTime, reorderSlotAt } from "./timeline-caret";

const CANVAS = { width: 1080, height: 1920 };
const REC = "https://cdn.example.com/media/org-1/recording.mp4";
const CLIP = "https://cdn.example.com/media/org-1/clip.mp4";
const FRAME = 1 / 30;

class TestEditor extends TimelineEditor {
  seed(tracks: Track[]): void {
    this.setTimelineData({ tracks, updatePlayerData: false });
  }
}

let n = 0;
function makeEditor(): TestEditor {
  const ctx = {
    contextId: `caret-${n++}`,
    setTotalDuration: () => {},
    setPresent: () => {},
    handleUndo: () => null,
    handleRedo: () => null,
    handleResetHistory: () => {},
    updateChangeLog: () => {},
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new TestEditor(ctx as any);
}

function video(src: string, s: number, e: number, time: number, inserted = false): VideoElement {
  const el = new VideoElement(src, CANVAS);
  el.setStart(s);
  el.setEnd(e);
  el.setStartAt(time);
  if (inserted) el.setProps({ ...el.getProps(), [INSERTED_CLIP_KEY]: true, fit: "fit", volume: 1 });
  return el;
}

/** Main: [rec 0-5 time 0][insert 5-8][rec 8-12 time 5]. */
function mainElements(): VideoElement[] {
  return [video(REC, 0, 5, 0), video(CLIP, 5, 8, 2, true), video(REC, 8, 12, 5)];
}

function mainTrack(els: TrackElement[]): Track {
  const t = new Track("Video", "video");
  const friend = t.createFriend();
  for (const el of els) friend.addElement(el, true);
  return t;
}

/** Where the real engine lands a 2 s insert asked for at `time`, on a fresh copy of the fixture. */
function engineLanding(time: number): number {
  const editor = makeEditor();
  editor.seed([mainTrack(mainElements())]);
  const result = editor.rippleInsertAt(time, video(CLIP, 0, 2, 0, true));
  expect(result.inserted).toBe(true);
  return result.at;
}

describe("insertLandingTime: the insert caret sits where rippleInsertAt puts the clip", () => {
  it("the exact time inside a recording piece (no magnetic snapping)", () => {
    expect(insertLandingTime(mainElements(), 2.37)).toBe(2.37);
    expect(insertLandingTime(mainElements(), 9.123)).toBe(9.123);
  });

  it("inside another insert: its nearer edge (an insert never splits an insert)", () => {
    expect(insertLandingTime(mainElements(), 6)).toBe(5);
    expect(insertLandingTime(mainElements(), 6.5)).toBe(5);
    expect(insertLandingTime(mainElements(), 7.2)).toBe(8);
  });

  it("within one frame of a piece edge: that edge (no sliver)", () => {
    expect(insertLandingTime(mainElements(), 0.01)).toBe(0);
    expect(insertLandingTime(mainElements(), 4.99)).toBe(5);
    expect(insertLandingTime(mainElements(), 8.02)).toBe(8);
  });

  it("past the end of the video: the end; before 0: 0", () => {
    expect(insertLandingTime(mainElements(), 30)).toBe(12);
    expect(insertLandingTime(mainElements(), -3)).toBe(0);
  });

  it("an empty main track lands at 0", () => {
    expect(insertLandingTime([], 4)).toBe(0);
  });

  it("agrees with the real engine at every sampled time", () => {
    const times = [0, 0.01, FRAME / 2, 1, 2.5, 4.97, 4.99, 5, 5.01, 6, 6.5, 6.51, 7.9, 8, 8.02, 10, 11.98, 12, 15];
    for (const t of times) {
      expect(insertLandingTime(mainElements(), t), `time ${t}`).toBeCloseTo(engineLanding(t), 9);
    }
  });

  it("reads the elements in start order, whatever order they are handed in", () => {
    const els = mainElements().reverse();
    expect(insertLandingTime(els, 6)).toBe(5);
    expect(insertLandingTime(els, 30)).toBe(12);
  });
});

describe("reorderSlotAt: the reorder caret's slot (null hides it)", () => {
  const recs = () => [video(REC, 0, 4, 0), video(REC, 4, 8, 4), video(REC, 8, 12, 8)];

  it("today's slot math for a recording piece: the midpoint rule, identity slots hidden", () => {
    const els = recs();
    const first = els[0].getId();
    expect(reorderSlotAt(els, first, 1)).toBeNull(); // its own slot
    expect(reorderSlotAt(els, first, 3)).toBeNull(); // the slot right after it is also identity
    expect(reorderSlotAt(els, first, 7)).toEqual({ slot: 2, boundaryTime: 8 });
    expect(reorderSlotAt(els, first, 11)).toEqual({ slot: 3, boundaryTime: 12 });
    expect(reorderSlotAt(els, first, 99)).toEqual({ slot: 3, boundaryTime: 12 });
    expect(reorderSlotAt(els, els[2].getId(), 0)).toEqual({ slot: 0, boundaryTime: 0 });
    expect(reorderSlotAt(els, els[2].getId(), -1)).toEqual({ slot: 0, boundaryTime: 0 });
  });

  it("an inserted clip being dragged never gets a caret, wherever the pointer is", () => {
    const els = mainElements();
    const insertId = els[1].getId();
    for (const t of [-1, 0, 1, 4, 6, 9, 11, 30]) expect(reorderSlotAt(els, insertId, t)).toBeNull();
  });

  it("a recording piece may still be dropped past an insert", () => {
    const els = mainElements();
    expect(reorderSlotAt(els, els[0].getId(), 11)).toEqual({ slot: 3, boundaryTime: 12 });
  });

  it("fewer than two clips, or an id not on the track: no caret", () => {
    expect(reorderSlotAt([video(REC, 0, 4, 0)], "x", 1)).toBeNull();
    expect(reorderSlotAt(recs(), "not-there", 1)).toBeNull();
  });

  it("reads the elements in start order", () => {
    const els = recs();
    const first = els[0].getId();
    expect(reorderSlotAt([...els].reverse(), first, 7)).toEqual({ slot: 2, boundaryTime: 8 });
  });
});
