import {
  canSplitElement,
  extractVideoAudio,
  generateShortUuid,
  getTotalDuration,
  MIN_SPLIT_PIECE_SECONDS,
} from "../../utils/timeline.utils";
import { isInsertedClip } from "../../utils/inserted-clip";
import { migrateProject, CURRENT_PROJECT_VERSION } from "../../utils/migrations";
import { TRACK_TYPES } from "../../utils/constants";
import { Track } from "../track/track";
import type { TrackFriend } from "../track/track.friend";
import type { VideoElement } from "../elements/video.element";
import {
  timelineContextStore,
  TimelineTrackData,
} from "../../services/data.service";
import { PLAYER_STATE, TIMELINE_ACTION } from "../../utils/constants";
import { ElementAdder } from "../visitor/element-adder";
import { ElementRemover } from "../visitor/element-remover";
import { ElementUpdater } from "../visitor/element-updater";
import { ElementSplitter, SplitResult } from "../visitor/element-splitter";
import { ElementCloner } from "../visitor/element-cloner";
import { ElementDeserializer } from "../visitor/element-deserializer";
import { TrackElement } from "../elements/base.element";
import {
  ElementJSON,
  ElementTransitionJSON,
  ProjectJSON,
  ProjectMetadata,
  TrackJSON,
} from "../../types";
import { ValidationError } from "../visitor/element-validator";
import Watermark from "../addOns/watermark";

/** The magnetic main video track's name (the same identity rippleRemoveElement and closeVideoTrackGaps default to). */
const MAIN_VIDEO_TRACK_NAME = "Video";

/**
 * rippleInsertAt: a Visuals card crossing the insert keeps its head only when at least this much of
 * it plays before the insert; otherwise the whole card moves after the inserted clip.
 */
const VISUALS_MIN_HEAD_SECONDS = 1;

/**
 * The app's Visuals cards (text shells, screenshots and b-roll on its Cutaways track) carry their
 * payload in props.cutaway: the same test as the app's isCutawayElement.
 */
function isVisualsCard(el: TrackElement): boolean {
  const cutaway = (el.getProps() as Record<string, unknown> | undefined)?.cutaway;
  return typeof cutaway === "object" && cutaway !== null;
}

/** Event names emitted by TimelineEditor after mutations */
export type TimelineEditorEvent =
  | "element:added"
  | "element:removed"
  | "element:updated"
  | "elements:removed"
  | "track:added"
  | "track:removed"
  | "track:reordered"
  | "project:loaded";

/**
 * Type for timeline operation context
 */
export interface TimelineOperationContext {
  contextId: string;
  setTotalDuration: (duration: number) => void;
  setPresent: (data: ProjectJSON) => void;
  handleUndo: () => ProjectJSON | null;
  handleRedo: () => ProjectJSON | null;
  handleResetHistory: () => void;
  updateChangeLog: () => void;
  setTimelineAction?: (action: string, payload?: unknown) => void;
}

export interface TrackUpsertInput {
  id?: string;
  name: string;
  type?: string;
  language?: string;
  props?: Record<string, unknown>;
}

export interface TrackOverlapIssue {
  elementId: string;
  overlapsWithElementId: string;
  trackId: string;
}

/**
 * TimelineEditor
 *
 * This class provides an interface to execute all timeline operations
 * using a direct, class-based approach with track-based management.
 * It also handles undo/redo operations internally.
 */
export class TimelineEditor {
  private context: TimelineOperationContext;
  private totalDuration: number = 0;
  /** >0 while inside batchHistory(); suppresses per-mutation undo snapshots. See batchHistory(). */
  private historyBatchDepth: number = 0;
  private eventListeners = new Map<
    TimelineEditorEvent,
    Set<(payload: unknown) => void>
  >();

  constructor(context: TimelineOperationContext) {
    this.context = context;
    // Ensure context is initialized in timelineContextStore
    timelineContextStore.initializeContext(this.context.contextId);
  }

  registerElementType(
    type: string,
    deserializer: (json: ElementJSON) => TrackElement | null
  ): void {
    ElementDeserializer.registerCustomType(type, deserializer);
  }

  unregisterElementType(type: string): void {
    ElementDeserializer.unregisterCustomType(type);
  }

  /**
   * Subscribe to timeline mutation events.
   */
  on(event: TimelineEditorEvent, handler: (payload: unknown) => void): void {
    let set = this.eventListeners.get(event);
    if (!set) {
      set = new Set();
      this.eventListeners.set(event, set);
    }
    set.add(handler);
  }

  /**
   * Unsubscribe from timeline mutation events.
   */
  off(event: TimelineEditorEvent, handler: (payload: unknown) => void): void {
    this.eventListeners.get(event)?.delete(handler);
  }

  private emit(event: TimelineEditorEvent, payload: unknown): void {
    this.eventListeners.get(event)?.forEach((h) => h(payload));
  }

  getContext(): TimelineOperationContext {
    return this.context;
  }

  pauseVideo(): void {
    if (this.context?.setTimelineAction) {
      this.context.setTimelineAction(
        TIMELINE_ACTION.SET_PLAYER_STATE,
        PLAYER_STATE.PAUSED
      );
    }
  }

  getTimelineData(): TimelineTrackData | null {
    const contextId = this.context.contextId;
    return timelineContextStore.getTimelineData(contextId);
  }

  getLatestVersion(): number {
    const contextId = this.context.contextId;
    const timelineData = timelineContextStore.getTimelineData(contextId);
    return timelineData?.version || 0;
  }

  protected setTimelineData({
    tracks,
    version,
    watermark,
    backgroundColor,
    metadata,
    updatePlayerData,
    forceUpdate,
    skipHistory,
  }: {
    tracks: Track[];
    version?: number;
    updatePlayerData?: boolean;
    forceUpdate?: boolean;
    watermark?: Watermark;
    backgroundColor?: string;
    metadata?: ProjectMetadata;
    /** Re-render/notify without pushing an undo snapshot (refresh-as-re-render, previews). */
    skipHistory?: boolean;
  }) {
    const prevTimelineData = this.getTimelineData();
    const updatedVersion = version ?? (prevTimelineData?.version || 0) + 1;
    // Inside a batchHistory() block every intermediate write is a re-render only — the block's
    // single trailing commit is the sole undo snapshot (audit 2026-08-04, R2-22/R2-25).
    if (this.historyBatchDepth > 0) skipHistory = true;
    const resolvedBackgroundColor =
      backgroundColor !== undefined ? backgroundColor : prevTimelineData?.backgroundColor;
    const resolvedMetadata =
      metadata !== undefined ? metadata : prevTimelineData?.metadata;
    const updatedTimelineData = {
      tracks,
      version: updatedVersion,
      watermark,
      backgroundColor: resolvedBackgroundColor,
      metadata: resolvedMetadata,
    };
    timelineContextStore.setTimelineData(
      this.context.contextId,
      updatedTimelineData
    );
    this.updateHistory(updatedTimelineData, skipHistory);
    this.context.updateChangeLog();
    if (updatePlayerData) {
      // Send serialized tracks (TrackJSON[]) so live-player/visualizer get proper JSON with z-ordered elements
      const serializedTracks: TrackJSON[] = tracks.map((t) => t.serialize());
      this.context?.setTimelineAction?.(TIMELINE_ACTION.UPDATE_PLAYER_DATA, {
        tracks: serializedTracks,
        version: updatedVersion,
        forceUpdate: forceUpdate ?? false,
        watermark: watermark != null ? (watermark as any).toJSON?.() : undefined,
        backgroundColor: resolvedBackgroundColor,
        metadata: resolvedMetadata,
      });
    }
    return updatedTimelineData as TimelineTrackData;
  }

  addTrack(name: string, type: string = TRACK_TYPES.ELEMENT, insertAtIndex?: number): Track {
    const prevTimelineData = this.getTimelineData();
    const id = `t-${generateShortUuid()}`;
    const track = new Track(name, type, id);
    let updatedTimelines: Track[];
    if (insertAtIndex !== undefined) {
      const tracks = prevTimelineData?.tracks || [];
      const idx = Math.max(0, Math.min(insertAtIndex, tracks.length));
      updatedTimelines = [...tracks.slice(0, idx), track, ...tracks.slice(idx)];
    } else {
      updatedTimelines = [...(prevTimelineData?.tracks || []), track];
    }
    this.setTimelineData({ tracks: updatedTimelines, updatePlayerData: true });
    this.emit("track:added", { track: track.serialize(), index: insertAtIndex ?? updatedTimelines.length - 1 });
    return track;
  }

  getTrackById(id: string): Track | null {
    const prevTimelineData = this.getTimelineData();
    const track = prevTimelineData?.tracks.find((t) => t.getId() === id);
    return track as Track | null;
  }

  getTrackByName(name: string): Track | null {
    const prevTimelineData = this.getTimelineData();
    const track = prevTimelineData?.tracks.find((t) => t.getName() === name);
    return track as Track | null;
  }

  getCaptionsTrack(): Track | null {
    const prevTimelineData = this.getTimelineData();
    const track = prevTimelineData?.tracks.find((t) => t.getType() === TRACK_TYPES.CAPTION);
    return track as Track | null;
  }

  getTracksByType(type: string): Track[] {
    const prevTimelineData = this.getTimelineData();
    return (prevTimelineData?.tracks.filter((track) => track.getType() === type) ??
      []) as Track[];
  }

  getTracksByPredicate(predicate: (track: Track, index: number) => boolean): Track[] {
    const prevTimelineData = this.getTimelineData();
    return (prevTimelineData?.tracks.filter((track, index) => predicate(track, index)) ??
      []) as Track[];
  }

  updateTrackProps(
    trackId: string,
    propsPatch: Record<string, unknown>
  ): Track | null {
    const track = this.getTrackById(trackId);
    if (!track) {
      return null;
    }
    const currentProps = track.getProps() ?? {};
    track.setProps({
      ...currentProps,
      ...propsPatch,
    });
    this.commitRefresh();
    return track;
  }

  replaceTrackProps(trackId: string, nextProps: Record<string, unknown>): Track | null {
    const track = this.getTrackById(trackId);
    if (!track) {
      return null;
    }
    track.setProps(nextProps);
    this.commitRefresh();
    return track;
  }

  upsertTrack(input: TrackUpsertInput): Track {
    if (input.id) {
      const existing = this.getTrackById(input.id);
      if (existing) {
        if (input.name) {
          existing.setName(input.name);
        }
        if (input.type) {
          existing.setType(input.type);
        }
        if (input.language !== undefined) {
          existing.setLanguage(input.language);
        }
        if (input.props !== undefined) {
          existing.setProps(input.props);
        }
        this.commitRefresh();
        return existing;
      }
    }

    const created = this.addTrack(input.name, input.type ?? TRACK_TYPES.ELEMENT);
    if (input.language !== undefined) {
      created.setLanguage(input.language);
    }
    if (input.props !== undefined) {
      created.setProps(input.props);
    }
    this.commitRefresh();
    return created;
  }

  validateTrackOverlaps(trackId: string): {
    valid: boolean;
    issues: TrackOverlapIssue[];
  } {
    const track = this.getTrackById(trackId);
    if (!track) {
      return {
        valid: true,
        issues: [],
      };
    }
    const elements = [...track.getElements()].sort(
      (a, b) => a.getStart() - b.getStart()
    );
    const issues: TrackOverlapIssue[] = [];
    for (let index = 0; index < elements.length - 1; index += 1) {
      const current = elements[index];
      const next = elements[index + 1];
      if (current.getEnd() > next.getStart()) {
        issues.push({
          elementId: current.getId(),
          overlapsWithElementId: next.getId(),
          trackId,
        });
      }
    }
    return {
      valid: issues.length === 0,
      issues,
    };
  }

