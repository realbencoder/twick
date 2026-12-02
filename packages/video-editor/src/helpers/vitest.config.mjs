// Config for the colocated helper tests, run with the app checkout's vitest binary (the fork has
// none of its own):
//   nice /Users/benjaminmoore/Downloads/createsocial/node_modules/.bin/vitest run \
//     --root ~/Downloads/twick-insert-clip/packages/video-editor/src/helpers <name>
// `--root` loads this file. Tests that import "@twick/timeline" load its dist, which imports
// react; react is installed for video-editor only, not beside the timeline dist, so it is pointed
// at video-editor's copy here. No imports: the file is loaded from outside the app's node_modules.
export default {
  resolve: {
    alias: {
      react: new URL("../../node_modules/react", import.meta.url).pathname,
    },
  },
};
