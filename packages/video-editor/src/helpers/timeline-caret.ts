import { MIN_SPLIT_PIECE_SECONDS, isInsertedClip, type TrackElement } from "@twick/timeline";

/**
 * The orange carets over the main track (timeline-view.tsx). Pure: they read the main track's
 * elements and say where the caret goes, or that it hides.
 */

const byStart = (els: readonly TrackElement[]): TrackElement[] =>
  [...els].sort((a, b) => a.getStart() - b.getStart());

/**
 * Where `TimelineEditor.rippleInsertAt` puts a clip asked for at `time`: the insert caret's time
 * while a library video is dragged over the video track. The drop hands the engine the exact drop
 * time, so the caret shows the engine's own answer, its resolveInsertTime mirrored (a test checks
 * the two agree, time by time):
 * - the exact time, never the timeline's magnetic snapping (playhead, clip edges);
 * - clamped into [0, the main track's end] (past the end it lands at the end);
 * - within one frame (MIN_SPLIT_PIECE_SECONDS) of a recording piece's edge: that edge (no sliver);
 * - inside another inserted clip: its nearer edge (an insert never splits an insert).
 */
export function insertLandingTime(mainElements: readonly TrackElement[], time: number): number {
  const els = byStart(mainElements);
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

/**
 * The reorder caret while a main-track clip is dragged: the insertion slot between the clips in
 * start order (midpoint rule on the pointer's time `t`) and the boundary time it sits at, or null
 * to hide it:
 * - fewer than two clips, or `draggedId` not on the track;
 * - an IDENTITY slot (its own slot or the one right after it: the drop would change nothing);
 * - the dragged clip is an inserted clip: the engine refuses to reorder one, so no caret ever
 *   promises it (a recording piece may still be dropped past an insert).
 */
export function reorderSlotAt(
  mainElements: readonly TrackElement[],
  draggedId: string,
  t: number
): { slot: number; boundaryTime: number } | null {
  const els = byStart(mainElements);
  const N = els.length;
  if (N < 2) return null;
  const i = els.findIndex((el) => el.getId() === draggedId);
  if (i === -1) return null;
  if (isInsertedClip(els[i])) return null;
  let slot: number;
  const lastEnd = els[N - 1].getEnd();
  if (t <= 0) slot = 0;
  else if (t >= lastEnd) slot = N;
  else {
    slot = N;
    for (let j = 0; j < N; j++) {
      const sj = els[j].getStart();
      const ej = els[j].getEnd();
      if (t < ej) {
        slot = t < (sj + ej) / 2 ? j : j + 1;
        break;
      }
    }
  }
  if (slot === i || slot === i + 1) return null;
  return { slot, boundaryTime: slot === 0 ? 0 : els[slot - 1].getEnd() };
}
