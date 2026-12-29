import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { handleArbiter, handleArbiterCoord } from "../src/arbiter-handlers.mjs";
import { computeBlindRecheckPrompts, selectArbitrationPacks } from "../src/arbiter-packs.mjs";
import { loadArbiterReboundSignals } from "../src/arbiter-state.mjs";
import { isCircularProblemSnippet } from "../src/arbiter-validation.mjs";
import { handleApplication } from "../src/case-handlers.mjs";
import { canRescueUnavailableDoc, createWorkflowConfig, TERM_LEXICON } from "../src/config.mjs";
import { openDatabase, plainRow, plainRows, SCHEMA_VERSION } from "../src/db.mjs";
import { mergeDocClusters } from "../src/doc-clusters.mjs";
import { handleGetReaderBatch, loadShardBatchesSummary } from "../src/reader-batches.mjs";
import { handleReaderCoord } from "../src/reader-handlers.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { evaluateLibraryStop } from "../src/sharding.mjs";
import { handleSummary } from "../src/summary-handlers.mjs";

function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), "pw-arbiter-"));
  const dbPath = join(dir, "workflow.sqlite");
  const db = openDatabase(dbPath);
  try {
    return fn(db, dbPath);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedMultiClaimCase(db, {
  caseId = "ARB_CASE",
  targetClaims = [1, 2],
  applicant = "示例科技有限公司",
  inventor = "张三;李四",
  features = [
    { claim_no: 1, feature_id: "1.0", verbatim_text: "一种温控咖啡杯装置，其特征在于包括：", gist: "温控杯装置", is_inventive_point: false },
    { claim_no: 1, feature_id: "1.1", verbatim_text: "圆形中空壳体结构用于承装液体", gist: "圆形壳体", is_inventive_point: true },
    { claim_no: 1, feature_id: "1.2", verbatim_text: "嵌入杯底的微控制器根据负温度系数探头动态调整加热膜占空比以保持目标饮用温度", gist: "PID控温加热", is_inventive_point: true },
    { claim_no: 2, parent_claim_no: 1, feature_id: "2.0", verbatim_text: "根据权利要求1所述的温控咖啡杯装置", gist: "引用权1", is_inventive_point: false },
    { claim_no: 2, parent_claim_no: 1, feature_id: "2.1", verbatim_text: "杯壁设有磁吸式防烫杯盖用于密封保温", gist: "磁吸防烫盖", is_inventive_point: true },
  ],
} = {}) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO cases (case_id, title, raw_title, applicant, inventor, cutoff_date, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '2025.06.01', 'parsed', ?, ?)
  `).run(caseId, "一种智能温控咖啡杯装置", "一种智能温控咖啡杯装置", applicant, inventor, now, now);
  db.prepare(`
    INSERT INTO case_claims (case_id, claim_no, claim_text)
    VALUES (?, 1, '一种温控咖啡杯装置，其特征在于包括：圆形中空壳体结构用于承装液体；嵌入杯底的微控制器根据负温度系数探头动态调整加热膜占空比以保持目标饮用温度。')
  `).run(caseId);
  if (targetClaims.includes(2)) {
    db.prepare(`
      INSERT INTO case_claims (case_id, claim_no, claim_text)
      VALUES (?, 2, '根据权利要求1所述的温控咖啡杯装置，其特征在于：杯壁设有磁吸式防烫杯盖用于密封保温。')
    `).run(caseId);
  }
  db.prepare(`
    INSERT INTO claim_analyses (
      case_id, claim_no, target_claims_json, technical_field, algorithm_flow,
      technical_problem, inventive_concept, effect_improvements_json, pre_search_ck_json, status, updated_at
    ) VALUES (?, 1, ?, '电加热饮具与智能保温容器', 'NTC采集->MCU运算->PWM驱动加热膜', '饮品降温过快', '闭环恒温加热', '["精确控温"]', '[]', 'completed', ?)
  `).run(caseId, JSON.stringify(targetClaims), now);
  db.prepare(`
    INSERT INTO search_elements (
      case_id, claim_no, element_no, name, source_claims_json, priority,
      ipc_json, cpc_json, keywords_zh_json, keywords_en_json, keyword_units_json
    ) VALUES (?, 1, 1, '恒温加热控制', ?, 'core', '[]', '[]', '[]', '[]', '[]')
  `).run(caseId, JSON.stringify(targetClaims));
  features.forEach((f, idx) => {
    db.prepare(`
      INSERT INTO claim_features (
        case_id, claim_no, feature_id, feature_order, parent_claim_no,
        verbatim_text, gist, is_inventive_point, semantic_spec_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}')
    `).run(caseId, f.claim_no, f.feature_id, idx + 1, f.parent_claim_no ?? null, f.verbatim_text, f.gist, f.is_inventive_point ? 1 : 0);
  });
  return caseId;
}

function insertEvaluatedDoc(db, {
  caseId,
  claimNo = 1,
  docKey,
  displayPn,
  rawPnId = displayPn,
  title = displayPn,
  database = "CNTXT",
  round = 1,
  verdict = "Y",
  allFeatureIds,
  disclosedIds,
  paragraphsByFeature = {},
  fieldProximity = "unknown",
  problemAlignment = "unknown",
  d1Fitness = "unknown",
  combinationBarriers = "",
  simVal = 0.85,
  defaultMode = "explicit",
}) {
  const now = Date.now();
  const disclosedSet = new Set(disclosedIds);
  const missingIds = allFeatureIds.filter((f) => !disclosedSet.has(f));
  db.prepare(`
    INSERT INTO patent_documents (
      case_id, claim_no, doc_key, primary_pn, raw_pn_id, title, status, verdict_type,
      evaluated_database, field_proximity, problem_alignment, d1_fitness, combination_barriers,
      sim_val, disclosed_features_json, missing_features_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'evaluated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    caseId, claimNo, docKey, displayPn, rawPnId, title, verdict, database,
    fieldProximity, problemAlignment, d1Fitness, combinationBarriers,
    simVal, JSON.stringify(disclosedIds), JSON.stringify(missingIds), now, now,
  );
  db.prepare(`
    INSERT INTO document_library_hits (
      case_id, claim_no, doc_key, database, round, shard_index, raw_pn_id, action, sim_val, updated_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, 'evaluated', ?, ?)
  `).run(caseId, claimNo, docKey, database, round, rawPnId, simVal, now);
  for (const fid of allFeatureIds) {
    const isDisc = disclosedSet.has(fid);
    const paras = isDisc ? (paragraphsByFeature[fid] ?? ["[0015]"]) : [];
    db.prepare(`
      INSERT INTO feature_evaluations (
        case_id, claim_no, doc_key, database, feature_id, status, disclosure_mode,
        paragraphs_json, summary, equivalence_note, common_knowledge, gap_note, round, shard_index, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, 1, ?)
    `).run(
      caseId, claimNo, docKey, database, fid,
      isDisc ? "disclosed" : "not_disclosed",
      isDisc ? defaultMode : "",
      JSON.stringify(paras),
      isDisc ? `SECRET_READER_SUMMARY_${docKey}_${fid}` : "",
      isDisc && defaultMode === "substantive" ? `SECRET_EQUIV_${docKey}_${fid}` : "",
      round, now,
    );
  }
}

