/**
 * Comprehensive v0.6.0 test suite covering citation grounding, deterministic
 * application ingestion & date/truncation guards, claim coverage & multi-dependent
 * graphs, tiered irrelevant rescue & telemetry, mandatory doc_profile, DB
 * precedence, cross-DB conflict recheck, arbitration diversity, and status fixes.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { deflateRawSync } from "node:zlib";

import { handleArbiter, handleArbiterCoord } from "../src/arbiter-handlers.mjs";
import { computeBlindRecheckPrompts, selectArbitrationPacks } from "../src/arbiter-packs.mjs";
import { handleAnalysis, handleApplication, handleCharter } from "../src/case-handlers.mjs";
import { verifyGroundedCitations } from "../src/citation-grounding.mjs";
import { parseParentClaimRefs } from "../src/claim-graph.mjs";
import { computeDocProfileScore, compareDatabasePrecedence } from "../src/config.mjs";
import { openDatabase, plainRow, SCHEMA_VERSION } from "../src/db.mjs";
import { handleReaderCoord } from "../src/reader-handlers.mjs";
import { handleSearchCoord } from "../src/search-handlers.mjs";
import { computeKnowledgeUtilization } from "../src/search-telemetry.mjs";
import { solveD1AnchoredCombinations } from "../src/set-cover.mjs";
import { computeShardPlan } from "../src/sharding.mjs";
import { handleSummary } from "../src/summary-handlers.mjs";
import { validateFeatureCharter } from "../src/validators.mjs";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a minimal deflate-compressed PKZIP archive for `.docx` ingestion tests. */
function buildMinimalDocxBuffer(documentXml) {
  const nameBuf = Buffer.from("word/document.xml", "utf8");
  const rawBuf = Buffer.from(documentXml, "utf8");
  const compBuf = deflateRawSync(rawBuf);
  const crc = crc32(rawBuf);

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(compBuf.length, 18);
  localHeader.writeUInt32LE(rawBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);

  const cdOffset = localHeader.length + nameBuf.length + compBuf.length;
  const cdHeader = Buffer.alloc(46);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(0, 8);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt16LE(0, 12);
  cdHeader.writeUInt16LE(0, 14);
  cdHeader.writeUInt32LE(crc, 16);
  cdHeader.writeUInt32LE(compBuf.length, 20);
  cdHeader.writeUInt32LE(rawBuf.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt16LE(0, 30);
  cdHeader.writeUInt16LE(0, 32);
  cdHeader.writeUInt16LE(0, 34);
  cdHeader.writeUInt16LE(0, 36);
  cdHeader.writeUInt32LE(0, 38);
  cdHeader.writeUInt32LE(0, 42);

  const cdSize = cdHeader.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, nameBuf, compBuf, cdHeader, nameBuf, eocd]);
}

function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), "pw-v06-acc-"));
  const dbPath = join(dir, "workflow.sqlite");
  const db = openDatabase(dbPath);
  try {
    return fn({ dir, dbPath, db });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function createMemoryGroundingStore(records) {
  return {
    getByMembers(members) {
      const normalized = new Set((members ?? []).map((m) => String(m).toUpperCase().replace(/[^A-Z0-9]/g, "")));
      for (const rec of records) {
        if (rec.members.some((m) => normalized.has(m.toUpperCase().replace(/[^A-Z0-9]/g, "")))) {
          return rec;
        }
      }
      return null;
    },
  };
}

const STRONG_PROFILE = {
  field_proximity: "same",
  problem_alignment: "same",
  d1_fitness: "strong",
};

function seedGroundingCase(db, caseId = "GRND1") {
  handleApplication(db, {
    action: "save_application",
    case_id: caseId,
    title: "双层隔热保温杯",
    application_number: "202410111222.3",
    filing_date: "2024.05.01",
    claims: [
      { claim_no: 1, text: "一种双层隔热保温杯，包括真空夹层壳体；以及设置于杯盖内的导热平衡阀。" },
    ],
    description: {
      technical_field: "日用容器技术领域",
      background: "现有保温杯易形成负压导致杯盖难以拧开。",
      summary: "采用真空夹层壳体与导热平衡阀协同泄压保温。",
      drawings: "图1为结构剖视图。",
      embodiments: "具体实施例中，壳体由不锈钢焊接并抽真空形成双层隔热结构，导热平衡阀安装在杯盖内部。",
    },
  });
  handleCharter(db, {
    action: "save_feature_charter",
    case_id: caseId,
    claims: [{
      claim_no: 1,
      parent_claim_no: null,
      features: [
        { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种双层隔热保温杯，", gist: "双层隔热保温杯" },
        { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括真空夹层壳体；", gist: "真空夹层壳体" },
        { feature_id: "1.2", is_inventive_point: true, verbatim_text: "以及设置于杯盖内的导热平衡阀。", gist: "导热平衡阀" },
      ],
    }],
  });
  for (const database of ["CNTXT", "ENTXT", "ENTXTC", "DWPI", "VEN"]) {
    handleSearchCoord(db, {
      action: "record_search_round",
      case_id: caseId,
      claim_no: 1,
      database,
      round: 1,
      level: "L1",
      strategy_group: "G1",
      query: 'A47J41/02/IC AND PD < "2024.05.01"',
      session_id: `S-${database}-1`,
      total_hits: 40,
    });
  }
}

test("1. citation grounding: missing paragraph, heading-only, quote match/mismatch, cross-doc transposition, unfetched sibling, graceful skip, and arbiter rejection", () => {
  withTempDb(({ db }) => {
    const caseId = "GRND1";
    seedGroundingCase(db, caseId);

    const claim = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      candidates: [
        { pn_id: "CN1001A", title: "DocA 真空保温杯" },
        { pn_id: "CN2002A", title: "DocB 导热平衡阀" },
        { pn_id: "CN3003A", title: "DocC 未拉取全文" },
      ],
    });
    const batchId = claim.reader_batches[0].batch_id;

    const docA = {
      members: ["CN1001A"],
      pn_id: "CN1001A",
      title: "DocA 真空保温杯",
      max_paragraph: 3,
      heading_paragraphs: ["0001"],
      paragraphs: {
        "0002": "本发明提供一种双层隔热保温杯，采用双层不锈钢壳体结构。",
        "0003": "壳体夹层抽真空至低压以降低热传导。",
      },
    };
    const docB = {
      members: ["CN2002A"],
      pn_id: "CN2002A",
      title: "DocB 导热平衡阀",
      max_paragraph: 87,
      heading_paragraphs: ["0001"],
      paragraphs: {
        "0002": "杯盖内部装配硅胶弹性导热平衡阀片以释放高压蒸汽。",
        "0087": "泄压通道沿轴向贯穿杯盖内腔并连通密封环。",
      },
    };
    const groundingStore = createMemoryGroundingStore([docA, docB]);

    // Nonexistent [0999] -> PARAGRAPH_NOT_FOUND_IN_DOC
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation",
        case_id: caseId,
        claim_no: 1,
        database: "CNTXT",
        batch_id: batchId,
        doc_key: "CN1001A",
        outcome: "valuable",
        doc_profile: STRONG_PROFILE,
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0999]"], summary: "保温杯" },
          { feature_id: "1.1", status: "not_disclosed" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }, { groundingStore }),
      (e) => e.code === "INVALID_EVALUATION" && e.violations.some((v) => v.rule === "PARAGRAPH_NOT_FOUND_IN_DOC"),
    );

    // Heading-only [0001] -> CITATION_POINTS_TO_HEADING
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation",
        case_id: caseId,
        claim_no: 1,
        database: "CNTXT",
        batch_id: batchId,
        doc_key: "CN1001A",
        outcome: "valuable",
        doc_profile: STRONG_PROFILE,
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "保温杯" },
          { feature_id: "1.1", status: "not_disclosed" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }, { groundingStore }),
      (e) => e.code === "INVALID_EVALUATION" && e.violations.some((v) => v.rule === "CITATION_POINTS_TO_HEADING"),
    );

    // Mismatched quote -> QUOTE_NOT_FOUND_IN_PARAGRAPH
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation",
        case_id: caseId,
        claim_no: 1,
        database: "CNTXT",
        batch_id: batchId,
        doc_key: "CN1001A",
        outcome: "valuable",
        doc_profile: STRONG_PROFILE,
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], quote: "钛合金核动力引擎", summary: "保温杯" },
          { feature_id: "1.1", status: "not_disclosed" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }, { groundingStore }),
      (e) => e.code === "INVALID_EVALUATION" && e.violations.some((v) => v.rule === "QUOTE_NOT_FOUND_IN_PARAGRAPH"),
    );

    // Cross-doc transposition: DocB's [0087] cited on DocA -> CROSS_DOC_CITATION_MISMATCH
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation",
        case_id: caseId,
        claim_no: 1,
        database: "CNTXT",
        batch_id: batchId,
        doc_key: "CN1001A",
        outcome: "valuable",
        doc_profile: STRONG_PROFILE,
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0087]"], summary: "泄压通道" },
          { feature_id: "1.1", status: "not_disclosed" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }, { groundingStore }),
      (e) => e.code === "INVALID_EVALUATION" && e.violations.some((v) => v.rule === "CROSS_DOC_CITATION_MISMATCH"),
    );

    // Cross-doc transposition: DocB's quote cited on DocA -> CROSS_DOC_CITATION_MISMATCH
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation",
        case_id: caseId,
        claim_no: 1,
        database: "CNTXT",
        batch_id: batchId,
        doc_key: "CN1001A",
        outcome: "valuable",
        doc_profile: STRONG_PROFILE,
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], quote: "硅胶弹性导热平衡阀片以释放高压蒸汽", summary: "阀门" },
          { feature_id: "1.1", status: "not_disclosed" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }, { groundingStore }),
      (e) => e.code === "INVALID_EVALUATION" && e.violations.some((v) => v.rule === "CROSS_DOC_CITATION_MISMATCH"),
    );

    // Cross-doc transposition: DocB's summary tokens at [0002] cited on DocA -> CROSS_DOC_CITATION_MISMATCH
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation",
        case_id: caseId,
        claim_no: 1,
        database: "CNTXT",
        batch_id: batchId,
        doc_key: "CN1001A",
        outcome: "valuable",
        doc_profile: STRONG_PROFILE,
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], summary: "装配硅胶弹性导热平衡阀片释放高压蒸汽" },
          { feature_id: "1.1", status: "not_disclosed" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }, { groundingStore }),
      (e) => e.code === "INVALID_EVALUATION" && e.violations.some((v) => v.rule === "CROSS_DOC_CITATION_MISMATCH"),
    );

    // Unfetched target when sibling IS cached -> FULL_TEXT_NOT_FETCHED
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation",
        case_id: caseId,
        claim_no: 1,
        database: "CNTXT",
        batch_id: batchId,
        doc_key: "CN3003A",
        outcome: "valuable",
        doc_profile: STRONG_PROFILE,
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], summary: "双层壳体" },
          { feature_id: "1.1", status: "not_disclosed" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }, { groundingStore }),
      (e) => e.code === "INVALID_EVALUATION" && e.violations.some((v) => v.rule === "FULL_TEXT_NOT_FETCHED"),
    );

    // Valid body [0002]/[0003] with matching quote -> persists quote & exposes in compact summary
    const okA = handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      batch_id: batchId,
      doc_key: "CN1001A",
      outcome: "valuable",
      doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], quote: "双层隔热保温杯", summary: "公开双层不锈钢保温杯" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0003]"], quote: "壳体夹层抽真空至低压", summary: "夹层抽真空隔热" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    }, { groundingStore });
    assert.equal(okA.ok, true);
    const savedEval = plainRow(db.prepare("SELECT quote FROM feature_evaluations WHERE case_id = ? AND doc_key = 'CN1001A' AND feature_id = '1.0'").get(caseId));
    assert.equal(savedEval.quote, "双层隔热保温杯");

    const okB = handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      batch_id: batchId,
      doc_key: "CN2002A",
      outcome: "valuable",
      doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "not_disclosed" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0002]"], quote: "导热平衡阀片", summary: "杯盖装配导热平衡阀" },
      ],
    }, { groundingStore });
    assert.equal(okB.ok, true);

    // Graceful skip when neither target nor sibling is cached
    const emptyStore = createMemoryGroundingStore([]);
    const okC = handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      batch_id: batchId,
      doc_key: "CN3003A",
      outcome: "valuable",
      doc_profile: { field_proximity: "adjacent", problem_alignment: "related", d1_fitness: "moderate" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0050]"], summary: "未缓存文献允许降级跳过" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    }, { groundingStore: emptyStore });
    assert.equal(okC.ok, true);

    const summary = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    const docASum = summary.selected_documents.find((d) => d.doc_key === "CN1001A");
    assert.equal(docASum.disclosed_evidence["1.0"].quote, "双层隔热保温杯");

    // pw_arbiter(submit_arbitration) rejects fabricated [0999] and cross-doc citation
    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    assert.ok(prep.packs.length >= 1);
    const yPack = prep.packs.find((p) => p.pack_type === "y_combo");
    assert.ok(yPack);
    handleArbiter(db, { action: "get_arbitration_brief", case_id: caseId, claim_no: 1, pack_id: yPack.pack_id });

    assert.throws(
      () => handleArbiter(db, {
        action: "submit_arbitration",
        case_id: caseId,
        claim_no: 1,
        pack_id: yPack.pack_id,
        phase: 1,
        final_verdict: "qualified_y",
        confidence_score: 85,
        confirmed_d1_doc_key: "CN1001A",
        confirmed_supp_doc_keys: ["CN2002A"],
        d1_qualification_note: "同领域保温杯结构最接近",
        distinguishing_features: ["1.2"],
        objective_technical_problem: "避免负压难以开启杯盖",
        combination_motivation: "在保温杯杯盖内集成平衡阀以解决开启困难问题",
        compatibility_and_teaching_away: "无反向教导，机械装配接口完全兼容",
        unexpected_effect_assessment: "未产生预料不到的技术效果",
        verified_features: [
          { doc_key: "CN1001A", feature_id: "1.0", status: "disclosed", paragraphs: ["[0999]"], evidence_quote_summary: "幻觉段号" },
          { doc_key: "CN1001A", feature_id: "1.1", status: "disclosed", paragraphs: ["[0003]"], evidence_quote_summary: "真空夹层" },
          { doc_key: "CN2002A", feature_id: "1.2", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "平衡阀片" },
        ],
      }, { groundingStore }),
      (e) => e.code === "INVALID_ARBITRATION" && e.violations.some((v) => v.rule === "PARAGRAPH_NOT_FOUND_IN_DOC"),
    );

    assert.throws(
      () => handleArbiter(db, {
        action: "submit_arbitration",
        case_id: caseId,
        claim_no: 1,
        pack_id: yPack.pack_id,
        phase: 1,
        final_verdict: "qualified_y",
        confidence_score: 85,
        confirmed_d1_doc_key: "CN1001A",
        confirmed_supp_doc_keys: ["CN2002A"],
        d1_qualification_note: "同领域保温杯结构最接近",
        distinguishing_features: ["1.2"],
        objective_technical_problem: "避免负压难以开启杯盖",
        combination_motivation: "在保温杯杯盖内集成平衡阀以解决开启困难问题",
        compatibility_and_teaching_away: "无反向教导，机械装配接口完全兼容",
        unexpected_effect_assessment: "未产生预料不到的技术效果",
        verified_features: [
          { doc_key: "CN1001A", feature_id: "1.0", status: "disclosed", paragraphs: ["[0087]"], evidence_quote_summary: "串号段号" },
          { doc_key: "CN1001A", feature_id: "1.1", status: "disclosed", paragraphs: ["[0003]"], evidence_quote_summary: "真空夹层" },
          { doc_key: "CN2002A", feature_id: "1.2", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "平衡阀片" },
        ],
      }, { groundingStore }),
      (e) => e.code === "INVALID_ARBITRATION" && e.violations.some((v) => v.rule === "CROSS_DOC_CITATION_MISMATCH"),
    );
  });
});

