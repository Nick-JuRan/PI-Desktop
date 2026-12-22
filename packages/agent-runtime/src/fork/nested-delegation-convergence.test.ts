import { describe, expect, it, vi } from "vitest";
import {
  COMPACT_TOOL_JSON_THRESHOLD,
  MAX_NESTED_CONVERGENCE_RESUMES,
  buildNestedTaskMessage,
  createNestedChildConvergenceHook,
  serializeHostToolContent,
  withNestedTaskWaitTimeoutNote,
  type NestedChildSnapshot,
} from "./nested-delegation-convergence.js";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function formatSimple(
  results: Array<{ delegationId: string; agent: string; status: string; report: string }>,
): { text: string; includedDelegationIds: Set<string> } {
  const includedDelegationIds = new Set<string>();
  const text = results
    .map((entry) => {
      includedDelegationIds.add(entry.delegationId);
      return `## ${entry.agent} (${entry.delegationId}) — ${entry.status}\n${entry.report}`;
    })
    .join("\n\n");
  return { text, includedDelegationIds };
}

function makeSnapshot(overrides: Partial<NestedChildSnapshot> = {}): NestedChildSnapshot {
  return {
    delegationId: "child-1",
    agentName: "explorer",
    status: "completed",
    reportDelivered: false,
    completion: Promise.resolve(),
    report: "Done.",
    heartbeat: "explorer (child-1), running, 1s",
    ...overrides,
  };
}