test("Schema v5 -> v6 migration is idempotent and backfills unavailable_databases_json", () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-v5-v6-"));
  const dbPath = join(dir, "v5.sqlite");
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '5');
    CREATE TABLE cases (
      case_id TEXT PRIMARY KEY, title TEXT NOT NULL, applicant TEXT NOT NULL DEFAULT '',
      inventor TEXT NOT NULL DEFAULT '', filing_date TEXT NOT NULL DEFAULT '',
      priority_date TEXT NOT NULL DEFAULT '', cutoff_date TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'parsed', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE search_elements (
      case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, element_no INTEGER NOT NULL,
      name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', is_core INTEGER NOT NULL DEFAULT 1,
      ipc_json TEXT NOT NULL DEFAULT '[]', cpc_json TEXT NOT NULL DEFAULT '[]',
      keywords_zh_json TEXT NOT NULL DEFAULT '[]', keywords_en_json TEXT NOT NULL DEFAULT '[]',
      unresolved_reason TEXT NOT NULL DEFAULT '', classified_at INTEGER, keywords_at INTEGER,
      keyword_units_json TEXT NOT NULL DEFAULT '[]', source_claims_json TEXT NOT NULL DEFAULT '[]',
      priority TEXT NOT NULL DEFAULT 'core',
      PRIMARY KEY (case_id, claim_no, element_no)
    );
    CREATE TABLE patent_documents (
      case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, doc_key TEXT NOT NULL,
      primary_pn TEXT NOT NULL, raw_pn_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
      an_id_norm TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'reading',
      owner_database TEXT NOT NULL DEFAULT '', owner_round INTEGER NOT NULL DEFAULT 0,
      owner_shard INTEGER NOT NULL DEFAULT 0, owner_batch TEXT NOT NULL DEFAULT '',
      lease_expires_at INTEGER NOT NULL DEFAULT 0, verdict_type TEXT NOT NULL DEFAULT '',
      evaluated_database TEXT NOT NULL DEFAULT '', sim_val REAL,
      disclosed_features_json TEXT NOT NULL DEFAULT '[]', missing_features_json TEXT NOT NULL DEFAULT '[]',
      unavailable_reason TEXT NOT NULL DEFAULT '', irrelevant_reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (case_id, claim_no, doc_key)
    );
    INSERT INTO patent_documents (
      case_id, claim_no, doc_key, primary_pn, status, owner_database, unavailable_reason, created_at, updated_at
    ) VALUES ('C1', 1, 'D_DWPI', 'CN1001A', 'unavailable', 'DWPI', 'FULL_TEXT_UNAVAILABLE', 1, 1);
  `);
  legacy.close();

  const db1 = openDatabase(dbPath);
  try {
    assert.equal(Number(plainRow(db1.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).value), SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 7);
    const row = plainRow(db1.prepare("SELECT unavailable_databases_json, field_proximity, d1_fitness FROM patent_documents WHERE doc_key = 'D_DWPI'").get());
    assert.deepEqual(JSON.parse(row.unavailable_databases_json), ["DWPI"]);
    assert.equal(row.field_proximity, "unknown");
    assert.equal(row.d1_fitness, "unknown");
    const tables = plainRows(db1.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).map((r) => r.name);
    assert.ok(tables.includes("arbitration_packs"));
    assert.ok(tables.includes("arbitration_verdicts"));
  } finally {
    db1.close();
  }

  // Re-open to verify idempotency.
  const db2 = openDatabase(dbPath);
  try {
    const row = plainRow(db2.prepare("SELECT unavailable_databases_json FROM patent_documents WHERE doc_key = 'D_DWPI'").get());
    assert.deepEqual(JSON.parse(row.unavailable_databases_json), ["DWPI"]);
  } finally {
    db2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coffee cup vs fire bucket: doc_profile overrides ASCII doc_key order and labels bitmask overlap honestly", () => {
  withTempDb((db) => {
    const caseId = seedMultiClaimCase(db);
    const allFids = ["1.0", "1.1", "1.2", "2.0", "2.1"];

    // CN101_BUCKET has a smaller ASCII doc_key than US2023_CUP, identical bitmask [1.0, 1.1],
    // but distant field / poor D1 fitness — must NEVER win D1 slot or rep slot over US2023_CUP!
    insertEvaluatedDoc(db, {
      caseId, docKey: "CN101_BUCKET", displayPn: "CN101BUCKET", title: "消防水桶",
      database: "CNTXT", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.0", "1.1"],
      fieldProximity: "distant", problemAlignment: "unrelated", d1Fitness: "poor",
      combinationBarriers: "消防器材领域与智能饮具毫无关系",
    });
    insertEvaluatedDoc(db, {
      caseId, docKey: "US2023_CUP", displayPn: "US2023CUP", title: "智能保温咖啡杯",
      database: "ENTXT", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.0", "1.1"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    insertEvaluatedDoc(db, {
      caseId, docKey: "EP2024_LID", displayPn: "EP2024LID", title: "加热膜及磁吸杯盖组件",
      database: "DWPI", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.2", "2.1"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "moderate",
    });

    const summary = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.equal(summary.scope_semantics.same_coverage_means_bitmask_only, true);
    assert.equal("equivalent_groups" in summary, false);
    const combo = summary.y_combinations[0];
    assert.ok(combo.doc_keys.includes("US2023_CUP"));
    assert.equal(combo.doc_keys.includes("CN101_BUCKET"), false);
    const cupGroup = combo.same_coverage_groups.find((g) => g.includes("US2023CUP"));
    assert.deepEqual(cupGroup, ["US2023CUP", "CN101BUCKET"]);

    // D1 rank 1 selects US2023_CUP (disqualifying distant/poor CN101_BUCKET as primary D1),
    // while exposing CN101_BUCKET transparently in same_coverage_alternative_details.
    const pkg1 = summary.d1_combinations[0];
    assert.equal(pkg1.d1.doc_key, "US2023_CUP");
    assert.equal(pkg1.d1.doc_profile.field_proximity, "same");
    assert.equal(pkg1.d1.doc_profile.d1_fitness, "strong");
    assert.deepEqual(pkg1.d1.same_coverage_alternatives, ["CN101BUCKET"]);
    assert.equal(pkg1.d1.same_coverage_alternatives_total, 1);
    assert.equal(pkg1.d1.same_coverage_alternative_details[0].doc_key, "CN101_BUCKET");
    assert.equal(pkg1.d1.same_coverage_alternative_details[0].field_proximity, "distant");
    assert.equal(pkg1.d1.same_coverage_alternative_details[0].d1_fitness, "poor");

    // prepare_arbitration_packs must NOT waste a pack slot on distant/poor alternative CN101_BUCKET.
    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    assert.equal(prep.packs.every((p) => !p.candidate_doc_keys.includes("CN101_BUCKET")), true);
  });
});

test("tiered cross-library unavailable rescue and mergeDocClusters lease precedence", () => {
  withTempDb((db) => {
    const caseId = seedMultiClaimCase(db, { targetClaims: [1] });
    const now = Date.now();
    // Create search rounds & shards for DWPI and CNTXT.
    for (const [dbName, sid] of [["DWPI", "s-dwpi"], ["CNTXT", "s-cntxt"]]) {
      db.prepare(`
        INSERT INTO search_rounds (
          case_id, claim_no, database, round, query, session_id, total_hits, total_pages,
          shard_count, min_reads_per_shard, recommended_action, created_at
        ) VALUES (?, 1, ?, 1, 'q', ?, 10, 1, 1, 5, 'read', ?)
      `).run(caseId, dbName, sid, now);
      db.prepare(`
        INSERT INTO reader_shards (
          case_id, claim_no, database, round, shard_index, assigned_pages_json, status, updated_at
        ) VALUES (?, 1, ?, 1, 1, '[1]', 'running', ?)
      `).run(caseId, dbName, now);
    }

    // 1. DWPI claims CN20240001A and marks it unavailable (abstract_only tier).
    const dwpiClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN20240001A", title: "测试咖啡杯", sim_val: 0.9 }],
    });
    assert.equal(dwpiClaim.results[0].decision, "CLAIMED");
    const dwpiBatchId = dwpiClaim.reader_batches[0].batch_id;
    const dwpiDocKey = dwpiClaim.results[0].doc_key;
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      batch_id: dwpiBatchId, doc_key: dwpiDocKey, outcome: "unavailable", reason: "FULL_TEXT_UNAVAILABLE",
    });

    // 2. CNTXT (full_text tier) MUST rescue the DWPI-unavailable doc!
    const cntxtClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN20240001A", title: "测试咖啡杯", sim_val: 0.92 }],
    });
    assert.equal(cntxtClaim.results[0].decision, "CLAIMED");
    assert.equal(cntxtClaim.results[0].rescued_from_unavailable, true);
    assert.deepEqual(cntxtClaim.results[0].prior_unavailable_databases, ["DWPI"]);
    const cntxtBatchId = cntxtClaim.reader_batches[0].batch_id;
    const batch = handleGetReaderBatch(db, {
      caseId, claimNo: 1, database: "CNTXT", round: 1, shardIndex: 1, batchId: cntxtBatchId,
      leaseTtlMs: 60_000, now: Date.now(),
    });
    assert.equal(batch.pending_docs.length, 1);

    // Evaluate it in CNTXT with doc_profile -> disappears from manual_attention.unavailable_documents!
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: cntxtBatchId, doc_key: dwpiDocKey, outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "温控杯装置" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0005]"], summary: "圆形中空壳体" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    });
    const sum = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.equal(sum.manual_attention.unavailable_documents_total, 0);
    assert.equal(sum.selected_documents[0].doc_profile.d1_fitness, "strong");

    // 3. mergeDocClusters: live full_text 'reading' lease MUST outrank abstract_only 'unavailable'.
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, status, owner_database, owner_round, owner_shard,
        owner_batch, lease_expires_at, unavailable_databases_json, created_at, updated_at
      ) VALUES (?, 1, 'D_ABS_UNAVAIL', 'EP9999A1', 'unavailable', 'DWPI', 1, 1, '', 0, '["DWPI"]', ?, ?)
    `).run(caseId, now, now);
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, status, owner_database, owner_round, owner_shard,
        owner_batch, lease_expires_at, field_proximity, d1_fitness, created_at, updated_at
      ) VALUES (?, 1, 'D_FT_READING', 'EP9999B1', 'reading', 'CNTXT', 1, 1, 'R1-S1-B1', ?, 'same', 'strong', ?, ?)
    `).run(caseId, now + 60_000, now, now);
    const merged = mergeDocClusters(db, caseId, claimNoOrOne(), ["D_ABS_UNAVAIL", "D_FT_READING"], now);
    assert.equal(merged.doc_key, "D_FT_READING");
    const surviving = plainRow(db.prepare("SELECT status, owner_database, unavailable_databases_json, field_proximity, d1_fitness FROM patent_documents WHERE doc_key = ?").get(merged.doc_key));
    assert.equal(surviving.status, "reading");
    assert.equal(surviving.owner_database, "CNTXT");
    assert.deepEqual(JSON.parse(surviving.unavailable_databases_json), ["DWPI"]);
    assert.equal(surviving.field_proximity, "same");
    assert.equal(surviving.d1_fitness, "strong");
  });
});

function claimNoOrOne() { return 1; }

test("non-inventive requires_search stays in active gaps and anti-mosaic stop gate blocks premature early stop", () => {
  // Anti-mosaic unit matrix on evaluateLibraryStop
  const earlyMosaic = evaluateLibraryStop({
    cumulativeFullTextRead: 35, effectiveReviewed: 35,
    currentRound: 2, maxRounds: 6, xDocsCount: 0, yDocsCount: 4, valuableDocsCount: 4,
    inventiveGapsCount: 0, activeGapsCount: 0, bestYComboCardinality: 4, hasQualifiedD1: true,
    allShardsExhausted: true, shardsComplete: true,
  });
  assert.equal(earlyMosaic.should_stop, false);

  const poorD1Stop = evaluateLibraryStop({
    cumulativeFullTextRead: 35, effectiveReviewed: 35,
    currentRound: 3, maxRounds: 6, xDocsCount: 0, yDocsCount: 2, valuableDocsCount: 2,
    inventiveGapsCount: 0, activeGapsCount: 0, bestYComboCardinality: 2, hasQualifiedD1: false,
    allShardsExhausted: true, shardsComplete: true,
  });
  assert.equal(poorD1Stop.should_stop, false);

  const cohesiveStop = evaluateLibraryStop({
    cumulativeFullTextRead: 35, effectiveReviewed: 35,
    currentRound: 2, maxRounds: 6, xDocsCount: 0, yDocsCount: 2, valuableDocsCount: 2,
    inventiveGapsCount: 0, activeGapsCount: 0, bestYComboCardinality: 2, hasQualifiedD1: true,
    allShardsExhausted: true, shardsComplete: true,
  });
  assert.equal(cohesiveStop.should_stop, true);
  assert.equal(cohesiveStop.stop_reason, "library_done");

  // Round 4 allows k=3 (still blocks k=4).
  const round4k3 = evaluateLibraryStop({
    cumulativeFullTextRead: 35, effectiveReviewed: 35,
    currentRound: 4, maxRounds: 6, xDocsCount: 0, yDocsCount: 3, valuableDocsCount: 3,
    inventiveGapsCount: 0, activeGapsCount: 0, bestYComboCardinality: 3, hasQualifiedD1: true,
    allShardsExhausted: true, shardsComplete: true,
  });
  assert.equal(round4k3.should_stop, true);

  // Non-inventive requires_search stays in independent_gaps / unclosed_non_inventive_features.
  withTempDb((db) => {
    const caseId = seedMultiClaimCase(db, {
      targetClaims: [1],
      features: [
        { claim_no: 1, feature_id: "1.0", verbatim_text: "装置", gist: "装置", is_inventive_point: false },
        { claim_no: 1, feature_id: "1.1", verbatim_text: "核心特征", gist: "核心", is_inventive_point: true },
        { claim_no: 1, feature_id: "1.2", verbatim_text: "辅助特征", gist: "辅助", is_inventive_point: false },
      ],
    });
    const now = Date.now();
    db.prepare(`
      INSERT INTO feature_ck_assessments (
        case_id, claim_no, feature_id, stage, verdict, technical_problem, rationale, supporting_docs_json, updated_at
      ) VALUES (?, 1, '1.2', 'post_search', 'requires_search', '防漏电隔离', '不可轻率视作公知', '[]', ?)
    `).run(caseId, now);
    insertEvaluatedDoc(db, {
      caseId, docKey: "Y1", displayPn: "CN100Y1", verdict: "Y",
      allFeatureIds: ["1.0", "1.1", "1.2"], disclosedIds: ["1.0", "1.1"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    const sum = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.deepEqual(sum.unclosed_non_inventive_features, ["1.2"]);
    assert.ok(sum.independent_gaps.includes("1.2"));
  });
});

test("pw_arbiter blind lifecycle: zero-spoiler Phase-2 recheck, anti-circularity, x_verify downgrade, and all_disqualified rebound", () => {
  withTempDb((db) => {
    const caseId = seedMultiClaimCase(db);
    const allFids = ["1.0", "1.1", "1.2", "2.0", "2.1"];

    // False X (reader over-claimed 2.1 at [0318]) + qualified Y pair (D1=US_CUP, D2=EP_LID).
    insertEvaluatedDoc(db, {
      caseId, docKey: "CN_FALSE_X", displayPn: "CN20249999A", title: "涉嫌虚报X对比文件",
      database: "CNTXT", verdict: "X", allFeatureIds: allFids, disclosedIds: allFids,
      paragraphsByFeature: { "2.1": ["[0318]"] },
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    insertEvaluatedDoc(db, {
      caseId, docKey: "US_CUP", displayPn: "US20231111A1", title: "智能保温杯D1",
      database: "ENTXT", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.0", "1.1", "1.2"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    insertEvaluatedDoc(db, {
      caseId, docKey: "EP_LID", displayPn: "EP20242222A1", title: "磁吸防烫杯盖D2",
      database: "DWPI", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["2.0", "2.1"],
      paragraphsByFeature: { "2.1": ["[0042]"] },
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "moderate",
    });

    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    assert.equal(prep.status, "prepared");
    assert.ok(prep.packs.length >= 2);
    const xPack = prep.packs.find((p) => p.pack_type === "x_verify");
    const yPack = prep.packs.find((p) => p.pack_type === "y_combo");
    assert.ok(xPack && yPack);

    // Blind brief MUST strip reader summaries, verdicts, equivalence_notes, titles, and doc_profile!
    const brief = handleArbiter(db, { action: "get_arbitration_brief", case_id: caseId, claim_no: 1, pack_id: yPack.pack_id });
    const briefJson = JSON.stringify(brief);
    assert.equal(briefJson.includes("SECRET_READER_SUMMARY"), false);
    assert.equal(briefJson.includes("verdict_type"), false);
    assert.equal(briefJson.includes("doc_profile"), false);
    assert.deepEqual(brief.candidate_documents.map((d) => d.label), ["DocA", "DocB"]);

    // Phase 1 on x_verify marks 2.1 not_disclosed without inspecting [0318] -> zero-spoiler recheck_required!
    const xP1 = handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: xPack.pack_id, phase: 1,
      final_verdict: "disqualified", confidence_score: 90,
      disqualification_code: "false_disclosure_in_reader",
      rebound_search_direction: "需重新检索带磁吸防烫杯盖的智能温控杯现有技术",
      verified_features: [
        { doc_key: "CN_FALSE_X", feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "温控杯装置" },
        { doc_key: "CN_FALSE_X", feature_id: "1.1", status: "disclosed", paragraphs: ["[0010]"], evidence_quote_summary: "圆形中空壳体" },
        { doc_key: "CN_FALSE_X", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "PID控制加热膜" },
        { doc_key: "CN_FALSE_X", feature_id: "2.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "引用权1" },
        { doc_key: "CN_FALSE_X", feature_id: "2.1", status: "not_disclosed" },
      ],
    });
    assert.equal(xP1.status, "recheck_required");
    assert.equal(xP1.next_phase, 2);
    assert.deepEqual(xP1.recheck_prompts, [{
      doc_key: "CN_FALSE_X", display_pn: "CN20249999A", feature_id: "2.1", check_paragraphs: ["[0318]"],
    }]);
    // Zero-spoiler check: recheck_prompts must contain ONLY coordinate fields.
    assert.equal(JSON.stringify(xP1.recheck_prompts).includes("SECRET_READER_SUMMARY"), false);

    // Phase 2 without rejection_note fails RECHECK_NOTE_REQUIRED.
    assert.throws(() => handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: xPack.pack_id, phase: 2,
      final_verdict: "disqualified", confidence_score: 92,
      disqualification_code: "false_disclosure_in_reader",
      rebound_search_direction: "需重新检索带磁吸防烫杯盖的智能温控杯现有技术",
      verified_features: [
        { doc_key: "CN_FALSE_X", feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "温控杯装置" },
        { doc_key: "CN_FALSE_X", feature_id: "1.1", status: "disclosed", paragraphs: ["[0010]"], evidence_quote_summary: "圆形中空壳体" },
        { doc_key: "CN_FALSE_X", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "PID控制加热膜" },
        { doc_key: "CN_FALSE_X", feature_id: "2.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "引用权1" },
        { doc_key: "CN_FALSE_X", feature_id: "2.1", status: "not_disclosed" },
      ],
    }), (err) => err.code === "INVALID_ARBITRATION" && err.violations.some((v) => v.rule === "RECHECK_NOTE_REQUIRED"));

    // Phase 2 WITH reasoned rejection_note succeeds.
    const xP2 = handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: xPack.pack_id, phase: 2,
      final_verdict: "disqualified", confidence_score: 92,
      disqualification_code: "false_disclosure_in_reader",
      rebound_search_direction: "需补检磁吸式防烫杯盖与恒温杯结合的文献",
      verified_features: [
        { doc_key: "CN_FALSE_X", feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "温控杯装置" },
        { doc_key: "CN_FALSE_X", feature_id: "1.1", status: "disclosed", paragraphs: ["[0010]"], evidence_quote_summary: "圆形中空壳体" },
        { doc_key: "CN_FALSE_X", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "PID控制加热膜" },
        { doc_key: "CN_FALSE_X", feature_id: "2.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "引用权1" },
        { doc_key: "CN_FALSE_X", feature_id: "2.1", status: "not_disclosed", rejection_note: "[0318]仅记载普通卡扣式塑料盖，未公开磁吸密封防烫结构" },
      ],
    });
    assert.equal(xP2.status, "completed");

    // Anti-circularity check rejects copying distinguishing feature verbatim into objective_technical_problem.
    assert.throws(() => handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: yPack.pack_id, phase: 1,
      final_verdict: "qualified_y", confidence_score: 88,
      confirmed_d1_doc_key: "US_CUP", confirmed_supp_doc_keys: ["EP_LID"],
      d1_qualification_note: "US20231111A1与本申请同属智能温控咖啡杯领域，公开了完整主体壳体与PID加热架构。",
      distinguishing_features: ["2.1"],
      objective_technical_problem: "如何在杯壁设有磁吸式防烫杯盖用于密封保温以减少热量散失",
      combination_motivation: "EP20242222A1公开了在饮具杯壁采用磁吸式防烫杯盖密封保温，所起作用与本申请完全相同，存在明确结合启示。",
      compatibility_and_teaching_away: "两者杯口结构兼容，无反向教导或互斥工艺约束。",
      unexpected_effect_assessment: "未产生超出各自原有保温效果叠加之外的预料不到的技术效果。",
      verified_features: [
        { doc_key: "US_CUP", feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "温控杯" },
        { doc_key: "US_CUP", feature_id: "1.1", status: "disclosed", paragraphs: ["[0008]"], evidence_quote_summary: "圆形壳体" },
        { doc_key: "US_CUP", feature_id: "1.2", status: "disclosed", paragraphs: ["[0012]"], evidence_quote_summary: "PID加热" },
        { doc_key: "EP_LID", feature_id: "2.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "饮具装置" },
        { doc_key: "EP_LID", feature_id: "2.1", status: "disclosed", paragraphs: ["[0042]"], evidence_quote_summary: "磁吸式防烫杯盖密封保温" },
      ],
    }), (err) => err.code === "INVALID_ARBITRATION" && err.violations.some((v) => v.rule === "CIRCULAR_TECHNICAL_PROBLEM"));

    // Qualified Y passes and becomes winning_verdict; residual_ck is empty here, and effective_verdict reconciles!
    const yOk = handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: yPack.pack_id, phase: 1,
      final_verdict: "qualified_y", confidence_score: 88,
      confirmed_d1_doc_key: "US_CUP", confirmed_supp_doc_keys: ["EP_LID"],
      d1_qualification_note: "US20231111A1与本申请同属智能温控咖啡杯领域，公开了完整主体壳体与PID加热架构。",
      distinguishing_features: ["2.1"],
      objective_technical_problem: "如何进一步减少饮品向杯口上方的散热损失并提升握持防烫安全性。",
      combination_motivation: "EP20242222A1在相同饮具领域公开了磁吸式防烫杯盖，所起密封保温与防烫作用与本申请完全相同，结合启示明确。",
      compatibility_and_teaching_away: "两者杯口结构与材质兼容，无反向教导或电路干涉问题。",
      unexpected_effect_assessment: "未产生超出各自保温与控温功能常规叠加之外的预料不到的技术效果。",
      verified_features: [
        { doc_key: "US_CUP", feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "温控杯" },
        { doc_key: "US_CUP", feature_id: "1.1", status: "disclosed", paragraphs: ["[0008]"], evidence_quote_summary: "圆形壳体" },
        { doc_key: "US_CUP", feature_id: "1.2", status: "disclosed", paragraphs: ["[0012]"], evidence_quote_summary: "PID加热" },
        { doc_key: "EP_LID", feature_id: "2.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "饮具装置" },
        { doc_key: "EP_LID", feature_id: "2.1", status: "disclosed", paragraphs: ["[0042]"], evidence_quote_summary: "磁吸式防烫杯盖密封保温" },
      ],
    });
    assert.equal(yOk.status, "completed");
    assert.equal(yOk.winning_pack_id, yPack.pack_id);

    const sumPartial = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.equal(sumPartial.arbitration.winning_verdict.pack_id, yPack.pack_id);
    assert.equal(sumPartial.arbitration.winning_verdict.final_verdict, "qualified_y");
    assert.deepEqual(sumPartial.arbitration.disqualified_x_doc_keys, ["CN_FALSE_X"]);
    assert.equal(sumPartial.effective_verdict.arbitration_verified, true);
    assert.equal(sumPartial.effective_verdict.all_target_claims_refuted, true);
    const remainingPacks = prep.packs.filter((p) => p.pack_id !== xPack.pack_id && p.pack_id !== yPack.pack_id);
    if (remainingPacks.length > 0) {
      assert.equal(sumPartial.arbitration.status, "qualified_partial");
      assert.equal(sumPartial.effective_verdict.arbitration_partial, true);
      for (const rem of remainingPacks) {
        const remVerified = rem.candidate_doc_keys.flatMap((dk) =>
          allFids.map((fid) => ({
            doc_key: dk,
            feature_id: fid,
            status: "not_disclosed",
            rejection_note: "已核实[0015][0042][0318]该递延组合依赖已否决假X文献，不予采信",
          })),
        );
        handleArbiter(db, {
          action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: rem.pack_id, phase: 1,
          final_verdict: "disqualified", confidence_score: 85,
          disqualification_code: "false_disclosure_in_reader",
          rebound_search_direction: "该递延组合依赖已否决的假X文献，不予采信。",
          verified_features: remVerified,
        });
      }
    }
    const status = handleSummary(db, { action: "get_workflow_status", case_id: caseId, claim_no: 1 });
    assert.equal(status.stages.arbitration.status, "qualified");
    assert.equal(status.stages.arbitration.done, true);
    assert.equal(status.stages.arbitration.winning_pack_id, yPack.pack_id);
  });

  // Separate case: all_disqualified forces effective_verdict.all_target_claims_refuted = false + opens arbiter_exposed_gaps!
  withTempDb((db) => {
    const caseId = seedMultiClaimCase(db, { caseId: "ARB_REBOUND", targetClaims: [1] });
    const allFids = ["1.0", "1.1", "1.2"];
    insertEvaluatedDoc(db, {
      caseId, docKey: "BAD_D1", displayPn: "CN20240009A", title: "无关领域文献",
      database: "CNTXT", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.0", "1.1"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "moderate",
    });
    insertEvaluatedDoc(db, {
      caseId, docKey: "BAD_D2", displayPn: "CN20240010A", title: "作用相反文献",
      database: "CNTXT", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.2"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "moderate",
    });
    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    assert.equal(prep.packs.length, 1);
    const p1 = prep.packs[0];
    handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: p1.pack_id, phase: 1,
      final_verdict: "disqualified", confidence_score: 95,
      disqualification_code: "teaching_away_or_incompatible",
      rebound_search_direction: "应转向检索恒温杯加热控制与外壳散热绝缘结合方案",
      distinguishing_features: ["1.2"],
      verified_features: [
        { doc_key: "BAD_D1", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "杯体" },
        { doc_key: "BAD_D1", feature_id: "1.1", status: "disclosed", paragraphs: ["[0004]"], evidence_quote_summary: "圆形中空壳体" },
        { doc_key: "BAD_D2", feature_id: "1.2", status: "not_disclosed", rejection_note: "[0015]采用散热降温策略，存在反向教导" },
      ],
    });
    const sum = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.equal(sum.arbitration.all_disqualified, true);
    assert.equal(sum.arbitration.rebound_recommendation.should_rebound, true);
    assert.deepEqual(sum.arbitration.rebound_recommendation.arbiter_exposed_gaps, ["1.2"]);
    assert.equal(sum.effective_verdict.all_target_claims_refuted, false);
    assert.equal(sum.effective_verdict.disqualified_by_arbiter, true);

    // Search context surfaces arbiter_rebound signals for the 1-cycle rebound searcher.
    const ctx = handleSearchCoord(db, { action: "get_search_context", case_id: caseId, claim_no: 1, database: "CNTXT" });
    assert.equal(ctx.arbiter_rebound.all_disqualified, true);
    assert.deepEqual(ctx.arbiter_rebound.arbiter_exposed_gaps, ["1.2"]);
    assert.equal(ctx.applicant, "示例科技有限公司");
    assert.deepEqual(ctx.applicant_tokens, ["示例科技有限公司"]);
    assert.deepEqual(ctx.inventor_tokens, ["张三", "李四"]);

    // Adding a new doc in the rebound cycle updates pool_digest -> prepares Generation 2 cleanly!
    insertEvaluatedDoc(db, {
      caseId, docKey: "GEN2_D2", displayPn: "US20250001A1", title: "新检出恒温加热控制文献",
      database: "ENTXT", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.2"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    const gen2 = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    assert.equal(gen2.generation, 2);
    assert.equal(gen2.status, "prepared");
  });
});

test("TERM_LEXICON immutability, createWorkflowConfig non-mutation, and ENTXTC/CTTXT rescue routing", () => {
  assert.throws(() => TERM_LEXICON.mixedCaseTechAllowlist.add("foo"), TypeError);
  assert.throws(() => TERM_LEXICON.mixedCaseTechAllowlist.delete("wifi"), TypeError);
  assert.throws(() => TERM_LEXICON.mixedCaseTechAllowlist.clear(), TypeError);
  assert.equal(TERM_LEXICON.mixedCaseTechAllowlist.has("wifi"), true);

  const callerOverrides = { summary: { compactTextCap: 120 } };
  const derived = createWorkflowConfig(callerOverrides);
  assert.equal(derived.summary.compactTextCap, 120);
  assert.equal(Object.isFrozen(callerOverrides), false);
  callerOverrides.summary.compactTextCap = 999;
  assert.equal(derived.summary.compactTextCap, 120);

  // CTTXT canonicalizes to CNTXT; ENTXTC rescues non-CN docs after ENTXT failure.
  assert.equal(
    canRescueUnavailableDoc({ doc: { primary_pn: "CN2024001A", owner_database: "CTTXT" }, incomingDatabase: "CNTXT", unavailableDbs: ["CTTXT"] }),
    false,
  );
  assert.equal(
    canRescueUnavailableDoc({ doc: { primary_pn: "US2024001A1" }, incomingDatabase: "ENTXTC", unavailableDbs: ["ENTXT"] }),
    true,
  );
  assert.equal(
    canRescueUnavailableDoc({ doc: { primary_pn: "CN2024001A" }, incomingDatabase: "ENTXTC", unavailableDbs: ["CNTXT"] }),
    false,
  );
});

test("mergeDocClusters 3-row transitive ranking and DWPI orphan reclaim loop guard", () => {
  withTempDb((db) => {
    const caseId = seedMultiClaimCase(db, { targetClaims: [1] });
    const now = Date.now();
    // Insert 3 cluster rows: live FT reading (rank 2), DWPI unavailable (rank 1), CNTXT unavailable (rank 3).
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, status, owner_database, owner_round, owner_shard,
        lease_expires_at, unavailable_databases_json, created_at, updated_at
      ) VALUES (?, 1, 'D_FT_READ', 'EP5001A1', 'reading', 'CNTXT', 1, 1, ?, '[]', ?, ?)
    `).run(caseId, now + 60_000, now - 10, now);
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, status, owner_database, owner_round, owner_shard,
        lease_expires_at, unavailable_databases_json, created_at, updated_at
      ) VALUES (?, 1, 'D_DWPI_UNAVAIL', 'EP5001B1', 'unavailable', 'DWPI', 1, 1, 0, '["DWPI"]', ?, ?)
    `).run(caseId, now - 20, now);
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, status, owner_database, owner_round, owner_shard,
        lease_expires_at, unavailable_databases_json, created_at, updated_at
      ) VALUES (?, 1, 'D_CNTXT_UNAVAIL', 'EP5001C1', 'unavailable', 'CTTXT', 1, 1, 0, '[]', ?, ?)
    `).run(caseId, now - 30, now);
    const merged = mergeDocClusters(db, caseId, 1, ["D_FT_READ", "D_DWPI_UNAVAIL", "D_CNTXT_UNAVAIL"], now);
    assert.equal(merged.doc_key, "D_CNTXT_UNAVAIL");
    assert.deepEqual(JSON.parse(merged.unavailable_databases_json).sort(), ["CNTXT", "DWPI"]);

    // Legacy empty-DB unavailable also outranks live FT reading and DWPI unavailable.
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, status, owner_database, lease_expires_at, unavailable_databases_json, created_at, updated_at
      ) VALUES (?, 1, 'D_LEGACY_EMPTY', 'US8001A1', 'unavailable', '', 0, '[]', ?, ?)
    `).run(caseId, now, now);
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, status, owner_database, lease_expires_at, unavailable_databases_json, created_at, updated_at
      ) VALUES (?, 1, 'D_LIVE_FT2', 'US8001B1', 'reading', 'ENTXT', ?, '[]', ?, ?)
    `).run(caseId, now + 60_000, now, now);
    const merged2 = mergeDocClusters(db, caseId, 1, ["D_LIVE_FT2", "D_LEGACY_EMPTY"], now);
    assert.equal(merged2.doc_key, "D_LEGACY_EMPTY");

    // Re-claim loop guard: orphaned rescued reading doc with unavailable_databases_json=["DWPI"] cannot be reclaimed by DWPI.
    for (const [dbName, sid] of [["DWPI", "sd"], ["CNTXT", "sc"]]) {
      db.prepare(`
        INSERT INTO search_rounds (
          case_id, claim_no, database, round, query, session_id, total_hits, total_pages,
          shard_count, min_reads_per_shard, recommended_action, created_at
        ) VALUES (?, 1, ?, 1, 'q', ?, 10, 1, 1, 5, 'read', ?)
      `).run(caseId, dbName, sid, now);
      db.prepare(`
        INSERT INTO reader_shards (
          case_id, claim_no, database, round, shard_index, assigned_pages_json, status, updated_at
        ) VALUES (?, 1, ?, 1, 1, '[1]', 'running', ?)
      `).run(caseId, dbName, now);
    }
    const dwpiC = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN20248888A", title: "循环保护测试", sim_val: 0.9 }],
    });
    const orphanKey = dwpiC.results[0].doc_key;
    const dwpiBatch = dwpiC.reader_batches[0].batch_id;
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      batch_id: dwpiBatch, doc_key: orphanKey, outcome: "unavailable", reason: "FULL_TEXT_UNAVAILABLE",
    });
    // loadShardBatchesSummary counts rescuable unavailable for CNTXT but NOT for DWPI.
    db.prepare(`
      INSERT INTO reader_batches (
        case_id, claim_no, database, round, shard_index, batch_index, batch_id, docs_json, status, created_at, updated_at
      ) VALUES (?, 1, 'CNTXT', 1, 1, 1, 'R1-S1-B1', ?, 'pending', ?, ?)
    `).run(caseId, JSON.stringify([{ doc_key: orphanKey, pn_id: "CN20248888A" }]), now, now);
    assert.equal(loadShardBatchesSummary(db, caseId, 1, "CNTXT", 1, 1)[0].pending_count, 1);

    // Rescue in CNTXT, then orphan the reading row with lease_expires_at = 0 and owner_database = ''.
    db.prepare(`
      UPDATE patent_documents
      SET status = 'reading', owner_database = '', owner_round = 0, owner_shard = 0, owner_batch = '', lease_expires_at = 0
      WHERE case_id = ? AND claim_no = 1 AND doc_key = ?
    `).run(caseId, orphanKey);
    const dwpiRetry = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN20248888A", title: "循环保护测试", sim_val: 0.9 }],
    });
    assert.equal(dwpiRetry.results[0].decision, "SKIP_UNAVAILABLE");

    // Same block in handleGetReaderBatch when DWPI has an open batch referencing the orphaned rescued doc.
    db.prepare("UPDATE reader_batches SET status = 'pending' WHERE case_id = ? AND claim_no = 1 AND database = 'DWPI' AND batch_id = ?")
      .run(caseId, dwpiBatch);
    const batchRes = handleGetReaderBatch(db, {
      caseId, claimNo: 1, database: "DWPI", round: 1, shardIndex: 1, batchId: dwpiBatch,
      leaseTtlMs: 60_000, now: Date.now(),
    });
    assert.equal(batchRes.pending_docs.length, 0);
    assert.equal(batchRes.skipped_docs[0].skip_reason, "SKIP_UNAVAILABLE");
  });
});

