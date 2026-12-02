import type { TrackElement } from "../core/elements/base.element";

/**
 * Insert a clip into the video: an inserted clip is a main-track ("Video") video element flagged
 * `props.inserted === true`, carrying its own `src`, `fit` and `volume`. It is NOT the recording, so
 * every reader that treats the main track as the creator's footage (waveform, filmstrip, silence
 * bands, eye contact, split, reorder) must skip it through this ONE predicate.
 *
 * Twin of the app's `src/lib/inserted-clip.ts` (same key, same strictness); the render worker
 * keeps a third copy in `project-parser.mjs`. Never identify an insert by comparing `src`: the app
 * rewrites stale main-track srcs to the master, so a src comparison would read a recording piece
 * as an insert, or the reverse.
 */
export const INSERTED_CLIP_KEY = "inserted";

/** Strict: type `video` and `props.inserted === true`. A stray `'true'` or `1` is not an insert. */
export function isInsertedClip(el: TrackElement | null | undefined): boolean {
  if (!el) return false;
  return el.getType() === "video" && el.getProps()?.[INSERTED_CLIP_KEY] === true;
}
