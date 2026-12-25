import type {
  AgentEventEnvelope,
  SubagentDeliveryItem,
  UiMessage,
} from "@pi-desktop/shared";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import type { ContinuationCircuitBreaker } from "../runtime/background-continuations";

type RpcClient = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

export const FORK_MAX_CONSECUTIVE_AUTO_CONTINUATIONS = 30;
export const FORK_MAX_CONSECUTIVE_IDENTICAL_FAILURES = 3;
export const FORK_MAX_CONSECUTIVE_FAILURES = 5;
export const FORK_RAPID_LOOP_WINDOW_MS = 60_000;
export const FORK_MAX_CONTINUATIONS_PER_WINDOW = 8;

const ACK_BATCH_SIZE = 100;
const FORK_TASK_REPORT_NOTE =
  "Note: TaskReport is a system-delivered result envelope, not a callable tool. Never invoke TaskReport.";

export type ContinuationTripReason =
  | "identical_failures"
  | "consecutive_failures"
  | "rapid_loop"
  | "max_consecutive";

export interface ForkContinuationCircuitBreaker extends ContinuationCircuitBreaker {
  getTripReason(sessionId: string): ContinuationTripReason | undefined;
  isTripped(sessionId: string): boolean;
}

export type ForkContinuationCircuitBreakerOptions = {
  maxConsecutive?: number;
  maxIdenticalFailures?: number;
  maxConsecutiveFailures?: number;
  rapidLoopWindowMs?: number;
  maxContinuationsPerWindow?: number;
  now?: () => number;
};

type BreakerState = {
  consecutive: number;
  consecutiveFailures: number;
  lastFailureSig?: string;
  identicalFailures: number;
  recentTimestamps: number[];
  tripReason?: ContinuationTripReason;
};

/**
 * Fork circuit breaker extending upstream's contract with consecutive-failure
 * and sliding-window rapid-loop guards plus explicit trip-reason precedence:
 * `identical_failures` > `consecutive_failures` > `rapid_loop` > `max_consecutive`.
 */
export function createForkContinuationCircuitBreaker(
  options?: ForkContinuationCircuitBreakerOptions,
): ForkContinuationCircuitBreaker {
  const maxConsecutive = options?.maxConsecutive ?? FORK_MAX_CONSECUTIVE_AUTO_CONTINUATIONS;
  const maxIdenticalFailures =
    options?.maxIdenticalFailures ?? FORK_MAX_CONSECUTIVE_IDENTICAL_FAILURES;
  const maxConsecutiveFailures =
    options?.maxConsecutiveFailures ?? FORK_MAX_CONSECUTIVE_FAILURES;
  const rapidLoopWindowMs = options?.rapidLoopWindowMs ?? FORK_RAPID_LOOP_WINDOW_MS;
  const maxContinuationsPerWindow =
    options?.maxContinuationsPerWindow ?? FORK_MAX_CONTINUATIONS_PER_WINDOW;
  const now = options?.now ?? Date.now;
  const state = new Map<string, BreakerState>();

  return {
    canContinue(sessionId: string): boolean {
      const entry = state.get(sessionId);
      if (!entry) return true;
      return !entry.tripReason && entry.consecutive < maxConsecutive;
    },
    recordContinuation(sessionId: string, failureSignature?: string): boolean {
      const ts = now();
      const entry = state.get(sessionId) ?? {
        consecutive: 0,
        consecutiveFailures: 0,
        identicalFailures: 0,
        recentTimestamps: [],
      };
      entry.consecutive += 1;
      entry.recentTimestamps = entry.recentTimestamps.filter(
        (timestamp) => ts - timestamp < rapidLoopWindowMs,
      );
      entry.recentTimestamps.push(ts);

      if (failureSignature) {
        entry.consecutiveFailures += 1;
        if (entry.lastFailureSig === failureSignature) {
          entry.identicalFailures += 1;
        } else {
          entry.lastFailureSig = failureSignature;
          entry.identicalFailures = 1;
        }
      } else {
        entry.consecutiveFailures = 0;
        entry.lastFailureSig = undefined;
        entry.identicalFailures = 0;
      }

      if (!entry.tripReason) {
        if (entry.identicalFailures >= maxIdenticalFailures) {
          entry.tripReason = "identical_failures";
        } else if (entry.consecutiveFailures >= maxConsecutiveFailures) {
          entry.tripReason = "consecutive_failures";
        } else if (entry.recentTimestamps.length >= maxContinuationsPerWindow) {
          entry.tripReason = "rapid_loop";
        } else if (entry.consecutive >= maxConsecutive) {
          entry.tripReason = "max_consecutive";
        }
      }

      state.set(sessionId, entry);
      return !entry.tripReason;
    },
    recordUserPrompt(sessionId: string): void {
      state.delete(sessionId);
    },
    reset(sessionId: string): void {
      state.delete(sessionId);
    },
    getTripReason(sessionId: string): ContinuationTripReason | undefined {
      return state.get(sessionId)?.tripReason;
    },
    isTripped(sessionId: string): boolean {
      return Boolean(state.get(sessionId)?.tripReason);
    },
  };
}