test("arbiter state guards, stale CK cleanup, y vs y_with_ck ranking, recheck boundary regex, and redirects", () => {
  withTempDb((db) => {
    const caseId = seedMultiClaimCase(db);
    const allFids = ["1.0", "1.1", "1.2", "2.0", "2.1"];

    // Add a redirected alias doc merged into US_CUP.
    insertEvaluatedDoc(db, {
      caseId, docKey: "US_CUP", displayPn: "US20231111A1", title: "智能保温杯D1",
      database: "ENTXT", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.0", "1.1", "1.2"],
      paragraphsByFeature: { "1.2": ["[0015]"] },
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    insertEvaluatedDoc(db, {
      caseId, docKey: "EP_LID", displayPn: "EP20242222A1", title: "磁吸防烫杯盖D2",
      database: "DWPI", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["2.0", "2.1"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "moderate",
    });
    insertEvaluatedDoc(db, {
      caseId, docKey: "ALT_CUP", displayPn: "JP20243333A", title: "另一保温杯D1",
      database: "ENTXTC", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.0", "1.1"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "moderate",
    });

    // Bare "0015" boundary check: "20200015" and "[00150]" must NOT suppress recheck for "[0015]".
    const recheckMiss = computeBlindRecheckPrompts({
      db, caseId, claimNo: 1,
      candidateDocKeys: ["US_CUP"],
      verifiedFeatures: [
        { doc_key: "US_CUP", feature_id: "1.0", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "温控杯" },
        { doc_key: "US_CUP", feature_id: "1.1", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "壳体" },
        {
          doc_key: "US_CUP", feature_id: "1.2", status: "not_disclosed",
          rejection_note: "公开号20200015及段[00150]均未涉及PID加热",
        },
      ],
      activeFeatureIdSet: new Set(allFids),
      docDisplayPnMap: new Map([["US_CUP", "US20231111A1"]]),
    });
    assert.equal(recheckMiss.length, 1);
    assert.deepEqual(recheckMiss[0].check_paragraphs, ["[0015]"]);

    // Prepare 2 packs.
    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1, max_packs: 2 });
    assert.equal(prep.packs.length, 2);
    const p1 = prep.packs[0];
    const p2 = prep.packs[1];

    // Direct phase=2 on pending pack must fail PACK_STATE_INVALID.
    assert.throws(() => handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: p1.pack_id, phase: 2,
      final_verdict: "disqualified", confidence_score: 50,
      disqualification_code: "unbridgeable_feature_gap",
      rebound_search_direction: "直接跳入二阶段必须被拒绝并保持待审状态",
      verified_features: [{ doc_key: p1.candidate_doc_keys[0], feature_id: "1.0", status: "not_disclosed", rejection_note: "test" }],
    }), (err) => err.code === "PACK_STATE_INVALID");

    // Pre-seed a stale [Arbiter-verified row to prove settlement cleans it up.
    db.prepare(`
      INSERT INTO feature_ck_assessments (
        case_id, claim_no, feature_id, stage, verdict, technical_problem, rationale, supporting_docs_json, updated_at
      ) VALUES (?, 1, '1.2', 'post_search', 'ck_refutable', '旧问题', '[Arbiter-verified D1: STALE] 旧公知结论', '["STALE"]', ?)
    `).run(caseId, Date.now());

    // Redirect US_CUP_OLD -> US_CUP inside pack candidate list and verify pw_arbiter follows doc_key_redirects!
    db.prepare(`
      INSERT INTO doc_key_redirects (case_id, claim_no, old_doc_key, new_doc_key) VALUES (?, 1, 'US_CUP_OLD', 'US_CUP')
    `).run(caseId);
    db.prepare(`
      UPDATE arbitration_packs SET candidate_doc_keys_json = ? WHERE case_id = ? AND claim_no = ? AND pack_id = ?
    `).run(JSON.stringify(["US_CUP_OLD", "EP_LID"]), caseId, 1, p1.pack_id);
    const brief = handleArbiter(db, { action: "get_arbitration_brief", case_id: caseId, claim_no: 1, pack_id: p1.pack_id });
    assert.ok(brief.candidate_documents.some((d) => d.doc_key === "US_CUP"));

    // Submit p2 FIRST as partial qualified_y_with_ck (claim 2 not refuted) — stale CK row MUST NOT be synced yet (qualified_partial).
    const p2DocA = p2.candidate_doc_keys[0];
    const p2DocB = p2.candidate_doc_keys[1] ?? null;
    if (p2DocB) {
      handleArbiter(db, {
        action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: p2.pack_id, phase: 1,
        final_verdict: "qualified_y_with_ck", confidence_score: 99,
        confirmed_d1_doc_key: p2DocA, confirmed_supp_doc_keys: [],
        d1_qualification_note: "技术领域相同且公开部分壳体与控制框架结构。",
        distinguishing_features: ["1.2"],
        objective_technical_problem: "如何稳定维持目标饮用温度并减少波动幅度。",
        combination_motivation: "利用常规负温度系数传感器进行反馈调节属于本领域常用技术手段。",
        compatibility_and_teaching_away: "与既有加热膜和供电结构完全兼容，无反向教导。",
        unexpected_effect_assessment: "未产生超出常规闭环控温之外的预料不到的技术效果。",
        verified_features: [
          { doc_key: p2DocA, feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "温控杯" },
          { doc_key: p2DocA, feature_id: "1.1", status: "disclosed", paragraphs: ["[0008]"], evidence_quote_summary: "圆形壳体" },
          { doc_key: p2DocA, feature_id: "1.2", status: "not_disclosed", rejection_note: "[0015]未公开NTC与PWM闭环细节" },
          ...p2.candidate_doc_keys.slice(1).flatMap((dk) =>
            allFids.map((fid) => ({
              doc_key: dk,
              feature_id: fid,
              status: "not_disclosed",
              rejection_note: "[0015]不采信该补强路径",
            })),
          ),
        ],
        residual_ck: [{
          feature_id: "1.2", verdict: "ck_refutable",
          technical_problem: "如何维持液体恒温", rationale: "常规闭环控温方案",
        }],
      });
    }
    const midCk = plainRows(db.prepare("SELECT feature_id, rationale FROM feature_ck_assessments WHERE case_id = ? AND claim_no = 1 AND stage = 'post_search'").all(caseId));
    assert.equal(midCk.length, 1);
    assert.ok(midCk[0].rationale.includes("STALE"));

    // Reject qualified_y with 0 supplemental docs.
    assert.throws(() => handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: p1.pack_id, phase: 1,
      final_verdict: "qualified_y", confidence_score: 85,
      confirmed_d1_doc_key: "US_CUP", confirmed_supp_doc_keys: [],
      d1_qualification_note: "技术领域相同且公开完整主体壳体与PID加热架构。",
      distinguishing_features: ["2.1"],
      objective_technical_problem: "如何减少杯口散热并增强握持防烫安全性。",
      combination_motivation: "磁吸式防烫杯盖用于密封保温的作用与本申请一致，结合启示明确。",
      compatibility_and_teaching_away: "两者杯口尺寸兼容，不存在反向教导。",
      unexpected_effect_assessment: "未产生超出常规叠加之外的预料不到的技术效果。",
      verified_features: [
        { doc_key: "US_CUP", feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "温控杯" },
        { doc_key: "US_CUP", feature_id: "1.1", status: "disclosed", paragraphs: ["[0008]"], evidence_quote_summary: "圆形壳体" },
        { doc_key: "US_CUP", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "PID加热" },
      ],
    }), (err) => err.code === "INVALID_ARBITRATION" && err.violations.some((v) => v.rule === "INVALID_Y_VERDICT"));

    // Complete p1 as full qualified_y (all_target_claims_refuted = true) -> beats p2 even with lower confidence!
    // Also clears stale [Arbiter-verified row since winning p1 has empty residual_ck.
    const p1Done = handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: p1.pack_id, phase: 1,
      final_verdict: "qualified_y", confidence_score: 80,
      confirmed_d1_doc_key: "US_CUP_OLD", confirmed_supp_doc_keys: ["EP_LID"],
      d1_qualification_note: "US20231111A1与本申请同属智能温控咖啡杯领域，公开了完整主体壳体与PID加热架构。",
      distinguishing_features: ["2.1"],
      objective_technical_problem: "如何进一步减少饮品向杯口上方的散热损失并提升握持防烫安全性。",
      combination_motivation: "EP20242222A1在相同饮具领域公开了磁吸式防烫杯盖，所起密封保温作用与本申请完全相同。",
      compatibility_and_teaching_away: "两者杯口结构与材质兼容，无反向教导或电路干涉问题。",
      unexpected_effect_assessment: "未产生超出各自保温与控温功能常规叠加之外的预料不到的技术效果。",
      verified_features: [
        { doc_key: "US_CUP_OLD", feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "温控杯" },
        { doc_key: "US_CUP_OLD", feature_id: "1.1", status: "disclosed", paragraphs: ["[0008]"], evidence_quote_summary: "圆形壳体" },
        { doc_key: "US_CUP_OLD", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "PID加热" },
        { doc_key: "EP_LID", feature_id: "2.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "饮具装置" },
        { doc_key: "EP_LID", feature_id: "2.1", status: "disclosed", paragraphs: ["[0042]"], evidence_quote_summary: "磁吸式防烫杯盖密封保温" },
      ],
    });
    assert.equal(p1Done.winning_pack_id, p1.pack_id);
    const settledCk = plainRows(db.prepare("SELECT * FROM feature_ck_assessments WHERE case_id = ? AND claim_no = 1 AND stage = 'post_search'").all(caseId));
    assert.equal(settledCk.length, 0);

    // Completed pack overwrite must fail PACK_STATE_INVALID.
    assert.throws(() => handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: p1.pack_id, phase: 1,
      final_verdict: "disqualified", confidence_score: 50,
      disqualification_code: "unbridgeable_feature_gap",
      rebound_search_direction: "覆盖已完成裁决包必须被拒绝",
      verified_features: [{ doc_key: "US_CUP", feature_id: "1.0", status: "not_disclosed", rejection_note: "test" }],
    }), (err) => err.code === "PACK_STATE_INVALID");
  });
});

