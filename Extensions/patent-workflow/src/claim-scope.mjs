/**
 * Claim-group scope resolution, two-stage PHOSITA common-knowledge (CK)
 * assessment persistence, and per-claim effective verdict calculation.
 *
 * Keeps backward compatibility with single-claim workflows: when
 * `claim_analyses.target_claims_json` is empty, the scope collapses to
 * `[primaryClaimNo]`.
 */
import { parseParentClaimNosRow, resolveClaimBranches, resolveRequiredCoverFeatures } from "./claim-graph.mjs";
import { plainRow, plainRows, withImmediateTransaction } from "./db.mjs";
import { parseSemanticSpecJson, stripParagraphRefs } from "./disclosure-policy.mjs";
import { fail } from "./errors.mjs";
import { solveOptimalYCombinations } from "./set-cover.mjs";

const CK_STAGES = new Set(["pre_search", "post_search"]);
const POST_SEARCH_VERDICTS = new Set(["ck_refutable", "requires_search"]);

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

/** Normalize a target-claims array, always including `primaryClaimNo`. */
export function normalizeTargetClaims(rawClaims, primaryClaimNo) {
  const set = new Set([Number(primaryClaimNo)]);
  if (Array.isArray(rawClaims)) {
    for (const raw of rawClaims) {
      const n = Number(raw);
      if (Number.isSafeInteger(n) && n >= 1) set.add(n);
    }
  }
  return [...set].sort((a, b) => a - b);
}

/** Read target claims stored on `claim_analyses` for `(caseId, primaryClaimNo)`. */
export function resolveScopeTargetClaims(db, caseId, primaryClaimNo) {
  const row = plainRow(
    db.prepare("SELECT target_claims_json FROM claim_analyses WHERE case_id = ? AND claim_no = ?")
      .get(caseId, primaryClaimNo),
  );
  if (!row) return [Number(primaryClaimNo)];
  return normalizeTargetClaims(parseJsonArray(row.target_claims_json), primaryClaimNo);
}

function unionBranchFeatures(branches) {
  const seen = new Set();
  const out = [];
  for (const branch of branches) {
    for (const feat of branch.features) {
      const fid = String(feat.feature_id);
      if (seen.has(fid)) continue;
      seen.add(fid);
      out.push(feat);
    }
  }
  return out;
}

/**
 * Resolve the ordered deduplicated union of features across `targetClaims`,
 * expanding multi-parent claim dependencies via `resolveClaimBranches`.
 * Preserves the primary claim's `x.0` preamble while skipping dependent claims'
 * reference-only `k.0` rows when not in `primaryFeatureIds`.
 */
export function resolveScopeFeatures(allFeatures, primaryClaimNo, targetClaims) {
  const primaryNo = Number(primaryClaimNo);
  const perClaimBranches = new Map();
  const perClaimFeatures = new Map();
  const primaryBranches = resolveClaimBranches(allFeatures, primaryNo);
  perClaimBranches.set(primaryNo, primaryBranches);
  const primaryFeats = unionBranchFeatures(primaryBranches);
  const primaryFeatureIds = new Set(primaryFeats.map((f) => String(f.feature_id)));
  const seenIds = new Set();
  const union = [];

  for (const feat of primaryFeats) {
    const fid = String(feat.feature_id);
    if (seenIds.has(fid)) continue;
    seenIds.add(fid);
    union.push(feat);
  }
  perClaimFeatures.set(primaryNo, primaryFeats);

  for (const c of targetClaims) {
    const cNo = Number(c);
    if (cNo === primaryNo) continue;
    const branches = resolveClaimBranches(allFeatures, cNo);
    perClaimBranches.set(cNo, branches);
    const feats = unionBranchFeatures(branches);
    perClaimFeatures.set(cNo, feats);
    for (const feat of feats) {
      const fid = String(feat.feature_id);
      const isDependentPreamble = feat.parent_claim_no !== null && feat.parent_claim_no !== undefined;
      if (fid.endsWith(".0") && isDependentPreamble && !primaryFeatureIds.has(fid)) continue;
      if (seenIds.has(fid)) continue;
      seenIds.add(fid);
      union.push(feat);
    }
  }

  const dependentFeatureIds = new Set(
    union.map((f) => String(f.feature_id)).filter((fid) => !primaryFeatureIds.has(fid)),
  );
  return {
    primaryFeatureIds,
    dependentFeatureIds,
    perClaimFeatures,
    perClaimBranches,
    union,
  };
}

