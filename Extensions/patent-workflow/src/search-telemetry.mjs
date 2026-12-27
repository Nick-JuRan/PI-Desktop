/**
 * Pure search telemetry helpers: knowledge utilization tracking, per-round
 * novelty / overlap calculation, and actionable query-adjustment diagnostics.
 */
import { WORKFLOW_CONFIG } from "./config.mjs";
import { plainRows } from "./db.mjs";

const NEWLY_TRIAGED_ACTIONS = new Set(["claimed", "evaluated", "irrelevant", "unavailable"]);
const SKIPPED_SEEN_ACTIONS = new Set([
  "reused_evaluated",
  "reused_irrelevant",
  "reused_unavailable",
  "skipped_locked",
]);

const TRAILING_PD_RE = /\s+AND\s+PD\s*(?:<=|>=|<|>|=)\s*(?:"[^"]*"|\S+)\s*$/i;
const TIGHT_PROX_RE = /(?:(?:^|[\s(])[1-3]|=[1-3])[DW](?=$|[\s)])/i;
const NARROW_FIELD_RE = /\/(?:TI|AB|CLMS)(?=$|[\s),])/i;
const BROAD_FIELD_RE = /\/(?:BA|BI)(?=$|[\s),])/i;
const CLASS_HIGH_LOW_SAME_RE = /\/(?:HIGH|LOW|SAME)(?=$|[\s),])/i;
const DOC_NOT_RE = /(?:^|[\s(])NOT(?=$|[\s(])/i;

function normalizeCodeToken(code) {
  return String(code ?? "").toUpperCase().replace(/[\s/]+/g, "");
}

function collectElementCodes(element) {
  const codes = new Set();
  for (const entries of [element?.ipc, element?.cpc]) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry?.leaf_code) codes.add(normalizeCodeToken(entry.leaf_code));
      if (Array.isArray(entry?.path)) {
        for (const node of entry.path) {
          if (node?.code) codes.add(normalizeCodeToken(node.code));
        }
      }
    }
  }
  codes.delete("");
  return [...codes];
}

function collectElementTerms(element, isChineseDb) {
  const terms = new Set();
  const primary = isChineseDb ? element?.keywords_zh : element?.keywords_en;
  if (Array.isArray(primary)) {
    for (const term of primary) {
      const clean = String(term ?? "").trim().toLowerCase();
      if (clean) terms.add(clean);
    }
  }
  if (Array.isArray(element?.keyword_units)) {
    for (const unit of element.keyword_units) {
      const unitTerms = isChineseDb ? unit?.zh : unit?.en;
      if (!Array.isArray(unitTerms)) continue;
      for (const term of unitTerms) {
        const clean = String(term ?? "").trim().toLowerCase();
        if (clean) terms.add(clean);
      }
    }
  }
  return [...terms];
}

function compoundUsed(spec, combinedLower) {
  if (!spec || typeof spec !== "object") return false;
  const candidates = [];
  if (typeof spec.fused === "string" && spec.fused.trim()) candidates.push(spec.fused.trim().toLowerCase());
  if (typeof spec.hyphenated === "string" && spec.hyphenated.trim()) candidates.push(spec.hyphenated.trim().toLowerCase());
  if (Array.isArray(spec.parts)) {
    const parts = spec.parts.map((p) => String(p ?? "").trim().toLowerCase()).filter(Boolean);
    if (parts.length >= 2) {
      candidates.push(parts.join(""));
      candidates.push(parts.join("-"));
    }
  }
  return candidates.some((c) => c && combinedLower.includes(c));
}

function formatCompoundLabel(spec) {
  if (!spec || typeof spec !== "object") return "";
  if (spec.fused) return String(spec.fused);
  if (spec.hyphenated) return String(spec.hyphenated);
  if (Array.isArray(spec.parts)) return spec.parts.join("-");
  return "";
}

