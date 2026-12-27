import assert from "node:assert/strict";
import test from "node:test";

import { resolveTargetClaimFeatures, solveOptimalYCombinations } from "../src/set-cover.mjs";
import {
  buildAdaptiveFeedback,
  computeShardPlan,
  evaluateLibraryStop,
  extractSuggestedClassCodes,
} from "../src/sharding.mjs";

test("computeShardPlan computes exact interleaved shards across boundary hit counts", () => {
  assert.equal(computeShardPlan(0).recommended_action, "broaden_or_stop");
  const trunc400 = computeShardPlan(400);
  assert.equal(trunc400.recommended_action, "dispatch_readers_truncated");
  assert.equal(trunc400.truncated_top_400, true);
  assert.deepEqual(trunc400.shards, [{ shard_index: 1, pages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }]);
  const trunc800 = computeShardPlan(800);
  assert.equal(trunc800.recommended_action, "dispatch_readers_truncated");
  assert.equal(trunc800.truncated_top_400, true);
  assert.equal(computeShardPlan(801).recommended_action, "narrow_query");
  assert.equal(computeShardPlan(1500).recommended_action, "narrow_query");

  const one = computeShardPlan(1);
  assert.equal(one.total_pages, 1);
  assert.equal(one.shard_count, 1);
  assert.equal(one.min_reads_per_shard, 10);
  assert.deepEqual(one.shards, [{ shard_index: 1, pages: [1] }]);

  const twenty = computeShardPlan(20);
  assert.equal(twenty.total_pages, 1);
  assert.equal(twenty.shard_count, 1);

  const sixty = computeShardPlan(60);
  assert.equal(sixty.total_pages, 3);
  assert.equal(sixty.shard_count, 1);

  const p123 = computeShardPlan(123);
  assert.equal(p123.total_pages, 7);
  assert.equal(p123.shard_count, 1);
  assert.equal(p123.min_reads_per_shard, 10);
  assert.deepEqual(p123.shards, [
    { shard_index: 1, pages: [1, 2, 3, 4, 5, 6, 7] },
  ]);

  const p240 = computeShardPlan(240);
  assert.equal(p240.total_pages, 12);
  assert.equal(p240.shard_count, 2);
  assert.equal(p240.min_reads_per_shard, 5);
  assert.deepEqual(p240.shards, [
    { shard_index: 1, pages: [1, 3, 5, 7, 9, 11] },
    { shard_index: 2, pages: [2, 4, 6, 8, 10, 12] },
  ]);

  const p399 = computeShardPlan(399);
  assert.equal(p399.total_pages, 20);
  assert.equal(p399.shard_count, 2);
  assert.equal(p399.min_reads_per_shard, 5);
  const allPages = p399.shards.flatMap((s) => s.pages).sort((a, b) => a - b);
  assert.deepEqual(allPages, Array.from({ length: 20 }, (_, i) => i + 1));
});

test("resolveTargetClaimFeatures inherits ancestor claims cleanly for dependent claims", () => {
  const all = [
    { feature_id: "1.0", claim_no: 1, parent_claim_no: null, feature_order: 0, is_inventive_point: 0 },
    { feature_id: "1.1", claim_no: 1, parent_claim_no: null, feature_order: 1, is_inventive_point: 1 },
    { feature_id: "2.0", claim_no: 2, parent_claim_no: 1, feature_order: 0, is_inventive_point: 0 },
    { feature_id: "2.1", claim_no: 2, parent_claim_no: 1, feature_order: 1, is_inventive_point: 1 },
    { feature_id: "3.0", claim_no: 3, parent_claim_no: 2, feature_order: 0, is_inventive_point: 0 },
    { feature_id: "3.1", claim_no: 3, parent_claim_no: 2, feature_order: 1, is_inventive_point: 1 },
  ];
  assert.deepEqual(resolveTargetClaimFeatures(all, 1).map((f) => f.feature_id), ["1.0", "1.1"]);
  assert.deepEqual(resolveTargetClaimFeatures(all, 3).map((f) => f.feature_id), ["1.0", "1.1", "2.1", "3.1"]);
});

