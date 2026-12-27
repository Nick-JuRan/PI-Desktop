/**
 * Pure claim dependency graph, charter coverage audit, multi-parent branch
 * expansion, and set-cover target feature helpers.
 */
import { WORKFLOW_CONFIG } from "./config.mjs";

const TRANSITION_SPLIT_RE = /其特征在于|characteri[sz]ed\s+in\s+that|\bwherein\b/i;
const TRANSITION_MASK_RE = /其特征在于|characteri[sz]ed\s+in\s+that/gi;
const CLAIM_NUMBER_PREFIX_RE = /^\s*\d+\s*[.．、:：)]/;
const IGNORED_CHAR_RE = /[\p{P}\p{S}\s]/u;
const HAN_CHAR_RE = /\p{Script=Han}/u;
const LATIN_CONTENT_RE = /[A-Za-z0-9]/;

const ZH_DEP_OPEN_RE = /^\s*(?:\d+\s*[.．、:：)）]\s*)?(?:根据|如|按|依照|依据|上述)\s*权利要求/u;
const EN_DEP_PREAMBLE_RE = /^\s*(?:\d+\s*[.):]\s*)?(?:The|A|An)\s+([^.;]{1,80}?)\b(?:according\s+to|as\s+(?:claimed|defined|recited|set\s+forth)\s+in|of)\s+(?:any\s+(?:one\s+)?of\s+)?claims?\s+/i;
const EN_EXECUTION_VERB_RE = /\b(?:implementing|performing|executing|carrying\s+out)\b/i;
const ZH_REF_GROUP_RE = /权利要求\s*((?:\d+(?:\s*(?:至|到|-|–|—|～|~)\s*\d+)?)(?:\s*(?:[、,，]|或|和|及)\s*\d+(?:\s*(?:至|到|-|–|—|～|~)\s*\d+)?)*)/gu;
const EN_REF_GROUP_RE = /\bclaims?\s+((?:\d+(?:\s*(?:to|through|-|–|—|~)\s*\d+)?)(?:\s*(?:,\s*(?:or|and)\b|,|\bor\b|\band\b)\s*\d+(?:\s*(?:to|through|-|–|—|~)\s*\d+)?)*)/gi;
const RANGE_TOKEN_RE = /(\d+)\s*(?:至|到|to|through|-|–|—|～|~)\s*(\d+)|(\d+)/gi;

function collectClaimNumbersFromExpr(expr, maxClaimNo, outSet) {
  for (const match of expr.matchAll(RANGE_TOKEN_RE)) {
    if (match[1] !== undefined && match[2] !== undefined) {
      const start = Math.max(1, Number(match[1]));
      const end = Math.min(maxClaimNo - 1, Number(match[2]));
      for (let n = start; n <= end; n += 1) {
        if (n >= 1 && n < maxClaimNo) outSet.add(n);
      }
    } else if (match[3] !== undefined) {
      const n = Number(match[3]);
      if (Number.isSafeInteger(n) && n >= 1 && n < maxClaimNo) outSet.add(n);
    }
  }
}

/**
 * Parse referenced parent claim numbers from a claim's leading preamble.
 * Anchors strictly on `权利要求` / `claim(s)` so step/embodiment ranges never leak in.
 */
export function parseParentClaimRefs(claimText, claimNo) {
  const maxClaimNo = Number(claimNo);
  if (!Number.isSafeInteger(maxClaimNo) || maxClaimNo <= 1) return [];
  const text = String(claimText ?? "");
  const transIdx = text.search(TRANSITION_SPLIT_RE);
  const preambleEnd = transIdx >= 0 ? Math.min(120, transIdx) : 120;
  const preamble = text.slice(0, preambleEnd);
  const parents = new Set();

  if (ZH_DEP_OPEN_RE.test(preamble)) {
    const suoshuIdx = preamble.indexOf("所述");
    const zhClause = suoshuIdx >= 0 ? preamble.slice(0, suoshuIdx) : preamble.slice(0, 60);
    for (const match of zhClause.matchAll(ZH_REF_GROUP_RE)) {
      collectClaimNumbersFromExpr(match[1], maxClaimNo, parents);
    }
  }
  const enMatch = EN_DEP_PREAMBLE_RE.exec(preamble);
  if (enMatch && !EN_EXECUTION_VERB_RE.test(enMatch[0])) {
    const claimsKeywordOffset = enMatch[0].search(/\bclaims?\s*$/i);
    if (claimsKeywordOffset >= 0) {
      let enClause = preamble.slice(claimsKeywordOffset);
      const stopIdx = enClause.search(/;|,\s*comprising\b/i);
      if (stopIdx >= 0) enClause = enClause.slice(0, stopIdx);
      for (const match of enClause.matchAll(EN_REF_GROUP_RE)) {
        collectClaimNumbersFromExpr(match[1], maxClaimNo, parents);
      }
    }
  }
  return [...parents].sort((a, b) => a - b);
}

