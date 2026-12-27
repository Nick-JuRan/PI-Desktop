import { getDatabasePolicy, WORKFLOW_CONFIG } from "./config.mjs";
import { plainRow, plainRows, withImmediateTransaction } from "./db.mjs";
import { fail } from "./errors.mjs";
import { normalizeClassificationCode, normalizeDatabase } from "./normalize.mjs";
import { analyzeQueryCraft } from "./query-craft.mjs";
import {
  addViolation,
  checkLanguage,
  CHINESE_DBS,
  CLASS_CODE_SHAPE_RE,
  compileOperand,
  countHan,
  CPC_ONLY_RE,
  ENGLISH_DBS,
  formatFusionTerm,
  inferClassCodeDepth,
  stripQuotes,
  TEXT_FIELD_BY_DB,
  validateTermSyntax,
} from "./query-operands.mjs";
import {
  buildExemptionMap,
  checkAtomicTerm,
  extractMeaningTokens,
  findOrSubsumptions,
  termOverlapsMeaning,
} from "./term-hygiene.mjs";
import { isProximityOnlyDiff } from "./validators.mjs";

const MAX_RETAINED_HITS = WORKFLOW_CONFIG.shardingAndStop.maxRetainedHits;
const L1_MAX_AND_BLOCKS = WORKFLOW_CONFIG.queryCompiler.l1MaxAndBlocks;
const LEVELS = new Set(["L1", "L2", "L3"]);
const GROUPS = new Set(["G1", "G2", "G3", "G4", "G5", "G6"]);
const CLASS_SCOPES = new Set(["EXACT", "HIGH", "LOW", "SAME"]);
const EXTRA_FIELDS = new Set(WORKFLOW_CONFIG.queryCompiler.allowedExtraFilterFields);
const EXCLUSION_OPS = new Set(WORKFLOW_CONFIG.queryCompiler.allowedExclusionOperators);
const TEXT_ROLES = new Set(["residual", "anchor", "problem", "effect"]);
const HAN_RE = /\p{Script=Han}/u;

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

function normalizeQueryForDup(query) {
  return String(query ?? "").replace(/\s+/g, " ").trim().toUpperCase();
}

function extractProximityOps(query) {
  const ops = [];
  const re = /"[^"]*"|(?:^|[\s(])(=?)([1-9]\d*)?([DW])(?=$|[\s()])/gi;
  for (const m of String(query ?? "").matchAll(re)) {
    if (m[3]) ops.push({ exact: m[1] === "=", dist: m[2] ? Number(m[2]) : 0 });
  }
  return ops;
}

function isStrictlyWiderProximity(prevQuery, nextQuery) {
  const prev = extractProximityOps(prevQuery);
  const next = extractProximityOps(nextQuery);
  if (prev.length === 0 || prev.length !== next.length) return false;
  if (next.some((op, i) => op.exact && !prev[i].exact)) return false;
  const distNonDecreasing = next.every((op, i) => op.dist >= prev[i].dist);
  const strictlyWider = next.some((op, i) => op.dist > prev[i].dist || (prev[i].exact && !op.exact));
  return distNonDecreasing && strictlyWider;
}

function hasOperandRole(node, targetRoles) {
  if (!node || typeof node !== "object") return false;
  const role = String(node.role ?? "").trim().toLowerCase();
  if (targetRoles.has(role)) return true;
  if (Array.isArray(node.operands)) {
    return node.operands.some((child) => hasOperandRole(child, targetRoles));
  }
  return false;
}

