/**
 * The playhead a press reads (split and delete at the playhead, and inserting a clip at the
 * playhead): the host player controller's own time (`__webcodecs_controller.getCurrentTimeSec()`)
 * when it is a finite number, else `fallback` (the live-player context's getCurrentTime, fed on a
 * 50 ms throttle with no trailing update, so it can sit a frame behind the picture).
 */
export function playheadTimeSec(fallback: () => number): number {
  const controller = (globalThis as { __webcodecs_controller?: { getCurrentTimeSec?: () => number } })
    .__webcodecs_controller;
  const t = typeof controller?.getCurrentTimeSec === "function" ? controller.getCurrentTimeSec() : undefined;
  return typeof t === "number" && Number.isFinite(t) ? t : fallback();
}
