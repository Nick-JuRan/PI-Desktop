import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import type {
  AgentEventEnvelope,
  CommandShellOption,
  SubagentDefinition,
} from "@pi-desktop/shared";
import {
  COMPACT_TOOL_JSON_THRESHOLD,
  MAX_NESTED_CONVERGENCE_RESUMES,
  buildNestedTaskMessage,
  createNestedChildConvergenceHook,
  serializeHostToolContent,
  withNestedTaskWaitTimeoutNote,
  type NestedChildSnapshot,
} from "./nested-delegation-convergence.js";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "../runtime.js";
import { SubagentRun, type SubagentRunResult } from "../subagent.js";

const testProvider: RuntimeProviderConfig = {
  id: "local",
  name: "Local",
  baseUrl: "http://127.0.0.1:11434/v1",
  modelId: "local-model",
  apiKey: "",
  authKind: "none",
  supportsReasoning: false,
  supportedThinkingLevels: ["off"],
  modelConfig: {
    source: "generic",
    name: "Local Model",
    baseUrl: "https://catalog.invalid/v1",
    reasoning: false,
    thinkingLevelMap: { minimal: null, xhigh: null, max: null },
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_000,
  },
};

const testShell: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

const explorerDefinition: SubagentDefinition = {
  name: "explorer",
  description: "Explore and report findings.",
  tools: ["Read"],
  prompt: "Complete the delegated task.",
  source: "user",
};

function makeAssistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: testProvider.id,
    model: testProvider.modelId,
    stopReason,
    timestamp: Date.now(),
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    content,
  };
}

function pushMessageStream(messagePromise: Promise<AssistantMessage>): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  void messagePromise.then(
    (message) => {
      stream.push({ type: "start", partial: message });
      if (message.stopReason === "error") {
        stream.push({ type: "error", reason: "error", error: message });
        stream.end(message);
        return;
      }
      stream.push({
        type: "done",
        reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
        message,
      });
      stream.end(message);
    },
    (error: unknown) => {
      const errMessage: AssistantMessage = {
        ...makeAssistantMessage([], "error"),
        errorMessage: error instanceof Error ? error.message : String(error),
      };
      stream.push({ type: "error", reason: "error", error: errMessage });
      stream.end(errMessage);
    },
  );
  return stream;
}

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

function createTestRuntime(onEvent: (envelope: AgentEventEnvelope) => void) {
  return new DesktopAgentRuntime({
    host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
    sessionId: "session-nested",
    mode: "agent",
    turnId: "turn-1",
    provider: testProvider,
    commandShell: testShell,
    thinkingLevel: "off",
    subagents: [explorerDefinition],
    maxSubagentDepth: 2,
    onEvent,
  });
}

type RuntimeInternals = {
  agent: Agent;
  delegations: Map<
    string,
    {
      status: string;
      reportDelivered: boolean;
      parentDelegationId?: string;
      delegateSessionId: string;
      result?: SubagentRunResult;
    }
  >;
};

type AgentStreamHolder = {
  agent: {
    streamFunction: (
      model: unknown,
      context: { messages: unknown[] },
      options: unknown,
    ) => AssistantMessageEventStream;
  };
};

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

