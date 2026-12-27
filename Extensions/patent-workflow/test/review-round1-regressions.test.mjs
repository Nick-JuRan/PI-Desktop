import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { handleAnalysis, handleApplication, handleCharter } from "../src/case-handlers.mjs";
import { openDatabase, plainRow, plainRows } from "../src/db.mjs";
import { extractPublicationStem, generateCaseId, normalizeApplicationNumber, normalizeCutoffDate } from "../src/normalize.mjs";
import { handleReaderCoord } from "../src/reader-handlers.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { solveOptimalYCombinations } from "../src/set-cover.mjs";
import { handleSummary } from "../src/summary-handlers.mjs";
import { isProximityOnlyDiff, validateAndComputeEvaluation, validateFeatureCharter, validateKeywords } from "../src/validators.mjs";

function makeTempDb(prefix = "pw-r1-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const db = openDatabase(join(dir, "w.sqlite"));
  return { dir, db, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function seedTwoClaimCase(db, caseId = "CN202310001001") {
  handleApplication(db, {
    action: "save_application",
    case_id: caseId,
    title: "回归测试专利",
    application_number: "202310001001.5",
    cutoff_date: "2023.01.01",
    claims: [
      { claim_no: 1, text: "一种装置，包括部件A和部件B。" },
      { claim_no: 2, text: "根据权利要求1所述的装置，其特征在于，还包括部件C。" },
    ],
    description: { technical_field: "机械", background: "bg", summary: "sum", drawings: "", embodiments: "emb" },
  });
  handleCharter(db, {
    action: "save_feature_charter",
    case_id: caseId,
    claims: [
      {
        claim_no: 1,
        parent_claim_no: null,
        features: [
          { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种装置，", gist: "装置" },
          { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括部件A", gist: "部件A" },
          { feature_id: "1.2", is_inventive_point: true, verbatim_text: "和部件B。", gist: "部件B" },
        ],
      },
      {
        claim_no: 2,
        parent_claim_no: 1,
        features: [
          { feature_id: "2.0", is_inventive_point: false, verbatim_text: "根据权利要求1所述的装置，", gist: "所述装置" },
          { feature_id: "2.1", is_inventive_point: true, verbatim_text: "其特征在于，还包括部件C。", gist: "部件C" },
        ],
      },
    ],
  });
  for (const database of ["CNTXT", "DWPI", "VEN"]) {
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

test("R1-H1: conflict primary cell follows doc.evaluated_database, not alphabetical database ASC", () => {
  const { db, close } = makeTempDb();
  try {
    seedTwoClaimCase(db);
    // Use two abstract-only databases (VEN first, DWPI second) so database precedence ties
    // and evaluated_database stays VEN even though DWPI < VEN alphabetically.
    const venClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "VEN", round: 1, shard_index: 1,
      candidates: [{ pn_id: "US300A1", sim_val: 95 }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202310001001", claim_no: 1, database: "VEN", round: 1, shard_index: 1,
      batch_id: venClaim.results[0].batch_id, doc_key: "US300A1", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "device" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0010]"], summary: "part A" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0012]"], summary: "part B" },
      ],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202310001001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      doc_key: "US300A1", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "装置" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    });

    const summary = handleSummary(db, { action: "get_case_summary", case_id: "CN202310001001", claim_no: 1 });
    assert.equal(summary.x_documents.length, 1);
    assert.deepEqual(summary.x_documents[0].citations["1.1"], ["[0010]"]);
    assert.deepEqual(summary.x_documents[0].citations["1.2"], ["[0012]"]);
    assert.equal(summary.manual_attention.conflicts[0].features[0].primary_database, "VEN");
  } finally {
    close();
  }
});

test("R1-H2/H3: mergeDocClusters ranks X>Y>A, backfills metadata, preserves redirects & other shards' hits on finish_shard", () => {
  const { db, close } = makeTempDb();
  try {
    seedTwoClaimCase(db);

    // Earlier Y doc (CNTXT) + later X doc (DWPI) -> X must win on merge!
    const c100 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN100A", title: "" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: c100.results[0].batch_id, doc_key: "CN100A", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "related", d1_fitness: "moderate" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "装置" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "部件A" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    });
    const c200 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "US200A1", title: "Full X title", sim_val: 96 }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202310001001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      batch_id: c200.results[0].batch_id, doc_key: "US200A1", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "device" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "part A" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "part B" },
      ],
    });
    const merged = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "VEN", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN100A;US200A1" }],
    });
    assert.equal(merged.results[0].verdict_type, "X");
    assert.equal(merged.results[0].doc_key, "US200A1");

    // Merging two reading clusters preserves redirect so loser shard can still evaluate
    const rA = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN500A" }],
    });
    const rB = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "US600A1" }],
    });
    assert.equal(rA.results[0].decision, "CLAIMED");
    assert.equal(rB.results[0].decision, "CLAIMED");
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "VEN", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN500A;US600A1" }],
    });
    // CNTXT finishes without evaluating -> MUST keep DWPI & VEN hit rows intact (no CASCADE wipe)
    const fin = handleReaderCoord(db, {
      action: "finish_shard", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      slice_status: "exhausted", pages_read: [1],
    });
    assert.equal(fin.released_leases, 1);
    const survivingHits = plainRows(db.prepare("SELECT database, action FROM document_library_hits WHERE doc_key = 'CN500A'").all());
    assert.ok(survivingHits.some((h) => h.database === "DWPI"));
    assert.ok(survivingHits.some((h) => h.database === "VEN"));

    // Redirect resolves loser key US600A1 cleanly to surviving CN500A
    const redirected = handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202310001001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      batch_id: rB.results[0].batch_id, doc_key: "US600A1", outcome: "irrelevant", reason: "merged redirect works",
    });
    assert.equal(redirected.ok, true);
    assert.equal(redirected.doc_key, "CN500A");
  } finally {
    close();
  }
});

