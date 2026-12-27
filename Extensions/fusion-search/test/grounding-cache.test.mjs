import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { executeFullText } from "../src/full-text.mjs";
import { createGroundingCache, resolveGroundingCachePath } from "../src/grounding-cache.mjs";
import { createRecordRegistry } from "../src/record-registry.mjs";
import { executeFusionFullTextTool } from "../src/tool-executor.mjs";

const require = createRequire(import.meta.url);

const FULL_TEXT_HTML = `
<table>
  <tr><td id="claim_title">权利要求</td></tr>
  <tr><td id="claim_1">1.一种散热结构。</td></tr>
  <tr><td id="description_title">说明书</td></tr>
  <tr><td id="description_1">技术领域</td></tr>
  <tr><td id="description_2">本发明涉及散热领域。</td></tr>
  <tr><td id="description_10001">超万段实施例正文。</td></tr>
</table>`;

function envelope(t, message = null) {
  return { status: 200, bodyText: JSON.stringify({ status: 200, t, message }) };
}

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "fusion-grounding-test-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readAllRows(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM fulltext_grounding ORDER BY member ASC").all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

test("resolveGroundingCachePath prefers explicit dbPath, then PI_PATENT_GROUNDING_DIR, then tmpdir default", () => {
  const saved = process.env.PI_PATENT_GROUNDING_DIR;
  try {
    delete process.env.PI_PATENT_GROUNDING_DIR;
    assert.equal(resolveGroundingCachePath({ dbPath: "/custom/path.sqlite" }), "/custom/path.sqlite");
    assert.equal(resolveGroundingCachePath(), join(tmpdir(), "pi-patent-fulltext-grounding-v1", "grounding.sqlite"));

    process.env.PI_PATENT_GROUNDING_DIR = "  /env/grounding-dir  ";
    assert.equal(resolveGroundingCachePath(), join("/env/grounding-dir", "grounding.sqlite"));
    assert.equal(resolveGroundingCachePath({ dbPath: "/override.sqlite" }), "/override.sqlite");
  } finally {
    if (saved === undefined) delete process.env.PI_PATENT_GROUNDING_DIR;
    else process.env.PI_PATENT_GROUNDING_DIR = saved;
  }
});

test("createGroundingCache is lazy and creates no database file until recordDocument runs", async () => {
  await withTempDir((dir) => {
    const dbPath = join(dir, "nested", "grounding.sqlite");
    const cache = createGroundingCache({ dbPath });
    try {
      assert.equal(cache.getDbPath(), dbPath);
      assert.equal(existsSync(dbPath), false);
      assert.equal(cache.recordDocument({ pnId: "   ", paragraphs: [] }), false);
      assert.equal(existsSync(dbPath), false);
    } finally {
      cache.close();
    }
  });
});

test("multi-member pnId indexes every member with separated headings, padded keys, 5-digit keys, and max_paragraph", async () => {
  await withTempDir((dir) => {
    const dbPath = join(dir, "grounding.sqlite");
    const cache = createGroundingCache({ dbPath, nowMs: () => 10_000 });
    try {
      const ok = cache.recordDocument({
        pnId: "cn1a; CN1B; cn1a",
        title: "散热装置",
        paragraphs: [
          { n: 1, text: "技术领域", heading: true },
          { n: 2, text: "本发明涉及散热。", heading: false },
          { n: 3, text: "   ", heading: false },
          { n: 4, text: "背景技术", heading: true },
          { n: 4, text: "背景技术", heading: true },
          { n: 10001, text: "第五位段落正文。", heading: false },
        ],
      });
      assert.equal(ok, true);
    } finally {
      cache.close();
    }

    const rows = readAllRows(dbPath);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.member), ["CN1A", "CN1B"]);
    for (const row of rows) {
      assert.equal(row.pn_id, "cn1a; CN1B; cn1a");
      assert.equal(row.title, "散热装置");
      assert.equal(row.max_paragraph, 10001);
      assert.equal(row.fetched_at, 10_000);
      assert.deepEqual(JSON.parse(row.heading_paragraphs_json), ["0001", "0004"]);
      assert.deepEqual(JSON.parse(row.paragraphs_json), {
        "0002": "本发明涉及散热。",
        "10001": "第五位段落正文。",
      });
    }
  });
});