/** Load Stage-1 and Stage-2 CK assessments keyed by `feature_id`. */
export function loadFeatureCkAssessments(db, caseId, claimNo) {
  const rows = plainRows(
    db.prepare(`
      SELECT feature_id, stage, verdict, technical_problem, rationale, supporting_docs_json, updated_at
      FROM feature_ck_assessments
      WHERE case_id = ? AND claim_no = ?
      ORDER BY stage ASC, feature_id ASC
    `).all(caseId, claimNo),
  );
  const preSearchCkMap = new Map();
  const postSearchCkMap = new Map();
  const preSearchCkList = [];
  const postSearchCkList = [];

  for (const r of rows) {
    const item = {
      feature_id: String(r.feature_id),
      stage: String(r.stage),
      verdict: String(r.verdict),
      technical_problem: r.technical_problem || "",
      rationale: r.rationale || "",
      supporting_docs: parseJsonArray(r.supporting_docs_json),
      updated_at: Number(r.updated_at ?? 0),
    };
    if (r.stage === "pre_search" && r.verdict === "certain_ck") {
      preSearchCkMap.set(item.feature_id, item);
      preSearchCkList.push(item);
    } else if (r.stage === "post_search") {
      postSearchCkMap.set(item.feature_id, item);
      postSearchCkList.push(item);
    }
  }
  return { preSearchCkMap, postSearchCkMap, preSearchCkList, postSearchCkList };
}

/** Load full claim-group scope, CK masks, and annotated evaluation/active targets. */
export function loadClaimScope(db, caseId, primaryClaimNo) {
  const allFeatures = plainRows(
    db.prepare("SELECT * FROM claim_features WHERE case_id = ? ORDER BY claim_no ASC, feature_order ASC").all(caseId),
  );
  const targetClaims = resolveScopeTargetClaims(db, caseId, primaryClaimNo);
  const { primaryFeatureIds, dependentFeatureIds, perClaimFeatures, perClaimBranches, union } = resolveScopeFeatures(
    allFeatures,
    primaryClaimNo,
    targetClaims,
  );
  const { preSearchCkMap, postSearchCkMap, preSearchCkList, postSearchCkList } = loadFeatureCkAssessments(
    db,
    caseId,
    primaryClaimNo,
  );
  const preSearchCkIds = new Set(preSearchCkMap.keys());

  const evaluationFeatures = union.map((f) => {
    const fid = String(f.feature_id);
    const isPreCk = preSearchCkIds.has(fid);
    return {
      ...f,
      is_primary_claim: primaryFeatureIds.has(fid),
      ck_stage: isPreCk ? "certain_ck" : null,
      is_active_search_target: !isPreCk,
    };
  });
  const activeTargetFeatures = evaluationFeatures.filter((f) => f.is_active_search_target);

  return {
    primary_claim_no: Number(primaryClaimNo),
    target_claims: targetClaims,
    all_features: allFeatures,
    primary_feature_ids: primaryFeatureIds,
    dependent_feature_ids: dependentFeatureIds,
    per_claim_features: perClaimFeatures,
    per_claim_branches: perClaimBranches,
    evaluation_features: evaluationFeatures,
    active_target_features: activeTargetFeatures,
    pre_search_ck_ids: preSearchCkIds,
    pre_search_ck_map: preSearchCkMap,
    post_search_ck_map: postSearchCkMap,
    pre_search_ck_list: preSearchCkList,
    post_search_ck_list: postSearchCkList,
  };
}

