/**
 * Fork feature: apply a frame batch of `message_update` and `tool_update`
 * events in one array pass so streaming delegates trigger at most one store
 * publication per frame instead of one per event.
 */
import type { AgentEventEnvelope, UiMessage } from "@pi-desktop/shared";
import { applyMessageUpdate } from "@pi-desktop/shared";
import { preservePlanHistory } from "../../lib/plan-history";
import { dedupeSessionMessages } from "../../lib/session-transcript";
import {
  getSessionMessageSnapshot,
  getSessionToolMessagePositions,
  registerSessionMessageAppend,
  registerSessionMessageReplacements,
} from "../../lib/session-transcript-updates";

/**
 * Apply a batch of `message_update` and `tool_update` envelopes onto `messages`.
 * Returns the exact `messages` reference when nothing changed.
 */
export function applyBatchedStreamEvents(
  messages: UiMessage[],
  envelopes: readonly AgentEventEnvelope[],
  capToolResult: (value: unknown) => { content: string; toolResult: unknown },
): UiMessage[] {
  if (envelopes.length === 0) return messages;
  let current = messages;
  let positions = getSessionMessageSnapshot(current).positions;
  let next: UiMessage[] | undefined;
  let changedIndices: number[] = [];
  let changedSet = new Set<number>();
  let deduped = false;
  const appended: UiMessage[] = [];
  const appendedPositions = new Map<string, number>();

  const ensureNext = () => {
    if (!next) next = current.slice();
    return next;
  };
  const markChanged = (index: number) => {
    if (!changedSet.has(index)) {
      changedSet.add(index);
      changedIndices.push(index);
    }
  };
  const flushReplacements = () => {
    if (next && changedIndices.length > 0) {
      current = registerSessionMessageReplacements(current, next, changedIndices);
      next = undefined;
      changedIndices = [];
      changedSet = new Set<number>();
    }
  };

  for (const envelope of envelopes) {
    const event = envelope.event;
    if (event.type === "message_update") {
      // Match upstream parity: only message_update dedupes duplicate rows;
      // tool_update-only batches preserve every physical row match.
      if (!deduped) {
        deduped = true;
        if (!getSessionMessageSnapshot(current).unique) {
          flushReplacements();
          current = dedupeSessionMessages(current);
          positions = getSessionMessageSnapshot(current).positions;
        }
      }
      const existingIndex = positions.get(event.message.id);
      if (existingIndex !== undefined) {
        const previous = next ? next[existingIndex] : current[existingIndex];
        const updated = preservePlanHistory(applyMessageUpdate(previous, event), previous);
        if (updated !== previous) {
          ensureNext()[existingIndex] = updated;
          markChanged(existingIndex);
        }
        continue;
      }
      const appendIndex = appendedPositions.get(event.message.id);
      if (appendIndex !== undefined) {
        const previous = appended[appendIndex];
        appended[appendIndex] = preservePlanHistory(
          applyMessageUpdate(previous, event),
          previous,
        );
        continue;
      }
      const created = applyMessageUpdate(undefined, event);
      appendedPositions.set(created.id, appended.length);
      appended.push(created);
      continue;
    }
    if (event.type === "tool_update") {
      if (event.partialResult === undefined) continue;
      const base = next ?? current;
      const indices = getSessionToolMessagePositions(current, event.toolCallId).filter(
        (index) => base[index].toolStatus === "running",
      );
      if (indices.length === 0) continue;
      const { content, toolResult } = capToolResult(event.partialResult);
      const target = ensureNext();
      for (const index of indices) {
        target[index] = { ...target[index], content, toolResult };
        markChanged(index);
      }
    }
  }

  flushReplacements();
  let result = current;
  for (const row of appended) {
    result = registerSessionMessageAppend(result, [...result, row]);
  }
  return result === messages ? messages : result;
}
