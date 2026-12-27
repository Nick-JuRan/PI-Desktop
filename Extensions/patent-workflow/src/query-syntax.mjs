/**
 * Shared leaf syntax and language validation helpers for Boolean query compilation.
 * Kept free of operand/craft imports to prevent circular ESM dependencies.
 */
import { TERM_LEXICON } from "./config.mjs";
import { isAllowedChineseDbAsciiWildcard, isChineseDbTechHyphenToken } from "./term-hygiene.mjs";

export const HAN_RE = /\p{Script=Han}/u;
export const HAN_GLOBAL_RE = /\p{Script=Han}/gu;

const RESERVED_WORD_RE = /^(?:AND|OR|XOR|NOT|NOTF|NOTP|NOTS|NOTL|F|P|L|S|W|D|PD|AD|=?[1-9]\d*[WD])$/i;
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/;
const HTML_TAG_RE = /<\/?(?:br|p|div|span|table|tr|td|th|a|b|i|u|em|strong|script|style|html|body|xml|pre|code|h[1-6]|ul|ol|li|hr|img)(?:\s[^<>]*)?\/?>|<\/[a-z][a-z0-9]*>/i;
const FORBIDDEN_TERM_CHAR_RE = /[()"/:;,<>\\]/;
const CLASS_PREFIX_RE = /^(?:IPC|CPC|IC)\s*:/i;
const CHEM_FORMULA_RE = /^(?:[A-Z][a-z]?\d*){2,}$/;
const MIXED_CASE_TECH_RE = /^(?:[a-z]{1,2}[A-Z]{2,}[A-Za-z0-9]*)$/;
const MIXED_CASE_TECH_ALLOW = TERM_LEXICON.mixedCaseTechAllowlist;

export function addViolation(violations, rule, detail, hint, context = undefined) {
  const entry = { rule, detail, hint };
  if (context !== undefined && context !== "") entry.context = context;
  violations.push(entry);
}

export function stripQuotes(raw) {
  const s = String(raw ?? "").trim();
  return s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1).trim() : s;
}

export function countHan(text) {
  return (String(text).match(HAN_GLOBAL_RE) ?? []).length;
}

export function formatFusionTerm(raw, { quoteSpaces = false } = {}) {
  const clean = stripQuotes(raw);
  const needsQuote = (quoteSpaces ? /[\s\-/;=<>(),.:]/ : /[-/;=<>]/).test(clean)
    || RESERVED_WORD_RE.test(clean);
  return needsQuote ? `"${clean}"` : clean;
}

export function checkLanguage(clean, { database, isChineseDb, isEnglishDb, violations, context, allowChinese = false }) {
  if (CONTROL_CHAR_RE.test(clean) || HTML_TAG_RE.test(clean)) {
    addViolation(violations, "FORBIDDEN_MARKUP", `Term '${clean}' contains HTML or control characters.`, "Remove markup and control characters.", context);
    return false;
  }
  if (clean.includes("*")) {
    addViolation(violations, "FORBIDDEN_WILDCARD", `Term '${clean}' uses forbidden '*' wildcard.`, "Use '+' (0+ chars), '?' (0 or 1 char), or '#' (1 char) instead of '*'.", context);
    return false;
  }
  if (isChineseDb && !allowChinese) {
    const hasEnWild = /[+?#]/.test(clean) && /[A-Za-z0-9]/.test(clean) && !HAN_RE.test(clean);
    const isExemptWildcardAcronym = hasEnWild && isAllowedChineseDbAsciiWildcard(clean);
    const isExemptTech = isExemptWildcardAcronym || (!hasEnWild && (
      MIXED_CASE_TECH_ALLOW.has(clean.toLowerCase())
      || MIXED_CASE_TECH_RE.test(clean)
      || CHEM_FORMULA_RE.test(clean)
      || isChineseDbTechHyphenToken(clean)
    ));
    const hasLowerWord = !isExemptTech && !HAN_RE.test(clean) && /^[a-z][a-z-]*[a-z]$/.test(clean);
    const hasMixedWord = !isExemptTech && !HAN_RE.test(clean) && /[a-z]/.test(clean) && /^[A-Za-z][A-Za-z-]*[A-Za-z]$/.test(clean) && clean.replace(/-/g, "").length >= 4;
    if ((hasEnWild && !isExemptWildcardAcronym) || hasLowerWord || hasMixedWord) {
      addViolation(
        violations,
        "DATABASE_LANGUAGE_MISMATCH",
        `English term or wildcard '${clean}' cannot be used in Chinese database ${database} (/BA).`,
        `Use Chinese terms (incl. '图像?处理'/'发光#极管') or uppercase/numeric technical acronym wildcards (e.g. 'MOS+', '5G+', 'Wi-?Fi') in ${database}.`,
        context,
      );
      return false;
    }
  }
  if (isEnglishDb && !allowChinese && HAN_RE.test(clean)) {
    addViolation(
      violations,
      "DATABASE_LANGUAGE_MISMATCH",
      `Chinese term '${clean}' cannot be used in English database ${database}.`,
      `Use English terms/stems (e.g. 'cluster+', 'vibrat+') in ${database}.`,
      context,
    );
    return false;
  }
  return true;
}

export function validateTermSyntax(clean, { violations, context }) {
  if (CONTROL_CHAR_RE.test(clean) || HTML_TAG_RE.test(clean)) {
    addViolation(violations, "FORBIDDEN_MARKUP", `Term '${clean}' contains HTML or control characters.`, "Remove markup and control characters.", context);
    return false;
  }
  if (/\s/u.test(clean)) {
    addViolation(violations, "COMPOSITE_OR_DELIMITER", `Term '${clean}' contains whitespace.`, "Split into individual units linked with nD/nW.", context);
    return false;
  }
  if (CLASS_PREFIX_RE.test(clean)) {
    addViolation(violations, "FORBIDDEN_CLASS_PREFIX", `Term '${clean}' contains a classification prefix.`, "Put classification codes in class_blocks, not text terms.", context);
    return false;
  }
  if (/^#\d+$/.test(clean)) {
    addViolation(violations, "HISTORY_REFERENCE", `History reference '${clean}' is not supported.`, "Use self-contained text terms.", context);
    return false;
  }
  if (FORBIDDEN_TERM_CHAR_RE.test(clean)) {
    addViolation(violations, "COMPOSITE_OR_DELIMITER", `Term '${clean}' contains disallowed syntax characters.`, "Remove parentheses, quotes, slashes, colons, commas, or comparison operators.", context);
    return false;
  }
  return true;
}
