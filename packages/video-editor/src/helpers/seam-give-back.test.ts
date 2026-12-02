/**
 * Give-back for an inserted block (insert a clip into the video, Task B2). The block is trimmed
 * like any main-track clip (shortening already closes up through closeVideoTrackGaps), and it may
 * grow back up to its OWN file: on the right `fileDuration - outPoint` (outPoint = time + span x
 * rate), on the left its in-point `time`. Its budget never comes from a neighbour's source, and a
 * recording piece's budget never comes from an insert's, whatever their srcs say (the flag
 * decides, never a src comparison).
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers seam-give-back
 */
import { describe, it, expect } from "vitest";
import {
  AudioElement,
  CaptionElement,
  INSERTED_CLIP_KEY,
  TextElement,
  TimelineEditor,
  Track,
  TrackElement,
  TRACK_TYPES,
  VideoElement,
} from "@twick/timeline";
import {
  planSeamGiveBack,
  planSeamGiveBackStart,
  reclaimableSeconds,
  reclaimMapForTrack,
  seamSourceBudget,
  startReclaimMapForTrack,
  tailReclaimForTrack,
  type SeamGiveBackPlan,
} from "./seam-give-back";

const REC_SRC = "https://example.com/recording.mp4";
const CLIP_SRC = "https://cdn.example.com/media/org-1/clip.mp4";
const CANVAS = { width: 1080, height: 1920 };

function video(src: string, s: number, e: number, time: number, id?: string): VideoElement {
  const el = new VideoElement(src, CANVAS);
  if (id) el.setId(id);
  el.setStart(s);
  el.setEnd(e);
  el.setStartAt(time);
  return el;
}

/** An inserted clip on the timeline at [s, e], reading its file from `time`. */
function inserted(
  s: number,
  e: number,
  time: number,
  opts: { src?: string; fileDuration?: number; rate?: number; id?: string } = {}
): VideoElement {
  const el = video(opts.src ?? CLIP_SRC, s, e, time, opts.id ?? "ins");
  el.setProps({
    ...el.getProps(),
    [INSERTED_CLIP_KEY]: true,
    fit: "fit",
    ...(opts.rate ? { playbackRate: opts.rate } : {}),
  });
  if (opts.fileDuration) el.setMediaDuration(opts.fileDuration);
  return el;
}

function track(name: string, type: string, els: TrackElement[]): Track {
  const t = new Track(name, type);
  const friend = t.createFriend();
  for (const el of els) friend.addElement(el, true);
  return t;
}

const near = (n: number) => Math.round(n * 1e6) / 1e6;