describe("nested delegation convergence integration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resumes a depth-1 parent with its child report instead of aborting the child, and settles the nested Task row in place", async () => {
    const events: AgentEventEnvelope[] = [];
    const runtime = createTestRuntime((envelope) => events.push(envelope));
    const internals = runtime as unknown as RuntimeInternals;
    const childGate = createDeferred<void>();
    const childStarted = createDeferred<void>();
    const parentSawInterim = createDeferred<void>();
    const parentRequests: unknown[] = [];

    let parentTurn = 0;
    const parentStream = (_model: unknown, context: { messages: unknown[] }) => {
      parentRequests.push(context.messages);
      parentTurn += 1;
      if (parentTurn === 1) {
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [
                {
                  type: "toolCall",
                  id: "nested-task-call-1",
                  name: "Task",
                  arguments: {
                    agent: "explorer",
                    task: "Collect child report.",
                  },
                },
              ],
              "toolUse",
            ),
          ),
        );
      }
      if (parentTurn === 2) {
        parentSawInterim.resolve();
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage([{ type: "text", text: "Interim exit without TaskWait." }]),
          ),
        );
      }
      return pushMessageStream(
        Promise.resolve(
          makeAssistantMessage([
            { type: "text", text: "Final report integrating Child report payload 42." },
          ]),
        ),
      );
    };

    const childStream = () => {
      childStarted.resolve();
      return pushMessageStream(
        childGate.promise.then(() =>
          makeAssistantMessage([{ type: "text", text: "Child report payload 42." }]),
        ),
      );
    };

    const streams = [parentStream, childStream];
    const originalRun = SubagentRun.prototype.run;
    vi.spyOn(SubagentRun.prototype, "run").mockImplementation(function (this: SubagentRun) {
      const nextStream = streams.shift();
      if (nextStream) {
        (this as unknown as AgentStreamHolder).agent.streamFunction = nextStream;
      }
      return originalRun.call(this);
    });

    try {
      const rootTask = internals.agent.state.tools.find(
        (tool: AgentTool) => tool.name === "Task",
      );
      expect(rootTask).toBeDefined();
      const started = await rootTask!.execute(
        "root-task-call-1",
        { agent: "explorer", task: "Coordinate the nested child." },
        undefined,
        undefined,
      );
      const parentId = (started.details as { delegationId: string }).delegationId;

      await childStarted.promise;
      await parentSawInterim.promise;

      const childEntry = [...internals.delegations.entries()].find(
        ([id]) => id !== parentId,
      );
      expect(childEntry).toBeDefined();
      const [childId, childRecord] = childEntry!;
      // Give the parent's interim turn time to enter the convergence hook.
      await vi.waitFor(() => expect(parentTurn).toBe(2));
      expect(childRecord.status).toBe("running");

      // Release the child and verify the parent integrates its report and completes.
      childGate.resolve();

      await vi.waitFor(() => {
        expect(internals.delegations.get(childId)?.status).toBe("completed");
        expect(internals.delegations.get(parentId)?.status).toBe("completed");
      });

      const parentResult = internals.delegations.get(parentId)?.result;
      expect(parentResult?.status).toBe("completed");
      expect(parentResult?.report).toContain("Final report integrating Child report payload 42.");
      expect(parentRequests).toHaveLength(3);
      expect(JSON.stringify(parentRequests[2])).toContain("Child report payload 42.");

      // Nested Task settlement must update the live row id in place, not emit delegate-tool-*.
      const nestedSettlements = events.filter((envelope) => {
        if (envelope.event.type !== "message_end") return false;
        const msg = envelope.event.message;
        return msg.role === "tool" && msg.toolCallId === "nested-task-call-1";
      });
      expect(nestedSettlements.length).toBeGreaterThan(0);
      for (const settlement of nestedSettlements) {
        if (settlement.event.type === "message_end") {
          expect(settlement.event.message.id).toBe("nested-task-call-1");
          expect(settlement.event.message.id).not.toContain("delegate-tool-");
        }
      }
    } finally {
      childGate.resolve();
      await runtime.dispose();
    }
  });

  it("fails a depth-1 parent with SUBAGENT_UNFINISHED_CHILDREN after exhausting maxResumes", async () => {
    const runtime = createTestRuntime(() => {});
    const internals = runtime as unknown as RuntimeInternals;
    let spawnCount = 0;
    let parentCalls = 0;
    const loopingParentStream = () => {
      parentCalls += 1;
      if (parentCalls % 2 === 1) {
        spawnCount += 1;
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [
                {
                  type: "toolCall",
                  id: `loop-task-${spawnCount}`,
                  name: "Task",
                  arguments: { agent: "explorer", task: `Round ${spawnCount}` },
                },
              ],
              "toolUse",
            ),
          ),
        );
      }
      return pushMessageStream(
        Promise.resolve(
          makeAssistantMessage([{ type: "text", text: `Interim after round ${spawnCount}.` }]),
        ),
      );
    };

    let streamIndex = 0;
    const originalRun = SubagentRun.prototype.run;
    vi.spyOn(SubagentRun.prototype, "run").mockImplementation(function (this: SubagentRun) {
      const isParent = streamIndex === 0;
      streamIndex += 1;
      const fn = isParent
        ? loopingParentStream
        : () =>
            pushMessageStream(
              Promise.resolve(makeAssistantMessage([{ type: "text", text: "Child done." }])),
            );
      (this as unknown as AgentStreamHolder).agent.streamFunction = fn;
      return originalRun.call(this);
    });

    try {
      const rootTask = internals.agent.state.tools.find(
        (tool: AgentTool) => tool.name === "Task",
      );
      expect(rootTask).toBeDefined();
      const started = await rootTask!.execute(
        "root-loop-call",
        { agent: "explorer", task: "Spawn endlessly without waiting." },
        undefined,
        undefined,
      );
      const parentId = (started.details as { delegationId: string }).delegationId;

      await vi.waitFor(
        () => {
          expect(internals.delegations.get(parentId)?.status).toBe("failed");
        },
        { timeout: 10_000 },
      );

      const parentResult = internals.delegations.get(parentId)?.result;
      expect(parentResult?.status).toBe("failed");
      expect(parentResult?.error?.code).toBe("SUBAGENT_UNFINISHED_CHILDREN");
      expect(spawnCount).toBe(MAX_NESTED_CONVERGENCE_RESUMES + 1);
    } finally {
      await runtime.dispose();
    }
  });

  it("emits tool_end before message_end settlement for a fast nested child and preserves live row fields", async () => {
    const events: AgentEventEnvelope[] = [];
    const runtime = createTestRuntime((envelope) => events.push(envelope));
    const internals = runtime as unknown as RuntimeInternals;
    const childDone = createDeferred<void>();
    let parentTurn = 0;

    const parentStream = () => {
      parentTurn += 1;
      if (parentTurn === 1) {
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [
                {
                  type: "toolCall",
                  id: "fast-nested-task",
                  name: "Task",
                  arguments: { agent: "explorer", task: "Finish before tool_end." },
                },
              ],
              "toolUse",
            ),
          ),
        );
      }
      return pushMessageStream(
        Promise.resolve(makeAssistantMessage([{ type: "text", text: "Parent finished." }])),
      );
    };

    const originalRun = SubagentRun.prototype.run;
    let instanceIndex = 0;
    vi.spyOn(SubagentRun.prototype, "run").mockImplementation(function (this: SubagentRun) {
      const isParent = instanceIndex === 0;
      instanceIndex += 1;
      const holder = this as unknown as {
        agent: AgentStreamHolder["agent"] & { state: { tools: AgentTool[] } };
      };
      if (isParent) {
        const nestedTask = holder.agent.state.tools.find((tool) => tool.name === "Task");
        if (nestedTask) {
          const originalExecute = nestedTask.execute.bind(nestedTask);
          nestedTask.execute = async (toolCallId, params, signal, onUpdate) => {
            const started = await originalExecute(toolCallId, params, signal, onUpdate);
            // Force the child to settle completely BEFORE Task tool_end emits.
            await childDone.promise;
            await new Promise((resolve) => setTimeout(resolve, 10));
            return started;
          };
        }
        holder.agent.streamFunction = parentStream;
      } else {
        holder.agent.streamFunction = () =>
          pushMessageStream(
            Promise.resolve(makeAssistantMessage([{ type: "text", text: "Fast child report." }])),
          );
        const runPromise = originalRun.call(this);
        void runPromise.then(() => childDone.resolve());
        return runPromise;
      }
      return originalRun.call(this);
    });

    try {
      const rootTask = internals.agent.state.tools.find(
        (tool: AgentTool) => tool.name === "Task",
      );
      expect(rootTask).toBeDefined();
      const started = await rootTask!.execute(
        "root-fast-parent",
        { agent: "explorer", task: "Run fast child." },
        undefined,
        undefined,
      );
      const parentId = (started.details as { delegationId: string }).delegationId;

      await vi.waitFor(() => {
        expect(internals.delegations.get(parentId)?.status).toBe("completed");
      });

      const toolEndIndex = events.findIndex(
        (envelope) =>
          envelope.event.type === "tool_end" &&
          envelope.event.toolCallId === "fast-nested-task",
      );
      const settlementIndex = events.findIndex(
        (envelope) =>
          envelope.event.type === "message_end" &&
          envelope.event.message.role === "tool" &&
          envelope.event.message.toolCallId === "fast-nested-task",
      );
      expect(toolEndIndex).toBeGreaterThanOrEqual(0);
      expect(settlementIndex).toBeGreaterThan(toolEndIndex);

      const settlement = events[settlementIndex];
      expect(settlement?.event.type).toBe("message_end");
      if (settlement?.event.type === "message_end") {
        const message = settlement.event.message;
        expect(message.id).toBe("fast-nested-task");
        expect(message.status).toBe("complete");
        expect(typeof message.toolDurationMs).toBe("number");
        expect(message.toolDurationMs).toBeGreaterThanOrEqual(0);
        expect(message.createdAt).toBeTruthy();
        expect(message.toolCompletedAt).toBeTruthy();
        expect(Date.parse(message.createdAt)).toBeLessThanOrEqual(
          Date.parse(message.toolCompletedAt!),
        );
        expect(message.parentToolCallId).toBe("root-fast-parent");
        expect(message.agentName).toBe("explorer");
        const details = (message.toolResult as { details?: { status?: string } })?.details;
        expect(details?.status).toBe("completed");
      }
    } finally {
      childDone.resolve();
      await runtime.dispose();
    }
  });

  it("clears stale interim report and truncation state before a resumed turn runs", async () => {
    let calls = 0;
    let hookCalls = 0;
    const run = new SubagentRun({
      definition: explorerDefinition,
      sessionId: "session-reset",
      parentToolCallId: "parent-reset",
      delegationId: "del-reset",
      task: "Run child and summarize.",
      provider: testProvider,
      thinkingLevel: "off",
      systemPrompt: "system",
      tools: [],
      onEvent: () => {},
      awaitPendingChildren: async () => {
        hookCalls += 1;
        if (hookCalls === 1) {
          return { kind: "resume", prompt: "Child report arrived." };
        }
        return null;
      },
    });
    (run as unknown as AgentStreamHolder).agent.streamFunction = () => {
      calls += 1;
      if (calls === 1) {
        // Non-empty interim text with stopReason "length" sets both
        // lastReportText and lastReportTruncated before convergence resumes.
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [{ type: "text", text: "Stale truncated interim output." }],
              "length",
            ),
          ),
        );
      }
      // Post-resume empty turn must not return the stale interim output or truncation error.
      return pushMessageStream(Promise.resolve(makeAssistantMessage([], "stop")));
    };

    const result = await run.run();
    expect(calls).toBe(2);
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("SUBAGENT_NO_REPORT");
    expect(result.report).not.toContain("Stale truncated interim output.");
    expect(result.outputTruncated).toBeUndefined();
  });

  it("ignores already-settled undelivered children from prior Task(resume) rounds while awaiting new children", async () => {
    const runtime = createTestRuntime(() => {});
    const internals = runtime as unknown as RuntimeInternals;
    const priorChildDone = createDeferred<void>();
    const round2Requests: unknown[] = [];
    let round = 1;
    let round1Turn = 0;
    let round2Turn = 0;
    let instanceIndex = 0;

    const round1ParentStream = () => {
      round1Turn += 1;
      if (round1Turn === 1) {
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [
                {
                  type: "toolCall",
                  id: "prior-child-call",
                  name: "Task",
                  arguments: { agent: "explorer", task: "Prior round child." },
                },
              ],
              "toolUse",
            ),
          ),
        );
      }
      // Wait for the prior child to complete, then fail round 1 with a non-retriable
      // HTTP 400 error so the child remains settled with reportDelivered: false.
      return pushMessageStream(
        priorChildDone.promise.then(() => ({
          ...makeAssistantMessage([], "error"),
          errorMessage: "400 Bad Request",
        })),
      );
    };

    const round2ParentStream = (_model: unknown, context: { messages: unknown[] }) => {
      round2Requests.push(context.messages);
      round2Turn += 1;
      if (round2Turn === 1) {
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [
                {
                  type: "toolCall",
                  id: "round2-child-call",
                  name: "Task",
                  arguments: { agent: "explorer", task: "Fresh round 2 child." },
                },
              ],
              "toolUse",
            ),
          ),
        );
      }
      if (round2Turn === 2) {
        return pushMessageStream(
          Promise.resolve(makeAssistantMessage([{ type: "text", text: "Round 2 interim." }])),
        );
      }
      return pushMessageStream(
        Promise.resolve(
          makeAssistantMessage([{ type: "text", text: "Round 2 integrated fresh child." }]),
        ),
      );
    };

    const originalRun = SubagentRun.prototype.run;
    vi.spyOn(SubagentRun.prototype, "run").mockImplementation(function (this: SubagentRun) {
      const idx = instanceIndex++;
      const holder = this as unknown as AgentStreamHolder;
      if (round === 1 && idx === 0) {
        holder.agent.streamFunction = round1ParentStream;
      } else if (round === 1) {
        holder.agent.streamFunction = () =>
          pushMessageStream(
            Promise.resolve(
              makeAssistantMessage([{ type: "text", text: "PRIOR_ROUND_STALE_REPORT" }]),
            ),
          );
        const runPromise = originalRun.call(this);
        void runPromise.then(() => priorChildDone.resolve());
        return runPromise;
      } else if (round === 2 && idx === 2) {
        holder.agent.streamFunction = round2ParentStream;
      } else {
        holder.agent.streamFunction = () =>
          pushMessageStream(
            Promise.resolve(
              makeAssistantMessage([{ type: "text", text: "FRESH_ROUND_TWO_REPORT" }]),
            ),
          );
      }
      return originalRun.call(this);
    });

    try {
      const rootTask = internals.agent.state.tools.find(
        (tool: AgentTool) => tool.name === "Task",
      );
      expect(rootTask).toBeDefined();

      const round1Started = await rootTask!.execute(
        "root-round-1",
        { agent: "explorer", task: "Round 1." },
        undefined,
        undefined,
      );
      const parentRound1Id = (round1Started.details as { delegationId: string }).delegationId;

      await vi.waitFor(() => {
        expect(internals.delegations.get(parentRound1Id)?.status).toBe("failed");
      });
      const priorChild = [...internals.delegations.values()].find(
        (entry) => entry.parentDelegationId !== undefined,
      );
      expect(priorChild?.status).toBe("completed");
      // Force the exact edge case: a settled prior-round child whose report was never delivered.
      priorChild!.reportDelivered = false;

      round = 2;
      const round2Started = await rootTask!.execute(
        "root-round-2",
        { agent: "explorer", task: "Round 2.", resume: parentRound1Id },
        undefined,
        undefined,
      );
      const parentRound2Id = (round2Started.details as { delegationId: string }).delegationId;

      await vi.waitFor(() => {
        expect(internals.delegations.get(parentRound2Id)?.status).toBe("completed");
      });

      expect(round2Requests).toHaveLength(3);
      expect(JSON.stringify(round2Requests[2])).toContain("FRESH_ROUND_TWO_REPORT");
      expect(JSON.stringify(round2Requests[2])).not.toContain("PRIOR_ROUND_STALE_REPORT");
      expect(priorChild!.reportDelivered).toBe(false);
    } finally {
      priorChildDone.resolve();
      await runtime.dispose();
    }
  });
});
