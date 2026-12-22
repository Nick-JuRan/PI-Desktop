import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
import { readFileSync } from "node:fs";
import ts from "typescript";
const { api } = await import("../src/lib/api.ts");
const workPanelResize = await import("../src/lib/work-panel-resize.ts");
const fileManagerDefaults = await import("../src/lib/project-file-manager-tab.ts");
const projectPluginViewCarry = await import("../src/lib/project-plugin-view-carry.ts");
const workPanelTabs = await import("../src/lib/work-panel-tabs.ts");
const {
  clearDelegateCallsNeedHydration,
  delegateBodyItemsMissing,
  delegateCallNeedsHydration,
  hasLoadedDelegateBodyRows,
  isDelegateViewerOpen,
  isStructuralDelegateEvent,
  isStructuralDelegateRow,
  mergeFetchedDelegateRows,
  shouldIngestLiveDelegateEvent,
} = await import("../src/fork/delegate-rows/live-gate.ts");
const { applyBatchedStreamEvents } = await import("../src/fork/delegate-rows/batch-flush.ts");
const {
  _getSharedClockStateForTest,
  subscribeSharedSecondClock,
} = await import("../src/fork/delegate-rows/shared-clock.ts");
const { registerOpenInlineDock } = await import("../src/fork/delegate-rows/unload.ts");
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const { createTranscriptSlice } = await import("../src/stores/slices/transcript-slice.ts");
const { getTranscriptProjection } = await import("../src/lib/transcript-projection.ts");
const { registerSessionMessageReplacement } = await import("../src/lib/session-transcript-updates.ts");
const { capToolResultForDisplay } = await import("../src/lib/tool-result-display.ts");

const row = (id, extra = {}) => ({
  id,
  role: "tool",
  content: id,
  createdAt: "2026-12-22T00:00:00.000Z",
  status: "complete",
  ...extra,
});

const task = (id, delegationId, status = "running", extra = {}) =>
  row(id, {
    toolName: "Task",
    toolCallId: id,
    toolStatus: status === "running" ? "running" : "success",
    toolArgs: { task: `brief ${id}`, agent: "patent-reader" },
    toolResult: { details: { delegationId, status } },
    ...extra,
  });

function createRuntime() {
  const toolStarts = new Map();
  const background = [];
  return {
    toolStarts,
    background,
    liveSessionTranscripts: new Set(),
    sessionTranscriptCache: new Map(),
    submittedComposerDrafts: new Map(),
    nextPlanSyncGeneration: () => 1,
    recordToolStart: (id, value) => toolStarts.set(id, value),
    getToolStart: (id) => toolStarts.get(id),
    removeToolStart: (id) => toolStarts.delete(id),
    cacheSessionTranscript: (id, rows) => runtimeCache.set(id, rows),
    cacheBackgroundTranscriptEvent: (env) => background.push(env),
  };
}
const runtimeCache = new Map();

