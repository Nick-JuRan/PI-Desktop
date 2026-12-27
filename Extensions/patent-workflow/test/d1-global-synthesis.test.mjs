import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openDatabase } from "../src/db.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import {
  pruneDominatedGroups,
  solveD1AnchoredCombinations,
  solveOptimalYCombinations,
} from "../src/set-cover.mjs";
import { handleSummary } from "../src/summary-handlers.mjs";

function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), "pw-d1-synthesis-"));
  const dbPath = join(dir, "workflow.sqlite");
  const db = openDatabase(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedCase(db, {
  caseId,
  targetClaims,
  featureDefs,
  preSearchCkIds = [],
  postSearchAssessments = [],
}) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO cases (case_id, title, raw_title, application_number, cutoff_date, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, '2023.12.29', 'completed', ?, ?)
  `).run(caseId, `Case ${caseId}`, `Case ${caseId}`, caseId, now, now);

  for (const cNo of targetClaims) {
    db.prepare("INSERT INTO case_claims (case_id, claim_no, claim_text) VALUES (?, ?, ?)").run(caseId, cNo, `Claim ${cNo}`);
  }
  db.prepare(`
    INSERT INTO claim_analyses (case_id, claim_no, target_claims_json, technical_field, algorithm_flow, status, updated_at)
    VALUES (?, ?, ?, 'battery sensing', 'sense -> process -> output', 'completed', ?)
  `).run(caseId, targetClaims[0], JSON.stringify(targetClaims), now);

  const insertFeat = db.prepare(`
    INSERT INTO claim_features (case_id, feature_id, claim_no, parent_claim_no, feature_order, is_inventive_point, verbatim_text, gist)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  featureDefs.forEach((f, idx) => {
    insertFeat.run(
      caseId,
      f.feature_id,
      f.claim_no,
      f.parent_claim_no ?? null,
      idx + 1,
      f.is_inventive_point ? 1 : 0,
      `Verbatim ${f.feature_id}`,
      `Gist ${f.feature_id}`,
    );
  });

  const insertCk = db.prepare(`
    INSERT INTO feature_ck_assessments (
      case_id, claim_no, feature_id, stage, verdict, technical_problem, rationale, supporting_docs_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?)
  `);
  for (const fid of preSearchCkIds) {
    insertCk.run(caseId, targetClaims[0], fid, "pre_search", "certain_ck", "", `Textbook CK for ${fid}`, now);
  }
  for (const a of postSearchAssessments) {
    insertCk.run(caseId, targetClaims[0], a.feature_id, "post_search", a.verdict, a.technical_problem ?? "Gap problem", a.rationale ?? "CK rationale", now);
  }
}

function insertDoc(db, {
  caseId,
  claimNo = 1,
  docKey,
  displayPn,
  title = `Title ${displayPn}`,
  verdict,
  database = "CNTXT",
  round = 1,
  allFeatureIds,
  disclosedIds,
  modeMap = {},
  defaultMode = "explicit",
  missingIdsOverride = null,
}) {
  const now = Date.now();
  const disclosedSet = new Set(disclosedIds);
  const missingIds = missingIdsOverride ?? allFeatureIds.filter((fid) => !disclosedSet.has(fid));
  db.prepare(`
    INSERT INTO patent_documents (
      case_id, claim_no, doc_key, primary_pn, raw_pn_id, title, status, verdict_type,
      disclosed_features_json, missing_features_json, evaluated_database, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'evaluated', ?, ?, ?, ?, ?, ?)
  `).run(
    caseId,
    claimNo,
    docKey,
    displayPn,
    displayPn,
    title,
    verdict,
    JSON.stringify(disclosedIds),
    JSON.stringify(missingIds),
    database,
    now,
    now,
  );
  db.prepare(`
    INSERT INTO document_library_hits (case_id, claim_no, doc_key, database, round, shard_index, raw_pn_id, action, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, 'evaluated', ?)
  `).run(caseId, claimNo, docKey, database, round, displayPn, now);

  const insertEval = db.prepare(`
    INSERT INTO feature_evaluations (
      case_id, claim_no, doc_key, database, feature_id, status, disclosure_mode,
      paragraphs_json, summary, equivalence_note, common_knowledge, gap_note, round, shard_index, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, 1, ?)
  `);
  for (const fid of allFeatureIds) {
    const isDisclosed = disclosedSet.has(fid);
    const mode = isDisclosed ? (modeMap[fid] ?? defaultMode) : "";
    insertEval.run(
      caseId,
      claimNo,
      docKey,
      database,
      fid,
      isDisclosed ? "disclosed" : "not_disclosed",
      mode,
      isDisclosed ? JSON.stringify(["[0012]"]) : "[]",
      isDisclosed ? `Discloses ${fid}` : "",
      mode === "substantive" ? `Equivalent mapping for ${fid}` : "",
      round,
      now,
    );
  }
}

