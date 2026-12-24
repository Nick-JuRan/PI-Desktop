import type { SubagentDeliveryItem } from "@pi-desktop/shared";
import { describe, expect, it, vi } from "vitest";
import {
  formatBatchBarrierNote,
  normalizeSubagentDeliveryMode,
  SubagentBatchBarrier,
  withBatchDeliveryGuidance,
  withBatchDeliveryParam,
} from "./subagent-batch-barrier.js";
import {
  SubagentScheduler,
  type ScheduledDelegation,
} from "../subagent-scheduler.js";

function makeItem(id: string, agentName = "explorer"): SubagentDeliveryItem {
  return {
    delegationId: id,
    agentName,
    status: "completed",
    report: `Report ${id}`,
    turns: 1,
    toolCalls: 1,
    durationMs: 100,
    modelId: "test-model",
  };
}

function makeRecord(overrides: Partial<ScheduledDelegation> = {}): {
  record: ScheduledDelegation;
  resolveCompletion: () => void;
} {
  let resolveCompletion = () => {};
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  return {
    record: {
      delegationId: "del-1",
      taskTurnId: "turn-1",
      agentName: "explorer",
      modelId: "test-model",
      thinkingLevel: "off",
      status: "running",
      startedAt: 1000,
      completion,
      abort: vi.fn(),
      stopRequested: false,
      turns: 1,
      toolCalls: 1,
      reportDelivered: false,
      ...overrides,
    },
    resolveCompletion,
  };
}

describe("SubagentBatchBarrier", () => {
  it("normalizes delivery mode strictly to batch or immediate", () => {
    expect(normalizeSubagentDeliveryMode("batch")).toBe("batch");
    expect(normalizeSubagentDeliveryMode("immediate")).toBe("immediate");
    expect(normalizeSubagentDeliveryMode(undefined)).toBe("immediate");
    expect(normalizeSubagentDeliveryMode("BATCH")).toBe("immediate");
    expect(normalizeSubagentDeliveryMode(123)).toBe("immediate");
  });

  it("holds members until turn seals and all settle, preserving launch order", () => {
    const barrier = new SubagentBatchBarrier();
    barrier.registerMember("s1", "t1", "d1");
    barrier.registerMember("s1", "t1", "d2");
    barrier.registerMember("s1", "t1", "d3");
    // Duplicate registration is ignored.
    barrier.registerMember("s1", "t1", "d2");

    expect(barrier.hasPending("s1")).toBe(true);
    expect(barrier.heldCount("s1")).toBe(0);

    // d3 finishes before turn seal.
    expect(barrier.holdIfMember("s1", "d3", makeItem("d3"))).toEqual({ handled: true });
    expect(barrier.heldCount("s1")).toBe(1);
    expect(barrier.statusForDelegation("s1", "d3")).toEqual({
      settled: 1,
      total: 3,
      pending: 2,
      sealed: false,
    });
    expect(formatBatchBarrierNote(barrier.statusForDelegation("s1", "d3"))).toContain(
      "waiting for siblings (1/3 settled, turn active)",
    );

    // Turn seals while d1 and d2 are still running.
    expect(barrier.sealTurn("s1", "t1")).toEqual([]);
    // Late registration into a sealed group is ignored.
    barrier.registerMember("s1", "t1", "d4");
    expect(barrier.holdIfMember("s1", "d4", makeItem("d4"))).toEqual({ handled: false });

    // d1 settles; still waiting on d2.
    expect(barrier.holdIfMember("s1", "d1", makeItem("d1"))).toEqual({ handled: true });
    expect(barrier.statusForDelegation("s1", "d1")).toEqual({
      settled: 2,
      total: 3,
      pending: 1,
      sealed: true,
    });
    expect(formatBatchBarrierNote(barrier.statusForDelegation("s1", "d1"))).toContain(
      "waiting for siblings (2/3 settled)",
    );

    // d2 settles; flushes in launch order [d1, d2, d3].
    const flushed = barrier.holdIfMember("s1", "d2", makeItem("d2"));
    expect(flushed.handled).toBe(true);
    expect(flushed.ready?.map((item) => item.delegationId)).toEqual(["d1", "d2", "d3"]);
    expect(barrier.hasPending("s1")).toBe(false);
    expect(barrier.heldCount("s1")).toBe(0);
    expect(barrier.statusForDelegation("s1", "d1")).toBeNull();
  });

  it("flushes immediately on sealTurn when all members already settled before turn exit", () => {
    const barrier = new SubagentBatchBarrier();
    barrier.registerMember("s1", "t1", "d1");
    barrier.registerMember("s1", "t1", "d2");
    expect(barrier.holdIfMember("s1", "d2", makeItem("d2"))).toEqual({ handled: true });
    expect(barrier.holdIfMember("s1", "d1", makeItem("d1"))).toEqual({ handled: true });
    expect(barrier.statusForDelegation("s1", "d1")).toEqual({
      settled: 2,
      total: 2,
      pending: 0,
      sealed: false,
    });
    expect(formatBatchBarrierNote(barrier.statusForDelegation("s1", "d1"))).toContain(
      "waiting for turn to finish (2/2 settled)",
    );
    expect(barrier.sealTurn("s1", "t1").map((item) => item.delegationId)).toEqual(["d1", "d2"]);
  });

  it("releases remaining settled members when a blocked sibling is completed without delivery", () => {
    const barrier = new SubagentBatchBarrier();
    barrier.registerMember("s1", "t1", "d1");
    barrier.registerMember("s1", "t1", "d2");
    barrier.holdIfMember("s1", "d1", makeItem("d1"));
    barrier.sealTurn("s1", "t1");
    const ready = barrier.completeWithoutDelivery("s1", "d2");
    expect(ready.map((item) => item.delegationId)).toEqual(["d1"]);
    expect(barrier.hasPending("s1")).toBe(false);
  });

  it("isolates sessions and clears groups on suppressSession", () => {
    const barrier = new SubagentBatchBarrier();
    barrier.registerMember("s1", "t1", "a1");
    barrier.registerMember("s2", "t1", "b1");
    barrier.holdIfMember("s1", "a1", makeItem("a1"));
    barrier.holdIfMember("s2", "b1", makeItem("b1"));
    barrier.suppressSession("s1");
    expect(barrier.hasPending("s1")).toBe(false);
    expect(barrier.heldCount("s1")).toBe(0);
    expect(barrier.hasPending("s2")).toBe(true);
    expect(barrier.heldCount("s2")).toBe(1);
  });

  it("wraps Task schema and description only for root scope", () => {
    const baseProps = { agent: { type: "string" } };
    expect(withBatchDeliveryParam(baseProps, false)).toBe(baseProps);
    const rootProps = withBatchDeliveryParam(baseProps, true) as Record<string, unknown>;
    expect("delivery" in rootProps).toBe(true);

    const upstream = "Upstream Task description.";
    expect(withBatchDeliveryGuidance(upstream, false)).toBe(upstream);
    const rootDesc = withBatchDeliveryGuidance(upstream, true);
    expect(rootDesc.startsWith(upstream)).toBe(true);
    expect(rootDesc).toContain('delivery: "batch"');
  });
});

