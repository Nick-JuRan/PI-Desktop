/**
 * Fork-owned tracking for scroll input that outlives its DOM events
 * (fork feature: sustained scroll pans).
 *
 * Chromium's middle-button autoscroll and a long scrollbar drag move the
 * scroller for seconds while emitting no further input events, so the
 * transcript's gesture window (`TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS`) cannot
 * attribute their scroll events to the user: while the content also streams,
 * every upward step is read as a layout clamp and the follow scroll yanks the
 * reader back to the bottom. While one of these pans is active, the scroll
 * handlers treat every scroll event as the user's own gesture, so an upward
 * pan releases follow mode instead of fighting it.
 */

export const MIDDLE_POINTER_BUTTON = 1;

/** Chromium enters sticky autoscroll when the middle press barely moves. */
export const STICKY_PAN_MOVEMENT_TOLERANCE_PX = 6;

export type PointerPanPhase =
  | { kind: "idle" }
  | { kind: "held"; button: number; startX: number; startY: number }
  | { kind: "sticky" };

export const IDLE_PAN: PointerPanPhase = Object.freeze({ kind: "idle" });

/**
 * A press on the scroller's own surface may start a pan: a scrollbar grab, a
 * selection drag, or a middle-button autoscroll. Any press also ends a sticky
 * pan, because the browser leaves autoscroll on the next click wherever it
 * lands.
 */
export function panOnPointerDown(
  onScrollSurface: boolean,
  button: number,
  x: number,
  y: number,
): PointerPanPhase {
  return onScrollSurface
    ? { kind: "held", button, startX: x, startY: y }
    : IDLE_PAN;
}

/**
 * Releasing a drag ends its pan. Releasing a middle press that barely moved is
 * how Chromium enters sticky autoscroll, which keeps scrolling after the
 * release until the next input ends it.
 */
export function panOnPointerUp(
  phase: PointerPanPhase,
  x: number,
  y: number,
): PointerPanPhase {
  if (phase.kind !== "held") return phase;
  const moved =
    Math.abs(x - phase.startX) > STICKY_PAN_MOVEMENT_TOLERANCE_PX ||
    Math.abs(y - phase.startY) > STICKY_PAN_MOVEMENT_TOLERANCE_PX;
  return phase.button === MIDDLE_POINTER_BUTTON && !moved
    ? { kind: "sticky" }
    : IDLE_PAN;
}

/** Wheel, touch, and key input re-attribute scrolling and end any pan. */
export function panOnOtherInput(): PointerPanPhase {
  return IDLE_PAN;
}

/** Scroll events arriving during one of these phases are the user's own. */
export function isPanScrolling(phase: PointerPanPhase): boolean {
  return phase.kind !== "idle";
}