/** Validate and persist Stage-1 (`pre_search`) or Stage-2 (`post_search`) PHOSITA CK assessments. */
export function handleSaveFeatureCkAssessments(db, { caseId, claimNo, stage, assessments, replace = false }) {
  const cleanStage = String(stage ?? "").trim();
  if (!CK_STAGES.has(cleanStage)) {
    fail("INVALID_INPUT", `stage must be 'pre_search' or 'post_search', got '${stage}'.`);
  }
  if (!Array.isArray(assessments) || (assessments.length === 0 && !replace)) {
    fail("INVALID_INPUT", "assessments must be a non-empty array.");
  }

  return withImmediateTransaction(db, () => {
    const scope = loadClaimScope(db, caseId, claimNo);
    if (scope.all_features.length === 0) {
      fail("CHARTER_NOT_FOUND", `No feature charter found for case '${caseId}'. Run patent-claim-charter first.`);
    }
    if (!scope.all_features.some((f) => Number(f.claim_no) === Number(claimNo))) {
      fail("INVALID_INPUT", `claim_no ${claimNo} does not exist in feature charter for case '${caseId}'.`);
    }
    const scopeFeatureIds = new Set(scope.evaluation_features.map((f) => String(f.feature_id)));

    if (cleanStage === "pre_search") {
      const evalCount = Number(plainRow(
        db.prepare("SELECT COUNT(*) AS cnt FROM feature_evaluations WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo),
      ).cnt);
      if (evalCount > 0) {
        fail("CASE_LOCKED", `Case '${caseId}' claim ${claimNo} already has feature evaluations; pre_search CK assessments cannot be changed.`);
      }
    }

    const seen = new Set();
    const normalized = [];
    for (const entry of assessments) {
      const fid = String(entry?.feature_id ?? "").trim();
      if (!fid || !scopeFeatureIds.has(fid)) {
        fail("INVALID_INPUT", `feature_id '${fid}' is not in target_claims scope for case '${caseId}' claim ${claimNo}.`);
      }
      if (seen.has(fid)) {
        fail("INVALID_INPUT", `Duplicate feature_id '${fid}' in assessments.`);
      }
      seen.add(fid);

      const verdict = String(entry?.verdict ?? "").trim();
      const rationale = String(entry?.rationale ?? "").trim();
      const technicalProblem = String(entry?.technical_problem ?? "").trim();
      const supportingDocs = Array.isArray(entry?.supporting_docs)
        ? [...new Set(entry.supporting_docs.map((d) => String(d ?? "").trim()).filter(Boolean))]
        : [];

      if (!rationale) {
        fail("INVALID_INPUT", `Assessment for feature '${fid}' requires a non-empty rationale.`);
      }
      if (cleanStage === "pre_search") {
        if (verdict !== "certain_ck") {
          fail("INVALID_INPUT", `pre_search assessment for '${fid}' must have verdict='certain_ck', got '${verdict}'.`);
        }
      } else {
        if (!POST_SEARCH_VERDICTS.has(verdict)) {
          fail("INVALID_INPUT", `post_search assessment for '${fid}' must have verdict 'ck_refutable' or 'requires_search', got '${verdict}'.`);
        }
        if (!technicalProblem) {
          fail("INVALID_INPUT", `post_search assessment for '${fid}' requires a non-empty technical_problem.`);
        }
      }
      normalized.push({ feature_id: fid, verdict, technical_problem: technicalProblem, rationale, supporting_docs: supportingDocs });
    }

    if (cleanStage === "pre_search") {
      const nextPreCk = replace ? new Set() : new Set(scope.pre_search_ck_ids);
      for (const row of normalized) nextPreCk.add(row.feature_id);
      const remainingActive = scope.evaluation_features.filter((f) => !nextPreCk.has(String(f.feature_id))).length;
      const remainingPrimary = [...scope.primary_feature_ids].filter((fid) => !nextPreCk.has(fid)).length;
      if (remainingActive === 0 || (scope.primary_feature_ids.size > 0 && remainingPrimary === 0)) {
        fail("INVALID_INPUT", "At least one active search target feature in the primary claim must remain after pre_search certain_ck exclusions.");
      }
    }

    const now = Date.now();
    if (replace) {
      db.prepare("DELETE FROM feature_ck_assessments WHERE case_id = ? AND claim_no = ? AND stage = ?")
        .run(caseId, claimNo, cleanStage);
    }
    const upsert = db.prepare(`
      INSERT INTO feature_ck_assessments (
        case_id, claim_no, feature_id, stage, verdict,
        technical_problem, rationale, supporting_docs_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(case_id, claim_no, feature_id, stage) DO UPDATE SET
        verdict = excluded.verdict,
        technical_problem = excluded.technical_problem,
        rationale = excluded.rationale,
        supporting_docs_json = excluded.supporting_docs_json,
        updated_at = excluded.updated_at
    `);
    for (const row of normalized) {
      upsert.run(
        caseId, claimNo, row.feature_id, cleanStage, row.verdict,
        row.technical_problem, row.rationale, JSON.stringify(row.supporting_docs), now,
      );
    }

    const verdictsSummary = {};
    for (const row of normalized) {
      verdictsSummary[row.verdict] = (verdictsSummary[row.verdict] ?? 0) + 1;
    }
    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      stage: cleanStage,
      saved_count: normalized.length,
      verdicts_summary: verdictsSummary,
    };
  });
}

