import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { handleAnalysis, handleApplication, handleCharter } from "../src/case-handlers.mjs";
import { openDatabase, plainRow, SCHEMA_VERSION } from "../src/db.mjs";
import { MAX_DOCS_PER_READER, partitionIntoReaderBatches } from "../src/reader-batches.mjs";
import { handleReaderCoord } from "../src/reader-handlers.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";

function makeTempDb(prefix = "pw-3layer-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, "w.sqlite");
  const db = openDatabase(dbPath);
  return { dir, dbPath, db, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function seedBaseCase(db, caseId = "CN202410003001") {
  handleApplication(db, {
    action: "save_application",
    case_id: caseId,
    title: "三层架构测试专利",
    application_number: "202410003001.1",
    cutoff_date: "2024.01.01",
    claims: [{ claim_no: 1, text: "一种电池系统，包括液冷板和温控阀。" }],
    description: { technical_field: "热管理", background: "bg", summary: "sum", drawings: "", embodiments: "emb" },
  });
  handleAnalysis(db, {
    action: "save_analysis",
    case_id: caseId,
    claim_no: 1,
    technical_field: "热管理",
    effect_field: "热管理",
    effect_improvements: ["液冷板", "温控阀"],
    elements: [{ element_no: 1, name: "液冷板" }, { element_no: 2, name: "温控阀" }],
  });
  handleCharter(db, {
    action: "save_feature_charter",
    case_id: caseId,
    claims: [{
      claim_no: 1,
      parent_claim_no: null,
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种电池系统，", gist: "电池系统" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括液冷板", gist: "液冷板" },
        { feature_id: "1.2", is_inventive_point: true, verbatim_text: "和温控阀。", gist: "温控阀" },
      ],
    }],
  });
  for (const database of ["CNTXT", "DWPI"]) {
    handleSearchCoord(db, {
      action: "record_search_round",
      case_id: caseId,
      claim_no: 1,
      database,
      round: 1,
      level: "L1",
      strategy_group: "G1",
      query: 'H01M10/613/IC AND PD < "2024.01.01"',
      session_id: `S-${database}-1`,
      total_hits: 40,
    });
  }
}

test("partitionIntoReaderBatches produces minimum count balanced batches capped at 3", () => {
  const expected = {
    0: [],
    1: [1],
    2: [2],
    3: [3],
    4: [2, 2],
    5: [3, 2],
    6: [3, 3],
    7: [3, 2, 2],
    8: [3, 3, 2],
    9: [3, 3, 3],
    10: [3, 3, 2, 2],
  };
  assert.equal(MAX_DOCS_PER_READER, 3);
  for (const [countStr, shape] of Object.entries(expected)) {
    const count = Number(countStr);
    const items = Array.from({ length: count }, (_, i) => i + 1);
    const batches = partitionIntoReaderBatches(items);
    assert.deepEqual(batches.map((b) => b.length), shape, `count=${count}`);
    assert.deepEqual(batches.flat(), items, `count=${count} preserves order and membership`);
    assert.ok(batches.every((b) => b.length <= 3));
    if (count > 0) assert.equal(batches.length, Math.ceil(count / 3));
  }
});

