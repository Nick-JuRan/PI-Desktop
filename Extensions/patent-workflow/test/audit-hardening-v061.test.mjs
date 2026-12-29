/**
 * Regression test suite for v0.6.1 audit hardening fixes:
 * - BUG-1c: resolveBestFullTextPnId skips unavailable DBs and prioritizes evaluated_database
 * - BUG-2: unified effective reader gaps (disqualified X, requires_search, arbiter_exposed_gaps) + irrelevant rescue parity in get_reader_batch
 * - BUG-3: rebound early-stop prevention requires post-disqualification new X/Y prior art
 * - BUG-4: Phase-1 omitted pair detection + range-aware paragraph recheck matching
 * - BUG-5: CNIPA Chinese sequence ellipsis, official bracketed/numbered section headers, explicit claim headers & nested sub-lists
 * - BUG-6: get_case_summary demotes disqualified X docs consistently across all summary surfaces
 * - BUG-9: isCircularProblemSnippet respects antiCircularitySnippetLength for CJK text
 * - BUG-10b: get_workflow_status reports charter.pre_search_ck_pending
 * - P1 #11: get_search_context exposes sanitized analysis fields and abstract
 * - Arbiter brief completeness: parent_claim_nos and pre_search_certain_ck rationales
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { findTruncationMarker, parseApplicationText } from "../src/application-parser.mjs";
import { handleArbiter, handleArbiterCoord } from "../src/arbiter-handlers.mjs";
import { computeBlindRecheckPrompts, resolveBestFullTextPnId } from "../src/arbiter-packs.mjs";
import { loadActiveReboundContext, loadArbiterReboundSignals } from "../src/arbiter-state.mjs";
import { isCircularProblemSnippet } from "../src/arbiter-validation.mjs";
import { handleAnalysis, handleApplication, handleCharter } from "../src/case-handlers.mjs";
import { formatScopeFeature } from "../src/claim-scope.mjs";
import { WORKFLOW_CONFIG } from "../src/config.mjs";
import { openDatabase, plainRow } from "../src/db.mjs";
import { mergeDocClusters } from "../src/doc-clusters.mjs";
import { handleGetReaderBatch, loadShardBatchesSummary } from "../src/reader-batches.mjs";
import { handleReaderCoord } from "../src/reader-handlers.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { evaluateLibraryStop } from "../src/sharding.mjs";
import { handleSummary } from "../src/summary-handlers.mjs";

const STRONG_PROFILE = {
  field_proximity: "same",
  problem_alignment: "same",
  d1_fitness: "strong",
};

function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), "pw-audit-v061-"));
  const db = openDatabase(join(dir, "workflow.sqlite"));
  try {
    return fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedBaseCase(db, {
  caseId = "AUDIT_CASE",
  targetClaims = [1, 2],
  withMultiDep = false,
  preSearchCk = [],
} = {}) {
  const claims = [
    { claim_no: 1, text: "一种双层隔热保温杯，包括真空夹层壳体；以及导热平衡阀。" },
    ...(targetClaims.includes(2)
      ? [{ claim_no: 2, text: "根据权利要求1所述的双层隔热保温杯，还包括磁吸防烫杯盖。" }]
      : []),
    ...(withMultiDep
      ? [{ claim_no: 3, text: "根据权利要求1或2所述的双层隔热保温杯，还包括温度指示灯。" }]
      : []),
  ];
  handleApplication(db, {
    action: "save_application",
    case_id: caseId,
    title: "双层隔热保温杯",
    application_number: "202410999888.1",
    filing_date: "2024.06.01",
    abstract: "本发明[0001]提供一种双层隔热保温杯，提升保温性能。",
    claims,
    description: {
      technical_field: "日用保温容器技术领域",
      background: "现有保温杯易产生负压导致杯盖难以开启。",
      summary: "采用真空夹层壳体与导热平衡阀。",
      drawings: "图1为结构示意图。",
      embodiments: "具体实施例中壳体抽真空，杯盖内置硅胶导热平衡阀。",
    },
  });
  handleAnalysis(db, {
    action: "save_analysis",
    case_id: caseId,
    claim_no: 1,
    target_claims: withMultiDep ? [1, 2, 3] : targetClaims,
    technical_field: "日用保温容器",
    technical_problem: "解决高温液体产生负压导致杯盖难以开启的问题",
    inventive_concept: "在真空夹层壳体基础上结合导热平衡阀泄压",
    algorithm_flow: "气压升高->平衡阀微开泄压->恢复常压",
    key_means: "双层真空壳体与弹性硅胶平衡阀协同",
    technical_effect: "同时实现长效保温与单手轻松开盖",
    effect_field: "日用保温容器",
    effect_improvements: ["消除负压卡死", "降低热量散失"],
    pre_search_ck: preSearchCk,
    elements: [{ element_no: 1, name: "导热平衡阀" }],
  });
  const charterClaims = [
    {
      claim_no: 1,
      parent_claim_no: null,
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种双层隔热保温杯，", gist: "双层隔热保温杯" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括真空夹层壳体；", gist: "真空夹层壳体" },
        { feature_id: "1.2", is_inventive_point: true, verbatim_text: "以及导热平衡阀。", gist: "导热平衡阀" },
      ],
    },
  ];
  if (targetClaims.includes(2)) {
    charterClaims.push({
      claim_no: 2,
      parent_claim_no: 1,
      features: [
        { feature_id: "2.0", is_inventive_point: false, verbatim_text: "根据权利要求1所述的双层隔热保温杯，", gist: "引用权1" },
        { feature_id: "2.1", is_inventive_point: true, verbatim_text: "还包括磁吸防烫杯盖。", gist: "磁吸防烫杯盖" },
      ],
    });
  }
  if (withMultiDep) {
    charterClaims.push({
      claim_no: 3,
      parent_claim_no: 1,
      parent_claim_nos: [1, 2],
      features: [
        { feature_id: "3.0", is_inventive_point: false, verbatim_text: "根据权利要求1或2所述的双层隔热保温杯，", gist: "引用权1或2" },
        { feature_id: "3.1", is_inventive_point: true, verbatim_text: "还包括温度指示灯。", gist: "温度指示灯" },
      ],
    });
  }
  handleCharter(db, { action: "save_feature_charter", case_id: caseId, claims: charterClaims });
  return caseId;
}

test("BUG-5: findTruncationMarker allows CNIPA inline enumerations/sequences and still rejects true truncation", () => {
  const validTexts = [
    "依次执行步骤S1、步骤S2……步骤Sn输出最终特征。",
    "包括第1层、第2层……第N层复合隔热结构。",
    "实时采集温度、压力……等参数进行闭环调节。",
    "所述添加剂质量百分比为0.1%……10%。",
    "输入向量元素为x1……xn，权重系数为A1……An，状态为S1……Sn。",
    "分别设置第一电极、第二电极……第N电极。",
    "步骤S1、步骤S2、……、步骤Sn按周期循环执行。",
    "传感器1、传感器2……传感器N并联接入采集总线。",
    "采样序列满足1, 2, ..., n。",
  ];
  for (const text of validTexts) {
    assert.equal(findTruncationMarker(text), null, `should allow inline CNIPA sequence: ${text}`);
  }

  const invalidTexts = [
    "所述控制器包括处理模块……",
    "第1层、第2层……\n第N层位于顶部",
    "步骤S1、步骤S2……（略）",
    "温度、压力……等（略）",
    "此处省略步骤S1、步骤S2……步骤Sn",
    "以下略",
    "其余实施例略",
    "omitted for brevity",
    "rest omitted",
    "包括外壳与电源模块...",
  ];
  for (const text of invalidTexts) {
    assert.notEqual(findTruncationMarker(text), null, `should reject truncation: ${text}`);
  }
});

test("BUG-5: parseApplicationText parses CNIPA bracketed/numbered headings, explicit claim headers, and nested sub-lists", () => {
  const cnipaText = [
    "发明名称：一种多级信号处理方法",
    "申请号：202410123456.7",
    "申请日：2024.05.01",
    "【说明书摘要】",
    "本发明公开了一种多级信号处理方法。",
    "【权利要求书】",
    "【权利要求1】 一种多级信号处理方法，其特征在于包括采集原始信号并滤波。",
    "权利要求 2：根据权利要求1所述的方法，还包括自适应降噪。",
    "权利要求3. 根据权利要求2所述的方法，还包括频谱变换。",
    "4. 根据权利要求3所述的方法，还包括特征提取。",
    "5. 根据权利要求4所述的方法，其特征在于所述特征提取包括以下步骤：",
    "1) 对频谱分帧；",
    "2) 计算帧能量；",
    "3) 提取过零率；",
    "4) 计算梅尔系数；",
    "5) 进行归一化；",
    "6) 输出特征向量。",
    "6. 根据权利要求5所述的方法，其特征在于还包括分类输出。",
    "[0001] 【技术领域】",
    "[0002] 技术领域中存在噪声干扰难题，本发明涉及数字信号处理。",
    "[0003] 一、背景技术",
    "[0004] 传统滤波方案信噪比低。",
    "（二）发明内容",
    "[0005] 本发明采用六步特征提取。",
    "(3) 附图说明",
    "[0006] 图1为方法流程图。",
    "## **4、具体实施方式**",
    "[0007] 具体实施方式采用步骤S1、步骤S2……步骤Sn完成处理。",
  ].join("\n");

  const parsed = parseApplicationText(cnipaText);
  assert.equal(parsed.abstract, "本发明公开了一种多级信号处理方法。");
  assert.equal(parsed.claims.length, 6);
  assert.deepEqual(parsed.claims.map((c) => c.claim_no), [1, 2, 3, 4, 5, 6]);
  assert.match(parsed.claims[4].claim_text, /1\) 对频谱分帧；/);
  assert.match(parsed.claims[4].claim_text, /6\) 输出特征向量。/);
  assert.match(parsed.claims[5].claim_text, /^根据权利要求5所述的方法/);
  assert.match(parsed.description.technical_field, /数字信号处理/);
  assert.match(parsed.description.background, /传统滤波方案/);
  assert.match(parsed.description.summary, /六步特征提取/);
  assert.match(parsed.description.drawings, /图1为方法流程图/);
  assert.match(parsed.description.embodiments, /步骤S1、步骤S2……步骤Sn/);

  // Standard Chinese dunhao claim numbering and English Claim headers parse cleanly too.
  const dunhao = parseApplicationText([
    "发明名称：顿号权项测试",
    "权利要求书",
    "1、一种检测装置，包括壳体。",
    "2、根据权利要求1所述的检测装置，还包括底座。",
  ].join("\n"));
  assert.deepEqual(dunhao.claims.map((c) => c.claim_no), [1, 2]);

  const enClaims = parseApplicationText([
    "Title: Signal Processor",
    "Claims",
    "Claim 1. A signal processor comprising a filter.",
    "Claim 2: The signal processor of claim 1, further comprising a classifier.",
  ].join("\n"));
  assert.deepEqual(enClaims.claims.map((c) => c.claim_no), [1, 2]);
});

test("BUG-1c & arbiter brief completeness: resolveBestFullTextPnId skips unavailable DBs, prefers evaluated_database, and brief includes parent_claim_nos & pre_search_certain_ck", () => {
  withTempDb((db) => {
    const caseId = seedBaseCase(db, {
      caseId: "BUG1C_CASE",
      withMultiDep: true,
      preSearchCk: [{ feature_hint: "温度指示灯", rationale: "常规状态指示元件" }],
    });
    handleAnalysis(db, {
      action: "save_feature_ck_assessments",
      case_id: caseId,
      claim_no: 1,
      stage: "pre_search",
      assessments: [{ feature_id: "3.1", verdict: "certain_ck", rationale: "温度指示灯属于[0008]常规状态提示部件" }],
    });

    const now = Date.now();
    // US doc hit in CNTXT (unavailable!), ENTXTC, and ENTXT (evaluated_database).
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, raw_pn_id, title, status, verdict_type,
        evaluated_database, unavailable_databases_json, field_proximity, problem_alignment, d1_fitness,
        disclosed_features_json, missing_features_json, created_at, updated_at
      ) VALUES (?, 1, 'US20240100A1', 'US20240100A1', 'US20240100A1_DWPI', 'Insulated Cup', 'evaluated', 'X',
        'ENTXT', '["CNTXT"]', 'same', 'same', 'strong', '["1.0","1.1","1.2","2.0","2.1"]', '[]', ?, ?)
    `).run(caseId, now, now);
    const insHit = db.prepare(`
      INSERT INTO document_library_hits (
        case_id, claim_no, doc_key, database, round, shard_index, raw_pn_id, action, updated_at
      ) VALUES (?, 1, 'US20240100A1', ?, 1, 1, ?, 'evaluated', ?)
    `);
    insHit.run(caseId, "CTTXT", "PN_CNTXT_FAIL", now);
    insHit.run(caseId, "ENTXTC", "PN_ENTXTC_ALT", now);
    insHit.run(caseId, "ENTXT", "PN_ENTXT_EVAL", now);
    for (const fid of ["1.0", "1.1", "1.2", "2.0", "2.1"]) {
      db.prepare(`
        INSERT INTO feature_evaluations (
          case_id, claim_no, doc_key, database, feature_id, status, disclosure_mode,
          paragraphs_json, summary, round, shard_index, updated_at
        ) VALUES (?, 1, 'US20240100A1', 'ENTXT', ?, 'disclosed', 'explicit', '["[0010]"]', 'disclosed', 1, 1, ?)
      `).run(caseId, fid, now);
    }

    // evaluated_database='ENTXT' wins ahead of ENTXTC and unavailable CNTXT (CTTXT alias).
    const docRow = {
      doc_key: "US20240100A1",
      primary_pn: "US20240100A1",
      raw_pn_id: "US20240100A1_DWPI",
      evaluated_database: "ENTXT",
      unavailable_databases_json: '["CNTXT"]',
    };
    assert.equal(resolveBestFullTextPnId(db, caseId, 1, docRow), "PN_ENTXT_EVAL");

    // When evaluated_database is abstract-only ('DWPI'), unavailable CNTXT is skipped -> ENTXTC beats ENTXT by fullTextPriority.
    assert.equal(
      resolveBestFullTextPnId(db, caseId, 1, { ...docRow, evaluated_database: "DWPI" }),
      "PN_ENTXTC_ALT",
    );

    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    assert.equal(prep.packs.length, 1);
    const brief = handleArbiter(db, {
      action: "get_arbitration_brief",
      case_id: caseId,
      claim_no: 1,
      pack_id: prep.packs[0].pack_id,
    });
    assert.equal(brief.candidate_documents[0].pn_id, "PN_ENTXT_EVAL");
    const feat31 = brief.target_features.find((f) => f.feature_id === "3.1");
    assert.deepEqual(feat31.parent_claim_nos, [1, 2]);
    assert.deepEqual(brief.pre_search_certain_ck_ids, ["3.1"]);
    assert.deepEqual(brief.pre_search_certain_ck, [
      { feature_id: "3.1", rationale: "温度指示灯属于常规状态提示部件" },
    ]);

    // formatScopeFeature stays safe when passed directly as `.map(formatScopeFeature)`.
    const mapped = [{ feature_id: "1.1", claim_no: 1, parent_claim_no: null, is_inventive_point: 1, verbatim_text: "v", gist: "g" }]
      .map(formatScopeFeature);
    assert.equal("parent_claim_nos" in mapped[0], false);
  });
});

test("BUG-4: computeBlindRecheckPrompts catches omitted pairs and handles paragraph ranges without spurious loops", () => {
  withTempDb((db) => {
    const caseId = seedBaseCase(db, { caseId: "BUG4_CASE", targetClaims: [1] });
    const now = Date.now();
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, raw_pn_id, title, status, verdict_type,
        evaluated_database, field_proximity, problem_alignment, d1_fitness,
        disclosed_features_json, missing_features_json, created_at, updated_at
      ) VALUES (?, 1, 'D1', 'CN1001A', 'CN1001A', 'Cup', 'evaluated', 'X',
        'CNTXT', 'same', 'same', 'strong', '["1.0","1.1","1.2"]', '[]', ?, ?)
    `).run(caseId, now, now);
    const insEval = db.prepare(`
      INSERT INTO feature_evaluations (
        case_id, claim_no, doc_key, database, feature_id, status, disclosure_mode,
        paragraphs_json, summary, round, shard_index, updated_at
      ) VALUES (?, 1, 'D1', ?, ?, 'disclosed', 'explicit', ?, 'summary', 1, 1, ?)
    `);
    insEval.run(caseId, "CNTXT", "1.0", '["[0001]"]', now);
    insEval.run(caseId, "CNTXT", "1.1", '["[0011]-[0013]"]', now);
    insEval.run(caseId, "ENTXTC", "1.1", '["[0012]"]', now);
    insEval.run(caseId, "CNTXT", "1.2", '["[0020]"]', now);

    // Omitting feature 1.2 from verifiedFeatures MUST trigger Pass-1 recheck for [0020],
    // while verifying [0011]-[0013] on 1.1 MUST suppress spurious recheck for ENTXTC's [0012]!
    const prompts = computeBlindRecheckPrompts({
      db,
      caseId,
      claimNo: 1,
      candidateDocKeys: ["D1"],
      verifiedFeatures: [
        { doc_key: "D1", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "保温杯" },
        { doc_key: "D1", feature_id: "1.1", status: "disclosed", paragraphs: ["[0011]-[0013]"], evidence_quote_summary: "真空夹层" },
      ],
      activeFeatureIdSet: new Set(["1.0", "1.1", "1.2"]),
      docDisplayPnMap: new Map([["D1", "CN1001A"]]),
    });
    assert.deepEqual(prompts, [
      { doc_key: "D1", display_pn: "CN1001A", feature_id: "1.2", check_paragraphs: ["[0020]"] },
    ]);

    // Conversely, individual paragraphs [0011], [0012], [0013] cover range [0011]-[0013].
    const prompts2 = computeBlindRecheckPrompts({
      db,
      caseId,
      claimNo: 1,
      candidateDocKeys: ["D1"],
      verifiedFeatures: [
        { doc_key: "D1", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "保温杯" },
        { doc_key: "D1", feature_id: "1.1", status: "disclosed", paragraphs: ["[0011]", "[0012]", "[0013]"], evidence_quote_summary: "真空夹层" },
        { doc_key: "D1", feature_id: "1.2", status: "disclosed", paragraphs: ["[0020]"], evidence_quote_summary: "平衡阀" },
      ],
      activeFeatureIdSet: new Set(["1.0", "1.1", "1.2"]),
      docDisplayPnMap: new Map([["D1", "CN1001A"]]),
    });
    assert.deepEqual(prompts2, []);
  });
});

test("BUG-9: isCircularProblemSnippet respects configured antiCircularitySnippetLength (12) for CJK text", () => {
  const minLen = WORKFLOW_CONFIG.arbitration.antiCircularitySnippetLength;
  assert.equal(minLen, 12);
  // 11-char CJK technical phrase (< 12) must not falsely trigger circularity.
  const elevenChar = "负温度系数热敏电阻探头";
  assert.equal(elevenChar.length, 11);
  assert.equal(isCircularProblemSnippet(`如何利用${elevenChar}提升精度`, `如何利用${elevenChar}提升精度`, new Set(), elevenChar, minLen), false);
  // 12-char CJK copy (>= 12) triggers circularity.
  const twelveChar = "负温度系数热敏电阻传感探头";
  assert.ok(twelveChar.length >= 12);
  assert.equal(isCircularProblemSnippet(`如何利用${twelveChar}提升精度`, `如何利用${twelveChar}提升精度`, new Set(), twelveChar, minLen), true);
});

test("BUG-3 & P1 #11: rebound prevents early stop without post-disqualification X/Y prior art, and get_search_context exposes sanitized analysis fields", () => {
  withTempDb((db) => {
    const caseId = seedBaseCase(db, { caseId: "BUG3_CASE", targetClaims: [1] });
    const baseTs = Date.now() - 20_000;

    // P1 #11: get_search_context includes sanitized analysis fields and abstract (even if legacy DB rows contain [NNNN]).
    db.prepare(`
      UPDATE claim_analyses
      SET technical_problem = '解决[0005]高温液体产生负压导致杯盖难以开启的问题',
          effect_improvements_json = '["消除负压[0021]卡死","降低热量散失"]'
      WHERE case_id = ? AND claim_no = 1
    `).run(caseId);
    const ctx = handleSearchCoord(db, { action: "get_search_context", case_id: caseId, claim_no: 1, database: "CNTXT" });
    assert.equal(ctx.technical_problem, "解决高温液体产生负压导致杯盖难以开启的问题");
    assert.equal(ctx.inventive_concept, "在真空夹层壳体基础上结合导热平衡阀泄压");
    assert.equal(ctx.key_means, "双层真空壳体与弹性硅胶平衡阀协同");
    assert.equal(ctx.technical_effect, "同时实现长效保温与单手轻松开盖");
    assert.deepEqual(ctx.effect_improvements, ["消除负压卡死", "降低热量散失"]);
    assert.equal(ctx.abstract, "本发明提供一种双层隔热保温杯，提升保温性能。");
    assert.equal(ctx.algorithm_flow, "气压升高->平衡阀微开泄压->恢复常压");

    // Seed round 1 with 10 reviewed docs (2 Y docs covering 1.0..1.2 + 8 irrelevant docs -> depth = 10).
    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1,
      level: "L1", strategy_group: "G1", query: 'A47J41/02/IC AND PD < "2024.06.01"', session_id: "S1", total_hits: 30,
    });
    db.prepare("UPDATE search_rounds SET created_at = ? WHERE case_id = ? AND round = 1").run(baseTs, caseId);

    const claim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: Array.from({ length: 10 }, (_, i) => ({ pn_id: `CN100${i}A`, title: `Doc ${i}`, sim_val: 0.5 })),
    }, { nowMs: () => baseTs });
    const batchOf = (pn) => claim.results.find((r) => r.pn_id === pn).batch_id;
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: batchOf("CN1000A"), doc_key: "CN1000A", outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "保温杯" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "真空夹层" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    }, { nowMs: () => baseTs });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: batchOf("CN1001A"), doc_key: "CN1001A", outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "not_disclosed" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "导热平衡阀" },
      ],
    }, { nowMs: () => baseTs });
    for (let i = 2; i < 10; i += 1) {
      const pn = `CN100${i}A`;
      handleReaderCoord(db, {
        action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        batch_id: batchOf(pn), doc_key: pn, outcome: "irrelevant", reason: "无关容器",
      }, { nowMs: () => baseTs });
    }
    handleReaderCoord(db, {
      action: "finish_shard", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      slice_status: "exhausted", pages_read: [1, 2],
    }, { nowMs: () => baseTs });

    // Arbiter disqualifies the Y combo for teaching_away_or_incompatible with EMPTY distinguishing_features!
    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    assert.equal(prep.packs.length, 1);
    handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: prep.packs[0].pack_id, phase: 1,
      final_verdict: "disqualified", confidence_score: 92,
      disqualification_code: "teaching_away_or_incompatible",
      rebound_search_direction: "转向检索无反向教导的新平衡阀组合方案",
      verified_features: [
        { doc_key: "CN1000A", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "保温杯" },
        { doc_key: "CN1000A", feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "真空夹层" },
        { doc_key: "CN1001A", feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], evidence_quote_summary: "导热平衡阀但存在反向教导" },
      ],
    });
    const disqTs = baseTs + 5_000;
    db.prepare("UPDATE arbitration_verdicts SET updated_at = ? WHERE case_id = ?").run(disqTs, caseId);
    db.prepare("UPDATE arbitration_packs SET updated_at = ? WHERE case_id = ?").run(disqTs, caseId);

    // Round 2 is a 0-hit rebound round -> MUST NOT stop with library_done despite stale depth=10 and empty gaps!
    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 2,
      level: "L2", strategy_group: "G2", query: 'A47J41/02/IC AND (泄压)/BA AND PD < "2024.06.01"', session_id: "S2", total_hits: 0,
    });
    const sigZero = loadArbiterReboundSignals(db, caseId, 1, "CNTXT");
    assert.equal(sigZero.rebound_active, true);
    assert.equal(sigZero.post_rebound_new_x_count, 0);
    assert.equal(sigZero.post_rebound_new_valuable_count, 0);
    assert.deepEqual(sigZero.arbiter_exposed_gaps, []);

    const r2Summary = handleSearchCoord(db, {
      action: "get_round_summary", case_id: caseId, claim_no: 1, database: "CNTXT", round: 2, max_rounds: 6,
    });
    assert.equal(r2Summary.stop_decision.should_stop, false);
    assert.match(r2Summary.stop_decision.explanation, /new post-disqualification X\/Y prior art/);
    assert.throws(
      () => handleSearchCoord(db, {
        action: "finish_library", case_id: caseId, claim_no: 1, database: "CNTXT", stop_reason: "library_done", max_rounds: 6,
      }),
      (e) => e.code === "PREMATURE_LIBRARY_STOP",
    );

    // Round 3 finds a genuinely new post-disqualification Y doc -> allows library_done!
    const afterDisqTs = disqTs + 5_000;
    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 3,
      level: "L2", strategy_group: "G3", query: 'A47J41/02/IC AND (平衡阀)/BA AND PD < "2024.06.01"', session_id: "S3", total_hits: 10,
    });
    const r3Claim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 3, shard_index: 1,
      candidates: [{ pn_id: "CN2099A", title: "New Rebound Y", sim_val: 0.9 }],
    }, { nowMs: () => afterDisqTs });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 3, shard_index: 1,
      batch_id: r3Claim.reader_batches[0].batch_id, doc_key: "CN2099A", outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "not_disclosed" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0012]"], summary: "无反向教导的新平衡阀" },
      ],
    }, { nowMs: () => afterDisqTs });
    handleReaderCoord(db, {
      action: "finish_shard", case_id: caseId, claim_no: 1, database: "CNTXT", round: 3, shard_index: 1,
      slice_status: "exhausted", pages_read: [1],
    }, { nowMs: () => afterDisqTs });

    const sigFound = loadArbiterReboundSignals(db, caseId, 1, "CNTXT");
    assert.equal(sigFound.post_rebound_new_valuable_count, 1);
    const r3Summary = handleSearchCoord(db, {
      action: "get_round_summary", case_id: caseId, claim_no: 1, database: "CNTXT", round: 3, max_rounds: 6,
    });
    assert.equal(r3Summary.stop_decision.should_stop, true);
    assert.equal(r3Summary.stop_decision.stop_reason, "library_done");

    // Unit check: evaluateLibraryStop blocks stale docs when reboundActive=true & postReboundNewValuableCount=0.
    const unitBlocked = evaluateLibraryStop({
      cumulativeFullTextRead: 25, effectiveReviewed: 25,
      xDocsCount: 0, yDocsCount: 2, inventiveGapsCount: 0, activeGapsCount: 0,
      bestYComboCardinality: 2, hasQualifiedD1: true,
      reboundTargetRound: 2, reboundActive: true, postReboundNewXCount: 0, postReboundNewValuableCount: 0,
      allShardsExhausted: true, shardsComplete: true, currentRound: 2, maxRounds: 6,
    });
    assert.equal(unitBlocked.should_stop, false);
    assert.equal(unitBlocked.must_pivot, true);
  });
});

test("BUG-2, BUG-6, BUG-10b & irrelevant rescue parity: unified reader gaps, retained claim_features, batch irrelevant rescue, demoted X in summary, and pre_search_ck_pending", () => {
  withTempDb((db) => {
    const caseId = seedBaseCase(db, {
      caseId: "BUG2_6_10_CASE",
      targetClaims: [1, 2],
      preSearchCk: [{ feature_hint: "磁吸防烫杯盖", rationale: "常规杯盖附件" }],
    });

    // BUG-10b: pre_search_ck_pending is true until pre_search assessment is persisted in feature_ck_assessments.
    const statusPending = handleSummary(db, { action: "get_workflow_status", case_id: caseId, claim_no: 1 });
    assert.equal(statusPending.stages.charter.pre_search_ck_pending, true);

    const now = Date.now() - 10_000;
    for (const [dbName, sid] of [["DWPI", "S-DWPI"], ["CNTXT", "S-CNTXT"]]) {
      handleSearchCoord(db, {
        action: "record_search_round", case_id: caseId, claim_no: 1, database: dbName, round: 1,
        level: "L1", strategy_group: "G1", query: 'A47J41/02/IC AND PD < "2024.06.01"', session_id: sid, total_hits: 20,
      });
    }

    // Mark CN_RESCUE irrelevant in DWPI (abstract_only).
    const dwClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN_RESCUE", title: "Abstract Only Irrelevant", sim_val: 0.6 }],
    }, { nowMs: () => now });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      batch_id: dwClaim.reader_batches[0].batch_id, doc_key: "CN_RESCUE", outcome: "irrelevant", reason: "摘要信息不足",
    }, { nowMs: () => now });

    // Create an open CNTXT batch referencing CN_RESCUE and verify handleGetReaderBatch + loadShardBatchesSummary rescue it!
    db.prepare(`
      INSERT INTO reader_batches (
        case_id, claim_no, database, round, shard_index, batch_index, batch_id, docs_json, status, created_at, updated_at
      ) VALUES (?, 1, 'CNTXT', 1, 1, 1, 'R1-S1-B1', ?, 'pending', ?, ?)
    `).run(caseId, JSON.stringify([{ doc_key: "CN_RESCUE", pn_id: "CN_RESCUE" }]), now, now);
    const batchSummaries = loadShardBatchesSummary(db, caseId, 1, "CNTXT", 1, 1);
    assert.equal(batchSummaries[0].pending_count, 1);
    const rescuedBatch = handleGetReaderBatch(db, {
      caseId, claimNo: 1, database: "CNTXT", round: 1, shardIndex: 1, batchId: "R1-S1-B1",
      leaseTtlMs: 60_000, now: now + 100,
    });
    assert.equal(rescuedBatch.pending_docs.length, 1);
    assert.equal(rescuedBatch.pending_docs[0].rescued_from_irrelevant, true);
    assert.equal(rescuedBatch.pending_docs[0].rescue_reason, "abstract_only_tier");
    // User constraint: claim_features MUST remain present in get_reader_batch!
    assert.ok(Array.isArray(rescuedBatch.claim_features) && rescuedBatch.claim_features.length === 5);

    // Evaluate CN_FALSE_X as X in CNTXT, then disqualify it via arbiter exposing gap 2.1!
    const cnClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN_FALSE_X", title: "False X Cup", sim_val: 0.9 }],
    }, { nowMs: () => now + 200 });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: cnClaim.reader_batches[0].batch_id, doc_key: "CN_FALSE_X", outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "保温杯" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "真空夹层" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "导热平衡阀" },
        { feature_id: "2.0", status: "disclosed", paragraphs: ["[0001]"], summary: "引用权1" },
        { feature_id: "2.1", status: "disclosed", paragraphs: ["[0004]"], summary: "疑似磁吸杯盖" },
      ],
    }, { nowMs: () => now + 200 });
    // Also add post_search requires_search on 1.0 (non-inventive) -> should stay excluded once disclosed,
    // and disqualify CN_FALSE_X exposing 2.1.
    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: prep.packs[0].pack_id, phase: 1,
      final_verdict: "disqualified", confidence_score: 95,
      disqualification_code: "false_disclosure_in_reader",
      rebound_search_direction: "重新检索磁吸防烫杯盖文献",
      distinguishing_features: ["2.1"],
      verified_features: [
        { doc_key: "CN_FALSE_X", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "保温杯" },
        { doc_key: "CN_FALSE_X", feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "真空夹层" },
        { doc_key: "CN_FALSE_X", feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], evidence_quote_summary: "导热平衡阀" },
        { doc_key: "CN_FALSE_X", feature_id: "2.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "引用权1" },
        { doc_key: "CN_FALSE_X", feature_id: "2.1", status: "not_disclosed", rejection_note: "[0004]未公开磁吸防烫杯盖" },
      ],
    });

    // BUG-6: get_case_summary MUST NOT contradict itself!
    const summary = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.deepEqual(summary.x_documents, []);
    assert.deepEqual(summary.independent_x_documents, []);
    assert.equal(summary.d1_combinations[0].d1.verdict_type, "Y");
    assert.equal(summary.d1_combinations[0].d1.covers_all_target_claims, false);
    assert.equal(summary.complete_inventive_cover, false);
    assert.ok(summary.uncovered_inventive_points.includes("2.1"));
    assert.ok(summary.dependent_gaps.includes("2.1"));
    assert.equal(summary.effective_verdict.all_target_claims_refuted, false);
    assert.deepEqual(summary.dedup_stats.verdict_counts, { X: 0, Y: 1, A: 0 });
    const selectedDisq = summary.selected_documents.find((d) => d.doc_key === "CN_FALSE_X");
    assert.ok(selectedDisq);
    assert.equal(selectedDisq.verdict_type, "Y");
    assert.equal(selectedDisq.disqualified_x, true);

    const summaryFull = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, detail: "full" });
    const matrixDisq = summaryFull.merged_matrix.find((d) => d.doc_key === "CN_FALSE_X");
    assert.ok(matrixDisq);
    assert.equal(matrixDisq.verdict_type, "Y");
    assert.equal(matrixDisq.disqualified_x, true);

    // BUG-2: all 4 reader surfaces surface arbiter_exposed_gaps ["2.1"] AND retain claim_features!
    const shardBrief = handleReaderCoord(db, {
      action: "get_shard_brief", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
    });
    assert.ok(shardBrief.current_gaps.includes("2.1"));
    assert.ok(shardBrief.dependent_gaps.includes("2.1"));
    assert.ok(Array.isArray(shardBrief.claim_features) && shardBrief.claim_features.length === 5);

    const batchView = handleReaderCoord(db, {
      action: "get_reader_batch", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B1",
    });
    assert.ok(batchView.current_gaps.includes("2.1"));
    assert.ok(Array.isArray(batchView.claim_features) && batchView.claim_features.length === 5);

    const evalRec = handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: "R1-S1-B1", doc_key: "CN_RESCUE", outcome: "irrelevant", reason: "全文核对后确认与保温杯无关",
    });
    assert.ok(evalRec.current_gaps.includes("2.1"));

    const finBatch = handleReaderCoord(db, {
      action: "finish_reader_batch", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, batch_id: "R1-S1-B1",
    });
    assert.ok(finBatch.current_gaps.includes("2.1"));
  });

  // Separate clean case to verify BUG-10b transitions pre_search_ck_pending from true -> false once bound.
  withTempDb((db) => {
    const caseId = seedBaseCase(db, {
      caseId: "BUG10B_CASE",
      targetClaims: [1, 2],
      preSearchCk: [{ feature_hint: "磁吸防烫杯盖", rationale: "常规杯盖附件" }],
    });
    assert.equal(
      handleSummary(db, { action: "get_workflow_status", case_id: caseId, claim_no: 1 }).stages.charter.pre_search_ck_pending,
      true,
    );
    handleAnalysis(db, {
      action: "save_feature_ck_assessments",
      case_id: caseId,
      claim_no: 1,
      stage: "pre_search",
      assessments: [{ feature_id: "2.1", verdict: "certain_ck", rationale: "磁吸防烫杯盖属于常规附件" }],
    });
    assert.equal(
      handleSummary(db, { action: "get_workflow_status", case_id: caseId, claim_no: 1 }).stages.charter.pre_search_ck_pending,
      false,
    );
  });
});

test("Audit review fixes: metadata backfill/merge preserves rebound timestamps, irrelevant rescue works, maxReboundCycles honored, and normal summary docs omit disqualified_x", () => {
  withTempDb((db) => {
    const caseId = seedBaseCase(db, { caseId: "AUDIT_TS_CASE", targetClaims: [1] });
    const baseTs = Date.now() - 30_000;

    for (const [dbName, sid] of [["CNTXT", "S-CN-1"], ["DWPI", "S-DW-1"]]) {
      handleSearchCoord(db, {
        action: "record_search_round", case_id: caseId, claim_no: 1, database: dbName, round: 1,
        level: "L1", strategy_group: "G1", query: 'A47J41/02/IC AND PD < "2024.06.01"', session_id: sid, total_hits: 30,
      });
      db.prepare("UPDATE search_rounds SET created_at = ? WHERE case_id = ? AND database = ? AND round = 1")
        .run(baseTs, caseId, dbName);
    }

    // Round 1 in CNTXT: 2 Y docs covering 1.0..1.2 + 8 irrelevant docs (total depth = 10).
    const r1Claim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: Array.from({ length: 10 }, (_, i) => ({ pn_id: `CN500${i}A`, title: `PreDoc ${i}`, sim_val: 0.45 })),
    }, { nowMs: () => baseTs });
    const r1BatchOf = (pn) => r1Claim.results.find((r) => r.pn_id === pn).batch_id;
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: r1BatchOf("CN5000A"), doc_key: "CN5000A", outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "保温杯" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "真空夹层" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    }, { nowMs: () => baseTs });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: r1BatchOf("CN5001A"), doc_key: "CN5001A", outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "not_disclosed" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "导热平衡阀" },
      ],
    }, { nowMs: () => baseTs });
    for (let i = 2; i < 10; i += 1) {
      const pn = `CN500${i}A`;
      handleReaderCoord(db, {
        action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        batch_id: r1BatchOf(pn), doc_key: pn, outcome: "irrelevant", reason: "初判与平衡阀结构无关",
      }, { nowMs: () => baseTs });
    }
    handleReaderCoord(db, {
      action: "finish_shard", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      slice_status: "exhausted", pages_read: [1, 2],
    }, { nowMs: () => baseTs });

    // Normal non-disqualified Y doc omits `disqualified_x` in get_case_summary (compact & full).
    const preSum = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, detail: "full" });
    const normalSelected = preSum.selected_documents.find((d) => d.doc_key === "CN5000A");
    const normalMatrix = preSum.merged_matrix.find((d) => d.doc_key === "CN5000A");
    assert.equal(normalSelected.verdict_type, "Y");
    assert.equal("disqualified_x" in normalSelected, false);
    assert.equal("disqualified_x" in normalMatrix, false);

    // Gen-1 arbiter disqualifies the combo at disqTs.
    const prep1 = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: prep1.packs[0].pack_id, phase: 1,
      final_verdict: "disqualified", confidence_score: 90,
      disqualification_code: "teaching_away_or_incompatible",
      rebound_search_direction: "转向检索无反向教导的泄压平衡阀文献",
      verified_features: [
        { doc_key: "CN5000A", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "保温杯" },
        { doc_key: "CN5000A", feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "真空夹层" },
        { doc_key: "CN5001A", feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], evidence_quote_summary: "反向教导" },
      ],
    });
    const disqTs = baseTs + 5_000;
    db.prepare("UPDATE arbitration_verdicts SET updated_at = ? WHERE case_id = ?").run(disqTs, caseId);
    db.prepare("UPDATE arbitration_packs SET updated_at = ? WHERE case_id = ?").run(disqTs, caseId);

    const activeCtx = loadActiveReboundContext(db, caseId, 1);
    assert.equal(activeCtx.active, true);
    assert.equal(activeCtx.cutoffTs, disqTs);

    // Start rebound round 2 in CNTXT.
    const reboundTs = disqTs + 5_000;
    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 2,
      level: "L2", strategy_group: "G2", query: 'A47J41/02/IC AND (平衡阀)/BA AND PD < "2024.06.01"', session_id: "S-CN-2", total_hits: 20,
    });

    // 1) Re-seeing pre-rebound evaluated Y doc CN5000A with higher sim_val + new alias
    //    (backfillDocMetadata + SKIP_EVALUATED) MUST keep updated_at <= disqTs,
    //    keep post_rebound_new_valuable_count === 0, and still block library_done!
    const reseeEval = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      candidates: [{ pn_id: "CN5000A;CN5000B", title: "PreDoc 0", sim_val: 0.94 }],
    }, { nowMs: () => reboundTs });
    assert.equal(reseeEval.results[0].decision, "SKIP_EVALUATED");
    const evalRowAfterBackfill = plainRow(
      db.prepare("SELECT raw_pn_id, sim_val, updated_at FROM patent_documents WHERE case_id = ? AND claim_no = 1 AND doc_key = 'CN5000A'").get(caseId),
    );
    assert.equal(evalRowAfterBackfill.sim_val, 0.94);
    assert.match(evalRowAfterBackfill.raw_pn_id, /CN5000B/);
    assert.ok(Number(evalRowAfterBackfill.updated_at) <= disqTs, `expected updated_at <= ${disqTs}, got ${evalRowAfterBackfill.updated_at}`);

    // Merging a post-rebound reading cluster into pre-rebound evaluated CN5000A MUST also keep updated_at <= disqTs.
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, raw_pn_id, title, status,
        owner_database, owner_round, owner_shard, lease_expires_at, created_at, updated_at
      ) VALUES (?, 1, 'CN5000C_TMP', 'CN5000C', 'CN5000C', '', 'reading', 'CNTXT', 2, 1, ?, ?, ?)
    `).run(caseId, reboundTs + 60_000, reboundTs, reboundTs);
    const mergedEval = mergeDocClusters(db, caseId, 1, ["CN5000A", "CN5000C_TMP"], reboundTs);
    assert.equal(mergedEval.doc_key, "CN5000A");
    assert.ok(Number(mergedEval.updated_at) <= disqTs, `mergeDocClusters must preserve evaluated updated_at <= ${disqTs}, got ${mergedEval.updated_at}`);

    handleReaderCoord(db, {
      action: "finish_shard", case_id: caseId, claim_no: 1, database: "CNTXT", round: 2, shard_index: 1,
      slice_status: "exhausted", pages_read: [1],
    }, { nowMs: () => reboundTs });

    const sigAfterBackfill = loadArbiterReboundSignals(db, caseId, 1, "CNTXT");
    assert.equal(sigAfterBackfill.post_rebound_new_valuable_count, 0);
    assert.equal(sigAfterBackfill.post_rebound_new_x_count, 0);
    // Even if patent_documents.updated_at were bumped post-rebound on a pre-rebound evaluated doc,
    // loadArbiterReboundSignals trusts feature_evaluations.updated_at and still reports 0!
    db.prepare("UPDATE patent_documents SET updated_at = ? WHERE case_id = ? AND claim_no = 1 AND doc_key = 'CN5001A'")
      .run(reboundTs, caseId);
    assert.equal(loadArbiterReboundSignals(db, caseId, 1, "CNTXT").post_rebound_new_valuable_count, 0);
    assert.equal(loadArbiterReboundSignals(db, caseId, 1).post_rebound_new_valuable_count, 0);

    const r2Summary = handleSearchCoord(db, {
      action: "get_round_summary", case_id: caseId, claim_no: 1, database: "CNTXT", round: 2, max_rounds: 6,
    });
    assert.equal(r2Summary.stop_decision.should_stop, false);
    assert.throws(
      () => handleSearchCoord(db, {
        action: "finish_library", case_id: caseId, claim_no: 1, database: "CNTXT", stop_reason: "library_done", max_rounds: 6,
      }),
      (e) => e.code === "PREMATURE_LIBRARY_STOP",
    );

    // 2) Pre-rebound irrelevant doc CN5002A touched by metadata backfill (DWPI abstract-only
    //    cannot rescue full-text irrelevant, AND higher sim_val/extra alias triggers backfillDocMetadata)
    //    MUST preserve updated_at <= disqTs so CNTXT rebound still rescues it via arbiter_rebound!
    const dwpiTouch = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN5002A;CN5002B", title: "PreDoc 2", sim_val: 0.65 }],
    }, { nowMs: () => reboundTs + 100 });
    assert.equal(dwpiTouch.results[0].decision, "SKIP_IRRELEVANT");
    const irrRowAfterBackfill = plainRow(
      db.prepare("SELECT raw_pn_id, sim_val, updated_at FROM patent_documents WHERE case_id = ? AND claim_no = 1 AND doc_key = 'CN5002A'").get(caseId),
    );
    assert.equal(irrRowAfterBackfill.sim_val, 0.65);
    assert.match(irrRowAfterBackfill.raw_pn_id, /CN5002B/);
    assert.ok(Number(irrRowAfterBackfill.updated_at) <= disqTs, `expected irrelevant updated_at <= ${disqTs}, got ${irrRowAfterBackfill.updated_at}`);

    // Merging a post-rebound reading cluster into pre-rebound irrelevant CN5003A MUST also preserve updated_at <= disqTs.
    db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, raw_pn_id, title, status,
        owner_database, owner_round, owner_shard, lease_expires_at, created_at, updated_at
      ) VALUES (?, 1, 'CN5003B_TMP', 'CN5003B', 'CN5003B', '', 'reading', 'CNTXT', 2, 1, ?, ?, ?)
    `).run(caseId, reboundTs + 60_000, reboundTs + 150, reboundTs + 150);
    const mergedIrr = mergeDocClusters(db, caseId, 1, ["CN5003A", "CN5003B_TMP"], reboundTs + 150);
    assert.equal(mergedIrr.doc_key, "CN5003A");
    assert.ok(Number(mergedIrr.updated_at) <= disqTs, `mergeDocClusters must preserve irrelevant updated_at <= ${disqTs}, got ${mergedIrr.updated_at}`);

    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 3,
      level: "L2", strategy_group: "G3", query: 'A47J41/02/IC AND (泄压阀)/BA AND PD < "2024.06.01"', session_id: "S-CN-3", total_hits: 20,
    });
    const rescueClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 3, shard_index: 1,
      candidates: [
        { pn_id: "CN5002A;CN5002C", title: "PreDoc 2", sim_val: 0.88 },
        { pn_id: "CN5003A;CN5003C", title: "PreDoc 3", sim_val: 0.86 },
      ],
    }, { nowMs: () => reboundTs + 200 });
    assert.equal(rescueClaim.results[0].decision, "CLAIMED");
    assert.equal(rescueClaim.results[0].rescued_from_irrelevant, true);
    assert.equal(rescueClaim.results[0].rescue_reason, "arbiter_rebound");
    assert.equal(rescueClaim.results[1].decision, "CLAIMED");
    assert.equal(rescueClaim.results[1].rescued_from_irrelevant, true);
    assert.equal(rescueClaim.results[1].rescue_reason, "arbiter_rebound");

    // 3) loadActiveReboundContext respects WORKFLOW_CONFIG.arbitration.maxReboundCycles (1):
    //    a disqualified generation 2 (> maxReboundCycles) returns active: false.
    const gen2Ts = reboundTs + 1_000;
    db.prepare(`
      INSERT INTO arbitration_packs (
        case_id, claim_no, generation, pack_id, pack_rank, pack_type, pool_digest,
        candidate_doc_keys_json, status, created_at, updated_at
      ) VALUES (?, 1, 2, 'G2-P1', 1, 'y_combo', 'digest-g2', '["CN5000A","CN5001A"]', 'completed', ?, ?)
    `).run(caseId, gen2Ts, gen2Ts);
    db.prepare(`
      INSERT INTO arbitration_verdicts (
        case_id, claim_no, generation, pack_id, phase, final_verdict, confidence_score,
        disqualification_code, rebound_search_direction, updated_at
      ) VALUES (?, 1, 2, 'G2-P1', 1, 'disqualified', 90, 'teaching_away_or_incompatible', '无更多检索方向', ?)
    `).run(caseId, gen2Ts);
    assert.deepEqual(loadActiveReboundContext(db, caseId, 1), { active: false, cutoffTs: 0 });
  });
});

test("Fix B1: computeBlindRecheckPrompts suppresses Pass-1 recheck for omitted (doc, feature) already verified disclosed by another doc in the pack, while still catching unclosed features", () => {
  withTempDb((db) => {
    const caseId = seedBaseCase(db, { caseId: "FIX_B1_CASE", targetClaims: [1] });
    const now = Date.now();
    const insDoc = db.prepare(`
      INSERT INTO patent_documents (
        case_id, claim_no, doc_key, primary_pn, raw_pn_id, title, status, verdict_type,
        evaluated_database, field_proximity, problem_alignment, d1_fitness,
        disclosed_features_json, missing_features_json, created_at, updated_at
      ) VALUES (?, 1, ?, ?, ?, ?, 'evaluated', 'Y', 'CNTXT', 'same', 'same', 'strong', ?, ?, ?, ?)
    `);
    insDoc.run(caseId, "D1", "CN1001A", "CN1001A", "Doc 1", '["1.0","1.1"]', '["1.2"]', now, now);
    insDoc.run(caseId, "D2", "CN1002A", "CN1002A", "Doc 2", '["1.1","1.2"]', '["1.0"]', now, now);

    const insEval = db.prepare(`
      INSERT INTO feature_evaluations (
        case_id, claim_no, doc_key, database, feature_id, status, disclosure_mode,
        paragraphs_json, summary, round, shard_index, updated_at
      ) VALUES (?, 1, ?, 'CNTXT', ?, 'disclosed', 'explicit', ?, 'summary', 1, 1, ?)
    `);
    insEval.run(caseId, "D1", "1.0", '["[0001]"]', now);
    insEval.run(caseId, "D1", "1.1", '["[0002]"]', now);
    insEval.run(caseId, "D2", "1.1", '["[0010]"]', now);
    insEval.run(caseId, "D2", "1.2", '["[0012]"]', now);

    const activeFeatureIdSet = new Set(["1.0", "1.1", "1.2"]);
    const docDisplayPnMap = new Map([["D1", "CN1001A"], ["D2", "CN1002A"]]);

    // Arbiter verifies D1: 1.0, 1.1 and D2: 1.2 (omitting redundant (D2, 1.1)) -> NO spurious recheck!
    const noSpurious = computeBlindRecheckPrompts({
      db,
      caseId,
      claimNo: 1,
      candidateDocKeys: ["D1", "D2"],
      verifiedFeatures: [
        { doc_key: "D1", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "保温杯" },
        { doc_key: "D1", feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "真空夹层" },
        { doc_key: "D2", feature_id: "1.2", status: "disclosed", paragraphs: ["[0012]"], evidence_quote_summary: "导热平衡阀" },
      ],
      activeFeatureIdSet,
      docDisplayPnMap,
    });
    assert.deepEqual(noSpurious, []);

    // Omitting unclosed feature 1.2 across the whole pack MUST still trigger Pass-1 recheck!
    const unclosedPrompts = computeBlindRecheckPrompts({
      db,
      caseId,
      claimNo: 1,
      candidateDocKeys: ["D1", "D2"],
      verifiedFeatures: [
        { doc_key: "D1", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "保温杯" },
        { doc_key: "D1", feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "真空夹层" },
      ],
      activeFeatureIdSet,
      docDisplayPnMap,
    });
    assert.deepEqual(unclosedPrompts, [
      { doc_key: "D2", display_pn: "CN1002A", feature_id: "1.2", check_paragraphs: ["[0012]"] },
    ]);

    // Explicitly marking (D2, 1.1) as not_disclosed without checking [0010] still triggers Pass-1 recheck.
    const explicitNotDisclosed = computeBlindRecheckPrompts({
      db,
      caseId,
      claimNo: 1,
      candidateDocKeys: ["D1", "D2"],
      verifiedFeatures: [
        { doc_key: "D1", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "保温杯" },
        { doc_key: "D1", feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "真空夹层" },
        { doc_key: "D2", feature_id: "1.1", status: "not_disclosed", rejection_note: "未见夹层结构" },
        { doc_key: "D2", feature_id: "1.2", status: "disclosed", paragraphs: ["[0012]"], evidence_quote_summary: "导热平衡阀" },
      ],
      activeFeatureIdSet,
      docDisplayPnMap,
    });
    assert.deepEqual(explicitNotDisclosed, [
      { doc_key: "D2", display_pn: "CN1002A", feature_id: "1.1", check_paragraphs: ["[0010]"] },
    ]);
  });
});

test("Fix B2: post-disq non-promoting ENTXTC not_disclosed/lower-precedence evaluation on a pre-disq CNTXT X doc neither closes arbiter_exposed_gaps nor inflates post_rebound counts", () => {
  withTempDb((db) => {
    const caseId = seedBaseCase(db, { caseId: "FIX_B2_CASE", targetClaims: [1] });
    const baseTs = Date.now() - 20_000;
    const disqTs = baseTs + 5_000;
    const reboundTs = disqTs + 5_000;

    for (const [dbName, sid] of [["CNTXT", "S-CN-1"], ["ENTXTC", "S-EN-1"]]) {
      handleSearchCoord(db, {
        action: "record_search_round", case_id: caseId, claim_no: 1, database: dbName, round: 1,
        level: "L1", strategy_group: "G1", query: 'A47J41/02/IC AND PD < "2024.06.01"', session_id: sid, total_hits: 20,
      });
      db.prepare("UPDATE search_rounds SET created_at = ? WHERE case_id = ? AND database = ? AND round = 1")
        .run(baseTs, caseId, dbName);
    }

    // Two pre-disq CNTXT X docs: CN1000A (will be disqualified in x_verify) and CN2000A (remains non-disqualified pre-disq X in CNTXT).
    const cnClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [
        { pn_id: "CN1000A", title: "Disq X Cup", sim_val: 0.95 },
        { pn_id: "CN2000A", title: "Pre-Disq CNTXT X Cup", sim_val: 0.85 },
      ],
    }, { nowMs: () => baseTs });
    const batchOf = (pn) => cnClaim.results.find((r) => r.pn_id === pn).batch_id;
    for (const pn of ["CN1000A", "CN2000A"]) {
      handleReaderCoord(db, {
        action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        batch_id: batchOf(pn), doc_key: pn, outcome: "valuable", doc_profile: STRONG_PROFILE,
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "保温杯" },
          { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "真空夹层" },
          { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "导热平衡阀" },
        ],
      }, { nowMs: () => baseTs });
    }

    // Gen-1 arbiter selects CN1000A into the sole x_verify pack and disqualifies it exposing gap 1.2.
    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    assert.equal(prep.packs.length, 1);
    assert.deepEqual(prep.packs[0].candidate_doc_keys, ["CN1000A"]);
    handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: prep.packs[0].pack_id, phase: 1,
      final_verdict: "disqualified", confidence_score: 95,
      disqualification_code: "false_disclosure_in_reader",
      rebound_search_direction: "重新检索导热平衡阀文献",
      distinguishing_features: ["1.2"],
      verified_features: [
        { doc_key: "CN1000A", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "保温杯" },
        { doc_key: "CN1000A", feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "真空夹层" },
        { doc_key: "CN1000A", feature_id: "1.2", status: "not_disclosed", rejection_note: "[0003]未公开导热平衡阀" },
      ],
    });
    db.prepare("UPDATE arbitration_verdicts SET updated_at = ? WHERE case_id = ?").run(disqTs, caseId);
    db.prepare("UPDATE arbitration_packs SET updated_at = ? WHERE case_id = ?").run(disqTs, caseId);

    // Post-disq: ENTXTC records a not_disclosed evaluation on pre-disq CNTXT X doc CN2000A.
    // Because ENTXTC has lower precedence than CNTXT for CN docs, patent_documents keeps evaluated_database='CNTXT', verdict_type='X', disclosed=['1.0','1.1','1.2'].
    db.prepare(`
      INSERT INTO feature_evaluations (
        case_id, claim_no, doc_key, database, feature_id, status, disclosure_mode,
        paragraphs_json, summary, round, shard_index, updated_at
      ) VALUES
        (?, 1, 'CN2000A', 'ENTXTC', '1.0', 'not_disclosed', '', '[]', '', 1, 1, ?),
        (?, 1, 'CN2000A', 'ENTXTC', '1.1', 'not_disclosed', '', '[]', '', 1, 1, ?),
        (?, 1, 'CN2000A', 'ENTXTC', '1.2', 'not_disclosed', '', '[]', '', 1, 1, ?)
    `).run(caseId, reboundTs, caseId, reboundTs, caseId, reboundTs);
    db.prepare("UPDATE patent_documents SET updated_at = ? WHERE case_id = ? AND claim_no = 1 AND doc_key = 'CN2000A'")
      .run(reboundTs, caseId);

    const sigEn = loadArbiterReboundSignals(db, caseId, 1, "ENTXTC");
    assert.deepEqual(sigEn.arbiter_exposed_gaps, ["1.2"]);
    assert.equal(sigEn.post_rebound_new_x_count, 0);
    assert.equal(sigEn.post_rebound_new_valuable_count, 0);

    const sigCn = loadArbiterReboundSignals(db, caseId, 1, "CNTXT");
    assert.deepEqual(sigCn.arbiter_exposed_gaps, ["1.2"]);
    assert.equal(sigCn.post_rebound_new_x_count, 0);
    assert.equal(sigCn.post_rebound_new_valuable_count, 0);

    const sigGlobal = loadArbiterReboundSignals(db, caseId, 1);
    assert.deepEqual(sigGlobal.arbiter_exposed_gaps, ["1.2"]);
    assert.equal(sigGlobal.post_rebound_new_x_count, 0);
    assert.equal(sigGlobal.post_rebound_new_valuable_count, 0);

    // Even a lower-precedence (non-authoritative) ENTXTC 'disclosed' row on CN2000A (evaluated_database='CNTXT') must not attribute post-rebound X/Y to ENTXTC or close exposed gaps.
    db.prepare(`
      UPDATE feature_evaluations SET status = 'disclosed', disclosure_mode = 'explicit', paragraphs_json = '["[0003]"]', updated_at = ?
      WHERE case_id = ? AND claim_no = 1 AND doc_key = 'CN2000A' AND database = 'ENTXTC' AND feature_id = '1.2'
    `).run(reboundTs + 100, caseId);
    const sigEnNonPromoting = loadArbiterReboundSignals(db, caseId, 1, "ENTXTC");
    assert.deepEqual(sigEnNonPromoting.arbiter_exposed_gaps, ["1.2"]);
    assert.equal(sigEnNonPromoting.post_rebound_new_x_count, 0);
    assert.equal(sigEnNonPromoting.post_rebound_new_valuable_count, 0);

    // A genuinely new post-disq ENTXTC Y doc (evaluated_database='ENTXTC') DOES close gap 1.2 and increments ENTXTC post_rebound_new_valuable_count.
    const enClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "ENTXTC", round: 1, shard_index: 1,
      candidates: [{ pn_id: "US20249999A1", title: "New Rebound ENTXTC Doc", sim_val: 0.9 }],
    }, { nowMs: () => reboundTs + 500 });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "ENTXTC", round: 1, shard_index: 1,
      batch_id: enClaim.reader_batches[0].batch_id, doc_key: "US20249999A1", outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "not_disclosed" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0020]"], summary: "导热平衡阀" },
      ],
    }, { nowMs: () => reboundTs + 500 });
    const sigEnAfterReal = loadArbiterReboundSignals(db, caseId, 1, "ENTXTC");
    assert.deepEqual(sigEnAfterReal.arbiter_exposed_gaps, []);
    assert.equal(sigEnAfterReal.post_rebound_new_x_count, 0);
    assert.equal(sigEnAfterReal.post_rebound_new_valuable_count, 1);
  });
});

test("Fix B3: pre_search_ck_pending flips to false once baseline is saved even when 0 pre_search CK items were bound", () => {
  withTempDb((db) => {
    const caseId = seedBaseCase(db, {
      caseId: "FIX_B3_CASE",
      targetClaims: [1, 2],
      preSearchCk: [{ feature_hint: "磁吸防烫杯盖", rationale: "常规杯盖附件" }],
    });

    // Out-of-scope pre_search CK row must NOT clear pre_search_ck_pending before baseline.
    db.prepare(`
      INSERT INTO feature_ck_assessments (
        case_id, claim_no, feature_id, stage, verdict, technical_problem, rationale, supporting_docs_json, updated_at
      ) VALUES (?, 1, '9.1', 'pre_search', 'certain_ck', '', 'unrelated claim feature', '[]', ?)
    `).run(caseId, Date.now());
    const beforeBaseline = handleSummary(db, { action: "get_workflow_status", case_id: caseId, claim_no: 1 });
    assert.equal(beforeBaseline.stages.baseline.done, false);
    assert.equal(beforeBaseline.stages.charter.pre_search_ck_pending, true);

    // Saving semantic baseline clears pre_search_ck_pending even with 0 in-scope pre_search CK bindings.
    handleSearchCoord(db, {
      action: "save_baseline",
      case_id: caseId,
      claim_no: 1,
      element_id: "ELEM_B3",
      reference_kind: "application_number",
      reference: "202410999888.1",
      terms_zh: [{ term: "导热平衡阀", weight: 10 }],
      terms_en: [{ term: "thermal balance valve", weight: 10 }],
    });
    const afterBaseline = handleSummary(db, { action: "get_workflow_status", case_id: caseId, claim_no: 1 });
    assert.equal(afterBaseline.stages.baseline.done, true);
    assert.equal(afterBaseline.stages.charter.pre_search_ck_pending, false);
  });
});

test("Fix B4: parseApplicationText separates Claim 3 after a same-delimiter '.' sublist in Claim 2 for English and Chinese openings", () => {
  const enDoc = [
    "Title: Local Processing Method",
    "Claims",
    "1. A processing method comprising receiving input frames.",
    "2. The method of claim 1, comprising:",
    "1. step one",
    "2. step two",
    "3. The method wherein step two runs locally.",
    "4. Method according to claim 3, further including caching results.",
  ].join("\n");
  const parsedEn = parseApplicationText(enDoc);
  assert.equal(parsedEn.claims.length, 4);
  assert.deepEqual(parsedEn.claims.map((c) => c.claim_no), [1, 2, 3, 4]);
  assert.match(parsedEn.claims[1].claim_text, /1\. step one/);
  assert.match(parsedEn.claims[1].claim_text, /2\. step two/);
  assert.match(parsedEn.claims[2].claim_text, /^The method wherein step two runs locally\./);
  assert.match(parsedEn.claims[3].claim_text, /^Method according to claim 3/);

  const zhDoc = [
    "发明名称：本地处理方法",
    "权利要求书",
    "1. 一种数据处理方法，包括接收输入帧。",
    "2. 根据权利要求1所述的方法，包括以下步骤：",
    "1. 第一步滤波；",
    "2. 第二步归一化。",
    "3. 如权2所述的方法，其特征在于所述第二步在本地执行。",
    "4. 根据权3所述的方法，其特征在于还包括缓存结果。",
  ].join("\n");
  const parsedZh = parseApplicationText(zhDoc);
  assert.equal(parsedZh.claims.length, 4);
  assert.deepEqual(parsedZh.claims.map((c) => c.claim_no), [1, 2, 3, 4]);
  assert.match(parsedZh.claims[1].claim_text, /1\. 第一步滤波；/);
  assert.match(parsedZh.claims[1].claim_text, /2\. 第二步归一化。/);
  assert.match(parsedZh.claims[2].claim_text, /^如权2所述的方法，其特征在于/);
  assert.match(parsedZh.claims[3].claim_text, /^根据权3所述的方法，其特征在于/);

  // Genuine 3-item '.' sub-list inside Claim 2 must NOT be broken at item 3.
  const enThreeSubItems = [
    "Title: Three Step Method",
    "Claims",
    "1. A method comprising receiving data.",
    "2. The method of claim 1, comprising:",
    "1. step one",
    "2. step two",
    "3. step three",
    "4. The method wherein step three runs locally.",
  ].join("\n");
  const parsedSub = parseApplicationText(enThreeSubItems);
  assert.equal(parsedSub.claims.length, 3);
  assert.deepEqual(parsedSub.claims.map((c) => c.claim_no), [1, 2, 4]);
  assert.match(parsedSub.claims[1].claim_text, /3\. step three/);
  assert.match(parsedSub.claims[2].claim_text, /^The method wherein step three runs locally\./);
});