test("2. application ingestion & dates: txt/md/xml/docx import, disallowed ext/missing file, cutoff math, date guards, continuity, and anti-truncation", () => {
  withTempDb(({ dir, db }) => {
    const plainText = [
      "发明名称：测试导入装置",
      "申请号：202410222333.4",
      "申请日：2024.06.10",
      "优先权日：2024.01.15",
      "公开日：2024.09.01",
      "摘要",
      "一种测试导入装置。",
      "权利要求书",
      "1. 一种测试导入装置，包括壳体。",
      "技术领域",
      "涉及机械测试。",
      "具体实施方式",
      "壳体采用铝合金加工，依次编号步骤1, 2, ..., n执行。",
    ].join("\n");

    const txtPath = join(dir, "app.txt");
    const mdPath = join(dir, "app.md");
    const xmlPath = join(dir, "app.xml");
    const docxPath = join(dir, "app.docx");
    const exePath = join(dir, "app.pdf");

    writeFileSync(txtPath, plainText, "utf8");
    writeFileSync(mdPath, `# 测试导入装置\n${plainText}`, "utf8");
    writeFileSync(
      xmlPath,
      `<?xml version="1.0" encoding="UTF-8"?>
      <cn-patent-document>
        <invention-title>XML导入专利</invention-title>
        <application-reference><doc-number>202410333444.5</doc-number><date>20240520</date></application-reference>
        <priority-claim><date>20240201</date></priority-claim>
        <publication-reference><date>20240815</date></publication-reference>
        <abstract><p>XML摘要。</p></abstract>
        <claims><claim num="1"><claim-text>一种XML装置。</claim-text></claim></claims>
        <description><technical-field><p>电子领域。</p></technical-field><description-of-embodiments><p>详细实施例正文。</p></description-of-embodiments></description>
      </cn-patent-document>`,
      "utf8",
    );
    const docxXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          ${plainText.split("\n").map((line) => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`).join("")}
        </w:body>
      </w:document>`;
    writeFileSync(docxPath, buildMinimalDocxBuffer(docxXml));
    writeFileSync(exePath, "binary", "utf8");

    const impTxt = handleApplication(db, { action: "import_application_file", case_id: "IMP_TXT", file_path: txtPath });
    assert.equal(impTxt.ok, true);
    assert.equal(impTxt.cutoff_date, "2024.01.15");
    assert.equal(impTxt.filing_date, "2024.06.10");
    assert.deepEqual(impTxt.priority_dates, ["2024.01.15"]);
    assert.equal(impTxt.publication_date, "2024.09.01");

    const impMd = handleApplication(db, { action: "import_application_file", case_id: "IMP_MD", file_path: mdPath });
    assert.equal(impMd.cutoff_date, "2024.01.15");

    const impXml = handleApplication(db, { action: "import_application_file", case_id: "IMP_XML", file_path: xmlPath });
    assert.equal(impXml.cutoff_date, "2024.02.01");
    assert.equal(impXml.title, "XML导入专利");

    const impDocx = handleApplication(db, { action: "import_application_file", case_id: "IMP_DOCX", file_path: docxPath });
    assert.equal(impDocx.ok, true);
    assert.equal(impDocx.cutoff_date, "2024.01.15");

    // Disallowed extension & missing file
    assert.throws(
      () => handleApplication(db, { action: "import_application_file", file_path: exePath }),
      (e) => e.code === "INVALID_INPUT",
    );
    assert.throws(
      () => handleApplication(db, { action: "import_application_file", file_path: join(dir, "missing.txt") }),
      (e) => e.code === "FILE_NOT_FOUND",
    );

    // Date guards on save_application
    const baseApp = {
      action: "save_application",
      title: "日期校验测试",
      claims: [{ claim_no: 1, text: "一种装置。" }],
      description: { technical_field: "机械", background: "背景", summary: "内容", drawings: "", embodiments: "实施例正文" },
    };

    // Auto-compute min(priority_dates, filing_date)
    const autoDate = handleApplication(db, {
      ...baseApp,
      case_id: "DATE_AUTO",
      filing_date: "2024.06.01",
      priority_dates: ["2024.03.01", "2023.11.20"],
      publication_date: "2024.09.01",
    });
    assert.equal(autoDate.cutoff_date, "2023.11.20");

    assert.throws(
      () => handleApplication(db, {
        ...baseApp,
        case_id: "DATE_MIS",
        filing_date: "2024.06.01",
        priority_dates: ["2024.01.01"],
        cutoff_date: "2024.06.01",
      }),
      (e) => e.code === "CUTOFF_DATE_MISMATCH",
    );

    assert.throws(
      () => handleApplication(db, {
        ...baseApp,
        case_id: "DATE_PUB",
        publication_date: "2024.09.01",
        cutoff_date: "2024.09.01",
      }),
      (e) => e.code === "CUTOFF_DATE_IS_PUBLICATION_DATE",
    );

    assert.throws(
      () => handleApplication(db, {
        ...baseApp,
        case_id: "DATE_FUT",
        cutoff_date: "2099.01.01",
      }),
      (e) => e.code === "FUTURE_CUTOFF_DATE",
    );

    // Background prior-art priority date does NOT trigger UNEXTRACTED_EARLIER_PRIORITY_DATE
    const bgPriorArt = handleApplication(db, {
      ...baseApp,
      case_id: "DATE_BG_OK",
      cutoff_date: "2024.06.01",
      description: { ...baseApp.description, background: "现有技术CN109876543A优先权日为2018.01.01。" },
    });
    assert.equal(bgPriorArt.ok, true);

    // Notes declaring an earlier priority date DO trigger UNEXTRACTED_EARLIER_PRIORITY_DATE
    assert.throws(
      () => handleApplication(db, {
        ...baseApp,
        case_id: "DATE_UNEX",
        cutoff_date: "2024.06.01",
        notes: "优先权日：2023.08.15 尚未填入结构化字段。",
      }),
      (e) => e.code === "UNEXTRACTED_EARLIER_PRIORITY_DATE",
    );

    // NON_CONTIGUOUS_CLAIMS vs cancelled_claims
    assert.throws(
      () => handleApplication(db, {
        ...baseApp,
        case_id: "CLM_GAP",
        cutoff_date: "2024.01.01",
        claims: [
          { claim_no: 1, text: "一种装置。" },
          { claim_no: 3, text: "根据权利要求1所述的装置，还包括底座。" },
        ],
      }),
      (e) => e.code === "NON_CONTIGUOUS_CLAIMS",
    );

    const withCancelled = handleApplication(db, {
      ...baseApp,
      case_id: "CLM_CANCEL",
      cutoff_date: "2024.01.01",
      cancelled_claims: [2],
      claims: [
        { claim_no: 1, text: "一种装置。" },
        { claim_no: 3, text: "根据权利要求1所述的装置，还包括底座。" },
      ],
    });
    assert.equal(withCancelled.ok, true);

    // Anti-truncation checks: reject …… / （略） / prose ..., allow math 1, 2, ..., n
    for (const bad of ["此处省略内容……", "部分结构（略）", "包括模块甲以及其余电路..."]) {
      assert.throws(
        () => handleApplication(db, {
          ...baseApp,
          case_id: "TRUNC_BAD",
          cutoff_date: "2024.01.01",
          description: { ...baseApp.description, embodiments: bad },
        }),
        (e) => e.code === "TRUNCATED_APPLICATION_TEXT",
        `should reject truncation marker in: ${bad}`,
      );
    }

    const mathOk = handleApplication(db, {
      ...baseApp,
      case_id: "TRUNC_MATH",
      cutoff_date: "2024.01.01",
      description: { ...baseApp.description, embodiments: "采样向量元素依次为 x1, x2, ..., xn。" },
    });
    assert.equal(mathOk.ok, true);
  });
});

test("3. claim charter & multi-dependent graph: coverage gate, parent_claim_nos[], partially_refuted, and non-.0 non-inventive Set-Cover", () => {
  withTempDb(({ db }) => {
    const caseId = "GRAPH1";
    handleApplication(db, {
      action: "save_application",
      case_id: caseId,
      title: "多项从属测试装置",
      cutoff_date: "2024.01.01",
      claims: [
        { claim_no: 1, text: "一种控制装置，包括传感器；控制器；以及执行机构。" },
        { claim_no: 2, text: "根据权利要求1所述的控制装置，还包括散热翅片。" },
        { claim_no: 3, text: "根据权利要求1或2所述的控制装置，还包括防尘网罩。" },
      ],
      description: { technical_field: "控制", background: "背景", summary: "摘要", drawings: "", embodiments: "实施例正文" },
    });
    handleAnalysis(db, {
      action: "save_analysis",
      case_id: caseId,
      claim_no: 1,
      target_claims: [1, 2, 3],
      technical_field: "控制",
      effect_field: "控制",
      elements: [{ element_no: 1, name: "传感器" }],
    });

    // INCOMPLETE_CLAIM_COVERAGE returns coverage_ratio & missing_snippets
    assert.throws(
      () => handleCharter(db, {
        action: "save_feature_charter",
        case_id: caseId,
        claims: [
          {
            claim_no: 1,
            parent_claim_no: null,
            features: [
              { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种控制装置，", gist: "控制装置" },
              { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括传感器；", gist: "传感器" },
            ],
          },
          {
            claim_no: 2,
            parent_claim_no: 1,
            features: [
              { feature_id: "2.0", is_inventive_point: false, verbatim_text: "根据权利要求1所述的控制装置，", gist: "所述装置" },
              { feature_id: "2.1", is_inventive_point: true, verbatim_text: "还包括散热翅片。", gist: "散热翅片" },
            ],
          },
          {
            claim_no: 3,
            parent_claim_no: 1,
            parent_claim_nos: [1, 2],
            features: [
              { feature_id: "3.0", is_inventive_point: false, verbatim_text: "根据权利要求1或2所述的控制装置，", gist: "所述装置" },
              { feature_id: "3.1", is_inventive_point: true, verbatim_text: "还包括防尘网罩。", gist: "防尘网罩" },
            ],
          },
        ],
      }),
      (e) => {
        if (e.code !== "INVALID_CHARTER") return false;
        const v = e.violations.find((x) => x.rule === "INCOMPLETE_CLAIM_COVERAGE");
        return Boolean(v && typeof v.coverage_ratio === "number" && v.coverage_ratio < 0.9 && v.missing_snippets.length > 0);
      },
    );

    // PARENT_CLAIM_MISMATCH rejects omitting parent 2 on "1或2"
    assert.throws(
      () => handleCharter(db, {
        action: "save_feature_charter",
        case_id: caseId,
        claims: [
          {
            claim_no: 1,
            parent_claim_no: null,
            features: [
              { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种控制装置，", gist: "控制装置" },
              { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括传感器；控制器；", gist: "传感器与控制器" },
              { feature_id: "1.2", is_inventive_point: false, verbatim_text: "以及执行机构。", gist: "执行机构" },
            ],
          },
          {
            claim_no: 2,
            parent_claim_no: 1,
            features: [
              { feature_id: "2.0", is_inventive_point: false, verbatim_text: "根据权利要求1所述的控制装置，", gist: "所述装置" },
              { feature_id: "2.1", is_inventive_point: true, verbatim_text: "还包括散热翅片。", gist: "散热翅片" },
            ],
          },
          {
            claim_no: 3,
            parent_claim_no: 1,
            parent_claim_nos: [1],
            features: [
              { feature_id: "3.0", is_inventive_point: false, verbatim_text: "根据权利要求1或2所述的控制装置，", gist: "所述装置" },
              { feature_id: "3.1", is_inventive_point: true, verbatim_text: "还包括防尘网罩。", gist: "防尘网罩" },
            ],
          },
        ],
      }),
      (e) => e.code === "INVALID_CHARTER" && e.violations.some((v) => v.rule === "PARENT_CLAIM_MISMATCH"),
    );

    // Auto-upgrading scalar parent_claim_no: 1 on "1或2" -> parent_claim_nos: [1, 2]
    handleCharter(db, {
      action: "save_feature_charter",
      case_id: caseId,
      claims: [
        {
          claim_no: 1,
          parent_claim_no: null,
          features: [
            { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种控制装置，", gist: "控制装置" },
            { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括传感器；控制器；", gist: "传感器与控制器" },
            { feature_id: "1.2", is_inventive_point: false, verbatim_text: "以及执行机构。", gist: "执行机构" },
          ],
        },
        {
          claim_no: 2,
          parent_claim_no: 1,
          features: [
            { feature_id: "2.0", is_inventive_point: false, verbatim_text: "根据权利要求1所述的控制装置，", gist: "所述装置" },
            { feature_id: "2.1", is_inventive_point: true, verbatim_text: "还包括散热翅片。", gist: "散热翅片" },
          ],
        },
        {
          claim_no: 3,
          parent_claim_no: 1,
          features: [
            { feature_id: "3.0", is_inventive_point: false, verbatim_text: "根据权利要求1或2所述的控制装置，", gist: "所述装置" },
            { feature_id: "3.1", is_inventive_point: true, verbatim_text: "还包括防尘网罩。", gist: "防尘网罩" },
          ],
        },
      ],
    });
    const feat30 = plainRow(db.prepare("SELECT parent_claim_nos_json FROM claim_features WHERE case_id = ? AND feature_id = '3.0'").get(caseId));
    assert.deepEqual(JSON.parse(feat30.parent_claim_nos_json), [1, 2]);

    handleSearchCoord(db, {
      action: "record_search_round",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      query: 'G05B1/00/IC AND PD < "2024.01.01"',
      session_id: "SG-1",
      total_hits: 20,
    });
    const claimed = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN5001A", title: "D1" }, { pn_id: "CN5002A", title: "D2" }],
    });
    const bid = claimed.reader_batches[0].batch_id;

    // CN5001A discloses 1.0, 1.1, 1.2, 3.1 (missing 2.1) -> claim 3 branch [1,3] closed, [1,2,3] open -> partially_refuted!
    handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      batch_id: bid,
      doc_key: "CN5001A",
      outcome: "valuable",
      doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "控制装置" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "传感器与控制器" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "执行机构" },
        { feature_id: "2.1", status: "not_disclosed" },
        { feature_id: "3.1", status: "disclosed", paragraphs: ["[0004]"], summary: "防尘网罩" },
      ],
    });
    const sumPartial = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.equal(sumPartial.effective_verdict.all_target_claims_refuted, false);
    const c3Partial = sumPartial.effective_verdict.per_claim_verdicts.find((v) => v.claim_no === 3);
    assert.equal(c3Partial.verdict, "partially_refuted");
    assert.equal(sumPartial.d1_combinations[0].all_target_claims_closed, false);

    // Non-.0 is_inventive_point=false feature 1.2 blocks X when missing; disclosing only 1.0 stays A.
    const claimedA = handleReaderCoord(db, {
      action: "claim_documents",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      shard_index: 1,
      candidates: [{ pn_id: "CN5003A", title: "A-only" }],
    });
    const evA = handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      batch_id: claimedA.reader_batches[0].batch_id,
      doc_key: "CN5003A",
      outcome: "valuable",
      doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "控制装置" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "not_disclosed" },
        { feature_id: "2.1", status: "not_disclosed" },
        { feature_id: "3.1", status: "not_disclosed" },
      ],
    });
    assert.equal(evA.verdict_type, "A");

    // Disclosing 2.1 closes all branches of claim 3 -> refuted_by_literature
    handleReaderCoord(db, {
      action: "record_evaluation",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      batch_id: bid,
      doc_key: "CN5002A",
      outcome: "valuable",
      doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "控制装置" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "传感器与控制器" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "执行机构" },
        { feature_id: "2.1", status: "disclosed", paragraphs: ["[0005]"], summary: "散热翅片" },
        { feature_id: "3.1", status: "disclosed", paragraphs: ["[0006]"], summary: "防尘网罩" },
      ],
    });
    const sumFull = handleSummary(db, { action: "get_case_summary", case_id: caseId, claim_no: 1 });
    assert.equal(sumFull.effective_verdict.all_target_claims_refuted, true);
    assert.equal(sumFull.effective_verdict.per_claim_verdicts.find((v) => v.claim_no === 3).verdict, "refuted_by_literature");
  });
});

