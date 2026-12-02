/**
 * canDropElementOnTrack: the main "Video" track takes a drop ONLY as an insert of a video
 * (`opts.insert === true`, Task B2 of insert a clip into the video). Without the option it stays
 * reorder-only, exactly as before; every other track keeps today's rules whatever the option says.
 *
 * Run (the fork has no vitest of its own; the app checkout's binary is used):
 *   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
 *     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers editor.utils
 */
import { describe, it, expect } from "vitest";
import {
  AudioElement,
  CaptionElement,
  ImageElement,
  TextElement,
  Track,
  TRACK_TYPES,
  VideoElement,
} from "@twick/timeline";
import { canDropElementOnTrack } from "./editor.utils";

const CANVAS = { width: 1080, height: 1920 };

const video = () => new VideoElement("https://cdn.example.com/media/org-1/clip.mp4", CANVAS);
const image = () => new ImageElement("https://cdn.example.com/media/org-1/a.png", CANVAS);
const audio = () => new AudioElement("https://cdn.example.com/media/org-1/song.mp3");
const text = () => new TextElement("Follow me");
const caption = () => new CaptionElement("one two", 0, 1);

const mainTrack = () => new Track("Video", TRACK_TYPES.VIDEO);

describe("canDropElementOnTrack: the main track takes only an insert of a video", () => {
  it("refuses everything on the main track without the insert option (unchanged)", () => {
    for (const el of [video(), image(), audio(), text(), caption()]) {
      expect(canDropElementOnTrack(el, mainTrack())).toBe(false);
      expect(canDropElementOnTrack(el, mainTrack(), {})).toBe(false);
      expect(canDropElementOnTrack(el, mainTrack(), { insert: false })).toBe(false);
    }
  });

  it("allows a video on the main track with insert: true", () => {
    expect(canDropElementOnTrack(video(), mainTrack(), { insert: true })).toBe(true);
  });

  it("refuses an image, audio, text or caption on the main track even with insert: true", () => {
    for (const el of [image(), audio(), text(), caption()]) {
      expect(canDropElementOnTrack(el, mainTrack(), { insert: true })).toBe(false);
    }
  });

  it("is strict: a truthy insert value that is not exactly true is refused", () => {
    const loose = [{ insert: "true" }, { insert: 1 }] as unknown as Array<{ insert?: boolean }>;
    for (const opts of loose) {
      expect(canDropElementOnTrack(video(), mainTrack(), opts)).toBe(false);
    }
  });

  it("the main track is found by NAME: a B-roll video track named otherwise keeps today's lane rules", () => {
    const broll = new Track("Video Track", TRACK_TYPES.VIDEO);
    expect(canDropElementOnTrack(video(), broll)).toBe(true);
    expect(canDropElementOnTrack(image(), broll)).toBe(true);
    expect(canDropElementOnTrack(audio(), broll)).toBe(false);
    expect(canDropElementOnTrack(audio(), broll, { insert: true })).toBe(false);
  });

  it("other tracks are unchanged by the option", () => {
    const audioTrack = new Track("Music", TRACK_TYPES.AUDIO);
    const captionTrack = new Track("Subtitles", TRACK_TYPES.CAPTION);
    for (const opts of [undefined, { insert: true }]) {
      expect(canDropElementOnTrack(audio(), audioTrack, opts)).toBe(true);
      expect(canDropElementOnTrack(video(), audioTrack, opts)).toBe(false);
      expect(canDropElementOnTrack(text(), captionTrack, opts)).toBe(false);
      expect(canDropElementOnTrack(caption(), captionTrack, opts)).toBe(false);
    }
  });
});
