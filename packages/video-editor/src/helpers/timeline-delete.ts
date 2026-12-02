import { isInsertedClip, Track, TrackElement, type TimelineEditor } from "@twick/timeline";
import { isMainVideoTrack } from "./editor.utils";
import { recordCaptionRemoval } from "./caption-records";

const isTrackLocked = (t?: Track | null) =>
  (t?.getProps() as { locked?: boolean } | undefined)?.locked === true;

/**
 * The commit pipeline rounds s/e to 3 decimals while engine ops write exact floats, so an element
 * that only TOUCHES an insert's edge can sit a fraction of a millisecond across it: not overlapping.
 */
const EDGE_EPS = 1e-3;

/**
 * Deletes tracks and clips from the timeline: the mutation behind useTimelineControl's deleteItem
 * (Delete/Backspace, the toolbar button), out of the hook so it can run against a real engine in
 * tests. It never asks anything; the hook confirms a track delete first and handles the selection.
 *
 * ONE undo entry for the whole selection (batchHistory). Each removeTrack/rippleRemoveElement
 * snapshots on its own, so deleting 5 clips wrote 5 entries: Cmd+Z then walked back through four
 * intermediate states the creator never saw, and looked like "undo only removes one at a time".
 *
 * - The MAIN recording track is never deleted. Its header is also the drag handle, so clicking it
 *   to grab a track SELECTS it, and a bare Delete/Backspace then removed the creator's whole
 *   recording with no confirmation, nothing to put it back, and an autosave within 3 s. Guarding at
 *   the MUTATION site covers the button, the keyboard and any future caller.
 * - A locked track, or a clip on one, is kept and counted in `keptLocked`.
 * - A subtitle the creator deletes stays deleted: its id goes on the Subtitles track's
 *   removedSourceIds inside this same batch, so a later restore of nearby footage never brings it
 *   back, and one undo takes back both (helpers/caption-records.ts).
 * - Any other clip goes by rippleRemoveElement: the main track closes up with the captions, every
 *   other track is time-pinned and moves nothing.
 * - AN INSERTED CLIP (insert a clip into the video: `isInsertedClip` on the main track) is cut out
 *   of EVERY track with rippleDeleteRanges([[start, end]]), the inverse of the rippleInsertAt that
 *   moved every track later. rippleRemoveElement would close only the main track and the captions,
 *   leaving layers and music late by the clip's length. Inserts go FIRST, at the times they are
 *   shown (every track's gap is where the insert is): rippleDeleteRanges commits cloned tracks, so
 *   the rest of the selection is then found again by id. Its commit is synchronous (a timeline
 *   test pins that), so it lands inside this batch; whether it landed is read from the version.
 *   The insert is read LIVE (its track's element under the same id), never from the selection's
 *   instance: an edit since it was selected (a cut before it, an undo) rebuilds every track, and
 *   the stale copy's start and end would cut the wrong stretch. Other tracks' locks do not stop the
 *   ripple, as for rippleInsertAt: skipping a locked row would leave it on the wrong words.
 * - A selected element on ANOTHER track that an insert's cut would trim, split or take (it
 *   overlaps an insert's span) is removed BEFORE the cut, when its track is unlocked: off the main
 *   track rippleRemoveElement moves nothing, and the cut would otherwise split a music bed spanning
 *   the insert into two new halves that both stay. A subtitle among them is recorded as removed.
 * - A selected element on a LOCKED track lying wholly inside an insert's span is taken by the cut
 *   (the ripple ignores locks): counted as removed, a subtitle recorded (the creator chose to delete
 *   it, so it is not a plain cut; an UNselected subtitle the cut takes is never recorded). One that
 *   only overlaps the span is trimmed or split by the cut and still counts as kept.
 * - Every other element keeps the shipped order exactly: lock first (kept), then removed, the
 *   subtitle recorded even when an earlier removal in this selection already took it (a recording
 *   piece's ripple takes the subtitles over it), so a delete with no insert in it behaves as it
 *   always did.
 */