/** Load compact whole-application context injected into screener/reader briefs (paragraph-ref sanitized). */
export function loadApplicationContext(db, caseId, claimNo) {
  const caseRow = plainRow(
    db.prepare("SELECT title FROM cases WHERE case_id = ?").get(caseId),
  );
  const analysisRow = plainRow(
    db.prepare(`
      SELECT technical_field, technical_problem, inventive_concept,
             algorithm_flow, key_means, technical_effect
      FROM claim_analyses
      WHERE case_id = ? AND claim_no = ?
    `).get(caseId, claimNo),
  );
  return {
    title: stripParagraphRefs(String(caseRow?.title ?? "")),
    technical_field: stripParagraphRefs(String(analysisRow?.technical_field ?? "")),
    technical_problem: stripParagraphRefs(String(analysisRow?.technical_problem ?? "")),
    inventive_concept: stripParagraphRefs(String(analysisRow?.inventive_concept ?? "")),
    algorithm_flow: stripParagraphRefs(String(analysisRow?.algorithm_flow ?? "")),
    key_means: stripParagraphRefs(String(analysisRow?.key_means ?? "")),
    technical_effect: stripParagraphRefs(String(analysisRow?.technical_effect ?? "")),
  };
}

/** Project a `claim_features` row (including optional `semantic_spec`) for tool responses. */
export function formatClaimFeature(f, { includeParentClaim = false } = {}) {
  const semanticSpec = parseSemanticSpecJson(f.semantic_spec_json);
  return {
    feature_id: f.feature_id,
    claim_no: f.claim_no,
    ...(includeParentClaim ? {
      parent_claim_no: f.parent_claim_no,
      parent_claim_nos: parseParentClaimNosRow(f),
    } : {}),
    is_inventive_point: f.is_inventive_point === 1,
    verbatim_text: f.verbatim_text,
    gist: f.gist,
    ...(semanticSpec ? { semantic_spec: semanticSpec } : {}),
  };
}

/** Project a feature row from `scope.evaluation_features` for tool responses. */
export function formatScopeFeature(f, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  return {
    ...formatClaimFeature(f, opts),
    is_primary_claim: Boolean(f.is_primary_claim),
    ck_stage: f.ck_stage ?? null,
    is_active_search_target: f.is_active_search_target !== false,
  };
}

/** Split uncovered inventive points into primary independent claim vs dependent claims. */
export function splitGapsByClaimScope(uncoveredIds, primaryFeatureIds) {
  const independentGaps = [];
  const dependentGaps = [];
  for (const fid of uncoveredIds ?? []) {
    const id = String(fid);
    if (primaryFeatureIds.has(id)) independentGaps.push(id);
    else dependentGaps.push(id);
  }
  return { independent_gaps: independentGaps, dependent_gaps: dependentGaps };
}

/**
 * Solve optimal Y combinations while letting any X document satisfy the full
 * active inventive/feature coverage (preserving `best_combinations` from Y docs).
 */
export function computeEffectiveCover(activeTargetFeatures, xDocs, yDocs, { maxTextLen = 0 } = {}) {
  const cover = solveOptimalYCombinations({ targetFeatures: activeTargetFeatures, yDocuments: yDocs, maxTextLen });
  if (Array.isArray(xDocs) && xDocs.length > 0) {
    return {
      ...cover,
      complete_inventive_cover: true,
      uncovered_inventive_points: [],
      uncovered_all_features: [],
    };
  }
  return cover;
}

