/**
 * Read-only citation grounding verifier backed by the shared
 * `fusion-search` full-text grounding SQLite cache (`fulltext_grounding`).
 *
 * Detects fabricated paragraph numbers, heading-only citations, unverified
 * verbatim quotes, unfetched documents when a live batch cache is active, and
 * cross-document citation transpositions across sibling documents.
 */
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TERM_LEXICON, WORKFLOW_CONFIG } from "./config.mjs";
import { normalizeParagraphRef } from "./disclosure-policy.mjs";
import { normalizePublicationMembers } from "./normalize.mjs";

const GROUNDING_DIR_NAME = "pi-patent-fulltext-grounding-v1";
const GROUNDING_DB_FILE = "grounding.sqlite";
const HAN_RUN_RE = /\p{Script=Han}+/gu;
const ASCII_TOKEN_RE = /[a-z0-9]+/g;
const COMPACT_STRIP_RE = /[\p{P}\p{S}\s‘’“”′″]+/gu;

/** Resolve the filesystem path to the shared `grounding.sqlite` cache. */
export function resolveGroundingDbPath() {
  const dir = process.env.PI_PATENT_GROUNDING_DIR?.trim() || join(tmpdir(), GROUNDING_DIR_NAME);
  return join(dir, GROUNDING_DB_FILE);
}

/**
 * Default lazy read-only SQLite grounding store.
 * Opens `{ readOnly: true }` per lookup and closes in `finally` to avoid stale
 * snapshots or Windows file locks while `fusion-search` writes concurrently.
 */
export const defaultGroundingStore = {
  getByMembers(members) {
    if (!Array.isArray(members) || members.length === 0) return null;
    const dbPath = resolveGroundingDbPath();
    if (!existsSync(dbPath)) return null;
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 3000;");
      const placeholders = members.map(() => "?").join(", ");
      const row = db.prepare(`
        SELECT pn_id, title, max_paragraph, heading_paragraphs_json, paragraphs_json
        FROM fulltext_grounding
        WHERE member IN (${placeholders})
        ORDER BY fetched_at DESC
        LIMIT 1
      `).get(...members);
      if (!row) return null;
      return {
        pn_id: String(row.pn_id ?? ""),
        title: String(row.title ?? ""),
        max_paragraph: Number(row.max_paragraph ?? 0),
        heading_paragraphs: JSON.parse(row.heading_paragraphs_json || "[]"),
        paragraphs: JSON.parse(row.paragraphs_json || "{}"),
      };
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // Best-effort close on read-only handle.
      }
    }
  },
};

function collectMemberCandidates(memberCandidates) {
  const list = Array.isArray(memberCandidates) ? memberCandidates : [memberCandidates];
  const seen = new Set();
  const members = [];
  for (const raw of list) {
    for (const member of normalizePublicationMembers(raw)) {
      if (!seen.has(member)) {
        seen.add(member);
        members.push(member);
      }
    }
  }
  return members;
}

function normalizeGroundedRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const headingSet = raw.heading_paragraphs instanceof Set
    ? new Set([...raw.heading_paragraphs].map((p) => String(p).trim()).filter(Boolean))
    : new Set(
      Array.isArray(raw.heading_paragraphs)
        ? raw.heading_paragraphs.map((p) => String(p).trim()).filter(Boolean)
        : [],
    );
  const paragraphMap = new Map();
  if (raw.paragraphs instanceof Map) {
    for (const [k, v] of raw.paragraphs.entries()) {
      paragraphMap.set(String(k).trim(), String(v ?? ""));
    }
  } else if (raw.paragraphs && typeof raw.paragraphs === "object") {
    for (const [k, v] of Object.entries(raw.paragraphs)) {
      paragraphMap.set(String(k).trim(), String(v ?? ""));
    }
  }
  return {
    pn_id: String(raw.pn_id ?? ""),
    title: String(raw.title ?? ""),
    max_paragraph: Number(raw.max_paragraph ?? 0),
    heading_paragraphs: headingSet,
    paragraphs: paragraphMap,
  };
}

/** Look up a cached grounded full-text record by publication member candidates. */
export function lookupGroundedDoc(memberCandidates, { groundingStore = defaultGroundingStore } = {}) {
  if (!groundingStore || typeof groundingStore.getByMembers !== "function") return null;
  const members = collectMemberCandidates(memberCandidates);
  if (members.length === 0) return null;
  let raw = null;
  try {
    raw = groundingStore.getByMembers(members);
  } catch {
    return null;
  }
  return normalizeGroundedRecord(raw);
}

function formatParagraphNumber(num) {
  return num <= 9999 ? String(num).padStart(4, "0") : String(num);
}