function buildStrippedMapping(text) {
  const chars = [];
  const origIndices = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (!/\s/u.test(ch)) {
      chars.push(ch);
      origIndices.push(i);
    }
  }
  return { strippedText: chars.join(""), origIndices };
}

function countContentUnits(segment, ignored) {
  let hanCount = 0;
  let latinCount = 0;
  for (let i = segment.start; i < segment.end; i += 1) {
    if (ignored[i]) continue;
    const ch = segment.text[i];
    if (HAN_CHAR_RE.test(ch)) {
      hanCount += 1;
    } else if (LATIN_CONTENT_RE.test(ch)) {
      latinCount += 1;
    }
  }
  return { hanCount, latinCount };
}

/**
 * Audit how completely a claim's chartered features cover its full claim text.
 * Rejects silent omission of limitations even when every excerpt is verbatim.
 */
export function checkClaimFeatureCoverage(claimText, features = [], config = WORKFLOW_CONFIG) {
  const text = String(claimText ?? "");
  const len = text.length;
  const ignored = new Array(len).fill(false);
  const covered = new Array(len).fill(false);

  const prefix = CLAIM_NUMBER_PREFIX_RE.exec(text);
  if (prefix) {
    for (let i = 0; i < prefix[0].length; i += 1) ignored[i] = true;
  }
  for (const match of text.matchAll(TRANSITION_MASK_RE)) {
    const end = match.index + match[0].length;
    for (let i = match.index; i < end; i += 1) ignored[i] = true;
  }
  for (let i = 0; i < len; i += 1) {
    if (IGNORED_CHAR_RE.test(text[i])) ignored[i] = true;
  }

  const { strippedText, origIndices } = buildStrippedMapping(text);
  let cursor = 0;

  for (const feat of features) {
    const verbatim = String(feat?.verbatim_text ?? "").trim();
    if (!verbatim) continue;
    let idx = text.indexOf(verbatim, cursor);
    if (idx < 0) idx = text.indexOf(verbatim, 0);
    if (idx >= 0) {
      const end = Math.min(len, idx + verbatim.length);
      for (let i = idx; i < end; i += 1) covered[i] = true;
      if (idx >= cursor) cursor = end;
      continue;
    }
    const strippedVerbatim = verbatim.replace(/\s+/gu, "");
    if (!strippedVerbatim) continue;
    const strippedCursor = origIndices.findIndex((orig) => orig >= cursor);
    let sIdx = strippedCursor >= 0 ? strippedText.indexOf(strippedVerbatim, strippedCursor) : -1;
    if (sIdx < 0) sIdx = strippedText.indexOf(strippedVerbatim, 0);
    if (sIdx >= 0) {
      const sEnd = sIdx + strippedVerbatim.length;
      for (let i = sIdx; i < sEnd; i += 1) {
        covered[origIndices[i]] = true;
      }
      const lastOrig = origIndices[sEnd - 1];
      if (lastOrig + 1 >= cursor) cursor = lastOrig + 1;
    }
  }

  let totalRequired = 0;
  let coveredCount = 0;
  for (let i = 0; i < len; i += 1) {
    if (ignored[i]) continue;
    totalRequired += 1;
    if (covered[i]) coveredCount += 1;
  }
  const coverageRatio = totalRequired === 0 ? 1 : Number((coveredCount / totalRequired).toFixed(4));

  const spans = [];
  let spanStart = -1;
  let spanEnd = -1;
  for (let i = 0; i < len; i += 1) {
    if (!ignored[i] && !covered[i]) {
      if (spanStart < 0) {
        spanStart = i;
        spanEnd = i + 1;
      } else if (i - spanEnd < 4) {
        spanEnd = i + 1;
      } else {
        spans.push({ start: spanStart, end: spanEnd, text });
        spanStart = i;
        spanEnd = i + 1;
      }
    }
  }
  if (spanStart >= 0) spans.push({ start: spanStart, end: spanEnd, text });

  const { minCoverageRatio, maxUncoveredHanChars, maxUncoveredLatinChars } = config.claimCharter;
  const offendingSnippets = [];
  const allSnippets = [];
  let hasLargeGap = false;

  for (const span of spans) {
    const snippet = text.slice(span.start, span.end).trim().slice(0, 120);
    if (!snippet) continue;
    allSnippets.push(snippet);
    const { hanCount, latinCount } = countContentUnits(span, ignored);
    if (hanCount >= maxUncoveredHanChars || latinCount >= maxUncoveredLatinChars) {
      hasLargeGap = true;
      offendingSnippets.push(snippet);
    }
  }

  const ratioOk = coverageRatio >= minCoverageRatio;
  const ok = ratioOk && !hasLargeGap;
  return {
    ok,
    coverage_ratio: coverageRatio,
    missing_snippets: offendingSnippets.length > 0 ? offendingSnippets : (ok ? [] : allSnippets),
  };
}