function buildCN202311863125Fixture(db, { withPostSearchCk = false } = {}) {
  const caseId = "CN202311863125";
  const targetClaims = [1, 2, 3, 4, 5, 6, 7];
  const featureDefs = [
    { feature_id: "1.0", claim_no: 1, parent_claim_no: null, is_inventive_point: false },
    { feature_id: "1.1", claim_no: 1, parent_claim_no: null, is_inventive_point: true },
    { feature_id: "1.2", claim_no: 1, parent_claim_no: null, is_inventive_point: true },
    { feature_id: "1.3", claim_no: 1, parent_claim_no: null, is_inventive_point: true },
    { feature_id: "1.4", claim_no: 1, parent_claim_no: null, is_inventive_point: false }, // pre_search_ck
    { feature_id: "1.5", claim_no: 1, parent_claim_no: null, is_inventive_point: true },
    { feature_id: "2.0", claim_no: 2, parent_claim_no: 1, is_inventive_point: false },
    { feature_id: "2.1", claim_no: 2, parent_claim_no: 1, is_inventive_point: true },
    { feature_id: "2.2", claim_no: 2, parent_claim_no: 1, is_inventive_point: false }, // pre_search_ck
    { feature_id: "3.0", claim_no: 3, parent_claim_no: 2, is_inventive_point: false },
    { feature_id: "3.1", claim_no: 3, parent_claim_no: 2, is_inventive_point: true },
    { feature_id: "3.2", claim_no: 3, parent_claim_no: 2, is_inventive_point: true },
    { feature_id: "4.0", claim_no: 4, parent_claim_no: 1, is_inventive_point: false },
    { feature_id: "4.1", claim_no: 4, parent_claim_no: 1, is_inventive_point: true },
    { feature_id: "4.2", claim_no: 4, parent_claim_no: 1, is_inventive_point: false }, // pre_search_ck
    { feature_id: "5.0", claim_no: 5, parent_claim_no: 4, is_inventive_point: false },
    { feature_id: "5.1", claim_no: 5, parent_claim_no: 4, is_inventive_point: true },
    { feature_id: "5.2", claim_no: 5, parent_claim_no: 4, is_inventive_point: false }, // pre_search_ck
    { feature_id: "6.0", claim_no: 6, parent_claim_no: 1, is_inventive_point: false },
    { feature_id: "6.1", claim_no: 6, parent_claim_no: 1, is_inventive_point: true },
    { feature_id: "6.2", claim_no: 6, parent_claim_no: 1, is_inventive_point: true },
    { feature_id: "6.3", claim_no: 6, parent_claim_no: 1, is_inventive_point: false }, // pre_search_ck
    { feature_id: "7.0", claim_no: 7, parent_claim_no: 6, is_inventive_point: false },
    { feature_id: "7.1", claim_no: 7, parent_claim_no: 6, is_inventive_point: true }, // post_search CK gap
    { feature_id: "7.2", claim_no: 7, parent_claim_no: 6, is_inventive_point: false }, // pre_search_ck
  ];
  const preSearchCkIds = ["1.4", "2.2", "4.2", "5.2", "6.3", "7.2"];
  const allFids = featureDefs.map((f) => f.feature_id);
  const postSearchAssessments = withPostSearchCk
    ? [{ feature_id: "7.1", verdict: "ck_refutable", technical_problem: "Routine threshold clamping", rationale: "Standard PHOSITA choice" }]
    : [];

  seedCase(db, { caseId, targetClaims, featureDefs, preSearchCkIds, postSearchAssessments });

  // D1 candidate #1 (DWPI): covers primary claim + 6 active inv + all 6 pre_search_ck bonus disclosures (incl. 7.2, 4.2).
  insertDoc(db, {
    caseId,
    docKey: "US2013275352A1",
    displayPn: "US2013275352A1",
    verdict: "Y",
    database: "DWPI",
    allFeatureIds: allFids,
    disclosedIds: ["1.0", "1.1", "1.2", "1.3", "1.5", "3.1", "4.1", "1.4", "2.2", "4.2", "5.2", "6.3", "7.2"],
    modeMap: { "3.1": "substantive", "4.1": "direct_substitution" },
  });

  // D1 candidate #2 (ENTXT): covers primary claim + 6 active inv, fewer pre_search_ck bonus disclosures.
  insertDoc(db, {
    caseId,
    docKey: "US2022107992A1",
    displayPn: "US2022107992A1",
    verdict: "Y",
    database: "ENTXT",
    allFeatureIds: allFids,
    disclosedIds: ["1.0", "1.1", "1.2", "1.3", "1.5", "2.1", "4.1"],
    modeMap: { "2.1": "substantive" },
  });

  // D1 candidate #3 (CNTXT): covers primary claim + 6 active inv (distinct signature from both above).
  insertDoc(db, {
    caseId,
    docKey: "CN116561707A",
    displayPn: "CN116561707A",
    verdict: "Y",
    database: "CNTXT",
    allFeatureIds: allFids,
    disclosedIds: ["1.0", "1.1", "1.2", "1.3", "1.5", "5.1", "6.1"],
  });

  // Equivalent supplemental twins (ENTXTC vs VEN): US2006167825A1 has higher explicit_count so it wins rep slot.
  insertDoc(db, {
    caseId,
    docKey: "US2006167825A1",
    displayPn: "US2006167825A1",
    verdict: "Y",
    database: "VEN",
    allFeatureIds: allFids,
    disclosedIds: ["3.1", "3.2", "5.1"],
    defaultMode: "explicit",
  });
  insertDoc(db, {
    caseId,
    docKey: "CN111932102A",
    displayPn: "CN111932102A",
    verdict: "Y",
    database: "ENTXTC",
    allFeatureIds: allFids,
    disclosedIds: ["3.1", "3.2", "5.1"],
    modeMap: { "3.2": "substantive", "5.1": "substantive" },
  });

  // Supplemental partner (VEN): completes the exact 3-doc cover of the 11 reachable inventive points.
  insertDoc(db, {
    caseId,
    docKey: "US2020393812A1",
    displayPn: "US2020393812A1",
    verdict: "Y",
    database: "VEN",
    allFeatureIds: allFids,
    disclosedIds: ["2.1", "4.1", "6.1", "6.2"],
  });

  // Greedy trap (CNTXT): covers 8 inventive points (not primary claim), tricking naive greedy into a 4-doc cover.
  insertDoc(db, {
    caseId,
    docKey: "TRAP_GREEDY",
    displayPn: "CN9999999A",
    verdict: "Y",
    database: "CNTXT",
    allFeatureIds: allFids,
    disclosedIds: ["1.1", "1.2", "1.3", "2.1", "3.1", "4.1", "5.1", "6.1"],
  });

  // 55 filler Y docs across all 5 libraries (strictly dominated patterns to exercise pruning & scale).
  const dbs = ["CNTXT", "ENTXT", "ENTXTC", "DWPI", "VEN"];
  const fillerPatterns = [
    ["1.1"],
    ["1.2"],
    ["1.1", "1.2"],
    ["1.1", "2.1"],
    ["2.1", "3.1"],
    ["1.1", "3.1"],
    ["1.2", "4.1"],
    ["3.1", "5.1"],
    ["1.1", "5.1"],
    ["4.1", "6.1"],
    ["1.2", "6.1"],
  ];
  for (let i = 0; i < 55; i += 1) {
    const dk = `FILLER_${String(i + 1).padStart(2, "0")}`;
    insertDoc(db, {
      caseId,
      docKey: dk,
      displayPn: `WO2022${String(1000 + i)}A1`,
      verdict: "Y",
      database: dbs[i % dbs.length],
      allFeatureIds: allFids,
      disclosedIds: fillerPatterns[i % fillerPatterns.length],
    });
  }
  return caseId;
}

