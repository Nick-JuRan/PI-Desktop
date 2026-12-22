/**
 * Fork feature: one shared 1-second wall-clock interval across all live rows
 * (delegation cards and activity groups) instead of one `setInterval` per row.
 */
import { useSyncExternalStore } from "react";

let timer: ReturnType<typeof globalThis.setInterval> | null = null;
let now = Date.now();
const listeners = new Set<() => void>();

const noopSubscribe = () => () => {};
const getDisabledSnapshot = () => 0;
const getEnabledSnapshot = () => (timer === null ? 0 : now);

function tick() {
  now = Date.now();
  for (const listener of listeners) {
    listener();
  }
}

/** Subscribe a listener to the shared 1-second clock; starts on 0 -> 1, stops on 1 -> 0. */
export function subscribeSharedSecondClock(listener: () => void): () => void {
  if (listeners.size === 0) {
    now = Date.now();
    timer = globalThis.setInterval(tick, 1000);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      globalThis.clearInterval(timer);
      timer = null;
    }
  };
}

/**
 * Subscribe to the shared 1-second tick while `enabled` is true.
 * Returns 0 while disabled so inactive rows never start or wake the timer.
 */
export function useSharedSecondTick(enabled: boolean): number {
  return useSyncExternalStore(
    enabled ? subscribeSharedSecondClock : noopSubscribe,
    enabled ? getEnabledSnapshot : getDisabledSnapshot,
    getDisabledSnapshot,
  );
}

/** Internal inspection hook for unit tests. */
export function _getSharedClockStateForTest(): {
  listenerCount: number;
  timerActive: boolean;
  snapshot: number;
} {
  return {
    listenerCount: listeners.size,
    timerActive: timer !== null,
    snapshot: getEnabledSnapshot(),
  };
}