  removeTrackById(id: string): void {
    const tracks = this.getTimelineData()?.tracks || [];
    const updatedTracks = tracks.filter((t) => t.getId() !== id);
    this.setTimelineData({ tracks: updatedTracks, updatePlayerData: true });
    this.emit("track:removed", { trackId: id });
  }

  removeTrack(track: Track): void {
    const tracks = this.getTimelineData()?.tracks || [];
    const updatedTracks = tracks.filter((t) => t.getId() !== track.getId());
    this.setTimelineData({ tracks: updatedTracks, updatePlayerData: true });
    this.emit("track:removed", { trackId: track.getId() });
  }

  /**
   * Refresh the timeline data — re-render/notify ONLY, no undo snapshot. The UI layer calls this
   * after nearly every mutation as a re-render trigger; when it also snapshotted, every standard
   * gesture produced 2-3 undo entries (some capturing identical intermediate states) and a single
   * slider drag flooded the whole history cap (audit 2026-08-03, U1/U2). Mutations that use a
   * refresh as their SOLE commit must call commitRefresh() instead.
   */
  refresh(): void {
    const currentData = this.getTimelineData();
    if (currentData) {
      this.setTimelineData({ tracks: currentData.tracks, updatePlayerData: true, forceUpdate: true, skipHistory: true });
    }
  }

  /**
   * Run a multi-mutation gesture as ONE undo entry.
   *
   * Every editor mutation commits its own snapshot, which is right for a single gesture and wrong
   * for a compound one: deleting 5 selected clips wrote 5 snapshots (so undo had to be pressed 5
   * times, landing on 4 intermediate states the creator never saw), and a video end-trim wrote its
   * snapshot BEFORE the caption cleanup that follows it — leaving the recorded history and the
   * live timeline holding different caption sets.
   *
   * Nesting is depth-counted, so a batched caller can safely invoke another batched method. The
   * trailing commit fires only when the outermost block exits, and only if something actually
   * changed. Errors still unwind the depth (finally), so one throw can't wedge history off.
   *
   * This is the same shape rippleDeleteRanges/closeVideoTrackGaps already use by hand (clone →
   * mutate the clone N times → one setTimelineData); batchHistory generalizes it to call sites
   * whose mutations run through the editor's own methods.
   */
  batchHistory<T>(fn: () => T): T {
    const versionBefore = this.getTimelineData()?.version ?? -1;
    this.historyBatchDepth++;
    let result: T;
    try {
      result = fn();
    } finally {
      this.historyBatchDepth--;
    }
    if (this.historyBatchDepth === 0) {
      const after = this.getTimelineData();
      // No-op gestures (every item refused — e.g. an all-locked selection) must not push an
      // undo entry; a snapshot identical to its predecessor is a dead Cmd+Z press.
      if (after && after.version !== versionBefore) {
        this.setTimelineData({ tracks: after.tracks, updatePlayerData: true, forceUpdate: true });
      }
    }
    return result;
  }

  /**
   * Commit the current (already-mutated) tracks as ONE undo snapshot + re-render. For call sites
   * whose mutation happened via direct track/element setters (track props, friend mutations) where
   * refresh() used to double as the commit.
   */
  commitRefresh(): void {
    const currentData = this.getTimelineData();
    if (currentData) {
      this.setTimelineData({ tracks: currentData.tracks, updatePlayerData: true, forceUpdate: true });
    }
  }

  /**
   * Add an element to a specific track using the visitor pattern.
   * @param track The track to add the element to.
   * @param element The element to add.
   * @param options.keepTimes The element is an EXISTING clip moved here (a cross-row drop), not a
   *   fresh add: it keeps its start, end, in-point and length exactly (see ElementAdder). A fresh
   *   add (the default) is placed inside the main video and its source.
   * @returns A promise that resolves to `true` if the element was added successfully, otherwise `false`.
   */
  async addElementToTrack(
    track: Track,
    element: TrackElement,
    options: { keepTimes?: boolean } = {}
  ): Promise<boolean> {
    if (!track) {
      throw new Error("TRACK_NOT_FOUND");
    }
    try {
      // The main video's end limits every track but the main one, which defines it. The main
      // video is the track NAMED "Video" (video-editor's isMainVideoTrack rule), never just the
      // first VIDEO-typed track: a cross-row overlap drop inserts a VIDEO-typed "Video Track"
      // overlay ABOVE main, and its clip's end then capped every later add. The first VIDEO-typed
      // track is only the fallback for a host with no "Video" track. A VIDEO-typed overlay row is
      // limited like any other overlay: it used to be exempt by type, so an image dragged onto one
      // 3 s before the end ran 1 s past it and lengthened the export. A move (keepTimes) gets the
      // limit too and ElementAdder drops it: the one place that decides what a move keeps.
      let maxDuration: number | undefined;
      const mainTrack =
        this.getTrackByName(MAIN_VIDEO_TRACK_NAME) ?? this.getTracksByType(TRACK_TYPES.VIDEO)[0];
      if (mainTrack && mainTrack.getId() !== track.getId()) {
        const videoElements = mainTrack.getElements();
        if (videoElements.length > 0) {
          maxDuration = Math.max(...videoElements.map(el => el.getEnd()));
        }
      }

      // Use the visitor pattern to handle different element types
      const elementAdder = new ElementAdder(track, false, maxDuration, options.keepTimes === true);
      const result = await element.accept(elementAdder);

      if (result) {
        // Update the timeline data to reflect the change
        const currentData = this.getTimelineData();
        if (currentData) {
          this.setTimelineData({tracks: currentData.tracks, updatePlayerData: true});
        }
        this.emit("element:added", { element, trackId: track.getId() });
        return true;
      } else {
        return false;
      }
    } catch (error) {
      if(error instanceof ValidationError && error.errors?.length > 0) {
        throw error;
      } else {
        throw new Error("ELEMENT_NOT_ADDED");
      }
    }
  }

  /**
   * Remove an element from a specific track using the visitor pattern.
   * @param element The element to remove.
   * @returns `true` if the element was removed successfully, otherwise `false`.
   */
  removeElement(element: TrackElement): boolean {
    const track = this.getTrackById(element.getTrackId());
    if (!track) {
      return false;
    }

    try {
      // Use the visitor pattern to handle different element types
      const elementRemover = new ElementRemover(track);
      const result = element.accept(elementRemover);

      if (result) {
        // Update the timeline data to reflect the change
        const currentData = this.getTimelineData();
        if (currentData) {
          this.setTimelineData({tracks: currentData.tracks, updatePlayerData: true});
        }
        this.emit("element:removed", { elementId: element.getId(), trackId: element.getTrackId() });
      }

      return result;
    } catch (error) {
      return false;
    }
  }

  /**
   * Remove an element and close the gap it leaves — but ONLY on the magnetic MAIN track (the track
   * NAMED `trackName`, default "Video": the same identity closeVideoTrackGaps and
   * reorderMainTrackElement key on). There the later clips shift left so the track stays
   * contiguous, and the caption track is cut to match (words inside the removed span drop, later
   * words shift). Every OTHER track — captions, text/image overlays, B-roll, music, the app's
   * Cutaways — is time-pinned to a moment in the video: deleting one of its elements leaves a gap
   * and moves nothing else.
   *
   * History, because each step believed the previous one had already done this: the ripple
   * originally shifted ALL tracks (2ef8b98); it was narrowed to the deleted element's own track so
   * an overlay delete stopped desyncing subtitles; captions were then pinned (58ed7aa) "exactly
   * like other overlay tracks already do" — which they did NOT: the generic same-track shift still
   * ran for every non-caption track. Founder-hit 2026-09-09: deleting one b-roll on the Cutaways
   * track slid every later card on that track seconds before its words, and the app's realign
   * read the slide as a deliberate drag and stamped it. Keying on the track's TYPE was wrong a
   * second way: B-roll tracks are type video too, so deleting a B-roll clip ran the main-track
   * caption cut and deleted the subtitle words under it.
   */
  rippleRemoveElement(element: TrackElement, trackName = "Video"): boolean {
    const gapStart = element.getStart();
    const gapEnd = gapStart + element.getDuration();
    const gapDuration = element.getDuration();
    const elementId = element.getId();
    const elementTrackId = element.getTrackId();
    const elementTrack = this.getTrackById(elementTrackId);
    if (!elementTrack) return false;
    // Only the main track is magnetic. Name, not type: B-roll tracks are type video as well, and
    // legacy saved projects carry the main track as type "element" until the app corrects it.
    const isMainTrack = elementTrack.getName() === trackName;

    // Remove WITHOUT snapshotting (friend mutation) — the single trailing setTimelineData below
    // is the SOLE undo snapshot for the whole ripple. Previously this.removeElement (here AND in
    // the per-caption loop) each snapshotted, so one delete became K+2 history entries and Cmd+Z
    // landed on an intermediate, never-seen state ("undo cuts random things").
    elementTrack.createFriend().removeElement(element);
    if (gapDuration <= 0 || !isMainTrack) {
      const committed = this.getTimelineData();
      if (committed) this.setTimelineData({ tracks: committed.tracks, updatePlayerData: true, forceUpdate: true });
      return true;
    }

    const currentData = this.getTimelineData();
    if (currentData) {
      // Boundary comparisons are epsilon-tolerant (same EPS as closeVideoTrackGaps): the drag/click
      // commit pipeline rounds s/e to 3 decimals (getDecimalNumber) while engine ops (split) write
      // exact floats, so a neighbor can sit up to ~0.5ms on the "wrong" side of gapEnd. A strict
      // `>=` skipped that neighbor entirely — the deleted clip's gap stayed open (black dead-space)
      // while captions and later clips shifted, desyncing subtitles (audit 2026-08-03, R1/R2).
      const EPS = 5e-3;
      for (const track of currentData.tracks) {
        const isSameTrack = track.getId() === elementTrackId;
        const isCaptionTrack = track.getType() === TRACK_TYPES.CAPTION;
        // A main-track delete closes its own gap and cuts the captions to match; nothing else moves.
        if (!isSameTrack && !isCaptionTrack) continue;

        const elementsToRemove: TrackElement[] = [];
        for (const el of track.getElements()) {
          if (el.getId() === elementId) continue;
          const elStart = el.getStart();
          const elEnd = el.getEnd();

          // Caption OVERLAPPING the removed region — word-level cut: DROP the words whose
          // timestamps fall inside [gapStart, gapEnd], keep words before it unchanged, shift words
          // after it left; remove the caption only if NO word survives. Replaces the four old
          // trim/remove branches that called adjustCaptionWordsForTimeChange, which squeezed EVERY
          // word into the smaller window (losing/mangling the real words when a mistimed caption
          // straddled a cut — e.g. cutting dead-space at the start). Captions entirely BEFORE the
          // cut fall through unchanged; entirely AFTER, they shift below (the existing path) — both
          // left exactly as they were. EPS keeps a boundary-kissing caption out of the word-cut.
          if (isCaptionTrack && elStart < gapEnd - EPS && elEnd > gapStart + EPS) {
            const { survived } = this.applyCutToCaption(el, gapStart, gapEnd);
            if (!survived) elementsToRemove.push(el);
            continue;
          }
          // Element starts after the gap (within EPS) — shift left to close it. Clamp start at 0:
          // a rounding-displaced neighbor can sit EPS before gapEnd, and a full shift would push it
          // fractionally negative.
          if (elStart >= gapEnd - EPS) {
            const prevStart = el.getStart();
            const prevEnd = el.getEnd();
            el.setStart(Math.max(0, prevStart - gapDuration));
            el.setEnd(Math.max(el.getStart() + 0.01, prevEnd - gapDuration));
            this.adjustCaptionWordsForTimeChange(el, prevStart, prevEnd);
          }
        }
        // Remove captions fully inside the gap — friend mutation, no per-element snapshot (the
        // single trailing setTimelineData is the sole undo entry; see the top of this method).
        const trackFriend = track.createFriend();
        for (const el of elementsToRemove) {
          trackFriend.removeElement(el);
        }
      }
      this.setTimelineData({ tracks: currentData.tracks, updatePlayerData: true, forceUpdate: true });
    }

    return true;
  }

