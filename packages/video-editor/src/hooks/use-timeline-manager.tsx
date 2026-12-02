import { useLivePlayerContext } from "@twick/live-player";
import { canDropElementOnTrack, isMainVideoTrack } from "../helpers/editor.utils";
import {
  TrackElement,
  Track,
  ProjectMetadata,
  useTimelineContext,
  VideoElement,
  AudioElement,
  resolveIds,
  TRACK_TYPES,
  ValidationError,
  VALIDATION_ERROR_CODE,
  isInsertedClip,
} from "@twick/timeline";
import { useMemo } from "react";
import { DRAG_TYPE } from "../helpers/constants";
import type { DropTarget } from "../utils/drop-target";

import {
  eyeContactToReassert,
  inPointOf,
  mainSeamNeighbourEnd,
  mainSeamNeighbourStart,
  mainTailEndLimit,
  outPointOf,
  planSeamGiveBack,
  planSeamGiveBackStart,
  resolveSourceDuration,
} from "../helpers/seam-give-back";

/** One frame at 30fps — the least source a clip can keep and still show a real picture. */
const MIN_SOURCE_TAIL = 1 / 30;

/**
 * Just over half the view's millisecond rounding (0.5ms, plus float slack): an edge this close to
 * where it was has not moved. Far below a frame, so no real trim is ever swallowed.
 */
const SAME_EDGE_SECONDS = 0.0006;

export interface ElementDropParams {
  element: TrackElement;
  dragType: string;
  updates: { start: number; end: number };
  dropTarget: DropTarget | null;
}

interface TimelineManagerReturn {
  timelineData: { tracks: Track[]; version: number; metadata?: ProjectMetadata } | null;
  onAddTrack: () => void;
  onElementDrag: (params: {
    element: TrackElement;
    dragType: string;
    updates: { start: number; end: number };
  }) => void;
  onElementDrop: (params: ElementDropParams) => Promise<void>;
  /** Commit a main-track drag-to-reorder at a non-identity insertion slot (see timeline-view). */
  onMainReorder: (
    payload: { element: TrackElement; dragType: string; updates: { start: number; end: number } },
    toSlot: number
  ) => void;
  /** R3: settle a COMPLETED main-track pin-MOVE that committed no reorder — heal any real gap so
   *  the pinned position the view rendered becomes engine truth. Gapless = zero mutation. */
  onMainPinSettle: (payload: { element: TrackElement }) => void;
  onReorder: (reorderedItems: Track[]) => void;
  onSeek: (time: number) => void;
  onSelectionChange: (selectedItem: TrackElement | Track | null) => void;
  selectedItem: Track | TrackElement | null;
  totalDuration: number;
}
/**
 * Custom hook to manage timeline operations and state.
 * Provides functions for handling element dragging, track reordering,
 * seeking, and selection changes in the video editor.
 *
 * @returns Object containing timeline management functions and state
 *
 * @example
 * ```js
 * const { timelineData, onElementDrag, onSeek, onSelectionChange } = useTimelineManager();
 *
 * // Handle element dragging
 * onElementDrag({ element, dragType: "START", updates: { start: 5, end: 10 } });
 *
 * // Seek to specific time
 * onSeek(15.5);
 * ```
 */
