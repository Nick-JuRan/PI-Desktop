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
import { compileSearchQuery } from "../src/query-compiler.mjs";
import { handleReaderCoord } from "../src/reader-handlers.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { handleSummary } from "../src/summary-handlers.mjs";

function makeTempDb(prefix = "pw-ck-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, "w.sqlite");
  const db = openDatabase(dbPath);
  return { dir, dbPath, db, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function seedClaimGroupCase(db, caseId = "CN202410004001") {
  handleApplication(db, {
    action: "save_application",
    case_id: caseId,
    title: "高层建筑激光雷达巡检方法",
    application_number: "202410004001.1",
    cutoff_date: "2024.06.01",
    claims: [
      { claim_no: 1, text: "一种建筑巡检方法，包括：采集点云数据；对点云数据进行滤波去噪；提取外墙裂缝特征。" },
      { claim_no: 2, text: "根据权利要求1所述的方法，还包括：根据所述外墙裂缝特征采用加权图优化计算三维位姿。" },
      { claim_no: 3, text: "根据权利要求2所述的方法，还包括：将三维位姿与BIM模型配准生成巡检报告。" },
    ],
    description: {
      technical_field: "计算机视觉与建筑检测",
      background: "高层建筑外墙巡检",
      summary: "点云滤波+裂缝提取+图优化+BIM配准",
      drawings: "",
      embodiments: "具体实施方式详述点云滤波、外墙裂缝提取与BIM配准流程。",
    },
  });

  const savedAnalysis = handleAnalysis(db, {
    action: "save_analysis",
    case_id: caseId,
    claim_no: 1,
    target_claims: [1, 2, 3],
    technical_field: "建筑检测",
    effect_field: "建筑检测",
    algorithm_flow: "Input(点云) -> 滤波去噪 -> 裂缝特征 -> 加权图优化(三维位姿) -> BIM配准 -> Output(巡检报告)",
    pre_search_ck: [
      { claim_no: 1, feature_hint: "滤波去噪", rationale: "对点云数据进行滤波去噪属于点云预处理领域100%常规步骤。" },
    ],
    effect_improvements: ["外墙裂缝特征", "加权图优化", "BIM模型配准"],
    elements: [
      { element_no: 1, name: "点云采集", source_claims: [1], priority: "core", search_focus: "lidar point cloud" },
      { element_no: 2, name: "外墙裂缝特征", source_claims: [1], priority: "core", search_focus: "crack feature" },
      { element_no: 3, name: "加权图优化三维位姿", source_claims: [2], priority: "dependent_substantive", search_focus: "weighted pose graph" },
      { element_no: 4, name: "BIM模型配准", source_claims: [3], priority: "dependent_substantive", search_focus: "BIM registration" },
    ],
  });
  assert.deepEqual(savedAnalysis.target_claims, [1, 2, 3]);

  handleCharter(db, {
    action: "save_feature_charter",
    case_id: caseId,
    claims: [
      {
        claim_no: 1,
        parent_claim_no: null,
        features: [
          { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种建筑巡检方法，包括：", gist: "建筑巡检" },
          { feature_id: "1.1", is_inventive_point: true, verbatim_text: "采集点云数据；", gist: "点云采集" },
          { feature_id: "1.2", is_inventive_point: false, verbatim_text: "对点云数据进行滤波去噪；", gist: "点云滤波去噪" },
          { feature_id: "1.3", is_inventive_point: true, verbatim_text: "提取外墙裂缝特征。", gist: "裂缝特征" },
        ],
      },
      {
        claim_no: 2,
        parent_claim_no: 1,
        features: [
          { feature_id: "2.0", is_inventive_point: false, verbatim_text: "根据权利要求1所述的方法，还包括：", gist: "前序步骤" },
          { feature_id: "2.1", is_inventive_point: true, verbatim_text: "根据所述外墙裂缝特征采用加权图优化计算三维位姿。", gist: "加权图优化" },
        ],
      },
      {
        claim_no: 3,
        parent_claim_no: 2,
        features: [
          { feature_id: "3.0", is_inventive_point: false, verbatim_text: "根据权利要求2所述的方法，还包括：", gist: "前序步骤" },
          { feature_id: "3.1", is_inventive_point: true, verbatim_text: "将三维位姿与BIM模型配准生成巡检报告。", gist: "BIM配准报告" },
        ],
      },
    ],
  });

  handleAnalysis(db, {
    action: "save_feature_ck_assessments",
    case_id: caseId,
    claim_no: 1,
    stage: "pre_search",
    assessments: [
      { feature_id: "1.2", verdict: "certain_ck", rationale: "点云滤波去噪属于本领域100%公知常识。" },
    ],
  });

  handleSearchCoord(db, {
    action: "record_search_round",
    case_id: caseId,
    claim_no: 1,
    database: "CNTXT",
    round: 1,
    level: "L1",
    strategy_group: "G1",
    query: 'G01S17/89/IC AND (激光雷达 AND 裂缝)/BA AND PD < "2024.06.01"',
    session_id: "S-CN-1",
    total_hits: 30,
  });
}

test("openDatabase migrates legacy schema v3 DB to v4 idempotently and safely across concurrent processes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-v3-mig-"));
  const dbPath = join(dir, "legacy-v3.sqlite");
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '3');
    CREATE TABLE claim_analyses (
      case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, technical_field TEXT NOT NULL DEFAULT '',
      effect_field TEXT NOT NULL DEFAULT '', effect_improvements_json TEXT NOT NULL DEFAULT '[]',
      key_points_json TEXT NOT NULL DEFAULT '[]', problem_statement TEXT NOT NULL DEFAULT '',
      inventive_concept TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL,
      PRIMARY KEY (case_id, claim_no)
    );
    INSERT INTO claim_analyses (case_id, claim_no, technical_field, updated_at) VALUES ('OLD3', 1, '热管理', 1);
    CREATE TABLE search_elements (
      case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, element_no INTEGER NOT NULL,
      name TEXT NOT NULL, search_focus TEXT NOT NULL DEFAULT '', PRIMARY KEY (case_id, claim_no, element_no)
    );
    INSERT INTO search_elements (case_id, claim_no, element_no, name) VALUES ('OLD3', 1, 1, '液冷板');
  `);
  legacy.close();

  const dbUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "db.mjs")).href;
  const script = `
    import { openDatabase, plainRow } from ${JSON.stringify(dbUrl)};
    const db = openDatabase(${JSON.stringify(dbPath)});
    const ver = Number(plainRow(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).value);
    const analysisCols = db.prepare("PRAGMA table_info(claim_analyses)").all().map((c) => c.name);
    const elemCols = db.prepare("PRAGMA table_info(search_elements)").all().map((c) => c.name);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
    db.close();
    console.log(JSON.stringify({
      ver,
      hasAnalysisCols: analysisCols.includes("target_claims_json") && analysisCols.includes("algorithm_flow") && analysisCols.includes("pre_search_ck_json"),
      hasElemCols: elemCols.includes("source_claims_json") && elemCols.includes("priority"),
      hasCkTable: tables.includes("feature_ck_assessments"),
    }));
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
    const expected = { ver: SCHEMA_VERSION, hasAnalysisCols: true, hasElemCols: true, hasCkTable: true };
    assert.deepEqual(a, expected);
    assert.deepEqual(b, expected);

    const db = openDatabase(dbPath);
    assert.equal(plainRow(db.prepare("SELECT technical_field FROM claim_analyses WHERE case_id = 'OLD3'").get()).technical_field, "热管理");
    assert.equal(plainRow(db.prepare("SELECT name, priority FROM search_elements WHERE case_id = 'OLD3'").get()).priority, "core");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim-group workflow evaluates [1..3] in one pass, infers omitted batch coords & outcome, excludes Stage-1 CK, and closes Stage-2 CK reassessment", () => {
  const { db, close } = makeTempDb();
  try {
    seedClaimGroupCase(db);

    // Context exposes claim group scope, algorithm_flow, pre_search_ck, and element priorities
    const ctx = handleSearchCoord(db, {
      action: "get_search_context",
      case_id: "CN202410004001",
      claim_no: 1,
      database: "CNTXT",
    });
    assert.deepEqual(ctx.target_claims, [1, 2, 3]);
    assert.match(ctx.algorithm_flow, /加权图优化/);
    assert.equal(ctx.pre_search_ck.length, 1);
    assert.ok(ctx.elements.some((e) => e.element_no === 3 && e.priority === "dependent_substantive"));

    // Claim 1 doc -> globally unique batch R1-S1-B1
    const claim = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: "CN202410004001",
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN1001A", title: "D1 点云裂缝检测" }],
    });
    assert.equal(claim.reader_batches[0].batch_id, "R1-S1-B1");

    // Calling get_reader_batch WITHOUT round/shard_index resolves R1-S1-B1 automatically and returns all [1..3] features
    const batch = handleReaderCoord(db, {
      action: "get_reader_batch",
      case_id: "CN202410004001",
      claim_no: 1,
      database: "CNTXT",
      batch_id: "R1-S1-B1",
    });
    assert.deepEqual(batch.target_claims, [1, 2, 3]);
    assert.deepEqual(batch.target_features.map((f) => f.feature_id), ["1.0", "1.1", "1.2", "1.3", "2.1", "3.1"]);
    const f12 = batch.target_features.find((f) => f.feature_id === "1.2");
    assert.equal(f12.ck_stage, "certain_ck");
    assert.equal(f12.is_active_search_target, false);

    // Record evaluation WITHOUT round/shard_index AND WITHOUT outcome (auto-inferred as "valuable").
    // Discloses claim 1 active features (1.0, 1.1, 1.3) and leaves 1.2 (certain_ck), 2.1, 3.1 not_disclosed.
    const ev = handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: "CN202410004001",
      claim_no: 1,
      database: "CNTXT",
      batch_id: "R1-S1-B1",
      doc_key: "CN1001A",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "巡检方法" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0005]"], summary: "激光雷达采集点云" },
        { feature_id: "1.2", status: "not_disclosed" },
        { feature_id: "1.3", status: "disclosed", paragraphs: ["[0012]"], summary: "外墙裂缝特征" },
        { feature_id: "2.1", status: "not_disclosed" },
        { feature_id: "3.1", status: "not_disclosed" },
      ],
    });
    assert.equal(ev.ok, true);
    assert.equal(ev.verdict_type, "Y");
    // Stage-1 certain_ck 1.2 MUST NOT appear in missing_features!
    assert.ok(!ev.missing_features.includes("1.2"));
    assert.deepEqual(ev.missing_features, ["2.1", "3.1"]);

    // finish_reader_batch without round/shard_index also resolves cleanly
    const finBatch = handleReaderCoord(db, {
      action: "finish_reader_batch",
      case_id: "CN202410004001",
      claim_no: 1,
      database: "CNTXT",
      batch_id: "R1-S1-B1",
    });
    assert.equal(finBatch.status, "completed");

    // Round summary reports independent_gaps=[], dependent_gaps=[2.1, 3.1], and emits pivot directive
    const rSum = handleSearchCoord(db, {
      action: "get_round_summary",
      case_id: "CN202410004001",
      claim_no: 1,
      database: "CNTXT",
      round: 1,
    });
    assert.deepEqual(rSum.independent_gaps, []);
    assert.deepEqual(rSum.dependent_gaps, ["2.1", "3.1"]);
    assert.deepEqual(rSum.independent_x_docs.map((d) => d.display_pn), ["CN1001A"]);
    assert.match(rSum.adaptive_feedback.recommended_next_pivots.join("\n"), /2\.1/);

    // Before Stage-2 CK reassessment: needs_ck_reassessment=true, all_target_claims_refuted=false
    const sumBefore = handleSummary(db, { action: "get_case_summary", case_id: "CN202410004001", claim_no: 1 });
    assert.deepEqual(sumBefore.independent_x_documents, ["CN1001A"]);
    assert.deepEqual(sumBefore.independent_gaps, []);
    assert.deepEqual(sumBefore.dependent_gaps, ["2.1", "3.1"]);
    assert.equal(sumBefore.common_knowledge.needs_ck_reassessment, true);
    assert.equal(sumBefore.effective_verdict.all_target_claims_refuted, false);
    assert.equal(sumBefore.effective_verdict.per_claim_verdicts.find((v) => v.claim_no === 1).verdict, "refuted_with_ck");
    assert.equal(sumBefore.effective_verdict.per_claim_verdicts.find((v) => v.claim_no === 2).verdict, "not_refuted");

    // Stage-2 reassessment marks 2.1 as requires_search and 3.1 as ck_refutable
    handleAnalysis(db, {
      action: "save_feature_ck_assessments",
      case_id: "CN202410004001",
      claim_no: 1,
      stage: "post_search",
      assessments: [
        { feature_id: "2.1", verdict: "requires_search", technical_problem: "位姿漂移累积", rationale: "加权图优化涉及特定残差模型，不宜直接用公知说理。", supporting_docs: ["CN1001A"] },
        { feature_id: "3.1", verdict: "ck_refutable", technical_problem: "巡检结果可视化与定位", rationale: "将三维位姿配准到BIM模型生成报告属于建筑信息化常规手段。", supporting_docs: ["CN1001A"] },
      ],
    });
    const sumMid = handleSummary(db, { action: "get_case_summary", case_id: "CN202410004001", claim_no: 1 });
    assert.equal(sumMid.common_knowledge.needs_ck_reassessment, false);
    assert.equal(sumMid.effective_verdict.all_target_claims_refuted, false);
    // Claim 3 depends on claim 2, so while 2.1 is requires_search, claim 3 remains not_refuted even though 3.1 is ck_refutable.
    assert.equal(sumMid.effective_verdict.per_claim_verdicts.find((v) => v.claim_no === 3).verdict, "not_refuted");
    assert.deepEqual(sumMid.effective_verdict.per_claim_verdicts.find((v) => v.claim_no === 3).ck_refutable_features, ["3.1"]);
    assert.deepEqual(sumMid.effective_verdict.remaining_unclosed_features, ["2.1"]);
    assert.deepEqual(sumMid.common_knowledge.requires_search_features, ["2.1"]);

    // Updating 2.1 to ck_refutable closes all target claims
    handleAnalysis(db, {
      action: "save_feature_ck_assessments",
      case_id: "CN202410004001",
      claim_no: 1,
      stage: "post_search",
      assessments: [
        { feature_id: "2.1", verdict: "ck_refutable", technical_problem: "位姿漂移累积", rationale: "结合D1点云特征后，采用常规加权图优化求解位姿属于惯用手段。", supporting_docs: ["CN1001A"] },
      ],
    });
    const sumAfter = handleSummary(db, { action: "get_case_summary", case_id: "CN202410004001", claim_no: 1 });
    assert.equal(sumAfter.common_knowledge.needs_ck_reassessment, false);
    assert.equal(sumAfter.effective_verdict.all_target_claims_refuted, true);
    assert.deepEqual(sumAfter.effective_verdict.remaining_unclosed_features, []);
    assert.equal(sumAfter.effective_verdict.per_claim_verdicts.every((v) => v.verdict === "refuted_with_ck"), true);

    // Workflow status also reports target_claims and ck_reassessment
    const status = handleSummary(db, { action: "get_workflow_status", case_id: "CN202410004001", claim_no: 1 });
    assert.deepEqual(status.target_claims, [1, 2, 3]);
    assert.equal(status.stages.ck_reassessment.needed, false);
    assert.equal(status.stages.ck_reassessment.assessed_count, 2);
  } finally {
    close();
  }
});

