import assert from "node:assert/strict";
import test from "node:test";

import {
  createCatalogCache,
  createFusionBooleanSearchApi,
  executeBooleanSearch,
  FUSION_BOOLEAN_SEARCH_ENDPOINTS,
  FUSION_BOOLEAN_SEARCH_RESULT_LIMIT,
  FUSION_BOOLEAN_SEARCH_TIMEOUT_MS,
  FUSION_PREFLIGHT_TIMEOUT_MS,
  isTimeoutError,
} from "../src/boolean-search.mjs";
import { executeFusionBooleanTool } from "../src/tool-executor.mjs";
import { FUSION_RESULT_PAGE_SIZE } from "../src/semantic-result-page.mjs";
import { createRecordRegistry } from "../src/record-registry.mjs";
import { createResultSnapshotStore } from "../src/result-snapshot.mjs";

const API_ROOT = "/api";
const args = { database: "CNTXT", query: "A01B1/00/IC" };

const DEFAULT_OVERVIEW_ROWS = [{ pnId: "CN1A", ti: "title", simVal: 99, semanticSort: 1 }];

function makeFetch({ totalHits = 17, sessionId = "SESSION-1", onExecute, onOverview, overviewRows = DEFAULT_OVERVIEW_ROWS } = {}) {
  const calls = [];
  const fetchImpl = async (input) => {
    const path = new URL(input.url).pathname;
    const body = JSON.parse(input.body);
    calls.push({ path, body, authorization: input.headers.Authorization });
    if (path.endsWith("/dbAll")) {
      return { status: 200, bodyText: JSON.stringify({ status: 200, t: { allList: [{ dbCode: "CNTXT", dbId: "DB201" }] } }) };
    }
    if (path.endsWith("/valid/boolterm")) {
      return { status: 200, bodyText: JSON.stringify({ status: 200, t: true }) };
    }
    if (path.endsWith("/element/selectElement")) {
      return { status: 200, bodyText: JSON.stringify({ status: 200, t: { id: "SEMANTIC-ELEMENT-1" } }) };
    }
    if (path.endsWith("/action/executeSearch")) {
      await onExecute?.();
      return { status: 200, bodyText: JSON.stringify({ status: 200, t: sessionId }) };
    }
    if (path.endsWith("/new/forOverview")) {
      await onOverview?.();
      return {
        status: 200,
        bodyText: JSON.stringify({ status: 200, t: {
          ssId: sessionId,
          hitCounts: totalHits,
          listCounts: 1,
          semSortCounts: 1,
          fromSource: "boolean-semantic",
          resultList: overviewRows,
        } }),
      };
    }
    return { status: 404, bodyText: JSON.stringify({ status: 404, message: "unexpected endpoint" }) };
  };
  return { calls, fetchImpl };
}

test("Boolean search resolves the displayed code and returns the count with opaque session_id", async () => {
  const { calls, fetchImpl } = makeFetch({ totalHits: 17 });
  const result = await executeBooleanSearch({ args, authorization: "Bearer TOKEN", fetchImpl });

  assert.deepEqual(result, { ok: true, database: "CNTXT", total_hits: 17, session_id: "SESSION-1" });
  assert.equal(calls.length, 5);
  assert.ok(calls.every((call) => call.authorization === "Bearer TOKEN"));
  assert.equal(calls[0].path, `${API_ROOT}/neusipo-app-search/dbAll`);
  assert.deepEqual(calls[1].body, { dbIds: ["DB201"], boolterm: args.query });
  assert.equal(calls[2].path, `${API_ROOT}/neusipo-app-search/element/selectElement`);
  assert.deepEqual(calls[2].body, {});
  assert.equal(calls[3].path, `${API_ROOT}/neusipo-app-search/fusionSearch/new/action/executeSearch`);
  assert.deepEqual(calls[3].body.dbs, ["DB201"]);
  assert.equal(calls[3].body.semanticParam.boolterm, args.query);
  assert.equal(calls[3].body.semanticParam.eid, "SEMANTIC-ELEMENT-1");
  assert.equal(calls[3].body.semanticParam.top, String(FUSION_BOOLEAN_SEARCH_RESULT_LIMIT));
  assert.equal(calls[4].path, `${API_ROOT}/neusipo-app-search/fusionSearch/new/forOverview`);
  assert.equal(calls[4].body.ssId, "SESSION-1");
  assert.equal(calls[4].body.searchType, "boolean-semantic");
  assert.equal(calls[4].body.size, FUSION_BOOLEAN_SEARCH_RESULT_LIMIT, "the overview asks for the whole retained set");
  assert.equal(calls[4].body.showAbsFlag, "1", "the overview carries abstracts for the snapshot");
  assert.equal(calls[3].body.showAbsFlag, "0", "search creation stays as before");
  assert.equal(calls[4].body.semanticParam.eid, "SEMANTIC-ELEMENT-1");
  assert.equal(calls[4].body.semanticParam.boolterm, args.query);
  assert.equal(result.records, undefined);
  assert.ok(!JSON.stringify(result).includes("DB201"));
});

