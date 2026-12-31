/**
 * Deterministic pre-flight syntax firewall for Fusion Boolean search queries.
 *
 * Enforces every purely syntactic rule before any network request or search
 * history creation occurs, returning all detected violations in one pass.
 */

import { readFileSync } from "node:fs";

const LINTER_POLICY = JSON.parse(readFileSync(new URL("../config/linter-policy.json", import.meta.url), "utf8"));
const DB_POLICIES = LINTER_POLICY.databases;
const TEXT_FIELD_BY_DB = Object.freeze(
  Object.fromEntries(Object.entries(DB_POLICIES).map(([code, entry]) => [code, entry.defaultTextField])),
);
const ENGLISH_DBS = new Set(
  Object.entries(DB_POLICIES).filter(([, entry]) => entry.language === "en").map(([code]) => code),
);
const CHINESE_DBS = new Set(
  Object.entries(DB_POLICIES).filter(([, entry]) => entry.language === "zh").map(([code]) => code),
);
const ALL_TEXT_FIELDS = new Set(
  Object.values(DB_POLICIES).flatMap((entry) => entry.allowedTextFields),
);
const KEYWORD_OPERATORS = new Set(["AND", "OR", "XOR", "NOT", "NOTF", "NOTP", "NOTS", "NOTL"]);
const SINGLE_LETTER_OPS = new Set(["F", "P", "L", "S", "W", "D"]);

