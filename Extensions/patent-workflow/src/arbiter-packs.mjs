/**
 * Deterministic arbitration pack selection, neutral blind labeling,
 * full-text pnId resolution, and zero-spoiler `[NNNN]` paragraph recheck diffing.
 */
import { createHash } from "node:crypto";
import { expandParagraphRange } from "./citation-grounding.mjs";
import { canonicalizeDatabaseCode, getDatabasePolicy, isDisqualifiedAsPrimaryD1, isFullTextDatabase, WORKFLOW_CONFIG } from "./config.mjs";
import { plainRows } from "./db.mjs";
import { resolveDocKey } from "./doc-clusters.mjs";

const NEUTRAL_LABELS = Object.freeze(["DocA", "DocB", "DocC", "DocD"]);
const CHECKED_PARA_REF_RE = /\[(\d{4,5})\](?:\s*[-–~]\s*\[(\d{4,5})\])?|\[(\d{4,5})\s*[-–~]\s*(\d{4,5})\]|(?<!\d)(0\d{3,4})\s*[-–~]\s*(0\d{3,4})(?!\d)/g;

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

/** Deterministic SHA-256 digest of the active X/Y pool and pre-search CK scope. */
export function computeCandidatePoolDigest(xyDocs, preSearchCkIds) {
  const docTokens = [...(xyDocs ?? [])]
    .map((d) => ({
      k: String(d.doc_key),
      v: String(d.verdict_type ?? ""),
      f: [...new Set((d.disclosed_feature_ids ?? []).map(String))].sort(),
      p: `${d.field_proximity || "unknown"}:${d.problem_alignment || "unknown"}:${d.d1_fitness || "unknown"}`,
    }))
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  const ckTokens = [...(preSearchCkIds ?? [])].map(String).sort();
  return createHash("sha256")
    .update(JSON.stringify({ docs: docTokens, ck: ckTokens }), "utf8")
    .digest("hex")
    .slice(0, 16);
}

/**
 * Pick the richest `raw_pn_id` for `fusion_full_text({ pnId })` by filtering
 * out databases in `unavailable_databases_json` (unless every hit failed),
 * prioritizing `doc.evaluated_database` when it is a full-text database, then
 * falling back to `fullTextPriority` (`CNTXT` < `ENTXTC` < `ENTXT`).
 */
export function resolveBestFullTextPnId(db, caseId, claimNo, doc) {
  const unavailableSet = new Set(
    (Array.isArray(doc?.unavailable_databases)
      ? doc.unavailable_databases
      : parseJsonArray(doc?.unavailable_databases_json))
      .map((d) => canonicalizeDatabaseCode(d))
      .filter(Boolean),
  );
  const evaluatedDb = canonicalizeDatabaseCode(doc?.evaluated_database);
  const preferEvaluatedDb = Boolean(evaluatedDb && isFullTextDatabase(evaluatedDb));

  const hits = plainRows(
    db.prepare(`
      SELECT database, raw_pn_id FROM document_library_hits
      WHERE case_id = ? AND claim_no = ? AND doc_key = ? AND raw_pn_id != ''
    `).all(caseId, claimNo, doc.doc_key),
  );
  const allFullTextHits = hits.filter(
    (h) => isFullTextDatabase(h.database) && String(h.raw_pn_id ?? "").trim(),
  );
  const availableFullTextHits = unavailableSet.size > 0
    ? allFullTextHits.filter((h) => !unavailableSet.has(canonicalizeDatabaseCode(h.database)))
    : allFullTextHits;
  const candidateHits = availableFullTextHits.length > 0 ? availableFullTextHits : allFullTextHits;
  const fullTextHits = [...candidateHits].sort((a, b) => {
    if (preferEvaluatedDb) {
      const aEval = canonicalizeDatabaseCode(a.database) === evaluatedDb ? 0 : 1;
      const bEval = canonicalizeDatabaseCode(b.database) === evaluatedDb ? 0 : 1;
      if (aEval !== bEval) return aEval - bEval;
    }
    const pa = getDatabasePolicy(a.database)?.fullTextPriority ?? 99;
    const pb = getDatabasePolicy(b.database)?.fullTextPriority ?? 99;
    if (pa !== pb) return pa - pb;
    return String(a.raw_pn_id).localeCompare(String(b.raw_pn_id));
  });
  if (fullTextHits.length > 0) return String(fullTextHits[0].raw_pn_id).trim();
  if (String(doc.raw_pn_id ?? "").trim()) return String(doc.raw_pn_id).trim();
  return String(doc.primary_pn ?? doc.doc_key).trim();
}

