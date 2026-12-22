/**
 * Fork-owned convergence and payload helpers for nested delegation.
 *
 * Everything required to let a delegating subagent converge on its direct
 * children without premature exit (and keep oversized host tool JSON compact
 * and TaskWait timeout guidance truthful) lives here so `subagent.ts` and
 * `runtime.ts` carry only minimal hooks.
 */

import type { ToolTokenUsage, UiMessage } from "@pi-desktop/shared";
import { taskMessageSnapshot } from "../delegation-message.js";

export const MAX_NESTED_CONVERGENCE_RESUMES = 8;
export const COMPACT_TOOL_JSON_THRESHOLD = 2048;

export type NestedChildConvergenceStep =
  | { kind: "resume"; prompt: string }
  | { kind: "fail"; error: { code: string; message: string } };

export type NestedChildSnapshot = {
  delegationId: string;
  agentName: string;
  status: string;
  reportDelivered: boolean;
  completion: Promise<void>;
  report?: string;
  heartbeat: string;
};

function isUndeliveredSettledChild(child: NestedChildSnapshot): boolean {
  return (
    child.status !== "running" &&
    !child.reportDelivered &&
    child.status !== "stopped" &&
    child.status !== "aborted"
  );
}

function isPendingChild(child: NestedChildSnapshot): boolean {
  return child.status === "running" || isUndeliveredSettledChild(child);
}

/**
 * Create the per-delegate idle hook that waits for direct children to settle,
 * marks delivered reports, and prompts the delegate to integrate them before
 * exiting. Bounded by `maxResumes` so a delegate that keeps spawning children
 * without converging fails explicitly with `SUBAGENT_UNFINISHED_CHILDREN`.
 */
