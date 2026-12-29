/**
 * Read-only queries, winning-verdict ranking, and rebound-signal aggregation
 * for blind full-text arbitration.
 */
import { WORKFLOW_CONFIG } from "./config.mjs";
import { plainRow, plainRows } from "./db.mjs";
import { STATUS_POLICY } from "./disclosure-policy.mjs";
import { resolveDocKey } from "./doc-clusters.mjs";

export const VERDICT_RANK = Object.freeze({
  qualified_x: 3,
  qualified_y: 2,
  qualified_y_with_ck: 1,
  disqualified: 0,
});

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

/** Load evaluated X/Y candidate documents with library hits and explicit/substantive disclosure counts. */
export function loadXyDocsForPool(db, caseId, claimNo, scope) {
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

/** Return canonical doc keys of all `x_verify` candidates disqualified across every generation. */
export function loadCumulativeDisqualifiedX(db, caseId, claimNo) {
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

/** Build `doc_key -> primary_pn` map including redirected legacy keys. */
export function buildDisplayPnMap(db, caseId, claimNo) {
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

/**
 * Aggregate one arbitration generation into summary state and select the
 * winning qualified verdict:
 * 1) `all_target_claims_refuted` DESC (full target-claim refutation always wins)
 * 2) `VERDICT_RANK[final_verdict]` DESC (`qualified_x` > `qualified_y` > `qualified_y_with_ck`)
 * 3) doc count ASC (`1 + suppKeys.length`)
 * 4) `confidence_score` DESC
 * 5) `pack_rank` ASC
 */
export function buildWinningSummary(packRows, verdictRows, docDisplayPnMap, cumulativeDisqualifiedX = [], resolveKey = (k) => k) {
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

/**
 * Check whether the latest arbitration generation ended with every pack
 * disqualified and return the disqualification cutoff timestamp used to reopen
 * pre-rebound `irrelevant` candidates.
 */
export function loadActiveReboundContext(db, caseId, claimNo) {
  const gen = Number(
    plainRow(
      db.prepare("SELECT MAX(generation) AS gen FROM arbitration_packs WHERE case_id = ? AND claim_no = ?")
        .get(caseId, claimNo),
    )?.gen ?? 0,
  );
  if (gen <= 0 || gen > WORKFLOW_CONFIG.arbitration.maxReboundCycles) return { active: false, cutoffTs: 0 };
  const packs = plainRows(
    db.prepare(`
      SELECT pack_id, status, created_at, updated_at FROM arbitration_packs
      WHERE case_id = ? AND claim_no = ? AND generation = ?
    `).all(caseId, claimNo, gen),
  );
  if (packs.length === 0 || !packs.every((p) => p.status === "completed")) return { active: false, cutoffTs: 0 };
  const verdicts = plainRows(
    db.prepare(`
      SELECT pack_id, final_verdict FROM arbitration_verdicts
      WHERE case_id = ? AND claim_no = ? AND generation = ?
    `).all(caseId, claimNo, gen),
  );
  if (verdicts.length < packs.length) return { active: false, cutoffTs: 0 };
  const verdictByPack = new Map(verdicts.map((v) => [v.pack_id, v.final_verdict]));
  if (!packs.every((p) => verdictByPack.get(p.pack_id) === "disqualified")) return { active: false, cutoffTs: 0 };
  return { active: true, cutoffTs: Math.max(...packs.map((p) => Number(p.updated_at ?? p.created_at ?? 0))) };
}

/** Expose arbiter rebound signals (exposed gaps, minimum post-disqualification round, post-rebound new X/Y counts, and disqualified X docs) to `search-handlers.mjs` and reader briefs. */
export function loadArbiterReboundSignals(db, caseId, claimNo, database = null) {
  const state = loadArbitrationStateForSummary(db, caseId, claimNo);
  let exposedGaps = state.all_disqualified
    ? [...(state.rebound_recommendation?.arbiter_exposed_gaps ?? [])]
    : [];
  let reboundTargetRound = 0;
  let disqAt = 0;
  let postReboundNewXCount = 0;
  let postReboundNewValuableCount = 0;

  if (state.all_disqualified && state.generation > 0) {
    const disqRow = plainRow(
      db.prepare(`
        SELECT MAX(updated_at) AS max_ts FROM arbitration_verdicts
        WHERE case_id = ? AND claim_no = ? AND generation = ?
      `).get(caseId, claimNo, state.generation),
    );
    disqAt = Number(disqRow?.max_ts ?? 0);
    const disqXSet = new Set((state.disqualified_x_doc_keys ?? []).map(String));
    if (disqAt > 0 && exposedGaps.length > 0) {
      const closedAfterDisq = new Set();
      const postDisqEvals = plainRows(
        db.prepare(`
          SELECT DISTINCT fe.doc_key, fe.feature_id
          FROM feature_evaluations fe
          JOIN patent_documents d
            ON d.case_id = fe.case_id AND d.claim_no = fe.claim_no AND d.doc_key = fe.doc_key
          WHERE fe.case_id = ? AND fe.claim_no = ?
            AND fe.database = d.evaluated_database
            AND fe.updated_at > ?
            AND fe.status IN ('disclosed', 'disclosed_ck')
            AND d.status = 'evaluated'
            AND d.verdict_type IN ('X', 'Y')
        `).all(caseId, claimNo, disqAt),
      );
      for (const row of postDisqEvals) {
        if (disqXSet.has(String(row.doc_key))) continue;
        closedAfterDisq.add(String(row.feature_id));
      }
      const syntheticPostDisqDocs = plainRows(
        db.prepare(`
          SELECT d.doc_key, d.disclosed_features_json
          FROM patent_documents d
          WHERE d.case_id = ? AND d.claim_no = ? AND d.status = 'evaluated'
            AND d.verdict_type IN ('X', 'Y')
            AND NOT EXISTS (
              SELECT 1 FROM feature_evaluations fe0
              WHERE fe0.case_id = d.case_id AND fe0.claim_no = d.claim_no AND fe0.doc_key = d.doc_key
            )
            AND d.updated_at > ?
        `).all(caseId, claimNo, disqAt),
      );
      for (const d of syntheticPostDisqDocs) {
        if (disqXSet.has(String(d.doc_key))) continue;
        for (const fid of parseJsonArray(d.disclosed_features_json)) {
          closedAfterDisq.add(String(fid));
        }
      }
      if (closedAfterDisq.size > 0) {
        exposedGaps = exposedGaps.filter((fid) => !closedAfterDisq.has(String(fid)));
      }
    }
    if (state.rebound_recommendation?.should_rebound && disqAt > 0) {
      const postRows = database
        ? plainRows(
          db.prepare(`
            SELECT d.doc_key, d.verdict_type
            FROM patent_documents d
            WHERE d.case_id = ? AND d.claim_no = ? AND d.status = 'evaluated'
              AND d.verdict_type IN ('X', 'Y')
              AND d.evaluated_database = ?
              AND (
                EXISTS (
                  SELECT 1 FROM feature_evaluations fe
                  WHERE fe.case_id = d.case_id AND fe.claim_no = d.claim_no AND fe.doc_key = d.doc_key
                    AND fe.database = d.evaluated_database
                    AND fe.status IN ('disclosed', 'disclosed_ck')
                    AND fe.updated_at > ?
                )
                OR (
                  NOT EXISTS (
                    SELECT 1 FROM feature_evaluations fe0
                    WHERE fe0.case_id = d.case_id AND fe0.claim_no = d.claim_no AND fe0.doc_key = d.doc_key
                  )
                  AND d.updated_at > ?
                )
              )
          `).all(caseId, claimNo, database, disqAt, disqAt),
        )
        : plainRows(
          db.prepare(`
            SELECT d.doc_key, d.verdict_type
            FROM patent_documents d
            WHERE d.case_id = ? AND d.claim_no = ? AND d.status = 'evaluated'
              AND d.verdict_type IN ('X', 'Y')
              AND (
                EXISTS (
                  SELECT 1 FROM feature_evaluations fe
                  WHERE fe.case_id = d.case_id AND fe.claim_no = d.claim_no AND fe.doc_key = d.doc_key
                    AND fe.database = d.evaluated_database
                    AND fe.status IN ('disclosed', 'disclosed_ck')
                    AND fe.updated_at > ?
                )
                OR (
                  NOT EXISTS (
                    SELECT 1 FROM feature_evaluations fe0
                    WHERE fe0.case_id = d.case_id AND fe0.claim_no = d.claim_no AND fe0.doc_key = d.doc_key
                  )
                  AND d.updated_at > ?
                )
              )
          `).all(caseId, claimNo, disqAt, disqAt),
        );
      for (const row of postRows) {
        if (disqXSet.has(String(row.doc_key))) continue;
        postReboundNewValuableCount += 1;
        if (row.verdict_type === "X") postReboundNewXCount += 1;
      }
      if (database) {
        const preRow = plainRow(
          db.prepare(`
            SELECT COUNT(*) AS cnt FROM search_rounds
            WHERE case_id = ? AND claim_no = ? AND database = ? AND created_at <= ?
          `).get(caseId, claimNo, database, disqAt),
        );
        const preReboundRounds = Number(preRow?.cnt ?? 0);
        // Require at least 1 real post-disqualification round so stale pre-rebound
        // docs cannot re-stop immediately, while letting a successful rebound
        // round stop early once new post-disqualification X/Y prior art closes gaps.
        reboundTargetRound = preReboundRounds + 1;
      }
    }
  }

  const reboundActive = Boolean(
    state.all_disqualified && state.rebound_recommendation?.should_rebound && reboundTargetRound > 0,
  );

  return {
    generation: state.generation,
    all_disqualified: state.all_disqualified,
    should_rebound: Boolean(state.rebound_recommendation?.should_rebound),
    rebound_active: reboundActive,
    rebound_disq_ts: disqAt,
    post_rebound_new_x_count: postReboundNewXCount,
    post_rebound_new_valuable_count: postReboundNewValuableCount,
    arbiter_exposed_gaps: exposedGaps,
    disqualified_x_doc_keys: state.disqualified_x_doc_keys,
    rebound_target_round: reboundTargetRound,
  };
}