test("CTTXT is normalized to the provider catalog's canonical CNTXT code", async () => {
  const { fetchImpl } = makeFetch();
  const result = await executeBooleanSearch({
    args: { database: "CTTXT", query: "A01B1/00/IC" },
    authorization: "Bearer TOKEN",
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.database, "CNTXT");
});

test("invalid input is rejected before any network request", async () => {
  const { calls, fetchImpl } = makeFetch();
  for (const invalid of [
    { database: "DB201", query: "A01B1/00/IC" },
    { database: "CNTXT", query: " " },
    { database: "CNTXT", query: "A01B1/00/IC", dbId: "DB201" },
  ]) {
    const result = await executeBooleanSearch({ args: invalid, authorization: "Bearer TOKEN", fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "INVALID_INPUT");
  }
  assert.equal(calls.length, 0);
});

test("explicit element_id overrides active semantic baseline and cutoff_date lint blocks locally", async () => {
  const { calls, fetchImpl } = makeFetch({ totalHits: 5, sessionId: "SESSION-EXP" });
  const bad = await executeBooleanSearch({
    args: {
      database: "DWPI",
      query: "B60W2540/30/IC AND 驾驶习惯/BA",
      cutoff_date: "2023.05.01",
    },
    authorization: "Bearer TOKEN",
    fetchImpl,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "QUERY_LINT_FAILED");
  assert.ok(Array.isArray(bad.error.violations));
  const rules = new Set(bad.error.violations.map((v) => v.rule));
  assert.ok(rules.has("CPC_ONLY_CODE_WITH_IC"));
  assert.ok(rules.has("DATABASE_FIELD_MISMATCH"));
  assert.ok(rules.has("DATABASE_LANGUAGE_MISMATCH"));
  assert.ok(rules.has("MISSING_DATE_FILTER"));
  assert.equal(calls.length, 0, "lint failure must never hit the network");

  const ok = await executeBooleanSearch({
    args: {
      database: "CNTXT",
      query: 'B60W40/09/IC AND ((聚类 OR 分簇) 5D (加速 OR 制动))/BA AND PD < "2023.05.01"',
      element_id: "EID-EXPLICIT",
      cutoff_date: "2023.05.01",
    },
    semanticElementId: "EID-GLOBAL",
    authorization: "Bearer TOKEN",
    fetchImpl,
  });
  assert.equal(ok.ok, true);
  const execCall = calls.find((c) => c.path.endsWith("/action/executeSearch"));
  assert.equal(execCall.body.semanticParam.eid, "EID-EXPLICIT");
  assert.equal(calls.some((c) => c.path.endsWith("/element/selectElement")), false);
});

test("missing or ambiguous catalog IDs fail closed before query validation", async () => {
  for (const { catalog, expectedCode } of [
    { catalog: { allList: [{ dbCode: "ENTXT", dbId: "DB297" }] }, expectedCode: "DATABASE_NOT_FOUND" },
    { catalog: { allList: [{ dbCode: "CNTXT", dbId: "DB201" }, { dbCode: "CNTXT", dbId: "DB202" }] }, expectedCode: "DATABASE_CATALOG_AMBIGUOUS" },
  ]) {
    let calls = 0;
    const result = await executeBooleanSearch({
      args,
      authorization: "Bearer TOKEN",
      fetchImpl: async () => {
        calls += 1;
        return { status: 200, bodyText: JSON.stringify({ status: 200, t: catalog }) };
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, expectedCode);
    assert.equal(calls, 1);
  }
});

test("rejected syntax never submits a search", async () => {
  let executeCalls = 0;
  const result = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      const path = new URL(input.url).pathname;
      const t = path.endsWith("/dbAll")
        ? { allList: [{ dbCode: "CNTXT", dbId: "DB201" }] }
        : false;
      if (path.endsWith("/action/executeSearch")) executeCalls += 1;
      return { status: 200, bodyText: JSON.stringify({ status: 200, t }) };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "QUERY_VALIDATION_FAILED");
  assert.equal(executeCalls, 0);
});

test("a Boolean search requires an active semantic baseline and refuses an unranked session", async () => {
  const { calls, fetchImpl } = makeFetch({ onExecute: async () => {} });
  const withoutBaseline = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      const path = new URL(input.url).pathname;
      if (path.endsWith("/element/selectElement")) {
        calls.push({ path, body: JSON.parse(input.body), authorization: input.headers.Authorization });
        return { status: 200, bodyText: JSON.stringify({ status: 200, t: { id: "" } }) };
      }
      return fetchImpl(input);
    },
  });
  assert.equal(withoutBaseline.ok, false);
  assert.equal(withoutBaseline.error.code, "SEMANTIC_BASELINE_REQUIRED");
  assert.equal(calls.some((call) => call.path.endsWith("/action/executeSearch")), false);
});

test("lost execution response is marked uncertain and is not replayed", async () => {
  const { calls, fetchImpl } = makeFetch({
    onExecute: async () => { throw new Error("socket closed"); },
  });
  const result = await executeBooleanSearch({ args, authorization: "Bearer TOKEN", fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "REMOTE_OUTCOME_UNKNOWN");
  assert.match(result.error.message, /check search history/i);
  assert.equal(calls.filter((call) => call.path.endsWith("/action/executeSearch")).length, 1);
  assert.equal(calls.some((call) => call.path.endsWith("/new/forOverview")), false);
});

test("an overview transport failure returns the created session for recovery", async () => {
  const { calls, fetchImpl } = makeFetch({
    onOverview: async () => { throw new Error("connection closed"); },
  });
  const result = await executeBooleanSearch({ args, authorization: "Bearer TOKEN", fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "RESULT_SESSION_READ_FAILED");
  assert.equal(result.error.session_id, "SESSION-1");
  assert.match(result.error.message, /returned session_id instead of rerunning/i);
  assert.equal(calls.filter((call) => call.path.endsWith("/action/executeSearch")).length, 1);
});

test("an overview auth rejection retains the already-created session ID", async () => {
  const { calls, fetchImpl } = makeFetch();
  const result = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/new/forOverview")) {
        calls.push({ path: new URL(input.url).pathname, body: JSON.parse(input.body) });
        return { status: 401, bodyText: "{}" };
      }
      return fetchImpl(input);
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "REMOTE_AUTH_REJECTED");
  assert.equal(result.error.session_id, "SESSION-1");
  assert.equal(calls.filter((call) => call.path.endsWith("/action/executeSearch")).length, 1);
});

test("cancellation after execution submission preserves the unknown outcome", async () => {
  const controller = new AbortController();
  const { calls, fetchImpl } = makeFetch({ onExecute: async () => controller.abort() });
  const api = createFusionBooleanSearchApi({
    fetchImpl,
    authorization: "Bearer TOKEN",
    signal: controller.signal,
  });
  const result = await executeBooleanSearch({ args, api });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "REMOTE_OUTCOME_UNKNOWN");
  assert.equal(calls.filter((call) => call.path.endsWith("/action/executeSearch")).length, 1);
  assert.equal(calls.some((call) => call.path.endsWith("/new/forOverview")), false);
});