export function createNestedChildConvergenceHook({
  getDirectChildren,
  markDelivered,
  formatResults,
  maxResumes = MAX_NESTED_CONVERGENCE_RESUMES,
}: {
  getDirectChildren: () => NestedChildSnapshot[];
  markDelivered: (delegationIds: ReadonlySet<string>) => void;
  formatResults: (
    results: Array<{ delegationId: string; agent: string; status: string; report: string }>,
  ) => { text: string; includedDelegationIds: Set<string> };
  maxResumes?: number;
}): (signal: AbortSignal) => Promise<NestedChildConvergenceStep | null> {
  let resumes = 0;
  return async (signal: AbortSignal): Promise<NestedChildConvergenceStep | null> => {
    const pending = getDirectChildren().filter(isPendingChild);
    if (pending.length === 0) return null;
    if (signal.aborted) return null;

    if (resumes >= maxResumes) {
      const descriptors = pending
        .map((child) => `${child.agentName}:${child.delegationId}(${child.status})`)
        .join(", ");
      return {
        kind: "fail",
        error: {
          code: "SUBAGENT_UNFINISHED_CHILDREN",
          message: `Subagent exited without converging ${pending.length} direct child delegation(s) after ${maxResumes} resume attempt(s): ${descriptors}.`,
        },
      };
    }

    resumes += 1;
    const running = pending.filter((child) => child.status === "running");
    if (running.length > 0) {
      if (signal.aborted) return null;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          Promise.all(running.map((child) => child.completion)),
          new Promise<void>((resolve) => {
            onAbort = () => resolve();
            signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
      if (signal.aborted) return null;
    }

    const after = getDirectChildren();
    const settled = after.filter(isUndeliveredSettledChild);
    const stillRunning = after.filter((child) => child.status === "running");
    if (settled.length === 0 && stillRunning.length === 0) return null;

    const formatted = formatResults(
      settled.map((child) => ({
        delegationId: child.delegationId,
        agent: child.agentName,
        status: child.status,
        report: child.report ?? `(${child.status} without a report)`,
      })),
    );
    markDelivered(formatted.includedDelegationIds);

    const parts = [
      "Your direct child subagent(s) finished while you were idle. Do not finish prematurely: integrate their reports below, complete any pending coordinator steps (e.g., recording/finishing shards or rounds, or running the next step), and then return your final report.",
      formatted.text,
      stillRunning.length > 0
        ? `Still running:\n${stillRunning.map((child) => child.heartbeat).join("\n")}`
        : "",
    ].filter((part) => part.trim());

    return { kind: "resume", prompt: parts.join("\n\n") };
  };
}

/**
 * Wrap upstream's `TaskWait` timeout note so nested scopes receive accurate
 * guidance while the root agent keeps upstream's exact wording.
 */
export function withNestedTaskWaitTimeoutNote(
  ownerDelegationId: string | undefined,
  upstreamNote: string,
  info: {
    timeoutSeconds: number;
    completedCount: number;
    totalCount: number;
    heartbeats: readonly string[];
  },
): string {
  if (!ownerDelegationId) return upstreamNote;
  return `Still running after ${info.timeoutSeconds}s: ${info.completedCount}/${info.totalCount} finished. Direct child subagents are still working — call TaskWait again to wait for their reports before advancing to a new step or returning your final report. Call TaskStop only to cancel.\n${info.heartbeats.join("\n")}`;
}

/**
 * Build the settled-row base message for a nested `Task` call, preserving the
 * live call id, start timestamp, duration, usage, status, and parent nesting
 * fields instead of overwriting them with a `tool_end` row summary.
 */
export function buildNestedTaskMessage(params: {
  toolCallId: string;
  toolName: string;
  args: unknown;
  startedAt: number;
  endedAt: number;
  result: unknown;
  isError?: boolean;
  toolUsage?: ToolTokenUsage;
  parentToolCallId?: string;
  nestedParentToolCallId?: string;
  agentName?: string;
}): UiMessage {
  const snapshot = taskMessageSnapshot({
    toolCallId: params.toolCallId,
    toolName: params.toolName,
    args: params.args,
    startedAt: params.startedAt,
    endedAt: params.endedAt,
    result: params.result,
    ...(params.toolUsage ? { toolUsage: params.toolUsage } : {}),
  });
  return {
    ...snapshot,
    ...(params.isError ? { isError: true, toolStatus: "error" } : {}),
    ...(params.parentToolCallId ? { parentToolCallId: params.parentToolCallId } : {}),
    ...(params.nestedParentToolCallId
      ? { nestedParentToolCallId: params.nestedParentToolCallId }
      : {}),
    ...(params.agentName ? { agentName: params.agentName } : {}),
  };
}

/**
 * Serialize host tool JSON compactly once it exceeds `COMPACT_TOOL_JSON_THRESHOLD`
 * so large structured responses do not waste context tokens on indentation.
 */
export function serializeHostToolContent(rawContent: unknown): string {
  if (typeof rawContent === "string") return rawContent;
  try {
    const compact = JSON.stringify(rawContent);
    if (compact === undefined) return "";
    if (compact.length > COMPACT_TOOL_JSON_THRESHOLD) return compact;
    return JSON.stringify(rawContent, null, 2);
  } catch (error) {
    if (error instanceof TypeError) return String(rawContent);
    throw error;
  }
}

export const TASKWAIT_DEFAULT_TIMEOUT_SECONDS = 600;
export const TASKWAIT_MAX_TIMEOUT_SECONDS = 900;
const MAX_TASKWAIT_RESULT_CHARS = 50_000;

/** Join delegation results into one bounded text block for nested subagent convergence. */
export function formatDelegationResults(
  results: Array<{ delegationId: string; agent: string; status: string; report: string }>,
  note?: string,
): { text: string; includedDelegationIds: Set<string> } {
  const parts: string[] = [];
  const includedDelegationIds = new Set<string>();
  let total = 0;
  let omitted = 0;
  for (const result of results) {
    const block = `## ${result.agent} (${result.delegationId}) — ${result.status}\n${result.report}`;
    if (total + block.length > MAX_TASKWAIT_RESULT_CHARS) {
      omitted += 1;
      continue;
    }
    parts.push(block);
    includedDelegationIds.add(result.delegationId);
    total += block.length + 2;
  }
  if (omitted > 0) {
    parts.push(
      `[${omitted} more result${omitted === 1 ? "" : "s"} omitted to protect this context; call TaskWait with their delegationIds to re-read one.]`,
    );
  }
  return {
    text: [note, ...parts].filter((part) => part?.trim()).join("\n\n"),
    includedDelegationIds,
  };
}