describe("seam budgets: an inserted block grows back within its own file", () => {
  /** Main [a 0-5][ins 5-8 time 2][b 8-13 time 5], the insert's file 10 s long. */
  const interior = (insertOpts: Parameters<typeof inserted>[3] = { fileDuration: 10 }) => {
    const a = video(REC_SRC, 0, 5, 0, "a");
    const ins = inserted(5, 8, 2, insertOpts);
    const b = video(REC_SRC, 8, 13, 5, "b");
    return { a, ins, b, main: track("Video", TRACK_TYPES.VIDEO, [a, ins, b]) };
  };

  it("right edge: fileDuration - (time + span), though the neighbour is another file", () => {
    const { a, ins, b, main } = interior();
    expect(near(seamSourceBudget(ins, b, [a, ins, b]))).toBe(5);
    expect(near(reclaimableSeconds(main, "ins"))).toBe(5);
  });

  it("right edge at a playback rate: the source budget becomes timeline seconds / rate", () => {
    // time 2, 1.5 s on the timeline at 2x reads source 2-5: 5 s of file left, 2.5 s of timeline.
    const a = video(REC_SRC, 0, 5, 0, "a");
    const ins = inserted(5, 6.5, 2, { fileDuration: 10, rate: 2 });
    const b = video(REC_SRC, 6.5, 11.5, 5, "b");
    const main = track("Video", TRACK_TYPES.VIDEO, [a, ins, b]);
    expect(near(seamSourceBudget(ins, b, [a, ins, b]))).toBe(5);
    expect(near(reclaimableSeconds(main, "ins"))).toBe(2.5);
  });

  it("right edge: nothing when the file's length is unknown, or the clip already ends at it", () => {
    const unknown = interior({});
    expect(seamSourceBudget(unknown.ins, unknown.b, [unknown.a, unknown.ins, unknown.b])).toBe(0);
    expect(reclaimMapForTrack(unknown.main).has("ins")).toBe(false);

    const atEnd = interior({ fileDuration: 5 });
    expect(seamSourceBudget(atEnd.ins, atEnd.b, [atEnd.a, atEnd.ins, atEnd.b])).toBe(0);
    expect(reclaimMapForTrack(atEnd.main).has("ins")).toBe(false);
  });

  it("left edge: its in-point, down to the start of its file", () => {
    expect(near(startReclaimMapForTrack(interior().main).get("ins") ?? 0)).toBe(2);
    const fromZero = interior();
    fromZero.ins.setStartAt(0);
    expect(startReclaimMapForTrack(fromZero.main).has("ins")).toBe(false);
  });

  it("the recording on either side of an insert takes nothing across it", () => {
    const { main } = interior();
    expect(reclaimMapForTrack(main).has("a")).toBe(false);
    expect(startReclaimMapForTrack(main).has("b")).toBe(false);
  });

  it("the flag decides, never the src: an insert reading the recording's own file keeps both apart", () => {
    // Every piece names REC_SRC. Compared by src, `a` would take 5 s from b's in-point and `b` 5 s
    // from a's out-point across the insert, and the insert none (b reads past its in-point).
    const a = video(REC_SRC, 0, 5, 0, "a");
    const ins = inserted(5, 8, 20, { src: REC_SRC, fileDuration: 30 });
    const b = video(REC_SRC, 8, 13, 10, "b");
    const main = track("Video", TRACK_TYPES.VIDEO, [a, ins, b]);

    expect(reclaimMapForTrack(main).has("a")).toBe(false);
    expect(startReclaimMapForTrack(main).has("b")).toBe(false);
    expect(near(reclaimableSeconds(main, "ins"))).toBe(7); // 30 - (20 + 3)
    expect(near(startReclaimMapForTrack(main).get("ins") ?? 0)).toBe(20);
  });

  it("an insert elsewhere on the track, even reading the recording's file, never limits a recording seam", () => {
    // a|b is a cut seam (1 s removed). The insert later on the track reads source 5.5-8.5 of the
    // same file name: by src, it would cap a at 0.5 s (right) and b at nothing (left).
    const a = video(REC_SRC, 0, 5, 0, "a");
    const b = video(REC_SRC, 5, 9, 6, "b");
    const ins = inserted(9, 12, 5.5, { src: REC_SRC, fileDuration: 30 });
    const main = track("Video", TRACK_TYPES.VIDEO, [a, b, ins]);
    expect(near(seamSourceBudget(a, b, [a, b, ins]))).toBe(1);
    expect(near(reclaimableSeconds(main, "a"))).toBe(1);
    expect(near(startReclaimMapForTrack(main).get("b") ?? 0)).toBe(1);
  });

  it("an insert as the LAST clip: its tail is its own file, never limited by the recording", () => {
    const a = video(REC_SRC, 0, 5, 0, "a");
    const main = track("Video", TRACK_TYPES.VIDEO, [a, inserted(5, 8, 20, { src: REC_SRC, fileDuration: 30 })]);
    expect(near(tailReclaimForTrack(main) ?? -1)).toBe(7); // 30 - (20 + 3)

    // A recording piece reading later in the same src does not cap it (by src it would, to 1 s).
    const later = video(REC_SRC, 0, 5, 24, "later");
    const main2 = track("Video", TRACK_TYPES.VIDEO, [later, inserted(5, 8, 20, { src: REC_SRC, fileDuration: 30, id: "ins2" })]);
    expect(near(tailReclaimForTrack(main2) ?? -1)).toBe(7);
  });

  it("recording pieces keep their budgets exactly as before (cut seam, then a split seam)", () => {
    const a = video(REC_SRC, 0, 5, 0, "a");
    const b = video(REC_SRC, 5, 9, 6, "b");
    const c = video(REC_SRC, 9, 12, 10, "c");
    const main = track("Video", TRACK_TYPES.VIDEO, [a, b, c]);
    expect(near(reclaimableSeconds(main, "a"))).toBe(1);
    expect(reclaimMapForTrack(main).has("b")).toBe(false);
    expect(near(startReclaimMapForTrack(main).get("b") ?? 0)).toBe(1);
  });
});