  /**
   * Update an element in a specific track using the visitor pattern.
   * @param element The updated element.
   * @returns The updated `TrackElement`.
   */
  updateElement(element: TrackElement): TrackElement {
    const track = this.getTrackById(element.getTrackId());
    if (!track) {
      return element;
    }

    try {
      // Use the visitor pattern to handle different element types
      const elementUpdater = new ElementUpdater(track);
      const result = element.accept(elementUpdater);

      if (result) {
        // Update the timeline data to reflect the change (e.g. zIndex) so player/visualizer get new order
        const currentData = this.getTimelineData();
        if (currentData) {
          this.setTimelineData({ tracks: currentData.tracks, updatePlayerData: true });
        }
        this.emit("element:updated", { element });
      }

      return element;
    } catch (error) {
      return element;
    }
  }

  /**
   * Split an element at a specific time point using the visitor pattern
   * @param element The element to split
   * @param splitTime The time point to split at
   * @returns SplitResult with first element, second element, and success status
   */
  async splitElement(
    element: TrackElement,
    splitTime: number
  ): Promise<SplitResult> {
    const track = this.getTrackById(element.getTrackId());
    if (!track) {
      return { firstElement: element, secondElement: null, success: false };
    }
    const result = await this.splitElementNoCommit(element, track, splitTime);
    if (result.success) {
      // Single trailing commit = the sole undo snapshot for this split.
      const currentData = this.getTimelineData();
      if (currentData) {
        this.setTimelineData({ tracks: currentData.tracks, updatePlayerData: true });
      }
    }
    return result;
  }

  /**
   * Split a VIDEO element AND cascade the split to every caption spanning the cut point, as ONE
   * atomic undo step. Previously the caller looped `editor.splitElement(cap, …)` per caption and each
   * call snapshotted history, so a cut over N captions became N+1 undo entries and a single Cmd+Z
   * only reversed the last caption split (the video stayed cut — the exact class the cut-core work
   * fixed). This mirrors rippleRemoveElement: every split is a NO-COMMIT mutation, and one trailing
   * setTimelineData is the sole snapshot for the whole cut.
   */
  async splitElementWithCaptionCascade(
    element: TrackElement,
    splitTime: number
  ): Promise<SplitResult> {
    const track = this.getTrackById(element.getTrackId());
    if (!track) {
      return { firstElement: element, secondElement: null, success: false };
    }
    const primary = await this.splitElementNoCommit(element, track, splitTime);
    if (!primary.success) {
      // Nothing was committed (no setTimelineData), so there is no half-done state to undo.
      return primary;
    }

    // Cascade to captions only when the MAIN VIDEO element was split (captions ride the video
    // timeline). Gate on BOTH the track type AND the element type — this matches the pre-refactor
    // `element.getType()==='video'` check exactly, so an image parked on a video-typed track can
    // never trigger the caption cascade.
    if (
      track.getType() === TRACK_TYPES.VIDEO &&
      element.getType().toLowerCase() === "video"
    ) {
      const currentData = this.getTimelineData();
      if (currentData) {
        for (const trk of currentData.tracks) {
          if (trk.getType() !== TRACK_TYPES.CAPTION) continue;
          for (const cap of [...trk.getElements()]) {
            // Strict bounds: only captions that genuinely span the cut (not touching an edge).
            if (cap.getStart() < splitTime && cap.getEnd() > splitTime) {
              await this.splitElementNoCommit(cap, trk, splitTime);
            }
          }
        }
      }
    }

    // ONE trailing commit for the video split + all caption splits = a single undo entry.
    const committed = this.getTimelineData();
    if (committed) {
      this.setTimelineData({ tracks: committed.tracks, updatePlayerData: true });
    }
    return primary;
  }

  /**
   * Split a single element on its track WITHOUT committing (no setTimelineData / no history snapshot).
   * The caller MUST issue exactly one trailing setTimelineData so a multi-element operation (e.g. a
   * video cut cascading to its captions) collapses to a single undo entry. Atomic per element: if a
   * half fails to add, the original is restored (no data loss / green-thumbnail partial state).
   *
   * An inserted clip (isInsertedClip) is one block and is never split: refused here, the one place
   * both splitElement and splitElementWithCaptionCascade split, so every caller (the hook's
   * splitElement, a host's legacy onSplit, a split at the playhead) gets the refusal and nothing
   * changes. video-editor's resolveSplitTarget refuses it first, with the reason.
   */
  private async splitElementNoCommit(
    element: TrackElement,
    track: Track,
    splitTime: number
  ): Promise<SplitResult> {
    if (isInsertedClip(element)) {
      return { firstElement: element, secondElement: null, success: false };
    }
    try {
      // Use the visitor pattern to handle different element types
      const elementSplitter = new ElementSplitter(splitTime);
      const result = element.accept(elementSplitter);

      if (result.success) {
        const elementRemover = new ElementRemover(track);
        // Remove the original element from the track
        element.accept(elementRemover);

        // Add the split halves — MUST await since the adder is async. skipMetaUpdate=true because
        // the halves already carry full metadata from the cloner. ATOMIC: if a half fails to add,
        // roll back (remove any landed half, restore the original) instead of leaving the track
        // with the original GONE — that partial state was the data-loss / green-thumbnail bug.
        try {
          const elementAdder = new ElementAdder(track, true);
          await result.firstElement.accept(elementAdder);
          await result.secondElement.accept(elementAdder);
        } catch (addError) {
          const rollbackRemover = new ElementRemover(track);
          try { result.firstElement.accept(rollbackRemover); } catch {}
          try { result.secondElement.accept(rollbackRemover); } catch {}
          try {
            await element.accept(new ElementAdder(track, true));
          } catch (restoreError) {
            console.error("[Timeline] splitElement rollback could not restore the original element:", restoreError);
          }
          return { firstElement: element, secondElement: null, success: false };
        }
      }
      return result;
    } catch (error) {
      return { firstElement: element, secondElement: null, success: false };
    }
  }

  /**
   * Clone an element using the visitor pattern
   * @param element The element to clone
   * @returns TrackElement | null - the cloned element or null if cloning failed
   */
  cloneElement(element: TrackElement): TrackElement | null {
    try {
      const elementCloner = new ElementCloner();
      return element.accept(elementCloner);
    } catch (error) {
      return null;
    }
  }

  reorderTracks(tracks: Track[]): void {
    this.setTimelineData({tracks, updatePlayerData: true});
    this.emit("track:reordered", { tracks: tracks.map((t) => t.serialize()) });
  }

  /**
   * Move an element to a new track inserted at the given index (OpenVideo-style separator drop).
   * Removes the element from its current track, creates a new track at targetTrackIndex,
   * sets element start/end, and adds the element to the new track.
   */
  async moveElementToNewTrackAt(
    element: TrackElement,
    targetTrackIndex: number,
    startSec: number
  ): Promise<boolean> {
    const removed = this.removeElement(element);
    if (!removed) return false;

    const currentData = this.getTimelineData();
    const currentTracks = currentData?.tracks ?? [];
    const elType = element.getType().toLowerCase();
    let trackType: string = TRACK_TYPES.ELEMENT;
    if (elType === "video" || elType === "image") trackType = TRACK_TYPES.VIDEO;
    else if (elType === "audio") trackType = TRACK_TYPES.AUDIO;
    else if (elType === "caption" || elType === "text") trackType = TRACK_TYPES.ELEMENT;

    const newTrack = new Track(
      `${trackType.charAt(0).toUpperCase() + trackType.slice(1)} Track`,
      trackType
    );

    const prevStart = element.getStart();
    const prevEnd = element.getEnd();
    const duration = prevEnd - prevStart;
    element.setStart(startSec);
    element.setEnd(startSec + duration);

    this.adjustCaptionWordsForTimeChange(element, prevStart, prevEnd);

    // A MOVE of an existing clip (every caller is a drop): it keeps its times exactly, with no cut
    // to its file (ElementAdder keepTimes; Ben, 2026-11-02). The probe still runs.
    const elementAdder = new ElementAdder(newTrack, false, undefined, true);
    await element.accept(elementAdder);

    const insertIndex = Math.max(0, Math.min(targetTrackIndex, currentTracks.length));
    const newTracks = [
      ...currentTracks.slice(0, insertIndex),
      newTrack,
      ...currentTracks.slice(insertIndex),
    ];

    this.setTimelineData({ tracks: newTracks, updatePlayerData: true });
    this.emit("element:added", { element, trackId: newTrack.getId() });
    this.emit("element:updated", { element });
    return true;
  }

  updateHistory(timelineTrackData: TimelineTrackData, skipSnapshot?: boolean): void {
    const tracks = timelineTrackData.tracks.map((t) => t.serialize());
    this.totalDuration = getTotalDuration(tracks);
    this.context.setTotalDuration(this.totalDuration);
    if (skipSnapshot) return;
    const version = timelineTrackData.version;
    this.context.setPresent({
      tracks,
      version,
      ...(timelineTrackData.backgroundColor !== undefined && {
        backgroundColor: timelineTrackData.backgroundColor,
      }),
      ...(timelineTrackData.metadata !== undefined && {
        metadata: timelineTrackData.metadata,
      }),
    });
  }

  /**
   * Trigger undo operation and update timeline data
   */
  undo(): void {
    const result = this.context.handleUndo();
    if (result && result.tracks) {
      // Update the timeline data in the editor's store
      const tracks = result.tracks.map((t: TrackJSON) => Track.fromJSON(t));
      timelineContextStore.setTimelineData(this.context.contextId, {
        tracks,
        version: result.version,
        ...(result.backgroundColor !== undefined && {
          backgroundColor: result.backgroundColor,
        }),
        ...(result.metadata !== undefined && {
          metadata: result.metadata,
        }),
      });

      // Update total duration
      this.totalDuration = getTotalDuration(result.tracks);
      this.context.setTotalDuration(this.totalDuration);
      this.context.updateChangeLog();

      // Trigger timeline action to notify components
      if (this.context?.setTimelineAction) {
        this.context.setTimelineAction(TIMELINE_ACTION.UPDATE_PLAYER_DATA, {
          tracks: result.tracks,
          version: result.version,
          ...(result.backgroundColor !== undefined && {
            backgroundColor: result.backgroundColor,
          }),
          ...(result.metadata !== undefined && {
            metadata: result.metadata,
          }),
        });
      }
    }
  }

  /**
   * Trigger redo operation and update timeline data
   */
  redo(): void {
    const result = this.context.handleRedo();
    if (result && result.tracks) {
      // Update the timeline data in the editor's store
      const tracks = result.tracks.map((t: TrackJSON) => Track.fromJSON(t));
      timelineContextStore.setTimelineData(this.context.contextId, {
        tracks,
        version: result.version,
        ...(result.backgroundColor !== undefined && {
          backgroundColor: result.backgroundColor,
        }),
        ...(result.metadata !== undefined && {
          metadata: result.metadata,
        }),
      });

      // Update total duration
      this.totalDuration = getTotalDuration(result.tracks);
      this.context.setTotalDuration(this.totalDuration);
      this.context.updateChangeLog();

      // Trigger timeline action to notify components
      if (this.context?.setTimelineAction) {
        this.context.setTimelineAction(TIMELINE_ACTION.UPDATE_PLAYER_DATA, {
          tracks: result.tracks,
          version: result.version,
          ...(result.backgroundColor !== undefined && {
            backgroundColor: result.backgroundColor,
          }),
          ...(result.metadata !== undefined && {
            metadata: result.metadata,
          }),
        });
      }
    }
  }