const FIELD_SUFFIX_RE = /\/(?:(?:HIGH|LOW|SAME)\/(?:IC|CPC)|CLMS|BA|BI|TI|AB|TX|IC|CPC|PA|IN|PN)$/i;
const GROUP_SUFFIX_RE = /^\/(?:(?:HIGH|LOW|SAME)\/(?:IC|CPC)|CLMS|BA|BI|TI|AB|TX|IC|CPC|PA|IN|PN)(?=$|[\s()])/i;
const CLASS_CODE_SHAPE_RE = /^[A-HY]\d{2}[A-Z](?:[A-Z0-9]*(?:\/\d+)?)?$/i;
const CPC_ONLY_CODE_RE = /^(?:Y\d{2}[A-Z](?:$|\/|\d)|[A-HY]\d{2}[A-Z]2\d{3}(?:$|\/))/i;
const STRICT_DATE_LITERAL_RE = /^"(\d{4})\.(\d{2})\.(\d{2})"$/;
const RAW_DATE_RE = /^(\d{4})\.(\d{2})\.(\d{2})$/;
const PROX_OP_RE = /^(?:[WD]|=?[1-9]\d*[WD])$/i;
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/;
const HTML_TAG_RE = /<\/?(?:br|p|div|span|table|tr|td|th|a|b|i|u|em|strong|script|style|html|body|xml|pre|code|h[1-6]|ul|ol|li|hr|img)(?:\s[^<>]*)?\/?>|<\/[a-z][a-z0-9]*>/i;
const HTML_ENTITY_RE = /&(?:lt|gt|amp|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/i;
const HAN_RE = /\p{Script=Han}/u;
const CLASS_PREFIX_RE = /(?:^|[\s(])(IPC|CPC|IC)\s*:/gi;
const SPACE_IN_CLASS_RE = /(?:^|[\s(])([A-HY]\s+\d{2}[A-Z]\d*(?:\/\d+(?:\/(?:HIGH|LOW|SAME))?(?:\/(?:IC|CPC))?|\/(?:(?:HIGH|LOW|SAME)\/)?(?:IC|CPC))(?=$|[\s)])|[A-HY]\d{2}[A-Z]\d*\s+\d+(?![A-Za-z])(?:\/\s*\d+)?(?:\/(?:HIGH|LOW|SAME))?(?:\/(?:IC|CPC))?|[A-HY]\d{2}[A-Z]\d+\s*\/\s+\d+|[A-HY]\d{2}[A-Z]\d+\s+\/\s*\d+|[A-HY]\d{2}[A-Z][A-Z0-9]*\/\d+\s+\/(?:(?:HIGH|LOW|SAME)\/)?(?:IC|CPC))/gi;
const QUOTED_BOOLEAN_RE = /(?:[\s)])(?:AND|OR|XOR|NOT|NOTF|NOTP|NOTS|NOTL)(?:[\s(])|\s+(?:=[1-9]\d*[WD]|[1-9]\d*W|(?!2D\b|3D\b)[1-9]\d*D)\s+|\s+[FSPL]\s+/;
const QUOTED_FIELD_RE = /\/(?:(?:HIGH|LOW|SAME)\/(?:IC|CPC)|CLMS|BA|BI|TI|AB|TX|IC|CPC|PA|IN|PN)(?=$|[\s)])/i;
const MIXED_CASE_TECH_ALLOW = new Set((LINTER_POLICY.mixedCaseTechAllowlist ?? []).map((s) => s.toLowerCase()));
const MIXED_CASE_TECH_RE = /^(?:[a-z]{1,2}[A-Z]{2,}[A-Za-z0-9]*)$/;
const CHEM_FORMULA_RE = /^(?:[A-Z][a-z]?\d*){2,}$/;
// Hyphenated technical tokens allowed inside Chinese databases (/BA); kept aligned with patent-workflow config/term-lexicon.json.
const CHINESE_DB_HYPHEN_TECH_ALLOW = new Set((LINTER_POLICY.chineseDbHyphenTechAllowlist ?? []).map((s) => s.toLowerCase()));
const PURE_ACRONYM_HYPHEN_RE = /^[A-Z0-9]{1,6}(?:-[A-Z0-9]{1,6})+$/;
function isChineseDbTechHyphenToken(term) {
  const clean = String(term ?? "").trim();
  const lower = clean.toLowerCase();
  if (!lower.includes("-")) return false;
  return CHINESE_DB_HYPHEN_TECH_ALLOW.has(lower) || PURE_ACRONYM_HYPHEN_RE.test(clean);
}
function isAllowedChineseDbAsciiWildcard(term) {
  const clean = String(term ?? "").trim();
  if (!clean || clean.includes("*") || !/[+?#]/.test(clean)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9+?#\-]*$/.test(clean) || clean.includes("++")) return false;
  if (clean.includes("--") || clean.startsWith("-") || clean.endsWith("-")) return false;
  const minPrefix = LINTER_POLICY.minAcronymWildcardPrefixLength ?? 2;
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

/** Check whether a YYYY.MM.DD triple is a real Gregorian calendar date. */
export function isValidDotDate(value) {
  const match = RAW_DATE_RE.exec(String(value ?? "").trim());
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1800 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function addViolation(violations, rule, detail, hint, snippet) {
  const entry = { rule, detail, hint };
  if (snippet !== undefined && snippet !== "") entry.snippet = String(snippet).slice(0, 120);
  violations.push(entry);
}

const ULTRA_GENERIC_SINGLE_CHAR = new Set(LINTER_POLICY.ultraGenericSingleCharsZh ?? []);
const UNCONSTRAINED_GENERIC_SINGLE_CHAR = new Set(LINTER_POLICY.unconstrainedGenericSingleCharsZh ?? []);

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wildcardToRegex(term) {
  let body = "";
  for (const ch of String(term)) {
    if (ch === "+") body += ".*";
    else if (ch === "?") body += ".?";
    else if (ch === "#") body += ".";
    else body += escapeRegExp(ch);
  }
  return new RegExp(`^${body}$`, "i");
}

function cleanLeafTerm(item) {
  return item.quoted && item.body.length >= 2 && item.body.endsWith('"')
    ? item.body.slice(1, -1).trim()
    : item.body.trim();
}

function checkOrGroupHygiene(node, effectiveField, isChineseDb, isEnglishDb, violations) {
  const leafField = node.suffix?.base ?? effectiveField;
  const terms = [];
  const seen = new Set();
  for (const item of node.items) {
    if (item.type !== "leaf") continue;
    const itemField = item.suffix?.base ?? leafField;
    if (!ALL_TEXT_FIELDS.has(itemField)) continue;
    const term = cleanLeafTerm(item);
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push({ term, raw: item.raw });
  }
  for (let i = 0; i < terms.length; i += 1) {
    for (let j = 0; j < terms.length; j += 1) {
      if (i === j) continue;
      const a = terms[i].term;
      const b = terms[j].term;
      if (HAN_RE.test(a) && HAN_RE.test(b)) {
        if (b.includes(a)) {
          addViolation(
            violations,
            "OR_SUBSUMPTION_REDUNDANT",
            `In OR group, '${a}' is a substring of '${b}', absorbing '${b}' (or making the OR overly broad).`,
            `Keep only the intended granularity ('${a}' or '${b}'), or split '${b}' into separate units connected with nD/nW.`,
            `${a} OR ${b}`,
          );
        }
      } else if (!HAN_RE.test(a) && !HAN_RE.test(b) && /[+?#]/.test(a) && !/[+?#]/.test(b) && wildcardToRegex(a).test(b)) {
        addViolation(
          violations,
          "OR_SUBSUMPTION_REDUNDANT",
          `Wildcard stem '${a}' already matches '${b}' in the same OR group.`,
          `Remove the redundant narrower term '${b}' or narrow '${a}'.`,
          `${a} OR ${b}`,
        );
      }
    }
  }
}

function extractFieldSuffix(text) {
  const match = FIELD_SUFFIX_RE.exec(text);
  if (!match) return null;
  const raw = match[0].toUpperCase();
  return { raw, base: raw.split("/").filter(Boolean).at(-1) };
}

function operatorTier(upper) {
  if (upper === "AND" || upper === "NOT") return "5";
  if (upper === "NOTF" || upper === "NOTP" || upper === "NOTS") return "4";
  if (upper === "F") return "3";
  if (upper === "P" || upper === "L" || upper === "NOTL") return "2";
  if (upper === "S") return "1";
  if (PROX_OP_RE.test(upper)) return "0";
  if (upper === "OR" || upper === "XOR") return "OR";
  return null;
}

function readTrailingSuffix(query, pos) {
  const match = GROUP_SUFFIX_RE.exec(query.slice(pos));
  if (!match) return { suffix: null, len: 0 };
  const raw = match[0].toUpperCase();
  return { suffix: { raw, base: raw.split("/").filter(Boolean).at(-1) }, len: match[0].length };
}

function tokenize(query, violations) {
  const tokens = [];
  let i = 0;
  while (i < query.length) {
    const ch = query[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === "(") { tokens.push({ type: "lparen", value: "(" }); i += 1; continue; }
    if (ch === ")") {
      const { suffix, len } = readTrailingSuffix(query, i + 1);
      tokens.push({ type: "rparen", value: ")", suffix });
      i += 1 + len;
      continue;
    }
    if (ch === "<" || ch === ">" || ch === "=") {
      if (ch === "=") {
        const prox = /^=[1-9]\d*[WD](?=$|[\s()])/i.exec(query.slice(i));
        if (prox) { tokens.push({ type: "word", value: prox[0] }); i += prox[0].length; continue; }
      }
      if ((ch === "<" || ch === ">") && query[i + 1] === "=") {
        tokens.push({ type: "cmp", value: ch + "=" });
        i += 2;
      } else {
        tokens.push({ type: "cmp", value: ch });
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < query.length && query[i] !== '"') i += 1;
      if (i >= query.length) {
        addViolation(violations, "UNBALANCED_QUOTES", "Unclosed double quote in query.", 'Pair every opening " with a closing ".', query.slice(start));
        tokens.push({ type: "quoted", value: query.slice(start), suffix: null });
        break;
      }
      i += 1;
      const { suffix, len } = readTrailingSuffix(query, i);
      tokens.push({ type: "quoted", value: query.slice(start, i) + (suffix?.raw ?? ""), suffix });
      i += len;
      continue;
    }
    const start = i;
    while (i < query.length && !/[\s()<>="]/.test(query[i])) i += 1;
    tokens.push({ type: "word", value: query.slice(start, i) });
  }
  return tokens;
}

function unquotedMask(query) {
  let out = "";
  let inQuote = false;
  for (const ch of query) {
    if (ch === '"') { inQuote = !inQuote; out += " "; } else { out += inQuote ? " " : ch; }
  }
  return out;
}

function parseGroup(tokens, state, violations, isRoot) {
  const items = [];
  while (state.index < tokens.length) {
    const tok = tokens[state.index];
    if (tok.type === "rparen") {
      if (isRoot) {
        addViolation(violations, "UNBALANCED_PARENS", "Unexpected closing parenthesis ')'.", "Remove the extra ')' or add its matching '('.", tok.value + (tok.suffix?.raw ?? ""));
        state.index += 1;
        continue;
      }
      state.index += 1;
      return { type: "group", items, suffix: tok.suffix };
    }
    if (tok.type === "lparen") {
      state.index += 1;
      const child = parseGroup(tokens, state, violations, false);
      if (child.items.length === 0) {
        addViolation(violations, "UNBALANCED_PARENS", "Empty parentheses '()' are not allowed.", "Remove empty '()' or place valid search operands inside.");
      }
      items.push(child);
      continue;
    }
    if (tok.type === "cmp") {
      addViolation(violations, "INVALID_OPERATOR", `Unexpected comparison operator '${tok.value}' outside PD/AD date filter.`, "Use comparison operators only in PD < \"YYYY.MM.DD\".", tok.value);
      state.index += 1;
      continue;
    }
    if (tok.type === "word" && (tok.value.toUpperCase() === "PD" || tok.value.toUpperCase() === "AD")) {
      const next = tokens[state.index + 1];
      if (next?.type === "cmp") {
        const valTok = tokens[state.index + 2];
        items.push({ type: "date", field: tok.value.toUpperCase(), op: next.value, value: valTok ? valTok.value : "" });
        state.index += valTok ? 3 : 2;
        continue;
      }
    }
    if (tok.type === "word") {
      const upper = tok.value.toUpperCase();
      const prev = items.at(-1);
      const prevIsOperand = prev && (prev.type === "leaf" || prev.type === "group" || prev.type === "date");
      if (KEYWORD_OPERATORS.has(upper) || (prevIsOperand && (SINGLE_LETTER_OPS.has(upper) || PROX_OP_RE.test(upper)))) {
        items.push({ type: "op", value: upper, tier: operatorTier(upper) });
        state.index += 1;
        continue;
      }
    }
    const suffix = tok.type === "quoted" ? tok.suffix : extractFieldSuffix(tok.value);
    const body = suffix ? tok.value.slice(0, tok.value.length - suffix.raw.length) : tok.value;
    items.push({ type: "leaf", quoted: tok.type === "quoted", raw: tok.value, body, suffix });
    state.index += 1;
  }
  if (!isRoot) {
    addViolation(violations, "UNBALANCED_PARENS", "Unclosed opening parenthesis '('.", "Add the missing ')' to close every group.");
  }
  return { type: "group", items, suffix: null };
}

function checkAlternation(items, violations) {
  let expectOperand = true;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.type === "op") {
      if (expectOperand) {
        if (item.value === "NOT") continue; // Allow unary NOT before operand/group.
        addViolation(violations, "INVALID_OPERATOR", `Operator '${item.value}' has no left operand.`, "Place a valid operand before every binary operator.", item.value);
      } else {
        expectOperand = true;
      }
    } else {
      if (!expectOperand) {
        addViolation(violations, "MISSING_OPERATOR", `Missing operator before '${item.raw ?? "(group)"}'.`, "Connect adjacent terms or groups with AND, OR, nD, nW, S, P, or F.", item.raw);
      }
      expectOperand = false;
    }
  }
  if (expectOperand && items.length > 0) {
    const last = items.at(-1);
    addViolation(violations, "INVALID_OPERATOR", `Dangling operator '${last.value}' at end of group.`, "Add a right operand or remove the trailing operator.", last.value);
  }
}

function checkFieldAgainstDatabase(field, expectedTextField, database, snippet, violations) {
  if (field === "TX") {
    const allowed = DB_POLICIES[database]?.allowedTextFields ?? [expectedTextField];
    addViolation(
      violations,
      "DATABASE_FIELD_MISMATCH",
      `Field /TX does not exist in Fusion Search (rejected in ${database}).`,
      `Use /${expectedTextField} for full-text/default search (allowed in ${database}: ${allowed.join(", ")}).`,
      snippet,
    );
    return;
  }
  if (field === "BA" && expectedTextField === "BI") {
    addViolation(violations, "DATABASE_FIELD_MISMATCH", `Database ${database} requires /BI, not /BA.`, "Replace /BA with /BI for DWPI and VEN.", snippet);
  } else if (field === "BI" && expectedTextField === "BA") {
    addViolation(violations, "DATABASE_FIELD_MISMATCH", `Database ${database} requires /BA, not /BI.`, "Replace /BI with /BA for CNTXT, ENTXTC, and ENTXT.", snippet);
  } else if (ALL_TEXT_FIELDS.has(field)) {
    const policy = DB_POLICIES[database];
    if (policy && !policy.allowedTextFields.includes(field)) {
      addViolation(
        violations,
        "DATABASE_FIELD_MISMATCH",
        `Field /${field} is not supported in database ${database} (allowed: ${policy.allowedTextFields.join(", ")}).`,
        `Use /${policy.defaultTextField} (or /TI, /AB) in ${database}.`,
        snippet,
      );
    }
  }
}

function checkNode(node, inheritedField, ctx, depth, inProximity = false) {
  const { database, expectedTextField, isEnglishDb, isChineseDb, violations, dateClauses } = ctx;
  const effectiveField = node.suffix?.base ?? inheritedField;

  if (node.suffix) {
    checkFieldAgainstDatabase(node.suffix.base, expectedTextField, database, node.suffix.raw, violations);
    if (inheritedField && node.suffix.base !== inheritedField) {
      addViolation(violations, "CONFLICTING_FIELD_SCOPE", `Group suffix '${node.suffix.raw}' overrides enclosing group suffix /${inheritedField}.`, "Keep nested field suffixes consistent with their enclosing group.", node.suffix.raw);
    }
  }
  checkAlternation(node.items, violations);

  const ops = node.items.filter((item) => item.type === "op");
  const tiers = new Set(ops.map((op) => op.tier).filter(Boolean));
  if (tiers.size > 1) {
    const opList = [...new Set(ops.map((op) => op.value))].join(", ");
    addViolation(violations, "MIXED_OPERATOR_PRECEDENCE", `Operators of different precedence tiers are mixed without parentheses: ${opList}.`, "Wrap sub-expressions explicitly in parentheses, e.g. (A AND B) W C or A AND (B OR C).", opList);
  }
  const negProx = ops.filter((op) => op.tier === "4");
  if (negProx.length >= 2) {
    addViolation(violations, "CHAINED_NEGATIVE_PROXIMITY", "Multiple negative proximity operators (NOTF/NOTP/NOTS) are chained in the same group.", "Split negative conditions into separately parenthesized blocks.", negProx.map((o) => o.value).join(" "));
  }

  const hasOr = ops.some((op) => op.tier === "OR");
  const isPureOr = hasOr && ops.every((op) => op.value === "OR");
  const nodeHasProximity = ops.some((op) => op.tier === "0" || op.tier === "1");
  const childInProximity = inProximity || nodeHasProximity;
  if (isPureOr) {
    checkOrGroupHygiene(node, effectiveField, isChineseDb, isEnglishDb, violations);
  }
  const someSiblingHasField = node.items.some((item) => (
    Boolean(item.suffix) || (item.type === "group" && item.items.some((child) => Boolean(child.suffix)))
  ));

  for (let i = 0; i < node.items.length; i += 1) {
    const item = node.items[i];
    if (item.type === "group") {
      checkNode(item, effectiveField, ctx, depth + 1, childInProximity);
      continue;
    }
    if (item.type === "date") {
      const prevOp = i > 0 && node.items[i - 1].type === "op" ? node.items[i - 1].value : null;
      const topLevelAnd = depth === 0 && (!hasOr) && prevOp !== "NOT" && ops.every((o) => o.value === "AND" || o.value === "NOT");
      const negated = prevOp === "NOT";
      dateClauses.push({ ...item, topLevelAnd: topLevelAnd && !negated, negated });
      continue;
    }
    if (item.type !== "leaf") continue;

    const leafField = item.suffix?.base ?? effectiveField;
    const isBibField = leafField === "PA" || leafField === "IN" || leafField === "PN";
    if (!item.quoted && !item.body) {
      addViolation(violations, "MISSING_OPERAND", `Field suffix '${item.raw}' has no search term before it.`, `Attach a term before ${item.raw}.`, item.raw);
      continue;
    }
    if (!item.quoted && item.suffix && FIELD_SUFFIX_RE.test(item.body)) {
      addViolation(violations, "CONFLICTING_FIELD_SCOPE", `Operand '${item.raw}' contains multiple field suffixes.`, "Keep exactly one field suffix per operand or group.", item.raw);
    }
    if (!item.quoted && (SINGLE_LETTER_OPS.has(item.body.toUpperCase()) || PROX_OP_RE.test(item.body) || /^(?:PD|AD)$/i.test(item.body))) {
      addViolation(violations, "INVALID_OPERATOR", `Reserved operator token '${item.body}' cannot appear unquoted as a search operand.`, `Quote it as "${item.body}" if searching the literal term.`, item.raw);
    }
    if (item.quoted && item.body.length >= 2 && item.body.endsWith('"')) {
      const inner = item.body.slice(1, -1).trim();
      if (inner === "") {
        addViolation(violations, "EMPTY_QUOTED_LITERAL", "Empty double-quoted literal '\"\"' is not allowed.", "Remove empty quotes or place a valid literal term inside.", item.raw);
      } else if ((!isBibField && QUOTED_BOOLEAN_RE.test(inner)) || ((!isBibField || !item.suffix) && QUOTED_FIELD_RE.test(inner))) {
        addViolation(violations, "QUOTED_EXPRESSION_OR_FIELD", `Double quotes wrap a field suffix or boolean expression: ${item.raw}.`, 'Quote only single literal terms containing reserved characters (e.g. "X-RAY", "3D", "AND").', item.raw);
      }
    }

    if (!item.quoted) {
      const isTextField = ALL_TEXT_FIELDS.has(leafField);
      if (/^#\d+$/.test(item.body) || (!isTextField && /^S\d+$/i.test(item.body)) || (!leafField && /^\d+$/.test(item.body))) {
        addViolation(violations, "HISTORY_REFERENCE", `History reference or bare integer operand is not supported: ${item.raw}.`, "Write the full self-contained expression inline; each tool call runs in a fresh session.", item.raw);
      }
    }

    if (item.suffix) {
      checkFieldAgainstDatabase(item.suffix.base, expectedTextField, database, item.raw, violations);
      if (effectiveField && item.suffix.base !== effectiveField) {
        addViolation(violations, "CONFLICTING_FIELD_SCOPE", `Operand '${item.raw}' overrides enclosing group suffix /${effectiveField}.`, "Keep inner field suffixes consistent with their enclosing group.", item.raw);
      }
    } else if (!effectiveField) {
      if (hasOr && someSiblingHasField) {
        addViolation(violations, "OR_FIELD_SCOPE_INCOMPLETE", `OR branch '${item.raw}' has no field suffix while a sibling branch does.`, `Wrap the OR group before the field suffix, e.g. (term1 OR term2)/${expectedTextField}, or suffix every branch.`, item.raw);
      } else {
        addViolation(violations, "MISSING_FIELD_SUFFIX", `Operand '${item.raw}' is missing a field suffix.`, `Attach /${expectedTextField} (text), /IC, /CPC, or wrap the group as (...)/${expectedTextField}.`, item.raw);
      }
    }

    const normalizedCode = item.body.replace(/^"|"$/g, "").replace(/\s+/g, "").replace(/[+?#]+$/g, "").replace(/\/+$/g, "");
    if (leafField === "IC" && CLASS_CODE_SHAPE_RE.test(normalizedCode) && CPC_ONLY_CODE_RE.test(normalizedCode)) {
      addViolation(violations, "CPC_ONLY_CODE_WITH_IC", `Classification code '${normalizedCode}' is CPC-only (Y section or 2000-series index) but uses /IC.`, `Change /IC to /CPC: ${normalizedCode}/CPC.`, item.raw);
    }

    if (isChineseDb && ALL_TEXT_FIELDS.has(leafField) && !(item.quoted && STRICT_DATE_LITERAL_RE.test(item.body))) {
      const cleanTerm = item.quoted ? item.body.slice(1, -1) : item.body.replace(FIELD_SUFFIX_RE, "");
      const hasEnglishWildcard = /[+?#]/.test(cleanTerm) && /[A-Za-z0-9]/.test(cleanTerm) && !HAN_RE.test(cleanTerm);
      const isExemptWildcardAcronym = hasEnglishWildcard && isAllowedChineseDbAsciiWildcard(cleanTerm);
      const isExemptTech = isExemptWildcardAcronym || (!hasEnglishWildcard && (
        MIXED_CASE_TECH_ALLOW.has(cleanTerm.toLowerCase())
        || MIXED_CASE_TECH_RE.test(cleanTerm)
        || CHEM_FORMULA_RE.test(cleanTerm)
        || isChineseDbTechHyphenToken(cleanTerm)
      ));
      const hasLowerWord = !isExemptTech && !HAN_RE.test(cleanTerm) && /^[a-z][a-z-]*[a-z]$/.test(cleanTerm);
      const hasMixedWord = !isExemptTech && !HAN_RE.test(cleanTerm) && /[a-z]/.test(cleanTerm) && /^[A-Za-z][A-Za-z-]*[A-Za-z]$/.test(cleanTerm) && cleanTerm.replace(/-/g, "").length >= 4;
      if ((hasEnglishWildcard && !isExemptWildcardAcronym) || hasLowerWord || hasMixedWord) {
        addViolation(violations, "DATABASE_LANGUAGE_MISMATCH", `English term or wildcard '${cleanTerm}' is used in Chinese database ${database} (/${leafField}).`, `Use Chinese terms or uppercase/numeric technical acronym wildcards (e.g. MOS+, 5G+, Wi-?Fi) in ${database}.`, item.raw);
      }
      if (cleanTerm.length === 1 && (ULTRA_GENERIC_SINGLE_CHAR.has(cleanTerm) || (!childInProximity && UNCONSTRAINED_GENERIC_SINGLE_CHAR.has(cleanTerm)))) {
        addViolation(violations, "ULTRA_GENERIC_SINGLE_CHAR", `Single character '${cleanTerm}' is too generic for standalone retrieval in ${database} (/${leafField}).`, "Replace with specific 2-character domain terms or bind it inside an nD/nW proximity phrase.", item.raw);
      }
    }

    if (isEnglishDb && HAN_RE.test(item.raw) && leafField !== "PA" && leafField !== "IN") {
      addViolation(violations, "DATABASE_LANGUAGE_MISMATCH", `Chinese characters found in English database ${database}.`, `Translate the term to English (with stems like +) for ${database}.`, item.raw);
    }
  }
}

function checkDateClauses(dateClauses, cutoffDate, violations) {
  const pdClauses = [];
  for (const clause of dateClauses) {
    const snippet = `${clause.field} ${clause.op} ${clause.value}`;
    if (clause.field === "AD") {
      addViolation(violations, "INVALID_DATE_FILTER", `Application-date filter '${snippet}' is not allowed.`, 'Use strict publication date filtering: PD < "YYYY.MM.DD".', snippet);
      continue;
    }
    pdClauses.push(clause);
    if (clause.negated || !clause.topLevelAnd) {
      addViolation(violations, "INVALID_DATE_FILTER", `PD cutoff '${snippet}' must be conjoined at top level with AND (not OR, NOT, or nested).`, 'Place AND PD < "YYYY.MM.DD" at the top level of the query.', snippet);
    }
    if (clause.op !== "<") {
      addViolation(violations, "INVALID_DATE_FILTER", `PD date filter must use strict '<', got '${clause.op}'.`, `Rewrite as PD < ${clause.value || '"YYYY.MM.DD"'}.`, snippet);
    }
    const match = STRICT_DATE_LITERAL_RE.exec(clause.value);
    if (!match || !isValidDotDate(`${match[1]}.${match[2]}.${match[3]}`)) {
      addViolation(violations, "INVALID_DATE_FILTER", `Invalid PD date literal '${clause.value}'.`, 'Double-quote a valid calendar date as PD < "YYYY.MM.DD" (dots, not hyphens).', snippet);
    }
  }
  if (pdClauses.length > 1) {
    addViolation(violations, "DUPLICATE_DATE_FILTER", `Found ${pdClauses.length} PD filters; at most one PD < "YYYY.MM.DD" clause is allowed.`, 'Keep exactly one PD < "YYYY.MM.DD" date cutoff.');
  }
  if (cutoffDate) {
    if (pdClauses.length === 0) {
      addViolation(violations, "MISSING_DATE_FILTER", `Missing required publication date cutoff PD < "${cutoffDate}".`, `Append AND PD < "${cutoffDate}" to the query.`);
    } else if (pdClauses.length === 1) {
      const match = STRICT_DATE_LITERAL_RE.exec(pdClauses[0].value);
      const actual = match ? `${match[1]}.${match[2]}.${match[3]}` : pdClauses[0].value;
      if (actual !== cutoffDate) {
        addViolation(violations, "CUTOFF_DATE_MISMATCH", `PD cutoff '${actual}' does not match expected cutoff_date '${cutoffDate}'.`, `Use PD < "${cutoffDate}".`, `${pdClauses[0].field} ${pdClauses[0].op} ${pdClauses[0].value}`);
      }
    }
  }
}

/** Lint a Boolean search expression for a normalized database code. */
export function lintBooleanQuery({ database, query, cutoffDate } = {}) {
  const violations = [];
  const rawDb = String(database ?? "").trim().toUpperCase();
  const normalizedDb = LINTER_POLICY.databaseAliases?.[rawDb] ?? rawDb;
  const text = String(query ?? "");
  if (!text.trim()) {
    return {
      ok: false,
      violations: [{ rule: "EMPTY_QUERY", detail: "Query must not be empty.", hint: "Provide a valid Boolean search expression." }],
    };
  }
  const expectedTextField = TEXT_FIELD_BY_DB[normalizedDb] ?? "BA";

  if (CONTROL_CHAR_RE.test(text) || HTML_TAG_RE.test(text)) {
    addViolation(violations, "FORBIDDEN_MARKUP", "Query contains HTML tags (such as <br>) or control characters.", "Submit plain single-line Boolean syntax without HTML or control characters.");
  }

  const masked = unquotedMask(text);
  const entityMatch = HTML_ENTITY_RE.exec(masked);
  if (entityMatch) {
    addViolation(
      violations,
      "FORBIDDEN_MARKUP",
      `Query contains HTML entity '${entityMatch[0]}'.`,
      'Submit raw Boolean operators (<, >, ") instead of HTML entities (&lt;, &gt;, &quot;).',
      entityMatch[0],
    );
  }
  if (masked.includes("*")) {
    addViolation(violations, "FORBIDDEN_WILDCARD", "Wildcard '*' is not allowed in Fusion Boolean queries.", "Use '+' (0+ chars), '?' (0 or 1 char), or '#' (exactly 1 char) instead of '*'.", masked.match(/\S*\*\S*/)?.[0] ?? "*");
  }
  for (const m of masked.matchAll(CLASS_PREFIX_RE)) {
    addViolation(violations, "FORBIDDEN_CLASS_PREFIX", `Forbidden prefix '${m[1]}:' used for classification code.`, "Use trailing /IC or /CPC suffixes (e.g. F16J15/447/IC), never IPC:/CPC:/IC: prefixes.", m[0].trim());
  }
  for (const m of masked.matchAll(SPACE_IN_CLASS_RE)) {
    const snippet = m[1].trim();
    addViolation(violations, "SPACE_IN_CLASS_CODE", `Classification code contains internal whitespace: '${snippet}'.`, `Remove spaces inside the code: '${snippet.replace(/\s+/g, "")}'.`, snippet);
  }

  const tokens = tokenize(text, violations);
  const root = parseGroup(tokens, { index: 0 }, violations, true);
  const dateClauses = [];
  checkNode(root, null, {
    database: normalizedDb,
    expectedTextField,
    isEnglishDb: ENGLISH_DBS.has(normalizedDb),
    isChineseDb: CHINESE_DBS.has(normalizedDb),
    violations,
    dateClauses,
  }, 0);
  checkDateClauses(dateClauses, cutoffDate ? String(cutoffDate).trim() : "", violations);

  const seen = new Set();
  const unique = [];
  for (const v of violations) {
    const key = `${v.rule}|${v.snippet ?? ""}|${v.detail}`;
    if (!seen.has(key)) { seen.add(key); unique.push(v); }
  }
  return unique.length > 0 ? { ok: false, violations: unique } : { ok: true };
}
