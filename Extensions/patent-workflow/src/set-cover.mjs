/**
 * Exact BigInt-bitmask Set-Cover solvers for optimal Y combinations and
 * D1-anchored cross-library synthesis packages.
 *
 * Examiner-safety invariant: documents sharing an identical feature-coverage
 * bitmask are distinct patents/technical solutions (true families are already
 * merged at claim time by `doc-clusters.mjs`). They are therefore exposed as
 * `same_coverage_groups` / `same_coverage_alternatives` with explicit metadata
 * — never mislabeled as "equivalent" inventions — and ranked by examiner
 * `doc_profile` suitability before lexicographical tie-breaking.
 */
import { resolveRequiredCoverFeatures } from "./claim-graph.mjs";
import { computeDocProfileScore, hasExplicitDocProfile, isDisqualifiedAsPrimaryD1, WORKFLOW_CONFIG } from "./config.mjs";

const SYNTHESIS_CFG = WORKFLOW_CONFIG.synthesisAndSetCover;
const MAX_EXACT_K = SYNTHESIS_CFG.maxExactK;
const MAX_EXACT_GROUPS = SYNTHESIS_CFG.maxExactGroups;
const PREFERRED_MAX_Y_CARDINALITY = SYNTHESIS_CFG.preferredMaxYCardinality;
const MAX_SAME_COVERAGE_ALTERNATIVES = SYNTHESIS_CFG.maxSameCoverageAlternatives;
const TOP_EXPOSED_ALTERNATIVES = SYNTHESIS_CFG.topExposedAlternativesPerSlot;

const compareStringsAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function truncateTitle(text, maxChars) {
  const str = String(text ?? "");
  if (!maxChars || str.length <= maxChars) return str;
  const code = str.charCodeAt(maxChars - 1);
  return `${str.slice(0, code >= 0xd800 && code <= 0xdbff ? maxChars - 1 : maxChars)}…`;
}

function normalizeDocProfile(doc) {
  return {
    field_proximity: doc?.field_proximity || "unknown",
    problem_alignment: doc?.problem_alignment || "unknown",
    d1_fitness: doc?.d1_fitness || "unknown",
    combination_barriers: typeof doc?.combination_barriers === "string" ? doc.combination_barriers : "",
  };
}

function formatDocProfile(doc, maxBarriersLen = 0) {
  const profile = normalizeDocProfile(doc);
  const barriers = maxBarriersLen > 0 ? truncateTitle(profile.combination_barriers, maxBarriersLen) : profile.combination_barriers;
  const out = {};
  if (maxBarriersLen === 0 || profile.field_proximity !== "unknown") out.field_proximity = profile.field_proximity;
  if (maxBarriersLen === 0 || profile.problem_alignment !== "unknown") out.problem_alignment = profile.problem_alignment;
  if (maxBarriersLen === 0 || profile.d1_fitness !== "unknown") out.d1_fitness = profile.d1_fitness;
  if (barriers) out.combination_barriers = barriers;
  return out;
}

function compareRepresentativeDocs(a, b) {
  const scoreDiff = (b.profile_score ?? computeDocProfileScore(b)) - (a.profile_score ?? computeDocProfileScore(a));
  if (scoreDiff !== 0) return scoreDiff;
  const expDiff = Number(b.explicit_count ?? 0) - Number(a.explicit_count ?? 0);
  if (expDiff !== 0) return expDiff;
  const aSim = typeof a.sim_val === "number" ? a.sim_val : -1;
  const bSim = typeof b.sim_val === "number" ? b.sim_val : -1;
  if (bSim !== aSim) return bSim - aSim;
  return compareStringsAsc(String(a.doc_key), String(b.doc_key));
}

function isSameFieldStrongAnchor(d) {
  return d.field_proximity === "same" && d.d1_fitness === "strong";
}

/**
 * Resolve the ordered list of features that constitute the scope of `claimNo`.
 * Dependent claims inherit all features of their ancestor claims (excluding
 * intermediate reference-only `k.0` rows) plus their own non-reference features.
 */
export function resolveTargetClaimFeatures(allFeatures, claimNo) {
  const byClaim = new Map();
  const parentOf = new Map();
  for (const feat of allFeatures) {
    const c = Number(feat.claim_no);
    if (!byClaim.has(c)) byClaim.set(c, []);
    byClaim.get(c).push(feat);
    if (feat.parent_claim_no !== null && feat.parent_claim_no !== undefined) {
      parentOf.set(c, Number(feat.parent_claim_no));
    }
  }
  const chain = [];
  const visited = new Set();
  let cur = Number(claimNo);
  while (byClaim.has(cur) && !visited.has(cur)) {
    visited.add(cur);
    chain.unshift(cur);
    const parent = parentOf.get(cur);
    if (!parent || !byClaim.has(parent)) break;
    cur = parent;
  }
  if (chain.length === 0) return [];
  const result = [];
  for (let i = 0; i < chain.length; i += 1) {
    const c = chain[i];
    const feats = [...byClaim.get(c)].sort((a, b) => a.feature_order - b.feature_order);
    if (i === 0) {
      result.push(...feats);
    } else {
      // Dependent claim's `c.0` only restates "according to claim parent"; skip
      // it because the ancestor features are already explicitly included.
      result.push(...feats.filter((f) => !String(f.feature_id).endsWith(".0")));
    }
  }
  return result;
}

