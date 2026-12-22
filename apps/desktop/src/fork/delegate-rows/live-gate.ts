/**
 * Fork feature: live gating and body-row merging for subagent delegations.
 *
 * Unopened subagent viewers ingest only structural Type S rows (nested `Task`
 * skeleton calls) so the 3-level topology tree stays intact and clickable while
 * Type B body rows stay out of the renderer heap until a viewer opens.
 */
import type { AgentEventEnvelope, UiMessage } from "@pi-desktop/shared";
import type { SubagentRun } from "../../lib/assistant-turns";
import { registerSessionMessageRewrite } from "../../lib/session-transcript-updates";
import { isDelegationStartTool } from "../../lib/tool-display";
import { openInlineDockCalls, openSubagentTabCalls } from "./unload";

export type DelegateViewerState = {
  activeSessionId?: string | null;
  messages: readonly UiMessage[];
  retainedTranscripts?: Record<string, readonly UiMessage[] | undefined>;
  workPanelOpen?: boolean;
  workPanelTabs?: readonly { id: string }[];
  workPanelContexts?: Record<
    string,
    { open?: boolean; tabs?: readonly { id: string }[] } | undefined
  >;
};

const TRANSCRIPT_EVENT_TYPES = new Set([
  "message_start",
  "message_update",
  "message_end",
  "tool_start",
  "tool_update",
  "tool_end",
]);

const TERMINAL_TASK_STATUSES = new Set([
  "completed",
  "failed",
  "aborted",
  "timed_out",
  "stopped",
]);

const tabCallsCache = new WeakMap<
  readonly UiMessage[],
  { sig: string; calls: Set<string> }
>();

const callsNeedingHydration = new Map<string, Set<string>>();

/** Mark one delegate call as needing a disk hydration on its next viewer open. */
export function markDelegateCallNeedsHydration(
  sessionId: string,
  callId: string,
): void {
  if (!sessionId || !callId) return;
  let calls = callsNeedingHydration.get(sessionId);
  if (!calls) {
    calls = new Set<string>();
    callsNeedingHydration.set(sessionId, calls);
  }
  calls.add(callId);
}

/** Mark multiple delegate calls as needing a disk hydration on next open. */
export function markDelegateCallsNeedHydration(
  sessionId: string,
  callIds: Iterable<string>,
): void {
  for (const callId of callIds) {
    markDelegateCallNeedsHydration(sessionId, callId);
  }
}

/** Clear hydration markers once a disk read settles without being invalidated. */
export function clearDelegateCallsNeedHydration(
  sessionId: string,
  callIds: Iterable<string>,
): void {
  const calls = callsNeedingHydration.get(sessionId);
  if (!calls) return;
  for (const callId of callIds) {
    calls.delete(callId);
  }
  if (calls.size === 0) callsNeedingHydration.delete(sessionId);
}

/** Whether a delegate call was gated or unloaded and must re-read disk rows on open. */
export function delegateCallNeedsHydration(
  sessionId: string,
  callId: string,
): boolean {
  return callsNeedingHydration.get(sessionId)?.has(callId) ?? false;
}

/** Structural Type S row: a `Task` / `subagent` delegation start call. */
export function isStructuralDelegateRow(message: UiMessage): boolean {
  return message.role === "tool" && isDelegationStartTool(message.toolName);
}

function isTaskHandleResult(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return false;
  const record = details as { delegationId?: unknown; results?: unknown };
  return (
    typeof record.delegationId === "string" &&
    record.delegationId.length > 0 &&
    !Array.isArray(record.results) &&
    !("instructionId" in details)
  );
}

/** Whether a live agent event belongs to a Type S nested `Task` skeleton row. */
export function isStructuralDelegateEvent(
  envelope: AgentEventEnvelope,
  getToolStart?: (toolCallId: string) => { toolName?: string } | undefined,
): boolean {
  const { event } = envelope;
  if (event.type === "tool_start") {
    return isDelegationStartTool(event.toolName);
  }
  if (event.type === "tool_end") {
    return (
      isDelegationStartTool(getToolStart?.(event.toolCallId)?.toolName) ||
      isTaskHandleResult(event.result)
    );
  }
  if (event.type === "message_end") {
    return isStructuralDelegateRow(event.message);
  }
  return false;
}

