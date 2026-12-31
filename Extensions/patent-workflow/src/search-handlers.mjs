import { loadArbiterReboundSignals } from "./arbiter-handlers.mjs";
import { computeEffectiveCover, formatScopeFeature, loadClaimScope, splitGapsByClaimScope } from "./claim-scope.mjs";
import { getDatabasePolicy, isDisqualifiedAsPrimaryD1, WORKFLOW_CONFIG } from "./config.mjs";
import { plainRow, plainRows, withImmediateTransaction } from "./db.mjs";
import { stripParagraphRefs } from "./disclosure-policy.mjs";
import { fail } from "./errors.mjs";
import { normalizeDatabase } from "./normalize.mjs";
import { compileSearchQuery } from "./query-compiler.mjs";
import { computeKnowledgeUtilization, computeRoundNovelty, diagnoseQueryAdjustment } from "./search-telemetry.mjs";
import {
  ADAPTIVE_EXTENSION_ROUNDS,
  buildAdaptiveFeedback,
  computeShardPlan,
  DEFAULT_MAX_ROUNDS,
  evaluateLibraryStop,
  extractSuggestedClassCodes,
  MIN_FULL_TEXT_PER_LIBRARY,
} from "./sharding.mjs";
import { isProximityOnlyDiff } from "./validators.mjs";

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

function loadSearchElements(db, caseId, claimNo) {
  return plainRows(db.prepare("SELECT * FROM search_elements WHERE case_id = ? AND claim_no = ? ORDER BY element_no ASC").all(caseId, claimNo)).map((e) => ({
    element_no: e.element_no, name: e.name, source_claims: parseJsonArray(e.source_claims_json), priority: e.priority || "core",
    ipc: parseJsonArray(e.ipc_json), cpc: parseJsonArray(e.cpc_json), keywords_zh: parseJsonArray(e.keywords_zh_json),
    keywords_en: parseJsonArray(e.keywords_en_json), keyword_units: parseJsonArray(e.keyword_units_json), search_patterns: parseJsonArray(e.search_patterns_json),
  }));
}

function maybeDiagnoseQuery(database, query, totalHits) {
  return (totalHits === 0 || totalHits >= WORKFLOW_CONFIG.shardingAndStop.maxRetainedHits)
    ? diagnoseQueryAdjustment({ query, totalHits, isChineseDb: getDatabasePolicy(database)?.language !== "en" })
    : null;
}

function assertCaseExists(db, caseId) {
  if (!plainRow(db.prepare("SELECT case_id FROM cases WHERE case_id = ?").get(caseId))) {
    fail("CASE_NOT_FOUND", `Case '${caseId}' does not exist. Run patent-splitter first.`);
  }
}

