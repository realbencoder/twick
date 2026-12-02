/**
 * Insert a clip into the video, Task B4: the timeline's look keys on "a recording piece", never on
 * "the main track". An inserted clip sits on the main track but is not the recording, so the
 * recording-only decorations (waveform, filmstrip, silence bands, eye-contact marks, the tail clamp)
 * never draw on it, it never lifts for a reorder, and it is labelled with its file name.
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers recording-piece
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AudioElement, ImageElement, INSERTED_CLIP_KEY, TextElement, VideoElement } from "@twick/timeline";
import {
  INSERTED_CLIP_CLASS,
  INSERTED_CLIP_FALLBACK_COLOR,
  canLiftForReorder,
  insertedClipLabel,
  inspectorPanelsFor,
  canvasEditRefusal,
  isInsertedElement,
  isRecordingPiece,
} from "./recording-piece";

const CANVAS = { width: 1080, height: 1920 };
const REC = "https://cdn.example.com/media/org-1/recording.mp4";
const CLIP = "https://cdn.example.com/media/org-1/0193e7a2-7c1b-7a3e-9f00-1234567890ab_Beach%20day.mp4";

function video(src: string, inserted?: unknown): VideoElement {
  const el = new VideoElement(src, CANVAS);
  el.setStart(0);
  el.setEnd(3);
  if (inserted !== undefined) el.setProps({ ...el.getProps(), [INSERTED_CLIP_KEY]: inserted });
  return el;
}

describe("isRecordingPiece: main track AND a video AND not an inserted clip", () => {
  it("a recording piece on the main track is one", () => {
    expect(isRecordingPiece(video(REC), true)).toBe(true);
  });

  it("an inserted clip on the main track is not", () => {
    expect(isRecordingPiece(video(CLIP, true), true)).toBe(false);
  });

  it("the same src as the recording does not make an insert a recording piece (the flag decides)", () => {
    expect(isRecordingPiece(video(REC, true), true)).toBe(false);
  });

  it("a flag that is not exactly true is still a recording piece", () => {
    for (const v of ["true", 1, {}, null]) expect(isRecordingPiece(video(REC, v), true)).toBe(true);
  });

  it("nothing off the main track is one, and nothing but a video is one", () => {
    expect(isRecordingPiece(video(REC), false)).toBe(false);
    expect(isRecordingPiece(new ImageElement("https://cdn/x.png", CANVAS), true)).toBe(false);
    expect(isRecordingPiece(new TextElement("hi"), true)).toBe(false);
  });
});

describe("isInsertedElement: isInsertedClip, safe on a duck-typed selection", () => {
  it("reads the flag on a real element", () => {
    expect(isInsertedElement(video(CLIP, true))).toBe(true);
    expect(isInsertedElement(video(CLIP))).toBe(false);
  });

  it("an object without getType or getProps is never an insert, and never throws", () => {
    // The app's eye-contact row test hands the panel a bare { getProps, getStart, getEnd, getTrackId }.
    expect(isInsertedElement({ getProps: () => ({ [INSERTED_CLIP_KEY]: true }) })).toBe(false);
    expect(isInsertedElement({ getType: () => "video" })).toBe(false);
    expect(isInsertedElement(null)).toBe(false);
    expect(isInsertedElement(undefined)).toBe(false);
    expect(isInsertedElement({ getType: () => "video", getProps: () => ({ [INSERTED_CLIP_KEY]: true }) })).toBe(true);
  });
});

describe("insertedClipLabel: the file name, never the storage id", () => {
  it("drops the upload's UUID prefix and decodes the name", () => {
    expect(insertedClipLabel(video(CLIP, true))).toBe("Beach day.mp4");
  });

  it("keeps a name with no UUID prefix as it is (a proxied Public clip)", () => {
    expect(insertedClipLabel(video("https://cdn.example.com/media/org-1/pexels-7.mp4", true))).toBe("pexels-7.mp4");
    expect(insertedClipLabel(video("https://cdn.example.com/media/org-1/0193abcd_clip.mp4", true))).toBe(
      "0193abcd_clip.mp4"
    );
  });

  it("ignores the query and the hash", () => {
    expect(insertedClipLabel(video("https://cdn.example.com/media/o/clip.mov?v=2#t=1", true))).toBe("clip.mov");
  });

  it("a src with no file name, or a broken escape, still gives words", () => {
    expect(insertedClipLabel(video("https://cdn.example.com/", true))).toBe("Inserted clip");
    expect(insertedClipLabel(video("https://cdn.example.com/media/o/50%off.mp4", true))).toBe("50%off.mp4");
  });

  it("the class name is the one the stylesheet styles", () => {
    expect(INSERTED_CLIP_CLASS).toBe("twick-inserted-clip");
  });
});

describe("canLiftForReorder: an inserted clip never lifts (the engine refuses to reorder it)", () => {
  const base = { onMainTrack: true, locked: false, selectedCount: 1, mainTrackElementCount: 3 };

  it("a recording piece lifts", () => {
    expect(canLiftForReorder({ ...base, element: video(REC) })).toBe(true);
  });

  it("an inserted clip does not, so no ghost and no caret", () => {
    expect(canLiftForReorder({ ...base, element: video(CLIP, true) })).toBe(false);
  });

  it("today's rules still hold: off main, locked, a multi-selection, under two clips, not a video", () => {
    expect(canLiftForReorder({ ...base, onMainTrack: false, element: video(REC) })).toBe(false);
    expect(canLiftForReorder({ ...base, locked: true, element: video(REC) })).toBe(false);
    expect(canLiftForReorder({ ...base, selectedCount: 2, element: video(REC) })).toBe(false);
    expect(canLiftForReorder({ ...base, mainTrackElementCount: 1, element: video(REC) })).toBe(false);
    expect(canLiftForReorder({ ...base, mainTrackElementCount: undefined, element: video(REC) })).toBe(false);
    expect(canLiftForReorder({ ...base, element: new ImageElement("https://cdn/x.png", CANVAS) })).toBe(false);
  });
});

describe("the stylesheet and the inline fallback agree", () => {
  it("timeline.css styles .twick-inserted-clip and gives its variable the fallback colour", () => {
    const css = readFileSync(new URL("../styles/timeline.css", import.meta.url), "utf8");
    const rule = css.match(/\.twick-inserted-clip\s*\{([^}]*)\}/);
    expect(rule, ".twick-inserted-clip rule").not.toBeNull();
    const value = rule![1].match(/--twick-inserted-clip-bg:\s*([^;]+);/)?.[1].trim();
    expect(value).toBe(INSERTED_CLIP_FALLBACK_COLOR);
    // Distinct from the recording's green (the default video colour).
    expect(INSERTED_CLIP_FALLBACK_COLOR.toLowerCase()).not.toBe("#059669");
  });
});

describe("inspectorPanelsFor: an inserted clip gets the host's panel, not the fork's Playback", () => {
  it("an inserted clip: no Transform, no Playback (rate, volume 0-200%), the host's video slot instead", () => {
    expect(inspectorPanelsFor(video(CLIP, true))).toEqual({ transform: false, playback: false, hostVideoExtra: true });
  });

  it("everything else exactly as before: Transform unless a sound, Playback for a video or a sound, no host slot", () => {
    expect(inspectorPanelsFor(video(REC))).toEqual({ transform: true, playback: true, hostVideoExtra: false });
    expect(inspectorPanelsFor(video(REC, "true"))).toEqual({ transform: true, playback: true, hostVideoExtra: false });
    expect(inspectorPanelsFor(new AudioElement("https://cdn/x.mp3"))).toEqual({
      transform: false,
      playback: true,
      hostVideoExtra: false,
    });
    expect(inspectorPanelsFor(new ImageElement("https://cdn/x.png", CANVAS))).toEqual({
      transform: true,
      playback: false,
      hostVideoExtra: false,
    });
    expect(inspectorPanelsFor(new TextElement("hi"))).toEqual({ transform: true, playback: false, hostVideoExtra: false });
    expect(inspectorPanelsFor(null)).toEqual({ transform: false, playback: false, hostVideoExtra: false });
  });
});

describe("canvasEditRefusal: what the canvas may not commit (an inserted clip's frame, a locked track)", () => {
  const trackWith = (locked: boolean) => ({ getProps: () => (locked ? { locked: true } : {}) });

  it("an inserted clip's move, scale or rotate is never committed: the export renders it full canvas with its fit", () => {
    expect(canvasEditRefusal(video(CLIP, true), trackWith(false))).toBe("inserted-clip");
    expect(canvasEditRefusal(video(CLIP, true), trackWith(true))).toBe("inserted-clip");
  });

  it("a locked track's element is refused as before; anything else commits", () => {
    expect(canvasEditRefusal(video(REC), trackWith(true))).toBe("locked");
    expect(canvasEditRefusal(video(REC), trackWith(false))).toBeNull();
    expect(canvasEditRefusal(video(REC, "true"), trackWith(false))).toBeNull();
    expect(canvasEditRefusal(new TextElement("hi"), undefined)).toBeNull();
    expect(canvasEditRefusal(null, trackWith(false))).toBeNull();
  });
});
