import assert from "node:assert/strict";
import test from "node:test";

import {
  buildClassifierArgs,
  limits,
  normalizeQueryInput,
  parseClassifierOutput,
  summarizeResults,
} from "../src/query.mjs";
import {
  CLASSIFICATION_QUERY_SCHEMA,
  DEFAULT_CLASSIFIER_CONCURRENCY,
  createClassificationQueryTool,
} from "../src/index.mjs";

test("plans all four query types from one concise IPC/CPC request", () => {
  const requests = normalizeQueryInput({
    ipc: {
      codes: ["g06f 16/903", "G06F16/903"],
      keywords: ["检索"],
    },
    cpc: {
      codes: ["G06F16/903"],
      keywords: ["检索"],
    },
  });

  assert.deepEqual(requests.map(({ system, kind, value }) => ({ system, kind, value })), [
    { system: "IPC", kind: "code", value: "G06F16/903" },
    { system: "CPC", kind: "code", value: "G06F16/903" },
    { system: "IPC", kind: "keyword", value: "检索" },
    { system: "CPC", kind: "keyword", value: "检索" },
  ]);
  assert.deepEqual(buildClassifierArgs(requests[0]), [
    "-X", "utf8", "ipc_api.py", "search", "--ipccpc", "IPC", "--ipcno", "G06F16/903",
  ]);
});

test("rejects phrases and empty calls before spawning the classifier", () => {
  assert.throws(
    () => normalizeQueryInput({ ipc: { keywords: ["信息 检索"] } }),
    /short keyword/,
  );
  assert.throws(() => normalizeQueryInput({}), /at least one/);
  assert.throws(
    () => normalizeQueryInput({ ipc: { keywords: Array.from({ length: limits.maxItemsPerBucket + 1 }, () => "检索") } }),
    /at most/,
  );
});

test("accepts the previous flat request shape for existing callers", () => {
  const requests = normalizeQueryInput({ ipc_keywords: ["检索"] });
  assert.deepEqual(requests.map(({ system, kind, value }) => ({ system, kind, value })), [
    { system: "IPC", kind: "keyword", value: "检索" },
  ]);
});

test("preserves official JSON success and business-error payloads", () => {
  const success = parseClassifierOutput({ stdout: '{"ok":true,"data":[]}', stderr: "", code: 0 });
  const failure = parseClassifierOutput({ stdout: '{"ok":false,"error":{"type":"search_result_error"}}', stderr: "", code: 1 });

  assert.deepEqual(success, { ok: true, data: [] });
  assert.deepEqual(failure, { ok: false, error: { type: "search_result_error" } });
});

test("registers one pi-agent tool and executes every planned query", async () => {
  const calls = [];
  const tool = createClassificationQueryTool({
    classifierRoot: "CLASSIFIER_ROOT",
    pythonCommand: "python",
    exec: async (command, args, options) => {
      calls.push({ command, args, options });
      const isCodeQuery = args.at(-2) === "--ipcno";
      return {
        stdout: JSON.stringify(isCodeQuery
          ? {
            ok: true,
            operation: "code",
            data: { tree: [{ code: "G06F16/903", content: "代码结果", children: [] }] },
          }
          : {
            ok: true,
            operation: "keyword",
            data: [{ code: "G06N3/02", content: "检索结果" }],
          }),
        stderr: "",
        code: 0,
        killed: false,
      };
    },
  });

  assert.equal(tool.name, "classification_query");
  assert.deepEqual(tool.parameters, CLASSIFICATION_QUERY_SCHEMA);
  assert.deepEqual(Object.keys(tool.parameters.properties), ["ipc", "cpc"]);
  assert.deepEqual(Object.keys(tool.parameters.properties.ipc.properties), ["codes", "keywords"]);
  const result = await tool.execute("tool-1", {
    ipc: {
      codes: ["G06F16/903"],
      keywords: ["检索"],
    },
    cpc: {
      codes: ["G06F16/903"],
      keywords: ["检索"],
    },
  });

  assert.equal(calls.length, 4);
  assert.equal(calls[0].options.cwd, "CLASSIFIER_ROOT");
  assert.equal(calls[0].args.at(-2), "--ipcno");
  assert.equal(calls[2].args.at(-2), "--content");
  assert.match(result.content[0].text, /^IPC\n/);
  assert.match(result.content[0].text, /G06F16\/903: /);
  assert.match(result.content[0].text, /检索/);
  assert.match(result.content[0].text, /CPC\n/);
  assert.doesNotMatch(result.content[0].text, /"system"|"kind"|"response"|"request"/);
  assert.equal(result.details, undefined);
  assert.equal(summarizeResults([{ response: { ok: true } }]).failed, 0);
});

test("returns concise query errors without exposing the classifier envelope", async () => {
  const tool = createClassificationQueryTool({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: false,
        error: { type: "search_result_error", message: "该搜索没有结果" },
      }),
      stderr: "",
      code: 1,
      killed: false,
    }),
  });

  const result = await tool.execute("tool-error", { ipc: { keywords: ["神经网络"] } });
  assert.equal(result.content[0].text, "IPC 关键词“神经网络”：该搜索没有结果");
  assert.equal(result.details, undefined);
  assert.doesNotMatch(result.content[0].text, /request|year|language|operation|response/);
});

