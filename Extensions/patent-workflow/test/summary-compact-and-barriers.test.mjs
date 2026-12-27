import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDatabase } from "../src/db.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { handleSummary } from "../src/summary-handlers.mjs";

function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), "pw-summary-barriers-"));
  const dbPath = join(dir, "workflow.sqlite");
  const db = openDatabase(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedCaseWithFeatures(db, caseId, featureDefs, { targetClaims = [1] } = {}) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO cases (case_id, title, raw_title, application_number, cutoff_date, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, '2024.01.01', 'completed', ?, ?)
  `).run(caseId, "Stress Test Case", "Stress Test Case", caseId, now, now);

  for (const cNo of targetClaims) {
    db.prepare("INSERT INTO case_claims (case_id, claim_no, claim_text) VALUES (?, ?, ?)").run(caseId, cNo, `Claim ${cNo} text.`);
  }
  db.prepare(`
    INSERT INTO claim_analyses (case_id, claim_no, target_claims_json, technical_field, algorithm_flow, status, updated_at)
    VALUES (?, 1, ?, 'battery thermal management', 'input -> compute -> control', 'completed', ?)
  `).run(caseId, JSON.stringify(targetClaims), now);

  const insertFeat = db.prepare(`
    INSERT INTO claim_features (case_id, feature_id, claim_no, parent_claim_no, feature_order, is_inventive_point, verbatim_text, gist)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  featureDefs.forEach((f, idx) => {
    insertFeat.run(
      caseId,
      f.feature_id,
      f.claim_no ?? 1,
      f.parent_claim_no ?? null,
      idx + 1,
      f.is_inventive_point ? 1 : 0,
      f.verbatim_text ?? `Verbatim ${f.feature_id}`,
      f.gist ?? `Gist ${f.feature_id}`,
    );
  });
}

function insertEvaluatedDoc(db, {
  caseId,
  docKey,
  primaryPn,
  verdict,
  database = "CNTXT",
  round = 1,
  shardIndex = 1,
  disclosedIds,
  allFeatureIds,
  summaryPrefix = "Detailed embodiment discloses feature with thermal sensor feedback and controller adjustment.",
  extraEvalDb = null,
  extraEvalFeatureId = null,
  aliases = [],
}) {
  const now = Date.now();
  const missingIds = allFeatureIds.filter((fid) => !disclosedIds.includes(fid));
  db.prepare(`
    INSERT INTO patent_documents (
      case_id, claim_no, doc_key, primary_pn, raw_pn_id, title, status, verdict_type,
      disclosed_features_json, missing_features_json, evaluated_database, created_at, updated_at
    ) VALUES (?, 1, ?, ?, ?, ?, 'evaluated', ?, ?, ?, ?, ?, ?)
  `).run(
    caseId,
    docKey,
    primaryPn,
    primaryPn,
    `Title for ${primaryPn}`,
    verdict,
    JSON.stringify(disclosedIds),
    JSON.stringify(missingIds),
    database,
    now,
    now,
  );
  db.prepare(`
    INSERT INTO document_library_hits (case_id, claim_no, doc_key, database, round, shard_index, raw_pn_id, action, updated_at)
    VALUES (?, 1, ?, ?, ?, ?, ?, 'evaluated', ?)
  `).run(caseId, docKey, database, round, shardIndex, primaryPn, now);

  const insertEval = db.prepare(`
    INSERT INTO feature_evaluations (
      case_id, claim_no, doc_key, database, feature_id, status, paragraphs_json, summary, common_knowledge, round, shard_index, updated_at
    ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)
  `);
  const disclosedSet = new Set(disclosedIds);
  for (const fid of allFeatureIds) {
    const isDisclosed = disclosedSet.has(fid);
    insertEval.run(
      caseId,
      docKey,
      database,
      fid,
      isDisclosed ? "disclosed" : "not_disclosed",
      isDisclosed ? JSON.stringify(["[0021]", "[0022]"]) : "[]",
      isDisclosed ? `${summaryPrefix} (${docKey} ${fid})` : "",
      round,
      shardIndex,
      now,
    );
  }
  if (extraEvalDb && extraEvalFeatureId) {
    insertEval.run(
      caseId,
      docKey,
      extraEvalDb,
      extraEvalFeatureId,
      "disclosed",
      JSON.stringify(["[0099]"]),
      `Disagreement citation from ${extraEvalDb}`,
      round,
      shardIndex,
      now,
    );
  }
  const insertAlias = db.prepare(`
    INSERT INTO patent_doc_aliases (case_id, claim_no, alias_type, alias_value, doc_key)
    VALUES (?, 1, ?, ?, ?)
  `);
  for (const [aliasType, aliasValue] of aliases) {
    insertAlias.run(caseId, aliasType, aliasValue, docKey);
  }
}

