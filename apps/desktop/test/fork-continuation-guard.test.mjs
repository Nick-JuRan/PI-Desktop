import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  FORK_MAX_CONSECUTIVE_AUTO_CONTINUATIONS,
  FORK_MAX_CONSECUTIVE_FAILURES,
  FORK_MAX_CONSECUTIVE_IDENTICAL_FAILURES,
  FORK_MAX_CONTINUATIONS_PER_WINDOW,
  FORK_RAPID_LOOP_WINDOW_MS,
  createForkContinuationCircuitBreaker,
  createForkContinuationPauseManager,
  withForkSubagentDeliveryNote,
} = await import("../electron/main/fork/continuation-guard.ts");
const {
  backgroundContinuationRequest,
  createBackgroundContinuationCoordinator,
  subagentBatchCompletionMessage,
} = await import("../electron/main/runtime/background-continuations.ts");
const {
  createSubagentContinuationCoordinator,
  sessionHasPendingBackgroundWork,
} = await import("../electron/main/runtime/subagent-continuations.ts");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { IPC } = await import("@pi-desktop/shared");

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, maxWaitMs = 2000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await pause(10);
  }
  assert.fail("condition not reached within timeout");
}

function makeDelivery(id) {
  return {
    delegationId: id,
    agentName: "explorer",
    status: "completed",
    report: `Report ${id}`,
    turns: 1,
    toolCalls: 1,
    durationMs: 100,
    modelId: "test-model",
  };
}

test("fork circuit breaker enforces constants, precedence, streak reset, and window expiry", () => {
  assert.equal(FORK_MAX_CONSECUTIVE_AUTO_CONTINUATIONS, 30);
  assert.equal(FORK_MAX_CONSECUTIVE_IDENTICAL_FAILURES, 3);
  assert.equal(FORK_MAX_CONSECUTIVE_FAILURES, 5);
  assert.equal(FORK_RAPID_LOOP_WINDOW_MS, 60_000);
  assert.equal(FORK_MAX_CONTINUATIONS_PER_WINDOW, 8);

  let clock = 1_000;
  const breaker = createForkContinuationCircuitBreaker({ now: () => clock });

  // Simultaneous thresholds: identical_failures > consecutive_failures > rapid_loop > max_consecutive.
  const sim1 = createForkContinuationCircuitBreaker({
    maxIdenticalFailures: 2,
    maxConsecutiveFailures: 2,
    maxContinuationsPerWindow: 2,
    maxConsecutive: 2,
    now: () => clock,
  });
  assert.equal(sim1.recordContinuation("s", "ERR"), true);
  assert.equal(sim1.recordContinuation("s", "ERR"), false);
  assert.equal(sim1.getTripReason("s"), "identical_failures");

  const sim2 = createForkContinuationCircuitBreaker({
    maxIdenticalFailures: 5,
    maxConsecutiveFailures: 2,
    maxContinuationsPerWindow: 2,
    maxConsecutive: 2,
    now: () => clock,
  });
  assert.equal(sim2.recordContinuation("s", "ERR_A"), true);
  assert.equal(sim2.recordContinuation("s", "ERR_B"), false);
  assert.equal(sim2.getTripReason("s"), "consecutive_failures");

  const sim3 = createForkContinuationCircuitBreaker({
    maxIdenticalFailures: 5,
    maxConsecutiveFailures: 5,
    maxContinuationsPerWindow: 2,
    maxConsecutive: 2,
    now: () => clock,
  });
  assert.equal(sim3.recordContinuation("s"), true);
  assert.equal(sim3.recordContinuation("s"), false);
  assert.equal(sim3.getTripReason("s"), "rapid_loop");

  // Success resets failure streaks.
  clock = 10_000;
  breaker.recordContinuation("s-streak", "E1");
  breaker.recordContinuation("s-streak", "E2");
  breaker.recordContinuation("s-streak", "E3");
  breaker.recordContinuation("s-streak", "E4");
  breaker.recordContinuation("s-streak"); // reset failure streaks
  clock += 70_000;
  breaker.recordContinuation("s-streak", "E1");
  assert.equal(breaker.isTripped("s-streak"), false);

  // Sliding window expiry prevents rapid_loop when spaced past window.
  clock = 200_000;
  for (let i = 0; i < 7; i++) {
    assert.equal(breaker.recordContinuation("s-win"), true);
    clock += 1_000;
  }
  clock += 60_000; // expire all previous timestamps
  assert.equal(breaker.recordContinuation("s-win"), true);
  assert.equal(breaker.isTripped("s-win"), false);

  // Max consecutive triggers at 30 when spaced outside window.
  clock = 1_000_000;
  for (let i = 0; i < 29; i++) {
    assert.equal(breaker.recordContinuation("s-max"), true);
    clock += 15_000;
  }
  assert.equal(breaker.recordContinuation("s-max"), false);
  assert.equal(breaker.getTripReason("s-max"), "max_consecutive");
  breaker.recordUserPrompt("s-max");
  assert.equal(breaker.isTripped("s-max"), false);
  assert.equal(breaker.getTripReason("s-max"), undefined);
});

