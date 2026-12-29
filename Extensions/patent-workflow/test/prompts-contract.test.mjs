import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const repoRoot = join(import.meta.dirname, "..", "..", "..");
const pwManifest = JSON.parse(readFileSync(join(repoRoot, "Extensions", "patent-workflow", "manifest.json"), "utf8"));
const fsManifest = JSON.parse(readFileSync(join(repoRoot, "Extensions", "fusion-search", "manifest.json"), "utf8"));
const cqManifest = JSON.parse(readFileSync(join(repoRoot, "Extensions", "classification-queryer", "manifest.json"), "utf8"));

const validPluginTools = new Set([
  ...pwManifest.contributes.agentTools.map((t) => `plugin_local_patent_workflow_${t.name}`),
  ...fsManifest.contributes.agentTools.map((t) => `plugin_local_fusion_search_${t.name}`),
]);

const SUBAGENTS = [
  "patent-splitter.md",
  "patent-analyst.md",
  "patent-classifier.md",
  "patent-keyworder.md",
  "patent-claim-charter.md",
  "patent-searcher.md",
  "patent-screener.md",
  "patent-reader.md",
  "patent-arbiter.md",
];

const SKILLS = [
  "patent-analyse/SKILL.md",
  "patent-presearch/SKILL.md",
  "patent-search-workflow/SKILL.md",
];