function popcount(mask) {
  let m = mask;
  let count = 0;
  while (m > 0n) {
    m &= m - 1n;
    count += 1;
  }
  return count;
}

function maskToIds(mask, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 1) {
    if ((mask & (1n << BigInt(i))) !== 0n) out.push(ids[i]);
  }
  return out;
}

function formatCombo(chosen, targetIds, inventiveIds, allMask, invMask, maxTextLen = 0, markedInvSet = new Set()) {
  let coveredAll = 0n, coveredInv = 0n, profileSum = 0, hasQualifiedD1 = false;
  for (const item of chosen) {
    coveredAll |= item.allMask;
    coveredInv |= item.invMask;
    const rep = item.docs[0];
    profileSum += rep?.profile_score ?? computeDocProfileScore(rep);
    if (!isDisqualifiedAsPrimaryD1(rep)) hasQualifiedD1 = true;
  }
  const coveredAllIds = maskToIds(coveredAll, targetIds);
  const invHitCount = coveredAllIds.reduce((n, fid) => n + (markedInvSet.has(fid) ? 1 : 0), 0);
  const uncoveredInv = maskToIds(invMask & ~coveredInv, inventiveIds);
  const uncoveredAll = maskToIds(allMask & ~coveredAll, targetIds);
  const examinerUsableCardinality = chosen.length <= PREFERRED_MAX_Y_CARDINALITY;
  return {
    doc_keys: chosen.map((c) => c.doc_key),
    display_pns: chosen.map((c) => c.display_pn),
    same_coverage_groups: chosen.map((c) => c.docs.map((d) => d.display_pn)),
    covered_inventive_points: maskToIds(coveredInv, inventiveIds),
    covered_all_features: coveredAllIds,
    uncovered_inventive_points: uncoveredInv,
    uncovered_all_features: uncoveredAll,
    examiner_usable_cardinality: examinerUsableCardinality,
    mosaic_warning: !examinerUsableCardinality,
    has_qualified_d1: hasQualifiedD1,
    coverage_per_doc: chosen.map((c) => {
      const docProfile = formatDocProfile(c.docs[0], maxTextLen);
      return {
        doc_key: c.doc_key, display_pn: c.display_pn,
        ...(Object.keys(docProfile).length > 0 ? { doc_profile: docProfile } : {}),
        disclosed_features: maskToIds(c.allMask, targetIds),
        disclosed_inventive_points: maskToIds(c.invMask, inventiveIds),
      };
    }),
    _totalCount: popcount(coveredAll), _invCount: popcount(coveredInv), _invHitCount: invHitCount, _profileSum: profileSum,
  };
}

function stripInternal(combo) {
  const { _totalCount, _invCount, _invHitCount, _profileSum, ...clean } = combo;
  return clean;
}

function pruneRedundantGroups(chosen, targetMask) {
  const kept = [...chosen];
  for (let i = kept.length - 1; i >= 0; i -= 1) {
    let without = 0n;
    for (let j = 0; j < kept.length; j += 1) {
      if (j !== i) without |= kept[j].invMask & targetMask;
    }
    if (without === targetMask) kept.splice(i, 1);
  }
  return kept;
}

function greedyCover(groups, targetMask) {
  const chosen = [];
  let covered = 0n;
  const used = new Set();
  while ((covered & targetMask) !== targetMask) {
    let best = null;
    let bestGain = 0;
    let bestTotal = -1;
    let bestProfile = -Infinity;
    let bestExplicit = -1;
    for (const g of groups) {
      if (used.has(g.doc_key)) continue;
      const gain = popcount((g.invMask & targetMask) & ~covered);
      const total = popcount(g.allMask);
      const profile = Number(g.profile_score ?? computeDocProfileScore(g.rep ?? g.docs?.[0]));
      const explicit = Number(g.explicit_count ?? 0);
      if (
        gain > bestGain
        || (gain === bestGain && gain > 0 && total > bestTotal)
        || (gain === bestGain && gain > 0 && total === bestTotal && profile > bestProfile)
        || (gain === bestGain && gain > 0 && total === bestTotal && profile === bestProfile && explicit > bestExplicit)
        || (gain === bestGain && gain > 0 && total === bestTotal && profile === bestProfile && explicit === bestExplicit && best && compareStringsAsc(String(g.doc_key), String(best.doc_key)) < 0)
      ) {
        best = g;
        bestGain = gain;
        bestTotal = total;
        bestProfile = profile;
        bestExplicit = explicit;
      }
    }
    if (!best) break;
    used.add(best.doc_key);
    chosen.push(best);
    covered |= best.invMask & targetMask;
  }
  return covered === targetMask ? pruneRedundantGroups(chosen, targetMask) : chosen;
}

/**
 * Losslessly remove groups strictly dominated in `(invMask, allMask)` (and, when
 * `checkExplicit` / `checkProfile` are true, also in those tie-breaker scores).
 * Identical signatures must already be merged into one same-coverage group
 * beforehand so distinct alternative patents remain accessible in `docs`.
 */