/**
 * Assign neutral blind labels (`DocA`, `DocB`, `DocC`) sorted by `doc_key` so
 * ordering never leaks which candidate Set-Cover ranked as D1 vs D2/D3.
 */
export function assignNeutralLabels(docKeys) {
  const sorted = [...new Set(docKeys.map(String))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted.map((docKey, idx) => ({
    label: NEUTRAL_LABELS[idx] ?? `Doc${idx + 1}`,
    doc_key: docKey,
  }));
}

function getFieldProximity(entry) {
  return entry?.doc_profile?.field_proximity ?? entry?.field_proximity ?? "unknown";
}

function getD1Fitness(entry) {
  return entry?.doc_profile?.d1_fitness ?? entry?.d1_fitness ?? "unknown";
}

function isSameOrAdjacentField(entry) {
  const fp = getFieldProximity(entry);
  return fp === "same" || fp === "adjacent";
}

function isEntryDisqualifiedAsD1(entry) {
  return isDisqualifiedAsPrimaryD1({ field_proximity: getFieldProximity(entry), d1_fitness: getD1Fitness(entry) });
}

function buildDocEvidenceStats(xDocuments, d1Combinations) {
  const stats = new Map();
  const record = (entry) => {
    if (!entry?.doc_key) return;
    if (typeof entry.explicit_count !== "number" && typeof entry.substantive_count !== "number") return;
    const key = String(entry.doc_key);
    const exp = Number(entry.explicit_count ?? 0);
    const sub = Number(entry.substantive_count ?? 0);
    const prev = stats.get(key);
    if (!prev || exp > prev.explicit_count || (exp === prev.explicit_count && sub < prev.substantive_count)) {
      stats.set(key, { explicit_count: exp, substantive_count: sub });
    }
  };
  for (const d of xDocuments ?? []) record(d);
  for (const pkg of d1Combinations ?? []) {
    record(pkg.d1);
    for (const alt of pkg.d1?.same_coverage_alternative_details ?? []) record(alt);
    for (const supp of pkg.supplemental_docs ?? []) {
      record(supp);
      for (const alt of supp.same_coverage_alternative_details ?? []) record(alt);
    }
  }
  return stats;
}

function sumEvidenceCounts(keys, statsMap) {
  let explicitSum = 0;
  let substantiveSum = 0;
  for (const k of keys ?? []) {
    const s = statsMap.get(String(k));
    if (!s) continue;
    explicitSum += s.explicit_count;
    substantiveSum += s.substantive_count;
  }
  return { explicitSum, substantiveSum };
}

function isSubstantiveHeavyKeys(keys, statsMap) {
  const { explicitSum, substantiveSum } = sumEvidenceCounts(keys, statsMap);
  return substantiveSum > explicitSum || explicitSum === 0;
}

function pickExplicitEvidenceCandidate({ d1Combinations, seenSignatures, xVerifyKeys, maxDocsPerPack, statsMap, maxExistingYExplicit }) {
  const candidates = [];
  const considered = new Set();
  const consider = (keys, anchorEntry) => {
    const unique = [...new Set((keys ?? []).map(String).filter(Boolean))];
    if (unique.length < 2 || unique.length > maxDocsPerPack) return;
    if (unique.some((k) => xVerifyKeys.has(k))) return;
    if (isEntryDisqualifiedAsD1(anchorEntry) || !isSameOrAdjacentField(anchorEntry)) return;
    const sig = [...unique].sort().join("|");
    if (seenSignatures.has(sig) || considered.has(sig)) return;
    considered.add(sig);
    const { explicitSum, substantiveSum } = sumEvidenceCounts(unique, statsMap);
    const heavy = substantiveSum > explicitSum || explicitSum === 0;
    if (heavy && explicitSum <= maxExistingYExplicit) return;
    candidates.push({ keys: unique, sig, explicitSum, substantiveSum, heavy });
  };
  for (const pkg of d1Combinations ?? []) {
    const suppKeys = (pkg.supplemental_docs ?? []).map((s) => s.doc_key);
    if (1 + suppKeys.length > maxDocsPerPack) continue;
    consider([pkg.d1.doc_key, ...suppKeys], pkg.d1);
    for (const alt of pkg.d1.same_coverage_alternative_details ?? []) {
      consider([alt.doc_key, ...suppKeys], alt);
    }
    for (let i = 0; i < (pkg.supplemental_docs ?? []).length; i += 1) {
      for (const alt of pkg.supplemental_docs[i].same_coverage_alternative_details ?? []) {
        if (isEntryDisqualifiedAsD1(alt)) continue;
        const swapped = [...suppKeys];
        swapped[i] = alt.doc_key;
        consider([pkg.d1.doc_key, ...swapped], pkg.d1);
      }
    }
  }
  candidates.sort((a, b) => {
    if (b.explicitSum !== a.explicitSum) return b.explicitSum - a.explicitSum;
    if (a.heavy !== b.heavy) return a.heavy ? 1 : -1;
    if (a.substantiveSum !== b.substantiveSum) return a.substantiveSum - b.substantiveSum;
    if (a.keys.length !== b.keys.length) return a.keys.length - b.keys.length;
    return a.sig < b.sig ? -1 : a.sig > b.sig ? 1 : 0;
  });
  return candidates[0] ?? null;
}

/**
 * Deterministically select up to `maxPacks` distinct candidate packs (`1..3`
 * documents each) for independent blind full-text arbitration:
 * 1) Top `X` candidate (`x_verify`) when enabled (catches false substantive/CK X).
 * 2) Top cohesive `D1 + D2 (+ D3)` combinations (`y_combo`, `total_docs <= 3`).
 * 3) Evidence-hardness diversity slot when existing `y_combo` pack(s) are substantive-heavy.
 * 4) Optional alternative unpacking from `same_coverage_alternative_details`.
 */
export function selectArbitrationPacks({
  xDocuments = [],
  excludedXDocKeys = new Set(),
  d1Combinations = [],
  yCombinations = [],
  maxPacks = WORKFLOW_CONFIG.arbitration.defaultMaxPacks,
  config = WORKFLOW_CONFIG,
}) {
  const arbCfg = config.arbitration;
  const effectiveMaxPacks = Math.min(
    arbCfg.maxPacksCap,
    Number.isSafeInteger(maxPacks) && maxPacks >= 1 ? maxPacks : arbCfg.defaultMaxPacks,
  );
  const maxDocsPerPack = arbCfg.maxDocsPerPack;
  const excludedXSet = excludedXDocKeys instanceof Set
    ? excludedXDocKeys
    : new Set([...(excludedXDocKeys ?? [])].map(String));
  const packs = [];
  const seenSignatures = new Set();

  const tryPush = (packType, docKeys) => {
    const unique = [...new Set((docKeys ?? []).map(String).filter(Boolean))];
    if (unique.length === 0 || unique.length > maxDocsPerPack) return false;
    if (packs.length >= effectiveMaxPacks) return false;
    const sig = [...unique].sort().join("|");
    if (seenSignatures.has(sig)) return false;
    seenSignatures.add(sig);
    packs.push({
      pack_rank: packs.length + 1,
      pack_type: packType,
      candidate_doc_keys: unique,
    });
    return true;
  };

  // 1. Verify top eligible single-document X candidate (defends against false substantive/CK X).
  const eligibleXDocs = xDocuments.filter((d) => !excludedXSet.has(String(d.doc_key)));
  const xVerifyKeys = new Set();
  if (arbCfg.includeTopXVerification && eligibleXDocs.length > 0) {
    if (tryPush("x_verify", [eligibleXDocs[0].doc_key])) {
      xVerifyKeys.add(String(eligibleXDocs[0].doc_key));
    }
  }

  // 2. Cohesive Y combinations from D1-anchored cross-library pool (k <= 3).
  // Cap x_verify to 1 slot so multiple false X docs cannot starve y_combo, and
  // defer packages containing an already-queued x_verify doc.
  const statsMap = buildDocEvidenceStats(xDocuments, d1Combinations);
  const tryReserveExplicitSlot = () => {
    if (!arbCfg.reserveExplicitEvidenceSlot || effectiveMaxPacks < 2) return;
    if (packs.length !== effectiveMaxPacks - 1) return;
    const existingY = packs.filter((p) => p.pack_type === "y_combo");
    if (existingY.length === 0 || !existingY.every((p) => isSubstantiveHeavyKeys(p.candidate_doc_keys, statsMap))) return;
    const maxExistingYExplicit = Math.max(...existingY.map((p) => sumEvidenceCounts(p.candidate_doc_keys, statsMap).explicitSum));
    const pick = pickExplicitEvidenceCandidate({
      d1Combinations, seenSignatures, xVerifyKeys, maxDocsPerPack, statsMap, maxExistingYExplicit,
    });
    if (pick) tryPush("y_combo", pick.keys);
  };
  const deferredXDependent = [];
  for (const pkg of d1Combinations) {
    if (packs.length >= effectiveMaxPacks) break;
    tryReserveExplicitSlot();
    if (packs.length >= effectiveMaxPacks) break;
    if (pkg.total_docs > maxDocsPerPack) continue;
    const keys = [pkg.d1.doc_key, ...(pkg.supplemental_docs ?? []).map((s) => s.doc_key)];
    if (keys.length === 1) {
      if (arbCfg.includeTopXVerification && xVerifyKeys.size < 1 && !excludedXSet.has(String(keys[0]))) {
        if (tryPush("x_verify", keys)) xVerifyKeys.add(String(keys[0]));
      }
      continue;
    }
    if (keys.some((k) => xVerifyKeys.has(String(k)))) {
      deferredXDependent.push(keys);
      continue;
    }
    tryPush("y_combo", keys);
  }
  tryReserveExplicitSlot();

  // 3. Fallback to optimal Y combinations when D1 packages didn't fill slots.
  for (const combo of yCombinations) {
    if (packs.length >= effectiveMaxPacks) break;
    if (!Array.isArray(combo.doc_keys) || combo.doc_keys.length < 2 || combo.doc_keys.length > maxDocsPerPack) continue;
    tryPush("y_combo", combo.doc_keys);
  }

  // 4. Alternative unpacking: surface distinct high-fitness same-coverage patent
  // ("咖啡杯" rescue) if slots remain.
  if (packs.length < effectiveMaxPacks && d1Combinations.length > 0) {
    const rank1 = d1Combinations.find((p) => !excludedXSet.has(String(p.d1.doc_key)) && (p.supplemental_docs?.length ?? 0) > 0)
      ?? d1Combinations[0];
    const suppKeys = (rank1.supplemental_docs ?? []).map((s) => s.doc_key);
    if (1 + suppKeys.length <= maxDocsPerPack) {
      for (const alt of rank1.d1.same_coverage_alternative_details ?? []) {
        if (packs.length >= effectiveMaxPacks) break;
        if (isDisqualifiedAsPrimaryD1(alt)) continue;
        if (suppKeys.length === 0 && (xVerifyKeys.size >= 1 || excludedXSet.has(String(alt.doc_key)))) continue;
        tryPush(suppKeys.length > 0 ? "y_combo" : "x_verify", [alt.doc_key, ...suppKeys]);
      }
      for (let i = 0; i < (rank1.supplemental_docs ?? []).length; i += 1) {
        if (packs.length >= effectiveMaxPacks) break;
        const supp = rank1.supplemental_docs[i];
        for (const alt of supp.same_coverage_alternative_details ?? []) {
          if (packs.length >= effectiveMaxPacks) break;
          if (isDisqualifiedAsPrimaryD1(alt)) continue;
          const swapped = [...suppKeys];
          swapped[i] = alt.doc_key;
          tryPush("y_combo", [rank1.d1.doc_key, ...swapped]);
        }
      }
    }
  }

  // 5. Fill remaining pack slots from deferred X-dependent combos unconditionally.
  for (const keys of deferredXDependent) {
    if (packs.length >= effectiveMaxPacks) break;
    tryPush("y_combo", keys);
  }
  if (packs.length === 0 && eligibleXDocs.length > 0) {
    tryPush("x_verify", [eligibleXDocs[0].doc_key]);
  }

  return packs;
}

/**
 * Zero-spoiler Phase-1 -> Phase-2 safety net for long patents:
 * Finds `[NNNN]` paragraph coordinates cited by earlier `patent-reader` rows when:
 * 1) The blind arbiter marked `(doc_key, feature_id)` as `not_disclosed` without
 *    already checking/rejecting reader-cited paragraphs; OR
 * 2) Multiple reader databases disagreed in `status` or cited paragraph sets for
 *    an active `(doc_key, feature_id)` and those paragraphs were not yet checked.
 *
 * STRICT INVARIANT: returns paragraph coordinates ONLY — never leaks earlier
 * reader status, database, summary, equivalence_note, or verdict!
 */
export function computeBlindRecheckPrompts({
  db,
  caseId,
  claimNo,
  candidateDocKeys,
  verifiedFeatures,
  activeFeatureIdSet,
  docDisplayPnMap,
}) {
  const canonicalKeys = [...new Set(candidateDocKeys.map((dk) => resolveDocKey(db, caseId, claimNo, String(dk))))].filter(Boolean);
  if (canonicalKeys.length === 0) return [];
  const keySet = new Set(canonicalKeys);
  const placeholders = canonicalKeys.map(() => "?").join(", ");
  const allReaderRows = plainRows(db.prepare(`
    SELECT doc_key, database, feature_id, status, paragraphs_json
    FROM feature_evaluations
    WHERE case_id = ? AND claim_no = ? AND doc_key IN (${placeholders})
  `).all(caseId, claimNo, ...canonicalKeys));
  if (allReaderRows.length === 0) return [];

  const buildCheckedMatcher = (checkedText) => {
    const text = String(checkedText ?? "");
    const checkedSet = new Set();
    if (text) {
      CHECKED_PARA_REF_RE.lastIndex = 0;
      let match;
      while ((match = CHECKED_PARA_REF_RE.exec(text)) !== null) {
        const start = match[1] ?? match[3] ?? match[5];
        const end = match[2] ?? match[4] ?? match[6];
        const ref = end !== undefined ? `[${start}]-[${end}]` : `[${start}]`;
        const { expanded } = expandParagraphRange(ref);
        for (const k of expanded) checkedSet.add(k);
      }
    }
    return (p) => {
      const { expanded, overflow } = expandParagraphRange(p);
      if (!overflow && expanded.length > 0 && expanded.every((k) => checkedSet.has(k))) {
        return true;
      }
      if (text.includes(p)) return true;
      const bare = String(p ?? "").replace(/[\[\]]/g, "");
      if (!bare) return false;
      return new RegExp(`(?<!\\d)${escapeRegExp(bare)}(?!\\d)`).test(text);
    };
  };

  const verifiedByPair = new Map();
  const disclosedFeatureIdsByArbiter = new Set();
  for (const row of verifiedFeatures ?? []) {
    const resolved = resolveDocKey(db, caseId, claimNo, String(row.doc_key));
    if (!keySet.has(resolved) || !activeFeatureIdSet.has(row.feature_id)) continue;
    verifiedByPair.set(`${resolved}|${row.feature_id}`, { ...row, doc_key: resolved });
    if (row.status === "disclosed" || row.status === "disclosed_ck") {
      disclosedFeatureIdsByArbiter.add(String(row.feature_id));
    }
  }

  const readerByPair = new Map();
  for (const row of allReaderRows) {
    if (!activeFeatureIdSet.has(row.feature_id)) continue;
    const pairKey = `${row.doc_key}|${row.feature_id}`;
    if (!readerByPair.has(pairKey)) readerByPair.set(pairKey, []);
    readerByPair.get(pairKey).push(row);
  }

  const promptMap = new Map();
  const addPromptParas = (docKey, featureId, paras) => {
    if (paras.length === 0) return;
    const pairKey = `${docKey}|${featureId}`;
    if (!promptMap.has(pairKey)) {
      promptMap.set(pairKey, {
        doc_key: docKey,
        display_pn: docDisplayPnMap.get(docKey) ?? docKey,
        feature_id: featureId,
        paras: new Set(),
      });
    }
    const target = promptMap.get(pairKey).paras;
    for (const p of paras) target.add(p);
  };

  // Pass 1: any reader `disclosed`/`disclosed_ck` vs omitted (unclosed feature) or arbiter `not_disclosed`.
  for (const [pairKey, allRows] of readerByPair.entries()) {
    const rows = allRows.filter((r) => r.status === "disclosed" || r.status === "disclosed_ck");
    if (rows.length === 0) continue;
    const arbRow = verifiedByPair.get(pairKey);
    if (arbRow) {
      if (arbRow.status !== "not_disclosed") continue;
    } else if (disclosedFeatureIdsByArbiter.has(String(rows[0].feature_id))) {
      continue;
    }
    const candidateParas = [...new Set(rows.flatMap((r) => parseJsonArray(r.paragraphs_json)).map(String).filter(Boolean))];
    if (candidateParas.length === 0) continue;
    const checkedText = arbRow
      ? [...(arbRow.paragraphs ?? []), arbRow.rejection_note || "", arbRow.evidence_quote_summary || ""].join(" ")
      : "";
    const isChecked = buildCheckedMatcher(checkedText);
    addPromptParas(rows[0].doc_key, rows[0].feature_id, candidateParas.filter((p) => !isChecked(p)));
  }

  // Pass 2: cross-DB disagreement in status or cited paragraph signatures.
  for (const [pairKey, rows] of readerByPair.entries()) {
    const distinctDbs = new Set(rows.map((r) => String(r.database ?? "")));
    if (distinctDbs.size < 2) continue;
    const statusSet = new Set(rows.map((r) => String(r.status ?? "")));
    const paraSigSet = new Set(
      rows.map((r) => [...new Set(parseJsonArray(r.paragraphs_json).map(String).filter(Boolean))].sort().join(",")),
    );
    if (statusSet.size <= 1 && paraSigSet.size <= 1) continue;
    const candidateParas = [...new Set(rows.flatMap((r) => parseJsonArray(r.paragraphs_json)).map(String).filter(Boolean))];
    if (candidateParas.length === 0) continue;
    const arbRow = verifiedByPair.get(pairKey);
    const checkedText = arbRow
      ? [...(arbRow.paragraphs ?? []), arbRow.rejection_note || "", arbRow.evidence_quote_summary || ""].join(" ")
      : "";
    const isChecked = buildCheckedMatcher(checkedText);
    addPromptParas(rows[0].doc_key, rows[0].feature_id, candidateParas.filter((p) => !isChecked(p)));
  }

  return [...promptMap.values()].map(({ doc_key, display_pn, feature_id, paras }) => ({
    doc_key,
    display_pn,
    feature_id,
    check_paragraphs: [...paras],
  }));
}
