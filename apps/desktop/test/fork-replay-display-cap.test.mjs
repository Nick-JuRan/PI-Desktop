import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  capLiveEventForDisplay,
  capReplayMessageForDisplay,
  previewReplayValue,
  previewReplayValueIfNeeded,
  truncateReplayText,
  REPLAY_TRUNCATION_MARKER,
} = await import("../electron/main/fork/replay-display-cap.ts");
const { RENDERER_SESSION_CONTENT_LIMIT } = await import(
  "../electron/main/ipc/session-read-bounds.ts"
);

test("the replayed tool row is capped at the same limit a history read uses", () => {
  const huge = "x".repeat(RENDERER_SESSION_CONTENT_LIMIT * 4);
  const message = {
    id: "call-1",
    role: "tool",
    content: huge,
    toolResult: { output: huge, path: "patent.txt" },
    toolStatus: "success",
  };
  const capped = capReplayMessageForDisplay(message);
  assert.notEqual(capped, message, "a clipped row is a new object");
  assert.ok(capped.content.length <= RENDERER_SESSION_CONTENT_LIMIT);
  assert.ok(capped.content.endsWith(REPLAY_TRUNCATION_MARKER));
  assert.ok(JSON.stringify(capped.toolResult).length < huge.length);
  assert.equal(capped.toolStatus, "success", "other fields ride through");
  assert.equal(message.content, huge, "the persisted copy is never mutated");
  assert.deepEqual(message.toolResult, { output: huge, path: "patent.txt" });
});

test("a small tool row keeps its identity so replay stays cheap", () => {
  const message = {
    id: "call-2",
    role: "tool",
    content: "ok",
    toolResult: "ok",
  };
  assert.equal(capReplayMessageForDisplay(message), message);
});

test("non-tool rows pass through untouched", () => {
  const message = { id: "m1", role: "assistant", content: "y".repeat(1_000_000) };
  assert.equal(capReplayMessageForDisplay(message), message);
});

test("structured results keep their shape under one shared budget", () => {
  const preview = previewReplayValue(
    { head: "k".repeat(5_000), tail: "v".repeat(5_000) },
    1_000,
  );
  assert.ok(JSON.stringify(preview).length < 3_000);
  assert.equal(Object.keys(preview)[0], "head", "field order survives");
  assert.equal(truncateReplayText("short", 10), "short");
});

test("previewReplayValueIfNeeded preserves identity for small values and caps oversized ones", () => {
  const smallHandle = {
    content: [{ type: "text", text: "delegated" }],
    details: { delegationId: "d-1", status: "running", agent: "patent-reader" },
  };
  assert.equal(previewReplayValueIfNeeded(smallHandle, 1_000), smallHandle);

  const manyItems = Array.from({ length: 260 }, (_, index) => index);
  const cappedArray = previewReplayValueIfNeeded(manyItems, 10_000);
  assert.notEqual(cappedArray, manyItems);
  assert.equal(cappedArray.length, 257);
  assert.equal(cappedArray.at(-1), "[truncated for display]");

  const big = { text: "z".repeat(2_000), ok: true };
  const capped = previewReplayValueIfNeeded(big, 500);
  assert.notEqual(capped, big);
  assert.equal(big.text.length, 2_000, "input value is never mutated");
  assert.ok(capped.text.endsWith(REPLAY_TRUNCATION_MARKER));
});

test("capLiveEventForDisplay caps oversized tool_end/tool_update payloads without mutating inputs", () => {
  const huge = "x".repeat(RENDERER_SESSION_CONTENT_LIMIT * 2);
  const smallEnvelope = {
    sessionId: "s1",
    ts: 1,
    event: {
      type: "tool_end",
      toolCallId: "task-1",
      result: { details: { delegationId: "d-1", status: "completed" } },
    },
  };
  assert.equal(capLiveEventForDisplay(smallEnvelope), smallEnvelope);

  const bigEnd = {
    sessionId: "s1",
    ts: 2,
    event: {
      type: "tool_end",
      toolCallId: "read-1",
      result: { content: huge },
      isError: false,
    },
  };
  const cappedEnd = capLiveEventForDisplay(bigEnd);
  assert.notEqual(cappedEnd, bigEnd);
  assert.notEqual(cappedEnd.event, bigEnd.event);
  assert.equal(bigEnd.event.result.content, huge, "original envelope stays intact for persistence");
  assert.ok(cappedEnd.event.result.content.length <= RENDERER_SESSION_CONTENT_LIMIT);
  assert.ok(cappedEnd.event.result.content.endsWith(REPLAY_TRUNCATION_MARKER));

  const bigUpdate = {
    sessionId: "s1",
    ts: 3,
    event: {
      type: "tool_update",
      toolCallId: "read-1",
      partialResult: huge,
    },
  };
  const cappedUpdate = capLiveEventForDisplay(bigUpdate);
  assert.notEqual(cappedUpdate, bigUpdate);
  assert.equal(bigUpdate.event.partialResult, huge);
  assert.ok(cappedUpdate.event.partialResult.length <= RENDERER_SESSION_CONTENT_LIMIT);

  const nonTool = { sessionId: "s1", ts: 4, event: { type: "agent_start" } };
  assert.equal(capLiveEventForDisplay(nonTool), nonTool);
});

