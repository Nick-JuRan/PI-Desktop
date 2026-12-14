import { consumesVerticalScroll } from "../../lib/transcript-scroll";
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

/**
 * Pointer travel from the press that makes the pan a drag. Chromium itself
 * allows a few pixels of click slop before a middle press stops counting as
 * the click that enters sticky autoscroll; without the same slop a 1–2 px
 * jitter on release would end our tracking while Chromium's autoscroll
 * survives, untracked.
 */
export const MIDDLE_PAN_DRAG_SLOP_PX = 3;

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
  // Only this scroller's own pan keeps its gesture window open. A pan that
  // belongs to a nested dock bubbles its moves up here too, and marking them
  // would let an unrelated layout clamp release this scroller's follow.
  if (!state.active) return NO_ACTION;
  const middleHeld = (input.buttons & MIDDLE_BUTTONS_BIT) !== 0;
  if (
    middleHeld &&
    Math.abs(input.clientY - state.anchorY) > MIDDLE_PAN_DRAG_SLOP_PX
  ) {
    state.dragged = true;
  }
  const movingUp = input.clientY < state.anchorY - MIDDLE_PAN_RELEASE_SLACK_PX;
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

/** One scrollable ancestor between the wheel's target and the scroller. */
export type WheelAncestor = {
  /** It can still move in the wheel's direction, so the browser lets it consume. */
  canConsume: boolean;
  /** Its overscroll containment stops the native chain at it when it cannot. */
  contained: boolean;
};

export type WheelChainPlan =
  | { kind: "native" }
  | { kind: "plain" }
  | { kind: "chain"; compensate: boolean; releaseFollow: boolean };

/**
 * What a wheel aimed into scrollable ancestors means for the outer scroller.
 *
 * - While any ancestor can still move with the wheel, the input is native:
 *   the browser scrolls that ancestor and this scroller must do nothing — not
 *   release, not scroll (the unattributed `.tool-row-content`-style blocks
 *   used to defeat this and unpin the transcript on a wheel they consumed).
 * - When none can and every one of them is an overscroll container, the chain
 *   died at a dock edge: the wheel is this scroller's input, so the caller
 *   marks the gesture, releases follow on a pinned wheel-up, and performs the
 *   scroll the contained chain never delivered.
 * - When none can but some ancestor chains natively, the browser will move
 *   this scroller itself: compensating would scroll it twice, so the caller
 *   only marks the gesture and lets upstream's scroll handler read the native
 *   movement as the reader's own.
 */
export function wheelChainPlan(input: {
  deltaY: number;
  pinned: boolean;
  overflowing: boolean;
  ancestors: readonly WheelAncestor[];
}): WheelChainPlan {
  if (input.ancestors.length === 0) return { kind: "plain" };
  if (input.ancestors.some((ancestor) => ancestor.canConsume)) {
    return { kind: "native" };
  }
  const compensate = input.ancestors.every((ancestor) => ancestor.contained);
  return {
    kind: "chain",
    compensate,
    releaseFollow:
      compensate && input.deltaY < 0 && input.pinned && input.overflowing,
  };
}

/**
 * One wheel event is one scroll, however many nested follow scrollers have
 * this island attached. The innermost attach that compensates a dead chain
 * marks the event here, and every outer attach then leaves it alone — its own
 * geometry reads would otherwise see the already-clamped inner dock and
 * double-scroll.
 */
const consumedWheelEvents = new WeakSet<object>();

export function markWheelConsumed(event: object): void {
  consumedWheelEvents.add(event);
}

export function wheelAlreadyConsumed(event: object): boolean {
  return consumedWheelEvents.has(event);
}

/** Whether the element's computed style makes it a real vertical scroller. */
function scrollsVertically(node: HTMLElement): boolean {
  const overflowY = getComputedStyle(node).overflowY;
  return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
}

/**
 * Every scrollable ancestor strictly between `target` and `scroller`, nearest
 * first — the attributed scroll owners and the plain `overflow: auto` blocks
 * alike, because Chromium's wheel latching consults geometry, not our
 * attributes. Elements without vertical overflow are invisible here, exactly
 * as latching skips them.
 */