function assertNoNotDisclosedOrEmptyStrings(evidenceObj, label) {
  for (const [fid, cell] of Object.entries(evidenceObj)) {
    const hasDisagreements = Array.isArray(cell.disagreements) && cell.disagreements.length > 0;
    if (cell.status === "not_disclosed") {
      assert.ok(hasDisagreements, `${label} cell ${fid} must not be disagreement-free not_disclosed`);
    }
    for (const [k, v] of Object.entries(cell)) {
      if (typeof v === "string") {
        assert.notEqual(v, "", `${label} cell ${fid}.${k} must not be empty string`);
      }
    }
    if (Array.isArray(cell.disagreements)) {
      for (const d of cell.disagreements) {
        for (const [k, v] of Object.entries(d)) {
          if (typeof v === "string") {
            assert.notEqual(v, "", `${label} cell ${fid}.disagreements.${k} must not be empty string`);
          }
        }
      }
    }
  }
}

test("173-doc stress case (79 A + 94 Y x 28 features): compact summary < 50 KB vs full > 500 KB", () => {
  withTempDb((db) => {
    const caseId = "STRESS173";
    const featureDefs = Array.from({ length: 28 }, (_, i) => ({
      feature_id: `1.${i + 1}`,
      is_inventive_point: i < 4,
    }));
    const allFids = featureDefs.map((f) => f.feature_id);
    seedCaseWithFeatures(db, caseId, featureDefs);

    const longNote = `${"N".repeat(239)}😀${"Z".repeat(200)}`;
    db.prepare(`
      INSERT INTO library_runs (case_id, claim_no, database, library_status, stop_reason, preliminary, notes, updated_at)
      VALUES (?, 1, 'CNTXT', 'done', 'library_done', 0, ?, ?)
    `).run(caseId, longNote, Date.now());
    db.prepare(`
      INSERT INTO search_rounds (
        case_id, claim_no, database, round, query, session_id, total_hits, total_pages,
        shard_count, min_reads_per_shard, recommended_action, created_at
      ) VALUES (?, 1, 'CNTXT', 1, 'q', 's1', 50, 3, 1, 5, 'read', ?)
    `).run(caseId, Date.now());

    // 79 A docs; first 25 have conflicts (so conflicts > 20 cap and A conflicts appear before Y in doc_key order if unsorted).
    for (let i = 1; i <= 79; i += 1) {
      const dk = `AA_DOC_${String(i).padStart(3, "0")}`;
      insertEvaluatedDoc(db, {
        caseId,
        docKey: dk,
        primaryPn: `CN100${String(i).padStart(4, "0")}A`,
        verdict: "A",
        disclosedIds: ["1.10"],
        allFeatureIds: allFids,
        extraEvalDb: i <= 25 ? "DWPI" : null,
        extraEvalFeatureId: i <= 25 ? "1.10" : null,
      });
    }

    // 94 Y docs; YY_DOC_001 + YY_DOC_002 form the unique 2-doc complete inventive cover [1.1,1.2,1.3,1.4].
    for (let i = 1; i <= 94; i += 1) {
      const dk = `YY_DOC_${String(i).padStart(3, "0")}`;
      const disclosedIds = i === 1
        ? ["1.1", "1.2", "1.5"]
        : i === 2
          ? ["1.3", "1.4", "1.6"]
          : ["1.1", "1.7", "1.8"];
      insertEvaluatedDoc(db, {
        caseId,
        docKey: dk,
        primaryPn: `CN200${String(i).padStart(4, "0")}A`,
        verdict: "Y",
        disclosedIds,
        allFeatureIds: allFids,
        extraEvalDb: i <= 3 ? "ENTXT" : null,
        extraEvalFeatureId: i <= 3 ? "1.1" : null,
      });
    }

    // 25 unavailable docs (exceeds default max_attention_items=20).
    const now = Date.now();
    for (let i = 1; i <= 25; i += 1) {
      const dk = `UNAVAIL_${String(i).padStart(3, "0")}`;
      db.prepare(`
        INSERT INTO patent_documents (
          case_id, claim_no, doc_key, primary_pn, title, status, unavailable_reason, created_at, updated_at
        ) VALUES (?, 1, ?, ?, ?, 'unavailable', 'OCR failed', ?, ?)
      `).run(caseId, dk, `US900${String(i).padStart(4, "0")}A1`, `Unavailable ${i}`, now, now);
    }

    const compact = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    const full = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, detail: "full" });

    const compactJson = JSON.stringify(compact);
    const fullJson = JSON.stringify(full);
    const compactBytes = Buffer.byteLength(compactJson, "utf8");
    const fullBytes = Buffer.byteLength(fullJson, "utf8");
    console.log(`[173-doc stress] compact=${compactBytes} bytes (${compactJson.length} chars), full=${fullBytes} bytes (${fullJson.length} chars)`);

    assert.ok(compactBytes < 50 * 1024, `expected compact JSON < 50 KB, got ${compactBytes} bytes`);
    assert.ok(fullBytes > 500 * 1024, `expected full JSON > 500 KB, got ${fullBytes} bytes`);

    assert.equal(compact.summary_detail, "compact");
    assert.equal(compact.merged_matrix, undefined);
    assert.equal("merged_matrix" in compact, false);
    assert.deepEqual(compact.dedup_stats.verdict_counts, { X: 0, Y: 94, A: 79 });
    // Top-2 D1/combo signatures (YY_DOC_001, YY_DOC_002, YY_DOC_003 covering active non-.0 features 1.5..1.8) + 5 supplemental Y docs
    assert.equal(compact.selected_documents.length, 8);
    assert.equal(compact.omitted_matrix_documents, 165);
    assert.ok(compact.selected_documents.some((d) => d.doc_key === "YY_DOC_001"));
    assert.ok(compact.selected_documents.some((d) => d.doc_key === "YY_DOC_002"));
    assert.ok(compact.selected_documents.some((d) => d.doc_key === "YY_DOC_003"));
    assert.deepEqual(compact.omitted_d1_doc_keys, []);
    assert.equal(compact.d1_combinations.length, 3);
    assert.deepEqual(compact.scope_semantics, {
      primary_claim_no: 1,
      target_claims: [1],
      x_requires_all_target_claims: true,
      independent_x_requires_primary_claim: true,
      substantive_counts_as_disclosed: true,
      same_coverage_means_bitmask_only: true,
    });
    for (const doc of compact.selected_documents) {
      assertNoNotDisclosedOrEmptyStrings(doc.disclosed_evidence, doc.doc_key);
    }

    // Surrogate-safe truncation to <= 241 UTF-16 code units with ellipsis.
    const note = compact.libraries[0].notes;
    assert.ok(note.endsWith("…"));
    assert.ok(note.length <= 241, `truncated note length ${note.length} exceeded 241`);
    assert.equal(note.isWellFormed(), true, "truncated note must not split surrogate pair");

    // manual_attention capped at 20 with totals and Y conflicts prioritized ahead of A conflicts.
    assert.equal(compact.manual_attention.unavailable_documents.length, 20);
    assert.equal(compact.manual_attention.unavailable_documents_total, 25);
    assert.equal(compact.manual_attention.conflicts.length, 20);
    assert.equal(compact.manual_attention.conflicts_total, 28);
    assert.deepEqual(
      compact.manual_attention.conflicts.slice(0, 3).map((c) => c.doc_key),
      ["YY_DOC_001", "YY_DOC_002", "YY_DOC_003"],
    );
    assert.ok(compact.manual_attention.conflicts.slice(3).every((c) => c.doc_key.startsWith("AA_DOC_")));

    // Full mode returns complete uncapped matrix and attention lists.
    assert.equal(full.summary_detail, "full");
    assert.equal(full.merged_matrix.length, 173);
    assert.equal(full.omitted_matrix_documents, 0);
    assert.equal(full.manual_attention.unavailable_documents.length, 25);
    assert.equal(full.manual_attention.unavailable_documents_total, 25);
    assert.equal(full.manual_attention.conflicts.length, 28);
    assert.equal(full.manual_attention.conflicts_total, 28);
    assert.equal(full.libraries[0].notes, longNote);
  });
});