test("save_application stores applicant/inventor and case-handlers exposes metadata cleanly", () => {
  withTempDb((db) => {
    const saved = handleApplication(db, {
      action: "save_application",
      title: "温控装置",
      applicant: "某大学;某公司",
      inventor: "王五",
      cutoff_date: "2025.05.01",
      claims: [{ claim_no: 1, text: "一种装置。" }],
    });
    const ctx = handleSearchCoord(db, { action: "get_search_context", case_id: saved.case_id, claim_no: 1, database: "CNTXT" });
    assert.deepEqual(ctx.applicant_tokens, ["某大学", "某公司"]);
    assert.deepEqual(ctx.inventor_tokens, ["王五"]);
  });
});

test("primary-only qualified_x succeeds with all_target_claims_refuted=false and loses to full-group qualified_y", () => {
  withTempDb((db) => {
    const caseId = seedMultiClaimCase(db, { caseId: "ARB_PRIM_X", targetClaims: [1, 2] });
    const allFids = ["1.0", "1.1", "1.2", "2.0", "2.1"];
    insertEvaluatedDoc(db, {
      caseId, docKey: "DOC_PRIM_X", displayPn: "CN20240101A", title: "仅破坏主独权文献",
      database: "CNTXT", verdict: "X", allFeatureIds: allFids, disclosedIds: ["1.0", "1.1", "1.2"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    insertEvaluatedDoc(db, {
      caseId, docKey: "DOC_Y1", displayPn: "US20240201A1", title: "主体架构D1",
      database: "ENTXT", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.0", "1.1", "1.2"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    insertEvaluatedDoc(db, {
      caseId, docKey: "DOC_Y2", displayPn: "EP20240202A1", title: "磁吸盖D2",
      database: "DWPI", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["2.0", "2.1"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "moderate",
    });

    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    const xPack = prep.packs.find((p) => p.pack_type === "x_verify" && p.candidate_doc_keys.includes("DOC_PRIM_X"));
    const yPack = prep.packs.find((p) => p.pack_type === "y_combo"
      && p.candidate_doc_keys.includes("DOC_Y1")
      && p.candidate_doc_keys.includes("DOC_Y2"));
    assert.ok(xPack && yPack);

    const xRes = handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: xPack.pack_id, phase: 1,
      final_verdict: "qualified_x", confidence_score: 96,
      confirmed_d1_doc_key: "DOC_PRIM_X", confirmed_supp_doc_keys: [],
      d1_qualification_note: "该文献与本申请同属智能温控杯领域，单独公开主独权全部活跃技术特征。",
      verified_features: [
        { doc_key: "DOC_PRIM_X", feature_id: "1.0", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "温控杯装置" },
        { doc_key: "DOC_PRIM_X", feature_id: "1.1", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "圆形中空壳体" },
        { doc_key: "DOC_PRIM_X", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "NTC动态调节加热膜" },
        { doc_key: "DOC_PRIM_X", feature_id: "2.1", status: "not_disclosed", rejection_note: "未公开磁吸式防烫杯盖" },
      ],
    });
    assert.equal(xRes.status, "completed");
    assert.equal(xRes.all_target_claims_refuted, false);
    assert.equal(xRes.winning_pack_id, xPack.pack_id);

    const yRes = handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: yPack.pack_id, phase: 1,
      final_verdict: "qualified_y", confidence_score: 82,
      confirmed_d1_doc_key: "DOC_Y1", confirmed_supp_doc_keys: ["DOC_Y2"],
      d1_qualification_note: "US20240201A1与本申请同属智能温控咖啡杯领域，公开主独权完整方案。",
      distinguishing_features: ["2.1"],
      objective_technical_problem: "如何减少杯口散热并避免用户握持杯口时烫伤。",
      combination_motivation: "EP20240202A1在相同饮具领域公开了杯盖密封防烫方案，所起作用相同。",
      compatibility_and_teaching_away: "两者杯口结构完全兼容，无反向教导或电路冲突。",
      unexpected_effect_assessment: "组合后未产生超出各部件常规作用叠加的预料不到的效果。",
      verified_features: [
        { doc_key: "DOC_Y1", feature_id: "1.0", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "温控杯装置" },
        { doc_key: "DOC_Y1", feature_id: "1.1", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "圆形中空壳体" },
        { doc_key: "DOC_Y1", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "NTC动态调节加热膜" },
        { doc_key: "DOC_Y2", feature_id: "2.0", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "饮具装置" },
        { doc_key: "DOC_Y2", feature_id: "2.1", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "磁吸式防烫杯盖" },
      ],
    });
    assert.equal(yRes.status, "completed");
    assert.equal(yRes.all_target_claims_refuted, true);
    assert.equal(yRes.winning_pack_id, yPack.pack_id);
  });
});

