/**
 * Deterministic arbitration pack selection, neutral blind labeling,
 * full-text pnId resolution, and zero-spoiler `[NNNN]` paragraph recheck diffing.
 */
import { createHash } from "node:crypto";
import { getDatabasePolicy, isDisqualifiedAsPrimaryD1, isFullTextDatabase, WORKFLOW_CONFIG } from "./config.mjs";
import { plainRows } from "./db.mjs";
import { resolveDocKey } from "./doc-clusters.mjs";

const NEUTRAL_LABELS = Object.freeze(["DocA", "DocB", "DocC", "DocD"]);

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
 * Pick the richest `raw_pn_id` for `fusion_full_text({ pnId })` by preferring
 * hits from `full_text` tier databases (`CNTXT` > `ENTXTC` > `ENTXT`).
 */
export function resolveBestFullTextPnId(db, caseId, claimNo, doc) {
  const hits = plainRows(
    db.prepare(`
      SELECT database, raw_pn_id FROM document_library_hits
      WHERE case_id = ? AND claim_no = ? AND doc_key = ? AND raw_pn_id != ''
    `).all(caseId, claimNo, doc.doc_key),
  );
  const fullTextHits = hits
    .filter((h) => isFullTextDatabase(h.database) && String(h.raw_pn_id ?? "").trim())
    .sort((a, b) => {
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

/**
 * Deterministically select up to `maxPacks` distinct candidate packs (`1..3`
 * documents each) for independent blind full-text arbitration:
 * 1) Top `X` candidate (`x_verify`) when enabled (catches false substantive/CK X).
 * 2) Top cohesive `D1 + D2 (+ D3)` combinations (`y_combo`, `total_docs <= 3`).
 * 3) Optional alternative unpacking from `same_coverage_alternative_details` when
 *    a distinct non-disqualified same/adjacent-field patent shares the Rank-1 slot.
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
  const deferredXDependent = [];
  for (const pkg of d1Combinations) {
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
 * Finds `[NNNN]` paragraph coordinates cited by earlier `patent-reader` rows
 * for `(doc_key, feature_id)` pairs that the blind arbiter marked `not_disclosed`
 * without already checking/rejecting those paragraph numbers.
 *
 * STRICT INVARIANT: returns paragraph coordinates ONLY — never leaks earlier
 * reader status, summary, equivalence_note, or verdict!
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
  const canonicalKeys = [...new Set(candidateDocKeys.map((dk) => resolveDocKey(db, caseId, claimNo, String(dk))))];
  const keySet = new Set(canonicalKeys);
  const notDisclosedPairs = [];
  for (const row of verifiedFeatures ?? []) {
    const resolved = resolveDocKey(db, caseId, claimNo, String(row.doc_key));
    if (!keySet.has(resolved)) continue;
    if (!activeFeatureIdSet.has(row.feature_id)) continue;
    if (row.status !== "not_disclosed") continue;
    notDisclosedPairs.push({ ...row, doc_key: resolved });
  }
  if (notDisclosedPairs.length === 0) return [];

  const selectReaderParas = db.prepare(`
    SELECT paragraphs_json FROM feature_evaluations
    WHERE case_id = ? AND claim_no = ? AND doc_key = ? AND feature_id = ?
      AND status IN ('disclosed', 'disclosed_ck')
  `);

  const prompts = [];
  for (const item of notDisclosedPairs) {
    const readerRows = plainRows(selectReaderParas.all(caseId, claimNo, item.doc_key, item.feature_id));
    if (readerRows.length === 0) continue;
    const candidateParas = [...new Set(readerRows.flatMap((r) => parseJsonArray(r.paragraphs_json)).map(String).filter(Boolean))];
    if (candidateParas.length === 0) continue;
    const noteText = `${item.rejection_note || ""} ${item.evidence_quote_summary || ""}`;
    const unchecked = candidateParas.filter((p) => {
      const bare = p.replace(/[\[\]]/g, "");
      if (noteText.includes(p)) return false;
      if (!bare) return true;
      const bareRe = new RegExp(`(?<!\\d)${escapeRegExp(bare)}(?!\\d)`);
      return !bareRe.test(noteText);
    });
    if (unchecked.length > 0) {
      prompts.push({
        doc_key: item.doc_key,
        display_pn: docDisplayPnMap.get(item.doc_key) ?? item.doc_key,
        feature_id: item.feature_id,
        check_paragraphs: unchecked,
      });
    }
  }
  return prompts;
}
