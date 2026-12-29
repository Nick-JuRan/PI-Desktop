import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  FUSION_FULL_TEXT_ENDPOINT,
  FUSION_FULL_TEXT_MAX_CHARS,
  FUSION_FULL_TEXT_REFERER,
  FUSION_FULL_TEXT_TIMEOUT_MS,
  createFusionFullTextApi,
  executeFullText,
  fullTextPayload,
  validateFullTextInput,
} from "../src/full-text.mjs";
import { createGroundingCache } from "../src/grounding-cache.mjs";
import { createRecordRegistry } from "../src/record-registry.mjs";

const FULL_TEXT_HTML = `
<table>
  <tr><td id="claim_title">权利要求</td></tr>
  <tr><td id="claim_1">1.一种可调鞋跟。</td></tr>
  <tr><td id="claim_2">2.根据权利要求1所述的鞋跟。</td></tr>
  <tr><td id="description_title">说明书</td></tr>
  <tr><td id="description_1">技术领域</td></tr>
  <tr><td id="description_2">本发明涉及鞋跟。</td></tr>
</table>`;

const RENDERED_BODY = [
  "权利要求",
  "1.一种可调鞋跟。",
  "2.根据权利要求1所述的鞋跟。",
  "",
  "说明书",
  "技术领域",
  "[0002] 本发明涉及鞋跟。",
].join("\n");

function envelope(t, message = null) {
  return { status: 200, bodyText: JSON.stringify({ status: 200, t, message }) };
}

function recordingFetch(responses) {
  const calls = [];
  const queue = [...responses];
  const fetchImpl = async (input) => {
    calls.push(input);
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next ?? envelope(null, "no more responses");
  };
  return { calls, fetchImpl };
}

function registryWithRecord() {
  const registry = createRecordRegistry();
  registry.rememberSession("SESSION-1", "CNTXT");
  registry.rememberRecords("SESSION-1", [
    { ssId: "SESSION-1", pnId: "CN1A;CN1B", anId: "CN2022001.1", dbName: "CNTXT", ti: "可调鞋跟" },
  ]);
  return registry;
}

test("only pnId is accepted and it must be a non-empty string", () => {
  assert.equal(validateFullTextInput({ pnId: "CN1A" }), null);
  for (const args of [undefined, [], { pnId: "" }, { pnId: 12 }, { pnId: "CN1A", page: 1 }, { pnId: "x".repeat(1001) }]) {
    const result = validateFullTextInput(args);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "INVALID_INPUT");
  }
});

test("the payload mirrors the original SDK's quick-view request", () => {
  assert.deepEqual(fullTextPayload({ pnId: "CN1A", anId: "AN1", database: "CNTXT" }), {
    anid: "AN1",
    pnid: "CN1A",
    source: "GENERAL",
    patType: "PATENT",
    viewDb: "CNTXT",
  });
  assert.deepEqual(fullTextPayload({ pnId: "CN1A" }), {
    anid: "",
    pnid: "CN1A",
    source: "GENERAL",
    patType: "PATENT",
    viewDb: "",
  });
});

test("a listed record is read with the registered session, database and application number", async () => {
  const { calls, fetchImpl } = recordingFetch([envelope({ fullTextHtml: FULL_TEXT_HTML })]);
  const text = await executeFullText({
    args: { pnId: "CN1B" },
    authorization: "Bearer token-1",
    fetchImpl,
    registry: registryWithRecord(),
  });
  assert.equal(typeof text, "string");
  assert.equal(text, `CN1A;CN1B  可调鞋跟\n\n${RENDERED_BODY}`);
  assert.equal(calls.length, 1);
  const request = calls[0];
  assert.equal(request.url, `http://10.160.28.16/api${FUSION_FULL_TEXT_ENDPOINT}`);
  assert.equal(request.method, "POST");
  assert.equal(request.timeoutMs, FUSION_FULL_TEXT_TIMEOUT_MS);
  assert.equal(request.headers.Authorization, "Bearer token-1");
  assert.equal(request.headers.Referer, FUSION_FULL_TEXT_REFERER);
  assert.equal(request.headers.ssid, "SESSION-1");
  assert.deepEqual(JSON.parse(request.body), {
    anid: "CN2022001.1",
    pnid: "CN1A;CN1B",
    source: "GENERAL",
    patType: "PATENT",
    viewDb: "CNTXT",
  });
});