test("endpoints are pinned to the inspected Fusion Search contract", () => {
  assert.deepEqual(FUSION_BOOLEAN_SEARCH_ENDPOINTS, {
    databases: "/neusipo-app-search/dbAll",
    validate: "/neusipo-app-search/fusionSearch/new/valid/boolterm",
    selectSemanticElement: "/neusipo-app-search/element/selectElement",
    execute: "/neusipo-app-search/fusionSearch/new/action/executeSearch",
    overview: "/neusipo-app-search/fusionSearch/new/forOverview",
  });
});

function overviewRow(pnId, extra = {}) {
  return {
    ssId: "SESSION-1",
    pnId,
    anId: `AN-${pnId}`,
    dbName: "CNTXT",
    ti: `Title ${pnId}`,
    abview: [{ indexCnName: "摘要", value: `<p>Abstract ${pnId}</p>` }],
    clms: [{ indexCnName: "主权利要求说明", value: `Claim ${pnId}` }],
    ...extra,
  };
}

test("a search freezes its overview as the session snapshot and registers the rows for full text", async () => {
  const snapshots = createResultSnapshotStore();
  const registry = createRecordRegistry();
  const { calls, fetchImpl } = makeFetch({
    totalHits: 3,
    overviewRows: [
      overviewRow("CN2A", { simVal: 80, semanticSort: 2 }),
      overviewRow("CN9A", { simVal: undefined, semanticSort: undefined }),
      overviewRow("CN1A", { simVal: 95, semanticSort: 1 }),
    ],
  });
  const result = await executeBooleanSearch({ args, authorization: "Bearer TOKEN", fetchImpl, snapshots, registry });
  assert.deepEqual(result, { ok: true, database: "CNTXT", total_hits: 3, session_id: "SESSION-1" });
  assert.equal(calls.length, 5, "no extra request beyond the existing overview");
  const snapshot = snapshots.get("SESSION-1");
  assert.deepEqual(snapshot.records.map((record) => [record.pnId, record.semanticSort]), [["CN1A", 1], ["CN2A", 2], ["CN9A", null]]);
  assert.equal(snapshot.records[0].abview, "Abstract CN1A");
  assert.equal(snapshot.records[0].clms, "Claim CN1A");
  assert.equal(snapshot.unrankedCount, 1);
  assert.deepEqual(registry.resolve("CN2A"), { pnId: "CN2A", anId: "AN-CN2A", database: "CNTXT", sessionId: "SESSION-1", title: "Title CN2A" });
  assert.equal(registry.databaseForSession("SESSION-1"), "CNTXT");
});

