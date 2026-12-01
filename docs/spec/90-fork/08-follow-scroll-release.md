# 90-08. Follow-scroll release for pans and streamed wheel-ups

Fork feature. Extends the follow behavior of `apps/desktop/src/hooks/use-follow-scroll.ts`
(nested scrollers, D302) and
`apps/desktop/src/features/chat/transcript/hooks/useTranscriptScroll.ts` (the
main conversation). Upstream releases follow mode only from a scroll event that
arrives within the 200 ms recent-gesture window (`isRecentScrollGesture`) and
moves the scroller up. Two real inputs defeat that heuristic, and both ended
with the reader held at the bottom of the transcript.

## 1. The two defeated inputs

| Input | Why the gesture window misses it | What the reader saw |
| --- | --- | --- |
| Middle-button pan (drag or Chromium's sticky autoscroll) | The pan emits no wheel events; the single `pointerdown` that starts it is the only input. Upward pan scroll events after the 200 ms window read as layout clamps, so `scheduleFollowScroll` re-bottoms the view each frame. | Panning up from the bottom stutters and snaps back, as if upward scrolling were forbidden. |
| Wheel-up while a turn streams quickly | Content grows every frame and the ResizeObserver follow pin re-bottoms the scroller in the same frame, so the coalesced scroll event never shows the wheel's upward movement and `movedUp` never becomes true. | The view locks to the newest text until the whole turn finishes. |

## 2. Behavior

- The island `apps/desktop/src/fork/follow-scroll/release.ts` tracks a
  middle-button pan per scroller: a middle press on the scroller's own surface
  (not a control, not a nested vertical scroller — the attribution rules of
  `lib/scroll-input.ts`) starts it; drag-pans end on button release; a sticky
  pan survives the release and ends on the next press anywhere, wheel, or key.
- While a pan is active, every pointer movement refreshes the scroller's
  recent-gesture window, so the pan's own scroll events release follow through
  upstream's existing `handleScroll` path.
- Pointer movement more than 8 px above the pan origin while the scroller is
  pinned releases follow directly from the input, because mid-stream the pan's
  upward scroll events can be coalesced away entirely.
- A wheel with `deltaY < 0` on a pinned, overflowing scroller whose input this
  scroller owns releases follow directly from the input, for the same reason.
  A wheel a nested scroller consumes keeps belonging to that scroller.
- Layout clamps and programmatic `scrollTo` still never release follow: they
  produce no pointer or wheel input, and nothing else changed in
  `reduceTranscriptScroll`.
- Both hooks attach the island through one fork effect after their
  `releaseFollow` definition; releasing this way shows the jump-to-latest
  control exactly as an upstream release does.

## 3. Tests

`apps/desktop/test/fork-follow-scroll-release.test.mjs` drives the pure pan
state machine (drag, sticky, surface and button gating, wheel/key end) and the
wheel-release predicate, and pins the source contract that both hooks attach
the island with the gesture-window and `releaseFollow` wiring.

#### E2E-FOLLOW-RELEASE-middle-pan-and-streamed-wheel

Manual scenario (Chromium autoscroll is a native gesture no driver
synthesizes): start a turn that streams a long answer; while pinned at the
bottom, (1) middle-press the transcript and move the pointer up — the view
must scroll up smoothly and stay where it is left, with the jump control
shown; (2) back at the bottom, wheel up one notch mid-stream — the view must
leave the bottom on the first notch and not snap back while the stream
continues. Jump-to-latest must re-pin in both cases.