test("withForkSubagentDeliveryNote shallow-clones without mutation and scopes recovery IDs to turnId", () => {
  const original = subagentBatchCompletionMessage("turn-1", [makeDelivery("d1")]);
  const originalText = original.toolResult.content[0].text;
  const wrapped = withForkSubagentDeliveryNote(original);
  assert.notEqual(wrapped, original);
  assert.notEqual(wrapped.toolResult.content, original.toolResult.content);
  assert.equal(original.toolResult.content[0].text, originalText);
  assert.equal(wrapped.id, "subagent-completion-d1");
  assert.equal(wrapped.toolCallId, "subagent-completion-d1");
  assert.match(wrapped.toolResult.content[0].text, /TaskReport is a system-delivered result envelope/);
  assert.match(wrapped.toolResult.content[0].text, /Never invoke TaskReport/);
  assert.equal(withForkSubagentDeliveryNote(wrapped), wrapped);

  const scoped = withForkSubagentDeliveryNote(original, { turnId: "turn-99" });
  assert.equal(scoped.id, "subagent-completion-turn-99-d1");
  assert.equal(scoped.toolCallId, "subagent-completion-turn-99-d1");
  assert.equal(original.id, "subagent-completion-d1");
  assert.equal(withForkSubagentDeliveryNote(scoped, { turnId: "turn-99" }).id, "subagent-completion-turn-99-d1");
});

