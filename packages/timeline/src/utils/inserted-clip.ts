import type { TrackElement } from "../core/elements/base.element";
import { MIN_SPLIT_PIECE_SECONDS } from "./timeline.utils";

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

/**
 * Where `TimelineEditor.rippleInsertAt` puts a clip asked for at `time` on a main track holding
 * `mainElements` (any order). The ONE resolver: the engine delegates to it, and the editor's insert
 * caret shows its answer while a library video is dragged over the video track.
 * - The exact time, clamped into [0, the main track's end] (past the end it lands at the end).
 * - Inside an inserted clip: its nearer edge (an insert never splits an insert).
 * - Within one frame (MIN_SPLIT_PIECE_SECONDS) of another piece's edge: that edge, so no sliver is
 *   left. The edge tests are canSplitElement's own expressions, so a time that does not snap always
 *   splits.
 */
export function resolveInsertLandingTime(mainElements: readonly TrackElement[], time: number): number {
  const els = [...mainElements].sort((a, b) => a.getStart() - b.getStart());
  const end = els.reduce((m, el) => Math.max(m, el.getEnd()), 0);
  const t = Math.max(0, Math.min(end, time));
  const piece = els.find((el) => el.getStart() < t && t < el.getEnd());
  if (!piece) return t;
  const s = piece.getStart();
  const e = piece.getEnd();
  if (isInsertedClip(piece)) return t - s <= e - t ? s : e;
  if (t - s < MIN_SPLIT_PIECE_SECONDS) return s;
  if (e - t < MIN_SPLIT_PIECE_SECONDS) return e;
  return t;
}