test("R1-H4: stale shard cannot clobber lease after TTL takeover", () => {
  const { db, close } = makeTempDb();
  try {
    seedTwoClaimCase(db);
    let clock = 10_000;
    const opts = { leaseTtlMs: 1000, nowMs: () => clock };
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN900A" }],
    }, opts);
    clock += 2000;
    const takeover = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN900A" }],
    }, opts);
    assert.equal(takeover.results[0].lease_taken_over, true);

    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        doc_key: "CN900A", outcome: "irrelevant", reason: "stale",
      }, opts),
      (e) => e.code === "LEASE_LOST",
    );
  } finally {
    close();
  }
});

test("R1-H5: save_application rejects claim or cutoff mutation when downstream records exist", () => {
  const { db, close } = makeTempDb();
  try {
    seedTwoClaimCase(db);
    assert.throws(
      () => handleApplication(db, {
        action: "save_application",
        case_id: "CN202310001001",
        title: "回归测试专利",
        cutoff_date: "2024.01.01",
        claims: [{ claim_no: 1, text: "已修改权利要求。" }],
      }),
      (e) => e.code === "CASE_LOCKED",
    );
    // Metadata-only update with unchanged claims & cutoff is still allowed
    const ok = handleApplication(db, {
      action: "save_application",
      case_id: "CN202310001001",
      title: "回归测试专利",
      cutoff_date: "2023.01.01",
      applicant: "新申请人",
      claims: [
        { claim_no: 1, text: "一种装置，包括部件A和部件B。" },
        { claim_no: 2, text: "根据权利要求1所述的装置，其特征在于，还包括部件C。" },
      ],
    });
    assert.equal(ok.ok, true);
  } finally {
    close();
  }
});