test("an overview row from another session is refused and the created session is reported", async () => {
  const snapshots = createResultSnapshotStore();
  const { fetchImpl } = makeFetch({
    overviewRows: [overviewRow("CN1A", { simVal: 1, semanticSort: 1 }), overviewRow("CN2A", { simVal: 1, semanticSort: 2, ssId: "SESSION-OTHER" })],
  });
  const result = await executeBooleanSearch({ args, authorization: "Bearer TOKEN", fetchImpl, snapshots });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "RESULT_SESSION_MISMATCH");
  assert.equal(result.error.session_id, "SESSION-1");
  assert.equal(snapshots.has("SESSION-1"), false);
});

test("without a snapshot store the search behaves exactly as before", async () => {
  const { fetchImpl } = makeFetch();
  const result = await executeBooleanSearch({ args, authorization: "Bearer TOKEN", fetchImpl });
  assert.deepEqual(result, { ok: true, database: "CNTXT", total_hits: 17, session_id: "SESSION-1" });
});

test("session creation and overview run under the search lock, which is released afterwards", async () => {
  const events = [];
  const searchLock = {
    acquire: async () => { events.push("acquire"); return () => events.push("release"); },
  };
  const { fetchImpl } = makeFetch({
    onExecute: async () => events.push("execute"),
    onOverview: async () => events.push("overview"),
  });
  const result = await executeBooleanSearch({ args, authorization: "Bearer TOKEN", fetchImpl, searchLock, snapshots: createResultSnapshotStore() });
  assert.equal(result.ok, true);
  assert.deepEqual(events, ["acquire", "execute", "overview", "release"]);
});