describe("SubagentScheduler batch barrier integration", () => {
  it("keeps immediate delegations untouched while holding batch delegations until seal and completion", () => {
    const onDeliveriesReady = vi.fn();
    const scheduler = new SubagentScheduler({ onDeliveriesReady });
    const delegations = scheduler.sessionDelegations("s1");

    const imm = makeRecord({ delegationId: "imm-1", taskTurnId: "t1" });
    const b1 = makeRecord({ delegationId: "b1", taskTurnId: "t1", deliveryMode: "batch" });
    const b2 = makeRecord({ delegationId: "b2", taskTurnId: "t1", deliveryMode: "batch" });
    delegations.set("imm-1", imm.record);
    delegations.set("b1", b1.record);
    delegations.set("b2", b2.record);
    scheduler.registerBatchMember("s1", "t1", "b1");
    scheduler.registerBatchMember("s1", "t1", "b2");

    // b2 finishes early: held by barrier, counts as outstanding, no wake yet.
    b2.record.status = "completed";
    b2.record.result = { status: "completed", report: "B2" };
    scheduler.recordSettled("s1", b2.record);
    expect(onDeliveriesReady).not.toHaveBeenCalled();
    expect(scheduler.outstandingDeliveryCount("s1")).toBe(1);
    expect(scheduler.hasActiveOrPending("s1")).toBe(true);
    expect(scheduler.claimDeliveries("s1")).toEqual([]);

    // Immediate delegation delivers right away.
    imm.record.status = "completed";
    imm.record.result = { status: "completed", report: "IMM" };
    scheduler.recordSettled("s1", imm.record);
    expect(onDeliveriesReady).toHaveBeenCalledTimes(1);
    expect(scheduler.claimDeliveries("s1").map((d) => d.delegationId)).toEqual(["imm-1"]);

    // Turn seals while b1 is still running.
    scheduler.sealBatchTurn("s1", "t1");
    expect(onDeliveriesReady).toHaveBeenCalledTimes(1);

    // b1 settles; both release together in launch order [b1, b2].
    b1.record.status = "completed";
    b1.record.result = { status: "completed", report: "B1" };
    scheduler.recordSettled("s1", b1.record);
    expect(onDeliveriesReady).toHaveBeenCalledTimes(2);
    expect(scheduler.claimDeliveries("s1").map((d) => d.delegationId)).toEqual(["b1", "b2"]);
  });

  it("releases settled batch sibling when the other batch member is stopped with suppressDelivery", async () => {
    const onDeliveriesReady = vi.fn();
    const scheduler = new SubagentScheduler({ onDeliveriesReady });
    const delegations = scheduler.sessionDelegations("s1");

    const b1 = makeRecord({ delegationId: "b1", taskTurnId: "t1", deliveryMode: "batch" });
    const b2 = makeRecord({ delegationId: "b2", taskTurnId: "t1", deliveryMode: "batch" });
    b2.record.abort = () => {
      b2.record.status = "stopped";
      b2.resolveCompletion();
    };
    delegations.set("b1", b1.record);
    delegations.set("b2", b2.record);
    scheduler.registerBatchMember("s1", "t1", "b1");
    scheduler.registerBatchMember("s1", "t1", "b2");

    b1.record.status = "completed";
    b1.record.result = { status: "completed", report: "B1" };
    scheduler.recordSettled("s1", b1.record);
    scheduler.sealBatchTurn("s1", "t1");
    expect(onDeliveriesReady).not.toHaveBeenCalled();

    await scheduler.stop("s1", ["b2"], { suppressDelivery: true });
    expect(onDeliveriesReady).toHaveBeenCalledTimes(1);
    expect(scheduler.claimDeliveries("s1").map((d) => d.delegationId)).toEqual(["b1"]);
  });

  it("suppresses held barrier items on Stop All and disposeSession", async () => {
    const onDeliveriesReady = vi.fn();
    const scheduler = new SubagentScheduler({ onDeliveriesReady });
    const delegations = scheduler.sessionDelegations("s1");

    const b1 = makeRecord({ delegationId: "b1", taskTurnId: "t1", deliveryMode: "batch" });
    delegations.set("b1", b1.record);
    scheduler.registerBatchMember("s1", "t1", "b1");
    b1.record.status = "completed";
    b1.record.result = { status: "completed", report: "B1" };
    scheduler.recordSettled("s1", b1.record);

    await scheduler.stop("s1", undefined, { suppressDelivery: true });
    scheduler.sealBatchTurn("s1", "t1");
    expect(onDeliveriesReady).not.toHaveBeenCalled();
    expect(scheduler.outstandingDeliveryCount("s1")).toBe(0);
    expect(scheduler.hasActiveOrPending("s1")).toBe(false);

    const b2 = makeRecord({ delegationId: "b2", taskTurnId: "t2", deliveryMode: "batch" });
    b2.record.abort = () => {
      b2.record.status = "aborted";
      b2.resolveCompletion();
    };
    delegations.set("b2", b2.record);
    scheduler.registerBatchMember("s1", "t2", "b2");
    const b3 = makeRecord({ delegationId: "b3", taskTurnId: "t2", deliveryMode: "batch" });
    delegations.set("b3", b3.record);
    scheduler.registerBatchMember("s1", "t2", "b3");
    b3.record.status = "completed";
    b3.record.result = { status: "completed", report: "B3" };
    scheduler.recordSettled("s1", b3.record);
    expect(scheduler.outstandingDeliveryCount("s1")).toBe(1);

    await scheduler.disposeSession("s1");
    expect(scheduler.outstandingDeliveryCount("s1")).toBe(0);
    expect(scheduler.hasActiveOrPending("s1")).toBe(false);
  });

  it("clears held barrier items on suppressPendingDeliveries", () => {
    const onDeliveriesReady = vi.fn();
    const scheduler = new SubagentScheduler({ onDeliveriesReady });
    const delegations = scheduler.sessionDelegations("s1");
    const b1 = makeRecord({ delegationId: "b1", taskTurnId: "t1", deliveryMode: "batch" });
    delegations.set("b1", b1.record);
    scheduler.registerBatchMember("s1", "t1", "b1");
    b1.record.status = "completed";
    b1.record.result = { status: "completed", report: "B1" };
    scheduler.recordSettled("s1", b1.record);

    scheduler.suppressPendingDeliveries("s1");
    scheduler.sealBatchTurn("s1", "t1");
    expect(onDeliveriesReady).not.toHaveBeenCalled();
    expect(scheduler.outstandingDeliveryCount("s1")).toBe(0);
    expect(scheduler.batchBarrierStatus("s1", "b1")).toBeNull();
  });

  it("isolates multiple turns in one session, holds non-suppressing stop reports, and handles suppressed/disposed/tombstone settlements", async () => {
    const barrier = new SubagentBatchBarrier();
    barrier.registerMember("s1", "t1", "a1");
    barrier.registerMember("s1", "t2", "b1");
    barrier.holdIfMember("s1", "a1", makeItem("a1"));
    expect(barrier.sealTurn("s1", "t1").map((i) => i.delegationId)).toEqual(["a1"]);
    expect(barrier.statusForDelegation("s1", "b1")).toEqual({
      settled: 0,
      total: 1,
      pending: 1,
      sealed: false,
    });
    barrier.suppressSession("s1");
    expect(barrier.statusForDelegation("s1", "b1")).toBeNull();
    expect(barrier.holdIfMember("s1", "b1", makeItem("b1"))).toEqual({ handled: false });

    const onDeliveriesReady = vi.fn();
    const scheduler = new SubagentScheduler({ onDeliveriesReady });
    const delegations = scheduler.sessionDelegations("s1");

    // Non-suppressing single stop holds the stopped report in the barrier until sibling finishes.
    const c1 = makeRecord({ delegationId: "c1", taskTurnId: "t3", deliveryMode: "batch" });
    const c2 = makeRecord({ delegationId: "c2", taskTurnId: "t3", deliveryMode: "batch" });
    c2.record.abort = () => {
      c2.record.status = "stopped";
      c2.resolveCompletion();
    };
    delegations.set("c1", c1.record);
    delegations.set("c2", c2.record);
    scheduler.registerBatchMember("s1", "t3", "c1");
    scheduler.registerBatchMember("s1", "t3", "c2");
    await scheduler.stop("s1", ["c2"], { suppressDelivery: false });
    c2.record.status = "stopped";
    scheduler.recordSettled("s1", c2.record);
    scheduler.sealBatchTurn("s1", "t3");
    expect(onDeliveriesReady).not.toHaveBeenCalled();
    c1.record.status = "completed";
    c1.record.result = { status: "completed", report: "C1" };
    scheduler.recordSettled("s1", c1.record);
    expect(scheduler.claimDeliveries("s1").map((d) => d.delegationId)).toEqual(["c1", "c2"]);

    // Suppressed recordSettled removes member and releases sealed sibling.
    const d1 = makeRecord({ delegationId: "d1", taskTurnId: "t4", deliveryMode: "batch" });
    const d2 = makeRecord({ delegationId: "d2", taskTurnId: "t4", deliveryMode: "batch", suppressDelivery: true });
    delegations.set("d1", d1.record);
    delegations.set("d2", d2.record);
    scheduler.registerBatchMember("s1", "t4", "d1");
    scheduler.registerBatchMember("s1", "t4", "d2");
    d1.record.status = "completed";
    d1.record.result = { status: "completed", report: "D1" };
    scheduler.recordSettled("s1", d1.record);
    scheduler.sealBatchTurn("s1", "t4");
    d2.record.status = "completed";
    scheduler.recordSettled("s1", d2.record);
    expect(scheduler.claimDeliveries("s1").map((d) => d.delegationId)).toEqual(["d1"]);

    // Tombstone / disposed settlement clears barrier entry without throwing or delivering.
    const e1 = makeRecord({ delegationId: "e1", taskTurnId: "t5", deliveryMode: "batch" });
    const e2 = makeRecord({ delegationId: "e2", taskTurnId: "t5", deliveryMode: "batch" });
    delegations.set("e1", e1.record);
    scheduler.registerBatchMember("s1", "t5", "e1");
    const disposing = scheduler.disposeSession("s1");
    e1.record.status = "aborted";
    e1.resolveCompletion();
    scheduler.recordSettled("s1", e1.record);
    await disposing;
    scheduler.registerBatchMember("s1", "t6", "e2");
    e2.record.status = "completed";
    scheduler.recordSettled("s1", e2.record);
    expect(scheduler.batchBarrierStatus("s1", "e1")).toBeNull();
    expect(scheduler.batchBarrierStatus("s1", "e2")).toBeNull();
    expect(scheduler.outstandingDeliveryCount("s1")).toBe(0);
  });
});