test("classifies Type S structural delegate events separately from Type B body events", () => {
  const taskStart = {
    sessionId: "s1",
    ts: 1,
    parentToolCallId: "task-1",
    event: { type: "tool_start", toolCallId: "task-2", toolName: "Task", args: {} },
  };
  assert.equal(isStructuralDelegateEvent(taskStart), true);

  const bodyStart = {
    sessionId: "s1",
    ts: 2,
    parentToolCallId: "task-1",
    event: { type: "tool_start", toolCallId: "read-1", toolName: "read", args: {} },
  };
  assert.equal(isStructuralDelegateEvent(bodyStart), false);

  const taskEndFromStart = {
    sessionId: "s1",
    ts: 3,
    parentToolCallId: "task-1",
    event: { type: "tool_end", toolCallId: "task-2", result: {} },
  };
  assert.equal(
    isStructuralDelegateEvent(taskEndFromStart, (id) =>
      id === "task-2" ? { toolName: "Task" } : undefined,
    ),
    true,
  );

  // Even if tool_start was missed on reload, a Task handle result counts as Type S.
  const taskEndFromHandle = {
    sessionId: "s1",
    ts: 4,
    parentToolCallId: "task-1",
    event: {
      type: "tool_end",
      toolCallId: "task-2",
      result: { details: { delegationId: "del-2", status: "completed" } },
    },
  };
  assert.equal(isStructuralDelegateEvent(taskEndFromHandle), true);

  // TaskWait / TaskList carry `results` arrays and are NOT Type S start rows.
  const lifecycleEnd = {
    sessionId: "s1",
    ts: 5,
    parentToolCallId: "task-1",
    event: {
      type: "tool_end",
      toolCallId: "wait-1",
      result: { details: { delegationId: "del-2", results: [] } },
    },
  };
  assert.equal(isStructuralDelegateEvent(lifecycleEnd), false);

  // TaskSend queued handles include `instructionId` and must not be classified as Type S.
  const taskSendEnd = {
    sessionId: "s1",
    ts: 5.5,
    parentToolCallId: "task-1",
    event: {
      type: "tool_end",
      toolCallId: "send-1",
      result: { details: { delegationId: "del-2", instructionId: "inst-1" } },
    },
  };
  assert.equal(isStructuralDelegateEvent(taskSendEnd), false);

  const messageEndTask = {
    sessionId: "s1",
    ts: 6,
    event: { type: "message_end", message: task("task-2", "del-2", "completed", { parentToolCallId: "task-1" }) },
  };
  assert.equal(isStructuralDelegateEvent(messageEndTask), true);
  assert.equal(isStructuralDelegateRow(task("task-2", "del-2")), true);
  assert.equal(isStructuralDelegateRow(row("r1", { toolName: "read" })), false);
});

test("gates unopened Type B events while always passing Type S and interactive prompts", () => {
  const messages = [task("task-1", "del-1", "running")];
  const closedState = {
    activeSessionId: "s1",
    messages,
    workPanelOpen: false,
    workPanelTabs: [{ id: "subagent:del-1" }],
  };
  assert.equal(isDelegateViewerOpen(closedState, "s1", "task-1"), false);

  const bodyEvent = {
    sessionId: "s1",
    ts: 1,
    parentToolCallId: "task-1",
    event: { type: "tool_start", toolCallId: "read-1", toolName: "read", args: {} },
  };
  assert.equal(shouldIngestLiveDelegateEvent(bodyEvent, closedState), false);

  const nestedTaskEvent = {
    sessionId: "s1",
    ts: 2,
    parentToolCallId: "task-1",
    event: { type: "tool_start", toolCallId: "task-2", toolName: "Task", args: {} },
  };
  assert.equal(shouldIngestLiveDelegateEvent(nestedTaskEvent, closedState), true);

  const permissionEvent = {
    sessionId: "s1",
    ts: 3,
    parentToolCallId: "task-1",
    event: {
      type: "tool_permission_request",
      request: { id: "perm-1", sessionId: "s1", toolCallId: "read-1", toolName: "read", args: {} },
    },
  };
  assert.equal(shouldIngestLiveDelegateEvent(permissionEvent, closedState), true);

  const askEvent = {
    sessionId: "s1",
    ts: 4,
    parentToolCallId: "task-1",
    event: {
      type: "asktool_request",
      request: { id: "ask-1", sessionId: "s1", toolCallId: "ask-call", questions: [] },
    },
  };
  assert.equal(shouldIngestLiveDelegateEvent(askEvent, closedState), true);

  const openPanelState = { ...closedState, workPanelOpen: true };
  assert.equal(isDelegateViewerOpen(openPanelState, "s1", "task-1"), true);
  assert.equal(shouldIngestLiveDelegateEvent(bodyEvent, openPanelState), true);

  // Collapsed panel gates Type B off even when the tab entry stays in workPanelTabs.
  const collapsedState = { ...closedState, workPanelOpen: false };
  assert.equal(shouldIngestLiveDelegateEvent(bodyEvent, collapsedState), false);

  // Inline dock opens ingestion even with the work panel closed.
  const unregister = registerOpenInlineDock("s1", "task-1");
  try {
    assert.equal(isDelegateViewerOpen(closedState, "s1", "task-1"), true);
    assert.equal(shouldIngestLiveDelegateEvent(bodyEvent, closedState), true);
  } finally {
    unregister();
  }
  assert.equal(shouldIngestLiveDelegateEvent(bodyEvent, closedState), false);
});