test("a busy search lock fails before any search is submitted", async () => {
  const searchLock = {
    acquire: async () => {
      const error = new Error("Another Boolean search is still being frozen for this account. Nothing was sent; retry this exact search shortly.");
      error.code = "SEARCH_BUSY";
      throw error;
    },
  };
  const { calls, fetchImpl } = makeFetch();
  const result = await executeBooleanSearch({ args, authorization: "Bearer TOKEN", fetchImpl, searchLock, snapshots: createResultSnapshotStore() });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "SEARCH_BUSY");
  assert.equal(result.error.session_id, undefined);
  assert.ok(!calls.some((call) => call.path.endsWith("/action/executeSearch")), "nothing was submitted");
});

test("the lock is released when the search fails after submission", async () => {
  const events = [];
  const searchLock = { acquire: async () => { events.push("acquire"); return () => events.push("release"); } };
  const { fetchImpl } = makeFetch({ onOverview: async () => { throw new Error("socket closed"); } });
  const result = await executeBooleanSearch({ args, authorization: "Bearer TOKEN", fetchImpl, searchLock, snapshots: createResultSnapshotStore() });
  assert.equal(result.ok, false);
  assert.equal(result.error.session_id, "SESSION-1");
  assert.deepEqual(events, ["acquire", "release"]);
});

test("forOverview business 500 probes non-semantic overview and recovers confirmed zero hits", async () => {
  const snapshots = createResultSnapshotStore();
  const registry = createRecordRegistry();
  const overviewBodies = [];
  const { fetchImpl } = makeFetch();
  const result = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    snapshots,
    registry,
    fetchImpl: async (input) => {
      const path = new URL(input.url).pathname;
      if (path.endsWith("/new/forOverview")) {
        const body = JSON.parse(input.body);
        overviewBodies.push(body);
        if (overviewBodies.length === 1) {
          return { status: 200, bodyText: JSON.stringify({ status: 500, message: "语义排序异常" }) };
        }
        return {
          status: 200,
          bodyText: JSON.stringify({ status: 200, t: { ssId: "SESSION-1", hitCounts: 0, resultList: [] } }),
        };
      }
      return fetchImpl(input);
    },
  });
  assert.deepEqual(result, { ok: true, database: "CNTXT", total_hits: 0, session_id: "SESSION-1" });
  assert.equal(overviewBodies.length, 2);
  assert.equal(overviewBodies[0].searchType, "boolean-semantic");
  assert.equal(overviewBodies[1].searchType, "boolean");
  assert.equal(overviewBodies[1].size, 1);
  assert.equal(overviewBodies[1].showAbsFlag, "0");
  assert.deepEqual(snapshots.get("SESSION-1").records, []);
  assert.equal(registry.databaseForSession("SESSION-1"), "CNTXT");
});

test("forOverview business 500 with zero-hit message recovers even if probe also fails", async () => {
  const { fetchImpl } = makeFetch();
  const result = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/new/forOverview")) {
        return { status: 200, bodyText: JSON.stringify({ status: 500, message: "检索结果为空" }) };
      }
      return fetchImpl(input);
    },
  });
  assert.deepEqual(result, { ok: true, database: "CNTXT", total_hits: 0, session_id: "SESSION-1" });
});

test("forOverview business 500 with non-zero probe or generic error returns RESULT_SESSION_READ_FAILED with remote_message", async () => {
  const { fetchImpl } = makeFetch();
  let calls = 0;
  const nonZero = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/new/forOverview")) {
        calls += 1;
        if (calls === 1) return { status: 200, bodyText: JSON.stringify({ status: 500, message: "系统内部错误" }) };
        return { status: 200, bodyText: JSON.stringify({ status: 200, t: { ssId: "SESSION-1", hitCounts: 42, resultList: [] } }) };
      }
      return fetchImpl(input);
    },
  });
  assert.equal(nonZero.ok, false);
  assert.equal(nonZero.error.code, "RESULT_SESSION_READ_FAILED");
  assert.equal(nonZero.error.status, 500);
  assert.equal(nonZero.error.session_id, "SESSION-1");
  assert.equal(nonZero.error.remote_message, "系统内部错误");
  assert.match(nonZero.error.message, /returned session_id instead of rerunning/i);

  const generic = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/new/forOverview")) {
        return { status: 200, bodyText: JSON.stringify({ status: 500, message: "服务繁忙" }) };
      }
      return fetchImpl(input);
    },
  });
  assert.equal(generic.ok, false);
  assert.equal(generic.error.code, "RESULT_SESSION_READ_FAILED");
  assert.equal(generic.error.status, 500);
  assert.equal(generic.error.remote_message, "服务繁忙");
});