test("CN202311863125 5-library 7-claim partial cover (11/12 + post_search CK) yields exact 3-doc cover and unified D1 synthesis", () => {
  withTempDb((db) => {
    const caseId = buildCN202311863125Fixture(db, { withPostSearchCk: false });
    const beforeCk = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, max_candidate_docs: 0 });

    assert.deepEqual(beforeCk.scope_semantics, {
      primary_claim_no: 1,
      target_claims: [1, 2, 3, 4, 5, 6, 7],
      x_requires_all_target_claims: true,
      independent_x_requires_primary_claim: true,
      substantive_counts_as_disclosed: true,
      same_coverage_means_bitmask_only: true,
    });

    // Exact 3-doc optimal cover on reachableInvMask (11/12), NOT degraded greedy 4-doc cover!
    assert.equal(beforeCk.complete_inventive_cover, false);
    assert.deepEqual(beforeCk.uncovered_inventive_points, ["7.1"]);
    assert.ok(beforeCk.y_combinations.length >= 1);
    assert.equal(beforeCk.y_combinations[0].doc_keys.length, 3);
    assert.deepEqual(beforeCk.y_combinations[0].uncovered_inventive_points, ["7.1"]);

    // Top 3 D1 slots surface US2013275352A1 (boosted by pre_search_ck 7.2/4.2), CN116561707A (explicit_count 7 > 6), and US2022107992A1.
    assert.equal(beforeCk.d1_combinations.length, 5);
    assert.deepEqual(
      beforeCk.d1_combinations.slice(0, 3).map((p) => p.d1.doc_key),
      ["US2013275352A1", "CN116561707A", "US2022107992A1"],
    );

    const pkg1 = beforeCk.d1_combinations[0];
    assert.equal(pkg1.d1.covers_primary_claim, true);
    assert.equal(pkg1.d1.covers_all_target_claims, false);
    assert.equal(pkg1.d1.disclosed_total_features, 13); // 7 active + 6 pre_search_ck
    assert.equal(pkg1.d1.explicit_count, 11);
    assert.equal(pkg1.d1.substantive_count, 2); // 3.1 substantive + 4.1 direct_substitution
    assert.equal(pkg1.total_docs, 3);
    // Greedy net-contribution order for US2013275352A1 residual {2.1, 3.2, 5.1, 6.1, 6.2}:
    assert.deepEqual(pkg1.supplemental_docs.map((s) => s.doc_key), ["US2020393812A1", "US2006167825A1"]);
    assert.deepEqual(pkg1.supplemental_docs[0].net_contributed_inventive_points, ["2.1", "6.1", "6.2"]);
    assert.deepEqual(pkg1.supplemental_docs[1].net_contributed_inventive_points, ["3.2", "5.1"]);
    assert.deepEqual(pkg1.supplemental_docs[1].same_coverage_alternatives, ["CN111932102A"]);
    assert.deepEqual(pkg1.uncovered_inventive_points, ["7.1"]);
    assert.deepEqual(pkg1.ck_covered_gaps, []);
    assert.deepEqual(pkg1.remaining_unclosed_features, ["7.1"]);
    assert.equal(pkg1.all_target_claims_closed, false);
    assert.equal(pkg1.per_claim_coverage.find((c) => c.claim_no === 7).status, "not_refuted");
    assert.deepEqual(pkg1.per_claim_coverage.find((c) => c.claim_no === 7).unclosed_features, ["7.1"]);
    assert.equal(pkg1.per_claim_coverage.find((c) => c.claim_no === 1).status, "refuted_by_literature");
    assert.deepEqual(pkg1.per_claim_coverage.find((c) => c.claim_no === 1).docs_used[0].features, ["1.0", "1.1", "1.2", "1.3", "1.4", "1.5"]);

    const pkg2 = beforeCk.d1_combinations[1];
    assert.equal(pkg2.d1.doc_key, "CN116561707A");
    assert.equal(pkg2.d1.explicit_count, 7);
    assert.equal(pkg2.d1.substantive_count, 0);
    assert.deepEqual(pkg2.supplemental_docs.map((s) => s.doc_key), ["US2020393812A1", "US2006167825A1"]);
    assert.deepEqual(pkg2.supplemental_docs[0].same_coverage_alternatives, []);
    assert.deepEqual(pkg2.supplemental_docs[1].same_coverage_alternatives, ["CN111932102A"]);

    const pkg3 = beforeCk.d1_combinations[2];
    assert.equal(pkg3.d1.doc_key, "US2022107992A1");
    assert.equal(pkg3.d1.explicit_count, 6);
    assert.equal(pkg3.d1.substantive_count, 1);
    assert.deepEqual(pkg3.supplemental_docs.map((s) => s.doc_key), ["US2006167825A1", "US2020393812A1"]);
    assert.deepEqual(pkg3.supplemental_docs[0].net_contributed_inventive_points, ["3.1", "3.2", "5.1"]);
    assert.deepEqual(pkg3.supplemental_docs[0].same_coverage_alternatives, ["CN111932102A"]);
    assert.deepEqual(pkg3.supplemental_docs[1].net_contributed_inventive_points, ["6.1", "6.2"]);
    assert.equal(pkg3.per_claim_coverage.find((c) => c.claim_no === 1).status, "refuted_with_ck");
    assert.deepEqual(pkg3.per_claim_coverage.find((c) => c.claim_no === 1).certain_ck_features, ["1.4"]);

    // Claims 2..6 verification + dependent k.0 preamble omission check.
    for (const cNo of [2, 3, 4, 5, 6]) {
      const cCov = pkg1.per_claim_coverage.find((c) => c.claim_no === cNo);
      assert.ok(cCov, `missing per_claim_coverage for claim ${cNo}`);
      assert.equal(cCov.status, "refuted_by_literature", `claim ${cNo} should be refuted_by_literature (pre_search_ck bonus disclosed by D1)`);
      assert.deepEqual(cCov.unclosed_features, []);
      assert.ok(cCov.docs_used.every((du) => !du.features.includes(`${cNo}.0`)), `claim ${cNo} must skip dependent ${cNo}.0 preamble`);
    }
    const pkg3C2 = pkg3.per_claim_coverage.find((c) => c.claim_no === 2);
    assert.equal(pkg3C2.status, "refuted_with_ck");
    assert.deepEqual(pkg3C2.certain_ck_features, ["1.4", "2.2"]);

    // Top-2 D1 packages + independent_x_doc_keys are mandatory; lower-rank D1 keys not in selected_documents land in omitted_d1_doc_keys.
    const selectedKeys = new Set(beforeCk.selected_documents.map((d) => d.doc_key));
    for (const pkg of beforeCk.d1_combinations.slice(0, 2)) {
      assert.ok(selectedKeys.has(pkg.d1.doc_key), `selected_documents missing top-2 D1 ${pkg.d1.doc_key}`);
      for (const s of pkg.supplemental_docs) {
        assert.ok(selectedKeys.has(s.doc_key), `selected_documents missing top-2 supplemental ${s.doc_key}`);
      }
    }
    assert.ok(selectedKeys.has("US2022107992A1"), "independent_x_doc_keys must keep US2022107992A1");
    assert.deepEqual(beforeCk.omitted_d1_doc_keys, ["FILLER_03", "TRAP_GREEDY"]);

    // After Stage-2 post_search CK reassessment marks 7.1 as ck_refutable -> all_target_claims_closed flips to true!
    db.prepare(`
      INSERT INTO feature_ck_assessments (
        case_id, claim_no, feature_id, stage, verdict, technical_problem, rationale, supporting_docs_json, updated_at
      ) VALUES (?, 1, '7.1', 'post_search', 'ck_refutable', 'Routine clamping', 'Standard PHOSITA choice', '[]', ?)
    `).run(caseId, Date.now());
    const afterCk = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, max_candidate_docs: 0 });
    const afterPkg1 = afterCk.d1_combinations[0];
    assert.equal(afterCk.complete_inventive_cover, false); // strict literature still missing 7.1
    assert.deepEqual(afterPkg1.ck_covered_gaps, ["7.1"]);
    assert.deepEqual(afterPkg1.remaining_unclosed_features, []);
    assert.equal(afterPkg1.all_target_claims_closed, true);
    const c7 = afterPkg1.per_claim_coverage.find((c) => c.claim_no === 7);
    assert.equal(c7.status, "refuted_with_ck");
    assert.deepEqual(c7.ck_refutable_features, ["7.1"]);
    assert.deepEqual(c7.unclosed_features, []);
  });
});