test("closing a running delegate unloads body rows and re-engages the live gate in events-slice", () => {
  const state = {
    activeSessionId: "s1",
    messages: [task("task-1", "del-1", "running"), row("d1", { parentToolCallId: "task-1" })],
    retainedTranscripts: {},
    sessionHistory: {},
    agentStatuses: {},
    runningSessions: { s1: true },
    workPanelOpen: true,
    workPanelTabs: [{ id: "subagent:del-1" }],
    pendingPermissions: {},
    pendingAsks: {},
    askDrafts: {},
    isRunning: true,
    showToast: () => {},
  };
  const runtime = createRuntime();
  const harness = {
    get: () => state,
    set: (update) => Object.assign(state, typeof update === "function" ? update(state) : update),
  };
  const events = createEventsSlice({
    ...harness,
    runtime,
    withoutRecordKey: (record, key) => {
      const next = { ...record };
      delete next[key];
      return next;
    },
    sessionModeForPlanningState: () => "agent",
    openPlanArtifact: () => {},
    notifyInteractivePrompt: () => {},
    flushPendingSessionConfiguration: async () => {},
    assistantErrorMessage: (error) => row("err", { role: "assistant", content: error.message }),
    withCompactionMark: (marks, mark) => [...(marks ?? []), mark],
  });
  const transcript = createTranscriptSlice({ ...harness, runtime });

  // Open viewer ingests Type B tool_start + records toolStart.
  events.handleAgentEvent({
    sessionId: "s1",
    ts: 10,
    parentToolCallId: "task-1",
    event: { type: "tool_start", toolCallId: "read-1", toolName: "read", args: {} },
  });
  assert.equal(runtime.getToolStart("read-1")?.toolName, "read");
  assert.equal(state.messages.some((m) => m.id === "read-1"), true);

  // Close the running card's tab and unload.
  state.workPanelTabs = [];
  state.workPanelOpen = false;
  transcript.unloadDelegateRows("s1", ["task-1"]);
  assert.deepEqual(state.messages.map((m) => m.id), ["task-1"]);

  // Subsequent Type B events are gated out and do not populate toolStarts.
  events.handleAgentEvent({
    sessionId: "s1",
    ts: 20,
    parentToolCallId: "task-1",
    event: { type: "tool_start", toolCallId: "read-2", toolName: "read", args: {} },
  });
  assert.equal(runtime.getToolStart("read-2"), undefined);
  assert.equal(state.messages.some((m) => m.id === "read-2"), false);

  // Nested Type S Task events still ingest so the 3-level skeleton stays intact.
  events.handleAgentEvent({
    sessionId: "s1",
    ts: 25,
    parentToolCallId: "task-1",
    event: { type: "tool_start", toolCallId: "task-2", toolName: "Task", args: {} },
  });
  assert.equal(state.messages.some((m) => m.id === "task-2"), true);
});

test("hasLoadedDelegateBodyRows and delegateBodyItemsMissing ignore Type S skeleton rows", () => {
  const skeletonOnly = [
    task("task-1", "del-1"),
    task("task-2", "del-2", "running", { parentToolCallId: "task-1" }),
  ];
  assert.equal(hasLoadedDelegateBodyRows(skeletonOnly, "task-1"), false);
  assert.equal(
    delegateBodyItemsMissing({ items: [{ kind: "tool", message: skeletonOnly[1] }] }),
    true,
  );

  const withBody = [...skeletonOnly, row("d1", { parentToolCallId: "task-1" })];
  assert.equal(hasLoadedDelegateBodyRows(withBody, "task-1"), true);
  assert.equal(
    delegateBodyItemsMissing({ items: [{ kind: "tool", message: withBody[2] }] }),
    false,
  );
});