test("anti-circularity honors minSnippet for CJK phrases and avoids false positives on short gists/EN phrases", () => {
  assert.equal(isCircularProblemSnippet("如何实现更好的密封保温效果", "如何实现更好的密封保温效果", new Set(), "密封保温", 8), false);
  assert.equal(isCircularProblemSnippet("how to improve thermal insulation efficiency for drinks", "howtoimprovethermalinsulationefficiencyfordrinks", new Set(["improve", "thermal", "insulation", "efficiency", "drinks"]), "thermal insulation", 8), false);
  assert.equal(isCircularProblemSnippet("如何在杯口增加磁吸式防烫杯盖", "如何在杯口增加磁吸式防烫杯盖", new Set(), "磁吸式防烫杯盖", 8), false);
  assert.equal(isCircularProblemSnippet("如何在杯口增加磁吸式防烫保温杯盖", "如何在杯口增加磁吸式防烫保温杯盖", new Set(), "磁吸式防烫保温杯盖", 8), true);

  withTempDb((db) => {
    const caseId = seedMultiClaimCase(db, {
      caseId: "ARB_GIST_OK",
      targetClaims: [1, 2],
      features: [
        { claim_no: 1, feature_id: "1.0", verbatim_text: "一种温控咖啡杯装置", gist: "温控杯", is_inventive_point: false },
        { claim_no: 1, feature_id: "1.1", verbatim_text: "圆形中空壳体结构", gist: "圆形壳体", is_inventive_point: true },
        { claim_no: 1, feature_id: "1.2", verbatim_text: "嵌入杯底的微控制器根据负温度系数探头动态调整加热膜占空比", gist: "PID控温", is_inventive_point: true },
        { claim_no: 2, parent_claim_no: 1, feature_id: "2.0", verbatim_text: "根据权利要求1所述的温控咖啡杯装置", gist: "引用权1", is_inventive_point: false },
        { claim_no: 2, parent_claim_no: 1, feature_id: "2.1", verbatim_text: "杯壁设有磁吸式防烫杯盖用于密封保温", gist: "密封保温", is_inventive_point: true },
      ],
    });
    // Populate a valid semantic_spec with a 6-char short phrase (< 12) and a 12-char CJK technical means phrase (>= 12).
    db.prepare("UPDATE claim_features SET semantic_spec_json = ? WHERE case_id = ? AND feature_id = '2.1'")
      .run(JSON.stringify({
        meaning_and_role: "通过杯盖结构实现饮品密封和防烫保护",
        essential_elements: ["磁吸防烫杯盖", "杯壁磁吸式防烫密封杯盖结构"],
        non_essential_variations: "磁体数量与具体形状可常规调整",
      }), caseId);
    const allFids = ["1.0", "1.1", "1.2", "2.0", "2.1"];
    insertEvaluatedDoc(db, {
      caseId, docKey: "D1", displayPn: "US100A1", title: "D1",
      database: "ENTXT", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.0", "1.1", "1.2"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    insertEvaluatedDoc(db, {
      caseId, docKey: "D2", displayPn: "EP200A1", title: "D2",
      database: "DWPI", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["2.0", "2.1"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "moderate",
    });
    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    const pack = prep.packs.find((p) => p.pack_type === "y_combo");
    assert.ok(pack);

    // Copying >= antiCircularitySnippetLength (12) CJK essential_elements MUST be rejected.
    assert.throws(() => handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: pack.pack_id, phase: 1,
      final_verdict: "qualified_y", confidence_score: 85,
      confirmed_d1_doc_key: "D1", confirmed_supp_doc_keys: ["D2"],
      d1_qualification_note: "US100A1与本申请同属智能温控饮具领域，公开主体架构。",
      distinguishing_features: ["2.1"],
      objective_technical_problem: "如何采用杯壁磁吸式防烫密封杯盖结构以防止热量散失。",
      combination_motivation: "EP200A1公开了在饮具上实现密封与防烫作用，结合启示明确。",
      compatibility_and_teaching_away: "两者杯口结构兼容，无反向教导。",
      unexpected_effect_assessment: "未产生预料不到的技术效果。",
      verified_features: [
        { doc_key: "D1", feature_id: "1.0", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "温控杯" },
        { doc_key: "D1", feature_id: "1.1", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "壳体" },
        { doc_key: "D1", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "控温" },
        { doc_key: "D2", feature_id: "2.0", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "饮具" },
        { doc_key: "D2", feature_id: "2.1", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "磁吸防烫杯盖" },
      ],
    }), (err) => err.code === "INVALID_ARBITRATION" && err.violations.some((v) => v.rule === "CIRCULAR_TECHNICAL_PROBLEM"));

    // Valid effect-based problem mentioning a short 6-char CJK phrase (< 12) or 4-char gist MUST pass!
    const ok = handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: pack.pack_id, phase: 1,
      final_verdict: "qualified_y", confidence_score: 85,
      confirmed_d1_doc_key: "D1", confirmed_supp_doc_keys: ["D2"],
      d1_qualification_note: "US100A1与本申请同属智能温控饮具领域，公开主体架构。",
      distinguishing_features: ["2.1"],
      objective_technical_problem: "如何进一步提升饮品容器上端的密封保温效果并降低烫伤风险。",
      combination_motivation: "EP200A1在相同饮具领域公开了相应结构，所起作用相同，结合启示明确。",
      compatibility_and_teaching_away: "两者杯口结构兼容，无反向教导。",
      unexpected_effect_assessment: "未产生预料不到的技术效果。",
      verified_features: [
        { doc_key: "D1", feature_id: "1.0", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "温控杯" },
        { doc_key: "D1", feature_id: "1.1", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "壳体" },
        { doc_key: "D1", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "控温" },
        { doc_key: "D2", feature_id: "2.0", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "饮具" },
        { doc_key: "D2", feature_id: "2.1", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "磁吸防烫杯盖" },
      ],
    });
    assert.equal(ok.status, "completed");
  });
});