test("R1-H6/M6: normalizeApplicationNumber, stems, dates, and generateCaseId avoid cross-country corruption", () => {
  assert.equal(normalizeApplicationNumber("17/123,456"), "17123456");
  assert.equal(normalizeApplicationNumber("21123456.7"), "21123456.7");
  assert.equal(normalizeApplicationNumber("10-2022-0012345"), "1020220012345");
  assert.equal(normalizeApplicationNumber("EP21123456.7"), "EP21123456");
  assert.equal(normalizeApplicationNumber("PCT/CN2022/123456"), "PCTCN2022123456");
  assert.equal(normalizeApplicationNumber("N/A"), "");
  assert.equal(normalizeApplicationNumber("202210001234.5"), "CN202210001234");
  assert.equal(normalizeApplicationNumber("02123456.X"), "CN02123456");

  assert.equal(extractPublicationStem("JP2023-123456A"), "JP2023123456");
  assert.equal(extractPublicationStem("US10,123,456B2"), "US10123456");
  assert.throws(() => normalizeCutoffDate("2023年05.01"), (e) => e.code === "INVALID_DATE");
  assert.equal(generateCaseId({ applicationNumber: "EP21123456.7", title: "T" }), "EP21123456");
  assert.throws(() => generateCaseId({ caseId: "CON", title: "T" }), (e) => e.code === "INVALID_INPUT");
  assert.throws(() => generateCaseId({ caseId: "..", title: "T" }), (e) => e.code === "INVALID_INPUT");
});

test("R1-H7/M3/M4: distinct hit stats, no skipped_locked leak, 0-shard max_rounds stop, and agreeing multilingual evals", () => {
  const { db, close } = makeTempDb();
  try {
    seedTwoClaimCase(db);
    // Complete seeded Round 1 shard before starting Round 2 (PREVIOUS_ROUND_INCOMPLETE barrier).
    db.prepare("UPDATE reader_shards SET status = 'completed', slice_status = 'exhausted' WHERE case_id = 'CN202310001001' AND database = 'CNTXT' AND round = 1").run();
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 2,
      query: 'A01B1/00/IC AND PD < "2023.01.01"', session_id: "S-CN-2", total_hits: 20,
    });
    const c700 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN700A" }],
    });
    // VEN hits same doc while locked -> skipped_locked
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "VEN", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN700A" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: c700.results[0].batch_id, doc_key: "CN700A", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "装置" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "部件A" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "部件B" },
      ],
    });
    // Same library R2 re-hits CN700A -> MUST NOT double count effective_reviewed!
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN700A" }],
    });
    const cnSum = handleSearchCoord(db, { action: "get_round_summary", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 2 });
    assert.equal(cnSum.library_stats.cumulative_full_text_read, 1);
    assert.equal(cnSum.library_stats.reused_reviewed, 0);
    assert.equal(cnSum.library_stats.effective_reviewed, 1);

    const venSum = handleSearchCoord(db, { action: "get_round_summary", case_id: "CN202310001001", claim_no: 1, database: "VEN", round: 1 });
    assert.equal(venSum.x_docs.length, 0, "skipped_locked doc must not appear in VEN x_docs");

    // 0-shard round at standard max_rounds (6) with 0 usable docs extends automatically to hard_max_rounds (10)
    // Complete seeded DWPI Round 1 shard before recording Round 6 (PREVIOUS_ROUND_INCOMPLETE barrier).
    db.prepare("UPDATE reader_shards SET status = 'completed', slice_status = 'exhausted' WHERE case_id = 'CN202310001001' AND database = 'DWPI' AND round = 1").run();
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "CN202310001001", claim_no: 1, database: "DWPI", round: 6,
      query: 'Z99Z9/99/IC AND PD < "2023.01.01"', session_id: "S-DW-6", total_hits: 0,
    });
    const dwSumExt = handleSearchCoord(db, { action: "get_round_summary", case_id: "CN202310001001", claim_no: 1, database: "DWPI", round: 6, max_rounds: 6 });
    assert.equal(dwSumExt.stop_decision.should_stop, false);
    assert.equal(dwSumExt.stop_decision.adaptive_extension_active, true);
    assert.equal(dwSumExt.stop_decision.effective_max_rounds, 10);

    const dwSumHard = handleSearchCoord(db, { action: "get_round_summary", case_id: "CN202310001001", claim_no: 1, database: "DWPI", round: 6, max_rounds: 6, hard_max_rounds: 6 });
    assert.equal(dwSumHard.stop_decision.should_stop, true);
    assert.equal(dwSumHard.stop_decision.stop_reason, "max_rounds");

    // Agreeing CN/EN summaries with identical status+paragraphs do NOT flag conflict
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202310001001", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      doc_key: "CN700A", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "device" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "part A" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "part B" },
      ],
    });
    const summary = handleSummary(db, { action: "get_case_summary", case_id: "CN202310001001", claim_no: 1 });
    assert.equal(summary.manual_attention.conflicts.length, 0);

    // get_workflow_status scopes charter.done to requested claim_no
    const st3 = handleSummary(db, { action: "get_workflow_status", case_id: "CN202310001001", claim_no: 3 });
    assert.equal(st3.stages.charter.done, false);
  } finally {
    close();
  }
});

