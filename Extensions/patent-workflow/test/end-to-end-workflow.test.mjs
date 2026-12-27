import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { handleAnalysis, handleApplication, handleCharter } from "../src/case-handlers.mjs";
import { openDatabase } from "../src/db.mjs";
import { handleReaderCoord } from "../src/reader-handlers.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { handleSummary } from "../src/summary-handlers.mjs";

test("full end-to-end patent workflow computes cross-library Y combination, conflicts, and dedup stats", () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-e2e-"));
  const db = openDatabase(join(dir, "w.sqlite"));
  try {
    const app = handleApplication(db, {
      action: "save_application",
      title: "基于激光雷达的高空抛物检测装置",
      application_number: "202310123456.7",
      cutoff_date: "2023-05-01",
      claims: [
        { claim_no: 1, text: "一种高空抛物检测装置，包括激光雷达模块和事件触发上传模块。" },
        { claim_no: 2, text: "根据权利要求1所述的装置，其特征在于，还包括防水壳体。" },
      ],
      description: {
        technical_field: "安防监控领域",
        background: "现有摄像头易漏检",
        summary: "利用点云与事件触发上传",
        drawings: "图1为结构示意图",
        embodiments: "具体实施方式详细描述",
      },
    });
    assert.equal(app.case_id, "CN202310123456");
    assert.equal(app.cutoff_date, "2023.05.01");

    // Bounded section slice read
    const sliced = handleApplication(db, {
      action: "get_application",
      case_id: app.case_id,
      claim_no: 1,
      sections: ["summary"],
      section_offset: 0,
      section_limit: 4,
    });
    assert.equal(sliced.description.summary, "利用点云");
    assert.equal(sliced.section_lengths.summary, 11);

    handleAnalysis(db, {
      action: "save_analysis",
      case_id: app.case_id,
      claim_no: 1,
      technical_field: "安防监控",
      technical_problem: "现有摄像头易漏检",
      inventive_concept: "激光雷达点云结合事件触发上传降低漏检",
      key_means: "激光雷达模块与事件触发上传模块协同",
      technical_effect: "降低漏检与带宽占用",
      effect_field: "安防监控",
      effect_improvements: ["激光雷达点云判定", "事件触发上传"],
      elements: [
        { element_no: 1, name: "安防监控" },
        { element_no: 2, name: "激光雷达点云判定" },
        { element_no: 3, name: "事件触发上传" },
      ],
    });

    handleAnalysis(db, {
      action: "save_classifications",
      case_id: app.case_id,
      claim_no: 1,
      elements: [
        { element_no: 1, ipc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H04N7/18", meaning: "闭路电视" }] }], cpc: [] },
        { element_no: 2, ipc: [{ path: [{ code: "G", meaning: "物理" }, { code: "G01S17/58", meaning: "速度或轨迹测定" }] }], cpc: [] },
        { element_no: 3, ipc: [], cpc: [{ path: [{ code: "G", meaning: "物理" }, { code: "G08B13/19669", meaning: "事件触发存储" }] }] },
      ],
    });

    handleAnalysis(db, {
      action: "save_keywords",
      case_id: app.case_id,
      claim_no: 1,
      elements: [
        { element_no: 1, zh: ["监控", "安防", "闭路", "视频", "摄像"], en: ["cctv", "monitor", "surveillance", "video", "camera"] },
        { element_no: 2, zh: ["雷达", "点云", "激光", "轨迹", "抛物"], en: ["lidar", "pointcloud", "laser", "trajectory", "falling"] },
        { element_no: 3, zh: ["事件", "触发", "上传", "录制", "存储"], en: ["event", "trigger", "upload", "record", "storage"] },
      ],
    });

    const charter = handleCharter(db, {
      action: "save_feature_charter",
      case_id: app.case_id,
      claims: [
        {
          claim_no: 1,
          parent_claim_no: null,
          features: [
            { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种高空抛物检测装置，", gist: "高空抛物检测装置" },
            { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括激光雷达模块", gist: "激光雷达模块" },
            { feature_id: "1.2", is_inventive_point: true, verbatim_text: "和事件触发上传模块。", gist: "事件触发上传模块" },
          ],
        },
        {
          claim_no: 2,
          parent_claim_no: 1,
          features: [
            { feature_id: "2.0", is_inventive_point: false, verbatim_text: "根据权利要求1所述的装置，", gist: "引用前述独立权利要求的全部特征" },
            { feature_id: "2.1", is_inventive_point: false, verbatim_text: "其特征在于，还包括防水壳体。", gist: "防水壳体" },
          ],
        },
      ],
    });
    assert.equal(charter.status, "completed");

    // Re-saving returns skipped
    assert.equal(handleCharter(db, { action: "save_feature_charter", case_id: app.case_id, claims: [] }).status, "skipped");

    handleSearchCoord(db, {
      action: "save_baseline",
      case_id: app.case_id,
      claim_no: 1,
      element_id: "EID-42",
      reference_kind: "application_number",
      reference: "202310123456.7",
    });

    const statusBefore = handleSummary(db, { action: "get_workflow_status", case_id: app.case_id, claim_no: 1 });
    assert.equal(statusBefore.stages.application.done, true);
    assert.equal(statusBefore.stages.analysis.done, true);
    assert.equal(statusBefore.stages.classifications.done, true);
    assert.equal(statusBefore.stages.keywords.done, true);
    assert.equal(statusBefore.stages.charter.done, true);
    assert.equal(statusBefore.stages.baseline.done, true);

    const ctx = handleSearchCoord(db, { action: "get_search_context", case_id: app.case_id, claim_no: 1, database: "CNTXT" });
    assert.equal(ctx.cutoff_date, "2023.05.01");
    assert.equal(ctx.baseline.element_id, "EID-42");

    // Record CNTXT and DWPI rounds
    const cnRound = handleSearchCoord(db, {
      action: "record_search_round",
      case_id: app.case_id,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      level: "L1",
      strategy_group: "组1",
      query: 'G01S17/58/IC AND (上传 3D 事件)/BA AND PD < "2023.05.01"',
      session_id: "CN-S1",
      total_hits: 30,
      covered_features: ["1.1"],
      residual_features: ["1.2"],
    });
    assert.equal(cnRound.shard_plan.shard_count, 1);

    handleSearchCoord(db, {
      action: "record_search_round",
      case_id: app.case_id,
      claim_no: 1,
      database: "DWPI",
      round: 1,
      level: "L1",
      strategy_group: "组1",
      query: 'G08B13/19669/CPC AND (lidar 5D trajector+)/BI AND PD < "2023.05.01"',
      session_id: "DW-S1",
      total_hits: 25,
      covered_features: ["1.2"],
      residual_features: ["1.1"],
    });

    // CNTXT finds Y1 covering 1.1 + irrelevant D_TRASH + unavailable D_UNAVAIL
    const cnClaim = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: app.case_id,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      candidates: [
        { pn_id: "CN1001A", title: "Y1 doc", sim_val: 92 },
        { pn_id: "CN9000A", title: "Irrelevant", sim_val: 70 },
        { pn_id: "CN8000A", title: "No full text", sim_val: 88 },
      ],
    });
    assert.equal(cnClaim.results.length, 3);
    handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: app.case_id,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      batch_id: cnClaim.results[0].batch_id,
      doc_key: "CN1001A",
      outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0003]"], summary: "公开检测装置" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0012]"], summary: "激光雷达获取点云" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    });
    handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: app.case_id,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      batch_id: cnClaim.results[1].batch_id,
      doc_key: "CN9000A",
      outcome: "irrelevant",
      reason: "无关农机",
    });
    handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: app.case_id,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      batch_id: cnClaim.results[2].batch_id,
      doc_key: "CN8000A",
      outcome: "unavailable",
      reason: "未收录全文",
    });
    handleReaderCoord(db, {
      action: "finish_shard",
      case_id: app.case_id,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      slice_status: "exhausted",
      pages_read: [1, 2],
      term_hints_zh: ["抛射"],
      term_hints_en: ["projectile"],
    });

    // DWPI skips CN9000A automatically and finds Y2 covering 1.2!
    const dwClaim = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: app.case_id,
      claim_no: 1,
      database: "DWPI",
      round: 1,
      shard_index: 1,
      candidates: [
        { pn_id: "CN9000B", title: "Irrelevant grant" },
        { pn_id: "US2002A1", title: "Y2 doc", sim_val: 89 },
      ],
    });
    assert.equal(dwClaim.results[0].decision, "SKIP_IRRELEVANT");
    assert.equal(dwClaim.results[1].decision, "CLAIMED");
    handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: app.case_id,
      claim_no: 1,
      database: "DWPI",
      round: 1,
      shard_index: 1,
      batch_id: dwClaim.results[1].batch_id,
      doc_key: "US2002A1",
      outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "related", d1_fitness: "moderate" },
      evaluations: [
        { feature_id: "1.0", status: "not_disclosed" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0045]"], summary: "event-triggered upload" },
      ],
    });
    handleReaderCoord(db, {
      action: "finish_shard",
      case_id: app.case_id,
      claim_no: 1,
      database: "DWPI",
      round: 1,
      shard_index: 1,
      slice_status: "exhausted",
      pages_read: [1, 2],
    });

    assert.throws(
      () => handleSearchCoord(db, { action: "finish_library", case_id: app.case_id, claim_no: 1, database: "CNTXT", stop_reason: "library_done" }),
      (e) => e.code === "PREMATURE_LIBRARY_STOP",
    );
    assert.throws(
      () => handleSearchCoord(db, { action: "finish_library", case_id: app.case_id, claim_no: 1, database: "DWPI", stop_reason: "library_done" }),
      (e) => e.code === "PREMATURE_LIBRARY_STOP",
    );
    handleSearchCoord(db, { action: "finish_library", case_id: app.case_id, claim_no: 1, database: "CNTXT", stop_reason: "max_rounds", max_rounds: 1 });
    handleSearchCoord(db, { action: "finish_library", case_id: app.case_id, claim_no: 1, database: "DWPI", stop_reason: "max_rounds", max_rounds: 1, preliminary: true });

    // Cross-library disagreement check: record a second evaluation for CN1001A under DWPI directly
    handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: app.case_id,
      claim_no: 1,
      database: "DWPI",
      round: 1,
      shard_index: 1,
      doc_key: "CN1001A",
      outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0003]"], summary: "公开检测装置" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    });

    const summary = handleSummary(db, { action: "get_case_summary", case_id: app.case_id, claim_no: 1 });
    assert.equal(summary.complete_inventive_cover, true);
    assert.deepEqual(summary.y_combinations[0].doc_keys, ["CN1001A", "US2002A1"]);
    assert.deepEqual(summary.uncovered_inventive_points, []);
    assert.equal(summary.dedup_stats.duplicate_reads_prevented, 1);
    assert.equal(summary.manual_attention.unavailable_documents.length, 1);
    assert.deepEqual(summary.manual_attention.max_rounds_libraries, ["CNTXT", "DWPI"]);
    assert.deepEqual(summary.manual_attention.preliminary_libraries, ["DWPI"]);
    assert.equal(summary.manual_attention.conflicts.length, 1);
    assert.equal(summary.manual_attention.conflicts[0].doc_key, "CN1001A");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
