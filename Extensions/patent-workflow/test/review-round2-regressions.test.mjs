import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { handleAnalysis, handleApplication, handleCharter } from "../src/case-handlers.mjs";
import { openDatabase, plainRow } from "../src/db.mjs";
import { handleReaderCoord } from "../src/reader-handlers.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { handleSummary } from "../src/summary-handlers.mjs";
import { validateAndComputeEvaluation, validateKeywords } from "../src/validators.mjs";

const require = createRequire(import.meta.url);

function makeTempDb(prefix = "pw-r2-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const db = openDatabase(join(dir, "w.sqlite"));
  return { dir, db, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function seedTwoShardCase(db, caseId = "CN202410002002") {
  handleApplication(db, {
    action: "save_application",
    case_id: caseId,
    title: "二轮回归测试专利",
    application_number: "202410002002.1",
    cutoff_date: "2024.01.01",
    claims: [{ claim_no: 1, text: "一种系统，包括模块A和模块B。" }],
    description: { technical_field: "通信", background: "bg", summary: "sum", drawings: "", embodiments: "emb" },
  });
  handleCharter(db, {
    action: "save_feature_charter",
    case_id: caseId,
    claims: [{
      claim_no: 1,
      parent_claim_no: null,
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种系统，", gist: "系统" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括模块A", gist: "模块A" },
        { feature_id: "1.2", is_inventive_point: true, verbatim_text: "和模块B。", gist: "模块B" },
      ],
    }],
  });
  // total_hits = 240 -> 2 shards in CNTXT under Option B (MAX_SHARDS=2, TARGET_PAGES_PER_SHARD=10)
  handleSearchCoord(db, {
    action: "record_search_round",
    case_id: caseId,
    claim_no: 1,
    database: "CNTXT",
    round: 1,
    query: 'H04L1/00/IC AND PD < "2024.01.01"',
    session_id: "S-CN-1",
    total_hits: 240,
  });
  handleSearchCoord(db, {
    action: "record_search_round",
    case_id: caseId,
    claim_no: 1,
    database: "DWPI",
    round: 1,
    query: 'H04L1/00/IC AND PD < "2024.01.01"',
    session_id: "S-DW-1",
    total_hits: 40,
  });
}

test("R2-H1/L10: same-DB non-owner cannot overwrite evaluated X doc or downgrade after takeover/merge, and LEASE_LOST runs before payload lint", () => {
  const { db, close } = makeTempDb();
  try {
    seedTwoShardCase(db);
    let clock = 1000;
    const opts = { leaseTtlMs: 1000, nowMs: () => clock };

    // Repro A: Shard 1 claims -> expires -> Shard 2 takes over and evaluates X -> stale Shard 1 tries to downgrade to Y
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN1001A" }],
    }, opts);
    clock += 2000;
    const c1s2 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 2,
      candidates: [{ pn_id: "CN1001A" }],
    }, opts);
    const xRes = handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 2,
      batch_id: c1s2.results[0].batch_id, doc_key: "CN1001A", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "系统" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "模块A" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "模块B" },
      ],
    }, opts);
    assert.equal(xRes.verdict_type, "X");

    // Even with malformed evaluation payload, stale Shard 1 must get LEASE_LOST, not INVALID_EVALUATION
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        doc_key: "CN1001A", outcome: "valuable", evaluations: [],
      }, opts),
      (e) => e.code === "LEASE_LOST",
    );
    const docAfter = plainRow(db.prepare("SELECT verdict_type FROM patent_documents WHERE doc_key = 'CN1001A'").get());
    assert.equal(docAfter.verdict_type, "X");

    // Repro B: Shard 1 evaluates CN2001A as X, Shard 2 claimed US2001A (same family merged later), Shard 2 cannot clobber CN2001A
    const c2001 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN2001A" }],
    }, opts);
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: c2001.results[0].batch_id, doc_key: "CN2001A", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "系统" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "模块A" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "模块B" },
      ],
    }, opts);
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 2,
      candidates: [{ pn_id: "US2001A1" }],
    }, opts);
    handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410002002", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN2001A;US2001A1" }],
    }, opts);
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 2,
        doc_key: "US2001A1", outcome: "valuable",
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "系统" },
          { feature_id: "1.1", status: "not_disclosed" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }, opts),
      (e) => e.code === "LEASE_LOST",
    );
    // Different DB (DWPI) is still allowed to record its own evaluation for conflict detection
    const dwRes = handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410002002", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      doc_key: "CN2001A", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "system" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "mod A" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "mod B" },
      ],
    }, opts);
    assert.equal(dwRes.ok, true);

    // Non-owner cannot overwrite irrelevant_reason
    const c3001 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN3001A" }],
    }, opts);
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: c3001.results[0].batch_id, doc_key: "CN3001A", outcome: "irrelevant", reason: "原始无关原因",
    }, opts);
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410002002", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      doc_key: "CN3001A", outcome: "irrelevant", reason: "覆盖原因",
    }, opts);
    const irr = plainRow(db.prepare("SELECT irrelevant_reason FROM patent_documents WHERE doc_key = 'CN3001A'").get());
    assert.equal(irr.irrelevant_reason, "原始无关原因");
  } finally {
    close();
  }
});

