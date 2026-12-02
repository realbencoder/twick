/**
 * An inserted clip is one block: it is never reordered on the main track (insert a clip into the
 * video, Task B2), and deleting it is a range cut that must commit inside the delete's batch.
 *
 * - reorderMainTrackElement returns { moved: false } for an inserted element and commits nothing
 *   (no undo entry, no autosave). A recording piece still reorders.
 * - rippleDeleteRanges commits before it returns. video-editor's deleteTimelineItems calls it
 *   inside batchHistory (whose callback must be synchronous) to delete an inserted block, so an
 *   `await` added ahead of its commit would land the cut outside the batch as a second undo entry.
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/timeline/src/core/editor inserted-block-reorder
 */
import { describe, it, expect } from "vitest";
import { TimelineEditor, TimelineOperationContext } from "./timeline.editor";
import { Track } from "../track/track";
import { TrackElement } from "../elements/base.element";
import { VideoElement } from "../elements/video.element";
import { CaptionElement } from "../elements/caption.element";
import { INSERTED_CLIP_KEY } from "../../utils/inserted-clip";
import { ProjectJSON } from "../../types";

const REC_SRC = "https://example.com/recording.mp4";
const CLIP_SRC = "https://cdn.example.com/media/org-1/clip.mp4";
const CANVAS = { width: 1080, height: 1920 };

class TestEditor extends TimelineEditor {
  seed(tracks: Track[]): void {
    this.setTimelineData({ tracks, updatePlayerData: false });
  }
}

function makeEditor(contextId: string) {
  const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
  const history = { past: [] as ProjectJSON[], present: null as ProjectJSON | null, snapshots: 0 };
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

function mainOf(editor: TimelineEditor): TrackElement[] {
  return [...editor.getTimelineData()!.tracks.find((t) => t.getName() === "Video")!.getElements()];
}

const mainLayout = (editor: TimelineEditor) =>
  mainOf(editor).map((el) => [r(el.getStart()), r(el.getEnd()), r((el.getProps()?.time ?? 0) as number)]);

const snapshot = (editor: TimelineEditor) =>
  JSON.parse(JSON.stringify(editor.getTimelineData()!.tracks.map((t) => t.serialize())));

/** Main [A 0-10 time 0], a caption over 4-6, then the clip inserted at 5: [A 0-5][I 5-8][A' 8-13]. */
function seedWithInsert(contextId: string) {
  const made = makeEditor(contextId);
  const cap = new CaptionElement("one two three four", 4, 6);
  cap.setProps({ ...(cap.getProps() ?? {}), wordsMs: [4000, 4500, 5200, 5600] });
  made.editor.seed([
    track("Video", "video", [video(REC_SRC, 0, 10, 0)]),
    track("Subtitles", "caption", [cap]),
  ]);
  const clip = insertClip();
  expect(made.editor.rippleInsertAt(5, clip)).toEqual({ inserted: true, at: 5 });
  return { ...made, clip };
}

describe("reorderMainTrackElement: an inserted block is never reordered", () => {
  it("returns moved:false for the inserted element at every slot, with no commit", () => {
    const { editor, history, clip } = seedWithInsert("reorder-insert-refused");
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;
    const versionBefore = editor.getLatestVersion();

    for (const slot of [0, 3, 2.6]) {
      expect(editor.reorderMainTrackElement(clip.getId(), slot)).toEqual({
        moved: false,
        overlaysPinnedCount: 0,
      });
    }

    expect(snapshot(editor)).toEqual(before);
    expect(history.snapshots).toBe(snapshotsBefore);
    expect(editor.getLatestVersion()).toBe(versionBefore);
  });

  it("a recording piece still reorders (the guard is the dragged element, nothing broader)", () => {
    const { editor } = seedWithInsert("reorder-recording-ok");
    const last = mainOf(editor)[2];

    expect(editor.reorderMainTrackElement(last.getId(), 0).moved).toBe(true);
    expect(mainLayout(editor)).toEqual([
      [0, 5, 5],
      [5, 10, 0],
      [10, 13, 2],
    ]);
  });

  it("a recording piece whose props.inserted is the string 'true' is not an insert: it reorders", () => {
    const { editor } = makeEditor("reorder-stringy");
    const a = video(REC_SRC, 0, 4, 0);
    const b = video(REC_SRC, 4, 10, 6);
    b.setProps({ ...b.getProps(), [INSERTED_CLIP_KEY]: "true" });
    editor.seed([track("Video", "video", [a, b])]);

    expect(editor.reorderMainTrackElement(b.getId(), 0).moved).toBe(true);
  });
});

describe("rippleDeleteRanges commits before it returns (deleteTimelineItems calls it inside batchHistory)", () => {
  it("the cut is on the timeline before its promise settles", () => {
    const { editor } = seedWithInsert("ripple-ranges-sync");
    const versionBefore = editor.getLatestVersion();

    const pending = editor.rippleDeleteRanges([[5, 8]]);

    expect(editor.getLatestVersion()).toBe(versionBefore + 1);
    expect(mainLayout(editor)).toEqual([
      [0, 5, 0],
      [5, 10, 5],
    ]);
    return pending;
  });

  it("inside batchHistory it is ONE undo entry, and one undo restores the post-insert state exactly", () => {
    const { editor, history } = seedWithInsert("ripple-ranges-batch");
    const afterInsert = snapshot(editor);
    const snapshotsBefore = history.snapshots;

    editor.batchHistory(() => {
      void editor.rippleDeleteRanges([[5, 8]]);
    });

    expect(history.snapshots).toBe(snapshotsBefore + 1);
    expect(mainLayout(editor)).toEqual([
      [0, 5, 0],
      [5, 10, 5],
    ]);
    editor.undo();
    expect(snapshot(editor)).toEqual(afterInsert);
  });
});