/** Compute which search elements and dual-track search patterns were used across executed rounds. */
export function computeKnowledgeUtilization({ elements = [], rounds = [], isChineseDb = true } = {}) {
  const combinedRaw = rounds.map((r) => String(r?.query ?? "")).join(" \n ");
  const combinedLower = combinedRaw.toLowerCase();
  const combinedCodes = normalizeCodeToken(combinedRaw);

  const usedElementNos = [];
  const unusedElements = [];
  const unusedSearchPatterns = [];

  for (const el of elements) {
    const elementNo = Number(el?.element_no);
    const codes = collectElementCodes(el);
    const terms = collectElementTerms(el, isChineseDb);
    const usedByCode = codes.some((c) => c && combinedCodes.includes(c));
    const usedByTerm = terms.some((t) => t && combinedLower.includes(t));
    let usedByPattern = false;

    const patternGroups = Array.isArray(el?.search_patterns) ? el.search_patterns : [];
    for (const group of patternGroups) {
      const unitLabel = String(group?.label ?? "");
      const langPatterns = isChineseDb ? group?.zh_patterns : group?.en_patterns;
      if (Array.isArray(langPatterns)) {
        for (const rawPattern of langPatterns) {
          const pattern = String(rawPattern ?? "").trim();
          if (!pattern) continue;
          if (combinedLower.includes(pattern.toLowerCase())) {
            usedByPattern = true;
          } else {
            unusedSearchPatterns.push({ element_no: elementNo, unit_label: unitLabel, pattern });
          }
        }
      }
      if (!isChineseDb && Array.isArray(group?.compounds)) {
        for (const spec of group.compounds) {
          if (compoundUsed(spec, combinedLower)) {
            usedByPattern = true;
          } else {
            const label = formatCompoundLabel(spec);
            if (label) {
              unusedSearchPatterns.push({ element_no: elementNo, unit_label: unitLabel, pattern: label });
            }
          }
        }
      }
    }

    if (usedByCode || usedByTerm || usedByPattern) {
      usedElementNos.push(elementNo);
    } else {
      unusedElements.push({
        element_no: elementNo,
        name: String(el?.name ?? ""),
        priority: String(el?.priority ?? "core"),
      });
    }
  }

  const coverageRatio = elements.length === 0
    ? 1
    : Number((usedElementNos.length / elements.length).toFixed(4));

  return {
    used_element_nos: usedElementNos,
    unused_elements: unusedElements,
    unused_search_patterns: unusedSearchPatterns,
    element_coverage_ratio: coverageRatio,
  };
}

/** Measure newly triaged vs previously seen documents for a single search round. */
export function computeRoundNovelty(
  db,
  { caseId, claimNo, database, round, config = WORKFLOW_CONFIG },
) {
  const rows = plainRows(
    db.prepare(`
      SELECT doc_key, action
      FROM document_library_hits
      WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?
    `).all(caseId, claimNo, database, round),
  );

  const newlySet = new Set();
  const seenCandidates = new Set();
  for (const row of rows) {
    const key = String(row.doc_key);
    const action = String(row.action ?? "");
    if (NEWLY_TRIAGED_ACTIONS.has(action)) newlySet.add(key);
    else if (SKIPPED_SEEN_ACTIONS.has(action)) seenCandidates.add(key);
  }
  let skippedSeen = 0;
  for (const key of seenCandidates) {
    if (!newlySet.has(key)) skippedSeen += 1;
  }

  const newlyTriaged = newlySet.size;
  const totalTriaged = newlyTriaged + skippedSeen;
  const noveltyRatio = totalTriaged > 0 ? Number((newlyTriaged / totalTriaged).toFixed(4)) : null;
  const highOverlapWarning = totalTriaged >= config.shardingAndStop.minSampleForOverlapWarning
    && noveltyRatio !== null
    && noveltyRatio < config.shardingAndStop.lowNoveltyThreshold;

  return {
    newly_triaged: newlyTriaged,
    skipped_seen: skippedSeen,
    total_triaged: totalTriaged,
    novelty_ratio: noveltyRatio,
    high_overlap_warning: highOverlapWarning,
  };
}

