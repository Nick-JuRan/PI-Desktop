import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { lintBooleanQuery } from "../../fusion-search/src/query-linter.mjs";
import { handleAnalysis, handleApplication } from "../src/case-handlers.mjs";
import { openDatabase } from "../src/db.mjs";
import { analyzeQueryCraft } from "../src/query-craft.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { buildAdaptiveFeedback } from "../src/sharding.mjs";
import { checkAtomicTerm } from "../src/term-hygiene.mjs";

function withSeededQueryCase(fn) {
  const dir = mkdtempSync(join(tmpdir(), "pw-qcraft-"));
  const db = openDatabase(join(dir, "workflow.sqlite"));
  try {
    const saved = handleApplication(db, {
      action: "save_application",
      title: "基于MOS开关管与前馈控制的电池热管理系统",
      applicant: "示例能源有限公司",
      inventor: "陈工;赵工",
      cutoff_date: "2025.08.01",
      claims: [
        { claim_no: 1, text: "一种基于MOS开关管与前馈控制的电池热管理系统，包括温度传感器、控制器与加热膜。" },
      ],
      sections: {
        technical_field: "本发明涉及电池热管理与功率开关控制技术领域。",
        background: "现有电池系统低温环境下存在加热延迟与过热失控问题。",
      },
    });
    const caseId = saved.case_id;
    handleAnalysis(db, {
      action: "save_analysis",
      case_id: caseId,
      claim_no: 1,
      technical_field: "电池热管理",
      problem: "低温加热延迟",
      solution: "前馈控温与功率开关调节",
      elements: [
        { element_no: 1, name: "功率开关控制", description: "利用MOS开关管前馈调节加热功率", is_core: true },
        { element_no: 2, name: "温度传感检测", description: "利用传感器采样温度信号", is_core: true },
      ],
    });
    handleAnalysis(db, {
      action: "save_classifications",
      case_id: caseId,
      claim_no: 1,
      elements: [
        {
          element_no: 1,
          ipc: [{ path: [{ code: "H01M10/615", meaning: "加热电池" }] }],
          cpc: [{ path: [{ code: "H01M10/615", meaning: "加热电池" }, { code: "Y02E60/10", meaning: "电池节能" }] }],
        },
        {
          element_no: 2,
          ipc: [{ path: [{ code: "G01K7/22", meaning: "热敏电阻测温" }] }],
          cpc: [],
        },
      ],
    });
    db.prepare(`
      INSERT INTO claim_features (case_id, claim_no, feature_id, feature_order, verbatim_text, gist, is_inventive_point, semantic_spec_json)
      VALUES (?, 1, '1.1', 1, '基于MOS开关管与前馈控制', 'MOS前馈控制', 1, '{}')
    `).run(caseId);
    db.prepare(`
      INSERT INTO claim_features (case_id, claim_no, feature_id, feature_order, verbatim_text, gist, is_inventive_point, semantic_spec_json)
      VALUES (?, 1, '1.2', 2, '温度传感器、控制器与加热膜', '温控加热', 1, '{}')
    `).run(caseId);
    return fn(db, caseId);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertCompilesAndLints(db, input) {
  const res = handleSearchCoord(db, { action: "compile_query", ...input });
  assert.equal(res.ok, true, `compile_query failed unexpectedly: ${JSON.stringify(res)}`);
  const lint = lintBooleanQuery({ database: input.database, query: res.query, cutoffDate: "2025.08.01" });
  assert.deepEqual(lint, { ok: true }, `lintBooleanQuery rejected compiled query '${res.query}' for ${input.database}: ${JSON.stringify(lint)}`);
  return res;
}

test("dual-track save_keywords persists en_patterns/zh_patterns/compounds and surfaces them in get_search_context", () => {
  withSeededQueryCase((db, caseId) => {
    const saved = handleAnalysis(db, {
      action: "save_keywords",
      case_id: caseId,
      claim_no: 1,
      elements: [
        {
          element_no: 1,
          units: [
            {
              label: "功率开关",
              zh: ["开关", "晶闸", "通断", "阀控", "控温"],
              en: ["switch", "gate", "power", "heating", "MOS"],
              en_patterns: ["vibrat+", "optimi#+"],
              zh_patterns: ["MOS+", "发光#极管", "Wi-?Fi"],
              compounds: [{ label: "前馈", parts: ["feed", "forward+"], fused: "feedforward+" }],
            },
          ],
        },
        {
          element_no: 2,
          units: [
            {
              label: "传感检测",
              zh: ["传感", "探头", "采样", "感测", "测温"],
              en: ["sensor", "probe", "sample", "detect", "thermal"],
              en_patterns: ["colou?r+", "therm+"],
              zh_patterns: ["图像?处理", "第#阈值", "传感?器"],
              compounds: [{ label: "闭环", parts: ["closed", "loop"], hyphenated: "closed-loop" }],
            },
          ],
        },
      ],
    });
    assert.equal(saved.ok, true);
    const ctx = handleSearchCoord(db, { action: "get_search_context", case_id: caseId, claim_no: 1, database: "CNTXT" });
    assert.equal(ctx.elements.length, 2);
    assert.deepEqual(ctx.elements[0].search_patterns[0].en_patterns, ["vibrat+", "optimi#+"]);
    assert.deepEqual(ctx.elements[0].search_patterns[0].zh_patterns, ["MOS+", "发光#极管", "Wi-?Fi"]);
    assert.equal(ctx.elements[0].search_patterns[0].compounds[0].fused, "feedforward+");
    assert.deepEqual(ctx.elements[1].search_patterns[0].en_patterns, ["colou?r+", "therm+"]);
    assert.deepEqual(ctx.elements[1].search_patterns[0].zh_patterns, ["图像?处理", "第#阈值", "传感?器"]);
    assert.equal(ctx.elements[1].search_patterns[0].compounds[0].hyphenated, "closed-loop");

    // /PA /IN self-collision tracking pivot appears when xDocsCount === 0 and applicant/inventor present.
    const fb = buildAdaptiveFeedback({
      currentRound: 2, maxRounds: 6, xDocsCount: 0, yDocsCount: 1,
      hasApplicantOrInventor: true, usedExtraFilterPaIn: false,
      gaps: ["1.1"],
    });
    assert.ok(fb.recommended_next_pivots.some((p) => p.includes("field: 'PA'") || p.includes("field: 'IN'")));
  });
});

test("Chinese wildcards, CN-DB acronym wildcards, and ordinary English rejection match linter parity", () => {
  withSeededQueryCase((db, caseId) => {
    // Chinese wildcards + CN-DB uppercase/numeric/hyphen technical acronym wildcards pass both compiler and linter!
    assertCompilesAndLints(db, {
      case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [
        {
          feature_id: "1.1", role: "residual", field: "BA",
          operands: [{ kind: "unit", label: "中文通配", terms: ["图像?处理", "发光#极管", "第#阈值", "传感?器"] }],
        },
        {
          feature_id: "1.2", role: "residual", field: "AB",
          operands: [{ kind: "unit", label: "缩写通配", terms: ["MOS+", "5G+", "H26#", "Wi-?Fi", "Type-?C", "YOLOv+", "LiFePO+"] }],
        },
      ],
    });

    // Malformed Chinese wildcards rejected.
    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{ feature_id: "1.1", role: "residual", operands: [{ kind: "unit", label: "bad", terms: ["器+"] }] }],
    }), (err) => err.code === "QUERY_QUALITY_FAILED");

    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{ feature_id: "1.1", role: "residual", operands: [{ kind: "unit", label: "bad", terms: ["?的"] }] }],
    }), (err) => err.code === "QUERY_QUALITY_FAILED");

    // Ordinary English word / mixed-case non-acronym wildcards rejected in CN DBs.
    for (const badTerm of ["temperatur+", "Sensor+"]) {
      assert.throws(() => handleSearchCoord(db, {
        action: "compile_query", case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
        class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
        text_blocks: [{ feature_id: "1.1", role: "residual", operands: [{ kind: "unit", label: "bad", terms: [badTerm] }] }],
      }), (err) => err.code === "QUERY_QUALITY_FAILED" && err.violations.some((v) => v.rule === "DATABASE_LANGUAGE_MISMATCH"));
    }
  });
});