/** Normalize parent claim numbers stored on a `claim_features` row or object. */
export function parseParentClaimNosRow(feat) {
  if (!feat || typeof feat !== "object") return [];
  if (Array.isArray(feat.parent_claim_nos) && feat.parent_claim_nos.length > 0) {
    return [...new Set(feat.parent_claim_nos.map(Number).filter((n) => Number.isSafeInteger(n) && n >= 1))]
      .sort((a, b) => a - b);
  }
  if (typeof feat.parent_claim_nos_json === "string" && feat.parent_claim_nos_json.trim()) {
    try {
      const parsed = JSON.parse(feat.parent_claim_nos_json);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return [...new Set(parsed.map(Number).filter((n) => Number.isSafeInteger(n) && n >= 1))]
          .sort((a, b) => a - b);
      }
    } catch {
      // Fall through to legacy scalar parent_claim_no.
    }
  }
  const scalar = feat.parent_claim_no === null || feat.parent_claim_no === undefined
    ? null
    : Number(feat.parent_claim_no);
  return Number.isSafeInteger(scalar) && scalar >= 1 ? [scalar] : [];
}

/**
 * Expand all dependency chains `[rootClaim, ..., claimNo]` for a claim,
 * including multi-parent ("any one of claims 1-3") references.
 */
export function resolveClaimBranches(allFeatures = [], claimNo, { maxBranches = 32 } = {}) {
  const target = Number(claimNo);
  const byClaim = new Map();
  for (const feat of allFeatures) {
    const cNo = Number(feat.claim_no);
    if (!byClaim.has(cNo)) byClaim.set(cNo, []);
    byClaim.get(cNo).push(feat);
  }
  for (const list of byClaim.values()) {
    list.sort((a, b) => Number(a.feature_order ?? 0) - Number(b.feature_order ?? 0));
  }
  if (!byClaim.has(target)) return [];

  const parentMap = new Map();
  for (const [cNo, list] of byClaim.entries()) {
    const set = new Set();
    for (const feat of list) {
      for (const p of parseParentClaimNosRow(feat)) {
        if (p < cNo && byClaim.has(p)) set.add(p);
      }
    }
    parentMap.set(cNo, [...set].sort((a, b) => a - b));
  }

  const chains = [];
  const walk = (curr, suffix, visited) => {
    if (chains.length >= maxBranches) return;
    const parents = (parentMap.get(curr) ?? []).filter((p) => !visited.has(p));
    if (parents.length === 0) {
      chains.push([curr, ...suffix]);
      return;
    }
    for (const parent of parents) {
      if (chains.length >= maxBranches) break;
      const nextVisited = new Set(visited);
      nextVisited.add(parent);
      walk(parent, [curr, ...suffix], nextVisited);
    }
  };
  walk(target, [], new Set([target]));

  return chains.map((chain) => {
    const rootClaim = chain[0];
    const features = [];
    for (const cNo of chain) {
      for (const feat of byClaim.get(cNo) ?? []) {
        if (cNo !== rootClaim && String(feat.feature_id).endsWith(".0")) continue;
        features.push(feat);
      }
    }
    return {
      branch_path: chain,
      parent_claim_no: chain.length >= 2 ? chain.at(-2) : null,
      features,
    };
  });
}

/** Return required non-preamble features for set-cover checks, falling back to all if empty. */
export function resolveRequiredCoverFeatures(activeTargetFeatures = []) {
  const nonPreamble = activeTargetFeatures.filter((f) => !String(f?.feature_id).endsWith(".0"));
  return nonPreamble.length > 0 ? nonPreamble : [...activeTargetFeatures];
}
