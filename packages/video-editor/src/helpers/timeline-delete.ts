import { isInsertedClip, Track, TrackElement, type TimelineEditor } from "@twick/timeline";
import { isMainVideoTrack } from "./editor.utils";
import { recordCaptionRemoval } from "./caption-records";

const isTrackLocked = (t?: Track | null) =>
  (t?.getProps() as { locked?: boolean } | undefined)?.locked === true;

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
 */
export function deleteTimelineItems(
  editor: TimelineEditor,
  items: ReadonlyArray<Track | TrackElement>
): { removed: number; keptLocked: number } {
  let removed = 0;
  let keptLocked = 0;
  editor.batchHistory(() => {
    const ranges: Array<[number, number]> = [];
    const rest: Array<Track | TrackElement> = [];
    for (const item of items) {
      if (item instanceof TrackElement && isInsertedClip(item)) {
        const track = editor.getTrackById(item.getTrackId());
        if (isMainVideoTrack(track)) {
          if (isTrackLocked(track)) keptLocked++;
          else ranges.push([item.getStart(), item.getEnd()]);
          continue;
        }
      }
      rest.push(item);
    }
    if (ranges.length > 0) {
      const versionBefore = editor.getLatestVersion();
      editor.rippleDeleteRanges(ranges).catch((error: unknown) => {
        console.error("[Timeline] deleting an inserted clip failed", { ranges, error });
      });
      if (editor.getLatestVersion() !== versionBefore) removed += ranges.length;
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
        if (isTrackLocked(elTrack)) { keptLocked++; continue; }
        const el = elTrack?.getElementById(stale.getId()) as TrackElement | undefined;
        // Gone already: inside an insert's span, cut with it above. Nothing left to remove.
        if (!elTrack || !el) { removed++; continue; }
        recordCaptionRemoval(elTrack, el);
        editor.rippleRemoveElement(el);
        removed++;
      }
    }
  });
  return { removed, keptLocked };
}