test("single-doc X fast-track, legacy single-claim [1], zero independent_x fallback, and max_d1_candidates clamping", () => {
  withTempDb((db) => {
    // Single-doc X fast-track on legacy single claim [1]
    const xCase = "SINGLE_X";
    seedCase(db, {
      caseId: xCase,
      targetClaims: [1],
      featureDefs: [
        { feature_id: "1.0", claim_no: 1, is_inventive_point: false },
        { feature_id: "1.1", claim_no: 1, is_inventive_point: true },
        { feature_id: "1.2", claim_no: 1, is_inventive_point: true },
      ],
    });
    const longTitle = `${"T".repeat(239)}🔬${"t".repeat(159)}`;
    const longSuppTitle = `${"S".repeat(239)}🚀${"s".repeat(159)}`;
    insertDoc(db, { caseId: xCase, docKey: "X1", displayPn: "CN100X", title: longTitle, verdict: "X", allFeatureIds: ["1.0", "1.1", "1.2"], disclosedIds: ["1.0", "1.1", "1.2"] });
    insertDoc(db, { caseId: xCase, docKey: "Y1", displayPn: "CN101Y", title: longSuppTitle, verdict: "Y", allFeatureIds: ["1.0", "1.1", "1.2"], disclosedIds: ["1.1"] });
    insertDoc(db, { caseId: xCase, docKey: "Y2", displayPn: "CN103Y", title: longSuppTitle, verdict: "Y", allFeatureIds: ["1.0", "1.1", "1.2"], disclosedIds: ["1.2"] });
    insertDoc(db, { caseId: xCase, docKey: "A1", displayPn: "CN102A", verdict: "A", allFeatureIds: ["1.0", "1.1", "1.2"], disclosedIds: ["1.0"] });

    const xSum = handleSummary(db, { action: "get_case_summary", case_id: xCase, claim_no: 1, max_d1_candidates: 2 });
    assert.equal(xSum.d1_combinations[0].d1.doc_key, "X1");
    assert.equal(xSum.d1_combinations[0].d1.covers_all_target_claims, true);
    assert.equal(xSum.d1_combinations[0].d1.covers_primary_claim, true);
    assert.equal(xSum.d1_combinations[0].total_docs, 1);
    assert.deepEqual(xSum.d1_combinations[0].supplemental_docs, []);
    assert.equal(xSum.d1_combinations[0].all_target_claims_closed, true);
    assert.equal(xSum.d1_combinations[0].per_claim_coverage[0].status, "refuted_by_literature");
    assert.ok(xSum.d1_combinations[0].d1.title.length <= 241 && xSum.d1_combinations[0].d1.title.endsWith("…"));
    assert.equal(xSum.d1_combinations[0].d1.title.isWellFormed(), true);
    // Supplemental doc title truncated in compact mode; full mode keeps verbatim titles (X1 covers all active features so it is picked as Y1's supplemental doc).
    assert.equal(xSum.d1_combinations[1].supplemental_docs[0].doc_key, "X1");
    assert.ok(xSum.d1_combinations[1].supplemental_docs[0].title.length <= 241 && xSum.d1_combinations[1].supplemental_docs[0].title.endsWith("…"));
    assert.equal(xSum.d1_combinations[1].supplemental_docs[0].title.isWellFormed(), true);
    const xFull = handleSummary(db, { action: "get_case_summary", case_id: xCase, claim_no: 1, max_d1_candidates: 2, detail: "full" });
    assert.equal(xFull.d1_combinations[0].d1.title, longTitle);
    assert.equal(xFull.d1_combinations[1].supplemental_docs[0].title, longTitle);
    assert.deepEqual(xFull.omitted_d1_doc_keys, []);
    // A docs excluded from d1_combinations
    assert.ok(xSum.d1_combinations.every((p) => p.d1.doc_key !== "A1"));

    // Zero independent_x_documents fallback + max_d1_candidates clamping & edge values
    const noIndCase = "NO_IND_X";
    const allFids = ["1.1", "1.2", "1.3", "1.4", "1.5", "1.6", "1.7", "1.8", "1.9", "1.10", "1.11", "1.12"];
    seedCase(db, {
      caseId: noIndCase,
      targetClaims: [1],
      featureDefs: allFids.map((fid) => ({ feature_id: fid, claim_no: 1, is_inventive_point: true })),
    });
    for (let i = 0; i < 12; i += 1) {
      insertDoc(db, {
        caseId: noIndCase,
        docKey: `Y_${String(i + 1).padStart(2, "0")}`,
        displayPn: `US${i + 1}Y`,
        verdict: "Y",
        allFeatureIds: allFids,
        disclosedIds: [allFids[i]],
      });
    }
    assert.deepEqual(handleSummary(db, { action: "get_case_summary", case_id: noIndCase, claim_no: 1 }).independent_x_documents, []);
    assert.equal(handleSummary(db, { action: "get_case_summary", case_id: noIndCase, claim_no: 1 }).d1_combinations.length, 5);
    assert.equal(handleSummary(db, { action: "get_case_summary", case_id: noIndCase, claim_no: 1, max_d1_candidates: 2 }).d1_combinations.length, 2);
    assert.equal(handleSummary(db, { action: "get_case_summary", case_id: noIndCase, claim_no: 1, max_d1_candidates: 11 }).d1_combinations.length, 10);
    for (const badMax of [-1, 0, 2.5, "3", Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(handleSummary(db, { action: "get_case_summary", case_id: noIndCase, claim_no: 1, max_d1_candidates: badMax }).d1_combinations.length, 5);
    }
  });
});

test("0-literature claim is never refuted by CK alone in per_claim_coverage", () => {
  const targetFeatures = [
    { feature_id: "1.1", is_inventive_point: 1 },
  ];
  const evaluationFeatures = [
    { feature_id: "1.1", is_inventive_point: 1 },
    { feature_id: "2.1", is_inventive_point: 0 },
    { feature_id: "2.2", is_inventive_point: 0 },
  ];
  const claim1 = [{ feature_id: "1.1", parent_claim_no: null }];
  const claim2 = [
    { feature_id: "2.0", parent_claim_no: null }, // standalone 0-literature claim whose features are all CK
    { feature_id: "2.1", parent_claim_no: null },
    { feature_id: "2.2", parent_claim_no: null },
  ];
  const pkgs = solveD1AnchoredCombinations({
    targetFeatures,
    evaluationFeatures,
    primaryFeatureIds: new Set(["1.1"]),
    primaryClaimNo: 1,
    targetClaims: [1, 2],
    perClaimFeatures: new Map([[1, claim1], [2, claim2]]),
    preSearchCkIds: new Set(["2.0", "2.1"]),
    postSearchCkMap: new Map([["2.2", { verdict: "ck_refutable" }]]),
    evaluatedDocs: [{
      doc_key: "Y1",
      display_pn: "CN1Y",
      title: "Y1",
      verdict_type: "Y",
      primary_database: "CNTXT",
      libraries_hit: ["CNTXT R1"],
      disclosed_feature_ids: ["1.1"],
      explicit_count: 1,
      substantive_count: 0,
    }],
  });
  assert.equal(pkgs.length, 1);
  assert.equal(pkgs[0].per_claim_coverage[0].status, "refuted_by_literature");
  assert.equal(pkgs[0].per_claim_coverage[1].status, "not_refuted");
  assert.equal(pkgs[0].all_target_claims_closed, false);
});

test("pruneDominatedGroups preserves twins & exact optimality across 60+ Y docs and randomized brute-force cross-checks", () => {
  // Identical twins kept when passed as a single merged group; strictly dominated groups dropped.
  const pruned = pruneDominatedGroups([
    { doc_key: "G_FULL", invMask: 0b111n, allMask: 0b1111n },
    { doc_key: "G_SUB", invMask: 0b011n, allMask: 0b0111n },
    { doc_key: "G_ALT", invMask: 0b100n, allMask: 0b10000n },
  ]);
  assert.deepEqual(pruned.map((g) => g.doc_key), ["G_FULL", "G_ALT"]);

  // Brute-force cross-check on 12 deterministic pseudo-random partial/complete instances.
  let seed = 0x5eed1234;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let trial = 0; trial < 12; trial += 1) {
    const numInv = 8;
    const numNonInv = 3;
    const targetFeatures = [
      ...Array.from({ length: numInv }, (_, i) => ({ feature_id: `i.${i}`, is_inventive_point: 1 })),
      ...Array.from({ length: numNonInv }, (_, i) => ({ feature_id: `n.${i}`, is_inventive_point: 0 })),
    ];
    const yDocuments = [];
    for (let d = 0; d < 12; d += 1) {
      const disclosed = [];
      for (let i = 0; i < numInv; i += 1) if (rand() < 0.35) disclosed.push(`i.${i}`);
      for (let i = 0; i < numNonInv; i += 1) if (rand() < 0.4) disclosed.push(`n.${i}`);
      yDocuments.push({ doc_key: `D${d}`, display_pn: `PN${d}`, disclosed_feature_ids: disclosed });
    }
    const solved = solveOptimalYCombinations({ targetFeatures, yDocuments });
    // v0.6.0: all active non-.0 features (including is_inventive_point: 0) enter required cover
    const invIds = targetFeatures.filter((f) => !f.feature_id.endsWith(".0")).map((f) => f.feature_id);
    const reachable = new Set(yDocuments.flatMap((d) => d.disclosed_feature_ids).filter((id) => invIds.includes(id)));
    if (reachable.size === 0) {
      assert.equal(solved.best_combinations.length, 0);
      continue;
    }

    // Brute force minimum cardinality & max total coverage over reachable inventive points.
    let minK = Infinity;
    let maxTotal = -1;
    for (let mask = 1; mask < (1 << yDocuments.length); mask += 1) {
      const covInv = new Set();
      const covAll = new Set();
      let size = 0;
      for (let d = 0; d < yDocuments.length; d += 1) {
        if ((mask & (1 << d)) === 0) continue;
        size += 1;
        for (const fid of yDocuments[d].disclosed_feature_ids) {
          covAll.add(fid);
          if (invIds.includes(fid)) covInv.add(fid);
        }
      }
      if (covInv.size !== reachable.size) continue;
      if (size < minK || (size === minK && covAll.size > maxTotal)) {
        minK = size;
        maxTotal = covAll.size;
      }
    }
    assert.equal(solved.complete_inventive_cover, reachable.size === invIds.length);
    assert.equal(solved.best_combinations[0].doc_keys.length, minK, `trial ${trial} cardinality mismatch`);
    assert.equal(solved.best_combinations[0].covered_all_features.length, maxTotal, `trial ${trial} total coverage mismatch`);
  }

  // 60+ Y docs with heavy dominance stay fast and exact.
  const stressFeats = Array.from({ length: 10 }, (_, i) => ({ feature_id: `1.${i}`, is_inventive_point: 1 }));
  const stressDocs = [
    { doc_key: "OPT_A", display_pn: "PA", disclosed_feature_ids: ["1.0", "1.1", "1.2", "1.3"] },
    { doc_key: "OPT_B", display_pn: "PB", disclosed_feature_ids: ["1.4", "1.5", "1.6"] },
    { doc_key: "OPT_C", display_pn: "PC", disclosed_feature_ids: ["1.7", "1.8"] }, // 1.9 unreachable
    ...Array.from({ length: 65 }, (_, i) => ({
      doc_key: `DOM_${i}`,
      display_pn: `PD${i}`,
      disclosed_feature_ids: i % 2 === 0 ? ["1.0", "1.1"] : ["1.4"],
    })),
  ];
  const stressRes = solveOptimalYCombinations({ targetFeatures: stressFeats, yDocuments: stressDocs });
  assert.equal(stressRes.complete_inventive_cover, false);
  assert.deepEqual(stressRes.uncovered_inventive_points, ["1.9"]);
  assert.deepEqual(stressRes.best_combinations[0].doc_keys, ["OPT_A", "OPT_B", "OPT_C"]);
});

