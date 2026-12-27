/**
 * Pure Three-Step Method & `verified_features` validation logic for blind
 * full-text arbitration submissions (no database side effects).
 */
import { TERM_LEXICON, WORKFLOW_CONFIG } from "./config.mjs";
import {
  CITATION_SOURCE_LEAK_RE,
  isPlaceholderEquivalence,
  normalizeParagraphRef,
  PARAGRAPH_REF_LEAK_RE,
  parseSemanticSpecJson,
  resolveDisclosureMode,
  STATUS_POLICY,
} from "./disclosure-policy.mjs";

export const FINAL_VERDICTS = new Set(["qualified_x", "qualified_y", "qualified_y_with_ck", "disqualified"]);

export const DISQUALIFICATION_CODES = new Set([
  "wrong_field_d1",
  "false_disclosure_in_reader",
  "cross_embodiment_stitching",
  "different_role_in_secondary",
  "teaching_away_or_incompatible",
  "unexpected_technical_effect",
  "unbridgeable_feature_gap",
]);

const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/g;
const MAX_QUOTE_LENGTH = 400;
const HAN_RE = /\p{Script=Han}/u;
const HAN_GLOBAL_RE = /\p{Script=Han}/gu;
const PUNCT_AND_WS_RE = /[\p{P}\p{S}\s]+/gu;

function stripPunctAndWs(text) {
  return String(text ?? "").replace(PUNCT_AND_WS_RE, "").toLowerCase();
}

function extractEnglishContentTokens(text) {
  const matches = String(text ?? "").toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  return [...new Set(matches.filter((tok) => !TERM_LEXICON.meaningStopWordsEn.has(tok)))];
}

/**
 * Return true when `objective_technical_problem` appears to copy a
 * distinguishing feature's technical means instead of stating an effect-based
 * task. Requires >= 6 Han chars for short CJK snippets and >= 3 content tokens
 * for English candidates to avoid false positives on brief effect phrases.
 */
export function isCircularProblemSnippet(problemText, problemFlat, problemTokens, candidateText, minSnippet) {
  const raw = String(candidateText ?? "").trim();
  if (!raw) return false;
  const featFlat = stripPunctAndWs(raw);
  if (!featFlat) return false;
  if (HAN_RE.test(raw)) {
    const hanChars = (raw.match(HAN_GLOBAL_RE) ?? []).length;
    return (featFlat.length >= minSnippet || hanChars >= 6) && problemFlat.includes(featFlat);
  }
  const featTokens = extractEnglishContentTokens(raw);
  if (featTokens.length < 3) return false;
  if (featFlat.length >= minSnippet && problemFlat.includes(featFlat)) return true;
  let overlap = 0;
  for (const tok of featTokens) {
    if (problemTokens.has(tok)) overlap += 1;
  }
  return overlap / featTokens.length >= 0.75;
}