/**
 * Shallow-clone an upstream `TaskReport` delivery envelope and append a note
 * warning the model never to invoke `TaskReport` as a callable tool. When
 * `options.turnId` is provided (paused recovery prepends), also scopes `id`
 * and `toolCallId` to that turn so a later batched retry cannot collide with
 * an earlier failed recovery row.
 */
export function withForkSubagentDeliveryNote(
  message: UiMessage,
  options?: { turnId?: string },
): UiMessage {
  let next: UiMessage = message;
  const turnId = options?.turnId?.trim();
  if (turnId) {
    const argsIds =
      message.toolArgs &&
      typeof message.toolArgs === "object" &&
      Array.isArray((message.toolArgs as { delegationIds?: unknown }).delegationIds)
        ? ((message.toolArgs as { delegationIds: unknown[] }).delegationIds[0])
        : undefined;
    const rawPrimary =
      typeof argsIds === "string" && argsIds.trim()
        ? argsIds.trim()
        : (message.toolCallId || message.id).replace(/^subagent-completion-/, "");
    const expectedPrefix = `${turnId}-`;
    const scopedPrimary = rawPrimary.startsWith(expectedPrefix)
      ? rawPrimary
      : `${expectedPrefix}${rawPrimary}`;
    const recoveryId = `subagent-completion-${scopedPrimary}`;
    if (next.id !== recoveryId || next.toolCallId !== recoveryId) {
      next = { ...next, id: recoveryId, toolCallId: recoveryId };
    }
  }
  const toolResult = next.toolResult;
  if (!toolResult || typeof toolResult !== "object" || Array.isArray(toolResult)) {
    return next;
  }
  const resultRecord = toolResult as { content?: unknown };
  if (!Array.isArray(resultRecord.content)) return next;
  const textIndex = resultRecord.content.findIndex(
    (block) =>
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (textIndex < 0) return next;
  const block = resultRecord.content[textIndex] as { type: "text"; text: string };
  if (block.text.includes(FORK_TASK_REPORT_NOTE)) return next;
  const nextContent = resultRecord.content.slice();
  const lines = block.text.split("\n");
  const lastLine = lines.at(-1)?.trim() ?? "";
  const updatedText =
    lines.length > 1 && lastLine.startsWith("{") && lastLine.endsWith("}")
      ? `${lines.slice(0, -1).join("\n")}\n\n${FORK_TASK_REPORT_NOTE}\n${lines.at(-1)}`
      : `${block.text}\n\n${FORK_TASK_REPORT_NOTE}`;
  nextContent[textIndex] = { ...block, text: updatedText };
  return {
    ...next,
    toolResult: {
      ...toolResult,
      content: nextContent,
    },
  };
}

export type ClaimedPausedDeliveries = {
  deliveries: SubagentDeliveryItem[];
  ids: string[];
  ack: () => Promise<string[]>;
  requeue: () => Promise<void>;
};

export interface ForkContinuationPauseManager {
  isPaused(sessionId: string): boolean;
  pauseOnCircuitBreak(sessionId: string, pendingIds: readonly string[]): Promise<"pause">;
  resumeOnUserPrompt(sessionId: string): boolean;
  claimPausedSubagentDeliveries(sessionId: string): Promise<ClaimedPausedDeliveries | null>;
  queuePendingAck(sessionId: string, ids: readonly string[]): void;
  clearSession(sessionId: string): void;
  dispose(): void;
}

function formatTemplate(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => String(params[key] ?? ""));
}

const REASON_LOCALE_KEYS: Record<ContinuationTripReason, string> = {
  identical_failures: "circuitBreakerPausedIdenticalFailures",
  consecutive_failures: "circuitBreakerPausedConsecutiveFailures",
  rapid_loop: "circuitBreakerPausedRapidLoop",
  max_consecutive: "circuitBreakerPausedMaxConsecutive",
};

/**
 * Holds pending background deliveries on circuit-breaker trip instead of
 * silently suppressing them, notifies the user via toast and a transcript-only
 * visible system row, and delivers held subagent reports on the next user turn.
 */