test("mergeFetchedDelegateRows places disk rows ahead of live rows without duplicates or downgrades", () => {
  const current = [
    task("task-1", "del-1", "running"),
    row("d3-live", { parentToolCallId: "task-1", status: "streaming", createdAt: "2026-12-22T00:00:03Z" }),
  ];
  const fetched = [
    row("d1", { parentToolCallId: "task-1", createdAt: "2026-12-22T00:00:01Z" }),
    row("d2", { parentToolCallId: "task-1", createdAt: "2026-12-22T00:00:02Z" }),
  ];
  const merged = mergeFetchedDelegateRows(current, fetched);
  assert.deepEqual(merged.map((m) => m.id), ["task-1", "d1", "d2", "d3-live"]);

  // Never downgrade a settled Task row with a stale running disk copy.
  const settledTask = task("task-2", "del-2", "completed", { parentToolCallId: "task-1" });
  const staleDiskTask = task("task-2", "del-2", "running", { parentToolCallId: "task-1" });
  const mergedTasks = mergeFetchedDelegateRows(
    [task("task-1", "del-1", "completed"), settledTask],
    [staleDiskTask],
  );
  assert.equal(mergedTasks.find((m) => m.id === "task-2")?.toolResult.details.status, "completed");

  // Re-merging identical rows preserves array identity.
  assert.equal(mergeFetchedDelegateRows(merged, fetched), merged);
});

test("applyBatchedStreamEvents merges multiple message_update and tool_update events in one pass", () => {
  const messages = [
    { id: "m1", role: "assistant", content: "hi", createdAt: "2026-12-22T00:00:00Z", status: "streaming" },
    { id: "m2", role: "assistant", content: "a", createdAt: "2026-12-22T00:00:01Z", status: "streaming" },
    row("t1", { toolCallId: "t1", toolName: "read", toolStatus: "running", status: "streaming", content: "" }),
  ];
  const next = applyBatchedStreamEvents(
    messages,
    [
      {
        sessionId: "s1",
        ts: 1,
        event: { type: "message_update", stream: "delta", deltaText: "!", message: { ...messages[0], content: "" } },
      },
      {
        sessionId: "s1",
        ts: 2,
        event: { type: "message_update", stream: "delta", deltaText: "b", message: { ...messages[1], content: "" } },
      },
      {
        sessionId: "s1",
        ts: 3,
        event: { type: "tool_update", toolCallId: "t1", partialResult: "partial output" },
      },
      {
        sessionId: "s1",
        ts: 4,
        event: { type: "message_update", stream: "delta", deltaText: "c", message: { ...messages[1], content: "" } },
      },
    ],
    capToolResultForDisplay,
  );
  assert.equal(next[0].content, "hi!");
  assert.equal(next[1].content, "abc");
  assert.equal(next[2].content, "partial output");
  assert.equal(messages[0].content, "hi", "original snapshot is not mutated");
  assert.equal(applyBatchedStreamEvents(next, [], capToolResultForDisplay), next);
});

test("shared clock runs one interval across multiple subscribers and clears on last unsubscribe", () => {
  const initial = _getSharedClockStateForTest();
  assert.deepEqual(
    { listenerCount: initial.listenerCount, timerActive: initial.timerActive, snapshot: initial.snapshot },
    { listenerCount: 0, timerActive: false, snapshot: 0 },
  );
  const unsub1 = subscribeSharedSecondClock(() => {});
  const unsub2 = subscribeSharedSecondClock(() => {});
  const active = _getSharedClockStateForTest();
  assert.equal(active.listenerCount, 2);
  assert.equal(active.timerActive, true);
  assert.ok(active.snapshot > 0);
  unsub1();
  assert.equal(_getSharedClockStateForTest().listenerCount, 1);
  assert.equal(_getSharedClockStateForTest().timerActive, true);
  unsub2();
  assert.deepEqual(_getSharedClockStateForTest(), { listenerCount: 0, timerActive: false, snapshot: 0 });
});