test("solveD1AnchoredCombinations 200-trial brute-force cross-check verifies checkExplicit dominance pruning", () => {
  let seed = 0xc0ffee42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let trial = 0; trial < 200; trial += 1) {
    const numInv = 7;
    const numNonInv = 3;
    const targetFeatures = [
      ...Array.from({ length: numInv }, (_, i) => ({ feature_id: `i.${i}`, is_inventive_point: 1 })),
      ...Array.from({ length: numNonInv }, (_, i) => ({ feature_id: `n.${i}`, is_inventive_point: 0 })),
    ];
    // v0.6.0: all active non-.0 features (including n.*) are required cover targets
    const invIds = targetFeatures.filter((f) => !f.feature_id.endsWith(".0")).map((f) => f.feature_id);
    const docs = [];
    const nDocs = 10;
    for (let d = 0; d < nDocs; d += 1) {
      const disclosed = [];
      for (let i = 0; i < numInv; i += 1) if (rand() < 0.35) disclosed.push(`i.${i}`);
      for (let i = 0; i < numNonInv; i += 1) if (rand() < 0.4) disclosed.push(`n.${i}`);
      docs.push({
        doc_key: `D${d}`,
        display_pn: `PN${d}`,
        title: `T${d}`,
        verdict_type: "Y",
        primary_database: "CNTXT",
        libraries_hit: ["CNTXT R1"],
        disclosed_feature_ids: disclosed,
        explicit_count: Math.floor(rand() * 10),
        substantive_count: Math.floor(rand() * 4),
      });
    }
    const pkgs = solveD1AnchoredCombinations({
      targetFeatures,
      evaluationFeatures: targetFeatures,
      primaryFeatureIds: new Set(["i.0"]),
      primaryClaimNo: 1,
      targetClaims: [1],
      perClaimFeatures: new Map([[1, targetFeatures.map((f) => ({ feature_id: f.feature_id, parent_claim_no: null }))]]),
      preSearchCkIds: new Set(),
      postSearchCkMap: new Map(),
      evaluatedDocs: docs,
      maxD1Candidates: 5,
    });
    const reachable = new Set(docs.flatMap((d) => d.disclosed_feature_ids).filter((id) => invIds.includes(id)));
    const byKey = new Map(docs.map((d) => [d.doc_key, d]));

    for (const pkg of pkgs) {
      const d1 = byKey.get(pkg.d1.doc_key);
      const residual = [...reachable].filter((id) => !d1.disclosed_feature_ids.includes(id));
      if (residual.length === 0) {
        assert.equal(pkg.supplemental_docs.length, 0);
        continue;
      }
      const others = docs.filter((d) => d.doc_key !== d1.doc_key);
      let minK = Infinity;
      let maxActive = -1;
      let maxExplicit = -1;
      for (let mask = 1; mask < (1 << others.length); mask += 1) {
        const covRes = new Set();
        const covAll = new Set();
        let size = 0;
        let expSum = 0;
        for (let j = 0; j < others.length; j += 1) {
          if ((mask & (1 << j)) === 0) continue;
          size += 1;
          expSum += others[j].explicit_count;
          for (const fid of others[j].disclosed_feature_ids) {
            covAll.add(fid);
            if (residual.includes(fid)) covRes.add(fid);
          }
        }
        if (covRes.size !== residual.length) continue;
        if (size < minK || (size === minK && covAll.size > maxActive) || (size === minK && covAll.size === maxActive && expSum > maxExplicit)) {
          minK = size;
          maxActive = covAll.size;
          maxExplicit = expSum;
        }
      }
      const actualSupp = pkg.supplemental_docs.map((s) => byKey.get(s.doc_key));
      const actualActive = new Set(actualSupp.flatMap((d) => d.disclosed_feature_ids)).size;
      const actualExplicit = actualSupp.reduce((sum, d) => sum + d.explicit_count, 0);
      assert.equal(actualSupp.length, minK, `trial ${trial} d1=${d1.doc_key} minK mismatch`);
      assert.equal(actualActive, maxActive, `trial ${trial} d1=${d1.doc_key} maxActive mismatch`);
      assert.equal(actualExplicit, maxExplicit, `trial ${trial} d1=${d1.doc_key} maxExplicit mismatch`);
    }
  }
});