function splitTopLevelAndBlocks(queryText) {
  let stripped = String(queryText ?? "").trim();
  while (TRAILING_PD_RE.test(stripped)) {
    stripped = stripped.replace(TRAILING_PD_RE, "").trim();
  }
  if (!stripped) return [];

  const blocks = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  const upper = stripped.toUpperCase();

  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (depth === 0 && upper.startsWith("AND", i)) {
      const prev = i === 0 ? " " : stripped[i - 1];
      const next = i + 3 >= stripped.length ? " " : stripped[i + 3];
      if (/[\s)]/.test(prev) && /[\s(]/.test(next)) {
        const part = stripped.slice(start, i).trim();
        if (part) blocks.push(part);
        i += 2;
        start = i + 1;
      }
    }
  }
  const tail = stripped.slice(start).trim();
  if (tail) blocks.push(tail);
  return blocks;
}

/** Produce deterministic query-refinement prescriptions for zero-hit or over-broad queries. */
export function diagnoseQueryAdjustment({
  query = "",
  totalHits = 0,
  isChineseDb = true,
  config = WORKFLOW_CONFIG,
} = {}) {
  const maxRetained = config.shardingAndStop.maxRetainedHits;
  if (totalHits > 0 && totalHits < maxRetained) {
    return null;
  }

  const blocks = splitTopLevelAndBlocks(query);
  const andBlockCount = blocks.length;
  const unquoted = String(query ?? "").replace(/"[^"]*"/g, " ");
  const prescriptions = [];

  if (totalHits === 0) {
    if (TIGHT_PROX_RE.test(unquoted)) {
      prescriptions.push("Relax tight proximity (=1W/2W/3D) to wider nD, S, or P.");
    }
    if (andBlockCount >= 4) {
      prescriptions.push(`Drop or combine one of the ${andBlockCount} top-level AND blocks to recover recall.`);
    }
    if (DOC_NOT_RE.test(unquoted)) {
      prescriptions.push("Replace document-level NOT with local exclusion (NOTS/NOTP) to avoid dropping valid disclosures.");
    }
    if (NARROW_FIELD_RE.test(unquoted)) {
      prescriptions.push(
        isChineseDb
          ? "Expand narrow field scope (/TI, /AB, /CLMS) to /BA."
          : "Expand narrow field scope (/TI, /AB, /CLMS) to /BA or /BI.",
      );
    }
    if (!CLASS_HIGH_LOW_SAME_RE.test(unquoted) && /\/(?:IPC|CPC|IC)\b|\b[A-H]\d{2}[A-Z]\d+/i.test(unquoted)) {
      prescriptions.push("Widen classification scope with /HIGH or /SAME if subgroup is too narrow.");
    }
    if (prescriptions.length === 0) {
      prescriptions.push("Verify synonym coverage, wildcard stems, or remove overly restrictive terms/filters.");
    }
    return { trigger: "zero_hits", and_block_count: andBlockCount, prescriptions };
  }

  if (BROAD_FIELD_RE.test(unquoted)) {
    prescriptions.push("Narrow broad field scope (/BA or /BI) to /CLMS, /AB, or /TI.");
  }
  if (/\/(?:LOW|HIGH)(?=$|[\s),])/i.test(unquoted)) {
    prescriptions.push("Remove /LOW or /HIGH class expansion to restrict to exact subgroup codes.");
  }
  if (andBlockCount < 4) {
    prescriptions.push("Add a residual distinguishing AND block to narrow the hit set.");
  }
  if (!TIGHT_PROX_RE.test(unquoted)) {
    prescriptions.push("Tighten loose proximity operators (e.g., S/P -> nD/nW) between co-occurring terms.");
  }
  if (!/(?:NOTS|NOTP|NOTF)\b/i.test(unquoted)) {
    prescriptions.push("Add a targeted local exclusion (NOTS/NOTP) for dominant off-topic meanings.");
  }
  return { trigger: "high_hits", and_block_count: andBlockCount, prescriptions };
}