test("selected_documents includes independent-X, unique combo Y, and deterministically ranked supplemental Y docs", () => {
  withTempDb((db) => {
    const caseId = "SELECTRANK";
    const featureDefs = [
      { feature_id: "1.1", claim_no: 1, is_inventive_point: true },
      { feature_id: "1.2", claim_no: 1, is_inventive_point: true },
      { feature_id: "2.1", claim_no: 2, parent_claim_no: 1, is_inventive_point: true },
      { feature_id: "2.2", claim_no: 2, parent_claim_no: 1, is_inventive_point: true },
      { feature_id: "2.3", claim_no: 2, parent_claim_no: 1, is_inventive_point: false },
    ];
    const allFids = featureDefs.map((f) => f.feature_id);
    seedCaseWithFeatures(db, caseId, featureDefs, { targetClaims: [1, 2] });

    // Mandatory independent-X doc (verdict Y because missing 2.1/2.2, primary_pn != doc_key) + unique 2-doc combo partner Y_COMBO_B.
    insertEvaluatedDoc(db, { caseId, docKey: "IND_FAM", primaryPn: "EP5555A1", verdict: "Y", disclosedIds: ["1.1", "1.2"], allFeatureIds: allFids });
    insertEvaluatedDoc(db, { caseId, docKey: "Y_COMBO_B", primaryPn: "CN19B", verdict: "Y", disclosedIds: ["2.1", "2.2"], allFeatureIds: allFids });
    // Supplemental Y docs (none disclose 2.2 or 1.2, so none can form a 2-doc combo):
    insertEvaluatedDoc(db, { caseId, docKey: "Y_SUPP_1INV_2TOT", primaryPn: "CN10A", verdict: "Y", disclosedIds: ["2.1", "2.3"], allFeatureIds: allFids });
    insertEvaluatedDoc(db, { caseId, docKey: "Y_SUPP_2INV_2TOT_B", primaryPn: "CN11B", verdict: "Y", disclosedIds: ["1.1", "2.1"], allFeatureIds: allFids });
    insertEvaluatedDoc(db, { caseId, docKey: "Y_SUPP_2INV_2TOT_A", primaryPn: "CN11A", verdict: "Y", disclosedIds: ["1.1", "2.1"], allFeatureIds: allFids });
    insertEvaluatedDoc(db, { caseId, docKey: "Y_SUPP_2INV_3TOT", primaryPn: "CN12A", verdict: "Y", disclosedIds: ["1.1", "2.1", "2.3"], allFeatureIds: allFids });

    const cap0 = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, max_candidate_docs: 0 });
    // v0.6.0: active non-.0 feature 2.3 is required in Set-Cover, so combo includes IND_FAM + Y_SUPP_2INV_3TOT + Y_COMBO_B.
    assert.deepEqual(cap0.selected_documents.map((d) => d.doc_key), [
      "IND_FAM",
      "Y_SUPP_2INV_3TOT",
      "Y_COMBO_B",
    ]);
    assert.deepEqual(cap0.omitted_d1_doc_keys, ["Y_SUPP_1INV_2TOT", "Y_SUPP_2INV_2TOT_A"]);

    const cap0D1 = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, max_candidate_docs: 0, max_d1_candidates: 1 });
    assert.deepEqual(cap0D1.selected_documents.map((d) => d.doc_key), ["IND_FAM", "Y_SUPP_2INV_3TOT", "Y_COMBO_B"]);

    const cap3 = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, max_candidate_docs: 3, max_d1_candidates: 1 });
    assert.deepEqual(cap3.selected_documents.slice(3).map((d) => d.doc_key), [
      "Y_SUPP_2INV_2TOT_A",
      "Y_SUPP_2INV_2TOT_B",
      "Y_SUPP_1INV_2TOT",
    ]);
  });
});