/**
 * Compute per-claim effective verdicts combining literature disclosures,
 * Stage-1 certain CK exclusions, and Stage-2 post-search CK reassessments.
 */
export function computeClaimGroupVerdicts({ scope, docs, evalsByDoc, disqualifiedXDocKeys = new Set() }) {
  const disqXSet = disqualifiedXDocKeys instanceof Set
    ? disqualifiedXDocKeys
    : new Set([...(disqualifiedXDocKeys ?? [])].map(String));
  // Map feature_id -> display_pns of X/Y prior-art docs disclosing it (never A-only background docs).
  const disclosedByFeature = new Map();
  for (const doc of docs) {
    if (doc.status !== "evaluated" || (doc.verdict_type !== "X" && doc.verdict_type !== "Y")) continue;
    const docEvals = evalsByDoc.get(doc.doc_key) ?? [];
    for (const ev of docEvals) {
      if (ev.database !== doc.evaluated_database) continue;
      if (ev.status !== "disclosed" && ev.status !== "disclosed_ck") continue;
      const fid = String(ev.feature_id);
      if (!disclosedByFeature.has(fid)) disclosedByFeature.set(fid, []);
      const list = disclosedByFeature.get(fid);
      if (!list.includes(doc.primary_pn)) list.push(doc.primary_pn);
    }
  }

  const invPool = resolveRequiredCoverFeatures(scope.active_target_features);
  const invUncovered = invPool
    .filter((f) => !disclosedByFeature.has(String(f.feature_id)))
    .map((f) => String(f.feature_id));

  const hasLiteraturePriorArt = docs.some(
    (d) => d.status === "evaluated" && (d.verdict_type === "X" || d.verdict_type === "Y"),
  );
  const activeTargetIdSet = new Set(scope.active_target_features.map((f) => String(f.feature_id)));
  const unassessedGaps = [...activeTargetIdSet]
    .filter((fid) => !disclosedByFeature.has(fid) && !scope.post_search_ck_map.has(fid));
  const requiresSearchFeatures = scope.post_search_ck_list
    .filter((item) => item.verdict === "requires_search" && activeTargetIdSet.has(item.feature_id) && !disclosedByFeature.has(item.feature_id))
    .map((item) => item.feature_id);
  const unclosedNonInventiveFeatures = scope.active_target_features
    .filter((f) => f.is_inventive_point !== 1)
    .map((f) => String(f.feature_id))
    .filter((fid) => !disclosedByFeature.has(fid) && scope.post_search_ck_map.get(fid)?.verdict !== "ck_refutable");
  // Include non-inventive active features flagged `requires_search` so Phase-2
  // searches never report empty gaps when a structural/interface feature remains open.
  const effectiveUncoveredSearchTargets = [...new Set([...invUncovered, ...requiresSearchFeatures])];
  const { independent_gaps: independentGaps, dependent_gaps: dependentGaps } = splitGapsByClaimScope(
    effectiveUncoveredSearchTargets,
    scope.primary_feature_ids,
  );

  // Primary independent claim X docs: evaluated docs disclosing all active primary features.
  const primaryActiveIds = [...scope.primary_feature_ids].filter((fid) => !scope.pre_search_ck_ids.has(fid));
  const independentXDocs = [];
  const independentXDocKeys = [];
  for (const doc of docs) {
    if (doc.status !== "evaluated") continue;
    if (disqXSet.has(String(doc.doc_key))) continue;
    const docEvals = (evalsByDoc.get(doc.doc_key) ?? []).filter((ev) => ev.database === doc.evaluated_database);
    const disclosedSet = new Set(
      docEvals.filter((ev) => ev.status === "disclosed" || ev.status === "disclosed_ck").map((ev) => String(ev.feature_id)),
    );
    if (primaryActiveIds.length > 0 && primaryActiveIds.every((fid) => disclosedSet.has(fid))) {
      independentXDocs.push(doc.primary_pn);
      independentXDocKeys.push(doc.doc_key);
    }
  }

  const needsCkReassessment = hasLiteraturePriorArt && unassessedGaps.length > 0;

  const perClaimVerdicts = [];
  const remainingUnclosedSet = new Set();

  const evaluateFeatureList = (rawFeats, claimNo) => {
    const reqFeats = rawFeats.filter((f) => {
      const fid = String(f.feature_id);
      const isDependentPreamble = f.parent_claim_no !== null && f.parent_claim_no !== undefined;
      if (Number(claimNo) !== scope.primary_claim_no && fid.endsWith(".0") && isDependentPreamble && !scope.primary_feature_ids.has(fid)) {
        return false;
      }
      return true;
    });

    const disclosedFeatures = [];
    const ckCertainFeatures = [];
    const ckRefutableFeatures = [];
    const unclosedFeatures = [];

    for (const f of reqFeats) {
      const fid = String(f.feature_id);
      const pns = disclosedByFeature.get(fid) ?? [];
      if (pns.length > 0) {
        disclosedFeatures.push(fid);
      } else if (scope.pre_search_ck_ids.has(fid)) {
        ckCertainFeatures.push(fid);
      } else if (scope.post_search_ck_map.get(fid)?.verdict === "ck_refutable") {
        ckRefutableFeatures.push(fid);
      } else {
        unclosedFeatures.push(fid);
      }
    }

    let verdict = "not_refuted";
    if (reqFeats.length > 0 && unclosedFeatures.length === 0) {
      if (ckCertainFeatures.length === 0 && ckRefutableFeatures.length === 0) {
        verdict = "refuted_by_literature";
      } else if (disclosedFeatures.length > 0) {
        verdict = "refuted_with_ck";
      }
    }

    return {
      verdict,
      disclosed_features: disclosedFeatures,
      certain_ck_features: ckCertainFeatures,
      ck_refutable_features: ckRefutableFeatures,
      unclosed_features: unclosedFeatures,
    };
  };

  for (const claimNo of scope.target_claims) {
    const branches = scope.per_claim_branches?.get(claimNo) ?? null;
    const agg = evaluateFeatureList(scope.per_claim_features.get(claimNo) ?? [], claimNo);
    for (const fid of agg.unclosed_features) remainingUnclosedSet.add(fid);

    if (branches && branches.length > 1) {
      const branchVerdicts = branches.map((branch) => ({
        branch_path: branch.branch_path,
        ...evaluateFeatureList(branch.features, claimNo),
      }));
      const refutedBranches = branchVerdicts.filter(
        (bv) => bv.verdict === "refuted_by_literature" || bv.verdict === "refuted_with_ck",
      );
      let verdict = "not_refuted";
      if (refutedBranches.length === branchVerdicts.length && branchVerdicts.length > 0) {
        verdict = branchVerdicts.some((bv) => bv.verdict === "refuted_with_ck")
          ? "refuted_with_ck"
          : "refuted_by_literature";
      } else if (refutedBranches.length > 0) {
        verdict = "partially_refuted";
      }
      perClaimVerdicts.push({
        claim_no: claimNo,
        is_primary: Number(claimNo) === scope.primary_claim_no,
        verdict,
        disclosed_features: agg.disclosed_features,
        certain_ck_features: agg.certain_ck_features,
        ck_refutable_features: agg.ck_refutable_features,
        unclosed_features: agg.unclosed_features,
        branch_verdicts: branchVerdicts,
      });
    } else {
      perClaimVerdicts.push({
        claim_no: claimNo,
        is_primary: Number(claimNo) === scope.primary_claim_no,
        ...agg,
      });
    }
  }

  return {
    independent_gaps: independentGaps,
    dependent_gaps: dependentGaps,
    unclosed_non_inventive_features: unclosedNonInventiveFeatures,
    effective_uncovered_search_targets: effectiveUncoveredSearchTargets,
    independent_x_documents: independentXDocs,
    independent_x_doc_keys: independentXDocKeys,
    needs_ck_reassessment: needsCkReassessment,
    unassessed_gaps: unassessedGaps,
    requires_search_features: requiresSearchFeatures,
    all_target_claims_refuted: perClaimVerdicts.length > 0 && perClaimVerdicts.every(
      (v) => v.verdict === "refuted_by_literature" || v.verdict === "refuted_with_ck",
    ),
    remaining_unclosed_features: [...remainingUnclosedSet],
    per_claim_verdicts: perClaimVerdicts,
  };
}