export const useTimelineManager = (): TimelineManagerReturn => {
  const { selectedItem, changeLog, setSelectedItem, totalDuration, editor, selectedIds } =
    useTimelineContext();
  /**
   * Handles element dragging operations on the timeline.
   * Updates element start/end times and handles special cases
   * for video and audio elements with playback rate adjustments.
   *
   * @param element - The element being dragged
   * @param dragType - The type of drag operation
   * @param updates - Object containing new start and end times
   *
   * @example
   * ```js
   * onElementDrag({
   *   element: videoElement,
   *   dragType: "START",
   *   updates: { start: 5.0, end: 15.0 }
   * });
   * ```
   */
  const onElementDrag = ({
    element,
    dragType,
    updates,
  }: {
    updates: { start: number; end: number };
    element: TrackElement;
    dragType: string;
  }) => {
    const tracks = editor.getTimelineData()?.tracks ?? [];
    const duration = totalDuration;

    if (dragType === DRAG_TYPE.MOVE && selectedIds.has(element.getId()) && selectedIds.size > 1) {
      const resolved = resolveIds(selectedIds, tracks);
      const elements = resolved.filter((item): item is TrackElement => item instanceof TrackElement);
      if (elements.length > 1) {
        // MAGNETIC MAIN TRACK: main-recording clips are GLUED (see the MOVE pin in
        // track-element.tsx) — exclude them from batch moves too, otherwise a cross-track
        // marquee drag (e.g. grab a caption while a video clip is co-selected) displaces the
        // recording, leaves a main-track gap the gate can't see, and a LATER unrelated drag
        // closes it with a surprise caption ripple (adversarial-review finding #2).
        const isMainTrackEl = (el: TrackElement) =>
          isMainVideoTrack(editor.getTrackById(el.getTrackId()));
        const movable = elements.filter((el) => !isMainTrackEl(el));
        if (movable.length === 0) {
          setSelectedItem(element);
          editor.refresh();
          return;
        }
        const minStart = Math.min(...movable.map((el) => el.getStart()));
        const maxEnd = Math.max(...movable.map((el) => el.getEnd()));
        const delta = updates.start - element.getStart();
        const deltaMin = -minStart;
        const deltaMax = duration - maxEnd;
        const clampedDelta = Math.max(deltaMin, Math.min(deltaMax, delta));

        const batchUpdates = movable.map((el) => ({
          elementId: el.getId(),
          updates: {
            s: el.getStart() + clampedDelta,
            e: el.getEnd() + clampedDelta,
          },
        }));

        editor.updateElements(batchUpdates);
        setSelectedItem(element);
        editor.refresh();
        closeMainTrackGapsIfNeeded(element);
        return;
      }
    }

    // START handle: the TIMELINE start and the SOURCE in-point must be clamped TOGETHER
    // (round-3 rework of R2-23). The first fix clamped only the in-point, so once it pinned at 0
    // the handle kept moving left — writing a NEGATIVE timeline start past the ruler's origin and
    // SHIFTING the clip's content earlier instead of stopping (source 0 played from the new start,
    // no longer where the creator had placed it). One composed bound: the handle stops at whichever
    // comes first — the timeline origin, or the source running out of head-room.
    let clampedStart = updates.start;
    // The clip's SOURCE window before this gesture (the START block below mutates the in-point).
    const sourceBefore: [number, number] = [inPointOf(element), outPointOf(element)];
    // GIVE-BACK, LEFT EDGE — the mirror of the end-handle block below, for the clip AFTER a cut and
    // for the first clip when the cut took the opening. The view sends a start LEFT of the clip's
    // own (below 0:00 for the first clip); `planSeamGiveBackStart` caps it at what the cut removed
    // and returns the one batch that moves this clip's in-point back and slides it and everything
    // after it right. It runs BEFORE the ordinary block below, which mutates the in-point at once.
    // A refusal restores today's clamp at the neighbour's end, for the same reason as the end
    // handle: the view already widened the request, and nothing else here clamps it.
    let seamPlan: ReturnType<typeof planSeamGiveBack> = null;
    // The ordinary START trim's new source in-point, written once the gesture is known to commit.
    let pendingStartAt: number | null = null;
    if (dragType === DRAG_TYPE.START && updates.start < element.getStart()) {
      const neighbourEnd = mainSeamNeighbourEnd(tracks, element.getId());
      try {
        seamPlan = planSeamGiveBackStart(tracks, element.getId(), updates.start);
      } catch (err) {
        console.error("[give-back] left-edge plan failed (ordinary trim applied):", err);
        seamPlan = null;
      }
      if (!seamPlan && neighbourEnd !== null && clampedStart < neighbourEnd) {
        clampedStart = neighbourEnd;
      }
    }
    if (dragType === DRAG_TYPE.START && !seamPlan) {
      // Everything stops at the timeline origin — an element cannot begin before 0:00.
      if (clampedStart < 0) clampedStart = 0;
      if (element instanceof VideoElement || element instanceof AudioElement) {
        const elementProps = element.getProps();
        // Convert the timeline-delta of the START edge into a source-in-point delta. MUST parenthesize
        // the subtraction: `a - b * rate` reads as `a - (b*rate)` and mis-trims sped-up/slowed clips
        // (rate ≠ 1). Correct form is `(start - getStart()) * rate` (matches ElementSplitter's math).
        const _rate = elementProps?.playbackRate || 1;
        // Clamp the resulting source in-point to the real file. Dragging the START handle LEFT past
        // the beginning drove startAt negative — the decoder has nothing before 0, so the preview
        // froze on frame 0 while the timeline claimed real content. The upper bound keeps the
        // in-point from passing the file's end (which would leave the clip with no source at all).
        // No source duration known → only the >= 0 floor applies (audit 2026-08-04, R2-23).
        const _srcDur = resolveSourceDuration(element);
        const _maxStartAt = _srcDur > 0 ? Math.max(0, _srcDur - MIN_SOURCE_TAIL) : Infinity;
        const _rawStartAt = element.getStartAt() + (clampedStart - element.getStart()) * _rate;
        const _clampedStartAt = Math.min(Math.max(0, _rawStartAt), _maxStartAt);
        // Reflect any in-point clamping BACK onto the timeline start, so the handle stops where
        // the source stops instead of sliding the content — the two values always describe the
        // same trim.
        clampedStart = element.getStart() + (_clampedStartAt - element.getStartAt()) / _rate;
        // Applied only once the gesture is known to commit (below the "lands where it was" check):
        // a nudge inside the view's ms rounding would otherwise move the in-point and commit
        // nothing, outside undo and autosave, accumulating with every release.
        pendingStartAt = _clampedStartAt;
      }
    }
    // Clamp end handle drags. EVERY clip is clamped to its own remaining SOURCE, and overlays are
    // additionally clamped to the timeline (they can't outlive the video they sit on).
    //
    // The source clamp used to run ONLY on main-VIDEO-track clips, so a 5s stock B-roll clip could
    // be dragged out to 60s: the timeline said 60s, the file had 5s, and the extra 55s played as a
    // frozen last frame in the preview and decoded to nothing in the render. Source duration for an
    // overlay lives on the element as mediaDuration (set by updateVideoMeta at add time) rather than
    // props.fileDuration — read both (audit 2026-08-04, R2-23).
    let clampedEnd = updates.end;
    if (dragType === DRAG_TYPE.END) {
      const _elTrack = editor.getTrackById(element.getTrackId());
      const _isMainVideo = _elTrack && _elTrack.getType() === TRACK_TYPES.VIDEO;
      const _props: any = element.getProps?.() ?? {};
      const _srcDur = resolveSourceDuration(element);
      if (_srcDur && _srcDur > 0) {
        const _startAt = _props.time ?? _props.startAt ?? 0;
        // Remaining SOURCE seconds cover (srcDur - startAt) / rate TIMELINE seconds — a 2x clip
        // was allowed to extend twice past its real content (frozen tail), a 0.5x clip was
        // wrongly blocked at half its range (audit 2026-08-03, T4).
        const _rate = Number(_props.playbackRate) || 1;
        const maxEnd = updates.start + (_srcDur - _startAt) / _rate;
        if (clampedEnd > maxEnd) clampedEnd = maxEnd;
      }
      if (!_isMainVideo && totalDuration > 0 && clampedEnd > totalDuration) {
        clampedEnd = totalDuration;
      }
    }
    // GIVE-BACK (design: docs/EXTEND-AFTER-CUT-DESIGN.md). On the contiguous main track the end
    // handle used to clamp dead against the neighbour's start, so a clip could never be dragged
    // back out to recover footage a ripple cut removed. `planSeamGiveBack` caps the growth at the
    // seam budget — `inPoint(next) - outPoint(clip)`, exactly what was removed, so the clip can
    // never reveal a frame the neighbour also shows — and returns the ONE batch that grows this
    // clip and slides every follower right by the same amount.
    //
    // It is PURE and it VERIFIES its own projection (no overlap, no negative duration, no reading
    // past the file) before returning; a refusal is `null`, which falls through to the ordinary
    // single-element trim below. That is deliberate: `updateElements` mutates `currentData.tracks`
    // live with no clone, unlike rippleDeleteRanges/reorderMainTrackElement which commit
    // all-or-nothing off a deep copy, so the check has to happen before the first mutation.
    if (dragType === DRAG_TYPE.END && clampedEnd > element.getEnd()) {
      // TODAY'S CLAMP, captured before the attempt. `clampedEnd` arrives from the view already
      // WIDENED by the reclaim budget, and nothing else on this path clamps it against the
      // neighbour — the source clamp above is against the FILE, and the totalDuration clamp is
      // gated on `!isMainVideo`. So a refusal has to restore it explicitly. Without this the
      // "falls through to the ordinary trim" promise was false: a plan that declined (one
      // degenerate zero-duration element anywhere in the project is enough) committed the widened
      // end on a single element while the neighbour stayed put, overlapping the main track — and
      // `Track.updateElement` deliberately does not collision-guard, so nothing downstream caught
      // it (`closeMainTrackGapsIfNeeded` closes gaps, never overlaps).
      const neighbourStart = mainSeamNeighbourStart(tracks, element.getId());
      try {
        seamPlan = planSeamGiveBack(tracks, element.getId(), clampedEnd);
      } catch (err) {
        // Never break a trim over an enhancement — fall back to today's clamp (#26: not silent).
        console.error("[give-back] seam plan failed (ordinary trim applied):", err);
        seamPlan = null;
      }
      // The LAST clip has no neighbour: the view stops it at its tail budget, and so does this, so
      // a split-and-swap cannot drag it over footage another clip already shows.
      const tailLimit = mainTailEndLimit(tracks, element.getId());
      if (seamPlan) {
        clampedEnd = seamPlan.clampedEnd;
      } else if (neighbourStart !== null && clampedEnd > neighbourStart) {
        clampedEnd = neighbourStart;
      } else if (tailLimit !== null && clampedEnd > tailLimit) {
        clampedEnd = tailLimit;
      }
    }
    // A trim that lands where the clip already was (a refused give-back clamped back to the
    // neighbour, a handle held at its clamp, a drag released where it started) commits NOTHING.
    // An identical patch still adds an undo entry and bumps the version, and that autosave clears
    // a finished render's status, so the creator saw a stale-render banner with nothing changed.
    // "Where it was" is within the view's own millisecond rounding (`getDecimalNumber`): a handle
    // held at a clamp on an off-grid end (59.983333, the probed file length) arrives as 59.983,
    // and committing that would also cut 0.33ms off the end of the video.
    if (
      !seamPlan &&
      (dragType === DRAG_TYPE.START || dragType === DRAG_TYPE.END) &&
      Math.abs(clampedStart - element.getStart()) <= SAME_EDGE_SECONDS &&
      Math.abs(clampedEnd - element.getEnd()) <= SAME_EDGE_SECONDS
    ) {
      return;
    }
    if (pendingStartAt !== null) {
      if (element instanceof AudioElement) {
        (element as AudioElement).setStartAt(pendingStartAt);
      } else {
        (element as VideoElement).setStartAt(pendingStartAt);
      }
    }
    // The trim and the caption cleanup below are ONE gesture, so they must be ONE undo entry.
    // updateElements snapshotted here and the caption cleanup then mutated tracks under a bare
    // refresh() (no snapshot), so the recorded history and the live timeline disagreed about which
    // captions existed (audit 2026-08-04, R2-25).
    editor.batchHistory(() => {
    // One batch either way — the give-back's follower shift rides the SAME commit as the growth, so
    // the whole gesture is one undo entry and one autosave (the batchHistory contract).
    editor.updateElements(
      seamPlan
        ? seamPlan.updates
        : [{ elementId: element.getId(), updates: { s: clampedStart, e: clampedEnd } }]
    );
    // Straddling captions need a PIECEWISE word shift (words before the seam stay, words after it
    // move), which `adjustCaptionWordsForTimeChange` cannot express — it translates or SCALES the
    // whole array into the new window. This second, props-ONLY patch is how the right numbers land:
    // `updateElements` applies `patch.props` and only then calls the adjuster, which on an unchanged
    // duration degrades to a translate by zero. It MUST follow the geometry patch above (which does
    // change the duration, and would otherwise smear these values), and it rides the same
    // `batchHistory` so the whole gesture stays one undo entry and one autosave.
    if (seamPlan && seamPlan.propUpdates.length > 0) {
      editor.updateElements(
        seamPlan.propUpdates.map((p) => ({
          elementId: p.elementId,
          updates: { props: p.props },
        }))
      );
    }
    // When shortening a video element's end, trim/remove subtitle elements past the new video end.
    // Subtitles are time-synced to the video — if the video is shorter, subtitles past the end
    // should not remain on the timeline.
    if (dragType === DRAG_TYPE.END && (element instanceof VideoElement)) {
      const allTracks = editor.getTimelineData()?.tracks ?? [];
      // Find the new max end across all video elements
      let maxVideoEnd = 0;
      for (const t of allTracks) {
        if (t.getType() === TRACK_TYPES.VIDEO) {
          for (const el of t.getElements()) {
            const elEnd = el.getEnd();
            if (elEnd > maxVideoEnd) maxVideoEnd = elEnd;
          }
        }
      }
      if (maxVideoEnd > 0) {
        for (const t of allTracks) {
          if (t.getType() !== TRACK_TYPES.CAPTION) continue;
          const friend = t.createFriend();
          for (const el of t.getElements()) {
            if (el.getStart() >= maxVideoEnd) {
              // Entirely past video end — remove
              friend.removeElement(el);
            } else if (el.getEnd() > maxVideoEnd) {
              // Partially overlapping — trim to video end + adjust word timing
              const prevStart = el.getStart();
              const prevEnd = el.getEnd();
              el.setEnd(maxVideoEnd);
              editor.adjustCaptionWordsForTimeChange(el, prevStart, prevEnd);
            }
          }
        }
      }
    }
    // LAST in the batch, after the geometry, the give-back props and the caption cleanup: the
    // footage this drag brought back gets its subtitles back in the SAME undo entry.
    if (dragType === DRAG_TYPE.START || dragType === DRAG_TYPE.END) {
      restoreSubtitlesOnRestored(element, sourceBefore);
    }
    });
    if (dragType === DRAG_TYPE.START || dragType === DRAG_TYPE.END) {
      keepEyeContactOnRestored(element, sourceBefore);
    }
    setSelectedItem(element);
    editor.refresh();
    closeMainTrackGapsIfNeeded(element);
  };

  /**
   * Hands the host app the SOURCE stretch(es) a main-track clip just read back, so the subtitles of
   * that footage come back with it (a cut removed them with the footage, and nothing here can
   * rebuild them: the stored transcript lives in the app). The window bridge
   * `__twick_restore_subtitles` is optional, like `__twick_eyecontact`, so a host without it keeps
   * today's behaviour.
   *
   * MUST be called INSIDE the drag's `batchHistory`, and the host must answer synchronously through
   * the caption track's friend plus a render-only `refresh()`: the batch's trailing commit then
   * records the footage AND its subtitles as ONE undo entry. Called after the batch, the subtitles
   * would sit on the live timeline but not in the recorded entry, so a redo would bring the
   * footage back bare.
   *
   * The stretches are RAW source seconds `[from, to)`, the before/after difference of the clip's
   * `[inPointOf, outPointOf]` window; the host owns any edge slack. A throwing host never breaks
   * the drag (rule #26: logged, not silent).
   */
  const restoreSubtitlesOnRestored = (element: TrackElement, before: [number, number]) => {
    const hook = (window as any).__twick_restore_subtitles as
      | ((restored: Array<[number, number]>) => void)
      | null
      | undefined;
    if (typeof hook !== "function") return;
    if (!(element instanceof VideoElement)) return;
    if (!isMainVideoTrack(editor.getTrackById(element.getTrackId()))) return;
    // An inserted clip reads its OWN file: its source seconds are not the recording's, and nothing
    // in it is transcribed, so there are no subtitles to bring back for what it reads back.
    if (isInsertedClip(element)) return;
    const after: [number, number] = [inPointOf(element), outPointOf(element)];
    const restored: Array<[number, number]> = [];
    // The in-point moved back (left-edge give-back): its head came back.
    if (after[0] < before[0] - 1e-6) restored.push([after[0], before[0]]);
    // The out-point moved on (right-edge give-back): its tail came back.
    if (after[1] > before[1] + 1e-6) restored.push([before[1], after[1]]);
    if (restored.length === 0) return;
    try {
      hook(restored);
    } catch (err) {
      console.error("[give-back] subtitle restore hook failed:", err);
    }
  };

  /**
   * A main-track clip keeps its eye-contact state on whatever a trim or give-back brings back:
   * the exclusions are SOURCE windows, so newly read footage would otherwise play with whatever
   * state was set for it before, in the preview and the export (see `eyeContactToReassert`). Goes
   * through the same event the eye-contact toggle sends, so the app's queue merges and saves it.
   */
  const keepEyeContactOnRestored = (element: TrackElement, before: [number, number]) => {
    const bridge = (window as any).__twick_eyecontact as
      | { ranges?: Array<[number, number]>; active?: boolean; mainTrackId?: string }
      | null
      | undefined;
    if (!bridge?.active || element.getTrackId() !== bridge.mainTrackId) return;
    // An inserted clip reads its OWN file, and the exclusions are RECORDING source windows.
    if (isInsertedClip(element)) return;
    const after: [number, number] = [inPointOf(element), outPointOf(element)];
    const toggle = eyeContactToReassert(before, after, bridge.ranges);
    if (toggle) window.dispatchEvent(new CustomEvent("twick-eyecontact-clip", { detail: toggle }));
  };

  /**
   * MAGNETIC MAIN TRACK: after any drag commit on the main "Video" track, close every gap
   * (including the leading one at t=0) so the recording is always contiguous from 0:00 — dragging
   * a clip toward the start snaps it flush, trimming a clip's head pulls everything left, and no
   * black dead-space can be left behind (founder-reported UX bug). Overlay/B-roll/text tracks are
   * NOT normalized — they're free-floating by design. Fire-and-forget: closeVideoTrackGaps is a
   * separate one-undo commit (undo #1 reopens the gap, undo #2 reverts the drag). Duck-typed so a
   * stale vendored/node_modules timeline build degrades to today's behavior instead of throwing.
   */
  const closeMainTrackGapsIfNeeded = (element: TrackElement) => {
    try {
      const track = editor.getTrackById(element.getTrackId());
      if (!isMainVideoTrack(track)) return;
      const close = (editor as any).closeVideoTrackGaps;
      if (typeof close === "function") {
        Promise.resolve(close.call(editor)).catch(() => {});
      }
    } catch {
      /* non-fatal — magnetic close is an enhancement, never break the drag commit */
    }
  };

  /**
   * Commit a main-track drag-to-reorder. The view has already guaranteed: reorder was ACTIVATED
   * (8px/long-press gates), not cancelled (Esc/pointercancel/blur), and `toSlot` is a
   * NON-IDENTITY slot recomputed from the drop pointer. One engine op = one undo entry = one
   * autosave; the engine re-checks identity/bounds as a belt (returns moved:false, no commit).
   * Contiguity is true by construction — closeMainTrackGapsIfNeeded is NOT called here.
   */
  const onMainReorder = (
    payload: { element: TrackElement; dragType: string; updates: { start: number; end: number } },
    toSlot: number
  ) => {
    try {
      const reorder = (editor as unknown as {
        reorderMainTrackElement?: (id: string, slot: number) => { moved: boolean; overlaysPinnedCount: number };
      }).reorderMainTrackElement;
      if (typeof reorder !== "function") return; // duck-typed — older dist without the op = no-op
      const commit = () => {
        const result = reorder.call(editor, payload.element.getId(), toSlot);
        if (result?.moved) {
          setSelectedItem(payload.element);
          editor.refresh();
          if (result.overlaysPinnedCount > 0) {
            // One-time "overlays and B-roll stay where they are" toast — the app listens.
            try {
              window.dispatchEvent(new CustomEvent("twick-reorder-overlays-pinned"));
            } catch {
              /* non-fatal */
            }
          }
        }
      };
      // If playback restarted mid-drag (space bar), settle the pool before permuting s/e.
      const ctrl = (window as unknown as {
        __webcodecs_controller?: { isPlaying?: () => boolean; pause?: () => void; state?: string };
      }).__webcodecs_controller;
      // PlaybackController exposes a `state` field, not isPlaying() — check both so the
      // mid-drag playback-restart defer actually runs (adversarial review #118 finding 1).
      const playing = ctrl?.isPlaying?.() ?? ctrl?.state === "playing";
      if (playing) {
        ctrl?.pause?.();
        requestAnimationFrame(commit);
      } else {
        commit();
      }
    } catch (err) {
      // Non-fatal — the pin means the timeline is visibly unchanged — but never silent (#26).
      console.error("[reorder] commit failed (timeline unchanged):", err);
    }
  };

  /**
   * R3 (drag-to-snap commits, founder-approved 2026-08-05): settle a COMPLETED main-track
   * pin-MOVE that committed no reorder. The MOVE pin renders the clip flush at its magnetic slot
   * for the whole gesture (track-element.tsx) — when the track holds a real gap, that rendered
   * position was never engine truth ("looks snapped, zoomed out it isn't", audit R3; only a zoom
   * resync revealed the lie). Committing closeVideoTrackGaps makes the pinned position the
   * truth: one engine op = one undo entry, the exact same heal every trim commit and the toolbar
   * "Close gaps" button already run. Gapless releases stay ZERO-mutation — closeVideoTrackGaps
   * returns before any commit when it finds no gap — so the no-spurious-history guard on pinned
   * releases (#118 spec) still holds.
   */
  const onMainPinSettle = (payload: { element: TrackElement }) => {
    closeMainTrackGapsIfNeeded(payload.element);
  };

  /**
   * Only allow separator drop (new track) when the element may leave its track at all.
   * Captions are excluded: they are time-pinned to THEIR caption track — a separator drop
   * would strand them on a generic 'element' track and silently strip caption semantics
   * (ripple caption guards, styling tools, the host app's subtitle pipeline).
   */
  const wouldBeElementTrack = (el: TrackElement): boolean => {
    const elType = el.getType().toLowerCase();
    return (
      elType !== "video" &&
      elType !== "image" &&
      elType !== "audio" &&
      elType !== "caption"
    );
  };

  const onElementDrop = async (params: ElementDropParams): Promise<void> => {
    const { element, dragType, updates, dropTarget } = params;
    const tracks = editor.getTimelineData()?.tracks ?? [];

    // Rejected cross-track drops MUST NOT silently return: the clip's local drag position has
    // already moved horizontally, and nothing would snap it back (element start/end unchanged →
    // TrackElementView never re-syncs → clip stays visually displaced until an unrelated
    // re-render). Committing the drag as a same-track move keeps the UI truthful: the vertical
    // component is ignored, the horizontal (time) component applies on the element's own track.
    const fallBackToSameTrackMove = () => {
      onElementDrag({ element, dragType, updates });
    };

    // A trim is NEVER a cross-track intent — the handles keep dragType START/END precisely so
    // the edge-drag source-offset math runs (setStartAt etc. lives on the onElementDrag path
    // only). Routing is by release coordinate, so without this belt an END-trim released with
    // the pointer drifted onto a compatible lane would remove+re-add the clip cross-track:
    // wrong source slice on START trims, and a main-track clip ripped out of the recording
    // (the main-track pin covers MOVE only). Audit 2026-07-12 finding 1.
    if (dragType === DRAG_TYPE.START || dragType === DRAG_TYPE.END) {
      fallBackToSameTrackMove();
      return;
    }

    if (!dropTarget) {
      return;
    }

    if (dropTarget.type === "separator") {
      if (!wouldBeElementTrack(element)) {
        fallBackToSameTrackMove();
        return;
      }
      await editor.moveElementToNewTrackAt(
        element,
        dropTarget.separatorIndex,
        updates.start
      );
      setSelectedItem(element);
      editor.refresh();
      return;
    }

    const targetTrack = tracks[dropTarget.trackIndex];
    if (!targetTrack) {
      fallBackToSameTrackMove();
      return;
    }

    if (!canDropElementOnTrack(element, targetTrack)) {
      fallBackToSameTrackMove();
      return;
    }

    const start = updates.start;
    const end = updates.end;
    const elementId = element.getId();
    const currentTrackId = element.getTrackId();

    let hasOverlap = false;
    const others = targetTrack.getElements().filter((el) => el.getId() !== elementId);
    for (const other of others) {
      const oStart = other.getStart();
      const oEnd = other.getEnd();
      if (start < oEnd && end > oStart) {
        hasOverlap = true;
        break;
      }
    }

    if (hasOverlap) {
      await editor.moveElementToNewTrackAt(
        element,
        dropTarget.trackIndex + 1,
        updates.start
      );
      setSelectedItem(element);
      editor.refresh();
      return;
    }

    if (currentTrackId === targetTrack.getId()) {
      onElementDrag({ element, dragType, updates });
      return;
    }

    // removeElement commits before the re-add, and timeline-view fires this drop without an await
    // or a catch, so a re-add that throws used to lose the clip. It never leaves it removed now.
    // The re-add is a MOVE (keepTimes): the clip keeps the times it was dropped at, its in-point and
    // its length, with no main-end limit, no pull-back and no cut to its file (Ben, 2026-11-02:
    // moving a clip never changes it). The probe still runs, so a dead file still puts it back.
    const homeStart = element.getStart();
    const homeEnd = element.getEnd();
    editor.removeElement(element);
    element.setStart(updates.start);
    element.setEnd(updates.end);
    try {
      if (await editor.addElementToTrack(targetTrack, element, { keepTimes: true })) {
        setSelectedItem(element);
        editor.refresh();
        return;
      }
      console.error("[Timeline] cross-row drop: the target row refused the clip; putting it back");
    } catch (error) {
      if (
        error instanceof ValidationError &&
        error.errors?.includes(VALIDATION_ERROR_CODE.COLLISION_ERROR)
      ) {
        // The row refused the clip's span: give it a new row at the same times, as an overlap drop
        // does. Unreachable today (the overlap check above already passed and the move keeps its
        // times; the track's own check is the stricter one), kept so a refusal can never lose it.
        try {
          if (await editor.moveElementToNewTrackAt(element, dropTarget.trackIndex + 1, element.getStart())) {
            setSelectedItem(element);
            editor.refresh();
            return;
          }
          console.error("[Timeline] cross-row drop: no new row for the clip; putting it back");
        } catch (moveError) {
          console.error("[Timeline] cross-row drop: no new row for the clip; putting it back:", moveError);
        }
      } else {
        console.error("[Timeline] cross-row drop could not re-add the clip; putting it back:", error);
      }
    }
    // Back into its own slot, vacated a moment ago: no probe and no validation, so it cannot fail
    // the same way again. One commit, so the undo stack holds the clip.
    const home = editor.getTrackById(currentTrackId);
    if (!home) {
      console.error("[Timeline] cross-row drop: the clip's own row is gone; it could not be put back");
      return;
    }
    element.setStart(homeStart);
    element.setEnd(homeEnd);
    home.createFriend().addElement(element, true);
    editor.commitRefresh();
  };

  // Get timeline data from editor
  const timelineData = useMemo(() => editor.getTimelineData(), [changeLog]);

  const { setSeekTime, setCurrentTime } = useLivePlayerContext();

  /**
   * Handles track reordering in the timeline.
   * Updates the track order in the editor based on the
   * new arrangement of tracks.
   *
   * @param reorderedItems - Array of tracks in their new order
   *
   * @example
   * ```js
   * onReorder([track1, track2, track3]);
   * // Reorders tracks in the specified sequence
   * ```
   */
  const onReorder = (reorderedItems: Track[]) => {
    editor.reorderTracks(reorderedItems);
    editor.refresh();
  };

  /**
   * Handles seeking to a specific time in the timeline.
   * Updates both the current time and seek time in the player.
   *
   * @param time - The time in seconds to seek to
   *
   * @example
   * ```js
   * onSeek(30.5);
   * // Seeks to 30.5 seconds in the timeline
   * ```
   */
  const onSeek = (time: number) => {
    setCurrentTime(time);
    setSeekTime(time);
  };

  /**
   * Handles selection changes in the timeline.
   * Updates the selected item in the timeline context.
   *
   * @param selectedItem - The newly selected track or element
   *
   * @example
   * ```js
   * onSelectionChange(videoElement);
   * // Selects the specified video element
   *
   * onSelectionChange(null);
   * // Clears the current selection
   * ```
   */
  const onSelectionChange = (selectedItem: TrackElement | Track | null) => {
    setSelectedItem(selectedItem);
  };

  const onAddTrack = () => {
    const tracks = editor.getTimelineData()?.tracks || [];
    editor.addTrack(`Track_${tracks.length + 1}`);
  };

  return {
    timelineData,
    onAddTrack,
    onElementDrag,
    onElementDrop,
    onMainReorder,
    onMainPinSettle,
    onReorder,
    onSeek,
    onSelectionChange,
    selectedItem,
    totalDuration,
  };
};
