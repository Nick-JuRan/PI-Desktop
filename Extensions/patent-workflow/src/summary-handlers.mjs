import { loadArbiterReboundSignals, loadArbitrationStateForSummary } from "./arbiter-handlers.mjs";
import { applyArbitrationToVerdicts, computeClaimGroupVerdicts, computeEffectiveCover, loadClaimScope, splitGapsByClaimScope } from "./claim-scope.mjs";
import { WORKFLOW_CONFIG } from "./config.mjs";
import { plainRow, plainRows } from "./db.mjs";
import { STATUS_POLICY } from "./disclosure-policy.mjs";
import { resolveDocKey } from "./doc-clusters.mjs";
import { fail } from "./errors.mjs";
import { solveD1AnchoredCombinations } from "./set-cover.mjs";

const SUMMARY_CFG = WORKFLOW_CONFIG.summary;
const MAX_SELECTED_D1_RANKS = SUMMARY_CFG.maxSelectedD1Ranks;

function formatSummaryDocProfile(doc, maxTextLen = 0) {
  const barriers = String(doc?.combination_barriers ?? "").trim();
  const fieldProximity = doc?.field_proximity || "unknown";
  const problemAlignment = doc?.problem_alignment || "unknown";
  const d1Fitness = doc?.d1_fitness || "unknown";
  const out = {};
  if (maxTextLen === 0 || fieldProximity !== "unknown") out.field_proximity = fieldProximity;
  if (maxTextLen === 0 || problemAlignment !== "unknown") out.problem_alignment = problemAlignment;
  if (maxTextLen === 0 || d1Fitness !== "unknown") out.d1_fitness = d1Fitness;
  if (barriers) out.combination_barriers = maxTextLen > 0 ? truncateText(barriers, maxTextLen) : barriers;
  return out;
}

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

const evalSignature = (row) => `${row.status}|${[...new Set(parseJsonArray(row.paragraphs_json))].sort().join(",")}`;
const normalizeLookupKey = (value) => String(value ?? "").trim().replace(/[\s,\-/]+/gu, "").toUpperCase();
const compareStringsAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function groupByDocKey(rows) {
  const map = new Map();
  for (const row of rows) {
    let list = map.get(row.doc_key);
    if (!list) map.set(row.doc_key, (list = []));
    list.push(row);
  }
  return map;
}

function compactArbitrationForSummary(arbitration, maxTextLen) {
  if (!maxTextLen || !arbitration?.winning_verdict || !Array.isArray(arbitration.winning_verdict.verified_features)) {
    return arbitration;
  }
  const trim = (val) => (typeof val === "string" && val.length > maxTextLen ? truncateText(val, maxTextLen) : val);
  const compactVerified = arbitration.winning_verdict.verified_features
    .filter((vf) => vf && (vf.status === "disclosed" || vf.status === "disclosed_ck"))
    .map((vf) => ({
      ...vf,
      ...(typeof vf.evidence_quote_summary === "string" && vf.evidence_quote_summary
        ? { evidence_quote_summary: trim(vf.evidence_quote_summary) }
        : {}),
      ...(typeof vf.equivalence_note === "string" && vf.equivalence_note
        ? { equivalence_note: trim(vf.equivalence_note) }
        : {}),
      ...(typeof vf.common_knowledge === "string" && vf.common_knowledge
        ? { common_knowledge: trim(vf.common_knowledge) }
        : {}),
    }));
  return {
    ...arbitration,
    winning_verdict: {
      ...arbitration.winning_verdict,
      verified_features: compactVerified,
    },
  };
}

function truncateText(text, maxChars = SUMMARY_CFG.compactTextCap) {
  const str = String(text ?? "");
  if (str.length <= maxChars) return str;
  const code = str.charCodeAt(maxChars - 1);
  return `${str.slice(0, code >= 0xd800 && code <= 0xdbff ? maxChars - 1 : maxChars)}…`;
}

function formatCompactCell(cell, maxTextLen = 0) {
  const clean = (val) => (typeof val === "string" ? val.trim() : "");
  const trim = (val) => (maxTextLen > 0 ? truncateText(val, maxTextLen) : val);
  const disclosureMode = clean(cell.disclosure_mode);
  const quote = clean(cell.quote);
  const summary = clean(cell.summary);
  const equivalenceNote = clean(cell.equivalence_note);
  const commonKnowledge = clean(cell.common_knowledge);
  const gapNote = clean(cell.gap_note);
  return {
    database: cell.database,
    status: cell.status,
    ...(disclosureMode ? { disclosure_mode: disclosureMode } : {}),
    paragraphs: cell.paragraphs,
    ...(quote ? { quote: trim(quote) } : {}),
    ...(summary ? { summary: trim(summary) } : {}),
    ...(equivalenceNote ? { equivalence_note: trim(equivalenceNote) } : {}),
    ...(commonKnowledge ? { common_knowledge: trim(commonKnowledge) } : {}),
    ...(gapNote ? { gap_note: trim(gapNote) } : {}),
  };
}

