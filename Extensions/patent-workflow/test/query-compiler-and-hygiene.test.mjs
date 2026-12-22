import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { lintBooleanQuery } from "../../fusion-search/src/query-linter.mjs";
import { handleAnalysis, handleApplication, handleCharter } from "../src/case-handlers.mjs";
import { openDatabase, plainRow, SCHEMA_VERSION } from "../src/db.mjs";
import { PatentWorkflowError, toErrorResult } from "../src/errors.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { checkAtomicTerm, findCooccurringPairs, findOrSubsumptions } from "../src/term-hygiene.mjs";
import { validateAndComputeEvaluation } from "../src/validators.mjs";

function makeTempDb(prefix = "pw-qc-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, "w.sqlite");
  const db = openDatabase(dbPath);
  return { dir, dbPath, db, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function seedDomainCase(db, {
  caseId,
  title,
  cutoffDate = "2024.06.01",
  claimText,
  elements,
  features,
  effectImprovements = [],
}) {
  handleApplication(db, {
    action: "save_application",
    case_id: caseId,
    title,
    cutoff_date: cutoffDate,
    claims: [{ claim_no: 1, text: claimText }],
    description: { technical_field: "通用", background: "bg", summary: "sum", drawings: "", embodiments: "emb" },
  });
  handleAnalysis(db, {
    action: "save_analysis",
    case_id: caseId,
    claim_no: 1,
    technical_field: "通用",
    effect_field: "通用",
    effect_improvements: effectImprovements,
    elements: elements.map((e) => ({ element_no: e.element_no, name: e.name })),
  });
  handleAnalysis(db, {
    action: "save_classifications",
    case_id: caseId,
    claim_no: 1,
    elements: elements.map((e) => ({
      element_no: e.element_no,
      ipc: e.ipc ?? [],
      cpc: e.cpc ?? [],
      unresolved_reason: e.class_unresolved_reason ?? "",
    })),
  });
  handleCharter(db, {
    action: "save_feature_charter",
    case_id: caseId,
    claims: [{
      claim_no: 1,
      parent_claim_no: null,
      features,
    }],
  });
}

function rulesOfError(err) {
  const list = err.violations ?? [];
  return new Set(list.map((v) => v.rule));
}

function assertLintPass(database, query, cutoffDate = "2024.06.01") {
  const res = lintBooleanQuery({ database, query, cutoffDate });
  assert.deepEqual(res, { ok: true }, `compiled query failed fusion lint: ${query} -> ${JSON.stringify(res)}`);
}

test("schema v1 migrates cleanly to v2 preserving existing rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-v1-"));
  const dbPath = join(dir, "w.sqlite");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '1');
      CREATE TABLE cases (
        case_id TEXT PRIMARY KEY, title TEXT NOT NULL, raw_title TEXT NOT NULL,
        application_number TEXT NOT NULL DEFAULT '', cutoff_date TEXT NOT NULL DEFAULT '',
        raw_date TEXT NOT NULL DEFAULT '', applicant TEXT NOT NULL DEFAULT '',
        inventor TEXT NOT NULL DEFAULT '', agency TEXT NOT NULL DEFAULT '',
        abstract TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'completed',
        missing_json TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE claim_analyses (
        case_id TEXT NOT NULL, claim_no INTEGER NOT NULL,
        technical_field TEXT NOT NULL DEFAULT '', technical_problem TEXT NOT NULL DEFAULT '',
        inventive_concept TEXT NOT NULL DEFAULT '', key_means TEXT NOT NULL DEFAULT '',
        technical_effect TEXT NOT NULL DEFAULT '', effect_field TEXT NOT NULL DEFAULT '',
        effect_improvements_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'completed', missing_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL,
        PRIMARY KEY (case_id, claim_no)
      );
      CREATE TABLE search_elements (
        case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, element_no INTEGER NOT NULL,
        name TEXT NOT NULL, ipc_json TEXT NOT NULL DEFAULT '[]', cpc_json TEXT NOT NULL DEFAULT '[]',
        class_unresolved_reason TEXT NOT NULL DEFAULT '',
        keywords_zh_json TEXT NOT NULL DEFAULT '[]', keywords_en_json TEXT NOT NULL DEFAULT '[]',
        keyword_unresolved_reason TEXT NOT NULL DEFAULT '',
        classified_at INTEGER, keywords_at INTEGER,
        PRIMARY KEY (case_id, claim_no, element_no)
      );
      INSERT INTO cases (case_id, title, raw_title, created_at, updated_at) VALUES ('OLD1', '旧案', '旧案', 1, 1);
      INSERT INTO claim_analyses (case_id, claim_no, updated_at) VALUES ('OLD1', 1, 1);
      INSERT INTO search_elements (case_id, claim_no, element_no, name, keywords_zh_json, keywords_en_json)
        VALUES ('OLD1', 1, 1, '旧要素', '["电机"]', '["motor"]');
    `);
    raw.close();

    const upgraded = openDatabase(dbPath);
    try {
      const ver = plainRow(upgraded.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get());
      assert.equal(Number(ver.value), SCHEMA_VERSION);
      const el = plainRow(upgraded.prepare("SELECT name, keyword_units_json FROM search_elements WHERE case_id = 'OLD1'").get());
      assert.equal(el.name, "旧要素");
      assert.equal(el.keyword_units_json, "[]");
      const vcc = plainRow(upgraded.prepare("SELECT COUNT(*) AS cnt FROM verified_class_codes").get());
      assert.equal(Number(vcc.cnt), 0);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("term-hygiene detects non-atomic compounds, subsumptions, co-occurrence, and generic single chars", () => {
  assert.equal(checkAtomicTerm("权限最小化", { lang: "zh" }).exemptable, false);
  assert.equal(checkAtomicTerm("维护成本", { lang: "zh" }).exemptable, false);
  assert.equal(checkAtomicTerm("温度上升速率", { lang: "zh" }).rule, "COMPOUND_TERM_DETECTED");
  assert.equal(checkAtomicTerm("荷电状态", { lang: "zh" }).rule, "COMPOUND_TERM_DETECTED");
  assert.equal(checkAtomicTerm("state of charge", { lang: "en" }).rule, "COMPOUND_TERM_DETECTED");
  assert.equal(checkAtomicTerm("low-cost", { lang: "en" }).rule, "COMPOUND_TERM_DETECTED");
  assert.equal(checkAtomicTerm("化", { lang: "zh" }).rule, "ULTRA_GENERIC_SINGLE_CHAR");

  // Scientific/domain single terms pass without exemptions
  for (const okZh of ["滚珠丝杠", "液压缸", "单向阀", "散热片", "场效应管", "光刻胶", "区块链", "相控阵", "超材料", "钙钛矿", "聚四氟乙烯", "氢氧化钠", "碳酸锂", "发动机", "传感器", "热失控"]) {
    assert.equal(checkAtomicTerm(okZh, { lang: "zh" }).ok, true, `expected atomic pass: ${okZh}`);
  }
  for (const okEn of ["X-ray", "O-ring", "Wi-Fi", "Li-ion", "p-type", "CRISPR-Cas9"]) {
    assert.equal(checkAtomicTerm(okEn, { lang: "en" }).ok, true, `expected atomic pass: ${okEn}`);
  }

  // Subsumption & co-occurrence checks
  assert.equal(findOrSubsumptions(["激光", "光"], { isChinese: true }).length, 1);
  assert.equal(findOrSubsumptions(["雷达", "激光雷达"], { isChinese: true }).length, 1);
  assert.equal(findOrSubsumptions(["vibrat+", "vibration"], { isChinese: false }).length, 1);
  assert.equal(findOrSubsumptions(["LED", "OLED"], { isChinese: true }).length, 0);
  assert.equal(findOrSubsumptions(["car", "carbon"], { isChinese: false }).length, 0);
  assert.equal(findCooccurringPairs(["激光", "雷达"], ["一种激光雷达测距装置"], { isChinese: true }).length, 1);
  assert.equal(findCooccurringPairs(["缓冲", "减震"], ["一种缓冲减震结构"], { isChinese: true, confirmedReason: "并列同义" }).length, 0);
  // Separate corpus lines or embedded newlines must never trigger false adjacency matches
  assert.equal(findCooccurringPairs(["activate", "trigger"], ["activate", "trigger"], { isChinese: false }).length, 0);
  assert.equal(findCooccurringPairs(["activate", "trigger"], ["activate\ntrigger"], { isChinese: false }).length, 0);
  assert.equal(findCooccurringPairs(["decision", "strategy"], ["decision\r\nstrategy"], { isChinese: false }).length, 0);
  assert.equal(findCooccurringPairs(["激光", "雷达"], ["激光\n雷达"], { isChinese: true }).length, 0);
  assert.equal(findCooccurringPairs(["operating", "condition"], ["the operating condition is set"], { isChinese: false }).length, 1);
});

test("save_keywords validates unit-grouped hygiene, exemptions, and backward-compatible flattening", () => {
  const { db, close } = makeTempDb();
  try {
    seedDomainCase(db, {
      caseId: "KW1",
      title: "激光雷达维护装置",
      claimText: "一种装置，包括激光雷达组件以降低维护成本并提供缓冲减震功能。",
      elements: [{
        element_no: 1,
        name: "激光雷达",
        ipc: [{ path: [{ code: "G", meaning: "物理" }, { code: "G01S17/00", meaning: "使用电磁波的系统" }] }],
      }],
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种装置，", gist: "装置" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括激光雷达组件以降低维护成本并提供缓冲减震功能。", gist: "雷达与缓冲" },
      ],
    });

    // Rejects compound, subsumption, co-occurrence, generic char, and non-exemptable exemption
    assert.throws(
      () => handleAnalysis(db, {
        action: "save_keywords",
        case_id: "KW1",
        claim_no: 1,
        elements: [{
          element_no: 1,
          units: [
            {
              label: "坏组",
              zh: ["权限最小化", "维护成本", "激光", "光", "雷达", "化"],
              en: ["low-cost", "vibrat+", "vibration"],
              atomic_exemptions: [{ term: "维护成本", reason: "试图偷懒豁免" }],
            },
          ],
        }],
      }),
      (e) => {
        if (e.code !== "INVALID_KEYWORDS") return false;
        const r = rulesOfError(e);
        return r.has("COMPOUND_TERM_DETECTED")
          && r.has("OR_SUBSUMPTION_REDUNDANT")
          && r.has("OR_MISUSED_FOR_PROXIMITY")
          && r.has("ULTRA_GENERIC_SINGLE_CHAR");
      },
    );

    // Accepts clean grouped units + valid exemption + confirmed coordinate synonyms
    const ok = handleAnalysis(db, {
      action: "save_keywords",
      case_id: "KW1",
      claim_no: 1,
      elements: [{
        element_no: 1,
        units: [
          { label: "激光", zh: ["激光", "镭射", "光束"], en: ["laser", "beam"] },
          { label: "雷达", zh: ["雷达", "测距仪"], en: ["lidar", "radar"] },
          { label: "减振", zh: ["缓冲", "减震", "随机森林"], en: ["buffer", "damper", "shock"], confirm_cooccurring_reason: "并列同义", atomic_exemptions: [{ term: "随机森林", reason: "经典算法名" }] },
        ],
      }],
    });
    assert.equal(ok.status, "completed");
    const saved = handleAnalysis(db, { action: "get_analysis", case_id: "KW1", claim_no: 1 });
    assert.equal(saved.elements[0].keyword_units.length, 3);
    assert.ok(saved.elements[0].keywords_zh.length >= 5);
    assert.ok(saved.elements[0].keywords_en.length >= 5);
  } finally {
    close();
  }
});

test("six-domain universal acceptance: every compiled query passes fusion lintBooleanQuery", () => {
  const { db, close } = makeTempDb();
  try {
    // 1. Mechanical
    seedDomainCase(db, {
      caseId: "D1-MECH",
      title: "进给传动机构",
      claimText: "一种传动机构，包括滚珠丝杠、液压缸和单向阀，并在端盖设置散热片。",
      elements: [{
        element_no: 1,
        name: "滚珠丝杠传动",
        ipc: [{ path: [{ code: "F", meaning: "机械工程" }, { code: "F16H25/22", meaning: "螺旋传动" }] }],
      }],
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种传动机构，", gist: "传动机构" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括滚珠丝杠、液压缸和单向阀，", gist: "丝杠液压阀" },
        { feature_id: "1.2", is_inventive_point: true, verbatim_text: "并在端盖设置散热片。", gist: "端盖散热片" },
      ],
    });
    const r1 = handleSearchCoord(db, {
      action: "compile_query", case_id: "D1-MECH", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1", "1.2"],
      class_blocks: [{ codes: [{ code: "F16H25/22" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "5D",
        operands: [
          { kind: "unit", label: "阀体", terms: ["单向阀", "止回阀", "液压缸"] },
          { kind: "unit", label: "散热件", terms: ["散热片", "翅片"] },
        ],
      }],
    });
    assertLintPass("CNTXT", r1.query);

    // 2. Electrical / Semiconductor with fused_aliases ("温升")
    seedDomainCase(db, {
      caseId: "D2-EE",
      title: "功率器件监测",
      claimText: "一种场效应管模块，监测温度上升速率并输出SOC与IGBT保护信号。",
      elements: [{
        element_no: 1,
        name: "功率监测",
        ipc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H02H7/12", meaning: "变换器保护" }] }],
        cpc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H01L29/78", meaning: "场效应管" }] }],
      }],
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种场效应管模块，", gist: "场效应管" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "监测温度上升速率并输出SOC与IGBT保护信号。", gist: "温升与SOC" },
      ],
    });
    const r2 = handleSearchCoord(db, {
      action: "compile_query", case_id: "D2-EE", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "H02H7/12" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "3D",
        fused_aliases: ["温升"],
        operands: [
          {
            kind: "phrase",
            label: "温度变化",
            operator: "3D",
            operands: [
              { kind: "unit", label: "温度", terms: ["温度", "热"] },
              { kind: "unit", label: "上升", terms: ["上升", "升高"] },
            ],
          },
          { kind: "unit", label: "速率", terms: ["速率", "斜率", "梯度"] },
        ],
      }],
    });
    assertLintPass("CNTXT", r2.query);
    assert.ok(r2.query.includes("OR 温升"), `expected fused alias in ${r2.query}`);

    // 3. CS / AI (DWPI English + stems + X-ray/p-type + L2 OR paths)
    seedDomainCase(db, {
      caseId: "D3-CS",
      title: "Blockchain Clustering",
      claimText: "A blockchain node uses CNN clustering on X-ray and p-type sensor streams.",
      elements: [{
        element_no: 1,
        name: "集群节点",
        ipc: [{ path: [{ code: "G", meaning: "physics" }, { code: "G06N3/04", meaning: "neural networks" }] }],
      }],
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "A blockchain node", gist: "node" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "uses CNN clustering on X-ray and p-type sensor streams.", gist: "clustering" },
      ],
    });
    const r3 = handleSearchCoord(db, {
      action: "compile_query", case_id: "D3-CS", claim_no: 1, database: "DWPI",
      level: "L2", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G06N3/04" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "S",
        operands: [
          { kind: "unit", label: "cluster", terms: ["cluster+", "categoriz+"] },
          { kind: "unit", label: "probe", terms: ["X-ray", "p-type"] },
        ],
      }],
    });
    assertLintPass("DWPI", r3.query);
    assert.ok(r3.query.includes('"X-ray"'));
    assert.ok(r3.query.includes('"p-type"'));

    // 4. Chemical / Materials (single-segment long chemical + units/formulas in CNTXT)
    seedDomainCase(db, {
      caseId: "D4-CHEM",
      title: "钙钛矿包覆电极",
      claimText: "一种钙钛矿电极，含聚四氟乙烯、氢氧化钠、碳酸锂及LiFePO4并测定pH和kPa。",
      elements: [{
        element_no: 1,
        name: "电极材料",
        ipc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H01M4/58", meaning: "正极材料" }] }],
      }],
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种钙钛矿电极，", gist: "钙钛矿" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "含聚四氟乙烯、氢氧化钠、碳酸锂及LiFePO4并测定pH和kPa。", gist: "配方参数" },
      ],
    });
    const r4 = handleSearchCoord(db, {
      action: "compile_query", case_id: "D4-CHEM", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "H01M4/58" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "5D",
        operands: [
          { kind: "unit", label: "粘结剂", terms: ["聚四氟乙烯", "PTFE"] },
          { kind: "unit", label: "盐碱", terms: ["氢氧化钠", "碳酸锂", "LiFePO4", "pH", "kPa", "mmol"] },
        ],
      }],
    });
    assertLintPass("CNTXT", r4.query);

    // 5. Bio / Pharma (exemption + PCR fused_aliases + CRISPR-Cas9)
    seedDomainCase(db, {
      caseId: "D5-BIO",
      title: "抗体检测法",
      claimText: "一种利用单克隆抗体和聚合酶链式反应PCR及CRISPR-Cas9进行基因检测的试剂盒。",
      elements: [{
        element_no: 1,
        name: "检测试剂",
        ipc: [{ path: [{ code: "C", meaning: "化学" }, { code: "C12Q1/68", meaning: "核酸检测" }] }],
      }],
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种利用单克隆抗体", gist: "抗体" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "和聚合酶链式反应PCR及CRISPR-Cas9进行基因检测的试剂盒。", gist: "PCR编辑" },
      ],
    });
    const r5 = handleSearchCoord(db, {
      action: "compile_query", case_id: "D5-BIO", claim_no: 1, database: "CNTXT",
      level: "L2", strategy_group: "G1",
      covered_features: [], residual_features: ["1.0", "1.1"],
      class_blocks: [{ codes: [{ code: "C12Q1/68" }] }],
      atomic_exemptions: [{ term: "单克隆抗体", reason: "生物领域标准专有名词" }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "S",
        operands: [
          {
            kind: "phrase",
            label: "PCR扩增",
            operator: "3D",
            fused_aliases: ["PCR"],
            operands: [
              { kind: "unit", label: "聚合酶", terms: ["聚合酶", "扩增酶"] },
              { kind: "unit", label: "链式", terms: ["链式", "连锁"] },
              { kind: "unit", label: "反应", terms: ["反应", "扩增"] },
            ],
          },
          { kind: "unit", label: "抗体编辑", terms: ["单克隆抗体", "CRISPR-Cas9"] },
        ],
      }],
    });
    assertLintPass("CNTXT", r5.query);
    assert.ok(r5.query.includes("OR PCR"));

    // 6. Telecom / Optics (G6 multi-class, G5 pure keyword L3, L3 HIGH + extra_verified_codes)
    seedDomainCase(db, {
      caseId: "D6-TEL",
      title: "相控阵超材料天线",
      claimText: "一种5G相控阵超材料天线，工作在MHz和GHz频段。",
      elements: [
        { element_no: 1, name: "相控阵", ipc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H01Q3/26", meaning: "波束扫描阵列" }] }] },
        { element_no: 2, name: "超材料", cpc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H01Q15/00", meaning: "反射面与超表面" }] }] },
      ],
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种5G相控阵超材料天线，", gist: "相控阵" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "工作在MHz和GHz频段。", gist: "频段" },
      ],
    });
    const r6G6 = handleSearchCoord(db, {
      action: "compile_query", case_id: "D6-TEL", claim_no: 1, database: "CNTXT",
      level: "L2", strategy_group: "G6",
      covered_features: ["1.0", "1.1"], residual_features: [],
      class_blocks: [
        { codes: [{ code: "H01Q3/26" }] },
        { codes: [{ code: "H01Q15/00", system: "CPC" }] },
      ],
    });
    assertLintPass("CNTXT", r6G6.query);

    const r6G5 = handleSearchCoord(db, {
      action: "compile_query", case_id: "D6-TEL", claim_no: 1, database: "CNTXT",
      level: "L3", strategy_group: "G5",
      covered_features: [], residual_features: ["1.0", "1.1"],
      text_blocks: [{
        feature_id: "1.0",
        operator: "S",
        operands: [
          { kind: "unit", label: "阵列", terms: ["相控阵", "电扫阵列"] },
          { kind: "unit", label: "材料", terms: ["超材料", "超表面"] },
          { kind: "unit", label: "频段", terms: ["5G", "MHz", "GHz"] },
        ],
      }],
    });
    assertLintPass("CNTXT", r6G5.query);

    const r6L3 = handleSearchCoord(db, {
      action: "compile_query", case_id: "D6-TEL", claim_no: 1, database: "CNTXT",
      level: "L3", strategy_group: "G3",
      covered_features: ["1.0"], residual_features: ["1.1"],
      extra_verified_codes: [{ code: "H01Q3/00", system: "IC", meaning: "天线方向图控制" }],
      class_blocks: [{ codes: [{ code: "H01Q3/00", scope: "HIGH" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operands: [{ kind: "unit", label: "频段", terms: ["MHz", "GHz", "毫米波"] }],
      }],
    });
    assertLintPass("CNTXT", r6L3.query);
    const persisted = plainRow(db.prepare("SELECT meaning FROM verified_class_codes WHERE case_id = 'D6-TEL' AND code = 'H01Q3/00'").get());
    assert.equal(persisted.meaning, "天线方向图控制");
  } finally {
    close();
  }
});

test("query compiler blocks all low-quality trap shapes and enforces cross-round progress", () => {
  const { db, close } = makeTempDb();
  try {
    seedDomainCase(db, {
      caseId: "TRAPS",
      title: "驾驶风格聚类与激光雷达维护",
      claimText: "采集驾驶习惯与激光雷达点云并聚类得到风格类别，降低维护成本。",
      effectImprovements: ["降低延迟"],
      elements: [
        {
          element_no: 1,
          name: "驾驶风格",
          ipc: [{ path: [{ code: "B", meaning: "作业运输" }, { code: "B60W40/09", meaning: "驾驶员的驾驭风格或驾驭习惯" }] }],
          cpc: [{ path: [{ code: "B", meaning: "作业运输" }, { code: "B60W2540/30", meaning: "驾驶员操作参数" }] }],
        },
        { element_no: 2, name: "壳体" },
      ],
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "采集驾驶习惯与", gist: "驾驶习惯" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "激光雷达点云并聚类得到风格类别，", gist: "聚类" },
        { feature_id: "1.2", is_inventive_point: true, verbatim_text: "降低维护成本。", gist: "低成本" },
      ],
    });
    handleAnalysis(db, {
      action: "save_keywords",
      case_id: "TRAPS",
      claim_no: 1,
      elements: [
        {
          element_no: 1,
          units: [
            { label: "点云", zh: ["点云", "三维点", "点集"], en: ["cloud", "voxel", "point"] },
            { label: "雷达", zh: ["雷达", "测距仪"], en: ["lidar", "radar"] },
          ],
        },
        {
          element_no: 2,
          zh: ["壳体", "外壳", "机壳", "罩体", "箱体"],
          en: ["housing", "casing", "shell", "cover", "enclosure"],
        },
      ],
    });

    // Multi-violation check: unverified code, CPC-only /IC, subsumption, co-occurrence, compounds, F in L1;
    // cross-element / cross-unit mixes are downgraded to warnings (not hard blocks).
    assert.throws(
      () => handleSearchCoord(db, {
        action: "compile_query", case_id: "TRAPS", claim_no: 1, database: "CNTXT",
        level: "L1", strategy_group: "G1",
        covered_features: ["1.0"], residual_features: ["1.1"],
        class_blocks: [{ codes: [{ code: "H04L99/99" }, { code: "B60W2540/30", system: "IC" }] }],
        text_blocks: [{
          feature_id: "1.1",
          operator: "F",
          operands: [
            { kind: "unit", label: "混1", terms: ["激光", "光", "雷达", "点云", "壳体", "维护成本"] },
            { kind: "unit", label: "裸", terms: ["阀"] },
          ],
        }],
      }),
      (e) => {
        if (e.code !== "QUERY_QUALITY_FAILED") return false;
        const r = rulesOfError(e);
        return r.has("UNVERIFIED_CLASS_CODE")
          && r.has("CPC_ONLY_CODE_WITH_IC")
          && r.has("PROXIMITY_OUT_OF_LEVEL_RANGE")
          && r.has("OR_SUBSUMPTION_REDUNDANT")
          && r.has("OR_MISUSED_FOR_PROXIMITY")
          && !r.has("OR_CROSS_UNIT_MIX")
          && !r.has("OR_CROSS_ELEMENT_MIX")
          && r.has("COMPOUND_TERM_DETECTED")
          && r.has("BARE_SINGLE_WORD_UNIT");
      },
    );

    // Cross-element / cross-unit synonyms and baseline adjacent terms compile cleanly with warnings
    handleSearchCoord(db, {
      action: "save_baseline", case_id: "TRAPS", claim_no: 1, element_id: "BL-1",
      reference_kind: "text", reference: "baseline",
      terms_zh: [{ term: "壳体", weight: 3 }, { term: "罩体", weight: 2 }],
      terms_en: [{ term: "activate", weight: 3 }, { term: "trigger", weight: 3 }, { term: "decision", weight: 2 }, { term: "strategy", weight: 2 }],
    });
    const crossWarn = handleSearchCoord(db, {
      action: "compile_query", case_id: "TRAPS", claim_no: 1, database: "DWPI",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "B60W40/09" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "5D",
        operands: [
          { kind: "unit", label: "trigger_grp", terms: ["activate", "trigger", "housing", "lidar"] },
          { kind: "unit", label: "point_grp", terms: ["cloud", "lidar"] },
        ],
      }],
    });
    assert.equal(crossWarn.ok, true);
    assert.ok(crossWarn.warnings.some((w) => w.includes("OR_CROSS_ELEMENT_MIX")));
    assert.ok(crossWarn.warnings.some((w) => w.includes("OR_CROSS_UNIT_MIX")));
    assertLintPass("DWPI", crossWarn.query);

    // Classification meaning restatement blocked when standalone, allowed as anchor + residual
    assert.throws(
      () => handleSearchCoord(db, {
        action: "compile_query", case_id: "TRAPS", claim_no: 1, database: "CNTXT",
        level: "L1", strategy_group: "G1",
        covered_features: [], residual_features: ["1.1"],
        class_blocks: [{ codes: [{ code: "B60W40/09" }] }],
        text_blocks: [{
          feature_id: "1.1",
          operator: "2D",
          operands: [
            { kind: "unit", label: "驾驶", terms: ["驾驶", "驾驭"] },
            { kind: "unit", label: "习惯", terms: ["习惯", "风格"] },
          ],
        }],
      }),
      (e) => e.code === "QUERY_QUALITY_FAILED" && rulesOfError(e).has("CLASS_MEANING_RESTATEMENT"),
    );

    const anchorPlusResidual = handleSearchCoord(db, {
      action: "compile_query", case_id: "TRAPS", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "B60W40/09" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "5D",
        operands: [
          {
            kind: "phrase",
            role: "anchor",
            operator: "2D",
            operands: [
              { kind: "unit", label: "驾驶", terms: ["驾驶", "驾驭"] },
              { kind: "unit", label: "习惯", terms: ["习惯", "风格"] },
            ],
          },
          { kind: "unit", label: "聚类", terms: ["聚类", "分簇", "聚簇"] },
        ],
      }],
    });
    assertLintPass("CNTXT", anchorPlusResidual.query);

    // Strategy shape & L1 limits & bare single-word block vs unique_term_reason
    assert.throws(
      () => handleSearchCoord(db, {
        action: "compile_query", case_id: "TRAPS", claim_no: 1, database: "CNTXT",
        level: "L1", strategy_group: "G5",
        class_blocks: [{ codes: [{ code: "B60W40/09" }] }],
        text_blocks: [{ feature_id: "1.1", operands: [{ kind: "unit", label: "裸", terms: ["阀"] }] }],
      }),
      (e) => {
        const r = rulesOfError(e);
        return r.has("STRATEGY_GROUP_SHAPE_MISMATCH") && r.has("BARE_SINGLE_WORD_BLOCK");
      },
    );
    assert.throws(
      () => handleSearchCoord(db, {
        action: "compile_query", case_id: "TRAPS", claim_no: 1, database: "CNTXT",
        level: "L1", strategy_group: "G1",
        covered_features: ["1.0"], residual_features: ["1.1"],
        class_blocks: [{ codes: [{ code: "B60W40/09" }] }],
        text_blocks: [
          { feature_id: "1.1", operands: [{ kind: "unit", label: "a", terms: ["聚类", "分簇"] }] },
          { feature_id: "1.1", operands: [{ kind: "unit", label: "b", terms: ["点云", "三维点"] }] },
          { feature_id: "1.1", operands: [{ kind: "unit", label: "c", terms: ["外壳", "机壳"] }] },
        ],
      }),
      (e) => rulesOfError(e).has("L1_TOO_MANY_AND_BLOCKS"),
    );

    // Record R1 then verify duplicate & proximity-only vs narrowing_from_hits >= 400
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "TRAPS", claim_no: 1, database: "CNTXT", round: 1,
      level: "L1", strategy_group: "G1", query: anchorPlusResidual.query,
      session_id: "S-1", total_hits: 100,
    });
    assert.throws(
      () => handleSearchCoord(db, {
        action: "compile_query", case_id: "TRAPS", claim_no: 1, database: "CNTXT",
        level: "L1", strategy_group: "G1",
        covered_features: ["1.0"], residual_features: ["1.1"],
        class_blocks: [{ codes: [{ code: "B60W40/09" }] }],
        text_blocks: [{
          feature_id: "1.1",
          operator: "5D",
          operands: [
            {
              kind: "phrase",
              role: "anchor",
              operator: "2D",
              operands: [
                { kind: "unit", label: "驾驶", terms: ["驾驶", "驾驭"] },
                { kind: "unit", label: "习惯", terms: ["习惯", "风格"] },
              ],
            },
            { kind: "unit", label: "聚类", terms: ["聚类", "分簇", "聚簇"] },
          ],
        }],
      }),
      (e) => rulesOfError(e).has("DUPLICATE_PREVIOUS_QUERY"),
    );
    // Proximity-only tweak blocked when narrowing_from_hits = 0
    assert.throws(
      () => handleSearchCoord(db, {
        action: "compile_query", case_id: "TRAPS", claim_no: 1, database: "CNTXT",
        level: "L1", strategy_group: "G1",
        covered_features: ["1.0"], residual_features: ["1.1"],
        class_blocks: [{ codes: [{ code: "B60W40/09" }] }],
        text_blocks: [{
          feature_id: "1.1",
          operator: "3D",
          operands: [
            {
              kind: "phrase",
              role: "anchor",
              operator: "2D",
              operands: [
                { kind: "unit", label: "驾驶", terms: ["驾驶", "驾驭"] },
                { kind: "unit", label: "习惯", terms: ["习惯", "风格"] },
              ],
            },
            { kind: "unit", label: "聚类", terms: ["聚类", "分簇", "聚簇"] },
          ],
        }],
      }),
      (e) => rulesOfError(e).has("PROXIMITY_ONLY_CHANGE"),
    );
    // Allowed when narrowing_from_hits >= 400
    const narrowed = handleSearchCoord(db, {
      action: "compile_query", case_id: "TRAPS", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1", narrowing_from_hits: 600,
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "B60W40/09" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "3D",
        operands: [
          {
            kind: "phrase",
            role: "anchor",
            operator: "2D",
            operands: [
              { kind: "unit", label: "驾驶", terms: ["驾驶", "驾驭"] },
              { kind: "unit", label: "习惯", terms: ["习惯", "风格"] },
            ],
          },
          { kind: "unit", label: "聚类", terms: ["聚类", "分簇", "聚簇"] },
        ],
      }],
    });
    assertLintPass("CNTXT", narrowed.query);

    // unique_term_reason allows single-term unit inside a phrase
    const withUnique = handleSearchCoord(db, {
      action: "compile_query", case_id: "TRAPS", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "B60W40/09" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "3D",
        operands: [
          { kind: "unit", label: "瞬时", terms: ["瞬时", "实时"] },
          { kind: "unit", label: "功率", terms: ["功率"], unique_term_reason: "唯一物理量术语" },
        ],
      }],
    });
    assertLintPass("CNTXT", withUnique.query);
  } finally {
    close();
  }
});

test("audit regressions: compiler-linter parity, extra_verified_codes hygiene, cross-domain exemptions, L3/0-hit flows, OR-phrase gate, and boundary-safe diff", async () => {
  const { isProximityOnlyDiff } = await import("../src/validators.mjs");
  const { termOverlapsMeaning, extractMeaningTokens } = await import("../src/term-hygiene.mjs");

  // 1. Part/model/power codes must not falsely match proximity-only diff
  assert.equal(isProximityOnlyDiff("(X10D OR Y)/BA", "(X20D OR Y)/BA"), false);
  assert.equal(isProximityOnlyDiff("(V1W OR Y)/BA", "(V2W OR Y)/BA"), false);
  assert.equal(isProximityOnlyDiff("(A 3D B)/BA", "(A 8D B)/BA"), true);

  // 2. Wildcard-vs-wildcard & hyphenated scientific terms must not false-subsumption
  assert.equal(findOrSubsumptions(["car#", "car+"], { isChinese: false }).length, 0);
  assert.equal(findOrSubsumptions(["ion", "Li-ion"], { isChinese: false }).length, 0);
  assert.equal(findOrSubsumptions(["ring", "O-ring"], { isChinese: false }).length, 0);
  assert.equal(findOrSubsumptions(["Cas9", "CRISPR-Cas9"], { isChinese: false }).length, 0);
  assert.equal(findOrSubsumptions(["5G", "5G-A"], { isChinese: false }).length, 0);

  // 3. English meaning overlap must not collide on 5-char prefixes (electrode vs electrical, silicon vs silica)
  const meaningTokens = extractMeaningTokens(["electrical circuit silicon plate capacitor"], { isChinese: false });
  assert.equal(termOverlapsMeaning("electrode", meaningTokens), false);
  assert.equal(termOverlapsMeaning("silicone", meaningTokens), false);
  assert.equal(termOverlapsMeaning("platelet", meaningTokens), false);
  assert.equal(termOverlapsMeaning("circular", meaningTokens), false);

  // 4. Suggested split filters dead single chars ("化") and standard scientific hyphenated terms pass
  const splitHint = checkAtomicTerm("权限最小化", { lang: "zh" });
  assert.equal(splitHint.exemptable, false);
  assert.equal(splitHint.suggested_split.includes("化"), false);
  for (const okEn of ["beta-cyclodextrin", "in-situ", "on-chip", "open-loop", "dc-dc", "12-bit", "Ka-band", "mm-wave", "ball-screw", "real-time", "cross-link+"]) {
    assert.equal(checkAtomicTerm(okEn, { lang: "en" }).ok, true, `expected hyphenated pass: ${okEn}`);
  }
  assert.equal(checkAtomicTerm("电源管理", { lang: "zh", exemptionMap: new Map([["电源管理", "标准领域术语"]]) }).ok, true);
  assert.equal(checkAtomicTerm("电 机", { lang: "zh" }).rule, "COMPOSITE_OR_DELIMITER");

  const { db, close } = makeTempDb("pw-qc-audit-");
  try {
    seedDomainCase(db, {
      caseId: "AUDIT",
      title: "激光雷达测试",
      claimText: "一种激光雷达装置，采集点云与温度信号并降低功耗。",
      elements: [{
        element_no: 1,
        name: "激光雷达",
        ipc: [{ path: [{ code: "G", meaning: "物理" }, { code: "G01S17/42", meaning: "测量距离与速度" }] }],
      }],
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种激光雷达装置，", gist: "装置" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "采集点云与温度信号并降低功耗。", gist: "采集" },
      ],
    });

    // P/F do NOT enable unconstrained single chars; bad syntax in unit/fused_alias/not_terms blocked
    assert.throws(
      () => handleSearchCoord(db, {
        action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
        level: "L2", strategy_group: "G1",
        covered_features: ["1.0"], residual_features: ["1.1"],
        class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
        text_blocks: [{
          feature_id: "1.1",
          operator: "P",
          fused_aliases: ["温 升", "化"],
          operands: [
            { kind: "unit", label: "高低", terms: ["高", "低"] },
            { kind: "unit", label: "坏词", terms: ["电 机", "foo/BA", "#1", "IPC:G06F"] },
          ],
        }],
        not_terms: ["化", "foo bar"],
      }),
      (e) => {
        const r = rulesOfError(e);
        return r.has("UNCONSTRAINED_GENERIC_SINGLE_CHAR")
          && r.has("ULTRA_GENERIC_SINGLE_CHAR")
          && r.has("COMPOSITE_OR_DELIMITER")
          && r.has("FORBIDDEN_CLASS_PREFIX")
          && r.has("HISTORY_REFERENCE");
      },
    );

    // extra_verified_codes validates CPC-only, shape, blank meaning, and only persists actually used codes
    assert.throws(
      () => handleSearchCoord(db, {
        action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
        level: "L1", strategy_group: "G6", degenerate_g6_reason: "test",
        extra_verified_codes: [
          { code: "Y02E60/10", system: "IC", meaning: "储能" },
          { code: "FOOBAR", meaning: "坏码" },
          { code: "G01S17/01", meaning: "   " },
        ],
        class_blocks: [{ codes: [{ code: "FOOBAR" }] }],
      }),
      (e) => {
        const r = rulesOfError(e);
        return r.has("CPC_ONLY_CODE_WITH_IC") && r.has("INVALID_CLASSIFICATION");
      },
    );

    // Unused valid extra code must NOT be persisted; mixed-case bio/semi/telecom/SI units & quoted extra_filters & NOT grouping pass lint
    const cleanCompiled = handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      extra_verified_codes: [{ code: "H01Q3/99", system: "IC", meaning: "未使用代码" }],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "5D",
        fused_aliases: ["SOC", "SOC", "温度"],
        operands: [
          { kind: "unit", label: "器件", terms: ["siRNA", "mmWave", "FinFET", "nMOS", "qPCR", "mbar", "PyTorch"] },
          { kind: "unit", label: "温度", terms: ["温度", "热量"] },
        ],
      }],
      extra_filters: [{ field: "PA", terms: ["Huawei Technologies Co., Ltd."] }],
      not_terms: ["超声", "声呐"],
    });
    assertLintPass("CNTXT", cleanCompiled.query);
    assert.ok(cleanCompiled.query.startsWith("(("), `expected explicit NOT grouping: ${cleanCompiled.query}`);
    assert.equal(plainRow(db.prepare("SELECT COUNT(*) AS cnt FROM verified_class_codes WHERE case_id = 'AUDIT' AND code = 'H01Q3/99'").get()).cnt, 0);

    // Phrase with operator='OR' must NOT bypass co-occurrence / subsumption gate
    assert.throws(
      () => handleSearchCoord(db, {
        action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
        level: "L2", strategy_group: "G1",
        covered_features: ["1.0"], residual_features: ["1.1"],
        class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
        text_blocks: [{
          feature_id: "1.1",
          operator: "OR",
          operands: [
            { kind: "unit", label: "a", terms: ["激光"], unique_term_reason: "u" },
            { kind: "unit", label: "b", terms: ["雷达"], unique_term_reason: "u" },
          ],
        }],
      }),
      (e) => rulesOfError(e).has("OR_MISUSED_FOR_PROXIMITY"),
    );

    // L3 with problem/effect block allowed without changing subgroup class; widening from 0-hit round allowed
    const r1Zero = handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "3D",
        operands: [
          { kind: "unit", label: "点云", terms: ["点云", "三维点"] },
          { kind: "unit", label: "热", terms: ["温度", "热量"] },
        ],
      }],
    });
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "AUDIT", claim_no: 1, database: "CNTXT", round: 1,
      level: "L1", strategy_group: "G1", query: r1Zero.query, session_id: "S-ZERO", total_hits: 0,
    });
    const r2Widen = handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "8D",
        operands: [
          { kind: "unit", label: "点云", terms: ["点云", "三维点"] },
          { kind: "unit", label: "热", terms: ["温度", "热量"] },
        ],
      }],
    });
    assertLintPass("CNTXT", r2Widen.query);

    const r3Effect = handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L3", strategy_group: "G2",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{
        feature_id: "1.1",
        role: "effect",
        operands: [{ kind: "unit", label: "功耗", terms: ["功耗", "能耗"] }],
      }],
    });
    assertLintPass("CNTXT", r3Effect.query);

    // Inner operand role='effect' must still be blocked in L1
    assert.throws(
      () => handleSearchCoord(db, {
        action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
        level: "L1", strategy_group: "G1",
        covered_features: ["1.0"], residual_features: ["1.1"],
        class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
        text_blocks: [{
          feature_id: "1.1",
          operands: [{ kind: "unit", label: "功耗", role: "effect", terms: ["功耗", "能耗"] }],
        }],
      }),
      (e) => rulesOfError(e).has("L1_EFFECT_OR_PROBLEM_FORBIDDEN"),
    );
  } finally {
    close();
  }
});

test("full-diff review regressions: OR-of-proximity phrases, not_terms/extra_filters/hyphen parity, W->3W widening, 消息摘要, warnings forwarded", () => {
  const { db, close } = makeTempDb("pw-comp-fullrev-");
  try {
    seedDomainCase(db, {
      caseId: "AUDIT",
      title: "激光雷达测试",
      claimText: "一种激光雷达装置，采集点云与温度信号并降低功耗。",
      elements: [{
        element_no: 1,
        name: "激光雷达",
        ipc: [{ path: [{ code: "G", meaning: "物理" }, { code: "G01S17/42", meaning: "测量距离与速度" }] }],
      }],
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种激光雷达装置，", gist: "装置" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "采集点云与温度信号并降低功耗。", gist: "采集" },
      ],
    });

    // B-H3: OR of two proximity phrases must NOT flatten into false OR_MISUSED_FOR_PROXIMITY
    const orProx = handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "OR",
        operands: [
          { kind: "phrase", operator: "3D", operands: [
            { kind: "unit", label: "温度", terms: ["温度", "温热"] },
            { kind: "unit", label: "升高", terms: ["上升", "升高"] },
          ]},
          { kind: "phrase", operator: "3D", operands: [
            { kind: "unit", label: "热量", terms: ["热量", "热能"] },
            { kind: "unit", label: "积聚", terms: ["积聚", "聚集"] },
          ]},
        ],
      }],
    });
    assertLintPass("CNTXT", orProx.query);

    // B-H6: not_terms & fused_aliases subsumption emit valid detail/hint/context; extra_filters embedded quote blocked; Li-ion passes CNTXT & linter
    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{ feature_id: "1.1", operands: [{ kind: "unit", label: "点云", terms: ["点云", "三维点"] }] }],
      not_terms: ["雷达", "激光雷达"],
    }), (e) => e.violations?.some((v) => v.rule === "OR_SUBSUMPTION_REDUNDANT" && typeof v.detail === "string" && v.detail.length > 0 && v.context === "not_terms:雷达|激光雷达"));

    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "3D",
        fused_aliases: ["雷达", "激光雷达"],
        operands: [
          { kind: "unit", label: "点云", terms: ["点云", "三维点"] },
          { kind: "unit", label: "热", terms: ["温度", "热量"] },
        ],
      }],
    }), (e) => e.violations?.some((v) => v.rule === "OR_SUBSUMPTION_REDUNDANT" && typeof v.detail === "string" && v.detail.length > 0 && v.context === "fused_alias:雷达|激光雷达"));

    // B-L1: toErrorResult forwards non-empty error.warnings
    const errRes = toErrorResult(new PatentWorkflowError("QUERY_QUALITY_FAILED", "bad", { warnings: ["w1"] }));
    assert.deepEqual(errRes.error.warnings, ["w1"]);
    const errNoWarn = toErrorResult(new PatentWorkflowError("QUERY_QUALITY_FAILED", "bad", { warnings: [] }));
    assert.equal("warnings" in errNoWarn.error, false);

    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{ feature_id: "1.1", operands: [{ kind: "unit", label: "点云", terms: ["点云", "三维点"] }] }],
      extra_filters: [{ field: "PA", terms: ['Foo "Bar" Inc'] }],
    }), (e) => rulesOfError(e).has("INVALID_TERM_SYNTAX"));

    assert.throws(() => handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{ feature_id: "1.1", operands: [{ kind: "unit", label: "热", terms: ["pre-heat+", "加热"] }] }],
    }), (e) => rulesOfError(e).has("DATABASE_LANGUAGE_MISMATCH"));

    const liIon = handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{ feature_id: "1.1", operands: [{ kind: "unit", label: "电池", terms: ["Li-ion", "锂电池"] }] }],
    });
    assertLintPass("CNTXT", liIon.query);

    // B-M4: 0-hit round with bare W widens cleanly to 3W
    handleSearchCoord(db, {
      action: "record_search_round", case_id: "AUDIT", claim_no: 1, database: "CNTXT", round: 1,
      level: "L1", strategy_group: "G1",
      query: 'G01S17/42/IC AND ((点云 OR 三维点) W (温度 OR 热量))/BA AND PD < "2024.01.01"',
      session_id: "S-W0", total_hits: 0,
    });
    const widened = handleSearchCoord(db, {
      action: "compile_query", case_id: "AUDIT", claim_no: 1, database: "CNTXT",
      level: "L1", strategy_group: "G1",
      covered_features: ["1.0"], residual_features: ["1.1"],
      class_blocks: [{ codes: [{ code: "G01S17/42" }] }],
      text_blocks: [{
        feature_id: "1.1",
        operator: "3W",
        operands: [
          { kind: "unit", label: "点云", terms: ["点云", "三维点"] },
          { kind: "unit", label: "热", terms: ["温度", "热量"] },
        ],
      }],
    });
    assertLintPass("CNTXT", widened.query);

    // B-M5: technical phrase "消息摘要" allowed in evaluation summary while "摘要：" still blocked
    const evalOk = validateAndComputeEvaluation({
      targetFeatures: [{ feature_id: "1.0", is_inventive_point: 0 }, { feature_id: "1.1", is_inventive_point: 1 }],
      allFeatureIds: ["1.0", "1.1"],
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "D1公开了一种系统。" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0005]"], summary: "D1公开了计算消息摘要以验证完整性。" },
      ],
    });
    assert.equal(evalOk.verdict_type, "X");
  } finally {
    close();
  }
});
