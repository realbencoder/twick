import { reorderTracksForZOrder } from "../helpers/z-order";
import { carryCaptionRecords } from "../helpers/caption-records";
import { deleteCanvasElement } from "../helpers/timeline-delete";
import { CANVAS_OPERATIONS, CanvasElement, useTwickCanvas } from "@twick/canvas";
import {
  CaptionElement,
  ElementDeserializer,
  getCurrentElements,
  TIMELINE_ACTION,
  TRACK_TYPES,
  useTimelineContext,
} from "@twick/timeline";
import { useLivePlayerContext } from "@twick/live-player";
import { useCallback, useEffect, useRef, useState } from "react";
import { createElementFromDrop, type DropAddResult } from "./use-timeline-drop";
import { isInsertPick, placeKeepingLength } from "../helpers/media-range";
import { addInsertedClip } from "../helpers/insert-clip";
import { canvasEditRefusal } from "../helpers/recording-piece";
import { playheadTimeSec } from "../helpers/playhead-time";
import type { CanvasDropPayload } from "./use-canvas-drop";
import type { CanvasConfig } from "../helpers/types";

/**
 * Custom hook to manage player state and canvas interactions.
 * Handles player data updates, canvas operations, and timeline synchronization
 * for the video editor component.
 *
 * @param videoProps - Object containing video dimensions
 * @param canvasConfig - Canvas behavior options (e.g. enableShiftAxisLock) from editorConfig / studioConfig
 * @returns Object containing player management functions and state
 *
 * @example
 * ```js
 * const { twickCanvas, projectData, updateCanvas } = usePlayerManager({
 *   videoProps: { width: 1920, height: 1080 },
 *   canvasConfig: { enableShiftAxisLock: true }
 * });
 * ```
 */