/** Whether an open work-panel subagent tab or expanded inline dock displays `parentToolCallId`. */
export function isDelegateViewerOpen(
  state: DelegateViewerState,
  sessionId: string,
  parentToolCallId: string,
): boolean {
  if (!sessionId || !parentToolCallId) return false;
  if (openInlineDockCalls(sessionId).has(parentToolCallId)) return true;
  const isActive = sessionId === state.activeSessionId;
  const tabs = isActive
    ? state.workPanelOpen
      ? (state.workPanelTabs ?? [])
      : []
    : state.workPanelContexts?.[sessionId]?.open
      ? (state.workPanelContexts[sessionId]?.tabs ?? [])
      : [];
  const tabIds = tabs
    .filter((tab) => tab.id.startsWith("subagent:"))
    .map((tab) => tab.id);
  if (tabIds.length === 0) return false;
  const messages = isActive ? state.messages : state.retainedTranscripts?.[sessionId];
  if (!messages || messages.length === 0) return false;
  const sig = tabIds.join("\u0000");
  let cached = tabCallsCache.get(messages);
  if (!cached || cached.sig !== sig) {
    cached = { sig, calls: openSubagentTabCalls(messages, tabIds) };
    tabCallsCache.set(messages, cached);
  }
  return cached.calls.has(parentToolCallId);
}

/**
 * Decide whether a live envelope should be ingested into the renderer store.
 * Non-transcript events, top-level events, and Type S nested `Task` events
 * always pass; Type B delegate body events pass only while a viewer is open.
 */
export function shouldIngestLiveDelegateEvent(
  envelope: AgentEventEnvelope,
  state: DelegateViewerState,
  getToolStart?: (toolCallId: string) => { toolName?: string } | undefined,
): boolean {
  const { event } = envelope;
  if (!TRANSCRIPT_EVENT_TYPES.has(event.type)) return true;
  const ownerCallId =
    envelope.parentToolCallId ??
    (event.type === "message_end" ? event.message.parentToolCallId : undefined);
  if (!ownerCallId) return true;
  if (isStructuralDelegateEvent(envelope, getToolStart)) return true;
  if (isDelegateViewerOpen(state, envelope.sessionId, ownerCallId)) return true;
  markDelegateCallNeedsHydration(envelope.sessionId, ownerCallId);
  return false;
}

/** Whether at least one Type B body row for `callId` is currently loaded. */
export function hasLoadedDelegateBodyRows(
  messages: readonly UiMessage[],
  callId: string,
): boolean {
  return messages.some(
    (message) => message.parentToolCallId === callId && !isStructuralDelegateRow(message),
  );
}

/** Whether an inline delegate run has no Type B body items loaded yet. */
export function delegateBodyItemsMissing(delegate?: SubagentRun): boolean {
  return !delegate?.items.some(
    (item) => item.kind !== "tool" || !isDelegationStartTool(item.message.toolName),
  );
}

function taskDetailsStatus(message: UiMessage): string | undefined {
  if (!isStructuralDelegateRow(message)) return undefined;
  const result = message.toolResult;
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const status = (details as { status?: unknown }).status;
  return typeof status === "string" ? status : undefined;
}

function isInFlightRow(message: UiMessage): boolean {
  return (
    message.status === "streaming" ||
    message.toolStatus === "running" ||
    taskDetailsStatus(message) === "running"
  );
}

function isSettledTask(message: UiMessage): boolean {
  const status = taskDetailsStatus(message);
  return status !== undefined && TERMINAL_TASK_STATUSES.has(status);
}

function rowTimestamp(message: UiMessage): number {
  const value = Date.parse(message.toolCompletedAt || message.createdAt || "");
  return Number.isFinite(value) ? value : 0;
}

function pickNewerRow(existing: UiMessage, fetched: UiMessage): UiMessage {
  if (existing.status === "streaming") return existing;
  if (isStructuralDelegateRow(existing)) {
    if (isSettledTask(existing) && !isSettledTask(fetched)) return existing;
    if (isSettledTask(fetched) && !isSettledTask(existing)) return fetched;
  }
  if (existing.toolStatus === "running") return existing;
  if (!isInFlightRow(existing) && isInFlightRow(fetched)) return existing;
  if (isInFlightRow(existing) && !isInFlightRow(fetched)) return fetched;
  if (rowTimestamp(existing) > rowTimestamp(fetched)) return existing;
  return fetched;
}

