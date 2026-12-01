import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  IDLE_PAN,
  MIDDLE_POINTER_BUTTON,
  STICKY_PAN_MOVEMENT_TOLERANCE_PX,
  isPanScrolling,
  panOnOtherInput,
  panOnPointerDown,
  panOnPointerUp,
} = await import("../src/fork/scroll-pan/pointer-pan.ts");

test("a middle press on the scroll surface pans while held and stays sticky after a still release", () => {
  // Press: held pan — browser autoscroll may start at any time while it lasts.
  const held = panOnPointerDown(true, MIDDLE_POINTER_BUTTON, 100, 200);
  assert.equal(isPanScrolling(held), true);
  // Releasing without movement is how Chromium enters sticky autoscroll: the
  // pan keeps scrolling after the release, so it must keep counting.
  const sticky = panOnPointerUp(held, 102, 203);
  assert.deepEqual(sticky, { kind: "sticky" });
  assert.equal(isPanScrolling(sticky), true);
  // The next press anywhere ends autoscroll; off the surface it ends the pan.
  assert.equal(isPanScrolling(panOnPointerDown(false, 0, 10, 10)), false);
});

test("a dragged release ends the pan; only a still middle release is sticky", () => {
  const held = panOnPointerUp(
    panOnPointerDown(true, MIDDLE_POINTER_BUTTON, 100, 200),
    100,
    200 + STICKY_PAN_MOVEMENT_TOLERANCE_PX + 1,
  );
  assert.equal(isPanScrolling(held), false);
  // A left-button press (scrollbar grab, selection drag) pans only while held.
  const scrollbar = panOnPointerDown(true, 0, 50, 60);
  assert.equal(isPanScrolling(scrollbar), true);
  assert.equal(isPanScrolling(panOnPointerUp(scrollbar, 50, 400)), false);
  assert.equal(isPanScrolling(panOnPointerUp(scrollbar, 50, 61)), false);
});

test("presses on controls never pan, and wheel/touch/key input ends any pan", () => {
  assert.equal(isPanScrolling(panOnPointerDown(false, MIDDLE_POINTER_BUTTON, 0, 0)), false);
  assert.equal(isPanScrolling(panOnOtherInput()), false);
  // pointerup on an idle or sticky phase leaves it unchanged.
  assert.equal(panOnPointerUp(IDLE_PAN, 1, 1), IDLE_PAN);
  const sticky = panOnPointerUp(panOnPointerDown(true, MIDDLE_POINTER_BUTTON, 0, 0), 0, 0);
  assert.deepEqual(panOnPointerUp(sticky, 9, 9), { kind: "sticky" });
});

test("both transcript scrollers consult the pan tracker when a scroll event asks about gestures", async () => {
  const followScroll = await readFile(
    new URL("../src/hooks/use-follow-scroll.ts", import.meta.url),
    "utf8",
  );
  const transcriptScroll = await readFile(
    new URL("../src/features/chat/transcript/hooks/useTranscriptScroll.ts", import.meta.url),
    "utf8",
  );
  for (const [name, source] of [
    ["use-follow-scroll", followScroll],
    ["useTranscriptScroll", transcriptScroll],
  ]) {
    // The tracker is created beside the refs and read where the handler
    // decides whether the event came from the user; without it, a pan whose
    // input events ended re-pins the scroller against the user (the
    // middle-click stutter and the streaming bottom-lock).
    assert.match(
      source,
      /const isPanScrollingNow = usePointerPanGesture\(scrollRef, contentRef\);/,
      `${name} creates the pan tracker`,
    );
    assert.match(
      source,
      /const gesturing = isPanScrollingNow\(\) \|\| isRecentScrollGesture\(/,
      `${name} counts an active pan as the user's gesture`,
    );
  }
});
