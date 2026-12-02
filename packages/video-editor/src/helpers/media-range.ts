import { TrackElement, VideoElement } from "@twick/timeline";

/**
 * How a picked part lands (insert a clip into the video): `layer` plays on top while the creator
 * keeps talking (today's add, "Play on top"); `insert` plays INSTEAD of the creator, rippled into
 * the main "Video" track (helpers/insert-clip.ts).
 */
export type MediaAddMode = "layer" | "insert";

/** How an inserted clip fills the frame. Same values as the app's `InsertFit`. */
export type InsertFit = "fit" | "fill" | "blur";

export const isInsertFit = (v: unknown): v is InsertFit => v === "fit" || v === "fill" || v === "blur";

const isMediaAddMode = (v: unknown): v is MediaAddMode => v === "layer" || v === "insert";

/**
 * The host's switch for inserting a clip: insert is offered (the `mode` hint is sent) and honoured
 * only while `window.__twick_insert_clip_enabled === true`, exactly true. The app host sets it.
 */
export const INSERT_CLIP_ENABLED_FLAG = "__twick_insert_clip_enabled";

export function isInsertClipEnabled(): boolean {
  if (typeof window === "undefined") return false;
  return (window as unknown as Record<string, unknown>)[INSERT_CLIP_ENABLED_FLAG] === true;
}

/**
 * The part of a source video the creator chose to add, in SOURCE seconds, and how it lands:
 * `mode` (absent = a layer, as before), and for an insert its `fit` and `volume` (the loudness the
 * window matched to the creator; clamped into [0, 1] only when the element is built).
 */
export interface PickedMediaRange {
  inSec: number;
  outSec: number;
  mode?: MediaAddMode;
  fit?: InsertFit;
  volume?: number;
}

/**
 * The host's range picker ("Choose the part to add"). Every library VIDEO add path but Visuals
 * calls it BEFORE any timeline mutation, through this window bridge (the same app-to-editor pattern
 * as `__twick_proxy_media` and `__twick_upload_media`). The host resolves a range in SOURCE
 * seconds (with `mode`, and for an insert `fit` and `volume`), or `null` when the creator cancels
 * or the file can't play. Keep the shape identical to the app's `src/lib/media-range.ts`.
 */
export const PICK_MEDIA_RANGE_BRIDGE = "__twick_pick_media_range";

/**
 * Why a path that offers insert cannot offer it for THIS file (R23), so the window can show its
 * insert action disabled with a short reason: `format` (not MP4, MOV or WebM) or `source` (not a
 * stored https media url: a blob:, http: or signed link). See insertOfferFor in helpers/insert-clip.ts.
 */
export type InsertBlockedReason = "format" | "source";

const isInsertBlockedReason = (v: unknown): v is InsertBlockedReason => v === "format" || v === "source";

/**
 * What the picker is shown. `name` only when it is the file's real name (drag payloads have none).
 * `mode` is a hint: which action the window opens on. Its PRESENCE is what offers insert: it is
 * sent only while the insert switch is on (isInsertClipEnabled), and a caller passes it only for a
 * file that can be inserted (insertOfferFor in helpers/insert-clip.ts). No `mode` key: the window
 * shows today's add only.
 *
 * `insertBlocked` (R23) replaces the hint when the path offers insert but this file cannot be
 * inserted; it is sent only while the switch is on, and never with `mode` (a request that names a
 * reason sends no hint). Callers get both fields, exclusively, from insertOfferFor.
 *
 * `insertAt` rides ONLY with the hint: the timeline seconds where an insert would land
 * (resolveInsertLandingTime at the playhead, or at the drop time for a drop onto the video track),
 * so the host can measure the creator's loudness around the real insert point. A finite number at
 * or after 0; anything else is never sent.
 */
export interface PickMediaRangeItem {
  url: string;
  name?: string;
  mode?: MediaAddMode;
  insertBlocked?: InsertBlockedReason;
  insertAt?: number;
}

/** A landing time worth sending: a finite number at or after 0. */
export const isInsertAt = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** `whole`: no picker (a non-app host), add the whole clip as before. `cancel`: add nothing. */
export type MediaRangePick =
  | { kind: "whole" }
  | { kind: "cancel" }
  | ({ kind: "range" } & PickedMediaRange);

/**
 * A real range: `outSec` after `inSec`, both finite, `inSec` at or after 0 (today's rule, judged
 * on `inSec` and `outSec` only). `mode`, `fit` and `volume` are judged where they are used.
 */
export const isPickedRange = (r: unknown): r is PickedMediaRange => {
  const range = r as Partial<PickedMediaRange> | null;
  return (
    !!range &&
    typeof range.inSec === "number" &&
    typeof range.outSec === "number" &&
    Number.isFinite(range.inSec) &&
    Number.isFinite(range.outSec) &&
    range.inSec >= 0 &&
    range.outSec > range.inSec
  );
};

/**
 * The range fields of an answer or a pick, with `mode`, `fit` and `volume` only when present, so a
 * plain `{ inSec, outSec }` stays exactly that. `mode` rides only when it is `layer` or `insert`
 * (anything else, `null` or `""` included, is missing: a layer); `fit` only when it is a real fit;
 * `volume` as given (any number), clamped when the element is built.
 */
const rangeFields = (r: PickedMediaRange): PickedMediaRange => {
  const out: PickedMediaRange = { inSec: r.inSec, outSec: r.outSec };
  if (isMediaAddMode(r.mode)) out.mode = r.mode;
  if (isInsertFit(r.fit)) out.fit = r.fit;
  if (typeof r.volume === "number") out.volume = r.volume;
  return out;
};

