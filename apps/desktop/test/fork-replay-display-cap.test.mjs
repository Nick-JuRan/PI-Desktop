import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  capReplayMessageForDisplay,
  previewReplayValue,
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
