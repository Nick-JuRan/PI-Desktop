/**
 * Pure sharding math and deterministic library stop-condition evaluator.
 */

import { WORKFLOW_CONFIG } from "./config.mjs";

const SHARD_CFG = WORKFLOW_CONFIG.shardingAndStop;

export const MAX_RETAINED_HITS = SHARD_CFG.maxRetainedHits;
export const PAGE_SIZE = SHARD_CFG.pageSize;
export const MAX_SHARDS = SHARD_CFG.maxShards;
export const TARGET_PAGES_PER_SHARD = SHARD_CFG.targetPagesPerShard;
export const MIN_FULL_TEXT_PER_LIBRARY = SHARD_CFG.minFullTextPerLibrary;
export const DEFAULT_MAX_ROUNDS = SHARD_CFG.defaultMaxRounds;
export const ADAPTIVE_EXTENSION_ROUNDS = SHARD_CFG.adaptiveExtensionRounds;

const ALL_LEVELS = ["L1", "L2", "L3"];
const ALL_STRATEGY_GROUPS = ["G1", "G2", "G3", "G4", "G5", "G6"];
const CLASS_CODE_EXTRACT_RE = /\b([A-HY]\d{2}[A-Z]\s*\d{1,4}\/\d{2,6})\b/gi;

/**
 * Compute deterministic interleaved reader shards for a Boolean search hit count.
 */
export function computeShardPlan(totalHits) {
  const hits = Number(totalHits);
  if (!Number.isSafeInteger(hits) || hits < 0) {
    throw new RangeError(`total_hits must be a non-negative integer, got ${totalHits}`);
  }
  const retainedHits = Math.min(hits, MAX_RETAINED_HITS);
  if (hits === 0) {
    return {
      recommended_action: "broaden_or_stop",
      truncated_top_400: false,
      total_hits: 0,
      retained_hits: 0,
      total_pages: 0,
      shard_count: 0,
      min_reads_per_shard: 0,
      shards: [],
    };
  }
  if (hits > SHARD_CFG.softTruncatedMaxHits) {
    return {
      recommended_action: "narrow_query",
      truncated_top_400: false,
      total_hits: hits,
      retained_hits: MAX_RETAINED_HITS,
      total_pages: Math.ceil(MAX_RETAINED_HITS / PAGE_SIZE),
      shard_count: 0,
      min_reads_per_shard: 0,
      shards: [],
    };
  }
  if (hits >= MAX_RETAINED_HITS) {
    const totalPages = Math.ceil(MAX_RETAINED_HITS / PAGE_SIZE);
    const readPages = Math.min(SHARD_CFG.truncatedReadMaxPages, totalPages);
    return {
      recommended_action: "dispatch_readers_truncated",
      truncated_top_400: true,
      total_hits: hits,
      retained_hits: MAX_RETAINED_HITS,
      total_pages: totalPages,
      shard_count: 1,
      min_reads_per_shard: MIN_FULL_TEXT_PER_LIBRARY,
      shards: [{ shard_index: 1, pages: Array.from({ length: readPages }, (_, i) => i + 1) }],
    };
  }
  const totalPages = Math.ceil(retainedHits / PAGE_SIZE);
  const shardCount = Math.min(MAX_SHARDS, Math.max(1, Math.ceil(totalPages / TARGET_PAGES_PER_SHARD)));
  const minReadsPerShard = Math.ceil(MIN_FULL_TEXT_PER_LIBRARY / shardCount);
  const shards = [];
  for (let k = 1; k <= shardCount; k += 1) {
    const pages = [];
    for (let p = k; p <= totalPages; p += shardCount) {
      pages.push(p);
    }
    shards.push({ shard_index: k, pages });
  }
  return {
    recommended_action: "dispatch_readers",
    truncated_top_400: false,
    total_hits: hits,
    retained_hits: retainedHits,
    total_pages: totalPages,
    shard_count: shardCount,
    min_reads_per_shard: minReadsPerShard,
    shards,
  };
}

/**
 * Evaluate whether a library search loop should stop or continue after a round.
 *
 * `allShardsExhausted` only means the current round's pages were read — never
 * that the entire database is exhausted. When zero usable (X/Y) documents have
 * been found, the round ceiling automatically extends beyond `maxRounds` so
 * the searcher must pivot using reader feedback before giving up.
 */
