import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  MIDDLE_PAN_RELEASE_SLACK_PX,
  MIDDLE_PAN_DRAG_SLOP_PX,
  createMiddlePanState,
  panPointerDown,
  panPointerMove,
  panPointerUp,
  panEnd,
  wheelReleases,
  ownerConsumesWheel,
  wheelChainPlan,
  markWheelConsumed,
  wheelAlreadyConsumed,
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

test("a wheel among scrollable ancestors is native, chained, or plain", () => {
  const consumer = { canConsume: true, contained: true };
  const edge = { canConsume: false, contained: true };
  const edgeLeaky = { canConsume: false, contained: false };
  const outer = { deltaY: -53, pinned: true, overflowing: true };
  // While any ancestor can move with the wheel — attributed dock or plain
  // overflow block — the browser owns the input and this scroller does nothing.
  assert.deepEqual(wheelChainPlan({ ...outer, ancestors: [consumer] }), { kind: "native" });
  assert.deepEqual(wheelChainPlan({ ...outer, ancestors: [edge, consumer] }), { kind: "native" });
  // Every ancestor at its edge and contained: the chain died, this scroller
  // takes the input, releases on a pinned wheel-up, and compensates the scroll.
  assert.deepEqual(wheelChainPlan({ ...outer, ancestors: [edge] }), {
    kind: "chain", compensate: true, releaseFollow: true,
  });
  assert.deepEqual(wheelChainPlan({ ...outer, pinned: false, ancestors: [edge] }), {
    kind: "chain", compensate: true, releaseFollow: false,
  });
  assert.deepEqual(wheelChainPlan({ ...outer, deltaY: 53, ancestors: [edge] }), {
    kind: "chain", compensate: true, releaseFollow: false,
  });
  // A leaky (non-contained) edge chains natively to this scroller: the island
  // must not scroll it a second time nor release ahead of the native movement.
  assert.deepEqual(wheelChainPlan({ ...outer, ancestors: [edge, edgeLeaky] }), {
    kind: "chain", compensate: false, releaseFollow: false,
  });
  // No scrollable ancestors at all: the direct wheel-release path decides.
  assert.deepEqual(wheelChainPlan({ ...outer, ancestors: [] }), { kind: "plain" });
});

test("one wheel event is consumed by at most one attach", () => {
  const event = {};
  assert.equal(wheelAlreadyConsumed(event), false);
  markWheelConsumed(event);
  assert.equal(wheelAlreadyConsumed(event), true);
});

test("click jitter within the slop still enters a sticky pan", () => {
  const state = createMiddlePanState();
  panPointerDown(state, { button: 1, onScrollSurface: true, clientY: 400 });
  // 2 px of jitter with the button held is a click, not a drag.
  panPointerMove(state, { buttons: 4, clientY: 402, pinned: true });
  panPointerUp(state);
  assert.equal(state.active, true, "the pan survives the release, like Chromium's autoscroll");
  // Real travel beyond the slop is a drag, and the release ends it.
  panPointerMove(state, { buttons: 4, clientY: 400 + MIDDLE_PAN_DRAG_SLOP_PX + 2, pinned: true });
  panPointerUp(state);
  assert.equal(state.active, false);
});

test("moves without a pan on this scroller mark nothing", () => {
  const state = createMiddlePanState();
  // A nested dock's pan bubbles middle-held moves up here; they are not this
  // scroller's gesture and must not hold its window open.
  assert.deepEqual(panPointerMove(state, { buttons: 4, clientY: 100, pinned: true }), {
    markGesture: false,
    releaseFollow: false,
  });
});

test("wheel consumption reads the owner's geometry with edge slack", () => {
  const dock = { scrollHeight: 800, clientHeight: 400 };
  // Sub-pixel offsets at the top are the edge, not room to scroll up.
  assert.equal(ownerConsumesWheel({ ...dock, scrollTop: 0.5 }, -3), false);
  assert.equal(ownerConsumesWheel({ ...dock, scrollTop: 2 }, -3), true);
  assert.equal(ownerConsumesWheel({ ...dock, scrollTop: 398 }, 3), true);
  // The last fractional pixel before the bottom is the edge as well.
  assert.equal(ownerConsumesWheel({ ...dock, scrollTop: 399.5 }, 3), false);
  // An owner without vertical overflow is invisible to wheel latching.
  assert.equal(
    ownerConsumesWheel({ scrollTop: 0, scrollHeight: 300, clientHeight: 400 }, -3),
    false,
  );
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
      /markGesture: \(\) => \{ lastScrollGestureAtRef\.current = performance\.now\(\); releaseDisclosureAnchor\(\); \},/,
    );
    assert.match(source, /releaseFollow,\n\s*\}\), \[releaseDisclosureAnchor, releaseFollow\]\);/);
  }
});