test("selected_documents includes X docs alongside preserved Y combo and supplemental Y docs", () => {
  withTempDb((db) => {
    const caseId = "SELECTX";
    const featureDefs = [
      { feature_id: "1.1", is_inventive_point: true },
      { feature_id: "1.2", is_inventive_point: true },
      { feature_id: "1.3", is_inventive_point: false },
    ];
    const allFids = featureDefs.map((f) => f.feature_id);
    seedCaseWithFeatures(db, caseId, featureDefs);

    insertEvaluatedDoc(db, { caseId, docKey: "X_KEY", primaryPn: "CN9000X", verdict: "X", disclosedIds: ["1.1", "1.2", "1.3"], allFeatureIds: allFids });
    insertEvaluatedDoc(db, { caseId, docKey: "Y_ONE", primaryPn: "CN9001Y", verdict: "Y", disclosedIds: ["1.1", "1.3"], allFeatureIds: allFids });
    insertEvaluatedDoc(db, { caseId, docKey: "Y_TWO", primaryPn: "CN9002Y", verdict: "Y", disclosedIds: ["1.1", "1.2"], allFeatureIds: allFids });

    // v0.6.0: active non-.0 feature 1.3 enters Set-Cover, so combo is ["Y_ONE", "Y_TWO"] sorted lexicographically.
    const sum = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, max_candidate_docs: 1 });
    assert.deepEqual(sum.selected_documents.map((d) => d.doc_key), ["X_KEY", "Y_ONE", "Y_TWO"]);
  });
});

test("get_document_evidence resolves by doc_key, primary_pn, and alias; filters not_disclosed; validates input", () => {
  withTempDb((db) => {
    const caseId = "EVIDENCE1";
    const allFids = ["1.1", "1.2"];
    seedCaseWithFeatures(db, caseId, [
      { feature_id: "1.1", is_inventive_point: true },
      { feature_id: "1.2", is_inventive_point: true },
    ]);
    insertEvaluatedDoc(db, {
      caseId,
      docKey: "FAM_001",
      primaryPn: "CN1234567A",
      verdict: "Y",
      disclosedIds: ["1.1"],
      allFeatureIds: allFids,
      extraEvalDb: "DWPI",
      extraEvalFeatureId: "1.1",
      aliases: [["pn_stem", "CN1234567"], ["an", "CN202310009999"]],
    });

    const byAll = handleSummary(db, {
      action: "get_document_evidence",
      case_id: caseId,
      claim_no: 1,
      doc_keys: ["cn 1234567-a", "FAM_001", "CN202310009999", "MISSING_DOC"],
    });
    assert.equal(byAll.documents.length, 1);
    assert.equal(byAll.documents[0].doc_key, "FAM_001");
    assert.deepEqual(byAll.not_found, ["MISSING_DOC"]);
    assert.deepEqual(Object.keys(byAll.documents[0].features), ["1.1"]);
    assert.equal(byAll.documents[0].features["1.1"].disagreements.length, 1);
    assertNoNotDisclosedOrEmptyStrings(byAll.documents[0].features, "FAM_001");

    const withMissing = handleSummary(db, {
      action: "get_document_evidence",
      case_id: caseId,
      claim_no: 1,
      doc_keys: ["CN1234567"],
      include_not_disclosed: true,
    });
    assert.equal(withMissing.documents.length, 1);
    assert.deepEqual(Object.keys(withMissing.documents[0].features).sort(), ["1.1", "1.2"]);
    assert.equal(withMissing.documents[0].features["1.2"].status, "not_disclosed");

    for (const badKeys of [undefined, [], ["  "], [123], Array.from({ length: 21 }, (_, i) => `D${i}`)]) {
      assert.throws(
        () => handleSummary(db, { action: "get_document_evidence", case_id: caseId, claim_no: 1, doc_keys: badKeys }),
        (err) => err.code === "INVALID_INPUT",
      );
    }
  });
});

