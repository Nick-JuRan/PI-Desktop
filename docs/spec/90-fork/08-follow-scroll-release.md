# 90-08. Follow-scroll release for pans and streamed wheel-ups

Fork feature. Extends the follow behavior of `apps/desktop/src/hooks/use-follow-scroll.ts`
(nested scrollers, D302) and
`apps/desktop/src/features/chat/transcript/hooks/useTranscriptScroll.ts` (the
main conversation). Upstream releases follow mode only from a scroll event that
arrives within the 200 ms recent-gesture window (`isRecentScrollGesture`) and
moves the scroller up. Three real inputs defeat that heuristic, and all ended
with the reader held at the bottom of the transcript.

## 1. The three defeated inputs

| Input | Why the gesture window misses it | What the reader saw |
| --- | --- | --- |
| Middle-button pan (drag or Chromium's sticky autoscroll) | The pan emits no wheel events; the single `pointerdown` that starts it is the only input. Upward pan scroll events after the 200 ms window read as layout clamps, so `scheduleFollowScroll` re-bottoms the view each frame. | Panning up from the bottom stutters and snaps back, as if upward scrolling were forbidden. |
| Wheel-up while a turn streams quickly | Content grows every frame and the ResizeObserver follow pin re-bottoms the scroller in the same frame, so the coalesced scroll event never shows the wheel's upward movement and `movedUp` never becomes true. | The view locks to the newest text until the whole turn finishes. |
| Wheel at the edge of a nested dock | The docks are scroll containers with `overscroll-behavior-y: contain`, so a wheel a dock cannot consume in its direction chains to no one: the transcript sees neither input nor movement. | Wheeling up over a topped-out tool dock does nothing while the view keeps twitching at the newest text. |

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
- A wheel aimed into scrollable ancestors that none of them can move with —
  every one sits at the edge the wheel pushes against — is this scroller's
  input. The ancestors are read from geometry and computed style, so a plain
  `overflow: auto` block (a tool output, a file list) counts exactly like an
  attributed dock: while any of them can still move, the browser owns the
  wheel and the island does nothing. When the chain died and every ancestor
  is an overscroll container, the island marks the gesture, releases follow
  on a pinned wheel-up, and performs the scroll the containment swallowed;
  a non-contained ancestor chains natively, so the island only marks the
  gesture and upstream's scroll handler reads the native movement as the
  reader's own. One wheel event is consumed by at most one nested attach:
  the innermost compensating island marks it, and outer attaches leave it
  alone rather than re-reading geometry it just changed.
- The island's gesture mark also releases a held disclosure reading position:
  a pan or chained wheel is real input, and the anchor restore would
  otherwise snap the view back on the next observed resize.
- A drag-pan tolerates Chromium's click slop (a few px) before it counts as a
  drag, so a jittery middle click still enters sticky autoscroll tracked; pans
  end on document-level release, cancel, wheel or key, so a drag released
  outside the scroller cannot leave a phantom pan behind; and pointer moves
  without this scroller's own pan mark nothing, so a nested dock's pan cannot
  hold the outer window open.
- Layout clamps and programmatic `scrollTo` still never release follow: they
  produce no pointer or wheel input, and nothing else changed in
  `reduceTranscriptScroll`.
- Both hooks attach the island through one fork effect after their
  `releaseFollow` definition; releasing this way shows the jump-to-latest
  control exactly as an upstream release does.

## 3. Tests

`apps/desktop/test/fork-follow-scroll-release.test.mjs` drives the pure pan
state machine (drag, sticky, surface and button gating, wheel/key end), the
wheel-release predicate, and the nested-edge chain outcome
(`ownerConsumesWheel`, `nestedWheelOutcome`), and pins the source contract
that both hooks attach the island with the gesture-window and `releaseFollow`
wiring.

#### E2E-FOLLOW-RELEASE-middle-pan-and-streamed-wheel

Manual scenario (Chromium autoscroll is a native gesture no driver
synthesizes): start a turn that streams a long answer; while pinned at the
bottom, (1) middle-press the transcript and move the pointer up — the view
must scroll up smoothly and stay where it is left, with the jump control
shown; (2) back at the bottom, wheel up one notch mid-stream — the view must
leave the bottom on the first notch and not snap back while the stream
continues; (3) with an overflowing tool dock on screen scrolled to its own
top, wheel up over the dock — the window itself must scroll up instead of the
input dying at the dock. Jump-to-latest must re-pin in all cases.
