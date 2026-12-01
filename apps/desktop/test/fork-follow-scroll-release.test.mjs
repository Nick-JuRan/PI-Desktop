import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  MIDDLE_PAN_RELEASE_SLACK_PX,
  createMiddlePanState,
  panPointerDown,
  panPointerMove,
  panPointerUp,
  panEnd,
  wheelReleases,
} = await import("../src/fork/follow-scroll/release.ts");

const down = (state, overrides = {}) =>
  panPointerDown(state, {
    button: 1,
    onScrollSurface: true,
    clientY: 400,
    ...overrides,
  });
const move = (state, overrides = {}) =>
  panPointerMove(state, { buttons: 4, clientY: 400, pinned: true, ...overrides });
const up = (clientY = 400) => clientY - MIDDLE_PAN_RELEASE_SLACK_PX - 1;

test("a drag-pan above its origin releases follow while pinned", () => {
  const state = createMiddlePanState();
  assert.deepEqual(down(state), { markGesture: true, releaseFollow: false });
  // Below-origin movement pans downward: the window refreshes, follow stays.
  assert.deepEqual(move(state, { clientY: 480 }), {
    markGesture: true,
    releaseFollow: false,
  });
  // Upward past the slack is the reader scrolling up; the release comes from
  // the input because the pan's scroll events can coalesce away mid-stream.
  assert.deepEqual(move(state, { clientY: up() }), {
    markGesture: true,
    releaseFollow: true,
  });
  // Once follow is no longer pinned the pan only keeps the window open.
  assert.deepEqual(move(state, { clientY: up(), pinned: false }), {
    markGesture: true,
    releaseFollow: false,
  });
  // Releasing the button ends a drag-pan: later movement is plain mousing.
  panPointerUp(state);
  assert.deepEqual(move(state, { buttons: 0, clientY: up() }), {
    markGesture: false,
    releaseFollow: false,
  });
});

test("a sticky pan survives the button release and steers by position", () => {
  const state = createMiddlePanState();
  down(state);
  // Click without movement: Chromium enters sticky autoscroll on release.
  panPointerUp(state);
  assert.equal(state.active, true, "an unmoved release keeps the pan");
  assert.deepEqual(move(state, { buttons: 0, clientY: up() }), {
    markGesture: true,
    releaseFollow: true,
  });
  // The next press — any button — exits sticky autoscroll.
  assert.deepEqual(down(state), { markGesture: false, releaseFollow: false });
  assert.equal(state.active, false);
  assert.deepEqual(move(state, { buttons: 0, clientY: up() }), {
    markGesture: false,
    releaseFollow: false,
  });
});

test("only a middle press on the scroll surface starts a pan", () => {
  for (const input of [
    { button: 0 },
    { button: 2 },
    { button: 1, onScrollSurface: false },
  ]) {
    const state = createMiddlePanState();
    assert.deepEqual(down(state, input), {
      markGesture: false,
      releaseFollow: false,
    });
    assert.equal(state.active, false);
  }
});

test("wheel and key input end a pan in either mode", () => {
  const state = createMiddlePanState();
  down(state);
  panEnd(state);
  assert.equal(state.active, false);
  assert.deepEqual(move(state, { buttons: 0, clientY: up() }), {
    markGesture: false,
    releaseFollow: false,
  });
});

test("a wheel-up releases only a pinned, owned, overflowing scroller", () => {
  const base = { deltaY: -3, pinned: true, nestedOwner: false, overflowing: true };
  assert.equal(wheelReleases(base), true);
  assert.equal(wheelReleases({ ...base, deltaY: 3 }), false);
  assert.equal(wheelReleases({ ...base, deltaY: 0 }), false);
  assert.equal(wheelReleases({ ...base, pinned: false }), false);
  assert.equal(wheelReleases({ ...base, nestedOwner: true }), false);
  assert.equal(wheelReleases({ ...base, overflowing: false }), false);
});

test("both follow scrollers attach the fork release path", async () => {
  const followScroll = await readFile(
    new URL("../src/hooks/use-follow-scroll.ts", import.meta.url),
    "utf8",
  );
  const transcriptScroll = await readFile(
    new URL(
      "../src/features/chat/transcript/hooks/useTranscriptScroll.ts",
      import.meta.url,
    ),
    "utf8",
  );
  for (const source of [followScroll, transcriptScroll]) {
    assert.match(source, /attachFollowScrollRelease\(\{/);
    assert.match(
      source,
      /markGesture: \(\) => \{ lastScrollGestureAtRef\.current = performance\.now\(\); \},/,
    );
    assert.match(source, /releaseFollow,\n\s*\}\), \[releaseFollow\]\);/);
  }
});