/** Expand `[0012]` or `[0011]-[0013]` into padded paragraph keys with overflow protection. */
export function expandParagraphRange(normRef, { maxExpand = 50 } = {}) {
  const normalized = normalizeParagraphRef(normRef);
  if (!normalized) return { expanded: [], overflow: false };
  const match = /^\[(\d+)\](?:-\[(\d+)\])?$/.exec(normalized);
  if (!match) return { expanded: [], overflow: false };
  const start = Number(match[1]);
  const end = match[2] !== undefined ? Number(match[2]) : start;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
    return { expanded: [], overflow: false };
  }
  if (end - start + 1 > maxExpand) {
    return { expanded: [], overflow: true };
  }
  const expanded = [];
  for (let n = start; n <= end; n += 1) {
    expanded.push(formatParagraphNumber(n));
  }
  return { expanded, overflow: false };
}

function normalizeForMatch(text) {
  return String(text ?? "").toLowerCase().replace(COMPACT_STRIP_RE, "");
}

function extractContentTokens(text, minEnLen) {
  const input = String(text ?? "").toLowerCase();
  const tokens = new Set();
  for (const match of input.matchAll(HAN_RUN_RE)) {
    const run = match[0];
    if (run.length === 1) continue;
    for (let i = 0; i <= run.length - 2; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!TERM_LEXICON.meaningStopWordsZh.has(bigram)) {
        tokens.add(bigram);
      }
    }
  }
  for (const match of input.matchAll(ASCII_TOKEN_RE)) {
    const tok = match[0];
    if (tok.length >= minEnLen && !TERM_LEXICON.meaningStopWordsEn.has(tok)) {
      tokens.add(tok);
    }
  }
  return tokens;
}

function countTokenOverlap(sourceTokens, targetTokens) {
  let hits = 0;
  for (const tok of sourceTokens) {
    if (targetTokens.has(tok)) hits += 1;
  }
  return hits;
}

function textMatchesQuote(candidateText, quote, { minQuoteMatchRatio, minEnLen }) {
  const normQuote = normalizeForMatch(quote);
  if (!normQuote) return true;
  const normCandidate = normalizeForMatch(candidateText);
  if (normCandidate.includes(normQuote)) return true;
  const quoteTokens = extractContentTokens(quote, minEnLen);
  if (quoteTokens.size === 0) return false;
  const candidateTokens = extractContentTokens(candidateText, minEnLen);
  return countTokenOverlap(quoteTokens, candidateTokens) / quoteTokens.size >= minQuoteMatchRatio;
}

function joinDocParagraphs(doc, paras) {
  const parts = [];
  for (const p of paras) {
    const body = doc.paragraphs.get(p);
    if (body) parts.push(body);
  }
  return parts.join(" ");
}

function joinAllDocParagraphs(doc) {
  return [...doc.paragraphs.values()].join(" ");
}

function siblingLabel(sib) {
  return sib.display_pn || sib.doc_key || sib.doc.pn_id || "sibling";
}

/**
 * Verify paragraph references, verbatim quotes, and cross-document consistency
 * for evaluated features against the shared full-text grounding cache.
 */