export function pruneDominatedGroups(groups, { checkExplicit = false, checkProfile = false } = {}) {
  if (!Array.isArray(groups) || groups.length <= 1) return Array.isArray(groups) ? [...groups] : [];
  const kept = [];
  for (let i = 0; i < groups.length; i += 1) {
    const a = groups[i];
    const aExp = Number(a.explicit_count ?? 0);
    const aProf = Number(a.profile_score ?? 0);
    let dominated = false;
    for (let j = 0; j < groups.length; j += 1) {
      if (i === j) continue;
      const b = groups[j];
      const bExp = Number(b.explicit_count ?? 0);
      const bProf = Number(b.profile_score ?? 0);
      if (
        (a.invMask & b.invMask) !== a.invMask
        || (a.allMask & b.allMask) !== a.allMask
      ) continue;
      const strictMask = b.invMask !== a.invMask || b.allMask !== a.allMask;
      const expOk = !checkExplicit || bExp >= aExp;
      const profOk = !checkProfile || bProf >= aProf;
      const strictTie = (checkExplicit && bExp > aExp) || (checkProfile && bProf > aProf);
      if (expOk && profOk && (strictMask || strictTie)) {
        dominated = true;
        break;
      }
    }
    if (!dominated) kept.push(a);
  }
  return kept;
}

function runExactMinCover(groups, targetMask, onCover, { maxK = MAX_EXACT_K, maxGroups = MAX_EXACT_GROUPS } = {}) {
  if (groups.length === 0 || targetMask === 0n || groups.length > maxGroups) return false;
  // Sort locally by target-mask popcount desc so `groupPop` upper bound stays valid regardless of caller order.
  const ordered = groups
    .map((g) => ({ g, m: g.invMask & targetMask, pop: popcount(g.invMask & targetMask) }))
    .sort((a, b) => (b.pop - a.pop) || (popcount(b.g.allMask) - popcount(a.g.allMask)) || compareStringsAsc(String(a.g.doc_key), String(b.g.doc_key)));
  const n = ordered.length;
  const suffixInv = new Array(n + 1).fill(0n);
  for (let i = n - 1; i >= 0; i -= 1) {
    suffixInv[i] = suffixInv[i + 1] | ordered[i].m;
  }
  if (suffixInv[0] !== targetMask) return false;

  let matched = false;
  for (let k = 1; k <= Math.min(maxK, n); k += 1) {
    const chosen = [];
    const dfs = (startIdx, coveredInv) => {
      if (chosen.length === k) {
        if (coveredInv === targetMask) {
          matched = true;
          onCover(chosen);
        }
        return;
      }
      if ((coveredInv | suffixInv[startIdx]) !== targetMask) return;
      const need = k - chosen.length;
      if (startIdx + need > n) return;
      const remCount = popcount(targetMask & ~coveredInv);
      if (need * ordered[startIdx].pop < remCount) return;
      for (let i = startIdx; i <= n - need; i += 1) {
        const entry = ordered[i];
        const next = coveredInv | entry.m;
        if (next === coveredInv) continue;
        chosen.push(entry.g);
        dfs(i + 1, next);
        chosen.pop();
      }
    };
    dfs(0, 0n);
    if (matched) return true;
  }
  return false;
}

/**
 * Solve minimum-cardinality Y-document cover over all reachable target inventive
 * points (or all target features if none are marked as inventive points).
 * Applies lossless dominance pruning before exact DFS and ranks intra-slot
 * representatives by examiner `doc_profile` before `explicit_count` and `doc_key`.
 */