// ── The B1 scenario, through the engine ─────────────────────────────────────────────────────────

class TestEditor extends TimelineEditor {
  seed(tracks: Track[]): void {
    this.setTimelineData({ tracks, updatePlayerData: false });
  }
}

function makeEditor(contextId: string): TestEditor {
  const ctx = {
    contextId,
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

/** Task B1's scenario, then the clip (3 s from time 2 of a file `fileDuration` long) inserted at 5. */
function seedAfterInsert(contextId: string, fileDuration: number): TestEditor {
  const editor = makeEditor(contextId);
  const cap = new CaptionElement("one two three four", 4, 6);
  cap.setProps({ ...(cap.getProps() ?? {}), wordsMs: [4000, 4500, 5200, 5600] });
  const text = new TextElement("Follow me for tips");
  text.setStart(4.5);
  text.setEnd(5.5);
  const music = new AudioElement("https://example.com/music.mp3");
  music.setStart(0);
  music.setEnd(10);
  music.setStartAt(0);
  editor.seed([
    track("Overlay", "video", [video("https://example.com/broll.mp4", 3, 7, 1)]),
    track("Text", "element", [text]),
    track("Video", "video", [video(REC_SRC, 0, 10, 0)]),
    track("Subtitles", "caption", [cap]),
    track("Music", "audio", [music]),
  ]);
  const clip = inserted(0, 3, 2, { fileDuration, id: "ins" });
  expect(editor.rippleInsertAt(5, clip)).toEqual({ inserted: true, at: 5 });
  return editor;
}

const r = (n: number) => Math.round(n * 1000) / 1000;

const tracksOf = (editor: TimelineEditor) => editor.getTimelineData()!.tracks;
const mainOf = (editor: TimelineEditor) => tracksOf(editor).find((t) => t.getName() === "Video")!;
const elementsOf = (editor: TimelineEditor, name: string): TrackElement[] => [
  ...tracksOf(editor).find((t) => t.getName() === name)!.getElements(),
];
const media = (editor: TimelineEditor, name: string) =>
  elementsOf(editor, name).map((el) => [r(el.getStart()), r(el.getEnd()), r((el.getProps()?.time ?? 0) as number)]);

/** Every track's [id, start, end, in-point, words] in array order: the whole layout. */
const layout = (editor: TimelineEditor) =>
  tracksOf(editor).map((t) => [
    t.getName(),
    t.getElements().map((el) => [
      el.getId(),
      r(el.getStart()),
      r(el.getEnd()),
      r((el.getProps()?.time ?? 0) as number),
      ((el.getProps()?.wordsMs ?? []) as number[]).map(r),
    ]),
  ]);

/** The hook's trim commit (use-timeline-manager onElementDrag): the patch, then the magnetic close. */
async function trim(editor: TimelineEditor, id: string, s: number, e: number, newInPoint?: number) {
  if (newInPoint !== undefined) (mainOf(editor).getElementById(id) as VideoElement).setStartAt(newInPoint);
  editor.batchHistory(() => editor.updateElements([{ elementId: id, updates: { s, e } }]));
  await editor.closeVideoTrackGaps();
}

/** The hook's give-back commit: the plan's geometry, then its props-only patch, one batch. */
function applyPlan(editor: TimelineEditor, plan: SeamGiveBackPlan) {
  editor.batchHistory(() => {
    editor.updateElements(plan.updates);
    if (plan.propUpdates.length > 0) {
      editor.updateElements(plan.propUpdates.map((p) => ({ elementId: p.elementId, updates: { props: p.props } })));
    }
  });
}

describe("trim an inserted block, then grow it back (Task B1's scenario)", () => {
  it("trimming its right edge in by 1 s closes up: the overlay's second half and the music move left by 1 s", async () => {
    const editor = seedAfterInsert("gb-trim-right", 10);

    await trim(editor, "ins", 5, 7);

    expect(media(editor, "Video")).toEqual([
      [0, 5, 0],
      [5, 7, 2],
      [7, 12, 5],
    ]);
    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [7, 9, 3],
    ]);
    expect(media(editor, "Music")).toEqual([
      [0, 5, 0],
      [7, 12, 5],
    ]);
  });

  it("growing it back by 1 s is allowed and puts every track back exactly where the insert left it", async () => {
    const editor = seedAfterInsert("gb-grow-right", 10);
    const afterInsert = layout(editor);
    await trim(editor, "ins", 5, 7);

    expect(near(reclaimableSeconds(mainOf(editor), "ins"))).toBe(6); // 10 - (2 + 2)
    const plan = planSeamGiveBack(tracksOf(editor), "ins", 8);
    expect(plan).not.toBeNull();
    expect(near(plan!.delta)).toBe(1);
    applyPlan(editor, plan!);

    expect(layout(editor)).toEqual(afterInsert);
  });

  it("growing past the end of its file is refused: clamped at the file's end, then nothing more", async () => {
    // The file is 5 s long, so the insert (time 2, 3 s) ends exactly at the end of its file.
    const editor = seedAfterInsert("gb-file-end", 5);
    const afterInsert = layout(editor);
    expect(reclaimableSeconds(mainOf(editor), "ins")).toBe(0);
    expect(planSeamGiveBack(tracksOf(editor), "ins", 9)).toBeNull();

    await trim(editor, "ins", 5, 7);
    expect(near(reclaimableSeconds(mainOf(editor), "ins"))).toBe(1);
    const plan = planSeamGiveBack(tracksOf(editor), "ins", 10); // asks for 3 s, the file has 1 s
    expect(near(plan!.delta)).toBe(1);
    expect(near(plan!.clampedEnd)).toBe(8);
    applyPlan(editor, plan!);
    expect(layout(editor)).toEqual(afterInsert);

    expect(reclaimableSeconds(mainOf(editor), "ins")).toBe(0);
    expect(planSeamGiveBack(tracksOf(editor), "ins", 9)).toBeNull();
  });

  it("left edge: trimming 1 s off its head closes up, and growing it back restores the layout", async () => {
    const editor = seedAfterInsert("gb-left", 10);
    const afterInsert = layout(editor);

    await trim(editor, "ins", 6, 8, 3);
    expect(media(editor, "Video")).toEqual([
      [0, 5, 0],
      [5, 7, 3],
      [7, 12, 5],
    ]);
    expect(media(editor, "Overlay")).toEqual([
      [3, 5, 1],
      [7, 9, 3],
    ]);

    expect(near(startReclaimMapForTrack(mainOf(editor)).get("ins") ?? 0)).toBe(3);
    const plan = planSeamGiveBackStart(tracksOf(editor), "ins", 4);
    expect(plan).not.toBeNull();
    expect(near(plan!.delta)).toBe(1);
    applyPlan(editor, plan!);

    expect(layout(editor)).toEqual(afterInsert);
  });
});
