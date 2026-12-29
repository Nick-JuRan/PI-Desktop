import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { executeFullText } from "../src/full-text.mjs";
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_MAX_BUSY_RETRIES,
  createGroundingCache,
  resolveGroundingCachePath,
} from "../src/grounding-cache.mjs";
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

test("recordDocument persists document_json when claims are provided and getDocumentByMembers respects TTL and laziness", async () => {
  await withTempDir((dir) => {
    const dbPath = join(dir, "lazy", "grounding.sqlite");
    let now = 10_000;
    const cache = createGroundingCache({ dbPath, ttlMs: 5_000, nowMs: () => now });
    try {
      // Cold miss does not create the database file.
      assert.equal(cache.getDocumentByMembers(["CN1A"]), null);
      assert.equal(existsSync(dbPath), false);

      const claims = [
        { n: 1, text: "1.一种散热结构。" },
        { n: 2, text: "2.根据权利要求1所述的散热结构。" },
      ];
      const paragraphs = [
        { n: 1, text: "技术领域", heading: true },
        { n: 2, text: "本发明涉及散热领域。", heading: false },
      ];
      assert.equal(
        cache.recordDocument({ pnId: "CN1A;CN1B", title: "散热结构", claims, paragraphs }),
        true,
      );

      // Lookup by alternate member or dashed spelling hits before TTL expiry.
      const hit = cache.getDocumentByMembers(["cn-1b"]);
      assert.deepEqual(hit, {
        pnId: "CN1A;CN1B",
        title: "散热结构",
        claims,
        paragraphs,
      });

      // Exact boundary (now - ttlMs === fetched_at) is still valid.
      now = 15_000;
      assert.ok(cache.getDocumentByMembers(["CN1A"]));

      // Past TTL expiry returns null.
      now = 15_001;
      assert.equal(cache.getDocumentByMembers(["CN1A"]), null);
    } finally {
      cache.close();
    }
  });
});

test("ON CONFLICT preserves full document on identical paragraph-only refresh and clears stale document on new paragraphs", async () => {
  await withTempDir((dir) => {
    const dbPath = join(dir, "grounding.sqlite");
    const cache = createGroundingCache({ dbPath, nowMs: () => 20_000 });
    try {
      const claims = [{ n: 1, text: "1.一种装置。" }];
      const paragraphs = [{ n: 1, text: "原始段落。", heading: false }];
      assert.equal(cache.recordDocument({ pnId: "CN50A", title: "装置", claims, paragraphs }), true);
      assert.ok(cache.getDocumentByMembers(["CN50A"]));

      // Non-full write with identical paragraphs keeps existing full document.
      assert.equal(cache.recordDocument({ pnId: "CN50A", title: "装置", paragraphs }), true);
      const preserved = cache.getDocumentByMembers(["CN50A"]);
      assert.deepEqual(preserved.claims, claims);

      // Non-full write with different paragraphs clears stale document_json/has_full_document.
      assert.equal(
        cache.recordDocument({
          pnId: "CN50A",
          title: "装置",
          paragraphs: [{ n: 1, text: "更新后的段落。", heading: false }],
        }),
        true,
      );
      assert.equal(cache.getDocumentByMembers(["CN50A"]), null);
      const rows = readAllRows(dbPath);
      assert.equal(rows[0].has_full_document, 0);
      assert.equal(rows[0].document_json, "");
      assert.deepEqual(JSON.parse(rows[0].paragraphs_json), { "0001": "更新后的段落。" });
    } finally {
      cache.close();
    }
  });
});

