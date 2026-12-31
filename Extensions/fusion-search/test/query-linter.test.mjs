import assert from "node:assert/strict";
import test from "node:test";

import { isValidDotDate, lintBooleanQuery } from "../src/query-linter.mjs";

function rulesOf(result) {
  assert.equal(result.ok, false, `expected lint failure, got ok for: ${JSON.stringify(result)}`);
  return new Set(result.violations.map((v) => v.rule));
}

test("valid real-world queries from patent-searcher pass linting", () => {
  const validCases = [
    {
      database: "CNTXT",
      query: 'B60W40/09/IC AND ((聚类 OR 分簇 OR 聚簇 OR 分型) 5D (加速 OR 制动 OR 转向 OR 速度))/BA AND PD < "2023.05.01"',
      cutoffDate: "2023.05.01",
    },
    {
      database: "CNTXT",
      query: 'B60W40/09/IC AND (((驾驶 OR 驾驭) 2D (习惯 OR 风格 OR 行为)) 5D (聚类 OR 分簇 OR 聚簇))/BA AND PD < "2023.05.01"',
      cutoffDate: "2023.05.01",
    },
    {
      database: "CNTXT",
      query: 'B60W40/09/IC AND B60W30/16/IC AND PD < "2023.05.01"',
      cutoffDate: "2023.05.01",
    },
    {
      database: "CNTXT",
      query: '((((温度 OR 热) 3D (上升 OR 升高 OR 增大 OR 变化)) OR 温升) 3D (速率 OR 速度 OR 斜率 OR 梯度))/BA AND PD < "2023.05.01"',
      cutoffDate: "2023.05.01",
    },
    {
      database: "CNTXT",
      query: '((((荷电 OR 电荷 OR 电量) 2D (状态 OR 水平 OR 值)) OR SOC))/BA AND PD < "2023.05.01"',
      cutoffDate: "2023.05.01",
    },
    {
      database: "ENTXTC",
      query: '(G06T2207/10028/CPC OR G01S17/58/LOW/IC) AND (点云 3D (轨迹 OR 速度))/BA AND PD < "2024.02.29"',
      cutoffDate: "2024.02.29",
    },
    {
      database: "DWPI",
      query: 'B60W40/09/IC AND ((cluster+ OR classif+ OR categoriz+) 5D (accelerat+ OR brak+ OR steer+))/BI AND PD < "2023.05.01"',
      cutoffDate: "2023.05.01",
    },
    {
      database: "VEN",
      query: '(((temperatur+ OR thermal) 3D (ris+ OR increas+ OR ramp+)) 3D (rate OR speed OR slope OR gradient))/BI AND PD < "2023.05.01"',
      cutoffDate: "2023.05.01",
    },
    {
      database: "ENTXT",
      query: '((damp+ OR vibrat+) =3W (absorb+ OR cushion+))/BA AND ("X-RAY" OR "3D")/BA AND PD < "2023.05.01"',
      cutoffDate: "2023.05.01",
    },
    {
      database: "CNTXT",
      query: 'Y02E60/10/CPC AND (LED OR SOC OR 5G OR USB)/BA AND PD < "2023.05.01"',
      cutoffDate: "2023.05.01",
    },
  ];
  for (const tc of validCases) {
    assert.deepEqual(lintBooleanQuery(tc), { ok: true }, `expected valid: ${tc.query}`);
  }
});

test("isValidDotDate rejects impossible dates and non-dot formats", () => {
  assert.equal(isValidDotDate("2024.02.29"), true);
  assert.equal(isValidDotDate("2023.02.29"), false);
  assert.equal(isValidDotDate("2023.02.30"), false);
  assert.equal(isValidDotDate("2023-05-01"), false);
  assert.equal(isValidDotDate("2023.13.01"), false);
});