function buildCaseContext(db, caseId, claimNo, extraVerifiedCodes, violations) {
  const caseRow = plainRow(db.prepare("SELECT * FROM cases WHERE case_id = ?").get(caseId));
  if (!caseRow) fail("CASE_NOT_FOUND", `Case '${caseId}' does not exist.`);
  if (!caseRow.cutoff_date) {
    fail("MISSING_CUTOFF_DATE", `Case '${caseId}' has no cutoff_date. Save application cutoff_date before compiling queries.`);
  }

  const claimTexts = plainRows(db.prepare("SELECT claim_text FROM case_claims WHERE case_id = ?").all(caseId)).map((r) => r.claim_text);
  const analysisRow = plainRow(db.prepare("SELECT effect_improvements_json FROM claim_analyses WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo));
  const effectImprovements = parseJsonArray(analysisRow?.effect_improvements_json).map(String).filter(Boolean);
  const allFeatureIds = new Set(plainRows(db.prepare("SELECT feature_id FROM claim_features WHERE case_id = ?").all(caseId)).map((r) => String(r.feature_id)));
  const elements = plainRows(db.prepare("SELECT * FROM search_elements WHERE case_id = ? AND claim_no = ? ORDER BY element_no ASC").all(caseId, claimNo));
  const storedVerified = plainRows(db.prepare("SELECT code, system, meaning FROM verified_class_codes WHERE case_id = ? AND claim_no = ?").all(caseId, claimNo));

  const verifiedCodes = new Map();
  const recordVerified = (rawCode, system, meaning, depth) => {
    const code = normalizeClassificationCode(rawCode);
    if (!verifiedCodes.has(code)) {
      verifiedCodes.set(code, { systems: new Set(), meanings: [], minDepth: depth });
    }
    const entry = verifiedCodes.get(code);
    if (system) entry.systems.add(system);
    if (meaning) entry.meanings.push(String(meaning));
    if (depth < entry.minDepth) entry.minDepth = depth;
  };

  const termElementOwners = new Map();
  const termUnitOwners = new Map();
  const knownAtomicTerms = new Set();
  const addOwner = (map, term, owner) => {
    const k = String(term ?? "").trim().toLowerCase();
    if (!k) return;
    if (!map.has(k)) map.set(k, new Set());
    map.get(k).add(owner);
  };

  for (const el of elements) {
    const elNo = Number(el.element_no);
    for (const [sys, col] of [["IC", el.ipc_json], ["CPC", el.cpc_json]]) {
      for (const tree of parseJsonArray(col)) {
        const path = Array.isArray(tree?.path) ? tree.path : [];
        path.forEach((node, idx) => {
          if (node?.code) recordVerified(node.code, sys, node.meaning ?? "", Math.max(idx + 1, inferClassCodeDepth(node.code)));
        });
      }
    }
    for (const t of [...parseJsonArray(el.keywords_zh_json), ...parseJsonArray(el.keywords_en_json)]) {
      addOwner(termElementOwners, t, elNo);
      if (HAN_RE.test(String(t)) && countHan(String(t)) >= 2) {
        knownAtomicTerms.add(String(t).trim());
      }
    }
    parseJsonArray(el.keyword_units_json).forEach((u, uIdx) => {
      const unitId = `${elNo}:${uIdx}`;
      for (const t of [...(Array.isArray(u?.zh) ? u.zh : []), ...(Array.isArray(u?.en) ? u.en : [])]) {
        addOwner(termUnitOwners, t, unitId);
        addOwner(termElementOwners, t, elNo);
      }
    });
  }

  for (const row of storedVerified) {
    recordVerified(row.code, row.system, row.meaning, inferClassCodeDepth(row.code));
  }

  const candidateExtraVerified = new Map();
  if (Array.isArray(extraVerifiedCodes)) {
    for (const item of extraVerifiedCodes) {
      const meaning = String(item?.meaning ?? "").trim();
      if (!meaning) {
        addViolation(violations, "INVALID_CLASSIFICATION", `extra_verified_codes entry '${item?.code ?? ""}' is missing official meaning.`, "Provide the verbatim meaning returned by classification_query.");
        continue;
      }
      let code;
      try {
        code = normalizeClassificationCode(item?.code);
      } catch (err) {
        addViolation(violations, "INVALID_CLASSIFICATION", err.message, "Remove whitespace and IPC:/CPC:/IC: prefixes.");
        continue;
      }
      if (!CLASS_CODE_SHAPE_RE.test(code)) {
        addViolation(violations, "INVALID_CLASSIFICATION", `Classification code '${code}' does not match IPC/CPC format.`, "Verify the code via classification_query.", code);
        continue;
      }
      const isCpcOnly = CPC_ONLY_RE.test(code);
      const explicitSys = item?.system ? String(item.system).trim().toUpperCase() : "";
      const sys = explicitSys || (isCpcOnly ? "CPC" : "IC");
      if (sys !== "IC" && sys !== "CPC") {
        addViolation(violations, "INVALID_CLASSIFICATION", `Unsupported system '${item?.system}' for extra_verified_codes '${code}'.`, "Use 'IC' or 'CPC'.", code);
        continue;
      }
      if (isCpcOnly && sys === "IC") {
        addViolation(violations, "CPC_ONLY_CODE_WITH_IC", `Extra code '${code}' is CPC-only (Y section or 2000-series) and cannot use system='IC'.`, `Set system='CPC' for '${code}'.`, code);
        continue;
      }
      recordVerified(code, sys, meaning, inferClassCodeDepth(code));
      candidateExtraVerified.set(`${code}|${sys}`, { code, system: sys, meaning });
    }
  }

  return {
    cutoffDate: caseRow.cutoff_date,
    effectImprovements,
    allFeatureIds,
    verifiedCodes,
    candidateExtraVerified,
    termElementOwners,
    termUnitOwners,
    knownAtomicTerms,
    corpusTexts: [caseRow.title ?? "", caseRow.abstract ?? "", ...claimTexts, ...elements.map((e) => e.name ?? "")],
  };
}

/**
 * Compile a structured patent search plan into a canonical Fusion Boolean query
 * after running all deterministic strategy, provenance, atomicity, OR-hygiene,
 * classification-restatement, and cross-round progress gates.
 */
export function compileSearchQuery(db, args) {
  const caseId = String(args?.case_id ?? "").trim();
  const claimNo = Number(args?.claim_no);
  const database = normalizeDatabase(args?.database);
  const level = String(args?.level ?? "").trim().toUpperCase();
  const strategyGroup = String(args?.strategy_group ?? "").trim().toUpperCase();
  if (!caseId) fail("INVALID_INPUT", "case_id is required.");
  if (!Number.isSafeInteger(claimNo) || claimNo < 1) fail("INVALID_INPUT", "claim_no must be a positive integer.");
  if (!LEVELS.has(level)) fail("INVALID_INPUT", "level must be 'L1', 'L2', or 'L3'.");
  if (!GROUPS.has(strategyGroup)) fail("INVALID_INPUT", "strategy_group must be 'G1'..'G6'.");

  const isChineseDb = CHINESE_DBS.has(database);
  const isEnglishDb = ENGLISH_DBS.has(database);
  const dbPolicy = getDatabasePolicy(database);
  const textField = TEXT_FIELD_BY_DB[database];
  const narrowingFromHits = Number.isSafeInteger(args?.narrowing_from_hits) && args.narrowing_from_hits >= 0 ? args.narrowing_from_hits : 0;
  const covered = Array.isArray(args?.covered_features) ? [...new Set(args.covered_features.map(String))] : [];
  const residual = Array.isArray(args?.residual_features) ? [...new Set(args.residual_features.map(String))] : [];
  const classBlocks = Array.isArray(args?.class_blocks) ? args.class_blocks : [];
  const textBlocks = Array.isArray(args?.text_blocks) ? args.text_blocks : [];
  const extraFilters = Array.isArray(args?.extra_filters) ? args.extra_filters : [];
  const notTerms = Array.isArray(args?.not_terms) ? args.not_terms : [];
  const globalExemptions = buildExemptionMap(args?.atomic_exemptions);

  const violations = [];
  const warnings = [];
  const ctx = buildCaseContext(db, caseId, claimNo, args?.extra_verified_codes, violations);

  // 1. Strategy & feature matrix
  const overlap = covered.filter((id) => residual.includes(id));
  if (overlap.length > 0) {
    addViolation(violations, "OVERLAPPING_FEATURES", `Feature(s) appear in both covered_features and residual_features: ${overlap.join(", ")}.`, "Partition target features cleanly without overlap.");
  }
  if (ctx.allFeatureIds.size > 0) {
    for (const id of [...covered, ...residual]) {
      if (!ctx.allFeatureIds.has(id)) {
        addViolation(violations, "UNKNOWN_FEATURE_ID", `Unknown feature_id '${id}' in feature partition.`, "Use feature_id values from target_features.");
      }
    }
  }
  if (strategyGroup === "G5" && (classBlocks.length > 0 || textBlocks.length === 0)) {
    addViolation(violations, "STRATEGY_GROUP_SHAPE_MISMATCH", "G5 (pure keyword fallback) requires 0 class_blocks and >=1 text_blocks.", "Remove class_blocks or choose G1-G4.");
  } else if (strategyGroup === "G6" && (textBlocks.length > 0 || classBlocks.length === 0)) {
    addViolation(violations, "STRATEGY_GROUP_SHAPE_MISMATCH", "G6 (classification combination) requires 0 text_blocks and >=1 class_blocks.", "Remove text_blocks or choose G1-G4.");
  } else if (["G1", "G2", "G3", "G4"].includes(strategyGroup) && (classBlocks.length === 0 || textBlocks.length === 0)) {
    addViolation(violations, "STRATEGY_GROUP_SHAPE_MISMATCH", `${strategyGroup} requires both class_blocks (>=1) and text_blocks (>=1).`, "Provide both blocks or use G5/G6.");
  }
  if (level === "L1" && classBlocks.length + textBlocks.length > L1_MAX_AND_BLOCKS) {
    addViolation(violations, "L1_TOO_MANY_AND_BLOCKS", `L1 allows at most ${L1_MAX_AND_BLOCKS} AND blocks (got ${classBlocks.length + textBlocks.length}).`, "Drop secondary constraints or switch to L2.");
  }

  // 2. Classification provenance & CPC rules
  const renderedClassBlocks = [];
  const usedClassMeanings = [];
  const usedExtraVerified = [];
  let totalCodesCount = 0;
  let maxUniqueCodesInOneBlock = 0;
  let hasBroadScope = false;
  let currentMinDepth = Infinity;

  for (const cb of classBlocks) {
    const codes = Array.isArray(cb?.codes) ? cb.codes : [];
    if (codes.length === 0) {
      addViolation(violations, "EMPTY_CLASS_BLOCK", "Each class_block must contain at least one code.", "Provide codes: [{ code, system?, scope? }].");
      continue;
    }
    const parts = [];
    const blockCodeSet = new Set();
    for (const entry of codes) {
      totalCodesCount += 1;
      let normCode;
      try {
        normCode = normalizeClassificationCode(entry?.code);
      } catch (err) {
        addViolation(violations, "INVALID_CLASSIFICATION", err.message, "Remove whitespace and IPC:/CPC:/IC: prefixes.");
        continue;
      }
      blockCodeSet.add(normCode);
      if (!CLASS_CODE_SHAPE_RE.test(normCode)) {
        addViolation(violations, "INVALID_CLASSIFICATION", `Classification code '${normCode}' does not match IPC/CPC format.`, "Verify the code via classification_query.", normCode);
        continue;
      }
      const verified = ctx.verifiedCodes.get(normCode);
      const isCpcOnly = CPC_ONLY_RE.test(normCode);
      const explicitSys = entry?.system ? String(entry.system).trim().toUpperCase() : "";
      const inferredSys = explicitSys || (isCpcOnly ? "CPC" : (verified?.systems.has("IC") ? "IC" : (verified?.systems.has("CPC") ? "CPC" : "IC")));
      if (inferredSys !== "IC" && inferredSys !== "CPC") {
        addViolation(violations, "INVALID_CLASSIFICATION", `Unsupported system '${entry?.system}' for '${normCode}'.`, "Use 'IC' or 'CPC'.", normCode);
        continue;
      }
      if (isCpcOnly && inferredSys === "IC") {
        addViolation(violations, "CPC_ONLY_CODE_WITH_IC", `Code '${normCode}' is CPC-only (Y section or 2000-series) and cannot use /IC.`, `Use system='CPC' for '${normCode}'.`, normCode);
      }
      if (!verified) {
        addViolation(violations, "UNVERIFIED_CLASS_CODE", `Classification code '${normCode}' is not in saved search_elements trees or verified_class_codes.`, "Verify it via classification_query and pass it in extra_verified_codes with its official meaning.", normCode);
      } else {
        usedClassMeanings.push(...verified.meanings);
        if (verified.minDepth < currentMinDepth) currentMinDepth = verified.minDepth;
        const extra = ctx.candidateExtraVerified.get(`${normCode}|${inferredSys}`);
        if (extra) usedExtraVerified.push(extra);
      }
      const scope = String(entry?.scope ?? "EXACT").toUpperCase();
      if (!CLASS_SCOPES.has(scope)) {
        addViolation(violations, "INVALID_CLASSIFICATION", `Unsupported classification scope '${entry?.scope}'.`, "Use EXACT, HIGH, LOW, or SAME.", normCode);
        continue;
      }
      if (scope === "HIGH" || scope === "SAME" || scope === "LOW") hasBroadScope = true;
      parts.push(scope === "EXACT" ? `${normCode}/${inferredSys}` : `${normCode}/${scope}/${inferredSys}`);
    }
    if (blockCodeSet.size > maxUniqueCodesInOneBlock) maxUniqueCodesInOneBlock = blockCodeSet.size;
    if (parts.length > 0) renderedClassBlocks.push(parts.length === 1 ? parts[0] : `(${parts.join(" OR ")})`);
  }

  if (strategyGroup === "G6" && totalCodesCount === 1 && !String(args?.degenerate_g6_reason ?? "").trim()) {
    addViolation(violations, "DEGENERATE_G6_REQUIRES_REASON", "Single-code G6 query requires degenerate_g6_reason explaining why no residual feature exists.", "Add a second dimension class_block or provide degenerate_g6_reason.");
  }

  const prevRounds = plainRows(
    db.prepare("SELECT round, level, query, total_hits FROM search_rounds WHERE case_id = ? AND claim_no = ? AND database = ? ORDER BY round ASC").all(caseId, claimNo, database),
  );
  const problemEffectRoles = new Set(["problem", "effect"]);
  const hasProblemOrEffectBlock = textBlocks.some((tb) => hasOperandRole(tb, problemEffectRoles));
  if (level === "L3" && classBlocks.length > 0 && !String(args?.broadening_reason ?? "").trim() && !hasProblemOrEffectBlock) {
    const priorNarrow = prevRounds.some((r) => r.level === "L1" || r.level === "L2");
    const lastRound = prevRounds.at(-1);
    const prevAndCount = lastRound
      ? String(lastRound.query ?? "").replace(/"[^"]*"/g, '""').split(/\s+AND\s+/i).length - 1
      : 0;
    const reducedTextBlocks = lastRound ? (prevAndCount > classBlocks.length + textBlocks.length + extraFilters.length) : false;
    if (priorNarrow && !hasBroadScope && currentMinDepth >= 5 && maxUniqueCodesInOneBlock < 3 && !reducedTextBlocks) {
      addViolation(violations, "L3_CLASS_NOT_BROADENED", "L3 query with subgroup classifications should broaden via HIGH/LOW/SAME scope, >=3 OR'd codes in one class block, fewer AND blocks, a main-group/parent code, a problem/effect block, or broadening_reason.", "Broaden classification scope/depth, OR additional class codes in one block, reduce AND blocks, switch text_blocks/operand role to 'problem'/'effect', or pass broadening_reason.");
    }
  }

  // 3. Text blocks, unit hygiene, and classification meaning restatement gate
  const classMeaningTokens = extractMeaningTokens(usedClassMeanings, { isChinese: isChineseDb });
  const renderedTextBlocks = [];
  for (let bIdx = 0; bIdx < textBlocks.length; bIdx += 1) {
    const tb = textBlocks[bIdx];
    const fid = String(tb?.feature_id ?? "").trim();
    if (!fid) {
      addViolation(violations, "MISSING_FEATURE_ID", `text_blocks[${bIdx}] must specify feature_id.`, "Bind each text block to a residual feature_id.");
    } else if (ctx.allFeatureIds.size > 0 && !ctx.allFeatureIds.has(fid)) {
      addViolation(violations, "UNKNOWN_FEATURE_ID", `Unknown feature_id '${fid}' in text_blocks[${bIdx}].`, "Use feature_id values from target_features.");
    } else if (classBlocks.length > 0 && covered.includes(fid)) {
      addViolation(violations, "COVERED_FEATURE_IN_TEXT_BLOCK", `text_blocks[${bIdx}] references covered feature '${fid}' while class_blocks are present.`, "Move residual features into text_blocks or use an anchor operand combined with residual terms.", fid);
    }
    const role = tb?.role === undefined ? "residual" : String(tb.role).trim().toLowerCase();
    if (!TEXT_ROLES.has(role)) {
      addViolation(violations, "INVALID_TEXT_BLOCK_ROLE", `Unsupported role '${tb?.role}' in text_blocks[${bIdx}].`, "Use residual, anchor, problem, or effect.", fid);
    }
    if (level === "L1" && (role === "problem" || role === "effect")) {
      addViolation(violations, "L1_EFFECT_OR_PROBLEM_FORBIDDEN", `text_blocks[${bIdx}] uses role='${role}' in L1 narrow query.`, "Move problem/effect blocks to L3.", fid);
    }
    const operands = Array.isArray(tb?.operands) ? tb.operands : [];
    if (operands.length === 0) {
      addViolation(violations, "EMPTY_TEXT_BLOCK", `text_blocks[${bIdx}] has no operands.`, "Provide at least one unit or phrase operand.");
      continue;
    }

    const rawBlockField = tb?.field ? String(tb.field).trim().toUpperCase() : "DEFAULT";
    const blockField = rawBlockField === "DEFAULT" ? textField : rawBlockField;
    if (dbPolicy && !dbPolicy.allowedTextFields.includes(blockField)) {
      addViolation(
        violations,
        "DATABASE_FIELD_MISMATCH",
        `text_blocks[${bIdx}] requests field '${blockField}' which is not allowed for ${database} (allowed: ${dbPolicy.allowedTextFields.join(", ")}).`,
        `Use one of ${dbPolicy.allowedTextFields.join(", ")} for ${database}.`,
        fid,
      );
    }

    const unitStats = [];
    const blockState = { ctx, database, isChineseDb, isEnglishDb, level, globalExemptions, violations, warnings, unitStats, defaultRole: role === "anchor" ? "anchor" : role, isSingleUnitBlock: operands.length === 1 && (operands[0]?.kind === "unit" || Array.isArray(operands[0]?.terms)), inProximityPhrase: false, inExclusionBranch: false };
    const tbAliases = Array.isArray(tb?.fused_aliases) ? tb.fused_aliases : [];
    const rootNode = operands.length === 1
      ? (tbAliases.length > 0 && operands[0] && Array.isArray(operands[0].operands)
        ? { ...operands[0], fused_aliases: [...(Array.isArray(operands[0].fused_aliases) ? operands[0].fused_aliases : []), ...tbAliases] }
        : operands[0])
      : { kind: "phrase", label: fid || `block${bIdx}`, role: blockState.defaultRole, operator: tb.operator, operands, fused_aliases: tb.fused_aliases };
    if (operands.length === 1 && tbAliases.length > 0 && !(operands[0] && Array.isArray(operands[0].operands))) {
      warnings.push(`text_blocks[${bIdx}] specifies fused_aliases on a single non-phrase operand; move fused_aliases onto a phrase operand or into the unit's terms.`);
    }
    const compiled = compileOperand(rootNode, blockState, 0);

    let exclRendered = "";
    let exclOp = "";
    if (tb?.exclude_within !== undefined && tb?.exclude_within !== null) {
      const ew = tb.exclude_within;
      exclOp = String(ew?.operator ?? "").trim().toUpperCase();
      const joinOp = String(ew?.join_operator ?? "OR").trim().toUpperCase();
      const ewOperands = Array.isArray(ew?.operands) ? ew.operands : [];
      if (!EXCLUSION_OPS.has(exclOp) || (joinOp !== "OR" && joinOp !== "AND") || ewOperands.length === 0) {
        addViolation(
          violations,
          "INVALID_EXCLUSION_BLOCK",
          `text_blocks[${bIdx}].exclude_within must specify operator in [${[...EXCLUSION_OPS].join(", ")}], join_operator in [OR, AND], and non-empty operands.`,
          "Use exclude_within: { operator: 'NOTS', join_operator: 'OR'|'AND', operands: [{ kind: 'unit', label: '...', terms: [...] }] }.",
          fid,
        );
      } else if (ewOperands.length > 1 && joinOp === "AND") {
        const parts = [];
        for (const child of ewOperands) {
          const compiledChild = compileOperand(
            child,
            { ...blockState, isSingleUnitBlock: false, inExclusionBranch: true },
            0,
          );
          if (compiledChild.rendered) parts.push(compiledChild.rendered);
        }
        if (parts.length > 0) {
          exclRendered = parts.length === 1 ? (parts[0].startsWith("(") && parts[0].endsWith(")") ? parts[0] : `(${parts[0]})`) : `(${parts.join(" AND ")})`;
        }
      } else {
        const ewNode = ewOperands.length === 1
          ? ewOperands[0]
          : { kind: "phrase", label: `${fid || bIdx}_excl`, operator: joinOp, operands: ewOperands };
        const ewCompiled = compileOperand(
          ewNode,
          { ...blockState, isSingleUnitBlock: false, inExclusionBranch: true },
          0,
        );
        if (ewCompiled.rendered) {
          exclRendered = ewCompiled.rendered.startsWith("(") && ewCompiled.rendered.endsWith(")")
            ? ewCompiled.rendered
            : `(${ewCompiled.rendered})`;
        }
      }
    }

    const confirmNonRestatement = String(tb?.confirm_non_restatement_reason ?? "").trim();
    if (classBlocks.length > 0 && unitStats.length > 0 && !confirmNonRestatement) {
      const residualUnits = unitStats.filter((u) => u.role !== "anchor");
      if (residualUnits.length === 0) {
        addViolation(violations, narrowingFromHits >= MAX_RETAINED_HITS ? "NARROW_BY_RESTATEMENT" : "CLASS_RESTATEMENT_BLOCK", `text_blocks[${bIdx}] contains only anchor operands restating the classification.`, "Add at least one residual-feature unit alongside the anchor, or drop this text block.", fid);
      } else if (classMeaningTokens.size > 0) {
        const allUnitsRestate = residualUnits.every((u) => {
          if (u.terms.length === 0) return false;
          const overlapCount = u.terms.filter((t) => termOverlapsMeaning(t, classMeaningTokens)).length;
          return overlapCount / u.terms.length >= 0.5;
        });
        if (allUnitsRestate) {
          addViolation(violations, narrowingFromHits >= MAX_RETAINED_HITS ? "NARROW_BY_RESTATEMENT" : "CLASS_MEANING_RESTATEMENT", `text_blocks[${bIdx}] (${fid}) appears to restate the classification tree meaning without adding residual concepts.`, "Replace with distinguishing residual means/structure/parameters, mark restated unit role='anchor' alongside a residual unit, or pass confirm_non_restatement_reason.", fid);
        }
      }
    }

    if (compiled.rendered) {
      const positiveInner = compiled.rendered.startsWith("(") && compiled.rendered.endsWith(")") ? compiled.rendered : `(${compiled.rendered})`;
      const fullInner = exclRendered ? `(${positiveInner} ${exclOp} ${exclRendered})` : positiveInner;
      renderedTextBlocks.push(`${fullInner}/${blockField}`);
    }
  }

  // 4. Optional extra filters (PA/IN/PN) and NOT terms
  const renderedExtras = [];
  for (const ef of extraFilters) {
    const field = String(ef?.field ?? "").trim().toUpperCase();
    const rawTerms = Array.isArray(ef?.terms) ? ef.terms.map(stripQuotes).filter(Boolean) : [];
    if (!EXTRA_FIELDS.has(field) || rawTerms.length === 0) {
      addViolation(violations, "INVALID_EXTRA_FILTER", `Invalid extra_filter field='${ef?.field}' or empty terms.`, "Use field in ['PA','IN','PN'] with non-empty terms.");
      continue;
    }
    const okTerms = rawTerms.filter((t) => {
      if (t.includes('"')) {
        addViolation(violations, "INVALID_TERM_SYNTAX", `extra_filter term '${t}' must not contain double quotes.`, "Remove embedded quotes from assignee/inventor/publication filter values.", `extra_filter:${field}`);
        return false;
      }
      return checkLanguage(t, { database, isChineseDb, isEnglishDb, violations, context: `extra_filter:${field}`, allowChinese: field === "PA" || field === "IN" });
    });
    if (okTerms.length > 0) {
      const formatted = okTerms.map((t) => formatFusionTerm(t, { quoteSpaces: true }));
      renderedExtras.push(formatted.length === 1 ? `${formatted[0]}/${field}` : `(${formatted.join(" OR ")})/${field}`);
    }
  }

  const cleanedNotTerms = notTerms.map(stripQuotes).filter(Boolean);
  let notClause = "";
  if (cleanedNotTerms.length > 0) {
    const okNot = [];
    const seenNot = new Set();
    for (const t of cleanedNotTerms) {
      const k = t.toLowerCase();
      if (seenNot.has(k)) continue;
      seenNot.add(k);
      if (!validateTermSyntax(t, { violations, context: "not_terms" })) continue;
      if (!checkLanguage(t, { database, isChineseDb, isEnglishDb, violations, context: "not_terms" })) continue;
      const atomic = checkAtomicTerm(t, { lang: isChineseDb ? "zh" : "en", exemptionMap: globalExemptions, inProximityPhrase: false });
      if (!atomic.ok) {
        addViolation(violations, atomic.rule, atomic.detail, atomic.hint, `not_terms:${t}`);
        continue;
      }
      okNot.push(t);
    }
    if (okNot.length > 1) {
      for (const s of findOrSubsumptions(okNot, { isChinese: isChineseDb })) {
        addViolation(
          violations,
          "OR_SUBSUMPTION_REDUNDANT",
          s.reason,
          `Keep only the intended level ('${s.broader}' or '${s.narrower}') in not_terms.`,
          `not_terms:${s.broader}|${s.narrower}`,
        );
      }
    }
    if (okNot.length > 0) {
      const formatted = okNot.map((t) => formatFusionTerm(t));
      notClause = formatted.length === 1 ? `${formatted[0]}/${textField}` : `(${formatted.join(" OR ")})/${textField}`;
    }
  }

  // 5. Assemble canonical Boolean query with explicit NOT grouping
  const andParts = [...renderedClassBlocks, ...renderedTextBlocks, ...renderedExtras];
  let compiledQuery = "";
  if (andParts.length > 0) {
    const base = andParts.join(" AND ");
    compiledQuery = notClause
      ? `((${base}) NOT ${notClause}) AND PD < "${ctx.cutoffDate}"`
      : `${base} AND PD < "${ctx.cutoffDate}"`;
  }

  // 6. Cross-round duplicate / proximity-only check
  if (compiledQuery && prevRounds.length > 0) {
    const normCurrent = normalizeQueryForDup(compiledQuery);
    const dup = prevRounds.find((r) => normalizeQueryForDup(r.query) === normCurrent);
    if (dup) {
      addViolation(violations, "DUPLICATE_PREVIOUS_QUERY", `Compiled query duplicates round ${dup.round} for ${database}.`, "Change classifications, residual concepts, or logical structure.");
    } else if (narrowingFromHits < MAX_RETAINED_HITS) {
      const last = prevRounds.at(-1);
      const allowWidenFromZero = Number(last.total_hits) === 0 && isStrictlyWiderProximity(last.query, compiledQuery);
      if (!allowWidenFromZero && isProximityOnlyDiff(last.query, compiledQuery)) {
        addViolation(violations, "PROXIMITY_ONLY_CHANGE", `Compiled query differs from round ${last.round} only in proximity distances (nD/nW).`, `Change terms, classifications, or logical structure (distance-only change allowed only when narrowing_from_hits >= ${MAX_RETAINED_HITS} or widening from a 0-hit round).`);
      }
    }
  }

  if (violations.length > 0) {
    fail("QUERY_QUALITY_FAILED", `Query failed ${violations.length} quality gate rule(s). Fix all violations and recompile.`, { violations, warnings });
  }

  if (usedExtraVerified.length > 0) {
    const now = Date.now();
    withImmediateTransaction(db, () => {
      const insert = db.prepare(`
        INSERT OR IGNORE INTO verified_class_codes (
          case_id, claim_no, code, system, meaning, source, created_at
        ) VALUES (?, ?, ?, ?, ?, 'classification_query', ?)
      `);
      for (const item of usedExtraVerified) {
        insert.run(caseId, claimNo, item.code, item.system, item.meaning, now);
      }
    });
  }

  const craftSuggestions = analyzeQueryCraft({
    database,
    strategyGroup,
    isEnglishDb,
    textBlocks,
    notTerms,
  });

  return {
    ok: true,
    case_id: caseId,
    claim_no: claimNo,
    database,
    level,
    strategy_group: strategyGroup,
    query: compiledQuery,
    query_summary: String(args?.query_summary ?? "").trim() || `${level}/${strategyGroup}: ${compiledQuery.slice(0, 120)}`,
    covered_features: covered,
    residual_features: residual,
    warnings,
    craft_suggestions: craftSuggestions,
  };
}
