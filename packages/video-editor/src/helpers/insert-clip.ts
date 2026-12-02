import {
  INSERTED_CLIP_KEY,
  MIN_SPLIT_PIECE_SECONDS,
  VideoElement,
  isInsertedClip,
  resolveInsertLandingTime,
  type Frame,
  type Size,
  type TimelineEditor,
  type TrackElement,
} from "@twick/timeline";
import { isMainVideoTrack } from "./editor.utils";
import { playheadTimeSec } from "./playhead-time";
import {
  applyMediaRange,
  isInsertClipEnabled,
  isInsertAt,
  isInsertPick,
  type InsertBlockedReason,
  type MediaAddMode,
  type PickedMediaRange,
} from "./media-range";

/**
 * Insert a clip into the video: the one builder and the one insert every add path uses (the panel
 * through useEditorManager.addElement, Public, the canvas drop, and the drag onto the video track).
 * An insert pick (isInsertPick: `mode: "insert"` with a fit) becomes a main-track VideoElement
 * flagged `props.inserted === true`, carrying its own src, `fit` and `volume`; it is probed, then
 * rippled in with `TimelineEditor.rippleInsertAt` (one undo entry). Any other pick is today's layer
 * add, untouched.
 *
 * What the export can open decides what is offered (binding, from the render worker): only MP4,
 * MOV or WebM (ffmpeg's `mov,matroska` whitelist), and only a stored media url (the media CDN url a
 * layer gets), never a blob: url or a signed link.
 */

/**
 * Fired on window when an insert is refused, with `{ reason, message }`: `message` is the plain
 * words for the creator (insertClipMessage), the same shape as the playhead-cut refusal. A refusal
 * adds nothing and writes no undo entry. A clip that fails to load fires `twick-media-add-failed`
 * instead, as a failed layer add does.
 */
export const INSERT_CLIP_REFUSED_EVENT = "twick-insert-clip-refused";

export type InsertClipRefusal =
  | "format"
  | "not-stored"
  | "main-locked"
  | "no-main-track"
  | "too-short"
  | "disabled";

const INSERT_CLIP_MESSAGES: Record<InsertClipRefusal, string> = {
  format: "Only MP4, MOV or WebM clips can be inserted into your video. You can still play this one on top.",
  "not-stored": "This video can't be inserted. You can still add it on top instead.",
  "main-locked": "The video track is locked. Unlock it to insert a clip.",
  "no-main-track": "There's no video track to insert the clip into.",
  "too-short": "That part of the clip is too short to insert. Choose a longer part.",
  disabled: "Inserting a clip isn't available in this editor.",
};

/** The creator-facing words for a refusal (no em dashes, no "AI"). */
export function insertClipMessage(reason: InsertClipRefusal): string {
  return INSERT_CLIP_MESSAGES[reason];
}

/** A url safe to log: origin and path only (a signed link's query is a credential), 500 chars at most. */
const logSafeUrl = (url: unknown): string => {
  if (typeof url !== "string") return String(url);
  let safe = url;
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") safe = `${u.origin}${u.pathname}`;
  } catch {
    /* not a url: logged as given */
  }
  return safe.slice(0, 500);
};

/** A refusal is guidance, not an error: logged as a warning with its reason, then announced. */
function refuseInsert(reason: InsertClipRefusal, url?: unknown): void {
  console.warn(`[twick] insert refused (${reason}); adding nothing`, url === undefined ? "" : logSafeUrl(url));
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(INSERT_CLIP_REFUSED_EVENT, { detail: { reason, message: insertClipMessage(reason) } })
  );
}

/** A failure the creator can only retry: logged as an error, surfaced as the failed-add toast. */
function failInsert(what: string, detail: unknown): void {
  console.error(`[twick] ${what}; adding nothing`, detail);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("twick-media-add-failed"));
}

const INSERT_CONTENT_TYPES = new Set(["video/mp4", "video/quicktime", "video/webm"]);
const INSERT_EXTENSIONS = new Set(["mp4", "mov", "webm"]);

/** A specific `video/...` type, lowercased and without parameters; undefined for anything vaguer. */
const videoContentType = (contentType: unknown): string | undefined => {
  if (typeof contentType !== "string") return undefined;
  const t = contentType.split(";")[0].trim().toLowerCase();
  return /^video\/[a-z0-9][a-z0-9.+-]*$/.test(t) ? t : undefined;
};