test("4. recall & telemetry: tiered irrelevant rescue, rebound reopen, sim_val reasons, soft truncation, INCOMPLETE_SHARD_SCAN, novelty, utilization, and query prescriptions", () => {
  withTempDb(({ db }) => {
    const caseId = "RECALL1";
    let clock = 10_000;
    const opts = { nowMs: () => clock };

    handleApplication(db, {
      action: "save_application",
      case_id: caseId,
      title: "召回与遥测测试",
      cutoff_date: "2024.01.01",
      claims: [{ claim_no: 1, text: "一种检测方法，包括激光成像与光谱分析。" }],
      description: { technical_field: "光学检测", background: "背景", summary: "内容", drawings: "", embodiments: "实施例正文" },
    });
    handleAnalysis(db, {
      action: "save_analysis",
      case_id: caseId,
      claim_no: 1,
      technical_field: "光学检测",
      effect_field: "光学检测",
      elements: [
        { element_no: 1, name: "激光成像" },
        { element_no: 2, name: "光谱分析" },
      ],
    });
    handleAnalysis(db, {
      action: "save_keywords",
      case_id: caseId,
      claim_no: 1,
      elements: [
        {
          element_no: 1,
          units: [{ label: "激光", zh: ["激光", "点云", "测距", "雷达", "光束"], en: ["laser", "lidar", "cloud", "imaging", "beam"], en_patterns: ["imag+"], zh_patterns: ["激?光"] }],
        },
        {
          element_no: 2,
          units: [{ label: "光谱", zh: ["光谱", "波段", "吸收", "谱线", "衍射"], en: ["spectrum", "band", "absorb", "spectral", "diffraction"], en_patterns: ["spectr+"] }],
        },
      ],
    });
    handleCharter(db, {
      action: "save_feature_charter",
      case_id: caseId,
      claims: [{
        claim_no: 1,
        parent_claim_no: null,
        features: [
          { feature_id: "1.0", is_inventive_point: false, verbatim_text: "一种检测方法，", gist: "检测方法" },
          { feature_id: "1.1", is_inventive_point: true, verbatim_text: "包括激光成像", gist: "激光成像" },
          { feature_id: "1.2", is_inventive_point: true, verbatim_text: "与光谱分析。", gist: "光谱分析" },
        ],
      }],
    });

    // Soft truncation 400..800 vs >800 narrow_query
    const p450 = computeShardPlan(450);
    assert.equal(p450.recommended_action, "dispatch_readers_truncated");
    assert.equal(p450.truncated_top_400, true);
    assert.deepEqual(p450.shards, [{ shard_index: 1, pages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }]);
    assert.equal(computeShardPlan(801).recommended_action, "narrow_query");

    // Round 1 CNTXT = 500 hits (soft truncated)
    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1,
      level: "L1", strategy_group: "G1", query: 'G01N21/00/IC/LOW AND (激光)/BA AND PD < "2024.01.01"', session_id: "SR-1", total_hits: 500,
    });
    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "DWPI", round: 1,
      level: "L1", strategy_group: "G1", query: 'G01N21/00/IC AND laser/BI AND PD < "2024.01.01"', session_id: "SD-1", total_hits: 30,
    });

    // INCOMPLETE_SHARD_SCAN blocks 0 reads + <50% page coverage + empty reason, passes with concrete reason & emits scan_warnings
    assert.throws(
      () => handleReaderCoord(db, {
        action: "finish_shard", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
        slice_status: "exhausted", pages_read: [1],
      }, opts),
      (e) => e.code === "INCOMPLETE_SHARD_SCAN",
    );
    const finWarn = handleReaderCoord(db, {
      action: "finish_shard", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      slice_status: "exhausted", pages_read: [1], reason: "前1页均明显为农机领域与光学检测无关",
    }, opts);
    assert.ok(Array.isArray(finWarn.scan_warnings) && finWarn.scan_warnings.length >= 1);

    // DWPI marks irrelevant; CNTXT rescues via abstract_only_tier
    const dwClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN6001A", title: "DWPI abs", sim_val: 60 }],
    }, opts);
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      batch_id: dwClaim.reader_batches[0].batch_id, doc_key: "CN6001A", outcome: "irrelevant", sim_val: 60, reason: "短理由可放行",
    }, opts);

    // Start Round 2 CNTXT (0 hits) -> test query_adjustment_prescriptions & knowledge_utilization
    const r2Zero = handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 2,
      level: "L1", strategy_group: "G1", query: '((激光 =1W 成像)/TI AND (A)/TI AND (B)/TI AND (C)/TI) NOT 杂散 AND PD < "2024.01.01"', session_id: "SR-2", total_hits: 0,
    });
    assert.equal(r2Zero.query_adjustment_prescriptions.trigger, "zero_hits");
    assert.ok(r2Zero.query_adjustment_prescriptions.prescriptions.length >= 2);
    const r2Ctx = handleSearchCoord(db, {
      action: "get_search_context", case_id: caseId, claim_no: 1, database: "CNTXT",
    });
    assert.ok(r2Ctx.knowledge_utilization.unused_elements.some((e) => e.element_no === 2));
    assert.ok(r2Ctx.knowledge_utilization.unused_search_patterns.length >= 1);

    // Round 3 CNTXT (high hits = 900 -> prescriptions trigger="high_hits")
    const r3High = handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 3,
      level: "L2", strategy_group: "G2", query: 'G01N21/00/IC/LOW AND (激光)/BA AND PD < "2024.01.01"', session_id: "SR-3", total_hits: 900,
    });
    assert.equal(r3High.query_adjustment_prescriptions.trigger, "high_hits");

    // Round 4 CNTXT actionable: rescue CN6001A + test high-sim_val irrelevant validation (0.85 and 85!)
    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 4,
      level: "L2", strategy_group: "G2", query: 'G01N21/00/IC AND (激光)/BA AND PD < "2024.01.01"', session_id: "SR-4", total_hits: 40,
    });
    const cnRescue = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 4, shard_index: 1,
      candidates: [
        { pn_id: "CN6001A", title: "DWPI abs rescued", sim_val: 60 },
        { pn_id: "CN6002A", title: "High sim 85", sim_val: 85 },
        { pn_id: "CN6003A", title: "High sim 0.85", sim_val: 0.85 },
        { pn_id: "CN6004A", title: "Candidate X", sim_val: 90 },
        { pn_id: "CN6005A", title: "Overlap 1", sim_val: 50 },
        { pn_id: "CN6006A", title: "Overlap 2", sim_val: 50 },
      ],
    }, opts);
    assert.equal(cnRescue.results[0].decision, "CLAIMED");
    assert.equal(cnRescue.results[0].rescued_from_irrelevant, true);
    assert.equal(cnRescue.results[0].rescue_reason, "abstract_only_tier");

    const b1 = cnRescue.results.find((r) => r.pn_id === "CN6002A").batch_id;
    const b2 = cnRescue.results.find((r) => r.pn_id === "CN6003A").batch_id;
    const bX = cnRescue.results.find((r) => r.pn_id === "CN6004A").batch_id;

    // Short/placeholder reasons fail for BOTH 85 and 0.85
    for (const [docKey, batchId, sim] of [["CN6002A", b1, 85], ["CN6003A", b2, 0.85]]) {
      assert.throws(
        () => handleReaderCoord(db, {
          action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 4, shard_index: 1,
          batch_id: batchId, doc_key: docKey, outcome: "irrelevant", sim_val: sim, reason: "无关",
        }, opts),
        (e) => e.code === "INSUFFICIENT_IRRELEVANT_REASON",
      );
      handleReaderCoord(db, {
        action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 4, shard_index: 1,
        batch_id: batchId, doc_key: docKey, outcome: "irrelevant", sim_val: sim,
        reason: "该文献属于农作物灌溉领域，完全不涉及激光成像或光谱分析机理。",
      }, opts);
    }

    // Evaluate CN6004A as X -> disqualify via arbiter -> triggers arbiter_rebound rescuing CN6002A (before cutoff)
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 4, shard_index: 1,
      batch_id: bX, doc_key: "CN6004A", outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "检测方法" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "激光成像" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0003]"], summary: "光谱分析" },
      ],
    }, opts);
    for (const r of cnRescue.results.filter((x) => ["CN6001A", "CN6005A", "CN6006A"].includes(x.pn_id))) {
      handleReaderCoord(db, {
        action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 4, shard_index: 1,
        batch_id: r.batch_id, doc_key: r.doc_key, outcome: "irrelevant", sim_val: 50, reason: "无关领域排除",
      }, opts);
    }
    handleReaderCoord(db, {
      action: "finish_shard", case_id: caseId, claim_no: 1, database: "CNTXT", round: 4, shard_index: 1,
      slice_status: "exhausted", pages_read: [1, 2],
    }, opts);

    // Round 5 CNTXT re-claims all 5 already-seen irrelevant docs -> novelty_ratio = 0, high_overlap_warning = true
    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 5,
      level: "L2", strategy_group: "G2", query: 'G01N21/00/IC AND (激光)/BA AND PD < "2024.01.01"', session_id: "SR-5", total_hits: 40,
    });
    handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 5, shard_index: 1,
      candidates: ["CN6001A", "CN6002A", "CN6003A", "CN6005A", "CN6006A"].map((pn) => ({ pn_id: pn })),
    }, opts);
    handleReaderCoord(db, {
      action: "finish_shard", case_id: caseId, claim_no: 1, database: "CNTXT", round: 5, shard_index: 1,
      slice_status: "exhausted", pages_read: [1, 2],
    }, opts);
    const r5Sum = handleSearchCoord(db, {
      action: "get_round_summary", case_id: caseId, claim_no: 1, database: "CNTXT", round: 5,
    });
    assert.equal(r5Sum.round_novelty.novelty_ratio, 0);
    assert.equal(r5Sum.round_novelty.high_overlap_warning, true);
    assert.match(r5Sum.adaptive_feedback.recommended_next_pivots.join("\n"), /HIGH_OVERLAP_WITH_PRIOR_ROUNDS/);

    // Advance clock and disqualify CN6004A so arbiter rebound opens
    clock = 20_000;
    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    const xPack = prep.packs[0];
    handleArbiter(db, { action: "get_arbitration_brief", case_id: caseId, claim_no: 1, pack_id: xPack.pack_id });
    const disqPayload = {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: xPack.pack_id, phase: 1,
      final_verdict: "disqualified", confidence_score: 90, disqualification_code: "wrong_field_d1",
      rebound_search_direction: "转向光谱分析相关分类号补充检索",
      distinguishing_features: ["1.2"],
      verified_features: [
        { doc_key: "CN6004A", feature_id: "1.0", status: "not_disclosed", rejection_note: "已核实[0001]并非光学检测方法" },
        { doc_key: "CN6004A", feature_id: "1.1", status: "not_disclosed", rejection_note: "已核实[0001][0002][0003]全文未记载激光成像步骤" },
        { doc_key: "CN6004A", feature_id: "1.2", status: "not_disclosed", rejection_note: "已核实[0003]未记载光谱分析" },
      ],
    };
    const disq1 = handleArbiter(db, disqPayload);
    if (disq1.status === "recheck_required") {
      handleArbiter(db, { ...disqPayload, phase: 2 });
    }
    // Pin pack timestamps to mock clock=20_000 (later than CN6002A updated_at=10_000, earlier than re-eval at 30_000)
    db.prepare("UPDATE arbitration_packs SET created_at = ?, updated_at = ? WHERE case_id = ?").run(clock, clock, caseId);
    const arbSum = handleArbiterCoord(db, { action: "get_arbitration_summary", case_id: caseId, claim_no: 1 });
    assert.equal(arbSum.all_disqualified, true);

    // Round 6 rescues CN6002A (sim_val=85, updated_at=10_000 < reboundCutoff=20_000)
    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 6,
      level: "L3", strategy_group: "G3", query: 'G01N21/00/IC AND (光谱)/BA AND PD < "2024.01.01"', session_id: "SR-6", total_hits: 30,
    });
    const reboundClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 6, shard_index: 1,
      candidates: [{ pn_id: "CN6002A", sim_val: 85 }],
    }, opts);
    assert.equal(reboundClaim.results[0].decision, "CLAIMED");
    assert.equal(reboundClaim.results[0].rescued_from_irrelevant, true);
    assert.equal(reboundClaim.results[0].rescue_reason, "arbiter_rebound");

    // Re-marking CN6002A irrelevant AFTER rebound cutoff (clock=30_000) prevents re-rescue
    clock = 30_000;
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 6, shard_index: 1,
      batch_id: reboundClaim.results[0].batch_id, doc_key: "CN6002A", outcome: "irrelevant", sim_val: 85,
      reason: "二次全文复核确认确实为农机灌溉控制，与光学检测无关。",
    }, opts);
    handleReaderCoord(db, {
      action: "finish_shard", case_id: caseId, claim_no: 1, database: "CNTXT", round: 6, shard_index: 1,
      slice_status: "exhausted", pages_read: [1],
    }, opts);
    handleSearchCoord(db, {
      action: "record_search_round", case_id: caseId, claim_no: 1, database: "CNTXT", round: 7,
      level: "L3", strategy_group: "G5", query: '(光谱)/BA AND PD < "2024.01.01"', session_id: "SR-7", total_hits: 20,
    });
    const noReRescue = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 7, shard_index: 1,
      candidates: [{ pn_id: "CN6002A", sim_val: 85 }],
    }, opts);
    assert.equal(noReRescue.results[0].decision, "SKIP_IRRELEVANT");
  });
});

