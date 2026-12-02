/**
 * Insert a clip into the video: an inserted clip's object on the CANVAS (the Fabric interaction
 * layer, packages/canvas) can be selected but never moved, scaled or rotated, and shows no handles.
 * The export always renders an insert full canvas with its fit, so a frame edit would make preview
 * and export disagree. Every other element's object is unchanged.
 *
 * The helper lives in the canvas package; it is tested here (the canvas package has no test runner,
 * and its tsconfig would type-check a colocated test).
 *
 * Run: nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \\
 *   --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers inserted-clip-canvas
 */
import { describe, expect, it, vi } from "vitest";
import {
  INSERTED_CLIP_CANVAS_LOCK,
  applyInsertedClipCanvasLock,
  isInsertedCanvasElement,
} from "../../../canvas/src/helpers/inserted-clip";

const el = (type: string, props: Record<string, unknown>) => ({ id: "e", type, props });

describe("an inserted clip's canvas object is locked in place", () => {
  it("strict: a video with props.inserted === true, nothing else", () => {
    expect(isInsertedCanvasElement(el("video", { inserted: true }))).toBe(true);
    for (const v of ["true", 1, {}, null, undefined, false]) {
      expect(isInsertedCanvasElement(el("video", { inserted: v }))).toBe(false);
    }
    expect(isInsertedCanvasElement(el("image", { inserted: true }))).toBe(false);
    expect(isInsertedCanvasElement(null)).toBe(false);
    expect(isInsertedCanvasElement({ id: "x", type: "video" })).toBe(false);
  });

  it("the lock: no move, no scale, no rotate, no handles; still selectable (a click selects it)", () => {
    expect(INSERTED_CLIP_CANVAS_LOCK).toEqual({
      lockMovementX: true,
      lockMovementY: true,
      lockScalingX: true,
      lockScalingY: true,
      lockRotation: true,
      hasControls: false,
      hoverCursor: "default",
      moveCursor: "default",
    });
    expect("selectable" in INSERTED_CLIP_CANVAS_LOCK).toBe(false);
  });

  it("applies the lock to an insert's object only", () => {
    const insertObj = { set: vi.fn() };
    const otherObj = { set: vi.fn() };
    expect(applyInsertedClipCanvasLock(insertObj, el("video", { inserted: true }))).toBe(true);
    expect(insertObj.set).toHaveBeenCalledWith(INSERTED_CLIP_CANVAS_LOCK);
    expect(applyInsertedClipCanvasLock(otherObj, el("video", {}))).toBe(false);
    expect(otherObj.set).not.toHaveBeenCalled();
  });
});
