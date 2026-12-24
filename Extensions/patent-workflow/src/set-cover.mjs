/**
 * Exact BigInt-bitmask Set-Cover solvers for optimal Y combinations and
 * D1-anchored cross-library synthesis packages.
 * Also resolves target claim feature sets including inherited parent claims.
 */

const MAX_EXACT_K = 5;
const MAX_EXACT_GROUPS = 40;
const MAX_EQUIVALENT_ALTERNATIVES = 10;

const compareStringsAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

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

function formatCombo(chosen, targetIds, inventiveIds, allMask, invMask) {
  let coveredAll = 0n;
  let coveredInv = 0n;
  for (const item of chosen) {
    coveredAll |= item.allMask;
    coveredInv |= item.invMask;
  }
  const uncoveredInv = maskToIds(invMask & ~coveredInv, inventiveIds);
  const uncoveredAll = maskToIds(allMask & ~coveredAll, targetIds);
  return {
    doc_keys: chosen.map((c) => c.doc_key),
    display_pns: chosen.map((c) => c.display_pn),
    equivalent_groups: chosen.map((c) => c.docs.map((d) => d.display_pn)),
    covered_inventive_points: maskToIds(coveredInv, inventiveIds),
    covered_all_features: maskToIds(coveredAll, targetIds),
    uncovered_inventive_points: uncoveredInv,
    uncovered_all_features: uncoveredAll,
    coverage_per_doc: chosen.map((c) => ({
      doc_key: c.doc_key,
      display_pn: c.display_pn,
      disclosed_features: maskToIds(c.allMask, targetIds),
      disclosed_inventive_points: maskToIds(c.invMask, inventiveIds),
    })),
    _totalCount: popcount(coveredAll),
    _invCount: popcount(coveredInv),
  };
}