test("compound tri-form expansion, technical hyphen tokens (low-cost rejected), NOTS/NOTP/NOTF, exclude_within, and field scopes", () => {
  // Tech hyphen tokens and pure uppercase acronym hyphens pass while low-cost remains strictly rejected.
  assert.equal(checkAtomicTerm("phase-locked", { lang: "en" }).ok, true);
  assert.equal(checkAtomicTerm("pulse-width", { lang: "en" }).ok, true);
  assert.equal(checkAtomicTerm("analog-to-digital", { lang: "en" }).ok, true);
  assert.equal(checkAtomicTerm("CAD-?RADS", { lang: "en" }).ok, true);
  assert.equal(checkAtomicTerm("CT-?FFR", { lang: "en" }).ok, true);
  assert.equal(checkAtomicTerm("CAD-RADS", { lang: "en" }).ok, true);
  assert.equal(checkAtomicTerm("CT-FFR", { lang: "en" }).ok, true);
  const lowCost = checkAtomicTerm("low-cost", { lang: "en" });
  assert.equal(lowCost.ok, false);
  assert.equal(lowCost.rule, "COMPOUND_TERM_DETECTED");
  assert.equal(checkAtomicTerm("low-cost+", { lang: "en" }).ok, false);

  withSeededQueryCase((db, caseId) => {
    // Compound tri-form expansion + NOTP binary phrase + exclude_within + /CLMS /AB on full-text DB ENTXT.
    const compiledEn = assertCompilesAndLints(db, {
      case_id: caseId, claim_no: 1, database: "ENTXT", level: "L2", strategy_group: "G2",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [
        {
          feature_id: "1.1",
          role: "residual",
          field: "CLMS",
          operands: [{ kind: "compound", label: "前馈", parts: ["feed", "forward"], fused: "feedforward+" }],
        },
        {
          feature_id: "1.2",
          role: "residual",
          field: "AB",
          exclude_within: {
            operator: "NOTS",
            operands: [{ kind: "unit", label: "制冷", terms: ["refrigerat+", "chiller"] }],
          },
          operands: [{
            kind: "phrase",
            label: "热耗散排除",
            operator: "NOTP",
            operands: [
              { kind: "unit", label: "热", terms: ["thermal", "heat+"] },
              { kind: "unit", label: "耗散", terms: ["dissipat+"] },
            ],
          }],
        },
      ],
    });
    assert.ok(compiledEn.query.includes("=1W"));
    assert.ok(compiledEn.query.includes('"feed-forward"'));
    assert.ok(compiledEn.query.includes("feedforward+"));
    assert.ok(compiledEn.query.includes("NOTS"));
    assert.ok(compiledEn.query.includes("NOTP"));
    assert.ok(compiledEn.query.includes("/CLMS"));
    assert.ok(compiledEn.query.includes("/AB"));

    // /TX is rejected on CNTXT, ENTXT, ENTXTC, DWPI, and VEN.
    for (const [dbCode, term] of [["CNTXT", "电池"], ["ENTXT", "battery"], ["ENTXTC", "电池"], ["DWPI", "battery"], ["VEN", "sensor"]]) {
      assert.throws(() => handleSearchCoord(db, {
        action: "compile_query", case_id: caseId, claim_no: 1, database: dbCode, level: "L2", strategy_group: "G1",
        class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
        text_blocks: [{ feature_id: "1.1", role: "residual", field: "TX", operands: [{ kind: "unit", label: "x", terms: [term] }] }],
      }), (err) => err.code === "QUERY_QUALITY_FAILED", `expected /TX rejection in ${dbCode}`);
    }

    // DWPI allows /TI and /AB but forbids /CLMS!
    assertCompilesAndLints(db, {
      case_id: caseId, claim_no: 1, database: "DWPI", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [
        { feature_id: "1.1", role: "residual", field: "TI", operands: [{ kind: "unit", label: "锁相", terms: ["phase-locked", "pulse-width"] }] },
        { feature_id: "1.2", role: "residual", field: "AB", operands: [{ kind: "unit", label: "模数", terms: ["analog-to-digital", "batter+"] }] },
      ],
    });
    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: caseId, claim_no: 1, database: "DWPI", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{ feature_id: "1.1", role: "residual", field: "CLMS", operands: [{ kind: "unit", label: "x", terms: ["battery"] }] }],
    }), (err) => err.code === "QUERY_QUALITY_FAILED");

    // Chinese compound fused variant compiles and lints on ENTXTC & CNTXT; unrelated, non-exemptable suffix, and >4 Han remain rejected.
    for (const zhDb of ["ENTXTC", "CNTXT"]) {
      const zhCompound = assertCompilesAndLints(db, {
        case_id: caseId, claim_no: 1, database: zhDb, level: "L2", strategy_group: "G1",
        class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
        text_blocks: [{
          feature_id: "1.1",
          role: "residual",
          operands: [{ kind: "compound", label: "虚拟图像", parts: ["虚拟", "图像"], fused: "虚拟图像" }],
        }],
      });
      assert.ok(zhCompound.query.includes("虚拟图像"));
    }
    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{
        feature_id: "1.1",
        role: "residual",
        operands: [{ kind: "compound", label: "bad-fused", parts: ["虚拟", "图像"], fused: "电池模组" }],
      }],
    }), (err) => err.code === "QUERY_QUALITY_FAILED" && err.violations.some((v) => v.rule === "COMPOUND_TERM_DETECTED"));
    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{
        feature_id: "1.1",
        role: "residual",
        operands: [{ kind: "compound", label: "bad-suffix", parts: ["虚拟", "成本"], fused: "虚拟成本" }],
      }],
    }), (err) => err.code === "QUERY_QUALITY_FAILED" && err.violations.some((v) => v.rule === "COMPOUND_TERM_DETECTED"));
    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{
        feature_id: "1.1",
        role: "residual",
        operands: [{ kind: "compound", label: "too-long", parts: ["虚拟", "图像"], fused: "虚拟图像处理" }],
      }],
    }), (err) => err.code === "QUERY_QUALITY_FAILED" && err.violations.some((v) => v.rule === "INVALID_FUSED_ALIAS"));
  });
});