test("an unlisted pnId is requested bare: no ssid header, empty anid and viewDb, no title", async () => {
  const { calls, fetchImpl } = recordingFetch([envelope({ fullTextHtml: FULL_TEXT_HTML })]);
  const text = await executeFullText({
    args: { pnId: "CN9Z" },
    authorization: "Bearer token-1",
    fetchImpl,
    registry: createRecordRegistry(),
  });
  assert.equal(text, `CN9Z\n\n${RENDERED_BODY}`);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.ssid, undefined);
  assert.deepEqual(JSON.parse(calls[0].body), { anid: "", pnid: "CN9Z", source: "GENERAL", patType: "PATENT", viewDb: "" });
});

test("without a registry the tool still works from the pnId alone", async () => {
  const { fetchImpl } = recordingFetch([envelope({ fullTextHtml: FULL_TEXT_HTML })]);
  const text = await executeFullText({ args: { pnId: "CN1A" }, authorization: "Bearer t", fetchImpl });
  assert.equal(text, `CN1A\n\n${RENDERED_BODY}`);
});

test("when the application number has no full text the publication number alone is tried once more", async () => {
  const { calls, fetchImpl } = recordingFetch([
    envelope(null, "未收录"),
    envelope({ fullTextHtml: FULL_TEXT_HTML }),
  ]);
  const text = await executeFullText({
    args: { pnId: "CN1A" },
    authorization: "Bearer t",
    fetchImpl,
    registry: registryWithRecord(),
  });
  assert.equal(text, `CN1A;CN1B  可调鞋跟\n\n${RENDERED_BODY}`);
  assert.deepEqual(calls.map((call) => JSON.parse(call.body).anid), ["CN2022001.1", ""]);
  assert.deepEqual(calls.map((call) => call.headers.ssid), ["SESSION-1", "SESSION-1"]);
});

test("a merged identity is reduced to the members the endpoint accepts", async () => {
  const registry = createRecordRegistry();
  registry.rememberSession("SESSION-1", "CNTXT");
  registry.rememberRecords("SESSION-1", [
    { ssId: "SESSION-1", pnId: "CN1A;CN1B;CN1C", anId: "CN2022001.1;CN2022002.2", dbName: "CNTXT", ti: "可调鞋跟" },
  ]);
  const { calls, fetchImpl } = recordingFetch([
    envelope(null, "未检索到收录的文献！"),
    envelope({ fullTextHtml: FULL_TEXT_HTML }),
  ]);
  const text = await executeFullText({
    args: { pnId: "CN1B" },
    authorization: "Bearer t",
    fetchImpl,
    registry,
  });
  assert.equal(text, `CN1A;CN1B;CN1C  可调鞋跟\n\n${RENDERED_BODY}`);
  // The endpoint rejects a `;`-joined application number, and a `;`-joined
  // publication number when no application number is sent: the first request
  // carries the first application member with the merged publication list
  // (the shape the web QuickView page sends), the second the first
  // publication member alone.
  assert.deepEqual(calls.map((call) => JSON.parse(call.body)), [
    { anid: "CN2022001.1", pnid: "CN1A;CN1B;CN1C", source: "GENERAL", patType: "PATENT", viewDb: "CNTXT" },
    { anid: "", pnid: "CN1A", source: "GENERAL", patType: "PATENT", viewDb: "CNTXT" },
  ]);
});