/**
 * Asks the host which part of a video to add. No bridge is `whole`; `null` is `cancel`. A bridge
 * that throws or answers anything but a real range (`outSec` after `inSec`, both finite, `inSec`
 * at or after 0) is also `cancel`, but a loud one: it logs and fires `twick-media-add-failed`, so
 * the creator sees the toast instead of a click that did nothing (rule #26).
 *
 * Insert a clip (Ruling R24):
 * - Switch OFF (read when the request is made): the request and the pick are exactly today's.
 *   Only `inSec` and `outSec` are judged; any `mode`, `fit` or `volume` is ignored, so even a
 *   `mode: "insert"` answer lands as today's layer.
 * - Switch ON: the `mode` hint goes over as given. A `mode` that is not `layer` or `insert`
 *   (`null`, `""`, `"Layer"`) counts as missing: a layer. A `mode: "insert"` answer is honoured
 *   only when this request offered insert (it carried the hint) and the answer has a real `fit`
 *   (`fit`, `fill` or `blur`); otherwise it is a loud cancel too, never a layer the creator did
 *   not choose.
 * - Switch ON and a real `insertBlocked` reason (R23): the reason goes over INSTEAD of the hint,
 *   never both, so the request does not offer insert (a reason handed with a hint wins: the build
 *   would refuse that file anyway). Switch OFF, the reason is never sent.
 */
export async function pickMediaRange(item: PickMediaRangeItem): Promise<MediaRangePick> {
  const bridge = pickerBridge();
  if (!bridge) return { kind: "whole" };
  const insertOn = isInsertClipEnabled();
  const blocked = insertOn && isInsertBlockedReason(item.insertBlocked) ? item.insertBlocked : undefined;
  const offersInsert = insertOn && !blocked && isMediaAddMode(item.mode);
  const request: PickMediaRangeItem = item.name ? { url: item.url, name: item.name } : { url: item.url };
  if (offersInsert) {
    request.mode = item.mode;
    if (isInsertAt(item.insertAt)) request.insertAt = item.insertAt;
  } else if (blocked) request.insertBlocked = blocked;
  try {
    const answer: unknown = await bridge(request);
    if (answer === null) return { kind: "cancel" };
    if (!isPickedRange(answer)) {
      console.error("[twick] the range picker answered something that is not a range; adding nothing", answer);
    } else if (!insertOn) {
      return { kind: "range", inSec: answer.inSec, outSec: answer.outSec };
    } else if (answer.mode === "insert" && !offersInsert) {
      console.error("[twick] the range picker answered insert, which this add did not offer; adding nothing", answer);
    } else if (answer.mode === "insert" && !isInsertFit(answer.fit)) {
      console.error("[twick] the range picker answered insert with no fit (fit, fill or blur); adding nothing", answer);
    } else {
      return { kind: "range", ...rangeFields(answer) };
    }
  } catch (err) {
    console.error("[twick] the range picker failed; adding nothing", err);
  }
  window.dispatchEvent(new CustomEvent("twick-media-add-failed"));
  return { kind: "cancel" };
}

const pickerBridge = (): ((i: PickMediaRangeItem) => Promise<unknown>) | null => {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as Record<string, unknown>)[PICK_MEDIA_RANGE_BRIDGE];
  return typeof bridge === "function" ? (bridge as (i: PickMediaRangeItem) => Promise<unknown>) : null;
};

/** Whether `pickMediaRange` will open the host's picker (false: it answers `whole` at once). */
export function hasMediaRangePicker(): boolean {
  return pickerBridge() !== null;
}

/**
 * The range to build with, or undefined for the whole clip. Call only on a pick that adds. It
 * carries the pick's `mode`, `fit` and `volume` (when present), so a drop path can hand an insert
 * pick on to whoever builds the element.
 */
export function rangeOfPick(pick: MediaRangePick): PickedMediaRange | undefined {
  return pick.kind === "range" ? rangeFields(pick) : undefined;
}

/** An insert pick: `mode: "insert"` with a real fit. Anything else lands as a layer, as before. */
export type InsertPick = PickedMediaRange & { mode: "insert"; fit: InsertFit };

/**
 * Whether a pick (or the range taken from one) is an insert: `mode === "insert"` AND a real fit.
 * Every add path asks this first; false means today's add, unchanged.
 */
export function isInsertPick(pick: MediaRangePick | PickedMediaRange | null | undefined): pick is InsertPick {
  if (!pick) return false;
  if ("kind" in pick && pick.kind !== "range") return false;
  const r = pick as PickedMediaRange;
  return r.mode === "insert" && isInsertFit(r.fit);
}

/**
 * Builds a video element for a picked range: the in-point goes to `props.time` and the element is
 * preset to the range's timeline length at 0. Whoever adds it moves it to its start with
 * `placeKeepingLength`, and ElementAdder keeps the in-point and the length.
 */
export function applyMediaRange(element: VideoElement, range: PickedMediaRange): VideoElement {
  const rate = element.getPlaybackRate() > 0 ? element.getPlaybackRate() : 1;
  element.setStartAt(range.inSec);
  element.setStart(0);
  element.setEnd((range.outSec - range.inSec) / rate);
  return element;
}

/**
 * Moves an element to `start`, keeping a preset length (a picked range, a shape's 5 s). An element
 * with only an end preset counts from 0. One with no end is left for ElementAdder's default length.
 */
export function placeKeepingLength(element: TrackElement, start: number): void {
  const presetStart = element.getStart();
  const presetEnd = element.getEnd();
  if (isNaN(presetEnd)) {
    element.setStart(start);
    return;
  }
  const length = presetEnd - (isNaN(presetStart) ? 0 : presetStart);
  element.setStart(start);
  element.setEnd(element.getStart() + Math.max(0, length));
}