test("catches forbidden markup, unbalanced quotes, quoted expressions, and unbalanced parens", () => {
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A01B1/00/IC<br>" })).has("FORBIDDEN_MARKUP"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: 'A01B1/00/IC AND PD < "2023.05.01' })).has("UNBALANCED_QUOTES"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '"(A AND B)"/BA' })).has("QUOTED_EXPRESSION_OR_FIELD"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '"电机/BA"' })).has("QUOTED_EXPRESSION_OR_FIELD"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "(A01B1/00/IC" })).has("UNBALANCED_PARENS"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A01B1/00/IC)" })).has("UNBALANCED_PARENS"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "() AND A01B1/00/IC" })).has("UNBALANCED_PARENS"));
});

test("catches forbidden classification prefixes, spaces in codes, and history references", () => {
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "IPC:F16J15/447/IC" })).has("FORBIDDEN_CLASS_PREFIX"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "CPC:G06T2207/10/CPC" })).has("FORBIDDEN_CLASS_PREFIX"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "F16J 15/447/IC" })).has("SPACE_IN_CLASS_CODE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "(F16J 15/447)/IC" })).has("SPACE_IN_CLASS_CODE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "1 AND 2" })).has("HISTORY_REFERENCE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "#1 AND A01B1/00/IC" })).has("HISTORY_REFERENCE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "S1 AND A01B1/00/IC" })).has("HISTORY_REFERENCE"));
});

test("catches database field and language mismatches", () => {
  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: "brake/BA" })).has("DATABASE_FIELD_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "VEN", query: "(brake OR clutch)/BA" })).has("DATABASE_FIELD_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "电机/BI" })).has("DATABASE_FIELD_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "ENTXT", query: "brake/BI" })).has("DATABASE_FIELD_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: "制动/BI" })).has("DATABASE_LANGUAGE_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "ENTXT", query: "制动/BA" })).has("DATABASE_LANGUAGE_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "temperatur+/BA" })).has("DATABASE_LANGUAGE_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "battery/BA" })).has("DATABASE_LANGUAGE_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "ENTXTC", query: "(电机 OR motor)/BA" })).has("DATABASE_LANGUAGE_MISMATCH"));
});

test("catches CPC-only codes using /IC both directly and inside a grouped /IC", () => {
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "B60W2540/30/IC" })).has("CPC_ONLY_CODE_WITH_IC"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "G06T2207/10028/LOW/IC" })).has("CPC_ONLY_CODE_WITH_IC"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "Y02E60/10/IC" })).has("CPC_ONLY_CODE_WITH_IC"));
  const grouped = lintBooleanQuery({ database: "CNTXT", query: "(B60W2540/30 OR Y02E60/10)/IC" });
  assert.equal(grouped.ok, false);
  assert.equal(grouped.violations.filter((v) => v.rule === "CPC_ONLY_CODE_WITH_IC").length, 2);
});

test("catches mixed operator precedence and chained negative proximity", () => {
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A/BA AND B/BA 3D C/BA" })).has("MIXED_OPERATOR_PRECEDENCE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A/BA AND B/BA OR C/BA" })).has("MIXED_OPERATOR_PRECEDENCE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A/BA S B/BA 2W C/BA" })).has("MIXED_OPERATOR_PRECEDENCE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A/BA NOTF B/BA NOTP C/BA" })).has("CHAINED_NEGATIVE_PROXIMITY"));
});

test("catches incomplete OR field scope and missing field suffixes", () => {
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "(阻尼器/BA OR 减震器 OR 缓冲器)" })).has("OR_FIELD_SCOPE_INCOMPLETE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A01B1/00/IC AND 阻尼器" })).has("MISSING_FIELD_SUFFIX"));
});

