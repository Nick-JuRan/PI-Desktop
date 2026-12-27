import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { handleApplication, handleAnalysis, handleCharter } from "../src/case-handlers.mjs";
import { openDatabase, plainRow } from "../src/db.mjs";
import { handleReaderCoord } from "../src/reader-handlers.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";

function seedCase(db, caseId = "CN202310001") {
  handleApplication(db, {
    action: "save_application",
    case_id: caseId,
    title: "测试专利",
    application_number: "202310001.1",
    cutoff_date: "2023.01.01",
    claims: [{ claim_no: 1, text: "一种装置，包括部件A和部件B。" }],
    description: { technical_field: "机械", background: "bg", summary: "sum", drawings: "", embodiments: "emb" },
  });
  handleAnalysis(db, {
    action: "save_analysis",
    case_id: caseId,
    claim_no: 1,
    technical_field: "机械",
    effect_field: "机械",
    effect_improvements: ["部件A"],
    elements: [{ element_no: 1, name: "机械" }, { element_no: 2, name: "部件A" }],
  });
  handleCharter(db, {
    action: "save_feature_charter",
    case_id: caseId,
    claims: [{
      claim_no: 1,
      parent_claim_no: null,
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种装置，", gist: "装置" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括部件A", gist: "部件A" },
        { feature_id: "1.2", is_inventive_point: true, verbatim_text: "和部件B。", gist: "部件B" },
      ],
    }],
  });
  for (const database of ["CNTXT", "ENTXTC", "DWPI", "VEN"]) {
    handleSearchCoord(db, {
      action: "record_search_round",
      case_id: caseId,
      claim_no: 1,
      database,
      round: 1,
      query: 'A01B1/00/IC AND PD < "2023.01.01"',
      session_id: `S-${database}-1`,
      total_hits: 40,
    });
  }
}

