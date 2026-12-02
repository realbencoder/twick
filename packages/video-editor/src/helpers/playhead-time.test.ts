/**
 * The playhead a press reads (split and delete at the playhead, insert at the playhead).
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers playhead-time
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { playheadTimeSec } from "./playhead-time";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playheadTimeSec", () => {
  it("prefers the host player controller's time, else the context's", () => {
    expect(playheadTimeSec(() => 3)).toBe(3);
    vi.stubGlobal("__webcodecs_controller", { getCurrentTimeSec: () => 7.25 });
    expect(playheadTimeSec(() => 3)).toBe(7.25);
    vi.stubGlobal("__webcodecs_controller", { getCurrentTimeSec: () => Number.NaN });
    expect(playheadTimeSec(() => 3)).toBe(3);
    vi.stubGlobal("__webcodecs_controller", { getCurrentTimeSec: () => Number.POSITIVE_INFINITY });
    expect(playheadTimeSec(() => 3)).toBe(3);
    vi.stubGlobal("__webcodecs_controller", {});
    expect(playheadTimeSec(() => 3)).toBe(3);
  });
});