describe("createNestedChildConvergenceHook", () => {
  it("returns null when there are no direct children", async () => {
    const markDelivered = vi.fn();
    const hook = createNestedChildConvergenceHook({
      getDirectChildren: () => [],
      markDelivered,
      formatResults: formatSimple,
    });

    const step = await hook(new AbortController().signal);
    expect(step).toBeNull();
    expect(markDelivered).not.toHaveBeenCalled();
  });

  it("awaits a running child, marks it delivered, and resumes with its report", async () => {
    const completion = createDeferred<void>();
    const child = makeSnapshot({
      status: "running",
      completion: completion.promise,
      report: undefined,
    });
    const delivered: string[] = [];
    const hook = createNestedChildConvergenceHook({
      getDirectChildren: () => [child],
      markDelivered: (ids) => {
        for (const id of ids) {
          delivered.push(id);
          if (id === child.delegationId) child.reportDelivered = true;
        }
      },
      formatResults: formatSimple,
    });

    let settled = false;
    const stepPromise = hook(new AbortController().signal).then((res) => {
      settled = true;
      return res;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    child.status = "completed";
    child.report = "Child completed work.";
    completion.resolve();

    const step = await stepPromise;
    expect(step?.kind).toBe("resume");
    if (step?.kind === "resume") {
      expect(step.prompt).toContain("Child completed work.");
      expect(step.prompt).toContain("explorer (child-1)");
    }
    expect(delivered).toEqual(["child-1"]);

    // Subsequent idle check sees no pending children and exits cleanly.
    expect(await hook(new AbortController().signal)).toBeNull();
  });

  it("delivers an already-settled undelivered child immediately without waiting", async () => {
    const neverResolves = new Promise<void>(() => {});
    const child = makeSnapshot({
      delegationId: "child-done",
      status: "completed",
      report: "Immediate report.",
      completion: neverResolves,
    });
    const delivered = new Set<string>();
    const hook = createNestedChildConvergenceHook({
      getDirectChildren: () => [child],
      markDelivered: (ids) => {
        for (const id of ids) delivered.add(id);
        child.reportDelivered = true;
      },
      formatResults: formatSimple,
    });

    const step = await hook(new AbortController().signal);
    expect(step?.kind).toBe("resume");
    if (step?.kind === "resume") {
      expect(step.prompt).toContain("Immediate report.");
    }
    expect([...delivered]).toEqual(["child-done"]);
  });

  it("uses fallback text when a settled child has no report", async () => {
    const child = makeSnapshot({
      delegationId: "child-failed",
      status: "failed",
      report: undefined,
    });
    const hook = createNestedChildConvergenceHook({
      getDirectChildren: () => [child],
      markDelivered: () => {
        child.reportDelivered = true;
      },
      formatResults: formatSimple,
    });

    const step = await hook(new AbortController().signal);
    expect(step?.kind).toBe("resume");
    if (step?.kind === "resume") {
      expect(step.prompt).toContain("(failed without a report)");
    }
  });

  it("only marks delegation ids returned in includedDelegationIds", async () => {
    const first = makeSnapshot({ delegationId: "child-1", report: "One." });
    const second = makeSnapshot({ delegationId: "child-2", report: "Two." });
    const delivered = new Set<string>();
    const hook = createNestedChildConvergenceHook({
      getDirectChildren: () => [first, second],
      markDelivered: (ids) => {
        for (const id of ids) delivered.add(id);
      },
      formatResults: (results) => ({
        text: results[0]?.report ?? "",
        includedDelegationIds: new Set(["child-1"]),
      }),
    });

    await hook(new AbortController().signal);
    expect([...delivered]).toEqual(["child-1"]);
  });

  it("skips stopped and aborted children", async () => {
    const hook = createNestedChildConvergenceHook({
      getDirectChildren: () => [
        makeSnapshot({ delegationId: "c-stopped", status: "stopped", reportDelivered: false }),
        makeSnapshot({ delegationId: "c-aborted", status: "aborted", reportDelivered: false }),
        makeSnapshot({ delegationId: "c-delivered", status: "completed", reportDelivered: true }),
      ],
      markDelivered: vi.fn(),
      formatResults: formatSimple,
    });

    expect(await hook(new AbortController().signal)).toBeNull();
  });

  it("cleans up the abort listener and returns null when aborted while waiting", async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const pendingCompletion = new Promise<void>(() => {});
    const hook = createNestedChildConvergenceHook({
      getDirectChildren: () => [
        makeSnapshot({ status: "running", completion: pendingCompletion }),
      ],
      markDelivered: vi.fn(),
      formatResults: formatSimple,
    });

    const stepPromise = hook(controller.signal);
    await Promise.resolve();
    expect(addSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });

    controller.abort();
    expect(await stepPromise).toBeNull();
    expect(removeSpy).toHaveBeenCalledWith("abort", addSpy.mock.calls[0]?.[1]);
  });

  it("also removes the abort listener when children settle before abort", async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const completion = createDeferred<void>();
    const child = makeSnapshot({ status: "running", completion: completion.promise });
    const hook = createNestedChildConvergenceHook({
      getDirectChildren: () => [child],
      markDelivered: () => {
        child.reportDelivered = true;
      },
      formatResults: formatSimple,
    });

    const stepPromise = hook(controller.signal);
    await Promise.resolve();
    child.status = "completed";
    child.report = "Settled cleanly.";
    completion.resolve();

    const step = await stepPromise;
    expect(step?.kind).toBe("resume");
    expect(removeSpy).toHaveBeenCalledWith("abort", addSpy.mock.calls[0]?.[1]);
  });

  it("fails with SUBAGENT_UNFINISHED_CHILDREN once maxResumes is exhausted", async () => {
    const child = makeSnapshot({
      delegationId: "child-loop",
      agentName: "worker",
      status: "completed",
      report: "Unconsumed.",
    });
    const hook = createNestedChildConvergenceHook({
      getDirectChildren: () => [child],
      // Simulate a parent that keeps failing to consume/finish convergence.
      markDelivered: () => {},
      formatResults: formatSimple,
      maxResumes: 2,
    });

    expect((await hook(new AbortController().signal))?.kind).toBe("resume");
    expect((await hook(new AbortController().signal))?.kind).toBe("resume");
    const finalStep = await hook(new AbortController().signal);
    expect(finalStep).toEqual({
      kind: "fail",
      error: {
        code: "SUBAGENT_UNFINISHED_CHILDREN",
        message: expect.stringContaining("worker:child-loop(completed)"),
      },
    });
  });

  it("returns a resume prompt with Still running heartbeats when no child settled after waking", async () => {
    const firstCompletion = createDeferred<void>();
    const secondCompletion = new Promise<void>(() => {});
    const firstChild = makeSnapshot({
      delegationId: "child-1",
      status: "running",
      completion: firstCompletion.promise,
    });
    const secondChild = makeSnapshot({
      delegationId: "child-2",
      status: "running",
      completion: secondCompletion,
      heartbeat: "explorer (child-2), running, 3s",
    });
    let current = [firstChild];
    const hook = createNestedChildConvergenceHook({
      getDirectChildren: () => current,
      markDelivered: vi.fn(),
      formatResults: formatSimple,
    });

    const stepPromise = hook(new AbortController().signal);
    await Promise.resolve();
    firstChild.status = "stopped";
    current = [firstChild, secondChild];
    firstCompletion.resolve();

    const step = await stepPromise;
    expect(step?.kind).toBe("resume");
    if (step?.kind === "resume") {
      expect(step.prompt).toContain("Still running:\nexplorer (child-2), running, 3s");
    }
  });
});