export const usePlayerManager = ({
  videoProps,
  canvasConfig,
}: {
  videoProps: { width: number; height: number };
  canvasConfig?: CanvasConfig;
}) => {
  const [projectData, setProjectData] = useState<any>(null);
  const {
    timelineAction,
    setTimelineAction,
    setSelectedItem,
    editor,
    changeLog,
    videoResolution,
    selectedIds,
    totalDuration,
  } = useTimelineContext();
  const { getCurrentTime, setSeekTime } = useLivePlayerContext();

  const currentChangeLog = useRef(changeLog);
  const prevSeekTime = useRef(0);
  const [playerUpdating, setPlayerUpdating] = useState(false);
  const playerUpdatingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const updateCanvasRef = useRef<(seekTime: number, forceRefresh?: boolean) => void>(() => {});

  /**
   * Handles canvas ready event and logs canvas initialization.
   * Called when the Fabric.js canvas is fully initialized and ready for use.
   *
   * @param canvas - The initialized canvas instance
   *
   * @example
   * ```js
   * handleCanvasReady(canvasInstance);
   * // Logs canvas ready status
   * ```
   */
  const handleCanvasReady = (_canvas: any) => {};

  /**
   * Handles canvas operations like item selection and updates.
   * Processes canvas events and synchronizes them with the timeline editor
   * for element selection and modification tracking.
   *
   * @param operation - The type of canvas operation performed
   * @param data - The data associated with the operation
   *
   * @example
   * ```js
   * handleCanvasOperation("ITEM_SELECTED", elementData);
   * // Updates selected item in timeline context
   * ```
   */
  const handleCanvasOperation = (operation: string, data: any) => {
    if (operation === CANVAS_OPERATIONS.ADDED_NEW_ELEMENT) {
      if (data?.element) {
        setSelectedItem(data.element);
      }
      return;
    }
    if (operation === CANVAS_OPERATIONS.Z_ORDER_CHANGED) {
      const { elementId, direction } = data ?? {};
      if (!elementId || !direction) return;
      const tracks = editor.getTimelineData()?.tracks ?? [];
      const trackIndex = tracks.findIndex((t) =>
        t.getElements().some((el) => el.getId() === elementId)
      );
      if (trackIndex < 0) return;
      // Index 0 renders ON TOP. The decision lives in helpers/z-order.ts so it is executable from
      // the app suite; the inline copy that used to sit here was inverted (front pushed to the END)
      // and had no main-track floor, so "Bring to Front" on a text overlay hid it behind the main
      // video in the preview while the export still drew it. The floor mirrors the properties
      // panel: the main track is found by NAME, exactly as handleSendBackward's backFloor does.
      const mainTrackIndex = tracks.findIndex((t) => t.getName?.() === "Video");
      const reordered = reorderTracksForZOrder(tracks, trackIndex, direction, mainTrackIndex);
      if (!reordered) return;
      editor.reorderTracks(reordered);
      currentChangeLog.current = currentChangeLog.current + 1;
      updateCanvasRef.current(getCurrentTime(), true);
      return;
    }
    if (operation === CANVAS_OPERATIONS.CAPTION_PROPS_UPDATED) {
      const captionsTrack = editor.getCaptionsTrack();
      // data.props is the track's props as the canvas last drew them, plus the drag. The
      // creator's subtitle records come from the LIVE track instead, so this wholesale write can
      // neither drop one written since nor revive one Regenerate cleared.
      if (captionsTrack) {
        captionsTrack.setProps(
          carryCaptionRecords(data.props ?? {}, captionsTrack.getProps() as Record<string, unknown>)
        );
      }
      editor.refresh();
      updateCanvasRef.current(getCurrentTime(), true);
    } else if (operation === CANVAS_OPERATIONS.WATERMARK_UPDATED) {
      const w = editor.getWatermark();
      if (w && data) {
        if (data.position) w.setPosition(data.position);
        if (data.rotation != null) w.setRotation(data.rotation);
        if (data.opacity != null) w.setOpacity(data.opacity);
        if (data.props) w.setProps(data.props);
        editor.setWatermark(w);
        currentChangeLog.current = currentChangeLog.current + 1;
      }
      updateCanvasRef.current(getCurrentTime(), true);
    } else {
      const element = ElementDeserializer.fromJSON(data);
      switch (operation) {
        case CANVAS_OPERATIONS.ITEM_SELECTED:
          setSelectedItem(element);
          break;
        case CANVAS_OPERATIONS.ITEM_UPDATED:
          if (element) {
            // Locked track — the CANVAS interaction layer (Fabric.js drag/scale/rotate/text-edit) all
            // funnels its persist through ITEM_UPDATED, so this single guard blocks moving, resizing,
            // rotating, or re-typing a locked-track text/image/subtitle element on the video canvas
            // (audit #2 — the `locked` prop never reached the canvas layer). Re-select so the element
            // stays highlighted but its edit is discarded; updateCanvas snaps it back to its saved pose.
            //
            // An inserted clip's frame is never committed either (canvasEditRefusal): its canvas
            // object is locked in place, and this is the belt behind it, since the export renders
            // an insert full canvas with its fit whatever its frame says.
            const _t = editor.getTrackById(element.getTrackId());
            if (canvasEditRefusal(element, _t)) {
              setSelectedItem(element);
              updateCanvasRef.current(getCurrentTime(), true);
              break;
            }
            const updatedElement = editor.updateElement(element);
            currentChangeLog.current = currentChangeLog.current + 1;
            setSelectedItem(updatedElement);
            updateCanvasRef.current(getCurrentTime(), true);
          }
          break;
        default:
          break;
      }
    }
  };

  const handleDropOnCanvas = useCallback(
    async (payload: CanvasDropPayload): Promise<DropAddResult> => {
      const { type, url, canvasX, canvasY, range, contentType } = payload;
      // Insert a clip into the video: an insert pick goes INTO the main track at the playhead (the
      // one shared insert, helpers/insert-clip.ts), never onto a layer. It announces its own
      // refusal or failure and never rejects; the playhead is the one split at the playhead reads.
      if (type === "video" && isInsertPick(range)) {
        const insertTime = playheadTimeSec(getCurrentTime);
        const outcome = await addInsertedClip(editor, { url, contentType }, range, videoResolution, insertTime);
        if (outcome.inserted) {
          // Seek to where the clip actually landed (rippleInsertAt can snap the time to a nearby
          // edge), so the canvas shows the inserted clip's first frame.
          setSelectedItem(outcome.element);
          currentChangeLog.current = currentChangeLog.current + 1;
          editor.refresh();
          setSeekTime(outcome.at);
          updateCanvasRef.current(outcome.at, true);
          return;
        }
        // A failure it announced (twick-media-add-failed) settles a proxied drop's add already:
        // "failed" stops the drop from settling it a second time.
        return outcome.failed ? "failed" : undefined;
      }
      // A picked range starts at its in-point and keeps its length at the playhead.
      const element = createElementFromDrop(type, url, videoResolution, range);
      const currentTime = getCurrentTime();
      placeKeepingLength(element, currentTime);

      // Insert above video track (after caption track) so overlays appear on top
      const _dropTracks = editor.getTimelineData()?.tracks || [];
      const _dropCaptionIdx = _dropTracks.findIndex((t2: any) => t2.getType() === TRACK_TYPES.CAPTION);
      const _dropInsertIdx = _dropCaptionIdx >= 0 ? _dropCaptionIdx + 1 : 0;
      const newTrack = editor.addTrack(`Track_${Date.now()}`, undefined, _dropInsertIdx);
      const result = await editor.addElementToTrack(newTrack, element);
      if (result) {
        setSelectedItem(element);
        currentChangeLog.current = currentChangeLog.current + 1;
        editor.refresh();
        setSeekTime(currentTime);
        updateCanvasRef.current(currentTime, true);
        handleCanvasOperation(CANVAS_OPERATIONS.ADDED_NEW_ELEMENT, {
          element,
          canvasPosition: canvasX != null && canvasY != null ? { x: canvasX, y: canvasY } : undefined,
        });
      }
    },
    [editor, videoResolution, getCurrentTime, setSelectedItem, setSeekTime]
  );

  const {
    twickCanvas,
    buildCanvas,
    resizeCanvas,
    setBackgroundColor,
    setCanvasElements,
    bringToFront,
    sendToBack,
    bringForward,
    sendBackward,
  } = useTwickCanvas({
    onCanvasReady: handleCanvasReady,
    onCanvasOperation: handleCanvasOperation,
    enableShiftAxisLock: canvasConfig?.enableShiftAxisLock ?? false,
  });

  /**
   * Updates the canvas with elements active at the specified time.
   * Retrieves current elements from the timeline and renders them
   * on the canvas at the given seek time.
   *
   * @param seekTime - The time in seconds to display on the canvas
   *
   * @example
   * ```js
   * updateCanvas(5.5);
   * // Updates canvas to show elements active at 5.5 seconds
   * ```
   */
  const updateCanvas = (seekTime: number, forceRefresh = false) => {
    if (
      !forceRefresh &&
      changeLog === currentChangeLog.current &&
      seekTime === prevSeekTime.current
    ) {
      return;
    }
    prevSeekTime.current = seekTime;
    // Query one epsilon INSIDE the final frame at the exact timeline end (round-3, R2-02 fabric
    // half). getCurrentElements is half-open (start <= t && end > t) and the playhead parks at
    // t === totalDuration after playback/scrub-to-end — the query returned NOTHING there, so the
    // Fabric interaction layer built zero objects and the last clip could not be selected while
    // parked at the end. Mirrors the app player's renderQueryTime; the epsilon (1ms) is smaller
    // than the 0.01s minimum element duration so it can never fall outside the last element.
    // The REPORTED time is untouched — only this element query is nudged.
    const queryTime =
      totalDuration > 0 && seekTime >= totalDuration
        ? Math.max(0, totalDuration - 1e-3)
        : seekTime;
    const elements = getCurrentElements(
      queryTime,
      editor.getTimelineData()?.tracks ?? []
    );
    let captionProps = {};
    (elements || []).forEach((element) => {
      if (element instanceof CaptionElement) {
        const track = editor.getTrackById(element.getTrackId());
        captionProps = track?.getProps() ?? {};
      }
    });
    const watermark = editor.getWatermark();
    let watermarkElement: CanvasElement | undefined;
    if (watermark) {
      const position = watermark.getPosition();
      watermarkElement = {
        id: watermark.getId(),
        type: watermark.getType(),
        props: {
          ...(watermark.getProps() || {}),
          x: position?.x ?? 0,
          y: position?.y ?? 0,
          rotation: watermark.getRotation() ?? 0,
          opacity: watermark.getOpacity() ?? 1,
        },
      };
    }
    setCanvasElements({
      elements,
      watermark: watermarkElement,
      seekTime,
      captionProps,
      cleanAndAdd: true,
      lockAspectRatio: canvasConfig?.lockAspectRatio,
    }).then(() => {
      currentChangeLog.current = changeLog;

      // After a full canvas rebuild (which clears Fabric selection),
      // restore the visual selection so it matches TimelineContext.selectedIds.
      if (twickCanvas && selectedIds.size > 0) {
        const primaryId = [...selectedIds][0];
        const objects = twickCanvas.getObjects();
        const activeObject = objects.find(
          (obj: any) => obj?.get?.("id") === primaryId
        );
        if (activeObject && twickCanvas.getActiveObject() !== activeObject) {
          twickCanvas.setActiveObject(activeObject as any);
          twickCanvas.requestRenderAll();
        }
      }
    });
  };
  updateCanvasRef.current = updateCanvas;

  /**
   * Handles player update events from the live player.
   * Processes player status updates and synchronizes them with
   * the timeline editor state.
   *
   * @param event - Custom event containing player update information
   *
   * @example
   * ```js
   * onPlayerUpdate(customEvent);
   * // Updates timeline action based on player status
   * ```
   */
  const onPlayerUpdate = (event: CustomEvent) => {
    if (event?.detail?.status === "ready") {
      if (playerUpdatingTimeoutRef.current) {
        clearTimeout(playerUpdatingTimeoutRef.current);
        playerUpdatingTimeoutRef.current = null;
      }
      setPlayerUpdating(false);
      setTimelineAction(TIMELINE_ACTION.ON_PLAYER_UPDATED, null);
    }
  };

  /** Same predicate deleteElement enforces, so the canvas context menu can disable Delete
   *  instead of dead-clicking (it returned early on a locked track with no feedback). */
  const isElementOnLockedTrack = (elementId: string): boolean =>
    (editor.getTimelineData()?.tracks ?? []).some(
      (track) =>
        track.getElementById(elementId) &&
        (track.getProps() as { locked?: boolean } | undefined)?.locked === true
    );

  const deleteElement = (elementId: string): void => {
    // The same delete as Delete/Backspace (helpers/timeline-delete.ts deleteCanvasElement →
    // deleteTimelineItems): a locked track keeps its clip (audit #2), a subtitle deleted here stays
    // deleted (recorded in the SAME undo entry, helpers/caption-records.ts), and an inserted clip
    // ripples back on EVERY track (rippleRemoveElement would leave layers and music late by its
    // length). One undo entry either way.
    if (deleteCanvasElement(editor, elementId) !== "deleted") return;
    currentChangeLog.current = currentChangeLog.current + 1;
    setSelectedItem(null);
    // Refresh canvas so the deleted element is removed from the canvas
    updateCanvas(getCurrentTime());
  };

  useEffect(() => {
    switch (timelineAction.type) {
      case TIMELINE_ACTION.UPDATE_PLAYER_DATA:
        if (videoProps) {
          const latestVersion = editor.getLatestVersion();
          const currentVersion = projectData?.input?.version;
          const shouldUpdate = timelineAction.payload?.forceUpdate || latestVersion !== currentVersion;
          console.log('[PlayerManager] UPDATE_PLAYER_DATA received —',
            'shouldUpdate:', shouldUpdate,
            'forceUpdate:', !!timelineAction.payload?.forceUpdate,
            'latestVersion:', latestVersion, 'currentVersion:', currentVersion,
            'tracks:', timelineAction.payload?.tracks?.length ?? 0);
          if (shouldUpdate) {
            setPlayerUpdating(true);
            if (playerUpdatingTimeoutRef.current) {
              clearTimeout(playerUpdatingTimeoutRef.current);
            }
            playerUpdatingTimeoutRef.current = setTimeout(() => {
              setPlayerUpdating(false);
              playerUpdatingTimeoutRef.current = null;
            }, 3000);
            const _latestProjectData = {
              input: {
                properties: videoProps,
                tracks: timelineAction.payload?.tracks ?? [],
                version: timelineAction.payload?.version ?? 0,
                backgroundColor:
                  timelineAction.payload?.backgroundColor ?? "#000000",
              },
            };
            console.log('[PlayerManager] Setting new projectData, version:', _latestProjectData.input.version);
            setProjectData(_latestProjectData);
          } else {
            console.log('[PlayerManager] Version matches, skipping → ON_PLAYER_UPDATED');
            setTimelineAction(TIMELINE_ACTION.ON_PLAYER_UPDATED, null);
          }
        }
        break;
    }
  }, [timelineAction]);

  return {
    twickCanvas,
    projectData,
    updateCanvas,
    buildCanvas,
    resizeCanvas,
    setBackgroundColor,
    onPlayerUpdate,
    playerUpdating,
    handleDropOnCanvas,
    bringToFront,
    sendToBack,
    bringForward,
    sendBackward,
    deleteElement,
    isElementOnLockedTrack,
    // Returned FOR TESTING (the canvas calls it through useTwickCanvas's onCanvasOperation): what
    // a canvas gesture writes to the timeline is decided here, and the app suite executes it.
    handleCanvasOperation,
  };
};