export function solveOptimalYCombinations({ targetFeatures, yDocuments, maxResults = 3, maxTextLen = 0 } = {}) {
  const targetIds = (targetFeatures ?? []).map((f) => String(f.feature_id));
  const markedInvSet = new Set(
    (targetFeatures ?? []).filter((f) => Number(f.is_inventive_point) === 1 || f.is_inventive_point === true).map((f) => String(f.feature_id)),
  );
  const inventiveIds = resolveRequiredCoverFeatures(targetFeatures ?? []).map((f) => String(f.feature_id));

  const targetIndex = new Map(targetIds.map((id, i) => [id, i]));
  const invIndex = new Map(inventiveIds.map((id, i) => [id, i]));
  const allMask = (1n << BigInt(targetIds.length)) - 1n;
  const invMask = (1n << BigInt(inventiveIds.length)) - 1n;

  if (targetIds.length === 0 || inventiveIds.length === 0 || !yDocuments || yDocuments.length === 0) {
    return {
      complete_inventive_cover: false,
      best_combinations: [],
      uncovered_inventive_points: inventiveIds,
      uncovered_all_features: targetIds,
    };
  }

  // Group distinct docs sharing identical (invMask, allMask) coverage signatures
  // so combinatorics stay bounded while keeping best examiner-profiled doc as rep.
  const groupMap = new Map();
  for (const doc of yDocuments) {
    let docAll = 0n;
    let docInv = 0n;
    for (const fid of doc.disclosed_feature_ids ?? []) {
      const ti = targetIndex.get(String(fid));
      if (ti !== undefined) docAll |= 1n << BigInt(ti);
      const ii = invIndex.get(String(fid));
      if (ii !== undefined) docInv |= 1n << BigInt(ii);
    }
    if (docInv === 0n) continue;
    const enriched = {
      ...doc,
      ...normalizeDocProfile(doc),
      profile_score: computeDocProfileScore(doc),
    };
    const sig = `${docInv.toString(16)}:${docAll.toString(16)}`;
    if (!groupMap.has(sig)) {
      groupMap.set(sig, {
        doc_key: enriched.doc_key,
        display_pn: enriched.display_pn,
        invMask: docInv,
        allMask: docAll,
        profile_score: enriched.profile_score,
        explicit_count: Number(enriched.explicit_count ?? 0),
        docs: [],
      });
    }
    groupMap.get(sig).docs.push(enriched);
  }

  const normalizedGroups = [...groupMap.values()].map((g) => {
    g.docs.sort(compareRepresentativeDocs);
    const rep = g.docs[0];
    return {
      ...g,
      doc_key: rep.doc_key,
      display_pn: rep.display_pn,
      profile_score: rep.profile_score,
      explicit_count: Number(rep.explicit_count ?? 0),
      rep,
    };
  });

  const groups = pruneDominatedGroups(normalizedGroups, { checkProfile: true }).sort((a, b) => {
    const di = popcount(b.invMask) - popcount(a.invMask);
    if (di !== 0) return di;
    const da = popcount(b.allMask) - popcount(a.allMask);
    if (da !== 0) return da;
    if (b.profile_score !== a.profile_score) return b.profile_score - a.profile_score;
    return compareStringsAsc(String(a.doc_key), String(b.doc_key));
  });

  if (groups.length === 0) {
    return {
      complete_inventive_cover: false,
      best_combinations: [],
      uncovered_inventive_points: inventiveIds,
      uncovered_all_features: targetIds,
    };
  }

  const reachableInvMask = groups.reduce((acc, g) => acc | g.invMask, 0n);
  const resultCap = Number.isSafeInteger(maxResults) && maxResults >= 1 ? maxResults : 3;
  const bestOptimal = [];
  runExactMinCover(groups, reachableInvMask, (chosen) => {
    const combo = formatCombo(chosen, targetIds, inventiveIds, allMask, invMask, maxTextLen, markedInvSet);
    const keyStr = combo.doc_keys.join(",");
    let insertAt = bestOptimal.length;
    for (let i = 0; i < bestOptimal.length; i += 1) {
      const cur = bestOptimal[i];
      if (
        combo._totalCount > cur._totalCount
        || (combo._totalCount === cur._totalCount && combo._invHitCount > cur._invHitCount)
        || (combo._totalCount === cur._totalCount && combo._invHitCount === cur._invHitCount && combo._profileSum > cur._profileSum)
        || (combo._totalCount === cur._totalCount && combo._invHitCount === cur._invHitCount && combo._profileSum === cur._profileSum && compareStringsAsc(keyStr, cur._keyStr) < 0)
      ) { insertAt = i; break; }
    }
    if (insertAt < resultCap) {
      combo._keyStr = keyStr;
      bestOptimal.splice(insertAt, 0, combo);
      if (bestOptimal.length > resultCap) bestOptimal.pop();
    }
  });
  if (bestOptimal.length > 0) {
    const best = bestOptimal.map(({ _keyStr, ...rest }) => stripInternal(rest));
    return {
      complete_inventive_cover: reachableInvMask === invMask, best_combinations: best,
      uncovered_inventive_points: maskToIds(invMask & ~reachableInvMask, inventiveIds),
      uncovered_all_features: best[0].uncovered_all_features,
    };
  }
  const combo = formatCombo(greedyCover(groups, reachableInvMask), targetIds, inventiveIds, allMask, invMask, maxTextLen, markedInvSet);
  return {
    complete_inventive_cover: reachableInvMask === invMask && combo.uncovered_inventive_points.length === 0,
    best_combinations: [stripInternal(combo)],
    uncovered_inventive_points: combo.uncovered_inventive_points,
    uncovered_all_features: combo.uncovered_all_features,
  };
}

function buildBitMask(disclosedSet, indexMap) {
  let mask = 0n;
  for (const fid of disclosedSet) {
    const idx = indexMap.get(fid);
    if (idx !== undefined) mask |= 1n << BigInt(idx);
  }
  return mask;
}

function collectSameCoverageAlternatives(docs, excludeDocKey, excludeDisplayPn = null, { maxTitleLen = 0 } = {}) {
  const uniqueDocs = [];
  const seen = new Set();
  if (excludeDisplayPn) seen.add(excludeDisplayPn);
  const sorted = [...docs].sort(compareRepresentativeDocs);
  for (const d of sorted) {
    if (d.doc_key === excludeDocKey) continue;
    if (!d.display_pn || seen.has(d.display_pn)) continue;
    seen.add(d.display_pn);
    uniqueDocs.push(d);
  }
  return {
    items: uniqueDocs.slice(0, MAX_SAME_COVERAGE_ALTERNATIVES).map((d) => d.display_pn),
    total: uniqueDocs.length,
    details: uniqueDocs.slice(0, TOP_EXPOSED_ALTERNATIVES).map((d) => ({
      doc_key: d.doc_key,
      display_pn: d.display_pn,
      title: truncateTitle(d.title, maxTitleLen),
      primary_database: d.primary_database,
      field_proximity: d.field_proximity || "unknown",
      problem_alignment: d.problem_alignment || "unknown",
      d1_fitness: d.d1_fitness || "unknown",
      explicit_count: Number(d.explicit_count ?? 0),
      substantive_count: Number(d.substantive_count ?? 0),
    })),
  };
}

