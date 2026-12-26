/**
 * Blind full-text final arbitration engine split across two isolated tools:
 * - `pw_arbiter` (`handleArbiter`): blind arbiter ONLY (`get_arbitration_brief`, `submit_arbitration`).
 * - `pw_arbiter_coord` (`handleArbiterCoord`): orchestrator ONLY (`prepare_arbitration_packs`, `get_arbitration_summary`).
 *
 * Isolates final Three-Step Method adjudication from upstream `patent-reader`
 * summaries/verdicts to eliminate confirmation bias, adds a zero-spoiler
 * Phase-1 -> Phase-2 `[NNNN]` paragraph coordinate safety net for long patents,
 * integrates winning post-search CK assessments atomically once a generation
 * settles, and opens targeted rebound gaps when every candidate pack fails.
 */
import {
  assignNeutralLabels,
  computeBlindRecheckPrompts,
  computeCandidatePoolDigest,
  resolveBestFullTextPnId,
  selectArbitrationPacks,
} from "./arbiter-packs.mjs";
import { computeEffectiveCover, formatScopeFeature, loadClaimScope } from "./claim-scope.mjs";
import { computeDocProfileScore, TERM_LEXICON, WORKFLOW_CONFIG } from "./config.mjs";
import { plainRow, plainRows, withImmediateTransaction } from "./db.mjs";
import {
  CITATION_SOURCE_LEAK_RE,
  isPlaceholderEquivalence,
  normalizeParagraphRef,
  PARAGRAPH_REF_LEAK_RE,
  parseSemanticSpecJson,
  resolveDisclosureMode,
  STATUS_POLICY,
  stripParagraphRefs,
} from "./disclosure-policy.mjs";
import { resolveDocKey } from "./doc-clusters.mjs";
import { fail } from "./errors.mjs";
import { solveD1AnchoredCombinations } from "./set-cover.mjs";

const FINAL_VERDICTS = new Set(["qualified_x", "qualified_y", "qualified_y_with_ck", "disqualified"]);
const VERDICT_RANK = Object.freeze({
  qualified_x: 3,
  qualified_y: 2,
  qualified_y_with_ck: 1,
  disqualified: 0,
});
const DISQUALIFICATION_CODES = new Set([
  "wrong_field_d1",
  "false_disclosure_in_reader",
  "cross_embodiment_stitching",
  "different_role_in_secondary",
  "teaching_away_or_incompatible",
  "unexpected_technical_effect",
  "unbridgeable_feature_gap",
]);
const HAN_RE = /\p{Script=Han}/u;
const HAN_GLOBAL_RE = /\p{Script=Han}/gu;
const PUNCT_AND_WS_RE = /[\p{P}\p{S}\s]+/gu;

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

function stripPunctAndWs(text) {
  return String(text ?? "").replace(PUNCT_AND_WS_RE, "").toLowerCase();
}

function extractEnglishContentTokens(text) {
  const matches = String(text ?? "").toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  return [...new Set(matches.filter((tok) => !TERM_LEXICON.meaningStopWordsEn.has(tok)))];
}

function isCircularProblemSnippet(problemText, problemFlat, problemTokens, candidateText, minSnippet) {
  const raw = String(candidateText ?? "").trim();
  if (!raw) return false;
  const featFlat = stripPunctAndWs(raw);
  if (!featFlat) return false;
  if (featFlat.length >= minSnippet && problemFlat.includes(featFlat)) {
    return true;
  }
  const hanChars = (raw.match(HAN_GLOBAL_RE) ?? []).length;
  if (hanChars >= 4 && HAN_RE.test(raw) && problemFlat.includes(featFlat)) {
    return true;
  }
  if (!HAN_RE.test(raw)) {
    const featTokens = extractEnglishContentTokens(raw);
    if (featTokens.length >= 2) {
      let overlap = 0;
      for (const tok of featTokens) {
        if (problemTokens.has(tok)) overlap += 1;
      }
      if (overlap / featTokens.length >= 0.75) return true;
    }
  }
  return false;
}