test("catches invalid, duplicate, missing, and mismatched date filters", () => {
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: 'A01B1/00/IC AND AD < "2023.05.01"' })).has("INVALID_DATE_FILTER"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: 'A01B1/00/IC AND PD <= "2023.05.01"' })).has("INVALID_DATE_FILTER"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A01B1/00/IC AND PD < 2023.05.01" })).has("INVALID_DATE_FILTER"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: 'A01B1/00/IC AND PD < "2023-05-01"' })).has("INVALID_DATE_FILTER"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: 'A01B1/00/IC AND PD < "2023.02.30"' })).has("INVALID_DATE_FILTER"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: 'A01B1/00/IC AND PD < "2023.05.01" AND PD < "2022.01.01"' })).has("DUPLICATE_DATE_FILTER"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A01B1/00/IC", cutoffDate: "2023.05.01" })).has("MISSING_DATE_FILTER"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: 'A01B1/00/IC AND PD < "2023.05.02"', cutoffDate: "2023.05.01" })).has("CUTOFF_DATE_MISMATCH"));
});

test("R1 regressions: top-level AND cutoff, operator alternation, quotes, history refs, and Chinese tech terms", () => {
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: 'A01B1/00/IC OR PD < "2023.05.01"', cutoffDate: "2023.05.01" })).has("INVALID_DATE_FILTER"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: 'A01B1/00/IC AND NOT PD < "2023.05.01"', cutoffDate: "2023.05.01" })).has("INVALID_DATE_FILTER"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A/BA B/BA" })).has("MISSING_OPERATOR"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A/BA AND" })).has("INVALID_OPERATOR"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "AND A/BA" })).has("INVALID_OPERATOR"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '"Y02E60/10"/IC' })).has("CPC_ONLY_CODE_WITH_IC"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "Y02E60/IC" })).has("CPC_ONLY_CODE_WITH_IC"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "F 16J15/447/IC" })).has("SPACE_IN_CLASS_CODE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "F16J15/447 /IC" })).has("SPACE_IN_CLASS_CODE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "((阻尼器/BA) OR 减震器)" })).has("OR_FIELD_SCOPE_INCOMPLETE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '"(电机/BA)"' })).has("QUOTED_EXPRESSION_OR_FIELD"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '"(A)AND(B)"/BA' })).has("QUOTED_EXPRESSION_OR_FIELD"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "car/BA" })).has("DATABASE_LANGUAGE_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "A/BA =W B/BA" })).has("INVALID_OPERATOR"));

  // Legitimate cases that must NOT false-positive
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "(S1 OR S2)/BA" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "(2020 OR 2021)/BA" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "(WiFi OR LiFePO4 OR NaCl)/BA" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "DWPI", query: "华为/PA AND motor/BI" }), { ok: true });
  assert.equal(lintBooleanQuery({ database: "DWPI", query: "电机/BI" }).violations.filter((v) => v.rule === "DATABASE_LANGUAGE_MISMATCH").length, 1);
});

test("R2 regressions: quoted phrases, SI units, forbidden '*' wildcard, empty quotes, and SPACE_IN_CLASS_RE boundary", () => {
  assert.deepEqual(lintBooleanQuery({ database: "ENTXT", query: '("sample and hold" OR "plug and play")/BA' }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "DWPI", query: '("printed 3D model" OR "a 2D array")/BI' }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "(mm OR kg OR ppm OR rpm OR db OR ms)/BA" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: '(A01B1/00/IC AND (A01B 2D C01B)/BA)' }), { ok: true });

  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: "sensor*/BI" })).has("FORBIDDEN_WILDCARD"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '""/BA' })).has("EMPTY_QUOTED_LITERAL"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: '"sensor 5D array"/BI' })).has("QUOTED_EXPRESSION_OR_FIELD"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: '"sensor =3W array"/BI' })).has("QUOTED_EXPRESSION_OR_FIELD"));

  const unclosedSingle = lintBooleanQuery({ database: "CNTXT", query: 'A01B1/00/IC AND "' });
  assert.ok(rulesOf(unclosedSingle).has("UNBALANCED_QUOTES"));
  assert.equal(unclosedSingle.violations.some((v) => v.rule === "EMPTY_QUOTED_LITERAL"), false);
});