export function verifyGroundedCitations({
  docMembers,
  docLabel = "",
  entries = [],
  siblingDocs = [],
  groundingStore = defaultGroundingStore,
  config = WORKFLOW_CONFIG,
} = {}) {
  const cfg = config.citationGrounding;
  if (!cfg?.enabled) {
    return { checked: false, violations: [], warnings: [] };
  }
  const disclosedEntries = (entries ?? []).filter((e) => e?.status === "disclosed" || e?.status === "disclosed_ck");
  if (disclosedEntries.length === 0) {
    return { checked: false, violations: [], warnings: [] };
  }

  const thisDoc = lookupGroundedDoc(docMembers, { groundingStore });
  const resolvedSiblings = [];
  const seenSiblingPn = new Set();
  for (const sib of siblingDocs ?? []) {
    const sibDoc = lookupGroundedDoc(sib?.members, { groundingStore });
    if (!sibDoc) continue;
    if (thisDoc && sibDoc.pn_id && sibDoc.pn_id === thisDoc.pn_id) continue;
    const dedupeKey = sibDoc.pn_id || sib?.doc_key || "";
    if (dedupeKey && seenSiblingPn.has(dedupeKey)) continue;
    if (dedupeKey) seenSiblingPn.add(dedupeKey);
    resolvedSiblings.push({
      doc_key: String(sib?.doc_key ?? ""),
      display_pn: String(sib?.display_pn ?? ""),
      doc: sibDoc,
    });
  }

  if (!thisDoc) {
    if (resolvedSiblings.length > 0) {
      return {
        checked: true,
        violations: [{
          feature_id: "",
          rule: "FULL_TEXT_NOT_FETCHED",
          detail: `Full text for '${docLabel || "document"}' is not present in the live grounding cache while sibling document(s) are cached. Fetch full text before citing paragraphs.`,
        }],
        warnings: [],
      };
    }
    return { checked: false, violations: [], warnings: [] };
  }

  const violations = [];
  const warnings = [];
  const label = docLabel || thisDoc.pn_id || "document";
  const minEnLen = cfg.minSummaryTokenLengthEn;
  const minQuoteMatchRatio = cfg.minQuoteMatchRatio;
  const minCrossDocHits = cfg.minCrossDocHits;

  for (const entry of disclosedEntries) {
    const featureId = String(entry.feature_id ?? "");
    const rawParas = Array.isArray(entry.paragraphs) ? entry.paragraphs : [];
    const validParas = [];
    const allExpanded = [];
    const citedTextParts = [];

    for (const ref of rawParas) {
      const { expanded, overflow } = expandParagraphRange(ref);
      if (overflow) {
        violations.push({
          feature_id: featureId,
          rule: "PARAGRAPH_RANGE_TOO_WIDE",
          detail: `Citation range '${ref}' on ${label} feature ${featureId} exceeds maximum expandable range.`,
        });
        continue;
      }
      if (expanded.length === 0) continue;
      if (expanded.every((p) => thisDoc.heading_paragraphs.has(p))) {
        violations.push({
          feature_id: featureId,
          rule: "CITATION_POINTS_TO_HEADING",
          detail: `Citation '${ref}' on ${label} feature ${featureId} points only to section heading paragraph(s).`,
        });
      }
      for (const p of expanded) {
        allExpanded.push(p);
        if (thisDoc.paragraphs.has(p)) {
          validParas.push(p);
          citedTextParts.push(thisDoc.paragraphs.get(p));
        } else if (!thisDoc.heading_paragraphs.has(p)) {
          const sibMatch = resolvedSiblings.find((sib) => sib.doc.paragraphs.has(p));
          if (sibMatch) {
            violations.push({
              feature_id: featureId,
              rule: "CROSS_DOC_CITATION_MISMATCH",
              detail: `Paragraph [${p}] cited on ${label} feature ${featureId} does not exist in ${label}, but exists in sibling ${siblingLabel(sibMatch)}.`,
            });
          } else {
            violations.push({
              feature_id: featureId,
              rule: "PARAGRAPH_NOT_FOUND_IN_DOC",
              detail: `Paragraph [${p}] does not exist in ${label} (max paragraph: ${thisDoc.max_paragraph}).`,
            });
          }
        }
      }
    }

    const citedText = citedTextParts.join(" ");
    const quote = typeof entry.quote === "string" ? entry.quote.trim() : "";
    if (quote && validParas.length > 0) {
      const matchedHere = textMatchesQuote(citedText, quote, { minQuoteMatchRatio, minEnLen });
      if (!matchedHere) {
        const sibMatch = resolvedSiblings.find((sib) => {
          const sibCited = joinDocParagraphs(sib.doc, validParas);
          if (sibCited && textMatchesQuote(sibCited, quote, { minQuoteMatchRatio, minEnLen })) return true;
          return textMatchesQuote(joinAllDocParagraphs(sib.doc), quote, { minQuoteMatchRatio, minEnLen });
        });
        if (sibMatch) {
          violations.push({
            feature_id: featureId,
            rule: "CROSS_DOC_CITATION_MISMATCH",
            detail: `Quoted text for ${label} feature ${featureId} was not found in cited paragraphs of ${label}, but matches sibling ${siblingLabel(sibMatch)}.`,
          });
        } else {
          violations.push({
            feature_id: featureId,
            rule: "QUOTE_NOT_FOUND_IN_PARAGRAPH",
            detail: `Quoted text for ${label} feature ${featureId} does not match cited paragraph(s) [${validParas.join(", ")}] in ${label}.`,
          });
        }
      }
    }

    const summary = typeof entry.summary === "string" ? entry.summary.trim() : "";
    if (summary && validParas.length > 0) {
      const summaryTokens = extractContentTokens(summary, minEnLen);
      if (summaryTokens.size >= 3) {
        const citedTokens = extractContentTokens(citedText, minEnLen);
        if (countTokenOverlap(summaryTokens, citedTokens) === 0) {
          const sibMatch = resolvedSiblings.find((sib) => {
            const sibText = joinDocParagraphs(sib.doc, validParas);
            if (!sibText) return false;
            const sibTokens = extractContentTokens(sibText, minEnLen);
            return countTokenOverlap(summaryTokens, sibTokens) >= minCrossDocHits;
          });
          if (sibMatch) {
            violations.push({
              feature_id: featureId,
              rule: "CROSS_DOC_CITATION_MISMATCH",
              detail: `Summary for ${label} feature ${featureId} shares zero content tokens with ${label} at [${validParas.join(", ")}], but matches sibling ${siblingLabel(sibMatch)} at those paragraphs.`,
            });
          }
        }
      }
    }
  }

  return { checked: true, violations, warnings };
}