test("pause manager covers all 4 templates, error logging, partial chunked ack, clearSession, and dispose", async () => {
  const toasts = [];
  const appended = [];
  const events = [];
  const logs = [];
  let failSecondAckChunk = true;
  let clock = 0;

  const pendingIds = Array.from({ length: 120 }, (_, i) => `d-${i}`);
  const pendingItems = pendingIds.map((id) => makeDelivery(id));
  const breaker = createForkContinuationCircuitBreaker({
    maxIdenticalFailures: 2,
    maxConsecutiveFailures: 3,
    maxContinuationsPerWindow: 4,
    maxConsecutive: 5,
    now: () => clock,
  });

  let throwToast = false;
  let throwAppend = false;
  const manager = createForkContinuationPauseManager({
    getHost: () => ({
      async call(method, params) {
        if (throwAppend) throw new Error("append failed");
        if (method === "session.appendMessage") appended.push(params);
        return { ok: true };
      },
    }),
    getSidecar: () => ({
      async call(method, params) {
        if (method === "agent.listPendingSubagentDeliveries") {
          return { sessions: [{ sessionId: "s-chunk", ids: pendingIds }] };
        }
        if (method === "agent.claimSubagentDeliveries") {
          return { deliveries: pendingItems };
        }
        if (method === "agent.ackSubagentDeliveries") {
          if (failSecondAckChunk && params.ids.length === 20) {
            throw new Error("chunk 2 lost");
          }
          return { ok: true, acknowledged: params.ids };
        }
        if (method === "agent.requeueSubagentDeliveries") {
          return { ok: true };
        }
        assert.fail(`unexpected sidecar call ${method}`);
      },
    }),
    sendToast: (msg) => {
      if (throwToast) throw new Error("toast failed");
      toasts.push(msg);
    },
    emitAgentEvent: (env) => events.push(env),
    getLocale: () => "en",
    log: (msg, err) => logs.push(`${msg}:${String(err)}`),
    circuitBreaker: breaker,
  });

  // Trigger all 4 distinct trip reasons.
  breaker.recordContinuation("s-id", "X");
  breaker.recordContinuation("s-id", "X");
  await manager.pauseOnCircuitBreak("s-id", ["a"]);
  assert.match(toasts.at(-1), /identical failures/i);

  breaker.recordContinuation("s-cf", "A");
  breaker.recordContinuation("s-cf", "B");
  breaker.recordContinuation("s-cf", "C");
  await manager.pauseOnCircuitBreak("s-cf", ["a", "b"]);
  assert.match(toasts.at(-1), /consecutive failures/i);
  assert.doesNotMatch(toasts.at(-1), /repeated consecutive/i);

  for (let i = 0; i < 4; i++) breaker.recordContinuation("s-rl");
  await manager.pauseOnCircuitBreak("s-rl", ["a", "b", "c"]);
  assert.match(toasts.at(-1), /rapid repeated runs/i);

  const mcBreaker = createForkContinuationCircuitBreaker({
    maxConsecutive: 2,
    maxContinuationsPerWindow: 99,
    now: () => clock,
  });
  mcBreaker.recordContinuation("s-mc");
  mcBreaker.recordContinuation("s-mc");
  const mcToasts = [];
  const mcManager = createForkContinuationPauseManager({
    getHost: () => null,
    getSidecar: () => null,
    sendToast: (m) => mcToasts.push(m),
    emitAgentEvent: () => {},
    getLocale: () => "en",
    log: () => {},
    circuitBreaker: mcBreaker,
  });
  await mcManager.pauseOnCircuitBreak("s-mc", ["a"]);
  assert.match(mcToasts[0], /consecutive run limit/i);

  // Throwing toast & appendMessage are logged safely without rejecting.
  throwToast = true;
  throwAppend = true;
  await manager.pauseOnCircuitBreak("s-err", ["x"]);
  assert.equal(manager.isPaused("s-err"), true);
  assert.ok(logs.some((l) => l.includes("pause toast")));
  assert.ok(logs.some((l) => l.includes("pause notice")));
  throwToast = false;
  throwAppend = false;

  // Partial chunked ack returns only the 20 unacked IDs, and retry acks them cleanly.
  const claim = await manager.claimPausedSubagentDeliveries("s-chunk");
  assert.deepEqual(await claim.ack(), pendingIds.slice(100));
  failSecondAckChunk = false;
  assert.deepEqual(await claim.ack(), []);

  // clearSession and dispose clear pause state.
  manager.clearSession("s-id");
  assert.equal(manager.isPaused("s-id"), false);
  manager.dispose();
  assert.equal(manager.isPaused("s-cf"), false);
});

