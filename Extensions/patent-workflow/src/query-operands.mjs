import {
  buildExemptionMap,
  checkAtomicTerm,
  findCooccurringPairs,
  findOrSubsumptions,
  isChineseDbTechHyphenToken,
} from "./term-hygiene.mjs";

export const TEXT_FIELD_BY_DB = Object.freeze({
  CNTXT: "BA",
  ENTXTC: "BA",
  ENTXT: "BA",
  DWPI: "BI",
  VEN: "BI",
});
export const CHINESE_DBS = new Set(["CNTXT", "ENTXTC"]);
export const ENGLISH_DBS = new Set(["ENTXT", "DWPI", "VEN"]);
export const CPC_ONLY_RE = /^(?:Y\d{2}[A-Z](?:$|\/|\d)|[A-HY]\d{2}[A-Z]2\d{3}\/)/i;
export const CLASS_CODE_SHAPE_RE = /^[A-HY]\d{2}[A-Z](?:[A-Z0-9]*(?:\/\d+)?)?$/i;

const PROX_NUM_RE = /^=?([1-9]\d*)([DW])$/i;
const SIMPLE_OP_RE = /^(?:OR|S|P|F|W|D)$/i;
const TIGHT_PROX_OP_RE = /^(?:=?[1-9]\d*)?[DW]$|^S$/i;
const RESERVED_WORD_RE = /^(?:AND|OR|XOR|NOT|NOTF|NOTP|NOTS|NOTL|F|P|L|S|W|D|PD|AD|=?[1-9]\d*[WD])$/i;
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/;
const HTML_TAG_RE = /<\/?(?:br|p|div|span|table|tr|td|th|a|b|i|u|em|strong|script|style|html|body|xml|pre|code|h[1-6]|ul|ol|li|hr|img)(?:\s[^<>]*)?\/?>|<\/[a-z][a-z0-9]*>/i;
const FORBIDDEN_TERM_CHAR_RE = /[()"/:;,<>\\]/;
const CLASS_PREFIX_RE = /^(?:IPC|CPC|IC)\s*:/i;
const HAN_RE = /\p{Script=Han}/u;
const HAN_GLOBAL_RE = /\p{Script=Han}/gu;
const CHEM_FORMULA_RE = /^(?:[A-Z][a-z]?\d*){2,}$/;
const MIXED_CASE_TECH_RE = /^(?:[a-z]{1,2}[A-Z]{2,}[A-Za-z0-9]*)$/;
const MIXED_CASE_TECH_ALLOW = new Set([
  "wifi", "lifepo4", "nacl", "naoh", "gaas", "mrna", "sirna", "mirna", "cdna", "mabs", "scfv",
  "lora", "saas", "relu", "lidar", "grpc", "ios", "macos", "mmwave", "finfet", "nmos", "pmos",
  "qpcr", "dpcr", "enodeb", "gnodeb", "pytorch", "graphql", "oauth", "modbus",
  "ph", "mm", "cm", "nm", "um", "km", "kg", "mg", "ug", "ng", "pg", "ms", "ns", "us", "ml",
  "ul", "nl", "mol", "mmol", "umol", "nmol", "pmol", "ppm", "ppb", "rpm", "db", "mbar", "torr",
  "psi", "hz", "khz", "mhz", "ghz", "pa", "kpa", "mpa", "gpa", "kv", "mv", "ma", "kw", "mw",
  "kwh", "mwh", "kvar", "ev", "dc", "ac", "rf", "ir", "uv", "igbt", "mosfet", "cmos", "soc",
  "cnn", "rnn", "pcr", "crispr",
]);
export const MAX_OPERAND_DEPTH = 3;
export const MAX_UNIT_TERMS = 10;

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

export function inferClassCodeDepth(code) {
  const clean = String(code ?? "").toUpperCase();
  if (!clean.includes("/")) return 3;
  const [, sub = ""] = clean.split("/");
  if (sub === "00") return 4;
  return sub.length >= 3 ? 6 : 5;
}

function lookupOwners(map, term) {
  const lower = term.toLowerCase();
  return map.get(lower) ?? map.get(lower.replace(/[+?#]+$/g, ""));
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
    const hasEnWild = /[A-Za-z][A-Za-z0-9-]*[+?#]/.test(clean);
    const isExemptTech = !hasEnWild && (
      MIXED_CASE_TECH_ALLOW.has(clean.toLowerCase())
      || MIXED_CASE_TECH_RE.test(clean)
      || CHEM_FORMULA_RE.test(clean)
      || isChineseDbTechHyphenToken(clean)
    );
    const hasLowerWord = !isExemptTech && !HAN_RE.test(clean) && /^[a-z][a-z-]*[a-z]$/.test(clean);
    const hasMixedWord = !isExemptTech && !HAN_RE.test(clean) && /[a-z]/.test(clean) && /^[A-Za-z][A-Za-z-]*[A-Za-z]$/.test(clean) && clean.replace(/-/g, "").length >= 4;
    if (hasEnWild || hasLowerWord || hasMixedWord) {
      addViolation(
        violations,
        "DATABASE_LANGUAGE_MISMATCH",
        `English term or wildcard '${clean}' cannot be used in Chinese database ${database} (/BA).`,
        `Use Chinese terms in ${database} (/BA); uppercase acronyms, scientific mixed-case tokens, chemical formulas, and SI units are allowed.`,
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

export function validateOperator(rawOp, { level, isChineseDb, violations, context }) {
  const op = String(rawOp ?? "").trim().toUpperCase();
  if (!op) {
    addViolation(violations, "INVALID_OPERATOR", "Phrase/block operator is required when multiple operands are present.", "Use nD, nW, =nW, =nD, S, P, F, or OR (never AND inside a phrase).", context);
    return { op: null, isProximity: false };
  }
  if (op === "AND" || op === "NOT" || op === "XOR") {
    addViolation(violations, "INVALID_PHRASE_OPERATOR", `Operator '${op}' is not allowed inside a phrase or decomposed concept.`, "Use nD/nW/S/P for intra-concept units; put separate concepts in separate top-level text_blocks (joined with AND).", context);
    return { op: null, isProximity: false };
  }
  const numMatch = PROX_NUM_RE.exec(op);
  if (!numMatch && !SIMPLE_OP_RE.test(op)) {
    addViolation(violations, "INVALID_OPERATOR", `Unsupported phrase operator '${rawOp}'.`, "Use nD, nW, =nW, =nD, S, P, F, or OR.", context);
    return { op: null, isProximity: false };
  }
  if (level === "L1") {
    if (op === "F") {
      addViolation(violations, "PROXIMITY_OUT_OF_LEVEL_RANGE", "Operator 'F' is too wide for L1 narrow queries.", "Use nD/nW (CN <=10, EN <=20) in L1, or switch level to L2/L3.", context);
    } else if (numMatch) {
      const dist = Number(numMatch[1]);
      const cap = isChineseDb ? 10 : 20;
      if (dist > cap) {
        addViolation(violations, "PROXIMITY_OUT_OF_LEVEL_RANGE", `L1 distance '${op}' exceeds recommended cap (${cap}) for ${isChineseDb ? "Chinese" : "English"} queries.`, `Use distance <= ${cap} in L1, or switch level to L2/L3.`, context);
      }
    }
  } else if (level === "L2" && isChineseDb && numMatch) {
    const dist = Number(numMatch[1]);
    if (dist > 15) {
      addViolation(violations, "PROXIMITY_OUT_OF_LEVEL_RANGE", `L2 Chinese distance '${op}' exceeds cap (15).`, "Use <= 15D/W, or S/P/F in L2/L3.", context);
    }
  }
  return { op, isProximity: TIGHT_PROX_OP_RE.test(op) };
}

function checkOrPairHygiene(cleaned, { ctx, isChineseDb, violations, warnings, context, confirmCooccur = "", allowUnitMerge = "", allowCrossElement = "" }) {
  for (const sub of findOrSubsumptions(cleaned, { isChinese: isChineseDb })) {
    addViolation(
      violations,
      "OR_SUBSUMPTION_REDUNDANT",
      sub.reason,
      `Keep only the intended level ('${sub.broader}' or '${sub.narrower}'), or split '${sub.narrower}' into units connected with nD/nW.`,
      `${context}:${sub.broader}|${sub.narrower}`,
    );
  }
  for (const pair of findCooccurringPairs(cleaned, ctx.corpusTexts, { isChinese: isChineseDb, confirmedReason: confirmCooccur })) {
    addViolation(
      violations,
      "OR_MISUSED_FOR_PROXIMITY",
      `'${pair.a}' and '${pair.b}' appear adjacently as '${pair.matched_compound}' in the patent text, indicating a compound/modifier pair rather than synonyms.`,
      `Split '${pair.a}' and '${pair.b}' into distinct units connected with nD/nW, or pass confirm_cooccurring_reason if truly coordinate synonyms.`,
      `${context}:${pair.a}|${pair.b}`,
    );
  }
  for (let i = 0; i < cleaned.length; i += 1) {
    for (let j = i + 1; j < cleaned.length; j += 1) {
      const a = cleaned[i];
      const b = cleaned[j];
      const elA = lookupOwners(ctx.termElementOwners, a);
      const elB = lookupOwners(ctx.termElementOwners, b);
      if (elA?.size && elB?.size && ![...elA].some((x) => elB.has(x))) {
        if (!allowCrossElement) {
          warnings.push(
            `OR_CROSS_ELEMENT_MIX (${context}:${a}|${b}): Terms '${a}' (element ${[...elA].join(",")}) and '${b}' (element ${[...elB].join(",")}) come from disjoint search elements; verify they are true synonyms.`,
          );
        }
      } else if (!allowUnitMerge) {
        const uA = lookupOwners(ctx.termUnitOwners, a);
        const uB = lookupOwners(ctx.termUnitOwners, b);
        if (uA?.size && uB?.size && ![...uA].some((x) => uB.has(x))) {
          warnings.push(
            `OR_CROSS_UNIT_MIX (${context}:${a}|${b}): Terms '${a}' and '${b}' belong to different saved keyword units in search_elements; verify they are true synonyms.`,
          );
        }
      }
    }
  }
}

function checkUnitTerms(node, state, depth) {
  const { ctx, database, isChineseDb, isEnglishDb, level, globalExemptions, violations, warnings, unitStats, isSingleUnitBlock } = state;
  const label = String(node?.label ?? "").trim();
  const context = `unit:${label || depth}`;
  const role = String(node?.role ?? state.defaultRole).trim().toLowerCase();
  if (level === "L1" && node?.role && (role === "problem" || role === "effect")) {
    addViolation(violations, "L1_EFFECT_OR_PROBLEM_FORBIDDEN", `Unit '${label}' uses role='${role}' in L1 narrow query.`, "Move problem/effect units to L3.", context);
  }
  if (!label) {
    addViolation(violations, "EMPTY_UNIT_LABEL", "Every unit operand must have a non-empty label naming its single concept.", "Add a concise unit label (e.g. '激光', 'cluster').", context);
  }
  const rawTerms = Array.isArray(node?.terms) ? node.terms : [];
  if (rawTerms.length === 0) {
    addViolation(violations, "EMPTY_UNIT_TERMS", `Unit '${label}' has no terms.`, "Provide 2-5 synonymous atomic terms.", context);
    return { rendered: "", terms: [], roles: [role] };
  }
  if (rawTerms.length > MAX_UNIT_TERMS) {
    addViolation(violations, "OR_GROUP_TOO_LARGE", `Unit '${label}' has ${rawTerms.length} terms (max ${MAX_UNIT_TERMS}).`, "Keep 2-5 focused synonyms per unit; split unrelated concepts into separate units.", context);
  }

  const uniqueReason = String(node?.unique_term_reason ?? "").trim();
  if (rawTerms.length === 1) {
    if (isSingleUnitBlock) {
      addViolation(violations, "BARE_SINGLE_WORD_BLOCK", `Text block consists of a single bare term '${rawTerms[0]}'.`, "Expand with 2-5 synonyms or combine with another atomic unit via nD/nW/S.", context);
    } else if (!uniqueReason) {
      addViolation(violations, "BARE_SINGLE_WORD_UNIT", `Unit '${label}' contains only 1 term ('${rawTerms[0]}') without unique_term_reason.`, "Add synonyms (usually 2-5), or provide unique_term_reason if this is a unique domain term.", context);
    }
  }

  const exemptionMap = new Map([...globalExemptions, ...buildExemptionMap(node?.atomic_exemptions)]);
  const seen = new Set();
  const cleaned = [];
  for (const raw of rawTerms) {
    const t = stripQuotes(raw);
    if (!t) {
      addViolation(violations, "EMPTY_TERM", `Unit '${label}' contains an empty term.`, "Remove blank strings.", context);
      continue;
    }
    const key = t.toLowerCase();
    if (seen.has(key)) {
      addViolation(violations, "OR_DUPLICATE_TERM", `Duplicate term '${t}' inside unit '${label}'.`, "Deduplicate OR branches.", context);
      continue;
    }
    seen.add(key);
    if (!validateTermSyntax(t, { violations, context })) continue;
    if (!checkLanguage(t, { database, isChineseDb, isEnglishDb, violations, context })) continue;

    const atomic = checkAtomicTerm(t, {
      lang: isChineseDb ? "zh" : "en",
      knownAtomicTerms: ctx.knownAtomicTerms,
      exemptionMap,
      inProximityPhrase: Boolean(state.inProximityPhrase),
    });
    if (!atomic.ok) {
      addViolation(violations, atomic.rule, atomic.detail, atomic.hint, `${context}:${t}`);
      continue;
    }
    if (level === "L1" && ctx.effectImprovements.some((ef) => ef && (ef === t || (t.length >= 2 && ef.includes(t))))) {
      warnings.push(`L1 unit '${label}' term '${t}' overlaps recorded effect_improvements; verify effect words stay in L3.`);
    }
    if (isSingleUnitBlock && isChineseDb && HAN_RE.test(t) && countHan(t) === 1) {
      warnings.push(`Single-character Han term '${t}' in single-unit block '${label}' may cause excessive noise.`);
    }
    cleaned.push(t);
  }

  checkOrPairHygiene(cleaned, {
    ctx,
    isChineseDb,
    violations,
    warnings,
    context,
    confirmCooccur: String(node?.confirm_cooccurring_reason ?? "").trim(),
    allowUnitMerge: String(node?.allow_unit_merge_reason ?? "").trim(),
    allowCrossElement: String(node?.allow_cross_element_reason ?? "").trim(),
  });

  const formatted = cleaned.map((t) => formatFusionTerm(t));
  const rendered = formatted.length === 1 ? formatted[0] : `(${formatted.join(" OR ")})`;
  unitStats.push({ label, role, terms: cleaned });
  return { rendered, terms: cleaned, orTerms: cleaned, roles: [role] };
}

export function compileOperand(node, state, depth) {
  if (depth > MAX_OPERAND_DEPTH) {
    addViolation(state.violations, "OPERAND_NESTING_TOO_DEEP", `Operand nesting exceeds max depth (${MAX_OPERAND_DEPTH}).`, "Flatten unnecessary nested phrases.");
    return { rendered: "", terms: [], roles: [] };
  }
  if (!node || typeof node !== "object") {
    addViolation(state.violations, "INVALID_OPERAND", "Operand must be a unit or phrase object.", "Provide { kind: 'unit', label, terms } or { kind: 'phrase', operator, operands }.");
    return { rendered: "", terms: [], roles: [] };
  }
  const nodeRole = node.role ? String(node.role).trim().toLowerCase() : state.defaultRole;
  if (state.level === "L1" && node.role && (nodeRole === "problem" || nodeRole === "effect")) {
    addViolation(state.violations, "L1_EFFECT_OR_PROBLEM_FORBIDDEN", `Operand '${node.label ?? depth}' uses role='${nodeRole}' in L1 narrow query.`, "Move problem/effect operands to L3.");
  }

  if (node.kind === "unit" || (!node.kind && Array.isArray(node.terms))) {
    return checkUnitTerms(node, state, depth);
  }
  if (node.kind === "phrase" || Array.isArray(node.operands)) {
    const operands = Array.isArray(node.operands) ? node.operands : [];
    if (operands.length < 2) {
      addViolation(state.violations, "INVALID_OPERAND", `Phrase '${node.label ?? ""}' requires at least 2 operands.`, "Provide >=2 operands or use kind='unit' directly.");
      return { rendered: "", terms: [], roles: [] };
    }
    const { op, isProximity } = validateOperator(node.operator, {
      level: state.level,
      isChineseDb: state.isChineseDb,
      violations: state.violations,
      context: `phrase:${node.label ?? depth}`,
    });
    const childInProximity = Boolean(state.inProximityPhrase) || isProximity;
    const childResults = operands.map((child) => compileOperand(
      child,
      { ...state, defaultRole: nodeRole, isSingleUnitBlock: false, inProximityPhrase: childInProximity },
      depth + 1,
    ));

    if (op === "OR") {
      // Only check flat OR terms from direct unit children and nested OR phrases —
      // never flatten across proximity phrases (e.g. `(温度 3D 上升) OR (热量 3D 积聚)`).
      const directOrGroups = childResults.map((c) => c.orTerms ?? []);
      const flatOrTerms = directOrGroups.flat();
      if (flatOrTerms.length > MAX_UNIT_TERMS) {
        addViolation(state.violations, "OR_GROUP_TOO_LARGE", `OR phrase '${node.label ?? ""}' aggregates ${flatOrTerms.length} terms (max ${MAX_UNIT_TERMS}).`, "Keep OR alternatives concise and focused.");
      }
      const populatedGroups = directOrGroups.filter((g) => g.length > 0);
      if (populatedGroups.length >= 2) {
        const crossOnly = populatedGroups.length === directOrGroups.length ? flatOrTerms : flatOrTerms;
        // Deduplicate intra-unit violations already emitted inside checkUnitTerms by
        // only running pair hygiene when multiple OR-eligible groups are combined.
        const beforeCount = state.violations.length;
        checkOrPairHygiene(crossOnly, {
          ctx: state.ctx,
          isChineseDb: state.isChineseDb,
          violations: state.violations,
          warnings: state.warnings,
          context: `phrase:${node.label ?? depth}`,
          confirmCooccur: String(node?.confirm_cooccurring_reason ?? "").trim(),
          allowUnitMerge: String(node?.allow_unit_merge_reason ?? "").trim(),
          allowCrossElement: String(node?.allow_cross_element_reason ?? "").trim(),
        });
        const kept = [];
        for (let vi = beforeCount; vi < state.violations.length; vi += 1) {
          const v = state.violations[vi];
          const pairMatch = v.context?.split(":").at(-1) ?? "";
          const [tA, tB] = pairMatch.split("|");
          const sameChild = tA && tB && populatedGroups.some((g) => g.includes(tA) && g.includes(tB));
          if (!sameChild) kept.push(v);
        }
        state.violations.splice(beforeCount, state.violations.length - beforeCount, ...kept);
      }
    } else if (state.isChineseDb && op) {
      for (let i = 0; i < childResults.length; i += 1) {
        const siblings = childResults.filter((_, idx) => idx !== i).flatMap((c) => c.terms);
        for (const t of childResults[i].terms) {
          if (HAN_RE.test(t) && countHan(t) === 2) {
            const firstMatch = childResults[i].terms.some((o) => o !== t && o.length >= 2 && o[0] === t[0]);
            const secondFromSibling = siblings.some((s) => s.length >= 2 && s.includes(t[1]) && !childResults[i].terms.some((o) => o !== t && o.includes(t[1])));
            if (firstMatch && secondFromSibling) {
              state.warnings.push(`Term '${t}' inside phrase '${node.label ?? ""}' looks like a fused contraction across sibling units; move it to fused_aliases so it compiles as ((...) OR ${t}).`);
            }
          }
        }
      }
    }

    let expr = op ? `(${childResults.map((c) => c.rendered).filter(Boolean).join(` ${op} `)})` : "";
    const aliases = Array.isArray(node.fused_aliases) ? node.fused_aliases : [];
    const childTermSet = new Set(childResults.flatMap((c) => c.terms).map((t) => t.toLowerCase()));
    const keptAliasKeys = new Set();
    const keptAliases = [];
    for (const rawAlias of aliases) {
      const alias = stripQuotes(rawAlias);
      if (!alias) continue;
      if (!validateTermSyntax(alias, { violations: state.violations, context: "fused_alias" })) continue;
      if (!checkLanguage(alias, { database: state.database, isChineseDb: state.isChineseDb, isEnglishDb: state.isEnglishDb, violations: state.violations, context: "fused_alias" })) continue;
      const aliasKey = alias.toLowerCase();
      if (keptAliasKeys.has(aliasKey) || childTermSet.has(aliasKey)) {
        state.warnings.push(`Dropped duplicate fused_alias '${alias}'.`);
        continue;
      }
      if (state.isChineseDb && HAN_RE.test(alias) && countHan(alias) > 4) {
        addViolation(state.violations, "INVALID_FUSED_ALIAS", `Fused alias '${alias}' is longer than 4 Chinese characters.`, "Keep fused_aliases to concise established abbreviations (e.g. '温升', 'SOC', '车速', 'PCR').", alias);
        continue;
      }
      const aliasAtomic = checkAtomicTerm(alias, {
        lang: state.isChineseDb ? "zh" : "en",
        exemptionMap: state.globalExemptions,
        inProximityPhrase: false,
      });
      if (!aliasAtomic.ok) {
        addViolation(state.violations, aliasAtomic.rule, aliasAtomic.detail, aliasAtomic.hint, `fused_alias:${alias}`);
        continue;
      }
      const isExactConcat = childResults.some((left, i) => childResults.some((right, j) => (
        i !== j && left.terms.some((a) => right.terms.some((b) => aliasKey === (a + b).toLowerCase()))
      )));
      if (isExactConcat) {
        state.warnings.push(`Dropped redundant fused_alias '${alias}' because it is an exact concatenation already covered by the phrase operands.`);
        continue;
      }
      keptAliasKeys.add(aliasKey);
      keptAliases.push(alias);
    }
    if (keptAliases.length > 1) {
      for (const s of findOrSubsumptions(keptAliases, { isChinese: state.isChineseDb })) {
        addViolation(
          state.violations,
          "OR_SUBSUMPTION_REDUNDANT",
          s.reason,
          `Keep only the intended level ('${s.broader}' or '${s.narrower}') in fused_aliases.`,
          `fused_alias:${s.broader}|${s.narrower}`,
        );
      }
    }
    const formattedAliases = keptAliases.map((a) => formatFusionTerm(a));
    if (formattedAliases.length > 0 && expr) {
      expr = `(${expr} OR ${formattedAliases.join(" OR ")})`;
    }
    return {
      rendered: expr,
      terms: childResults.flatMap((c) => c.terms),
      orTerms: op === "OR" ? childResults.flatMap((c) => c.orTerms ?? []) : [],
      roles: childResults.flatMap((c) => c.roles),
    };
  }
  addViolation(state.violations, "INVALID_OPERAND", "Operand must specify kind='unit' (with terms) or kind='phrase' (with operator and operands).", "Fix operand structure.");
  return { rendered: "", terms: [], roles: [] };
}