function compactFeatureCells(featureCells, { includeNotDisclosed = false, maxTextLen = 0 } = {}) {
  const out = {};
  for (const [fid, cell] of Object.entries(featureCells)) {
    const hasDisagreements = Array.isArray(cell.disagreements) && cell.disagreements.length > 0;
    if (!includeNotDisclosed && cell.status === "not_disclosed" && !hasDisagreements) continue;
    const entry = formatCompactCell(cell, maxTextLen);
    if (hasDisagreements) entry.disagreements = cell.disagreements.map((d) => formatCompactCell(d, maxTextLen));
    out[fid] = entry;
  }
  return out;
}

function buildFeatureCells(doc, docEvals) {
  const byFeature = new Map();
  for (const ev of docEvals) {
    let list = byFeature.get(ev.feature_id);
    if (!list) byFeature.set(ev.feature_id, (list = []));
    list.push(ev);
  }
  const featureCells = {};
  const docConflicts = [];
  for (const [fid, entries] of byFeature.entries()) {
    // Anchor on evaluated_database so citations and verdict_type stay consistent.
    const primary = entries.find((e) => e.database === doc.evaluated_database) ?? entries[0];
    const primarySig = evalSignature(primary);
    const disagreements = entries
      .filter((other) => other !== primary && evalSignature(other) !== primarySig)
      .map((other) => ({
        database: other.database,
        status: other.status,
        disclosure_mode: other.disclosure_mode || "",
        paragraphs: parseJsonArray(other.paragraphs_json),
        quote: other.quote || "",
        summary: other.summary,
        equivalence_note: other.equivalence_note || "",
        common_knowledge: other.common_knowledge,
        gap_note: other.gap_note || "",
      }));
    featureCells[fid] = {
      database: primary.database,
      status: primary.status,
      disclosure_mode: primary.disclosure_mode || "",
      paragraphs: parseJsonArray(primary.paragraphs_json),
      quote: primary.quote || "",
      summary: primary.summary,
      equivalence_note: primary.equivalence_note || "",
      common_knowledge: primary.common_knowledge,
      gap_note: primary.gap_note || "",
      ...(disagreements.length > 0 ? { disagreements } : {}),
    };
    if (disagreements.length > 0) {
      docConflicts.push({ feature_id: fid, primary_database: primary.database, disagreements });
    }
  }
  return { featureCells, docConflicts };
}

function selectDocuments({ mergedMatrix, xDocuments, independentXDocKeys, cover, d1Combinations, targetFeatures, maxCandidateDocs, maxTextLen = 0 }) {
  const rowByDocKey = new Map(mergedMatrix.map((row) => [row.doc_key, row]));
  const mandatoryKeys = [];
  const mandatorySet = new Set();
  const addMandatory = (docKey) => {
    if (!docKey || mandatorySet.has(docKey) || !rowByDocKey.has(docKey)) return;
    mandatorySet.add(docKey);
    mandatoryKeys.push(docKey);
  };
  for (const xd of xDocuments) addMandatory(xd.doc_key);
  for (const dk of independentXDocKeys) addMandatory(dk);
  for (const combo of cover.best_combinations) {
    for (const dk of combo.doc_keys ?? []) addMandatory(dk);
  }
  for (const pkg of (d1Combinations ?? []).slice(0, MAX_SELECTED_D1_RANKS)) {
    addMandatory(pkg.d1?.doc_key);
    for (const s of pkg.supplemental_docs ?? []) addMandatory(s.doc_key);
  }

  const uncoveredInvSet = new Set((cover.uncovered_inventive_points ?? []).map(String));
  const rawInv = targetFeatures.filter((f) => f.is_inventive_point === 1);
  const activeInvSet = new Set((rawInv.length > 0 ? rawInv : targetFeatures).map((f) => String(f.feature_id)));
  const overlap = (ids, set) => ids.reduce((n, id) => n + (set.has(String(id)) ? 1 : 0), 0);

  const supplementalRows = mergedMatrix
    .filter((row) => row.verdict_type === "Y" && !mandatorySet.has(row.doc_key))
    .map((row) => ({
      row,
      unc: overlap(row.disclosed_features, uncoveredInvSet),
      act: overlap(row.disclosed_features, activeInvSet),
      tot: row.disclosed_features.length,
    }))
    .sort((a, b) => b.unc - a.unc || b.act - a.act || b.tot - a.tot || compareStringsAsc(a.row.doc_key, b.row.doc_key))
    .slice(0, maxCandidateDocs)
    .map((entry) => entry.row);

  return [...mandatoryKeys.map((dk) => rowByDocKey.get(dk)), ...supplementalRows].map((row) => {
    const profile = formatSummaryDocProfile(row, maxTextLen);
    return {
      doc_key: row.doc_key,
      display_pn: row.display_pn,
      title: maxTextLen > 0 ? truncateText(row.title, maxTextLen) : row.title,
      verdict_type: row.verdict_type,
      ...(row.disqualified_x ? { disqualified_x: true } : {}),
      primary_database: row.primary_database,
      libraries_hit: row.libraries_hit,
      ...(Object.keys(profile).length > 0 ? { doc_profile: profile } : {}),
      disclosed_features: row.disclosed_features,
      missing_features: row.missing_features,
      disclosed_evidence: compactFeatureCells(row.features, { includeNotDisclosed: false, maxTextLen }),
    };
  });
}