test("valid/boolterm business 500 returns REMOTE_API_ERROR while executeSearch business 500 returns REMOTE_OUTCOME_UNKNOWN", async () => {
  const { fetchImpl } = makeFetch();
  const valFail = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/valid/boolterm")) {
        return { status: 200, bodyText: JSON.stringify({ status: 500, message: "表达式校验异常" }) };
      }
      return fetchImpl(input);
    },
  });
  assert.equal(valFail.ok, false);
  assert.equal(valFail.error.code, "REMOTE_API_ERROR");
  assert.equal(valFail.error.status, 500);
  assert.equal(valFail.error.remote_message, "表达式校验异常");

  const execFail = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/action/executeSearch")) {
        return { status: 200, bodyText: JSON.stringify({ status: 500, message: "执行失败" }) };
      }
      return fetchImpl(input);
    },
  });
  assert.equal(execFail.ok, false);
  assert.equal(execFail.error.code, "REMOTE_OUTCOME_UNKNOWN");
  assert.equal(execFail.error.status, 500);
  assert.equal(execFail.error.remote_message, "执行失败");
});

test("direct zero-hit forOverview without semSortCounts succeeds and freezes empty snapshot", async () => {
  const snapshots = createResultSnapshotStore();
  const { fetchImpl } = makeFetch();
  const result = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    snapshots,
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/new/forOverview")) {
        return { status: 200, bodyText: JSON.stringify({ status: 200, t: { ssId: "SESSION-1", hitCounts: 0, resultList: [] } }) };
      }
      return fetchImpl(input);
    },
  });
  assert.deepEqual(result, { ok: true, database: "CNTXT", total_hits: 0, session_id: "SESSION-1" });
  assert.deepEqual(snapshots.get("SESSION-1").records, []);
});

test("catalogCache reuses /dbAll within TTL and clears when auth token refreshes", async () => {
  const catalogCache = createCatalogCache();
  const { calls, fetchImpl } = makeFetch();
  const first = await executeBooleanSearch({ args, authorization: "Bearer TOKEN-1", fetchImpl, catalogCache });
  const second = await executeBooleanSearch({ args, authorization: "Bearer TOKEN-1", fetchImpl, catalogCache });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(calls.filter((c) => c.path.endsWith("/dbAll")).length, 1);

  const tokenManager = {
    authorization: async () => ({ authorization: "Bearer TOKEN-1" }),
    refresh: async () => ({ authorization: "Bearer TOKEN-2" }),
  };
  await executeFusionBooleanTool({
    args,
    tokenManager,
    catalogCache,
    executeBoolean: async () => ({ ok: false, error: { code: "REMOTE_AUTH_REJECTED", message: "expired" } }),
  });
  assert.equal(catalogCache.get("Bearer TOKEN-1"), null);

  await executeBooleanSearch({ args, authorization: "Bearer TOKEN-1", fetchImpl, catalogCache });
  assert.equal(calls.filter((c) => c.path.endsWith("/dbAll")).length, 2);
});

test("read-only pre-execution endpoints retry once on timeout while executeSearch never retries", async () => {
  assert.equal(FUSION_BOOLEAN_SEARCH_TIMEOUT_MS, 50_000);
  const { fetchImpl } = makeFetch();
  let validateAttempts = 0;
  const ok = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/valid/boolterm")) {
        validateAttempts += 1;
        if (validateAttempts === 1) {
          const err = new Error("request timed out");
          err.code = "TIMEOUT";
          throw err;
        }
      }
      return fetchImpl(input);
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(validateAttempts, 2);

  let execAttempts = 0;
  const noRetry = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/action/executeSearch")) {
        execAttempts += 1;
        const err = new Error("request timed out");
        err.code = "TIMEOUT";
        throw err;
      }
      return fetchImpl(input);
    },
  });
  assert.equal(noRetry.ok, false);
  assert.equal(noRetry.error.code, "REMOTE_OUTCOME_UNKNOWN");
  assert.equal(execAttempts, 1);
});

