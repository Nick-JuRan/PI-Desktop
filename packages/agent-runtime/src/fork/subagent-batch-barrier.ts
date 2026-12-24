import type { SubagentDeliveryItem } from "@pi-desktop/shared";
import { Type } from "typebox";

export type SubagentDeliveryMode = "immediate" | "batch";

export function normalizeSubagentDeliveryMode(value: unknown): SubagentDeliveryMode {
  return value === "batch" ? "batch" : "immediate";
}

export type SubagentBatchBarrierStatus = {
  settled: number;
  total: number;
  pending: number;
  sealed: boolean;
};

type BarrierGroup = {
  turnId: string;
  sealed: boolean;
  memberOrder: string[];
  activeMemberIds: Set<string>;
  settledItems: Map<string, SubagentDeliveryItem>;
};

const BATCH_DELIVERY_PARAM_DESCRIPTION =
  "Delivery timing for root subagents started in this turn. 'immediate' (default) delivers each settled report automatically when idle; 'batch' holds all 'batch' reports from this turn until the turn ends and every member settles, then delivers them together in launch order.";

const BATCH_DELIVERY_GUIDANCE =
  "Optional `delivery: \"batch\"` (root Task only) holds this task's report until this turn finishes and all `delivery: \"batch\"` tasks from this turn settle, then delivers them together in launch order. Omit or pass `\"immediate\"` for default immediate delivery.";

/**
 * Pure barrier state machine holding `delivery: "batch"` subagent reports per
 * `(sessionId, turnId)` until the turn seals and every member settles.
 */
export class SubagentBatchBarrier {
  private readonly sessions = new Map<string, Map<string, BarrierGroup>>();
  private readonly delegationToTurn = new Map<string, Map<string, string>>();

  registerMember(sessionId: string, turnId: string, delegationId: string): void {
    if (!sessionId || !turnId || !delegationId) return;
    const index = this.delegationToTurn.get(sessionId);
    if (index?.has(delegationId)) return;

    let sessionGroups = this.sessions.get(sessionId);
    let group = sessionGroups?.get(turnId);
    if (group?.sealed) return;

    if (!sessionGroups) {
      sessionGroups = new Map<string, BarrierGroup>();
      this.sessions.set(sessionId, sessionGroups);
    }
    if (!group) {
      group = {
        turnId,
        sealed: false,
        memberOrder: [],
        activeMemberIds: new Set<string>(),
        settledItems: new Map<string, SubagentDeliveryItem>(),
      };
      sessionGroups.set(turnId, group);
    }

    group.memberOrder.push(delegationId);
    group.activeMemberIds.add(delegationId);

    const sessionIndex = index ?? new Map<string, string>();
    sessionIndex.set(delegationId, turnId);
    if (!index) this.delegationToTurn.set(sessionId, sessionIndex);
  }

  holdIfMember(
    sessionId: string,
    delegationId: string,
    item: SubagentDeliveryItem,
  ): { handled: boolean; ready?: SubagentDeliveryItem[] } {
    const turnId = this.delegationToTurn.get(sessionId)?.get(delegationId);
    if (!turnId) return { handled: false };
    const group = this.sessions.get(sessionId)?.get(turnId);
    if (!group) {
      this.removeIndexEntry(sessionId, delegationId);
      return { handled: false };
    }
    group.settledItems.set(delegationId, item);
    group.activeMemberIds.delete(delegationId);
    if (group.sealed && group.activeMemberIds.size === 0) {
      return { handled: true, ready: this.flushGroup(sessionId, group) };
    }
    return { handled: true };
  }

  completeWithoutDelivery(sessionId: string, delegationId: string): SubagentDeliveryItem[] {
    const turnId = this.delegationToTurn.get(sessionId)?.get(delegationId);
    if (!turnId) return [];
    this.removeIndexEntry(sessionId, delegationId);
    const group = this.sessions.get(sessionId)?.get(turnId);
    if (!group) return [];
    group.activeMemberIds.delete(delegationId);
    group.settledItems.delete(delegationId);
    if (group.sealed && group.activeMemberIds.size === 0) {
      return this.flushGroup(sessionId, group);
    }
    return [];
  }

  sealTurn(sessionId: string, turnId: string): SubagentDeliveryItem[] {
    const group = this.sessions.get(sessionId)?.get(turnId);
    if (!group) return [];
    group.sealed = true;
    if (group.activeMemberIds.size === 0) {
      return this.flushGroup(sessionId, group);
    }
    return [];
  }

  suppressSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.delegationToTurn.delete(sessionId);
  }

  heldCount(sessionId: string): number {
    const sessionGroups = this.sessions.get(sessionId);
    if (!sessionGroups) return 0;
    let total = 0;
    for (const group of sessionGroups.values()) {
      total += group.settledItems.size;
    }
    return total;
  }

  hasPending(sessionId: string): boolean {
    const sessionGroups = this.sessions.get(sessionId);
    if (!sessionGroups) return false;
    for (const group of sessionGroups.values()) {
      if (group.settledItems.size > 0 || group.activeMemberIds.size > 0) return true;
    }
    return false;
  }

  statusForDelegation(
    sessionId: string,
    delegationId: string,
  ): SubagentBatchBarrierStatus | null {
    const turnId = this.delegationToTurn.get(sessionId)?.get(delegationId);
    if (!turnId) return null;
    const group = this.sessions.get(sessionId)?.get(turnId);
    if (!group) return null;
    const settled = group.settledItems.size;
    const pending = group.activeMemberIds.size;
    return {
      settled,
      total: settled + pending,
      pending,
      sealed: group.sealed,
    };
  }

  private removeIndexEntry(sessionId: string, delegationId: string): void {
    const index = this.delegationToTurn.get(sessionId);
    if (!index) return;
    index.delete(delegationId);
    if (index.size === 0) this.delegationToTurn.delete(sessionId);
  }

  private flushGroup(sessionId: string, group: BarrierGroup): SubagentDeliveryItem[] {
    const ordered: SubagentDeliveryItem[] = [];
    for (const id of group.memberOrder) {
      const item = group.settledItems.get(id);
      if (item) ordered.push(item);
      this.removeIndexEntry(sessionId, id);
    }
    const sessionGroups = this.sessions.get(sessionId);
    if (sessionGroups) {
      sessionGroups.delete(group.turnId);
      if (sessionGroups.size === 0) this.sessions.delete(sessionId);
    }
    return ordered;
  }
}

type SchemaProps = Parameters<typeof Type.Object>[0];

export function withBatchDeliveryParam<T extends SchemaProps>(
  schemaProperties: T,
  isRoot: boolean,
): T {
  if (!isRoot) return schemaProperties;
  return {
    ...schemaProperties,
    delivery: Type.Optional(
      Type.Union([Type.Literal("immediate"), Type.Literal("batch")], {
        description: BATCH_DELIVERY_PARAM_DESCRIPTION,
      }),
    ),
  };
}

export function withBatchDeliveryGuidance(description: string, isRoot: boolean): string {
  if (!isRoot) return description;
  return `${description}\n\n${BATCH_DELIVERY_GUIDANCE}`;
}

export function formatBatchBarrierNote(status: SubagentBatchBarrierStatus | null): string {
  if (!status) return "";
  if (status.pending > 0) {
    const turnNote = status.sealed ? "" : ", turn active";
    return ` [batch barrier: waiting for siblings (${status.settled}/${status.total} settled${turnNote})]`;
  }
  if (!status.sealed) {
    return ` [batch barrier: waiting for turn to finish (${status.settled}/${status.total} settled)]`;
  }
  return "";
}