test("LRU eviction retains only maxDocs most recently fetched unique pn_ids and removes all members of evicted pn_id", async () => {
  await withTempDir((dir) => {
    const dbPath = join(dir, "grounding.sqlite");
    let now = 1_000;
    const cache = createGroundingCache({ dbPath, maxDocs: 2, ttlMs: 100_000, nowMs: () => now });
    try {
      assert.equal(cache.recordDocument({ pnId: "CN1A;CN1B", paragraphs: [{ n: 1, text: "doc1", heading: false }] }), true);
      now = 2_000;
      assert.equal(cache.recordDocument({ pnId: "CN2A", paragraphs: [{ n: 1, text: "doc2", heading: false }] }), true);
      now = 3_000;
      assert.equal(cache.recordDocument({ pnId: "CN1A;CN1B", paragraphs: [{ n: 2, text: "doc1 refreshed", heading: false }] }), true);
      now = 4_000;
      assert.equal(cache.recordDocument({ pnId: "CN3A", paragraphs: [{ n: 1, text: "doc3", heading: false }] }), true);
    } finally {
      cache.close();
    }

    const rows = readAllRows(dbPath);
    assert.deepEqual(rows.map((row) => row.member), ["CN1A", "CN1B", "CN3A"]);
  });
});

test("TTL expiration removes rows older than ttlMs", async () => {
  await withTempDir((dir) => {
    const dbPath = join(dir, "grounding.sqlite");
    let now = 10_000;
    const cache = createGroundingCache({ dbPath, maxDocs: 10, ttlMs: 5_000, nowMs: () => now });
    try {
      assert.equal(cache.recordDocument({ pnId: "CN_OLD", paragraphs: [{ n: 1, text: "old", heading: false }] }), true);
      now = 12_000;
      assert.equal(cache.recordDocument({ pnId: "CN_EDGE", paragraphs: [{ n: 1, text: "edge", heading: false }] }), true);
      now = 17_000;
      assert.equal(cache.recordDocument({ pnId: "CN_NEW", paragraphs: [{ n: 1, text: "new", heading: false }] }), true);
    } finally {
      cache.close();
    }

    const rows = readAllRows(dbPath);
    assert.deepEqual(rows.map((row) => row.member), ["CN_EDGE", "CN_NEW"]);
  });
});

test("fail-open cache returns false on unwritable dbPath and executeFullText still returns plain text", async () => {
  await withTempDir(async (dir) => {
    const blockingFile = join(dir, "not-a-dir");
    writeFileSync(blockingFile, "x");
    const badPath = join(blockingFile, "grounding.sqlite");
    const cache = createGroundingCache({ dbPath: badPath });
    try {
      assert.equal(cache.recordDocument({ pnId: "CN1A", paragraphs: [{ n: 1, text: "body", heading: false }] }), false);

      const text = await executeFullText({
        args: { pnId: "CN1A" },
        authorization: "Bearer token",
        groundingCache: cache,
        fetchImpl: async () => envelope({ fullTextHtml: FULL_TEXT_HTML }),
      });
      assert.equal(typeof text, "string");
      assert.equal(text, [
        "CN1A",
        "",
        "权利要求",
        "1.一种散热结构。",
        "",
        "说明书",
        "技术领域",
        "[0002] 本发明涉及散热领域。",
        "[10001] 超万段实施例正文。",
      ].join("\n"));
    } finally {
      cache.close();
    }
  });
});