export function createForkContinuationPauseManager(deps: {
  getHost: () => RpcClient | null;
  getSidecar: () => RpcClient | null;
  sendToast: (message: string) => void;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  getLocale: () => string;
  log: (message: string, error: unknown) => void;
  circuitBreaker: ForkContinuationCircuitBreaker;
  onAckPending?: (sessionId: string, ids: readonly string[]) => void;
}): ForkContinuationPauseManager {
  const paused = new Map<string, { reason: ContinuationTripReason; pausedAt: number }>();

  const noticeFor = (reason: ContinuationTripReason, count: number): string => {
    const taskDock = catalogs[resolveLocale(deps.getLocale())].taskDock as Record<string, string>;
    const key = REASON_LOCALE_KEYS[reason];
    const template = taskDock[key] ?? taskDock.toastCircuitBreakerTripped ?? "";
    return formatTemplate(template, { count });
  };

  return {
    isPaused(sessionId: string): boolean {
      return paused.has(sessionId);
    },
    async pauseOnCircuitBreak(
      sessionId: string,
      pendingIds: readonly string[],
    ): Promise<"pause"> {
      if (paused.has(sessionId)) return "pause";
      const reason = deps.circuitBreaker.getTripReason(sessionId) ?? "max_consecutive";
      const pausedAt = Date.now();
      paused.set(sessionId, { reason, pausedAt });
      const notice = noticeFor(reason, pendingIds.length);
      try {
        deps.sendToast(notice);
      } catch (error) {
        deps.log("Failed to send circuit-breaker pause toast", error);
      }
      const message: UiMessage = {
        id: `circuit-breaker-paused-${sessionId}-${pausedAt}`,
        role: "system",
        content: notice,
        status: "complete",
        createdAt: new Date(pausedAt).toISOString(),
      };
      try {
        const host = deps.getHost();
        if (host) {
          await host.call("session.appendMessage", { sessionId, message });
          deps.emitAgentEvent({
            sessionId,
            ts: Date.now(),
            event: { type: "message_end", message },
          });
        }
      } catch (error) {
        deps.log("Failed to persist circuit-breaker pause notice", error);
      }
      return "pause";
    },
    resumeOnUserPrompt(sessionId: string): boolean {
      return paused.delete(sessionId);
    },
    async claimPausedSubagentDeliveries(
      sessionId: string,
    ): Promise<ClaimedPausedDeliveries | null> {
      const sidecar = deps.getSidecar();
      if (!sidecar) return null;
      try {
        const listed = await sidecar.call<{
          sessions?: Array<{ sessionId: string; ids: string[] }>;
        }>("agent.listPendingSubagentDeliveries", { sessionId });
        const ids = (listed?.sessions ?? [])
          .filter((entry) => entry.sessionId === sessionId)
          .flatMap((entry) => entry.ids);
        if (ids.length === 0) return null;
        const claimed = await sidecar.call<{ deliveries?: SubagentDeliveryItem[] }>(
          "agent.claimSubagentDeliveries",
          { sessionId, ids },
        );
        const deliveries = claimed?.deliveries ?? [];
        if (deliveries.length === 0) return null;
        const claimedIds = deliveries.map((item) => item.delegationId);
        const ackedIds = new Set<string>();
        let requeued = false;
        return {
          deliveries,
          ids: claimedIds,
          async ack(): Promise<string[]> {
            const pending = claimedIds.filter((id) => !ackedIds.has(id));
            for (let offset = 0; offset < pending.length; offset += ACK_BATCH_SIZE) {
              const chunk = pending.slice(offset, offset + ACK_BATCH_SIZE);
              try {
                const result = await sidecar.call<{ ok?: boolean; acknowledged?: unknown }>(
                  "agent.ackSubagentDeliveries",
                  { sessionId, ids: chunk },
                );
                if (result?.ok !== false && Array.isArray(result?.acknowledged)) {
                  const covered = new Set(
                    result.acknowledged.filter((id): id is string => typeof id === "string"),
                  );
                  for (const id of chunk) {
                    if (covered.has(id)) ackedIds.add(id);
                  }
                }
              } catch (error) {
                deps.log("Failed to acknowledge paused subagent deliveries", error);
              }
            }
            return claimedIds.filter((id) => !ackedIds.has(id));
          },
          async requeue() {
            if (requeued || ackedIds.size === claimedIds.length) return;
            requeued = true;
            const remaining = deliveries.filter((item) => !ackedIds.has(item.delegationId));
            if (remaining.length === 0) return;
            await sidecar.call("agent.requeueSubagentDeliveries", {
              sessionId,
              deliveries: remaining,
            });
          },
        };
      } catch (error) {
        deps.log("Failed to claim paused subagent deliveries", error);
        return null;
      }
    },
    queuePendingAck(sessionId: string, ids: readonly string[]): void {
      if (ids.length === 0) return;
      deps.onAckPending?.(sessionId, ids);
    },
    clearSession(sessionId: string): void {
      paused.delete(sessionId);
    },
    dispose(): void {
      paused.clear();
    },
  };
}