test("untitled VEN overview rows fall back to (untitled) while missing pnId still fails", async () => {
  const withVen = (baseFetch) => async (input) => {
    if (new URL(input.url).pathname.endsWith("/dbAll")) {
      return { status: 200, bodyText: JSON.stringify({ status: 200, t: { allList: [{ dbCode: "VEN", dbId: "DB301" }] } }) };
    }
    return baseFetch(input);
  };
  const snapshots = createResultSnapshotStore();
  const { fetchImpl } = makeFetch({
    overviewRows: [{ pnId: "US999A1", ti: "", simVal: 80, semanticSort: 1 }],
  });
  const ok = await executeBooleanSearch({ args: { database: "VEN", query: "A01B1/00/IC" }, authorization: "Bearer TOKEN", fetchImpl: withVen(fetchImpl), snapshots });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(snapshots.get("SESSION-1").records[0].ti, "(untitled)");

  const missingPn = makeFetch({ overviewRows: [{ ti: "Has Title", simVal: 80, semanticSort: 1 }] });
  const bad = await executeBooleanSearch({ args: { database: "VEN", query: "A01B1/00/IC" }, authorization: "Bearer TOKEN", fetchImpl: withVen(missingPn.fetchImpl), snapshots: createResultSnapshotStore() });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "REMOTE_RESPONSE_INVALID");
});

test("catalogCache refuses empty/partial catalogs, bounds entries, and uses tightened timeout detection + 20s preflight budget", async () => {
  const catalogCache = createCatalogCache({ maxEntries: 2 });
  catalogCache.set("Bearer T1", { allList: [] });
  assert.equal(catalogCache.get("Bearer T1"), null);

  const partialFetch = async () => ({ status: 200, bodyText: JSON.stringify({ status: 200, t: { allList: [{ dbCode: "ENTXT", dbId: "DB297" }] } }) });
  const miss = await executeBooleanSearch({ args, authorization: "Bearer T1", fetchImpl: partialFetch, catalogCache });
  assert.equal(miss.error.code, "DATABASE_NOT_FOUND");
  assert.equal(catalogCache.get("Bearer T1"), null, "partial catalog missing requested DB must not be cached");

  catalogCache.set("Bearer A", { allList: [{ dbCode: "CNTXT", dbId: "1" }] });
  catalogCache.set("Bearer B", { allList: [{ dbCode: "CNTXT", dbId: "2" }] });
  catalogCache.set("Bearer C", { allList: [{ dbCode: "CNTXT", dbId: "3" }] });
  assert.equal(catalogCache.get("Bearer A"), null);
  assert.ok(catalogCache.get("Bearer B"));
  assert.ok(catalogCache.get("Bearer C"));

  assert.equal(isTimeoutError({ code: "ETIMEDOUT", message: "connect fail" }), true);
  assert.equal(isTimeoutError({ message: "Invalid timeoutMs parameter" }), false);
  assert.equal(isTimeoutError({ message: "runtime output truncated" }), false);
  assert.equal(FUSION_PREFLIGHT_TIMEOUT_MS, 20_000);

  const seenTimeouts = [];
  const { fetchImpl } = makeFetch();
  await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    fetchImpl: async (input) => {
      seenTimeouts.push([new URL(input.url).pathname.split("/").pop(), input.timeoutMs]);
      return fetchImpl(input);
    },
  });
  assert.deepEqual(seenTimeouts, [
    ["dbAll", 20_000],
    ["boolterm", 20_000],
    ["selectElement", 20_000],
    ["executeSearch", 50_000],
    ["forOverview", 50_000],
  ]);
});

