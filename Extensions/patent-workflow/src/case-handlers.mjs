import { readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import {
  extractDocxText,
  extractHeaderForPriorityScan,
  parseApplicationText,
  validateAndComputeApplicationDates,
  validateClaimCompletenessAndAntiTruncation,
} from "./application-parser.mjs";
import { formatClaimFeature, handleSaveFeatureCkAssessments, loadFeatureCkAssessments, normalizeTargetClaims, resolveScopeFeatures } from "./claim-scope.mjs";
import { WORKFLOW_CONFIG } from "./config.mjs";
import { plainRow, plainRows, withImmediateTransaction } from "./db.mjs";
import { PARAGRAPH_REF_LEAK_RE } from "./disclosure-policy.mjs";
import { fail } from "./errors.mjs";
import { generateCaseId } from "./normalize.mjs";
import { validateClassifications, validateFeatureCharter, validateKeywords } from "./validators.mjs";

const DESCRIPTION_SECTIONS = Object.freeze([
  "technical_field",
  "background",
  "summary",
  "drawings",
  "embodiments",
]);

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

function assertCaseExists(db, caseId) {
  const row = plainRow(db.prepare("SELECT case_id FROM cases WHERE case_id = ?").get(caseId));
  if (!row) fail("CASE_NOT_FOUND", `Case '${caseId}' does not exist. Run patent-splitter first.`);
}

function persistApplication(db, input) {
  const title = String(input.title ?? "").trim();
  if (!title) fail("INVALID_INPUT", "title is required.");
  const rawTitle = String(input.raw_title ?? title).trim() || title;
  const applicationNumber = String(input.application_number ?? "").trim();
  const rawDate = String(input.cutoff_date ?? "").trim();
  const description = input.description && typeof input.description === "object" ? input.description : {};
  const notes = String(input.notes ?? "").trim();
  const abstractText = String(input.abstract ?? "").trim();
  const dateInfo = validateAndComputeApplicationDates({
    cutoffDateRaw: rawDate,
    filingDateRaw: input.filing_date ?? "",
    priorityDatesRaw: input.priority_dates ?? [],
    publicationDateRaw: input.publication_date ?? "",
    scanTexts: [notes, ...(input.scanTexts ?? [])],
  });
  const caseId = generateCaseId({ caseId: input.case_id, applicationNumber, title });
  const claims = Array.isArray(input.claims) ? input.claims : [];
  if (claims.length === 0) fail("INVALID_INPUT", "claims must be a non-empty array.");
  const seenClaimNos = new Set();
  const normalizedClaims = claims.map((c) => {
    const no = Number(c?.claim_no);
    if (!Number.isSafeInteger(no) || no < 1) fail("INVALID_INPUT", `Invalid claim_no: ${c?.claim_no}`);
    if (seenClaimNos.has(no)) fail("INVALID_INPUT", `Duplicate claim_no: ${no}`);
    seenClaimNos.add(no);
    const text = String(c?.text ?? c?.claim_text ?? "").trim();
    if (!text) fail("INVALID_INPUT", `Claim ${no} text must not be empty.`);
    return { claim_no: no, claim_text: text };
  }).sort((a, b) => a.claim_no - b.claim_no);
  validateClaimCompletenessAndAntiTruncation({
    normalizedClaims,
    description,
    cancelledClaims: Array.isArray(input.cancelled_claims) ? input.cancelled_claims : [],
  });
  const status = ["completed", "partial", "failed"].includes(input.status) ? input.status : "completed";
  const missing = Array.isArray(input.missing) ? input.missing.map(String) : [];
  const sectionLengths = {};
  const now = Date.now();
  withImmediateTransaction(db, () => {
    const existingCase = plainRow(db.prepare("SELECT cutoff_date FROM cases WHERE case_id = ?").get(caseId));
    if (existingCase) {
      const downstreamCount = Number(plainRow(db.prepare(`
        SELECT (
          (SELECT COUNT(*) FROM claim_features WHERE case_id = ?) + (SELECT COUNT(*) FROM claim_analyses WHERE case_id = ?) +
          (SELECT COUNT(*) FROM semantic_baselines WHERE case_id = ?) + (SELECT COUNT(*) FROM search_rounds WHERE case_id = ?) +
          (SELECT COUNT(*) FROM library_runs WHERE case_id = ?) + (SELECT COUNT(*) FROM patent_documents WHERE case_id = ?) +
          (SELECT COUNT(*) FROM feature_evaluations WHERE case_id = ?)
        ) AS cnt
      `).get(caseId, caseId, caseId, caseId, caseId, caseId, caseId)).cnt);
      if (downstreamCount > 0) {
        const existingClaims = plainRows(db.prepare("SELECT claim_no, claim_text FROM case_claims WHERE case_id = ? ORDER BY claim_no ASC").all(caseId));
        const claimsChanged = existingClaims.length !== normalizedClaims.length
          || existingClaims.some((ec, idx) => ec.claim_no !== normalizedClaims[idx].claim_no || ec.claim_text !== normalizedClaims[idx].claim_text);
        if (claimsChanged || existingCase.cutoff_date !== dateInfo.cutoff_date) {
          fail("CASE_LOCKED", `Case '${caseId}' already has downstream analysis/charter/search records; claims and cutoff_date cannot be overwritten.`);
        }
      }
    }
    db.prepare(`
      INSERT INTO cases (
        case_id, title, raw_title, application_number, filing_date, priority_dates_json, publication_date,
        cutoff_date, raw_date, applicant, inventor, agency, abstract, status, missing_json, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(case_id) DO UPDATE SET
        title = excluded.title, raw_title = excluded.raw_title, application_number = excluded.application_number,
        filing_date = excluded.filing_date, priority_dates_json = excluded.priority_dates_json,
        publication_date = excluded.publication_date, cutoff_date = excluded.cutoff_date, raw_date = excluded.raw_date,
        applicant = excluded.applicant, inventor = excluded.inventor, agency = excluded.agency,
        abstract = excluded.abstract, status = excluded.status, missing_json = excluded.missing_json,
        notes = excluded.notes, updated_at = excluded.updated_at
    `).run(
      caseId, title, rawTitle, applicationNumber, dateInfo.filing_date, JSON.stringify(dateInfo.priority_dates),
      dateInfo.publication_date, dateInfo.cutoff_date, rawDate, String(input.applicant ?? "").trim(),
      String(input.inventor ?? "").trim(), String(input.agency ?? "").trim(), abstractText, status,
      JSON.stringify(missing), notes, now, now,
    );
    db.prepare("DELETE FROM case_claims WHERE case_id = ?").run(caseId);
    const insertClaim = db.prepare("INSERT INTO case_claims (case_id, claim_no, claim_text) VALUES (?, ?, ?)");
    for (const c of normalizedClaims) insertClaim.run(caseId, c.claim_no, c.claim_text);
    db.prepare("DELETE FROM case_description_sections WHERE case_id = ?").run(caseId);
    const insertSection = db.prepare("INSERT INTO case_description_sections (case_id, section_key, section_order, content) VALUES (?, ?, ?, ?)");
    DESCRIPTION_SECTIONS.forEach((key, order) => {
      const content = String(description[key] ?? "").trim();
      sectionLengths[key] = content.length;
      insertSection.run(caseId, key, order, content);
    });
  });
  return {
    ok: true,
    case_id: caseId,
    title,
    cutoff_date: dateInfo.cutoff_date,
    filing_date: dateInfo.filing_date,
    priority_dates: dateInfo.priority_dates,
    publication_date: dateInfo.publication_date,
    claim_count: normalizedClaims.length,
    section_lengths: sectionLengths,
    status,
    missing,
    warnings: [...(input.extraWarnings ?? []), ...dateInfo.warnings],
  };
}

export function handleApplication(db, args, { workspacePath } = {}) {
  const action = args?.action;
  if (action === "list_cases") {
    const rows = plainRows(
      db.prepare("SELECT case_id, title, application_number, cutoff_date, status, updated_at FROM cases ORDER BY updated_at DESC").all(),
    );
    return { ok: true, cases: rows };
  }

  if (action === "import_application_file") {
    const rawPath = String(args.file_path ?? "").trim();
    if (!rawPath) fail("INVALID_INPUT", "file_path is required.");
    const fullPath = isAbsolute(rawPath) ? resolve(rawPath) : workspacePath ? resolve(workspacePath, rawPath) : resolve(rawPath);
    const ext = extname(fullPath).toLowerCase();
    const ingCfg = WORKFLOW_CONFIG.applicationIngestion;
    if (!ingCfg.allowedExtensions.includes(ext)) {
      fail("INVALID_INPUT", `Unsupported application file extension '${ext}'. Allowed: ${ingCfg.allowedExtensions.join(", ")}.`);
    }
    let st;
    try {
      st = statSync(fullPath);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") fail("FILE_NOT_FOUND", `Application file not found: '${fullPath}'.`);
      throw error;
    }
    if (!st.isFile()) fail("INVALID_INPUT", `Application path is not a regular file: '${fullPath}'.`);
    if (st.size > ingCfg.maxFileBytes) {
      fail("FILE_TOO_LARGE", `Application file size (${st.size}) exceeds limit (${ingCfg.maxFileBytes}).`);
    }
    const rawText = ext === ".docx"
      ? extractDocxText(readFileSync(fullPath), ingCfg.maxDocxUncompressedBytes)
      : readFileSync(fullPath, "utf8");
    const parsed = parseApplicationText(rawText, { fileName: fullPath });
    const desc = { ...parsed.description };
    if (args.description && typeof args.description === "object") {
      for (const [k, v] of Object.entries(args.description)) {
        if (v !== undefined) desc[k] = v;
      }
    }
    const merged = {
      case_id: args.case_id,
      title: args.title !== undefined ? args.title : parsed.title,
      raw_title: args.raw_title !== undefined ? args.raw_title : (args.title !== undefined ? args.title : parsed.raw_title),
      application_number: args.application_number !== undefined ? args.application_number : parsed.application_number,
      filing_date: args.filing_date !== undefined ? args.filing_date : parsed.filing_date,
      priority_dates: args.priority_dates !== undefined ? args.priority_dates : parsed.priority_dates,
      publication_date: args.publication_date !== undefined ? args.publication_date : parsed.publication_date,
      cutoff_date: args.cutoff_date ?? "",
      applicant: args.applicant !== undefined ? args.applicant : parsed.applicant,
      inventor: args.inventor !== undefined ? args.inventor : parsed.inventor,
      agency: args.agency !== undefined ? args.agency : parsed.agency,
      abstract: args.abstract !== undefined ? args.abstract : parsed.abstract,
      claims: args.claims !== undefined ? args.claims : parsed.claims,
      description: desc,
      notes: args.notes ?? "",
      cancelled_claims: args.cancelled_claims,
      extraWarnings: parsed.warnings,
      scanTexts: [extractHeaderForPriorityScan(rawText, { fileName: fullPath })],
    };
    const missing = Array.isArray(args.missing) ? args.missing.map(String) : [
      ...(!String(merged.title ?? "").trim() ? ["title"] : []),
      ...(!Array.isArray(merged.claims) || merged.claims.length === 0 ? ["claims"] : []),
      ...(!String(merged.filing_date ?? "").trim() && (!Array.isArray(merged.priority_dates) || merged.priority_dates.length === 0) ? ["filing_date"] : []),
      ...(!String(merged.abstract ?? "").trim() ? ["abstract"] : []),
      ...(!Object.values(desc).some((v) => String(v ?? "").trim()) ? ["description"] : []),
    ];
    const status = ["completed", "partial", "failed"].includes(args.status)
      ? args.status
      : (missing.length > 0 ? "partial" : "completed");
    return { ...persistApplication(db, { ...merged, status, missing }), source_file: fullPath };
  }

  if (action === "save_application") {
    const { section_lengths, ...result } = persistApplication(db, args);
    return result;
  }

  if (action === "get_application") {
    const caseId = String(args.case_id ?? "").trim();
    if (!caseId) fail("INVALID_INPUT", "case_id is required.");
    const caseRow = plainRow(db.prepare("SELECT * FROM cases WHERE case_id = ?").get(caseId));
    if (!caseRow) fail("CASE_NOT_FOUND", `Case '${caseId}' not found.`);

    const includeClaims = args.include_claims !== false;
    let claimNoFilter = null;
    if (args.claim_no !== undefined && args.claim_no !== null) {
      claimNoFilter = Number(args.claim_no);
      if (!Number.isSafeInteger(claimNoFilter) || claimNoFilter < 1) {
        fail("INVALID_INPUT", "claim_no must be a positive integer.");
      }
    }
    const claims = includeClaims
      ? plainRows(claimNoFilter !== null
        ? db.prepare("SELECT claim_no, claim_text FROM case_claims WHERE case_id = ? AND claim_no = ?").all(caseId, claimNoFilter)
        : db.prepare("SELECT claim_no, claim_text FROM case_claims WHERE case_id = ? ORDER BY claim_no ASC").all(caseId))
      : [];
    const sectionFilter = Array.isArray(args.sections) ? new Set(args.sections.map(String)) : null;
    const sectionOffset = Number.isSafeInteger(args.section_offset) && args.section_offset >= 0 ? args.section_offset : 0;
    const sectionLimit = Number.isSafeInteger(args.section_limit) && args.section_limit > 0 ? args.section_limit : null;
    const rawSections = plainRows(db.prepare("SELECT section_key, content FROM case_description_sections WHERE case_id = ? ORDER BY section_order ASC").all(caseId));
    const description = {};
    const sectionLengths = {};
    for (const s of rawSections) {
      if (sectionFilter && !sectionFilter.has(s.section_key)) continue;
      sectionLengths[s.section_key] = s.content.length;
      description[s.section_key] = sectionLimit !== null ? s.content.slice(sectionOffset, sectionOffset + sectionLimit) : sectionOffset > 0 ? s.content.slice(sectionOffset) : s.content;
    }
    return {
      ok: true, case_id: caseRow.case_id, title: caseRow.title, raw_title: caseRow.raw_title,
      application_number: caseRow.application_number, filing_date: caseRow.filing_date || "",
      priority_dates: parseJsonArray(caseRow.priority_dates_json), publication_date: caseRow.publication_date || "",
      cutoff_date: caseRow.cutoff_date, raw_date: caseRow.raw_date, applicant: caseRow.applicant,
      inventor: caseRow.inventor, agency: caseRow.agency, abstract: caseRow.abstract,
      status: caseRow.status, missing: parseJsonArray(caseRow.missing_json), notes: caseRow.notes,
      claims, description, section_lengths: sectionLengths,
    };
  }

  fail("INVALID_INPUT", `Unsupported pw_application action: '${action}'.`);
}

export function handleAnalysis(db, args) {
  const action = args?.action;
  const caseId = String(args?.case_id ?? "").trim();
  const claimNo = Number(args?.claim_no);
  if (!caseId) fail("INVALID_INPUT", "case_id is required.");
  if (!Number.isSafeInteger(claimNo) || claimNo < 1) fail("INVALID_INPUT", "claim_no must be a positive integer.");
  assertCaseExists(db, caseId);

  if (action === "save_analysis") {
    const technicalField = String(args.technical_field ?? "").trim();
    const effectField = args.effect_field !== undefined ? String(args.effect_field ?? "").trim() : technicalField;
    if (args.effect_field !== undefined && technicalField !== effectField) {
      fail(
        "FIELD_MISMATCH",
        `effect_field ('${effectField}') must match technical_field ('${technicalField}') verbatim.`,
      );
    }
    const improvements = Array.isArray(args.effect_improvements)
      ? args.effect_improvements.map((s) => String(s ?? "").trim()).filter(Boolean)
      : [];
    const elements = Array.isArray(args.elements) ? args.elements : [];
    if (elements.length === 0) fail("INVALID_INPUT", "elements must be a non-empty array.");
    const status = ["completed", "partial", "failed"].includes(args.status) ? args.status : "completed";
    const missing = Array.isArray(args.missing) ? args.missing.map(String) : [];
    const notes = String(args.notes ?? "").trim();
    const targetClaims = normalizeTargetClaims(args.target_claims, claimNo);
    const existingClaimNos = new Set(
      plainRows(db.prepare("SELECT claim_no FROM case_claims WHERE case_id = ?").all(caseId)).map((r) => Number(r.claim_no)),
    );
    if (existingClaimNos.size > 0) {
      const unknownClaims = targetClaims.filter((c) => !existingClaimNos.has(c));
      if (unknownClaims.length > 0) {
        fail("INVALID_INPUT", `Unknown target_claims not found in case '${caseId}': ${unknownClaims.join(", ")}.`);
      }
    }
    const algorithmFlow = String(args.algorithm_flow ?? "").trim();
    const contextFields = [
      ["technical_field", technicalField],
      ["technical_problem", String(args.technical_problem ?? "").trim()],
      ["inventive_concept", String(args.inventive_concept ?? "").trim()],
      ["algorithm_flow", algorithmFlow],
      ["key_means", String(args.key_means ?? "").trim()],
      ["technical_effect", String(args.technical_effect ?? "").trim()],
    ];
    for (const [field, value] of contextFields) {
      if (value && PARAGRAPH_REF_LEAK_RE.test(value)) {
        fail(
          "INVALID_INPUT",
          `save_analysis field '${field}' must not contain paragraph citations ([NNNN] / 第N段), as it is injected into patent-reader as application_context.`,
        );
      }
    }
    let preSearchCk = [];
    if (args.pre_search_ck !== undefined && args.pre_search_ck !== null) {
      if (!Array.isArray(args.pre_search_ck)) {
        fail("INVALID_INPUT", "pre_search_ck must be an array.");
      }
      preSearchCk = args.pre_search_ck.map((item, idx) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          fail("INVALID_INPUT", `pre_search_ck[${idx}] must be an object with feature_hint and rationale.`);
        }
        const featureHint = String(item.feature_hint ?? "").trim();
        const rationale = String(item.rationale ?? "").trim();
        if (!featureHint || !rationale) {
          fail("INVALID_INPUT", `pre_search_ck[${idx}] requires non-empty feature_hint and rationale.`);
        }
        let ckClaimNo = null;
        if (item.claim_no !== undefined && item.claim_no !== null) {
          const parsed = Number(item.claim_no);
          if (!Number.isSafeInteger(parsed) || parsed < 1) {
            fail("INVALID_INPUT", `pre_search_ck[${idx}].claim_no must be a positive integer.`);
          }
          ckClaimNo = parsed;
        }
        return { claim_no: ckClaimNo, feature_hint: featureHint, rationale };
      });
    }
    const now = Date.now();

    withImmediateTransaction(db, () => {
      const existingAnalysis = plainRow(
        db.prepare("SELECT target_claims_json FROM claim_analyses WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo),
      );
      if (existingAnalysis) {
        const prevTargets = normalizeTargetClaims(parseJsonArray(existingAnalysis.target_claims_json), claimNo);
        const targetChanged = prevTargets.length !== targetClaims.length
          || prevTargets.some((v, i) => v !== targetClaims[i]);
        if (targetChanged) {
          const evalCount = Number(plainRow(
            db.prepare("SELECT COUNT(*) AS cnt FROM feature_evaluations WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo),
          ).cnt);
          if (evalCount > 0) {
            fail("CASE_LOCKED", `Case '${caseId}' claim ${claimNo} already has feature evaluations; target_claims cannot be changed.`);
          }
          const allFeatures = plainRows(
            db.prepare("SELECT * FROM claim_features WHERE case_id = ? ORDER BY claim_no ASC, feature_order ASC").all(caseId),
          );
          if (allFeatures.length > 0) {
            const validIds = new Set(resolveScopeFeatures(allFeatures, claimNo, targetClaims).union.map((f) => String(f.feature_id)));
            const existingCk = plainRows(
              db.prepare("SELECT feature_id FROM feature_ck_assessments WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo),
            );
            const delCk = db.prepare("DELETE FROM feature_ck_assessments WHERE case_id = ? AND claim_no = ? AND feature_id = ?");
            for (const row of existingCk) {
              if (!validIds.has(String(row.feature_id))) delCk.run(caseId, claimNo, row.feature_id);
            }
          }
        }
      }

      db.prepare(`
        INSERT INTO claim_analyses (
          case_id, claim_no, target_claims_json, technical_field, technical_problem, inventive_concept,
          algorithm_flow, key_means, technical_effect, effect_field, effect_improvements_json,
          pre_search_ck_json, status, missing_json, notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id, claim_no) DO UPDATE SET
          target_claims_json = excluded.target_claims_json,
          technical_field = excluded.technical_field,
          technical_problem = excluded.technical_problem,
          inventive_concept = excluded.inventive_concept,
          algorithm_flow = excluded.algorithm_flow,
          key_means = excluded.key_means,
          technical_effect = excluded.technical_effect,
          effect_field = excluded.effect_field,
          effect_improvements_json = excluded.effect_improvements_json,
          pre_search_ck_json = excluded.pre_search_ck_json,
          status = excluded.status,
          missing_json = excluded.missing_json,
          notes = excluded.notes,
          updated_at = excluded.updated_at
      `).run(
        caseId,
        claimNo,
        JSON.stringify(targetClaims),
        technicalField,
        String(args.technical_problem ?? "").trim(),
        String(args.inventive_concept ?? "").trim(),
        algorithmFlow,
        String(args.key_means ?? "").trim(),
        String(args.technical_effect ?? "").trim(),
        effectField,
        JSON.stringify(improvements),
        JSON.stringify(preSearchCk),
        status,
        JSON.stringify(missing),
        notes,
        now,
      );

      // Preserve existing classifications/keywords for matching element_no rows.
      const upsertEl = db.prepare(`
        INSERT INTO search_elements (case_id, claim_no, element_no, name, source_claims_json, priority)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id, claim_no, element_no) DO UPDATE SET
          name = excluded.name,
          source_claims_json = excluded.source_claims_json,
          priority = excluded.priority
      `);
      const seen = new Set();
      for (const el of elements) {
        const no = Number(el?.element_no);
        if (!Number.isSafeInteger(no) || no < 1) fail("INVALID_INPUT", `Invalid element_no: ${el?.element_no}`);
        if (seen.has(no)) fail("INVALID_INPUT", `Duplicate element_no: ${no}`);
        seen.add(no);
        const name = String(el?.name ?? "").trim();
        if (!name) fail("INVALID_INPUT", `Element ${no} name must not be empty.`);
        const sourceClaims = Array.isArray(el?.source_claims)
          ? [...new Set(el.source_claims.map(Number).filter((n) => Number.isSafeInteger(n) && n >= 1))].sort((a, b) => a - b)
          : [claimNo];
        const rawPriority = el?.priority === undefined ? "core" : String(el.priority).trim();
        if (rawPriority !== "core" && rawPriority !== "dependent_substantive") {
          fail("INVALID_INPUT", `Element ${no} priority must be 'core' or 'dependent_substantive', got '${el?.priority}'.`);
        }
        upsertEl.run(caseId, claimNo, no, name, JSON.stringify(sourceClaims), rawPriority);
      }
      const existingNos = plainRows(
        db.prepare("SELECT element_no FROM search_elements WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo),
      ).map((r) => r.element_no);
      const deleteEl = db.prepare("DELETE FROM search_elements WHERE case_id = ? AND claim_no = ? AND element_no = ?");
      for (const no of existingNos) {
        if (!seen.has(no)) deleteEl.run(caseId, claimNo, no);
      }
    });

    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      target_claims: targetClaims,
      elements_total: elements.length,
      pre_search_ck_count: preSearchCk.length,
      status,
      missing,
    };
  }

  if (action === "get_analysis") {
    const row = plainRow(
      db.prepare("SELECT * FROM claim_analyses WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo),
    );
    if (!row) fail("ANALYSIS_NOT_FOUND", `No analysis found for case '${caseId}' claim ${claimNo}.`);
    const els = plainRows(
      db.prepare("SELECT * FROM search_elements WHERE case_id = ? AND claim_no = ? ORDER BY element_no ASC").all(caseId, claimNo),
    );
    const ck = loadFeatureCkAssessments(db, caseId, claimNo);
    const storedTargetClaims = normalizeTargetClaims(parseJsonArray(row.target_claims_json), claimNo);
    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      target_claims: storedTargetClaims,
      technical_field: row.technical_field,
      technical_problem: row.technical_problem,
      inventive_concept: row.inventive_concept,
      algorithm_flow: row.algorithm_flow || "",
      key_means: row.key_means,
      technical_effect: row.technical_effect,
      effect_field: row.effect_field,
      effect_improvements: parseJsonArray(row.effect_improvements_json),
      pre_search_ck: parseJsonArray(row.pre_search_ck_json),
      ck_assessments: {
        pre_search: ck.preSearchCkList,
        post_search: ck.postSearchCkList,
      },
      status: row.status,
      missing: parseJsonArray(row.missing_json),
      notes: row.notes,
      elements: els.map((e) => ({
        element_no: e.element_no,
        name: e.name,
        source_claims: parseJsonArray(e.source_claims_json),
        priority: e.priority || "core",
        ipc: parseJsonArray(e.ipc_json),
        cpc: parseJsonArray(e.cpc_json),
        class_unresolved_reason: e.class_unresolved_reason,
        keywords_zh: parseJsonArray(e.keywords_zh_json),
        keywords_en: parseJsonArray(e.keywords_en_json),
        keyword_units: parseJsonArray(e.keyword_units_json),
        search_patterns: parseJsonArray(e.search_patterns_json),
        keyword_unresolved_reason: e.keyword_unresolved_reason,
        classified: e.classified_at !== null,
        keywords_completed: e.keywords_at !== null,
      })),
    };
  }

  if (action === "save_feature_ck_assessments") {
    return handleSaveFeatureCkAssessments(db, {
      caseId,
      claimNo,
      stage: args.stage,
      assessments: args.assessments,
      replace: args.replace === true,
    });
  }

  if (action === "save_classifications") {
    const now = Date.now();
    const { totalElements, classifiedCount, missingElements, partialElements } = withImmediateTransaction(db, () => {
      const existingRows = plainRows(
        db.prepare(`
          SELECT element_no, name, ipc_json, cpc_json, class_unresolved_reason, classified_at
          FROM search_elements
          WHERE case_id = ? AND claim_no = ?
          ORDER BY element_no ASC
        `).all(caseId, claimNo),
      );
      if (existingRows.length === 0) {
        fail("ANALYSIS_NOT_FOUND", `No search elements found for case '${caseId}' claim ${claimNo}. Run patent-analyst first.`);
      }
      const existingElements = existingRows.map((e) => ({
        element_no: e.element_no,
        name: e.name,
        ipc: parseJsonArray(e.ipc_json),
        cpc: parseJsonArray(e.cpc_json),
      }));
      const { normalized } = validateClassifications({
        existingElements,
        submittedElements: args.elements,
      });
      const update = db.prepare(`
        UPDATE search_elements
        SET ipc_json = ?, cpc_json = ?, class_unresolved_reason = ?, classified_at = ?
        WHERE case_id = ? AND claim_no = ? AND element_no = ?
      `);
      for (const item of normalized) {
        const hasOutcome = item.ipc.length > 0 || item.cpc.length > 0 || Boolean(item.unresolved_reason);
        update.run(
          JSON.stringify(item.ipc),
          JSON.stringify(item.cpc),
          item.unresolved_reason,
          hasOutcome ? now : null,
          caseId,
          claimNo,
          item.element_no,
        );
      }
      const afterRows = plainRows(
        db.prepare(`
          SELECT element_no, ipc_json, cpc_json, class_unresolved_reason, classified_at
          FROM search_elements
          WHERE case_id = ? AND claim_no = ?
          ORDER BY element_no ASC
        `).all(caseId, claimNo),
      );
      const missing = afterRows.filter((r) => r.classified_at === null).map((r) => Number(r.element_no));
      const classified = afterRows.filter((r) => r.classified_at !== null).length;
      const partials = [];
      for (const r of afterRows) {
        if (r.classified_at === null) continue;
        const ipc = parseJsonArray(r.ipc_json);
        const cpc = parseJsonArray(r.cpc_json);
        const reason = String(r.class_unresolved_reason ?? "");
        if ((ipc.length === 0 && cpc.length === 0) || Boolean(reason)) {
          partials.push({
            element_no: Number(r.element_no),
            ipc_count: ipc.length,
            cpc_count: cpc.length,
            reason,
          });
        }
      }
      return {
        totalElements: afterRows.length,
        classifiedCount: classified,
        missingElements: missing,
        partialElements: partials,
      };
    });
    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      elements_total: totalElements,
      elements_classified: classifiedCount,
      missing_elements: missingElements,
      partial_elements: partialElements,
      status: missingElements.length === 0 && partialElements.length === 0 ? "completed" : "partial",
    };
  }

  if (action === "save_keywords") {
    const now = Date.now();
    const { totalElements, elementsCompleted, missingElements, allPartialElements } = withImmediateTransaction(db, () => {
      const existingRows = plainRows(
        db.prepare(`
          SELECT element_no, name, keywords_zh_json, keywords_en_json, keyword_unresolved_reason, keywords_at
          FROM search_elements
          WHERE case_id = ? AND claim_no = ?
          ORDER BY element_no ASC
        `).all(caseId, claimNo),
      );
      if (existingRows.length === 0) {
        fail("ANALYSIS_NOT_FOUND", `No search elements found for case '${caseId}' claim ${claimNo}. Run patent-analyst first.`);
      }
      const caseMeta = plainRow(
        db.prepare("SELECT title, abstract FROM cases WHERE case_id = ?").get(caseId),
      );
      const claimTexts = plainRows(
        db.prepare("SELECT claim_text FROM case_claims WHERE case_id = ?").all(caseId),
      ).map((r) => r.claim_text);
      const corpusTexts = [
        caseMeta?.title ?? "",
        caseMeta?.abstract ?? "",
        ...claimTexts,
        ...existingRows.map((r) => r.name ?? ""),
      ];
      const { normalized } = validateKeywords({
        existingElements: existingRows,
        submittedElements: args.elements,
        corpusTexts,
      });
      const update = db.prepare(`
        UPDATE search_elements
        SET keywords_zh_json = ?, keywords_en_json = ?, keyword_units_json = ?, search_patterns_json = ?, keyword_unresolved_reason = ?, keywords_at = ?
        WHERE case_id = ? AND claim_no = ? AND element_no = ?
      `);
      for (const item of normalized) {
        update.run(
          JSON.stringify(item.zh),
          JSON.stringify(item.en),
          JSON.stringify(item.units ?? []),
          JSON.stringify(item.search_patterns ?? []),
          item.unresolved_reason,
          now,
          caseId,
          claimNo,
          item.element_no,
        );
      }
      const afterRows = plainRows(
        db.prepare(`
          SELECT element_no, keywords_zh_json, keywords_en_json, keyword_unresolved_reason, keywords_at
          FROM search_elements
          WHERE case_id = ? AND claim_no = ?
          ORDER BY element_no ASC
        `).all(caseId, claimNo),
      );
      const missing = afterRows.filter((r) => r.keywords_at === null).map((r) => Number(r.element_no));
      const completed = afterRows.filter((r) => r.keywords_at !== null).length;
      const partials = [];
      for (const r of afterRows) {
        if (r.keywords_at === null) continue;
        const zh = parseJsonArray(r.keywords_zh_json);
        const en = parseJsonArray(r.keywords_en_json);
        const reason = String(r.keyword_unresolved_reason ?? "");
        if (zh.length < 5 || en.length < 5 || Boolean(reason)) {
          partials.push({
            element_no: Number(r.element_no),
            zh_count: zh.length,
            en_count: en.length,
            reason,
          });
        }
      }
      return {
        totalElements: afterRows.length,
        elementsCompleted: completed,
        missingElements: missing,
        allPartialElements: partials,
      };
    });
    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      elements_total: totalElements,
      elements_completed: elementsCompleted,
      missing_elements: missingElements,
      partial_elements: allPartialElements,
      status: missingElements.length === 0 && allPartialElements.length === 0 ? "completed" : "partial",
    };
  }

  fail("INVALID_INPUT", `Unsupported pw_analysis action: '${action}'.`);
}