function loadExistingClassCodes(db, caseId, claimNo) {
  const codes = new Set();
  const elements = plainRows(
    db.prepare("SELECT ipc_json, cpc_json FROM search_elements WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo),
  );
  for (const el of elements) {
    for (const col of [el.ipc_json, el.cpc_json]) {
      for (const tree of parseJsonArray(col)) {
        for (const node of Array.isArray(tree?.path) ? tree.path : []) {
          if (node?.code) codes.add(String(node.code).replace(/\s+/g, "").toUpperCase());
        }
      }
    }
  }
  const storedVerified = plainRows(
    db.prepare("SELECT code FROM verified_class_codes WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo),
  );
  for (const row of storedVerified) {
    if (row?.code) codes.add(String(row.code).replace(/\s+/g, "").toUpperCase());
  }
  return codes;
}

function loadLibraryHitStats(db, caseId, claimNo, database) {
  const hitStats = plainRow(
    db.prepare(`
      SELECT
        COUNT(DISTINCT CASE WHEN action IN ('evaluated', 'irrelevant') THEN doc_key END) AS full_text_read,
        COUNT(DISTINCT CASE WHEN action = 'evaluated' THEN doc_key END) AS recorded,
        COUNT(DISTINCT CASE WHEN action = 'irrelevant' THEN doc_key END) AS irrelevant,
        COUNT(DISTINCT CASE WHEN action = 'unavailable' THEN doc_key END) AS unavailable,
        COUNT(DISTINCT CASE WHEN action IN ('reused_evaluated', 'reused_irrelevant')
          AND doc_key NOT IN (
            SELECT doc_key FROM document_library_hits
            WHERE case_id = ? AND claim_no = ? AND database = ? AND action IN ('evaluated', 'irrelevant')
          ) THEN doc_key END) AS reused_reviewed
      FROM document_library_hits
      WHERE case_id = ? AND claim_no = ? AND database = ?
    `).get(caseId, claimNo, database, caseId, claimNo, database),
  );
  const cumulativeFullTextRead = Number(hitStats?.full_text_read ?? 0);
  const reusedReviewed = Number(hitStats?.reused_reviewed ?? 0);
  return {
    cumulative_full_text_read: cumulativeFullTextRead,
    recorded: Number(hitStats?.recorded ?? 0),
    irrelevant: Number(hitStats?.irrelevant ?? 0),
    unavailable: Number(hitStats?.unavailable ?? 0),
    reused_reviewed: reusedReviewed,
    effective_reviewed: cumulativeFullTextRead + reusedReviewed,
  };
}

function loadShardFeedbackRows(db, caseId, claimNo, database) {
  return plainRows(
    db.prepare(`
      SELECT round, shard_index, slice_status, reason, search_direction, term_hints_zh_json, term_hints_en_json
      FROM reader_shards
      WHERE case_id = ? AND claim_no = ? AND database = ? AND status = 'completed'
      ORDER BY round ASC, shard_index ASC
    `).all(caseId, claimNo, database),
  ).map((s) => ({
    round: s.round,
    shard_index: s.shard_index,
    slice_status: s.slice_status,
    reason: s.reason || "",
    search_direction: s.search_direction || "",
    term_hints_zh: parseJsonArray(s.term_hints_zh_json),
    term_hints_en: parseJsonArray(s.term_hints_en_json),
  }));
}

function loadBatchFeedbackRows(db, caseId, claimNo, database, round = null, { includeAllStatuses = false } = {}) {
  const statusClause = includeAllStatuses ? "" : "AND status IN ('completed', 'partial')";
  const rows = round !== null
    ? plainRows(
      db.prepare(`
        SELECT round, shard_index, batch_id, status, docs_json, search_direction,
               term_hints_zh_json, term_hints_en_json, notes
        FROM reader_batches
        WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?
          ${statusClause}
        ORDER BY shard_index ASC, batch_index ASC
      `).all(caseId, claimNo, database, round),
    )
    : plainRows(
      db.prepare(`
        SELECT round, shard_index, batch_id, status, docs_json, search_direction,
               term_hints_zh_json, term_hints_en_json, notes
        FROM reader_batches
        WHERE case_id = ? AND claim_no = ? AND database = ?
          ${statusClause}
        ORDER BY round ASC, shard_index ASC, batch_index ASC
      `).all(caseId, claimNo, database),
    );
  return rows.map((b) => ({
    round: b.round, shard_index: b.shard_index, batch_id: b.batch_id, status: b.status,
    doc_count: parseJsonArray(b.docs_json).length,
    search_direction: String(b.search_direction || "").trim(),
    term_hints_zh: parseJsonArray(b.term_hints_zh_json).map((v) => String(v ?? "").trim()).filter(Boolean),
    term_hints_en: parseJsonArray(b.term_hints_en_json).map((v) => String(v ?? "").trim()).filter(Boolean),
    notes: String(b.notes || "").trim(),
  }));
}

function cleanPartyToken(raw) {
  return String(raw ?? "")
    .replace(/[（(]\s*(?:(?:地址|住所|住址)|Address\b)[^）)]*[）)]/giu, "")
    .replace(/\s*(?:地址|住所|住址|Address)(?:[:：\s].*)?$/iu, "")
    .trim();
}

function splitPartyTokens(raw) {
  return [...new Set(
    String(raw ?? "")
      .split(/[;；,，、|/\r\n]+/u)
      .map(cleanPartyToken)
      .filter((s) => s.length >= 2),
  )];
}

function hasPaOrInFilter(rounds) {
  return (rounds ?? []).some((r) => /\/(?:PA|IN)(?=$|[\s()])/i.test(String(r?.query ?? "")));
}

function computeLibraryStopMetrics(cover, libDocs, disqualifiedXSet = new Set()) {
  const effectiveX = libDocs.filter((d) => d.verdict_type === "X" && !disqualifiedXSet.has(d.doc_key));
  const bestCombo = cover.best_combinations?.[0] ?? null;
  const bestYComboCardinality = bestCombo ? bestCombo.doc_keys.length : null;
  const hasQualifiedD1 = effectiveX.length > 0 || libDocs.some(
    (d) => ((d.verdict_type === "X" && !disqualifiedXSet.has(d.doc_key)) || d.verdict_type === "Y") && !isDisqualifiedAsPrimaryD1(d),
  );
  return { effectiveX, bestYComboCardinality, hasQualifiedD1 };
}

export function loadEvaluatedDocs(db, caseId, claimNo, databaseFilter = null) {
  const rows = databaseFilter
    ? plainRows(
      db.prepare(`
        SELECT DISTINCT d.*
        FROM patent_documents d
        LEFT JOIN document_library_hits h
          ON h.case_id = d.case_id AND h.claim_no = d.claim_no AND h.doc_key = d.doc_key
          AND h.database = ? AND h.action IN ('evaluated', 'reused_evaluated')
        WHERE d.case_id = ? AND d.claim_no = ? AND d.status = 'evaluated'
          AND (d.evaluated_database = ? OR h.doc_key IS NOT NULL)
        ORDER BY d.doc_key ASC
      `).all(databaseFilter, caseId, claimNo, databaseFilter),
    )
    : plainRows(
      db.prepare(
        "SELECT * FROM patent_documents WHERE case_id = ? AND claim_no = ? AND status = 'evaluated' ORDER BY doc_key ASC",
      ).all(caseId, claimNo),
    );
  return rows.map((r) => ({
    doc_key: r.doc_key,
    display_pn: r.primary_pn,
    title: r.title || "",
    verdict_type: r.verdict_type,
    evaluated_database: r.evaluated_database,
    field_proximity: r.field_proximity || "unknown",
    problem_alignment: r.problem_alignment || "unknown",
    d1_fitness: r.d1_fitness || "unknown",
    combination_barriers: r.combination_barriers || "",
    sim_val: r.sim_val,
    disclosed_feature_ids: parseJsonArray(r.disclosed_features_json),
    missing_feature_ids: parseJsonArray(r.missing_features_json),
  }));
}

export function handleSearchCoord(db, args) {
  const action = args?.action;
  const caseId = String(args?.case_id ?? "").trim();
  const claimNo = Number(args?.claim_no);
  if (!caseId) fail("INVALID_INPUT", "case_id is required.");
  if (!Number.isSafeInteger(claimNo) || claimNo < 1) fail("INVALID_INPUT", "claim_no must be a positive integer.");

  if (action === "save_baseline") {
    assertCaseExists(db, caseId);
    const elementId = String(args.element_id ?? "").trim();
    if (!elementId) fail("INVALID_INPUT", "element_id is required.");
    const now = Date.now();
    withImmediateTransaction(db, () => {
      db.prepare(`
        INSERT INTO semantic_baselines (
          case_id, claim_no, element_id, reference_kind, reference, terms_zh_json, terms_en_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id, claim_no) DO UPDATE SET
          element_id = excluded.element_id,
          reference_kind = excluded.reference_kind,
          reference = excluded.reference,
          terms_zh_json = excluded.terms_zh_json,
          terms_en_json = excluded.terms_en_json,
          updated_at = excluded.updated_at
      `).run(
        caseId,
        claimNo,
        elementId,
        String(args.reference_kind ?? "").trim(),
        String(args.reference ?? "").trim(),
        JSON.stringify(Array.isArray(args.terms_zh) ? args.terms_zh : []),
        JSON.stringify(Array.isArray(args.terms_en) ? args.terms_en : []),
        now,
      );
    });
    return { ok: true, case_id: caseId, claim_no: claimNo, element_id: elementId, library_status: "baseline_ready" };
  }

  if (action === "get_baseline") {
    const row = plainRow(
      db.prepare("SELECT * FROM semantic_baselines WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo),
    );
    if (!row) return { ok: true, exists: false, case_id: caseId, claim_no: claimNo };
    return {
      ok: true,
      exists: true,
      case_id: caseId,
      claim_no: claimNo,
      element_id: row.element_id,
      reference_kind: row.reference_kind,
      reference: row.reference,
      terms_zh: parseJsonArray(row.terms_zh_json),
      terms_en: parseJsonArray(row.terms_en_json),
    };
  }

  if (action === "get_search_context") {
    const database = args.database ? normalizeDatabase(args.database) : null;
    const caseRow = plainRow(db.prepare("SELECT * FROM cases WHERE case_id = ?").get(caseId));
    if (!caseRow) fail("CASE_NOT_FOUND", `Case '${caseId}' not found.`);
    const baseline = plainRow(db.prepare("SELECT element_id, reference_kind FROM semantic_baselines WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo));
    const analysisRow = plainRow(
      db.prepare(`
        SELECT technical_problem, inventive_concept, key_means, technical_effect,
               effect_improvements_json, algorithm_flow, pre_search_ck_json
        FROM claim_analyses
        WHERE case_id = ? AND claim_no = ?
      `).get(caseId, claimNo),
    );
    const elements = loadSearchElements(db, caseId, claimNo);
    const scope = loadClaimScope(db, caseId, claimNo);
    const docs = loadEvaluatedDocs(db, caseId, claimNo);
    const arbiterSignals = loadArbiterReboundSignals(db, caseId, claimNo, database);
    const disqXSet = new Set(arbiterSignals.disqualified_x_doc_keys);
    const xDocs = docs.filter((d) => d.verdict_type === "X" && !disqXSet.has(d.doc_key));
    const yDocs = docs.filter((d) => d.verdict_type === "Y" || (d.verdict_type === "X" && disqXSet.has(d.doc_key)));
    const cover = computeEffectiveCover(scope.active_target_features, xDocs, yDocs);
    const activeTargetIdSet = new Set(scope.active_target_features.map((f) => String(f.feature_id)));
    const disclosedAnySet = new Set([...xDocs, ...yDocs].flatMap((d) => d.disclosed_feature_ids.map(String)));
    const requiresSearchGaps = scope.post_search_ck_list
      .filter((item) => item.verdict === "requires_search" && activeTargetIdSet.has(item.feature_id) && !disclosedAnySet.has(item.feature_id))
      .map((item) => item.feature_id);
    const combinedGaps = [...new Set([...cover.uncovered_inventive_points, ...requiresSearchGaps, ...arbiterSignals.arbiter_exposed_gaps])];
    const split = splitGapsByClaimScope(combinedGaps, scope.primary_feature_ids);
    const allShards = database
      ? plainRows(
        db.prepare(`
          SELECT round, shard_index, assigned_pages_json, status, slice_status
          FROM reader_shards
          WHERE case_id = ? AND claim_no = ? AND database = ?
          ORDER BY round ASC, shard_index ASC
        `).all(caseId, claimNo, database),
      ).map((s) => ({
        round: s.round,
        shard_index: s.shard_index,
        pages: parseJsonArray(s.assigned_pages_json),
        status: s.status,
        slice_status: s.slice_status || "",
      }))
      : [];
    const previousRounds = database
      ? plainRows(
        db.prepare(`
          SELECT round, level, strategy_group, query, total_hits, session_id, shard_count, recommended_action
          FROM search_rounds
          WHERE case_id = ? AND claim_no = ? AND database = ?
          ORDER BY round ASC
        `).all(caseId, claimNo, database),
      ).map((r) => ({
        ...r,
        shards: allShards.filter((s) => s.round === r.round),
      }))
      : [];
    const incompleteShards = database ? allShards.filter((s) => s.status !== "completed") : null;
    const previousReaderFeedback = database
      ? (() => {
        const fbRows = loadShardFeedbackRows(db, caseId, claimNo, database);
        const batchRows = loadBatchFeedbackRows(db, caseId, claimNo, database);
        const searchDirections = [...new Set([
          ...fbRows.map((s) => s.search_direction),
          ...batchRows.map((b) => b.search_direction),
        ].filter(Boolean))];
        const termHintsZh = [...new Set([
          ...fbRows.flatMap((s) => s.term_hints_zh),
          ...batchRows.flatMap((b) => b.term_hints_zh),
        ].filter(Boolean))];
        const termHintsEn = [...new Set([
          ...fbRows.flatMap((s) => s.term_hints_en),
          ...batchRows.flatMap((b) => b.term_hints_en),
        ].filter(Boolean))];
        const suggestedNewClassCodes = extractSuggestedClassCodes(
          [
            ...fbRows.flatMap((s) => [s.search_direction, s.reason]),
            ...batchRows.map((b) => b.search_direction),
          ],
          loadExistingClassCodes(db, caseId, claimNo),
        );
        return {
          search_directions: searchDirections,
          term_hints_zh: termHintsZh,
          term_hints_en: termHintsEn,
          suggested_new_class_codes: suggestedNewClassCodes,
        };
      })()
      : null;

    const knowledgeUtilization = database
      ? computeKnowledgeUtilization({ elements, rounds: previousRounds, isChineseDb: getDatabasePolicy(database)?.language !== "en" })
      : null;

    return {
      ok: true, case_id: caseId, claim_no: claimNo, target_claims: scope.target_claims,
      algorithm_flow: stripParagraphRefs(analysisRow?.algorithm_flow || ""),
      technical_problem: stripParagraphRefs(analysisRow?.technical_problem || ""),
      inventive_concept: stripParagraphRefs(analysisRow?.inventive_concept || ""),
      key_means: stripParagraphRefs(analysisRow?.key_means || ""),
      technical_effect: stripParagraphRefs(analysisRow?.technical_effect || ""),
      effect_improvements: parseJsonArray(analysisRow?.effect_improvements_json)
        .map((s) => stripParagraphRefs(String(s ?? "")))
        .filter(Boolean),
      abstract: stripParagraphRefs(caseRow.abstract || ""),
      pre_search_ck: parseJsonArray(analysisRow?.pre_search_ck_json),
      database, title: caseRow.title, application_number: caseRow.application_number,
      applicant: caseRow.applicant || "", inventor: caseRow.inventor || "",
      applicant_tokens: splitPartyTokens(caseRow.applicant), inventor_tokens: splitPartyTokens(caseRow.inventor),
      cutoff_date: caseRow.cutoff_date,
      baseline: baseline ? { element_id: baseline.element_id, reference_kind: baseline.reference_kind } : null,
      elements, target_features: scope.evaluation_features.map(formatScopeFeature),
      current_x_docs: xDocs, current_y_docs: yDocs, optimal_y_combinations: cover.best_combinations,
      gaps: combinedGaps, independent_gaps: split.independent_gaps, dependent_gaps: split.dependent_gaps,
      arbiter_rebound: arbiterSignals, previous_rounds: previousRounds,
      ...(incompleteShards ? { incomplete_shards: incompleteShards } : {}),
      ...(knowledgeUtilization ? { knowledge_utilization: knowledgeUtilization } : {}),
      ...(previousReaderFeedback ? { previous_reader_feedback: previousReaderFeedback } : {}),
    };
  }

  if (action === "compile_query") {
    return compileSearchQuery(db, args);
  }

  if (action === "record_search_round") {
    assertCaseExists(db, caseId);
    const database = normalizeDatabase(args.database);
    const round = Number(args.round);
    const totalHits = Number(args.total_hits);
    const sessionId = String(args.session_id ?? "").trim();
    const query = String(args.query ?? "").trim();
    if (!Number.isSafeInteger(round) || round < 1) fail("INVALID_INPUT", "round must be a positive integer.");
    if (!Number.isSafeInteger(totalHits) || totalHits < 0) fail("INVALID_INPUT", "total_hits must be a non-negative integer.");
    if (!sessionId) fail("INVALID_INPUT", "session_id is required.");
    if (!query) fail("INVALID_INPUT", "query is required.");

    const covered = Array.isArray(args.covered_features) ? args.covered_features.map(String) : [];
    const residual = Array.isArray(args.residual_features) ? args.residual_features.map(String) : [];
    const overlap = covered.filter((id) => residual.includes(id));
    if (overlap.length > 0) {
      fail("OVERLAPPING_FEATURES", `Feature(s) appear in both covered_features and residual_features: ${overlap.join(", ")}.`);
    }

    const warnings = [];
    const prev = plainRow(
      db.prepare(`
        SELECT query FROM search_rounds
        WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?
      `).get(caseId, claimNo, database, round - 1),
    );
    if (prev && isProximityOnlyDiff(prev.query, query)) {
      warnings.push("Query differs from previous round only in proximity distances (nD/nW). Change terms, classifications, or logical structure next time.");
    }

    const plan = computeShardPlan(totalHits);
    const now = Date.now();

    const idempotentReturn = withImmediateTransaction(db, () => {
      const existingRound = plainRow(
        db.prepare(`
          SELECT session_id, total_hits FROM search_rounds
          WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?
        `).get(caseId, claimNo, database, round),
      );
      if (existingRound) {
        if (existingRound.session_id === sessionId && existingRound.total_hits === totalHits) {
          return true;
        }
        const activeShards = Number(plainRow(
          db.prepare(`
            SELECT COUNT(*) AS cnt FROM reader_shards
            WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND status = 'completed'
          `).get(caseId, claimNo, database, round),
        ).cnt);
        const shardHits = Number(plainRow(
          db.prepare(`
            SELECT COUNT(*) AS cnt FROM document_library_hits
            WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?
          `).get(caseId, claimNo, database, round),
        ).cnt);
        const activeBatches = Number(plainRow(
          db.prepare(`
            SELECT COUNT(*) AS cnt FROM reader_batches
            WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?
          `).get(caseId, claimNo, database, round),
        ).cnt);
        if (activeShards > 0 || shardHits > 0 || activeBatches > 0) {
          fail("ROUND_LOCKED", `Round ${round} for ${database} already has reader progress and cannot be overwritten.`);
        }
      }

      const incompletePrevShards = plainRows(
        db.prepare(`
          SELECT round, shard_index, status FROM reader_shards
          WHERE case_id = ? AND claim_no = ? AND database = ? AND round < ? AND status != 'completed'
          ORDER BY round ASC, shard_index ASC
        `).all(caseId, claimNo, database, round),
      );
      const activePrevBatches = plainRows(
        db.prepare(`
          SELECT round, shard_index, batch_id, status FROM reader_batches
          WHERE case_id = ? AND claim_no = ? AND database = ? AND round < ? AND status IN ('pending', 'running')
          ORDER BY round ASC, shard_index ASC, batch_id ASC
        `).all(caseId, claimNo, database, round),
      );
      if (incompletePrevShards.length > 0 || activePrevBatches.length > 0) {
        fail(
          "PREVIOUS_ROUND_INCOMPLETE",
          `Cannot start round ${round} for ${database} while earlier round(s) still have unfinished reader work (${incompletePrevShards.length} shard(s), ${activePrevBatches.length} active batch(es)). Wait for TaskWait and finish earlier shards before compiling/recording the next round.`,
          { details: { incomplete_shards: incompletePrevShards, active_batches: activePrevBatches } },
        );
      }

      db.prepare(`
        INSERT INTO library_runs (case_id, claim_no, database, library_status, stop_reason, preliminary, updated_at)
        VALUES (?, ?, ?, 'running', '', 0, ?)
        ON CONFLICT(case_id, claim_no, database) DO UPDATE SET
          library_status = 'running',
          stop_reason = '',
          preliminary = 0,
          updated_at = excluded.updated_at
      `).run(caseId, claimNo, database, now);

      db.prepare(`
        INSERT INTO search_rounds (
          case_id, claim_no, database, round, level, strategy_group, query, query_summary,
          covered_features_json, residual_features_json, diff_note, rationale,
          session_id, total_hits, total_pages, shard_count, min_reads_per_shard,
          recommended_action, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id, claim_no, database, round) DO UPDATE SET
          level = excluded.level,
          strategy_group = excluded.strategy_group,
          query = excluded.query,
          query_summary = excluded.query_summary,
          covered_features_json = excluded.covered_features_json,
          residual_features_json = excluded.residual_features_json,
          diff_note = excluded.diff_note,
          rationale = excluded.rationale,
          session_id = excluded.session_id,
          total_hits = excluded.total_hits,
          total_pages = excluded.total_pages,
          shard_count = excluded.shard_count,
          min_reads_per_shard = excluded.min_reads_per_shard,
          recommended_action = excluded.recommended_action
      `).run(
        caseId,
        claimNo,
        database,
        round,
        String(args.level ?? "").trim(),
        String(args.strategy_group ?? "").trim(),
        query,
        String(args.query_summary ?? "").trim(),
        JSON.stringify(covered),
        JSON.stringify(residual),
        String(args.diff_note ?? "").trim(),
        String(args.rationale ?? "").trim(),
        sessionId,
        totalHits,
        plan.total_pages,
        plan.shard_count,
        plan.min_reads_per_shard,
        plan.recommended_action,
        now,
      );

      db.prepare(
        "DELETE FROM reader_shards WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?",
      ).run(caseId, claimNo, database, round);
      const insertShard = db.prepare(`
        INSERT INTO reader_shards (
          case_id, claim_no, database, round, shard_index, assigned_pages_json, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      `);
      for (const s of plan.shards) {
        insertShard.run(caseId, claimNo, database, round, s.shard_index, JSON.stringify(s.pages), now);
      }
      return false;
    });

    const queryPrescriptions = maybeDiagnoseQuery(database, query, totalHits);
    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      database,
      round,
      session_id: sessionId,
      shard_plan: plan,
      ...(queryPrescriptions ? { query_adjustment_prescriptions: queryPrescriptions } : {}),
      ...(idempotentReturn ? { idempotent: true } : {}),
      warnings,
    };
  }

  if (action === "get_round_summary") {
    const database = normalizeDatabase(args.database);
    const round = Number(args.round);
    const maxRounds = Number.isSafeInteger(args.max_rounds) && args.max_rounds > 0 ? args.max_rounds : DEFAULT_MAX_ROUNDS;
    const hardMaxRounds = Number.isSafeInteger(args.hard_max_rounds) && args.hard_max_rounds >= maxRounds
      ? args.hard_max_rounds
      : undefined;
    if (!Number.isSafeInteger(round) || round < 1) fail("INVALID_INPUT", "round must be a positive integer.");

    const roundRow = plainRow(
      db.prepare(`
        SELECT shard_count, total_hits, query, recommended_action FROM search_rounds
        WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?
      `).get(caseId, claimNo, database, round),
    );
    if (!roundRow) fail("ROUND_NOT_FOUND", `Round ${round} for ${database} not found.`);

    const shards = plainRows(
      db.prepare(`
        SELECT * FROM reader_shards
        WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?
        ORDER BY shard_index ASC
      `).all(caseId, claimNo, database, round),
    );
    const zeroShardRound = Number(roundRow.shard_count) === 0;
    const shardsComplete = zeroShardRound || (shards.length > 0 && shards.every((s) => s.status === "completed"));
    const allShardsExhausted = !zeroShardRound && shardsComplete && shards.every((s) => s.slice_status === "exhausted");

    const libraryStats = loadLibraryHitStats(db, caseId, claimNo, database);

    const scope = loadClaimScope(db, caseId, claimNo);
    const libDocs = loadEvaluatedDocs(db, caseId, claimNo, database);
    const arbiterSignals = loadArbiterReboundSignals(db, caseId, claimNo, database);
    const disqXSet = new Set(arbiterSignals.disqualified_x_doc_keys);
    const xDocs = libDocs.filter((d) => d.verdict_type === "X" && !disqXSet.has(d.doc_key));
    const yDocs = libDocs.filter((d) => d.verdict_type === "Y" || (d.verdict_type === "X" && disqXSet.has(d.doc_key)));
    const cover = computeEffectiveCover(scope.active_target_features, xDocs, yDocs);
    const activeTargetIdSet = new Set(scope.active_target_features.map((f) => String(f.feature_id)));
    const disclosedLibSet = new Set([...xDocs, ...yDocs].flatMap((d) => d.disclosed_feature_ids.map(String)));
    const requiresSearchGaps = scope.post_search_ck_list
      .filter((item) => item.verdict === "requires_search" && activeTargetIdSet.has(item.feature_id) && !disclosedLibSet.has(item.feature_id))
      .map((item) => item.feature_id);
    const combinedGaps = [...new Set([...cover.uncovered_inventive_points, ...requiresSearchGaps, ...arbiterSignals.arbiter_exposed_gaps])];
    const split = splitGapsByClaimScope(combinedGaps, scope.primary_feature_ids);
    const primaryActiveIds = [...scope.primary_feature_ids].filter((fid) => !scope.pre_search_ck_ids.has(fid));
    const independentXDocs = libDocs.filter((d) => !disqXSet.has(d.doc_key) && primaryActiveIds.length > 0 && primaryActiveIds.every((fid) => d.disclosed_feature_ids.includes(fid)));
    const stopMetrics = computeLibraryStopMetrics(cover, libDocs, disqXSet);

    const currentRoundBatchesAll = loadBatchFeedbackRows(db, caseId, claimNo, database, round, { includeAllStatuses: true });
    const currentRoundBatches = currentRoundBatchesAll.filter((b) => b.status === "completed" || b.status === "partial");
    const allBatchesFeedback = loadBatchFeedbackRows(db, caseId, claimNo, database);

    const termHintsZh = [...new Set([
      ...shards.flatMap((s) => parseJsonArray(s.term_hints_zh_json)),
      ...currentRoundBatches.flatMap((b) => b.term_hints_zh),
    ].map((v) => String(v ?? "").trim()).filter(Boolean))];
    const termHintsEn = [...new Set([
      ...shards.flatMap((s) => parseJsonArray(s.term_hints_en_json)),
      ...currentRoundBatches.flatMap((b) => b.term_hints_en),
    ].map((v) => String(v ?? "").trim()).filter(Boolean))];
    const searchDirections = [...new Set([
      ...shards.map((s) => s.search_direction),
      ...currentRoundBatches.map((b) => b.search_direction),
    ].map((v) => String(v ?? "").trim()).filter(Boolean))];

    const stopDecision = evaluateLibraryStop({
      cumulativeFullTextRead: libraryStats.cumulative_full_text_read,
      effectiveReviewed: libraryStats.effective_reviewed,
      xDocsCount: xDocs.length,
      yDocsCount: yDocs.length,
      valuableDocsCount: xDocs.length + yDocs.length,
      inventiveGapsCount: cover.uncovered_inventive_points.length,
      activeGapsCount: combinedGaps.length,
      bestYComboCardinality: stopMetrics.bestYComboCardinality,
      hasQualifiedD1: stopMetrics.hasQualifiedD1,
      reboundTargetRound: arbiterSignals.rebound_target_round,
      reboundActive: arbiterSignals.rebound_active,
      postReboundNewXCount: arbiterSignals.post_rebound_new_x_count,
      postReboundNewValuableCount: arbiterSignals.post_rebound_new_valuable_count,
      allShardsExhausted,
      shardsComplete,
      currentRound: round,
      maxRounds,
      hardMaxRounds,
    });

    const allRounds = plainRows(
      db.prepare(`
        SELECT round, level, strategy_group, query, total_hits FROM search_rounds
        WHERE case_id = ? AND claim_no = ? AND database = ?
        ORDER BY round ASC
      `).all(caseId, claimNo, database),
    );
    const caseParties = plainRow(db.prepare("SELECT applicant, inventor FROM cases WHERE case_id = ?").get(caseId));
    const hasApplicantOrInventor = splitPartyTokens(caseParties?.applicant).length > 0 || splitPartyTokens(caseParties?.inventor).length > 0;
    const usedExtraFilterPaIn = hasPaOrInFilter(allRounds);
    const allShardsFeedback = loadShardFeedbackRows(db, caseId, claimNo, database);
    const currentRoundShards = shards.map((s) => ({
      shard_index: s.shard_index,
      slice_status: s.slice_status,
      reason: s.reason || "",
      search_direction: s.search_direction || "",
      term_hints_zh: parseJsonArray(s.term_hints_zh_json),
      term_hints_en: parseJsonArray(s.term_hints_en_json),
    }));
    const elements = loadSearchElements(db, caseId, claimNo);
    const roundNovelty = computeRoundNovelty(db, { caseId, claimNo, database, round });
    const knowledgeUtilization = computeKnowledgeUtilization({ elements, rounds: allRounds, isChineseDb: getDatabasePolicy(database)?.language !== "en" });
    const queryPrescriptions = maybeDiagnoseQuery(database, roundRow.query, Number(roundRow.total_hits));
    const adaptiveFeedback = buildAdaptiveFeedback({
      currentRound: round,
      maxRounds,
      effectiveMaxRounds: stopDecision.effective_max_rounds,
      stopDecision,
      xDocsCount: xDocs.length,
      yDocsCount: yDocs.length,
      gaps: combinedGaps,
      independentGaps: split.independent_gaps,
      dependentGaps: split.dependent_gaps,
      allRounds,
      currentRoundShards,
      allShardsFeedback,
      currentRoundBatches,
      allBatchesFeedback,
      existingClassCodes: loadExistingClassCodes(db, caseId, claimNo),
      hasApplicantOrInventor,
      usedExtraFilterPaIn,
      roundNovelty,
      knowledgeUtilization,
      queryPrescriptions,
    });

    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      target_claims: scope.target_claims,
      database,
      round,
      shards: shards.map((s) => ({
        shard_index: s.shard_index,
        status: s.status,
        slice_status: s.slice_status,
        pages_read: parseJsonArray(s.pages_read_json),
        reason: s.reason,
        notes: s.notes,
        batches: currentRoundBatchesAll
          .filter((b) => Number(b.shard_index) === Number(s.shard_index))
          .map((b) => ({
            batch_id: b.batch_id,
            status: b.status,
            doc_count: b.doc_count,
            search_direction: b.search_direction,
            term_hints_zh: b.term_hints_zh,
            term_hints_en: b.term_hints_en,
            notes: b.notes,
          })),
      })),
      library_stats: libraryStats,
      x_docs: xDocs,
      independent_x_docs: independentXDocs,
      y_docs: yDocs,
      optimal_y_combinations: cover.best_combinations,
      gaps: combinedGaps,
      independent_gaps: split.independent_gaps,
      dependent_gaps: split.dependent_gaps,
      term_hints_zh: termHintsZh,
      term_hints_en: termHintsEn,
      search_directions: searchDirections,
      stop_decision: stopDecision,
      adaptive_feedback: adaptiveFeedback,
      round_novelty: roundNovelty,
      knowledge_utilization: knowledgeUtilization,
      ...(queryPrescriptions ? { query_adjustment_prescriptions: queryPrescriptions } : {}),
    };
  }

  if (action === "finish_library") {
    assertCaseExists(db, caseId);
    const database = normalizeDatabase(args.database);
    const stopReason = String(args.stop_reason ?? "library_done").trim();
    if (!["library_done", "max_rounds", "error"].includes(stopReason)) {
      fail("INVALID_INPUT", "stop_reason must be 'library_done', 'max_rounds', or 'error'.");
    }
    const maxRounds = Number.isSafeInteger(args.max_rounds) && args.max_rounds > 0 ? args.max_rounds : DEFAULT_MAX_ROUNDS;
    const hardMaxRounds = Number.isSafeInteger(args.hard_max_rounds) && args.hard_max_rounds >= maxRounds
      ? args.hard_max_rounds
      : maxRounds + ADAPTIVE_EXTENSION_ROUNDS;
    const preliminary = args.preliminary === true ? 1 : 0;
    const notes = String(args.notes ?? "").trim();

    const now = Date.now();
    return withImmediateTransaction(db, () => {
      const sessions = plainRows(
        db.prepare(`
          SELECT round, level, strategy_group, query, session_id, total_hits FROM search_rounds
          WHERE case_id = ? AND claim_no = ? AND database = ? ORDER BY round ASC
        `).all(caseId, claimNo, database),
      );
      const libDocs = loadEvaluatedDocs(db, caseId, claimNo, database);
      const arbiterSignals = loadArbiterReboundSignals(db, caseId, claimNo, database);
      const disqXSet = new Set(arbiterSignals.disqualified_x_doc_keys);
      const effectiveX = libDocs.filter((d) => d.verdict_type === "X" && !disqXSet.has(d.doc_key));
      const yDocs = libDocs.filter((d) => d.verdict_type === "Y" || (d.verdict_type === "X" && disqXSet.has(d.doc_key)));

      const incompleteShards = plainRows(
        db.prepare(`
          SELECT round, shard_index, status FROM reader_shards
          WHERE case_id = ? AND claim_no = ? AND database = ? AND status != 'completed'
          ORDER BY round ASC, shard_index ASC
        `).all(caseId, claimNo, database),
      );
      const activeBatches = plainRows(
        db.prepare(`
          SELECT round, shard_index, batch_id, status FROM reader_batches
          WHERE case_id = ? AND claim_no = ? AND database = ? AND status IN ('pending', 'running')
          ORDER BY round ASC, shard_index ASC, batch_id ASC
        `).all(caseId, claimNo, database),
      );
      const activeLeases = plainRows(
        db.prepare(`
          SELECT doc_key, primary_pn, owner_round, owner_shard, owner_batch FROM patent_documents
          WHERE case_id = ? AND claim_no = ? AND status = 'reading' AND owner_database = ? AND lease_expires_at > ?
          ORDER BY owner_round ASC, owner_shard ASC, doc_key ASC
        `).all(caseId, claimNo, database, now),
      );

      if (stopReason !== "error") {
        if (incompleteShards.length > 0 || activeBatches.length > 0 || activeLeases.length > 0) {
          fail(
            "PREMATURE_LIBRARY_STOP",
            `Cannot stop ${database} while reader work remains active (${incompleteShards.length} incomplete shard(s), ${activeBatches.length} active batch(es), ${activeLeases.length} active reading lease(s)).`,
            {
              details: {
                incomplete_shards: incompleteShards,
                active_batches: activeBatches,
                active_reading_leases: activeLeases,
              },
            },
          );
        }
        const scope = loadClaimScope(db, caseId, claimNo);
        const cover = computeEffectiveCover(scope.active_target_features, effectiveX, yDocs);
        const activeTargetIdSet = new Set(scope.active_target_features.map((f) => String(f.feature_id)));
        const disclosedLibSet = new Set([...effectiveX, ...yDocs].flatMap((d) => d.disclosed_feature_ids.map(String)));
        const requiresSearchGaps = scope.post_search_ck_list
          .filter((item) => item.verdict === "requires_search" && activeTargetIdSet.has(item.feature_id) && !disclosedLibSet.has(item.feature_id))
          .map((item) => item.feature_id);
        const combinedGaps = [...new Set([...cover.uncovered_inventive_points, ...requiresSearchGaps, ...arbiterSignals.arbiter_exposed_gaps])];
        const split = splitGapsByClaimScope(combinedGaps, scope.primary_feature_ids);
        const libraryStats = loadLibraryHitStats(db, caseId, claimNo, database);
        const depth = libraryStats.effective_reviewed;
        const roundsCompleted = sessions.length;
        const hasUsableDocs = effectiveX.length > 0 || yDocs.length > 0;
        const effectiveMaxRounds = hasUsableDocs ? maxRounds : hardMaxRounds;
        const stopMetrics = computeLibraryStopMetrics(cover, libDocs, disqXSet);
        const stopCheck = evaluateLibraryStop({
          cumulativeFullTextRead: libraryStats.cumulative_full_text_read,
          effectiveReviewed: libraryStats.effective_reviewed,
          xDocsCount: effectiveX.length,
          yDocsCount: yDocs.length,
          inventiveGapsCount: cover.uncovered_inventive_points.length,
          activeGapsCount: combinedGaps.length,
          bestYComboCardinality: stopMetrics.bestYComboCardinality,
          hasQualifiedD1: stopMetrics.hasQualifiedD1,
          reboundTargetRound: arbiterSignals.rebound_target_round,
          reboundActive: arbiterSignals.rebound_active,
          postReboundNewXCount: arbiterSignals.post_rebound_new_x_count,
          postReboundNewValuableCount: arbiterSignals.post_rebound_new_valuable_count,
          allShardsExhausted: false,
          shardsComplete: true,
          currentRound: roundsCompleted,
          maxRounds,
          hardMaxRounds,
        });
        const genuineDone = stopCheck.stop_reason === "library_done";
        const prematureDone = stopReason === "library_done" && !genuineDone;
        const prematureMax = stopReason === "max_rounds"
          && roundsCompleted < effectiveMaxRounds
          && !(preliminary === 1 && roundsCompleted === 0);

        if (prematureDone || prematureMax) {
          const allShardsFeedback = loadShardFeedbackRows(db, caseId, claimNo, database);
          const allBatchesFeedback = loadBatchFeedbackRows(db, caseId, claimNo, database);
          const lastRound = sessions.length > 0 ? Number(sessions.at(-1).round) : 0;
          const currentRoundShards = allShardsFeedback.filter((s) => Number(s.round) === lastRound);
          const currentRoundBatches = allBatchesFeedback.filter((b) => Number(b.round) === lastRound);
          const caseParties = plainRow(db.prepare("SELECT applicant, inventor FROM cases WHERE case_id = ?").get(caseId));
          const hasApplicantOrInventor = splitPartyTokens(caseParties?.applicant).length > 0 || splitPartyTokens(caseParties?.inventor).length > 0;
          const usedExtraFilterPaIn = hasPaOrInFilter(sessions);
          const feedback = buildAdaptiveFeedback({
            currentRound: lastRound,
            maxRounds,
            effectiveMaxRounds,
            stopDecision: { should_stop: false, adaptive_extension_active: !hasUsableDocs && roundsCompleted >= maxRounds },
            xDocsCount: effectiveX.length,
            yDocsCount: yDocs.length,
            gaps: combinedGaps,
            independentGaps: split.independent_gaps,
            dependentGaps: split.dependent_gaps,
            allRounds: sessions,
            currentRoundShards,
            allShardsFeedback,
            currentRoundBatches,
            allBatchesFeedback,
            existingClassCodes: loadExistingClassCodes(db, caseId, claimNo),
            hasApplicantOrInventor,
            usedExtraFilterPaIn,
          });
          fail(
            "PREMATURE_LIBRARY_STOP",
            `Cannot stop ${database} with stop_reason='${stopReason}' after ${roundsCompleted}/${effectiveMaxRounds} round(s) (reviewed=${depth}, X=${effectiveX.length}, Y=${yDocs.length}, gaps=${combinedGaps.length}, bestY=${stopMetrics.bestYComboCardinality ?? "n/a"}, qualifiedD1=${stopMetrics.hasQualifiedD1}). Continue pivoting using reader feedback.`,
            {
              details: {
                rounds_completed: roundsCompleted,
                effective_max_rounds: effectiveMaxRounds,
                reviewed_depth: depth,
                x_count: effectiveX.length,
                y_count: yDocs.length,
                uncovered_gaps: combinedGaps,
                best_y_combo_cardinality: stopMetrics.bestYComboCardinality,
                has_qualified_d1: stopMetrics.hasQualifiedD1,
                untried_levels: feedback.untried_levels,
                untried_strategy_groups: feedback.untried_strategy_groups,
                suggested_new_class_codes: feedback.suggested_new_class_codes,
                search_directions: feedback.history_search_directions,
                term_hints_zh: feedback.history_term_hints_zh,
                term_hints_en: feedback.history_term_hints_en,
                recommended_next_pivots: feedback.recommended_next_pivots,
              },
            },
          );
        }
      }

      db.prepare(`
        INSERT INTO library_runs (case_id, claim_no, database, library_status, stop_reason, preliminary, notes, updated_at)
        VALUES (?, ?, ?, 'done', ?, ?, ?, ?)
        ON CONFLICT(case_id, claim_no, database) DO UPDATE SET
          library_status = 'done',
          stop_reason = excluded.stop_reason,
          preliminary = excluded.preliminary,
          notes = excluded.notes,
          updated_at = excluded.updated_at
      `).run(caseId, claimNo, database, stopReason, preliminary, notes, now);

      const warnings = [];
      if (stopReason === "error" && (incompleteShards.length > 0 || activeBatches.length > 0 || activeLeases.length > 0)) {
        warnings.push(
          `Finished ${database} with stop_reason='error' while reader work remained active (${incompleteShards.length} incomplete shard(s), ${activeBatches.length} active batch(es), ${activeLeases.length} active reading lease(s)).`,
        );
      }

      return {
        ok: true,
        case_id: caseId,
        claim_no: claimNo,
        database,
        library_status: "done",
        stop_reason: stopReason,
        preliminary: preliminary === 1,
        rounds: sessions.length,
        sessions: sessions.map((s) => s.session_id),
        x_count: effectiveX.length,
        y_count: yDocs.length,
        x_list: effectiveX.map((d) => d.display_pn),
        y_list: yDocs.map((d) => ({
          pn: d.display_pn,
          disclosed_features: d.disclosed_feature_ids,
        })),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    });
  }

  fail("INVALID_INPUT", `Unsupported pw_search_coord action: '${action}'.`);
}
