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
  SubagentLiveSummary,
} from "@pi-desktop/shared";
import { MAX_NESTED_CONVERGENCE_RESUMES } from "./nested-delegation-convergence.js";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "../runtime.js";
import { SubagentRun, type SubagentRunResult } from "../subagent.js";
import { SubagentScheduler } from "../subagent-scheduler.js";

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

function createTestRuntime(
  onEvent: (envelope: AgentEventEnvelope) => void,
  subagentScheduler?: ConstructorParameters<typeof DesktopAgentRuntime>[0]["subagentScheduler"],
) {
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
    ...(subagentScheduler ? { subagentScheduler } : {}),
    onEvent,
  });
}

type RuntimeInternals = {
  agent: Agent;
  turnId: string;
  delegations: Map<
    string,
    {
      delegationId: string;
      status: string;
      taskTurnId?: string;
      reportDelivered: boolean;
      suppressDelivery?: boolean;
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

  it("suppresses root auto-delivery for depth>1 nested children and keeps nested TaskList reportPending false", async () => {
    const onDeliveriesReady = vi.fn();
    const scheduler = new SubagentScheduler({ onDeliveriesReady }) as NonNullable<ConstructorParameters<typeof DesktopAgentRuntime>[0]["subagentScheduler"]>;
    const runtime = createTestRuntime(() => {}, scheduler);
    const internals = runtime as unknown as RuntimeInternals;
    const releaseParent = createDeferred<void>();
    const childFinished = createDeferred<void>();
    let nestedListDetails: { reportPending?: boolean } | undefined;

    let parentTurn = 0;
    const parentStream = () => {
      parentTurn += 1;
      if (parentTurn === 1) {
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [{ type: "toolCall", id: "c-task-1", name: "Task", arguments: { agent: "explorer", task: "Child work." } }],
              "toolUse",
            ),
          ),
        );
      }
      if (parentTurn === 2) {
        return pushMessageStream(
          releaseParent.promise.then(() =>
            makeAssistantMessage(
              [{ type: "toolCall", id: "c-list-1", name: "TaskList", arguments: {} }],
              "toolUse",
            ),
          ),
        );
      }
      return pushMessageStream(
        Promise.resolve(makeAssistantMessage([{ type: "text", text: "PARENT_DONE" }])),
      );
    };

    const originalRun = SubagentRun.prototype.run;
    let runIdx = 0;
    vi.spyOn(SubagentRun.prototype, "run").mockImplementation(function (this: SubagentRun) {
      runIdx += 1;
      const currentRunIdx = runIdx;
      const holder = this as unknown as AgentStreamHolder & { agent: Agent };
      if (currentRunIdx === 1) {
        holder.agent.streamFunction = parentStream;
        const origTools = holder.agent.state.tools;
        const listTool = origTools.find((t) => t.name === "TaskList");
        if (listTool) {
          const origExec = listTool.execute.bind(listTool);
          listTool.execute = async (...args) => {
            const res = await origExec(...args);
            nestedListDetails = res.details as { reportPending?: boolean };
            return res;
          };
        }
      } else {
        holder.agent.streamFunction = () =>
          pushMessageStream(
            Promise.resolve(makeAssistantMessage([{ type: "text", text: "NESTED_CHILD_REPORT" }])),
          );
      }
      return originalRun.call(this).finally(() => {
        if (currentRunIdx > 1) childFinished.resolve();
      });
    });

    try {
      const rootTask = internals.agent.state.tools.find((t: AgentTool) => t.name === "Task");
      const started = await rootTask!.execute("root-1", { agent: "explorer", task: "Parent." }, undefined, undefined);
      const parentId = (started.details as { delegationId: string }).delegationId;

      await childFinished.promise;
      await vi.waitFor(() => {
        const child = [...internals.delegations.values()].find((e) => e.parentDelegationId !== undefined);
        expect(child?.status).toBe("completed");
      });
      const child = [...internals.delegations.values()].find((e) => e.parentDelegationId !== undefined)!;
      expect(child.suppressDelivery).toBe(true);
      expect(onDeliveriesReady).not.toHaveBeenCalled();
      expect(scheduler.claimDeliveries("session-nested")).toEqual([]);

      releaseParent.resolve();
      await vi.waitFor(() => {
        expect(internals.delegations.get(parentId)?.status).toBe("completed");
      });

      expect(nestedListDetails?.reportPending).toBe(false);
      expect(onDeliveriesReady).toHaveBeenCalledWith("session-nested");
      const deliveries = scheduler.claimDeliveries("session-nested");
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].delegationId).toBe(parentId);
    } finally {
      releaseParent.resolve();
      await runtime.dispose();
    }
  });

  it("inherits parent taskTurnId on depth-2 children, omits stopRequested while running, and emits stopRequested on stopSubagents", async () => {
    const statusSnapshots: SubagentLiveSummary[][] = [];
    const observedToolCalls: Array<{
      toolName?: string;
      turnId?: string;
      backgroundDelegationId?: string;
    }> = [];
    const pluginToolDef = {
      name: "plugin_local_mock_search",
      description: "Mock plugin tool.",
      source: "plugin" as const,
      pluginId: "local.mock",
    };
    const pluginWorker: SubagentDefinition = {
      name: "plugin-worker",
      description: "Runs a plugin tool.",
      tools: [pluginToolDef.name],
      prompt: "Call the plugin tool and hold.",
      source: "user",
    };
    const hostCall = vi.fn(async (method: string, params?: unknown) => {
      if (method === "tools.execute" && params && typeof params === "object") {
        observedToolCalls.push(params as {
          toolName?: string;
          turnId?: string;
          backgroundDelegationId?: string;
        });
        return { ok: true, content: "PLUGIN_OK" };
      }
      return { ok: true, content: "" };
    });
    const scheduler = new SubagentScheduler({
      onStatusChanged: (_sessionId, summaries) => {
        statusSnapshots.push(summaries.map((item) => ({ ...item })));
      },
    }) as NonNullable<ConstructorParameters<typeof DesktopAgentRuntime>[0]["subagentScheduler"]>;
    const runtime = new DesktopAgentRuntime({
      host: { call: hostCall, onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "session-nested",
      mode: "agent",
      turnId: "turn-1",
      provider: testProvider,
      commandShell: testShell,
      thinkingLevel: "off",
      subagents: [explorerDefinition, pluginWorker],
      maxSubagentDepth: 2,
      pluginTools: [pluginToolDef],
      subagentScheduler: scheduler,
      onEvent: () => {},
    });
    const internals = runtime as unknown as RuntimeInternals;
    const childHolding = createDeferred<void>();
    const parentHolding = createDeferred<void>();
    const releaseParent = createDeferred<void>();
    const releaseChild = createDeferred<void>();

    const abortableWait = (gate: Promise<void>, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        const onAbort = () => resolve();
        signal?.addEventListener("abort", onAbort, { once: true });
        void gate.then(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });

    let parentTurn = 0;
    const parentStream = (_model: unknown, _context: { messages: unknown[] }, options: unknown) => {
      const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
      parentTurn += 1;
      if (parentTurn === 1) {
        // Rotate runtime.turnId after parent captured "turn-1" in scopeDelegateTools.
        internals.turnId = "turn-2";
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [{ type: "toolCall", id: "spawn-child-1", name: "Task", arguments: { agent: "plugin-worker", task: "Run plugin." } }],
              "toolUse",
            ),
          ),
        );
      }
      parentHolding.resolve();
      return pushMessageStream(
        abortableWait(releaseParent.promise, signal).then(() =>
          makeAssistantMessage([{ type: "text", text: "PARENT_DONE" }], signal?.aborted ? "aborted" : "stop"),
        ),
      );
    };

    let childTurn = 0;
    const childStream = (_model: unknown, _context: { messages: unknown[] }, options: unknown) => {
      const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
      childTurn += 1;
      if (childTurn === 1) {
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [{ type: "toolCall", id: "plugin-call-1", name: pluginToolDef.name, arguments: {} }],
              "toolUse",
            ),
          ),
        );
      }
      childHolding.resolve();
      return pushMessageStream(
        abortableWait(releaseChild.promise, signal).then(() =>
          makeAssistantMessage([{ type: "text", text: "CHILD_DONE" }], signal?.aborted ? "aborted" : "stop"),
        ),
      );
    };

    const originalRun = SubagentRun.prototype.run;
    let runIdx = 0;
    vi.spyOn(SubagentRun.prototype, "run").mockImplementation(function (this: SubagentRun) {
      runIdx += 1;
      const holder = this as unknown as AgentStreamHolder;
      holder.agent.streamFunction = runIdx === 1 ? parentStream : childStream;
      return originalRun.call(this);
    });

    try {
      const rootTask = internals.agent.state.tools.find((t: AgentTool) => t.name === "Task");
      const started = await rootTask!.execute("root-1", { agent: "explorer", task: "Parent." }, undefined, undefined);
      const parentId = (started.details as { delegationId: string }).delegationId;

      await parentHolding.promise;
      await childHolding.promise;

      const child = [...internals.delegations.values()].find((e) => e.parentDelegationId !== undefined)!;
      expect(child.status).toBe("running");
      expect(child.suppressDelivery).toBe(true);
      expect(child.taskTurnId).toBe("turn-1");

      const pluginCall = observedToolCalls.find((call) => call.toolName === pluginToolDef.name);
      expect(pluginCall).toMatchObject({
        toolName: pluginToolDef.name,
        turnId: "turn-1",
        backgroundDelegationId: child.delegationId,
      });

      const runningChildSummary = [...statusSnapshots]
        .reverse()
        .flatMap((items) => items)
        .find((item) => item.delegationId === child.delegationId && item.status === "running");
      expect(runningChildSummary).toMatchObject({
        delegationId: child.delegationId,
        status: "running",
        taskTurnId: "turn-1",
      });
      expect(runningChildSummary?.stopRequested).toBeUndefined();
      expect(runningChildSummary && "stopRequested" in runningChildSummary).toBe(false);

      const snapshotCountBeforeStop = statusSnapshots.length;
      await runtime.stopSubagents([parentId]);
      const stopSnapshot = statusSnapshots[snapshotCountBeforeStop];
      expect(stopSnapshot).toEqual(expect.arrayContaining([
        expect.objectContaining({ delegationId: parentId, stopRequested: true }),
        expect.objectContaining({ delegationId: child.delegationId, stopRequested: true }),
      ]));
    } finally {
      releaseParent.resolve();
      releaseChild.resolve();
      await runtime.dispose();
    }
  });

  it("publishes stopRequested on running nested children during runtime.dispose()", async () => {
    const statusSnapshots: SubagentLiveSummary[][] = [];
    const scheduler = new SubagentScheduler({
      onStatusChanged: (_sessionId, summaries) => {
        statusSnapshots.push(summaries.map((item) => ({ ...item })));
      },
    }) as NonNullable<ConstructorParameters<typeof DesktopAgentRuntime>[0]["subagentScheduler"]>;
    const runtime = createTestRuntime(() => {}, scheduler);
    const internals = runtime as unknown as RuntimeInternals;
    const childHolding = createDeferred<void>();
    const parentHolding = createDeferred<void>();
    const releaseParent = createDeferred<void>();
    const releaseChild = createDeferred<void>();

    const abortableWait = (gate: Promise<void>, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        const onAbort = () => resolve();
        signal?.addEventListener("abort", onAbort, { once: true });
        void gate.then(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });

    let parentTurn = 0;
    const parentStream = (_model: unknown, _context: { messages: unknown[] }, options: unknown) => {
      const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
      parentTurn += 1;
      if (parentTurn === 1) {
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [{ type: "toolCall", id: "spawn-child-dispose", name: "Task", arguments: { agent: "explorer", task: "Hold child." } }],
              "toolUse",
            ),
          ),
        );
      }
      parentHolding.resolve();
      return pushMessageStream(
        abortableWait(releaseParent.promise, signal).then(() =>
          makeAssistantMessage([{ type: "text", text: "PARENT_DONE" }], signal?.aborted ? "aborted" : "stop"),
        ),
      );
    };

    const childStream = (_model: unknown, _context: { messages: unknown[] }, options: unknown) => {
      const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
      childHolding.resolve();
      return pushMessageStream(
        abortableWait(releaseChild.promise, signal).then(() =>
          makeAssistantMessage([{ type: "text", text: "CHILD_DONE" }], signal?.aborted ? "aborted" : "stop"),
        ),
      );
    };

    const originalRun = SubagentRun.prototype.run;
    let runIdx = 0;
    vi.spyOn(SubagentRun.prototype, "run").mockImplementation(function (this: SubagentRun) {
      runIdx += 1;
      const holder = this as unknown as AgentStreamHolder;
      holder.agent.streamFunction = runIdx === 1 ? parentStream : childStream;
      return originalRun.call(this);
    });

    try {
      const rootTask = internals.agent.state.tools.find((t: AgentTool) => t.name === "Task");
      const started = await rootTask!.execute("root-dispose", { agent: "explorer", task: "Parent." }, undefined, undefined);
      const parentId = (started.details as { delegationId: string }).delegationId;

      await parentHolding.promise;
      await childHolding.promise;

      const child = [...internals.delegations.values()].find((e) => e.parentDelegationId !== undefined)!;
      const snapshotCountBeforeDispose = statusSnapshots.length;
      await runtime.dispose();

      const disposeSnapshot = statusSnapshots[snapshotCountBeforeDispose];
      expect(disposeSnapshot).toEqual(expect.arrayContaining([
        expect.objectContaining({ delegationId: parentId, status: "running", stopRequested: true }),
        expect.objectContaining({ delegationId: child.delegationId, status: "running", stopRequested: true }),
      ]));
    } finally {
      releaseParent.resolve();
      releaseChild.resolve();
      await runtime.dispose();
    }
  });
});
