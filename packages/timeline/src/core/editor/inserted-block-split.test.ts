/**
 * An inserted clip is never split, at the ENGINE too (insert a clip into the video, Task B2): the
 * editor's split paths refuse it as a no-op, whoever calls them. video-editor's resolveSplitTarget
 * already refuses it for S, Cmd/Ctrl+B and the Scissors button; these are the belt under it, for
 * the hook's exported splitElement and a host's legacy onSplit, which reach the engine directly.
 *
 * - splitElement(insert, t) and splitElementWithCaptionCascade(insert, t) return
 *   { firstElement: insert, secondElement: null, success: false }, change nothing (same JSON, the
 *   same element on the track) and commit nothing (no undo entry, no autosave), and the cascade
 *   leaves the captions alone.
 * - A recording piece still splits through both; a piece whose props.inserted is the string
 *   'true' is not an insert and splits too.
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/timeline/src/core/editor inserted-block-split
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

function track(name: string, type: string, els: TrackElement[]): Track {
  const t = new Track(name, type);
  const friend = t.createFriend();
  for (const el of els) friend.addElement(el, true);
  return t;
}

const r = (n: number) => Math.round(n * 1000) / 1000;

const mainOf = (editor: TimelineEditor): TrackElement[] => [
  ...editor.getTimelineData()!.tracks.find((t) => t.getName() === "Video")!.getElements(),
];

const mainLayout = (editor: TimelineEditor) =>
  mainOf(editor).map((el) => [r(el.getStart()), r(el.getEnd()), r((el.getProps()?.time ?? 0) as number)]);

const snapshot = (editor: TimelineEditor) =>
  JSON.parse(JSON.stringify(editor.getTimelineData()!.tracks.map((t) => t.serialize())));

/**
 * Main [A 0-5][I 5-8 time 2, inserted][A' 8-13 time 5], built directly (no rippleInsertAt, so this
 * file tests the split guard alone); a caption 6-7 sits over the insert, where a cascade would cut it.
 */
function seed(contextId: string, insertedValue: unknown = true) {
  const made = makeEditor(contextId);
  const ins = video(CLIP_SRC, 5, 8, 2);
  ins.setProps({ ...ins.getProps(), [INSERTED_CLIP_KEY]: insertedValue, fit: "fit", volume: 0.8 });
  const cap = new CaptionElement("over the clip", 6, 7);
  made.editor.seed([
    track("Video", "video", [video(REC_SRC, 0, 5, 0), ins, video(REC_SRC, 8, 13, 5)]),
    track("Subtitles", "caption", [cap]),
  ]);
  return { ...made, ins: mainOf(made.editor)[1] };
}

const REFUSAL = (el: TrackElement) => ({ firstElement: el, secondElement: null, success: false });

describe("the engine never splits an inserted clip", () => {
  it("splitElement refuses: a no-op with no undo entry", async () => {
    const { editor, history, ins } = seed("split-insert-plain");
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;
    const versionBefore = editor.getLatestVersion();

    expect(await editor.splitElement(ins, 6.5)).toEqual(REFUSAL(ins));

    expect(snapshot(editor)).toEqual(before);
    expect(mainOf(editor)[1]).toBe(ins);
    expect(history.snapshots).toBe(snapshotsBefore);
    expect(editor.getLatestVersion()).toBe(versionBefore);
  });

  it("splitElementWithCaptionCascade refuses: the insert and the caption over it are untouched", async () => {
    const { editor, history, ins } = seed("split-insert-cascade");
    const before = snapshot(editor);
    const snapshotsBefore = history.snapshots;
    const versionBefore = editor.getLatestVersion();

    expect(await editor.splitElementWithCaptionCascade(ins, 6.5)).toEqual(REFUSAL(ins));

    expect(snapshot(editor)).toEqual(before);
    expect(mainOf(editor)[1]).toBe(ins);
    expect(history.snapshots).toBe(snapshotsBefore);
    expect(editor.getLatestVersion()).toBe(versionBefore);
  });

  it("a recording piece still splits through both paths", async () => {
    const plain = seed("split-recording-plain");
    expect((await plain.editor.splitElement(mainOf(plain.editor)[0], 2)).success).toBe(true);
    expect(mainLayout(plain.editor)).toEqual([
      [0, 2, 0],
      [2, 5, 2],
      [5, 8, 2],
      [8, 13, 5],
    ]);

    const cascade = seed("split-recording-cascade");
    expect((await cascade.editor.splitElementWithCaptionCascade(mainOf(cascade.editor)[2], 10)).success).toBe(true);
    expect(mainLayout(cascade.editor)).toEqual([
      [0, 5, 0],
      [5, 8, 2],
      [8, 10, 5],
      [10, 13, 7],
    ]);
  });

  it("is strict: a piece whose props.inserted is the string 'true' is not an insert and splits", async () => {
    const plain = seed("split-stringy-plain", "true");
    expect((await plain.editor.splitElement(plain.ins, 6.5)).success).toBe(true);

    const cascade = seed("split-stringy-cascade", "true");
    expect((await cascade.editor.splitElementWithCaptionCascade(cascade.ins, 6.5)).success).toBe(true);
    expect(mainLayout(cascade.editor)).toEqual([
      [0, 5, 0],
      [5, 6.5, 2],
      [6.5, 8, 3.5],
      [8, 13, 5],
    ]);
  });
});