test("query compiler accepts lexicalized 激光雷达, high-rise, and L3 broadening via LOW scope or >=3 class codes", () => {
  const { db, close } = makeTempDb("pw-hygiene-");
  try {
    seedClaimGroupCase(db);

    const extraCodes = [
      { code: "G01S17/89", system: "IC", meaning: "Lidar imaging" },
      { code: "G06T7/00", system: "IC", meaning: "Image analysis" },
      { code: "G01N21/88", system: "IC", meaning: "Optical crack inspection" },
    ];

    const zhCompiled = compileSearchQuery(db, {
      case_id: "CN202410004001",
      claim_no: 1,
      database: "CNTXT",
      level: "L1",
      strategy_group: "G1",
      covered_features: ["1.1"],
      residual_features: ["1.3"],
      extra_verified_codes: extraCodes,
      class_blocks: [{ codes: [{ code: "G01S17/89", system: "IC", scope: "EXACT" }] }],
      text_blocks: [
        { feature_id: "1.3", role: "residual", operands: [{ kind: "unit", label: "传感", terms: ["激光雷达", "点云"] }] },
        { feature_id: "1.3", role: "residual", operands: [{ kind: "unit", label: "缺陷", terms: ["裂缝", "裂纹"] }] },
      ],
    });
    assert.equal(zhCompiled.ok, true, JSON.stringify(zhCompiled));
    assert.match(zhCompiled.query, /激光雷达/);

    const enCompiled = compileSearchQuery(db, {
      case_id: "CN202410004001",
      claim_no: 1,
      database: "DWPI",
      level: "L1",
      strategy_group: "G1",
      covered_features: ["1.1"],
      residual_features: ["1.3"],
      extra_verified_codes: extraCodes,
      class_blocks: [{ codes: [{ code: "G01S17/89", system: "IC", scope: "EXACT" }] }],
      text_blocks: [
        { feature_id: "1.3", role: "residual", operands: [{ kind: "unit", label: "building", terms: ["high-rise", "skyscraper"] }] },
      ],
    });
    assert.equal(enCompiled.ok, true, JSON.stringify(enCompiled));
    assert.match(enCompiled.query, /high-rise/i);

    const l3Low = compileSearchQuery(db, {
      case_id: "CN202410004001",
      claim_no: 1,
      database: "CNTXT",
      level: "L3",
      strategy_group: "G1",
      covered_features: ["1.1"],
      residual_features: ["1.3"],
      extra_verified_codes: extraCodes,
      class_blocks: [{ codes: [{ code: "G01S17/89", system: "IC", scope: "LOW" }] }],
      text_blocks: [
        { feature_id: "1.3", role: "residual", operands: [{ kind: "unit", label: "缺陷", terms: ["裂缝", "裂纹"] }] },
      ],
    });
    assert.equal(l3Low.ok, true, JSON.stringify(l3Low));
    assert.match(l3Low.query, /G01S17\/89\/LOW\/IC/);

    const l3WideClass = compileSearchQuery(db, {
      case_id: "CN202410004001",
      claim_no: 1,
      database: "CNTXT",
      level: "L3",
      strategy_group: "G1",
      covered_features: ["1.1"],
      residual_features: ["1.3"],
      extra_verified_codes: extraCodes,
      class_blocks: [{
        codes: [
          { code: "G01S17/89", system: "IC", scope: "EXACT" },
          { code: "G06T7/00", system: "IC", scope: "EXACT" },
          { code: "G01N21/88", system: "IC", scope: "EXACT" },
        ],
      }],
      text_blocks: [
        { feature_id: "1.3", role: "residual", operands: [{ kind: "unit", label: "缺陷", terms: ["裂缝", "裂纹"] }] },
      ],
    });
    assert.equal(l3WideClass.ok, true, JSON.stringify(l3WideClass));
  } finally {
    close();
  }
});