test("OR hygiene: catches subsumption and ultra-generic single chars with zero false positives", () => {
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "(激光 OR 光)/BA" })).has("OR_SUBSUMPTION_REDUNDANT"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "(雷达 OR 激光雷达)/BA" })).has("OR_SUBSUMPTION_REDUNDANT"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: "(vibrat+ OR vibration)/BI" })).has("OR_SUBSUMPTION_REDUNDANT"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "化/BA" })).has("ULTRA_GENERIC_SINGLE_CHAR"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "(高 OR 低)/BA" })).has("ULTRA_GENERIC_SINGLE_CHAR"));

  assert.deepEqual(lintBooleanQuery({ database: "DWPI", query: "(car OR carbon)/BI" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "(LED OR OLED)/BA" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "((温度 OR 热) 3D (上升 OR 升高))/BA" }), { ok: true });
  // Audit regressions: wildcard-vs-wildcard, mixed-case bio/semi/telecom/SI units, and quoted stop char
  assert.deepEqual(lintBooleanQuery({ database: "DWPI", query: "(car# OR car+)/BI" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "(siRNA OR miRNA OR cDNA OR mmWave OR FinFET OR nMOS OR qPCR OR eNodeB OR mbar OR PyTorch)/BA" }), { ok: true });
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '"化"/BA' })).has("ULTRA_GENERIC_SINGLE_CHAR"));
});

test("full-diff review regressions: F/D numeric units, PA/IN/PN names, firewall bypasses, hyphen parity, and CTTXT", () => {
  // A-H2: F/D operators before <2digits><letter> units are NOT spaced class codes
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "((电源 OR 电池) F 48V)/BA" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "((电源 OR 电池) D 12V)/BA" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "((雷达 OR 传感) F 77GHz)/BA" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "DWPI", query: "((filter+ OR invert+) F 50Hz)/BI" }), { ok: true });

  // A-H3: quoted bibliographic names containing AND/F/S/5W/PA pass
  assert.deepEqual(lintBooleanQuery({ database: "DWPI", query: 'H01M10/05/IC AND "PROCTER AND GAMBLE"/PA' }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "DWPI", query: 'H01M10/05/IC AND "B F GOODRICH"/PA AND "ZHANG S F"/IN' }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "DWPI", query: 'H01M10/05/IC AND "MOTOR 5W TECH"/PA AND "PITTSBURGH/PA"/PA' }), { ok: true });

  // A-H4: firewall bypasses now caught
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "(电机 AND A01B1/00/IC)/BA" })).has("CONFLICTING_FIELD_SCOPE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "((A01B1/00 OR A01B1/02)/IC AND 电机)/BA" })).has("CONFLICTING_FIELD_SCOPE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "(激光/BA OR 光/BA)" })).has("OR_SUBSUMPTION_REDUNDANT"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: "vibrat+/BI OR vibration/BI" })).has("OR_SUBSUMPTION_REDUNDANT"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "/BA" })).has("MISSING_OPERAND"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "电机/BI/BA" })).has("CONFLICTING_FIELD_SCOPE"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "(=3W)/BA" })).has("INVALID_OPERATOR"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "(F OR S)/BA" })).has("INVALID_OPERATOR"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '"battery"/BA' })).has("DATABASE_LANGUAGE_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '"高"/BA' })).has("ULTRA_GENERIC_SINGLE_CHAR"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: "Y02E60/+/IC" })).has("CPC_ONLY_CODE_WITH_IC"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: "B60W2540/IC" })).has("CPC_ONLY_CODE_WITH_IC"));

  // B-H6: Chinese-DB hyphen parity (Li-ion/O-ring pass; pre-heat+ rejected)
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "(Li-ion OR O-ring OR 5G-A)/BA" }), { ok: true });
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '"pre-heat+"/BA' })).has("DATABASE_LANGUAGE_MISMATCH"));

  // A-L11: CTTXT alias normalized & empty query rejected
  assert.ok(rulesOf(lintBooleanQuery({ database: "CTTXT", query: "battery/BA" })).has("DATABASE_LANGUAGE_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "   " })).has("EMPTY_QUERY"));
});