export function evaluateLibraryStop({
  cumulativeFullTextRead,
  effectiveReviewed,
  xDocsCount = 0,
  yDocsCount = 0,
  valuableDocsCount,
  inventiveGapsCount,
  activeGapsCount = null,
  bestYComboCardinality = null,
  hasQualifiedD1 = true,
  reboundTargetRound = 0,
  reboundActive = false,
  postReboundNewXCount = 0,
  postReboundNewValuableCount = 0,
  allShardsExhausted,
  shardsComplete,
  currentRound,
  maxRounds = DEFAULT_MAX_ROUNDS,
  hardMaxRounds,
}) {
  const safeMaxRounds = Number.isSafeInteger(maxRounds) && maxRounds > 0 ? maxRounds : DEFAULT_MAX_ROUNDS;
  const resolvedHardMax = Number.isSafeInteger(hardMaxRounds) && hardMaxRounds >= safeMaxRounds
    ? hardMaxRounds
    : safeMaxRounds + ADAPTIVE_EXTENSION_ROUNDS;
  const xCount = Number(xDocsCount ?? 0);
  const yCount = Number(yDocsCount ?? 0);
  const newXCount = Number(postReboundNewXCount ?? 0);
  const newValuableCount = Number(postReboundNewValuableCount ?? 0);
  const isReboundActive = Boolean(reboundActive);
  const hasUsableDocs = xCount + yCount > 0;
  const effectiveMaxRounds = hasUsableDocs ? safeMaxRounds : resolvedHardMax;
  const effectiveGapsCount = activeGapsCount !== null && activeGapsCount !== undefined
    ? Number(activeGapsCount)
    : Number(inventiveGapsCount ?? 0);

  if (!shardsComplete) {
    return {
      should_stop: false,
      library_status: "running",
      stop_reason: null,
      effective_max_rounds: effectiveMaxRounds,
      adaptive_extension_active: false,
      must_pivot: false,
      explanation: "One or more reader shards for this round have not finished yet.",
    };
  }
  const depth = Math.max(cumulativeFullTextRead ?? 0, effectiveReviewed ?? 0);
  const lateThreshold = safeMaxRounds <= 2
    ? safeMaxRounds
    : Math.round(safeMaxRounds * SHARD_CFG.earlyStopLateRoundRatio);
  const allowedMaxY = currentRound >= lateThreshold
    ? SHARD_CFG.earlyStopMaxYComboCardinalityLate
    : SHARD_CFG.earlyStopMaxYComboCardinalityEarly;
  const yCardinalityTooWide = xCount === 0
    && bestYComboCardinality !== null
    && Number.isFinite(bestYComboCardinality)
    && bestYComboCardinality > allowedMaxY;
  const lacksQualifiedD1 = xCount === 0
    && SHARD_CFG.earlyStopRequireQualifiedD1
    && hasQualifiedD1 === false;
  const reboundPending = isReboundActive
    ? (reboundTargetRound > 0 && currentRound < reboundTargetRound)
    : (reboundTargetRound > 0 && currentRound < reboundTargetRound && xCount === 0);
  const reboundLacksNewPriorArt = isReboundActive && newXCount === 0 && newValuableCount === 0;
  const libraryDoneQualified = isReboundActive
    ? (
      currentRound >= reboundTargetRound
      && (
        newXCount > 0
        || (newValuableCount > 0 && effectiveGapsCount === 0 && !yCardinalityTooWide && !lacksQualifiedD1)
      )
    )
    : (
      !reboundPending
      && (
        xCount > 0
        || (hasUsableDocs && effectiveGapsCount === 0 && !yCardinalityTooWide && !lacksQualifiedD1)
      )
    );

  if (depth >= MIN_FULL_TEXT_PER_LIBRARY && libraryDoneQualified) {
    return {
      should_stop: true,
      library_status: "done",
      stop_reason: "library_done",
      effective_max_rounds: effectiveMaxRounds,
      adaptive_extension_active: false,
      must_pivot: false,
      explanation: (xCount > 0 || (isReboundActive && newXCount > 0))
        ? `Reviewed ${depth} document(s) (raw full-text=${cumulativeFullTextRead}) and found ${isReboundActive ? newXCount : xCount} X document(s).`
        : `Reviewed ${depth} document(s) (raw full-text=${cumulativeFullTextRead}) and achieved cohesive inventive-point coverage via ${yCount} Y document(s) (best combo size=${bestYComboCardinality ?? "n/a"}, qualified D1=${hasQualifiedD1}).`,
    };
  }
  if (currentRound >= effectiveMaxRounds) {
    return {
      should_stop: true,
      library_status: "done",
      stop_reason: "max_rounds",
      effective_max_rounds: effectiveMaxRounds,
      adaptive_extension_active: !hasUsableDocs && effectiveMaxRounds > safeMaxRounds,
      must_pivot: false,
      explanation: hasUsableDocs
        ? `Reached round limit (${currentRound}/${effectiveMaxRounds}); ${effectiveGapsCount} gap(s) remain.`
        : `Reached extended adaptive round limit (${currentRound}/${effectiveMaxRounds}) with 0 usable X/Y documents; manual review required.`,
    };
  }
  const extensionActive = !hasUsableDocs && currentRound >= safeMaxRounds;
  const reasons = [];
  if (!hasUsableDocs) {
    reasons.push("0 usable X/Y documents found yet");
  } else if (effectiveGapsCount > 0) {
    reasons.push(`${effectiveGapsCount} active gap feature(s) remain`);
  }
  if (reboundPending) {
    reasons.push(`arbiter rebound requires at least 1 rebound round (through round ${reboundTargetRound})`);
  }
  if (reboundLacksNewPriorArt) {
    reasons.push("arbiter rebound has not yet found new post-disqualification X/Y prior art");
  }
  if (yCardinalityTooWide) {
    reasons.push(`best Y combination requires ${bestYComboCardinality} docs (> early-stop cap ${allowedMaxY}); keep searching for a single X or tighter D1+D2`);
  }
  if (lacksQualifiedD1) {
    reasons.push("no same/adjacent-field qualified D1 anchor found yet (distant/poor-fitness candidates cannot trigger early stop)");
  }
  if (depth < MIN_FULL_TEXT_PER_LIBRARY) {
    reasons.push(`only ${depth}/${MIN_FULL_TEXT_PER_LIBRARY} document(s) reviewed so far`);
  }
  if (allShardsExhausted) {
    reasons.push("current round's shards are exhausted (database is NOT exhausted — pivot query angle)");
  }
  if (extensionActive) {
    reasons.push(`adaptive extension active (${currentRound}/${effectiveMaxRounds})`);
  }
  return {
    should_stop: false,
    library_status: "running",
    stop_reason: null,
    effective_max_rounds: effectiveMaxRounds,
    adaptive_extension_active: extensionActive,
    must_pivot: Boolean(allShardsExhausted || !hasUsableDocs || yCardinalityTooWide || lacksQualifiedD1 || reboundPending || reboundLacksNewPriorArt),
    explanation: `${reasons.join("; ")}. Absorb reader search_directions and term_hints to pivot for round ${currentRound + 1}.`,
  };
}