/** Normalize and validate every entry of `verified_features` against pack scope and citation policy. */
export function validateVerifiedFeatures(rawEntries, candidateKeySet, allFeatureIds, violations, resolveKey = (k) => k) {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    violations.push({ rule: "INVALID_VERIFIED_FEATURES", detail: "verified_features must be a non-empty array." });
    return [];
  }
  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < rawEntries.length; i += 1) {
    const e = rawEntries[i];
    const rawDocKey = String(e?.doc_key ?? "").trim();
    const docKey = rawDocKey ? resolveKey(rawDocKey) : "";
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
    let quote = "";
    if (e?.quote !== undefined && e?.quote !== null) {
      if (typeof e.quote !== "string") {
        violations.push({ rule: "INVALID_QUOTE", detail: `verified_features[${i}].quote must be a string.` });
      } else {
        quote = e.quote.replace(CONTROL_CHAR_RE, "").trim();
        if (quote.length > MAX_QUOTE_LENGTH) {
          violations.push({ rule: "INVALID_QUOTE", detail: `verified_features[${i}].quote exceeds ${MAX_QUOTE_LENGTH} characters.` });
        }
      }
    }
    const equivNote = String(e?.equivalence_note ?? "").trim();
    const ckNote = String(e?.common_knowledge ?? "").trim();
    const rejectionNote = String(e?.rejection_note ?? "").trim();
    const modeCheck = resolveDisclosureMode({ status, rawMode: String(e?.disclosure_mode ?? "").trim(), equivalenceNote: equivNote });
    if (!modeCheck.ok) violations.push({ rule: modeCheck.rule, detail: `(${docKey}, ${fid}): ${modeCheck.detail}` });
    const mode = modeCheck.ok ? modeCheck.mode : "";
    const paragraphs = [];

    if (status === "not_disclosed") {
      const hasRawParas = e?.paragraphs !== undefined && e?.paragraphs !== null
        && (Array.isArray(e.paragraphs) ? e.paragraphs.length > 0 : Boolean(String(e.paragraphs).trim()));
      if (hasRawParas || summary || ckNote || quote) {
        violations.push({ rule: "NOT_DISCLOSED_MUST_BE_EMPTY", detail: `not_disclosed (${docKey}, ${fid}) must have empty paragraphs, quote, evidence_quote_summary, and common_knowledge.` });
      }
      if (equivNote) violations.push({ rule: "UNEXPECTED_EQUIVALENCE_NOTE", detail: `not_disclosed (${docKey}, ${fid}) must not include equivalence_note.` });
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
        if (!norm) violations.push({ rule: "INVALID_PARAGRAPH_REF", detail: `Invalid paragraph citation '${rp}' on (${docKey}, ${fid}).` });
        else paragraphs.push(norm);
      }
      if (!summary) violations.push({ rule: "MISSING_SUMMARY", detail: `(${docKey}, ${fid}) marked '${status}' requires evidence_quote_summary.` });
      else if (CITATION_SOURCE_LEAK_RE.test(summary)) {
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
      quote: status === "not_disclosed" ? "" : quote,
      evidence_quote_summary: summary,
      equivalence_note: equivNote,
      common_knowledge: ckNote,
      rejection_note: rejectionNote,
    });
  }
  return normalized;
}

/** Recompute authoritative per-claim refutation statuses from verified arbiter entries and residual CK. */
export function computeVerifiedPerClaimVerdicts({ scope, confirmedDocKeys, verifiedFeatures, residualCkMap }) {
  const docSet = new Set(confirmedDocKeys.map(String));
  const disclosedByFeature = new Map();
  for (const row of verifiedFeatures) {
    if (!docSet.has(row.doc_key) || (row.status !== "disclosed" && row.status !== "disclosed_ck")) continue;
    if (!disclosedByFeature.has(row.feature_id)) disclosedByFeature.set(row.feature_id, []);
    if (!disclosedByFeature.get(row.feature_id).includes(row.doc_key)) disclosedByFeature.get(row.feature_id).push(row.doc_key);
  }
  const isRefuted = (v) => v === "refuted_by_literature" || v === "refuted_with_ck";
  const evaluateList = (reqFeats) => {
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
    return { verdict, disclosed, certainCk, ckRefutable, unclosed };
  };
  return scope.target_claims.map((cNo) => {
    const branches = scope.per_claim_branches?.get(cNo);
    if (Array.isArray(branches) && branches.length > 1) {
      const branchVerdicts = branches.map((b) => {
        const res = evaluateList(b.features ?? []);
        return {
          branch_path: b.branch_path,
          parent_claim_no: b.parent_claim_no ?? null,
          verdict: res.verdict,
          disclosed_features: res.disclosed,
          certain_ck_features: res.certainCk,
          ck_refutable_features: res.ckRefutable,
          unclosed_features: res.unclosed,
        };
      });
      const refutedBranches = branchVerdicts.filter((b) => isRefuted(b.verdict));
      let verdict = "not_refuted";
      if (refutedBranches.length === branchVerdicts.length) {
        verdict = branchVerdicts.every((b) => b.verdict === "refuted_by_literature")
          ? "refuted_by_literature"
          : "refuted_with_ck";
      } else if (refutedBranches.length > 0) {
        verdict = "partially_refuted";
      }
      const unclosedSource = refutedBranches.length === branchVerdicts.length
        ? []
        : branchVerdicts.filter((b) => !isRefuted(b.verdict)).flatMap((b) => b.unclosed_features);
      return {
        claim_no: cNo,
        is_primary: Number(cNo) === scope.primary_claim_no,
        verdict,
        disclosed_features: [...new Set(branchVerdicts.flatMap((b) => b.disclosed_features))],
        certain_ck_features: [...new Set(branchVerdicts.flatMap((b) => b.certain_ck_features))],
        ck_refutable_features: [...new Set(branchVerdicts.flatMap((b) => b.ck_refutable_features))],
        unclosed_features: [...new Set(unclosedSource)],
        branch_verdicts: branchVerdicts,
      };
    }
    const reqFeats = (scope.per_claim_features.get(cNo) ?? []).filter((f) => {
      const fid = String(f.feature_id);
      const isDepPre = f.parent_claim_no !== null && f.parent_claim_no !== undefined;
      return !(Number(cNo) !== scope.primary_claim_no && fid.endsWith(".0") && isDepPre && !scope.primary_feature_ids.has(fid));
    });
    const res = evaluateList(reqFeats);
    return {
      claim_no: cNo,
      is_primary: Number(cNo) === scope.primary_claim_no,
      verdict: res.verdict,
      disclosed_features: res.disclosed,
      certain_ck_features: res.certainCk,
      ck_refutable_features: res.ckRefutable,
      unclosed_features: res.unclosed,
    };
  });
}