test("previewReplayValue and previewReplayValueIfNeeded guard cycles, deep nesting, and preserve shared DAG refs", () => {
  const cyclic = { label: "root" };
  cyclic.self = cyclic;
  const cappedCyclic = previewReplayValueIfNeeded(cyclic, 1_000);
  assert.equal(cappedCyclic.label, "root");
  assert.equal(cappedCyclic.self, "[truncated for display]");

  let deep = { leaf: "ok" };
  for (let i = 0; i < 40; i += 1) deep = { next: deep };
  const cappedDeep = previewReplayValueIfNeeded(deep, 1_000);
  let cursor = cappedDeep;
  for (let i = 0; i < 32; i += 1) cursor = cursor.next;
  assert.equal(cursor, "[truncated for display]");

  const shared = { tag: "reused" };
  const dag = { first: shared, second: shared };
  assert.equal(previewReplayValueIfNeeded(dag, 1_000), dag);
});

test("TaskWait details.delegations metadata survives when content spends the full budget", () => {
  const hugeContent = "c".repeat(RENDERER_SESSION_CONTENT_LIMIT + 10_000);
  const longReport = "r".repeat(5_000);
  const delegations = Array.from({ length: 4 }, (_, index) => ({
    delegationId: `del-${index + 1}`,
    agent: `patent-reader-${index + 1}`,
    status: index === 3 ? "failed" : "completed",
    modelId: "gpt-5",
    thinkingLevel: "high",
    startedAt: 1000 + index,
    completedAt: 2000 + index,
    error: index === 3 ? { code: "TIMEOUT", message: "timed out" } : undefined,
    scratchReportPath: `/tmp/report-${index + 1}.md`,
    report: longReport,
  }));
  const envelope = {
    sessionId: "s1",
    ts: 5,
    event: {
      type: "tool_end",
      toolCallId: "wait-1",
      result: {
        content: hugeContent,
        details: { delegations },
      },
    },
  };
  const capped = capLiveEventForDisplay(envelope);
  assert.ok(capped.event.result.content.endsWith(REPLAY_TRUNCATION_MARKER));
  const out = capped.event.result.details.delegations;
  assert.equal(out.length, 4);
  for (let index = 0; index < 4; index += 1) {
    assert.equal(out[index].delegationId, `del-${index + 1}`);
    assert.equal(out[index].agent, `patent-reader-${index + 1}`);
    assert.equal(out[index].status, index === 3 ? "failed" : "completed");
    assert.equal(out[index].modelId, "gpt-5");
    assert.equal(out[index].thinkingLevel, "high");
    assert.equal(out[index].startedAt, 1000 + index);
    assert.equal(out[index].completedAt, 2000 + index);
    assert.equal(out[index].scratchReportPath, `/tmp/report-${index + 1}.md`);
    assert.ok(out[index].report.length <= 2048);
    assert.ok(out[index].report.endsWith(REPLAY_TRUNCATION_MARKER));
  }
  assert.deepEqual(out[3].error, { code: "TIMEOUT", message: "timed out" });

  // Also verify persisted message_end replay uses the same preservation rules.
  const replayed = capReplayMessageForDisplay({
    id: "wait-1",
    role: "tool",
    content: hugeContent,
    toolResult: { content: hugeContent, details: { delegations } },
  });
  assert.equal(replayed.toolResult.details.delegations.length, 4);
  assert.equal(replayed.toolResult.details.delegations[3].status, "failed");
});