test("coordinators honor pause and suppress actions, skip bash toast when tripped, and ignore paused deliveries in pending check", async () => {
  let suppressedCalls = 0;
  let bashFailedCalls = 0;
  let bashNotifies = 0;
  const drained = [];
  let blockAction = "pause";
  let paused = false;

  const breaker = createForkContinuationCircuitBreaker({ maxConsecutive: 1 });
  breaker.recordContinuation("s1");

  const subSidecar = {
    async call(method) {
      if (method === "agent.listPendingSubagentDeliveries") {
        return { sessions: [{ sessionId: "s1", ids: ["d1"] }] };
      }
      if (method === "agent.suppressSubagentDeliveries") {
        suppressedCalls += 1;
        return { ok: true };
      }
      assert.fail(`unexpected subagent call ${method}`);
    },
  };
  const sharedHost = {};
  const bashHost = {
    async call(method) {
      if (method === "backgroundContinuations.list") {
        return { tasks: [{ id: "b1", sessionId: "s1" }] };
      }
      if (method === "backgroundContinuations.fail") {
        bashFailedCalls += 1;
        return { ok: true };
      }
      assert.fail(`unexpected bash call ${method}`);
    },
  };

  const subCoordinator = createSubagentContinuationCoordinator({
    getSidecar: () => subSidecar,
    getHost: () => sharedHost,
    isQuitting: () => false,
    log: assert.fail,
    circuitBreaker: breaker,
    isBreakerPaused: () => paused,
    onCircuitBreakerBlock: async () => {
      if (blockAction === "pause") paused = true;
      return blockAction;
    },
    onSessionSettledWithoutStart: (sid) => drained.push(`sub:${sid}`),
    debounceMs: 10,
    start: assert.fail,
  });

  const bashCoordinator = createBackgroundContinuationCoordinator({
    getHost: () => bashHost,
    isQuitting: () => false,
    log: assert.fail,
    circuitBreaker: breaker,
    isBreakerPaused: () => paused,
    onSettledNotify: () => {
      bashNotifies += 1;
    },
    onCircuitBreakerBlock: async () => {
      if (blockAction === "pause") paused = true;
      return blockAction;
    },
    onSessionSettledWithoutStart: (sid) => drained.push(`bash:${sid}`),
    debounceMs: 10,
    start: assert.fail,
  });

  try {
    subCoordinator.wake();
    await until(() => drained.includes("sub:s1"));
    assert.equal(suppressedCalls, 0);

    // Bash coordinator skips silently when already paused, never firing onSettledNotify.
    bashCoordinator.wake();
    await pause(50);
    assert.equal(bashFailedCalls, 0);
    assert.equal(bashNotifies, 0);

    // Fresh trip on bash coordinator still skips onSettledNotify before pausing.
    paused = false;
    bashCoordinator.wake();
    await until(() => drained.includes("bash:s1"));
    assert.equal(bashFailedCalls, 0);
    assert.equal(bashNotifies, 0);

    // onCircuitBreakerBlock returning "suppress" falls back to upstream suppress/fail.
    paused = false;
    blockAction = "suppress";
    subCoordinator.wake();
    await until(() => suppressedCalls === 1);
    bashCoordinator.wake();
    await until(() => bashFailedCalls === 1);

    // sessionHasPendingBackgroundWork: negative control (unpaused -> true), paused pending -> false, paused running -> true.
    const pendingSidecar = {
      async call() {
        return { subagents: [{ status: "completed" }], pendingDeliveryCount: 2, hasActiveOrPending: true };
      },
    };
    const pendingHost = {
      async call(method) {
        if (method === "backgroundContinuations.list") return { tasks: [{ id: "b1", sessionId: "s1" }] };
        return { tasks: [] };
      },
    };
    assert.equal(await sessionHasPendingBackgroundWork("s1", () => pendingSidecar, () => pendingHost), true);
    assert.equal(await sessionHasPendingBackgroundWork("s1", () => pendingSidecar, () => pendingHost, { isBreakerPaused: () => true }), false);
    assert.equal(
      await sessionHasPendingBackgroundWork(
        "s1",
        () => ({ async call() { return { subagents: [{ status: "running" }], pendingDeliveryCount: 1 }; } }),
        () => ({ async call() { return { tasks: [] }; } }),
        { isBreakerPaused: () => true },
      ),
      true,
    );
    assert.equal(
      await sessionHasPendingBackgroundWork(
        "s1",
        () => ({ async call() { return { subagents: [], pendingDeliveryCount: 0 }; } }),
        () => ({ async call(m) { return m === "backgroundTasks.list" ? { tasks: [{ sessionId: "s1", state: "running", kind: "yielded" }] } : { tasks: [] }; } }),
        { isBreakerPaused: () => true },
      ),
      true,
    );
  } finally {
    subCoordinator.dispose();
    bashCoordinator.dispose();
  }
});