test("R2-M2: claim_documents and record_evaluation reject nonexistent shards with SHARD_NOT_FOUND", () => {
  const { db, close } = makeTempDb();
  try {
    seedTwoShardCase(db);
    assert.throws(
      () => handleReaderCoord(db, {
        action: "claim_documents", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 99,
        candidates: [{ pn_id: "CN9999A" }],
      }),
      (e) => e.code === "SHARD_NOT_FOUND",
    );
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation", case_id: "CN202410002002", claim_no: 1, database: "ENTXT", round: 1, shard_index: 1,
        doc_key: "CN9999A", outcome: "irrelevant", reason: "bad shard",
      }),
      (e) => e.code === "SHARD_NOT_FOUND",
    );
  } finally {
    close();
  }
});

test("R2-M6/L7/L12: figure/abstract citation leak rules, paragraph dedup in conflict check, and '#' keyword ban", () => {
  const targetFeatures = [{ feature_id: "1.0", is_inventive_point: 1 }];
  for (const bad of ["如图2所示公开", "参见图1可知", "见图3结构", "seen in the abstract", "Abstract: discloses A"]) {
    assert.throws(
      () => validateAndComputeEvaluation({
        targetFeatures,
        allFeatureIds: ["1.0"],
        evaluations: [{ feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: bad }],
      }),
      (e) => e.code === "INVALID_EVALUATION",
      `expected leak rejection for: ${bad}`,
    );
  }
  const good = validateAndComputeEvaluation({
    targetFeatures,
    allFeatureIds: ["1.0"],
    evaluations: [{
      feature_id: "1.0",
      status: "disclosed",
      paragraphs: ["[0012]"],
      summary: "constructs an abstract representation and abstract syntax tree",
    }],
  });
  assert.equal(good.verdict_type, "X");

  assert.throws(
    () => validateKeywords({
      existingElements: [{ element_no: 1 }],
      submittedElements: [{ element_no: 1, zh: ["点云", "雷达", "检测", "轨迹", "抛物"], en: ["colo#r", "radar", "point", "track", "fall"] }],
    }),
    (e) => e.code === "INVALID_KEYWORDS",
  );

  // Duplicate paragraphs should not trigger a false conflict
  const { db, close } = makeTempDb();
  try {
    seedTwoShardCase(db);
    const c4001 = handleReaderCoord(db, {
      action: "claim_documents", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN4001A" }],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410002002", claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      batch_id: c4001.results[0].batch_id, doc_key: "CN4001A", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "related", d1_fitness: "moderate" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0012]", "[0012]"], summary: "系统" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0013]"], summary: "模块A" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: "CN202410002002", claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      doc_key: "CN4001A", outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "related", d1_fitness: "moderate" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0012]"], summary: "system" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0013]"], summary: "mod A" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    });
    const summary = handleSummary(db, { action: "get_case_summary", case_id: "CN202410002002", claim_no: 1 });
    assert.equal(summary.manual_attention.conflicts.length, 0);
  } finally {
    close();
  }
});

