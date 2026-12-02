import { AudioElement, VideoElement, isInsertedClip, type TrackElement } from "@twick/timeline";

/**
 * Insert a clip into the video: what an element on the main "Video" track IS, for the timeline's
 * look. The main track holds the creator's recording AND any inserted clips (`props.inserted ===
 * true`, isInsertedClip), so every recording-only decoration keys on "a recording piece", never on
 * "the main track": the waveform, the filmstrip, the silence bands, the eye-contact marks and the
 * tail clamp describe the recording's audio, frames and source seconds, which an inserted clip
 * does not have. An inserted clip is drawn as a clip instead (INSERTED_CLIP_CLASS, its file name).
 */

/** The class an inserted clip's block carries; timeline.css styles it. */
export const INSERTED_CLIP_CLASS = "twick-inserted-clip";

/**
 * The inserted clip's colour, the same value timeline.css gives `--twick-inserted-clip-bg`. The
 * block's inline background reads the variable with this as its fallback, so a host whose
 * stylesheet predates the rule still draws a distinct block, never the recording's green.
 */
export const INSERTED_CLIP_FALLBACK_COLOR = "#4b5f7d";

/**
 * isInsertedClip, safe on a duck-typed element: anything without `getType` and `getProps` (a
 * host's or a test's stand-in for the selection) is not an insert, and this never throws.
 */
export function isInsertedElement(element: unknown): boolean {
  const el = element as { getType?: unknown; getProps?: unknown } | null | undefined;
  if (!el || typeof el.getType !== "function" || typeof el.getProps !== "function") return false;
  return isInsertedClip(element as TrackElement);
}

/** A recording piece: on the main track, a video, and NOT an inserted clip (the flag decides). */
export function isRecordingPiece(element: TrackElement, onMainTrack: boolean): boolean {
  return onMainTrack && element.getType() === "video" && !isInsertedElement(element);
}

/** A full UUID and the underscore the media upload puts before the file's name (`<uuid>_<name>`). */
const UPLOAD_ID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_/i;

/**
 * An inserted clip's label: its file name, from its src's last path segment (query and hash
 * ignored), decoded, without the upload's `<uuid>_` storage prefix. "Inserted clip" when the src
 * names no file.
 */
export function insertedClipLabel(element: TrackElement): string {
  const src = String((element.getProps() as { src?: unknown } | undefined)?.src ?? "");
  let path = src.split(/[?#]/)[0];
  try {
    path = new URL(src).pathname;
  } catch {
    /* not absolute: the raw path above */
  }
  let name = path.split("/").pop() ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {
    /* a stray %: keep it as written */
  }
  name = name.replace(UPLOAD_ID_PREFIX, "");
  return name.trim() || "Inserted clip";
}

/**
 * Whether a main-track clip may LIFT for drag-to-reorder (the ghost and the orange caret). Today's
 * rules (main track, unlocked, a video, one selected at most, two clips or more), plus: never an
 * inserted clip, which the engine refuses to reorder (`reorderMainTrackElement`), so a caret for it
 * would promise a drop that never happens.
 */
export function canLiftForReorder(args: {
  onMainTrack: boolean;
  locked: boolean;
  element: TrackElement;
  selectedCount: number;
  mainTrackElementCount?: number;
}): boolean {
  return (
    args.onMainTrack &&
    !args.locked &&
    args.element.getType() === "video" &&
    !isInsertedElement(args.element) &&
    args.selectedCount <= 1 &&
    (args.mainTrackElementCount ?? 0) >= 2
  );
}

/**
 * What the properties inspector shows for the selected element:
 * - `transform`: the fork's Transform section (position, size, rotation, opacity, Front/Back) for
 *   anything but a sound, as before, but NEVER for an inserted clip: the export renders an insert
 *   over the full canvas with its fit and ignores its frame, so any frame edit would make preview
 *   and export disagree.
 * - `playback`: the fork's Playback section (rate 0.25-2x, volume 0-200%) for a video or a sound,
 *   as before, but NEVER for an inserted clip. An insert is trim, volume and delete only, and its
 *   volume is attenuate-only (0-100%): the host's panel owns it. A 150% here would play at 100% in
 *   the preview and 150% in the export.
 * - `hostVideoExtra`: the host's slot (`window.__twick_panel_extra`, kind "video") for an inserted
 *   clip only, where the host shows its Fit / Fill / Blur and volume controls. Recording pieces and
 *   ordinary video layers never get it.
 */
export function inspectorPanelsFor(element: TrackElement | null | undefined): {
  transform: boolean;
  playback: boolean;
  hostVideoExtra: boolean;
} {
  if (!element) return { transform: false, playback: false, hostVideoExtra: false };
  const inserted = isInsertedElement(element);
  const audio = element instanceof AudioElement;
  const media = element instanceof VideoElement || audio;
  return { transform: !audio && !inserted, playback: media && !inserted, hostVideoExtra: inserted };
}

/**
 * Why a canvas edit (a Fabric move, scale, rotate or text edit, committed as ITEM_UPDATED) must
 * not be committed, or null to commit it:
 * - `inserted-clip`: an inserted clip's frame is never edited (the export renders it full canvas
 *   with its fit); its canvas object is locked too (packages/canvas helpers/inserted-clip.ts), and
 *   this is the belt behind that;
 * - `locked`: its track is locked (the padlock), as before.
 */
export function canvasEditRefusal(
  element: TrackElement | null | undefined,
  track: { getProps: () => unknown } | null | undefined
): "inserted-clip" | "locked" | null {
  if (!element) return null;
  if (isInsertedElement(element)) return "inserted-clip";
  if ((track?.getProps() as { locked?: boolean } | undefined)?.locked === true) return "locked";
  return null;
}