/** The last path segment's extension, lowercased (query and hash ignored), or null. */
const urlExtension = (url: string): string | null => {
  let path = url.split(/[?#]/)[0];
  try {
    path = new URL(url).pathname;
  } catch {
    /* not absolute: the raw path above */
  }
  const last = path.split("/").pop() ?? "";
  const dot = last.lastIndexOf(".");
  return dot >= 0 && dot < last.length - 1 ? last.slice(dot + 1).toLowerCase() : null;
};

/**
 * Whether the export can open this file as an insert: MP4, MOV or WebM. A content type naming a
 * video type decides; with none (or a vague one: `video/*`, `application/octet-stream`) the url's
 * extension decides. Unknown is no.
 */
export function isInsertableFormat(url: string, contentType?: string): boolean {
  const ct = videoContentType(contentType);
  if (ct) return INSERT_CONTENT_TYPES.has(ct);
  const ext = urlExtension(url);
  return ext !== null && INSERT_EXTENSIONS.has(ext);
}

/**
 * Query keys (lowercased) that mark a SIGNED link, which expires and which the export refuses:
 * S3 SigV4 (`X-Amz-Signature`, `X-Amz-Credential`), S3 SigV2 (`AWSAccessKeyId`, `Signature`) and
 * CloudFront signed urls (`Signature`, `Key-Pair-Id`, `Policy`).
 */
const SIGNED_URL_KEYS = new Set([
  "x-amz-signature",
  "x-amz-credential",
  "awsaccesskeyid",
  "signature",
  "key-pair-id",
  "policy",
]);

/**
 * Whether `url` is a stored media url an insert may keep as its src: https (the media CDN url a
 * layer gets) and not a signed link (SIGNED_URL_KEYS). Never http:, and never a blob:, data: or
 * file: url: those die with the tab.
 */
export function isStoredMediaUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  for (const key of u.searchParams.keys()) {
    if (SIGNED_URL_KEYS.has(key.toLowerCase())) return false;
  }
  return true;
}

/**
 * A media item's content type, from its metadata (`contentType`, `mimeType`, or `type` when it is a
 * MIME type: the panel's own uploads keep the file's type there). Library rows carry none, so their
 * url's extension decides.
 */
export function contentTypeOf(item: { metadata?: Record<string, unknown> | null }): string | undefined {
  const meta = item?.metadata;
  if (!meta) return undefined;
  for (const key of ["contentType", "mimeType", "type"]) {
    const v = meta[key];
    if (typeof v === "string" && /^[a-z]+\/\S+$/i.test(v)) return v;
  }
  return undefined;
}

/** What an insert is built from: the url it will keep, and the content type when the path knows it. */
export interface InsertClipSource {
  url: string;
  contentType?: string;
}

/**
 * The insert fields of a picker request (PickMediaRangeItem) from a path that offers insert, at
 * most one of them, never both (R23):
 * - `{}` with the switch off (isInsertClipEnabled): the request is exactly today's;
 * - `{ insertBlocked: "source" }` when the url is not a stored https media url (isStoredMediaUrl:
 *   blob:, http:, a signed link), checked first, as the builder checks it;
 * - `{ insertBlocked: "format" }` when the file is not MP4, MOV or WebM (isInsertableFormat);
 * - `{ mode }` otherwise: the hint, so the window never offers an insert the build would refuse.
 *   `layer` opens the window on "Play on top"; `insert` (a drag onto the video track) on the insert.
 *   With it, and only with it, `insertAt`: where the clip would land (`landingAt()`, read only
 *   then; dropped when it is not a finite time at or after 0).
 * Spread it into the request: `pickMediaRange({ url, ...insertOfferFor(item) })`. A path that does
 * not offer insert at all (a drop on an overlay row) sends neither.
 */
export type InsertOffer = { mode?: MediaAddMode; insertBlocked?: InsertBlockedReason; insertAt?: number };

export function insertOfferFor(
  item: InsertClipSource,
  mode: MediaAddMode = "layer",
  landingAt?: () => number | undefined
): InsertOffer {
  if (!isInsertClipEnabled()) return {};
  if (!isStoredMediaUrl(item.url)) return { insertBlocked: "source" };
  if (!isInsertableFormat(item.url, item.contentType)) return { insertBlocked: "format" };
  const at = landingAt?.();
  return isInsertAt(at) ? { mode, insertAt: at } : { mode };
}

/**
 * Where an insert at the playhead would land (the add paths: My assets, Public, the canvas): the
 * engine's resolveInsertLandingTime on the main track at playheadTimeSec(getCurrentTime), the same
 * playhead the insert reads. Undefined with no main "Video" track.
 */
export function insertLandingAtPlayhead(editor: TimelineEditor, getCurrentTime: () => number): number | undefined {
  const main = (editor.getTimelineData()?.tracks ?? []).find((t) => isMainVideoTrack(t));
  if (!main) return undefined;
  return resolveInsertLandingTime(main.getElements(), playheadTimeSec(getCurrentTime));
}

/** An insert's volume: clamped into [0, 1]; missing or not a finite number is 1 (full). */
export function clampInsertVolume(volume: unknown): number {
  return typeof volume === "number" && Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
}

/** The whole canvas, centred (the main recording's frame shape): `props.fit` says how it fills it. */
const fullCanvasFrame = (size: Size): Frame => ({ x: 0, y: 0, size: [size.width, size.height] });

/**
 * Builds the inserted clip for an insert pick, or refuses (logged, announced, null):
 * - not an insert pick with a real fit: a loud failure (`twick-media-add-failed`);
 * - the switch off: `disabled`;
 * - a src that is not a stored media url (blob:, data:, a signed link): `not-stored`;
 * - not MP4, MOV or WebM (content type, else the url's extension): `format`.
 * The element is a layer's VideoElement on the same url (`new VideoElement(url, parentSize)`) with
 * the picked part applied (applyMediaRange: `props.time` = inSec, preset length out - in), then
 * `props.inserted = true`, `props.fit`, `props.volume = clampInsertVolume(volume)` and a full-canvas
 * frame. It is not probed here: insertClipElement probes it.
 */
export function buildInsertedClipElement(
  item: InsertClipSource,
  pick: PickedMediaRange,
  parentSize: Size
): VideoElement | null {
  return buildInsert(item, pick, parentSize).element;
}

/** The builder's answer: the element, or null and whether the refusal was a FAILURE (announced). */
type BuildResult = { element: VideoElement } | { element: null; failed: boolean };

function buildInsert(item: InsertClipSource, pick: PickedMediaRange, parentSize: Size): BuildResult {
  if (!isInsertPick(pick)) {
    failInsert("an insert needs mode insert and a fit (fit, fill or blur)", pick);
    return { element: null, failed: true };
  }
  if (!isInsertClipEnabled()) {
    refuseInsert("disabled", item.url);
    return { element: null, failed: false };
  }
  if (!isStoredMediaUrl(item.url)) {
    refuseInsert("not-stored", item.url);
    return { element: null, failed: false };
  }
  if (!isInsertableFormat(item.url, item.contentType)) {
    refuseInsert("format", item.url);
    return { element: null, failed: false };
  }
  const element = new VideoElement(item.url, parentSize);
  applyMediaRange(element, pick);
  element.setProps({
    ...element.getProps(),
    [INSERTED_CLIP_KEY]: true,
    fit: pick.fit,
    volume: clampInsertVolume(pick.volume),
  });
  element.setFrame(fullCanvasFrame(parentSize));
  return { element };
}

/** The main track's refusal, read live: no "Video" track, or a locked one. */
const mainTrackRefusal = (editor: TimelineEditor): InsertClipRefusal | null => {
  const main = (editor.getTimelineData()?.tracks ?? []).find((t) => isMainVideoTrack(t));
  if (!main) return "no-main-track";
  if ((main.getProps() as { locked?: boolean } | undefined)?.locked === true) return "main-locked";
  return null;
};

/**
 * What an insert did. Not inserted: `failed` is true when it announced a FAILURE
 * (`twick-media-add-failed`, which settles the host's add counter), false for a refusal
 * (`twick-insert-clip-refused`, guidance that settles nothing), so a drop that started the add
 * (`twick-media-add-started`) settles it exactly once.
 */
export type InsertClipOutcome =
  | { inserted: true; at: number; element: VideoElement }
  | { inserted: false; failed: boolean };

/**
 * Inserts a built clip (buildInsertedClipElement) into the main track at `time` (the playhead, or
 * a drop time). Never rejects; every outcome but success is logged and announced here.
 * - The switch is read again (insert is honoured only while it is on), the src is checked again
 *   (isStoredMediaUrl: `not-stored`), and a missing or locked video track is refused, all before
 *   the probe.
 * - The probe is the layer's (`updateVideoMeta`, as ElementAdder runs it) without its contain-fit
 *   frame, so the full-canvas frame stays. A clip that fails to load is `twick-media-add-failed`.
 * - `props.fileDuration` is set from the probe, so grow-back (seamSourceBudget) never depends on a
 *   probe value surviving save and reload; an unknown length (a WebM answering Infinity) is logged
 *   and left unset (grow-back then stays at 0). As a layer is, a part running past the file is cut
 *   to it; less than one frame left is `too-short`.
 * - `rippleInsertAt` makes ONE commit (one undo entry, one autosave). The same instance lands on
 *   the track, so the caller can select it.
 */
export async function insertClipElement(
  editor: TimelineEditor,
  element: TrackElement,
  time: number
): Promise<InsertClipOutcome> {
  const refused = { inserted: false, failed: false } as const;
  const failed = { inserted: false, failed: true } as const;
  const clip = element as VideoElement;
  if (!isInsertedClip(element) || typeof clip.updateVideoMeta !== "function") {
    failInsert("only a clip flagged as an insert can be inserted", element?.getId?.());
    return failed;
  }
  if (!isInsertClipEnabled()) {
    refuseInsert("disabled", clip.getSrc());
    return refused;
  }
  // Read again here, not only in the builder: an element can reach this export without it (B4's
  // drop, a host), and a blob: or signed src must never be stored.
  if (!isStoredMediaUrl(clip.getSrc())) {
    refuseInsert("not-stored", clip.getSrc());
    return refused;
  }
  const before = mainTrackRefusal(editor);
  if (before) {
    refuseInsert(before, clip.getSrc());
    return refused;
  }
  try {
    await clip.updateVideoMeta(false);
  } catch (err) {
    failInsert(`the clip to insert did not load (${logSafeUrl(clip.getSrc())})`, err);
    return failed;
  }
  const fileSeconds = clip.getMediaDuration();
  if (typeof fileSeconds === "number" && Number.isFinite(fileSeconds) && fileSeconds > 0) {
    clip.setProps({ ...clip.getProps(), fileDuration: fileSeconds });
    const rate = clip.getPlaybackRate() > 0 ? clip.getPlaybackRate() : 1;
    const sourceLeft = (fileSeconds - clip.getStartAt()) / rate;
    if (clip.getEnd() - clip.getStart() > sourceLeft) clip.setEnd(clip.getStart() + Math.max(0, sourceLeft));
  } else {
    console.warn(
      "[twick] the inserted clip's length is unknown, so it cannot grow back past the part picked",
      logSafeUrl(clip.getSrc())
    );
  }
  if (!(clip.getEnd() - clip.getStart() >= MIN_SPLIT_PIECE_SECONDS)) {
    refuseInsert("too-short", clip.getSrc());
    return refused;
  }
  let result: { inserted: boolean; at: number };
  try {
    result = editor.rippleInsertAt(time, clip);
  } catch (err) {
    failInsert("the editor failed to insert the clip", err);
    return failed;
  }
  if (result.inserted) return { inserted: true, at: result.at, element: clip };
  // Read again: the track may have been locked or rebuilt while the probe ran.
  const after = mainTrackRefusal(editor);
  if (after) {
    refuseInsert(after, clip.getSrc());
    return refused;
  }
  failInsert("the editor refused the insert", { time });
  return failed;
}

/**
 * The whole insert for one pick: build (buildInsertedClipElement), probe and ripple in at `time`
 * (insertClipElement). Every add path with the editor at hand calls this; the drag onto the video
 * track (Task B4) passes its drop time. Never rejects.
 */
export async function addInsertedClip(
  editor: TimelineEditor,
  item: InsertClipSource,
  pick: PickedMediaRange,
  parentSize: Size,
  time: number
): Promise<InsertClipOutcome> {
  const built = buildInsert(item, pick, parentSize);
  if (!built.element) return { inserted: false, failed: built.failed };
  return insertClipElement(editor, built.element, time);
}