async function ipcFixture({
  failPrepend = false,
  failUserAppend = false,
  failPrompt = false,
  promptAccepted = true,
  failAck = false,
  failRequeue = false,
  startPaused = true,
} = {}) {
  const handlers = new Map();
  const appended = [];
  const emitted = [];
  const prompts = [];
  const logs = [];
  const acked = [];
  const requeued = [];
  const queuedPendingAcks = [];
  const breaker = createForkContinuationCircuitBreaker({ maxConsecutive: 1 });
  let pausedAtCheck = null;

  if (startPaused) breaker.recordContinuation("s1");
  const host = {
    async call(method, params) {
      if (method === "settings.get") return {};
      if (method === "session.get") return { session: { id: "s1", mode: "agent", messages: [] } };
      if (method === "session.beginTurn") return { turnId: "turn-rec-1" };
      if (method === "session.appendMessage") {
        if (failPrepend && params.message.role === "tool") throw new Error("prepend boom");
        if (failUserAppend && params.message.role === "user") throw new Error("user boom");
        appended.push(params.message);
        return { insertedUserMessageId: params.message.id };
      }
      if (method === "session.truncateFrom") return { ok: true };
      if (method === "backgroundContinuations.cancel") return { ok: true };
      if (method === "backgroundTasks.stopSession") return { ok: true };
      assert.fail(`unexpected host call ${method}`);
    },
  };
  const sidecar = {
    setProjectInstructionRoot() {},
    clearProjectInstructionRoot() {},
    clearVendorAuthBindings() {},
    async call(method, params) {
      if (method === "agent.listPendingSubagentDeliveries") {
        pausedAtCheck = pauseManager.isPaused("s1");
        return { sessions: [{ sessionId: "s1", ids: ["d1"] }] };
      }
      if (method === "agent.claimSubagentDeliveries") {
        return { deliveries: [makeDelivery("d1")] };
      }
      if (method === "agent.ackSubagentDeliveries") {
        if (failAck) throw new Error("ack boom");
        acked.push(...params.ids);
        return { ok: true, acknowledged: params.ids };
      }
      if (method === "agent.requeueSubagentDeliveries") {
        if (failRequeue) throw new Error("requeue boom");
        requeued.push(...params.deliveries.map((d) => d.delegationId));
        return { ok: true };
      }
      if (method === "agent.prompt") {
        prompts.push(params);
        if (failPrompt) throw new Error("prompt boom");
        return { accepted: promptAccepted, turnId: "turn-rec-1" };
      }
      if (method === "agent.abort") return { ok: true };
      if (method === "agent.disposeSession") return { ok: true };
      if (method === "agent.stopSubagents") return { pending: [] };
      if (method === "agent.listSubagents") return { subagents: [], pendingDeliveryCount: 0, hasActiveOrPending: false };
      assert.fail(`unexpected sidecar call ${method}`);
    },
  };
  const pauseManager = createForkContinuationPauseManager({
    getHost: () => host,
    getSidecar: () => sidecar,
    sendToast: () => {},
    emitAgentEvent: (e) => emitted.push(e),
    getLocale: () => "en",
    log: (m, e) => logs.push(`${m}:${String(e)}`),
    circuitBreaker: breaker,
    onAckPending: (sid, ids) => queuedPendingAcks.push({ sid, ids }),
  });
  if (startPaused) await pauseManager.pauseOnCircuitBreak("s1", ["d1"]);

  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => sidecar,
    getAgentHostBridge: () => null,
    logger: { app: (_cat, level, msg, extra) => logs.push(`${level}:${msg}:${extra?.data ?? ""}`) },
    agentExtensions: { cancelPrompts() {} },
    cancelSessionTools() {},
    persistenceOutbox: { flush: async () => {} },
    dataDir: "/unused",
    activeTurns: new Map(),
    completionNoticeTurns: new Set(),
    recordTurnStart() {},
    isTurnDispatchable: () => true,
    activeTurnUsages: new Map(),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "p",
      modelId: "m",
      sidecarParams: { sessionId: "s1", mode: "agent", provider: { modelConfig: { input: ["text"] } } },
    }),
    acquireSessionOperation: async () => () => {},
    finishTurn: async () => {},
    lockAbortReason() {},
    finishApprovedExecution: async () => {},
    dispatchApprovedPlan: async () => {},
    dispatchExecutionForProposal: async () => {},
    emitAgentEvent: (e) => emitted.push(e),
    setNotificationViewingSessionId() {},
    optionalWorkspaceRoot: async () => null,
    composerCommandService: { buildComposerCommands: async () => [] },
    turnSkillSources: { published: () => undefined, current: async () => [] },
    loadComposerTemplatesCached: async () => [],
    modeRuns: {
      definitionForPrompt: async () => undefined,
      canContinue: async () => true,
      prepareTurn: async () => undefined,
      abandonTurn: async () => {},
      replaceGoal: async () => {},
      resetGoalInput: async () => {},
    },
    continuationCircuitBreaker: breaker,
    forkPauseManager: pauseManager,
  });

  return {
    host,
    handlers,
    appended,
    emitted,
    prompts,
    logs,
    acked,
    requeued,
    queuedPendingAcks,
    breaker,
    pauseManager,
    getPausedAtCheck: () => pausedAtCheck,
  };
}

