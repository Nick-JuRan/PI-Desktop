import {
  consumesVerticalScroll,
  SCROLL_OWNER_ATTRIBUTE,
} from "../../lib/transcript-scroll";
import { readScrollInputContext } from "../../lib/scroll-input";

/**
 * Direct follow-release for inputs whose upward scroll events the per-frame
 * follow pin can hide (90-fork/08-follow-scroll-release.md).
 *
 * Two real inputs defeat the gesture-window heuristic the follow scrollers
 * use (`isRecentScrollGesture`, 200 ms):
 *
 * - Middle-button pan scrolling. Chromium emits no wheel events while
 *   panning, so the one `pointerdown` that starts the pan is the only input
 *   the scroller sees. Panning that leaves Chromium's dead zone after the
 *   window, or simply lasting longer than it, delivers upward scroll events
 *   with no recent gesture: each one reads as a layout clamp, follow re-pins,
 *   and the view twitches at the bottom instead of scrolling up.
 * - A wheel-up during a fast stream. Content grows every frame and the
 *   ResizeObserver re-bottoms the scroller inside the same frame, so the
 *   coalesced scroll event never shows the wheel's upward movement and
 *   `movedUp` never becomes true: follow is never released until the turn
 *   finishes.
 * - A wheel at the edge of a nested dock. The docks are scroll containers
 *   with `overscroll-behavior-y: contain`, so a wheel aimed at a dock that
 *   cannot move in its direction chains to no one: the input dies at the
 *   dock while the transcript keeps re-bottoming under the stream.
 *
 * All are unambiguous reader intent at the input itself, so this module
 * marks the gesture window open while they last and releases follow directly
 * from the input, never from a scroll event. Layout clamps and programmatic
 * `scrollTo` still never count: they produce no pointer or wheel input.
 */

/** Pointer travel above the pan origin that counts as scrolling up. */
export const MIDDLE_PAN_RELEASE_SLACK_PX = 8;

/** `PointerEvent.button` of the middle button. */
export const MIDDLE_BUTTON = 1;

/** `PointerEvent.buttons` bit of the held middle button. */
export const MIDDLE_BUTTONS_BIT = 4;

export type FollowReleaseAction = {
  /** Refresh the scroller's recent-gesture window. */
  markGesture: boolean;
  /** Leave follow mode now, from the input itself. */
  releaseFollow: boolean;
};

const NO_ACTION: FollowReleaseAction = Object.freeze({
  markGesture: false,
  releaseFollow: false,
});

export type MiddlePanState = {
  /** A middle-button pan (drag or sticky) is in progress. */
  active: boolean;
  /** The pointer moved while the middle button was held (drag-pan). */
  dragged: boolean;
  /** Viewport Y of the press that started the pan: the pan origin. */
  anchorY: number;
};

export function createMiddlePanState(): MiddlePanState {
  return { active: false, dragged: false, anchorY: 0 };
}

/**
 * A middle press on the scroller's own surface starts a pan; any other press
 * — including a second middle press — ends one, because Chromium exits
 * autoscroll on the next click whatever its button.
 */
export function panPointerDown(
  state: MiddlePanState,
  input: { button: number; onScrollSurface: boolean; clientY: number },
): FollowReleaseAction {
  if (state.active) {
    state.active = false;
    state.dragged = false;
    return NO_ACTION;
  }
  if (input.button !== MIDDLE_BUTTON || !input.onScrollSurface) {
    return NO_ACTION;
  }
  state.active = true;
  state.dragged = false;
  state.anchorY = input.clientY;
  return { markGesture: true, releaseFollow: false };
}

/**
 * Pointer movement during a pan keeps the gesture window open, and movement
 * above the pan origin while the scroller is pinned releases follow directly:
 * the pan's upward scroll events may never survive coalescing while a stream
 * keeps re-bottoming the view. Movement below the origin pans downward and
 * leaves follow alone.
 */