test("Gen-2 demotes disqualified X for y_combo/alt unpacking, rebound stops at preRebound+1, and compact summary reconciles/truncates", () => {
  // Step 4 alternative unpacking skips disqualified X at Rank 1 and unpacks top eligible Y combo.
  const unpacked = selectArbitrationPacks({
    xDocuments: [],
    excludedXDocKeys: new Set(["BAD_X"]),
    d1Combinations: [
      {
        total_docs: 1,
        d1: { doc_key: "BAD_X", same_coverage_alternative_details: [] },
        supplemental_docs: [],
      },
      {
        total_docs: 2,
        d1: {
          doc_key: "Y_D1",
          same_coverage_alternative_details: [
            { doc_key: "Y_D1_ALT", field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
          ],
        },
        supplemental_docs: [{ doc_key: "Y_D2", same_coverage_alternative_details: [] }],
      },
    ],
    yCombinations: [],
    maxPacks: 3,
  });
  assert.ok(unpacked.some((p) => p.pack_type === "y_combo" && p.candidate_doc_keys.includes("Y_D1") && p.candidate_doc_keys.includes("Y_D2")));
  assert.ok(unpacked.some((p) => p.pack_type === "y_combo" && p.candidate_doc_keys.includes("Y_D1_ALT") && p.candidate_doc_keys.includes("Y_D2")));

  withTempDb((db) => {
    const caseId = seedMultiClaimCase(db, { caseId: "ARB_GEN2_REBOUND", targetClaims: [1] });
    const allFids = ["1.0", "1.1", "1.2"];
    const baseTime = Date.now() - 10_000;
    db.prepare(`
      INSERT INTO search_rounds (
        case_id, claim_no, database, round, level, strategy_group, query, session_id, total_hits,
        total_pages, shard_count, min_reads_per_shard, recommended_action, created_at
      ) VALUES (?, 1, 'CNTXT', 1, 'L1', 'G1', 'q1', 's1', 10, 1, 0, 0, 'broaden_or_stop', ?)
    `).run(caseId, baseTime);
    db.prepare(`
      INSERT INTO feature_ck_assessments (
        case_id, claim_no, feature_id, stage, verdict, technical_problem, rationale, supporting_docs_json, updated_at
      ) VALUES (?, 1, '1.2', 'post_search', 'requires_search', '控温', '尚需补检', '[]', ?)
    `).run(caseId, baseTime);

    insertEvaluatedDoc(db, {
      caseId, docKey: "BAD_X", displayPn: "CN100BADX", title: "假X",
      database: "CNTXT", verdict: "X", allFeatureIds: allFids, disclosedIds: allFids,
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    const gen1 = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    assert.equal(gen1.packs.length, 1);
    handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: gen1.packs[0].pack_id, phase: 1,
      final_verdict: "disqualified", confidence_score: 95,
      disqualification_code: "false_disclosure_in_reader",
      rebound_search_direction: "应补检闭环控温加热膜方案",
      distinguishing_features: ["1.2"],
      verified_features: [
        { doc_key: "BAD_X", feature_id: "1.0", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "杯" },
        { doc_key: "BAD_X", feature_id: "1.1", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "壳" },
        { doc_key: "BAD_X", feature_id: "1.2", status: "not_disclosed", rejection_note: "[0015]未公开NTC与PWM闭环控温" },
      ],
    });

    // preReboundRounds = 1 -> rebound_target_round = 2 (NOT 1 + 3).
    const sigPre = loadArbiterReboundSignals(db, caseId, 1, "CNTXT");
    assert.equal(sigPre.rebound_target_round, 2);
    assert.deepEqual(sigPre.arbiter_exposed_gaps, ["1.2"]);
    const blockedAtPre = evaluateLibraryStop({
      cumulativeFullTextRead: 35, effectiveReviewed: 35,
      currentRound: 1, maxRounds: 4, xDocsCount: 0, yDocsCount: 2, valuableDocsCount: 2,
      inventiveGapsCount: 0, activeGapsCount: 0, bestYComboCardinality: 2, hasQualifiedD1: true,
      reboundTargetRound: sigPre.rebound_target_round, allShardsExhausted: true, shardsComplete: true,
    });
    assert.equal(blockedAtPre.should_stop, false);
    assert.ok(blockedAtPre.explanation.includes("at least 1 rebound round (through round 2)"));

    // finish_library PREMATURE_LIBRARY_STOP includes /PA /IN self-collision pivot!
    assert.throws(() => handleSearchCoord(db, {
      action: "finish_library", case_id: caseId, claim_no: 1, database: "CNTXT", stop_reason: "library_done",
    }), (err) => err.code === "PREMATURE_LIBRARY_STOP"
      && err.details.recommended_next_pivots.some((p) => p.includes("field: 'PA'") || p.includes("field: 'IN'")));

    // Add a qualified Y2 doc AFTER disqualification closing gap 1.2 + ensure Gen-2 demotes BAD_X into Y!
    const afterDisq = Date.now() + 2000;
    insertEvaluatedDoc(db, {
      caseId, docKey: "GOOD_D2", displayPn: "US20250202A1", title: "新检出控温D2",
      database: "ENTXT", verdict: "Y", allFeatureIds: allFids, disclosedIds: ["1.2"],
      fieldProximity: "same", problemAlignment: "same", d1Fitness: "strong",
    });
    db.prepare("UPDATE patent_documents SET updated_at = ? WHERE case_id = ? AND doc_key = 'GOOD_D2'").run(afterDisq, caseId);
    db.prepare("UPDATE feature_evaluations SET updated_at = ? WHERE case_id = ? AND doc_key = 'GOOD_D2'").run(afterDisq, caseId);

    const sigAfter = loadArbiterReboundSignals(db, caseId, 1, "CNTXT");
    assert.deepEqual(sigAfter.arbiter_exposed_gaps, []);
    const stoppedAtR2 = evaluateLibraryStop({
      cumulativeFullTextRead: 35, effectiveReviewed: 35,
      currentRound: 2, maxRounds: 4, xDocsCount: 0, yDocsCount: 2, valuableDocsCount: 2,
      inventiveGapsCount: 0, activeGapsCount: sigAfter.arbiter_exposed_gaps.length,
      bestYComboCardinality: 2, hasQualifiedD1: true,
      reboundTargetRound: sigAfter.rebound_target_round, allShardsExhausted: true, shardsComplete: true,
    });
    assert.equal(stoppedAtR2.should_stop, true);
    assert.equal(stoppedAtR2.stop_reason, "library_done");

    const gen2 = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    assert.equal(gen2.generation, 2);
    const yCombo = gen2.packs.find((p) => p.pack_type === "y_combo");
    assert.ok(yCombo);
    assert.ok(yCombo.candidate_doc_keys.includes("BAD_X"));
    assert.ok(yCombo.candidate_doc_keys.includes("GOOD_D2"));

    // Complete Gen-2 pack with a long evidence_quote_summary + a not_disclosed entry;
    // verify compact summary reconciles common_knowledge.requires_search_features AND compacts verified_features.
    const longQuote = "详述闭环控温".repeat(60);
    const gen2Res = handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: yCombo.pack_id, phase: 1,
      final_verdict: "qualified_y", confidence_score: 90,
      confirmed_d1_doc_key: "BAD_X", confirmed_supp_doc_keys: ["GOOD_D2"],
      d1_qualification_note: "BAD_X经复核仍与本申请同属智能温控杯领域，公开壳体部分。",
      distinguishing_features: ["1.2"],
      objective_technical_problem: "如何精确稳定饮品温度并降低波动。",
      combination_motivation: "GOOD_D2在相同饮具领域公开闭环控温作用相同，结合启示明确。",
      compatibility_and_teaching_away: "两者杯口与供电结构兼容，不存在反向教导。",
      unexpected_effect_assessment: "未产生预料不到的技术效果。",
      verified_features: [
        { doc_key: "BAD_X", feature_id: "1.0", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "温控杯" },
        { doc_key: "BAD_X", feature_id: "1.1", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "圆形壳体" },
        { doc_key: "BAD_X", feature_id: "1.2", status: "not_disclosed", rejection_note: "[0015]未公开闭环控温特征1.2" },
        { doc_key: "GOOD_D2", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: longQuote },
      ],
    });
    assert.equal(gen2Res.status, "completed");
    const compact = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, detail: "compact" });
    assert.deepEqual(compact.common_knowledge.requires_search_features, compact.effective_verdict.requires_search_features);
    assert.deepEqual(compact.common_knowledge.requires_search_features, []);
    const compactVf = compact.arbitration.winning_verdict.verified_features;
    assert.equal(compactVf.some((v) => v.status === "not_disclosed"), false);
    const vf12 = compactVf.find((v) => v.feature_id === "1.2");
    assert.ok(vf12 && vf12.evidence_quote_summary.length < longQuote.length && vf12.evidence_quote_summary.endsWith("…"));

    const full = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, detail: "full" });
    assert.equal(full.arbitration.winning_verdict.verified_features.find((v) => v.doc_key === "GOOD_D2" && v.feature_id === "1.2").evidence_quote_summary, longQuote);
    assert.ok(full.arbitration.winning_verdict.verified_features.some((v) => v.status === "not_disclosed"));
  });
});