test("openDatabase migrates a schema v2 database idempotently to v3 while preserving existing rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-v2-mig-"));
  const dbPath = join(dir, "legacy.sqlite");
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '2');
      CREATE TABLE cases (
        case_id TEXT PRIMARY KEY, title TEXT NOT NULL, raw_title TEXT NOT NULL,
        application_number TEXT NOT NULL DEFAULT '', cutoff_date TEXT NOT NULL DEFAULT '',
        raw_date TEXT NOT NULL DEFAULT '', applicant TEXT NOT NULL DEFAULT '',
        inventor TEXT NOT NULL DEFAULT '', agency TEXT NOT NULL DEFAULT '',
        abstract TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'completed',
        missing_json TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO cases (case_id, title, raw_title, created_at, updated_at) VALUES ('OLD1', '旧案', '旧案', 1, 1);
      CREATE TABLE patent_documents (
        case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, doc_key TEXT NOT NULL,
        primary_pn TEXT NOT NULL, raw_pn_id TEXT NOT NULL DEFAULT '', raw_an_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'reading',
        verdict_type TEXT NOT NULL DEFAULT '', disclosed_features_json TEXT NOT NULL DEFAULT '[]',
        missing_features_json TEXT NOT NULL DEFAULT '[]', irrelevant_reason TEXT NOT NULL DEFAULT '',
        unavailable_reason TEXT NOT NULL DEFAULT '', sim_val REAL,
        evaluated_database TEXT NOT NULL DEFAULT '', owner_database TEXT NOT NULL DEFAULT '',
        owner_round INTEGER NOT NULL DEFAULT 0, owner_shard INTEGER NOT NULL DEFAULT 0,
        lease_expires_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (case_id, claim_no, doc_key)
      );
      INSERT INTO patent_documents (case_id, claim_no, doc_key, primary_pn, created_at, updated_at)
      VALUES ('OLD1', 1, 'CN100A', 'CN100A', 1, 1);
    `);
    legacy.close();

    const db1 = openDatabase(dbPath);
    assert.equal(Number(plainRow(db1.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).value), SCHEMA_VERSION);
    const cols = db1.prepare("PRAGMA table_info(patent_documents)").all().map((c) => c.name);
    assert.ok(cols.includes("owner_batch"));
    const tables = db1.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
    assert.ok(tables.includes("reader_batches"));
    const preserved = plainRow(db1.prepare("SELECT doc_key, owner_batch FROM patent_documents WHERE case_id = 'OLD1'").get());
    assert.equal(preserved.doc_key, "CN100A");
    assert.equal(preserved.owner_batch, "");
    db1.close();

    // Opening a second time is completely idempotent
    const db2 = openDatabase(dbPath);
    assert.equal(Number(plainRow(db2.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).value), SCHEMA_VERSION);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("full 3-layer workflow batches 5 claimed docs into [3,2], merges two-layer feedback, and keeps screener retry idempotent", () => {
  const { db, close } = makeTempDb();
  try {
    seedBaseCase(db);

    // Pre-mark one irrelevant patent from DWPI so CNTXT skips it before batching
    const pre = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN9000A", title: "无关" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      batch_id: pre.reader_batches[0].batch_id, doc_key: pre.results[0].doc_key, outcome: "irrelevant", reason: "领域无关",
    });

    const brief = handleReaderCoord(db, {
      action: "get_shard_brief", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
    });
    assert.equal(brief.max_docs_per_reader, 3);
    assert.deepEqual(brief.batches, []);

    // Screener claims 7 rows: 1 DWPI-irrelevant rescued by CNTXT + 1 same_batch_duplicate + 5 fresh CLAIMED -> 6 docs [3, 3]
    const claim = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [
        { pn_id: "CN9000B", title: "摘要库判废由全文库救援" },
        { pn_id: "CN1001A", title: "D1" },
        { pn_id: "CN1001B", title: "D1同族重复" },
        { pn_id: "CN1002A", title: "D2" },
        { pn_id: "CN1003A", title: "D3" },
        { pn_id: "CN1004A", title: "D4" },
        { pn_id: "CN1005A", title: "D5" },
      ],
    });
    assert.equal(claim.max_docs_per_reader, 3);
    assert.equal(claim.results[0].decision, "CLAIMED");
    assert.equal(claim.results[0].rescued_from_irrelevant, true);
    assert.equal(claim.results[0].rescue_reason, "abstract_only_tier");
    assert.equal(claim.results[2].decision, "SKIP_LOCKED");
    assert.equal(claim.results[2].same_batch_duplicate, true);
    assert.deepEqual(claim.reader_batches.map((b) => [b.batch_id, b.doc_count, b.existing]), [
      ["R1-S1-B1", 3, false],
      ["R1-S1-B2", 3, false],
    ]);

    // Screener retry with same candidates reuses R1-S1-B1/R1-S1-B2 instead of creating duplicates
    const retryClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN1001A" }, { pn_id: "CN1004A" }],
    });
    assert.deepEqual(retryClaim.reader_batches.map((b) => [b.batch_id, b.existing]), [
      ["R1-S1-B1", true],
      ["R1-S1-B2", true],
    ]);
    assert.equal(retryClaim.results[0].batch_id, "R1-S1-B1");
    assert.equal(retryClaim.results[1].batch_id, "R1-S1-B2");

    // Layer 3: R1-S1-B1 reads 3 docs, reports IPC ONLY in reader batch feedback
    const b1 = handleReaderCoord(db, {
      action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B1",
    });
    assert.equal(b1.pending_docs.length, 3);
    for (const d of b1.pending_docs) {
      handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        batch_id: "R1-S1-B1", doc_key: d.doc_key, outcome: "irrelevant", reason: "无温控阀",
      });
    }
    const b1Fin = handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: "R1-S1-B1", search_direction: "建议核验新分类号 B60H1/32 与冷媒阀结构",
      term_hints_zh: ["电子膨胀阀"], term_hints_en: ["expansion valve"],
    });
    assert.equal(b1Fin.status, "completed");
    assert.equal(b1Fin.released_leases, 0);

    // Layer 3: R1-S1-B2 reads 3 docs (CN1003A, CN1004A, CN1005A)
    const b2 = handleReaderCoord(db, {
      action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B2",
    });
    assert.equal(b2.pending_docs.length, 3);
    for (const d of b2.pending_docs) {
      handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        batch_id: "R1-S1-B2", doc_key: d.doc_key, outcome: "irrelevant", reason: "无液冷板",
      });
    }
    handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: "R1-S1-B2", search_direction: "转向直冷架构", term_hints_zh: ["直冷板"], term_hints_en: ["direct cooling"],
    });

    // Layer 2: Screener finishes shard with its own macro observation (without repeating B60H1/32)
    const fin = handleReaderCoord(db, {
      action: "finish_shard", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      slice_status: "exhausted", pages_read: [1, 2], reason: "偏传统空调", search_direction: "考虑 F25B 方向",
      term_hints_zh: ["冷媒"], term_hints_en: ["refrigerant"],
    });
    assert.deepEqual(fin.batches_summary, { total: 2, completed: 2, partial: 0, abandoned: 0 });

    // Layer 1: get_round_summary, get_search_context, and PREMATURE_LIBRARY_STOP merge BOTH layers
    const sum = handleSearchCoord(db, {
      action: "get_round_summary", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1,
    });
    assert.equal(sum.shards[0].batches.length, 2);
    assert.equal(sum.adaptive_feedback.batch_feedback.length, 2);
    assert.ok(sum.adaptive_feedback.suggested_new_class_codes.includes("B60H1/32"));
    assert.ok(sum.term_hints_zh.includes("电子膨胀阀") && sum.term_hints_zh.includes("冷媒"));
    assert.ok(sum.term_hints_en.includes("expansion valve") && sum.term_hints_en.includes("refrigerant"));

    const ctx = handleSearchCoord(db, {
      action: "get_search_context", case_id: "CN202410003001", claim_no: 1, database: "CNTXT",
    });
    assert.ok(ctx.previous_reader_feedback.suggested_new_class_codes.includes("B60H1/32"));
    assert.ok(ctx.previous_reader_feedback.term_hints_zh.includes("直冷板"));

    assert.throws(
      () => handleSearchCoord(db, { action: "finish_library", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", stop_reason: "library_done" }),
      (e) => e.code === "PREMATURE_LIBRARY_STOP" && e.details.suggested_new_class_codes.includes("B60H1/32"),
    );
  } finally {
    close();
  }
});

test("batch enforcement rejects unknown/cross-batch docs, refreshes sibling leases, isolates orphan release, and supports crash retry", () => {
  const { db, close } = makeTempDb();
  try {
    seedBaseCase(db);
    let clock = 10_000;
    const opts = { leaseTtlMs: 1000, nowMs: () => clock };

    const claim = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN2001A" }, { pn_id: "CN2002A" }, { pn_id: "CN2003A" }, { pn_id: "CN2004A" }],
    }, opts);
    assert.deepEqual(claim.reader_batches.map((b) => b.doc_count), [2, 2]);

    assert.throws(
      () => handleReaderCoord(db, {
        action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B99",
      }, opts),
      (e) => e.code === "BATCH_NOT_FOUND",
    );

    // Cross-batch write rejected with BATCH_DOC_NOT_ASSIGNED
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        batch_id: "R1-S1-B1", doc_key: "CN2004A", outcome: "irrelevant", reason: "wrong batch",
      }, opts),
      (e) => e.code === "BATCH_DOC_NOT_ASSIGNED",
    );

    // Load R1-S1-B1 & R1-S1-B2; advance clock to 10_700; evaluating CN2001A refreshes sibling CN2002A lease to 11_700
    handleReaderCoord(db, { action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B1" }, opts);
    handleReaderCoord(db, { action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B2" }, opts);
    clock = 10_700;
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: "R1-S1-B1", doc_key: "CN2001A", outcome: "irrelevant", reason: "skip",
    }, opts);
    const siblingLease = plainRow(db.prepare("SELECT lease_expires_at FROM patent_documents WHERE doc_key = 'CN2002A'").get()).lease_expires_at;
    assert.equal(siblingLease, 11_700);

    // Finishing R1-S1-B1 releases ONLY R1-S1-B1's unevaluated CN2002A; R1-S1-B2's active leases stay intact
    const finB1 = handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: "R1-S1-B1", notes: "simulated partial crash",
    }, opts);
    assert.equal(finB1.status, "partial");
    assert.equal(finB1.released_leases, 1);
    const b2Doc = plainRow(db.prepare("SELECT owner_batch, status FROM patent_documents WHERE doc_key = 'CN2003A'").get());
    assert.equal(b2Doc.status, "reading");
    assert.equal(b2Doc.owner_batch, "R1-S1-B2");

    // Retrying R1-S1-B2 after partial completion skips already evaluated docs
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: "R1-S1-B2", doc_key: "CN2003A", outcome: "irrelevant", reason: "done",
    }, opts);
    const retryB2 = handleReaderCoord(db, {
      action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B2",
    }, opts);
    assert.deepEqual(retryB2.pending_docs.map((d) => d.doc_key), ["CN2004A"]);
    assert.deepEqual(retryB2.skipped_docs.map((d) => [d.doc_key, d.skip_reason]), [["CN2003A", "SKIP_IRRELEVANT"]]);
  } finally {
    close();
  }
});

test("per-library pn_id survives DWPI family merge and cross-batch merge rejects stale overwrite with LEASE_LOST", () => {
  const { db, close } = makeTempDb();
  try {
    seedBaseCase(db);
    // 4 docs in CNTXT shard 1 -> B1=[CN3001A, CN3002A], B2=[US3001A1, CN3004A]
    const claim = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [
        { pn_id: "CN3001A" },
        { pn_id: "CN3002A" },
        { pn_id: "US3001A1" },
        { pn_id: "CN3004A" },
      ],
    });
    assert.deepEqual(claim.reader_batches.map((b) => b.batch_id), ["R1-S1-B1", "R1-S1-B2"]);

    // R1-S1-B1 evaluates CN3001A as X
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: "R1-S1-B1", doc_key: "CN3001A", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "系统" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "液冷板" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "温控阀" },
      ],
    });

    // DWPI merges CN3001A and US3001A1 into one family cluster
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN3001A;US3001A1" }],
    });

    // R1-S1-B2 loading its batch keeps original per-library pn_id for CN3004A and sees US3001A1 skipped as evaluated
    const b2 = handleReaderCoord(db, {
      action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B2",
    });
    assert.deepEqual(b2.pending_docs.map((d) => [d.doc_key, d.pn_id]), [["CN3004A", "CN3004A"]]);
    assert.equal(b2.skipped_docs[0].skip_reason, "SKIP_EVALUATED");

    // Stale R1-S1-B2 trying to overwrite US3001A1 (now merged into R1-S1-B1's CN3001A) gets LEASE_LOST
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        batch_id: "R1-S1-B2", doc_key: "US3001A1", outcome: "valuable",
        evaluations: [
          { feature_id: "1.0", status: "not_disclosed" },
          { feature_id: "1.1", status: "not_disclosed" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }),
      (e) => e.code === "LEASE_LOST",
    );

    // Even a DWPI merge on CN3002A leaves R1-S1-B1's docs_json pn_id unchanged as CN3002A
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN3002A;EP9999A1" }],
    });
    const b1 = handleReaderCoord(db, {
      action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B1",
    });
    assert.equal(b1.pending_docs.find((d) => d.doc_key === "CN3002A").pn_id, "CN3002A");
  } finally {
    close();
  }
});

test("two OS processes concurrently executing sibling batches B1 and B2 finish cleanly without interference", async () => {
  const { dbPath, db, close } = makeTempDb("pw-3layer-mp-");
  try {
    seedBaseCase(db);
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [
        { pn_id: "CN5001A" },
        { pn_id: "CN5002A" },
        { pn_id: "CN5003A" },
        { pn_id: "CN5004A" },
        { pn_id: "CN5005A" },
        { pn_id: "CN5006A" },
      ],
    });
  } finally {
    db.close();
  }

  const readerUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "reader-handlers.mjs")).href;
  const dbUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "db.mjs")).href;
  const workerScript = `
    import { openDatabase } from ${JSON.stringify(dbUrl)};
    import { handleReaderCoord } from ${JSON.stringify(readerUrl)};
    const batchId = process.argv[1];
    const db = openDatabase(${JSON.stringify(dbPath)});
    const batch = handleReaderCoord(db, {
      action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: batchId,
    });
    for (const d of batch.pending_docs) {
      handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        batch_id: batchId, doc_key: d.doc_key, outcome: "irrelevant", reason: "worker " + batchId,
      });
    }
    const fin = handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: batchId, search_direction: "dir-" + batchId, term_hints_zh: ["提示" + batchId],
    });
    db.close();
    console.log(JSON.stringify({ count: batch.pending_docs.length, status: fin.status, released: fin.released_leases }));
  `;

  const runWorker = (batchId) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript, batchId], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("exit", (code) => {
      if (code !== 0) reject(new Error(`worker ${batchId} failed (${code}): ${stderr}`));
      else resolve(JSON.parse(stdout.trim()));
    });
  });

  try {
    const [r1, r2] = await Promise.all([runWorker("R1-S1-B1"), runWorker("R1-S1-B2")]);
    assert.deepEqual(r1, { count: 3, status: "completed", released: 0 });
    assert.deepEqual(r2, { count: 3, status: "completed", released: 0 });
    const verify = openDatabase(dbPath);
    const fin = handleReaderCoord(verify, {
      action: "finish_shard", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      slice_status: "exhausted", pages_read: [1],
    });
    assert.deepEqual(fin.batches_summary, { total: 2, completed: 2, partial: 0, abandoned: 0 });
    assert.equal(fin.shard_stats.full_text_read, 6);
    verify.close();
  } finally {
    rmSync(join(dbPath, ".."), { recursive: true, force: true });
  }
});

test("review regressions: cross-batch reading merge hand-off, BATCH_ID_REQUIRED, intra-call merge, live owner_batch retry, BATCH_CLOSED, and doc_key non-reuse", () => {
  const { db, close } = makeTempDb("pw-3layer-reg1-");
  try {
    seedBaseCase(db);

    // Bug #1: cross-batch merge of two still-reading docs hands off owner_batch on finish_reader_batch
    const claim = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN6001A" }, { pn_id: "CN6002A" }, { pn_id: "CN6003A" }, { pn_id: "US6001A1" }],
    });
    assert.deepEqual(claim.reader_batches.map((b) => b.batch_id), ["R1-S1-B1", "R1-S1-B2"]);
    handleReaderCoord(db, { action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B1" });
    handleReaderCoord(db, { action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B2" });
    // DWPI merges CN6001A (R1-S1-B1) and US6001A1 (R1-S1-B2) while BOTH are still reading
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN6001A;US6001A1" }],
    });
    // R1-S1-B1 finishes without evaluating CN6001A -> MUST hand off to open sibling R1-S1-B2 instead of deadlocking!
    const finB1 = handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: "R1-S1-B1", search_direction: "orig-dir", term_hints_zh: ["  散热  ", "", "散热"],
    });
    assert.equal(finB1.status, "partial");
    assert.equal(finB1.handed_off, 1);
    const mergedDoc = plainRow(db.prepare("SELECT owner_batch, status FROM patent_documents WHERE doc_key = 'CN6001A'").get());
    assert.equal(mergedDoc.status, "reading");
    assert.equal(mergedDoc.owner_batch, "R1-S1-B2");

    // Bug #9: retrying finish_reader_batch without optional feedback preserves orig-dir and hints
    handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: "R1-S1-B1",
    });
    const b1Row = plainRow(db.prepare("SELECT search_direction, term_hints_zh_json FROM reader_batches WHERE batch_id = 'R1-S1-B1' AND database = 'CNTXT'").get());
    assert.equal(b1Row.search_direction, "orig-dir");
    assert.deepEqual(JSON.parse(b1Row.term_hints_zh_json), ["散热"]);

    // Bug #2: omitting batch_id on a same-shard batch-assigned doc throws BATCH_ID_REQUIRED
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        doc_key: "CN6001A", outcome: "irrelevant", reason: "bypass attempt",
      }),
      (e) => e.code === "BATCH_ID_REQUIRED",
    );

    // Bug #7: calling get_reader_batch or record_evaluation on closed batch R1-S1-B1 throws BATCH_CLOSED
    assert.throws(
      () => handleReaderCoord(db, {
        action: "get_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B1",
      }),
      (e) => e.code === "BATCH_CLOSED",
    );
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        batch_id: "R1-S1-B1", doc_key: "CN6002A", outcome: "irrelevant", reason: "closed batch",
      }),
      (e) => e.code === "BATCH_CLOSED",
    );

    // R1-S1-B2 can now cleanly evaluate the handed-off CN6001A (via US6001A1 alias)!
    const evalHandoff = handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: "R1-S1-B2", doc_key: "US6001A1", outcome: "irrelevant", reason: "done by B2",
    });
    assert.equal(evalHandoff.ok, true);
    assert.equal(evalHandoff.doc_key, "CN6001A");

    // Bug #3: intra-call merge into pre-evaluated full-text doc creates NO phantom batch and updates result decision
    const evPre = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "US7001A1" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: evPre.results[0].batch_id, doc_key: "US7001A1", outcome: "irrelevant", reason: "pre-irrelevant",
    });
    const intra = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN7001A" }, { pn_id: "CN7001A;US7001A1" }],
    });
    assert.equal(intra.reader_batches.length, 0, "must not create a phantom batch for merged pre-irrelevant doc");
    assert.equal(intra.results[0].decision, "SKIP_IRRELEVANT");
    assert.equal(intra.results[0].batch_id, undefined);

    // Bug #3 Case B: intra-call merge of two brand-new docs reconciles doc_key & marks second as same_batch_duplicate
    const intraNew = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN7100A" }, { pn_id: "CN7200A" }, { pn_id: "CN7100A;CN7200A" }],
    });
    assert.equal(intraNew.reader_batches.length, 1);
    assert.equal(intraNew.reader_batches[0].doc_count, 1);
    assert.equal(intraNew.results[0].decision, "CLAIMED");
    assert.equal(intraNew.results[0].batch_id, intraNew.reader_batches[0].batch_id);
    assert.equal(intraNew.results[1].decision, "SKIP_LOCKED");
    assert.equal(intraNew.results[1].same_batch_duplicate, true);
    assert.equal(intraNew.results[1].doc_key, "CN7100A");

    // Bug #4: claim_documents retry after merge prefers live owner_batch instead of lower batch_index
    let clock = 50_000;
    const opts = { leaseTtlMs: 1000, nowMs: () => clock };
    // Complete Round 1 reader work before starting Round 2 (PREVIOUS_ROUND_INCOMPLETE barrier).
    db.prepare("UPDATE reader_batches SET status = 'completed' WHERE case_id = 'CN202410003001' AND database = 'CNTXT' AND round = 1 AND status IN ('pending', 'running')").run();
    db.prepare("UPDATE reader_shards SET status = 'completed', slice_status = 'exhausted' WHERE case_id = 'CN202410003001' AND database = 'CNTXT' AND round = 1").run();
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 2,
      query: 'H01M10/613/IC AND PD < "2024.01.01"', session_id: "S-CN-2", total_hits: 40,
    });
    const cR2A = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN8001A" }],
    }, opts);
    assert.equal(cR2A.reader_batches[0].batch_id, "R2-S1-B1");
    clock += 2000; // R2-S1-B1's CN8001A expires
    const cR2B = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN8002A" }],
    }, opts);
    assert.equal(cR2B.reader_batches[0].batch_id, "R2-S1-B2");
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN8001A;CN8002A" }],
    }, opts);
    const liveCheck = plainRow(db.prepare("SELECT doc_key, owner_batch FROM patent_documents WHERE doc_key = 'CN8002A'").get());
    assert.equal(liveCheck.owner_batch, "R2-S1-B2");
    const retryR2 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN8002A" }],
    }, opts);
    assert.equal(retryR2.results[0].batch_id, "R2-S1-B2", "must preserve live R2-S1-B2 instead of stealing into R2-S1-B1");
    assert.equal(plainRow(db.prepare("SELECT owner_batch FROM patent_documents WHERE doc_key = 'CN8002A'").get()).owner_batch, "R2-S1-B2");
  } finally {
    close();
  }
});

test("review regressions: unavailable owner_batch, orphan doc_key non-reuse, ROUND_LOCKED after orphan release, finish_shard 100%-done status, and abandoned batch", () => {
  const { db, close } = makeTempDb("pw-3layer-reg2-");
  try {
    seedBaseCase(db);

    // Bug #6: unavailable records owner_batch & preserves reason across owners; irrelevant preserves reason across sibling batches
    const c = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN9100A" }, { pn_id: "CN9200A" }],
    });
    const bid = c.reader_batches[0].batch_id;
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: bid, doc_key: "CN9100A", outcome: "unavailable", reason: "orig-unavail",
    });
    const uRow = plainRow(db.prepare("SELECT owner_database, owner_batch, unavailable_reason FROM patent_documents WHERE doc_key = 'CN9100A'").get());
    assert.equal(uRow.owner_database, "CNTXT");
    assert.equal(uRow.owner_batch, bid);
    const dwUnavail = handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      doc_key: "CN9100A", outcome: "unavailable", reason: "override-unavail",
    });
    assert.equal(dwUnavail.preserved_existing, true);
    assert.equal(plainRow(db.prepare("SELECT unavailable_reason FROM patent_documents WHERE doc_key = 'CN9100A'").get()).unavailable_reason, "orig-unavail");

    // Bug #9: finish_shard marks a 100%-done unfinished batch as 'completed' (not 'partial')
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: bid, doc_key: "CN9200A", outcome: "irrelevant", reason: "done",
    });
    const fin = handleReaderCoord(db, {
      action: "finish_shard", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      slice_status: "exhausted", pages_read: [1],
    });
    assert.deepEqual(fin.batches_summary, { total: 1, completed: 1, partial: 0, abandoned: 0 });

    // Bug #7 + #8: orphan release deletes doc, keeps batch row -> ROUND_LOCKED + doc_key non-reuse
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 2,
      query: 'H01M10/613/IC AND PD < "2024.01.01"', session_id: "S-CN-2", total_hits: 40,
    });
    const cOrph = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN9300A" }],
    });
    const orphBid = cOrph.reader_batches[0].batch_id;
    const orphFin = handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      batch_id: orphBid, search_direction: "keep-me", term_hints_zh: [" 保留词 ", ""],
    });
    assert.equal(orphFin.status, "partial");
    assert.equal(orphFin.released_leases, 1);

    // ROUND_LOCKED prevents wiping reader_batches even though document_library_hits cascaded to 0
    assert.throws(
      () => handleSearchCoord(db, {
        action: "record_search_round", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 2,
        query: 'H01M10/613/IC AND PD < "2024.01.01"', session_id: "S-CN-2-NEW", total_hits: 25,
      }),
      (e) => e.code === "ROUND_LOCKED",
    );

    // Re-claiming CN9300A must allocate CN9300A_2 (no collision with historical batch docs_json)
    const cAgain = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN9300A" }],
    });
    assert.equal(cAgain.results[0].doc_key, "CN9300A_2");
    assert.notEqual(cAgain.results[0].batch_id, orphBid);

    // Bug #9: finish_reader_batch on a batch whose docs were deleted/stolen reports 'abandoned'
    const cStolen = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410003001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN9400A" }],
    });
    db.prepare("DELETE FROM patent_documents WHERE doc_key = 'CN9400A'").run();
    const abFin = handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: "CN202410003001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      batch_id: cStolen.reader_batches[0].batch_id,
    });
    assert.equal(abFin.status, "abandoned");

    // Minor #1: get_round_summary filters empty hints and exposes pending/running/abandoned batches
    const r2Sum = handleSearchCoord(db, {
      action: "get_round_summary", case_id: "CN202410003001", claim_no: 1, database: "CNTXT", round: 2,
    });
    assert.deepEqual(r2Sum.term_hints_zh, ["保留词"]);
    assert.equal(r2Sum.shards[0].batches.length, 2, "must expose both partial and pending batches");
    assert.ok(r2Sum.shards[0].batches.some((b) => b.status === "pending"));
  } finally {
    close();
  }
});

test("review regression: concurrent OS processes migrating a legacy v2 DB to v3 succeed without duplicate column error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-v2-race-"));
  const dbPath = join(dir, "legacy.sqlite");
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '2');
    CREATE TABLE search_elements (
      case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, element_no INTEGER NOT NULL,
      name TEXT NOT NULL, PRIMARY KEY (case_id, claim_no, element_no)
    );
    CREATE TABLE patent_documents (
      case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, doc_key TEXT NOT NULL,
      primary_pn TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'reading',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (case_id, claim_no, doc_key)
    );
  `);
  legacy.close();

  const dbUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "db.mjs")).href;
  const script = `
    import { openDatabase, plainRow } from ${JSON.stringify(dbUrl)};
    const db = openDatabase(${JSON.stringify(dbPath)});
    const ver = Number(plainRow(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).value);
    db.close();
    console.log(JSON.stringify({ ver }));
  `;
  const runOpener = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("exit", (code) => {
      if (code !== 0) reject(new Error(`opener failed (${code}): ${stderr}`));
      else resolve(JSON.parse(stdout.trim()));
    });
  });

  try {
    const [a, b] = await Promise.all([runOpener(), runOpener()]);
    assert.deepEqual(a, { ver: SCHEMA_VERSION });
    assert.deepEqual(b, { ver: SCHEMA_VERSION });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
