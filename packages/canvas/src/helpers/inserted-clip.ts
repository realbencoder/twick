/**
 * Insert a clip into the video: an inserted clip (a main-track video flagged `props.inserted ===
 * true`, strictly; the same test as the timeline's isInsertedClip) is trim, volume and delete only.
 * The export always renders it over the full canvas with its fit and ignores its frame, so on the
 * canvas its object may be SELECTED (a click selects it in the timeline) but never moved, scaled or
 * rotated, and it shows no handles. Every other element's object is unchanged.
 */

/** A canvas element is an inserted clip: type `video` and `props.inserted === true`. */
export function isInsertedCanvasElement(element: unknown): boolean {
  const el = element as { type?: unknown; props?: { inserted?: unknown } } | null | undefined;
  return !!el && el.type === "video" && el.props?.inserted === true;
}

/** The Fabric properties that hold an inserted clip's object in place (selectable stays as is). */
export const INSERTED_CLIP_CANVAS_LOCK = Object.freeze({
  lockMovementX: true,
  lockMovementY: true,
  lockScalingX: true,
  lockScalingY: true,
  lockRotation: true,
  hasControls: false,
  hoverCursor: "default",
  moveCursor: "default",
});

/** Locks `object` when `element` is an inserted clip; returns whether it did. */
export function applyInsertedClipCanvasLock(object: { set: (props: object) => unknown }, element: unknown): boolean {
  if (!isInsertedCanvasElement(element)) return false;
  object.set(INSERTED_CLIP_CANVAS_LOCK);
  return true;
}