test("reopen hydration race marks gated and unloaded calls until loadDelegateRows settles", async () => {
  const sessionId = "s-hydrate";
  clearDelegateCallsNeedHydration(sessionId, ["task-1"]);
  const state = {
    activeSessionId: sessionId,
    messages: [task("task-1", "del-1", "running")],
    retainedTranscripts: {},
    sessionHistory: {},
    runningSessions: { [sessionId]: true },
    workPanelOpen: false,
    workPanelTabs: [],
    showToast: () => {},
  };
  const runtime = createRuntime();
  const harness = {
    get: () => state,
    set: (update) => Object.assign(state, typeof update === "function" ? update(state) : update),
  };
  const transcript = createTranscriptSlice({ ...harness, runtime });

  // Gating a Type B row marks the call as needing hydration.
  assert.equal(
    shouldIngestLiveDelegateEvent(
      {
        sessionId,
        ts: 1,
        parentToolCallId: "task-1",
        event: { type: "tool_start", toolCallId: "read-1", toolName: "read", args: {} },
      },
      state,
    ),
    false,
  );
  assert.equal(delegateCallNeedsHydration(sessionId, "task-1"), true);

  // Simulate a live Type B row arriving after openSubagentTab before SubagentTranscriptTab mounts.
  state.messages = [...state.messages, row("d-live", { parentToolCallId: "task-1", status: "streaming" })];
  assert.equal(hasLoadedDelegateBodyRows(state.messages, "task-1"), true);
  assert.equal(delegateCallNeedsHydration(sessionId, "task-1"), true);

  const originalGet = api.getSession;
  api.getSession = async () => ({
    session: { id: sessionId, messages: [row("d-disk", { parentToolCallId: "task-1" })] },
  });
  try {
    await transcript.loadDelegateRows(sessionId, ["task-1"]);
    assert.equal(delegateCallNeedsHydration(sessionId, "task-1"), false);
    assert.deepEqual(state.messages.map((m) => m.id), ["task-1", "d-disk", "d-live"]);

    // Unloading marks hydration needed again even if the panel still lists the tab while collapsed.
    state.workPanelOpen = false;
    state.workPanelTabs = [{ id: "subagent:del-1" }];
    transcript.unloadDelegateRows(sessionId, ["task-1"]);
    assert.deepEqual(state.messages.map((m) => m.id), ["task-1"]);
    assert.equal(delegateCallNeedsHydration(sessionId, "task-1"), true);
  } finally {
    api.getSession = originalGet;
    clearDelegateCallsNeedHydration(sessionId, ["task-1"]);
  }
});

test("mergeFetchedDelegateRows keeps resumed Round 1 ahead of Round 2 and upgrades stale running Task rows", () => {
  const round1 = task("task-1", "del-1", "completed");
  const round2 = task("task-2", "del-1", "running", { toolArgs: { resume: "del-1", task: "round 2" } });
  const current = [
    { id: "u1", role: "user", content: "go", createdAt: "2026-12-22T00:00:00Z", status: "complete" },
    round1,
    round2,
    row("r2-live", { parentToolCallId: "task-2", status: "streaming", createdAt: "2026-12-22T00:00:04Z" }),
  ];
  const fetched = [
    row("r2-disk", { parentToolCallId: "task-2", createdAt: "2026-12-22T00:00:03Z" }),
    row("r1-disk", { parentToolCallId: "task-1", createdAt: "2026-12-22T00:00:01Z" }),
  ];
  const merged = mergeFetchedDelegateRows(current, fetched);
  assert.deepEqual(merged.map((m) => m.id), ["u1", "task-1", "r1-disk", "task-2", "r2-disk", "r2-live"]);

  // A settled Task row on disk upgrades a stale running Task row in memory.
  const stuckRunning = task("task-3", "del-3", "running", { status: "complete", toolStatus: "running" });
  const settledDisk = task("task-3", "del-3", "completed", { status: "complete", toolStatus: "success" });
  const upgraded = mergeFetchedDelegateRows([stuckRunning], [settledDisk]);
  assert.equal(upgraded[0].toolResult.details.status, "completed");
  assert.equal(upgraded[0].toolStatus, "success");
});