export function panPointerMove(
  state: MiddlePanState,
  input: { buttons: number; clientY: number; pinned: boolean },
): FollowReleaseAction {
  const middleHeld = (input.buttons & MIDDLE_BUTTONS_BIT) !== 0;
  if (!state.active && !middleHeld) return NO_ACTION;
  if (state.active && middleHeld) state.dragged = true;
  const movingUp =
    state.active &&
    input.clientY < state.anchorY - MIDDLE_PAN_RELEASE_SLACK_PX;
  return { markGesture: true, releaseFollow: movingUp && input.pinned };
}

/**
 * Releasing the middle button ends a drag-pan. A press-and-release that never
 * moved entered Chromium's sticky autoscroll instead, which survives the
 * release and ends on the next press, wheel, or key.
 */
export function panPointerUp(state: MiddlePanState): void {
  if (!state.dragged) return;
  state.active = false;
  state.dragged = false;
}

/** Wheel and key input end a Chromium autoscroll whatever mode it is in. */
export function panEnd(state: MiddlePanState): void {
  state.active = false;
  state.dragged = false;
}

/**
 * A wheel-up aimed at this scroller while it is pinned and overflowing is
 * unambiguous reader intent: release on the input itself instead of waiting
 * for a scroll event the follow pin may have coalesced away. A wheel a nested
 * scroller consumes stays that scroller's input, exactly as the gesture
 * attribution in `scroll-input.ts` decides it.
 */
export function wheelReleases(input: {
  deltaY: number;
  pinned: boolean;
  nestedOwner: boolean;
  overflowing: boolean;
}): boolean {
  return (
    input.deltaY < 0 &&
    input.pinned &&
    !input.nestedOwner &&
    input.overflowing
  );
}

/** The geometry a nested owner's wheel consumption is read from. */
export type WheelOwnerGeometry = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

/**
 * Whether a nested scroll owner can still move in the wheel's direction. One
 * pixel of slack on each edge absorbs the fractions a fractional device pixel
 * ratio leaves behind, as the follow scrollers themselves tolerate.
 */
export function ownerConsumesWheel(
  owner: WheelOwnerGeometry,
  deltaY: number,
): boolean {
  if (!consumesVerticalScroll(owner)) return false;
  if (deltaY < 0) return owner.scrollTop > 1;
  return owner.scrollTop + owner.clientHeight < owner.scrollHeight - 1;
}

export type NestedWheelOutcome =
  | { kind: "nested-owns" }
  | { kind: "chain"; releaseFollow: boolean };

/**
 * What a wheel aimed into nested scroll owners means for the outer scroller.
 *
 * The transcript's docks are scroll containers with `overscroll-behavior-y:
 * contain`, so once a dock sits at the edge the wheel pushes against, the
 * input chains to no one: the browser consumes nothing and the reader's wheel
 * dies at the dock while the outer transcript keeps re-bottoming under the
 * stream. A wheel no owner between the target and this scroller can consume
 * is therefore this scroller's input — it releases follow exactly as a direct
 * wheel-up does, and the caller performs the scroll the contained chain never
 * delivered. While any owner can still move with the wheel, the input stays
 * nested, as the attribution rules of `scroll-input.ts` decide it.
 */
export function nestedWheelOutcome(input: {
  deltaY: number;
  pinned: boolean;
  overflowing: boolean;
  owners: WheelOwnerGeometry[];
}): NestedWheelOutcome {
  if (input.owners.some((owner) => ownerConsumesWheel(owner, input.deltaY))) {
    return { kind: "nested-owns" };
  }
  return {
    kind: "chain",
    releaseFollow: input.deltaY < 0 && input.pinned && input.overflowing,
  };
}

/**
 * The overflowing scroll owners strictly between `target` and `scroller`,
 * nearest first. Owners without vertical overflow are invisible here, exactly
 * as Chromium's wheel latching skips them when it picks a scroller.
 */
function overflowingOwnersBetween(
  target: EventTarget | null,
  scroller: HTMLElement,
): HTMLElement[] {
  const owners: HTMLElement[] = [];
  let node: Element | null =
    target instanceof Element
      ? target.closest(`[${SCROLL_OWNER_ATTRIBUTE}]`)
      : null;
  while (
    node instanceof HTMLElement &&
    node !== scroller &&
    scroller.contains(node)
  ) {
    if (consumesVerticalScroll(node)) owners.push(node);
    node = node.parentElement?.closest(`[${SCROLL_OWNER_ATTRIBUTE}]`) ?? null;
  }
  return owners;
}