test("review regressions: X clears gaps/CK, 2nd independent preamble kept, A-only keeps extension, strict pre_search_ck/coords, hyphen guards, L3 ANDed subgroups", () => {
  const { db, close } = makeTempDb("pw-rev-reg-");
  try {
    // Bug D: malformed pre_search_ck rejects with INVALID_INPUT instead of silent drop
    handleApplication(db, {
      action: "save_application", case_id: "R1", title: "双独权测试", application_number: "202410009999.1", cutoff_date: "2024.06.01",
      claims: [
        { claim_no: 1, text: "一种方法，包括步骤A。" },
        { claim_no: 2, text: "一种装置，包括模块B。" },
      ],
      description: { technical_field: "测试", background: "bg", summary: "sum", drawings: "", embodiments: "emb" },
    });
    assert.throws(() => handleAnalysis(db, {
      action: "save_analysis", case_id: "R1", claim_no: 1, target_claims: [1, 2],
      technical_field: "测试", effect_field: "测试", elements: [{ element_no: 1, name: "步骤A" }],
      pre_search_ck: [{ feature_ref: "1.1", rationale: "wrong key" }],
    }), (e) => e.code === "INVALID_INPUT");

    handleAnalysis(db, {
      action: "save_analysis", case_id: "R1", claim_no: 1, target_claims: [1, 2],
      technical_field: "测试", effect_field: "测试", elements: [{ element_no: 1, name: "步骤A" }],
    });
    handleCharter(db, {
      action: "save_feature_charter", case_id: "R1",
      claims: [
        { claim_no: 1, parent_claim_no: null, features: [
          { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种方法，", gist: "方法" },
          { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括步骤A。", gist: "步骤A" },
        ]},
        { claim_no: 2, parent_claim_no: null, features: [
          { feature_id: "2.0", is_inventive_point: false, verbatim_text: "一种装置，", gist: "装置" },
          { feature_id: "2.1", is_inventive_point: true, verbatim_text: "包括模块B。", gist: "模块B" },
        ]},
      ],
    });
    // H2: 2nd independent claim preamble 2.0 must stay in evaluation scope
    const aInfo = handleAnalysis(db, { action: "get_analysis", case_id: "R1", claim_no: 1 });
    assert.deepEqual(aInfo.target_claims, [1, 2]);
    // H4: out-of-scope claim_no rejected in save_feature_ck_assessments
    assert.throws(() => handleAnalysis(db, {
      action: "save_feature_ck_assessments", case_id: "R1", claim_no: 99, stage: "pre_search",
      assessments: [{ feature_id: "1.1", verdict: "certain_ck", rationale: "r" }],
    }), (e) => e.code === "INVALID_INPUT");
    // H4: replace: true retracts Stage-1 certain_ck cleanly before evaluations
    handleAnalysis(db, {
      action: "save_feature_ck_assessments", case_id: "R1", claim_no: 1, stage: "pre_search",
      assessments: [{ feature_id: "1.1", verdict: "certain_ck", rationale: "temp" }],
    });
    handleAnalysis(db, {
      action: "save_feature_ck_assessments", case_id: "R1", claim_no: 1, stage: "pre_search", replace: true,
      assessments: [],
    });
    assert.equal(handleAnalysis(db, { action: "get_analysis", case_id: "R1", claim_no: 1 }).ck_assessments.pre_search.length, 0);

    // Record 6 rounds with 1 A-doc -> H3 keeps hard_max_rounds (10), M4 blocks library_done at round 6
    for (let r = 1; r <= 6; r += 1) {
      handleSearchCoord(db, {
        action: "record_search_round", case_id: "R1", claim_no: 1, database: "CNTXT", round: r,
        level: r === 1 ? "L1" : "L2", strategy_group: "G1", query: `G06F1/00/IC AND PD < "2024.06.01"`,
        session_id: `S-R-${r}`, total_hits: 20,
      });
      // Mark shard completed before the next round so the test exercises round-count/depth rules rather than PREVIOUS_ROUND_INCOMPLETE.
      db.prepare("UPDATE reader_shards SET status = 'completed', slice_status = 'exhausted' WHERE case_id = 'R1' AND database = 'CNTXT' AND round = ?").run(r);
    }
    const c = handleReaderCoord(db, {
      action: "claim_documents", case_id: "R1", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN2001A", title: "(untitled)" }],
    });
    const bid = c.reader_batches[0].batch_id;
    // Bug E: invalid or mismatched partial coordinates must fail instead of silently resolving R1
    assert.throws(() => handleReaderCoord(db, {
      action: "get_reader_batch", case_id: "R1", claim_no: 1, database: "CNTXT", batch_id: bid, round: 2,
    }), (e) => e.code === "BATCH_NOT_FOUND");
    assert.throws(() => handleReaderCoord(db, {
      action: "get_reader_batch", case_id: "R1", claim_no: 1, database: "CNTXT", batch_id: bid, round: 0,
    }), (e) => e.code === "INVALID_INPUT");

    const batch = handleReaderCoord(db, {
      action: "get_reader_batch", case_id: "R1", claim_no: 1, database: "CNTXT", batch_id: bid,
    });
    assert.deepEqual(batch.target_features.map((f) => f.feature_id), ["1.0", "1.1", "2.0", "2.1"]);
    // Record A doc (nothing disclosed)
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "R1", claim_no: 1, database: "CNTXT", batch_id: bid, doc_key: "CN2001A",
      doc_profile: { field_proximity: "distant", problem_alignment: "unrelated", d1_fitness: "poor" },
      evaluations: [
        { feature_id: "1.0", status: "not_disclosed" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "2.0", status: "not_disclosed" },
        { feature_id: "2.1", status: "not_disclosed" },
      ],
    });
    // C: 0 X/Y docs -> needs_ck_reassessment is false AND claim cannot be refuted purely by CK
    const sumAOnly = handleSummary(db, { action: "get_case_summary", case_id: "R1", claim_no: 1 });
    assert.equal(sumAOnly.common_knowledge.needs_ck_reassessment, false);
    assert.equal(sumAOnly.effective_verdict.all_target_claims_refuted, false);
    // H3 & M4: finish_library with only 1 A-doc blocks both max_rounds (6 < 10) and library_done
    assert.throws(() => handleSearchCoord(db, {
      action: "finish_library", case_id: "R1", claim_no: 1, database: "CNTXT", stop_reason: "max_rounds",
    }), (e) => e.code === "PREMATURE_LIBRARY_STOP");
    assert.throws(() => handleSearchCoord(db, {
      action: "finish_library", case_id: "R1", claim_no: 1, database: "CNTXT", stop_reason: "library_done",
    }), (e) => e.code === "PREMATURE_LIBRARY_STOP");
    // H4: changing target_claims or pre_search CK after feature_evaluations exist is rejected with CASE_LOCKED
    assert.throws(() => handleAnalysis(db, {
      action: "save_analysis", case_id: "R1", claim_no: 1, target_claims: [1],
      technical_field: "测试", effect_field: "测试", elements: [{ element_no: 1, name: "步骤A" }],
    }), (e) => e.code === "CASE_LOCKED");
    assert.throws(() => handleAnalysis(db, {
      action: "save_feature_ck_assessments", case_id: "R1", claim_no: 1, stage: "pre_search",
      assessments: [{ feature_id: "1.1", verdict: "certain_ck", rationale: "late" }],
    }), (e) => e.code === "CASE_LOCKED");

    // H1: X doc clears gaps & needs_ck_reassessment in both get_workflow_status and get_case_summary
    const cX = handleReaderCoord(db, {
      action: "claim_documents", case_id: "R1", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN2002A", title: "Full X" }],
    });
    const xBid = cX.reader_batches[0].batch_id;
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "R1", claim_no: 1, database: "CNTXT", batch_id: xBid, doc_key: "CN2002A",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "方法" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "步骤A" },
        { feature_id: "2.0", status: "disclosed", paragraphs: ["[0003]"], summary: "装置" },
        { feature_id: "2.1", status: "disclosed", paragraphs: ["[0004]"], summary: "模块B" },
      ],
    });
    const sumX = handleSummary(db, { action: "get_case_summary", case_id: "R1", claim_no: 1 });
    const statusX = handleSummary(db, { action: "get_workflow_status", case_id: "R1", claim_no: 1 });
    assert.equal(sumX.x_documents.length, 1);
    assert.deepEqual(sumX.independent_gaps, []);
    assert.deepEqual(sumX.dependent_gaps, []);
    assert.equal(sumX.common_knowledge.needs_ck_reassessment, false);
    assert.equal(statusX.stages.ck_reassessment.needed, false);
    assert.equal(sumX.effective_verdict.all_target_claims_refuted, true);

    // H6: hyphenated English compound rejected in Chinese DB, non-exemptable suffix rejected in EN DB
    const extraCodes = [
      { code: "G01S17/89", system: "IC", meaning: "Lidar imaging" },
      { code: "G06T7/00", system: "IC", meaning: "Image analysis" },
      { code: "G01N21/88", system: "IC", meaning: "Optical inspection" },
    ];
    assert.throws(() => compileSearchQuery(db, {
      case_id: "R1", claim_no: 1, database: "CNTXT", level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"], extra_verified_codes: extraCodes,
      class_blocks: [{ codes: [{ code: "G01S17/89", system: "IC", scope: "EXACT" }] }],
      text_blocks: [{ feature_id: "1.1", role: "residual", operands: [{ kind: "unit", label: "x", terms: ["battery-charging-system"] }] }],
    }), (e) => e.code === "QUERY_QUALITY_FAILED");
    assert.throws(() => compileSearchQuery(db, {
      case_id: "R1", claim_no: 1, database: "DWPI", level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"], extra_verified_codes: extraCodes,
      class_blocks: [{ codes: [{ code: "G01S17/89", system: "IC", scope: "EXACT" }] }],
      text_blocks: [{ feature_id: "1.1", role: "residual", operands: [{ kind: "unit", label: "cost", terms: ["pre-cost-saving"] }] }],
    }), (e) => e.code === "QUERY_QUALITY_FAILED");

    // M1: 3 ANDed subgroups must NOT satisfy L3_CLASS_NOT_BROADENED (>=3 OR'd in one block required)
    const subgroupCodes = [
      { code: "G01S17/89", system: "IC", meaning: "Lidar imaging" },
      { code: "G06T7/12", system: "IC", meaning: "Edge detection" },
      { code: "G01N21/88", system: "IC", meaning: "Optical inspection" },
    ];
    assert.throws(() => compileSearchQuery(db, {
      case_id: "R1", claim_no: 1, database: "CNTXT", level: "L3", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"], extra_verified_codes: subgroupCodes,
      class_blocks: [
        { codes: [{ code: "G01S17/89", system: "IC", scope: "EXACT" }] },
        { codes: [{ code: "G06T7/12", system: "IC", scope: "EXACT" }] },
        { codes: [{ code: "G01N21/88", system: "IC", scope: "EXACT" }] },
      ],
      text_blocks: [{ feature_id: "1.1", role: "residual", operands: [{ kind: "unit", label: "缺陷", terms: ["裂缝", "裂纹"] }] }],
    }), (e) => e.code === "QUERY_QUALITY_FAILED" && e.violations.some((v) => v.rule === "L3_CLASS_NOT_BROADENED"));
  } finally {
    close();
  }
});