function scoreSupplementalCombo(chosen) {
  let unionAll = 0n;
  let profileSum = 0;
  let explicitSum = 0;
  for (const g of chosen) {
    unionAll |= g.allMask;
    profileSum += Number(g.profile_score ?? 0);
    explicitSum += g.explicit_count;
  }
  return {
    totalActive: popcount(unionAll),
    profileSum,
    explicitSum,
    keyStr: chosen.map((g) => g.doc_key).join(","),
  };
}

function isBetterSupplementalScore(cand, best) {
  if (!best) return true;
  if (cand.totalActive !== best.totalActive) return cand.totalActive > best.totalActive;
  if (cand.profileSum !== best.profileSum) return cand.profileSum > best.profileSum;
  if (cand.explicitSum !== best.explicitSum) return cand.explicitSum > best.explicitSum;
  return compareStringsAsc(cand.keyStr, best.keyStr) < 0;
}

function orderSupplementalDocs(chosenGroups, residualInvMask, targetIds, inventiveIds, { maxTitleLen = 0 } = {}) {
  const pool = [...chosenGroups];
  let remaining = residualInvMask;
  const ordered = [];
  while (pool.length > 0) {
    let bestIdx = 0;
    let bestGain = -1;
    let bestTotal = -1;
    let bestProfile = -Infinity;
    let bestExplicit = -1;
    for (let i = 0; i < pool.length; i += 1) {
      const g = pool[i];
      const gain = popcount(g.invMask & remaining);
      const total = popcount(g.allMask);
      const profile = Number(g.profile_score ?? 0);
      const explicit = g.explicit_count;
      const curBest = pool[bestIdx];
      if (
        gain > bestGain
        || (gain === bestGain && total > bestTotal)
        || (gain === bestGain && total === bestTotal && profile > bestProfile)
        || (gain === bestGain && total === bestTotal && profile === bestProfile && explicit > bestExplicit)
        || (gain === bestGain && total === bestTotal && profile === bestProfile && explicit === bestExplicit && compareStringsAsc(g.doc_key, curBest.doc_key) < 0)
      ) {
        bestIdx = i;
        bestGain = gain;
        bestTotal = total;
        bestProfile = profile;
        bestExplicit = explicit;
      }
    }
    const [picked] = pool.splice(bestIdx, 1);
    const netBits = picked.invMask & remaining;
    if (netBits === 0n) continue;
    remaining &= ~picked.invMask;
    const alt = collectSameCoverageAlternatives(picked.docs, picked.rep.doc_key, picked.rep.display_pn, { maxTitleLen });
    ordered.push({
      doc_key: picked.rep.doc_key,
      display_pn: picked.rep.display_pn,
      title: truncateTitle(picked.rep.title, maxTitleLen),
      primary_database: picked.rep.primary_database,
      libraries_hit: picked.rep.libraries_hit,
      explicit_count: picked.rep.explicit_count,
      substantive_count: picked.rep.substantive_count,
      ...(Object.keys(formatDocProfile(picked.rep, maxTitleLen)).length > 0 ? { doc_profile: formatDocProfile(picked.rep, maxTitleLen) } : {}),
      net_contributed_inventive_points: maskToIds(netBits, inventiveIds),
      disclosed_inventive_points: maskToIds(picked.rep.allInvMask, inventiveIds),
      disclosed_features: maskToIds(picked.rep.allActiveMask, targetIds),
      same_coverage_alternatives: alt.items,
      same_coverage_alternatives_total: alt.total,
      same_coverage_alternative_details: alt.details,
      _doc: picked.rep,
    });
  }
  return ordered;
}

/**
 * Solve D1-anchored cross-library synthesis packages over X/Y documents.
 * Database source is treated strictly as metadata: all X and Y docs compete
 * in one unified pool ranked by examiner suitability (`doc_profile`), claim
 * coverage, inventive points, total evaluated disclosures, and explicit count.
 */