test("ASCII wildcard subsumption auto-prunes with warning; Chinese substring subsumption stays hard-blocked; craft_suggestions fires", () => {
  withSeededQueryCase((db, caseId) => {
    const pruned = assertCompilesAndLints(db, {
      case_id: caseId, claim_no: 1, database: "DWPI", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [
        { feature_id: "1.1", role: "residual", operands: [{ kind: "unit", label: "振动", terms: ["vibrat+", "vibration", "oscillat+"] }] },
      ],
      not_terms: ["toy"],
    });
    assert.equal(pruned.query.includes("vibration"), false);
    assert.ok(pruned.query.includes("vibrat+"));
    assert.ok(pruned.query.includes("oscillat+"));
    assert.ok(pruned.warnings.some((w) => String(w).includes("AUTO_PRUNED_WILDCARD_SUBSUMPTION") || w?.rule === "AUTO_PRUNED_WILDCARD_SUBSUMPTION"));
    assert.ok(Array.isArray(pruned.craft_suggestions));
    assert.ok(pruned.craft_suggestions.some((s) => /NOTS|NOTP|exclude_within/i.test(s.suggestion || s.message || JSON.stringify(s))));

    // Chinese substring subsumption MUST remain hard-blocked.
    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{ feature_id: "1.1", role: "residual", operands: [{ kind: "unit", label: "激光", terms: ["激光", "光"] }] }],
    }), (err) => err.code === "QUERY_QUALITY_FAILED" && err.violations.some((v) => v.rule === "OR_SUBSUMPTION_REDUNDANT"));
  });
});