test("a listed record without an application number is read by its first publication member", async () => {
  const registry = createRecordRegistry();
  registry.rememberSession("SESSION-1", "CNTXT");
  registry.rememberRecords("SESSION-1", [
    { ssId: "SESSION-1", pnId: "CN1A;CN1B", dbName: "CNTXT", ti: "可调鞋跟" },
  ]);
  const { calls, fetchImpl } = recordingFetch([envelope({ fullTextHtml: FULL_TEXT_HTML })]);
  const text = await executeFullText({
    args: { pnId: "CN1B" },
    authorization: "Bearer t",
    fetchImpl,
    registry,
  });
  assert.equal(text, `CN1A;CN1B  可调鞋跟\n\n${RENDERED_BODY}`);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].body), { anid: "", pnid: "CN1A", source: "GENERAL", patType: "PATENT", viewDb: "CNTXT" });
});

test("a record the store has not indexed is reported with the provider's reason, not as bad input", async () => {
  const { calls, fetchImpl } = recordingFetch([
    envelope(null, "该文献未收录于快速全文库"),
    envelope(null, "该文献未收录于快速全文库"),
    envelope(null, "该文献未收录于快速全文库"),
    envelope(null, "该文献未收录于快速全文库"),
    envelope(null, "该文献未收录于快速全文库"),
  ]);
  const result = await executeFullText({
    args: { pnId: "CN1A" },
    authorization: "Bearer t",
    fetchImpl,
    registry: registryWithRecord(),
  });
  assert.deepEqual(result, {
    ok: false,
    error: { code: "FULL_TEXT_UNAVAILABLE", message: "该文献未收录于快速全文库", endpoint: FUSION_FULL_TEXT_ENDPOINT },
  });
  // Tries anId+merged pnId, member 1 (CN1A), member 2 (CN1B), then bare fallback across all ordered members.
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.map((c) => ({ ...JSON.parse(c.body), ssid: c.headers.ssid })), [
    { anid: "CN2022001.1", pnid: "CN1A;CN1B", source: "GENERAL", patType: "PATENT", viewDb: "CNTXT", ssid: "SESSION-1" },
    { anid: "", pnid: "CN1A", source: "GENERAL", patType: "PATENT", viewDb: "CNTXT", ssid: "SESSION-1" },
    { anid: "", pnid: "CN1B", source: "GENERAL", patType: "PATENT", viewDb: "CNTXT", ssid: "SESSION-1" },
    { anid: "", pnid: "CN1A", source: "GENERAL", patType: "PATENT", viewDb: "", ssid: undefined },
    { anid: "", pnid: "CN1B", source: "GENERAL", patType: "PATENT", viewDb: "", ssid: undefined },
  ]);
});