test("full-diff review regressions: all-certain_ck blocked, requires_search clears, A-doc ignored, open shards block finish_library, partial retry preserved, Phase-2 reopens, metadata backfill", () => {
  const { db, close } = makeTempDb("pw-fullrev-");
  try {
    handleApplication(db, {
      action: "save_application", case_id: "F1", title: "全量审查测试", application_number: "202410008888.1", cutoff_date: "2024.06.01",
      claims: [
        { claim_no: 1, text: "一种系统，包括模块A；模块B。" },
        { claim_no: 2, text: "根据权利要求1所述的系统，还包括模块C。" },
        { claim_no: 3, text: "根据权利要求2所述的系统，还包括模块D。" },
      ],
      description: { technical_field: "控制", background: "bg", summary: "sum", drawings: "", embodiments: "emb" },
    });
    handleAnalysis(db, {
      action: "save_analysis", case_id: "F1", claim_no: 1, target_claims: [1, 2, 3],
      technical_field: "控制", effect_field: "控制", elements: [{ element_no: 1, name: "模块A" }],
    });
    // B-L5: dependent claim with only x.0 must be rejected
    assert.throws(() => handleCharter(db, {
      action: "save_feature_charter", case_id: "F1",
      claims: [
        { claim_no: 1, parent_claim_no: null, features: [
          { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种系统，", gist: "系统" },
          { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括模块A；", gist: "模块A" },
          { feature_id: "1.2", is_inventive_point: true, verbatim_text: "模块B。", gist: "模块B" },
        ]},
        { claim_no: 2, parent_claim_no: 1, features: [
          { feature_id: "2.0", is_inventive_point: false, verbatim_text: "根据权利要求1所述的系统，还包括模块C。", gist: "前序" },
        ]},
        { claim_no: 3, parent_claim_no: 2, features: [
          { feature_id: "3.0", is_inventive_point: false, verbatim_text: "根据权利要求2所述的系统，", gist: "前序" },
          { feature_id: "3.1", is_inventive_point: true, verbatim_text: "还包括模块D。", gist: "模块D" },
        ]},
      ],
    }), (e) => e.code === "INVALID_CHARTER");

    handleCharter(db, {
      action: "save_feature_charter", case_id: "F1",
      claims: [
        { claim_no: 1, parent_claim_no: null, features: [
          { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种系统，", gist: "系统" },
          { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括模块A；", gist: "模块A" },
          { feature_id: "1.2", is_inventive_point: true, verbatim_text: "模块B。", gist: "模块B" },
        ]},
        { claim_no: 2, parent_claim_no: 1, features: [
          { feature_id: "2.0", is_inventive_point: false, verbatim_text: "根据权利要求1所述的系统，", gist: "前序" },
          { feature_id: "2.1", is_inventive_point: true, verbatim_text: "还包括模块C。", gist: "模块C" },
        ]},
        { claim_no: 3, parent_claim_no: 2, features: [
          { feature_id: "3.0", is_inventive_point: false, verbatim_text: "根据权利要求2所述的系统，", gist: "前序" },
          { feature_id: "3.1", is_inventive_point: true, verbatim_text: "还包括模块D。", gist: "模块D" },
        ]},
      ],
    });

    // B-C1: marking all primary claim features as certain_ck must fail with INVALID_INPUT
    assert.throws(() => handleAnalysis(db, {
      action: "save_feature_ck_assessments", case_id: "F1", claim_no: 1, stage: "pre_search",
      assessments: [
        { feature_id: "1.0", verdict: "certain_ck", rationale: "r" },
        { feature_id: "1.1", verdict: "certain_ck", rationale: "r" },
        { feature_id: "1.2", verdict: "certain_ck", rationale: "r" },
      ],
    }), (e) => e.code === "INVALID_INPUT");

    // B-L5: shrinking target_claims prunes out-of-scope pre_search CK assessments
    handleAnalysis(db, {
      action: "save_feature_ck_assessments", case_id: "F1", claim_no: 1, stage: "pre_search",
      assessments: [{ feature_id: "3.1", verdict: "certain_ck", rationale: "temp" }],
    });
    handleAnalysis(db, {
      action: "save_analysis", case_id: "F1", claim_no: 1, target_claims: [1, 2],
      technical_field: "控制", effect_field: "控制", elements: [{ element_no: 1, name: "模块A" }],
    });
    assert.equal(handleAnalysis(db, { action: "get_analysis", case_id: "F1", claim_no: 1 }).ck_assessments.pre_search.length, 0);

    // B-M3: >800 round reports narrow_query_required (400..800 is soft-truncated)
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "F1", claim_no: 1, database: "CNTXT", round: 1,
      level: "L1", strategy_group: "G1", query: 'G06F1/00/IC AND PD < "2024.06.01"', session_id: "S-400", total_hits: 900,
    });
    const rNarrow = handleSearchCoord(db, { action: "get_round_summary", case_id: "F1", claim_no: 1, database: "CNTXT", round: 1 });
    assert.equal(rNarrow.adaptive_feedback.round_outcome, "narrow_query_required");

    // Record actionable Round 2 (2 shards: 220 hits -> Option B)
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "F1", claim_no: 1, database: "CNTXT", round: 2,
      level: "L1", strategy_group: "G1", query: 'G06F1/02/IC AND PD < "2024.06.01"', session_id: "S-220", total_hits: 220,
    });
    // B-M6: single-cluster metadata backfill fills blank title/anId from second hit
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "F1", claim_no: 1, database: "DWPI", round: 2,
      level: "L1", strategy_group: "G1", query: 'G06F1/02/IC AND PD < "2024.06.01"', session_id: "S-DWPI-2", total_hits: 50,
    });
    const c1 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "F1", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN9001A", title: "(untitled)" }, { pn_id: "CN9002A", title: "A-doc" }],
    });
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "F1", claim_no: 1, database: "DWPI", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN9001A", an_id: "CN202210009001.1", title: "Real Title" }],
    });
    const backfilled = plainRow(db.prepare("SELECT title, raw_an_id FROM patent_documents WHERE doc_key = 'CN9001A'").get());
    assert.equal(backfilled.title, "Real Title");
    assert.equal(backfilled.raw_an_id, "CN202210009001.1");

    const bid = c1.reader_batches[0].batch_id;
    // B-H2: A-doc disclosing 1.0 only must NOT refute claim 1 even when 1.1/1.2 are ck_refutable
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "F1", claim_no: 1, database: "CNTXT", batch_id: bid, doc_key: "CN9002A",
      doc_profile: { field_proximity: "adjacent", problem_alignment: "related", d1_fitness: "poor" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "系统" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "not_disclosed" },
        { feature_id: "2.1", status: "not_disclosed" },
      ],
    });
    // B-H5: finish_reader_batch marks 1-done + 1-released as 'partial' and retry does NOT overwrite to 'completed'
    const fin1 = handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: "F1", claim_no: 1, database: "CNTXT", batch_id: bid,
    });
    assert.equal(fin1.status, "partial");
    const fin2 = handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: "F1", claim_no: 1, database: "CNTXT", batch_id: bid,
    });
    assert.equal(fin2.status, "partial");

    // B-H4: finish_library rejects while shard 1/2 remain incomplete
    assert.throws(() => handleSearchCoord(db, {
      action: "finish_library", case_id: "F1", claim_no: 1, database: "CNTXT", stop_reason: "library_done",
    }), (e) => e.code === "PREMATURE_LIBRARY_STOP" && e.details.incomplete_shards.length === 2);

    // Record a Y doc disclosing 1.0, 1.1, 1.2 (leaving 2.1 uncovered), mark 2.1 requires_search, then disclose 2.1 -> clears requires_search_features
    const cY = handleReaderCoord(db, {
      action: "claim_documents", case_id: "F1", claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN9003A", title: "Y doc" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "F1", claim_no: 1, database: "CNTXT", batch_id: cY.reader_batches[0].batch_id, doc_key: "CN9003A",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "系统" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "模块A" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "模块B" },
        { feature_id: "2.1", status: "not_disclosed" },
      ],
    });
    handleAnalysis(db, {
      action: "save_feature_ck_assessments", case_id: "F1", claim_no: 1, stage: "post_search",
      assessments: [{ feature_id: "2.1", verdict: "requires_search", technical_problem: "p", rationale: "need search" }],
    });
    assert.deepEqual(handleSummary(db, { action: "get_case_summary", case_id: "F1", claim_no: 1 }).common_knowledge.requires_search_features, ["2.1"]);

    // B-M2: Phase-2 round reopens library_runs after finish_library(stop_reason: "error")
    handleSearchCoord(db, { action: "finish_library", case_id: "F1", claim_no: 1, database: "CNTXT", stop_reason: "error", preliminary: true });
    // Clear Round 2 reader progress before starting Phase-2 Round 3 (PREVIOUS_ROUND_INCOMPLETE barrier).
    db.prepare("UPDATE reader_batches SET status = 'completed' WHERE case_id = 'F1' AND database = 'CNTXT' AND round = 2 AND status IN ('pending', 'running')").run();
    db.prepare("UPDATE reader_shards SET status = 'completed', slice_status = 'exhausted' WHERE case_id = 'F1' AND database = 'CNTXT' AND round = 2").run();
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "F1", claim_no: 1, database: "CNTXT", round: 3,
      level: "L2", strategy_group: "G2", query: 'G06F1/04/IC AND PD < "2024.06.01"', session_id: "S-P2", total_hits: 10,
    });
    assert.equal(plainRow(db.prepare("SELECT library_status FROM library_runs WHERE case_id = 'F1' AND database = 'CNTXT'").get()).library_status, "running");

    // B-H1: disclosing 2.1 clears requires_search_features
    const cY2 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "F1", claim_no: 1, database: "CNTXT", round: 3, shard_index: 1,
      candidates: [{ pn_id: "CN9004A", title: "Y2 doc" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "F1", claim_no: 1, database: "CNTXT", batch_id: cY2.reader_batches[0].batch_id, doc_key: "CN9004A",
      doc_profile: { field_proximity: "same", problem_alignment: "related", d1_fitness: "moderate" },
      evaluations: [
        { feature_id: "1.0", status: "not_disclosed" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "not_disclosed" },
        { feature_id: "2.1", status: "disclosed", paragraphs: ["[0005]"], summary: "模块C" },
      ],
    });
    const finalSum = handleSummary(db, { action: "get_case_summary", case_id: "F1", claim_no: 1 });
    assert.deepEqual(finalSum.common_knowledge.requires_search_features, []);
    assert.equal(finalSum.effective_verdict.all_target_claims_refuted, true);
  } finally {
    close();
  }
});