describe("withNestedTaskWaitTimeoutNote", () => {
  it("returns the exact upstream string for the root agent", () => {
    const upstream = "Still running after 30s: 0/1 finished. Upstream wording.";
    expect(
      withNestedTaskWaitTimeoutNote(undefined, upstream, {
        timeoutSeconds: 30,
        completedCount: 0,
        totalCount: 1,
        heartbeats: ["explorer (child-1), running, 30s"],
      }),
    ).toBe(upstream);
  });

  it("returns truthful TaskWait guidance for nested parents without claiming auto-delivery", () => {
    const note = withNestedTaskWaitTimeoutNote("parent-chain-1", "upstream text", {
      timeoutSeconds: 30,
      completedCount: 1,
      totalCount: 2,
      heartbeats: ["explorer (child-2), running, 30s"],
    });
    expect(note).toContain("Still running after 30s: 1/2 finished.");
    expect(note).toContain("call TaskWait again");
    expect(note).not.toContain("runtime will deliver");
    expect(note).toContain("explorer (child-2), running, 30s");
  });
});

describe("serializeHostToolContent", () => {
  it("pretty-prints small payloads", () => {
    const payload = { ok: true, count: 2 };
    expect(serializeHostToolContent(payload)).toBe(JSON.stringify(payload, null, 2));
  });

  it("compacts payloads larger than COMPACT_TOOL_JSON_THRESHOLD while preserving JSON equality", () => {
    const payload = {
      items: Array.from({ length: 120 }, (_, index) => ({
        id: index,
        value: `entry-${index}-padding-data`,
      })),
    };
    const serialized = serializeHostToolContent(payload);
    expect(JSON.stringify(payload).length).toBeGreaterThan(COMPACT_TOOL_JSON_THRESHOLD);
    expect(serialized).toBe(JSON.stringify(payload));
    expect(JSON.parse(serialized)).toEqual(payload);
  });

  it("returns strings verbatim and handles undefined, circular objects, and BigInt safely", () => {
    expect(serializeHostToolContent("plain text")).toBe("plain text");
    expect(serializeHostToolContent(undefined)).toBe("");

    const circular: Record<string, unknown> = { label: "loop" };
    circular.self = circular;
    expect(serializeHostToolContent(circular)).toBe(String(circular));

    expect(serializeHostToolContent({ count: 1n })).toBe("[object Object]");
  });
});

describe("buildNestedTaskMessage", () => {
  it("preserves live row identity, timing, usage, status, and nesting metadata", () => {
    const startedAt = 1_700_000_000_000;
    const endedAt = 1_700_000_001_250;
    const toolUsage = {
      argumentTokens: 12,
      resultTokens: 8,
      totalTokens: 20,
      estimated: true as const,
    };
    const message = buildNestedTaskMessage({
      toolCallId: "nested-call-7",
      toolName: "Task",
      args: { agent: "explorer", task: "Inspect" },
      startedAt,
      endedAt,
      result: { content: [{ type: "text", text: "started" }], details: { delegationId: "d-7" } },
      toolUsage,
      parentToolCallId: "root-call-1",
      nestedParentToolCallId: "nested-call-7",
      agentName: "explorer",
    });

    expect(message).toMatchObject({
      id: "nested-call-7",
      toolCallId: "nested-call-7",
      toolName: "Task",
      createdAt: new Date(startedAt).toISOString(),
      toolCompletedAt: new Date(endedAt).toISOString(),
      toolDurationMs: 1250,
      toolUsage,
      status: "complete",
      toolStatus: "success",
      isError: false,
      parentToolCallId: "root-call-1",
      nestedParentToolCallId: "nested-call-7",
      agentName: "explorer",
    });
  });

  it("preserves error status when a nested Task call reports an error", () => {
    const message = buildNestedTaskMessage({
      toolCallId: "nested-call-err",
      toolName: "Task",
      args: {},
      startedAt: 100,
      endedAt: 150,
      result: { error: "failed" },
      isError: true,
    });
    expect(message.isError).toBe(true);
    expect(message.toolStatus).toBe("error");
    expect(message.status).toBe("complete");
    expect(message.toolDurationMs).toBe(50);
  });
});