  /**
   * Reset history and clear timeline data
   */
  resetHistory(): void {
    this.context.handleResetHistory();

    // Clear the timeline data in the editor's store
    timelineContextStore.setTimelineData(this.context.contextId, {
      tracks: [],
      version: 0,
      metadata: undefined,
    });

    // Reset total duration and version
    this.context.setTotalDuration(0);
    this.context.updateChangeLog();

    // Trigger timeline action to notify components
    if (this.context?.setTimelineAction) {
      this.context.setTimelineAction(TIMELINE_ACTION.UPDATE_PLAYER_DATA, {
        tracks: [],
        version: 0,
        metadata: undefined,
      });
    }
  }

  loadProject({
    tracks,
    version,
    backgroundColor,
    metadata,
  }: {
    tracks: TrackJSON[];
    version: number;
    backgroundColor?: string;
    metadata?: ProjectMetadata;
  }): void {
    const migratedProject = migrateProject(
      {
        tracks,
        version,
        backgroundColor,
        metadata,
      },
      CURRENT_PROJECT_VERSION
    );
    this.pauseVideo();
    this.context.handleResetHistory();
    // Convert Timeline[] to Track[] and set
    const timelineTracks = migratedProject.tracks.map((t) => Track.fromJSON(t));
    this.setTimelineData({
      tracks: timelineTracks,
      version: migratedProject.version,
      backgroundColor: migratedProject.backgroundColor,
      metadata: migratedProject.metadata,
      updatePlayerData: true,
    });
    if (this.context?.setTimelineAction) {
      this.context.setTimelineAction(TIMELINE_ACTION.UPDATE_PLAYER_DATA, {
        tracks: migratedProject.tracks,
        version: migratedProject.version,
        backgroundColor: migratedProject.backgroundColor,
        metadata: migratedProject.metadata,
        forceUpdate: true,
      });
    }
    this.emit("project:loaded", {
      tracks: migratedProject.tracks,
      version: migratedProject.version,
    });
  }

  loadProjectSnapshot({
    tracks,
    version,
    backgroundColor,
    metadata,
  }: {
    tracks: TrackJSON[];
    version: number;
    backgroundColor?: string;
    metadata?: ProjectMetadata;
  }): void {
    const migratedProject = migrateProject(
      {
        tracks,
        version,
        backgroundColor,
        metadata,
      },
      CURRENT_PROJECT_VERSION
    );
    const timelineTracks = migratedProject.tracks.map((track) => Track.fromJSON(track));
    this.setTimelineData({
      tracks: timelineTracks,
      version: migratedProject.version,
      backgroundColor: migratedProject.backgroundColor,
      metadata: migratedProject.metadata,
      updatePlayerData: true,
    });
    this.emit("project:loaded", {
      tracks: migratedProject.tracks,
      version: migratedProject.version,
    });
  }

  getWatermark(): Watermark | null {
    const currentData = this.getTimelineData();
    return currentData?.watermark || null;
  }

  setWatermark(watermark: Watermark): void {
    const currentData = this.getTimelineData();
    if (currentData) {
      this.setTimelineData({
        tracks: currentData.tracks,
        updatePlayerData: true,
        watermark: watermark,
      });
    }
  }

  removeWatermark(): void {
    const currentData = this.getTimelineData();
    if (currentData) {
      this.setTimelineData({
        tracks: currentData.tracks,
        updatePlayerData: true,
      });
    }
  }

  async getVideoAudio(): Promise<string> {
    const tracks = this.getTimelineData()?.tracks || [];
    const audioBlobUrl = await extractVideoAudio(tracks, this.totalDuration);
    return audioBlobUrl;
  }

  /**
   * Add transition metadata from one element to the next (e.g. crossfade).
   * Sets optional transition on the "from" element; visualizer can interpret it when implemented.
   */
  addTransition(
    fromElementId: string,
    toElementId: string,
    kind: string,
    duration: number
  ): boolean {
    const fromElement = this.findElementById(fromElementId);
    if (!fromElement) return false;
    const transition: ElementTransitionJSON = {
      toElementId,
      duration,
      kind,
    };
    fromElement.setTransition(transition);
    this.updateElement(fromElement);
    return true;
  }

  /**
   * Remove transition metadata from an element.
   */
  removeTransition(elementId: string): boolean {
    const element = this.findElementById(elementId);
    if (!element) return false;
    element.setTransition(undefined);
    this.updateElement(element);
    return true;
  }

  private findElementById(elementId: string): TrackElement | null {
    const tracks = this.getTimelineData()?.tracks ?? [];
    for (const track of tracks) {
      const el = track.getElementById(elementId);
      if (el) return el as TrackElement;
    }
    return null;
  }

  /**
   * Get the current project as ProjectJSON (same shape consumed by visualizer).
   */
  getProject(): ProjectJSON {
    const data = this.getTimelineData();
    if (!data) {
      return { tracks: [], version: 0 };
    }
    return {
      tracks: data.tracks.map((t) => t.serialize()),
      version: data.version,
      watermark:
        data.watermark != null
          ? (data.watermark as any).toJSON?.()
          : undefined,
      ...(data.backgroundColor !== undefined && {
        backgroundColor: data.backgroundColor,
      }),
      ...(data.metadata !== undefined && {
        metadata: data.metadata,
      }),
    };
  }

  getBackgroundColor(): string | undefined {
    return this.getTimelineData()?.backgroundColor;
  }

  setBackgroundColor(backgroundColor: string): void {
    const currentData = this.getTimelineData();
    if (currentData) {
      this.setTimelineData({
        tracks: currentData.tracks,
        backgroundColor,
        metadata: currentData.metadata,
        updatePlayerData: true,
      });
    }
  }

  getMetadata(): ProjectMetadata | undefined {
    return this.getTimelineData()?.metadata;
  }

  setMetadata(metadata: ProjectMetadata): void {
    const currentData = this.getTimelineData();
    if (currentData) {
      this.setTimelineData({
        tracks: currentData.tracks,
        backgroundColor: currentData.backgroundColor,
        metadata,
        updatePlayerData: true,
      });
    }
  }

  /**
   * Ripple delete: remove content in [fromTime, toTime] and shift later content left.
   * Single undo step.
   */
  async rippleDelete(fromTime: number, toTime: number): Promise<void> {
    if (fromTime >= toTime) return;
    const currentTracks = this.getTimelineData()?.tracks ?? [];
    const newTracks = currentTracks.map((t) => Track.fromJSON(t.serialize()));
    this.applyRippleToTracks(newTracks, fromTime, toTime);
    this.setTimelineData({ tracks: newTracks, updatePlayerData: true });
  }