test("executeFullText populates grounding cache on success and skips on unavailable or unparsed responses", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "grounding.sqlite");
    const cache = createGroundingCache({ dbPath, nowMs: () => 50_000 });
    const registry = createRecordRegistry();
    registry.rememberSession("S1", "CNTXT");
    registry.rememberRecords("S1", [
      { ssId: "S1", pnId: "CN10A;CN10B", anId: "AN10", dbName: "CNTXT", ti: "散热模组" },
    ]);
    try {
      const okText = await executeFullText({
        args: { pnId: "CN10B" },
        authorization: "Bearer token",
        registry,
        groundingCache: cache,
        fetchImpl: async () => envelope({ fullTextHtml: FULL_TEXT_HTML }),
      });
      assert.ok(okText.startsWith("CN10A;CN10B  散热模组\n\n"));

      const unavailable = await executeFullText({
        args: { pnId: "CN_MISSING" },
        authorization: "Bearer token",
        groundingCache: cache,
        fetchImpl: async () => envelope(null, "未收录"),
      });
      assert.equal(unavailable.error.code, "FULL_TEXT_UNAVAILABLE");

      const unparsed = await executeFullText({
        args: { pnId: "CN_BAD" },
        authorization: "Bearer token",
        groundingCache: cache,
        fetchImpl: async () => envelope({ fullTextHtml: "<table><tr><td>empty</td></tr></table>" }),
      });
      assert.equal(unparsed.error.code, "FULL_TEXT_UNPARSED");
    } finally {
      cache.close();
    }

    const rows = readAllRows(dbPath);
    assert.deepEqual(rows.map((row) => row.member), ["CN10A", "CN10B"]);
    assert.equal(rows[0].title, "散热模组");
    assert.equal(rows[0].max_paragraph, 10001);
    assert.deepEqual(JSON.parse(rows[0].heading_paragraphs_json), ["0001"]);
    assert.deepEqual(JSON.parse(rows[0].paragraphs_json), {
      "0002": "本发明涉及散热领域。",
      "10001": "超万段实施例正文。",
    });
  });
});

test("executeFusionFullTextTool forwards groundingCache and main.cjs records into PI_PATENT_GROUNDING_DIR", async () => {
  const tokenManager = {
    authorization: async () => ({ authorization: "Bearer t" }),
    refresh: async () => ({ authorization: "Bearer t2" }),
  };
  const sentinelCache = { recordDocument: () => true };
  let forwarded;
  await executeFusionFullTextTool({
    args: { pnId: "CN1A" },
    tokenManager,
    groundingCache: sentinelCache,
    executeFullTextImpl: async (input) => {
      forwarded = input.groundingCache;
      return "ok";
    },
  });
  assert.equal(forwarded, sentinelCache);

  await withTempDir(async (dir) => {
    const saved = process.env.PI_PATENT_GROUNDING_DIR;
    process.env.PI_PATENT_GROUNDING_DIR = dir;
    const registeredTools = new Map();
    const exp = Math.floor(Date.now() / 1000) + 7200;
    const token = `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
    globalThis.pi = {
      plugin: {
        getSettings: async () => ({ token }),
        setSettings: async () => {},
        getDataPath: async () => dir,
      },
      net: {
        fetch: async () => envelope({ fullTextHtml: FULL_TEXT_HTML }),
      },
      agent: {
        registerTool: async (tool) => { registeredTools.set(tool.name, tool); },
        unregisterTool: async (name) => { registeredTools.delete(name); },
      },
    };
    const plugin = require("../main.cjs");
    try {
      await plugin.onLoad();
      const text = await registeredTools.get("fusion_full_text").execute({ pnId: "CN99A" }, {});
      assert.equal(typeof text, "string");
      assert.ok(text.startsWith("CN99A\n\n"));
      await plugin.onUnload();
    } finally {
      await plugin.onUnload();
      delete globalThis.pi;
      if (saved === undefined) delete process.env.PI_PATENT_GROUNDING_DIR;
      else process.env.PI_PATENT_GROUNDING_DIR = saved;
    }

    const dbPath = join(dir, "grounding.sqlite");
    assert.equal(existsSync(dbPath), true);
    const rows = readAllRows(dbPath);
    assert.deepEqual(rows.map((row) => row.member), ["CN99A"]);
    assert.equal(rows[0].max_paragraph, 10001);
  });
});

test("recordDocument normalizes spaces, commas, hyphens, and slashes in publication members", async () => {
  await withTempDir((dir) => {
    const dbPath = join(dir, "grounding.sqlite");
    const cache = createGroundingCache({ dbPath, nowMs: () => 20_000 });
    try {
      const ok = cache.recordDocument({
        pnId: "WO-2023/123456-A1; EP 1234567 A1",
        title: "Normalized member test",
        paragraphs: [{ n: 1, text: "body text", heading: false }],
      });
      assert.equal(ok, true);
    } finally {
      cache.close();
    }

    const rows = readAllRows(dbPath);
    assert.deepEqual(rows.map((row) => row.member), ["EP1234567A1", "WO2023123456A1"]);
  });
});
