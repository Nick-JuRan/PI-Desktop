/**
 * Exact BigInt-bitmask Set-Cover solver for optimal Y-document combinations.
 * Also resolves target claim feature sets including inherited parent claims.
 */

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

function greedyCover(groups, invMask) {
  const chosen = [];
  let covered = 0n;
  const used = new Set();
  while (covered !== invMask) {
    let best = null;
    let bestGain = 0;
    let bestTotal = -1;
    for (const g of groups) {
      if (used.has(g.doc_key)) continue;
      const gain = popcount((g.invMask & ~covered));
      const total = popcount(g.allMask);
      if (gain > bestGain || (gain === bestGain && gain > 0 && total > bestTotal)) {
        best = g;
        bestGain = gain;
        bestTotal = total;
      }
    }
    if (!best) break;
    used.add(best.doc_key);
    chosen.push(best);
    covered |= best.invMask;
  }
  return chosen;
}

/**
 * Solve minimum-cardinality Y-document cover over target inventive points
 * (or all target features if none are marked as inventive points).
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
  // never explode combinatorics.
  const groupMap = new Map();
  const sortedDocs = [...yDocuments].sort((a, b) => String(a.doc_key).localeCompare(String(b.doc_key)));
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

  // Sort equivalence groups by most inventive coverage, then total, then doc_key.
  const groups = [...groupMap.values()].sort((a, b) => {
    const di = popcount(b.invMask) - popcount(a.invMask);
    if (di !== 0) return di;
    const da = popcount(b.allMask) - popcount(a.allMask);
    if (da !== 0) return da;
    return String(a.doc_key).localeCompare(String(b.doc_key));
  });

  if (groups.length === 0) {
    return {
      complete_inventive_cover: false,
      best_combinations: [],
      uncovered_inventive_points: inventiveIds,
      uncovered_all_features: targetIds,
    };
  }

  const MAX_EXACT_K = 4;
  const MAX_EXACT_GROUPS = 40;
  const foundComplete = [];

  if (groups.length <= MAX_EXACT_GROUPS) {
    const search = (k) => {
      const chosen = [];
      const dfs = (startIdx, coveredInv) => {
        if (chosen.length === k) {
          if (coveredInv === invMask) {
            foundComplete.push(formatCombo(chosen, targetIds, inventiveIds, allMask, invMask));
          }
          return;
        }
        const need = k - chosen.length;
        for (let i = startIdx; i <= groups.length - need; i += 1) {
          const g = groups[i];
          const next = coveredInv | g.invMask;
          if (next === coveredInv) continue;
          chosen.push(g);
          dfs(i + 1, next);
          chosen.pop();
        }
      };
      dfs(0, 0n);
    };

    for (let k = 1; k <= Math.min(MAX_EXACT_K, groups.length); k += 1) {
      search(k);
      if (foundComplete.length > 0) break;
    }
  }

  if (foundComplete.length > 0) {
    foundComplete.sort((a, b) => {
      if (b._totalCount !== a._totalCount) return b._totalCount - a._totalCount;
      return a.doc_keys.join(",").localeCompare(b.doc_keys.join(","));
    });
    const best = foundComplete.slice(0, maxResults).map(stripInternal);
    return {
      complete_inventive_cover: true,
      best_combinations: best,
      uncovered_inventive_points: [],
      uncovered_all_features: best[0].uncovered_all_features,
    };
  }

  // Fallback: greedy cover for partial coverage or >40 distinct signatures.
  const greedy = greedyCover(groups, invMask);
  const combo = formatCombo(greedy, targetIds, inventiveIds, allMask, invMask);
  const complete = combo.uncovered_inventive_points.length === 0;
  return {
    complete_inventive_cover: complete,
    best_combinations: [stripInternal(combo)],
    uncovered_inventive_points: combo.uncovered_inventive_points,
    uncovered_all_features: combo.uncovered_all_features,
  };
}