test("a data object without fullTextHtml is also unavailable, with a default message", async () => {
  const { fetchImpl } = recordingFetch([envelope({ other: 1 })]);
  const result = await executeFullText({ args: { pnId: "CN1A" }, authorization: "Bearer t", fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "FULL_TEXT_UNAVAILABLE");
  assert.match(result.error.message, /no readable full text/u);
});

test("HTML without any claim or description cell is reported as unparsed", async () => {
  const { fetchImpl } = recordingFetch([envelope({ fullTextHtml: "<table><tr><td>nothing recognizable</td></tr></table>" })]);
  const result = await executeFullText({ args: { pnId: "CN1A" }, authorization: "Bearer t", fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "FULL_TEXT_UNPARSED");
});

test("transport and envelope failures map to the plugin's error codes", async () => {
  const cases = [
    [{ status: 401, bodyText: "" }, "REMOTE_AUTH_REJECTED"],
    [{ status: 403, bodyText: "" }, "REMOTE_AUTH_REJECTED"],
    [{ status: 502, bodyText: "" }, "REMOTE_HTTP_ERROR"],
    [{ status: 200, bodyText: "<html>" }, "REMOTE_RESPONSE_INVALID"],
    [{ status: 200, bodyText: JSON.stringify({ status: 500, message: "服务异常" }) }, "REMOTE_API_ERROR"],
    [{ bodyText: "{}" }, "REMOTE_RESPONSE_INVALID"],
  ];
  for (const [response, code] of cases) {
    const { fetchImpl } = recordingFetch([response]);
    const result = await executeFullText({ args: { pnId: "CN1A" }, authorization: "Bearer t", fetchImpl });
    assert.equal(result.ok, false, code);
    assert.equal(result.error.code, code);
    if (code === "REMOTE_API_ERROR") assert.equal(result.error.message, "服务异常");
  }
});

test("a cancelled call is reported as CANCELLED and never parsed", async () => {
  const controller = new AbortController();
  const { fetchImpl } = recordingFetch([envelope({ fullTextHtml: FULL_TEXT_HTML })]);
  controller.abort();
  const result = await executeFullText({ args: { pnId: "CN1A" }, authorization: "Bearer t", fetchImpl, signal: controller.signal });
  assert.equal(result.error.code, "CANCELLED");
});

test("the api requires a fetch implementation and an authorization header", () => {
  assert.throws(() => createFusionFullTextApi({ authorization: "Bearer t" }), TypeError);
  assert.throws(() => createFusionFullTextApi({ fetchImpl: async () => ({}), authorization: "" }), /authorization header/u);
});

test("the safety cap is applied to the rendered text", async () => {
  const cells = Array.from({ length: 40 }, (_, index) => `<td id="description_${index + 1}">${"正文".repeat(30)}</td>`).join("");
  const { fetchImpl } = recordingFetch([envelope({ fullTextHtml: `<td id="claim_1">1.一种装置。</td>${cells}` })]);
  const text = await executeFullText({ args: { pnId: "CN1A" }, authorization: "Bearer t", fetchImpl, maxChars: 800 });
  assert.equal(typeof text, "string");
  assert.match(text, /\[全文超长，已截断于第 \d+ 段\]$/u);
});

test("full-text uses a 45s timeout and retries once on transient timeout", async () => {
  assert.equal(FUSION_FULL_TEXT_TIMEOUT_MS, 45_000);
  const timeoutErr = new Error("fetch timed out");
  timeoutErr.code = "TIMEOUT";
  const { calls, fetchImpl } = recordingFetch([timeoutErr, envelope({ fullTextHtml: FULL_TEXT_HTML })]);
  const text = await executeFullText({ args: { pnId: "CN1A" }, authorization: "Bearer t", fetchImpl });
  assert.equal(typeof text, "string");
  assert.equal(calls.length, 2);
});

test("default full-text limit is Infinity (>300k chars is not truncated unless explicit maxChars is passed)", async () => {
  assert.equal(FUSION_FULL_TEXT_MAX_CHARS, Infinity);
  const chunk = "专利实施例详述内容".repeat(200); // 1,800 chars per paragraph
  const cells = Array.from({ length: 180 }, (_, index) => `<td id="description_${index + 1}">${chunk}</td>`).join("");
  const html = `<td id="claim_1">1.一种长文本装置。</td>${cells}`;

  const { fetchImpl } = recordingFetch([envelope({ fullTextHtml: html })]);
  const full = await executeFullText({ args: { pnId: "CN_LONG_1A" }, authorization: "Bearer t", fetchImpl });
  assert.equal(typeof full, "string");
  assert.ok(full.length > 300_000, `expected >300k chars, got ${full.length}`);
  assert.doesNotMatch(full, /\[全文超长，已截断于第 \d+ 段\]/u);
  assert.ok(full.includes("[0180] "));

  const { fetchImpl: cappedFetch } = recordingFetch([envelope({ fullTextHtml: html })]);
  const capped = await executeFullText({ args: { pnId: "CN_LONG_1A" }, authorization: "Bearer t", fetchImpl: cappedFetch, maxChars: 800 });
  assert.match(capped, /\[全文超长，已截断于第 \d+ 段\]$/u);
});

test("multi-member fallback prioritizes CN* members and rescues when member 1 is unavailable", async () => {
  const registry = createRecordRegistry();
  registry.rememberSession("S-EN", "ENTXT");
  registry.rememberRecords("S-EN", [
    { ssId: "S-EN", pnId: "US1A;EP2A;CN3A;JP4A;KR5A", anId: "", dbName: "ENTXT", ti: "Family patent" },
  ]);
  const { calls, fetchImpl } = recordingFetch([
    envelope(null, "未收录 US1A"),
    envelope({ fullTextHtml: FULL_TEXT_HTML }),
  ]);
  const text = await executeFullText({
    args: { pnId: "US1A" },
    authorization: "Bearer t",
    fetchImpl,
    registry,
  });
  assert.equal(text, `US1A;EP2A;CN3A;JP4A;KR5A  Family patent\n\n${RENDERED_BODY}`);
  // Member 1 (US1A) is tried first, then CN3A is prioritized ahead of EP2A/JP4A/KR5A.
  assert.deepEqual(calls.map((c) => JSON.parse(c.body).pnid), ["US1A", "CN3A"]);
});

test("multi-member fallback caps distinct member probes at 4 across registered and bare passes", async () => {
  const registry = createRecordRegistry();
  registry.rememberSession("S-EN", "ENTXT");
  registry.rememberRecords("S-EN", [
    { ssId: "S-EN", pnId: "US1A;EP2A;CN3A;JP4A;KR5A", anId: "", dbName: "ENTXT", ti: "Five-member family" },
  ]);
  const { calls, fetchImpl } = recordingFetch(Array.from({ length: 10 }, () => envelope(null, "未收录")));
  const result = await executeFullText({
    args: { pnId: "US1A" },
    authorization: "Bearer t",
    fetchImpl,
    registry,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "FULL_TEXT_UNAVAILABLE");
  assert.deepEqual(calls.map((c) => ({ pnid: JSON.parse(c.body).pnid, viewDb: JSON.parse(c.body).viewDb, ssid: c.headers.ssid })), [
    { pnid: "US1A", viewDb: "ENTXT", ssid: "S-EN" },
    { pnid: "CN3A", viewDb: "ENTXT", ssid: "S-EN" },
    { pnid: "EP2A", viewDb: "ENTXT", ssid: "S-EN" },
    { pnid: "JP4A", viewDb: "ENTXT", ssid: "S-EN" },
    { pnid: "US1A", viewDb: "", ssid: undefined },
    { pnid: "CN3A", viewDb: "", ssid: undefined },
    { pnid: "EP2A", viewDb: "", ssid: undefined },
    { pnid: "JP4A", viewDb: "", ssid: undefined },
  ]);
});

test("bare fallback (empty viewDb and no ssid) rescues when an abstract-only viewDb rejects the request", async () => {
  const registry = createRecordRegistry();
  registry.rememberSession("S-DWPI", "DWPI");
  registry.rememberRecords("S-DWPI", [
    { ssId: "S-DWPI", pnId: "US999A", anId: "US17999", dbName: "DWPI", ti: "DWPI record" },
  ]);
  const { calls, fetchImpl } = recordingFetch([
    envelope(null, "DWPI无全文"),
    envelope(null, "DWPI无全文"),
    envelope({ fullTextHtml: FULL_TEXT_HTML }),
  ]);
  const text = await executeFullText({
    args: { pnId: "US999A" },
    authorization: "Bearer t",
    fetchImpl,
    registry,
  });
  assert.equal(text, `US999A  DWPI record\n\n${RENDERED_BODY}`);
  assert.deepEqual(calls.map((c) => ({ ...JSON.parse(c.body), ssid: c.headers.ssid })), [
    { anid: "US17999", pnid: "US999A", source: "GENERAL", patType: "PATENT", viewDb: "DWPI", ssid: "S-DWPI" },
    { anid: "", pnid: "US999A", source: "GENERAL", patType: "PATENT", viewDb: "DWPI", ssid: "S-DWPI" },
    { anid: "", pnid: "US999A", source: "GENERAL", patType: "PATENT", viewDb: "", ssid: undefined },
  ]);
});

test("bare fallback tries all ordered members so DWPI multi-member US2020111A1;CN111222A rescues via bare CN111222A", async () => {
  const registry = createRecordRegistry();
  registry.rememberSession("S-DWPI", "DWPI");
  registry.rememberRecords("S-DWPI", [
    { ssId: "S-DWPI", pnId: "US2020111A1;CN111222A", anId: "US16111", dbName: "DWPI", ti: "DWPI multi-member" },
  ]);
  const { calls, fetchImpl } = recordingFetch([
    envelope(null, "DWPI无全文"),
    envelope(null, "DWPI无全文"),
    envelope(null, "DWPI无全文"),
    envelope(null, "US成员无快速全文"),
    envelope({ fullTextHtml: FULL_TEXT_HTML }),
  ]);
  const text = await executeFullText({
    args: { pnId: "US2020111A1" },
    authorization: "Bearer t",
    fetchImpl,
    registry,
  });
  assert.equal(text, `US2020111A1;CN111222A  DWPI multi-member\n\n${RENDERED_BODY}`);
  assert.deepEqual(calls.map((c) => ({ ...JSON.parse(c.body), ssid: c.headers.ssid })), [
    { anid: "US16111", pnid: "US2020111A1;CN111222A", source: "GENERAL", patType: "PATENT", viewDb: "DWPI", ssid: "S-DWPI" },
    { anid: "", pnid: "US2020111A1", source: "GENERAL", patType: "PATENT", viewDb: "DWPI", ssid: "S-DWPI" },
    { anid: "", pnid: "CN111222A", source: "GENERAL", patType: "PATENT", viewDb: "DWPI", ssid: "S-DWPI" },
    { anid: "", pnid: "US2020111A1", source: "GENERAL", patType: "PATENT", viewDb: "", ssid: undefined },
    { anid: "", pnid: "CN111222A", source: "GENERAL", patType: "PATENT", viewDb: "", ssid: undefined },
  ]);
});

test("full-text cache read-through skips HTTP completely and renders identical claims, headings, and paragraphs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fusion-ft-cache-test-"));
  const cache = createGroundingCache({ dbPath: join(dir, "grounding.sqlite"), nowMs: () => 50_000 });
  try {
    const registry = registryWithRecord();
    const { calls, fetchImpl } = recordingFetch([envelope({ fullTextHtml: FULL_TEXT_HTML })]);

    const first = await executeFullText({
      args: { pnId: "CN1A" },
      authorization: "Bearer t",
      fetchImpl,
      registry,
      groundingCache: cache,
    });
    assert.equal(calls.length, 1);
    assert.equal(first, `CN1A;CN1B  可调鞋跟\n\n${RENDERED_BODY}`);

    // Second read via another family member (and even without registry) hits cache with 0 HTTP calls.
    const second = await executeFullText({
      args: { pnId: "cn-1b" },
      authorization: "Bearer t",
      fetchImpl: async () => {
        throw new Error("HTTP must not be called on cache hit");
      },
      groundingCache: cache,
    });
    assert.equal(second, first);
  } finally {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("single-member fallback grounds all members but scopes full-document cache to the fetched member", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fusion-ft-scoped-fallback-test-"));
  const dbPath = join(dir, "grounding.sqlite");
  const cache = createGroundingCache({ dbPath, nowMs: () => 60_000 });
  const US_FULL_TEXT_HTML = `
<table>
  <tr><td id="claim_title">Claims</td></tr>
  <tr><td id="claim_1">1. An adjustable US shoe heel.</td></tr>
  <tr><td id="description_title">Description</td></tr>
  <tr><td id="description_1">Technical Field</td></tr>
  <tr><td id="description_2">The present US disclosure relates to a heel.</td></tr>
</table>`;
  try {
    const registry = createRecordRegistry();
    registry.rememberSession("S-DWPI", "DWPI");
    registry.rememberRecords("S-DWPI", [
      { ssId: "S-DWPI", pnId: "US2020111A1;CN111222A", anId: "US16111", dbName: "DWPI", ti: "DWPI multi-member" },
    ]);

    const { calls: initialCalls, fetchImpl: initialFetch } = recordingFetch([
      envelope(null, "DWPI无全文"),
      envelope(null, "DWPI无全文"),
      envelope(null, "DWPI无全文"),
      envelope(null, "US成员无快速全文"),
      envelope({ fullTextHtml: FULL_TEXT_HTML }),
    ]);

    const first = await executeFullText({
      args: { pnId: "US2020111A1;CN111222A" },
      authorization: "Bearer t",
      fetchImpl: initialFetch,
      registry,
      groundingCache: cache,
    });
    assert.equal(initialCalls.length, 5);
    assert.equal(first, `US2020111A1;CN111222A  DWPI multi-member\n\n${RENDERED_BODY}`);

    // Inspect grounding.sqlite: both members have paragraphs_json, only CN111222A has has_full_document = 1.
    const readerDb = new DatabaseSync(dbPath, { readOnly: true });
    let rows;
    try {
      rows = readerDb.prepare("SELECT * FROM fulltext_grounding ORDER BY member ASC").all().map((row) => ({ ...row }));
    } finally {
      readerDb.close();
    }
    assert.deepEqual(rows.map((row) => row.member), ["CN111222A", "US2020111A1"]);
    const cnRow = rows.find((row) => row.member === "CN111222A");
    const usRow = rows.find((row) => row.member === "US2020111A1");
    assert.deepEqual(JSON.parse(cnRow.paragraphs_json), { "0002": "本发明涉及鞋跟。" });
    assert.deepEqual(JSON.parse(usRow.paragraphs_json), { "0002": "本发明涉及鞋跟。" });
    assert.equal(cnRow.has_full_document, 1);
    assert.notEqual(cnRow.document_json, "");
    assert.equal(usRow.has_full_document, 0);
    assert.equal(usRow.document_json, "");

    const failOnHttp = async () => {
      throw new Error("HTTP must not be called on cache hit");
    };

    // Subsequent merged pnId call hits cache with 0 HTTP calls.
    const mergedHit = await executeFullText({
      args: { pnId: "US2020111A1;CN111222A" },
      authorization: "Bearer t",
      fetchImpl: failOnHttp,
      groundingCache: cache,
    });
    assert.equal(mergedHit, first);

    // Subsequent fetched-member CN111222A call hits cache with 0 HTTP calls.
    const cnHit = await executeFullText({
      args: { pnId: "CN111222A" },
      authorization: "Bearer t",
      fetchImpl: failOnHttp,
      groundingCache: cache,
    });
    assert.equal(cnHit, first);

    // Subsequent standalone US2020111A1 call does NOT receive CN111222A's cached doc; it fetches fresh.
    const { calls: usCalls, fetchImpl: usFetch } = recordingFetch([
      envelope({ fullTextHtml: US_FULL_TEXT_HTML }),
    ]);
    const usFresh = await executeFullText({
      args: { pnId: "US2020111A1" },
      authorization: "Bearer t",
      fetchImpl: usFetch,
      groundingCache: cache,
    });
    assert.equal(usCalls.length, 1);
    assert.deepEqual(JSON.parse(usCalls[0].body), {
      anid: "",
      pnid: "US2020111A1",
      source: "GENERAL",
      patType: "PATENT",
      viewDb: "",
    });
    assert.equal(usFresh, [
      "US2020111A1",
      "",
      "权利要求",
      "1. An adjustable US shoe heel.",
      "",
      "说明书",
      "Technical Field",
      "[0002] The present US disclosure relates to a heel.",
    ].join("\n"));
  } finally {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