test("executes planned queries with bounded concurrency while keeping deterministic output order", async () => {
  assert.equal(DEFAULT_CLASSIFIER_CONCURRENCY, 6);
  const codes = ["A01B1/00", "B01D1/00", "C01B3/00", "D01F1/00", "E01C1/00", "F01D1/00", "G01N1/00", "H01L21/00"];
  const params = {
    ipc: { codes: codes.slice(0, 4), keywords: ["电机", "散热"] },
    cpc: { codes: codes.slice(4), keywords: ["控制", "算法"] },
  };

  function makeExecutor({ delayByCall, stats }) {
    let inFlight = 0;
    let callIndex = 0;
    return async (_command, args) => {
      const idx = callIndex;
      callIndex += 1;
      inFlight += 1;
      if (stats) stats.peak = Math.max(stats.peak, inFlight);
      try {
        const ms = delayByCall ? delayByCall(idx) : 0;
        if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
        const system = args[args.indexOf("--ipccpc") + 1];
        const isCode = args.at(-2) === "--ipcno";
        const value = args.at(-1);
        if (value === "散热" || value === "算法") {
          return {
            stdout: JSON.stringify({
              ok: false,
              error: { type: "search_result_error", message: `${system}-${value}无结果` },
            }),
            stderr: "",
            code: 1,
            killed: false,
          };
        }
        return {
          stdout: JSON.stringify(isCode
            ? {
              ok: true,
              operation: "code",
              data: { tree: [{ code: value, content: `${system}:${value}`, children: [] }] },
            }
            : {
              ok: true,
              operation: "keyword",
              data: [{ code: `G06F${idx + 1}/00`, content: `${system}:${value}` }],
            }),
          stderr: "",
          code: 0,
          killed: false,
        };
      } finally {
        inFlight -= 1;
      }
    };
  }

  const sequentialTool = createClassificationQueryTool({
    concurrency: 1,
    exec: makeExecutor({ delayByCall: () => 0 }),
  });
  const expected = await sequentialTool.execute("seq", params);

  const stats = { peak: 0 };
  // Reverse delays so later queries finish before earlier ones.
  const concurrentTool = createClassificationQueryTool({
    concurrency: 3,
    exec: makeExecutor({ delayByCall: (idx) => Math.max(5, (12 - idx) * 6), stats }),
  });
  const actual = await concurrentTool.execute("par", params);

  assert.ok(stats.peak > 1, `expected concurrent execution (peak > 1), got ${stats.peak}`);
  assert.ok(stats.peak <= 3, `expected peak <= concurrency (3), got ${stats.peak}`);
  assert.equal(actual.content[0].text, expected.content[0].text);
});

test("stops dispatching new queries and rejects with cancellation error when aborted", async () => {
  // 1. Pre-aborted signal never spawns exec.
  let preAbortedCalls = 0;
  const preAbortedTool = createClassificationQueryTool({
    concurrency: 3,
    exec: async () => {
      preAbortedCalls += 1;
      return { stdout: '{"ok":true,"data":[]}', stderr: "", code: 0, killed: false };
    },
  });
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(
    preAbortedTool.execute("pre-abort", { ipc: { keywords: ["电池", "电机", "控制"] } }, alreadyAborted.signal),
    /classification query cancelled/,
  );
  assert.equal(preAbortedCalls, 0);

  // 2. Mid-flight abort stops remaining queued requests from starting.
  const controller = new AbortController();
  let dispatched = 0;
  const midFlightTool = createClassificationQueryTool({
    concurrency: 2,
    exec: async (_command, _args, { signal }) => {
      dispatched += 1;
      if (dispatched === 2) controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (signal?.aborted) throw new Error("aborted");
      return { stdout: '{"ok":true,"data":[]}', stderr: "", code: 0, killed: false };
    },
  });
  const keywords = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛"];
  await assert.rejects(
    midFlightTool.execute("mid-abort", { ipc: { keywords } }, controller.signal),
    /classification query cancelled/,
  );
  assert.ok(dispatched < keywords.length, `expected remaining queries not dispatched, dispatched=${dispatched}/${keywords.length}`);
  assert.equal(dispatched, 2);
});

test("reads PATENT_CLASSIFIER_CONCURRENCY from environment with safe fallback", async () => {
  const saved = process.env.PATENT_CLASSIFIER_CONCURRENCY;
  try {
    process.env.PATENT_CLASSIFIER_CONCURRENCY = "2";
    let inFlight = 0;
    let peak = 0;
    const tool = createClassificationQueryTool({
      exec: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        return { stdout: '{"ok":true,"data":[]}', stderr: "", code: 0, killed: false };
      },
    });
    await tool.execute("env-2", { ipc: { keywords: ["甲", "乙", "丙", "丁", "戊"] } });
    assert.equal(peak, 2);

    // Invalid env value falls back to DEFAULT_CLASSIFIER_CONCURRENCY (6).
    process.env.PATENT_CLASSIFIER_CONCURRENCY = "invalid";
    inFlight = 0;
    peak = 0;
    const fallbackTool = createClassificationQueryTool({
      exec: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return { stdout: '{"ok":true,"data":[]}', stderr: "", code: 0, killed: false };
      },
    });
    await fallbackTool.execute("env-fallback", { ipc: { keywords: ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛"] } });
    assert.equal(peak, DEFAULT_CLASSIFIER_CONCURRENCY);
  } finally {
    if (saved === undefined) delete process.env.PATENT_CLASSIFIER_CONCURRENCY;
    else process.env.PATENT_CLASSIFIER_CONCURRENCY = saved;
  }
});