function stripInternal(combo) {
  const { _totalCount, _invCount, ...clean } = combo;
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
    let bestExplicit = -1;
    for (const g of groups) {
      if (used.has(g.doc_key)) continue;
      const gain = popcount((g.invMask & targetMask) & ~covered);
      const total = popcount(g.allMask);
      const explicit = Number(g.explicit_count ?? 0);
      if (
        gain > bestGain
        || (gain === bestGain && gain > 0 && total > bestTotal)
        || (gain === bestGain && gain > 0 && total === bestTotal && explicit > bestExplicit)
        || (gain === bestGain && gain > 0 && total === bestTotal && explicit === bestExplicit && best && compareStringsAsc(String(g.doc_key), String(best.doc_key)) < 0)
      ) {
        best = g;
        bestGain = gain;
        bestTotal = total;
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
 * `checkExplicit` is true, also in `explicit_count`). Identical signatures must
 * already be merged into one equivalence group beforehand so alternatives stay
 * in `docs`.
 */
export function pruneDominatedGroups(groups, { checkExplicit = false } = {}) {
  if (!Array.isArray(groups) || groups.length <= 1) return Array.isArray(groups) ? [...groups] : [];
  const kept = [];
  for (let i = 0; i < groups.length; i += 1) {
    const a = groups[i];
    const aExp = Number(a.explicit_count ?? 0);
    let dominated = false;
    for (let j = 0; j < groups.length; j += 1) {
      if (i === j) continue;
      const b = groups[j];
      const bExp = Number(b.explicit_count ?? 0);
      if (
        (a.invMask & b.invMask) !== a.invMask
        || (a.allMask & b.allMask) !== a.allMask
      ) continue;
      const strictMask = b.invMask !== a.invMask || b.allMask !== a.allMask;
      if (checkExplicit ? (bExp >= aExp && (strictMask || bExp > aExp)) : strictMask) {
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
 * Applies lossless dominance pruning before exact DFS so partial covers remain
 * optimal while `complete_inventive_cover` stays strictly true iff every target
 * inventive point is reachable.
 */
export function solveOptimalYCombinations({ targetFeatures, yDocuments, maxResults = 3 } = {}) {
  const targetIds = (targetFeatures ?? []).map((f) => String(f.feature_id));
  const inventiveFeatures = (targetFeatures ?? []).filter((f) => Number(f.is_inventive_point) === 1 || f.is_inventive_point === true);
  const inventiveIds = (inventiveFeatures.length > 0 ? inventiveFeatures : (targetFeatures ?? [])).map((f) => String(f.feature_id));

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

  // Group docs by identical (invMask, allMask) signature so duplicate patterns
  // never explode combinatorics and identical twins stay in `docs`.
  const groupMap = new Map();
  const sortedDocs = [...yDocuments].sort((a, b) => compareStringsAsc(String(a.doc_key), String(b.doc_key)));
  for (const doc of sortedDocs) {
    let docAll = 0n;
    let docInv = 0n;
    for (const fid of doc.disclosed_feature_ids ?? []) {
      const ti = targetIndex.get(String(fid));
      if (ti !== undefined) docAll |= 1n << BigInt(ti);
      const ii = invIndex.get(String(fid));
      if (ii !== undefined) docInv |= 1n << BigInt(ii);
    }
    if (docInv === 0n) continue;
    const sig = `${docInv.toString(16)}:${docAll.toString(16)}`;
    if (!groupMap.has(sig)) {
      groupMap.set(sig, {
        doc_key: doc.doc_key,
        display_pn: doc.display_pn,
        invMask: docInv,
        allMask: docAll,
        docs: [],
      });
    }
    groupMap.get(sig).docs.push(doc);
  }

  // Prune strictly dominated groups, then sort by most inventive coverage, total, then doc_key.
  const groups = pruneDominatedGroups([...groupMap.values()]).sort((a, b) => {
    const di = popcount(b.invMask) - popcount(a.invMask);
    if (di !== 0) return di;
    const da = popcount(b.allMask) - popcount(a.allMask);
    if (da !== 0) return da;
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
    const combo = formatCombo(chosen, targetIds, inventiveIds, allMask, invMask);
    const keyStr = combo.doc_keys.join(",");
    let insertAt = bestOptimal.length;
    for (let i = 0; i < bestOptimal.length; i += 1) {
      const cur = bestOptimal[i];
      if (
        combo._totalCount > cur._totalCount
        || (combo._totalCount === cur._totalCount && compareStringsAsc(keyStr, cur._keyStr) < 0)
      ) {
        insertAt = i;
        break;
      }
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
      complete_inventive_cover: reachableInvMask === invMask,
      best_combinations: best,
      uncovered_inventive_points: maskToIds(invMask & ~reachableInvMask, inventiveIds),
      uncovered_all_features: best[0].uncovered_all_features,
    };
  }

  // Fallback: greedy cover for >40 distinct signatures or minimum cover cardinality >5.
  const greedy = greedyCover(groups, reachableInvMask);
  const combo = formatCombo(greedy, targetIds, inventiveIds, allMask, invMask);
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

function collectEquivAlternatives(docs, excludeDocKey, excludeDisplayPn = null) {
  const unique = [];
  const seen = new Set();
  if (excludeDisplayPn) seen.add(excludeDisplayPn);
  for (const d of docs) {
    if (d.doc_key === excludeDocKey) continue;
    if (!d.display_pn || seen.has(d.display_pn)) continue;
    seen.add(d.display_pn);
    unique.push(d.display_pn);
  }
  return {
    items: unique.slice(0, MAX_EQUIVALENT_ALTERNATIVES),
    total: unique.length,
  };
}

function scoreSupplementalCombo(chosen) {
  let unionAll = 0n;
  let explicitSum = 0;
  for (const g of chosen) {
    unionAll |= g.allMask;
    explicitSum += g.explicit_count;
  }
  return {
    totalActive: popcount(unionAll),
    explicitSum,
    keyStr: chosen.map((g) => g.doc_key).join(","),
  };
}

function isBetterSupplementalScore(cand, best) {
  if (!best) return true;
  if (cand.totalActive !== best.totalActive) return cand.totalActive > best.totalActive;
  if (cand.explicitSum !== best.explicitSum) return cand.explicitSum > best.explicitSum;
  return compareStringsAsc(cand.keyStr, best.keyStr) < 0;
}

function orderSupplementalDocs(chosenGroups, residualInvMask, targetIds, inventiveIds) {
  const pool = [...chosenGroups];
  let remaining = residualInvMask;
  const ordered = [];
  while (pool.length > 0) {
    let bestIdx = 0;
    let bestGain = -1;
    let bestTotal = -1;
    let bestExplicit = -1;
    for (let i = 0; i < pool.length; i += 1) {
      const g = pool[i];
      const gain = popcount(g.invMask & remaining);
      const total = popcount(g.allMask);
      const explicit = g.explicit_count;
      const curBest = pool[bestIdx];
      if (
        gain > bestGain
        || (gain === bestGain && total > bestTotal)
        || (gain === bestGain && total === bestTotal && explicit > bestExplicit)
        || (gain === bestGain && total === bestTotal && explicit === bestExplicit && compareStringsAsc(g.doc_key, curBest.doc_key) < 0)
      ) {
        bestIdx = i;
        bestGain = gain;
        bestTotal = total;
        bestExplicit = explicit;
      }
    }
    const [picked] = pool.splice(bestIdx, 1);
    const netBits = picked.invMask & remaining;
    if (netBits === 0n) continue;
    remaining &= ~picked.invMask;
    const equiv = collectEquivAlternatives(picked.docs, picked.rep.doc_key, picked.rep.display_pn);
    ordered.push({
      doc_key: picked.rep.doc_key,
      display_pn: picked.rep.display_pn,
      title: picked.rep.title,
      primary_database: picked.rep.primary_database,
      libraries_hit: picked.rep.libraries_hit,
      net_contributed_inventive_points: maskToIds(netBits, inventiveIds),
      disclosed_inventive_points: maskToIds(picked.rep.allInvMask, inventiveIds),
      disclosed_features: maskToIds(picked.rep.allActiveMask, targetIds),
      equivalent_alternatives: equiv.items,
      equivalent_alternatives_total: equiv.total,
      _doc: picked.rep,
    });
  }
  return ordered;
}

/**
 * Solve D1-anchored cross-library synthesis packages over X/Y documents.
 * Database source is treated strictly as metadata: all X and Y docs compete
 * in one unified pool to surface distinct D1 anchors and minimal supplemental
 * docs covering `reachableInvMask & ~d1.allInvMask`.
 *
 * Field scopes:
 * - `d1.disclosed_features` / `supplemental_docs[].disclosed_features`: active
 *   target features only (excluding `pre_search_ck`).
 * - `d1.disclosed_total_features`, `explicit_count`, `substantive_count`, and
 *   `per_claim_coverage[].docs_used[].features`: all `evaluationFeatures`
 *   (including `pre_search_ck` disclosures).
 */
export function solveD1AnchoredCombinations({
  targetFeatures,
  evaluationFeatures,
  primaryFeatureIds,
  primaryClaimNo = null,
  targetClaims,
  perClaimFeatures,
  preSearchCkIds,
  postSearchCkMap,
  evaluatedDocs,
  maxD1Candidates = 5,
} = {}) {
  const activeTarget = targetFeatures ?? [];
  const targetIds = activeTarget.map((f) => String(f.feature_id));
  const rawInv = activeTarget.filter((f) => Number(f.is_inventive_point) === 1 || f.is_inventive_point === true);
  const inventiveIds = (rawInv.length > 0 ? rawInv : activeTarget).map((f) => String(f.feature_id));
  const evalFeatureIds = new Set(
    (Array.isArray(evaluationFeatures) && evaluationFeatures.length > 0 ? evaluationFeatures : activeTarget)
      .map((f) => String(f.feature_id)),
  );
  const evalIndex = new Map([...evalFeatureIds].map((id, i) => [id, i]));
  const primarySet = primaryFeatureIds instanceof Set ? primaryFeatureIds : new Set((primaryFeatureIds ?? []).map(String));
  const preCkSet = preSearchCkIds instanceof Set ? preSearchCkIds : new Set((preSearchCkIds ?? []).map(String));
  const postCkMap = postSearchCkMap instanceof Map ? postSearchCkMap : new Map();
  const claimList = Array.isArray(targetClaims) ? [...targetClaims].map(Number) : [];
  const claimFeatsMap = perClaimFeatures instanceof Map ? perClaimFeatures : new Map();

  const limit = Number.isSafeInteger(maxD1Candidates) && maxD1Candidates >= 1 ? maxD1Candidates : 5;
  if (targetIds.length === 0 || inventiveIds.length === 0 || !Array.isArray(evaluatedDocs) || evaluatedDocs.length === 0) {
    return [];
  }

  const primaryActiveIds = [...primarySet].filter((fid) => !preCkSet.has(fid));
  const primaryInvPool = inventiveIds.filter((fid) => primarySet.has(fid));
  const primaryInvIds = primaryInvPool.length > 0 ? primaryInvPool : primaryActiveIds;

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
    xyDocs.push({
      doc_key: docKey,
      display_pn: String(doc.display_pn ?? docKey),
      title: String(doc.title ?? ""),
      verdict_type: doc.verdict_type,
      primary_database: String(doc.primary_database ?? ""),
      libraries_hit: Array.isArray(doc.libraries_hit) ? [...doc.libraries_hit] : [],
      disclosedSet,
      primaryInvMask,
      allInvMask,
      allActiveMask,
      allEvalMask,
      totalEvalCount,
      explicit_count: Number(doc.explicit_count ?? 0),
      substantive_count: Number(doc.substantive_count ?? 0),
      coversPrimaryClaim: primaryActiveIds.length > 0 && primaryActiveIds.every((id) => disclosedSet.has(id)),
      coversAllTargetClaims: doc.verdict_type === "X",
    });
  }

  if (xyDocs.length === 0) return [];

  const reachableInvMask = xyDocs.reduce((acc, d) => acc | d.allInvMask, 0n);

  // Rank all X/Y docs uniformly (database is metadata only).
  xyDocs.sort((a, b) => {
    if (a.coversAllTargetClaims !== b.coversAllTargetClaims) return a.coversAllTargetClaims ? -1 : 1;
    if (a.coversPrimaryClaim !== b.coversPrimaryClaim) return a.coversPrimaryClaim ? -1 : 1;
    const dp = popcount(b.primaryInvMask) - popcount(a.primaryInvMask);
    if (dp !== 0) return dp;
    const di = popcount(b.allInvMask) - popcount(a.allInvMask);
    if (di !== 0) return di;
    if (b.totalEvalCount !== a.totalEvalCount) return b.totalEvalCount - a.totalEvalCount;
    if (b.explicit_count !== a.explicit_count) return b.explicit_count - a.explicit_count;
    return compareStringsAsc(a.doc_key, b.doc_key);
  });

  // Only allow 0-inventive-point docs to occupy D1 slots when zero docs disclose any inventive point.
  const d1Pool = reachableInvMask !== 0n ? xyDocs.filter((d) => d.allInvMask !== 0n) : xyDocs;

  // Group docs sharing identical (allInvMask, allActiveMask, allEvalMask) so equal-count
  // docs with distinct `pre_search_ck` disclosures stay in separate D1 slots.
  const slotMap = new Map();
  for (const d of d1Pool) {
    const sig = `${d.allInvMask.toString(16)}:${d.allActiveMask.toString(16)}:${d.allEvalMask.toString(16)}`;
    if (!slotMap.has(sig)) slotMap.set(sig, []);
    slotMap.get(sig).push(d);
  }
  const d1Slots = [...slotMap.values()].slice(0, limit);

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
        entry.docs.sort((a, b) => (b.explicit_count - a.explicit_count) || compareStringsAsc(a.doc_key, b.doc_key));
        const rep = entry.docs[0];
        const maxExplicit = entry.docs.reduce((max, d) => Math.max(max, d.explicit_count), 0);
        return {
          doc_key: rep.doc_key,
          display_pn: rep.display_pn,
          invMask: entry.resMask,
          allMask: entry.allMask,
          explicit_count: maxExplicit,
          rep,
          docs: entry.docs,
        };
      });

      // Keep explicit_count in dominance check so `max(explicitSum)` tie-break stays 100% exact.
      const prunedSupp = pruneDominatedGroups(groupedSupp, { checkExplicit: true }).sort((a, b) => {
        const di = popcount(b.invMask) - popcount(a.invMask);
        if (di !== 0) return di;
        const da = popcount(b.allMask) - popcount(a.allMask);
        if (da !== 0) return da;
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

    const orderedWithDoc = orderSupplementalDocs(bestSuppGroups, residualInvMask, targetIds, inventiveIds);
    const packageDocs = [d1, ...orderedWithDoc.map((s) => s._doc)];
    const supplementalDocs = orderedWithDoc.map(({ _doc, ...clean }) => clean);

    const coveredInvMask = packageDocs.reduce((acc, d) => acc | d.allInvMask, 0n);
    const uncoveredInvIds = maskToIds(invMask & ~coveredInvMask, inventiveIds);
    const ckCoveredGaps = uncoveredInvIds.filter((fid) => postCkMap.get(fid)?.verdict === "ck_refutable");

    const remainingUnclosedSet = new Set();
    const perClaimCoverage = claimList.map((cNo) => {
      const claimFeats = claimFeatsMap.get(cNo) ?? [];
      const reqFeats = claimFeats.filter((f) => {
        const fid = String(f.feature_id);
        const isDependentPreamble = f.parent_claim_no !== null && f.parent_claim_no !== undefined;
        if (cNo !== resolvedPrimaryClaimNo && fid.endsWith(".0") && isDependentPreamble && !primarySet.has(fid)) {
          return false;
        }
        return true;
      });

      const docUseMap = new Map();
      const certainCk = [];
      const ckRefutable = [];
      const unclosed = [];
      let litDisclosedCount = 0;

      for (const f of reqFeats) {
        const fid = String(f.feature_id);
        let disclosedByAny = false;
        for (const pDoc of packageDocs) {
          if (!pDoc.disclosedSet.has(fid)) continue;
          disclosedByAny = true;
          if (!docUseMap.has(pDoc.doc_key)) {
            docUseMap.set(pDoc.doc_key, { doc_key: pDoc.doc_key, display_pn: pDoc.display_pn, features: [] });
          }
          docUseMap.get(pDoc.doc_key).features.push(fid);
        }
        if (disclosedByAny) {
          litDisclosedCount += 1;
        } else if (preCkSet.has(fid)) {
          certainCk.push(fid);
        } else if (postCkMap.get(fid)?.verdict === "ck_refutable") {
          ckRefutable.push(fid);
        } else {
          unclosed.push(fid);
          remainingUnclosedSet.add(fid);
        }
      }

      let status = "not_refuted";
      if (reqFeats.length > 0 && unclosed.length === 0) {
        if (certainCk.length === 0 && ckRefutable.length === 0) status = "refuted_by_literature";
        else if (litDisclosedCount > 0) status = "refuted_with_ck";
      }

      return {
        claim_no: cNo,
        is_primary: cNo === resolvedPrimaryClaimNo,
        status,
        docs_used: [...docUseMap.values()],
        certain_ck_features: certainCk,
        ck_refutable_features: ckRefutable,
        unclosed_features: unclosed,
      };
    });

    const d1Equiv = collectEquivAlternatives(slotDocs, d1.doc_key, d1.display_pn);
    return {
      rank: idx + 1,
      d1: {
        doc_key: d1.doc_key,
        display_pn: d1.display_pn,
        title: d1.title,
        verdict_type: d1.verdict_type,
        primary_database: d1.primary_database,
        libraries_hit: d1.libraries_hit,
        covers_all_target_claims: d1.coversAllTargetClaims,
        covers_primary_claim: d1.coversPrimaryClaim,
        disclosed_inventive_points: maskToIds(d1.allInvMask, inventiveIds),
        disclosed_features: maskToIds(d1.allActiveMask, targetIds),
        disclosed_total_features: d1.totalEvalCount,
        explicit_count: d1.explicit_count,
        substantive_count: d1.substantive_count,
        equivalent_alternatives: d1Equiv.items,
        equivalent_alternatives_total: d1Equiv.total,
      },
      supplemental_docs: supplementalDocs,
      total_docs: 1 + supplementalDocs.length,
      covered_inventive_points: maskToIds(coveredInvMask, inventiveIds),
      uncovered_inventive_points: uncoveredInvIds,
      ck_covered_gaps: ckCoveredGaps,
      remaining_unclosed_features: [...remainingUnclosedSet],
      all_target_claims_closed: perClaimCoverage.length > 0 && perClaimCoverage.every((c) => c.status !== "not_refuted"),
      per_claim_coverage: perClaimCoverage,
    };
  });
}