/**
 * Merge disk-fetched delegate rows ahead of any strictly-live rows for the same
 * owner while keeping Type S rows, top-level positions, and newer live copies
 * intact with zero duplicate ids.
 */
export function mergeFetchedDelegateRows(
  currentMessages: UiMessage[],
  fetchedRows: UiMessage[],
): UiMessage[] {
  if (fetchedRows.length === 0) return currentMessages;

  // Dedupe disk rows keeping the last occurrence (matches host-core semantics).
  const lastFetchedIndexById = new Map<string, number>();
  for (let index = 0; index < fetchedRows.length; index++) {
    lastFetchedIndexById.set(fetchedRows[index].id, index);
  }
  const fetchedById = new Map<string, UiMessage>();
  const fetchedByOwner = new Map<string, UiMessage[]>();
  const orphanFetchedById = new Map<string, UiMessage>();
  for (let index = 0; index < fetchedRows.length; index++) {
    const row = fetchedRows[index];
    if (lastFetchedIndexById.get(row.id) !== index) continue;
    fetchedById.set(row.id, row);
    if (row.parentToolCallId) {
      const group = fetchedByOwner.get(row.parentToolCallId);
      if (group) group.push(row);
      else fetchedByOwner.set(row.parentToolCallId, [row]);
    } else {
      orphanFetchedById.set(row.id, row);
    }
  }

  const existingById = new Map(currentMessages.map((message) => [message.id, message]));
  const result: UiMessage[] = [];
  const usedIds = new Set<string>();
  const emittedOwners = new Set<string>();

  const emitOwnerRows = (owner: string) => {
    const group = fetchedByOwner.get(owner);
    if (!group) return;
    emittedOwners.add(owner);
    for (const fetched of group) {
      if (usedIds.has(fetched.id)) continue;
      const existing = existingById.get(fetched.id);
      result.push(existing ? pickNewerRow(existing, fetched) : fetched);
      usedIds.add(fetched.id);
    }
  };

  for (const message of currentMessages) {
    const owner = message.parentToolCallId;
    if (owner && fetchedByOwner.has(owner)) {
      if (!emittedOwners.has(owner)) emitOwnerRows(owner);
      if (!fetchedById.has(message.id) && !usedIds.has(message.id)) {
        result.push(message);
        usedIds.add(message.id);
      }
      continue;
    }
    if (fetchedById.has(message.id)) {
      if (!usedIds.has(message.id)) {
        result.push(pickNewerRow(message, fetchedById.get(message.id)!));
        usedIds.add(message.id);
      }
      continue;
    }
    if (!usedIds.has(message.id)) {
      result.push(message);
      usedIds.add(message.id);
    }
  }

  for (const [owner, group] of fetchedByOwner) {
    if (emittedOwners.has(owner)) continue;
    emittedOwners.add(owner);
    const resolved: UiMessage[] = [];
    for (const fetched of group) {
      if (usedIds.has(fetched.id)) continue;
      const existing = existingById.get(fetched.id);
      resolved.push(existing ? pickNewerRow(existing, fetched) : fetched);
      usedIds.add(fetched.id);
    }
    if (resolved.length === 0) continue;
    const ownerTaskIndex = result.findIndex(
      (message) => message.toolCallId === owner && isStructuralDelegateRow(message),
    );
    const hasLaterDelegateRow =
      ownerTaskIndex >= 0 &&
      result.slice(ownerTaskIndex + 1).some((message) => Boolean(message.parentToolCallId));
    if (hasLaterDelegateRow) {
      result.splice(ownerTaskIndex + 1, 0, ...resolved);
    } else {
      result.push(...resolved);
    }
  }
  for (const [id, fetched] of orphanFetchedById) {
    if (usedIds.has(id)) continue;
    const existing = existingById.get(id);
    result.push(existing ? pickNewerRow(existing, fetched) : fetched);
    usedIds.add(id);
  }

  const unchanged =
    result.length === currentMessages.length &&
    result.every((message, index) => message === currentMessages[index]);
  return unchanged ? currentMessages : registerSessionMessageRewrite(currentMessages, result);
}