test("record_search_round enforces PREVIOUS_ROUND_INCOMPLETE barrier (shards, batches, zero-hit exemption)", () => {
  withTempDb((db) => {
    const caseId = "BARRIER_R";
    seedCaseWithFeatures(db, caseId, [{ feature_id: "1.1", is_inventive_point: true }]);

    // Record Round 1 with hits -> 1 pending shard.
    const r1 = handleSearchCoord(db, {
      action: "record_search_round",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      session_id: "s1",
      query: "A",
      total_hits: 25,
    });
    assert.equal(r1.shard_plan.shard_count, 1);

    // Idempotent re-record of Round 1 still succeeds.
    const r1Again = handleSearchCoord(db, {
      action: "record_search_round",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      session_id: "s1",
      query: "A",
      total_hits: 25,
    });
    assert.equal(r1Again.idempotent, true);

    // Round 2 blocked while Round 1 shard is pending.
    assert.throws(
      () => handleSearchCoord(db, {
        action: "record_search_round",
        case_id: caseId,
        claim_no: 1,
        database: "CNTXT",
        round: 2,
        session_id: "s2",
        query: "B",
        total_hits: 10,
      }),
      (err) => err.code === "PREVIOUS_ROUND_INCOMPLETE" && err.details.incomplete_shards.length === 1,
    );

    // Complete shard, insert running batch -> Round 2 still blocked!
    const now = Date.now();
    db.prepare("UPDATE reader_shards SET status = 'completed' WHERE case_id = ? AND round = 1").run(caseId);
    db.prepare(`
      INSERT INTO reader_batches (
        case_id, claim_no, database, round, shard_index, batch_index, batch_id, status, created_at, updated_at
      ) VALUES (?, 1, 'CNTXT', 1, 1, 1, 'R1-S1-B1', 'running', ?, ?)
    `).run(caseId, now, now);
    assert.throws(
      () => handleSearchCoord(db, {
        action: "record_search_round",
        case_id: caseId,
        claim_no: 1,
        database: "CNTXT",
        round: 2,
        session_id: "s2",
        query: "B",
        total_hits: 10,
      }),
      (err) => err.code === "PREVIOUS_ROUND_INCOMPLETE" && err.details.active_batches.length === 1,
    );

    // Complete batch -> Round 2 succeeds.
    db.prepare("UPDATE reader_batches SET status = 'completed' WHERE case_id = ? AND batch_id = 'R1-S1-B1'").run(caseId);
    const r2 = handleSearchCoord(db, {
      action: "record_search_round",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      round: 2,
      session_id: "s2",
      query: "B",
      total_hits: 0,
    });
    assert.equal(r2.shard_plan.shard_count, 0);

    // Zero-hit Round 2 has 0 shards -> Round 3 succeeds immediately!
    const r3 = handleSearchCoord(db, {
      action: "record_search_round",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      round: 3,
      session_id: "s3",
      query: "C",
      total_hits: 0,
    });
    assert.equal(r3.ok, true);
  });
});