test("allEvalMask slot separation, cross-library drift guard, legacy mode default, requires_search, >40 greedy pruning, equiv cap, and finish_library counts", () => {
  withTempDb((db) => {
    const caseId = "EDGE_SYNTH";
    const featureDefs = [
      { feature_id: "1.1", claim_no: 1, is_inventive_point: true },
      { feature_id: "1.2", claim_no: 1, is_inventive_point: false }, // active non-inventive -> ck_refutable
      { feature_id: "2.0", claim_no: 2, parent_claim_no: 1, is_inventive_point: false },
      { feature_id: "2.1", claim_no: 2, parent_claim_no: 1, is_inventive_point: true }, // requires_search
      { feature_id: "4.2", claim_no: 1, is_inventive_point: false }, // pre_search_ck
      { feature_id: "7.2", claim_no: 2, parent_claim_no: 1, is_inventive_point: false }, // pre_search_ck
    ];
    const allFids = featureDefs.map((f) => f.feature_id);
    seedCase(db, {
      caseId,
      targetClaims: [1, 2],
      featureDefs,
      preSearchCkIds: ["4.2", "7.2"],
      postSearchAssessments: [
        { feature_id: "1.2", verdict: "ck_refutable", technical_problem: "Routine setting", rationale: "Standard" },
        { feature_id: "2.1", verdict: "requires_search", technical_problem: "Non-obvious step", rationale: "Needs search" },
      ],
    });

    // Two D1s with identical active mask AND equal totalEvalCount (2) but distinct pre_search_ck (4.2 vs 7.2) must stay in separate slots!
    insertDoc(db, { caseId, docKey: "CK_42", displayPn: "CN_CK42", verdict: "Y", database: "CNTXT", allFeatureIds: allFids, disclosedIds: ["1.1", "4.2"], defaultMode: "" });
    insertDoc(db, { caseId, docKey: "CK_72", displayPn: "CN_CK72", verdict: "Y", database: "DWPI", allFeatureIds: allFids, disclosedIds: ["1.1", "7.2"], defaultMode: "explicit" });
    // Inject an inconsistent non-primary evaluation cell on CK_72 claiming 2.1 disclosed in ENTXT -> must be ignored!
    db.prepare(`
      INSERT INTO feature_evaluations (
        case_id, claim_no, doc_key, database, feature_id, status, disclosure_mode,
        paragraphs_json, summary, equivalence_note, common_knowledge, gap_note, round, shard_index, updated_at
      ) VALUES (?, 1, 'CK_72', 'ENTXT', '2.1', 'disclosed', 'explicit', '["[0099]"]', 'Stale cross-lib cell', '', '', '', 1, 1, ?)
    `).run(caseId, Date.now());
    // 13 equivalent twins sharing CK_42's exact (allInvMask, allActiveMask, allEvalMask) -> cap 10, total 13!
    for (let i = 1; i <= 13; i += 1) {
      insertDoc(db, { caseId, docKey: `TW_${String(i).padStart(2, "0")}`, displayPn: `EP${i}TW`, verdict: "Y", database: "VEN", allFeatureIds: allFids, disclosedIds: ["1.1", "4.2"], defaultMode: "substantive" });
    }
    // 0-inventive-point Y doc must NOT steal a D1 slot when inventive hits exist.
    insertDoc(db, { caseId, docKey: "ZERO_INV", displayPn: "US_ZERO", verdict: "Y", database: "ENTXT", allFeatureIds: allFids, disclosedIds: ["1.2", "4.2", "7.2"] });

    // In v0.6.0 active non-.0 feature 1.2 is required in Set-Cover regardless of is_inventive_point=false,
    // so ZERO_INV (disclosing 1.2) occupies its own D1 slot behind CK_42 and CK_72.
    const sum = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.deepEqual(sum.d1_combinations.map((p) => p.d1.doc_key), ["CK_42", "CK_72", "ZERO_INV"]);
    // Legacy empty disclosure_mode on disclosed row falls back to STATUS_POLICY.disclosed.defaultMode === 'explicit'.
    assert.equal(sum.d1_combinations[0].d1.explicit_count, 2);
    assert.equal(sum.d1_combinations[0].d1.substantive_count, 0);
    assert.equal(sum.d1_combinations[0].d1.same_coverage_alternatives.length, 10);
    assert.equal(sum.d1_combinations[0].d1.same_coverage_alternatives_total, 13);
    assert.equal(sum.d1_combinations[0].d1.same_coverage_alternative_details.length, 3);
    // Non-primary ENTXT row claiming 2.1 must be ignored; 2.1 remains unclosed (requires_search).
    // In v0.6.0 active non-.0 feature 1.2 enters Set-Cover, so CK_42 + ZERO_INV closes claim 1 purely by literature.
    const c1 = sum.d1_combinations[0].per_claim_coverage.find((c) => c.claim_no === 1);
    const c2 = sum.d1_combinations[0].per_claim_coverage.find((c) => c.claim_no === 2);
    assert.equal(c1.status, "refuted_by_literature");
    assert.deepEqual(c1.ck_refutable_features, []);
    assert.ok(sum.d1_combinations[0].supplemental_docs.some((d) => d.doc_key === "ZERO_INV"));
    assert.equal(c2.status, "not_refuted");
    assert.deepEqual(c2.unclosed_features, ["2.1"]);

    // Verify finish_library emits x_count / y_count alongside x_list / y_list (scoped to CNTXT).
    const done = handleSearchCoord(db, { action: "finish_library", case_id: caseId, claim_no: 1, database: "CNTXT", stop_reason: "error", preliminary: true, notes: "check counts" });
    assert.equal(done.x_count, 0);
    assert.equal(done.y_count, 1);
    assert.equal(done.y_list.length, 1);
  });

  // >40 non-dominated supplemental groups force greedy fallback and prune redundant zero-contribution docs.
  // Use f.1..f.12 (avoiding .0 suffix which v0.6.0 treats as preamble excluded from Set-Cover).
  const greedyFeats = Array.from({ length: 12 }, (_, i) => ({ feature_id: `f.${i + 1}`, is_inventive_point: 1 }));
  const greedyDocs = [
    { doc_key: "ANCHOR", display_pn: "PA", title: "A", verdict_type: "Y", primary_database: "CNTXT", libraries_hit: ["CNTXT R1"], disclosed_feature_ids: ["f.1"], explicit_count: 1, substantive_count: 0 },
  ];
  // Create 44 non-dominated 2-element pairs covering remaining 11 bits (f.2..f.12).
  let idx = 0;
  for (let i = 2; i <= 11; i += 1) {
    for (let j = i + 1; j <= 12 && idx < 44; j += 1) {
      greedyDocs.push({
        doc_key: `G_${String(idx++).padStart(2, "0")}`,
        display_pn: `PG${idx}`,
        title: `G${idx}`,
        verdict_type: "Y",
        primary_database: "DWPI",
        libraries_hit: ["DWPI R1"],
        disclosed_feature_ids: [`f.${i}`, `f.${j}`],
        explicit_count: 2,
        substantive_count: 0,
      });
    }
  }
  const greedyPkgs = solveD1AnchoredCombinations({
    targetFeatures: greedyFeats,
    evaluationFeatures: greedyFeats,
    primaryFeatureIds: new Set(["f.1"]),
    primaryClaimNo: 1,
    targetClaims: [1],
    perClaimFeatures: new Map([[1, greedyFeats.map((f) => ({ feature_id: f.feature_id, parent_claim_no: null }))]]),
    preSearchCkIds: new Set(),
    postSearchCkMap: new Map(),
    evaluatedDocs: greedyDocs,
    maxD1Candidates: 1,
  });
  assert.equal(greedyPkgs[0].d1.doc_key, "ANCHOR");
  assert.deepEqual(greedyPkgs[0].uncovered_inventive_points, []);
  assert.ok(greedyPkgs[0].supplemental_docs.every((s) => s.net_contributed_inventive_points.length > 0));
});