function handleGetDocumentEvidence(db, caseId, claimNo, args) {
  if (!Array.isArray(args?.doc_keys) || args.doc_keys.length === 0 || args.doc_keys.length > 20) {
    fail("INVALID_INPUT", "doc_keys must be a non-empty array of 1 to 20 strings.");
  }
  const requestedKeys = args.doc_keys.map((raw) => {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) fail("INVALID_INPUT", "Each entry in doc_keys must be a non-empty string.");
    return trimmed;
  });
  const includeNotDisclosed = args?.include_not_disclosed === true;

  const docs = plainRows(
    db.prepare("SELECT * FROM patent_documents WHERE case_id = ? AND claim_no = ? AND status = 'evaluated' ORDER BY doc_key ASC").all(caseId, claimNo),
  );
  const aliases = plainRows(
    db.prepare(`
      SELECT alias_type, alias_value, doc_key FROM patent_doc_aliases
      WHERE case_id = ? AND claim_no = ?
      ORDER BY CASE alias_type WHEN 'pn' THEN 0 WHEN 'pn_stem' THEN 1 ELSE 2 END ASC, doc_key ASC
    `).all(caseId, claimNo),
  );

  const byExactDocKey = new Map();
  const byExactPn = new Map();
  const byNormDocKey = new Map();
  const byNormPn = new Map();
  const byExactAlias = new Map();
  const byNormAlias = new Map();
  const setOnce = (map, key, val) => { if (key && !map.has(key)) map.set(key, val); };

  for (const doc of docs) {
    byExactDocKey.set(doc.doc_key, doc);
    setOnce(byExactPn, doc.primary_pn, doc);
    setOnce(byNormDocKey, normalizeLookupKey(doc.doc_key), doc);
    setOnce(byNormPn, normalizeLookupKey(doc.primary_pn), doc);
  }
  for (const alias of aliases) {
    const doc = byExactDocKey.get(alias.doc_key);
    if (!doc) continue;
    setOnce(byExactAlias, alias.alias_value, doc);
    setOnce(byNormAlias, normalizeLookupKey(alias.alias_value), doc);
  }

  const matchedDocs = [];
  const seenDocKeys = new Set();
  const notFound = [];
  for (const req of requestedKeys) {
    const redirected = resolveDocKey(db, caseId, claimNo, req);
    const normReq = normalizeLookupKey(req);
    const doc = byExactDocKey.get(redirected) ?? byExactDocKey.get(req) ?? byExactPn.get(req)
      ?? byNormDocKey.get(normReq) ?? byNormPn.get(normReq) ?? byExactAlias.get(req) ?? byNormAlias.get(normReq) ?? null;
    if (!doc) notFound.push(req);
    else if (!seenDocKeys.has(doc.doc_key)) {
      seenDocKeys.add(doc.doc_key);
      matchedDocs.push(doc);
    }
  }

  let hitsByDoc = new Map();
  let evalsByDoc = new Map();
  if (matchedDocs.length > 0) {
    const placeholders = matchedDocs.map(() => "?").join(", ");
    const keys = matchedDocs.map((d) => d.doc_key);
    hitsByDoc = groupByDocKey(plainRows(
      db.prepare(`SELECT doc_key, database, round FROM document_library_hits WHERE case_id = ? AND claim_no = ? AND doc_key IN (${placeholders}) ORDER BY database ASC, round ASC`).all(caseId, claimNo, ...keys),
    ));
    evalsByDoc = groupByDocKey(plainRows(
      db.prepare(`SELECT * FROM feature_evaluations WHERE case_id = ? AND claim_no = ? AND doc_key IN (${placeholders}) ORDER BY doc_key ASC, database ASC, feature_id ASC`).all(caseId, claimNo, ...keys),
    ));
  }

  const documents = matchedDocs.map((doc) => {
    const libLabels = [...new Set((hitsByDoc.get(doc.doc_key) ?? []).map((h) => `${h.database} R${h.round}`))];
    const { featureCells } = buildFeatureCells(doc, evalsByDoc.get(doc.doc_key) ?? []);
    return {
      doc_key: doc.doc_key,
      display_pn: doc.primary_pn,
      raw_pn_id: doc.raw_pn_id,
      title: doc.title,
      verdict_type: doc.verdict_type,
      primary_database: doc.evaluated_database,
      libraries_hit: libLabels,
      doc_profile: formatSummaryDocProfile(doc),
      disclosed_features: parseJsonArray(doc.disclosed_features_json),
      missing_features: parseJsonArray(doc.missing_features_json),
      features: compactFeatureCells(featureCells, { includeNotDisclosed }),
    };
  });

  return { ok: true, case_id: caseId, claim_no: claimNo, documents, not_found: notFound };
}

