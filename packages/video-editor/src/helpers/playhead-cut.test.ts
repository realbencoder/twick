/**
 * resolveSplitTarget never returns an inserted clip (insert a clip into the video, Task B2): the
 * block is one piece, so a Split that would land on it refuses with `inserted-clip`, with no
 * fallback to anything else. Overlays sitting over the insert still split when selected, and the
 * recording keeps splitting exactly as before.
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers playhead-cut
 */
import { describe, it, expect } from "vitest";
import { Track, TRACK_TYPES, VideoElement, INSERTED_CLIP_KEY } from "@twick/timeline";
import { resolveSplitTarget, playheadCutMessage, legacySplitButton } from "./playhead-cut";

const SIZE = { width: 1080, height: 1920 };
const REC = "https://cdn.example.com/users/o1/master.mp4";
const CLIP = "https://cdn.example.com/media/o1/clip.mp4";

function clip(id: string, src: string, s: number, e: number, time = 0) {
  const el = new VideoElement(src, SIZE);
  el.setId(id);
  el.setStart(s);
  el.setEnd(e);
  el.setStartAt(time);
  return el;
}

/** Main [a 0-5][ins 5-8, inserted][b 8-13]; an overlay 6-7.5 over the insert; B-roll 1-3. */
function fixture(opts: { mainLocked?: boolean; insertedValue?: unknown } = {}) {
  const main = new Track("Video", TRACK_TYPES.VIDEO);
  const a = clip("a", REC, 0, 5, 0);
  const ins = clip("ins", CLIP, 5, 8, 2);
  ins.setProps({ ...ins.getProps(), [INSERTED_CLIP_KEY]: opts.insertedValue ?? true, fit: "fit" });
  const b = clip("b", REC, 8, 13, 5);
  for (const el of [a, ins, b]) main.createFriend().addElement(el, true);
  if (opts.mainLocked) main.setProps({ ...main.getProps(), locked: true });

  const overlay = new Track("Overlay", TRACK_TYPES.VIDEO);
  const over = clip("over", "https://cdn.example.com/media/o1/broll.mp4", 6, 7.5, 0);
  const early = clip("early", "https://cdn.example.com/media/o1/broll2.mp4", 1, 3, 0);
  overlay.createFriend().addElement(early, true);
  overlay.createFriend().addElement(over, true);
  return { main, overlay, a, ins, b, over, early, tracks: [main, overlay] as Track[] };
}

describe("resolveSplitTarget: an inserted clip is never split", () => {
  it("nothing selected, playhead inside the insert: refuses inserted-clip", () => {
    const f = fixture();
    expect(resolveSplitTarget(null, f.tracks, 6.5)).toEqual({ kind: "refuse", reason: "inserted-clip" });
  });

  it("the insert selected, playhead inside it: refuses inserted-clip (no fallback)", () => {
    const f = fixture();
    expect(resolveSplitTarget(f.ins, f.tracks, 6.5)).toEqual({ kind: "refuse", reason: "inserted-clip" });
  });

  it("a clip selected elsewhere, playhead inside the insert: refuses inserted-clip, never another clip", () => {
    const f = fixture();
    expect(resolveSplitTarget(f.early, f.tracks, 5.5)).toEqual({ kind: "refuse", reason: "inserted-clip" });
  });

  it("the main track locked, playhead inside the insert: says inserted-clip (unlocking would not help)", () => {
    const f = fixture({ mainLocked: true });
    expect(resolveSplitTarget(null, f.tracks, 6.5)).toEqual({ kind: "refuse", reason: "inserted-clip" });
    expect(resolveSplitTarget(f.early, f.tracks, 6.5)).toEqual({ kind: "refuse", reason: "inserted-clip" });
    expect(resolveSplitTarget(f.ins, f.tracks, 6.5)).toEqual({ kind: "refuse", reason: "inserted-clip" });
  });

  it("at the insert's own start: inserted-clip, not near-edge (moving the playhead would not help)", () => {
    const f = fixture();
    expect(resolveSplitTarget(f.ins, f.tracks, 5)).toEqual({ kind: "refuse", reason: "inserted-clip" });
    expect(resolveSplitTarget(null, f.tracks, 5)).toEqual({ kind: "refuse", reason: "inserted-clip" });
  });

  it("an overlay selected over the insert, playhead on it: splits the overlay", () => {
    const f = fixture();
    const res = resolveSplitTarget(f.over, f.tracks, 6.8);
    expect(res).toEqual({ kind: "split", element: f.over, selectionWasTarget: true });
  });

  it("the recording on either side of the insert still splits", () => {
    const f = fixture();
    expect(resolveSplitTarget(null, f.tracks, 2.5)).toEqual({ kind: "split", element: f.a, selectionWasTarget: false });
    expect(resolveSplitTarget(null, f.tracks, 10)).toEqual({ kind: "split", element: f.b, selectionWasTarget: false });
  });

  it("is strict: a piece whose props.inserted is the string 'true' is not an insert and splits", () => {
    const f = fixture({ insertedValue: "true" });
    expect(resolveSplitTarget(null, f.tracks, 6.5)).toEqual({ kind: "split", element: f.ins, selectionWasTarget: false });
  });

  it("the refusal says why in plain words", () => {
    const message = playheadCutMessage("split", "inserted-clip");
    expect(message).toBe("An inserted clip can't be split. Trim its ends instead.");
    expect(message).not.toMatch(/—/);
    for (const action of ["delete-before", "delete-after"] as const) {
      expect(typeof playheadCutMessage(action, "inserted-clip")).toBe("string");
    }
  });
});

describe("legacySplitButton: the Scissors for hosts that pass onSplit (no playheadCut)", () => {
  it("a selected inserted clip under the playhead: disabled, with the reason", () => {
    const f = fixture();
    expect(legacySplitButton(f.ins, 6.5)).toEqual({
      enabled: false,
      title: "An inserted clip can't be split. Trim its ends instead.",
    });
  });

  it("the reason holds even with the playhead off the insert", () => {
    const f = fixture();
    expect(legacySplitButton(f.ins, 2).enabled).toBe(false);
  });

  it("today's states, unchanged, for everything else", () => {
    const f = fixture();
    expect(legacySplitButton(null, 2)).toEqual({ enabled: false, title: "Select a clip to split" });
    expect(legacySplitButton(f.main, 2)).toEqual({ enabled: false, title: "Select a clip to split" });
    expect(legacySplitButton(f.a, 2)).toEqual({ enabled: true, title: "Split at playhead" });
    expect(legacySplitButton(f.over, 7)).toEqual({ enabled: true, title: "Split at playhead" });
    expect(legacySplitButton(f.a, 0.01)).toEqual({
      enabled: false,
      title: "Too close to the edge of the clip to split",
    });
    expect(legacySplitButton(f.a, 9)).toEqual({
      enabled: false,
      title: "Move the playhead over the selected clip to split it",
    });
  });

  it("a flag that is not exactly true still splits", () => {
    const f = fixture({ insertedValue: "true" });
    expect(legacySplitButton(f.ins, 6.5)).toEqual({ enabled: true, title: "Split at playhead" });
  });
});
