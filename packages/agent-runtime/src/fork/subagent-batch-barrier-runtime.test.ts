import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import type {
  CommandShellOption,
  SubagentDefinition,
  UiMessage,
} from "@pi-desktop/shared";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "../runtime.js";
import { SubagentRun } from "../subagent.js";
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
  void messagePromise.then((message) => {
    stream.push({ type: "start", partial: message });
    stream.push({
      type: "done",
      reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
      message,
    });
    stream.end(message);
  });
  return stream;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type RuntimeInternals = {
  agent: Agent;
  fullEntries: Array<{ id: string; message: unknown }>;
  delegations: Map<string, { delegationId: string; parentToolCallId?: string }>;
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

describe("subagent batch barrier and forkPrependCompletion runtime integration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("holds batch Tasks across a root turn, notes waiting status in TaskList, and delivers in launch order", async () => {
    const onDeliveriesReady = vi.fn();
    const scheduler = new SubagentScheduler({ onDeliveriesReady }) as NonNullable<
      ConstructorParameters<typeof DesktopAgentRuntime>[0]["subagentScheduler"]
    >;
    const runtime = new DesktopAgentRuntime({
      host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "session-batch",
      mode: "agent",
      provider: testProvider,
      commandShell: testShell,
      thinkingLevel: "off",
      subagents: [explorerDefinition],
      maxSubagentDepth: 2,
      subagentScheduler: scheduler,
      onEvent: () => {},
    });
    const internals = runtime as unknown as RuntimeInternals;
    const secondGate = deferred<void>();
    const rootTurnGate = deferred<void>();
    let activeListText = "";
    let allSettledActiveTurnText = "";
    let sealedListText = "";
    let sawNestedTask = false;

    let rootTurn = 0;
    internals.agent.streamFunction = () => {
      rootTurn += 1;
      if (rootTurn === 1) {
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [
                {
                  type: "toolCall",
                  id: "task-b1",
                  name: "Task",
                  arguments: { agent: "explorer", task: "Slow first.", delivery: "batch" },
                },
                {
                  type: "toolCall",
                  id: "task-b2",
                  name: "Task",
                  arguments: { agent: "explorer", task: "Fast second.", delivery: "batch" },
                },
              ],
              "toolUse",
            ),
          ),
        );
      }
      return pushMessageStream(
        rootTurnGate.promise.then(() =>
          makeAssistantMessage([{ type: "text", text: "Root turn done." }]),
        ),
      );
    };

    let subagentCount = 0;
    const originalRun = SubagentRun.prototype.run;
    vi.spyOn(SubagentRun.prototype, "run").mockImplementation(function (this: SubagentRun) {
      subagentCount += 1;
      const isFirst = subagentCount === 1;
      const holder = this as unknown as AgentStreamHolder & { agent: Agent };
      const nestedTask = holder.agent.state.tools.find((t) => t.name === "Task");
      expect(nestedTask).toBeDefined();
      sawNestedTask = true;
      const schema = nestedTask!.parameters as { properties?: Record<string, unknown> };
      expect(schema.properties && "delivery" in schema.properties).toBe(false);
      holder.agent.streamFunction = () =>
        isFirst
          ? pushMessageStream(
              secondGate.promise.then(() =>
                makeAssistantMessage([{ type: "text", text: "REPORT_FIRST" }]),
              ),
            )
          : pushMessageStream(
              Promise.resolve(makeAssistantMessage([{ type: "text", text: "REPORT_SECOND" }])),
            );
      return originalRun.call(this);
    });

    try {
      const rootTask = internals.agent.state.tools.find((t: AgentTool) => t.name === "Task");
      const rootSchema = rootTask?.parameters as { properties?: Record<string, unknown> };
      expect(rootSchema.properties && "delivery" in rootSchema.properties).toBe(true);

      const promptPromise = runtime.prompt("Run two batch tasks", "user-1", "turn-batch-1");

      // While root turn is still active and second task finishes first.
      await vi.waitFor(() => {
        expect(scheduler.outstandingDeliveryCount("session-batch")).toBe(1);
      });
      expect(sawNestedTask).toBe(true);
      expect(onDeliveriesReady).not.toHaveBeenCalled();

      const listTool = internals.agent.state.tools.find((t: AgentTool) => t.name === "TaskList");
      activeListText = ((await listTool!.execute("list-1", {}, undefined, undefined)).content[0] as { text: string }).text;
      expect(activeListText).toContain("batch barrier: waiting for siblings (1/2 settled, turn active)");

      // Release first task before root turn ends: both settled, waiting for turn seal.
      secondGate.resolve();
      await vi.waitFor(() => {
        expect(scheduler.outstandingDeliveryCount("session-batch")).toBe(2);
      });
      expect(onDeliveriesReady).not.toHaveBeenCalled();
      allSettledActiveTurnText = ((await listTool!.execute("list-2", {}, undefined, undefined)).content[0] as { text: string }).text;
      expect(allSettledActiveTurnText).toContain("waiting for turn to finish (2/2 settled)");

      // Seal the root turn; barrier releases both in launch order.
      rootTurnGate.resolve();
      await promptPromise;
      await vi.waitFor(() => {
        expect(onDeliveriesReady).toHaveBeenCalledTimes(1);
      });

      const firstId = [...internals.delegations.values()].find((d) => d.parentToolCallId === "task-b1")!.delegationId;
      const secondId = [...internals.delegations.values()].find((d) => d.parentToolCallId === "task-b2")!.delegationId;
      const delivered = scheduler.claimDeliveries("session-batch");
      expect(delivered.map((d) => d.delegationId)).toEqual([firstId, secondId]);
      expect(delivered.map((d) => d.report)).toEqual(["REPORT_FIRST", "REPORT_SECOND"]);
      sealedListText = ((await listTool!.execute("list-3", {}, undefined, undefined)).content[0] as { text: string }).text;
      expect(sealedListText).not.toContain("batch barrier:");
    } finally {
      secondGate.resolve();
      rootTurnGate.resolve();
      await runtime.dispose();
    }
  });

  it("keeps delivery immediate unchanged and seals batch barrier when root turn throws", async () => {
    const onDeliveriesReady = vi.fn();
    const scheduler = new SubagentScheduler({ onDeliveriesReady }) as NonNullable<
      ConstructorParameters<typeof DesktopAgentRuntime>[0]["subagentScheduler"]
    >;
    const runtime = new DesktopAgentRuntime({
      host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "session-throw-seal",
      mode: "agent",
      provider: testProvider,
      commandShell: testShell,
      thinkingLevel: "off",
      subagents: [explorerDefinition],
      maxSubagentDepth: 1,
      subagentScheduler: scheduler,
      onEvent: () => {},
    });
    const internals = runtime as unknown as RuntimeInternals & {
      waitForIdleAndSteering: () => Promise<void>;
    };
    const batchDone = deferred<void>();
    let turn = 0;
    internals.agent.streamFunction = () => {
      turn += 1;
      if (turn === 1) {
        return pushMessageStream(
          Promise.resolve(
            makeAssistantMessage(
              [
                {
                  type: "toolCall",
                  id: "task-imm",
                  name: "Task",
                  arguments: { agent: "explorer", task: "Immediate task.", delivery: "immediate" },
                },
                {
                  type: "toolCall",
                  id: "task-batch-throw",
                  name: "Task",
                  arguments: { agent: "explorer", task: "Batch task.", delivery: "batch" },
                },
              ],
              "toolUse",
            ),
          ),
        );
      }
      return pushMessageStream(
        Promise.resolve(makeAssistantMessage([{ type: "text", text: "turn 2" }])),
      );
    };
    const originalRun = SubagentRun.prototype.run;
    let subIdx = 0;
    vi.spyOn(SubagentRun.prototype, "run").mockImplementation(function (this: SubagentRun) {
      subIdx += 1;
      const isBatch = subIdx === 2;
      const holder = this as unknown as AgentStreamHolder;
      holder.agent.streamFunction = () =>
        isBatch
          ? pushMessageStream(
              batchDone.promise.then(() =>
                makeAssistantMessage([{ type: "text", text: "BATCH_DONE" }]),
              ),
            )
          : pushMessageStream(
              Promise.resolve(makeAssistantMessage([{ type: "text", text: "IMM_DONE" }])),
            );
      return originalRun.call(this);
    });
    const origWait = internals.waitForIdleAndSteering.bind(internals);
    internals.waitForIdleAndSteering = async () => {
      await origWait();
      throw new Error("boom in root turn");
    };

    try {
      await expect(runtime.prompt("Start and throw", "user-throw", "turn-throw")).rejects.toThrow(
        "boom in root turn",
      );
      // Immediate task delivers without waiting for batch sibling.
      await vi.waitFor(() => {
        expect(onDeliveriesReady).toHaveBeenCalledTimes(1);
      });
      // Release batch task after root turn threw; turn was sealed in finally so it delivers immediately.
      batchDone.resolve();
      await vi.waitFor(() => {
        expect(onDeliveriesReady).toHaveBeenCalledTimes(2);
      });
      const delivered = scheduler.claimDeliveries("session-throw-seal");
      expect(delivered.map((d) => d.report)).toEqual(["IMM_DONE", "BATCH_DONE"]);
    } finally {
      batchDone.resolve();
      await runtime.dispose();
    }
  });

  it("prepends forkPrependCompletion before the user message without duplicating on rebuilt history and retains it if extensionBeforeAgentStart throws", async () => {
    const prepended: UiMessage = {
      id: "subagent-completion-turn-2-d1",
      turnId: "turn-2",
      role: "tool",
      content: "",
      toolName: "TaskReport",
      toolCallId: "subagent-completion-turn-2-d1",
      toolArgs: { delegationIds: ["d1"] },
      toolStatus: "success",
      status: "complete",
      createdAt: new Date().toISOString(),
      toolResult: {
        content: [{ type: "text", text: "Subagent finished with FINDING_99." }],
      },
    };
    const seenContexts: unknown[] = [];
    const runtime = new DesktopAgentRuntime({
      host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "session-prepend",
      mode: "agent",
      provider: testProvider,
      commandShell: testShell,
      thinkingLevel: "off",
      onEvent: () => {},
    });
    const internals = runtime as unknown as RuntimeInternals;
    internals.agent.streamFunction = (_model, context) => {
      seenContexts.push(context.messages);
      return pushMessageStream(
        Promise.resolve(makeAssistantMessage([{ type: "text", text: "Ack." }])),
      );
    };

    try {
      await runtime.prompt(
        { text: "Resume now", forkPrependCompletion: prepended },
        "user-2",
        "turn-2",
      );
      expect(seenContexts).toHaveLength(1);
      const msgs = seenContexts[0] as Array<{ role: string }>;
      const toolIdx = msgs.findIndex((m) => m.role === "toolResult");
      const userIdx = msgs.findIndex((m) => m.role === "user");
      expect(toolIdx).toBeGreaterThanOrEqual(0);
      expect(userIdx).toBeGreaterThan(toolIdx);
      expect(JSON.stringify(msgs[toolIdx])).toContain("FINDING_99");
      expect(internals.fullEntries.filter((e) => e.id === prepended.id)).toHaveLength(1);

      // Rebuilt runtime whose restored history already contains `prepended` must not duplicate it.
      const rebuilt = new DesktopAgentRuntime({
        host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
        sessionId: "session-prepend-rebuilt",
        mode: "agent",
        provider: testProvider,
        commandShell: testShell,
        thinkingLevel: "off",
        history: [prepended],
        onEvent: () => {},
      });
      const rebuiltContexts: unknown[] = [];
      (rebuilt as unknown as RuntimeInternals).agent.streamFunction = (_model, context) => {
        rebuiltContexts.push(context.messages);
        return pushMessageStream(
          Promise.resolve(makeAssistantMessage([{ type: "text", text: "Ack rebuilt." }])),
        );
      };
      try {
        await rebuilt.prompt(
          { text: "Resume rebuilt", forkPrependCompletion: prepended },
          "user-3",
          "turn-3",
        );
        const rebuiltMsgs = rebuiltContexts[0] as Array<{ role: string }>;
        const rebuiltToolIdx = rebuiltMsgs.findIndex((m) => m.role === "toolResult");
        const rebuiltUserIdx = rebuiltMsgs.findIndex((m) => m.role === "user");
        expect(rebuiltMsgs.filter((m) => m.role === "toolResult")).toHaveLength(1);
        expect(rebuiltUserIdx).toBeGreaterThan(rebuiltToolIdx);
        expect(
          (rebuilt as unknown as RuntimeInternals).fullEntries.filter((e) => e.id === prepended.id),
        ).toHaveLength(1);
      } finally {
        await rebuilt.dispose();
      }

      // extensionBeforeAgentStart throw retains forkPrependEntries in fullEntries.
      const extRuntime = new DesktopAgentRuntime({
        host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
        sessionId: "session-prepend-ext-throw",
        mode: "agent",
        provider: testProvider,
        commandShell: testShell,
        thinkingLevel: "off",
        onEvent: () => {},
      });
      const extInternals = extRuntime as unknown as RuntimeInternals & {
        extensionBeforeAgentStart: () => Promise<void>;
      };
      extInternals.extensionBeforeAgentStart = async () => {
        throw new Error("ext boom");
      };
      try {
        await expect(
          extRuntime.prompt(
            { text: "Ext throw", forkPrependCompletion: prepended },
            "user-4",
            "turn-4",
          ),
        ).rejects.toThrow("ext boom");
        expect(extInternals.fullEntries.filter((e) => e.id === prepended.id)).toHaveLength(1);
      } finally {
        await extRuntime.dispose();
      }
    } finally {
      await runtime.dispose();
    }
  });
});