test("cross-library dedup shares irrelevant, unavailable, evaluated, kind-code, and CN check-digit families", () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-dedup-"));
  const db = openDatabase(join(dir, "w.sqlite"));
  try {
    seedCase(db);

    // CNTXT shard 1 claims a patent and marks it irrelevant
    const c1 = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN115123456A", an_id: "CN202210001234.5", title: "Trash", sim_val: 60 }],
    });
    assert.equal(c1.results[0].decision, "CLAIMED");
    const docKey = c1.results[0].doc_key;

    handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: "CN202310001",
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      batch_id: c1.results[0].batch_id,
      doc_key: docKey,
      outcome: "irrelevant",
      reason: "不同技术领域",
    });

    // ENTXTC sees B-kind grant with no dot check digit -> SKIP_IRRELEVANT!
    const c2 = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "ENTXTC",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN115123456B", an_id: "202210001234", title: "Trash grant" }],
    });
    assert.equal(c2.results[0].decision, "SKIP_IRRELEVANT");
    assert.equal(c2.results[0].reason, "不同技术领域");

    // DWPI sees different PN linked by same normalized anId -> SKIP_IRRELEVANT!
    const c3 = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "DWPI",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "WO2023000001A1", an_id: "CN202210001234" }],
    });
    assert.equal(c3.results[0].decision, "SKIP_IRRELEVANT");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Union-Find cluster merge bridges two separate clusters when DWPI lists both members", () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-uf-"));
  const db = openDatabase(join(dir, "w.sqlite"));
  try {
    seedCase(db);

    // Cluster 1: CNTXT evaluates CN115000001A
    const r1 = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN115000001A", an_id: "CN202110000001.1" }],
    });
    const k1 = r1.results[0].doc_key;
    handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: "CN202310001",
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      batch_id: r1.results[0].batch_id,
      doc_key: k1,
      outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "装置" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "部件A" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    });

    // Cluster 2: VEN claims US20220000002A1 (still reading)
    const r2 = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "VEN",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "US20220000002A1", an_id: "US17000002" }],
    });
    assert.equal(r2.results[0].decision, "CLAIMED");

    // DWPI sees family record joining BOTH clusters -> evaluated wins and merges!
    const r3 = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "DWPI",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN115000001A;US20220000002A1" }],
    });
    assert.equal(r3.results[0].decision, "SKIP_EVALUATED");
    assert.equal(r3.results[0].doc_key, k1);
    const totalDocs = plainRow(db.prepare("SELECT COUNT(*) AS cnt FROM patent_documents").get()).cnt;
    assert.equal(totalDocs, 1, "both clusters must merge into a single row");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("leases enforce lock, allow idempotent self-retry, allow TTL takeover, and clean up on finish_shard", () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-lease-"));
  const db = openDatabase(join(dir, "w.sqlite"));
  try {
    seedCase(db);
    let clock = 1_000_000;
    const opts = { leaseTtlMs: 1000, nowMs: () => clock };

    const a = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN999A" }],
    }, opts);
    assert.equal(a.results[0].decision, "CLAIMED");

    // Same shard retry is idempotent
    const retry = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN999A" }],
    }, opts);
    assert.equal(retry.results[0].decision, "CLAIMED");
    assert.equal(retry.results[0].already_owned, true);

    // Different library before expiry -> SKIP_LOCKED
    const blocked = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "DWPI",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN999A" }],
    }, opts);
    assert.equal(blocked.results[0].decision, "SKIP_LOCKED");

    // After TTL expires -> takeover succeeds
    clock += 2000;
    const takeover = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "DWPI",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN999A" }],
    }, opts);
    assert.equal(takeover.results[0].decision, "CLAIMED");
    assert.equal(takeover.results[0].lease_taken_over, true);

    // finish_shard without evaluating releases orphan lease cleanly
    const finished = handleReaderCoord(db, {
      action: "finish_shard",
      case_id: "CN202310001",
      claim_no: 1,
      database: "DWPI",
      round: 1,
      shard_index: 1,
      slice_status: "exhausted",
      pages_read: [1],
      reason: "done",
    }, opts);
    assert.equal(finished.released_leases, 1);

    // Another library can now freshly claim CN999A
    const reclaimed = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202310001",
      claim_no: 1,
      database: "VEN",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN999A" }],
    }, opts);
    assert.equal(reclaimed.results[0].decision, "CLAIMED");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two separate OS processes racing on the same WAL SQLite file produce exactly one CLAIMED", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-mp-"));
  const dbPath = join(dir, "race.sqlite");
  const db = openDatabase(dbPath);
  seedCase(db);
  db.close();

  const readerModuleUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "reader-handlers.mjs")).href;
  const dbModuleUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "db.mjs")).href;
  const workerScript = `
    import { openDatabase } from ${JSON.stringify(dbModuleUrl)};
    import { handleReaderCoord } from ${JSON.stringify(readerModuleUrl)};
    const database = process.argv[1];
    const db = openDatabase(${JSON.stringify(dbPath)});
    const out = [];
    for (let i = 0; i < 15; i += 1) {
      const r = handleReaderCoord(db, {
        action: "claim_documents",
        case_id: "CN202310001",
        claim_no: 1,
        database,
        round: 1,
        shard_index: 1,
        candidates: [{ pn_id: "CNR" + i + "A", an_id: "CN2022999900" + String(i).padStart(2, "0") + ".1" }],
      });
      out.push(r.results[0].decision);
    }
    db.close();
    console.log(JSON.stringify(out));
  `;

  const runWorker = (lib) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript, lib], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("exit", (code) => {
      if (code !== 0) reject(new Error(`worker ${lib} failed (${code}): ${stderr}`));
      else resolve(JSON.parse(stdout.trim()));
    });
  });

  try {
    const [a, b] = await Promise.all([runWorker("CNTXT"), runWorker("DWPI")]);
    assert.equal(a.length, 15);
    assert.equal(b.length, 15);
    for (let i = 0; i < 15; i += 1) {
      const claims = [a[i], b[i]].filter((d) => d === "CLAIMED").length;
      const skips = [a[i], b[i]].filter((d) => d === "SKIP_LOCKED").length;
      assert.equal(claims, 1, `doc ${i}: expected exactly 1 CLAIMED, got ${a[i]} / ${b[i]}`);
      assert.equal(skips, 1, `doc ${i}: expected exactly 1 SKIP_LOCKED, got ${a[i]} / ${b[i]}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