export type FollowScrollReleaseOptions = {
  scroller: HTMLElement | null;
  content: HTMLElement | null;
  isPinned: () => boolean;
  markGesture: () => void;
  releaseFollow: () => void;
};

/**
 * Wire the pan tracker and the wheel release to one follow scroller. Returns
 * the cleanup that removes every listener.
 */
export function attachFollowScrollRelease({
  scroller,
  content,
  isPinned,
  markGesture,
  releaseFollow,
}: FollowScrollReleaseOptions): () => void {
  if (!scroller) return () => undefined;
  const state = createMiddlePanState();
  const apply = (action: FollowReleaseAction) => {
    if (action.markGesture) markGesture();
    if (action.releaseFollow) releaseFollow();
  };
  const onPointerDown = (event: PointerEvent) => {
    const context = readScrollInputContext(event, scroller, content);
    apply(
      panPointerDown(state, {
        button: event.button,
        onScrollSurface:
          context.pointerOnScrollSurface === true &&
          context.nestedOwner !== true,
        clientY: event.clientY,
      }),
    );
  };
  const onPointerMove = (event: PointerEvent) => {
    apply(
      panPointerMove(state, {
        buttons: event.buttons,
        clientY: event.clientY,
        pinned: isPinned(),
      }),
    );
  };
  const onPointerUp = () => panPointerUp(state);
  const onWheel = (event: WheelEvent) => {
    panEnd(state);
    const owners = overflowingOwnersBetween(event.target, scroller);
    if (owners.length === 0) {
      const context = readScrollInputContext(event, scroller, content);
      if (
        wheelReleases({
          deltaY: event.deltaY,
          pinned: isPinned(),
          nestedOwner: context.nestedOwner === true,
          overflowing: consumesVerticalScroll(scroller),
        })
      ) {
        releaseFollow();
      }
      return;
    }
    // A zoom or horizontal-dominant wheel is nobody's scroll input.
    if (
      event.ctrlKey ||
      event.deltaY === 0 ||
      Math.abs(event.deltaX) > Math.abs(event.deltaY)
    ) {
      return;
    }
    const outcome = nestedWheelOutcome({
      deltaY: event.deltaY,
      pinned: isPinned(),
      overflowing: consumesVerticalScroll(scroller),
      owners,
    });
    if (outcome.kind === "nested-owns") return;
    // The owners' overscroll containment already swallowed the native chain,
    // so no double scroll can happen: deliver the movement the chain would
    // have, as this scroller's own gesture.
    markGesture();
    if (outcome.releaseFollow) releaseFollow();
    scroller.scrollBy({ top: event.deltaY });
  };
  // A sticky pan ends on input this scroller may never see (a click in the
  // composer, a key press elsewhere), so the end conditions listen on the
  // document: a press outside the scroller or any key ends the pan state.
  const onDocumentPointerDown = (event: Event) => {
    if (event.target instanceof Node && scroller.contains(event.target)) return;
    panEnd(state);
  };
  const onDocumentKeyDown = () => panEnd(state);
  scroller.addEventListener("pointerdown", onPointerDown, { passive: true });
  scroller.addEventListener("pointermove", onPointerMove, { passive: true });
  scroller.addEventListener("pointerup", onPointerUp, { passive: true });
  scroller.addEventListener("wheel", onWheel, { passive: true });
  document.addEventListener("pointerdown", onDocumentPointerDown, {
    passive: true,
  });
  document.addEventListener("keydown", onDocumentKeyDown, { passive: true });
  return () => {
    scroller.removeEventListener("pointerdown", onPointerDown);
    scroller.removeEventListener("pointermove", onPointerMove);
    scroller.removeEventListener("pointerup", onPointerUp);
    scroller.removeEventListener("wheel", onWheel);
    document.removeEventListener("pointerdown", onDocumentPointerDown);
    document.removeEventListener("keydown", onDocumentKeyDown);
  };
}