function validateResidualCkEntries(rawList, activeFeatureIdSet, violations) {
  const map = new Map();
  const normalized = [];
  const list = Array.isArray(rawList) ? rawList : [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const fid = String(item?.feature_id ?? "").trim();
    const verdict = String(item?.verdict ?? "").trim();
    const tp = String(item?.technical_problem ?? "").trim();
    const rationale = String(item?.rationale ?? "").trim();
    if (!activeFeatureIdSet.has(fid)) {
      violations.push({ rule: "UNKNOWN_FEATURE_ID", detail: `residual_ck[${i}].feature_id '${fid}' is not an active target feature.` });
    } else if (verdict !== "ck_refutable" && verdict !== "requires_search") {
      violations.push({ rule: "INVALID_CK_VERDICT", detail: `residual_ck[${i}].verdict must be 'ck_refutable' or 'requires_search'.` });
    } else if (!tp || !rationale) {
      violations.push({ rule: "MISSING_CK_RATIONALE", detail: `residual_ck[${i}] (${fid}) requires technical_problem and rationale.` });
    } else {
      const entry = { feature_id: fid, verdict, technical_problem: tp, rationale };
      map.set(fid, entry);
      normalized.push(entry);
    }
  }
  return { residualCkMap: map, normalizedResidualCk: normalized };
}