export function handleSummary(db, args) {
  const action = args?.action;
  const caseId = String(args?.case_id ?? "").trim();
  const claimNo = Number(args?.claim_no ?? 1);
  if (!caseId) fail("INVALID_INPUT", "case_id is required.");
  if (!Number.isSafeInteger(claimNo) || claimNo < 1) fail("INVALID_INPUT", "claim_no must be a positive integer.");

  const caseRow = plainRow(db.prepare("SELECT * FROM cases WHERE case_id = ?").get(caseId));
  if (!caseRow) fail("CASE_NOT_FOUND", `Case '${caseId}' not found.`);

  if (action === "get_workflow_status") {
    const claimCount = plainRow(db.prepare("SELECT COUNT(*) AS cnt FROM case_claims WHERE case_id = ?").get(caseId)).cnt;
    const analysis = plainRow(db.prepare("SELECT status, technical_field, pre_search_ck_json FROM claim_analyses WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo));
    const elements = plainRows(db.prepare("SELECT classified_at, keywords_at FROM search_elements WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo));
    const scope = loadClaimScope(db, caseId, claimNo);
    const baseline = plainRow(db.prepare("SELECT element_id FROM semantic_baselines WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo));
    const evalIdSet = new Set(scope.evaluation_features.map((f) => String(f.feature_id)));
    const boundPreSearchCkCount = scope.pre_search_ck_list.filter((item) => evalIdSet.has(String(item.feature_id))).length;
    const libs = plainRows(db.prepare("SELECT database, library_status, stop_reason, preliminary FROM library_runs WHERE case_id = ? AND claim_no = ? ORDER BY database ASC").all(caseId, claimNo));
    const docsForStatus = plainRows(db.prepare("SELECT doc_key, primary_pn, status, verdict_type, evaluated_database, disclosed_features_json FROM patent_documents WHERE case_id = ? AND claim_no = ? AND status = 'evaluated'").all(caseId, claimNo));
    const evalsByDocForStatus = groupByDocKey(plainRows(db.prepare("SELECT doc_key, database, feature_id, status FROM feature_evaluations WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo)));
    const statusGroupVerdicts = computeClaimGroupVerdicts({ scope, docs: docsForStatus, evalsByDoc: evalsByDocForStatus });
    const statusArb = loadArbitrationStateForSummary(db, caseId, claimNo);
    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      target_claims: scope.target_claims,
      title: caseRow.title,
      cutoff_date: caseRow.cutoff_date,
      stages: {
        application: { done: claimCount > 0, claim_count: claimCount, status: caseRow.status },
        analysis: { done: Boolean(analysis), status: analysis?.status ?? "pending", elements_total: elements.length },
        classifications: {
          done: elements.length > 0 && elements.every((e) => e.classified_at !== null),
          classified: elements.filter((e) => e.classified_at !== null).length,
          total: elements.length,
        },
        keywords: {
          done: elements.length > 0 && elements.every((e) => e.keywords_at !== null),
          completed: elements.filter((e) => e.keywords_at !== null).length,
          total: elements.length,
        },
        charter: {
          done: scope.all_features.some((f) => Number(f.claim_no) === claimNo),
          features_total: scope.evaluation_features.length,
          pre_search_ck_pending: !baseline && parseJsonArray(analysis?.pre_search_ck_json).length > 0 && boundPreSearchCkCount === 0,
        },
        baseline: { done: Boolean(baseline), element_id: baseline?.element_id ?? null },
        libraries: libs.map((l) => ({
          database: l.database,
          library_status: l.library_status,
          stop_reason: l.stop_reason,
          preliminary: l.preliminary === 1,
        })),
        ck_reassessment: {
          needed: statusGroupVerdicts.needs_ck_reassessment && !(statusArb.status === "qualified" && statusArb.winning_verdict?.all_target_claims_refuted === true),
          unassessed_gaps: statusGroupVerdicts.unassessed_gaps.length,
          requires_search_features: statusGroupVerdicts.requires_search_features,
          assessed_count: scope.post_search_ck_list.length,
        },
        arbitration: {
          done: statusArb.status === "qualified" || statusArb.status === "all_disqualified",
          status: statusArb.status,
          generation: statusArb.generation,
          total_packs: statusArb.total_packs,
          completed_packs: statusArb.completed_packs,
          recheck_required_packs: statusArb.recheck_required_packs,
          winning_pack_id: statusArb.winning_verdict?.pack_id ?? null,
        },
      },
    };
  }

  if (action === "get_document_evidence") return handleGetDocumentEvidence(db, caseId, claimNo, args);

  if (action === "get_case_summary") {
    const detail = args?.detail === "full" ? "full" : "compact";
    const maxCandidateDocs = Number.isSafeInteger(args?.max_candidate_docs) && args.max_candidate_docs >= 0
      ? Math.min(args.max_candidate_docs, SUMMARY_CFG.maxCandidateDocsCap)
      : SUMMARY_CFG.defaultMaxCandidateDocs;
    const maxAttentionItems = Number.isSafeInteger(args?.max_attention_items) && args.max_attention_items >= 1
      ? Math.min(args.max_attention_items, SUMMARY_CFG.maxAttentionItemsCap)
      : SUMMARY_CFG.defaultMaxAttentionItems;
    const maxD1Candidates = Number.isSafeInteger(args?.max_d1_candidates) && args.max_d1_candidates >= 1
      ? Math.min(args.max_d1_candidates, WORKFLOW_CONFIG.synthesisAndSetCover.maxD1CandidatesCap)
      : WORKFLOW_CONFIG.synthesisAndSetCover.defaultMaxD1Candidates;

    const scope = loadClaimScope(db, caseId, claimNo);
    const analysisRow = plainRow(db.prepare("SELECT algorithm_flow FROM claim_analyses WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo));
    const targetFeatures = scope.active_target_features;
    const evalFeatureIdSet = new Set(scope.evaluation_features.map((f) => String(f.feature_id)));
    const docs = plainRows(db.prepare("SELECT * FROM patent_documents WHERE case_id = ? AND claim_no = ? ORDER BY doc_key ASC").all(caseId, claimNo));
    const hits = plainRows(db.prepare("SELECT * FROM document_library_hits WHERE case_id = ? AND claim_no = ? ORDER BY database ASC, round ASC").all(caseId, claimNo));
    const evals = plainRows(db.prepare("SELECT * FROM feature_evaluations WHERE case_id = ? AND claim_no = ? ORDER BY doc_key ASC, database ASC, feature_id ASC").all(caseId, claimNo));
    const libRuns = plainRows(db.prepare("SELECT * FROM library_runs WHERE case_id = ? AND claim_no = ? ORDER BY database ASC").all(caseId, claimNo));
    const rounds = plainRows(db.prepare("SELECT database, round, session_id, total_hits FROM search_rounds WHERE case_id = ? AND claim_no = ? ORDER BY database ASC, round ASC").all(caseId, claimNo));

    const hitsByDoc = groupByDocKey(hits);
    const evalsByDoc = groupByDocKey(evals);
    const arbitration = loadArbitrationStateForSummary(db, caseId, claimNo);
    const disqXSet = new Set((arbitration.disqualified_x_doc_keys ?? []).map(String));
    const arbiterExposedGaps = arbitration.all_disqualified
      ? loadArbiterReboundSignals(db, caseId, claimNo).arbiter_exposed_gaps
      : [];
    const mergedMatrix = [];
    const conflicts = [];
    const xDocuments = [];
    const yDocuments = [];
    const xyDocs = [];
    const unavailableDocs = [];
    const verdictCounts = { X: 0, Y: 0, A: 0 };

    for (const doc of docs) {
      const libLabels = [...new Set((hitsByDoc.get(doc.doc_key) ?? []).map((h) => `${h.database} R${h.round}`))];
      if (doc.status === "unavailable") {
        unavailableDocs.push({ doc_key: doc.doc_key, display_pn: doc.primary_pn, title: doc.title, sim_val: doc.sim_val, reason: doc.unavailable_reason, libraries: libLabels });
        continue;
      }
      if (doc.status !== "evaluated") continue;

      const { featureCells, docConflicts } = buildFeatureCells(doc, evalsByDoc.get(doc.doc_key) ?? []);
      if (docConflicts.length > 0) conflicts.push({ doc_key: doc.doc_key, display_pn: doc.primary_pn, features: docConflicts });
      const effectiveVerdictType = doc.verdict_type === "X" && disqXSet.has(String(doc.doc_key)) ? "Y" : doc.verdict_type;
      const disqualifiedX = effectiveVerdictType !== doc.verdict_type;
      if (effectiveVerdictType === "X" || effectiveVerdictType === "Y" || effectiveVerdictType === "A") {
        verdictCounts[effectiveVerdictType] += 1;
      }

      const row = {
        doc_key: doc.doc_key,
        display_pn: doc.primary_pn,
        raw_pn_id: doc.raw_pn_id,
        title: doc.title,
        verdict_type: effectiveVerdictType,
        ...(disqualifiedX ? { disqualified_x: true } : {}),
        primary_database: doc.evaluated_database,
        libraries_hit: libLabels,
        field_proximity: doc.field_proximity || "unknown",
        problem_alignment: doc.problem_alignment || "unknown",
        d1_fitness: doc.d1_fitness || "unknown",
        combination_barriers: doc.combination_barriers || "",
        sim_val: doc.sim_val,
        disclosed_features: parseJsonArray(doc.disclosed_features_json),
        missing_features: parseJsonArray(doc.missing_features_json),
        features: featureCells,
      };
      mergedMatrix.push(row);

      if (effectiveVerdictType === "X" || effectiveVerdictType === "Y") {
        let explicitCount = 0;
        let substantiveCount = 0;
        const disclosedFromCells = [];
        for (const [fid, cell] of Object.entries(featureCells)) {
          if (cell.database !== doc.evaluated_database) continue;
          if (!evalFeatureIdSet.has(fid)) continue;
          if (cell.status !== "disclosed" && cell.status !== "disclosed_ck") continue;
          disclosedFromCells.push(fid);
          const rawMode = String(cell.disclosure_mode || "").trim();
          const mode = rawMode || STATUS_POLICY[cell.status]?.defaultMode || "";
          if (mode === "explicit") explicitCount += 1;
          else if (mode === "substantive" || mode === "direct_substitution") substantiveCount += 1;
        }
        const filteredRowDisclosed = row.disclosed_features.filter((fid) => evalFeatureIdSet.has(String(fid)));
        xyDocs.push({
          doc_key: doc.doc_key,
          display_pn: doc.primary_pn,
          title: doc.title,
          verdict_type: effectiveVerdictType,
          primary_database: doc.evaluated_database,
          libraries_hit: libLabels,
          field_proximity: doc.field_proximity || "unknown",
          problem_alignment: doc.problem_alignment || "unknown",
          d1_fitness: doc.d1_fitness || "unknown",
          combination_barriers: doc.combination_barriers || "",
          sim_val: doc.sim_val,
          disclosed_feature_ids: [...new Set([...filteredRowDisclosed, ...disclosedFromCells])],
          explicit_count: explicitCount,
          substantive_count: substantiveCount,
        });
      }

      if (effectiveVerdictType === "X") {
        xDocuments.push({
          doc_key: doc.doc_key,
          display_pn: doc.primary_pn,
          primary_database: doc.evaluated_database,
          libraries_hit: libLabels,
          disclosed_features: row.disclosed_features,
          citations: Object.fromEntries(row.disclosed_features.map((fid) => [fid, featureCells[fid]?.paragraphs ?? []])),
        });
      } else if (effectiveVerdictType === "Y") {
        yDocuments.push({
          doc_key: doc.doc_key,
          display_pn: doc.primary_pn,
          primary_database: doc.evaluated_database,
          field_proximity: doc.field_proximity || "unknown",
          problem_alignment: doc.problem_alignment || "unknown",
          d1_fitness: doc.d1_fitness || "unknown",
          combination_barriers: doc.combination_barriers || "",
          sim_val: doc.sim_val,
          disclosed_feature_ids: row.disclosed_features,
          missing_feature_ids: row.missing_features,
          libraries_hit: libLabels,
        });
      }
    }

    const isCompact = detail === "compact";
    const compactTextCap = isCompact ? SUMMARY_CFG.compactTextCap : 0;
    const cover = computeEffectiveCover(targetFeatures, xDocuments, yDocuments, { maxTextLen: compactTextCap });
    const effectiveDocsForVerdicts = docs.map((d) => (
      d.verdict_type === "X" && disqXSet.has(String(d.doc_key))
        ? { ...d, verdict_type: "Y" }
        : d
    ));
    const groupVerdicts = computeClaimGroupVerdicts({
      scope,
      docs: effectiveDocsForVerdicts,
      evalsByDoc,
      disqualifiedXDocKeys: disqXSet,
    });
    const reconciledEffective = applyArbitrationToVerdicts({ baseGroupVerdicts: groupVerdicts, arbitrationSummary: arbitration });
    const uncoveredInventivePoints = [...new Set([...cover.uncovered_inventive_points, ...arbiterExposedGaps])];
    const completeInventiveCover = cover.complete_inventive_cover
      && !reconciledEffective.disqualified_by_arbiter
      && uncoveredInventivePoints.length === 0;
    const mergedGapTargets = [...new Set([...groupVerdicts.effective_uncovered_search_targets, ...arbiterExposedGaps])];
    const summaryGapSplit = splitGapsByClaimScope(mergedGapTargets, scope.primary_feature_ids);
    const d1Combinations = solveD1AnchoredCombinations({
      targetFeatures,
      evaluationFeatures: scope.evaluation_features,
      primaryFeatureIds: scope.primary_feature_ids,
      primaryClaimNo: claimNo,
      targetClaims: scope.target_claims,
      perClaimFeatures: scope.per_claim_features,
      perClaimBranches: scope.per_claim_branches,
      preSearchCkIds: scope.pre_search_ck_ids,
      postSearchCkMap: scope.post_search_ck_map,
      evaluatedDocs: xyDocs,
      maxD1Candidates,
      maxTitleLen: compactTextCap,
    });
    const selectedDocuments = selectDocuments({
      mergedMatrix,
      xDocuments,
      independentXDocKeys: groupVerdicts.independent_x_doc_keys,
      cover,
      d1Combinations,
      targetFeatures,
      maxCandidateDocs,
      maxTextLen: compactTextCap,
    });
    const selectedKeySet = new Set(selectedDocuments.map((d) => d.doc_key));
    const omittedD1KeySet = new Set();
    for (const pkg of d1Combinations) {
      if (pkg.d1?.doc_key && !selectedKeySet.has(pkg.d1.doc_key)) omittedD1KeySet.add(pkg.d1.doc_key);
      for (const s of pkg.supplemental_docs ?? []) {
        if (s.doc_key && !selectedKeySet.has(s.doc_key)) omittedD1KeySet.add(s.doc_key);
      }
    }
    const omittedD1DocKeys = isCompact ? [...omittedD1KeySet].sort(compareStringsAsc) : [];

    const libStatsMap = new Map();
    for (const h of hits) {
      let st = libStatsMap.get(h.database);
      if (!st) libStatsMap.set(h.database, (st = { full_text_read: 0, reused_evaluated: 0, reused_irrelevant: 0, reused_unavailable: 0, skipped_locked: 0 }));
      if (h.action === "evaluated" || h.action === "irrelevant") st.full_text_read += 1;
      else if (h.action === "reused_evaluated" || h.action === "reused_irrelevant" || h.action === "reused_unavailable" || h.action === "skipped_locked") st[h.action] += 1;
    }

    const libraries = libRuns.map((l) => {
      const libRounds = rounds.filter((r) => r.database === l.database);
      return {
        database: l.database,
        library_status: l.library_status,
        stop_reason: l.stop_reason,
        preliminary: l.preliminary === 1,
        notes: isCompact ? truncateText(l.notes, SUMMARY_CFG.compactTextCap) : l.notes,
        rounds: libRounds.length,
        sessions: libRounds.map((r) => r.session_id),
        stats: libStatsMap.get(l.database) ?? { full_text_read: 0, reused_evaluated: 0, reused_irrelevant: 0, reused_unavailable: 0, skipped_locked: 0 },
      };
    });

    const verdictByDocKey = new Map(mergedMatrix.map((row) => [row.doc_key, row.verdict_type]));
    const conflictRank = (dk) => {
      const v = verdictByDocKey.get(dk);
      return v === "X" ? 0 : v === "Y" ? 1 : v === "A" ? 2 : 3;
    };
    const outConflicts = isCompact
      ? [...conflicts]
        .sort((a, b) => conflictRank(a.doc_key) - conflictRank(b.doc_key))
        .slice(0, maxAttentionItems)
        .map((c) => ({
          doc_key: c.doc_key,
          display_pn: c.display_pn,
          features: c.features.map((f) => ({
            feature_id: f.feature_id,
            primary_database: f.primary_database,
            disagreements: f.disagreements.map((d) => formatCompactCell(d, SUMMARY_CFG.compactTextCap)),
          })),
        }))
      : conflicts;
    const outUnavailable = isCompact
      ? unavailableDocs.slice(0, maxAttentionItems).map((u) => ({
        ...u,
        title: truncateText(u.title, SUMMARY_CFG.compactTextCap),
        reason: truncateText(u.reason, SUMMARY_CFG.compactTextCap),
      }))
      : unavailableDocs;
    const totalReused = hits.filter((h) => h.action === "reused_evaluated" || h.action === "reused_irrelevant" || h.action === "reused_unavailable").length;
    const totalFullTextRead = hits.filter((h) => h.action === "evaluated" || h.action === "irrelevant").length;

    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      target_claims: scope.target_claims,
      summary_detail: detail,
      algorithm_flow: analysisRow?.algorithm_flow || "",
      title: caseRow.title,
      cutoff_date: caseRow.cutoff_date,
      libraries,
      scope_semantics: {
        primary_claim_no: claimNo,
        target_claims: scope.target_claims,
        x_requires_all_target_claims: true,
        independent_x_requires_primary_claim: true,
        substantive_counts_as_disclosed: true,
        same_coverage_means_bitmask_only: true,
      },
      x_documents: xDocuments,
      independent_x_documents: groupVerdicts.independent_x_documents,
      y_combinations: cover.best_combinations,
      d1_combinations: d1Combinations,
      complete_inventive_cover: completeInventiveCover,
      uncovered_inventive_points: uncoveredInventivePoints,
      independent_gaps: summaryGapSplit.independent_gaps,
      dependent_gaps: summaryGapSplit.dependent_gaps,
      unclosed_non_inventive_features: groupVerdicts.unclosed_non_inventive_features,
      uncovered_all_features: cover.uncovered_all_features,
      common_knowledge: {
        pre_search_certain_ck: scope.pre_search_ck_list,
        post_search_reassessments: scope.post_search_ck_list,
        needs_ck_reassessment: groupVerdicts.needs_ck_reassessment,
        unassessed_gaps: groupVerdicts.unassessed_gaps,
        requires_search_features: reconciledEffective.requires_search_features,
      },
      arbitration: isCompact ? compactArbitrationForSummary(arbitration, compactTextCap) : arbitration,
      effective_verdict: reconciledEffective,
      manual_attention: {
        unavailable_documents: outUnavailable,
        unavailable_documents_total: unavailableDocs.length,
        max_rounds_libraries: libraries.filter((l) => l.stop_reason === "max_rounds").map((l) => l.database),
        preliminary_libraries: libraries.filter((l) => l.preliminary).map((l) => l.database),
        conflicts: outConflicts,
        conflicts_total: conflicts.length,
      },
      dedup_stats: {
        unique_documents: docs.length,
        evaluated_documents: mergedMatrix.length,
        verdict_counts: verdictCounts,
        irrelevant_documents: docs.filter((d) => d.status === "irrelevant").length,
        unavailable_documents: unavailableDocs.length,
        reading_documents: docs.filter((d) => d.status === "reading").length,
        total_full_text_reads: totalFullTextRead,
        duplicate_reads_prevented: totalReused,
      },
      selected_documents: selectedDocuments,
      omitted_d1_doc_keys: omittedD1DocKeys,
      omitted_matrix_documents: isCompact ? Math.max(0, mergedMatrix.length - selectedDocuments.length) : 0,
      ...(isCompact ? {} : { merged_matrix: mergedMatrix }),
    };
  }

  fail("INVALID_INPUT", `Unsupported pw_summary action: '${action}'.`);
}