test("solveOptimalYCombinations finds exact minimum cover, breaks ties by total coverage, and supports >64 features", () => {
  const targetFeatures = [
    { feature_id: "1.0", is_inventive_point: 0 },
    { feature_id: "1.1", is_inventive_point: 1 },
    { feature_id: "1.2", is_inventive_point: 1 },
    { feature_id: "1.3", is_inventive_point: 1 },
  ];
  const yDocuments = [
    { doc_key: "A", display_pn: "CN1A", disclosed_feature_ids: ["1.1", "1.2"] },
    { doc_key: "B", display_pn: "CN2B", disclosed_feature_ids: ["1.3"] },
    { doc_key: "C", display_pn: "CN3C", disclosed_feature_ids: ["1.0", "1.3"] },
    { doc_key: "D", display_pn: "CN4D", disclosed_feature_ids: ["1.1"] },
  ];
  const res = solveOptimalYCombinations({ targetFeatures, yDocuments });
  assert.equal(res.complete_inventive_cover, true);
  assert.deepEqual(res.uncovered_inventive_points, []);
  // A+C covers 1.0,1.1,1.2,1.3 (4 total) while A+B covers 1.1,1.2,1.3 (3 total)
  assert.deepEqual(res.best_combinations[0].doc_keys, ["A", "C"]);

  // Partial cover reports remaining gaps while returning exact optimal reachable cover
  const partial = solveOptimalYCombinations({
    targetFeatures,
    yDocuments: [
      { doc_key: "TRAP", display_pn: "CN5T", disclosed_feature_ids: ["1.1"] },
      { doc_key: "D", display_pn: "CN4D", disclosed_feature_ids: ["1.0", "1.1"] },
    ],
  });
  assert.equal(partial.complete_inventive_cover, false);
  assert.deepEqual(partial.uncovered_inventive_points, ["1.2", "1.3"]);
  assert.deepEqual(partial.best_combinations[0].doc_keys, ["D"]);

  // >64 features using BigInt bitmasks (all active non-.0 features are required in v0.6.0)
  const bigFeatures = Array.from({ length: 70 }, (_, i) => ({
    feature_id: `1.${i}`,
    is_inventive_point: i >= 65 ? 1 : 0,
  }));
  const bigCover = solveOptimalYCombinations({
    targetFeatures: bigFeatures,
    yDocuments: [
      { doc_key: "X1", display_pn: "CN100A", disclosed_feature_ids: Array.from({ length: 64 }, (_, i) => `1.${i + 1}`).concat(["1.65", "1.66", "1.67"]) },
      { doc_key: "X2", display_pn: "CN200A", disclosed_feature_ids: ["1.68", "1.69"] },
    ],
  });
  assert.equal(bigCover.complete_inventive_cover, true);
  assert.deepEqual(bigCover.best_combinations[0].doc_keys, ["X1", "X2"]);
});