/** Extract unique IPC/CPC classification codes mentioned in free-form feedback texts, excluding already known codes. */
export function extractSuggestedClassCodes(texts, existingCodes = new Set()) {
  const known = new Set([...existingCodes].map((c) => String(c ?? "").replace(/\s+/g, "").toUpperCase()));
  const found = [];
  const seen = new Set();
  for (const raw of texts ?? []) {
    const text = String(raw ?? "");
    if (!text) continue;
    CLASS_CODE_EXTRACT_RE.lastIndex = 0;
    let match;
    while ((match = CLASS_CODE_EXTRACT_RE.exec(text)) !== null) {
      const code = match[1].replace(/\s+/g, "").toUpperCase();
      if (known.has(code) || seen.has(code)) continue;
      seen.add(code);
      found.push(code);
    }
  }
  return found;
}

/** Build structured closed-loop screener+reader→searcher feedback and concrete next-round pivot directives. */
export function buildAdaptiveFeedback({
  currentRound,
  maxRounds = DEFAULT_MAX_ROUNDS,
  effectiveMaxRounds,
  stopDecision,
  xDocsCount = 0,
  yDocsCount = 0,
  gaps = [],
  independentGaps = [],
  dependentGaps = [],
  allRounds = [],
  currentRoundShards = [],
  allShardsFeedback = [],
  currentRoundBatches = [],
  allBatchesFeedback = [],
  existingClassCodes = new Set(),
  hasApplicantOrInventor = false,
  usedExtraFilterPaIn = false,
  roundNovelty = null,
  knowledgeUtilization = null,
  queryPrescriptions = null,
}) {
  const usedLevels = [...new Set(allRounds.map((r) => String(r.level ?? "").trim().toUpperCase()).filter((v) => ALL_LEVELS.includes(v)))];
  const untriedLevels = ALL_LEVELS.filter((l) => !usedLevels.includes(l));
  const usedGroups = [...new Set(allRounds.map((r) => String(r.strategy_group ?? "").trim().toUpperCase()).filter((v) => ALL_STRATEGY_GROUPS.includes(v)))];
  const untriedGroups = ALL_STRATEGY_GROUPS.filter((g) => !usedGroups.includes(g));

  const cleanStrings = (arr) => [...new Set((arr ?? []).map((v) => String(v ?? "").trim()).filter(Boolean))];

  const readerFeedback = currentRoundShards
    .map((s) => ({
      shard_index: s.shard_index,
      slice_status: s.slice_status,
      reason: String(s.reason ?? "").trim(),
      search_direction: String(s.search_direction ?? "").trim(),
      term_hints_zh: cleanStrings(s.term_hints_zh),
      term_hints_en: cleanStrings(s.term_hints_en),
    }))
    .filter((s) => s.search_direction || s.term_hints_zh.length > 0 || s.term_hints_en.length > 0 || s.reason);

  const batchFeedback = currentRoundBatches
    .map((b) => ({
      shard_index: b.shard_index,
      batch_id: b.batch_id,
      search_direction: String(b.search_direction ?? "").trim(),
      term_hints_zh: cleanStrings(b.term_hints_zh),
      term_hints_en: cleanStrings(b.term_hints_en),
    }))
    .filter((b) => b.search_direction || b.term_hints_zh.length > 0 || b.term_hints_en.length > 0);

  const historyDirs = cleanStrings([
    ...allShardsFeedback.map((s) => s.search_direction),
    ...allBatchesFeedback.map((b) => b.search_direction),
  ]);
  const historyZh = cleanStrings([
    ...allShardsFeedback.flatMap((s) => s.term_hints_zh ?? []),
    ...allBatchesFeedback.flatMap((b) => b.term_hints_zh ?? []),
  ]);
  const historyEn = cleanStrings([
    ...allShardsFeedback.flatMap((s) => s.term_hints_en ?? []),
    ...allBatchesFeedback.flatMap((b) => b.term_hints_en ?? []),
  ]);

  const currentDirs = cleanStrings([
    ...currentRoundShards.map((s) => s.search_direction),
    ...currentRoundBatches.map((b) => b.search_direction),
  ]);
  const currentReasons = cleanStrings(currentRoundShards.map((s) => s.reason));
  const suggestedNewCodes = extractSuggestedClassCodes(
    [...currentDirs, ...currentReasons, ...historyDirs],
    existingClassCodes,
  );

  const hasZeroShardCurrent = allRounds.some((r) => Number(r.round) === currentRound && Number(r.total_hits) === 0);
  const hasNarrowRoundCurrent = allRounds.some((r) => Number(r.round) === currentRound && Number(r.total_hits) > SHARD_CFG.softTruncatedMaxHits);
  const hasSoftTruncatedCurrent = allRounds.some(
    (r) => Number(r.round) === currentRound
      && Number(r.total_hits) >= MAX_RETAINED_HITS
      && Number(r.total_hits) <= SHARD_CFG.softTruncatedMaxHits,
  );
  let roundOutcome = "partial_y_with_gaps";
  if (xDocsCount > 0) roundOutcome = "found_x";
  else if (yDocsCount > 0 && gaps.length === 0) roundOutcome = "complete_y_cover";
  else if (hasNarrowRoundCurrent) roundOutcome = "narrow_query_required";
  else if (hasZeroShardCurrent && xDocsCount === 0 && yDocsCount === 0) roundOutcome = "zero_results_round";
  else if (xDocsCount === 0 && yDocsCount === 0) roundOutcome = "zero_usable_hits";

  const pivots = [];
  if (!stopDecision?.should_stop) {
    if (hasNarrowRoundCurrent) {
      pivots.push(`Current round hit > ${SHARD_CFG.softTruncatedMaxHits}; narrow with a deeper subgroup (remove LOW), add the next residual feature, or tighten proximity (do NOT broaden or restate class meanings).`);
    } else if (hasSoftTruncatedCurrent) {
      pivots.push(`Current round fell in ${MAX_RETAINED_HITS}..${SHARD_CFG.softTruncatedMaxHits} hits and read the truncated top ${MAX_RETAINED_HITS} semantically ranked hits; consider narrowing slightly next round if precision feels diluted.`);
    }
    if (roundNovelty?.high_overlap_warning) {
      pivots.push(`HIGH_OVERLAP_WITH_PRIOR_ROUNDS: novelty_ratio=${roundNovelty.novelty_ratio} (${roundNovelty.newly_triaged}/${roundNovelty.total_triaged} newly triaged). Change query angle, classifications, or unused elements instead of repeating overlapping terms.`);
    }
    if (knowledgeUtilization?.unused_elements?.length > 0) {
      const sample = knowledgeUtilization.unused_elements
        .slice(0, 6)
        .map((el) => `E${el.element_no}(${el.name})`)
        .join(", ");
      pivots.push(`Incorporate unused search element(s): ${sample}.`);
    }
    if (knowledgeUtilization?.unused_search_patterns?.length > 0) {
      const sample = knowledgeUtilization.unused_search_patterns
        .slice(0, 4)
        .map((p) => p.pattern)
        .join(", ");
      pivots.push(`${knowledgeUtilization.unused_search_patterns.length} unused search_pattern(s) remain (samples: ${sample}).`);
    }
    if (suggestedNewCodes.length > 0) {
      pivots.push(`Verify reader-suggested classification code(s) via classification_query and pass them in extra_verified_codes: ${suggestedNewCodes.slice(0, 12).join(", ")}.`);
    }
    if (historyZh.length > 0 || historyEn.length > 0) {
      const hintParts = [];
      if (historyZh.length > 0) hintParts.push(`ZH=[${historyZh.slice(0, 10).join(", ")}]`);
      if (historyEn.length > 0) hintParts.push(`EN=[${historyEn.slice(0, 10).join(", ")}]`);
      pivots.push(`Incorporate reader term hints into new atomic units: ${hintParts.join(" ")}.`);
    }
    if (untriedLevels.length > 0 && !hasNarrowRoundCurrent) {
      pivots.push(`Broaden or shift search depth to untried level(s): ${untriedLevels.join(", ")}.`);
    }
    if (untriedGroups.length > 0) {
      pivots.push(`Switch strategy angle to untried group(s): ${untriedGroups.join(", ")} (G5 = pure keyword without class_blocks; G6 = multi-class without text_blocks).`);
    }
    if (independentGaps.length === 0 && dependentGaps.length > 0) {
      pivots.push(`Primary independent claim is covered; pivot queries specifically to target uncovered substantive dependent-claim gap feature(s): ${dependentGaps.join(", ")}.`);
    } else if (gaps.length > 0) {
      pivots.push(`Target uncovered inventive-point gap feature(s): ${gaps.join(", ")}.`);
    }
    if (currentDirs.length > 0) {
      pivots.push("Address the reader/screener search_direction notes explicitly in your next query rationale and diff_note.");
    }
    if (hasApplicantOrInventor && !usedExtraFilterPaIn && xDocsCount === 0) {
      pivots.push("Run one self-collision tracking query using applicant/inventor tokens via extra_filters: [{ field: 'PA', terms: [...] }] or [{ field: 'IN', terms: [...] }] paired with broad classifications or core units.");
    }
  }

  return {
    must_continue: !stopDecision?.should_stop,
    round_outcome: roundOutcome,
    rounds_completed: allRounds.length,
    standard_max_rounds: maxRounds,
    effective_max_rounds: effectiveMaxRounds,
    adaptive_extension_active: Boolean(stopDecision?.adaptive_extension_active),
    used_levels: usedLevels,
    untried_levels: untriedLevels,
    used_strategy_groups: usedGroups,
    untried_strategy_groups: untriedGroups,
    suggested_new_class_codes: suggestedNewCodes,
    independent_gaps: independentGaps,
    dependent_gaps: dependentGaps,
    reader_feedback: readerFeedback,
    batch_feedback: batchFeedback,
    history_search_directions: historyDirs,
    history_term_hints_zh: historyZh,
    history_term_hints_en: historyEn,
    recommended_next_pivots: pivots,
    ...(roundNovelty !== null ? { round_novelty: roundNovelty } : {}),
    ...(knowledgeUtilization !== null ? { knowledge_utilization: knowledgeUtilization } : {}),
    ...(queryPrescriptions !== null ? { query_adjustment_prescriptions: queryPrescriptions } : {}),
  };
}
