import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createTranscriptSlice } = await import("../src/stores/slices/transcript-slice.ts");
const { api } = await import("../src/lib/api.ts");
const { buildSubagentTranscript } = await import("../src/lib/subagent-transcript.ts");
const { delegateCallClosure, delegateLoadKeysToDrop, registerOpenInlineDock, DELEGATE_LOAD_KEY_SEPARATOR } =
  await import("../src/fork/delegate-rows/unload.ts");

const row = (id, extra = {}) => ({ id, role: "tool", content: id, createdAt: "2026-12-14T00:00:00Z", status: "complete", ...extra });
const user = (id) => ({ id, role: "user", content: id, createdAt: "2026-12-14T00:00:00Z", status: "complete" });
const task = (id, delegationId, status = "completed", extra = {}) =>
  row(id, { toolName: "Task", toolCallId: id, toolStatus: "success", toolArgs: { task: `brief ${id}` },
    toolResult: { details: { delegationId, status } }, ...extra });

function stateHarness(state) {
  return { get: () => state, set: (update) => { Object.assign(state, typeof update === "function" ? update(state) : update); } };
}

function baseState(id, messages) {
  return {
    activeSessionId: id,
    sessions: [{ id }],
    messages,
    retainedTranscripts: {},
    sessionHistory: {},
    runningSessions: {},
    workPanelTabs: [],
    isRunning: false,
    showToast: () => {},
  };
}

test("closing the viewer restores the never-opened state and the next open re-reads", async () => {
  const id = "s1";
  const state = baseState(id, [user("u1"), task("task-1", "delegation-1")]);
  const reads = [];
  const originalGet = api.getSession;
  api.getSession = async (sessionId, options) => {
    reads.push(options.delegateOf);
    return { session: { id: sessionId, messages: [row("d1", { parentToolCallId: "task-1" })] } };
  };
  const cached = [];
  const runtime = { cacheSessionTranscript: (_id, rows) => cached.push(rows) };
  try {
    const slice = createTranscriptSlice({ ...stateHarness(state), runtime });
    await slice.loadDelegateRows(id, ["task-1"]);
    assert.deepEqual(state.messages.map((m) => m.id), ["u1", "task-1", "d1"]);
    slice.unloadDelegateRows(id, ["task-1"]);
    // Back to the shape a reopened session shows: the turn exists, no rows.
    assert.deepEqual(state.messages.map((m) => m.id), ["u1", "task-1"]);
    assert.deepEqual(buildSubagentTranscript(state.messages, "delegation-1").turns.map((t) => t.messages.length), [0]);
    assert.equal(cached.at(-1), state.messages, "the cache follows the unloaded transcript");
    // The settled key left with the rows, so the next open asks the host again.
    await slice.loadDelegateRows(id, ["task-1"]);
    assert.equal(reads.length, 2);
    assert.deepEqual(state.messages.map((m) => m.id), ["u1", "task-1", "d1"]);
  } finally {
    api.getSession = originalGet;
  }
});

test("an unload while the read is in flight drops that read's rows", async () => {
  const id = "s1";
  const state = baseState(id, [task("task-1", "delegation-1")]);
  let resolveRead;
  const originalGet = api.getSession;
  api.getSession = () => new Promise((resolve) => { resolveRead = resolve; });
  try {
    const slice = createTranscriptSlice({ ...stateHarness(state), runtime: {
      cacheSessionTranscript: () => assert.fail("an aborted read must not touch the cache"),
    } });
    const pending = slice.loadDelegateRows(id, ["task-1"]);
    slice.unloadDelegateRows(id, ["task-1"]);
    resolveRead({ session: { id, messages: [row("d1", { parentToolCallId: "task-1" })] } });
    await pending;
    assert.deepEqual(state.messages.map((m) => m.id), ["task-1"], "the viewer is closed; its rows stay out");
  } finally {
    api.getSession = originalGet;
  }
});

test("closing a running delegation unloads its body rows while an open viewer keeps its rows", () => {
  const id = "s1";
  const running = baseState(id, [
    task("task-1", "delegation-1", "running"),
    row("d1", { parentToolCallId: "task-1" }),
  ]);
  running.runningSessions = { [id]: true };
  const writes = [];
  const slice = createTranscriptSlice({ ...stateHarness(running), runtime: {
    cacheSessionTranscript: (_id, rows) => writes.push(rows),
  } });
  slice.unloadDelegateRows(id, ["task-1"]);
  assert.deepEqual(running.messages.map((m) => m.id), ["task-1"], "closing a running card releases body rows");
  assert.equal(writes.length, 1);

  const tabOpen = baseState(id, [
    task("task-1", "delegation-1"),
    row("d1", { parentToolCallId: "task-1" }),
  ]);
  tabOpen.workPanelOpen = true;
  tabOpen.workPanelTabs = [{ id: "subagent:delegation-1" }];
  const slice2 = createTranscriptSlice({ ...stateHarness(tabOpen), runtime: {
    cacheSessionTranscript: () => assert.fail("an open viewer must not lose its rows"),
  } });
  slice2.unloadDelegateRows(id, ["task-1"]);
  assert.deepEqual(tabOpen.messages.map((m) => m.id), ["task-1", "d1"]);
});