export function solveD1AnchoredCombinations({
  targetFeatures, evaluationFeatures, primaryFeatureIds, primaryClaimNo = null, targetClaims,
  perClaimFeatures, perClaimBranches, preSearchCkIds, postSearchCkMap, evaluatedDocs,
  maxD1Candidates = SYNTHESIS_CFG.defaultMaxD1Candidates, maxTitleLen = 0,
} = {}) {
  const activeTarget = targetFeatures ?? [];
  const targetIds = activeTarget.map((f) => String(f.feature_id));
  const markedInvSet = new Set(activeTarget.filter((f) => Number(f.is_inventive_point) === 1 || f.is_inventive_point === true).map((f) => String(f.feature_id)));
  const inventiveIds = resolveRequiredCoverFeatures(activeTarget).map((f) => String(f.feature_id));
  const evalFeatureIds = new Set((Array.isArray(evaluationFeatures) && evaluationFeatures.length > 0 ? evaluationFeatures : activeTarget).map((f) => String(f.feature_id)));
  const evalIndex = new Map([...evalFeatureIds].map((id, i) => [id, i]));
  const primarySet = primaryFeatureIds instanceof Set ? primaryFeatureIds : new Set((primaryFeatureIds ?? []).map(String));
  const preCkSet = preSearchCkIds instanceof Set ? preSearchCkIds : new Set((preSearchCkIds ?? []).map(String));
  const postCkMap = postSearchCkMap instanceof Map ? postSearchCkMap : new Map();
  const claimList = Array.isArray(targetClaims) ? [...targetClaims].map(Number) : [];
  const claimFeatsMap = perClaimFeatures instanceof Map ? perClaimFeatures : new Map();
  const branchMap = perClaimBranches instanceof Map ? perClaimBranches : new Map();
  const limit = Number.isSafeInteger(maxD1Candidates) && maxD1Candidates >= 1 ? maxD1Candidates : SYNTHESIS_CFG.defaultMaxD1Candidates;
  if (targetIds.length === 0 || inventiveIds.length === 0 || !Array.isArray(evaluatedDocs) || evaluatedDocs.length === 0) return [];
  const primaryActiveIds = [...primarySet].filter((fid) => !preCkSet.has(fid));
  const primaryNonPreamble = primaryActiveIds.filter((fid) => !fid.endsWith(".0"));
  const primaryInvIds = primaryNonPreamble.length > 0 ? primaryNonPreamble : primaryActiveIds;

  const targetIndex = new Map(targetIds.map((id, i) => [id, i]));
  const invIndex = new Map(inventiveIds.map((id, i) => [id, i]));
  const primaryInvIndex = new Map(primaryInvIds.map((id, i) => [id, i]));
  const invMask = (1n << BigInt(inventiveIds.length)) - 1n;

  const resolvedPrimaryClaimNo = Number.isSafeInteger(primaryClaimNo) && primaryClaimNo >= 1
    ? primaryClaimNo
    : (claimList.find((cNo) => {
      const feats = claimFeatsMap.get(cNo) ?? [];
      return feats.length > 0 && feats.every((f) => primarySet.has(String(f.feature_id)));
    }) ?? claimList[0] ?? 1);

  const xyDocs = [];
  const seenDocKeys = new Set();
  for (const doc of evaluatedDocs) {
    if (!doc || (doc.verdict_type !== "X" && doc.verdict_type !== "Y")) continue;
    const docKey = String(doc.doc_key);
    if (seenDocKeys.has(docKey)) continue;
    seenDocKeys.add(docKey);
    const disclosedSet = new Set((doc.disclosed_feature_ids ?? []).map(String));
    const allInvMask = buildBitMask(disclosedSet, invIndex);
    const allActiveMask = buildBitMask(disclosedSet, targetIndex);
    const primaryInvMask = buildBitMask(disclosedSet, primaryInvIndex);
    const allEvalMask = buildBitMask(disclosedSet, evalIndex);
    const totalEvalCount = popcount(allEvalMask);
    if (allInvMask === 0n && totalEvalCount === 0) continue;
    const profile = normalizeDocProfile(doc);
    xyDocs.push({
      doc_key: docKey,
      display_pn: String(doc.display_pn ?? docKey),
      title: String(doc.title ?? ""),
      verdict_type: doc.verdict_type,
      primary_database: String(doc.primary_database ?? ""),
      libraries_hit: Array.isArray(doc.libraries_hit) ? [...doc.libraries_hit] : [],
      ...profile,
      sim_val: typeof doc.sim_val === "number" ? doc.sim_val : null,
      hasExplicitProfile: hasExplicitDocProfile(profile),
      profile_score: computeDocProfileScore(profile),
      disqualified_as_d1: isDisqualifiedAsPrimaryD1(profile),
      disclosedSet, primaryInvMask, allInvMask, allActiveMask, allEvalMask, totalEvalCount,
      inventive_hit_count: [...disclosedSet].reduce((n, fid) => n + (markedInvSet.has(fid) ? 1 : 0), 0),
      explicit_count: Number(doc.explicit_count ?? 0),
      substantive_count: Number(doc.substantive_count ?? 0),
      coversPrimaryClaim: primaryActiveIds.length > 0 && primaryActiveIds.every((id) => disclosedSet.has(id)),
      coversAllTargetClaims: doc.verdict_type === "X",
    });
  }
  if (xyDocs.length === 0) return [];
  const reachableInvMask = xyDocs.reduce((acc, d) => acc | d.allInvMask, 0n);
  xyDocs.sort((a, b) => {
    if (a.disqualified_as_d1 !== b.disqualified_as_d1) return a.disqualified_as_d1 ? 1 : -1;
    if (a.coversAllTargetClaims !== b.coversAllTargetClaims) return a.coversAllTargetClaims ? -1 : 1;
    if (a.coversPrimaryClaim !== b.coversPrimaryClaim) return a.coversPrimaryClaim ? -1 : 1;
    if ((a.hasExplicitProfile || b.hasExplicitProfile) && isSameFieldStrongAnchor(a) !== isSameFieldStrongAnchor(b)) return isSameFieldStrongAnchor(a) ? -1 : 1;
    const dp = popcount(b.primaryInvMask) - popcount(a.primaryInvMask);
    if (dp !== 0) return dp;
    const di = popcount(b.allInvMask) - popcount(a.allInvMask);
    if (di !== 0) return di;
    if (b.inventive_hit_count !== a.inventive_hit_count) return b.inventive_hit_count - a.inventive_hit_count;
    if (b.totalEvalCount !== a.totalEvalCount) return b.totalEvalCount - a.totalEvalCount;
    return compareRepresentativeDocs(a, b);
  });

  // Prefer docs covering >=1 inventive point and not explicitly disqualified as primary D1.
  const inventiveDocs = reachableInvMask !== 0n ? xyDocs.filter((d) => d.allInvMask !== 0n) : xyDocs;
  const qualifiedD1Docs = inventiveDocs.filter((d) => !d.disqualified_as_d1);
  const d1Pool = qualifiedD1Docs.length > 0 ? qualifiedD1Docs : inventiveDocs;

  // Group docs sharing identical (allInvMask, allActiveMask, allEvalMask) coverage signatures
  // while keeping intra-slot ranking driven by examiner doc_profile suitability.
  // Select primary slot anchors exclusively from d1Pool while merging same-signature
  // docs from inventiveDocs so disqualified alternatives stay transparently visible.
  const allBySig = new Map();
  for (const d of inventiveDocs) {
    const sig = `${d.allInvMask.toString(16)}:${d.allActiveMask.toString(16)}:${d.allEvalMask.toString(16)}`;
    if (!allBySig.has(sig)) allBySig.set(sig, []);
    allBySig.get(sig).push(d);
  }
  const slotMap = new Map();
  for (const d of d1Pool) {
    const sig = `${d.allInvMask.toString(16)}:${d.allActiveMask.toString(16)}:${d.allEvalMask.toString(16)}`;
    if (!slotMap.has(sig)) slotMap.set(sig, []);
    slotMap.get(sig).push(d);
  }
  const d1Slots = [...slotMap.entries()].map(([sig, slot]) => {
    slot.sort(compareRepresentativeDocs);
    const rep = slot[0];
    const allForSig = (allBySig.get(sig) ?? slot).sort(compareRepresentativeDocs);
    return [rep, ...allForSig.filter((d) => d.doc_key !== rep.doc_key)];
  }).slice(0, limit);

  return d1Slots.map((slotDocs, idx) => {
    const d1 = slotDocs[0];
    const residualInvMask = reachableInvMask & ~d1.allInvMask;
    let bestSuppGroups = [];

    if (residualInvMask !== 0n) {
      const suppGroupMap = new Map();
      for (const other of xyDocs) {
        if (other.doc_key === d1.doc_key) continue;
        const resMask = other.allInvMask & residualInvMask;
        if (resMask === 0n) continue;
        const sig = `${resMask.toString(16)}:${other.allActiveMask.toString(16)}`;
        if (!suppGroupMap.has(sig)) suppGroupMap.set(sig, { resMask, allMask: other.allActiveMask, docs: [] });
        suppGroupMap.get(sig).docs.push(other);
      }

      const groupedSupp = [...suppGroupMap.values()].map((entry) => {
        entry.docs.sort(compareRepresentativeDocs);
        const rep = entry.docs[0];
        const maxExplicit = entry.docs.reduce((max, d) => Math.max(max, d.explicit_count), 0);
        const maxProfile = entry.docs.reduce((max, d) => Math.max(max, d.profile_score), -Infinity);
        return {
          doc_key: rep.doc_key,
          display_pn: rep.display_pn,
          invMask: entry.resMask,
          allMask: entry.allMask,
          profile_score: Number.isFinite(maxProfile) ? maxProfile : rep.profile_score,
          explicit_count: maxExplicit,
          rep,
          docs: entry.docs,
        };
      });

      const prunedSupp = pruneDominatedGroups(groupedSupp, { checkExplicit: true, checkProfile: true }).sort((a, b) => {
        const di = popcount(b.invMask) - popcount(a.invMask);
        if (di !== 0) return di;
        const da = popcount(b.allMask) - popcount(a.allMask);
        if (da !== 0) return da;
        if (b.profile_score !== a.profile_score) return b.profile_score - a.profile_score;
        if (b.explicit_count !== a.explicit_count) return b.explicit_count - a.explicit_count;
        return compareStringsAsc(a.doc_key, b.doc_key);
      });

      let bestScore = null;
      const foundExact = runExactMinCover(prunedSupp, residualInvMask, (chosen) => {
        const score = scoreSupplementalCombo(chosen);
        if (isBetterSupplementalScore(score, bestScore)) {
          bestScore = score;
          bestSuppGroups = [...chosen];
        }
      });
      if (!foundExact) {
        bestSuppGroups = greedyCover(prunedSupp, residualInvMask);
      }
    }

    const orderedWithDoc = orderSupplementalDocs(bestSuppGroups, residualInvMask, targetIds, inventiveIds, { maxTitleLen });
    const packageDocs = [d1, ...orderedWithDoc.map((s) => s._doc)];
    const supplementalDocs = orderedWithDoc.map(({ _doc, ...clean }) => clean);

    const coveredInvMask = packageDocs.reduce((acc, d) => acc | d.allInvMask, 0n);
    const uncoveredInvIds = maskToIds(invMask & ~coveredInvMask, inventiveIds);
    const ckCoveredGaps = uncoveredInvIds.filter((fid) => postCkMap.get(fid)?.verdict === "ck_refutable");

    const evalReqFeats = (rawFeats, cNo) => {
      const reqFeats = rawFeats.filter((f) => {
        const fid = String(f.feature_id);
        const isDep = f.parent_claim_no !== null && f.parent_claim_no !== undefined;
        return !(cNo !== resolvedPrimaryClaimNo && fid.endsWith(".0") && isDep && !primarySet.has(fid));
      });
      const docUseMap = new Map(), certainCk = [], ckRefutable = [], unclosed = [];
      let litDisclosedCount = 0;
      for (const f of reqFeats) {
        const fid = String(f.feature_id);
        let hit = false;
        for (const pDoc of packageDocs) {
          if (!pDoc.disclosedSet.has(fid)) continue;
          hit = true;
          if (!docUseMap.has(pDoc.doc_key)) docUseMap.set(pDoc.doc_key, { doc_key: pDoc.doc_key, display_pn: pDoc.display_pn, features: [] });
          docUseMap.get(pDoc.doc_key).features.push(fid);
        }
        if (hit) litDisclosedCount += 1;
        else if (preCkSet.has(fid)) certainCk.push(fid);
        else if (postCkMap.get(fid)?.verdict === "ck_refutable") ckRefutable.push(fid);
        else unclosed.push(fid);
      }
      let status = "not_refuted";
      if (reqFeats.length > 0 && unclosed.length === 0) {
        if (certainCk.length === 0 && ckRefutable.length === 0) status = "refuted_by_literature";
        else if (litDisclosedCount > 0) status = "refuted_with_ck";
      }
      return { status, docs_used: [...docUseMap.values()], certain_ck_features: certainCk, ck_refutable_features: ckRefutable, unclosed_features: unclosed };
    };
    const remainingUnclosedSet = new Set();
    const perClaimCoverage = claimList.map((cNo) => {
      const agg = evalReqFeats(claimFeatsMap.get(cNo) ?? [], cNo);
      for (const fid of agg.unclosed_features) remainingUnclosedSet.add(fid);
      const branches = branchMap.get(cNo) ?? null;
      if (branches && branches.length > 1) {
        const branchCoverage = branches.map((b) => ({ branch_path: b.branch_path, ...evalReqFeats(b.features, cNo) }));
        const refuted = branchCoverage.filter((b) => b.status === "refuted_by_literature" || b.status === "refuted_with_ck");
        let status = "not_refuted";
        if (refuted.length === branchCoverage.length && branchCoverage.length > 0) {
          status = branchCoverage.some((b) => b.status === "refuted_with_ck") ? "refuted_with_ck" : "refuted_by_literature";
        } else if (refuted.length > 0) status = "partially_refuted";
        return { claim_no: cNo, is_primary: cNo === resolvedPrimaryClaimNo, ...agg, status, branch_coverage: branchCoverage };
      }
      return { claim_no: cNo, is_primary: cNo === resolvedPrimaryClaimNo, ...agg };
    });

    const d1Alt = collectSameCoverageAlternatives(slotDocs, d1.doc_key, d1.display_pn, { maxTitleLen });
    const d1Profile = formatDocProfile(d1, maxTitleLen);
    const totalDocs = 1 + supplementalDocs.length;
    const examinerUsableCardinality = totalDocs <= PREFERRED_MAX_Y_CARDINALITY;
    return {
      rank: idx + 1,
      d1: {
        doc_key: d1.doc_key,
        display_pn: d1.display_pn,
        title: truncateTitle(d1.title, maxTitleLen),
        verdict_type: d1.verdict_type,
        primary_database: d1.primary_database,
        libraries_hit: d1.libraries_hit,
        ...(Object.keys(d1Profile).length > 0 ? { doc_profile: d1Profile } : {}),
        covers_all_target_claims: d1.coversAllTargetClaims,
        covers_primary_claim: d1.coversPrimaryClaim,
        disclosed_inventive_points: maskToIds(d1.allInvMask, inventiveIds),
        disclosed_features: maskToIds(d1.allActiveMask, targetIds),
        disclosed_total_features: d1.totalEvalCount,
        inventive_hit_count: d1.inventive_hit_count,
        explicit_count: d1.explicit_count,
        substantive_count: d1.substantive_count,
        same_coverage_alternatives: d1Alt.items,
        same_coverage_alternatives_total: d1Alt.total,
        same_coverage_alternative_details: d1Alt.details,
      },
      supplemental_docs: supplementalDocs,
      total_docs: totalDocs,
      examiner_usable_cardinality: examinerUsableCardinality,
      mosaic_warning: !examinerUsableCardinality,
      covered_inventive_points: maskToIds(coveredInvMask, inventiveIds),
      uncovered_inventive_points: uncoveredInvIds,
      ck_covered_gaps: ckCoveredGaps,
      remaining_unclosed_features: [...remainingUnclosedSet],
      all_target_claims_closed: perClaimCoverage.length > 0 && perClaimCoverage.every((c) => c.status === "refuted_by_literature" || c.status === "refuted_with_ck"),
      per_claim_coverage: perClaimCoverage,
    };
  });
}
