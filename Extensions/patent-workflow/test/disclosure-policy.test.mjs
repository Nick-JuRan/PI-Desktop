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
import {
  CITATION_SOURCE_LEAK_RE,
  DISCLOSURE_MODES,
  EVALUATION_STATUSES,
  GIST_LEAK_RE,
  normalizeParagraphRef,
  PARAGRAPH_REF_LEAK_RE,
  parseSemanticSpecJson,
  resolveDisclosureMode,
  validateAndComputeEvaluation,
  validateSemanticSpec,
} from "../src/disclosure-policy.mjs";
import { handleReaderCoord } from "../src/reader-handlers.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { handleSummary } from "../src/summary-handlers.mjs";
import { validateAndComputeEvaluation as reexportedEval, validateFeatureCharter } from "../src/validators.mjs";

function makeTempDb(prefix = "pw-disclosure-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, "workflow.sqlite");
  const db = openDatabase(dbPath);
  return {
    dir,
    dbPath,
    db,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function assertNoEmptyStringsInEvidence(evidenceObj, label) {
  for (const [fid, cell] of Object.entries(evidenceObj)) {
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

test("open-ended semantic_spec supports algorithm, mechanical, and chemical domains without fixed sub-fields", () => {
  assert.equal(reexportedEval, validateAndComputeEvaluation);
  assert.deepEqual(EVALUATION_STATUSES, ["disclosed", "disclosed_ck", "not_disclosed"]);
  assert.deepEqual(DISCLOSURE_MODES, ["explicit", "substantive", "direct_substitution"]);

  // Omitted / null remain valid (legacy compatibility & preambles)
  assert.deepEqual(validateSemanticSpec(undefined, "1.0"), { value: null, violations: [] });
  assert.deepEqual(validateSemanticSpec(null, "1.0"), { value: null, violations: [] });

  // Algorithm/formula domain
  const algo = validateSemanticSpec({
    meaning_and_role: "融合升温速率与压降速率形成热失控综合风险指标，并经连续多周期确认抑噪",
    essential_elements: [
      "同时基于温度变化率与电压下降率",
      "按预设权重线性加权得到风险值",
      "连续3个采样周期超过阈值才告警",
      "按预设权重线性加权得到风险值", // duplicate removed preserving order
    ],
    non_essential_variations: "允许变量改名、权重常数归一化、等价代数变形或滑动队列/计数器实现差异",
  }, "1.2");
  assert.equal(algo.violations.length, 0);
  assert.equal(algo.value.essential_elements.length, 3);

  // Mechanical domain (no formula/input/output fields required)
  const mech = validateSemanticSpec({
    meaning_and_role: "通过弹性卡扣实现快拆防松连接",
    essential_elements: ["壳体凹槽与弹片倒钩扣合", "受压弹性退让解锁"],
    non_essential_variations: "弹片材质或倒钩倾角在常规等效范围内可变",
  }, "2.1");
  assert.equal(mech.violations.length, 0);

  // Chemical domain
  const chem = validateSemanticSpec({
    meaning_and_role: "协同阻燃体系提升耐高温性能",
    essential_elements: ["含磷阻燃组分与无机成炭剂复配", "质量比落入1:2至2:1区间"],
    non_essential_variations: "允许常规分散助剂与制备方法表述差异",
  }, "3.1");
  assert.equal(chem.violations.length, 0);

  // Validation failures: empty {}, non-object, unknown key, blank elements, non-string element, [NNNN] & process leaks
  assert.ok(validateSemanticSpec({}, "1.1").violations.some((v) => v.rule === "INVALID_SEMANTIC_SPEC"));
  assert.ok(validateSemanticSpec("text", "1.1").violations.some((v) => v.rule === "INVALID_SEMANTIC_SPEC"));
  assert.ok(validateSemanticSpec(["a"], "1.1").violations.some((v) => v.rule === "INVALID_SEMANTIC_SPEC"));
  assert.ok(
    validateSemanticSpec({
      meaning_and_role: "ok",
      essential_elements: ["e1"],
      non_essential_variations: "v",
      inputs: "should not be allowed",
    }, "1.1").violations.some((v) => v.rule === "INVALID_SEMANTIC_SPEC"),
  );
  const leakCheck = validateSemanticSpec({
    meaning_and_role: "参见[0012]说明",
    essential_elements: ["  ", 42, "参考权利要求1"],
    non_essential_variations: "源自理解发明阶段",
  }, "1.1");
  assert.equal(leakCheck.violations.length, 5);
  assert.ok(leakCheck.violations.some((v) => v.rule === "SEMANTIC_SPEC_PROCESS_LEAK" && v.detail.includes("essential_elements[2]")));
  assert.ok(leakCheck.violations.some((v) => v.rule === "SEMANTIC_SPEC_PROCESS_LEAK" && v.detail.includes("meaning_and_role")));
  assert.ok(leakCheck.violations.some((v) => v.rule === "SEMANTIC_SPEC_PROCESS_LEAK" && v.detail.includes("non_essential_variations")));
  assert.ok(validateSemanticSpec({ meaning_and_role: "See Claim 1", essential_elements: ["e"], non_essential_variations: "v" }, "1.1").violations.some((v) => v.rule === "SEMANTIC_SPEC_PROCESS_LEAK"));
  assert.ok(validateSemanticSpec({ meaning_and_role: "见第12段", essential_elements: ["e"], non_essential_variations: "v" }, "1.1").violations.some((v) => v.rule === "SEMANTIC_SPEC_PROCESS_LEAK"));

  // Null-prototype and __proto__ safety
  const nullProtoSpec = Object.create(null);
  nullProtoSpec.meaning_and_role = "通过加权2倍通道完成融合";
  nullProtoSpec.essential_elements = ["授权10次内完成配对"];
  nullProtoSpec.non_essential_variations = "允许使用权1项等价替换表述";
  assert.equal(validateSemanticSpec(nullProtoSpec, "1.1").violations.length, 0);
  const protoJson = JSON.parse('{"meaning_and_role":"ok","essential_elements":["e"],"non_essential_variations":"v","__proto__":{"polluted":true}}');
  assert.ok(validateSemanticSpec(protoJson, "1.1").violations.some((v) => v.rule === "INVALID_SEMANTIC_SPEC"));
  assert.equal(parseSemanticSpecJson(JSON.stringify(protoJson)), null);

  // Max-length caps
  assert.ok(validateSemanticSpec({
    meaning_and_role: "a".repeat(2001),
    essential_elements: ["e"],
    non_essential_variations: "v",
  }, "1.1").violations.some((v) => v.rule === "INVALID_SEMANTIC_SPEC"));
  assert.ok(validateSemanticSpec({
    meaning_and_role: "ok",
    essential_elements: ["e".repeat(1001)],
    non_essential_variations: "v",
  }, "1.1").violations.some((v) => v.rule === "INVALID_SEMANTIC_SPEC"));

  // parseSemanticSpecJson gracefully returns null for legacy / incomplete / corrupted / unknown-key values
  assert.equal(parseSemanticSpecJson(""), null);
  assert.equal(parseSemanticSpecJson("{}"), null);
  assert.equal(parseSemanticSpecJson("not-json"), null);
  assert.equal(parseSemanticSpecJson(JSON.stringify({ meaning_and_role: "only one" })), null);
  assert.equal(parseSemanticSpecJson(JSON.stringify({
    meaning_and_role: "r",
    essential_elements: ["valid", 123],
    non_essential_variations: "v",
  })), null);
  assert.equal(parseSemanticSpecJson(JSON.stringify({
    meaning_and_role: "r",
    essential_elements: ["valid", "  "],
    non_essential_variations: "v",
  })), null);
  assert.equal(parseSemanticSpecJson(JSON.stringify({
    meaning_and_role: "r",
    essential_elements: ["valid"],
    non_essential_variations: "v",
    extra: "junk",
  })), null);
  assert.deepEqual(
    parseSemanticSpecJson(JSON.stringify(mech.value)),
    mech.value,
  );
});

test("regex hygiene and normalizeParagraphRef eliminate false positives and catch real CN/EN citation leaks", () => {
  // Valid technical prose must NOT trigger false positives
  for (const clean of ["加权2倍", "加权 3 个通道", "加权2个特征", "授权10次", "赋权1", "使用权1项", "生成消息，摘要：SHA256"]) {
    assert.equal(GIST_LEAK_RE.test(clean), false, `GIST_LEAK_RE false positive on: ${clean}`);
    assert.equal(CITATION_SOURCE_LEAK_RE.test(clean), false, `CITATION_SOURCE_LEAK_RE false positive on: ${clean}`);
  }

  // Real leaks must be caught
  for (const leak of ["参考权利要求1", "参见权1", "Claim 1", "Claims 1-3", "第12段", "[0012]"]) {
    assert.equal(GIST_LEAK_RE.test(leak), true, `GIST_LEAK_RE missed: ${leak}`);
  }
  for (const leak of [
    "由图1可知", "从图1得出", "结合图2", "在图1中", "该图1", "第1图", "参见流程图1",
    "Claims 1-3", "Figs. 1-2", "Figures 1 and 2", "对比文件摘要记载", "参考摘要所述",
    "from the abstract of the disclosure", "摘要：公开了A", "说明书摘要公开",
  ]) {
    assert.equal(CITATION_SOURCE_LEAK_RE.test(leak), true, `CITATION_SOURCE_LEAK_RE missed: ${leak}`);
  }
  for (const para of ["[012]", "[12]", "[0012]", "第0012段", "第12段", "0012段", "paragraph 12", "para. 12", "¶12"]) {
    assert.equal(PARAGRAPH_REF_LEAK_RE.test(para), true, `PARAGRAPH_REF_LEAK_RE missed: ${para}`);
  }

  // normalizeParagraphRef edge cases
  assert.equal(normalizeParagraphRef("[0012]-[0012]"), "[0012]");
  assert.equal(normalizeParagraphRef("[0012]-0015"), "[0012]-[0015]");
  assert.equal(normalizeParagraphRef("[00123]"), "[00123]");
  assert.equal(normalizeParagraphRef("[0015]-[0012]"), null);
});

test("validateFeatureCharter enforces semantic_spec hygiene when supplied and allows omitting it", () => {
  const claims = [{ claim_no: 1, claim_text: "一种电池热失控预警方法，包括加权计算风险值并连续三周期告警。" }];

  const validRows = validateFeatureCharter({
    claims,
    submittedClaims: [{
      claim_no: 1,
      parent_claim_no: null,
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种电池热失控预警方法，", gist: "热失控预警方法" },
        {
          feature_id: "1.1",
          is_inventive_point: true,
          verbatim_text: "包括加权计算风险值并连续三周期告警。",
          gist: "加权风险值连续告警",
          semantic_spec: {
            meaning_and_role: "综合温升与压降趋势并防止瞬时误报",
            essential_elements: ["加权计算风险值", "连续三周期确认超限告警"],
            non_essential_variations: "允许变量命名、归一化与队列实现差异",
          },
        },
      ],
    }],
  });
  assert.equal(validRows[0].semantic_spec, null);
  assert.equal(validRows[1].semantic_spec.essential_elements.length, 2);

  assert.throws(
    () => validateFeatureCharter({
      claims,
      submittedClaims: [{
        claim_no: 1,
        parent_claim_no: null,
        features: [
          { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种电池热失控预警方法，", gist: "方法" },
          {
            feature_id: "1.1",
            is_inventive_point: true,
            verbatim_text: "包括加权计算风险值并连续三周期告警。",
            gist: "告警",
            semantic_spec: {
              meaning_and_role: "见说明书[0021]",
              essential_elements: ["核心点"],
              non_essential_variations: "命名可变",
            },
          },
        ],
      }],
    }),
    (err) => err.code === "INVALID_CHARTER" && err.violations.some((v) => v.rule === "SEMANTIC_SPEC_PROCESS_LEAK"),
  );
});

test("validateAndComputeEvaluation enforces orthogonal disclosure_mode matrix without weakening partial-disclosure checks", () => {
  const targetFeatures = [
    { feature_id: "1.0", is_inventive_point: 0 },
    { feature_id: "1.1", is_inventive_point: 1 },
    { feature_id: "1.2", is_inventive_point: 1 },
  ];
  const allFeatureIds = ["1.0", "1.1", "1.2"];

  // Full X via mix of explicit, substantive, and direct_substitution
  const mixedX = validateAndComputeEvaluation({
    targetFeatures,
    allFeatureIds,
    evaluations: [
      { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "电池热失控预警方法" },
      {
        feature_id: "1.1",
        status: "disclosed",
        disclosure_mode: "substantive",
        paragraphs: ["[0042]-[0045]"],
        summary: "计算归一化异常评分并在连续3帧超限后预警",
        equivalence_note: "x/v/S分别对应T/U/R，分母w1+w2为常数归一化，含义作用及连续3周期防误报一致，无需二次创造",
      },
      {
        feature_id: "1.2",
        status: "disclosed_ck",
        paragraphs: ["[0050]"],
        summary: "通过蜂鸣器发出声光警示",
        common_knowledge: "告警终端采用常规声光组件属于惯用手段直接置换",
        equivalence_note: "声光输出模块承担同一热失控告警作用",
      },
    ],
  });
  assert.equal(mixedX.verdict_type, "X");
  assert.equal(mixedX.normalized[0].disclosure_mode, "explicit");
  assert.equal(mixedX.normalized[1].disclosure_mode, "substantive");
  assert.equal(mixedX.normalized[2].disclosure_mode, "direct_substitution");
  assert.equal(mixedX.normalized[2].equivalence_note, "声光输出模块承担同一热失控告警作用");

  // Forgiving inference: status=disclosed + equivalence_note without explicit mode -> substantive
  const inferred = validateAndComputeEvaluation({
    targetFeatures: [{ feature_id: "1.1", is_inventive_point: 1 }],
    allFeatureIds: ["1.1"],
    evaluations: [{
      feature_id: "1.1",
      status: "disclosed",
      paragraphs: ["[0010]"],
      summary: "等价公式实现风险评分",
      equivalence_note: "参数改名且等价归一化，输入输出与作用一致",
    }],
  });
  assert.equal(inferred.normalized[0].disclosure_mode, "substantive");

  // not_disclosed with clean gap_note is allowed
  const partialY = validateAndComputeEvaluation({
    targetFeatures,
    allFeatureIds,
    evaluations: [
      { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "预警方法" },
      { feature_id: "1.1", status: "disclosed", paragraphs: ["[0008]"], summary: "温升与压降加权计算" },
      {
        feature_id: "1.2",
        status: "not_disclosed",
        gap_note: "对比文件为单次超限立即告警，缺失连续3个采样周期超阈值的防误报限定",
      },
    ],
  });
  assert.equal(partialY.verdict_type, "Y");
  assert.equal(partialY.normalized[2].disclosure_mode, "");
  assert.match(partialY.normalized[2].gap_note, /连续3个采样周期/);

  // Negative rules matrix
  const expectRule = (evalItem, expectedRule) => {
    assert.throws(
      () => validateAndComputeEvaluation({
        targetFeatures: [{ feature_id: "1.1", is_inventive_point: 1 }],
        allFeatureIds: ["1.1"],
        evaluations: [{ feature_id: "1.1", ...evalItem }],
      }),
      (err) => err.code === "INVALID_EVALUATION" && err.violations.some((v) => v.rule === expectedRule),
      `expected rule ${expectedRule} for ${JSON.stringify(evalItem)}`,
    );
  };

  expectRule({ status: "disclosed", disclosure_mode: "substantive", paragraphs: ["[0001]"], summary: "s" }, "MISSING_EQUIVALENCE_NOTE");
  expectRule({
    status: "disclosed",
    disclosure_mode: "substantive",
    paragraphs: ["[0001]"],
    summary: "s",
    equivalence_note: "参见权利要求1中的公式",
  }, "INVALID_SOURCE_CITATION");
  expectRule({
    status: "disclosed",
    disclosure_mode: "explicit",
    paragraphs: ["[0001]"],
    summary: "s",
    equivalence_note: "不应该填写",
  }, "UNEXPECTED_EQUIVALENCE_NOTE");
  expectRule({
    status: "disclosed",
    disclosure_mode: "direct_substitution",
    paragraphs: ["[0001]"],
    summary: "s",
  }, "INVALID_DISCLOSURE_MODE");
  expectRule({
    status: "disclosed_ck",
    disclosure_mode: "substantive",
    paragraphs: ["[0001]"],
    summary: "s",
    common_knowledge: "ck",
  }, "INVALID_DISCLOSURE_MODE");
  expectRule({
    status: "disclosed_ck",
    paragraphs: ["[0001]"],
    summary: "s",
    common_knowledge: "ck",
    equivalence_note: "如图2所示",
  }, "INVALID_SOURCE_CITATION");
  expectRule({
    status: "disclosed",
    paragraphs: ["[0001]"],
    summary: "s",
    gap_note: "缺失某个点",
  }, "UNEXPECTED_GAP_NOTE");
  expectRule({ status: "not_disclosed", disclosure_mode: "substantive" }, "UNEXPECTED_DISCLOSURE_MODE");
  expectRule({ status: "not_disclosed", equivalence_note: "映射说明" }, "UNEXPECTED_EQUIVALENCE_NOTE");
  expectRule({ status: "not_disclosed", gap_note: "对比文件[0028]只公开了单次报警" }, "INVALID_GAP_NOTE_CITATION");
  expectRule({ status: "not_disclosed", gap_note: "权利要求2未披露连续周期" }, "INVALID_GAP_NOTE_CITATION");
  expectRule({ status: "not_disclosed", gap_note: "如图1所示缺失该结构" }, "INVALID_GAP_NOTE_CITATION");
  expectRule({ status: "not_disclosed", gap_note: "第12段未披露连续周期" }, "INVALID_GAP_NOTE_CITATION");
  expectRule({ status: "not_disclosed", gap_note: "paragraph 12 lacks 3-cycle check" }, "INVALID_GAP_NOTE_CITATION");
  expectRule({ status: "not_disclosed", paragraphs: "[0015]" }, "NOT_DISCLOSED_MUST_BE_EMPTY");
  expectRule({ status: "not_disclosed", gap_note: {} }, "INVALID_FIELD_TYPE");
  expectRule({ status: "disclosed", disclosure_mode: ["substantive"], paragraphs: ["[0012]"], summary: "s" }, "INVALID_FIELD_TYPE");
  expectRule({ status: "disclosed", paragraphs: ["[0012]"], summary: {}, equivalence_note: true }, "INVALID_FIELD_TYPE");
  expectRule({ status: "disclosed", paragraphs: "[0012]", summary: "s" }, "INVALID_PARAGRAPH_REF");
  expectRule({ status: "disclosed", disclosure_mode: "substantive", paragraphs: ["[0012]"], summary: "s", equivalence_note: "无" }, "MISSING_EQUIVALENCE_NOTE");
  expectRule({ status: "disclosed", disclosure_mode: "substantive", paragraphs: ["[0012]"], summary: "s", equivalence_note: "N/A" }, "MISSING_EQUIVALENCE_NOTE");
  expectRule({ status: "disclosed", disclosure_mode: "explicit", paragraphs: ["[0012]"], summary: "s", equivalence_note: "none" }, "UNEXPECTED_EQUIVALENCE_NOTE");

  // Direct resolveDisclosureMode whitespace & placeholder handling
  assert.deepEqual(resolveDisclosureMode({ status: "disclosed", rawMode: "   ", equivalenceNote: "   " }), { ok: true, mode: "explicit" });
  assert.deepEqual(resolveDisclosureMode({ status: "disclosed", rawMode: "", equivalenceNote: "N/A" }), { ok: true, mode: "explicit" });
  assert.deepEqual(resolveDisclosureMode({ status: "disclosed", rawMode: "", equivalenceNote: "  参数改名等价  " }), { ok: true, mode: "substantive" });

  // Stage-1 certain_ck feature marked not_disclosed + gap_note does not block X verdict
  const ckExemptX = validateAndComputeEvaluation({
    targetFeatures: [
      { feature_id: "1.0", is_inventive_point: 0 },
      { feature_id: "1.1", is_inventive_point: 1 },
    ],
    allFeatureIds: ["1.0", "1.1"],
    preSearchCkIds: new Set(["1.0"]),
    evaluations: [
      { feature_id: "1.0", status: "not_disclosed", gap_note: "背景常规引题未单独写出" },
      { feature_id: "1.1", status: "disclosed", paragraphs: ["[0010]"], summary: "核心步骤公开" },
    ],
  });
  assert.equal(ckExemptX.verdict_type, "X");
  assert.deepEqual(ckExemptX.missing_features, []);
});

test("openDatabase migrates legacy schema v4 DB to v5 idempotently across concurrent processes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-v4-mig-"));
  const dbPath = join(dir, "legacy-v4.sqlite");
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '4');
    CREATE TABLE cases (
      case_id TEXT PRIMARY KEY, title TEXT NOT NULL, raw_title TEXT NOT NULL,
      application_number TEXT NOT NULL DEFAULT '', cutoff_date TEXT NOT NULL DEFAULT '',
      raw_date TEXT NOT NULL DEFAULT '', applicant TEXT NOT NULL DEFAULT '',
      inventor TEXT NOT NULL DEFAULT '', agency TEXT NOT NULL DEFAULT '',
      abstract TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'completed',
      missing_json TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO cases (case_id, title, raw_title, created_at, updated_at) VALUES ('OLD4', '旧案', '旧案', 1, 1);
    CREATE TABLE claim_features (
      case_id TEXT NOT NULL, feature_id TEXT NOT NULL, claim_no INTEGER NOT NULL,
      parent_claim_no INTEGER, feature_order INTEGER NOT NULL,
      is_inventive_point INTEGER NOT NULL DEFAULT 0, verbatim_text TEXT NOT NULL,
      gist TEXT NOT NULL DEFAULT '', PRIMARY KEY (case_id, feature_id)
    );
    INSERT INTO claim_features (case_id, feature_id, claim_no, feature_order, is_inventive_point, verbatim_text, gist)
    VALUES ('OLD4', '1.1', 1, 0, 1, '旧特征原文', '旧概括');
    CREATE TABLE feature_evaluations (
      case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, doc_key TEXT NOT NULL,
      database TEXT NOT NULL, feature_id TEXT NOT NULL, status TEXT NOT NULL,
      paragraphs_json TEXT NOT NULL DEFAULT '[]', summary TEXT NOT NULL DEFAULT '',
      common_knowledge TEXT NOT NULL DEFAULT '', round INTEGER NOT NULL DEFAULT 0,
      shard_index INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (case_id, claim_no, doc_key, database, feature_id)
    );
    INSERT INTO feature_evaluations (case_id, claim_no, doc_key, database, feature_id, status, paragraphs_json, summary, updated_at)
    VALUES ('OLD4', 1, 'CN100A', 'CNTXT', '1.1', 'disclosed', '["[0010]"]', '旧评价', 1);
  `);
  legacy.close();

  const dbUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "db.mjs")).href;
  const script = `
    import { openDatabase, plainRow } from ${JSON.stringify(dbUrl)};
    const db = openDatabase(${JSON.stringify(dbPath)});
    const ver = Number(plainRow(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).value);
    const featCols = db.prepare("PRAGMA table_info(claim_features)").all().map((c) => c.name);
    const evalCols = db.prepare("PRAGMA table_info(feature_evaluations)").all().map((c) => c.name);
    db.close();
    console.log(JSON.stringify({
      ver,
      hasSemanticSpec: featCols.includes("semantic_spec_json"),
      hasEvalCols: evalCols.includes("disclosure_mode") && evalCols.includes("equivalence_note") && evalCols.includes("gap_note"),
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
    assert.deepEqual(a, { ver: SCHEMA_VERSION, hasSemanticSpec: true, hasEvalCols: true });
    assert.deepEqual(b, { ver: SCHEMA_VERSION, hasSemanticSpec: true, hasEvalCols: true });

    const db = openDatabase(dbPath);
    // Graceful degradation: legacy feature row has semantic_spec_json = '{}'
    const charter = handleCharter(db, { action: "get_feature_charter", case_id: "OLD4" });
    assert.equal(charter.features[0].verbatim_text, "旧特征原文");
    assert.equal("semantic_spec" in charter.features[0], false);
    const oldEval = plainRow(db.prepare("SELECT summary, disclosure_mode, equivalence_note, gap_note FROM feature_evaluations WHERE case_id = 'OLD4'").get());
    assert.deepEqual(oldEval, { summary: "旧评价", disclosure_mode: "", equivalence_note: "", gap_note: "" });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("openDatabase migrates legacy schema v3 DB directly to v5 with semantic_spec_json and eval columns", () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-v3-to-v5-"));
  const dbPath = join(dir, "legacy-v3.sqlite");
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '3');
    CREATE TABLE claim_features (
      case_id TEXT NOT NULL, feature_id TEXT NOT NULL, claim_no INTEGER NOT NULL,
      parent_claim_no INTEGER, feature_order INTEGER NOT NULL,
      is_inventive_point INTEGER NOT NULL DEFAULT 0, verbatim_text TEXT NOT NULL,
      gist TEXT NOT NULL DEFAULT '', PRIMARY KEY (case_id, feature_id)
    );
    CREATE TABLE feature_evaluations (
      case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, doc_key TEXT NOT NULL,
      database TEXT NOT NULL, feature_id TEXT NOT NULL, status TEXT NOT NULL,
      paragraphs_json TEXT NOT NULL DEFAULT '[]', summary TEXT NOT NULL DEFAULT '',
      common_knowledge TEXT NOT NULL DEFAULT '', round INTEGER NOT NULL DEFAULT 0,
      shard_index INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (case_id, claim_no, doc_key, database, feature_id)
    );
  `);
  legacy.close();
  const db = openDatabase(dbPath);
  try {
    assert.equal(Number(plainRow(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).value), SCHEMA_VERSION);
    assert.ok(db.prepare("PRAGMA table_info(claim_features)").all().some((c) => c.name === "semantic_spec_json"));
    const evalColNames = db.prepare("PRAGMA table_info(feature_evaluations)").all().map((c) => c.name);
    for (const col of ["disclosure_mode", "equivalence_note", "gap_note"]) {
      assert.ok(evalColNames.includes(col), `missing ${col}`);
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end substantive disclosure flow: context injection, no false conflicts, family merge preservation, and compact/full summary", () => {
  const { db, close } = makeTempDb("pw-subst-e2e-");
  try {
    const caseId = "CN202410009001";
    handleApplication(db, {
      action: "save_application",
      case_id: caseId,
      title: "电池热失控预警方法",
      application_number: "202410009001.2",
      cutoff_date: "2024.08.01",
      claims: [{
        claim_no: 1,
        text: "一种电池热失控预警方法，包括采集电芯温度与电压，按预设权重线性加权计算热失控风险值，并在连续3个采样周期大于预警阈值时触发告警。",
      }],
      description: {
        technical_field: "电池管理",
        background: "单次阈值易误报",
        summary: "加权风险值配合连续三周期确认",
        drawings: "",
        embodiments: "具体实施方式详述电芯温度与电压采样及连续周期告警。",
      },
    });
    handleAnalysis(db, {
      action: "save_analysis",
      case_id: caseId,
      claim_no: 1,
      technical_field: "电池管理",
      technical_problem: "单一指标或单次超限容易引起误报或漏报",
      inventive_concept: "融合温升与压降变化率并连续三周期确认",
      algorithm_flow: "温度/电压采样 -> 变化率加权 -> 连续3周期比较 -> 热失控告警",
      key_means: "线性加权风险值与连续多周期阈值确认",
      technical_effect: "降低误报率并提前预警热失控",
      effect_field: "电池管理",
      elements: [{ element_no: 1, name: "电池管理" }],
    });

    const spec11 = {
      meaning_and_role: "融合升温与压降趋势得到综合风险指标并防瞬时误报",
      essential_elements: ["同时采用温升速率与压降速率", "线性加权计算综合风险值", "连续3个周期超过阈值触发告警"],
      non_essential_variations: "变量命名、权重归一化、等价公式变形及队列/计数器实现方式可变",
    };
    handleCharter(db, {
      action: "save_feature_charter",
      case_id: caseId,
      claims: [{
        claim_no: 1,
        parent_claim_no: null,
        features: [
          { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种电池热失控预警方法，", gist: "电池热失控预警方法" },
          {
            feature_id: "1.1",
            is_inventive_point: true,
            verbatim_text: "包括采集电芯温度与电压，按预设权重线性加权计算热失控风险值，并在连续3个采样周期大于预警阈值时触发告警。",
            gist: "加权风险值连续告警",
            semantic_spec: spec11,
          },
        ],
      }],
    });

    const charter = handleCharter(db, { action: "get_feature_charter", case_id: caseId });
    assert.deepEqual(charter.features[1].semantic_spec, spec11);
    assert.equal("semantic_spec" in charter.features[0], false);

    for (const database of ["CNTXT", "DWPI", "VEN"]) {
      handleSearchCoord(db, {
        action: "record_search_round",
        case_id: caseId,
        claim_no: 1,
        database,
        round: 1,
        level: "L1",
        strategy_group: "G1",
        query: 'H01M10/48/IC AND PD < "2024.08.01"',
        session_id: `S-${database}-1`,
        total_hits: 20,
      });
    }

    // save_analysis rejects [NNNN] target paragraph leaks before they can enter application_context
    assert.throws(
      () => handleAnalysis(db, {
        action: "save_analysis",
        case_id: caseId,
        claim_no: 1,
        technical_field: "电池管理",
        algorithm_flow: "参见[0032]计算权重",
        effect_field: "电池管理",
        elements: [{ element_no: 1, name: "电池管理" }],
      }),
      (err) => err.code === "INVALID_INPUT",
    );

    // Direct legacy DB row with [0032] is still sanitized on loadApplicationContext
    db.prepare("UPDATE claim_analyses SET algorithm_flow = ? WHERE case_id = ?").run("详见[0032] 温度/电压采样 -> 变化率加权 -> 连续3周期比较 -> 热失控告警", caseId);
    const sanitizedBrief = handleReaderCoord(db, {
      action: "get_shard_brief", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
    });
    assert.equal(sanitizedBrief.application_context.algorithm_flow.includes("[0032]"), false);

    // Restore clean algorithm_flow for remaining assertions
    db.prepare("UPDATE claim_analyses SET algorithm_flow = ? WHERE case_id = ?").run("温度/电压采样 -> 变化率加权 -> 连续3周期比较 -> 热失控告警", caseId);

    // Both get_shard_brief and get_reader_batch inject application_context + semantic_spec
    const brief = handleReaderCoord(db, {
      action: "get_shard_brief", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
    });
    assert.equal(brief.application_context.title, "电池热失控预警方法");
    assert.match(brief.application_context.algorithm_flow, /连续3周期比较/);
    assert.deepEqual(brief.target_features[1].semantic_spec, spec11);
    assert.deepEqual(brief.claim_features[1].semantic_spec, spec11);

    const longEquiv = `${"E".repeat(239)}😀${"e".repeat(120)}`; // high surrogate at 239
    const longGap = `${"G".repeat(238)}🚀${"g".repeat(120)}`; // emoji ends at index 239 (high at 238, low at 239)
    const exact240 = "K".repeat(240);

    // Claim D1 (CNTXT) -> substantive X; D3 (CNTXT) -> partial not_disclosed A with gap_note
    const cnClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [
        { pn_id: "CN1001A", title: "D1 等价公式方案" },
        { pn_id: "CN3003A", title: "D3 单次报警方案" },
      ],
    });
    const batch = handleReaderCoord(db, {
      action: "get_reader_batch", case_id: caseId, claim_no: 1, database: "CNTXT", batch_id: cnClaim.reader_batches[0].batch_id,
    });
    assert.equal(batch.application_context.technical_problem, "单一指标或单次超限容易引起误报或漏报");
    assert.deepEqual(batch.target_features[1].semantic_spec, spec11);
    assert.deepEqual(batch.claim_features[1].semantic_spec, spec11);

    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", batch_id: batch.batch_id, doc_key: "CN1001A",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "公开电池热失控预警方法" },
        {
          feature_id: "1.1",
          status: "disclosed",
          disclosure_mode: "substantive",
          paragraphs: ["[0042]-[0045]"],
          summary: "D1归一化加权温升与压降斜率并在连续3帧超限时预警",
          equivalence_note: longEquiv,
        },
      ],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", batch_id: batch.batch_id, doc_key: "CN3003A",
      doc_profile: { field_proximity: "same", problem_alignment: "related", d1_fitness: "moderate" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "公开电池预警方法" },
        { feature_id: "1.1", status: "not_disclosed", gap_note: longGap },
      ],
    });

    // Cross-library agreement: DWPI records explicit at exact same paragraphs -> NO false conflict!
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1, doc_key: "CN1001A",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "battery thermal runaway method" },
        { feature_id: "1.1", status: "disclosed", disclosure_mode: "explicit", paragraphs: ["[0042]-[0045]"], summary: "weighted risk and 3-cycle alert" },
      ],
    });

    // Family merge test: D4 (CNTXT, lower verdict A w/ gap_note) + D4_US (DWPI, higher verdict X w/ substantive)
    const d4Cn = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN4004A", title: "D4 CN" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", batch_id: d4Cn.reader_batches[0].batch_id, doc_key: "CN4004A",
      doc_profile: { field_proximity: "same", problem_alignment: "related", d1_fitness: "moderate" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], summary: "方法" },
        { feature_id: "1.1", status: "not_disclosed", gap_note: "缺少连续三周期限定" },
      ],
    });
    const d4Us = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "US4004A1", title: "D4 US" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI", batch_id: d4Us.reader_batches[0].batch_id, doc_key: "US4004A1",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], summary: "method" },
        {
          feature_id: "1.1",
          status: "disclosed",
          disclosure_mode: "substantive",
          paragraphs: ["[0031]"],
          summary: "ring buffer 3-cycle check",
          equivalence_note: "环形队列连续3次与连续3个采样周期实质相同",
        },
      ],
    });
    // Trigger family cluster merge via VEN (X US4004A1 wins, CNTXT A row migrates into US4004A1)
    const merged = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "VEN", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN4004A;US4004A1" }],
    });
    assert.equal(merged.results[0].doc_key, "US4004A1");
    assert.equal(merged.results[0].verdict_type, "X");

    // Verify migrated loser row retained gap_note and winner retained disclosure_mode + equivalence_note
    const migratedCnEval = plainRow(db.prepare(`
      SELECT disclosure_mode, equivalence_note, gap_note
      FROM feature_evaluations
      WHERE case_id = ? AND doc_key = 'US4004A1' AND database = 'CNTXT' AND feature_id = '1.1'
    `).get(caseId));
    assert.equal(migratedCnEval.gap_note, "缺少连续三周期限定");
    const winnerEval = plainRow(db.prepare(`
      SELECT disclosure_mode, equivalence_note, gap_note
      FROM feature_evaluations
      WHERE case_id = ? AND doc_key = 'US4004A1' AND database = 'DWPI' AND feature_id = '1.1'
    `).get(caseId));
    assert.equal(winnerEval.disclosure_mode, "substantive");
    assert.equal(winnerEval.equivalence_note, "环形队列连续3次与连续3个采样周期实质相同");

    // Compact summary checks: CN1001A has NO false conflict despite explicit vs substantive; equivalence_note truncated safely
    const compact = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.equal(compact.manual_attention.conflicts.some((c) => c.doc_key === "CN1001A"), false);
    const cn1001Compact = compact.selected_documents.find((d) => d.doc_key === "CN1001A");
    assert.equal(cn1001Compact.disclosed_evidence["1.1"].disclosure_mode, "substantive");
    assert.ok(cn1001Compact.disclosed_evidence["1.1"].equivalence_note.endsWith("…"));
    assert.ok(cn1001Compact.disclosed_evidence["1.1"].equivalence_note.length <= 241);
    assert.equal(cn1001Compact.disclosed_evidence["1.1"].equivalence_note.isWellFormed(), true);
    assert.equal("gap_note" in cn1001Compact.disclosed_evidence["1.1"], false);
    for (const doc of compact.selected_documents) {
      assertNoEmptyStringsInEvidence(doc.disclosed_evidence, doc.doc_key);
    }

    // US4004A1 compact conflict disagreement preserves gap_note cleanly
    const us4004Compact = compact.selected_documents.find((d) => d.doc_key === "US4004A1");
    assert.equal(us4004Compact.disclosed_evidence["1.1"].disagreements[0].gap_note, "缺少连续三周期限定");

    // Verbatim get_document_evidence + include_not_disclosed exposes full equivalence_note and gap_note
    const evD1 = handleSummary(db, { action: "get_document_evidence", case_id: caseId, claim_no: 1, doc_keys: ["CN1001A"] });
    assert.equal(evD1.documents[0].features["1.1"].equivalence_note, longEquiv);
    assertNoEmptyStringsInEvidence(evD1.documents[0].features, "CN1001A");

    const evD3 = handleSummary(db, {
      action: "get_document_evidence", case_id: caseId, claim_no: 1, doc_keys: ["CN3003A"], include_not_disclosed: true,
    });
    assert.equal(evD3.documents[0].features["1.1"].status, "not_disclosed");
    assert.equal(evD3.documents[0].features["1.1"].gap_note, longGap);
    assertNoEmptyStringsInEvidence(evD3.documents[0].features, "CN3003A");

    // Cross-library disagreement checks:
    // (a) explicit vs substantive at DIFFERENT paragraphs MUST conflict
    // (b) disclosed vs disclosed_ck at SAME paragraphs MUST conflict
    const d5 = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN5005A", title: "D5 冲突测试" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", batch_id: d5.reader_batches[0].batch_id, doc_key: "CN5005A",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: exact240 },
        { feature_id: "1.1", status: "disclosed", disclosure_mode: "explicit", paragraphs: ["[0010]"], summary: "s1" },
      ],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1, doc_key: "CN5005A",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed_ck", paragraphs: ["[0001]"], summary: "s0", common_knowledge: "ck" },
        { feature_id: "1.1", status: "disclosed", disclosure_mode: "substantive", paragraphs: ["[0020]"], summary: "s2", equivalence_note: "eq" },
      ],
    });
    const conflictSummary = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    const d5Conflict = conflictSummary.manual_attention.conflicts.find((c) => c.doc_key === "CN5005A");
    assert.ok(d5Conflict, "expected conflict for CN5005A");
    assert.deepEqual(d5Conflict.features.map((f) => f.feature_id).sort(), ["1.0", "1.1"]);
    const d5Compact = conflictSummary.selected_documents.find((d) => d.doc_key === "CN5005A");
    assert.equal(d5Compact.disclosed_evidence["1.0"].summary, exact240);

    // Same-DB family merge backfills gap_note when winner status matches and winner note is blank
    db.prepare(`
      INSERT INTO patent_documents (case_id, claim_no, doc_key, primary_pn, status, verdict_type, evaluated_database, created_at, updated_at)
      VALUES (?, 1, 'CN6006A', 'CN6006A', 'evaluated', 'A', 'CNTXT', 100, 100),
             (?, 1, 'US6006A1', 'US6006A1', 'evaluated', 'A', 'CNTXT', 200, 200)
    `).run(caseId, caseId);
    db.prepare(`
      INSERT INTO patent_doc_aliases (case_id, claim_no, alias_type, alias_value, doc_key)
      VALUES (?, 1, 'pn', 'CN6006A', 'CN6006A'), (?, 1, 'pn', 'US6006A1', 'US6006A1')
    `).run(caseId, caseId);
    db.prepare(`
      INSERT INTO feature_evaluations (case_id, claim_no, doc_key, database, feature_id, status, disclosure_mode, paragraphs_json, summary, equivalence_note, common_knowledge, gap_note, round, shard_index, updated_at)
      VALUES (?, 1, 'CN6006A', 'CNTXT', '1.1', 'not_disclosed', '', '[]', '', '', '', '', 1, 1, 100),
             (?, 1, 'US6006A1', 'CNTXT', '1.1', 'not_disclosed', '', '[]', '', '', '', '同库同族补齐缺失点', 1, 1, 200)
    `).run(caseId, caseId);
    handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "VEN", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN6006A;US6006A1" }],
    });
    const mergedSameDb = plainRow(db.prepare("SELECT gap_note FROM feature_evaluations WHERE case_id = ? AND doc_key = 'CN6006A' AND database = 'CNTXT' AND feature_id = '1.1'").get(caseId));
    assert.equal(mergedSameDb.gap_note, "同库同族补齐缺失点");

    // Full mode exposes all verbatim fields
    const full = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1, detail: "full" });
    const fullD1 = full.merged_matrix.find((d) => d.doc_key === "CN1001A");
    assert.equal(fullD1.features["1.1"].disclosure_mode, "substantive");
    assert.equal(fullD1.features["1.1"].equivalence_note, longEquiv);
    const fullD3 = full.merged_matrix.find((d) => d.doc_key === "CN3003A");
    assert.equal(fullD3.features["1.1"].gap_note, longGap);
  } finally {
    close();
  }
});