test("policy config: /TI /AB /CLMS allowed on full-text DBs, /TX rejected on all 5 DBs, HTML entities rejected, and CN-DB technical acronym wildcards", () => {
  // Per-block text fields allowed on full-text databases (CNTXT, ENTXT, ENTXTC); /TX does not exist in Fusion Search
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "电机/TI AND (阻尼器 OR 缓冲器)/CLMS AND 热失控/BA AND 隔膜/AB" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "ENTXT", query: "battery/TI AND thermal/AB AND separator/CLMS AND electrolyte/BA" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "ENTXTC", query: "电池/TI AND (电芯 OR 模组)/CLMS AND 冷却/BA" }), { ok: true });

  // /TX is rejected with DATABASE_FIELD_MISMATCH on ALL 5 databases (CNTXT, ENTXT, ENTXTC, DWPI, VEN)
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "热失控/TX" })).has("DATABASE_FIELD_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "ENTXT", query: "electrolyte/TX" })).has("DATABASE_FIELD_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "ENTXTC", query: "冷却/TX" })).has("DATABASE_FIELD_MISMATCH"));

  // Abstract-only databases (DWPI, VEN) allow /TI and /AB but forbid /CLMS and /TX
  assert.deepEqual(lintBooleanQuery({ database: "DWPI", query: "vibrat+/TI AND damper/AB" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "VEN", query: "sensor+/TI AND filter+/AB" }), { ok: true });
  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: "damper/CLMS" })).has("DATABASE_FIELD_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "DWPI", query: "damper/TX" })).has("DATABASE_FIELD_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "VEN", query: "sensor/CLMS" })).has("DATABASE_FIELD_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "VEN", query: "sensor/TX" })).has("DATABASE_FIELD_MISMATCH"));

  // HTML entities in unquoted query text are rejected with FORBIDDEN_MARKUP
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: '电机/BA AND PD &lt; "2023.07.03"' })).has("FORBIDDEN_MARKUP"));

  // Chinese-DB uppercase/numeric/hyphen technical acronym wildcards pass
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "(MOS+ OR 5G+ OR H26# OR Wi-?Fi OR Type-?C OR YOLOv+ OR LiFePO+)/BA" }), { ok: true });
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "发光#极管/BA AND 图像?处理/AB" }), { ok: true });

  // Ordinary English words / mixed-case non-acronyms remain rejected in Chinese DBs
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "temperatur+/BA" })).has("DATABASE_LANGUAGE_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "Sensor+/BA" })).has("DATABASE_LANGUAGE_MISMATCH"));
  assert.ok(rulesOf(lintBooleanQuery({ database: "CNTXT", query: "battery+/BA" })).has("DATABASE_LANGUAGE_MISMATCH"));

  // Tightened CN-DB hyphen & leading wildcard regressions
  assert.deepEqual(lintBooleanQuery({ database: "CNTXT", query: "(Wi-?Fi OR Type-?C OR USB-?C OR USB-?A OR MOS+ OR 5G+ OR 5G-A+)/BA" }), { ok: true });
  for (const bad of ["Pre-heat+", "Low-cost+", "Foo-?bar", "AB-+", "A--B+", "+motor", "?sensor"]) {
    assert.ok(
      rulesOf(lintBooleanQuery({ database: "CNTXT", query: `${bad}/BA` })).has("DATABASE_LANGUAGE_MISMATCH"),
      `expected DATABASE_LANGUAGE_MISMATCH for '${bad}' in CNTXT`,
    );
  }
});
