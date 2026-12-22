import assert from "node:assert/strict";
import test from "node:test";

import {
  isProximityOnlyDiff,
  validateAndComputeEvaluation,
  validateClassifications,
  validateFeatureCharter,
  validateKeywords,
} from "../src/validators.mjs";

test("validateClassifications allows same-element IPC+CPC overlap and blocks cross-element leaf reuse", () => {
  const existingElements = [{ element_no: 1 }, { element_no: 2 }];
  const ok = validateClassifications({
    existingElements,
    submittedElements: [
      {
        element_no: 1,
        ipc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H04N7/18", meaning: "CCTV" }] }],
        cpc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H04N7/18", meaning: "CCTV" }] }],
      },
      {
        element_no: 2,
        ipc: [{ path: [{ code: "H", meaning: "电学" }, { code: "G01S17/58", meaning: "测速" }] }],
        cpc: [{ path: [{ code: "G", meaning: "物理" }, { code: "G06T2207/10028", meaning: "3D点云" }] }],
      },
    ],
  });
  assert.deepEqual(ok.missing, []);

  assert.throws(
    () => validateClassifications({
      existingElements,
      submittedElements: [
        { element_no: 1, ipc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H04N7/18", meaning: "CCTV" }] }], cpc: [] },
        { element_no: 2, ipc: [], cpc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H04N7/18", meaning: "CCTV" }] }] },
      ],
    }),
    (e) => e.code === "DUPLICATE_LEAF_CLASSIFICATION" && e.conflicts[0].code === "H04N7/18",
  );
});

test("validateKeywords enforces minimal single-unit terms, uniqueness, and >=5 count", () => {
  const existingElements = [{ element_no: 1 }];
  const ok = validateKeywords({
    existingElements,
    submittedElements: [{
      element_no: 1,
      zh: ["点云", "雷达", "轨迹", "抛物", "检测"],
      en: ["lidar", "pointcloud", "trajectory", "falling", "detect"],
    }],
  });
  assert.deepEqual(ok.partialElements, []);

  assert.throws(
    () => validateKeywords({
      existingElements,
      submittedElements: [{
        element_no: 1,
        zh: ["激光 雷达", "点云", "点云", "抛物"],
        en: ["point cloud", "lidar", "high-speed", "detect"],
      }],
    }),
    (e) => {
      assert.equal(e.code, "INVALID_KEYWORDS");
      const rules = new Set(e.violations.map((v) => v.rule));
      return rules.has("COMPOSITE_OR_DELIMITER") && rules.has("DUPLICATE_TERM") && rules.has("INSUFFICIENT_KEYWORDS");
    },
  );

  const partial = validateKeywords({
    existingElements,
    submittedElements: [{
      element_no: 1,
      zh: ["点云", "雷达"],
      en: ["lidar", "radar"],
      unresolved_reason: "罕见专有术语无更多同义词",
    }],
  });
  assert.equal(partial.partialElements.length, 1);
});

test("validateFeatureCharter checks verbatim match, contiguous IDs, and gist process leaks", () => {
  const claims = [
    { claim_no: 1, claim_text: "一种传感器装置，包括壳体和激光雷达模块，用于检测目标轨迹。" },
    { claim_no: 2, claim_text: "根据权利要求1所述的装置，其特征在于，所述壳体防水。" },
  ];
  const rows = validateFeatureCharter({
    claims,
    submittedClaims: [
      {
        claim_no: 1,
        parent_claim_no: null,
        features: [
          { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种传感器装置，", gist: "传感器装置" },
          { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括壳体和激光雷达模块，用于检测目标轨迹。", gist: "激光雷达检测轨迹" },
        ],
      },
      {
        claim_no: 2,
        parent_claim_no: 1,
        features: [
          { feature_id: "2.0", is_inventive_point: false, verbatim_text: "根据权利要求1所述的装置，", gist: "引用权项" },
          { feature_id: "2.1", is_inventive_point: false, verbatim_text: "其特征在于，所述壳体防水。", gist: "壳体防水" },
        ],
      },
    ],
  });
  assert.equal(rows.length, 4);

  assert.throws(
    () => validateFeatureCharter({
      claims,
      submittedClaims: [
        {
          claim_no: 1,
          features: [
            { feature_id: "1.1", is_inventive_point: false, verbatim_text: "不存在的文本", gist: "参见说明书[0012]" },
          ],
        },
      ],
    }),
    (e) => {
      const rules = new Set(e.violations.map((v) => v.rule));
      return e.code === "INVALID_CHARTER"
        && rules.has("NON_CONTIGUOUS_FEATURE_ID")
        && rules.has("VERBATIM_MISMATCH")
        && rules.has("GIST_PROCESS_LEAK")
        && rules.has("MISSING_CLAIM");
    },
  );
});

test("validateAndComputeEvaluation enforces [NNNN] citations and computes X/Y/A deterministically", () => {
  const targetFeatures = [
    { feature_id: "1.0", is_inventive_point: 0 },
    { feature_id: "1.1", is_inventive_point: 1 },
    { feature_id: "1.2", is_inventive_point: 1 },
  ];
  const allFeatureIds = ["1.0", "1.1", "1.2", "2.1"];

  const xRes = validateAndComputeEvaluation({
    targetFeatures,
    allFeatureIds,
    evaluations: [
      { feature_id: "1.0", status: "disclosed", paragraphs: ["0005"], summary: "公开一种检测装置" },
      { feature_id: "1.1", status: "disclosed", paragraphs: ["[0011]-[0013]"], summary: "激光雷达采集点云" },
      { feature_id: "1.2", status: "disclosed_ck", paragraphs: ["[0020]"], summary: "计算速度变化", common_knowledge: "惯常求导" },
    ],
  });
  assert.equal(xRes.verdict_type, "X");
  assert.deepEqual(xRes.normalized[0].paragraphs, ["[0005]"]);

  const yRes = validateAndComputeEvaluation({
    targetFeatures,
    allFeatureIds,
    evaluations: [
      { feature_id: "1.0", status: "not_disclosed" },
      { feature_id: "1.1", status: "disclosed", paragraphs: ["[0011]"], summary: "激光雷达采集点云" },
      { feature_id: "1.2", status: "not_disclosed" },
    ],
  });
  assert.equal(yRes.verdict_type, "Y");
  assert.deepEqual(yRes.disclosed_features, ["1.1"]);
  assert.deepEqual(yRes.missing_features, ["1.0", "1.2"]);

  const aRes = validateAndComputeEvaluation({
    targetFeatures,
    allFeatureIds,
    evaluations: [
      { feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], summary: "常规检测装置" },
      { feature_id: "1.1", status: "not_disclosed" },
      { feature_id: "1.2", status: "not_disclosed" },
    ],
  });
  assert.equal(aRes.verdict_type, "A");

  assert.throws(
    () => validateAndComputeEvaluation({
      targetFeatures,
      allFeatureIds,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["权利要求1"], summary: "权利要求1公开装置" },
        { feature_id: "1.1", status: "not_disclosed", summary: "部分公开" },
      ],
    }),
    (e) => {
      const rules = new Set(e.violations.map((v) => v.rule));
      return e.code === "INVALID_EVALUATION"
        && rules.has("INVALID_PARAGRAPH_REF")
        && rules.has("INVALID_SOURCE_CITATION")
        && rules.has("NOT_DISCLOSED_MUST_BE_EMPTY")
        && rules.has("MISSING_TARGET_FEATURE");
    },
  );
});

test("isProximityOnlyDiff detects queries that only tweak nD/nW numbers", () => {
  assert.equal(
    isProximityOnlyDiff('(温度 3D 上升)/BA AND PD < "2023.05.01"', '(温度 8D 上升)/BA AND PD < "2023.05.01"'),
    true,
  );
  assert.equal(
    isProximityOnlyDiff('(温度 3D 上升)/BA AND PD < "2023.05.01"', '(温度 3D 升高)/BA AND PD < "2023.05.01"'),
    false,
  );
});