test("R1-M2/M5: set-cover empty charter, aligned 0-inventive-point semantics, and validator regex edge cases", () => {
  assert.equal(solveOptimalYCombinations({ targetFeatures: [], yDocuments: [] }).complete_inventive_cover, false);

  const zeroInv = validateAndComputeEvaluation({
    targetFeatures: [{ feature_id: "1.0", is_inventive_point: 0 }, { feature_id: "1.1", is_inventive_point: 0 }],
    allFeatureIds: ["1.0", "1.1"],
    evaluations: [
      { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "系统试图3次重连" },
      { feature_id: "1.1", status: "not_disclosed" },
    ],
  });
  // v0.6.0: active non-.0 feature 1.1 is required regardless of is_inventive_point=0, so 1.0-only stays A.
  assert.equal(zeroInv.verdict_type, "A");

  // Inverted range & mismatched bracket rejected; valid 5-digit accepted
  assert.throws(
    () => validateAndComputeEvaluation({
      targetFeatures: [{ feature_id: "1.0", is_inventive_point: 1 }],
      allFeatureIds: ["1.0"],
      evaluations: [{ feature_id: "1.0", status: "disclosed", paragraphs: ["[0020]-[0010]"], summary: "ok" }],
    }),
    (e) => e.code === "INVALID_EVALUATION",
  );
  assert.throws(
    () => validateAndComputeEvaluation({
      targetFeatures: [{ feature_id: "1.0", is_inventive_point: 1 }],
      allFeatureIds: ["1.0"],
      evaluations: [{ feature_id: "1.0", status: "disclosed", paragraphs: ["[0012"], summary: "ok" }],
    }),
    (e) => e.code === "INVALID_EVALUATION",
  );
  assert.equal(
    validateAndComputeEvaluation({
      targetFeatures: [{ feature_id: "1.0", is_inventive_point: 1 }],
      allFeatureIds: ["1.0"],
      evaluations: [{ feature_id: "1.0", status: "disclosed", paragraphs: ["[10000]"], summary: "ok" }],
    }).verdict_type,
    "X",
  );

  // Hyphenated technical terms allowed; composite symbols blocked
  validateKeywords({
    existingElements: [{ element_no: 1 }],
    submittedElements: [{ element_no: 1, zh: ["激光", "雷达", "点云", "检测", "测距"], en: ["X-ray", "O-ring", "Wi-Fi", "Li-ion", "p-type"] }],
  });
  assert.throws(
    () => validateKeywords({
      existingElements: [{ element_no: 1 }],
      submittedElements: [{ element_no: 1, zh: ["激光+雷达", "点云", "检测", "测距", "轨迹"], en: ["a&b", "c", "d", "e", "f"] }],
    }),
    (e) => e.code === "INVALID_KEYWORDS",
  );

  // 16-24V is NOT a 6-2 leak; CJK newline-wrapped verbatim matches cleanly
  const rows = validateFeatureCharter({
    claims: [{ claim_no: 1, claim_text: "一种电源，包括\n输入端子。" }],
    submittedClaims: [{
      claim_no: 1,
      parent_claim_no: null,
      features: [{ feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种电源，包括输入端子。", gist: "16-24V电源" }],
    }],
  });
  assert.equal(rows.length, 1);

  // isProximityOnlyDiff handles quoted "3D"/"2D", identical queries, and =3W vs 3W
  assert.equal(isProximityOnlyDiff('("3D" AND 传感器)/BA', '("2D" AND 传感器)/BA'), false);
  assert.equal(isProximityOnlyDiff("A/BA AND B/BA", "A/BA AND B/BA"), false);
  assert.equal(isProximityOnlyDiff("(A =3W B)/BA", "(A 3W B)/BA"), false);
  assert.equal(isProximityOnlyDiff("(A 3W B)/BA", "(A 5W B)/BA"), true);
});

test("R1-M1: save_analysis preserves existing classifications and keywords for matching element_no", () => {
  const { db, close } = makeTempDb();
  try {
    seedTwoClaimCase(db);
    handleAnalysis(db, {
      action: "save_analysis", case_id: "CN202310001001", claim_no: 1,
      technical_field: "机械", effect_field: "机械", elements: [{ element_no: 1, name: "机械" }],
    });
    handleAnalysis(db, {
      action: "save_classifications", case_id: "CN202310001001", claim_no: 1,
      elements: [{ element_no: 1, ipc: [{ path: [{ code: "F", meaning: "机械工程" }] }], cpc: [] }],
    });
    handleAnalysis(db, {
      action: "save_analysis", case_id: "CN202310001001", claim_no: 1,
      technical_field: "机械", effect_field: "机械", elements: [{ element_no: 1, name: "机械领域" }],
    });
    const after = handleAnalysis(db, { action: "get_analysis", case_id: "CN202310001001", claim_no: 1 });
    assert.equal(after.elements[0].name, "机械领域");
    assert.equal(after.elements[0].classified, true);
    assert.equal(plainRow(db.prepare("SELECT ipc_json FROM search_elements").get()).ipc_json.includes("F"), true);
  } finally {
    close();
  }
});

test("R1-followup: partial save_classifications enforces cross-element leaf uniqueness and merges post-update status", () => {
  const { db, close } = makeTempDb();
  try {
    seedTwoClaimCase(db);
    handleAnalysis(db, {
      action: "save_analysis", case_id: "CN202310001001", claim_no: 1,
      technical_field: "通信", effect_field: "通信",
      elements: [{ element_no: 1, name: "摄像头" }, { element_no: 2, name: "测速雷达" }],
    });

    const firstCls = handleAnalysis(db, {
      action: "save_classifications", case_id: "CN202310001001", claim_no: 1,
      elements: [{
        element_no: 1,
        ipc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H04N7/18", meaning: "CCTV" }] }],
        cpc: [],
      }],
    });
    assert.equal(firstCls.status, "partial");
    assert.equal(firstCls.elements_classified, 1);
    assert.deepEqual(firstCls.missing_elements, [2]);

    // Partial submission of only element 2 reusing element 1's stored leaf code must fail
    assert.throws(
      () => handleAnalysis(db, {
        action: "save_classifications", case_id: "CN202310001001", claim_no: 1,
        elements: [{
          element_no: 2,
          ipc: [],
          cpc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H04N7/18", meaning: "CCTV" }] }],
        }],
      }),
      (e) => e.code === "DUPLICATE_LEAF_CLASSIFICATION"
        && e.conflicts.length === 1
        && e.conflicts[0].code === "H04N7/18"
        && e.conflicts[0].element_nos[0] === 1
        && e.conflicts[0].element_nos[1] === 2,
    );

    const secondCls = handleAnalysis(db, {
      action: "save_classifications", case_id: "CN202310001001", claim_no: 1,
      elements: [{
        element_no: 2,
        ipc: [{ path: [{ code: "G", meaning: "物理" }, { code: "G01S17/58", meaning: "测速" }] }],
        cpc: [],
      }],
    });
    assert.equal(secondCls.status, "completed");
    assert.equal(secondCls.elements_classified, 2);
    assert.deepEqual(secondCls.missing_elements, []);

    const firstKw = handleAnalysis(db, {
      action: "save_keywords", case_id: "CN202310001001", claim_no: 1,
      elements: [{
        element_no: 1,
        zh: ["相机", "摄像头", "图像", "视频", "拍摄"],
        en: ["camera", "image", "video", "capture", "sensor"],
      }],
    });
    assert.equal(firstKw.status, "partial");
    assert.equal(firstKw.elements_completed, 1);
    assert.deepEqual(firstKw.missing_elements, [2]);

    const secondKw = handleAnalysis(db, {
      action: "save_keywords", case_id: "CN202310001001", claim_no: 1,
      elements: [{
        element_no: 2,
        zh: ["雷达", "测速", "多普勒", "波束", "回波"],
        en: ["radar", "doppler", "velocity", "beam", "echo"],
      }],
    });
    assert.equal(secondKw.status, "completed");
    assert.equal(secondKw.elements_completed, 2);
    assert.deepEqual(secondKw.missing_elements, []);
    assert.deepEqual(secondKw.partial_elements, []);
  } finally {
    close();
  }
});

test("064b05d9 regression: exhausted zero-usable round blocks premature stop and surfaces adaptive reader feedback", () => {
  const { db, close } = makeTempDb("pw-064b-");
  seedTwoClaimCase(db);
  try {
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1,
      level: "L1", strategy_group: "G1",
      query: 'G05B13/04/IC AND 温度/BA AND PD < "2023.12.08"', session_id: "S-CN-1", total_hits: 14,
    });
    const docs = Array.from({ length: 14 }, (_, i) => ({ pn_id: `CN${2000 + i}A`, title: `irrelevant ${i}` }));
    const claimedDocs = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: docs,
    });
    const batchByDoc = new Map(claimedDocs.results.map((r) => [r.doc_key, r.batch_id]));
    for (const d of docs) {
      handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        batch_id: batchByDoc.get(d.pn_id), doc_key: d.pn_id, outcome: "irrelevant", reason: "偏工业空调控制，不涉及动力电池热管理",
      });
    }
    handleReaderCoord(db, {
      action: "finish_shard", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      slice_status: "exhausted", pages_read: [1],
      reason: "14 篇全部不相关",
      search_direction: "建议补充 H01M10/613 和 B60H1/32 并检索充放电工况切换",
      term_hints_zh: ["动力电池", "充放电工况"],
      term_hints_en: ["battery cooling"],
    });

    const summary = handleSearchCoord(db, {
      action: "get_round_summary", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 1, max_rounds: 6,
    });
    assert.equal(summary.stop_decision.should_stop, false);
    assert.equal(summary.stop_decision.must_pivot, true);
    assert.equal(summary.stop_decision.effective_max_rounds, 10);
    assert.equal(summary.adaptive_feedback.round_outcome, "zero_usable_hits");
    assert.deepEqual(summary.adaptive_feedback.suggested_new_class_codes, ["H01M10/613", "B60H1/32"]);
    assert.ok(summary.adaptive_feedback.untried_levels.includes("L2"));
    assert.ok(summary.adaptive_feedback.untried_strategy_groups.includes("G5"));

    assert.throws(
      () => handleSearchCoord(db, {
        action: "finish_library", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", stop_reason: "library_done",
      }),
      (e) => e.code === "PREMATURE_LIBRARY_STOP"
        && e.details?.suggested_new_class_codes?.includes("H01M10/613")
        && e.details?.suggested_new_class_codes?.includes("B60H1/32"),
    );

    const ctx = handleSearchCoord(db, {
      action: "get_search_context", case_id: "CN202310001001", claim_no: 1, database: "CNTXT",
    });
    assert.deepEqual(ctx.previous_reader_feedback.suggested_new_class_codes, ["H01M10/613", "B60H1/32"]);
    assert.deepEqual(ctx.previous_reader_feedback.term_hints_zh, ["动力电池", "充放电工况"]);

    // Round 2 pivots and finds an X doc -> finish_library(library_done) succeeds
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 2,
      level: "L2", strategy_group: "G2",
      query: 'H01M10/613/IC AND 充放电/BA AND PD < "2023.12.08"', session_id: "S-CN-2", total_hits: 5,
    });
    const c3001 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN3001A", title: "X doc" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      batch_id: c3001.results[0].batch_id, doc_key: "CN3001A", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "装置" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "部件A" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "部件B" },
      ],
    });
    handleReaderCoord(db, {
      action: "finish_shard", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      slice_status: "exhausted", pages_read: [1],
    });
    const done = handleSearchCoord(db, {
      action: "finish_library", case_id: "CN202310001001", claim_no: 1, database: "CNTXT", stop_reason: "library_done",
    });
    assert.equal(done.ok, true);
    assert.deepEqual(done.x_list, ["CN3001A"]);
  } finally {
    close();
  }
});