export function handleCharter(db, args) {
  const action = args?.action;
  const caseId = String(args?.case_id ?? "").trim();
  if (!caseId) fail("INVALID_INPUT", "case_id is required.");
  assertCaseExists(db, caseId);

  if (action === "save_feature_charter") {
    const result = withImmediateTransaction(db, () => {
      const existingCount = plainRow(db.prepare("SELECT COUNT(*) AS cnt FROM claim_features WHERE case_id = ?").get(caseId)).cnt;
      if (existingCount > 0) {
        return { ok: true, status: "skipped", reason: `Feature charter already frozen (${existingCount} features).`, case_id: caseId, features_total: existingCount };
      }
      const claims = plainRows(db.prepare("SELECT claim_no, claim_text FROM case_claims WHERE case_id = ? ORDER BY claim_no ASC").all(caseId));
      const rows = validateFeatureCharter({ claims, submittedClaims: args.claims });
      const insert = db.prepare(`
        INSERT INTO claim_features (
          case_id, feature_id, claim_no, parent_claim_no, parent_claim_nos_json, feature_order,
          is_inventive_point, verbatim_text, gist, semantic_spec_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const summaryByClaim = {};
      for (const r of rows) {
        insert.run(
          caseId, r.feature_id, r.claim_no, r.parent_claim_no, JSON.stringify(r.parent_claim_nos ?? []),
          r.feature_order, r.is_inventive_point, r.verbatim_text, r.gist, JSON.stringify(r.semantic_spec ?? {}),
        );
        if (!summaryByClaim[r.claim_no]) summaryByClaim[r.claim_no] = { total: 0, inventive: 0 };
        summaryByClaim[r.claim_no].total += 1;
        summaryByClaim[r.claim_no].inventive += r.is_inventive_point;
      }
      return { ok: true, status: "completed", case_id: caseId, features_total: rows.length, summary_by_claim: summaryByClaim };
    });
    return result;
  }

  if (action === "get_feature_charter") {
    let claimNoFilter = null;
    if (args.claim_no !== undefined && args.claim_no !== null) {
      claimNoFilter = Number(args.claim_no);
      if (!Number.isSafeInteger(claimNoFilter) || claimNoFilter < 1) fail("INVALID_INPUT", "claim_no must be a positive integer.");
    }
    const rows = plainRows(claimNoFilter !== null
      ? db.prepare("SELECT * FROM claim_features WHERE case_id = ? AND claim_no = ? ORDER BY feature_order ASC").all(caseId, claimNoFilter)
      : db.prepare("SELECT * FROM claim_features WHERE case_id = ? ORDER BY claim_no ASC, feature_order ASC").all(caseId));
    return { ok: true, case_id: caseId, frozen: rows.length > 0, features: rows.map((r) => formatClaimFeature(r, { includeParentClaim: true })) };
  }

  fail("INVALID_INPUT", `Unsupported pw_charter action: '${action}'.`);
}