test("multi-signature compact summary sizing stays bounded (<120 KB) with omitted_d1_doc_keys", () => {
  withTempDb((db) => {
    const caseId = "MULTISIG10";
    const targetClaims = Array.from({ length: 10 }, (_, i) => i + 1);
    const featureDefs = Array.from({ length: 25 }, (_, i) => ({
      feature_id: `1.${i + 1}`,
      claim_no: (i % 10) + 1,
      parent_claim_no: (i % 10) === 0 ? null : 1,
      is_inventive_point: true,
    }));
    const allFids = featureDefs.map((f) => f.feature_id);
    seedCase(db, { caseId, targetClaims, featureDefs });

    const longSummary = "S".repeat(240);
    // 10 distinct D1s x 2 disjoint supplemental partners each (with 240-char summaries/equivalence notes).
    for (let i = 0; i < 10; i += 1) {
      const a = `1.${(i % 5) + 1}`;
      const dk = `D1_${String(i + 1).padStart(2, "0")}`;
      const disclosedIds = [a, `1.${6 + i}`, `1.${16 + i}`];
      insertDoc(db, {
        caseId,
        docKey: dk,
        displayPn: `US2024${String(i + 1).padStart(4, "0")}A1`,
        verdict: "Y",
        database: "ENTXT",
        allFeatureIds: allFids,
        disclosedIds,
        defaultMode: "substantive",
      });
      db.prepare("UPDATE feature_evaluations SET summary = ?, equivalence_note = ? WHERE case_id = ? AND doc_key = ? AND status = 'disclosed'")
        .run(longSummary, longSummary, caseId, dk);
    }

    const compact = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, max_d1_candidates: 10, max_candidate_docs: 0 });
    const bytes = Buffer.byteLength(JSON.stringify(compact), "utf8");
    console.log(`[10-D1 multi-sig compact] bytes=${bytes}`);
    assert.ok(bytes < 120 * 1024, `expected compact JSON < 120 KB, got ${bytes} bytes`);
    assert.equal(compact.d1_combinations.length, 10);
    assert.ok(compact.omitted_d1_doc_keys.length === 0 || compact.selected_documents.length <= 10);
    // Verify top-2 packages are always present in selected_documents.
    const selectedSet = new Set(compact.selected_documents.map((d) => d.doc_key));
    for (const pkg of compact.d1_combinations.slice(0, 2)) {
      assert.ok(selectedSet.has(pkg.d1.doc_key));
      for (const s of pkg.supplemental_docs) assert.ok(selectedSet.has(s.doc_key));
    }
    // Every omitted key really belongs to d1_combinations rank >= 3 and is absent from selected_documents.
    for (const dk of compact.omitted_d1_doc_keys) {
      assert.equal(selectedSet.has(dk), false);
    }
  });
});