test("migrates v1 fulltext_grounding table without document_json/has_full_document cleanly", async () => {
  await withTempDir((dir) => {
    const dbPath = join(dir, "legacy-v1.sqlite");
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE fulltext_grounding (
          member TEXT PRIMARY KEY,
          pn_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          max_paragraph INTEGER NOT NULL DEFAULT 0,
          heading_paragraphs_json TEXT NOT NULL DEFAULT '[]',
          paragraphs_json TEXT NOT NULL DEFAULT '{}',
          fetched_at INTEGER NOT NULL
        );
        INSERT INTO fulltext_grounding (member, pn_id, title, max_paragraph, heading_paragraphs_json, paragraphs_json, fetched_at)
        VALUES ('CNOLD1A', 'CNOLD1A', 'Legacy doc', 2, '["0001"]', '{"0002":"legacy text"}', 10000);
      `);
    } finally {
      legacy.close();
    }

    const cache = createGroundingCache({ dbPath, ttlMs: 100_000, nowMs: () => 20_000 });
    try {
      // Legacy row has no full document, so getDocumentByMembers cleanly misses after migration.
      assert.equal(cache.getDocumentByMembers(["CNOLD1A"]), null);

      // Recording a new full document succeeds on the migrated table.
      assert.equal(
        cache.recordDocument({
          pnId: "CNNEW1A",
          title: "New doc",
          claims: [{ n: 1, text: "1.Claim one." }],
          paragraphs: [{ n: 1, text: "Paragraph one.", heading: false }],
        }),
        true,
      );
      const hit = cache.getDocumentByMembers(["CNNEW1A"]);
      assert.equal(hit.title, "New doc");
      assert.deepEqual(hit.claims, [{ n: 1, text: "1.Claim one." }]);
    } finally {
      cache.close();
    }

    const rows = readAllRows(dbPath);
    assert.deepEqual(rows.map((r) => r.member), ["CNNEW1A", "CNOLD1A"]);
    const legacyRow = rows.find((r) => r.member === "CNOLD1A");
    assert.equal(legacyRow.has_full_document, 0);
    assert.equal(legacyRow.document_json, "");
    assert.deepEqual(JSON.parse(legacyRow.paragraphs_json), { "0002": "legacy text" });
  });
});

test("recordDocument retries past transient SQLITE_BUSY write locks instead of dropping grounding writes", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "busy.sqlite");
    // Initialize schema first so the worker can take an immediate write lock.
    const bootstrap = createGroundingCache({ dbPath, nowMs: () => 1_000 });
    assert.equal(bootstrap.recordDocument({ pnId: "CN_INIT", paragraphs: [{ n: 1, text: "init", heading: false }] }), true);
    bootstrap.close();

    const signal = new Int32Array(new SharedArrayBuffer(4));
    const workerCode = `
      const { workerData } = require("node:worker_threads");
      const { DatabaseSync } = require("node:sqlite");
      const signal = new Int32Array(workerData.sab);
      const db = new DatabaseSync(workerData.dbPath);
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("BEGIN IMMEDIATE");
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0, 1);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 65);
      db.exec("COMMIT");
      db.close();
    `;
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { dbPath, sab: signal.buffer },
    });
    const workerDone = new Promise((resolve, reject) => {
      worker.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exit ${code}`))));
      worker.once("error", reject);
    });

    // Wait until the worker holds the exclusive BEGIN IMMEDIATE write lock.
    Atomics.wait(signal, 0, 0, 5000);
    assert.equal(Atomics.load(signal, 0), 1);

    // Use a short SQLite busy_timeout (5ms) so SQLITE_BUSY fires and exercises our JS retry loop.
    const cache = createGroundingCache({ dbPath, busyTimeoutMs: 5, maxBusyRetries: 6, nowMs: () => 2_000 });
    try {
      const ok = cache.recordDocument({
        pnId: "CN_RETRY_1A",
        title: "Retried doc",
        claims: [{ n: 1, text: "1.重试权利要求。" }],
        paragraphs: [{ n: 1, text: "重试成功段落。", heading: false }],
      });
      assert.equal(ok, true);
      const hit = cache.getDocumentByMembers(["CN_RETRY_1A"]);
      assert.equal(hit.title, "Retried doc");
    } finally {
      cache.close();
      await workerDone;
    }
  });
});

test("recordDocument scopes has_full_document and document_json to fullDocumentPnId while grounding all members", async () => {
  await withTempDir((dir) => {
    const dbPath = join(dir, "scoped.sqlite");
    const cache = createGroundingCache({ dbPath, nowMs: () => 30_000 });
    const claims = [{ n: 1, text: "1.一种散热结构。" }];
    const paragraphs = [
      { n: 1, text: "技术领域", heading: true },
      { n: 2, text: "本发明涉及散热领域。", heading: false },
    ];
    try {
      assert.equal(
        cache.recordDocument({
          pnId: "US2020111A1;CN111222A",
          title: "Scoped family doc",
          claims,
          paragraphs,
          fullDocumentPnId: "cn-111222a",
        }),
        true,
      );

      // Merged lookup and fetched-member lookup hit the cached full document.
      assert.deepEqual(cache.getDocumentByMembers(["US2020111A1", "CN111222A"]), {
        pnId: "US2020111A1;CN111222A",
        title: "Scoped family doc",
        claims,
        paragraphs,
      });
      assert.deepEqual(cache.getDocumentByMembers(["CN111222A"]), {
        pnId: "US2020111A1;CN111222A",
        title: "Scoped family doc",
        claims,
        paragraphs,
      });
      // Unfetched sibling lookup misses the full-document cache.
      assert.equal(cache.getDocumentByMembers(["US2020111A1"]), null);

      // Blank fullDocumentPnId defaults to caching the full document under every member.
      assert.equal(
        cache.recordDocument({
          pnId: "CN10A;CN10B",
          title: "All-member doc",
          claims,
          paragraphs,
          fullDocumentPnId: "   ",
        }),
        true,
      );
      assert.ok(cache.getDocumentByMembers(["CN10A"]));
      assert.ok(cache.getDocumentByMembers(["CN10B"]));
    } finally {
      cache.close();
    }

    const rows = readAllRows(dbPath);
    const byMember = new Map(rows.map((row) => [row.member, row]));
    const usRow = byMember.get("US2020111A1");
    const cnRow = byMember.get("CN111222A");
    assert.ok(usRow);
    assert.ok(cnRow);
    assert.equal(usRow.pn_id, "US2020111A1;CN111222A");
    assert.equal(cnRow.pn_id, "US2020111A1;CN111222A");
    assert.deepEqual(JSON.parse(usRow.paragraphs_json), { "0002": "本发明涉及散热领域。" });
    assert.deepEqual(JSON.parse(cnRow.paragraphs_json), { "0002": "本发明涉及散热领域。" });
    assert.deepEqual(JSON.parse(usRow.heading_paragraphs_json), ["0001"]);
    assert.equal(usRow.max_paragraph, 2);
    assert.equal(usRow.has_full_document, 0);
    assert.equal(usRow.document_json, "");
    assert.equal(cnRow.has_full_document, 1);
    assert.notEqual(cnRow.document_json, "");
    assert.equal(byMember.get("CN10A").has_full_document, 1);
    assert.equal(byMember.get("CN10B").has_full_document, 1);
  });
});

test("default SQLite busy wait constants stay bounded for fail-open plugin responsiveness", () => {
  assert.equal(DEFAULT_BUSY_TIMEOUT_MS, 2000);
  assert.equal(DEFAULT_MAX_BUSY_RETRIES, 4);
});