function wheelAncestorsBetween(
  target: EventTarget | null,
  scroller: HTMLElement,
  deltaY: number,
): WheelAncestor[] {
  const ancestors: WheelAncestor[] = [];
  let node: Element | null = target instanceof Element ? target : null;
  while (
    node instanceof HTMLElement &&
    node !== scroller &&
    scroller.contains(node)
  ) {
    if (consumesVerticalScroll(node) && scrollsVertically(node)) {
      const overscroll = getComputedStyle(node).overscrollBehaviorY;
      ancestors.push({
        canConsume: ownerConsumesWheel(node, deltaY),
        contained: overscroll === "contain" || overscroll === "none",
      });
    }
    node = node.parentElement;
  }
  return ancestors;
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
    // An inner attach already handled this event; reading geometry it just
    // mutated would double-scroll.
    if (wheelAlreadyConsumed(event)) return;
    // A zoom or horizontal-dominant wheel is nobody's scroll input.
    if (
      event.ctrlKey ||
      event.deltaY === 0 ||
      Math.abs(event.deltaX) > Math.abs(event.deltaY)
    ) {
      return;
    }
    const plan = wheelChainPlan({
      deltaY: event.deltaY,
      pinned: isPinned(),
      overflowing: consumesVerticalScroll(scroller),
      ancestors: wheelAncestorsBetween(event.target, scroller, event.deltaY),
    });
    if (plan.kind === "native") return;
    if (plan.kind === "plain") {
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
    // The chain died among the ancestors: the wheel is this scroller's input.
    markGesture();
    if (plan.releaseFollow) releaseFollow();
    if (plan.compensate) {
      // Their overscroll containment already swallowed the native chain, so
      // no double scroll can happen: deliver the movement the chain would
      // have. A non-contained ancestor instead lets the browser move this
      // scroller natively; the marked gesture makes that movement read as the
      // reader's own in upstream's scroll handler.
      markWheelConsumed(event);
      scroller.scrollBy({ top: event.deltaY });
    }
  };
  // A pan ends on input this scroller may never see: a drag released outside
  // it, a click in the composer, a wheel or key press elsewhere. The end
  // conditions therefore listen on the document — without a document-level
  // pointerup a drag released past the scroller's edge would leave the pan
  // state stuck, and every later hover over the scroller would act as a
  // phantom pan.
  const onDocumentPointerDown = (event: Event) => {
    if (event.target instanceof Node && scroller.contains(event.target)) return;
    panEnd(state);
  };
  const onDocumentPointerUp = () => panPointerUp(state);
  const onDocumentWheel = () => panEnd(state);
  const onDocumentKeyDown = () => panEnd(state);
  scroller.addEventListener("pointerdown", onPointerDown, { passive: true });
  scroller.addEventListener("pointermove", onPointerMove, { passive: true });
  scroller.addEventListener("pointerup", onPointerUp, { passive: true });
  scroller.addEventListener("wheel", onWheel, { passive: true });
  document.addEventListener("pointerdown", onDocumentPointerDown, {
    passive: true,
  });
  document.addEventListener("pointerup", onDocumentPointerUp, { passive: true });
  document.addEventListener("pointercancel", onDocumentPointerUp, { passive: true });
  document.addEventListener("wheel", onDocumentWheel, { passive: true });
  document.addEventListener("keydown", onDocumentKeyDown, { passive: true });
  return () => {
    scroller.removeEventListener("pointerdown", onPointerDown);
    scroller.removeEventListener("pointermove", onPointerMove);
    scroller.removeEventListener("pointerup", onPointerUp);
    scroller.removeEventListener("wheel", onWheel);
    document.removeEventListener("pointerdown", onDocumentPointerDown);
    document.removeEventListener("pointerup", onDocumentPointerUp);
    document.removeEventListener("pointercancel", onDocumentPointerUp);
    document.removeEventListener("wheel", onDocumentWheel);
    document.removeEventListener("keydown", onDocumentKeyDown);
  };
}