test("review regressions: tightened CN-DB wildcards, leading wildcards, ++, en/zh patterns, compound subsumption, AND exclude_within, craft coaching, and config parity", () => {
  // 1. Config parity between patent-workflow and fusion-search
  const wfPolicy = JSON.parse(readFileSync(join(import.meta.dirname, "..", "config", "workflow-policy.json"), "utf8"));
  const wfLexicon = JSON.parse(readFileSync(join(import.meta.dirname, "..", "config", "term-lexicon.json"), "utf8"));
  const fsPolicy = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "fusion-search", "config", "linter-policy.json"), "utf8"));

  assert.deepEqual(fsPolicy.databaseAliases, wfPolicy.databaseAliases);
  assert.deepEqual(fsPolicy.bibFields, wfPolicy.queryCompiler.allowedExtraFilterFields);
  assert.equal(fsPolicy.minAcronymWildcardPrefixLength, wfPolicy.queryCompiler.minAcronymWildcardPrefixLength);
  for (const [code, entry] of Object.entries(fsPolicy.databases)) {
    assert.equal(entry.language, wfPolicy.databases[code].language, `language mismatch for ${code}`);
    assert.equal(entry.defaultTextField, wfPolicy.databases[code].defaultTextField, `defaultTextField mismatch for ${code}`);
    assert.deepEqual(entry.allowedTextFields, wfPolicy.databases[code].allowedTextFields, `allowedTextFields mismatch for ${code}`);
  }
  for (const key of [
    "ultraGenericSingleCharsZh",
    "unconstrainedGenericSingleCharsZh",
    "mixedCaseTechAllowlist",
    "chineseDbHyphenTechAllowlist",
  ]) {
    assert.deepEqual(fsPolicy[key], wfLexicon[key], `config parity mismatch on ${key}`);
  }

  // 2. Term hygiene direct checks
  assert.equal(checkAtomicTerm("low-cost+", { lang: "en" }).ok, false);
  assert.equal(checkAtomicTerm("user-privilege+", { lang: "en" }).ok, false);
  assert.equal(checkAtomicTerm("图像++", { lang: "zh" }).ok, false);
  assert.equal(checkAtomicTerm("5G++基站", { lang: "zh" }).ok, false);
  assert.equal(checkAtomicTerm("MOS?管", { lang: "zh" }).ok, true);
  assert.equal(checkAtomicTerm("type-c", { lang: "en" }).ok, true);
  assert.equal(checkAtomicTerm("usb-c", { lang: "en" }).ok, true);
  assert.equal(checkAtomicTerm("usb-a", { lang: "en" }).ok, true);
  assert.equal(checkAtomicTerm("wi-fi", { lang: "en" }).ok, true);

  withSeededQueryCase((db, caseId) => {
    // 3. Reject tightened CN-DB wildcards and leading wildcards
    for (const badTerm of ["Pre-heat+", "Low-cost+", "Foo-?bar", "+motor", "?sensor", "图像++", "5G++基站"]) {
      assert.throws(() => handleSearchCoord(db, {
        action: "compile_query", case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
        class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
        text_blocks: [{ feature_id: "1.1", role: "residual", operands: [{ kind: "unit", label: "bad", terms: [badTerm] }] }],
      }), (err) => err.code === "QUERY_QUALITY_FAILED", `expected rejection for '${badTerm}'`);
    }

    // 4. Accept allowed CN-DB tech hyphen wildcards + mixed Han+acronym
    assertCompilesAndLints(db, {
      case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{
        feature_id: "1.1", role: "residual",
        operands: [{ kind: "unit", label: "tech", terms: ["Wi-?Fi", "Type-?C", "USB-?C", "USB-?A", "MOS+", "5G+", "MOS?管"] }],
      }],
    });

    // 5. exclude_within with join_operator: "AND" passes compiler & linter
    const exclAnd = assertCompilesAndLints(db, {
      case_id: caseId, claim_no: 1, database: "CNTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{
        feature_id: "1.1", role: "residual",
        exclude_within: {
          operator: "NOTS",
          join_operator: "AND",
          operands: [
            { kind: "unit", label: "制冷", terms: ["制冷", "冷却"] },
            { kind: "unit", label: "风扇", terms: ["风扇", "鼓风"] },
          ],
        },
        operands: [{ kind: "unit", label: "升温", terms: ["升温", "保温"] }],
      }],
    });
    assert.ok(exclAnd.query.includes("NOTS"));
    assert.ok(exclAnd.query.includes(") AND ("));

    // 6. Wildcard-first compound passes while subsuming compound remains rejected
    const wildCompound = assertCompilesAndLints(db, {
      case_id: caseId, claim_no: 1, database: "ENTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{
        feature_id: "1.1", role: "residual",
        operands: [{ kind: "compound", label: "锁相", parts: ["phase+", "lock+"], hyphenated: "phase-lock+", fused: "phaselock+" }],
      }],
    });
    assert.ok(wildCompound.query.includes('"phase-lock+"') || wildCompound.query.includes("phase-lock+"));
    assert.ok(wildCompound.query.includes("phaselock+"));

    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: caseId, claim_no: 1, database: "ENTXT", level: "L2", strategy_group: "G1",
      class_blocks: [{ codes: [{ code: "H01M10/615", scope: "EXACT", system: "IC" }] }],
      text_blocks: [{
        feature_id: "1.1", role: "residual",
        operands: [{ kind: "compound", label: "bad", parts: ["feed", "forward"], fused: "feed+" }],
      }],
    }), (err) => err.code === "QUERY_QUALITY_FAILED" && err.violations.some((v) => v.rule === "OR_SUBSUMPTION_REDUNDANT"));

    // 7. save_keywords rejects single-letter 'a+' in en_patterns and non-wildcard 'battery' in zh_patterns
    assert.throws(() => handleAnalysis(db, {
      action: "save_keywords", case_id: caseId, claim_no: 1,
      elements: [
        {
          element_no: 1,
          units: [{
            label: "u1", zh: ["开关", "晶闸", "通断", "阀控", "控温"], en: ["switch", "gate", "power", "heating", "MOS"],
            en_patterns: ["a+"],
          }],
        },
        {
          element_no: 2,
          units: [{
            label: "u2", zh: ["传感", "探头", "采样", "感测", "测温"], en: ["sensor", "probe", "sample", "detect", "thermal"],
            zh_patterns: ["battery"],
          }],
        },
      ],
    }), (err) => err.code === "INVALID_KEYWORDS"
      && err.violations.some((v) => v.term === "a+" && v.rule === "OVERBROAD_WILDCARD_STEM")
      && err.violations.some((v) => v.term === "battery" && v.rule === "DATABASE_LANGUAGE_MISMATCH"));
  });

  // 8. DERIVATIONAL_SUFFIX_RE fires on vibration / detection / optimization (with UK/US optimi#+)
  const craftHints = analyzeQueryCraft({
    database: "DWPI",
    strategyGroup: "G1",
    isEnglishDb: true,
    textBlocks: [{
      feature_id: "1.1",
      operands: [
        { kind: "unit", label: "a", terms: ["vibration", "detection"] },
        { kind: "unit", label: "b", terms: ["optimization", "control"] },
      ],
    }],
    notTerms: [],
  });
  const stemHint = craftHints.find((s) => s.includes("CRAFT_USE_STEM_WILDCARD"));
  assert.ok(stemHint, `expected CRAFT_USE_STEM_WILDCARD, got ${JSON.stringify(craftHints)}`);
  assert.ok(stemHint.includes("vibration ->"));
  assert.ok(stemHint.includes("detection ->"));
  assert.ok(stemHint.includes("optimization -> optimi#+"));

  // 9. CRAFT_ENGLISH_QUESTION_SPACE warns on multi-word '?' misuse without false-positiving on colou?r+
  const qSpaceHints = analyzeQueryCraft({
    database: "ENTXT",
    strategyGroup: "G1",
    isEnglishDb: true,
    textBlocks: [{
      feature_id: "1.1",
      operands: [
        { kind: "unit", label: "a", terms: ["photon?count+", "machine?learn+", "colou?r+"] },
      ],
    }],
    notTerms: [],
  });
  const qHints = qSpaceHints.filter((s) => s.includes("CRAFT_ENGLISH_QUESTION_SPACE"));
  assert.equal(qHints.length, 2, `expected 2 CRAFT_ENGLISH_QUESTION_SPACE hints, got ${JSON.stringify(qSpaceHints)}`);
  assert.ok(qHints.some((s) => s.includes("photon?count+") && s.includes("parts: ['photon', 'count+']")));
  assert.ok(qHints.some((s) => s.includes("machine?learn+") && s.includes("parts: ['machine', 'learn+']")));
  assert.equal(qHints.some((s) => s.includes("colou?r+")), false);
});