function validateObjectiveProblem({
  objectiveProblem, distinguishing, evaluationFeatures, minLen, violations,
}) {
  if (objectiveProblem.length < minLen) {
    violations.push({ rule: "MISSING_TECHNICAL_PROBLEM", detail: `objective_technical_problem must be at least ${minLen} characters.` });
    return;
  }
  if (PARAGRAPH_REF_LEAK_RE.test(objectiveProblem)) {
    violations.push({ rule: "INVALID_TECHNICAL_PROBLEM", detail: "objective_technical_problem must not contain paragraph citations." });
    return;
  }
  const probFlat = stripPunctAndWs(objectiveProblem);
  const probTokens = new Set(extractEnglishContentTokens(objectiveProblem));
  const minSnippet = WORKFLOW_CONFIG.arbitration.antiCircularitySnippetLength;
  const minGistLen = Math.max(minSnippet, 10);
  for (const dfid of distinguishing) {
    const feat = evaluationFeatures.find((f) => String(f.feature_id) === dfid);
    if (!feat) continue;
    const spec = parseSemanticSpecJson(feat.semantic_spec_json);
    const candidates = [
      feat.verbatim_text,
      ...(stripPunctAndWs(feat.gist).length >= minGistLen ? [feat.gist] : []),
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

/** Validate a full arbitration submission against Three-Step Method rules and return normalized fields + violations. */
export function validateArbitrationSubmission({
  args, finalVerdict, phase, candidateDocKeys, candidateKeySet, scope, existingPrompts = [], resolveKey = (k) => k,
}) {
  const allFeatureIds = new Set(scope.all_features.map((f) => String(f.feature_id)));
  const activeFeatureIdSet = new Set(scope.active_target_features.map((f) => String(f.feature_id)));
  const minCfg = WORKFLOW_CONFIG.arbitration.minRationaleLengths;
  const violations = [];

  const verifiedFeatures = validateVerifiedFeatures(args.verified_features, candidateKeySet, allFeatureIds, violations, resolveKey);
  const rawD1Key = String(args?.confirmed_d1_doc_key ?? "").trim();
  const d1Key = rawD1Key ? resolveKey(rawD1Key) : "";
  const suppKeys = Array.isArray(args?.confirmed_supp_doc_keys)
    ? [...new Set(args.confirmed_supp_doc_keys.map((k) => (String(k ?? "").trim() ? resolveKey(String(k).trim()) : "")).filter((k) => k && k !== d1Key))]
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
  const { residualCkMap, normalizedResidualCk } = validateResidualCkEntries(args?.residual_ck, activeFeatureIdSet, violations);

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

  for (const dfid of distinguishing) {
    if (!activeFeatureIdSet.has(dfid)) {
      violations.push({ rule: "INVALID_DISTINGUISHING_FEATURE", detail: `distinguishing_features entry '${dfid}' is not an active target feature.` });
    } else if (finalVerdict !== "disqualified" && d1Key && d1DisclosedSet.has(dfid)) {
      violations.push({ rule: "INVALID_DISTINGUISHING_FEATURE", detail: `distinguishing_features entry '${dfid}' is already disclosed by confirmed_d1_doc_key '${d1Key}'.` });
    }
  }

  const confirmedDocs = finalVerdict === "disqualified" ? candidateDocKeys : [d1Key, ...suppKeys];
  const perClaim = computeVerifiedPerClaimVerdicts({ scope, confirmedDocKeys: confirmedDocs, verifiedFeatures, residualCkMap });
  const isClaimRefuted = (c) => c.verdict === "refuted_by_literature" || c.verdict === "refuted_with_ck";
  const allRefuted = finalVerdict !== "disqualified" && perClaim.length > 0 && perClaim.every(isClaimRefuted);

  if (finalVerdict !== "disqualified") {
    if (!d1Key || !candidateKeySet.has(d1Key)) {
      violations.push({ rule: "INVALID_CONFIRMED_D1", detail: "confirmed_d1_doc_key must be one of this pack's candidate documents." });
    }
    for (const sk of suppKeys) {
      if (!candidateKeySet.has(sk)) {
        violations.push({ rule: "UNKNOWN_PACK_DOC", detail: `confirmed_supp_doc_keys entry '${sk}' is not in this arbitration pack.` });
      } else if (![...(suppDisclosedActiveByDoc.get(sk) ?? [])].some((fid) => !d1DisclosedSet.has(fid))) {
        violations.push({ rule: "USELESS_SUPPLEMENTAL_DOC", detail: `confirmed_supp_doc_keys entry '${sk}' discloses zero active features beyond confirmed_d1_doc_key.` });
      }
    }
    for (const rck of normalizedResidualCk) {
      if (confirmedDisclosedSet.has(rck.feature_id)) {
        violations.push({ rule: "REDUNDANT_RESIDUAL_CK", detail: `residual_ck entry '${rck.feature_id}' is already disclosed by confirmed literature.` });
      }
    }
    if (perClaim.some((c) => c.disclosed_features.length === 0 && c.unclosed_features.length === 0 && (c.certain_ck_features.length > 0 || c.ck_refutable_features.length > 0))) {
      violations.push({ rule: "CK_ONLY_CLAIM_FORBIDDEN", detail: "A claim with zero literature-disclosed features cannot be refuted by CK alone." });
    }
    if (d1Note.length < minCfg.d1Qualification) {
      violations.push({ rule: "INSUFFICIENT_D1_NOTE", detail: `d1_qualification_note must be at least ${minCfg.d1Qualification} characters.` });
    }
    if (finalVerdict === "qualified_y" || finalVerdict === "qualified_y_with_ck") {
      const requiredDist = new Set();
      for (const c of perClaim) {
        if (!isClaimRefuted(c)) continue;
        for (const fid of [...c.disclosed_features, ...c.ck_refutable_features]) {
          if (activeFeatureIdSet.has(fid) && !d1DisclosedSet.has(fid)) requiredDist.add(fid);
        }
      }
      if (distinguishing.length === 0) {
        violations.push({ rule: "MISSING_DISTINGUISHING_FEATURES", detail: `${finalVerdict} requires distinguishing_features relative to confirmed D1.` });
      } else {
        const missingDist = [...requiredDist].filter((fid) => !distinguishing.includes(fid)).sort();
        if (missingDist.length > 0) {
          violations.push({ rule: "INCOMPLETE_DISTINGUISHING_FEATURES", detail: `distinguishing_features must include all active features of refuted claim(s) not disclosed by confirmed D1: ${missingDist.join(", ")}.` });
        }
      }
      validateObjectiveProblem({ objectiveProblem, distinguishing, evaluationFeatures: scope.evaluation_features, minLen: minCfg.objectiveTechnicalProblem, violations });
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

  const ckRefutableUsedOnRefuted = perClaim.some((c) => isClaimRefuted(c) && c.ck_refutable_features.length > 0);
  if (finalVerdict === "qualified_x") {
    const primary = perClaim.find((c) => c.is_primary);
    if (!primary || primary.unclosed_features.length > 0 || primary.ck_refutable_features.length > 0 || ckRefutableUsedOnRefuted) {
      violations.push({ rule: "UNCLOSED_CLAIM_FEATURES", detail: "qualified_x requires the primary claim to have zero unclosed or ck_refutable features and no refuted claim to rely on ck_refutable (use qualified_y_with_ck if features rely on CK)." });
    }
  } else if (finalVerdict === "qualified_y" || finalVerdict === "qualified_y_with_ck") {
    const unclosedPrimary = perClaim.find((c) => c.is_primary)?.unclosed_features ?? [];
    if (unclosedPrimary.length > 0) {
      violations.push({ rule: "UNCLOSED_CLAIM_FEATURES", detail: `${finalVerdict} cannot leave primary claim features unclosed: ${unclosedPrimary.join(", ")}.` });
    }
    if (finalVerdict === "qualified_y") {
      if (suppKeys.length === 0) violations.push({ rule: "INVALID_Y_VERDICT", detail: "qualified_y requires at least one confirmed_supp_doc_keys document (use qualified_x or qualified_y_with_ck for single-doc paths)." });
      if (ckRefutableUsedOnRefuted) violations.push({ rule: "INVALID_Y_VERDICT", detail: "qualified_y cannot rely on ck_refutable features on refuted claims; use qualified_y_with_ck instead." });
    } else if (!ckRefutableUsedOnRefuted) {
      violations.push({ rule: "INVALID_Y_WITH_CK_VERDICT", detail: "qualified_y_with_ck requires at least one ck_refutable feature used on a refuted claim; use qualified_y or qualified_x instead." });
    }
  }

  if (phase === 2 && existingPrompts.length > 0) {
    const byPair = new Map(verifiedFeatures.map((v) => [`${v.doc_key}|${v.feature_id}`, v]));
    for (const prompt of existingPrompts) {
      const resolvedPromptDoc = resolveKey(String(prompt.doc_key));
      const entry = byPair.get(`${resolvedPromptDoc}|${prompt.feature_id}`);
      if (!entry) {
        violations.push({ rule: "RECHECK_NOTE_REQUIRED", detail: `Phase-2 submission must include (${resolvedPromptDoc}, ${prompt.feature_id}) after checking ${prompt.check_paragraphs.join(", ")}.` });
      } else if (entry.status === "not_disclosed" && !entry.rejection_note) {
        violations.push({ rule: "RECHECK_NOTE_REQUIRED", detail: `Phase-2 submission keeping (${resolvedPromptDoc}, ${prompt.feature_id}) as not_disclosed requires rejection_note explaining why ${prompt.check_paragraphs.join(", ")} do not disclose it.` });
      }
    }
  }

  return {
    violations, activeFeatureIdSet, verifiedFeatures, d1Key, suppKeys, d1Note,
    distinguishing, objectiveProblem, motivation, compatibility, unexpectedEffect,
    disqualificationCode, reboundDirection, normalizedResidualCk, perClaim, allRefuted,
  };
}