/**
 * Reconcile preliminary literature+CK verdicts with blind full-text arbitration.
 * - Qualified arbiter verdict becomes authoritative for `effective_verdict`.
 * - If all arbitration packs are disqualified, `all_target_claims_refuted` is
 *   forced false and exposed gaps are surfaced for rebound search.
 */
export function applyArbitrationToVerdicts({ baseGroupVerdicts, arbitrationSummary }) {
  if (!arbitrationSummary || arbitrationSummary.status === "not_started" || arbitrationSummary.status === "pending") {
    return {
      all_target_claims_refuted: baseGroupVerdicts.all_target_claims_refuted,
      remaining_unclosed_features: baseGroupVerdicts.remaining_unclosed_features,
      requires_search_features: baseGroupVerdicts.requires_search_features,
      per_claim_verdicts: baseGroupVerdicts.per_claim_verdicts,
      arbitration_verified: false,
      arbitration_partial: false,
      disqualified_by_arbiter: false,
    };
  }
  if ((arbitrationSummary.status === "qualified" || arbitrationSummary.status === "qualified_partial") && arbitrationSummary.winning_verdict) {
    const win = arbitrationSummary.winning_verdict;
    const confirmedDocs = new Set(
      [win.confirmed_d1_doc_key, ...(win.confirmed_supp_doc_keys ?? [])].map(String).filter(Boolean),
    );
    const provenDisclosed = new Set();
    for (const vf of win.verified_features ?? []) {
      if (
        vf
        && confirmedDocs.has(String(vf.doc_key))
        && (vf.status === "disclosed" || vf.status === "disclosed_ck")
      ) {
        provenDisclosed.add(String(vf.feature_id));
      }
    }
    const perClaim = Array.isArray(win.per_claim_verdicts) && win.per_claim_verdicts.length > 0
      ? win.per_claim_verdicts
      : baseGroupVerdicts.per_claim_verdicts;
    const remaining = [...new Set(
      perClaim
        .flatMap((c) => (Array.isArray(c.unclosed_features) ? c.unclosed_features : []))
        .map(String)
        .filter((fid) => !provenDisclosed.has(fid)),
    )];
    const requiresSearch = (baseGroupVerdicts.requires_search_features ?? [])
      .map(String)
      .filter((fid) => !provenDisclosed.has(fid));
    return {
      all_target_claims_refuted: Boolean(win.all_target_claims_refuted),
      remaining_unclosed_features: remaining,
      requires_search_features: requiresSearch,
      per_claim_verdicts: perClaim,
      arbitration_verified: true,
      arbitration_partial: arbitrationSummary.status === "qualified_partial",
      disqualified_by_arbiter: false,
      winning_pack_id: win.pack_id,
      winning_verdict_type: win.final_verdict,
    };
  }
  if (arbitrationSummary.status === "all_disqualified") {
    const exposed = arbitrationSummary.rebound_recommendation?.arbiter_exposed_gaps ?? [];
    const remaining = [...new Set([...baseGroupVerdicts.remaining_unclosed_features, ...exposed])];
    return {
      all_target_claims_refuted: false,
      remaining_unclosed_features: remaining,
      requires_search_features: [...new Set([...(baseGroupVerdicts.requires_search_features ?? []), ...exposed])],
      per_claim_verdicts: baseGroupVerdicts.per_claim_verdicts.map((c) => ({
        ...c,
        verdict: "not_refuted",
      })),
      arbitration_verified: true,
      arbitration_partial: false,
      disqualified_by_arbiter: true,
    };
  }
  return {
    all_target_claims_refuted: baseGroupVerdicts.all_target_claims_refuted,
    remaining_unclosed_features: baseGroupVerdicts.remaining_unclosed_features,
    requires_search_features: baseGroupVerdicts.requires_search_features,
    per_claim_verdicts: baseGroupVerdicts.per_claim_verdicts,
    arbitration_verified: false,
    arbitration_partial: false,
    disqualified_by_arbiter: false,
  };
}
