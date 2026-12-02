import { TRACK_TYPES, resolveInsertLandingTime, type Track } from "@twick/timeline";
import { isMainVideoTrack } from "./editor.utils";
import { TIMELINE_DROP_MEDIA_TYPE } from "./constants";
import type { DroppableAssetType } from "./asset-type";
import { isInsertClipEnabled, type PickMediaRangeItem } from "./media-range";
import { insertOfferFor } from "./insert-clip";

/**
 * Insert a clip into the video: dragging a library VIDEO tile onto the main "Video" track inserts
 * it at the drop time (helpers/insert-clip.ts), with the insert caret while dragging. Images and
 * sounds over the video track stay rejected, and with the host's switch off nothing here changes
 * anything.
 */

/**
 * HTML5 keeps a drag's DATA unreadable until the drop, but its TYPES are readable while dragging.
 * So a panel tile marks its kind as an extra type, `application/x-twick-media-kind-<kind>`, beside
 * its payload, and the timeline reads it to tell a video from an image or a sound under the pointer.
 */
export const TIMELINE_DROP_KIND_PREFIX = "application/x-twick-media-kind-";

const DROPPABLE_KINDS: readonly DroppableAssetType[] = ["video", "audio", "image"];

export const timelineDropKindType = (kind: DroppableAssetType): string => `${TIMELINE_DROP_KIND_PREFIX}${kind}`;

/** What a studio panel tile drags (video-panel.tsx and friends). */
export interface TimelineDropPayload {
  type: DroppableAssetType;
  url: string;
  needsProxy?: boolean;
  name?: string;
}

/**
 * Starts a panel tile's drag: the payload under TIMELINE_DROP_MEDIA_TYPE exactly as before
 * (`JSON.stringify(payload)`), plus the kind marker. Pass the payload literal the panel used to
 * write, so the JSON is byte-identical.
 */
export function setTimelineDropMedia(
  dataTransfer: Pick<DataTransfer, "setData">,
  payload: TimelineDropPayload
): void {
  dataTransfer.setData(TIMELINE_DROP_MEDIA_TYPE, JSON.stringify(payload));
  dataTransfer.setData(timelineDropKindType(payload.type), payload.type);
}

/** The dragged tile's kind from a drag's types (dragover), or null: none, unknown, or an OS file. */
export function draggedMediaKind(types: ArrayLike<string> | null | undefined): DroppableAssetType | null {
  if (!types) return null;
  for (const type of Array.from(types)) {
    if (!type.startsWith(TIMELINE_DROP_KIND_PREFIX)) continue;
    const kind = type.slice(TIMELINE_DROP_KIND_PREFIX.length) as DroppableAssetType;
    if (DROPPABLE_KINDS.includes(kind)) return kind;
  }
  return null;
}

const isTrackLocked = (track: Track): boolean =>
  (track.getProps() as { locked?: boolean } | undefined)?.locked === true;

/**
 * Whether a drop of `kind` on `track` offers insert: the switch exactly on (isInsertClipEnabled), a
 * video, the main "Video" track, and that track unlocked (a locked one would only refuse after the
 * window: it behaves as today instead). The dragover caret and the drop's picker request both ask
 * this, so the caret never shows where the drop would not offer insert.
 */
export function offersInsertDrop(
  track: Track | null | undefined,
  kind: DroppableAssetType | null | undefined
): boolean {
  return (
    isInsertClipEnabled() && kind === "video" && !!track && isMainVideoTrack(track) && !isTrackLocked(track)
  );
}

export type TimelineDragOver = "insert" | "reject" | "preview";

/**
 * What a drag over a row shows (useTimelineDrop's handleDragOver):
 * - `insert`: the insert caret at the landing time (offersInsertDrop);
 * - `reject`: nothing. The main track, Subtitles and scene rows refuse every NEW media drop
 *   (canDropElementOnTrack re-routes it to a fresh row), so a preview there would promise a drop
 *   that does not happen; this is today's rule, and still the answer for an image or a sound over
 *   the video track, an OS file, a locked video track, or anything with the switch off;
 * - `preview`: today's drop rectangle (any other row, or none).
 */
export function timelineDragOver(
  track: Track | null | undefined,
  kind: DroppableAssetType | null | undefined
): TimelineDragOver {
  if (offersInsertDrop(track, kind)) return "insert";
  if (
    track != null &&
    (isMainVideoTrack(track) || track.getType() === TRACK_TYPES.CAPTION || track.getType() === TRACK_TYPES.SCENE)
  ) {
    return "reject";
  }
  return "preview";
}

/**
 * What the picker is asked for a VIDEO dropped on `track` at `dropTime` (on the RAW url, before any
 * proxy). On the video track with insert offered: the insert hint, opening the window on "Insert
 * here", with `insertAt` where the clip will land (resolveInsertLandingTime at the drop time), or
 * for a file that cannot be inserted the reason (R23: insertOfferFor). Anywhere else, and with the
 * switch off: exactly today's `{ url }`. The drag payload's name is made up, so it is never sent.
 */
export function timelineDropPickItem(
  track: Track | null | undefined,
  data: { url: string },
  dropTime: number
): PickMediaRangeItem {
  if (!track || !offersInsertDrop(track, "video")) return { url: data.url };
  return {
    url: data.url,
    ...insertOfferFor({ url: data.url }, "insert", () => resolveInsertLandingTime(track.getElements(), dropTime)),
  };
}