test("full-diff review regressions: zero-hit probe checks ssId/hits/abort, partial cache re-fetches, maxEntries=0 safe, non-array zero-hit resultList", async () => {
  // A-H1: probe returning hitCounts > 0 overrides bare/matching zero-hit wording
  const { fetchImpl } = makeFetch();
  const nonZeroProbe = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    snapshots: createResultSnapshotStore(),
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/new/forOverview")) {
        const body = JSON.parse(input.body);
        if (body.searchType === "boolean-semantic") {
          return { status: 200, bodyText: JSON.stringify({ status: 500, message: "无相关结果" }) };
        }
        return { status: 200, bodyText: JSON.stringify({ status: 200, t: { ssId: "SESSION-1", hitCounts: 85, resultList: [{ pnId: "CN1A" }] } }) };
      }
      return fetchImpl(input);
    },
  });
  assert.equal(nonZeroProbe.ok, false);
  assert.equal(nonZeroProbe.error.code, "RESULT_SESSION_READ_FAILED");

  // A-H1: probe returning foreign ssId must NOT confirm zero hits
  const foreignProbe = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    snapshots: createResultSnapshotStore(),
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/new/forOverview")) {
        const body = JSON.parse(input.body);
        if (body.searchType === "boolean-semantic") {
          return { status: 200, bodyText: JSON.stringify({ status: 500, message: "语义排序异常" }) };
        }
        return { status: 200, bodyText: JSON.stringify({ status: 200, t: { ssId: "OTHER-SESSION", hitCounts: 0, resultList: [] } }) };
      }
      return fetchImpl(input);
    },
  });
  assert.equal(foreignProbe.ok, false);
  assert.equal(foreignProbe.error.code, "RESULT_SESSION_READ_FAILED");

  // A-M6: cancellation during zero-hit probe must propagate REMOTE_OUTCOME_UNKNOWN
  const controller = new AbortController();
  const api = createFusionBooleanSearchApi({
    authorization: "Bearer TOKEN",
    signal: controller.signal,
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/new/forOverview")) {
        const body = JSON.parse(input.body);
        if (body.searchType === "boolean-semantic") {
          return { status: 200, bodyText: JSON.stringify({ status: 500, message: "系统错误" }) };
        }
        controller.abort();
        throw new Error("aborted");
      }
      return fetchImpl(input);
    },
  });
  const aborted = await executeBooleanSearch({ args, api, snapshots: createResultSnapshotStore() });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.error.code, "REMOTE_OUTCOME_UNKNOWN");

  // A-M9: cached partial catalog re-fetches /dbAll once on DATABASE_NOT_FOUND
  const cache = createCatalogCache();
  cache.set("Bearer TOKEN", { allList: [{ dbCode: "CNTXT", dbId: "DB201" }] });
  let dbAllCalls = 0;
  const refetched = await executeBooleanSearch({
    args: { database: "DWPI", query: "A01B1/00/IC" },
    authorization: "Bearer TOKEN",
    catalogCache: cache,
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/dbAll")) {
        dbAllCalls += 1;
        return { status: 200, bodyText: JSON.stringify({ status: 200, t: { allList: [{ dbCode: "CNTXT", dbId: "DB201" }, { dbCode: "DWPI", dbId: "DB202" }] } }) };
      }
      return fetchImpl(input);
    },
  });
  assert.equal(refetched.ok, true);
  assert.equal(dbAllCalls, 1);

  // A-L10: direct zero-hit overview with non-array resultList freezes empty snapshot cleanly
  const snaps = createResultSnapshotStore();
  const nonArrayZero = await executeBooleanSearch({
    args,
    authorization: "Bearer TOKEN",
    snapshots: snaps,
    fetchImpl: async (input) => {
      if (new URL(input.url).pathname.endsWith("/new/forOverview")) {
        return { status: 200, bodyText: JSON.stringify({ status: 200, t: { ssId: "SESSION-1", hitCounts: 0, resultList: "" } }) };
      }
      return fetchImpl(input);
    },
  });
  assert.deepEqual(nonArrayZero, { ok: true, database: "CNTXT", total_hits: 0, session_id: "SESSION-1" });
  assert.deepEqual(snaps.get("SESSION-1").records, []);

  // A-L11: maxEntries: 0 must not loop forever
  const zeroCache = createCatalogCache({ maxEntries: 0 });
  zeroCache.set("Bearer TOKEN", { allList: [{ dbCode: "CNTXT", dbId: "DB201" }] });
  assert.equal(zeroCache.get("Bearer TOKEN"), null);
});