test("collapseWorkPanel unloads subagent tabs with workPanelOpen false", () => {
  const { outputText } = ts.transpileModule(
    readFileSync(new URL("../src/stores/slices/work-panel-slice.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  );
  const unloaded = [];
  const imports = {
    "../../lib/api": { api: {} },
    "../../lib/remote-session-safety": { isRemoteSession: () => false },
    "../../lib/work-panel-tabs": workPanelTabs,
    "../../lib/project-file-manager-tab": fileManagerDefaults,
    "../../lib/project-plugin-view-carry": projectPluginViewCarry,
    "../../lib/work-panel-resize": workPanelResize,
    "../../fork/delegate-rows/unload": {
      delegationChainCallIds: (_msgs, id) => (id === "del-1" ? ["task-1"] : []),
    },
  };
  const mod = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => imports[id],
    mod.exports,
    mod,
  );
  let state = {
    activeSessionId: "s-collapse",
    workPanelOpen: true,
    workPanelTabs: [{ id: "subagent:del-1", kind: "subagent" }, { id: "review", kind: "review" }],
    activeWorkPanelTabId: "subagent:del-1",
    workPanelFileRequest: null,
    workPanelContexts: {},
    messages: [task("task-1", "del-1", "running"), row("d1", { parentToolCallId: "task-1" })],
    unloadDelegateRows: (sessionId, calls) => {
      assert.equal(state.workPanelOpen, false, "panel closes before unload checks pinnedCalls");
      unloaded.push({ sessionId, calls });
    },
  };
  const slice = mod.exports.createWorkPanelSlice({
    get: () => state,
    set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
    isSessionSelectionPending: () => false,
  });
  slice.collapseWorkPanel();
  assert.equal(state.workPanelOpen, false);
  assert.deepEqual(unloaded, [{ sessionId: "s-collapse", calls: ["task-1"] }]);
});

test("getTranscriptProjection incrementally replaces depth-3 delegate rows without rebuilding siblings", () => {
  const initial = [
    { id: "u1", role: "user", content: "start", createdAt: "2026-12-22T00:00:00Z", status: "complete" },
    { id: "a0", role: "assistant", content: "other", createdAt: "2026-12-22T00:00:01Z", status: "complete" },
    { id: "u2", role: "user", content: "delegate", createdAt: "2026-12-22T00:00:02Z", status: "complete" },
    task("task-1", "del-1", "running", { createdAt: "2026-12-22T00:00:03Z" }),
    task("task-2", "del-2", "running", { parentToolCallId: "task-1", createdAt: "2026-12-22T00:00:04Z" }),
    {
      id: "leaf-1",
      role: "assistant",
      content: "hello",
      parentToolCallId: "task-2",
      createdAt: "2026-12-22T00:00:05Z",
      status: "streaming",
    },
    {
      id: "leaf-2",
      role: "assistant",
      content: "sibling",
      parentToolCallId: "task-2",
      createdAt: "2026-12-22T00:00:06Z",
      status: "complete",
    },
  ];
  const before = getTranscriptProjection(initial);
  const nextMessages = initial.slice();
  nextMessages[5] = { ...initial[5], content: "hello world" };
  registerSessionMessageReplacement(initial, nextMessages, 5);
  const after = getTranscriptProjection(nextMessages);

  assert.equal(after.entries[0], before.entries[0], "unrelated entry keeps identity");
  assert.equal(after.entries[1], before.entries[1], "unrelated assistant entry keeps identity");
  assert.notEqual(after.entries[3], before.entries[3], "owning turn clones along path");
  const beforeItems = before.entries[3].parts[0].items[0].delegate.items[0].delegate.items;
  const afterItems = after.entries[3].parts[0].items[0].delegate.items[0].delegate.items;
  assert.equal(beforeItems[0].message.content, "hello", "previous snapshot remains immutable");
  assert.equal(afterItems[0].message.content, "hello world");
  assert.equal(afterItems[1], beforeItems[1], "untouched depth-2 sibling keeps identity");
});