function loadXyDocsForPool(db, caseId, claimNo, scope) {
  const evalFeatureIdSet = new Set(scope.evaluation_features.map((f) => String(f.feature_id)));
  const docs = plainRows(
    db.prepare(`
      SELECT * FROM patent_documents
      WHERE case_id = ? AND claim_no = ? AND status = 'evaluated' AND verdict_type IN ('X', 'Y')
      ORDER BY doc_key ASC
    `).all(caseId, claimNo),
  );
  if (docs.length === 0) return [];
  const evals = plainRows(
    db.prepare("SELECT * FROM feature_evaluations WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo),
  );
  const hits = plainRows(
    db.prepare("SELECT doc_key, database, round FROM document_library_hits WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo),
  );
  const evalsByDoc = new Map();
  for (const ev of evals) {
    if (!evalsByDoc.has(ev.doc_key)) evalsByDoc.set(ev.doc_key, []);
    evalsByDoc.get(ev.doc_key).push(ev);
  }
  const hitsByDoc = new Map();
  for (const h of hits) {
    if (!hitsByDoc.has(h.doc_key)) hitsByDoc.set(h.doc_key, []);
    hitsByDoc.get(h.doc_key).push(`${h.database} R${h.round}`);
  }
  return docs.map((doc) => {
    const primaryEvals = (evalsByDoc.get(doc.doc_key) ?? []).filter((e) => e.database === doc.evaluated_database);
    let explicitCount = 0;
    let substantiveCount = 0;
    const disclosed = [];
    for (const ev of primaryEvals) {
      if (!evalFeatureIdSet.has(String(ev.feature_id))) continue;
      if (ev.status !== "disclosed" && ev.status !== "disclosed_ck") continue;
      disclosed.push(String(ev.feature_id));
      const mode = String(ev.disclosure_mode || "").trim() || STATUS_POLICY[ev.status]?.defaultMode || "";
      if (mode === "explicit") explicitCount += 1;
      else if (mode === "substantive" || mode === "direct_substitution") substantiveCount += 1;
    }
    const storedDisclosed = parseJsonArray(doc.disclosed_features_json).map(String).filter((fid) => evalFeatureIdSet.has(fid));
    return {
      doc_key: doc.doc_key,
      display_pn: doc.primary_pn,
      raw_pn_id: doc.raw_pn_id,
      title: doc.title,
      verdict_type: doc.verdict_type,
      primary_database: doc.evaluated_database,
      libraries_hit: [...new Set(hitsByDoc.get(doc.doc_key) ?? [])],
      field_proximity: doc.field_proximity || "unknown",
      problem_alignment: doc.problem_alignment || "unknown",
      d1_fitness: doc.d1_fitness || "unknown",
      combination_barriers: doc.combination_barriers || "",
      sim_val: doc.sim_val,
      disclosed_feature_ids: [...new Set([...storedDisclosed, ...disclosed])],
      explicit_count: explicitCount,
      substantive_count: substantiveCount,
    };
  });
}

function loadCumulativeDisqualifiedX(db, caseId, claimNo) {
  const rows = plainRows(
    db.prepare(`
      SELECT p.candidate_doc_keys_json
      FROM arbitration_packs p
      JOIN arbitration_verdicts v
        ON v.case_id = p.case_id AND v.claim_no = p.claim_no AND v.pack_id = p.pack_id
      WHERE p.case_id = ? AND p.claim_no = ?
        AND p.pack_type = 'x_verify'
        AND p.status = 'completed'
        AND v.final_verdict = 'disqualified'
    `).all(caseId, claimNo),
  );
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    for (const rawDk of parseJsonArray(row.candidate_doc_keys_json)) {
      const canonical = resolveDocKey(db, caseId, claimNo, String(rawDk));
      if (canonical && !seen.has(canonical)) {
        seen.add(canonical);
        out.push(canonical);
      }
    }
  }
  return out;
}

function buildDisplayPnMap(db, caseId, claimNo) {
  const docs = plainRows(
    db.prepare("SELECT doc_key, primary_pn FROM patent_documents WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo),
  );
  const map = new Map(docs.map((d) => [d.doc_key, d.primary_pn]));
  const redirects = plainRows(
    db.prepare("SELECT old_doc_key, new_doc_key FROM doc_key_redirects WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo),
  );
  for (const r of redirects) {
    const resolved = resolveDocKey(db, caseId, claimNo, r.old_doc_key);
    if (map.has(resolved) && !map.has(r.old_doc_key)) {
      map.set(r.old_doc_key, map.get(resolved));
    }
  }
  return map;
}

function buildWinningSummary(packRows, verdictRows, docDisplayPnMap, cumulativeDisqualifiedX = [], resolveKey = (k) => k) {
  if (packRows.length === 0) {
    return {
      status: "not_started",
      generation: 0,
      total_packs: 0,
      completed_packs: 0,
      recheck_required_packs: 0,
      winning_verdict: null,
      disqualified_x_doc_keys: [...cumulativeDisqualifiedX],
      all_disqualified: false,
      rebound_recommendation: null,
      packs: [],
    };
  }
  const generation = Number(packRows[0].generation);
  const verdictByPack = new Map(verdictRows.map((v) => [v.pack_id, v]));
  const completedVerdicts = packRows
    .filter((p) => p.status === "completed" && verdictByPack.has(p.pack_id))
    .map((p) => ({ pack: p, verdict: verdictByPack.get(p.pack_id) }));

  const recheckCount = packRows.filter((p) => p.status === "recheck_required").length;
  const disqualifiedX = [...cumulativeDisqualifiedX];
  for (const { pack, verdict } of completedVerdicts) {
    if (pack.pack_type === "x_verify" && verdict.final_verdict === "disqualified") {
      for (const dk of parseJsonArray(pack.candidate_doc_keys_json)) {
        const canonical = resolveKey(String(dk));
        if (canonical && !disqualifiedX.includes(canonical)) disqualifiedX.push(canonical);
      }
    }
  }

  const qualified = completedVerdicts
    .filter(({ verdict }) => verdict.final_verdict !== "disqualified")
    .sort((a, b) => {
      const aIsX = a.verdict.final_verdict === "qualified_x" ? 1 : 0;
      const bIsX = b.verdict.final_verdict === "qualified_x" ? 1 : 0;
      if (bIsX !== aIsX) return bIsX - aIsX;
      const closedDiff = Number(b.verdict.all_target_claims_refuted) - Number(a.verdict.all_target_claims_refuted);
      if (closedDiff !== 0) return closedDiff;
      const rankDiff = (VERDICT_RANK[b.verdict.final_verdict] ?? 0) - (VERDICT_RANK[a.verdict.final_verdict] ?? 0);
      if (rankDiff !== 0) return rankDiff;
      const aDocs = 1 + parseJsonArray(a.verdict.confirmed_supp_doc_keys_json).length;
      const bDocs = 1 + parseJsonArray(b.verdict.confirmed_supp_doc_keys_json).length;
      if (aDocs !== bDocs) return aDocs - bDocs;
      if (b.verdict.confidence_score !== a.verdict.confidence_score) {
        return b.verdict.confidence_score - a.verdict.confidence_score;
      }
      return Number(a.pack.pack_rank) - Number(b.pack.pack_rank);
    });

  const allCompleted = completedVerdicts.length === packRows.length;
  const allDisqualified = allCompleted && qualified.length === 0;
  let status = "pending";
  if (qualified.length > 0 && allCompleted) status = "qualified";
  else if (qualified.length > 0 && recheckCount === 0) status = "qualified_partial";
  else if (allDisqualified) status = "all_disqualified";

  const formatVerdict = ({ pack, verdict }) => {
    const resolvedD1 = verdict.confirmed_d1_doc_key ? resolveKey(String(verdict.confirmed_d1_doc_key)) : "";
    const suppKeys = parseJsonArray(verdict.confirmed_supp_doc_keys_json).map((dk) => resolveKey(String(dk)));
    return {
      pack_id: pack.pack_id,
      pack_type: pack.pack_type,
      final_verdict: verdict.final_verdict,
      confidence_score: Number(verdict.confidence_score),
      phase: Number(verdict.phase),
      confirmed_d1_doc_key: resolvedD1,
      confirmed_d1_display_pn: docDisplayPnMap.get(resolvedD1) ?? docDisplayPnMap.get(verdict.confirmed_d1_doc_key) ?? resolvedD1,
      confirmed_supp_doc_keys: suppKeys,
      confirmed_supp_display_pns: suppKeys.map((dk) => docDisplayPnMap.get(dk) ?? dk),
      d1_qualification_note: verdict.d1_qualification_note,
      distinguishing_features: parseJsonArray(verdict.distinguishing_features_json),
      objective_technical_problem: verdict.objective_technical_problem,
      combination_motivation: verdict.combination_motivation,
      compatibility_and_teaching_away: verdict.compatibility_and_teaching_away,
      unexpected_effect_assessment: verdict.unexpected_effect_assessment,
      disqualification_code: verdict.disqualification_code,
      rebound_search_direction: verdict.rebound_search_direction,
      verified_features: parseJsonArray(verdict.verified_features_json),
      residual_ck: parseJsonArray(verdict.residual_ck_json),
      per_claim_verdicts: parseJsonArray(verdict.per_claim_verdicts_json),
      all_target_claims_refuted: verdict.all_target_claims_refuted === 1,
    };
  };

  let reboundRecommendation = null;
  if (allDisqualified) {
    const exposedGaps = new Set();
    const directions = new Set();
    for (const { verdict } of completedVerdicts) {
      if (verdict.rebound_search_direction) directions.add(verdict.rebound_search_direction);
      for (const df of parseJsonArray(verdict.distinguishing_features_json)) {
        if (df) exposedGaps.add(String(df));
      }
      for (const rck of parseJsonArray(verdict.residual_ck_json)) {
        if (rck?.verdict === "requires_search" && rck.feature_id) exposedGaps.add(String(rck.feature_id));
      }
    }
    const maxCycles = WORKFLOW_CONFIG.arbitration.maxReboundCycles;
    reboundRecommendation = {
      should_rebound: generation <= maxCycles,
      generation,
      max_rebound_cycles: maxCycles,
      arbiter_exposed_gaps: [...exposedGaps].sort(),
      rebound_search_directions: [...directions],
      recommended_max_rounds_delta: WORKFLOW_CONFIG.shardingAndStop.arbiterReboundRounds,
    };
  }

  return {
    status,
    generation,
    total_packs: packRows.length,
    completed_packs: completedVerdicts.length,
    recheck_required_packs: recheckCount,
    winning_verdict: qualified.length > 0 ? formatVerdict(qualified[0]) : null,
    disqualified_x_doc_keys: disqualifiedX,
    all_disqualified: allDisqualified,
    rebound_recommendation: reboundRecommendation,
    packs: packRows.map((p) => {
      const v = verdictByPack.get(p.pack_id);
      return {
        pack_id: p.pack_id,
        pack_rank: Number(p.pack_rank),
        pack_type: p.pack_type,
        status: p.status,
        candidate_doc_keys: parseJsonArray(p.candidate_doc_keys_json).map((dk) => resolveKey(String(dk))),
        ...(v ? { final_verdict: v.final_verdict, confidence_score: Number(v.confidence_score), disqualification_code: v.disqualification_code || "" } : {}),
      };
    }),
  };
}

/** Load latest-generation arbitration state for `pw_summary`, `pw_arbiter_coord`, and `pw_search_coord`. */
export function loadArbitrationStateForSummary(db, caseId, claimNo) {
  const cumulativeDisqualifiedX = loadCumulativeDisqualifiedX(db, caseId, claimNo);
  const latestRow = plainRow(
    db.prepare("SELECT MAX(generation) AS gen FROM arbitration_packs WHERE case_id = ? AND claim_no = ?")
      .get(caseId, claimNo),
  );
  const gen = Number(latestRow?.gen ?? 0);
  if (gen <= 0) {
    return buildWinningSummary([], [], new Map(), cumulativeDisqualifiedX);
  }
  const packRows = plainRows(
    db.prepare(`
      SELECT * FROM arbitration_packs
      WHERE case_id = ? AND claim_no = ? AND generation = ?
      ORDER BY pack_rank ASC
    `).all(caseId, claimNo, gen),
  );
  const verdictRows = plainRows(
    db.prepare(`
      SELECT * FROM arbitration_verdicts
      WHERE case_id = ? AND claim_no = ? AND generation = ?
    `).all(caseId, claimNo, gen),
  );
  const docDisplayPnMap = buildDisplayPnMap(db, caseId, claimNo);
  return buildWinningSummary(
    packRows,
    verdictRows,
    docDisplayPnMap,
    cumulativeDisqualifiedX,
    (dk) => resolveDocKey(db, caseId, claimNo, dk),
  );
}

/** Expose arbiter rebound signals (exposed gaps, target round, and disqualified X docs) to `search-handlers.mjs`. */
export function loadArbiterReboundSignals(db, caseId, claimNo, database = null) {
  const state = loadArbitrationStateForSummary(db, caseId, claimNo);
  let exposedGaps = state.all_disqualified
    ? [...(state.rebound_recommendation?.arbiter_exposed_gaps ?? [])]
    : [];
  let reboundTargetRound = 0;

  if (state.all_disqualified && state.generation > 0) {
    const disqRow = plainRow(
      db.prepare(`
        SELECT MAX(updated_at) AS max_ts FROM arbitration_verdicts
        WHERE case_id = ? AND claim_no = ? AND generation = ?
      `).get(caseId, claimNo, state.generation),
    );
    const disqAt = Number(disqRow?.max_ts ?? 0);
    if (disqAt > 0 && exposedGaps.length > 0) {
      const postDisqDocs = plainRows(
        db.prepare(`
          SELECT disclosed_features_json FROM patent_documents
          WHERE case_id = ? AND claim_no = ? AND status = 'evaluated'
            AND verdict_type IN ('X', 'Y') AND updated_at > ?
        `).all(caseId, claimNo, disqAt),
      );
      const closedAfterDisq = new Set();
      for (const d of postDisqDocs) {
        for (const fid of parseJsonArray(d.disclosed_features_json)) {
          closedAfterDisq.add(String(fid));
        }
      }
      if (closedAfterDisq.size > 0) {
        exposedGaps = exposedGaps.filter((fid) => !closedAfterDisq.has(String(fid)));
      }
    }
    if (state.rebound_recommendation?.should_rebound && database && disqAt > 0) {
      const preRow = plainRow(
        db.prepare(`
          SELECT COUNT(*) AS cnt FROM search_rounds
          WHERE case_id = ? AND claim_no = ? AND database = ? AND created_at <= ?
        `).get(caseId, claimNo, database, disqAt),
      );
      const preReboundRounds = Number(preRow?.cnt ?? 0);
      reboundTargetRound = preReboundRounds + WORKFLOW_CONFIG.shardingAndStop.arbiterReboundRounds;
    }
  }

  return {
    generation: state.generation,
    all_disqualified: state.all_disqualified,
    should_rebound: Boolean(state.rebound_recommendation?.should_rebound),
    arbiter_exposed_gaps: exposedGaps,
    disqualified_x_doc_keys: state.disqualified_x_doc_keys,
    rebound_target_round: reboundTargetRound,
  };
}

function validateVerifiedFeatures(db, caseId, claimNo, rawEntries, candidateKeySet, allFeatureIds, violations) {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    violations.push({ rule: "INVALID_VERIFIED_FEATURES", detail: "verified_features must be a non-empty array." });
    return [];
  }
  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < rawEntries.length; i += 1) {
    const e = rawEntries[i];
    const rawDocKey = String(e?.doc_key ?? "").trim();
    const docKey = rawDocKey ? resolveDocKey(db, caseId, claimNo, rawDocKey) : "";
    const fid = String(e?.feature_id ?? "").trim();
    const status = String(e?.status ?? "").trim();
    if (!candidateKeySet.has(docKey)) {
      violations.push({ rule: "UNKNOWN_PACK_DOC", detail: `verified_features[${i}].doc_key '${rawDocKey}' is not in this arbitration pack.` });
      continue;
    }
    if (!allFeatureIds.has(fid)) {
      violations.push({ rule: "UNKNOWN_FEATURE_ID", detail: `verified_features[${i}].feature_id '${fid}' does not exist in this case.` });
      continue;
    }
    const pairKey = `${docKey}|${fid}`;
    if (seen.has(pairKey)) {
      violations.push({ rule: "DUPLICATE_VERIFIED_PAIR", detail: `Duplicate verified_features entry for (${docKey}, ${fid}).` });
      continue;
    }
    seen.add(pairKey);

    const policy = STATUS_POLICY[status];
    if (!policy) {
      violations.push({ rule: "INVALID_STATUS", detail: `verified_features[${i}].status must be disclosed, disclosed_ck, or not_disclosed.` });
      continue;
    }
    const summary = String(e?.evidence_quote_summary ?? "").trim();
    const equivNote = String(e?.equivalence_note ?? "").trim();
    const ckNote = String(e?.common_knowledge ?? "").trim();
    const rejectionNote = String(e?.rejection_note ?? "").trim();
    const rawMode = String(e?.disclosure_mode ?? "").trim();
    const modeCheck = resolveDisclosureMode({ status, rawMode, equivalenceNote: equivNote });
    if (!modeCheck.ok) {
      violations.push({ rule: modeCheck.rule, detail: `(${docKey}, ${fid}): ${modeCheck.detail}` });
    }
    const mode = modeCheck.ok ? modeCheck.mode : "";
    const paragraphs = [];

    if (status === "not_disclosed") {
      const hasRawParas = e?.paragraphs !== undefined && e?.paragraphs !== null
        && (Array.isArray(e.paragraphs) ? e.paragraphs.length > 0 : Boolean(String(e.paragraphs).trim()));
      if (hasRawParas || summary || ckNote) {
        violations.push({
          rule: "NOT_DISCLOSED_MUST_BE_EMPTY",
          detail: `not_disclosed (${docKey}, ${fid}) must have empty paragraphs, evidence_quote_summary, and common_knowledge.`,
        });
      }
      if (equivNote) {
        violations.push({
          rule: "UNEXPECTED_EQUIVALENCE_NOTE",
          detail: `not_disclosed (${docKey}, ${fid}) must not include equivalence_note.`,
        });
      }
      if (rejectionNote && CITATION_SOURCE_LEAK_RE.test(rejectionNote)) {
        violations.push({ rule: "INVALID_SOURCE_CITATION", detail: `rejection_note for (${docKey}, ${fid}) must cite only [NNNN] description paragraphs, not claims/figures/abstracts.` });
      }
    } else {
      const rawParas = Array.isArray(e?.paragraphs) ? e.paragraphs : [];
      if (rawParas.length === 0) {
        violations.push({ rule: "MISSING_PARAGRAPH_CITATION", detail: `(${docKey}, ${fid}) marked '${status}' requires at least one [NNNN] description paragraph.` });
      }
      for (const rp of rawParas) {
        const norm = normalizeParagraphRef(rp);
        if (!norm) {
          violations.push({ rule: "INVALID_PARAGRAPH_REF", detail: `Invalid paragraph citation '${rp}' on (${docKey}, ${fid}).` });
        } else {
          paragraphs.push(norm);
        }
      }
      if (!summary) {
        violations.push({ rule: "MISSING_SUMMARY", detail: `(${docKey}, ${fid}) marked '${status}' requires evidence_quote_summary.` });
      } else if (CITATION_SOURCE_LEAK_RE.test(summary)) {
        violations.push({ rule: "INVALID_SOURCE_CITATION", detail: `evidence_quote_summary for (${docKey}, ${fid}) must cite only [NNNN] description paragraphs.` });
      }
      if (policy.requiresCommonKnowledge && !ckNote) {
        violations.push({ rule: "MISSING_COMMON_KNOWLEDGE", detail: `direct_substitution disclosure (${docKey}, ${fid}) requires common_knowledge note.` });
      }
      if (policy.forbidsCommonKnowledge && ckNote) {
        violations.push({ rule: "UNEXPECTED_COMMON_KNOWLEDGE", detail: `disclosed (${docKey}, ${fid}) must not include common_knowledge; use disclosed_ck instead.` });
      }
      if (status === "disclosed") {
        if (mode === "substantive") {
          if (!equivNote || isPlaceholderEquivalence(equivNote)) {
            violations.push({ rule: "MISSING_EQUIVALENCE_NOTE", detail: `Substantive disclosure (${docKey}, ${fid}) requires a non-placeholder equivalence_note.` });
          } else if (CITATION_SOURCE_LEAK_RE.test(equivNote)) {
            violations.push({ rule: "INVALID_SOURCE_CITATION", detail: `equivalence_note for (${docKey}, ${fid}) must cite only [NNNN] description paragraphs.` });
          }
        } else if (mode === "explicit" && equivNote) {
          violations.push({ rule: "UNEXPECTED_EQUIVALENCE_NOTE", detail: `explicit disclosure (${docKey}, ${fid}) must omit equivalence_note.` });
        }
      } else if (status === "disclosed_ck" && equivNote && CITATION_SOURCE_LEAK_RE.test(equivNote)) {
        violations.push({ rule: "INVALID_SOURCE_CITATION", detail: `equivalence_note for (${docKey}, ${fid}) must cite only [NNNN] description paragraphs.` });
      }
    }

    normalized.push({
      doc_key: docKey,
      feature_id: fid,
      status,
      disclosure_mode: status === "not_disclosed" ? "" : mode,
      paragraphs,
      evidence_quote_summary: summary,
      equivalence_note: equivNote,
      common_knowledge: ckNote,
      rejection_note: rejectionNote,
    });
  }
  return normalized;
}

function computeVerifiedPerClaimVerdicts({ scope, confirmedDocKeys, verifiedFeatures, residualCkMap }) {
  const docSet = new Set(confirmedDocKeys.map(String));
  const disclosedByFeature = new Map();
  for (const row of verifiedFeatures) {
    if (!docSet.has(row.doc_key)) continue;
    if (row.status !== "disclosed" && row.status !== "disclosed_ck") continue;
    if (!disclosedByFeature.has(row.feature_id)) disclosedByFeature.set(row.feature_id, []);
    if (!disclosedByFeature.get(row.feature_id).includes(row.doc_key)) {
      disclosedByFeature.get(row.feature_id).push(row.doc_key);
    }
  }
  const perClaim = [];
  for (const cNo of scope.target_claims) {
    const claimFeats = scope.per_claim_features.get(cNo) ?? [];
    const reqFeats = claimFeats.filter((f) => {
      const fid = String(f.feature_id);
      const isDepPre = f.parent_claim_no !== null && f.parent_claim_no !== undefined;
      if (Number(cNo) !== scope.primary_claim_no && fid.endsWith(".0") && isDepPre && !scope.primary_feature_ids.has(fid)) {
        return false;
      }
      return true;
    });
    const disclosed = [];
    const certainCk = [];
    const ckRefutable = [];
    const unclosed = [];
    for (const f of reqFeats) {
      const fid = String(f.feature_id);
      if (disclosedByFeature.has(fid)) disclosed.push(fid);
      else if (scope.pre_search_ck_ids.has(fid)) certainCk.push(fid);
      else if (residualCkMap.get(fid)?.verdict === "ck_refutable") ckRefutable.push(fid);
      else unclosed.push(fid);
    }
    let verdict = "not_refuted";
    if (reqFeats.length > 0 && unclosed.length === 0) {
      if (certainCk.length === 0 && ckRefutable.length === 0) verdict = "refuted_by_literature";
      else if (disclosed.length > 0) verdict = "refuted_with_ck";
    }
    perClaim.push({
      claim_no: cNo,
      is_primary: Number(cNo) === scope.primary_claim_no,
      verdict,
      disclosed_features: disclosed,
      certain_ck_features: certainCk,
      ck_refutable_features: ckRefutable,
      unclosed_features: unclosed,
    });
  }
  return perClaim;
}

function assertCaseHeader(db, args) {
  const caseId = String(args?.case_id ?? "").trim();
  const claimNo = Number(args?.claim_no ?? 1);
  if (!caseId) fail("INVALID_INPUT", "case_id is required.");
  if (!Number.isSafeInteger(claimNo) || claimNo < 1) fail("INVALID_INPUT", "claim_no must be a positive integer.");
  const caseRow = plainRow(db.prepare("SELECT * FROM cases WHERE case_id = ?").get(caseId));
  if (!caseRow) fail("CASE_NOT_FOUND", `Case '${caseId}' not found.`);
  return { caseId, claimNo };
}

/** Orchestrator-only arbitration tool (`pw_arbiter_coord`): prepare packs and inspect summary. */
export function handleArbiterCoord(db, args) {
  const action = args?.action;
  const { caseId, claimNo } = assertCaseHeader(db, args);

  if (action === "get_arbitration_summary") {
    return { ok: true, case_id: caseId, claim_no: claimNo, ...loadArbitrationStateForSummary(db, caseId, claimNo) };
  }

  if (action === "prepare_arbitration_packs") {
    return withImmediateTransaction(db, () => {
      const scope = loadClaimScope(db, caseId, claimNo);
      const xyDocs = loadXyDocsForPool(db, caseId, claimNo, scope);
      if (xyDocs.length === 0) {
        return {
          ok: true,
          status: "no_candidates",
          case_id: caseId,
          claim_no: claimNo,
          generation: 0,
          packs: [],
        };
      }
      const poolDigest = computeCandidatePoolDigest(xyDocs, scope.pre_search_ck_ids);
      const latestGenRow = plainRow(
        db.prepare("SELECT MAX(generation) AS gen FROM arbitration_packs WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo),
      );
      const currentGen = Number(latestGenRow?.gen ?? 0);
      if (currentGen > 0) {
        const existingPacks = plainRows(
          db.prepare(`
            SELECT * FROM arbitration_packs
            WHERE case_id = ? AND claim_no = ? AND generation = ?
            ORDER BY pack_rank ASC
          `).all(caseId, claimNo, currentGen),
        );
        if (existingPacks.length > 0 && existingPacks[0].pool_digest === poolDigest) {
          return {
            ok: true,
            status: "reused",
            case_id: caseId,
            claim_no: claimNo,
            generation: currentGen,
            pool_digest: poolDigest,
            packs: existingPacks.map((p) => ({
              pack_id: p.pack_id,
              pack_rank: Number(p.pack_rank),
              pack_type: p.pack_type,
              status: p.status,
              candidate_doc_keys: parseJsonArray(p.candidate_doc_keys_json).map((dk) => resolveDocKey(db, caseId, claimNo, String(dk))),
            })),
          };
        }
      }

      const excludedXDocKeys = new Set(loadCumulativeDisqualifiedX(db, caseId, claimNo));
      const xDocs = xyDocs
        .filter((d) => d.verdict_type === "X")
        .sort((a, b) => {
          const scoreDiff = computeDocProfileScore(b) - computeDocProfileScore(a);
          if (scoreDiff !== 0) return scoreDiff;
          const expDiff = Number(b.explicit_count ?? 0) - Number(a.explicit_count ?? 0);
          if (expDiff !== 0) return expDiff;
          return String(a.doc_key).localeCompare(String(b.doc_key));
        });
      const yDocs = xyDocs.filter((d) => d.verdict_type === "Y");
      const cover = computeEffectiveCover(scope.active_target_features, xDocs, yDocs);
      const d1Combinations = solveD1AnchoredCombinations({
        targetFeatures: scope.active_target_features,
        evaluationFeatures: scope.evaluation_features,
        primaryFeatureIds: scope.primary_feature_ids,
        primaryClaimNo: claimNo,
        targetClaims: scope.target_claims,
        perClaimFeatures: scope.per_claim_features,
        preSearchCkIds: scope.pre_search_ck_ids,
        postSearchCkMap: scope.post_search_ck_map,
        evaluatedDocs: xyDocs,
        maxD1Candidates: WORKFLOW_CONFIG.synthesisAndSetCover.defaultMaxD1Candidates,
      });

      const selected = selectArbitrationPacks({
        xDocuments: xDocs,
        excludedXDocKeys,
        d1Combinations,
        yCombinations: cover.best_combinations,
        maxPacks: args?.max_packs,
      });
      const nextGen = currentGen + 1;
      const now = Date.now();
      const insert = db.prepare(`
        INSERT INTO arbitration_packs (
          case_id, claim_no, generation, pack_id, pack_rank, pack_type,
          pool_digest, candidate_doc_keys_json, status, recheck_prompts_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', '[]', ?, ?)
      `);
      const createdPacks = selected.map((spec) => {
        const packId = `ARB-G${nextGen}-P${spec.pack_rank}`;
        insert.run(
          caseId, claimNo, nextGen, packId, spec.pack_rank, spec.pack_type,
          poolDigest, JSON.stringify(spec.candidate_doc_keys), now, now,
        );
        return {
          pack_id: packId,
          pack_rank: spec.pack_rank,
          pack_type: spec.pack_type,
          status: "pending",
          candidate_doc_keys: spec.candidate_doc_keys,
        };
      });

      return {
        ok: true,
        status: "prepared",
        case_id: caseId,
        claim_no: claimNo,
        generation: nextGen,
        pool_digest: poolDigest,
        packs: createdPacks,
      };
    });
  }

  fail("INVALID_INPUT", `Unsupported pw_arbiter_coord action: '${action}'.`);
}

/** Blind-arbiter-only tool (`pw_arbiter`): fetch zero-spoiler brief and submit adjudication. */
export function handleArbiter(db, args) {
  const action = args?.action;
  const { caseId, claimNo } = assertCaseHeader(db, args);

  if (action === "get_arbitration_brief") {
    const packId = String(args?.pack_id ?? "").trim();
    if (!packId) fail("INVALID_INPUT", "pack_id is required.");
    const pack = plainRow(
      db.prepare("SELECT * FROM arbitration_packs WHERE case_id = ? AND claim_no = ? AND pack_id = ?")
        .get(caseId, claimNo, packId),
    );
    if (!pack) fail("PACK_NOT_FOUND", `Arbitration pack '${packId}' not found.`);

    const scope = loadClaimScope(db, caseId, claimNo);
    const analysisRow = plainRow(
      db.prepare("SELECT technical_field, algorithm_flow FROM claim_analyses WHERE case_id = ? AND claim_no = ?")
        .get(caseId, claimNo),
    );
    const resolvedKeys = [...new Set(
      parseJsonArray(pack.candidate_doc_keys_json).map((dk) => resolveDocKey(db, caseId, claimNo, String(dk))).filter(Boolean),
    )];
    const labeled = assignNeutralLabels(resolvedKeys);
    const docStmt = db.prepare(
      "SELECT doc_key, primary_pn, raw_pn_id FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?",
    );
    // STRICT BLINDNESS: never return reader verdicts, summaries, equivalence_notes,
    // gap_notes, doc_profile, titles, or D1/D2 ordering hints!
    const candidateDocuments = labeled.map(({ label, doc_key }) => {
      const doc = plainRow(docStmt.get(caseId, claimNo, doc_key)) ?? { doc_key, primary_pn: doc_key, raw_pn_id: doc_key };
      return {
        label,
        doc_key,
        display_pn: doc.primary_pn,
        pn_id: resolveBestFullTextPnId(db, caseId, claimNo, doc),
      };
    });

    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      pack_id: pack.pack_id,
      generation: Number(pack.generation),
      status: pack.status,
      target_claims: scope.target_claims,
      technical_field: stripParagraphRefs(analysisRow?.technical_field || ""),
      algorithm_flow: stripParagraphRefs(analysisRow?.algorithm_flow || ""),
      pre_search_certain_ck_ids: [...scope.pre_search_ck_ids].sort(),
      target_features: scope.evaluation_features.map(formatScopeFeature),
      candidate_documents: candidateDocuments,
      recheck_prompts: parseJsonArray(pack.recheck_prompts_json),
    };
  }

  if (action === "submit_arbitration") {
    const packId = String(args?.pack_id ?? "").trim();
    const phase = Number(args?.phase ?? 1);
    const finalVerdict = String(args?.final_verdict ?? "").trim();
    const confidenceScore = Number(args?.confidence_score);
    if (!packId) fail("INVALID_INPUT", "pack_id is required.");
    if (phase !== 1 && phase !== 2) fail("INVALID_INPUT", "phase must be 1 or 2.");
    if (!FINAL_VERDICTS.has(finalVerdict)) {
      fail("INVALID_INPUT", `final_verdict must be one of [${[...FINAL_VERDICTS].join(", ")}].`);
    }
    if (!Number.isSafeInteger(confidenceScore) || confidenceScore < 0 || confidenceScore > 100) {
      fail("INVALID_INPUT", "confidence_score must be an integer between 0 and 100.");
    }

    return withImmediateTransaction(db, () => {
      const pack = plainRow(
        db.prepare("SELECT * FROM arbitration_packs WHERE case_id = ? AND claim_no = ? AND pack_id = ?")
          .get(caseId, claimNo, packId),
      );
      if (!pack) fail("PACK_NOT_FOUND", `Arbitration pack '${packId}' not found.`);

      const latestGenRow = plainRow(
        db.prepare("SELECT MAX(generation) AS gen FROM arbitration_packs WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo),
      );
      const latestGen = Number(latestGenRow?.gen ?? 0);
      if (Number(pack.generation) < latestGen) {
        fail("PACK_STATE_INVALID", `Arbitration pack '${packId}' (generation ${pack.generation}) is superseded by generation ${latestGen}.`);
      }
      if (pack.status === "completed") {
        fail("PACK_STATE_INVALID", `Arbitration pack '${packId}' is already completed and cannot be overwritten.`);
      }
      if (phase === 2 && pack.status !== "recheck_required") {
        fail("PACK_STATE_INVALID", `phase=2 requires pack '${packId}' to be in status='recheck_required' (got '${pack.status}').`);
      }

      const existingPrompts = parseJsonArray(pack.recheck_prompts_json);
      if (pack.status === "recheck_required" && phase === 1) {
        return {
          ok: true,
          status: "recheck_required",
          case_id: caseId,
          claim_no: claimNo,
          pack_id: packId,
          next_phase: 2,
          recheck_prompts: existingPrompts,
        };
      }

      const candidateDocKeys = [...new Set(
        parseJsonArray(pack.candidate_doc_keys_json).map((dk) => resolveDocKey(db, caseId, claimNo, String(dk))).filter(Boolean),
      )];
      const candidateKeySet = new Set(candidateDocKeys);
      const scope = loadClaimScope(db, caseId, claimNo);
      const allFeatureIds = new Set(scope.all_features.map((f) => String(f.feature_id)));
      const activeFeatureIdSet = new Set(scope.active_target_features.map((f) => String(f.feature_id)));
      const minCfg = WORKFLOW_CONFIG.arbitration.minRationaleLengths;
      const violations = [];

      const verifiedFeatures = validateVerifiedFeatures(db, caseId, claimNo, args.verified_features, candidateKeySet, allFeatureIds, violations);
      const rawD1Key = String(args?.confirmed_d1_doc_key ?? "").trim();
      const d1Key = rawD1Key ? resolveDocKey(db, caseId, claimNo, rawD1Key) : "";
      const suppKeys = Array.isArray(args?.confirmed_supp_doc_keys)
        ? [...new Set(
          args.confirmed_supp_doc_keys
            .map((k) => {
              const trimmed = String(k ?? "").trim();
              return trimmed ? resolveDocKey(db, caseId, claimNo, trimmed) : "";
            })
            .filter((k) => k && k !== d1Key),
        )]
        : [];
      const d1Note = String(args?.d1_qualification_note ?? "").trim();
      const distinguishing = Array.isArray(args?.distinguishing_features)
        ? [...new Set(args.distinguishing_features.map((s) => String(s ?? "").trim()).filter(Boolean))]
        : [];
      const objectiveProblem = String(args?.objective_technical_problem ?? "").trim();
      const motivation = String(args?.combination_motivation ?? "").trim();
      const compatibility = String(args?.compatibility_and_teaching_away ?? "").trim();
      const unexpectedEffect = String(args?.unexpected_effect_assessment ?? "").trim();
      const disqualificationCode = String(args?.disqualification_code ?? "").trim();
      const reboundDirection = String(args?.rebound_search_direction ?? "").trim();

      const residualCkList = Array.isArray(args?.residual_ck) ? args.residual_ck : [];
      const residualCkMap = new Map();
      const normalizedResidualCk = [];
      for (let i = 0; i < residualCkList.length; i += 1) {
        const item = residualCkList[i];
        const fid = String(item?.feature_id ?? "").trim();
        const verdict = String(item?.verdict ?? "").trim();
        const tp = String(item?.technical_problem ?? "").trim();
        const rationale = String(item?.rationale ?? "").trim();
        if (!activeFeatureIdSet.has(fid)) {
          violations.push({ rule: "UNKNOWN_FEATURE_ID", detail: `residual_ck[${i}].feature_id '${fid}' is not an active target feature.` });
          continue;
        }
        if (verdict !== "ck_refutable" && verdict !== "requires_search") {
          violations.push({ rule: "INVALID_CK_VERDICT", detail: `residual_ck[${i}].verdict must be 'ck_refutable' or 'requires_search'.` });
          continue;
        }
        if (!tp || !rationale) {
          violations.push({ rule: "MISSING_CK_RATIONALE", detail: `residual_ck[${i}] (${fid}) requires technical_problem and rationale.` });
          continue;
        }
        const entry = { feature_id: fid, verdict, technical_problem: tp, rationale };
        residualCkMap.set(fid, entry);
        normalizedResidualCk.push(entry);
      }

      const d1DisclosedSet = new Set();
      const confirmedDisclosedSet = new Set();
      const suppDisclosedActiveByDoc = new Map();
      for (const vf of verifiedFeatures) {
        if (vf.status !== "disclosed" && vf.status !== "disclosed_ck") continue;
        if (vf.doc_key === d1Key) {
          d1DisclosedSet.add(vf.feature_id);
          confirmedDisclosedSet.add(vf.feature_id);
        } else if (suppKeys.includes(vf.doc_key)) {
          confirmedDisclosedSet.add(vf.feature_id);
          if (!suppDisclosedActiveByDoc.has(vf.doc_key)) suppDisclosedActiveByDoc.set(vf.doc_key, new Set());
          if (activeFeatureIdSet.has(vf.feature_id)) suppDisclosedActiveByDoc.get(vf.doc_key).add(vf.feature_id);
        }
      }

      // Validate every distinguishing feature ID is active and not already disclosed by D1.
      for (const dfid of distinguishing) {
        if (!activeFeatureIdSet.has(dfid)) {
          violations.push({ rule: "INVALID_DISTINGUISHING_FEATURE", detail: `distinguishing_features entry '${dfid}' is not an active target feature.` });
        } else if (finalVerdict !== "disqualified" && d1Key && d1DisclosedSet.has(dfid)) {
          violations.push({ rule: "INVALID_DISTINGUISHING_FEATURE", detail: `distinguishing_features entry '${dfid}' is already disclosed by confirmed_d1_doc_key '${d1Key}'.` });
        }
      }

      const perClaim = finalVerdict === "disqualified"
        ? computeVerifiedPerClaimVerdicts({ scope, confirmedDocKeys: candidateDocKeys, verifiedFeatures, residualCkMap })
        : computeVerifiedPerClaimVerdicts({ scope, confirmedDocKeys: [d1Key, ...suppKeys], verifiedFeatures, residualCkMap });
      const allRefuted = finalVerdict !== "disqualified" && perClaim.length > 0 && perClaim.every((c) => c.verdict !== "not_refuted");

      if (finalVerdict !== "disqualified") {
        if (!d1Key || !candidateKeySet.has(d1Key)) {
          violations.push({ rule: "INVALID_CONFIRMED_D1", detail: "confirmed_d1_doc_key must be one of this pack's candidate documents." });
        }
        for (const sk of suppKeys) {
          if (!candidateKeySet.has(sk)) {
            violations.push({ rule: "UNKNOWN_PACK_DOC", detail: `confirmed_supp_doc_keys entry '${sk}' is not in this arbitration pack.` });
            continue;
          }
          const uniqueContribution = [...(suppDisclosedActiveByDoc.get(sk) ?? [])].filter((fid) => !d1DisclosedSet.has(fid));
          if (uniqueContribution.length === 0) {
            violations.push({ rule: "USELESS_SUPPLEMENTAL_DOC", detail: `confirmed_supp_doc_keys entry '${sk}' discloses zero active features beyond confirmed_d1_doc_key.` });
          }
        }
        for (const rck of normalizedResidualCk) {
          if (confirmedDisclosedSet.has(rck.feature_id)) {
            violations.push({ rule: "REDUNDANT_RESIDUAL_CK", detail: `residual_ck entry '${rck.feature_id}' is already disclosed by confirmed literature.` });
          }
        }
        if (
          perClaim.some(
            (c) =>
              c.disclosed_features.length === 0
              && c.unclosed_features.length === 0
              && (c.certain_ck_features.length > 0 || c.ck_refutable_features.length > 0),
          )
        ) {
          violations.push({
            rule: "CK_ONLY_CLAIM_FORBIDDEN",
            detail: "A claim with zero literature-disclosed features cannot be refuted by CK alone.",
          });
        }
        if (d1Note.length < minCfg.d1Qualification) {
          violations.push({ rule: "INSUFFICIENT_D1_NOTE", detail: `d1_qualification_note must be at least ${minCfg.d1Qualification} characters.` });
        }
        if (finalVerdict === "qualified_y" || finalVerdict === "qualified_y_with_ck") {
          const requiredDistinguishing = new Set();
          for (const c of perClaim) {
            if (c.verdict === "not_refuted") continue;
            for (const fid of [...c.disclosed_features, ...c.ck_refutable_features]) {
              if (activeFeatureIdSet.has(fid) && !d1DisclosedSet.has(fid)) {
                requiredDistinguishing.add(fid);
              }
            }
          }
          if (distinguishing.length === 0) {
            violations.push({ rule: "MISSING_DISTINGUISHING_FEATURES", detail: `${finalVerdict} requires distinguishing_features relative to confirmed D1.` });
          } else {
            const distSet = new Set(distinguishing);
            const missingDist = [...requiredDistinguishing].filter((fid) => !distSet.has(fid)).sort();
            if (missingDist.length > 0) {
              violations.push({
                rule: "INCOMPLETE_DISTINGUISHING_FEATURES",
                detail: `distinguishing_features must include all active features of refuted claim(s) not disclosed by confirmed D1: ${missingDist.join(", ")}.`,
              });
            }
          }
          if (objectiveProblem.length < minCfg.objectiveTechnicalProblem) {
            violations.push({ rule: "MISSING_TECHNICAL_PROBLEM", detail: `objective_technical_problem must be at least ${minCfg.objectiveTechnicalProblem} characters.` });
          } else if (PARAGRAPH_REF_LEAK_RE.test(objectiveProblem)) {
            violations.push({ rule: "INVALID_TECHNICAL_PROBLEM", detail: "objective_technical_problem must not contain paragraph citations." });
          } else {
            const probFlat = stripPunctAndWs(objectiveProblem);
            const probTokens = new Set(extractEnglishContentTokens(objectiveProblem));
            const minSnippet = WORKFLOW_CONFIG.arbitration.antiCircularitySnippetLength;
            for (const dfid of distinguishing) {
              const feat = scope.evaluation_features.find((f) => String(f.feature_id) === dfid);
              if (!feat) continue;
              const spec = parseSemanticSpecJson(feat.semantic_spec_json);
              const candidates = [
                feat.verbatim_text,
                feat.gist,
                ...(spec?.essential_elements ?? []),
              ];
              if (candidates.some((cand) => isCircularProblemSnippet(objectiveProblem, probFlat, probTokens, cand, minSnippet))) {
                violations.push({
                  rule: "CIRCULAR_TECHNICAL_PROBLEM",
                  detail: `objective_technical_problem appears to copy distinguishing feature '${dfid}' (verbatim/gist/essential element); state the effect-based technical task instead.`,
                });
              }
            }
          }
          if (motivation.length < minCfg.combinationMotivation) {
            violations.push({ rule: "INSUFFICIENT_MOTIVATION", detail: `combination_motivation must be at least ${minCfg.combinationMotivation} characters explaining same-role teaching.` });
          }
          if (compatibility.length < minCfg.compatibilityAndTeachingAway) {
            violations.push({ rule: "INSUFFICIENT_COMPATIBILITY_CHECK", detail: `compatibility_and_teaching_away must be at least ${minCfg.compatibilityAndTeachingAway} characters.` });
          }
          if (unexpectedEffect.length < minCfg.unexpectedEffect) {
            violations.push({ rule: "INSUFFICIENT_UNEXPECTED_EFFECT_CHECK", detail: `unexpected_effect_assessment must be at least ${minCfg.unexpectedEffect} characters.` });
          }
        }
        if (finalVerdict === "qualified_x" && suppKeys.length > 0) {
          violations.push({ rule: "INVALID_X_SUPPLEMENTAL", detail: "qualified_x must rely on confirmed_d1_doc_key alone (confirmed_supp_doc_keys must be empty)." });
        }
      } else {
        if (!DISQUALIFICATION_CODES.has(disqualificationCode)) {
          violations.push({ rule: "INVALID_DISQUALIFICATION_CODE", detail: `disqualification_code must be one of [${[...DISQUALIFICATION_CODES].join(", ")}].` });
        }
        if (reboundDirection.length < minCfg.reboundSearchDirection) {
          violations.push({ rule: "MISSING_REBOUND_DIRECTION", detail: `disqualified verdict requires rebound_search_direction (>= ${minCfg.reboundSearchDirection} characters).` });
        }
      }

      if (finalVerdict === "qualified_x") {
        const hasUnclosed = perClaim.some((c) => c.unclosed_features.length > 0 || c.ck_refutable_features.length > 0);
        if (hasUnclosed) {
          violations.push({
            rule: "UNCLOSED_CLAIM_FEATURES",
            detail: "qualified_x requires every active target-claim feature to be disclosed by confirmed_d1_doc_key alone (use qualified_y_with_ck if minor features rely on CK).",
          });
        }
      } else if (finalVerdict === "qualified_y" || finalVerdict === "qualified_y_with_ck") {
        const unclosedPrimary = perClaim.find((c) => c.is_primary)?.unclosed_features ?? [];
        if (unclosedPrimary.length > 0) {
          violations.push({
            rule: "UNCLOSED_CLAIM_FEATURES",
            detail: `${finalVerdict} cannot leave primary claim features unclosed: ${unclosedPrimary.join(", ")}.`,
          });
        }
        const ckRefutableUsedOnRefuted = perClaim.some(
          (c) => c.verdict !== "not_refuted" && c.ck_refutable_features.length > 0,
        );
        if (finalVerdict === "qualified_y") {
          if (suppKeys.length === 0) {
            violations.push({
              rule: "INVALID_Y_VERDICT",
              detail: "qualified_y requires at least one confirmed_supp_doc_keys document (use qualified_x or qualified_y_with_ck for single-doc paths).",
            });
          }
          if (ckRefutableUsedOnRefuted) {
            violations.push({
              rule: "INVALID_Y_VERDICT",
              detail: "qualified_y cannot rely on ck_refutable features on refuted claims; use qualified_y_with_ck instead.",
            });
          }
        } else if (finalVerdict === "qualified_y_with_ck" && !ckRefutableUsedOnRefuted) {
          violations.push({
            rule: "INVALID_Y_WITH_CK_VERDICT",
            detail: "qualified_y_with_ck requires at least one ck_refutable feature used on a refuted claim; use qualified_y or qualified_x instead.",
          });
        }
      }

      if (phase === 2 && existingPrompts.length > 0) {
        const byPair = new Map(verifiedFeatures.map((v) => [`${v.doc_key}|${v.feature_id}`, v]));
        for (const prompt of existingPrompts) {
          const resolvedPromptDoc = resolveDocKey(db, caseId, claimNo, String(prompt.doc_key));
          const entry = byPair.get(`${resolvedPromptDoc}|${prompt.feature_id}`);
          if (!entry) {
            violations.push({
              rule: "RECHECK_NOTE_REQUIRED",
              detail: `Phase-2 submission must include (${resolvedPromptDoc}, ${prompt.feature_id}) after checking ${prompt.check_paragraphs.join(", ")}.`,
            });
          } else if (entry.status === "not_disclosed" && !entry.rejection_note) {
            violations.push({
              rule: "RECHECK_NOTE_REQUIRED",
              detail: `Phase-2 submission keeping (${resolvedPromptDoc}, ${prompt.feature_id}) as not_disclosed requires rejection_note explaining why ${prompt.check_paragraphs.join(", ")} do not disclose it.`,
            });
          }
        }
      }

      if (violations.length > 0) {
        fail("INVALID_ARBITRATION", `Arbitration failed ${violations.length} validation rule(s).`, { violations });
      }

      const docDisplayPnMap = buildDisplayPnMap(db, caseId, claimNo);

      if (phase === 1 && WORKFLOW_CONFIG.arbitration.enableBlindParagraphRecheck) {
        const recheckPrompts = computeBlindRecheckPrompts({
          db,
          caseId,
          claimNo,
          candidateDocKeys,
          verifiedFeatures,
          activeFeatureIdSet,
          docDisplayPnMap,
        });
        if (recheckPrompts.length > 0) {
          const now = Date.now();
          db.prepare(`
            UPDATE arbitration_packs
            SET status = 'recheck_required', recheck_prompts_json = ?, updated_at = ?
            WHERE case_id = ? AND claim_no = ? AND pack_id = ?
          `).run(JSON.stringify(recheckPrompts), now, caseId, claimNo, packId);
          return {
            ok: true,
            status: "recheck_required",
            case_id: caseId,
            claim_no: claimNo,
            pack_id: packId,
            next_phase: 2,
            recheck_prompts: recheckPrompts,
          };
        }
      }

      const now = Date.now();
      db.prepare(`
        INSERT INTO arbitration_verdicts (
          case_id, claim_no, generation, pack_id, phase, final_verdict, confidence_score,
          confirmed_d1_doc_key, confirmed_supp_doc_keys_json, d1_qualification_note,
          distinguishing_features_json, objective_technical_problem, combination_motivation,
          compatibility_and_teaching_away, unexpected_effect_assessment,
          disqualification_code, rebound_search_direction, verified_features_json,
          residual_ck_json, per_claim_verdicts_json, all_target_claims_refuted, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id, claim_no, pack_id) DO UPDATE SET
          phase = excluded.phase,
          final_verdict = excluded.final_verdict,
          confidence_score = excluded.confidence_score,
          confirmed_d1_doc_key = excluded.confirmed_d1_doc_key,
          confirmed_supp_doc_keys_json = excluded.confirmed_supp_doc_keys_json,
          d1_qualification_note = excluded.d1_qualification_note,
          distinguishing_features_json = excluded.distinguishing_features_json,
          objective_technical_problem = excluded.objective_technical_problem,
          combination_motivation = excluded.combination_motivation,
          compatibility_and_teaching_away = excluded.compatibility_and_teaching_away,
          unexpected_effect_assessment = excluded.unexpected_effect_assessment,
          disqualification_code = excluded.disqualification_code,
          rebound_search_direction = excluded.rebound_search_direction,
          verified_features_json = excluded.verified_features_json,
          residual_ck_json = excluded.residual_ck_json,
          per_claim_verdicts_json = excluded.per_claim_verdicts_json,
          all_target_claims_refuted = excluded.all_target_claims_refuted,
          updated_at = excluded.updated_at
      `).run(
        caseId, claimNo, Number(pack.generation), packId, phase, finalVerdict, confidenceScore,
        finalVerdict === "disqualified" ? "" : d1Key,
        JSON.stringify(finalVerdict === "disqualified" ? [] : suppKeys),
        d1Note,
        JSON.stringify(distinguishing),
        objectiveProblem,
        motivation,
        compatibility,
        unexpectedEffect,
        finalVerdict === "disqualified" ? disqualificationCode : "",
        reboundDirection,
        JSON.stringify(verifiedFeatures),
        JSON.stringify(normalizedResidualCk),
        JSON.stringify(perClaim),
        allRefuted ? 1 : 0,
        now,
      );
      db.prepare(`
        UPDATE arbitration_packs SET status = 'completed', updated_at = ?
        WHERE case_id = ? AND claim_no = ? AND pack_id = ?
      `).run(now, caseId, claimNo, packId);

      // Sync winning verdict's residual CK assessments strictly once the generation settles.
      const summary = loadArbitrationStateForSummary(db, caseId, claimNo);
      if (summary.status === "qualified" || summary.status === "all_disqualified") {
        db.prepare(`
          DELETE FROM feature_ck_assessments
          WHERE case_id = ? AND claim_no = ? AND stage = 'post_search'
            AND rationale LIKE '[Arbiter-verified%'
        `).run(caseId, claimNo);

        if (summary.status === "qualified" && summary.winning_verdict && summary.winning_verdict.residual_ck.length > 0) {
          const win = summary.winning_verdict;
          const supportingDocs = [win.confirmed_d1_display_pn, ...win.confirmed_supp_display_pns].filter(Boolean);
          const upsertCk = db.prepare(`
            INSERT INTO feature_ck_assessments (
              case_id, claim_no, feature_id, stage, verdict,
              technical_problem, rationale, supporting_docs_json, updated_at
            ) VALUES (?, ?, ?, 'post_search', ?, ?, ?, ?, ?)
            ON CONFLICT(case_id, claim_no, feature_id, stage) DO UPDATE SET
              verdict = excluded.verdict,
              technical_problem = excluded.technical_problem,
              rationale = excluded.rationale,
              supporting_docs_json = excluded.supporting_docs_json,
              updated_at = excluded.updated_at
          `);
          for (const ck of win.residual_ck) {
            const prefixed = ck.rationale.startsWith("[Arbiter-verified")
              ? ck.rationale
              : `[Arbiter-verified D1: ${win.confirmed_d1_display_pn}] ${ck.rationale}`;
            upsertCk.run(
              caseId,
              claimNo,
              ck.feature_id,
              ck.verdict,
              ck.technical_problem,
              prefixed,
              JSON.stringify(supportingDocs),
              now,
            );
          }
        }
      }

      return {
        ok: true,
        status: "completed",
        case_id: caseId,
        claim_no: claimNo,
        pack_id: packId,
        phase,
        final_verdict: finalVerdict,
        all_target_claims_refuted: allRefuted,
        winning_pack_id: summary.winning_verdict?.pack_id ?? null,
      };
    });
  }

  fail("INVALID_INPUT", `Unsupported pw_arbiter action: '${action}'.`);
}
