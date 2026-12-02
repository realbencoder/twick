import { useCallback, useRef } from "react";
import { useTimelineContext } from "@twick/timeline";
import { useLivePlayerContext } from "@twick/live-player";
import { insertLandingAtPlayhead } from "../helpers/insert-clip";

/**
 * Insert a clip into the video: a STABLE getter for where an insert at the playhead would land
 * (insertLandingAtPlayhead), for the picker request's `insertAt` on the add paths (My assets,
 * Public, the canvas). It reads the editor and the playhead when called, never at render, and its
 * identity never changes (callback props that reach an effect must be stable, house rule #38).
 */
export function useInsertLandingAt(): () => number | undefined {
  const { editor } = useTimelineContext();
  const { getCurrentTime } = useLivePlayerContext();
  const live = useRef({ editor, getCurrentTime });
  live.current = { editor, getCurrentTime };
  return useCallback(() => insertLandingAtPlayhead(live.current.editor, live.current.getCurrentTime), []);
}
