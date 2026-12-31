/**
 * Domain-universal, zero-dependency term-hygiene and semantic-overlap engine
 * for patent keyword curation and structured Boolean query compilation.
 *
 * All linguistic dictionaries and thresholds load declaratively from
 * `config/term-lexicon.json` and `config/workflow-policy.json` via `config.mjs`.
 */
import { TERM_LEXICON, WORKFLOW_CONFIG } from "./config.mjs";

const HAN_RE = /\p{Script=Han}/u;
const HAN_GLOBAL_RE = /\p{Script=Han}/gu;
const zhSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });

export const ULTRA_GENERIC_SINGLE_CHAR = TERM_LEXICON.ultraGenericSingleCharsZh;
export const UNCONSTRAINED_GENERIC_SINGLE_CHAR = TERM_LEXICON.unconstrainedGenericSingleCharsZh;
export const NON_EXEMPTABLE_SUFFIX_RE = TERM_LEXICON.nonExemptableSuffixReZh;
export const GENERIC_NON_ATOMIC_SUFFIX_RE = TERM_LEXICON.genericCompoundSuffixReZh;
export const CHINESE_LEXICALIZED_ATOMIC = TERM_LEXICON.lexicalizedAtomicTermsZh;

const ENGLISH_VALID_HYPHEN_EXACT = TERM_LEXICON.englishValidHyphenExact;
const ENGLISH_VALID_HYPHEN_PREFIX_RE = TERM_LEXICON.englishValidHyphenPrefixRe;
const ENGLISH_VALID_HYPHEN_MODIFIER_SUFFIXES = TERM_LEXICON.englishValidHyphenModifierSuffixes;
const ENGLISH_NON_EXEMPTABLE_SUFFIX_RE = TERM_LEXICON.englishNonExemptableSuffixRe;
const CHINESE_DB_HYPHEN_TECH_ALLOW = TERM_LEXICON.chineseDbHyphenTechAllowlist;
const PURE_ACRONYM_HYPHEN_RE = /^[A-Z0-9]{1,6}(?:-[A-Z0-9]{1,6})+$/;
const MEANING_STOP_ZH = TERM_LEXICON.meaningStopWordsZh;
const MEANING_STOP_EN = TERM_LEXICON.meaningStopWordsEn;

/**
 * Return true when an ASCII token with `+`/`?`/`#` wildcards represents a
 * technical acronym, protocol, standard, or model family permissible inside
 * Chinese databases (/BA, /TI, /AB, /CLMS) — e.g. `MOS+`, `5G+`, `H26#`,
 * `Wi-?Fi`, `Type-?C`, `YOLOv+`, `LiFePO+`, `5G-A+` — while blocking ordinary
 * lowercase/TitleCase words and malformed hyphens (`Pre-heat+`, `AB-+`, `A--B+`).
 */