test("evaluateLibraryStop handles depth, X hits, Y gaps, no-premature exhaustion, adaptive extension, and hardMaxRounds", () => {
  assert.equal(
    evaluateLibraryStop({
      cumulativeFullTextRead: 6,
      effectiveReviewed: 10,
      xDocsCount: 1,
      yDocsCount: 0,
      inventiveGapsCount: 0,
      allShardsExhausted: false,
      shardsComplete: true,
      currentRound: 1,
      maxRounds: 6,
    }).stop_reason,
    "library_done",
  );
  assert.equal(
    evaluateLibraryStop({
      cumulativeFullTextRead: 12,
      effectiveReviewed: 12,
      xDocsCount: 0,
      yDocsCount: 1,
      inventiveGapsCount: 1,
      allShardsExhausted: false,
      shardsComplete: true,
      currentRound: 2,
      maxRounds: 6,
    }).should_stop,
    false,
  );
  // allShardsExhausted with 0 usable X/Y docs MUST continue and pivot
  const exhaustedZero = evaluateLibraryStop({
    cumulativeFullTextRead: 14,
    effectiveReviewed: 14,
    xDocsCount: 0,
    yDocsCount: 0,
    inventiveGapsCount: 4,
    allShardsExhausted: true,
    shardsComplete: true,
    currentRound: 1,
    maxRounds: 6,
  });
  assert.equal(exhaustedZero.should_stop, false);
  assert.equal(exhaustedZero.must_pivot, true);
  assert.equal(exhaustedZero.effective_max_rounds, 10);

  // allShardsExhausted with partial Y and uncovered gaps MUST continue
  assert.equal(
    evaluateLibraryStop({
      cumulativeFullTextRead: 13,
      effectiveReviewed: 13,
      xDocsCount: 0,
      yDocsCount: 1,
      inventiveGapsCount: 2,
      allShardsExhausted: true,
      shardsComplete: true,
      currentRound: 1,
      maxRounds: 6,
    }).should_stop,
    false,
  );

  // Zero inventive points marked + 0 usable docs MUST NOT stop
  assert.equal(
    evaluateLibraryStop({
      cumulativeFullTextRead: 10,
      effectiveReviewed: 10,
      xDocsCount: 0,
      yDocsCount: 0,
      inventiveGapsCount: 0,
      allShardsExhausted: true,
      shardsComplete: true,
      currentRound: 1,
      maxRounds: 6,
    }).should_stop,
    false,
  );

  // Round 6/6 with 0 usable docs auto-extends to 10; stops at 10
  const extended = evaluateLibraryStop({
    cumulativeFullTextRead: 14,
    effectiveReviewed: 14,
    xDocsCount: 0,
    yDocsCount: 0,
    inventiveGapsCount: 2,
    allShardsExhausted: true,
    shardsComplete: true,
    currentRound: 6,
    maxRounds: 6,
  });
  assert.equal(extended.should_stop, false);
  assert.equal(extended.adaptive_extension_active, true);
  assert.equal(extended.effective_max_rounds, 10);

  const hardStopped = evaluateLibraryStop({
    cumulativeFullTextRead: 14,
    effectiveReviewed: 14,
    xDocsCount: 0,
    yDocsCount: 0,
    inventiveGapsCount: 2,
    allShardsExhausted: true,
    shardsComplete: true,
    currentRound: 10,
    maxRounds: 6,
  });
  assert.equal(hardStopped.should_stop, true);
  assert.equal(hardStopped.stop_reason, "max_rounds");
  assert.equal(hardStopped.adaptive_extension_active, true);

  // Round 6/6 with usable Y docs stops at standard maxRounds (6)
  const partialYCap = evaluateLibraryStop({
    cumulativeFullTextRead: 12,
    effectiveReviewed: 12,
    xDocsCount: 0,
    yDocsCount: 2,
    inventiveGapsCount: 1,
    allShardsExhausted: true,
    shardsComplete: true,
    currentRound: 6,
    maxRounds: 6,
  });
  assert.equal(partialYCap.should_stop, true);
  assert.equal(partialYCap.stop_reason, "max_rounds");
  assert.equal(partialYCap.effective_max_rounds, 6);
});

test("extractSuggestedClassCodes and buildAdaptiveFeedback produce structured pivot guidance", () => {
  const codes = extractSuggestedClassCodes(
    ["建议扩展至 H01M10/613、b60h 1/32 和 G05B13/04，忽略 G05B13/04 重复"],
    new Set(["G05B13/04"]),
  );
  assert.deepEqual(codes, ["H01M10/613", "B60H1/32"]);

  const fb = buildAdaptiveFeedback({
    currentRound: 1,
    maxRounds: 6,
    effectiveMaxRounds: 10,
    stopDecision: { should_stop: false, adaptive_extension_active: false },
    xDocsCount: 0,
    yDocsCount: 0,
    gaps: ["1.2", "1.3"],
    allRounds: [{ round: 1, level: "L1", strategy_group: "G1", total_hits: 14 }],
    currentRoundShards: [{
      shard_index: 1,
      slice_status: "exhausted",
      reason: "偏空调控制",
      search_direction: "建议扩展至 H01M10/613 与 B60H1/32",
      term_hints_zh: ["热管理", "预冷"],
      term_hints_en: ["thermal"],
    }],
    allShardsFeedback: [{
      round: 1,
      shard_index: 1,
      slice_status: "exhausted",
      reason: "偏空调控制",
      search_direction: "建议扩展至 H01M10/613 与 B60H1/32",
      term_hints_zh: ["热管理", "预冷"],
      term_hints_en: ["thermal"],
    }],
    existingClassCodes: new Set(["G05B13/04"]),
  });
  assert.equal(fb.must_continue, true);
  assert.equal(fb.round_outcome, "zero_usable_hits");
  assert.deepEqual(fb.untried_levels, ["L2", "L3"]);
  assert.deepEqual(fb.untried_strategy_groups, ["G2", "G3", "G4", "G5", "G6"]);
  assert.deepEqual(fb.suggested_new_class_codes, ["H01M10/613", "B60H1/32"]);
  assert.ok(fb.recommended_next_pivots.some((p) => p.includes("H01M10/613")));
  assert.ok(fb.recommended_next_pivots.some((p) => p.includes("G5")));
});