test("unloading a parent drops its body rows while preserving Type S nested Task and pinned child rows", () => {
  const id = "s1";
  // task-2 is pinned by an open viewer under task-1: task-1's Type B body row
  // d1 leaves while task-2's Type S skeleton row and d2 stay intact.
  const state = baseState(id, [
    task("task-1", "delegation-1"),
    task("task-2", "delegation-2", "running", { parentToolCallId: "task-1" }),
    row("d1", { parentToolCallId: "task-1" }),
    row("d2", { parentToolCallId: "task-2" }),
  ]);
  state.runningSessions = { [id]: true };
  state.workPanelOpen = true;
  state.workPanelTabs = [{ id: "subagent:delegation-2" }];
  const slice = createTranscriptSlice({ ...stateHarness(state), runtime: {
    cacheSessionTranscript: () => {},
  } });
  slice.unloadDelegateRows(id, ["task-1"]);
  assert.deepEqual(state.messages.map((m) => m.id), ["task-1", "task-2", "d2"]);
});

test("an expanded inline dock counts as an open viewer", () => {
  const id = "s1";
  const state = baseState(id, [
    task("task-1", "delegation-1"),
    row("d1", { parentToolCallId: "task-1" }),
  ]);
  const unregister = registerOpenInlineDock(id, "task-1");
  const writes = [];
  const slice = createTranscriptSlice({ ...stateHarness(state), runtime: {
    cacheSessionTranscript: (_id, rows) => writes.push(rows),
  } });
  slice.unloadDelegateRows(id, ["task-1"]);
  assert.deepEqual(state.messages.map((m) => m.id), ["task-1", "d1"], "the dock still shows the rows");
  unregister();
  unregister(); // idempotent
  slice.unloadDelegateRows(id, ["task-1"]);
  assert.deepEqual(state.messages.map((m) => m.id), ["task-1"]);
  assert.equal(writes.length, 1);
});

test("a stale read's failure cannot cancel the reopened viewer's read", async () => {
  const id = "s1";
  const state = baseState(id, [task("task-1", "delegation-1")]);
  const reads = [];
  const originalGet = api.getSession;
  api.getSession = () => new Promise((resolve, reject) => { reads.push({ resolve, reject }); });
  try {
    const slice = createTranscriptSlice({ ...stateHarness(state), runtime: { cacheSessionTranscript: () => {} } });
    const first = slice.loadDelegateRows(id, ["task-1"]);
    slice.unloadDelegateRows(id, ["task-1"]);
    const second = slice.loadDelegateRows(id, ["task-1"]);
    assert.equal(reads.length, 2, "the reopened viewer starts its own read");
    // The cancelled read fails after the new one registered under the same key.
    reads[0].reject(new Error("stale"));
    await first;
    reads[1].resolve({ session: { id, messages: [row("d1", { parentToolCallId: "task-1" })] } });
    await second;
    assert.deepEqual(state.messages.map((m) => m.id), ["task-1", "d1"], "the live read's rows land");
  } finally {
    api.getSession = originalGet;
  }
});

test("unloading a Task subtree takes its nested delegates' rows along", () => {
  const id = "s1";
  const state = baseState(id, [
    user("u1"),
    task("task-1", "delegation-1"),
    task("task-2", "delegation-2", "completed", { parentToolCallId: "task-1" }),
    row("d1", { parentToolCallId: "task-1" }),
    row("d2", { parentToolCallId: "task-2" }),
  ]);
  const closure = delegateCallClosure(state.messages, ["task-1"]);
  assert.deepEqual([...closure].sort(), ["task-1", "task-2"]);
  const slice = createTranscriptSlice({ ...stateHarness(state), runtime: { cacheSessionTranscript: () => {} } });
  slice.unloadDelegateRows(id, ["task-1"]);
  assert.deepEqual(state.messages.map((m) => m.id), ["u1", "task-1", "task-2"]);
});

test("load keys match by session and call, whatever grouping fetched them", () => {
  const keys = [
    `s1${DELEGATE_LOAD_KEY_SEPARATOR}task-1${DELEGATE_LOAD_KEY_SEPARATOR}task-2`,
    `s1${DELEGATE_LOAD_KEY_SEPARATOR}task-3`,
    `s2${DELEGATE_LOAD_KEY_SEPARATOR}task-1`,
  ];
  assert.deepEqual(delegateLoadKeysToDrop(keys, "s1", new Set(["task-2"])), [keys[0]]);
  assert.deepEqual(delegateLoadKeysToDrop(keys, "s1", new Set(["task-9"])), []);
  assert.deepEqual(delegateLoadKeysToDrop(keys, "s2", new Set(["task-1"])), [keys[2]]);
});

test("both viewers wire the unload: tab closes and inline collapse", async () => {
  const workPanel = await readFile(new URL("../src/stores/slices/work-panel-slice.ts", import.meta.url), "utf8");
  assert.match(workPanel, /tabId\.startsWith\("subagent:"\)/);
  // Single close, close-others, close-all, and panel collapse all hand rows back.
  assert.equal((workPanel.match(/unloadDelegateRows\(/g) ?? []).length, 4);
  const toolRow = await readFile(new URL("../src/features/chat/transcript/ToolRow.tsx", import.meta.url), "utf8");
  assert.match(toolRow, /useDelegateRowsUnloadOnCollapse\(inlineOpen, action === "delegate" \? message\.toolCallId : undefined\)/);
});