export function isAllowedChineseDbAsciiWildcard(rawTerm) {
  const clean = stripOuterQuotes(rawTerm);
  if (!clean || clean.includes("*") || !/[+?#]/.test(clean)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9+?#\-]*$/.test(clean) || clean.includes("++")) return false;
  if (clean.includes("--") || clean.startsWith("-") || clean.endsWith("-")) return false;
  const minPrefix = WORKFLOW_CONFIG.queryCompiler.minAcronymWildcardPrefixLength;
  const stripped = clean.replace(/[+?#]/g, "");
  if (!stripped || stripped.startsWith("-") || stripped.endsWith("-") || stripped.includes("--")) return false;
  const concrete = stripped.replace(/-/g, "");
  if (concrete.length < minPrefix) return false;
  const beforePlus = clean.includes("+") ? clean.slice(0, clean.indexOf("+")).replace(/[?#\-]/g, "") : concrete;
  if (beforePlus.length < minPrefix) return false;
  if (stripped.includes("-")) {
    return CHINESE_DB_HYPHEN_TECH_ALLOW.has(stripped.toLowerCase()) || PURE_ACRONYM_HYPHEN_RE.test(stripped);
  }
  const upperCount = (concrete.match(/[A-Z]/g) ?? []).length;
  return /\d/.test(concrete) || upperCount >= 2;
}

/** Check whether a hyphenated ASCII token is allowed inside a Chinese database (/BA). */
export function isChineseDbTechHyphenToken(rawTerm) {
  const clean = stripOuterQuotes(rawTerm);
  const lower = clean.toLowerCase();
  if (!lower.includes("-")) return false;
  return CHINESE_DB_HYPHEN_TECH_ALLOW.has(lower) || PURE_ACRONYM_HYPHEN_RE.test(clean);
}

/** Check whether a hyphenated ASCII token is an allowed technical unit (rejecting non-exemptable noise suffixes). */
export function isValidEnglishHyphenToken(rawTerm) {
  const clean = stripOuterQuotes(rawTerm);
  const lower = clean.toLowerCase();
  if (!lower.includes("-") || ENGLISH_NON_EXEMPTABLE_SUFFIX_RE.test(lower)) return false;
  if (PURE_ACRONYM_HYPHEN_RE.test(clean)) return true;
  if (ENGLISH_VALID_HYPHEN_EXACT.has(lower)) return true;
  const parts = lower.split("-").filter(Boolean);
  if (parts.length === 3 && parts[1] === "to" && /^[a-z0-9]+$/.test(parts[0]) && /^[a-z0-9]+$/.test(parts[2])) {
    return true;
  }
  if (parts.length > 3) return false;
  if (parts.length === 2 && /^[a-z0-9]{2,}$/.test(parts[0]) && ENGLISH_VALID_HYPHEN_MODIFIER_SUFFIXES.has(parts[1])) {
    return true;
  }
  return ENGLISH_VALID_HYPHEN_PREFIX_RE.test(lower);
}

function stripOuterQuotes(raw) {
  const s = String(raw ?? "").trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countHanChars(text) {
  return (String(text).match(HAN_GLOBAL_RE) ?? []).length;
}

/** Segment Chinese text into word-like tokens using Node's built-in Intl.Segmenter. */
export function segmentChineseWords(text) {
  const out = [];
  for (const seg of zhSegmenter.segment(String(text ?? ""))) {
    if (seg.isWordLike) out.push(seg.segment);
  }
  return out;
}

/** Convert Fusion English wildcards (`+` -> `.*`, `?` -> `.?`, `#` -> `.`) to anchored RegExp. */
export function wildcardPatternToRegex(term) {
  let body = "";
  for (const ch of String(term)) {
    if (ch === "+") body += ".*";
    else if (ch === "?") body += ".?";
    else if (ch === "#") body += ".";
    else body += escapeRegExp(ch);
  }
  return new RegExp(`^${body}$`, "i");
}

/** Build a normalized lowercase map of term -> non-empty reason from exemption entries. */
export function buildExemptionMap(entries) {
  const map = new Map();
  if (!Array.isArray(entries)) return map;
  for (const entry of entries) {
    const term = stripOuterQuotes(entry?.term ?? "").toLowerCase();
    const reason = String(entry?.reason ?? "").trim();
    if (term && reason) map.set(term, reason);
  }
  return map;
}

/**
 * Check whether a single search term is atomic enough for exact-match patent retrieval.
 * Returns `{ ok: true, exempted? }` or `{ ok: false, rule, exemptable, suggested_split?, detail, hint }`.
 */
export function checkAtomicTerm(rawTerm, { lang = "auto", knownAtomicTerms = null, exemptionMap = null, inProximityPhrase = false } = {}) {
  const clean = stripOuterQuotes(rawTerm);
  if (!clean) return { ok: true };

  const hasHan = HAN_RE.test(clean);
  if (hasHan || (lang === "zh" && !/[a-zA-Z]/.test(clean))) {
    if (/\s/u.test(clean)) {
      return {
        ok: false,
        rule: "COMPOSITE_OR_DELIMITER",
        exemptable: false,
        detail: `Term '${clean}' contains internal whitespace.`,
        hint: "Remove spaces or split into separate units connected with nD/nW.",
      };
    }
    const hanLen = countHanChars(clean);
    if (hanLen === 1 && clean.length === 1) {
      if (ULTRA_GENERIC_SINGLE_CHAR.has(clean)) {
        return {
          ok: false,
          rule: "ULTRA_GENERIC_SINGLE_CHAR",
          exemptable: false,
          detail: `Single character '${clean}' is too generic for standalone patent retrieval.`,
          hint: "Replace with specific 2-character domain terms.",
        };
      }
      if (!inProximityPhrase && UNCONSTRAINED_GENERIC_SINGLE_CHAR.has(clean)) {
        return {
          ok: false,
          rule: "UNCONSTRAINED_GENERIC_SINGLE_CHAR",
          exemptable: false,
          detail: `Single character '${clean}' is too generic without an nD/nW/S proximity constraint.`,
          hint: "Replace with specific 2-character domain terms or bind it inside an nD/nW/S proximity phrase.",
        };
      }
    }
    if (clean.includes("++") || clean.includes("*")) {
      return {
        ok: false,
        rule: "FORBIDDEN_WILDCARD",
        exemptable: false,
        detail: `Chinese wildcard pattern '${clean}' contains invalid wildcard sequence.`,
        hint: "Use single '+', '?', or '#' wildcards only (never '*' or '++').",
      };
    }
    if (hanLen <= 2 || CHINESE_LEXICALIZED_ATOMIC.has(clean)) {
      if (/[+?#]/.test(clean) && hanLen < 2) {
        const asciiConcrete = clean.replace(/[+?#\-]/g, "").replace(HAN_GLOBAL_RE, "");
        const minAcronym = WORKFLOW_CONFIG.queryCompiler.minAcronymWildcardPrefixLength;
        const hasStrongAcronym = asciiConcrete.length >= minAcronym
          && (/\d/.test(asciiConcrete) || (asciiConcrete.match(/[A-Z]/g) ?? []).length >= 2);
        if (!hasStrongAcronym) {
          return {
            ok: false,
            rule: "OVERBROAD_WILDCARD_STEM",
            exemptable: false,
            detail: `Chinese wildcard pattern '${clean}' requires at least 2 concrete Han characters.`,
            hint: "Include at least 2 Han characters around '?', '#', or '+' (e.g. '图像?处理', '发光#极管', '第#阈值').",
          };
        }
      }
      return { ok: true };
    }

    // Handle Chinese single-concept wildcard patterns (e.g. 图像?处理, 发光#极管, 第#阈值, 传感?器)
    // before running Intl.Segmenter, which otherwise splits on '?', '#', or '+' and false-positives.
    if (/[+?#]/.test(clean)) {
      const strippedHan = clean.replace(/[+?#]/g, "");
      if (NON_EXEMPTABLE_SUFFIX_RE.test(strippedHan)) {
        return {
          ok: false,
          rule: "COMPOUND_TERM_DETECTED",
          exemptable: false,
          detail: `Chinese wildcard pattern '${clean}' ends with a non-exemptable generic result suffix.`,
          hint: "Remove generic result suffixes and split into atomic concepts.",
        };
      }
      if (CHINESE_LEXICALIZED_ATOMIC.has(strippedHan) || hanLen <= WORKFLOW_CONFIG.queryCompiler.maxChineseWildcardHanLength) {
        return { ok: true };
      }
      if (exemptionMap?.has(clean.toLowerCase())) {
        return { ok: true, exempted: true };
      }
      return {
        ok: false,
        rule: "COMPOUND_TERM_DETECTED",
        exemptable: true,
        detail: `Chinese wildcard pattern '${clean}' exceeds max concrete Han length (${WORKFLOW_CONFIG.queryCompiler.maxChineseWildcardHanLength}).`,
        hint: "Split into two shorter units connected with nD/nW.",
      };
    }

    const parts = segmentChineseWords(clean);
    const multiParts = parts.filter((p) => p.length >= 2);
    const hasGenericSuffix = hanLen >= 4 && GENERIC_NON_ATOMIC_SUFFIX_RE.test(clean);
    const hasStrictSuffix = hanLen >= 4 && NON_EXEMPTABLE_SUFFIX_RE.test(clean);

    let knownSplit = null;
    if (knownAtomicTerms && knownAtomicTerms.size > 0 && hanLen >= 4) {
      for (let i = 2; i <= clean.length - 2; i += 1) {
        const left = clean.slice(0, i);
        const right = clean.slice(i);
        if (left !== right && knownAtomicTerms.has(left) && knownAtomicTerms.has(right)) {
          knownSplit = [left, right];
          break;
        }
      }
    }

    const isCompound = multiParts.length >= 2
      || hasGenericSuffix
      || (hanLen >= 5 && parts.length >= 2)
      || Boolean(knownSplit);
    if (!isCompound) return { ok: true };

    const exemptable = !hasStrictSuffix;
    if (exemptable && exemptionMap?.has(clean.toLowerCase())) {
      return { ok: true, exempted: true };
    }
    const rawSplit = knownSplit
      ?? (multiParts.length >= 2 ? parts : [clean.slice(0, clean.length - 2), clean.slice(-2)]);
    const suggestedSplit = rawSplit.filter((p) => !(p.length === 1 && ULTRA_GENERIC_SINGLE_CHAR.has(p)));
    const splitHint = suggestedSplit.length >= 2 ? suggestedSplit.join(" 3D ") : clean;
    return {
      ok: false,
      rule: "COMPOUND_TERM_DETECTED",
      exemptable,
      suggested_split: suggestedSplit,
      detail: `'${clean}' is a non-atomic compound term${hasGenericSuffix ? " ending with a generic attribute/action suffix" : ""}.`,
      hint: `Split into minimal units linked with nD/nW (e.g. ${splitHint})${exemptable ? ", or provide an atomic_exemptions entry if it is a standard indivisible domain term" : ""}.`,
    };
  }

  // English / ASCII term check
  if (/\s/.test(clean)) {
    return {
      ok: false,
      rule: "COMPOUND_TERM_DETECTED",
      exemptable: false,
      suggested_split: clean.split(/\s+/).filter(Boolean),
      detail: `Multi-word English phrase '${clean}' is not atomic.`,
      hint: `Split into individual stemmed units connected with nD/nW (e.g. ${clean.split(/\s+/).join(" 3D ")}).`,
    };
  }
  if (clean.includes("-")) {
    if (clean.includes("++") || clean.includes("*")) {
      return {
        ok: false,
        rule: "FORBIDDEN_WILDCARD",
        exemptable: false,
        detail: `Hyphenated term '${clean}' contains invalid wildcard sequence.`,
        hint: "Use single '+', '?', or '#' wildcards only (never '*' or '++').",
      };
    }
    const lower = clean.toLowerCase();
    const strippedOriginal = clean.replace(/[+?#]/g, "");
    const strippedLower = lower.replace(/[+?#]/g, "");
    const hasStrictSuffix = ENGLISH_NON_EXEMPTABLE_SUFFIX_RE.test(lower)
      || ENGLISH_NON_EXEMPTABLE_SUFFIX_RE.test(strippedLower);
    if (
      !hasStrictSuffix
      && (
        isValidEnglishHyphenToken(clean)
        || (strippedOriginal !== clean && isValidEnglishHyphenToken(strippedOriginal))
        || (lang === "zh" && isAllowedChineseDbAsciiWildcard(clean))
      )
    ) {
      return { ok: true };
    }
    const exemptable = !hasStrictSuffix;
    if (exemptable && exemptionMap?.has(lower)) {
      return { ok: true, exempted: true };
    }
    const parts = clean.split("-").filter(Boolean);
    return {
      ok: false,
      rule: "COMPOUND_TERM_DETECTED",
      exemptable,
      suggested_split: parts,
      detail: `Hyphenated compound '${clean}' should be split into atomic units.`,
      hint: `Split into units linked with nD/nW (e.g. ${parts.join(" 3D ")})${exemptable ? ", or provide an atomic_exemptions entry if truly indivisible" : ""}.`,
    };
  }
  return { ok: true };
}

/**
 * Detect redundant/hierarchical subsumption inside one OR synonym group
 * (e.g. `激光 OR 光`, `雷达 OR 激光雷达`, `vibrat+ OR vibration`).
 */
export function findOrSubsumptions(rawTerms, { isChinese = false } = {}) {
  const cleanTerms = [];
  const seen = new Set();
  for (const raw of rawTerms ?? []) {
    const t = stripOuterQuotes(raw);
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleanTerms.push(t);
  }

  const hits = [];
  for (let i = 0; i < cleanTerms.length; i += 1) {
    for (let j = 0; j < cleanTerms.length; j += 1) {
      if (i === j) continue;
      const a = cleanTerms[i];
      const b = cleanTerms[j];
      const bothHan = HAN_RE.test(a) && HAN_RE.test(b);
      if (bothHan) {
        if (b.includes(a)) {
          hits.push({
            kind: "han_substring",
            broader: a,
            narrower: b,
            reason: `'${a}' is a substring of '${b}', so '${b}' is completely absorbed (or '${a}' is overly broad).`,
          });
        }
        continue;
      }
      if (isChinese && (HAN_RE.test(a) || HAN_RE.test(b))) continue;
      if (/[+?#]/.test(a)) {
        if (/[+?#]/.test(b)) continue;
        const re = wildcardPatternToRegex(a);
        if (re.test(b)) {
          hits.push({
            kind: "ascii_wildcard",
            broader: a,
            narrower: b,
            reason: `Wildcard stem '${a}' already matches '${b}'.`,
          });
        }
        continue;
      }
      if (a.length >= 2 && b.length > a.length && b.includes(" ")) {
        const wordRe = new RegExp(`(?:^|\\s)${escapeRegExp(a)}(?:$|\\s)`, "i");
        if (wordRe.test(b)) {
          hits.push({
            kind: "word_phrase",
            broader: a,
            narrower: b,
            reason: `'${a}' already matches '${b}' as a whole-word constituent.`,
          });
        }
      }
    }
  }
  return hits;
}

/**
 * Detect non-synonymous term pairs placed inside the same OR group that actually
 * appear adjacent to each other in the case corpus (meaning they should use nD/nW, not OR).
 */
export function findCooccurringPairs(rawTerms, corpusTexts, { isChinese = false, confirmedReason = "" } = {}) {
  if (String(confirmedReason ?? "").trim()) return [];
  if (!Array.isArray(corpusTexts) || corpusTexts.length === 0) return [];
  const lines = [];
  let totalChars = 0;
  for (const entry of corpusTexts) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    for (const part of entry.split(/[\r\n]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const remaining = 200_000 - totalChars;
      if (remaining <= 0) break;
      const sliced = trimmed.length > remaining ? trimmed.slice(0, remaining) : trimmed;
      lines.push(sliced);
      totalChars += sliced.length;
    }
    if (totalChars >= 200_000) break;
  }
  if (lines.length === 0) return [];
  const lowerLines = lines.map((line) => line.toLowerCase());

  const terms = [];
  const seen = new Set();
  for (const raw of rawTerms ?? []) {
    const t = stripOuterQuotes(raw);
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(t);
  }

  const hits = [];
  for (let i = 0; i < terms.length; i += 1) {
    for (let j = i + 1; j < terms.length; j += 1) {
      const a = terms[i];
      const b = terms[j];
      if (HAN_RE.test(a) && HAN_RE.test(b)) {
        if (a.includes(b) || b.includes(a)) continue;
        if (countHanChars(a) < 2 || countHanChars(b) < 2) continue;
        const ab = a + b;
        const ba = b + a;
        if (lines.some((line) => line.includes(ab))) {
          hits.push({ a, b, matched_compound: ab });
        } else if (lines.some((line) => line.includes(ba))) {
          hits.push({ a, b, matched_compound: ba });
        }
      } else if (!HAN_RE.test(a) && !HAN_RE.test(b)) {
        const stemA = a.replace(/[+?#]+$/g, "").toLowerCase();
        const stemB = b.replace(/[+?#]+$/g, "").toLowerCase();
        if (!/^[a-z]{3,}$/.test(stemA) || !/^[a-z]{3,}$/.test(stemB)) continue;
        const reAB = new RegExp(`\\b(${escapeRegExp(stemA)}[a-z]*[ \\t-]+${escapeRegExp(stemB)}[a-z]*)\\b`, "i");
        const reBA = new RegExp(`\\b(${escapeRegExp(stemB)}[a-z]*[ \\t-]+${escapeRegExp(stemA)}[a-z]*)\\b`, "i");
        for (const line of lowerLines) {
          const m = reAB.exec(line) || reBA.exec(line);
          if (m) {
            hits.push({ a, b, matched_compound: m[1] });
            break;
          }
        }
      }
    }
  }
  return hits;
}

/** Extract significant domain concept tokens from classification tree meanings. */
export function extractMeaningTokens(meaningTexts, { isChinese = true } = {}) {
  const tokens = new Set();
  for (const raw of meaningTexts ?? []) {
    const text = String(raw ?? "").trim();
    if (!text) continue;
    if (isChinese || HAN_RE.test(text)) {
      for (const word of segmentChineseWords(text)) {
        if (!HAN_RE.test(word)) continue;
        if (word.length < 2) continue;
        if (MEANING_STOP_ZH.has(word)) continue;
        tokens.add(word);
      }
    }
    const enWords = text.toLowerCase().match(/[a-z]{3,}/g) ?? [];
    for (const w of enWords) {
      if (MEANING_STOP_EN.has(w)) continue;
      tokens.add(w);
    }
  }
  return tokens;
}

const EN_INFLECTION_RE = /^(?:s|es|ed|ing|er|ers|or|ors|ly|al|ic|ion|ions|ive|ity|ment|ments|tion|tions|ation|ations|ication|ications|ize|izes|ized|izing|ise|ises|ised|ising)?$/;

/** Return true if a term significantly overlaps any extracted classification meaning token. */
export function termOverlapsMeaning(rawTerm, meaningTokens) {
  if (!meaningTokens || meaningTokens.size === 0) return false;
  const term = stripOuterQuotes(rawTerm);
  if (!term) return false;
  if (HAN_RE.test(term)) {
    if (term.length < 2) return false;
    if (meaningTokens.has(term)) return true;
    for (const tok of meaningTokens) {
      if (HAN_RE.test(tok) && tok.length >= 2 && (term.includes(tok) || tok.includes(term))) {
        return true;
      }
    }
    return false;
  }
  const hasWild = /[+?#]/.test(term);
  const stem = term.replace(/[+?#]+$/g, "").toLowerCase();
  if (stem.length < 4) return meaningTokens.has(stem);
  for (const tok of meaningTokens) {
    if (!/^[a-z]{4,}$/.test(tok)) continue;
    if (tok === stem) return true;
    if (hasWild && tok.startsWith(stem) && EN_INFLECTION_RE.test(tok.slice(stem.length))) return true;
    if (tok.startsWith(stem) && EN_INFLECTION_RE.test(tok.slice(stem.length))) return true;
    if (stem.startsWith(tok) && EN_INFLECTION_RE.test(stem.slice(tok.length))) return true;
  }
  return false;
}
