/**
 * High-craft Boolean query primitives, dual-track keyword pattern validation,
 * and deterministic examiner query-craft coaching.
 */
import { TERM_LEXICON, WORKFLOW_CONFIG } from "./config.mjs";
import {
  addViolation,
  checkLanguage,
  countHan,
  formatFusionTerm,
  HAN_RE,
  stripQuotes,
  validateTermSyntax,
} from "./query-syntax.mjs";
import { checkAtomicTerm, findOrSubsumptions } from "./term-hygiene.mjs";

const PROX_OPERATOR_RE = /^(?:=?[1-9]\d*[DW]|S|P|W|D)$/i;
const PROX_NUM_RE = /^=?([1-9]\d*)([DW])$/i;
const FORBIDDEN_SPEC_CHAR_RE = /[()"/:;,<>\\]/;

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ESCAPED_DERIVATIONAL_SUFFIXES = TERM_LEXICON.derivationalSuffixesEn
  .map((s) => s.trim())
  .filter(Boolean)
  .map(escapeRegExp);

const DERIVATIONAL_SUFFIX_RE = ESCAPED_DERIVATIONAL_SUFFIXES.length > 0
  ? new RegExp(
    `^(?=[a-z]{${WORKFLOW_CONFIG.queryCompiler.craftCoaching.minStemmableWordLength},}$)[a-z]{4,}(?:${ESCAPED_DERIVATIONAL_SUFFIXES.join("|")})$`,
    "i",
  )
  : /(?!)/;

function validateCompoundOperator(rawOp, { level, isChineseDb, violations, context }) {
  const op = String(rawOp ?? "=1W").trim().toUpperCase();
  if (!PROX_OPERATOR_RE.test(op)) {
    addViolation(violations, "INVALID_OPERATOR", `Unsupported compound operator '${rawOp}'.`, "Use '=1W' (default), '1W', '2W', or '2D'.", context);
    return null;
  }
  const numMatch = PROX_NUM_RE.exec(op);
  if (numMatch) {
    const dist = Number(numMatch[1]);
    const proxCaps = WORKFLOW_CONFIG.queryCompiler.proximityCaps[level] ?? {};
    const cap = isChineseDb ? proxCaps.zh : proxCaps.en;
    if (cap !== null && cap !== undefined && dist > cap) {
      addViolation(
        violations,
        "PROXIMITY_OUT_OF_LEVEL_RANGE",
        `${level} ${isChineseDb ? "Chinese" : "English"} distance '${op}' exceeds cap (${cap}).`,
        `Use distance <= ${cap} in ${level}, or switch level.`,
        context,
      );
    }
  }
  return op;
}

/** Validate dual-track search patterns (`en_patterns` or `zh_patterns`) on a keyword unit. */
export function validatePatternList(patterns, { lang, elementNo, unitLabel, violations }) {
  if (patterns === undefined || patterns === null) return [];
  if (!Array.isArray(patterns)) {
    violations.push({
      element_no: elementNo,
      unit: unitLabel,
      lang,
      rule: "INVALID_TYPE",
      detail: `${lang}_patterns must be an array of strings.`,
    });
    return [];
  }
  const cleaned = [];
  const seen = new Set();
  for (const raw of patterns) {
    const pattern = String(raw ?? "").trim();
    if (!pattern) continue;
    if (pattern.includes("*") || pattern.includes("++")) {
      violations.push({
        element_no: elementNo,
        unit: unitLabel,
        lang,
        term: pattern,
        rule: "FORBIDDEN_WILDCARD",
        detail: `Pattern '${pattern}' uses forbidden '*' or '++' wildcard; use single '+', '?', or '#'.`,
      });
      continue;
    }
    if (/\s|[()"/:;,<>\\]/u.test(pattern)) {
      violations.push({
        element_no: elementNo,
        unit: unitLabel,
        lang,
        term: pattern,
        rule: "COMPOSITE_OR_DELIMITER",
        detail: `Pattern '${pattern}' must not contain whitespace or Boolean syntax delimiters.`,
      });
      continue;
    }
    if (lang === "zh") {
      if (!HAN_RE.test(pattern)) {
        const langViolations = [];
        checkLanguage(pattern, {
          database: "CNTXT",
          isChineseDb: true,
          isEnglishDb: false,
          violations: langViolations,
          context: `zh_patterns:${unitLabel}`,
        });
        if (langViolations.length > 0) {
          for (const lv of langViolations) {
            violations.push({
              element_no: elementNo,
              unit: unitLabel,
              lang,
              term: pattern,
              rule: lv.rule,
              detail: lv.detail,
              hint: lv.hint,
            });
          }
          continue;
        }
      } else {
        const atomic = checkAtomicTerm(pattern, { lang: "zh", inProximityPhrase: true });
        if (!atomic.ok) {
          violations.push({
            element_no: elementNo,
            unit: unitLabel,
            lang,
            term: pattern,
            rule: atomic.rule,
            detail: atomic.detail,
            hint: atomic.hint,
          });
          continue;
        }
      }
    } else if (lang === "en") {
      if (HAN_RE.test(pattern)) {
        violations.push({
          element_no: elementNo,
          unit: unitLabel,
          lang,
          term: pattern,
          rule: "DATABASE_LANGUAGE_MISMATCH",
          detail: `English pattern '${pattern}' must not contain Chinese characters.`,
        });
        continue;
      }
      if (pattern.includes("-")) {
        const atomic = checkAtomicTerm(pattern, { lang: "en", inProximityPhrase: true });
        if (!atomic.ok) {
          violations.push({
            element_no: elementNo,
            unit: unitLabel,
            lang,
            term: pattern,
            rule: atomic.rule,
            detail: atomic.detail,
            hint: atomic.hint,
          });
          continue;
        }
      }
      if (/[+?#]/.test(pattern)) {
        const prefix = pattern.split(/[+?#]/)[0] ?? "";
        const minLen = WORKFLOW_CONFIG.queryCompiler.minEnglishWildcardPrefixLength;
        if (prefix.replace(/-/g, "").length < minLen && !/^[A-Z0-9-]+$/.test(prefix)) {
          violations.push({
            element_no: elementNo,
            unit: unitLabel,
            lang,
            term: pattern,
            rule: "OVERBROAD_WILDCARD_STEM",
            detail: `English wildcard stem '${pattern}' has fewer than ${minLen} characters before its first wildcard.`,
          });
          continue;
        }
      }
    }
    const key = pattern.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      cleaned.push(pattern);
    }
  }
  return cleaned;
}

/** Validate dual-track `compounds` specifications on a keyword unit. */
export function validateCompoundSpecs(compounds, { elementNo, unitLabel, violations }) {
  if (compounds === undefined || compounds === null) return [];
  if (!Array.isArray(compounds)) {
    violations.push({
      element_no: elementNo,
      unit: unitLabel,
      rule: "INVALID_TYPE",
      detail: "compounds must be an array of { label?, parts, fused?, hyphenated? } objects.",
    });
    return [];
  }
  const cleaned = [];
  for (let i = 0; i < compounds.length; i += 1) {
    const spec = compounds[i];
    const parts = Array.isArray(spec?.parts) ? spec.parts.map((p) => String(p ?? "").trim()).filter(Boolean) : [];
    if (parts.length < 2 || parts.length > 3) {
      violations.push({
        element_no: elementNo,
        unit: unitLabel,
        rule: "INVALID_COMPOUND_SPEC",
        detail: `compounds[${i}].parts must contain 2 to 3 atomic terms.`,
      });
      continue;
    }
    const fused = typeof spec?.fused === "string" ? spec.fused.trim() : "";
    const hyphenated = typeof spec?.hyphenated === "string" ? spec.hyphenated.trim() : "";
    const allFields = [...parts, ...(fused ? [fused] : []), ...(hyphenated ? [hyphenated] : [])];
    if (allFields.some((v) => v.includes("*"))) {
      violations.push({
        element_no: elementNo,
        unit: unitLabel,
        rule: "FORBIDDEN_WILDCARD",
        detail: `compounds[${i}] must not contain '*' inside parts/fused/hyphenated.`,
      });
      continue;
    }
    if (allFields.some((v) => /\s/u.test(v) || FORBIDDEN_SPEC_CHAR_RE.test(v))) {
      violations.push({
        element_no: elementNo,
        unit: unitLabel,
        rule: "COMPOSITE_OR_DELIMITER",
        detail: `compounds[${i}] must not contain whitespace or Boolean syntax delimiters inside parts/fused/hyphenated.`,
      });
      continue;
    }
    cleaned.push({
      ...(typeof spec?.label === "string" && spec.label.trim() ? { label: spec.label.trim() } : {}),
      parts,
      ...(fused ? { fused } : {}),
      ...(hyphenated ? { hyphenated } : {}),
    });
  }
  return cleaned;
}

/**
 * Compile a tri-form `kind: "compound"` operand into:
 * `((part1 =1W part2) OR "part1-part2" OR fused)`
 * capturing space-separated, hyphenated, and fused spelling variants in one block.
 */
export function compileCompoundOperand(node, state, depth) {
  const { ctx, database, isChineseDb, isEnglishDb, level, globalExemptions, violations, warnings, unitStats } = state;
  const label = String(node?.label ?? "").trim();
  const context = `compound:${label || depth}`;
  const role = String(node?.role ?? state.defaultRole).trim().toLowerCase();
  if (!label) {
    addViolation(violations, "EMPTY_UNIT_LABEL", "Every compound operand must have a non-empty label.", "Add a concise label (e.g. '前馈', 'feed-forward').", context);
  }
  const rawParts = Array.isArray(node?.parts) ? node.parts : [];
  if (rawParts.length < 2 || rawParts.length > 3) {
    addViolation(violations, "INVALID_COMPOUND_SPEC", `Compound '${label}' requires 2 to 3 parts.`, "Provide parts: ['feed', 'forward+'].", context);
    return { rendered: "", terms: [], orTerms: [], roles: [role] };
  }
  const op = validateCompoundOperator(node?.operator ?? "=1W", { level, isChineseDb, violations, context });
  if (!op) {
    return { rendered: "", terms: [], orTerms: [], roles: [role] };
  }

  const lang = isChineseDb ? "zh" : "en";
  const validParts = [];
  for (const raw of rawParts) {
    const t = stripQuotes(raw);
    if (!t) {
      addViolation(violations, "EMPTY_TERM", `Compound '${label}' contains an empty part.`, "Provide non-empty atomic parts.", context);
      continue;
    }
    if (!validateTermSyntax(t, { violations, context })) continue;
    if (!checkLanguage(t, { database, isChineseDb, isEnglishDb, violations, context })) continue;
    const atomic = checkAtomicTerm(t, {
      lang,
      knownAtomicTerms: ctx.knownAtomicTerms,
      exemptionMap: globalExemptions,
      inProximityPhrase: true,
    });
    if (!atomic.ok) {
      addViolation(violations, atomic.rule, atomic.detail, atomic.hint, `${context}:${t}`);
      continue;
    }
    validParts.push(t);
  }

  const branches = [];
  const branchLiterals = [];
  const recordedTerms = [...validParts];
  const seenBranches = new Set();
  const pushBranch = (expr) => {
    const key = expr.toLowerCase();
    if (!expr || seenBranches.has(key)) return;
    seenBranches.add(key);
    branches.push(expr);
  };

  if (validParts.length >= 2) {
    pushBranch(`(${validParts.map((p) => formatFusionTerm(p)).join(` ${op} `)})`);
  }

  const checkVariantTerm = (term, variantContext, { allowCompoundHyphen = false, allowCompoundFused = false } = {}) => {
    if (!validateTermSyntax(term, { violations, context: variantContext })) return false;
    if (!checkLanguage(term, { database, isChineseDb, isEnglishDb, violations, context: variantContext })) return false;
    const atomic = checkAtomicTerm(term, {
      lang,
      knownAtomicTerms: ctx.knownAtomicTerms,
      exemptionMap: globalExemptions,
      inProximityPhrase: true,
    });
    if (!atomic.ok) {
      const isPermittedHyphenVariant = allowCompoundHyphen
        && atomic.rule === "COMPOUND_TERM_DETECTED"
        && atomic.exemptable === true
        && term.includes("-")
        && term.split("-").filter(Boolean).length <= validParts.length;
      if (isPermittedHyphenVariant) return true;
      if (allowCompoundFused && atomic.rule === "COMPOUND_TERM_DETECTED" && atomic.exemptable === true) {
        const strippedParts = validParts.map((p) => p.replace(/[+?#]/g, "").toLowerCase());
        const joinedParts = strippedParts.join("");
        const strippedTerm = term.replace(/[+?#]/g, "").toLowerCase();
        const matchesFusedParts = validParts.length >= 2
          && strippedParts.every((p) => p.length > 0)
          && (
            strippedTerm === joinedParts
            || (!isChineseDb && strippedTerm.startsWith(joinedParts))
            || (isChineseDb && strippedParts.every((p) => strippedTerm.includes(p)))
          );
        if (matchesFusedParts) return true;
      }
      addViolation(violations, atomic.rule, atomic.detail, atomic.hint, `${variantContext}:${term}`);
      return false;
    }
    return true;
  };

  const includeHyphen = node?.include_hyphen !== false;
  if (includeHyphen && validParts.length >= 2) {
    const explicitHyphen = stripQuotes(node?.hyphenated ?? "");
    if (explicitHyphen) {
      if (checkVariantTerm(explicitHyphen, `${context}:hyphen`, { allowCompoundHyphen: isEnglishDb })) {
        pushBranch(formatFusionTerm(explicitHyphen));
        branchLiterals.push(explicitHyphen);
        recordedTerms.push(explicitHyphen);
      }
    } else if (isEnglishDb && validParts.every((p) => /^[A-Za-z0-9]+(?:\+)?$/.test(p))) {
      const stems = validParts.map((p) => p.replace(/\+$/, ""));
      if (stems.every((s) => s.length >= 2) && validParts.every((p) => !p.includes("+"))) {
        const joined = stems.join("-");
        if (checkVariantTerm(joined, `${context}:hyphen`)) {
          pushBranch(`"${joined}"`);
          branchLiterals.push(joined);
          recordedTerms.push(joined);
        }
      } else if (validParts.some((p) => p.includes("+"))) {
        warnings.push(`Compound '${label}' omitted auto-hyphen branch because parts contain wildcards; pass explicit 'hyphenated' if desired.`);
      }
    }
  }

  const rawFused = stripQuotes(node?.fused ?? "");
  if (rawFused) {
    if (isChineseDb && HAN_RE.test(rawFused) && countHan(rawFused) > 4) {
      addViolation(violations, "INVALID_FUSED_ALIAS", `Compound fused alias '${rawFused}' exceeds 4 Chinese characters.`, "Keep fused aliases concise.", context);
    } else if (checkVariantTerm(rawFused, `${context}:fused`, { allowCompoundFused: true })) {
      pushBranch(formatFusionTerm(rawFused));
      branchLiterals.push(rawFused);
      recordedTerms.push(rawFused);
    }
  }

  const subsumptionPool = branchLiterals;
  for (const sub of findOrSubsumptions(subsumptionPool, { isChinese: isChineseDb })) {
    addViolation(
      violations,
      "OR_SUBSUMPTION_REDUNDANT",
      sub.reason,
      `Remove the subsuming/redundant compound branch ('${sub.broader}' vs '${sub.narrower}').`,
      `${context}:${sub.broader}|${sub.narrower}`,
    );
  }

  const rendered = branches.length === 0 ? "" : (branches.length === 1 ? branches[0] : `(${branches.join(" OR ")})`);
  if (!state.inExclusionBranch) {
    unitStats.push({ label, role, terms: recordedTerms });
  }
  return { rendered, terms: recordedTerms, orTerms: [], roles: [role] };
}

function collectPositiveTermsAndOps(node, outTerms, outOps, meta) {
  if (!node || typeof node !== "object") return;
  if (node.kind === "unit" || Array.isArray(node.terms)) {
    for (const t of node.terms ?? []) {
      const clean = stripQuotes(t);
      if (clean) outTerms.push(clean);
    }
    return;
  }
  if (node.kind === "compound") {
    meta.hasCompound = true;
    outOps.push(String(node.operator ?? "=1W").toUpperCase());
    for (const part of node.parts ?? []) {
      const clean = stripQuotes(part);
      if (clean) outTerms.push(clean);
    }
    const fused = stripQuotes(node.fused ?? "");
    if (fused) outTerms.push(fused);
    const hyphenated = stripQuotes(node.hyphenated ?? "");
    if (hyphenated) outTerms.push(hyphenated);
    return;
  }
  if (node.operator) outOps.push(String(node.operator).toUpperCase());
  for (const child of node.operands ?? []) {
    collectPositiveTermsAndOps(child, outTerms, outOps, meta);
  }
}

function suggestStem(word) {
  const lower = word.toLowerCase();
  if (TERM_LEXICON.ukUsOrthographicPairs[lower]) {
    return TERM_LEXICON.ukUsOrthographicPairs[lower];
  }
  for (const suf of TERM_LEXICON.derivationalSuffixesEn) {
    if (lower.endsWith(suf) && lower.length - suf.length >= 4) {
      return `${lower.slice(0, lower.length - suf.length)}+`;
    }
  }
  return `${lower.slice(0, Math.max(4, lower.length - 3))}+`;
}

/**
 * Produce non-blocking query-craft coaching suggestions so patent-searcher
 * steadily upgrades precision/recall with wildcards, ordered proximity,
 * tri-form compounds, and surgical local exclusions.
 */
export function analyzeQueryCraft({
  database,
  strategyGroup,
  isEnglishDb,
  textBlocks,
  notTerms,
  config = WORKFLOW_CONFIG,
}) {
  const cfg = config.queryCompiler.craftCoaching;
  if (!cfg?.enabled) return [];
  const suggestions = [];
  const terms = [];
  const ops = [];
  const meta = { hasCompound: false };
  let hasExcludeWithin = false;

  for (const tb of textBlocks ?? []) {
    if (tb?.exclude_within) hasExcludeWithin = true;
    for (const opNode of tb?.operands ?? []) {
      collectPositiveTermsAndOps(opNode, terms, ops, meta);
      if (/\b(?:NOTS|NOTP|NOTF)\b/i.test(String(opNode?.operator ?? ""))) hasExcludeWithin = true;
    }
  }
  if (ops.some((o) => o === "NOTS" || o === "NOTP" || o === "NOTF")) hasExcludeWithin = true;

  const hasWildcard = terms.some((t) => /[+?#]/.test(t));
  if (isEnglishDb && !hasWildcard) {
    const derivational = [...new Set(terms.filter((t) => DERIVATIONAL_SUFFIX_RE.test(t)))];
    if (derivational.length >= cfg.minDerivationalTermsForHint) {
      const examples = derivational.slice(0, 3).map((w) => `${w} -> ${suggestStem(w)}`).join("; ");
      suggestions.push(`CRAFT_USE_STEM_WILDCARD (${database}): Query uses 0 wildcards despite derivational English terms. Consider '+' stemming to capture word families (${examples}).`);
    }
  }

  if (isEnglishDb) {
    const orthoHints = [];
    const seenOrtho = new Set();
    for (const t of terms) {
      const lower = t.toLowerCase();
      if (/[+?#]/.test(lower)) continue;
      const replacement = TERM_LEXICON.ukUsOrthographicPairs[lower];
      if (replacement && !seenOrtho.has(replacement)) {
        seenOrtho.add(replacement);
        orthoHints.push(`${t} -> ${replacement}`);
      }
    }
    if (orthoHints.length > 0) {
      suggestions.push(`CRAFT_UNIFY_SPELLING (${database}): Unify UK/US orthographic variants with '?'/'#' (${orthoHints.slice(0, 3).join("; ")}).`);
    }

    const knownOrthoValues = new Set(Object.values(TERM_LEXICON.ukUsOrthographicPairs).map((v) => v.toLowerCase()));
    const seenQuestionSpace = new Set();
    for (const t of terms) {
      const m = /^([a-z]{3,})\?([a-z]{3,}[+#?]*)$/i.exec(t);
      if (!m) continue;
      if (knownOrthoValues.has(t.toLowerCase())) continue;
      const rightStem = m[2].replace(/\+$/, "");
      if (/^(?:s|es|ed|ing)$/i.test(rightStem)) continue;
      const key = t.toLowerCase();
      if (seenQuestionSpace.has(key)) continue;
      seenQuestionSpace.add(key);
      suggestions.push(
        `CRAFT_ENGLISH_QUESTION_SPACE (${database}): '?' in '${t}' matches 0–1 character inside a single word and NEVER crosses spaces between words (causes severe recall loss). Replace multi-word English concepts with kind:'compound' (e.g. parts: ['${m[1]}', '${m[2]}']).`,
      );
      if (seenQuestionSpace.size >= 3) break;
    }
  }

  if (strategyGroup !== "G6" && Array.isArray(notTerms) && notTerms.length > 0 && !hasExcludeWithin) {
    suggestions.push("CRAFT_PREFER_LOCAL_EXCLUSION: Whole-document NOT may drop relevant X/Y prior art that mentions excluded terms in Background sections. Prefer text_blocks[].exclude_within with NOTS or NOTP.");
  }

  const proxOps = ops.filter((o) => o !== "OR" && o !== "NOTS" && o !== "NOTP" && o !== "NOTF");
  if (proxOps.length >= 2 && proxOps.every((o) => /^(?:=?[1-9]\d*)?D$/i.test(o)) && !meta.hasCompound) {
    suggestions.push("CRAFT_USE_ORDERED_PROXIMITY: All phrases use unordered nD. For fixed modifier-head terms, consider '=1W'/'2W' (or kind:'compound' for hyphen/space/fused variants) to cut noise.");
  }

  return suggestions;
}