test("all 9 patent subagents declare valid plugin tool names, stay under 64 KiB, and drop shared Markdown state", () => {
  for (const file of SUBAGENTS) {
    const content = readFileSync(join(repoRoot, ".agents", "subagents", file), "utf8");
    const bytes = Buffer.byteLength(content, "utf8");
    assert.ok(bytes < 64 * 1024, `${file} exceeds 64 KiB (${bytes})`);

    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    assert.ok(fm, `${file} missing frontmatter`);
    const toolsMatch = /^tools:\s*\[(.*?)\]/m.exec(fm[1]);
    assert.ok(toolsMatch, `${file} missing tools list`);
    const tools = toolsMatch[1].split(",").map((s) => s.trim()).filter(Boolean);
    for (const tool of tools) {
      if (tool.startsWith("plugin_local_")) {
        assert.ok(validPluginTools.has(tool), `${file} references unknown plugin tool '${tool}'`);
      }
    }

    assert.equal(content.includes("特征对比表.md"), false, `${file} still references 特征对比表.md`);
    assert.equal(content.includes("PUT >$:"), false, `${file} still uses Edit PUT >$:`);
    assert.equal(content.includes("语义基准-权"), false, `${file} still references markdown baseline file`);
  }

  // Verify patent-classifier uses nested batch interface, respects 40-item cap, and omits claim_no on get_application
  const classifier = readFileSync(join(repoRoot, ".agents", "subagents", "patent-classifier.md"), "utf8");
  assert.match(classifier, /keywords:\s*\[/);
  assert.match(classifier, /codes:\s*\[/);
  assert.match(classifier, /40/);
  assert.match(classifier, /pw_application\(\{\s*action:\s*"get_application",(?![^}]*\bclaim_no\b)/);

  // Verify patent-keyworder omits claim_no on get_application and scopes vibrat+ strictly to dual-track en_patterns
  const keyworder = readFileSync(join(repoRoot, ".agents", "subagents", "patent-keyworder.md"), "utf8");
  assert.match(keyworder, /pw_application\(\{\s*action:\s*"get_application",(?![^}]*\bclaim_no\b)/);
  assert.match(keyworder, /en_patterns.*vibrat\+/);
  assert.match(keyworder, /原子词 `zh` \/ `en`.*禁止 `\+`\/`\?`\/`#`\/`\*`/);

  // Verify patent-analyst supports claim-group Mode 1 + Stage-2 post-search CK reassessment Mode 2
  const analyst = readFileSync(join(repoRoot, ".agents", "subagents", "patent-analyst.md"), "utf8");
  assert.equal(analyst.includes("skill:patent-analyse"), false, "patent-analyst must not declare skill:patent-analyse");
  assert.match(analyst, /^permission:\s*auto$/m);
  assert.match(analyst, /target_claims/);
  assert.match(analyst, /algorithm_flow/);
  assert.match(analyst, /effect_improvements/);
  assert.match(analyst, /pre_search_ck/);
  assert.match(analyst, /dependent_substantive/);
  assert.match(analyst, /save_feature_ck_assessments/);
  assert.match(analyst, /ck_refutable/);
  assert.match(analyst, /requires_search/);
  assert.match(analyst, /d1_combinations/);
  assert.match(analyst, /每条持久化 `rationale` 开头注明锚点 D1/);
  assert.match(analyst, /严禁.*组合 A \/ 组合 B \/ 组合 C/);
  assert.match(analyst, /空 `d1_combinations` 兜底/);

  // Verify patent-searcher delegates to patent-screener (without pasting session_id), keeps permission: auto, de-noises receipt, and absorbs claim-group gaps + two-layer feedback
  const searcher = readFileSync(join(repoRoot, ".agents", "subagents", "patent-searcher.md"), "utf8");
  assert.equal(searcher.includes("1✓ 2✓"), false);
  assert.equal(searcher.includes("plugin_local_patent_workflow_pw_summary"), false);
  assert.equal(searcher.includes("x_list:"), false, "patent-searcher receipt must replace x_list with x_count");
  assert.equal(searcher.includes("y_list:"), false, "patent-searcher receipt must replace y_list with y_count");
  assert.match(searcher, /x_count:/);
  assert.match(searcher, /y_count:/);
  assert.match(searcher, /严禁.*最接近现有技术/);
  assert.match(searcher, /单库最优 Y 组合/);
  assert.match(searcher, /^permission:\s*auto$/m);
  assert.match(searcher, /cutoff_date/);
  assert.match(searcher, /element_id/);
  assert.match(searcher, /get_search_context/);
  assert.match(searcher, /Task\(agent:\s*"patent-screener"\)/);
  assert.equal(searcher.includes('Task(agent: "patent-reader")'), false, "patent-searcher must not dispatch patent-reader directly");
  assert.match(searcher, /batch_feedback/);
  assert.match(searcher, /effective_max_rounds/);
  assert.match(searcher, /previous_reader_feedback/);
  assert.match(searcher, /independent_gaps/);
  assert.match(searcher, /dependent_gaps/);
  assert.match(searcher, /不要在简报文本里手抄 `session_id`/);
  assert.match(searcher, /dispatch_readers_truncated/);
  assert.match(searcher, /novelty_ratio/);
  assert.match(searcher, /HIGH_OVERLAP_WITH_PRIOR_ROUNDS/);
  assert.match(searcher, /knowledge_utilization/);
  assert.match(searcher, /unused_elements/);
  assert.match(searcher, /unused_search_patterns/);
  assert.match(searcher, /query_adjustment_prescriptions/);
  assert.match(searcher, /abstract/);
  assert.match(searcher, /technical_problem/);
  assert.match(searcher, /inventive_concept/);
  assert.match(searcher, /key_means/);
  assert.match(searcher, /technical_effect/);
  assert.match(searcher, /effect_improvements/);

  // Verify patent-screener (Layer 2) has result_page + pw_reader_coord, NO full_text, high-recall rule, parallel reader dispatch, and 0-child concurrency-cap recovery
  const screener = readFileSync(join(repoRoot, ".agents", "subagents", "patent-screener.md"), "utf8");
  assert.match(screener, /^permission:\s*auto$/m);
  assert.match(screener, /plugin_local_fusion_search_fusion_semantic_result_page/);
  assert.match(screener, /plugin_local_patent_workflow_pw_reader_coord/);
  assert.equal(screener.includes("plugin_local_fusion_search_fusion_full_text"), false, "patent-screener must not declare fusion_full_text");
  assert.equal(screener.includes("pw_search_coord"), false, "patent-screener must not declare pw_search_coord");
  assert.match(screener, /禁止.*get_reader_batch|绝不调用 `get_reader_batch`/);
  assert.match(screener, /唯一可信来源/);
  assert.match(screener, /include_anid:\s*true/);
  assert.match(screener, /扫完页面后一次性批量/);
  assert.match(screener, /dispatched_batch_ids/);
  assert.match(screener, /claim_documents/);
  assert.match(screener, /reader_batches/);
  assert.match(screener, /Task\(agent:\s*"patent-reader"\)/);
  assert.match(screener, /finish_shard/);
  assert.match(screener, /严禁.*60%\/70%/);
  assert.match(screener, /already running for this session/);
  assert.match(screener, /0 个直属 `patent-reader` 启动/);
  assert.match(screener, /TaskWait\(mode:\s*"any",\s*minCompleted:\s*1/);
  assert.match(screener, /重新扫读 `assigned_pages`/);
  assert.match(screener, /不要把已关闭的 `batch_id` 当作可复用批次传回/);
  assert.match(screener, /R1-S1-B1/);
  assert.equal(/`B[12]`/.test(screener), false, "patent-screener must not cite bare B1/B2 batch IDs");
  assert.match(screener, /dispatch_readers_truncated/);
  assert.match(screener, /truncated_top_400/);
  assert.match(screener, /INCOMPLETE_SHARD_SCAN/);
  assert.match(screener, /rescued_from_irrelevant/);
  assert.match(screener, /abstract_only_tier/);
  assert.match(screener, /arbiter_rebound/);
  assert.match(screener, /assigned_pages\.length\s*<=\s*5/);
  assert.match(screener, /assigned_pages\.length\s*>=\s*6/);
  assert.match(screener, /4[–-]5 页/);

  // Verify patent-reader (Layer 3) has full_text + pw_reader_coord, NO result_page, hard-capped <=3 full texts, substantive disclosure protocol, and evaluates whole target_claims group
  const reader = readFileSync(join(repoRoot, ".agents", "subagents", "patent-reader.md"), "utf8");
  assert.match(reader, /^permission:\s*auto$/m);
  assert.match(reader, /plugin_local_fusion_search_fusion_full_text/);
  assert.match(reader, /plugin_local_patent_workflow_pw_reader_coord/);
  assert.equal(reader.includes("plugin_local_fusion_search_fusion_semantic_result_page"), false, "patent-reader must not declare fusion_semantic_result_page");
  assert.equal(reader.includes("pw_search_coord"), false, "patent-reader must not declare pw_search_coord");
  assert.equal(reader.includes("pw_application"), false, "patent-reader must stay isolated from pw_application");
  assert.match(reader, /禁止调用 `get_shard_brief` \/ `claim_documents` \/ `finish_shard`/);
  assert.match(reader, /get_reader_batch/);
  assert.match(reader, /application_context/);
  assert.match(reader, /semantic_spec/);
  assert.match(reader, /disclosure_mode/);
  assert.match(reader, /substantive/);
  assert.match(reader, /equivalence_note/);
  assert.match(reader, /direct_substitution/);
  assert.match(reader, /gap_note/);
  assert.match(reader, /batch_id/);
  assert.match(reader, /BATCH_ID_REQUIRED/);
  assert.match(reader, /record_evaluation/);
  assert.match(reader, /valuable/);
  assert.match(reader, /irrelevant/);
  assert.match(reader, /finish_reader_batch/);
  assert.match(reader, /LEASE_LOST/);
  assert.match(reader, /最多只精读 3 篇全文/);
  assert.match(reader, /target_claims/);
  assert.match(reader, /数学等价/);
  assert.match(reader, /无共同端点/);
  assert.match(reader, /同一技术方案/);
  assert.match(reader, /MISSING_DOC_PROFILE/);
  assert.match(reader, /INCOMPLETE_DOC_PROFILE/);
  assert.match(reader, /FULL_TEXT_NOT_FETCHED/);
  assert.match(reader, /PARAGRAPH_NOT_FOUND_IN_DOC/);
  assert.match(reader, /CITATION_POINTS_TO_HEADING/);
  assert.match(reader, /CROSS_DOC_CITATION_MISMATCH/);
  assert.match(reader, /QUOTE_NOT_FOUND_IN_PARAGRAPH/);
  assert.match(reader, /INSUFFICIENT_IRRELEVANT_REASON/);
  assert.match(reader, /300k|30 万字符/);
  assert.match(reader, /100k|10 万字符/);
  assert.match(reader, /逐篇拉取/);

  // Verify manifest schema aligns with JS validation for v0.6.0 fields
  const appTool = pwManifest.contributes.agentTools.find((t) => t.name === "pw_application");
  assert.ok(appTool.schema.properties.action.enum.includes("import_application_file"));
  for (const prop of ["file_path", "filing_date", "priority_dates", "publication_date", "cancelled_claims"]) {
    assert.ok(prop in appTool.schema.properties, `pw_application missing ${prop}`);
  }
  const charterTool = pwManifest.contributes.agentTools.find((t) => t.name === "pw_charter");
  const specSchema = charterTool.schema.properties.claims.items.properties.features.items.properties.semantic_spec;
  assert.deepEqual(specSchema.type, ["object", "null"]);
  assert.ok("parent_claim_nos" in charterTool.schema.properties.claims.items.properties);
  const readerTool = pwManifest.contributes.agentTools.find((t) => t.name === "pw_reader_coord");
  const modeEnum = readerTool.schema.properties.evaluations.items.properties.disclosure_mode.enum;
  assert.ok(modeEnum.includes(""));
  assert.ok(modeEnum.includes("substantive"));
  assert.ok("quote" in readerTool.schema.properties.evaluations.items.properties);
  for (const dim of ["field_proximity", "problem_alignment", "d1_fitness"]) {
    assert.equal(readerTool.schema.properties.doc_profile.properties[dim].enum.includes("unknown"), false, `${dim} enum must omit unknown`);
  }
  const arbiterTool = pwManifest.contributes.agentTools.find((t) => t.name === "pw_arbiter");
  assert.ok("quote" in arbiterTool.schema.properties.verified_features.items.properties);

  // Verify patent-arbiter stays strictly blind and isolated from reader summaries/verdicts
  const arbiter = readFileSync(join(repoRoot, ".agents", "subagents", "patent-arbiter.md"), "utf8");
  const arbFm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(arbiter);
  const arbTools = /^tools:\s*\[(.*?)\]/m.exec(arbFm[1])[1].split(",").map((s) => s.trim()).filter(Boolean);
  assert.deepEqual(
    arbTools.sort(),
    [
      "plugin_local_fusion_search_fusion_full_text",
      "plugin_local_patent_workflow_pw_application",
      "plugin_local_patent_workflow_pw_arbiter",
    ],
  );
  assert.equal(arbTools.some((t) => /pw_summary|pw_reader_coord|pw_analysis|pw_charter|pw_arbiter_coord/.test(t)), false, "patent-arbiter must stay isolated from pw_summary/pw_reader_coord/pw_analysis/pw_charter/pw_arbiter_coord");
  assert.match(arbiter, /get_arbitration_brief/);
  assert.match(arbiter, /submit_arbitration/);
  assert.match(arbiter, /recheck_required/);
  assert.match(arbiter, /objective_technical_problem/);
  assert.match(arbiter, /quote/);
  assert.match(arbiter, /reserveExplicitEvidenceSlot/);
  assert.match(arbiter, /"drawings"/);
  assert.match(arbiter, /pre_search_certain_ck/);
  assert.match(arbiter, /parent_claim_nos/);
  assert.match(arbiter, /本地全文缓存/);

  // Verify patent-splitter documents deterministic import_application_file and date/continuity/truncation guards
  const splitter = readFileSync(join(repoRoot, ".agents", "subagents", "patent-splitter.md"), "utf8");
  assert.match(splitter, /import_application_file/);
  assert.match(splitter, /filing_date/);
  assert.match(splitter, /priority_dates/);
  assert.match(splitter, /publication_date/);
  assert.match(splitter, /cancelled_claims/);
  assert.match(splitter, /TRUNCATED_APPLICATION_TEXT/);

  // Verify patent-claim-charter dropped 4c table merge mode, binds Stage-1 pre_search CK, and documents open-ended semantic_spec
  const charter = readFileSync(join(repoRoot, ".agents", "subagents", "patent-claim-charter.md"), "utf8");
  assert.equal(charter.includes("任务模式：整理总表"), false);
  assert.match(charter, /save_feature_ck_assessments/);
  assert.match(charter, /certain_ck/);
  assert.match(charter, /INCOMPLETE_CLAIM_COVERAGE/);
  assert.match(charter, /parent_claim_nos/);
  assert.match(charter, /semantic_spec/);
  assert.match(charter, /meaning_and_role/);
  assert.match(charter, /essential_elements/);
  assert.match(charter, /non_essential_variations/);
  assert.match(charter, /SEMANTIC_SPEC_PROCESS_LEAK/);
  assert.match(charter, /绝不可把仅记载于实施例中的下位限定擅自并入/);
});

test("all 3 patent skills use SQLite workflow tools and drop shared Markdown orchestration", () => {
  for (const rel of SKILLS) {
    const content = readFileSync(join(repoRoot, ".agents", "skills", rel), "utf8");
    assert.equal(content.includes("特征对比表.md"), false, `${rel} still references 特征对比表.md`);
    assert.equal(content.includes("特征基准.md"), false, `${rel} still references 特征基准.md`);
    assert.equal(content.includes("语义基准-权"), false, `${rel} still references markdown baseline`);
    assert.equal(content.includes("阅读日志-权"), false, `${rel} still references markdown reader log`);
    assert.equal(content.includes("检索日志-权"), false, `${rel} still references markdown search log`);
  }

  const wf = readFileSync(join(repoRoot, ".agents", "skills", "patent-search-workflow", "SKILL.md"), "utf8");
  assert.match(wf, /get_workflow_status/);
  assert.match(wf, /get_case_summary/);
  assert.match(wf, /Maximum subagent depth = 3/);
  assert.match(wf, /9 个专利子代理/);
  assert.match(wf, /patent-screener/);
  assert.match(wf, /patent-arbiter/);
  assert.match(wf, /pw_arbiter_coord/);
  assert.match(wf, /prepare_arbitration_packs/);
  assert.match(wf, /target_claims/);
  assert.match(wf, /needs_ck_reassessment/);
  assert.match(wf, /requires_search_features/);
  assert.match(wf, /effective_verdict/);
  assert.match(wf, /delivery:\s*"batch"/);
  assert.match(wf, /不得提前调用 `pw_summary\(get_case_summary\)`/);
  assert.match(wf, /d1_combinations/);
  assert.match(wf, /scope_semantics/);
  assert.match(wf, /per_claim_coverage/);
  assert.match(wf, /same_coverage_alternatives/);
  assert.match(wf, /all_target_claims_closed/);
  assert.match(wf, /omitted_d1_doc_keys/);
  assert.match(wf, /若为单篇 X 则无补强/);
  assert.match(wf, /锚点一致性闭环/);
  assert.match(wf, /统一单套主方案契约/);
  assert.match(wf, /严禁.*分库组合/);
  assert.match(wf, /pre_search_ck_pending/);
  assert.match(wf, /status:\s*"reused"/);
  assert.ok(wf.includes(`local.patent-workflow >= ${pwManifest.version}`), `workflow skill must require local.patent-workflow >= ${pwManifest.version}`);
  assert.ok(wf.includes(`local.fusion-search >= ${fsManifest.version}`), `workflow skill must require local.fusion-search >= ${fsManifest.version}`);
  assert.ok(wf.includes(`local.classification-queryer >= ${cqManifest.version}`), `workflow skill must require local.classification-queryer >= ${cqManifest.version}`);

  const forkMd = readFileSync(join(repoRoot, "FORK.md"), "utf8");
  assert.equal(/`\.agents\/`,/.test(forkMd), false, "FORK.md must not list bare .agents/ as fork-only");
  assert.match(forkMd, /`\.agents\/subagents\/`/);

  const analyseSkill = readFileSync(join(repoRoot, ".agents", "skills", "patent-analyse", "SKILL.md"), "utf8");
  assert.match(analyseSkill, /target_claims/);

  const fsReadme = readFileSync(join(repoRoot, "Extensions", "fusion-search", "README.md"), "utf8");
  const fsEnSpec = readFileSync(join(repoRoot, "docs", "spec", "90-fork", "03-fusion-search.md"), "utf8");
  const fsZhSpec = readFileSync(join(repoRoot, "docs", "zh-CN", "spec", "90-fork", "03-fusion-search.md"), "utf8");
  for (const [label, doc] of [["fusion-search README", fsReadme], ["EN 03-fusion-search", fsEnSpec], ["ZH 03-fusion-search", fsZhSpec]]) {
    assert.ok(doc.includes(`v${fsManifest.version}`), `${label} must reference v${fsManifest.version}`);
    assert.ok(doc.includes("grounding-cache") || doc.includes("grounding.sqlite"), `${label} must reference grounding cache`);
    assert.ok(doc.includes("FUSION_FULL_TEXT_MAX_CHARS"), `${label} must reference FUSION_FULL_TEXT_MAX_CHARS`);
    assert.equal(/60 s/.test(doc), false, `${label} must not contain stale 60 s SEARCH_BUSY wait`);
    assert.match(doc, /90 s/);
  }
  for (const [label, doc] of [["EN 03-fusion-search", fsEnSpec], ["ZH 03-fusion-search", fsZhSpec]]) {
    assert.ok(doc.includes("document_json"), `${label} must reference document_json`);
    assert.ok(doc.includes("publicationMembers"), `${label} must reference publicationMembers`);
  }

  const cqReadme = readFileSync(join(repoRoot, "Extensions", "classification-queryer", "README.md"), "utf8");
  const cqEnSpec = readFileSync(join(repoRoot, "docs", "spec", "90-fork", "04-classification-query.md"), "utf8");
  const cqZhSpec = readFileSync(join(repoRoot, "docs", "zh-CN", "spec", "90-fork", "04-classification-query.md"), "utf8");
  for (const [label, doc] of [["classification-queryer README", cqReadme], ["EN 04-classification-query", cqEnSpec], ["ZH 04-classification-query", cqZhSpec]]) {
    assert.ok(doc.includes("PATENT_CLASSIFIER_CONCURRENCY"), `${label} must reference PATENT_CLASSIFIER_CONCURRENCY`);
  }
  for (const [label, doc] of [["EN 04-classification-query", cqEnSpec], ["ZH 04-classification-query", cqZhSpec]]) {
    assert.ok(doc.includes(`v${cqManifest.version}`), `${label} must reference v${cqManifest.version}`);
    assert.ok(doc.includes("AbortSignal"), `${label} must reference AbortSignal`);
  }

  const pwReadme = readFileSync(join(repoRoot, "Extensions", "patent-workflow", "README.md"), "utf8");
  assert.ok(pwReadme.includes(`v${pwManifest.version}`), `patent-workflow README must reference v${pwManifest.version}`);
  assert.ok(pwReadme.includes("audit-hardening-v061.test.mjs"), "patent-workflow README must reference audit-hardening-v061.test.mjs");

  const enSpec = readFileSync(join(repoRoot, "docs", "spec", "90-fork", "10-patent-workflow.md"), "utf8");
  const zhSpec = readFileSync(join(repoRoot, "docs", "zh-CN", "spec", "90-fork", "10-patent-workflow.md"), "utf8");
  for (const token of [`v${pwManifest.version}`, "audit-hardening-v061.test.mjs", "resolveBestFullTextPnId", "pre_search_ck_pending", "target_claims", "feature_ck_assessments", "effective_verdict", "MAX_SHARDS = 2", "R1-S1-B1", "PREMATURE_LIBRARY_STOP", "semantic_spec_json", "disclosure_mode", "equivalence_note", "gap_note", "d1_combinations", "scope_semantics", "omitted_d1_doc_keys", "same_coverage_alternatives_total", "same_coverage_alternative_details", "pw_arbiter", "pw_arbiter_coord", "doc_profile", "workflow-policy.json", "pruneDominatedGroups", "import_application_file", "INCOMPLETE_CLAIM_COVERAGE", "parent_claim_nos", "dispatch_readers_truncated", "novelty_ratio", "knowledge_utilization", "MISSING_DOC_PROFILE", "E2E-PLUGIN-patent-workflow-d1-global-synthesis", "E2E-PLUGIN-patent-workflow-blind-arbitration-and-query-craft", "E2E-PLUGIN-patent-workflow-accuracy-grounding-and-recall"]) {
    assert.ok(enSpec.includes(token), `EN spec must reference ${token}`);
    assert.ok(zhSpec.includes(token), `ZH spec must reference ${token}`);
  }
});