test("R2-L11/L14: unresolved classification returns partial_elements and semantic_baselines locks save_application", () => {
  const { db, close } = makeTempDb();
  try {
    handleApplication(db, {
      action: "save_application",
      case_id: "CN202410002003",
      title: "锁定测试",
      cutoff_date: "2024.01.01",
      claims: [{ claim_no: 1, text: "一种器件。" }],
    });
    handleSearchCoord(db, {
      action: "save_baseline",
      case_id: "CN202410002003",
      claim_no: 1,
      element_id: "EL-1",
      reference_kind: "text",
      reference: "一种具有特殊封装结构和散热通道的半导体器件方案。",
      terms_zh: [{ term: "器件", weight: 1 }],
      terms_en: [{ term: "device", weight: 1 }],
    });
    assert.throws(
      () => handleApplication(db, {
        action: "save_application",
        case_id: "CN202410002003",
        title: "锁定测试",
        cutoff_date: "2025.01.01",
        claims: [{ claim_no: 1, text: "一种器件。" }],
      }),
      (e) => e.code === "CASE_LOCKED",
    );

    seedTwoShardCase(db);
    handleAnalysis(db, {
      action: "save_analysis", case_id: "CN202410002002", claim_no: 1,
      technical_field: "通信", effect_field: "通信",
      elements: [{ element_no: 1, name: "通信" }, { element_no: 2, name: "未知要素" }],
    });
    const cls = handleAnalysis(db, {
      action: "save_classifications", case_id: "CN202410002002", claim_no: 1,
      elements: [
        { element_no: 1, ipc: [{ path: [{ code: "H", meaning: "电学" }, { code: "H04L1/00", meaning: "传输" }] }], cpc: [] },
        { element_no: 2, ipc: [], cpc: [], unresolved_reason: "暂无对应细分分类" },
      ],
    });
    assert.equal(cls.status, "partial");
    assert.equal(cls.partial_elements.length, 1);
    assert.equal(cls.partial_elements[0].element_no, 2);
  } finally {
    close();
  }
});

test("R2-L9: onUnload drains in-flight calls even when unregisterTool rejects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-unload-"));
  const tools = new Map();
  const prevDbOverride = process.env.PATENT_WORKFLOW_DB_PATH;
  delete process.env.PATENT_WORKFLOW_DB_PATH;
  let releaseWorkspace;
  const workspaceGate = new Promise((resolve) => { releaseWorkspace = resolve; });
  let slowRead = false;

  globalThis.pi = {
    workspace: {
      async get() {
        if (slowRead) await workspaceGate;
        return { path: dir, name: "ws" };
      },
    },
    plugin: { getDataPath: async () => dir },
    agent: {
      registerTool(def) { tools.set(def.name, def); },
      async unregisterTool() { throw new Error("simulated unregister failure"); },
    },
  };

  const mainPath = require.resolve("../main.cjs");
  delete require.cache[mainPath];
  const plugin = require(mainPath);
  try {
    await plugin.onLoad();
    slowRead = true;
    const inflightPromise = tools.get("pw_application").execute({ action: "list_cases" });
    await new Promise((r) => setTimeout(r, 15));
    let unloadSettled = false;
    const unloadPromise = plugin.onUnload().then(() => { unloadSettled = true; });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(unloadSettled, false);
    releaseWorkspace();
    const res = await inflightPromise;
    assert.equal(res.ok, true);
    assert.deepEqual(res.cases, []);
    await unloadPromise;
    assert.equal(unloadSettled, true);
  } finally {
    delete globalThis.pi;
    delete require.cache[mainPath];
    if (prevDbOverride !== undefined) process.env.PATENT_WORKFLOW_DB_PATH = prevDbOverride;
    rmSync(dir, { recursive: true, force: true });
  }
});