  /**
   * Remove MULTIPLE [fromTime, toTime] ranges (e.g. auto-silence removal) as ONE undo step. Ranges
   * are applied back-to-front (descending fromTime) so cutting a later range never shifts the
   * coordinates of an earlier, not-yet-cut range — no re-mapping between cuts. One trailing
   * setTimelineData = a single undo entry + a single autosave for the whole operation. (Looping the
   * public rippleDelete would produce N undo entries — the same bug class the cut-core work fixed.)
   */
  async rippleDeleteRanges(ranges: Array<[number, number]>): Promise<void> {
    const currentTracks = this.getTimelineData()?.tracks ?? [];
    // Widen every range against the layout BEFORE any cut, then merge: widening one range back
    // onto a clip start can reach into the range before it, whose coordinates the back-to-front
    // order below assumes no later cut has touched.
    const widened = ranges
      .filter(([f, t]) => f < t)
      .map(([f, t]) => this.widenToMainTrackEdges(currentTracks, f, t))
      .sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [f, t] of widened) {
      const last = merged[merged.length - 1];
      if (last && f <= last[1]) last[1] = Math.max(last[1], t);
      else merged.push([f, t]);
    }
    const valid = merged.reverse(); // descending fromTime → back-to-front
    if (valid.length === 0) return;
    const newTracks = currentTracks.map((t) => Track.fromJSON(t.serialize()));
    for (const [f, t] of valid) {
      this.applyRippleToTracks(newTracks, f, t);
    }
    this.setTimelineData({ tracks: newTracks, updatePlayerData: true });
  }

  /**
   * Close every gap on the magnetic MAIN track (the track named `trackName`, default "Video") so it
   * stays contiguous from 0:00 — collect the leading + interior gaps and remove them in ONE
   * rippleDeleteRanges call (source-offset-correct, single undo entry). Called after a main-track
   * move/trim (via use-timeline-manager's duck-typed closeMainTrackGapsIfNeeded) so deadspace never
   * persists. Returns true if any gap was closed.
   *
   * NOTE: this method previously existed ONLY in the vendored dist (a hand-patch); it was ported
   * back into source during the 2026-07-02 source↔dist reconciliation so a rebuild preserves it.
   */
  async closeVideoTrackGaps(trackName = "Video"): Promise<boolean> {
    const tracks = this.getTimelineData()?.tracks ?? [];
    const main = tracks.find((t) => t.getName() === trackName);
    if (!main) return false;
    const els = [...main.getElements()].sort((a, b) => a.getStart() - b.getStart());
    if (els.length === 0) return false;
    const EPS = 5e-3;
    const gaps: Array<[number, number]> = [];
    let pos = 0;
    for (const el of els) {
      const s = el.getStart();
      if (s - pos > EPS) gaps.push([pos, s]);
      const e = el.getEnd();
      if (e > pos) pos = e;
    }
    if (gaps.length === 0) return false;
    await this.rippleDeleteRanges(gaps);
    return true;
  }

  /**
   * Reorder one clip on the magnetic MAIN track (the track NAMED `trackName` — never resolved by
   * getType(), which also matches B-roll video tracks) to insertion slot `toSlot` (PRE-removal
   * indexing, 0..N). The track is re-laid contiguously from 0 by PREFIX-SUM construction (self-heals
   * float drift; no delta-shifting), element array rebuilt in the new order, and captions follow
   * their CONTENT as a segment permutation: straddlers of any δ-change boundary are split first
   * (ElementSplitter — the #66/#69 word-partition machinery), then each caption/piece is assigned to
   * the old segment containing its midpoint and translated by that segment's δ (word timings shifted
   * via adjustCaptionWordsForTimeChange — pure translation, never a squeeze). Source offsets
   * (props.time / getStartAt) are NEVER touched: reorder is a permutation, not a cut — each clip
   * carries its own source window with it. Overlays/B-roll/text/music stay timeline-pinned (product
   * decision 2026-07-01); elements intersecting a moved segment are only COUNTED so the UI can show
   * a one-time "overlays stay put" toast.
   *
   * Commit discipline: identity drops (toSlot === i || i+1), unknown ids, an inserted clip
   * (isInsertedClip: never reordered) and <2-element tracks return BEFORE cloning — no
   * setTimelineData, no history entry, no autosave. An effective move is
   * exactly ONE trailing setTimelineData = one undo snapshot = one autosave (same contract as
   * rippleDeleteRanges).
   */
  reorderMainTrackElement(
    elementId: string,
    toSlot: number,
    trackName = "Video"
  ): { moved: boolean; overlaysPinnedCount: number } {
    const noMove = { moved: false, overlaysPinnedCount: 0 };
    const currentTracks = this.getTimelineData()?.tracks ?? [];
    const liveMain = currentTracks.find((t) => t.getName() === trackName);
    if (!liveMain) return noMove;

    const liveEls = [...liveMain.getElements()].sort((a, b) => a.getStart() - b.getStart());
    const N = liveEls.length;
    if (N < 2) return noMove;
    const i = liveEls.findIndex((el) => el.getId() === elementId);
    if (i === -1) return noMove;
    // An inserted clip is one block that is never reordered (re-add it instead): it sits where its
    // insert moved every track later, and a reorder would leave those tracks pinned behind it.
    if (isInsertedClip(liveEls[i])) return noMove;
    if (!Number.isFinite(toSlot)) return noMove;
    const slot = Math.max(0, Math.min(N, Math.round(toSlot)));
    // Identity slots: `i` = "insert before itself", `i + 1` = "insert after itself". Return before
    // cloning — a visible caret is never shown at these slots, and committing here would be the
    // phantom-one-slot-move off-by-one.
    if (slot === i || slot === i + 1) return noMove;

    // Deep-clone ALL tracks — never mutate live state (same as rippleDelete/rippleDeleteRanges).
    const newTracks = currentTracks.map((t) => Track.fromJSON(t.serialize()));
    const main = newTracks.find((t) => t.getName() === trackName);
    if (!main) return noMove;
    const els = [...main.getElements()].sort((a, b) => a.getStart() - b.getStart());
    if (els.length !== N) return noMove;

    const EPS = 5e-3;
    const oldS = els.map((el) => el.getStart());
    const oldE = els.map((el) => el.getEnd());
    const spans = els.map((_, j) => oldE[j] - oldS[j]);

    // Permuted order: remove index i, insert at k (post-removal indexing).
    const k = slot > i ? slot - 1 : slot;
    const order = els.map((_, j) => j).filter((j) => j !== i);
    order.splice(k, 0, i);

    // Re-lay from prefix sums — contiguous-from-0 true by construction.
    const newS = new Array<number>(N).fill(0);
    const newE = new Array<number>(N).fill(0);
    let pos = 0;
    for (const j of order) {
      newS[j] = pos;
      newE[j] = pos + spans[j];
      pos += spans[j];
    }
    const delta = els.map((_, j) => newS[j] - oldS[j]);

    // Apply to the main track: new s/e + element array rebuilt in the new order. Source offsets
    // (props.time) travel with each clip untouched.
    const mainFriend = main.createFriend();
    for (const el of els) mainFriend.removeElement(el);
    for (const j of order) {
      const el = els[j];
      el.setStart(newS[j]);
      el.setEnd(newE[j]);
      mainFriend.addElement(el, true);
    }

    // Captions follow content: split at δ-change boundaries, then translate per segment.
    for (const track of newTracks) {
      if (track.getType() !== TRACK_TYPES.CAPTION) continue;
      const friend = track.createFriend();
      const caps = [...track.getElements()];
      for (const cap of caps) {
        const cs = cap.getStart();
        const ce = cap.getEnd();
        // Untouched fast-path: degenerate or entirely outside the main span.
        if (!(ce > cs) || ce <= oldS[0] + EPS || cs >= oldE[N - 1] - EPS) continue;

        // Split each piece at every interior boundary where the two sides move differently.
        let pieces: TrackElement[] = [cap];
        for (let j = 0; j < N - 1; j++) {
          if (Math.abs(delta[j] - delta[j + 1]) <= EPS) continue;
          const b = oldE[j];
          const nextPieces: TrackElement[] = [];
          for (const piece of pieces) {
            const ps = piece.getStart();
            const pe = piece.getEnd();
            if (ps < b - EPS && pe > b + EPS) {
              const splitter = new ElementSplitter(b);
              const result: SplitResult = piece.accept(splitter);
              if (result.success && result.firstElement && result.secondElement) {
                friend.removeElement(piece);
                friend.addElement(result.firstElement, true);
                friend.addElement(result.secondElement, true);
                nextPieces.push(result.firstElement, result.secondElement);
              } else {
                // Splitter refuses single-word captions rather than emit an empty side — leave
                // whole; midpoint assignment below IS majority-overlap for a straddler.
                nextPieces.push(piece);
              }
            } else {
              nextPieces.push(piece);
            }
          }
          pieces = nextPieces;
        }

        // Assign each piece to the old segment containing its midpoint (half-open [s, e), last
        // segment closed) and translate by that segment's δ.
        for (const piece of pieces) {
          const ps = piece.getStart();
          const pe = piece.getEnd();
          const mid = (ps + pe) / 2;
          let segIdx = -1;
          for (let j = 0; j < N; j++) {
            if (mid < oldE[j]) {
              segIdx = j;
              break;
            }
          }
          if (segIdx === -1) segIdx = N - 1;
          const d = delta[segIdx];
          if (Math.abs(d) <= EPS) continue;
          // Clamp into [0, ∞): a split-refused single-word straddler assigned by majority can
          // poke past its segment's old window, and a leftward δ could push it negative. Keep
          // ≥0.01s duration (same floor the element validator enforces).
          const ns = Math.max(0, ps + d);
          const ne = Math.max(ns + 0.01, pe + d);
          piece.setStart(ns);
          piece.setEnd(ne);
          this.adjustCaptionWordsForTimeChange(piece, ps, pe);
          console.debug(
            "[reorder] caption",
            piece.getId(),
            "seg",
            segIdx,
            "→ newStart",
            ns.toFixed(3),
            "δ",
            d.toFixed(3)
          );
        }
      }
    }

    // Overlays stay pinned — count elements intersecting any moved (δ ≠ 0) old-segment window so
    // the UI can show the one-time toast.
    let overlaysPinnedCount = 0;
    for (const track of newTracks) {
      if (track.getName() === trackName || track.getType() === TRACK_TYPES.CAPTION) continue;
      for (const el of track.getElements()) {
        const s = el.getStart();
        const e = el.getEnd();
        const hit = els.some(
          (_, j) => Math.abs(delta[j]) > EPS && s < oldE[j] - EPS && e > oldS[j] + EPS
        );
        if (hit) overlaysPinnedCount++;
      }
    }

    // Single commit: one undo snapshot, one autosave, one UPDATE_PLAYER_DATA.
    this.setTimelineData({ tracks: newTracks, updatePlayerData: true });
    return { moved: true, overlaysPinnedCount };
  }

  /**
   * Insert an outside clip into the magnetic MAIN track (the track NAMED `trackName`, as in
   * reorderMainTrackElement) at `time`, and make room for it on EVERY track: the recording piece
   * under `time` splits, the clip sits at [at, at + L], and everything at or after `at` moves later
   * by L (captions, overlays, music, the app's Visuals cards). Anything crossing `at` splits and its
   * second half moves later:
   * - video and audio by ElementSplitter, whose second half already reads on from the split point
   *   in its source. Nothing is removed, so unlike applyRippleToTracks there is no advanceSourceOffset.
   * - text, images and shapes become two copies with the SAME content. They have no source
   *   timeline, and the word splitter would rewrite text ("Follow me" + "for tips"), the bug
   *   applyRippleToTracks documents.
   * - captions split at the word level, each word going to the side holding its midpoint (see
   *   splitCaptionAtInsert).
   * - Visuals cards (any element carrying props.cutaway: the app's text-shell cards, screenshots and
   *   b-roll) are NEVER copied or split: a second copy would replay the card from its first beat,
   *   and both would share the payload's sourceId/part/anchorsMs, which the app's realign reads as
   *   ONE card and drags together across the clip. A card ends at the insert, the way
   *   applyRippleToTracks shortens text, unless less than VISUALS_MIN_HEAD_SECONDS of it would play
   *   before the insert: then the whole card starts where the clip ends, its length kept but its
   *   end clamped to the next element on its track (it never overlaps it). If that clamp would
   *   leave it under one frame, the move is dropped and the card ends at the insert after all.
   * An overlay that crosses `at` by less than one frame on one side is not split: it goes whole to
   * the side holding its midpoint, as reorder places a caption the splitter refuses.
   *
   * Every track's element ARRAY is left in start order (keepStartOrder): track-base reads each
   * clip's drag bounds from its array neighbours, and Track.fromJSON never re-sorts.
   *
   * Where it lands (resolveInsertTime): clamped into [0, end of the main track]; `time` inside an
   * inserted block snaps to that block's nearer edge (an insert never splits an insert); `time`
   * within one frame (MIN_SPLIT_PIECE_SECONDS) of a recording piece's edge snaps to that edge, so
   * the insert never leaves a main-track piece under one frame.
   *
   * Contract: SYNCHRONOUS (callable inside batchHistory, whose callback must be synchronous), so
   * `element` must already be probed (updateVideoMeta) by the caller; it must carry
   * props.inserted === true (isInsertedClip) and its own span (getDuration() = L, at least one
   * frame). The SAME instance is placed on the track, so the caller can select it by id. Refuses
   * ({ inserted: false }) when the main track is missing or locked, or the element is not a flagged
   * clip, before cloning anything. Otherwise exactly ONE trailing setTimelineData: one undo
   * snapshot, one autosave, one UPDATE_PLAYER_DATA (same contract as rippleDeleteRanges). Other
   * tracks' locks are not consulted, as in rippleDeleteRanges: a ripple that skipped a locked
   * overlay would leave it on the wrong words.
   */
  rippleInsertAt(
    time: number,
    element: VideoElement,
    trackName = MAIN_VIDEO_TRACK_NAME
  ): { inserted: boolean; at: number } {
    const refused = { inserted: false, at: time };
    if (!Number.isFinite(time) || !isInsertedClip(element)) return refused;
    const span = element.getDuration();
    if (!Number.isFinite(span) || span < MIN_SPLIT_PIECE_SECONDS) return refused;
    const currentTracks = this.getTimelineData()?.tracks ?? [];
    const liveMain = currentTracks.find((t) => t.getName() === trackName);
    if (!liveMain) return refused;
    if ((liveMain.getProps() as { locked?: boolean } | undefined)?.locked === true) return refused;

    const at = this.resolveInsertTime(liveMain, time);

    // Deep-clone ALL tracks: never mutate live state (same as reorder and rippleDeleteRanges), so a
    // refusal below leaves nothing behind.
    const newTracks = currentTracks.map((t) => Track.fromJSON(t.serialize()));
    const main = newTracks.find((t) => t.getName() === trackName);
    if (!main) return refused;

    // Same tolerance as rippleRemoveElement and reorder: the commit pipeline rounds s/e to 3
    // decimals while engine ops write exact floats, so an element "at" the insert time can sit a
    // fraction of a millisecond either side of it.
    const EPS = 5e-3;
    // Cards moved whole after the clip, clamped once every element has its final time.
    const movedCards: Array<{ track: Track; card: TrackElement; start: number }> = [];
    for (const track of newTracks) {
      const isMain = track === main;
      const friend = track.createFriend();
      for (const el of [...track.getElements()]) {
        const s = el.getStart();
        const e = el.getEnd();
        if (s >= at - EPS) {
          this.shiftLater(el, span);
          continue;
        }
        if (e <= at + EPS) continue;

        // el crosses the insert time.
        const type = el.getType().toLowerCase();
        if (type === "caption") {
          this.splitCaptionAtInsert(friend, el, at, span);
          continue;
        }
        if (!isMain && isVisualsCard(el)) {
          if (at - s < VISUALS_MIN_HEAD_SECONDS) {
            el.setStart(at + span);
            el.setEnd(at + span + (e - s));
            movedCards.push({ track, card: el, start: s });
          } else {
            el.setEnd(at);
          }
          continue;
        }
        if (isMain || type === "video" || type === "audio") {
          // resolveInsertTime snapped `at` to an inserted block's edge, so a main-track insert can
          // only cross here if the track is malformed: refuse rather than split it.
          if (isMain && isInsertedClip(el)) return refused;
          const result: SplitResult = el.accept(new ElementSplitter(at));
          if (result.success && result.firstElement && result.secondElement) {
            friend.removeElement(el);
            this.shiftLater(result.secondElement, span);
            friend.addElement(result.firstElement, true);
            friend.addElement(result.secondElement, true);
            continue;
          }
          // A main-track piece always splits after resolveInsertTime; never commit a half-built
          // main track if one does not.
          if (isMain) return refused;
          if ((s + e) / 2 >= at) this.shiftLater(el, span);
          continue;
        }
        if (!canSplitElement(el, at)) {
          if ((s + e) / 2 >= at) this.shiftLater(el, span);
          continue;
        }
        const copy = el.accept(new ElementCloner());
        el.setEnd(at);
        copy.setStart(at + span);
        copy.setEnd(e + span);
        friend.addElement(copy, true);
      }
    }

    // A card moved whole after the clip keeps its length, which can reach into the next element on
    // its track (one that started less than the card's head after its end): clamp its end there.
    // An element starting within EPS before the card counts as next too. Under one frame left,
    // drop the move: the card ends at the insert, like a card with a longer head.
    for (const { track, card, start } of movedCards) {
      const newStart = card.getStart();
      const nextStart = track
        .getElements()
        .filter((o) => o.getId() !== card.getId() && o.getStart() >= newStart - EPS)
        .reduce((m, o) => Math.min(m, o.getStart()), Infinity);
      if (nextStart - newStart < MIN_SPLIT_PIECE_SECONDS) {
        card.setStart(start);
        card.setEnd(at);
      } else if (card.getEnd() > nextStart) {
        card.setEnd(nextStart);
      }
    }

    element.setStart(at);
    element.setEnd(at + span);
    main.createFriend().addElement(element, true);
    for (const track of newTracks) this.keepStartOrder(track);

    // Single commit: one undo snapshot, one autosave, one UPDATE_PLAYER_DATA.
    this.setTimelineData({ tracks: newTracks, updatePlayerData: true });
    this.emit("element:added", { element, trackId: main.getId() });
    return { inserted: true, at };
  }

  /**
   * Where rippleInsertAt puts a clip asked for at `time` on `main` (see rippleInsertAt). The edge
   * tests use canSplitElement's own expressions, so a time that does not snap always splits.
   */
  private resolveInsertTime(main: Track, time: number): number {
    const els = [...main.getElements()].sort((a, b) => a.getStart() - b.getStart());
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
   * Leave `track`'s element ARRAY in start order. A ripple adds split halves and copies (Track's
   * addElement sorts the array at that moment) and then moves later elements in place, which nothing
   * re-sorts: committed out of order, track-base gave clips impossible drag bounds from their array
   * neighbours, and autosave and reload kept the order (Track.fromJSON does not sort). When the
   * array is out of order, one element is taken out and added back, which runs Track's own
   * whole-array sort once (same comparator, stable).
   */
  private keepStartOrder(track: Track): void {
    const els = track.getElements();
    if (els.every((el, i) => i === 0 || els[i - 1].getStart() <= el.getStart())) return;
    const friend = track.createFriend();
    friend.removeElement(els[0]);
    friend.addElement(els[0], true);
  }

  /** Move an element later by `by` seconds; a caption's word timings move with it (pure shift). */
  private shiftLater(el: TrackElement, by: number): void {
    const s = el.getStart();
    const e = el.getEnd();
    el.setStart(s + by);
    el.setEnd(e + by);
    this.adjustCaptionWordsForTimeChange(el, s, e);
  }

  /**
   * Split a caption that crosses an insert at `at` (rippleInsertAt). With per-word timings (wordsMs
   * matching the words, ms or legacy seconds as everywhere else), word i runs from its start to the
   * next word's start (the last word to the caption's end) and goes to the side holding its
   * midpoint. The first piece ends where its side ends: at the insert, or earlier where the first
   * moved word starts. The second piece starts where its first word starts (never before the
   * insert), moved later by L, and its words move with it. So "one two three four" at 4-6 with words
   * at 4, 4.5, 5.2, 5.6 and an insert of 3 at 5 becomes "one two" 4-5 and "three four" 8.2-9.
   *
   * ElementSplitter is not used for this: it partitions by word START (a word starting before the
   * split stays first), not by midpoint, and its halves meet at the split time. When both sides
   * would hold words but one would be shorter than a frame, it folds into the other (no sliver
   * captions, the canSplitElement rule). Without usable word timings the splitter's even split is
   * the best guess; a caption it refuses (one word, or a side under a frame) goes whole to the side
   * holding its midpoint, as reorder does, and never over the clip: before it, the caption ends at
   * the insert; after it, the caption starts where the clip ends (its head trimmed, its end moved
   * later by L).
   */
  private splitCaptionAtInsert(
    friend: TrackFriend,
    cap: TrackElement,
    at: number,
    span: number
  ): void {
    const cs = cap.getStart();
    const ce = cap.getEnd();
    const props = (cap.getProps() ?? {}) as Record<string, unknown>;
    const meta = (cap.getMetadata() ?? {}) as Record<string, unknown>;
    const tokens = String((cap as { getText?: () => string }).getText?.() ?? "")
      .split(" ")
      .map((w) => w.trim())
      .filter((w) => w.length > 0);
    const n = tokens.length;
    const matches = (arr: unknown): arr is number[] => Array.isArray(arr) && n > 0 && arr.length === n;
    const ref = matches(props.wordsMs) ? props.wordsMs : matches(meta.wordsMs) ? meta.wordsMs : null;

    if (!ref) {
      const result: SplitResult = cap.accept(new ElementSplitter(at));
      if (result.success && result.firstElement && result.secondElement) {
        friend.removeElement(cap);
        this.shiftLater(result.secondElement, span);
        friend.addElement(result.firstElement, true);
        friend.addElement(result.secondElement, true);
      } else if ((cs + ce) / 2 >= at) {
        // After the clip: the head is trimmed to where the clip ends. A plain shift would start it
        // at cs + L, on top of the clip ("hello" 4-6 became 7-9 over an insert at 5-8).
        cap.setStart(at + span);
        cap.setEnd(ce + span);
        this.adjustCaptionWordsForTimeChange(cap, cs, ce);
      } else {
        cap.setEnd(at);
        this.adjustCaptionWordsForTimeChange(cap, cs, ce);
      }
      return;
    }

    // Legacy projects store wordsMs in SECONDS: same detection as applyCutToCaption and the
    // splitter, decided per array so each is written back in its own unit.
    const isSeconds = (arr: number[]) => {
      const max = Math.max(...arr);
      return max > 0 && max < ce * 2;
    };
    const refInSeconds = isSeconds(ref);
    const startOf = ref.map((w) => (refInSeconds ? w : w / 1000));
    let k = 0;
    while (k < n) {
      const wordEnd = k + 1 < n ? startOf[k + 1] : ce;
      if ((startOf[k] + wordEnd) / 2 >= at) break;
      k++;
    }
    const sides = (count: number) => {
      const boundary = count < n ? startOf[count] : ce;
      return { firstEnd: Math.min(boundary, at), secondStart: Math.max(boundary, at) };
    };
    if (k > 0 && k < n) {
      const { firstEnd, secondStart } = sides(k);
      if (firstEnd - cs < MIN_SPLIT_PIECE_SECONDS) k = 0;
      else if (ce - secondStart < MIN_SPLIT_PIECE_SECONDS) k = n;
    }
    const { firstEnd, secondStart } = sides(k);
    const newStart = secondStart + span;
    const newEnd = Math.max(newStart + 0.01, ce + span);

    // The second side's words: moved later by L, and never before the piece's new start (a moved
    // word that started just before the insert begins with the piece).
    const moveWords = (arr: unknown): number[] | null => {
      if (!Array.isArray(arr) || arr.length === 0) return null;
      const nums = (arr as number[]).slice(k);
      const unit = isSeconds(arr as number[]) ? 1 : 1000;
      return nums.map((w) => Math.max(w + span * unit, newStart * unit));
    };
    const keepWords = (arr: unknown): number[] | null =>
      Array.isArray(arr) && arr.length > 0 ? (arr as number[]).slice(0, k) : null;
    const writeWords = (el: TrackElement, edit: (arr: unknown) => number[] | null) => {
      const elProps = (el.getProps() ?? {}) as Record<string, unknown>;
      const elMeta = el.getMetadata() as Record<string, unknown> | undefined;
      const nextProps = edit(elProps.wordsMs);
      if (nextProps) el.setProps({ ...elProps, wordsMs: nextProps });
      const nextMeta = elMeta ? edit(elMeta.wordsMs) : null;
      if (elMeta && nextMeta) el.setMetadata({ ...elMeta, wordsMs: nextMeta });
    };
    const setText = (el: TrackElement, words: string[]) =>
      (el as { setText?: (t: string) => unknown }).setText?.(words.join(" "));

    if (k === n) {
      // Every word is before the insert: the caption ends at it, words untouched.
      cap.setEnd(firstEnd);
      return;
    }
    if (k === 0) {
      // Every word is after the insert: the whole caption moves to the second side.
      writeWords(cap, moveWords);
      cap.setStart(newStart);
      cap.setEnd(newEnd);
      return;
    }
    const first = cap.accept(new ElementCloner());
    const second = cap.accept(new ElementCloner());
    setText(first, tokens.slice(0, k));
    writeWords(first, keepWords);
    first.setEnd(firstEnd);
    setText(second, tokens.slice(k));
    writeWords(second, moveWords);
    second.setStart(newStart);
    second.setEnd(newEnd);
    friend.removeElement(cap);
    friend.addElement(first, true);
    friend.addElement(second, true);
  }

  /**
   * Apply a single [fromTime, toTime] ripple cut to the given tracks IN PLACE (no commit): remove
   * elements fully inside the range, shift later elements left, split/trim straddling ones, and keep
   * caption word-timings synced (adjustCaptionWordsForTimeChange). The caller snapshots the tracks
   * and issues exactly ONE trailing setTimelineData, so a multi-range op collapses to one undo entry.
   */
  /**
   * Advance a media element's SOURCE offset (props.time) by `timelineSeconds` of removed timeline
   * content, honoring playbackRate. This is what makes a ripple range-cut actually SKIP the cut
   * content: shortening s/e alone shortens the timeline but keeps playing the same source region —
   * the cut content stays in playback and real content falls off the END instead (the auto-silence
   * "it didn't remove anything" bug). Duck-typed: only video/audio have getStartAt/setStartAt;
   * text/images/captions are a no-op (caption words are handled by adjustCaptionWordsForTimeChange).
   */
  private advanceSourceOffset(element: TrackElement, timelineSeconds: number): void {
    const el = element as unknown as {
      getStartAt?: () => number;
      setStartAt?: (t: number) => void;
    };
    if (typeof el.getStartAt === "function" && typeof el.setStartAt === "function") {
      const rate = (element.getProps() as { playbackRate?: number } | undefined)?.playbackRate ?? 1;
      el.setStartAt(el.getStartAt() + timelineSeconds * rate);
    }
  }

  /**
   * Widen a range cut so it never leaves a MAIN-track piece shorter than one frame: a cut starting
   * less than MIN_SPLIT_PIECE_SECONDS into a clip starts at the clip, and one ending less than that
   * before a clip's end ends there. Without this the branches below kept the piece. The refused
   * split near a clip's START shortened the clip by the cut alone while advancing its source past
   * the piece too, so the clip played that much PAST its out-point (the start of whatever an
   * earlier cut removed); the cover branches kept the piece as a sliver clip. Deleting transcript
   * words one at a time, left to right, hit the first on every delete.
   *
   * Main track only (the track named "Video", as in rippleRemoveElement and closeVideoTrackGaps).
   * The widened range is applied to EVERY track, so captions and overlays stay in step with it.
   */
  private widenToMainTrackEdges(tracks: Track[], fromTime: number, toTime: number): [number, number] {
    const main = tracks.find((t) => t.getName() === "Video");
    let from = fromTime;
    let to = toTime;
    for (const el of main?.getElements() ?? []) {
      const type = el.getType().toLowerCase();
      if (type !== "video" && type !== "audio") continue;
      const start = el.getStart();
      const end = el.getEnd();
      if (start < from && from < end && from - start < MIN_SPLIT_PIECE_SECONDS) from = start;
      if (start < to && to < end && end - to < MIN_SPLIT_PIECE_SECONDS) to = end;
    }
    return [from, to];
  }

  private applyRippleToTracks(tracks: Track[], fromTime: number, toTime: number): void {
    if (fromTime >= toTime) return;
    [fromTime, toTime] = this.widenToMainTrackEdges(tracks, fromTime, toTime);
    const durationToRemove = toTime - fromTime;
    for (const newTrack of tracks) {
      const friend = newTrack.createFriend();
      const elementsCopy = newTrack.getElements();

      for (const element of elementsCopy) {
        const start = element.getStart();
        const end = element.getEnd();

        // Captions get WORD-DROP semantics for every case (before/after/straddle/swallowed) via
        // applyCutToCaption: words inside the cut are dropped, survivors keep their real timing.
        // The generic branches below SQUEEZE all word timings into the shrunk window — that scale
        // is what drifted subtitle timing after every manual range cut and Remove Silences run
        // (audit 2026-08-03, S5).
        if (element.getType().toLowerCase() === "caption") {
          const { survived } = this.applyCutToCaption(element, fromTime, toTime);
          if (!survived) friend.removeElement(element);
          continue;
        }

        if (end <= fromTime) {
          continue;
        }
        if (start >= toTime) {
          element.setStart(start - durationToRemove);
          element.setEnd(end - durationToRemove);
          this.adjustCaptionWordsForTimeChange(element, start, end);
          continue;
        }
        if (start >= fromTime && end <= toTime) {
          friend.removeElement(element);
          continue;
        }
        if (start < fromTime && end > toTime) {
          // Only TIMED MEDIA needs splitting here: the cut removes a window of SOURCE, so the
          // element has to become two pieces reading two different source ranges. A text or image
          // overlay has no source timeline — it is one piece of content shown over a window — so
          // splitting it is wrong twice over. ElementSplitter.visitTextElement divides the text BY
          // WORD, so a ripple cut through "Follow me for more tips" silently rewrote it into
          // "Follow me" + "for more tips". And a single-word overlay ("NEW", a name) returns
          // success:false, which combined with the unconditional removeElement below DELETED it.
          // Overlays now behave like the trim branches: same content, window shortened by the cut.
          const type = element.getType().toLowerCase();
          const isTimedMedia = type === "video" || type === "audio";

          if (isTimedMedia) {
            const splitter = new ElementSplitter(fromTime);
            const result = element.accept(splitter);
            if (result.success && result.firstElement && result.secondElement) {
              // Remove ONLY once the split actually produced both halves. Removing first meant a
              // refused split (canSplitElement false, degenerate geometry) dropped the clip with
              // nothing added back — silent data loss with no error and no undo entry of its own.
              friend.removeElement(element);
              const secondPrevStart = result.secondElement.getStart();
              const secondPrevEnd = result.secondElement.getEnd();
              result.secondElement.setEnd(fromTime + (end - toTime));
              // The splitter anchored the second half's source at fromTime — skip the cut region too,
              // otherwise the removed content still plays and real content falls off the end.
              this.advanceSourceOffset(result.secondElement, durationToRemove);
              this.adjustCaptionWordsForTimeChange(result.secondElement, secondPrevStart, secondPrevEnd);
              friend.addElement(result.firstElement, true);
              friend.addElement(result.secondElement, true);
              continue;
            }
            // Split refused — shorten in place (other tracks: widenToMainTrackEdges keeps the
            // main track's sub-frame pieces out of here). WHICH side gets dropped decides whether the
            // CUT content actually leaves the video (round-3 rework, R2-24): the refusal is a
            // sub-frame piece at one edge, and the near-START case is the one that matters —
            // fromTime within one frame of the element's start means the whole HEAD + cut window
            // should go. The old unconditional tail-shorten there kept PLAYING the cut region
            // (a Remove Silences run kept the silence) and dropped good tail content instead.
            const _headPiece = fromTime - start;
            if (_headPiece < MIN_SPLIT_PIECE_SECONDS) {
              // Near-start refusal: keep the content AFTER the cut. Duration shrinks by the
              // ripple amount (no gap against the shifted later elements); the SOURCE advances
              // past the sub-frame head + the cut window, so what plays is the surviving
              // content — off by at most the sub-frame head piece at the tail.
              element.setEnd(end - durationToRemove);
              this.advanceSourceOffset(element, _headPiece + durationToRemove);
              this.adjustCaptionWordsForTimeChange(element, start, end);
              continue;
            }
            // Near-END refusal (both the cut and the tail are sub-frame): the tail-shorten
            // below errs by less than a frame — acceptable.
          }

          element.setEnd(end - durationToRemove);
          this.adjustCaptionWordsForTimeChange(element, start, end);
          continue;
        }
        if (start < fromTime && end <= toTime) {
          const prevEnd = end;
          element.setEnd(fromTime);
          this.adjustCaptionWordsForTimeChange(element, start, prevEnd);
          continue;
        }
        if (start >= fromTime && end > toTime) {
          element.setStart(fromTime);
          element.setEnd(fromTime + (end - toTime));
          // The element's head [start → toTime] was cut away — skip that region in the SOURCE too.
          this.advanceSourceOffset(element, toTime - start);
          this.adjustCaptionWordsForTimeChange(element, start, end);
        }
      }
    }
  }

  /**
   * Trim an element to new start and end times. Validates bounds and updates via updateElement.
   */
  trimElement(
    element: TrackElement,
    newStart: number,
    newEnd: number
  ): boolean {
    if (newStart >= newEnd) return false;
    const start = element.getStart();
    const end = element.getEnd();
    if (newStart < start || newEnd > end) return false;
    element.setStart(newStart);
    element.setEnd(newEnd);
    this.updateElement(element);
    return true;
  }

  /**
   * Apply multiple element updates in one batch; single setTimelineData and undo step.
   */
  updateElements(
    updates: Array<{ elementId: string; updates: Partial<ElementJSON> }>
  ): void {
    const currentData = this.getTimelineData();
    if (!currentData) return;
    const tracks = currentData.tracks;
    let changed = false;
    // S7: members of the same batch never clamp against each other — a coherent multi-select
    // move keeps its internal offsets and only the group's EDGE clamps against outsiders.
    const updatedIds = new Set(updates.map((u) => u.elementId));

    for (const { elementId, updates: patch } of updates) {
      for (const track of tracks) {
        const element = track.getElementById(elementId) as
          | TrackElement
          | undefined;
        if (!element) continue;

        const prevStart = element.getStart();
        const prevEnd = element.getEnd();

        if (patch.s !== undefined) element.setStart(patch.s);
        if (patch.e !== undefined) element.setEnd(patch.e);

        // S7: caption TIME patches clamp against non-batch siblings at this one commit seam.
        // Track.updateElement deliberately skips collision validation (the model funnel serves
        // props/text edits too — see track.ts), and the view drag clamp has an ordering hole
        // (the next-start clamp overrides the prev-end clamp), so a too-small-gap MOVE could
        // silently commit overlapping captions that stack until a regenerate explodes.
        // Clamping beats rejecting: captions are time-pinned, so shrink into the free window;
        // revert only on a total swallow (S6's sliver lesson — never leave a 10ms fragment).
        // Props-only patches never enter this branch, preserving the deliberate-skip contract.
        if (
          (patch.s !== undefined || patch.e !== undefined) &&
          element.getType().toLowerCase() === 'caption'
        ) {
          const EPS = 0.001; // matches isElementColliding
          const s0 = element.getStart();
          const e0 = element.getEnd();
          let newStart = s0;
          let newEnd = e0;
          for (const other of track.getElements()) {
            const oId = other.getId();
            if (oId === elementId || updatedIds.has(oId)) continue;
            const oS = other.getStart();
            const oE = other.getEnd();
            if (!(oS < e0 - EPS && oE > s0 + EPS)) continue; // no overlap
            if (oS <= s0) {
              // Earlier neighbor swallows our head — push the start to its end.
              if (oE > newStart) newStart = oE;
            } else {
              // Later neighbor swallows our tail — pull the end to its start.
              if (oS < newEnd) newEnd = oS;
            }
          }
          if (newEnd - newStart < 0.02) {
            // Target region fully occupied — revert the move (mirrors the validation revert
            // below) rather than emit a sliver or an overlap.
            element.setStart(prevStart);
            element.setEnd(prevEnd);
            console.warn('[Timeline] Caption move rejected: target region is occupied');
          } else {
            if (newStart !== s0) element.setStart(newStart);
            if (newEnd !== e0) element.setEnd(newEnd);
          }
        }

        if (patch.props != null) element.setProps(patch.props);
        if (patch.t != null) (element as any).setText?.(patch.t);
        if (patch.position != null) element.setPosition(patch.position);
        if (patch.rotation != null) element.setRotation(patch.rotation);
        if (patch.opacity != null) element.setOpacity(patch.opacity);

        this.adjustCaptionWordsForTimeChange(element, prevStart, prevEnd);

        Object.keys(patch).forEach((key) => {
          if (
            !["id", "type", "s", "e", "t", "position", "rotation", "opacity", "props"].includes(key) &&
            (patch as Record<string, unknown>)[key] !== undefined
          ) {
            (element as any)[key] = (patch as Record<string, unknown>)[key];
          }
        });
        try {
          const updater = new ElementUpdater(track);
          element.accept(updater);
          changed = true;
        } catch (validationError) {
          // Revert to previous position if validation fails
          element.setStart(prevStart);
          element.setEnd(prevEnd);
          console.warn('[Timeline] Element update rejected:', (validationError as Error).message);
        }
        break;
      }
    }
    if (changed) {
      this.setTimelineData({ tracks, updatePlayerData: true });
    }
  }

  /**
   * For caption elements with existing wordsMs arrays, keep word timings aligned
   * when their time range changes. If the wordsMs length matches the word count,
   * shift/scale existing timings into the new [s, e] interval. If the length no
   * longer matches, regenerate wordsMs using a letter-weighted distribution.
   */
  public adjustCaptionWordsForTimeChange(
    element: TrackElement,
    prevStart: number,
    prevEnd: number
  ): void {
    if (element.getType().toLowerCase() !== "caption") return;

    const props = element.getProps() ?? {};
    const metadata = element.getMetadata() ?? {};

    const propsWords = (props as Record<string, unknown>).wordsMs;
    const metaWords = (metadata as Record<string, unknown>).wordsMs;

    const hasPropsWords = Array.isArray(propsWords);
    const hasMetaWords = Array.isArray(metaWords);

    const text = (element as any).getText?.() ?? "";
    const words = String(text)
      .split(" ")
      .map((w) => w.trim())
      .filter((w) => w.length > 0);
    if (!words.length || (!hasPropsWords && !hasMetaWords)) return;

    const existingLength = hasPropsWords
      ? (propsWords as unknown[]).length
      : hasMetaWords
      ? (metaWords as unknown[]).length
      : 0;

    const startSec = element.getStart();
    const endSec = element.getEnd();
    if (!(endSec > startSec)) return;

    const prevDuration = prevEnd - prevStart;
    const nextDuration = endSec - startSec;

    // Case 1: lengths match and durations are valid → shift/scale existing timings.
    if (existingLength === words.length && prevDuration > 0 && nextDuration > 0) {
      const adjustWords = (wordsArr: unknown): number[] | null => {
        if (!Array.isArray(wordsArr) || wordsArr.length === 0) return null;
        // Legacy projects store wordsMs in SECONDS despite the name (the compositor detects this
        // on read, and applyCutToCaption uses the same rule). Doing the arithmetic in ms against a
        // seconds array made every word land ~1000x past the clip, so the highlight stuck on the
        // last word for the whole caption. Detect per array, compute in ms, write back in the
        // array's OWN unit so a saved project is never double-converted.
        const nums = wordsArr as number[];
        const maxVal = Math.max(...nums);
        const isSeconds = maxVal > 0 && maxVal < prevEnd * 2;
        const toMs = (v: number) => (isSeconds ? v * 1000 : v);
        const fromMs = (v: number) => (isSeconds ? v / 1000 : v);

        const prevDurationMs = prevDuration * 1000;
        const nextDurationMs = nextDuration * 1000;
        const startMsPrev = prevStart * 1000;
        const startMsNext = startSec * 1000;

        if (Math.abs(prevDuration - nextDuration) < 1e-6) {
          const deltaMs = startMsNext - startMsPrev;
          return nums.map((w) => fromMs(toMs(w) + deltaMs));
        }

        return nums.map((w) => {
          const rel = prevDurationMs ? (toMs(w) - startMsPrev) / prevDurationMs : 0;
          const clampedRel = Math.max(0, Math.min(1, rel));
          return fromMs(startMsNext + clampedRel * nextDurationMs);
        });
      };

      const nextPropsWords = adjustWords(propsWords);
      const nextMetaWords = adjustWords(metaWords);

      if (nextPropsWords) {
        (props as Record<string, unknown>).wordsMs = nextPropsWords;
        element.setProps(props);
      }
      if (nextMetaWords) {
        (metadata as Record<string, unknown>).wordsMs = nextMetaWords;
        element.setMetadata(metadata);
      }
      return;
    }

    // Case 2: we have wordsMs but the length no longer matches word count →
    // regenerate it using letter-weighted distribution across the clip.
    const totalDurationMs = (endSec - startSec) * 1000;
    const baseMs = startSec * 1000;

    const letterCounts = words.map((w) => w.replace(/\s+/g, "").length || 1);
    const totalLetters = letterCounts.reduce((sum, n) => sum + n, 0);
    if (totalLetters <= 0) return;

    let accumulatedLetters = 0;
    const newWordsMs = letterCounts.map((count) => {
      const t = baseMs + (accumulatedLetters / totalLetters) * totalDurationMs;
      accumulatedLetters += count;
      return t;
    });

    if (hasPropsWords) {
      (props as Record<string, unknown>).wordsMs = newWordsMs;
      element.setProps(props);
    }
    if (hasMetaWords) {
      (metadata as Record<string, unknown>).wordsMs = newWordsMs;
      element.setMetadata(metadata);
    }
  }

  /**
   * Cut the time region [gapStart, gapEnd] (seconds) out of a caption at the WORD level: DROP the
   * words whose timestamps fall inside the cut, keep words before it unchanged, and shift words
   * after it left by the removed duration; then set the caption's new bounds. Returns
   * { survived:false } (the caller removes the element) when NO word survives the cut.
   *
   * Unlike adjustCaptionWordsForTimeChange — which shifts/scales ALL words into the new window —
   * this drops the in-cut words, so cutting dead-space near a mistimed caption keeps the real words
   * instead of squeezing/losing the whole group. Also correctly handles captions entirely before
   * the cut (unchanged) and entirely after it (shifted), so one call covers every case.
   */
  private applyCutToCaption(
    element: TrackElement,
    gapStart: number,
    gapEnd: number
  ): { survived: boolean } {
    if (element.getType().toLowerCase() !== "caption") return { survived: true };
    const gapDuration = gapEnd - gapStart;
    if (!(gapDuration > 0)) return { survived: true };

    const origStart = element.getStart();
    const origEnd = element.getEnd();
    // New bounds: remove [gapStart, gapEnd], pulling content after the gap left.
    const cutBound = (t: number): number =>
      t <= gapStart ? t : t >= gapEnd ? t - gapDuration : gapStart;
    let newStart = cutBound(origStart);
    const rawNewEnd = cutBound(origEnd);
    // Caption effectively swallowed by the cut (window collapses to <20ms) — remove it. The old
    // min-duration clamp turned every swallowed caption into a 10ms sliver PINNED at gapStart;
    // multiple swallowed captions stacked on top of each other there ("fragments / subtitles
    // colliding" — audit 2026-08-03 S6, sim-reproduced). The clamp below now only pads genuinely
    // surviving content.
    const overlappedGap = origEnd > gapStart && origStart < gapEnd;
    if (overlappedGap && rawNewEnd - newStart < 0.02) return { survived: false };
    let newEnd = rawNewEnd;
    if (newEnd < newStart + 0.01) newEnd = newStart + 0.01; // editor min-duration

    const props = element.getProps() ?? {};
    const metadata = element.getMetadata() ?? {};
    const propsWords = (props as Record<string, unknown>).wordsMs;
    const metaWords = (metadata as Record<string, unknown>).wordsMs;
    const hasPropsWords = Array.isArray(propsWords) && (propsWords as unknown[]).length > 0;
    const hasMetaWords = Array.isArray(metaWords) && (metaWords as unknown[]).length > 0;

    const text = (element as any).getText?.() ?? "";
    const tokens = String(text)
      .split(" ")
      .map((w) => w.trim())
      .filter((w) => w.length > 0);
    const refWords = (hasPropsWords ? propsWords : hasMetaWords ? metaWords : null) as
      | number[]
      | null;

    // No per-word timing, or a length we can't safely map → fall back to the length-preserving
    // bounds adjust (today's behavior; never worse, and it can't lose specific words).
    if (!refWords || refWords.length !== tokens.length) {
      element.setStart(newStart);
      element.setEnd(newEnd);
      this.adjustCaptionWordsForTimeChange(element, origStart, origEnd);
      return { survived: true };
    }

    // Detect seconds-vs-ms like the compositor (legacy projects can store seconds). Compare in ms;
    // write back in the array's stored unit so a saved project is never double-converted.
    const maxVal = Math.max(...refWords);
    const isSeconds = maxVal > 0 && maxVal < origEnd * 2;
    const toMs = (v: number) => (isSeconds ? v * 1000 : v);
    const fromMs = (v: number) => (isSeconds ? v / 1000 : v);
    const gapStartMs = gapStart * 1000;
    const gapEndMs = gapEnd * 1000;
    const gapDurMs = gapDuration * 1000;

    // Survivors = words OUTSIDE [gapStart, gapEnd). props and metadata carry the same per-word
    // timings, so the same surviving indices apply to both.
    const keepIdx: number[] = [];
    for (let i = 0; i < refWords.length; i++) {
      const wMs = toMs(refWords[i]);
      if (wMs < gapStartMs || wMs >= gapEndMs) keepIdx.push(i);
    }
    if (keepIdx.length === 0) return { survived: false };

    const transform = (arr: number[]): number[] =>
      keepIdx.map((i) => {
        const wMs = toMs(arr[i]);
        return wMs < gapStartMs ? arr[i] : fromMs(wMs - gapDurMs);
      });

    (element as any).setText?.(keepIdx.map((i) => tokens[i]).join(" "));
    if (hasPropsWords) {
      (props as Record<string, unknown>).wordsMs = transform(propsWords as number[]);
      element.setProps(props);
    }
    if (hasMetaWords) {
      (metadata as Record<string, unknown>).wordsMs = transform(metaWords as number[]);
      element.setMetadata(metadata);
    }
    element.setStart(newStart);
    element.setEnd(newEnd);
    return { survived: true };
  }

  /**
   * Remove multiple elements by id in one batch; single setTimelineData and undo step.
   */
  removeElements(elementIds: string[]): void {
    const currentData = this.getTimelineData();
    if (!currentData) return;
    const tracks = currentData.tracks;
    const idsSet = new Set(elementIds);
    let changed = false;

    for (const track of tracks) {
      const elements = track.getElements();
      for (const el of elements) {
        if (idsSet.has(el.getId())) {
          const remover = new ElementRemover(track);
          el.accept(remover);
          changed = true;
        }
      }
    }
    if (changed) {
      this.setTimelineData({ tracks, updatePlayerData: true });
      this.emit("elements:removed", { elementIds });
    }
  }

  /**
   * Replace all elements with the given src (e.g. placeholder or same URL) with a new element definition.
   * Preserves id, s, e, and track for each replaced element. Single setTimelineData at end.
   */
  replaceElementsBySource(
    src: string,
    newElementJson: ElementJSON
  ): number {
    const currentData = this.getTimelineData();
    if (!currentData) return 0;
    const tracks = currentData.tracks;
    let replacedCount = 0;

    for (const track of tracks) {
      const elements = track.getElements();
      for (const element of elements) {
        const elementSrc =
          (element.getProps()?.src as string) ?? (element as any).getSrc?.();
        if (elementSrc !== src) continue;

        const newElement = ElementDeserializer.fromJSON(newElementJson);
        if (!newElement) continue;

        newElement.setId(element.getId());
        newElement.setStart(element.getStart());
        newElement.setEnd(element.getEnd());
        newElement.setTrackId(track.getId());

        const friend = track.createFriend();
        friend.removeElement(element);
        friend.addElement(newElement, true);
        replacedCount++;
      }
    }
    if (replacedCount > 0) {
      this.setTimelineData({ tracks, updatePlayerData: true });
    }
    return replacedCount;
  }

  /**
   * Center an element in the scene by setting its position to the center of scene dimensions.
   */
  centerElementInScene(
    elementId: string,
    sceneWidth: number,
    sceneHeight: number
  ): boolean {
    const element = this.findElementById(elementId);
    if (!element) return false;
    const props = element.getProps() ?? {};
    const w = props.width ?? (element as any).getFrame?.()?.size?.[0] ?? 0;
    const h = props.height ?? (element as any).getFrame?.()?.size?.[1] ?? 0;
    const x = sceneWidth / 2 - w / 2;
    const y = sceneHeight / 2 - h / 2;
    element.setPosition({ x, y });
    this.updateElement(element);
    return true;
  }

  /**
   * Scale an element to fit within scene dimensions while preserving aspect ratio.
   * Updates width/height in props or frame when present.
   */
  scaleElementToFit(
    elementId: string,
    sceneWidth: number,
    sceneHeight: number
  ): boolean {
    const element = this.findElementById(elementId);
    if (!element) return false;
    const props = element.getProps() ?? {};
    const frame = (element as any).getFrame?.();
    const w = props.width ?? frame?.size?.[0] ?? sceneWidth;
    const h = props.height ?? frame?.size?.[1] ?? sceneHeight;
    if (w <= 0 || h <= 0) return false;
    const scale = Math.min(sceneWidth / w, sceneHeight / h);
    const newW = w * scale;
    const newH = h * scale;
    if (frame && Array.isArray(frame.size)) {
      (element as any).setFrame?.({ ...frame, size: [newW, newH] });
    } else {
      element.setProps({ ...props, width: newW, height: newH });
    }
    const x = sceneWidth / 2 - newW / 2;
    const y = sceneHeight / 2 - newH / 2;
    element.setPosition({ x, y });
    this.updateElement(element);
    return true;
  }

  /**
   * Duplicate multiple elements by id; adds clones to the same track. Single setTimelineData at end.
   */
  async duplicateElements(elementIds: string[]): Promise<TrackElement[]> {
    const currentData = this.getTimelineData();
    if (!currentData) return [];
    const tracks = currentData.tracks;
    const added: TrackElement[] = [];
    const elementCloner = new ElementCloner();

    for (const elementId of elementIds) {
      for (const track of tracks) {
        const element = track.getElementById(elementId) as
          | TrackElement
          | undefined;
        if (!element) continue;
        const clone = element.accept(elementCloner);
        if (clone) {
          clone.setId(`e-${generateShortUuid()}`);
          const adder = new ElementAdder(track);
          const result = await clone.accept(adder);
          if (result) added.push(clone);
        }
        break;
      }
    }
    if (added.length > 0) {
      this.setTimelineData({ tracks, updatePlayerData: true });
    }
    return added;
  }
}