test("finish_library blocks active batches and live reading leases; error stop succeeds with warnings", () => {
  withTempDb((db) => {
    const caseId = "BARRIER_LIB";
    const allFids = ["1.1"];
    seedCaseWithFeatures(db, caseId, [{ feature_id: "1.1", is_inventive_point: true }]);

    const now = Date.now();
    // Round 1 completed shard, X doc exists, >= 5 full-text reads.
    handleSearchCoord(db, {
      action: "record_search_round",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      session_id: "s1",
      query: "A",
      total_hits: 10,
    });
    db.prepare("UPDATE reader_shards SET status = 'completed', slice_status = 'exhausted' WHERE case_id = ?").run(caseId);
    insertEvaluatedDoc(db, { caseId, docKey: "X1", primaryPn: "CN1X", verdict: "X", disclosedIds: ["1.1"], allFeatureIds: allFids });
    // Total full-text reads must reach MIN_FULL_TEXT_PER_LIBRARY (10).
    for (let i = 1; i <= 9; i += 1) {
      db.prepare(`
        INSERT INTO patent_documents (case_id, claim_no, doc_key, primary_pn, status, created_at, updated_at)
        VALUES (?, 1, ?, ?, 'irrelevant', ?, ?)
      `).run(caseId, `IRR${i}`, `CN${i}IRR`, now, now);
      db.prepare(`
        INSERT INTO document_library_hits (case_id, claim_no, doc_key, database, round, shard_index, action, updated_at)
        VALUES (?, 1, ?, 'CNTXT', 1, 1, 'irrelevant', ?)
      `).run(caseId, `IRR${i}`, now);
    }

    // Active batch blocks finish_library even though shard is completed.
    db.prepare(`
      INSERT INTO reader_batches (
        case_id, claim_no, database, round, shard_index, batch_index, batch_id, status, created_at, updated_at
      ) VALUES (?, 1, 'CNTXT', 1, 1, 1, 'R1-S1-B1', 'pending', ?, ?)
    `).run(caseId, now, now);
    assert.throws(
      () => handleSearchCoord(db, { action: "finish_library", case_id: caseId, claim_no: 1, database: "CNTXT", stop_reason: "library_done" }),
      (err) => err.code === "PREMATURE_LIBRARY_STOP" && err.details.active_batches.length === 1,
    );

    // Complete batch, add live reading lease -> still blocked!
    db.prepare("UPDATE reader_batches SET status = 'completed' WHERE case_id = ? AND batch_id = 'R1-S1-B1'").run(caseId);
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, status, owner_database, owner_round, owner_shard, owner_batch, lease_expires_at, created_at, updated_at
      ) VALUES (?, 1, 'LEASED_1', 'CN99L', 'reading', 'CNTXT', 1, 1, 'R1-S1-B1', ?, ?, ?)
    `).run(caseId, now + 60_000, now, now);
    assert.throws(
      () => handleSearchCoord(db, { action: "finish_library", case_id: caseId, claim_no: 1, database: "CNTXT", stop_reason: "library_done" }),
      (err) => err.code === "PREMATURE_LIBRARY_STOP" && err.details.active_reading_leases.length === 1,
    );

    // stop_reason: "error" succeeds with warnings while active lease exists.
    const errRes = handleSearchCoord(db, {
      action: "finish_library",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      stop_reason: "error",
      preliminary: true,
      notes: "simulated crash",
    });
    assert.equal(errRes.ok, true);
    assert.ok(Array.isArray(errRes.warnings) && errRes.warnings.length > 0);

    // Expire lease -> normal library_done succeeds without warnings.
    db.prepare("UPDATE patent_documents SET lease_expires_at = ? WHERE case_id = ? AND doc_key = 'LEASED_1'").run(now - 1, caseId);
    const okRes = handleSearchCoord(db, {
      action: "finish_library",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      stop_reason: "library_done",
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.warnings, undefined);
  });
});

test("compact mode truncates cell summaries, common_knowledge, titles, and conflict disagreements while get_document_evidence stays verbatim", () => {
  withTempDb((db) => {
    const caseId = "XTRUNC20";
    const featureDefs = Array.from({ length: 28 }, (_, i) => ({
      feature_id: `1.${i + 1}`,
      is_inventive_point: i < 2,
    }));
    const allFids = featureDefs.map((f) => f.feature_id);
    seedCaseWithFeatures(db, caseId, featureDefs);

    const longSummary = `${"S".repeat(239)}😀${"s".repeat(159)}`; // 400 UTF-16 code units across surrogate boundary
    const longCk = `${"C".repeat(239)}🚀${"c".repeat(159)}`;
    const longTitle = `${"T".repeat(239)}🔬${"t".repeat(159)}`;
    const longDisagreeSummary = `${"D".repeat(239)}💡${"d".repeat(159)}`;
    const now = Date.now();

    for (let i = 1; i <= 20; i += 1) {
      const dk = `X_LONG_${String(i).padStart(2, "0")}`;
      const pn = `CN880${String(i).padStart(2, "0")}X`;
      db.prepare(`
        INSERT INTO patent_documents (
          case_id, claim_no, doc_key, primary_pn, raw_pn_id, title, status, verdict_type,
          disclosed_features_json, missing_features_json, evaluated_database, created_at, updated_at
        ) VALUES (?, 1, ?, ?, ?, ?, 'evaluated', 'X', ?, '[]', 'CNTXT', ?, ?)
      `).run(caseId, dk, pn, pn, longTitle, JSON.stringify(allFids), now, now);
      db.prepare(`
        INSERT INTO document_library_hits (case_id, claim_no, doc_key, database, round, shard_index, raw_pn_id, action, updated_at)
        VALUES (?, 1, ?, 'CNTXT', 1, 1, ?, 'evaluated', ?)
      `).run(caseId, dk, pn, now);
      const insertEval = db.prepare(`
        INSERT INTO feature_evaluations (
          case_id, claim_no, doc_key, database, feature_id, status, paragraphs_json, summary, common_knowledge, round, shard_index, updated_at
        ) VALUES (?, 1, ?, ?, ?, 'disclosed', ?, ?, ?, 1, 1, ?)
      `);
      for (const fid of allFids) {
        insertEval.run(caseId, dk, "CNTXT", fid, JSON.stringify(["[0010]"]), longSummary, longCk, now);
      }
      if (i === 1) {
        // Cross-library disagreement with 400-char summary and empty common_knowledge.
        insertEval.run(caseId, dk, "DWPI", "1.1", JSON.stringify(["[0099]"]), longDisagreeSummary, "", now);
      }
    }

    const compact = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    const full = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, detail: "full" });
    console.log(`[20-X long-cell] compact=${Buffer.byteLength(JSON.stringify(compact), "utf8")} bytes, full=${Buffer.byteLength(JSON.stringify(full), "utf8")} bytes`);

    assert.equal(compact.selected_documents.length, 20);
    for (const doc of compact.selected_documents) {
      assert.ok(doc.title.length <= 241 && doc.title.endsWith("…") && doc.title.isWellFormed());
      for (const cell of Object.values(doc.disclosed_evidence)) {
        assert.ok(cell.summary.length <= 241 && cell.summary.endsWith("…") && cell.summary.isWellFormed());
        assert.ok(cell.common_knowledge.length <= 241 && cell.common_knowledge.endsWith("…") && cell.common_knowledge.isWellFormed());
        if (cell.disagreements) {
          for (const d of cell.disagreements) {
            assert.ok(d.summary.length <= 241 && d.summary.endsWith("…") && d.summary.isWellFormed());
            assert.equal("common_knowledge" in d, false);
          }
        }
      }
    }

    const compactDisagree = compact.manual_attention.conflicts[0].features[0].disagreements[0];
    assert.ok(compactDisagree.summary.length <= 241 && compactDisagree.summary.endsWith("…") && compactDisagree.summary.isWellFormed());
    assert.equal("common_knowledge" in compactDisagree, false);

    // Full mode and get_document_evidence preserve verbatim 400-char text.
    assert.equal(full.merged_matrix[0].title, longTitle);
    assert.equal(full.merged_matrix[0].features["1.1"].summary, longSummary);
    assert.equal(full.merged_matrix[0].features["1.1"].common_knowledge, longCk);
    assert.equal(full.manual_attention.conflicts[0].features[0].disagreements[0].summary, longDisagreeSummary);

    const ev = handleSummary(db, { action: "get_document_evidence", case_id: caseId, claim_no: 1, doc_keys: ["X_LONG_01"] });
    assert.equal(ev.documents[0].title, longTitle);
    assert.equal(ev.documents[0].features["1.1"].summary, longSummary);
    assert.equal(ev.documents[0].features["1.1"].common_knowledge, longCk);
    assert.equal(ev.documents[0].features["1.1"].disagreements[0].summary, longDisagreeSummary);
    assert.equal("common_knowledge" in ev.documents[0].features["1.1"].disagreements[0], false);
  });
});

test("independent_x_doc_keys selects exact doc_key even on primary_pn collision", () => {
  withTempDb((db) => {
    const caseId = "COLLIDE_IND";
    const featureDefs = [
      { feature_id: "1.1", claim_no: 1, is_inventive_point: true },
      { feature_id: "1.2", claim_no: 1, is_inventive_point: true },
      { feature_id: "2.1", claim_no: 2, parent_claim_no: 1, is_inventive_point: true },
      { feature_id: "2.2", claim_no: 2, parent_claim_no: 1, is_inventive_point: true },
    ];
    const allFids = featureDefs.map((f) => f.feature_id);
    seedCaseWithFeatures(db, caseId, featureDefs, { targetClaims: [1, 2] });

    // DOC_COLLIDER is an A-doc whose doc_key collides with DOC_INDEP_EXACT's primary_pn.
    insertEvaluatedDoc(db, { caseId, docKey: "SHARED_PN", primaryPn: "CN_A_ONLY", verdict: "A", disclosedIds: [], allFeatureIds: allFids });
    // Two evaluated docs share primary_pn = 'SHARED_PN'; only DOC_INDEP_EXACT covers independent claim 1.
    insertEvaluatedDoc(db, { caseId, docKey: "DOC_NOT_IND", primaryPn: "SHARED_PN", verdict: "A", disclosedIds: ["1.1"], allFeatureIds: allFids });
    insertEvaluatedDoc(db, { caseId, docKey: "DOC_INDEP_EXACT", primaryPn: "SHARED_PN", verdict: "Y", disclosedIds: ["1.1", "1.2"], allFeatureIds: allFids });

    const sum = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, max_candidate_docs: 0 });
    assert.deepEqual(sum.selected_documents.map((d) => d.doc_key), ["DOC_INDEP_EXACT"]);
  });
});

test("compact manual_attention.conflicts prioritizes X ahead of Y ahead of A", () => {
  withTempDb((db) => {
    const caseId = "CONFLICT_PRIO";
    const allFids = ["1.1", "1.2"];
    seedCaseWithFeatures(db, caseId, [
      { feature_id: "1.1", is_inventive_point: true },
      { feature_id: "1.2", is_inventive_point: true },
    ]);

    // doc_key order puts A first, Y second, X last.
    insertEvaluatedDoc(db, { caseId, docKey: "AA_CONFLICT", primaryPn: "CN1A", verdict: "A", disclosedIds: [], allFeatureIds: allFids, extraEvalDb: "DWPI", extraEvalFeatureId: "1.1" });
    insertEvaluatedDoc(db, { caseId, docKey: "MM_CONFLICT", primaryPn: "CN2Y", verdict: "Y", disclosedIds: ["1.1"], allFeatureIds: allFids, extraEvalDb: "DWPI", extraEvalFeatureId: "1.1" });
    insertEvaluatedDoc(db, { caseId, docKey: "ZZ_CONFLICT", primaryPn: "CN3X", verdict: "X", disclosedIds: ["1.1", "1.2"], allFeatureIds: allFids, extraEvalDb: "DWPI", extraEvalFeatureId: "1.1" });

    const sum = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, max_attention_items: 2 });
    assert.equal(sum.manual_attention.conflicts_total, 3);
    assert.deepEqual(sum.manual_attention.conflicts.map((c) => c.doc_key), ["ZZ_CONFLICT", "MM_CONFLICT"]);
  });
});

test("get_document_evidence follows doc_key_redirects chain and preserves not_disclosed primary cells with disagreements", () => {
  withTempDb((db) => {
    const caseId = "REDIRECT_DIS";
    const allFids = ["1.1", "1.2", "1.3"];
    seedCaseWithFeatures(db, caseId, [
      { feature_id: "1.1", is_inventive_point: true },
      { feature_id: "1.2", is_inventive_point: true },
      { feature_id: "1.3", is_inventive_point: false },
    ]);

    // Primary CNTXT says 1.1 disclosed, 1.2 not_disclosed (with DWPI disagreement), 1.3 not_disclosed (no disagreement).
    insertEvaluatedDoc(db, {
      caseId,
      docKey: "SURVIVOR_KEY",
      primaryPn: "CN7777Y",
      verdict: "Y",
      disclosedIds: ["1.1"],
      allFeatureIds: allFids,
      extraEvalDb: "DWPI",
      extraEvalFeatureId: "1.2",
    });
    const now = Date.now();
    // doc_key_redirects.new_doc_key references patent_documents(case_id, claim_no, doc_key).
    db.prepare(`
      INSERT INTO patent_documents (case_id, claim_no, doc_key, primary_pn, status, created_at, updated_at)
      VALUES (?, 1, 'OLD_HOP_2', 'CN7777OLD', 'irrelevant', ?, ?)
    `).run(caseId, now, now);
    const insRedirect = db.prepare("INSERT INTO doc_key_redirects (case_id, claim_no, old_doc_key, new_doc_key) VALUES (?, 1, ?, ?)");
    insRedirect.run(caseId, "OLD_HOP_1", "OLD_HOP_2");
    insRedirect.run(caseId, "OLD_HOP_2", "SURVIVOR_KEY");

    // get_document_evidence resolves 2-hop redirect and preserves 1.2 (not_disclosed primary w/ disagreement) while omitting 1.3.
    const ev = handleSummary(db, { action: "get_document_evidence", case_id: caseId, claim_no: 1, doc_keys: ["OLD_HOP_1"] });
    assert.equal(ev.documents.length, 1);
    assert.equal(ev.documents[0].doc_key, "SURVIVOR_KEY");
    assert.deepEqual(ev.not_found, []);
    assert.deepEqual(Object.keys(ev.documents[0].features).sort(), ["1.1", "1.2"]);
    assert.equal(ev.documents[0].features["1.2"].status, "not_disclosed");
    assert.equal(ev.documents[0].features["1.2"].disagreements.length, 1);
    assert.equal(ev.documents[0].features["1.2"].disagreements[0].status, "disclosed");

    // Compact summary disclosed_evidence also preserves 1.2 and omits plain not_disclosed 1.3.
    const compact = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.deepEqual(Object.keys(compact.selected_documents[0].disclosed_evidence).sort(), ["1.1", "1.2"]);
    assert.equal(compact.selected_documents[0].disclosed_evidence["1.2"].status, "not_disclosed");
    assert.equal(compact.selected_documents[0].disclosed_evidence["1.2"].disagreements.length, 1);

    // include_not_disclosed: true also surfaces disagreement-free 1.3.
    const evAll = handleSummary(db, { action: "get_document_evidence", case_id: caseId, claim_no: 1, doc_keys: ["OLD_HOP_1"], include_not_disclosed: true });
    assert.deepEqual(Object.keys(evAll.documents[0].features).sort(), ["1.1", "1.2", "1.3"]);
  });
});
