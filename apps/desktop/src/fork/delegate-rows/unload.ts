/**
 * Fork feature: delegate rows unload when their viewer closes (90-fork/07 §2).
 *
 * History pages are top-level only, so a delegation's rows enter the renderer
 * in exactly two ways: fetched on demand when a viewer opens
 * (`loadDelegateRows`), or streamed live while the delegation runs. Closing
 * the viewer undoes the first kind — the fetched rows leave the store and the
 * settled load keys are dropped, so the memory goes back to the
 * never-opened state and the next open re-reads on demand. Live rows of a
 * delegation that is still running are never touched: the stream is what the
 * runtime needs and what a reopened viewer shows without a gap.
 */
import type { UiMessage } from "@pi-desktop/shared";
import {
  collectDelegationStatuses,
  subagentOutcome,
} from "../../lib/subagent-topology";
import { isDelegationStartTool } from "../../lib/tool-display";
import { buildSubagentTranscript } from "../../lib/subagent-transcript";

/** `delegateRowLoads` keys are `sessionId NUL call NUL call …`. */
export const DELEGATE_LOAD_KEY_SEPARATOR = "\u0000";

/**
 * The tracked load keys an unload invalidates: same session, and at least one
 * of the key's calls is being unloaded. Dropping a settled key is what lets
 * the next open fetch again; dropping an in-flight key is what tells its
 * merge, which re-checks the map by identity, to abort.
 */
export function delegateLoadKeysToDrop(
  keys: Iterable<string>,
  sessionId: string,
  calls: ReadonlySet<string>,
): string[] {
  const dropped: string[] = [];
  for (const key of keys) {
    const parts = key.split(DELEGATE_LOAD_KEY_SEPARATOR);
    if (parts[0] !== sessionId) continue;
    if (parts.slice(1).some((call) => calls.has(call))) dropped.push(key);
  }
  return dropped;
}

/**
 * The Task calls under `callIds`, the ids themselves included: a nested
 * delegate's rows are parented by the nested call, so unloading a subtree
 * needs the closure over the loaded rows. Chains are shallow (bounded by the
 * fork's depth limit), so a fixed-point sweep is cheap.
 */
export function delegateCallClosure(
  messages: readonly UiMessage[],
  callIds: readonly string[],
): Set<string> {
  const closure = new Set(callIds.filter(Boolean));
  let grew = closure.size > 0;
  while (grew) {
    grew = false;
    for (const message of messages) {
      if (
        message.role !== "tool" ||
        !isDelegationStartTool(message.toolName) ||
        !message.toolCallId ||
        closure.has(message.toolCallId)
      ) {
        continue;
      }
      if (message.parentToolCallId && closure.has(message.parentToolCallId)) {
        closure.add(message.toolCallId);
        grew = true;
      }
    }
  }
  return closure;
}

/**
 * Inline `Task` docks that are expanded right now, per session. A dock is the
 * second delegate viewer besides the work-panel tab, and its open/closed state
 * lives in component state, so the collapse hook registers it here for the
 * unload action to consult.
 */
const openInlineDocks = new Map<string, Map<string, number>>();

/** Mark one inline dock open; the returned cleanup unregisters it. */
export function registerOpenInlineDock(sessionId: string, callId: string): () => void {
  const session = openInlineDocks.get(sessionId) ?? new Map<string, number>();
  openInlineDocks.set(sessionId, session);
  session.set(callId, (session.get(callId) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const count = session.get(callId) ?? 0;
    if (count <= 1) session.delete(callId);
    else session.set(callId, count - 1);
    if (session.size === 0) openInlineDocks.delete(sessionId);
  };
}

/** The calls whose inline dock is expanded right now. */
export function openInlineDockCalls(sessionId: string): ReadonlySet<string> {
  return new Set(openInlineDocks.get(sessionId)?.keys() ?? []);
}

/**
 * The calls of `closure` whose rows may actually leave. A call's rows must
 * stay while its delegation still runs (they keep streaming and a reopen must
 * not find a gap) or while another viewer still shows them (`pinnedCalls`:
 * the chains of the open subagent tabs plus the expanded inline docks). A
 * retained call also pins its ancestor Task calls: removing an ancestor's
 * rows would remove the retained call's own Task row and orphan its rows.
 */
export function removableDelegateCalls(
  messages: readonly UiMessage[],
  closure: ReadonlySet<string>,
  options: { parentRunning: boolean; pinnedCalls: ReadonlySet<string> },
): Set<string> {
  const statuses = collectDelegationStatuses(
    messages
      .filter((message) => message.role === "tool")
      .map((message) => ({ kind: "tool" as const, message })),
    { turnLive: options.parentRunning },
  );
  const retained = new Set<string>();
  const parentOf = new Map<string, string>();
  for (const message of messages) {
    if (
      message.role !== "tool" ||
      !message.toolCallId ||
      !isDelegationStartTool(message.toolName)
    ) {
      continue;
    }
    if (message.parentToolCallId) parentOf.set(message.toolCallId, message.parentToolCallId);
    if (!closure.has(message.toolCallId)) continue;
    if (
      options.pinnedCalls.has(message.toolCallId) ||
      subagentOutcome(message, statuses) === "running"
    ) {
      retained.add(message.toolCallId);
    }
  }
  for (const call of [...retained]) {
    let parent = parentOf.get(call);
    while (parent && closure.has(parent) && !retained.has(parent)) {
      retained.add(parent);
      parent = parentOf.get(parent);
    }
  }
  return new Set([...closure].filter((call) => !retained.has(call)));
}

/**
 * The union of every open subagent tab's chain calls: what the open tabs are
 * showing, resolved the same way each tab builds its turns, so a resumed
 * chain shared between two delegation ids stays pinned while either tab is
 * open.
 */
export function openSubagentTabCalls(
  messages: readonly UiMessage[],
  tabIds: readonly string[],
): Set<string> {
  const calls = new Set<string>();
  for (const tabId of tabIds) {
    if (!tabId.startsWith("subagent:")) continue;
    for (const call of delegationChainCallIds(messages, tabId.slice("subagent:".length))) {
      calls.add(call);
    }
  }
  return calls;
}

/**
 * The rows without the unloaded delegates' rows. Returns the input array
 * itself when nothing is removable, so callers can skip a state write.
 */
export function withoutDelegateRows(
  messages: UiMessage[],
  removableCalls: ReadonlySet<string>,
): UiMessage[] {
  if (removableCalls.size === 0) return messages;
  const next = messages.filter(
    (message) =>
      !(message.parentToolCallId && removableCalls.has(message.parentToolCallId)),
  );
  return next.length === messages.length ? messages : next;
}

/**
 * Every Task call id of one delegation's chain, resolved the same way the
 * viewer builds its turns, so a closing tab unloads exactly what opening it
 * loaded.
 */
export function delegationChainCallIds(
  messages: readonly UiMessage[],
  delegationId: string,
): string[] {
  const transcript = buildSubagentTranscript(messages, delegationId);
  if (!transcript) return [];
  return transcript.turns
    .map((turn) => turn.call.toolCallId)
    .filter((id): id is string => Boolean(id));
}