test("registerAgentIpc stays paused during claim, prepends turn-scoped recovery row, handles truncation/failures/ack-retry/abort, and wraps normal subagent deliveries", async () => {
  // Happy path
  const ok = await ipcFixture();
  const res = await ok.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s1", content: "Resume" });
  assert.equal(res.accepted, true);
  assert.equal(ok.getPausedAtCheck(), true, "must stay paused until agent.prompt accepts");
  assert.equal(ok.pauseManager.isPaused("s1"), false);
  assert.equal(ok.breaker.isTripped("s1"), false);
  assert.deepEqual(ok.acked, ["d1"]);
  assert.equal(ok.appended.length, 3);
  assert.equal(ok.appended[0].role, "system");
  assert.equal(ok.appended[0].modelSystem, undefined);
  assert.equal(ok.appended[1].role, "tool");
  assert.equal(ok.appended[1].id, "subagent-completion-turn-rec-1-d1");
  assert.equal(ok.appended[1].toolCallId, "subagent-completion-turn-rec-1-d1");
  assert.equal(ok.appended[2].role, "user");
  assert.equal(ok.prompts[0].forkPrependCompletion.id, "subagent-completion-turn-rec-1-d1");

  // Truncation skips prepend and resets cleanly after acceptance
  const trunc = await ipcFixture();
  await trunc.handlers.get(IPC.invoke.agentPrompt)({
    sessionId: "s1",
    content: "Regenerate",
    truncateBefore: 0,
  });
  assert.equal(trunc.prompts[0].forkPrependCompletion, undefined);
  assert.equal(trunc.pauseManager.isPaused("s1"), false);
  assert.equal(trunc.breaker.isTripped("s1"), false);

  // Failure paths keep breaker tripped & paused, requeue, and log requeue failures
  for (const opts of [
    { failUserAppend: true, failRequeue: true },
    { promptAccepted: false },
    { failPrompt: true },
  ]) {
    const f = await ipcFixture(opts);
    if (opts.promptAccepted === false) {
      await f.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s1", content: "Try" });
    } else {
      await assert.rejects(f.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s1", content: "Try" }));
    }
    assert.equal(f.pauseManager.isPaused("s1"), true);
    assert.equal(f.breaker.isTripped("s1"), true);
    if (opts.failRequeue) {
      assert.ok(f.logs.some((l) => l.includes("paused subagent delivery requeue failed")));
    } else {
      assert.deepEqual(f.requeued, ["d1"]);
    }
  }

  // Prepend append failure requeues claim while user prompt proceeds cleanly
  const prepFail = await ipcFixture({ failPrepend: true });
  await prepFail.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s1", content: "Go" });
  assert.deepEqual(prepFail.requeued, ["d1"]);
  assert.equal(prepFail.prompts[0].forkPrependCompletion, undefined);

  // Ack failure after accepted prompt queues IDs into pendingAcks retry path
  const ackFail = await ipcFixture({ failAck: true });
  await ackFail.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s1", content: "Go" });
  assert.deepEqual(ackFail.queuedPendingAcks, [{ sid: "s1", ids: ["d1"] }]);

  // agent.abort clears pause state only for scope === "all"
  const ab = await ipcFixture();
  await ab.handlers.get(IPC.invoke.agentAbort)({ sessionId: "s1", scope: "turn" });
  assert.equal(ab.pauseManager.isPaused("s1"), true);
  await ab.handlers.get(IPC.invoke.agentAbort)({ sessionId: "s1", scope: "all" });
  assert.equal(ab.pauseManager.isPaused("s1"), false);

  // Non-paused background subagent delivery still gets withForkSubagentDeliveryNote
  const bg = await ipcFixture({ startPaused: false });
  await bg.handlers.get(IPC.invoke.agentPrompt)(
    backgroundContinuationRequest(
      { sessionId: "s1", content: "" },
      { kind: "subagent", id: "d1", ids: ["d1"], deliveries: [makeDelivery("d1")], host: bg.host },
    ),
  );
  assert.equal(bg.prompts[0].backgroundCompletion.id, "subagent-completion-d1");
  assert.match(bg.prompts[0].backgroundCompletion.toolResult.content[0].text, /Never invoke TaskReport/);
});