export function deleteTimelineItems(
  editor: TimelineEditor,
  items: ReadonlyArray<Track | TrackElement>
): { removed: number; keptLocked: number } {
  let removed = 0;
  let keptLocked = 0;
  editor.batchHistory(() => {
    const ranges: Array<[number, number]> = [];
    let rest: Array<Track | TrackElement> = [];
    for (const item of items) {
      // The selection's flag only picks the candidates (an id's flag never changes, and a large
      // selection of subtitles then pays no extra lookup); the range is read from the live element.
      if (item instanceof TrackElement && isInsertedClip(item)) {
        const track = editor.getTrackById(item.getTrackId());
        const live = track?.getElementById(item.getId()) as TrackElement | undefined;
        if (live && isMainVideoTrack(track)) {
          if (isTrackLocked(track)) keptLocked++;
          else ranges.push([live.getStart(), live.getEnd()]);
          continue;
        }
      }
      rest.push(item);
    }
    // The selected elements the insert's cut took, told apart by looking just before and just
    // after THAT cut, so nothing else in the selection changes how it is counted or recorded.
    const takenByCut = new Set<string>();
    if (ranges.length > 0) {
      const overlaps = (el: TrackElement) =>
        ranges.some(([from, to]) => el.getStart() < to - EDGE_EPS && el.getEnd() > from + EDGE_EPS);
      const within = (el: TrackElement) =>
        ranges.some(([from, to]) => el.getStart() >= from - EDGE_EPS && el.getEnd() <= to + EDGE_EPS);
      // Locked-track elements wholly inside a span: the only ones the cut can take for them.
      const insideLocked: TrackElement[] = [];
      const untouched: Array<Track | TrackElement> = [];
      for (const item of rest) {
        if (item instanceof TrackElement) {
          const track = editor.getTrackById(item.getTrackId());
          const live = track?.getElementById(item.getId()) as TrackElement | undefined;
          if (track && live && !isMainVideoTrack(track) && overlaps(live)) {
            if (!isTrackLocked(track)) {
              recordCaptionRemoval(track, live);
              editor.rippleRemoveElement(live);
              removed++;
              continue;
            }
            if (within(live)) insideLocked.push(live);
          }
        }
        untouched.push(item);
      }
      rest = untouched;
      const versionBefore = editor.getLatestVersion();
      editor.rippleDeleteRanges(ranges).catch((error: unknown) => {
        console.error("[Timeline] deleting an inserted clip failed", { ranges, error });
      });
      if (editor.getLatestVersion() !== versionBefore) {
        removed += ranges.length;
        for (const el of insideLocked) {
          if (!editor.getTrackById(el.getTrackId())?.getElementById(el.getId())) takenByCut.add(el.getId());
        }
      }
    }

    for (const stale of rest) {
      if (stale instanceof Track) {
        const track = editor.getTrackById(stale.getId());
        if (!track || isMainVideoTrack(track)) continue;
        if (isTrackLocked(track)) { keptLocked++; continue; }
        editor.removeTrack(track);
        removed++;
      } else if (stale instanceof TrackElement) {
        const elTrack = editor.getTrackById(stale.getTrackId());
        // Taken by the insert's cut above (its track's lock did not keep it, so it is not "kept").
        // Nothing left to remove, but a subtitle the creator chose to delete is still recorded as
        // removed, in this same batch.
        if (takenByCut.has(stale.getId())) {
          recordCaptionRemoval(elTrack, stale);
          removed++;
          continue;
        }
        if (isTrackLocked(elTrack)) { keptLocked++; continue; }
        const el = elTrack?.getElementById(stale.getId()) as TrackElement | undefined;
        // Gone already (taken mid-loop by an earlier removal, a recording piece's ripple taking the
        // subtitles over it, or before this delete): nothing left to remove, but a subtitle the
        // creator chose to delete is still recorded, exactly as the shipped delete did, so a later
        // give-back over that footage never brings it back (a missing track records nothing).
        if (!elTrack || !el) {
          recordCaptionRemoval(elTrack, stale);
          removed++;
          continue;
        }
        recordCaptionRemoval(elTrack, el);
        editor.rippleRemoveElement(el);
        removed++;
      }
    }
  });
  return { removed, keptLocked };
}

/**
 * The canvas right-click Delete (usePlayerManager's deleteElement): the element under `elementId`,
 * deleted through deleteTimelineItems like Delete/Backspace, so an inserted clip ripples back on
 * every track and a subtitle is recorded as removed, one undo entry either way.
 * - `locked`: its track is locked, nothing changes (the menu says why instead of dead-clicking);
 * - `missing`: no track holds it, nothing changes;
 * - `failed`: deleteTimelineItems removed nothing (an inserted clip's cut that did not land; it is
 *   logged there), so the caller keeps the selection and draws nothing new;
 * - `deleted`: deleteTimelineItems removed it (the caller clears the selection and redraws).
 */
export function deleteCanvasElement(
  editor: TimelineEditor,
  elementId: string
): "deleted" | "locked" | "missing" | "failed" {
  for (const track of editor.getTimelineData()?.tracks ?? []) {
    const element = track.getElementById(elementId) as TrackElement | undefined;
    if (!element) continue;
    if (isTrackLocked(track)) return "locked";
    return deleteTimelineItems(editor, [element]).removed > 0 ? "deleted" : "failed";
  }
  return "missing";
}
