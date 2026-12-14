/**
 * Fork feature: delegate rows unload when their viewer closes (90-fork/07 §2).
 *
 * The inline Task dock is the second delegate viewer besides the work-panel
 * tab. Collapsing it hands the row's fetched delegate rows back: the unload
 * action drops them unless the delegation still runs or another viewer still
 * shows it.
 */
import { useEffect, useRef } from "react";
import { useAppStore } from "../../stores/app-store";
import { registerOpenInlineDock } from "./unload";

export function useDelegateRowsUnloadOnCollapse(
  open: boolean,
  toolCallId: string | undefined,
): void {
  // While the dock is expanded it counts as an open viewer, so an unload
  // triggered elsewhere (a closing tab that shares the chain) keeps its rows.
  useEffect(() => {
    if (!open || !toolCallId) return;
    const sessionId = useAppStore.getState().activeSessionId;
    if (!sessionId) return;
    return registerOpenInlineDock(sessionId, toolCallId);
  }, [open, toolCallId]);
  const wasOpenRef = useRef(open);
  useEffect(() => {
    const was = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!was || open || !toolCallId) return;
    const state = useAppStore.getState();
    if (!state.activeSessionId) return;
    state.unloadDelegateRows(state.activeSessionId, [toolCallId]);
  }, [open, toolCallId]);
}
