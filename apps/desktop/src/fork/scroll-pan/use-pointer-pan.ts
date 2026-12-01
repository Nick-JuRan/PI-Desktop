/**
 * Attaches the sustained-pan tracking of `pointer-pan.ts` to one scroll
 * container (fork feature: sustained scroll pans).
 *
 * Listens independently of the upstream gesture listeners, so an upstream
 * scroll hook only needs two one-line hooks: creating this tracker next to its
 * refs and reading it where a scroll event asks whether the user is scrolling.
 */
import { useCallback, useEffect, useRef, type RefObject } from "react";
import { readScrollInputContext } from "../../lib/scroll-input";
import { isScrollGestureInput } from "../../lib/transcript-scroll";
import {
  IDLE_PAN,
  isPanScrolling,
  panOnOtherInput,
  panOnPointerDown,
  panOnPointerUp,
  type PointerPanPhase,
} from "./pointer-pan";

/** Returns a reader the scroll handler calls per event; never re-renders. */
export function usePointerPanGesture(
  scrollRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>,
): () => boolean {
  const phaseRef = useRef<PointerPanPhase>(IDLE_PAN);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onPointerDown = (event: PointerEvent) => {
      const context = readScrollInputContext(event, el, contentRef.current);
      phaseRef.current = panOnPointerDown(
        isScrollGestureInput("pointerdown", context),
        event.button,
        event.clientX,
        event.clientY,
      );
    };
    // A pan's release can land outside the scroller (a scrollbar drag ends
    // wherever the pointer is), so the end of a pan listens on the window.
    const onPointerUp = (event: PointerEvent) => {
      phaseRef.current = panOnPointerUp(
        phaseRef.current,
        event.clientX,
        event.clientY,
      );
    };
    const onPointerCancel = () => {
      phaseRef.current = IDLE_PAN;
    };
    const onOtherInput = () => {
      phaseRef.current = panOnOtherInput();
    };
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    el.addEventListener("wheel", onOtherInput, { passive: true });
    el.addEventListener("touchstart", onOtherInput, { passive: true });
    el.addEventListener("keydown", onOtherInput, { passive: true });
    window.addEventListener("pointerup", onPointerUp, { passive: true });
    window.addEventListener("pointercancel", onPointerCancel, {
      passive: true,
    });
    return () => {
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("wheel", onOtherInput);
      el.removeEventListener("touchstart", onOtherInput);
      el.removeEventListener("keydown", onOtherInput);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      phaseRef.current = IDLE_PAN;
    };
  }, [contentRef, scrollRef]);
  return useCallback(() => isPanScrolling(phaseRef.current), []);
}