test("5. doc_profile enforcement, v6->v7 unknown=0 migration, DB precedence, cross-DB conflict recheck, reserveExplicitEvidenceSlot, and ck_reassessment clearing", () => {
  // Pure precedence checks
  assert.ok(compareDatabasePrecedence("CNTXT", "DWPI", "CN100A") > 0);
  assert.ok(compareDatabasePrecedence("ENTXT", "ENTXTC", "US100A1") > 0);
  assert.ok(compareDatabasePrecedence("ENTXT", "CNTXT", "US100A1") > 0);
  assert.ok(compareDatabasePrecedence("CNTXT", "ENTXT", "CN100A") > 0);

  // Legacy v6 -> v7 migrated DB with 'unknown' doc_profile scores 0 (not +28)
  const migDir = mkdtempSync(join(tmpdir(), "pw-v6-v7-"));
  try {
    const migPath = join(migDir, "v6.sqlite");
    const v6 = new DatabaseSync(migPath);
    v6.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '6');
      CREATE TABLE cases (
        case_id TEXT PRIMARY KEY, title TEXT NOT NULL, raw_title TEXT NOT NULL,
        application_number TEXT NOT NULL DEFAULT '', cutoff_date TEXT NOT NULL DEFAULT '',
        raw_date TEXT NOT NULL DEFAULT '', applicant TEXT NOT NULL DEFAULT '',
        inventor TEXT NOT NULL DEFAULT '', agency TEXT NOT NULL DEFAULT '',
        abstract TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'completed',
        missing_json TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE claim_features (
        case_id TEXT NOT NULL, feature_id TEXT NOT NULL, claim_no INTEGER NOT NULL,
        parent_claim_no INTEGER, feature_order INTEGER NOT NULL,
        is_inventive_point INTEGER NOT NULL DEFAULT 0, verbatim_text TEXT NOT NULL,
        gist TEXT NOT NULL DEFAULT '', semantic_spec_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (case_id, feature_id)
      );
      CREATE TABLE patent_documents (
        case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, doc_key TEXT NOT NULL,
        primary_pn TEXT NOT NULL, raw_pn_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'evaluated', owner_database TEXT NOT NULL DEFAULT '',
        field_proximity TEXT NOT NULL DEFAULT 'unknown', problem_alignment TEXT NOT NULL DEFAULT 'unknown',
        d1_fitness TEXT NOT NULL DEFAULT 'unknown', combination_barriers TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (case_id, claim_no, doc_key)
      );
      CREATE TABLE feature_evaluations (
        case_id TEXT NOT NULL, claim_no INTEGER NOT NULL, doc_key TEXT NOT NULL,
        database TEXT NOT NULL, feature_id TEXT NOT NULL, status TEXT NOT NULL,
        disclosure_mode TEXT NOT NULL DEFAULT '', paragraphs_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL DEFAULT '', equivalence_note TEXT NOT NULL DEFAULT '',
        common_knowledge TEXT NOT NULL DEFAULT '', gap_note TEXT NOT NULL DEFAULT '',
        round INTEGER NOT NULL DEFAULT 0, shard_index INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (case_id, claim_no, doc_key, database, feature_id)
      );
      INSERT INTO patent_documents (case_id, claim_no, doc_key, primary_pn, field_proximity, problem_alignment, d1_fitness, created_at, updated_at)
      VALUES ('LEGACY', 1, 'D_UNK', 'CN1A', 'unknown', 'unknown', 'unknown', 1, 1);
    `);
    v6.close();

    const db7 = openDatabase(migPath);
    try {
      assert.equal(SCHEMA_VERSION, 7);
      const row = plainRow(db7.prepare("SELECT field_proximity, problem_alignment, d1_fitness FROM patent_documents WHERE doc_key = 'D_UNK'").get());
      assert.equal(computeDocProfileScore(row), 0);
    } finally {
      db7.close();
    }
  } finally {
    rmSync(migDir, { recursive: true, force: true });
  }

  // reserveExplicitEvidenceSlot unit check
  const reserved = selectArbitrationPacks({
    xDocuments: [],
    d1Combinations: [
      {
        d1: { doc_key: "SUB_1", display_pn: "CN1A", explicit_count: 0, substantive_count: 3, doc_profile: STRONG_PROFILE },
        supplemental_docs: [{ doc_key: "SUB_2", display_pn: "CN2A", explicit_count: 0, substantive_count: 2, doc_profile: STRONG_PROFILE }],
        all_target_claims_closed: true,
        per_claim_coverage: [{ claim_no: 1, status: "refuted_by_literature" }],
      },
      {
        d1: { doc_key: "SUB_3", display_pn: "CN3A", explicit_count: 0, substantive_count: 2, doc_profile: STRONG_PROFILE },
        supplemental_docs: [{ doc_key: "SUB_4", display_pn: "CN4A", explicit_count: 0, substantive_count: 2, doc_profile: STRONG_PROFILE }],
        all_target_claims_closed: true,
        per_claim_coverage: [{ claim_no: 1, status: "refuted_by_literature" }],
      },
      {
        d1: { doc_key: "EXP_1", display_pn: "CN5A", explicit_count: 4, substantive_count: 0, doc_profile: { field_proximity: "adjacent", problem_alignment: "related", d1_fitness: "moderate" } },
        supplemental_docs: [{ doc_key: "EXP_2", display_pn: "CN6A", explicit_count: 2, substantive_count: 0, doc_profile: STRONG_PROFILE }],
        all_target_claims_closed: true,
        per_claim_coverage: [{ claim_no: 1, status: "refuted_by_literature" }],
      },
    ],
    maxPacks: 2,
  });
  assert.equal(reserved.length, 2);
  assert.ok(reserved.some((p) => p.candidate_doc_keys.includes("EXP_1")), "expected explicit-rich adjacent-field package to reserve slot 2");

  withTempDb(({ db }) => {
    const caseId = "GRND1";
    seedGroundingCase(db, caseId);

    // MISSING_DOC_PROFILE & INCOMPLETE_DOC_PROFILE
    const c = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN8001A", title: "Precedence doc" }],
    });
    const bid = c.reader_batches[0].batch_id;
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI", batch_id: bid, doc_key: "CN8001A",
        outcome: "valuable",
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "s" },
          { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "s" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }),
      (e) => e.code === "INVALID_EVALUATION" && e.violations.some((v) => v.rule === "MISSING_DOC_PROFILE"),
    );
    assert.throws(
      () => handleReaderCoord(db, {
        action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI", batch_id: bid, doc_key: "CN8001A",
        outcome: "valuable",
        doc_profile: { field_proximity: "same", problem_alignment: "unknown", d1_fitness: "strong" },
        evaluations: [
          { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "s" },
          { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "s" },
          { feature_id: "1.2", status: "not_disclosed" },
        ],
      }),
      (e) => e.code === "INVALID_EVALUATION" && e.violations.some((v) => v.rule === "INCOMPLETE_DOC_PROFILE"),
    );

    // Evaluate first in DWPI (moderate), then promote in CNTXT (strong) on CN8001A -> upgrades evaluated_database & doc_profile
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI", batch_id: bid, doc_key: "CN8001A",
      outcome: "valuable",
      doc_profile: { field_proximity: "adjacent", problem_alignment: "related", d1_fitness: "moderate" },
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "cup" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "vacuum" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1, doc_key: "CN8001A",
      outcome: "valuable",
      doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "杯体" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0012]"], summary: "真空夹层" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], summary: "导热平衡阀" },
      ],
    });
    const promoted = plainRow(db.prepare("SELECT evaluated_database, field_proximity, d1_fitness, verdict_type FROM patent_documents WHERE case_id = ? AND doc_key = 'CN8001A'").get(caseId));
    assert.deepEqual(promoted, { evaluated_database: "CNTXT", field_proximity: "same", d1_fitness: "strong", verdict_type: "X" });

    // Cross-DB conflict coordinates ([0002] vs [0012] on 1.1; status conflict on 1.2) surface in zero-spoiler recheck_prompts
    const recheck = computeBlindRecheckPrompts({
      db,
      caseId,
      claimNo: 1,
      candidateDocKeys: ["CN8001A"],
      verifiedFeatures: [{ doc_key: "CN8001A", feature_id: "1.1", status: "disclosed", paragraphs: ["[0012]"], evidence_quote_summary: "已看[0012]" }],
      activeFeatureIdSet: new Set(["1.0", "1.1", "1.2"]),
      docDisplayPnMap: new Map([["CN8001A", "CN8001A"]]),
    });
    const recheck11 = recheck.find((r) => r.feature_id === "1.1");
    assert.ok(recheck11);
    assert.deepEqual(recheck11.check_paragraphs, ["[0002]"]);

    // ck_reassessment.needed clears to false once qualified winning_verdict has all_target_claims_refuted === true
    const cY = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN8002A", title: "Partial Y doc" }],
    });
    // Temporarily downgrade CN8001A to Y so needs_ck_reassessment starts true
    db.prepare("UPDATE patent_documents SET verdict_type = 'Y' WHERE case_id = ? AND doc_key = 'CN8001A'").run(caseId);
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", batch_id: cY.reader_batches[0].batch_id, doc_key: "CN8002A",
      outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "保温杯" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0002]"], summary: "真空" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    });
    // Also mark feature 1.2 not_disclosed on CN8001A in CNTXT so literature leaves 1.2 unclosed -> needed === true
    db.prepare("UPDATE feature_evaluations SET status = 'not_disclosed', paragraphs_json = '[]', summary = '' WHERE case_id = ? AND doc_key = 'CN8001A' AND feature_id = '1.2'").run(caseId);
    const beforeArbStatus = handleSummary(db, { action: "get_workflow_status", case_id: caseId, claim_no: 1 });
    assert.equal(beforeArbStatus.stages.ck_reassessment.needed, true);

    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1, max_packs: 1 });
    assert.equal(prep.packs.length, 1);
    const packId = prep.packs[0].pack_id;
    handleArbiter(db, { action: "get_arbitration_brief", case_id: caseId, claim_no: 1, pack_id: packId });
    const submitted = handleArbiter(db, {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: packId, phase: 1,
      final_verdict: "qualified_x", confidence_score: 95,
      confirmed_d1_doc_key: "CN8001A", confirmed_supp_doc_keys: [],
      d1_qualification_note: "全文独立核实该文献单独公开权利要求全部特征",
      distinguishing_features: [],
      verified_features: [
        { doc_key: "CN8001A", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "双层保温杯" },
        { doc_key: "CN8001A", feature_id: "1.1", status: "disclosed", paragraphs: ["[0012]"], evidence_quote_summary: "真空夹层壳体" },
        { doc_key: "CN8001A", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "导热平衡阀" },
      ],
    });
    const finalSubmitted = submitted.status === "recheck_required"
      ? handleArbiter(db, {
        action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: packId, phase: 2,
        final_verdict: "qualified_x", confidence_score: 95,
        confirmed_d1_doc_key: "CN8001A", confirmed_supp_doc_keys: [],
        d1_qualification_note: "全文独立核实该文献单独公开权利要求全部特征",
        distinguishing_features: [],
        verified_features: [
          { doc_key: "CN8001A", feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], evidence_quote_summary: "双层保温杯" },
          { doc_key: "CN8001A", feature_id: "1.1", status: "disclosed", paragraphs: ["[0012]"], evidence_quote_summary: "真空夹层壳体，已复核[0002]" },
          { doc_key: "CN8001A", feature_id: "1.2", status: "disclosed", paragraphs: ["[0015]"], evidence_quote_summary: "导热平衡阀" },
        ],
      })
      : submitted;
    assert.equal(finalSubmitted.all_target_claims_refuted, true);
    const afterArbStatus = handleSummary(db, { action: "get_workflow_status", case_id: caseId, claim_no: 1 });
    assert.equal(afterArbStatus.stages.ck_reassessment.needed, false);
  });
});

test("6. grounding regressions: uncached all-not_disclosed doc skips FULL_TEXT_NOT_FETCHED, heading-only suppresses duplicate quote error, and multi-para range catches cross-doc quote", () => {
  const docA = {
    members: ["CN1001A"],
    pn_id: "CN1001A",
    title: "DocA",
    max_paragraph: 3,
    heading_paragraphs: ["0001"],
    paragraphs: {
      "0002": "本发明提供一种双层隔热保温杯，采用双层不锈钢壳体结构。",
      "0003": "壳体夹层抽真空至低压以降低热传导。",
    },
  };
  const docB = {
    members: ["CN2002A"],
    pn_id: "CN2002A",
    title: "DocB",
    max_paragraph: 87,
    heading_paragraphs: ["0001"],
    paragraphs: {
      "0002": "杯盖内部装配硅胶弹性导热平衡阀片以释放高压蒸汽。",
      "0087": "泄压通道沿轴向贯穿杯盖内腔并连通密封环。",
    },
  };
  const bothStore = createMemoryGroundingStore([docA, docB]);

  // Fix 3a: Heading-only [0001] with non-empty quote yields ONLY CITATION_POINTS_TO_HEADING
  const headingRes = verifyGroundedCitations({
    docMembers: ["CN1001A"],
    docLabel: "CN1001A",
    entries: [{ feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], quote: "技术领域", summary: "标题段" }],
    siblingDocs: [{ doc_key: "CN2002A", display_pn: "CN2002A", members: ["CN2002A"] }],
    groundingStore: bothStore,
  });
  assert.deepEqual(headingRes.violations.map((v) => v.rule), ["CITATION_POINTS_TO_HEADING"]);

  // Fix 3b: 2-paragraph range [0002]-[0003] on DocA with verbatim quote from DocB [0087] -> CROSS_DOC_CITATION_MISMATCH
  const rangeRes = verifyGroundedCitations({
    docMembers: ["CN1001A"],
    docLabel: "CN1001A",
    entries: [{
      feature_id: "1.1",
      status: "disclosed",
      paragraphs: ["[0002]-[0003]"],
      quote: "泄压通道沿轴向贯穿杯盖内腔并连通密封环",
      summary: "泄压通道",
    }],
    siblingDocs: [{ doc_key: "CN2002A", display_pn: "CN2002A", members: ["CN2002A"] }],
    groundingStore: bothStore,
  });
  assert.deepEqual(rangeRes.violations.map((v) => v.rule), ["CROSS_DOC_CITATION_MISMATCH"]);

  // Fix 2: 2-doc arbitration pack where DocA is cached & disclosed and DocB is uncached & all not_disclosed
  withTempDb(({ db }) => {
    const caseId = "GRND_FIX2";
    seedGroundingCase(db, caseId);
    const claim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN1001A", title: "DocA" }, { pn_id: "CN2002A", title: "DocB" }],
    });
    const bid = claim.reader_batches[0].batch_id;
    const onlyDocAStore = createMemoryGroundingStore([docA]);

    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", batch_id: bid, doc_key: "CN1001A",
      outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], summary: "双层隔热保温杯" },
        { feature_id: "1.1", status: "disclosed", paragraphs: ["[0003]"], summary: "真空夹层壳体" },
        { feature_id: "1.2", status: "not_disclosed" },
      ],
    }, { groundingStore: onlyDocAStore });
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "CNTXT", batch_id: bid, doc_key: "CN2002A",
      outcome: "valuable", doc_profile: STRONG_PROFILE,
      evaluations: [
        { feature_id: "1.0", status: "not_disclosed" },
        { feature_id: "1.1", status: "not_disclosed" },
        { feature_id: "1.2", status: "disclosed", paragraphs: ["[0002]"], summary: "导热平衡阀" },
      ],
    }, { groundingStore: createMemoryGroundingStore([]) });

    const prep = handleArbiterCoord(db, { action: "prepare_arbitration_packs", case_id: caseId, claim_no: 1 });
    const yPack = prep.packs.find((p) => p.pack_type === "y_combo");
    assert.ok(yPack);
    handleArbiter(db, { action: "get_arbitration_brief", case_id: caseId, claim_no: 1, pack_id: yPack.pack_id });

    // Citing [0002] as disclosed on uncached DocB still fails FULL_TEXT_NOT_FETCHED
    assert.throws(
      () => handleArbiter(db, {
        action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: yPack.pack_id, phase: 1,
        final_verdict: "qualified_y", confidence_score: 80,
        confirmed_d1_doc_key: "CN1001A", confirmed_supp_doc_keys: ["CN2002A"],
        d1_qualification_note: "同领域保温杯结构最接近",
        distinguishing_features: ["1.2"],
        objective_technical_problem: "避免负压导致杯盖难以拧开",
        combination_motivation: "在保温杯杯盖内装配平衡阀以解决开启困难问题",
        compatibility_and_teaching_away: "无反向教导，机械装配接口完全兼容",
        unexpected_effect_assessment: "未产生预料不到的技术效果",
        verified_features: [
          { doc_key: "CN1001A", feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "保温杯" },
          { doc_key: "CN1001A", feature_id: "1.1", status: "disclosed", paragraphs: ["[0003]"], evidence_quote_summary: "真空夹层" },
          { doc_key: "CN2002A", feature_id: "1.2", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "平衡阀" },
        ],
      }, { groundingStore: onlyDocAStore }),
      (e) => e.code === "INVALID_ARBITRATION" && e.violations.some((v) => v.rule === "FULL_TEXT_NOT_FETCHED"),
    );

    // DocB all not_disclosed ("全文不可用") skips FULL_TEXT_NOT_FETCHED
    const disqPayload = {
      action: "submit_arbitration", case_id: caseId, claim_no: 1, pack_id: yPack.pack_id, phase: 1,
      final_verdict: "disqualified", confidence_score: 80,
      disqualification_code: "unbridgeable_feature_gap",
      rebound_search_direction: "重新检索带有平衡阀结构的杯盖文献",
      distinguishing_features: ["1.2"],
      verified_features: [
        { doc_key: "CN1001A", feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], evidence_quote_summary: "双层隔热保温杯" },
        { doc_key: "CN1001A", feature_id: "1.1", status: "disclosed", paragraphs: ["[0003]"], evidence_quote_summary: "真空夹层壳体" },
        { doc_key: "CN2002A", feature_id: "1.2", status: "not_disclosed", rejection_note: "全文不可用" },
      ],
    };
    const submitted = handleArbiter(db, disqPayload, { groundingStore: onlyDocAStore });
    assert.ok(submitted.ok === true);
  });
});

test("7. priority-scan scope, dependent-claim preamble anchoring, supplemental evidence hardness, pattern utilization, and expired-lease irrelevant symmetry", () => {
  // Fix 4: background prior-art priority date does NOT trigger via import_application_file; header DOES
  withTempDb(({ dir, db }) => {
    const okTxt = join(dir, "bg-prior-art.txt");
    writeFileSync(okTxt, [
      "发明名称：背景引用现有技术优先权测试",
      "申请日：2024.06.01",
      "摘要",
      "一种测试装置。",
      "权利要求书",
      "1. 一种测试装置，包括壳体。",
      "背景技术",
      "现有技术CN109876543A优先权日为2018.01.01，但结构不同。",
      "具体实施方式",
      "壳体采用铝合金。",
    ].join("\n"), "utf8");
    const okImp = handleApplication(db, { action: "import_application_file", case_id: "PRI_BG_IMP", file_path: okTxt });
    assert.equal(okImp.ok, true);

    const badTxt = join(dir, "header-priority.txt");
    writeFileSync(badTxt, [
      "发明名称：著录项优先权遗漏测试",
      "申请日：2024.06.01",
      "优先权要求：2022.05.01",
      "摘要",
      "一种测试装置。",
      "权利要求书",
      "1. 一种测试装置，包括壳体。",
      "具体实施方式",
      "壳体采用铝合金。",
    ].join("\n"), "utf8");
    assert.throws(
      () => handleApplication(db, {
        action: "import_application_file", case_id: "PRI_HDR_IMP", file_path: badTxt,
        filing_date: "2024.06.01", priority_dates: [], cutoff_date: "2024.06.01",
      }),
      (e) => e.code === "UNEXTRACTED_EARLIER_PRIORITY_DATE",
    );

    const badXml = join(dir, "header-priority.xml");
    writeFileSync(badXml, `<?xml version="1.0" encoding="UTF-8"?>
      <cn-patent-document>
        <invention-title>XML著录优先权测试</invention-title>
        <application-reference><date>20240601</date></application-reference>
        <priority-claim><p>优先权日：2022.04.01</p></priority-claim>
        <abstract><p>摘要。</p></abstract>
        <claims><claim num="1"><claim-text>一种XML装置。</claim-text></claim></claims>
        <description><background-art><p>现有技术CN109876543A优先权日为2018.01.01。</p></background-art></description>
      </cn-patent-document>`, "utf8");
    assert.throws(
      () => handleApplication(db, {
        action: "import_application_file", case_id: "PRI_XML_IMP", file_path: badXml,
        filing_date: "2024.06.01", priority_dates: [], cutoff_date: "2024.06.01",
      }),
      (e) => e.code === "UNEXTRACTED_EARLIER_PRIORITY_DATE",
    );
  });

  // Fix 5: parseParentClaimRefs & validateFeatureCharter preamble anchoring
  const zhDevice = "10. 一种电子设备，包括处理器和存储器，用于执行权利要求1至4任一项所述的方法。";
  const enMedium = "11. A computer-readable medium storing instructions for executing the method of claims 1 to 4.";
  assert.deepEqual(parseParentClaimRefs(zhDevice, 10), []);
  assert.deepEqual(parseParentClaimRefs(enMedium, 11), []);
  assert.deepEqual(parseParentClaimRefs("5. 如权利要求1至4任一项所述的装置，其特征在于包括底座。", 5), [1, 2, 3, 4]);
  assert.deepEqual(parseParentClaimRefs("6. 根据权利要求1或权利要求2所述的方法，其特征在于包括校准。", 6), [1, 2]);
  assert.deepEqual(parseParentClaimRefs("4. The method according to any one of claims 1 to 3, wherein the valve is silicone.", 4), [1, 2, 3]);

  const charterRows = validateFeatureCharter({
    claims: [
      { claim_no: 1, claim_text: "1. 一种方法，包括采集信号。" },
      { claim_no: 10, claim_text: zhDevice },
      { claim_no: 11, claim_text: enMedium },
    ],
    submittedClaims: [
      { claim_no: 1, parent_claim_no: null, features: [{ feature_id: "1.0", is_inventive_point: true, verbatim_text: "一种方法，包括采集信号。", gist: "采集信号" }] },
      { claim_no: 10, parent_claim_no: null, features: [{ feature_id: "10.0", is_inventive_point: true, verbatim_text: "一种电子设备，包括处理器和存储器，用于执行权利要求1至4任一项所述的方法。", gist: "电子设备" }] },
      { claim_no: 11, parent_claim_no: null, features: [{ feature_id: "11.0", is_inventive_point: true, verbatim_text: "A computer-readable medium storing instructions for executing the method of claims 1 to 4.", gist: "存储介质" }] },
    ],
  });
  assert.equal(charterRows.find((r) => r.feature_id === "10.0").parent_claim_no, null);
  assert.equal(charterRows.find((r) => r.feature_id === "11.0").parent_claim_no, null);

  // Fix 6: supplemental_docs exposes explicit_count & substantive_count for selectArbitrationPacks slot reservation
  const targetFeatures = [
    { feature_id: "1.1", is_inventive_point: 1, claim_no: 1, parent_claim_no: null },
    { feature_id: "1.2", is_inventive_point: 1, claim_no: 1, parent_claim_no: null },
  ];
  const d1 = { doc_key: "D1", display_pn: "CN1A", verdict_type: "Y", primary_database: "CNTXT", disclosed_feature_ids: ["1.1"], explicit_count: 0, substantive_count: 1, ...STRONG_PROFILE };
  const d2Sub = { doc_key: "D2_SUB", display_pn: "CN2A", verdict_type: "Y", primary_database: "CNTXT", disclosed_feature_ids: ["1.2"], explicit_count: 0, substantive_count: 3, ...STRONG_PROFILE };
  const d2Exp = { doc_key: "D2_EXP", display_pn: "CN3A", verdict_type: "Y", primary_database: "CNTXT", disclosed_feature_ids: ["1.2"], explicit_count: 3, substantive_count: 0, ...STRONG_PROFILE };
  const pkgSub = solveD1AnchoredCombinations({
    targetFeatures, evaluationFeatures: targetFeatures, primaryFeatureIds: new Set(["1.1", "1.2"]), primaryClaimNo: 1,
    targetClaims: [1], perClaimFeatures: new Map([[1, targetFeatures]]), evaluatedDocs: [d1, d2Sub], maxD1Candidates: 2,
  }).find((p) => p.d1.doc_key === "D1");
  const pkgExp = solveD1AnchoredCombinations({
    targetFeatures, evaluationFeatures: targetFeatures, primaryFeatureIds: new Set(["1.1", "1.2"]), primaryClaimNo: 1,
    targetClaims: [1], perClaimFeatures: new Map([[1, targetFeatures]]), evaluatedDocs: [d1, d2Exp], maxD1Candidates: 2,
  }).find((p) => p.d1.doc_key === "D1");
  assert.equal(pkgSub.supplemental_docs[0].explicit_count, 0);
  assert.equal(pkgSub.supplemental_docs[0].substantive_count, 3);
  assert.equal(pkgExp.supplemental_docs[0].explicit_count, 3);
  assert.equal(pkgExp.supplemental_docs[0].substantive_count, 0);
  const pickedPacks = selectArbitrationPacks({
    xDocuments: [],
    d1Combinations: [pkgSub, pkgExp],
    maxPacks: 2,
  });
  assert.equal(pickedPacks.length, 2);
  assert.ok(pickedPacks.some((p) => p.candidate_doc_keys.includes("D2_EXP")));

  // Fix 7: search_patterns match counts toward element coverage
  const util = computeKnowledgeUtilization({
    elements: [{
      element_no: 1,
      name: "振动机构",
      priority: "core",
      keywords_en: ["vibrate"],
      search_patterns: [{ label: "vibrate", en_patterns: ["vibrat+"] }],
    }],
    rounds: [{ query: 'vibrat+/BI AND PD < "2024.01.01"' }],
    isChineseDb: false,
  });
  assert.deepEqual(util.unused_elements, []);
  assert.equal(util.element_coverage_ratio, 1);

  // Fix 8: expired reading lease on a doc previously marked irrelevant in DWPI blocks VEN (SKIP_IRRELEVANT) while CNTXT can take over (CLAIMED)
  withTempDb(({ db }) => {
    const caseId = "LEASE_IRR";
    let clock = 10_000;
    const opts = { nowMs: () => clock, leaseTtlMs: 1_000 };
    seedGroundingCase(db, caseId);

    const dwClaim = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "DWPI", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN9001A", title: "Irr doc", sim_val: 50 }],
    }, opts);
    handleReaderCoord(db, {
      action: "record_evaluation", case_id: caseId, claim_no: 1, database: "DWPI",
      batch_id: dwClaim.reader_batches[0].batch_id, doc_key: "CN9001A",
      outcome: "irrelevant", sim_val: 50, reason: "摘要显示属于 unrelated 领域",
    }, opts);

    // Simulate expired 'reading' lease with prior irrelevant_databases_json = ["DWPI"]
    db.prepare("UPDATE patent_documents SET status = 'reading', lease_expires_at = ? WHERE case_id = ? AND doc_key = 'CN9001A'")
      .run(clock - 1, caseId);

    const venAttempt = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "VEN", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN9001A", title: "Irr doc", sim_val: 50 }],
    }, opts);
    assert.equal(venAttempt.results[0].decision, "SKIP_IRRELEVANT");

    const cntxtTakeover = handleReaderCoord(db, {
      action: "claim_documents", case_id: caseId, claim_no: 1, database: "CNTXT", round: 1, shard_index: 1,
      candidates: [{ pn_id: "CN9001A", title: "Irr doc", sim_val: 50 }],
    }, opts);
    assert.equal(cntxtTakeover.results[0].decision, "CLAIMED");
    assert.equal(cntxtTakeover.results[0].lease_taken_over, true);
  });
});

test("CNIPA MinerU Markdown ingestion: INID cover page, spaced OCR dates, implicit claims, mid-word heal, and trailing drawings", () => {
  withTempDb(({ dir, db }) => {
    const mineruMd = [
      "(21)申请号 202410884893.4",
      "",
      "(10)申请公布号 CN 119251637 A",
      "",
      "(22)申请日 2024 .07 .03",
      "",
      "(30)优先权数据18/346291 2023.07 .03 US",
      "",
      "(71)申请人 西门子医疗股份公司地址 德国福希海姆",
      "",
      "(72)发明人 M·A·古尔孙 P·沙马M·舍宾格",
      "",
      "(74)专利代理机构 中国专利代理(香港)有限公司 72001专利代理师 浩路 刘春元",
      "",
      "(51)Int.Cl. (2022.01) (2022.01) (2017 .01)",
      "",
      "## (54)发明名称",
      "",
      "光子计数数据的基于AI的医学成像分析",
      "",
      "## (57)摘要",
      "",
      "提供了用于从PCCT成像数据执行医学成像分析任务的系统和方法。",
      "",
      "(43)申请公布日 2025.01.03",
      "",
      "(2023.01) (2023.01) (2023.01) 3/048(2023.01)",
      "",
      "权利要求书3页 说明书10页 附图6页",
      "",
      "![image](https://cdn-mineru.openxlab.org.cn/result/cover.jpg)",
      "",
      "## 1.一种计算机实现的方法，包括：",
      "",
      "接收PCCT成像数据；以及",
      "",
      "组合子任务的结果以生成最终结果。",
      "",
      "2.根据权利要求1所述的方法，其中图像包括虚拟非",
      "",
      "对比图像。",
      "",
      "## 3.一种设备，包括：",
      "",
      "用于执行上述方法的装置。",
      "",
      "## 光子计数数据的基于AI的医学成像分析",
      "",
      "## 技术领域",
      "",
      "[0001] 本发明涉及医学成像分析。",
      "",
      "## 背景技术",
      "",
      "[0002] 现有技术不适合处理光谱成像数据。",
      "",
      "## 发明内容",
      "",
      "[0003] 提供一种基于机器学习的分析方法。",
      "",
      "## 附图说明",
      "",
      "[0004] 图1示出了方法流程图。",
      "",
      "## 具体实施方式",
      "",
      "[0005] 池化操作可表示为 $\\mathrm{f}(\\mathrm{x}[i,j], \\dots , \\mathrm{x}[i+1,j+1])$ 。",
      "",
      "[0006] 前述具体实施方式仅为示例性的。",
      "",
      "100",
      "",
      "![image](https://cdn-mineru.openxlab.org.cn/result/fig1.jpg)",
      "",
      "图1",
    ].join("\n");

    const mdPath = join(dir, "cnipa-mineru.md");
    writeFileSync(mdPath, mineruMd, "utf8");

    const imp = handleApplication(db, { action: "import_application_file", file_path: mdPath });
    assert.equal(imp.ok, true);
    assert.equal(imp.title, "光子计数数据的基于AI的医学成像分析");
    assert.equal(imp.filing_date, "2024.07.03");
    assert.deepEqual(imp.priority_dates, ["2023.07.03"]);
    assert.equal(imp.publication_date, "2025.01.03");
    assert.equal(imp.cutoff_date, "2023.07.03");
    assert.equal(imp.claim_count, 3);
    assert.equal(imp.status, "completed");
    assert.deepEqual(imp.missing, []);

    const app = handleApplication(db, { action: "get_application", case_id: imp.case_id });
    assert.equal(app.application_number, "202410884893.4");
    assert.equal(app.applicant, "西门子医疗股份公司");
    assert.equal(app.agency, "中国专利代理(香港)有限公司 72001");
    assert.equal(app.abstract, "提供了用于从PCCT成像数据执行医学成像分析任务的系统和方法。");
    assert.ok(!app.abstract.includes("(43)"));
    assert.ok(!app.abstract.includes("权利要求书"));
    assert.ok(!app.abstract.includes("![image]"));

    assert.equal(app.claims.length, 3);
    assert.ok(app.claims[1].claim_text.includes("虚拟非对比图像"));
    assert.ok(!app.claims[2].claim_text.includes(app.title));

    assert.ok(app.description.embodiments.includes("\\dots"));
    assert.ok(!app.description.embodiments.includes("cdn-mineru"));
    assert.ok(app.description.embodiments.trimEnd().endsWith("[0006] 前述具体实施方式仅为示例性的。"));
  });
});

test("get_search_context: exposes 1-based shards, incomplete_shards, and strips party addresses from applicant_tokens", () => {
  withTempDb(({ db }) => {
    const caseId = "CTX_SHARDS";
    handleApplication(db, {
      action: "save_application",
      case_id: caseId,
      title: "地址与分片测试",
      application_number: "202410999888.1",
      filing_date: "2024.04.01",
      applicant: "甲公司（地址：北京市海淀区）；乙公司地址 上海市浦东新区",
      claims: [{ claim_no: 1, text: "一种测试装置，包括传感器。" }],
      description: { technical_field: "测试", background: "背景", summary: "内容", drawings: "", embodiments: "实施例正文。" },
    });
    handleAnalysis(db, {
      action: "save_analysis",
      case_id: caseId,
      claim_no: 1,
      target_claims: [1],
      technical_field: "测试",
      effect_field: "测试",
      elements: [{ element_no: 1, name: "传感器" }],
    });
    handleSearchCoord(db, {
      action: "record_search_round",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
      round: 1,
      session_id: "S_CTX_1",
      query: "传感器 AND PD < \"2024.04.01\"",
      total_hits: 250,
    });
    // Mark shard 1 completed; leave remaining shard(s) pending
    db.prepare(
      "UPDATE reader_shards SET status = 'completed', slice_status = 'covered' WHERE case_id = ? AND claim_no = 1 AND database = 'CNTXT' AND round = 1 AND shard_index = 1",
    ).run(caseId);

    const ctx = handleSearchCoord(db, {
      action: "get_search_context",
      case_id: caseId,
      claim_no: 1,
      database: "CNTXT",
    });
    assert.deepEqual(ctx.applicant_tokens, ["甲公司", "乙公司"]);
    assert.equal(ctx.previous_rounds.length, 1);
    const roundShards = ctx.previous_rounds[0].shards;
    assert.ok(Array.isArray(roundShards) && roundShards.length >= 2);
    assert.equal(roundShards[0].shard_index, 1);
    assert.equal(roundShards[0].status, "completed");
    assert.equal(roundShards[0].slice_status, "covered");
    assert.ok(Array.isArray(roundShards[0].pages) && roundShards[0].pages.length > 0);
    assert.equal(roundShards[1].shard_index, 2);
    assert.equal(roundShards[1].status, "pending");

    assert.ok(Array.isArray(ctx.incomplete_shards));
    assert.ok(ctx.incomplete_shards.length >= 1);
    assert.ok(ctx.incomplete_shards.every((s) => s.status !== "completed"));
    assert.equal(ctx.incomplete_shards[0].shard_index, 2);
  });
});
