/**
 * Single source of truth for feature semantic anchoring (`semantic_spec`),
 * disclosure-mode taxonomy, citation hygiene, and deterministic X/Y/A
 * evaluation validation.
 */
import { resolveRequiredCoverFeatures } from "./claim-graph.mjs";
import { WORKFLOW_CONFIG } from "./config.mjs";
import { fail } from "./errors.mjs";

export const EVALUATION_STATUSES = Object.freeze(["disclosed", "disclosed_ck", "not_disclosed"]);
export const DISCLOSURE_MODES = Object.freeze(["explicit", "substantive", "direct_substitution"]);
export const FIELD_PROXIMITIES = Object.freeze(["same", "adjacent", "distant", "unknown"]);
export const PROBLEM_ALIGNMENTS = Object.freeze(["same", "related", "unrelated", "unknown"]);
export const D1_FITNESS_LEVELS = Object.freeze(["strong", "moderate", "poor", "unknown"]);

const FIELD_PROXIMITY_SET = new Set(FIELD_PROXIMITIES);
const PROBLEM_ALIGNMENT_SET = new Set(PROBLEM_ALIGNMENTS);
const D1_FITNESS_SET = new Set(D1_FITNESS_LEVELS);
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/g;

const MAX_QUOTE_LENGTH = 400;

/**
 * Validate optional examiner document-level suitability profile (`doc_profile`).
 * Omitted/null profiles degrade to `"unknown"` defaults unless `requireExplicit` is true.
 */
export function validateDocProfile(rawProfile, { requireExplicit = false } = {}) {
  const defaults = {
    field_proximity: "unknown",
    problem_alignment: "unknown",
    d1_fitness: "unknown",
    combination_barriers: "",
  };
  if (rawProfile === undefined || rawProfile === null) {
    if (requireExplicit) {
      return {
        value: defaults,
        violations: [{
          rule: "MISSING_DOC_PROFILE",
          detail: "doc_profile is required for valuable evaluations with explicit field_proximity, problem_alignment, and d1_fitness (cannot be omitted or 'unknown').",
        }],
      };
    }
    return { value: defaults, violations: [] };
  }
  if (!isPlainObject(rawProfile)) {
    return {
      value: defaults,
      violations: [{
        rule: "INVALID_DOC_PROFILE",
        detail: "doc_profile must be an object containing field_proximity, problem_alignment, d1_fitness, and optional combination_barriers.",
      }],
    };
  }
  const allowedKeys = new Set(["field_proximity", "problem_alignment", "d1_fitness", "combination_barriers"]);
  const violations = [];
  for (const key of Object.keys(rawProfile)) {
    if (!allowedKeys.has(key)) {
      violations.push({
        rule: "INVALID_DOC_PROFILE",
        detail: `doc_profile contains unknown key '${key}'. Allowed keys: ${[...allowedKeys].join(", ")}.`,
      });
    }
  }
  const readEnum = (field, allowedSet) => {
    if (rawProfile[field] === undefined || rawProfile[field] === null || rawProfile[field] === "") {
      if (requireExplicit) {
        violations.push({
          rule: "INCOMPLETE_DOC_PROFILE",
          detail: `doc_profile.${field} must be explicitly set (not 'unknown') for valuable evaluations.`,
        });
      }
      return "unknown";
    }
    const val = typeof rawProfile[field] === "string" ? rawProfile[field].trim().toLowerCase() : "";
    if (!allowedSet.has(val)) {
      violations.push({
        rule: "INVALID_DOC_PROFILE",
        detail: `doc_profile.${field} must be one of [${[...allowedSet].join(", ")}]; got '${String(rawProfile[field])}'.`,
      });
      return "unknown";
    }
    if (requireExplicit && val === "unknown") {
      violations.push({
        rule: "INCOMPLETE_DOC_PROFILE",
        detail: `doc_profile.${field} must be explicitly set (not 'unknown') for valuable evaluations.`,
      });
    }
    return val;
  };
  const fieldProximity = readEnum("field_proximity", FIELD_PROXIMITY_SET);
  const problemAlignment = readEnum("problem_alignment", PROBLEM_ALIGNMENT_SET);
  const d1Fitness = readEnum("d1_fitness", D1_FITNESS_SET);

  let combinationBarriers = "";
  if (rawProfile.combination_barriers !== undefined && rawProfile.combination_barriers !== null) {
    if (typeof rawProfile.combination_barriers !== "string") {
      violations.push({
        rule: "INVALID_DOC_PROFILE",
        detail: "doc_profile.combination_barriers must be a string.",
      });
    } else {
      combinationBarriers = rawProfile.combination_barriers.replace(CONTROL_CHAR_RE, "").trim();
      const maxLen = WORKFLOW_CONFIG.readerAndLeases.maxCombinationBarriersLength;
      if (combinationBarriers.length > maxLen) {
        violations.push({
          rule: "INVALID_DOC_PROFILE",
          detail: `doc_profile.combination_barriers exceeds ${maxLen} characters.`,
        });
      }
    }
  }

  return {
    value: {
      field_proximity: fieldProximity,
      problem_alignment: problemAlignment,
      d1_fitness: d1Fitness,
      combination_barriers: combinationBarriers,
    },
    violations,
  };
}

export const STATUS_POLICY = Object.freeze({
  disclosed: Object.freeze({
    allowedModes: Object.freeze(["explicit", "substantive"]),
    defaultMode: "explicit",
    requiresParagraphs: true,
    requiresSummary: true,
    requiresCommonKnowledge: false,
    forbidsCommonKnowledge: true,
    forbidsGapNote: true,
  }),
  disclosed_ck: Object.freeze({
    allowedModes: Object.freeze(["direct_substitution"]),
    defaultMode: "direct_substitution",
    requiresParagraphs: true,
    requiresSummary: true,
    requiresCommonKnowledge: true,
    forbidsCommonKnowledge: false,
    forbidsGapNote: true,
  }),
  not_disclosed: Object.freeze({
    allowedModes: Object.freeze([""]),
    defaultMode: "",
    requiresParagraphs: false,
    requiresSummary: false,
    requiresCommonKnowledge: false,
    forbidsCommonKnowledge: true,
    forbidsGapNote: false,
  }),
});

export const GIST_LEAK_RE = /\[\d{2,5}\]|第\s*\d{1,5}\s*段|说明书|理解发明|特征基准|(?<![\d.])6-2(?![\d.])|权利要求\s*\d+|(?<![加赋授特股产债主维期职侵越弃霸集分用有利])权\s*\d+|\bClaims?\s*\d+/iu;
export const CITATION_SOURCE_LEAK_RE = /(?:权利要求\s*\d+|(?<![加赋授特股产债主维期职侵越弃霸集分用有利])权\s*\d+|附图\s*\d+|第\s*\d+\s*(?:幅|张)?(?:流程|结构|示意|框)?图|(?:如|参[见考]|见|由|从|结合|在|该|此|按|据|根据|参照)(?:流程|结构|示意|框)?图\s*\d+|(?:^|[^\p{Script=Han}])(?:流程|结构|示意|框)?图\s*\d+|\bFigs?(?:ures?|\.)?\s*\d+|\bClaims?\s*\d+|(?:in|see|per|from)\s+the\s+abstract\b|\bAbstract\b(?=\s*[:：]|\s*$)|(?:说明书摘要|(?<=参考|参见|参看|见|据|根据|由|在|对比文件|该)摘要)(?:部分|中|所述|记载|公开|可知|[:：]|$)|(?:^摘要\s*[:：])|(?:^|[\s，。；、（(])摘要(?:部分|中|所述|记载|公开|可知))/iu;
export const PARAGRAPH_REF_LEAK_RE = /\[\d{2,5}\]|第\s*\d{1,5}\s*段|\d{4,5}\s*段|¶\s*\d+|\bpara(?:graph)?\.?\s*\d+/iu;
export const PARAGRAPH_RANGE_RE = /^(?:\[(\d{4,5})\]|(\d{4,5}))(?:\s*[-–~]\s*(?:\[(\d{4,5})\]|(\d{4,5})))?$/;

const PLACEHOLDER_EQUIV_RE = /^(?:无|暂无|略|同上|见上|none|n\/a|na|null|-+|—+)$/iu;
const SEMANTIC_SPEC_KEYS = new Set(["meaning_and_role", "essential_elements", "non_essential_variations"]);
const MAX_SPEC_TEXT_LENGTH = 2000;
const MAX_SPEC_ELEMENT_LENGTH = 1000;

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isPlaceholderEquivalence(text) {
  return PLACEHOLDER_EQUIV_RE.test(String(text ?? "").trim());
}

/** Strip paragraph references such as `[0032]`, `第12段`, or `para. 12` from text injected across agent boundaries. */
export function stripParagraphRefs(text) {
  if (typeof text !== "string" || !text) return "";
  return text.replace(new RegExp(PARAGRAPH_REF_LEAK_RE.source, "giu"), "").replace(/\s{2,}/g, " ").trim();
}

/** Normalize a description paragraph ref such as `0012` or `[0011]-[0013]`, collapsing `[0012]-[0012]` to `[0012]`. */
export function normalizeParagraphRef(raw) {
  const text = String(raw ?? "").trim();
  const match = PARAGRAPH_RANGE_RE.exec(text);
  if (!match) return null;
  const start = match[1] ?? match[2];
  const end = match[3] ?? match[4];
  if (end !== undefined) {
    if (Number(start) > Number(end)) return null;
    if (Number(start) === Number(end)) return `[${start}]`;
    return `[${start}]-[${end}]`;
  }
  return `[${start}]`;
}

/**
 * Validate an optional open-ended feature `semantic_spec` anchor.
 * Enforces only the 3 top-level domain-agnostic slots and forbids `[NNNN]` /
 * workflow-process leaks so downstream readers never confuse application and
 * prior-art paragraph numbers.
 */
export function validateSemanticSpec(rawSpec, featureId) {
  if (rawSpec === undefined || rawSpec === null) {
    return { value: null, violations: [] };
  }
  const violations = [];
  if (!isPlainObject(rawSpec)) {
    return {
      value: null,
      violations: [{
        rule: "INVALID_SEMANTIC_SPEC",
        detail: `feature ${featureId} semantic_spec must be an object containing meaning_and_role, essential_elements, and non_essential_variations.`,
      }],
    };
  }

  for (const key of Object.keys(rawSpec)) {
    if (!SEMANTIC_SPEC_KEYS.has(key)) {
      violations.push({
        rule: "INVALID_SEMANTIC_SPEC",
        detail: `feature ${featureId} semantic_spec contains unknown key '${key}'. Allowed keys: ${[...SEMANTIC_SPEC_KEYS].join(", ")}.`,
      });
    }
  }

  const checkTextSlot = (field) => {
    const raw = rawSpec[field];
    if (typeof raw !== "string" || !raw.trim()) {
      violations.push({
        rule: "INVALID_SEMANTIC_SPEC",
        detail: `feature ${featureId} semantic_spec.${field} must be a non-empty string.`,
      });
      return "";
    }
    const trimmed = raw.trim();
    if (trimmed.length > MAX_SPEC_TEXT_LENGTH) {
      violations.push({
        rule: "INVALID_SEMANTIC_SPEC",
        detail: `feature ${featureId} semantic_spec.${field} exceeds ${MAX_SPEC_TEXT_LENGTH} characters.`,
      });
    }
    if (GIST_LEAK_RE.test(trimmed)) {
      violations.push({
        rule: "SEMANTIC_SPEC_PROCESS_LEAK",
        detail: `feature ${featureId} semantic_spec.${field} must not contain paragraph citations ([NNNN]) or workflow/claim references.`,
        snippet: trimmed.slice(0, 80),
      });
    }
    return trimmed;
  };

  const meaningAndRole = checkTextSlot("meaning_and_role");
  const nonEssentialVariations = checkTextSlot("non_essential_variations");

  const essentialElements = [];
  const seenElements = new Set();
  const rawElements = rawSpec.essential_elements;
  if (!Array.isArray(rawElements) || rawElements.length === 0) {
    violations.push({
      rule: "INVALID_SEMANTIC_SPEC",
      detail: `feature ${featureId} semantic_spec.essential_elements must be a non-empty array of strings.`,
    });
  } else {
    for (let i = 0; i < rawElements.length; i += 1) {
      const item = rawElements[i];
      if (typeof item !== "string" || !item.trim()) {
        violations.push({
          rule: "INVALID_SEMANTIC_SPEC",
          detail: `feature ${featureId} semantic_spec.essential_elements[${i}] must be a non-empty string.`,
        });
        continue;
      }
      const trimmed = item.trim();
      if (trimmed.length > MAX_SPEC_ELEMENT_LENGTH) {
        violations.push({
          rule: "INVALID_SEMANTIC_SPEC",
          detail: `feature ${featureId} semantic_spec.essential_elements[${i}] exceeds ${MAX_SPEC_ELEMENT_LENGTH} characters.`,
        });
      }
      if (GIST_LEAK_RE.test(trimmed)) {
        violations.push({
          rule: "SEMANTIC_SPEC_PROCESS_LEAK",
          detail: `feature ${featureId} semantic_spec.essential_elements[${i}] must not contain paragraph citations ([NNNN]) or workflow/claim references.`,
          snippet: trimmed.slice(0, 80),
        });
      }
      if (!seenElements.has(trimmed)) {
        seenElements.add(trimmed);
        essentialElements.push(trimmed);
      }
    }
  }

  if (violations.length > 0) {
    return { value: null, violations };
  }
  return {
    value: {
      meaning_and_role: meaningAndRole,
      essential_elements: essentialElements,
      non_essential_variations: nonEssentialVariations,
    },
    violations: [],
  };
}

/**
 * Parse persisted `claim_features.semantic_spec_json`, returning `null` when
 * absent, corrupted, containing unknown keys, or missing any valid item in
 * `essential_elements` (avoiding showing a dangerously truncated checklist).
 */
export function parseSemanticSpecJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  for (const key of Object.keys(parsed)) {
    if (!SEMANTIC_SPEC_KEYS.has(key)) return null;
  }
  const meaningAndRole = typeof parsed.meaning_and_role === "string" ? parsed.meaning_and_role.trim() : "";
  const nonEssentialVariations = typeof parsed.non_essential_variations === "string"
    ? parsed.non_essential_variations.trim()
    : "";
  if (!meaningAndRole || !nonEssentialVariations || !Array.isArray(parsed.essential_elements) || parsed.essential_elements.length === 0) {
    return null;
  }
  const essentialElements = [];
  const seen = new Set();
  for (const item of parsed.essential_elements) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (!trimmed) return null;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      essentialElements.push(trimmed);
    }
  }
  return {
    meaning_and_role: meaningAndRole,
    essential_elements: essentialElements,
    non_essential_variations: nonEssentialVariations,
  };
}

/** Resolve and validate orthogonal `disclosure_mode` against `status` policy. */
export function resolveDisclosureMode({ status, rawMode, equivalenceNote }) {
  const policy = STATUS_POLICY[status];
  if (!policy) {
    return {
      ok: false,
      rule: "INVALID_STATUS",
      detail: `Unsupported evaluation status '${status}'.`,
    };
  }
  const mode = typeof rawMode === "string" ? rawMode.trim() : "";
  const equiv = typeof equivalenceNote === "string" ? equivalenceNote.trim() : "";
  if (status === "not_disclosed") {
    if (mode) {
      return {
        ok: false,
        rule: "UNEXPECTED_DISCLOSURE_MODE",
        detail: `not_disclosed feature must not set disclosure_mode (got '${mode}').`,
      };
    }
    return { ok: true, mode: "" };
  }
  if (!mode) {
    if (status === "disclosed" && equiv && !isPlaceholderEquivalence(equiv)) {
      return { ok: true, mode: "substantive" };
    }
    return { ok: true, mode: policy.defaultMode };
  }
  if (!policy.allowedModes.includes(mode)) {
    return {
      ok: false,
      rule: "INVALID_DISCLOSURE_MODE",
      detail: `status='${status}' only allows disclosure_mode in [${policy.allowedModes.join(", ")}]; got '${mode}'.`,
    };
  }
  return { ok: true, mode };
}

function readOptionalStringField(entry, field, fid, violations) {
  const raw = entry?.[field];
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    violations.push({
      feature_id: fid,
      rule: "INVALID_FIELD_TYPE",
      detail: `${field} on feature '${fid}' must be a string.`,
    });
    return "";
  }
  return raw.trim();
}

/**
 * Validate per-feature evaluation rows, enforce `[NNNN]` description-only
 * citations and substantive-equivalence justification rules, and
 * deterministically compute `verdict_type` (`X` / `Y` / `A`).
 */
export function validateAndComputeEvaluation({ targetFeatures, allFeatureIds, evaluations, preSearchCkIds = new Set() }) {
  if (!Array.isArray(evaluations) || evaluations.length === 0) {
    fail("INVALID_EVALUATION", "evaluations must be a non-empty array covering all target claim features.");
  }
  const allSet = new Set(allFeatureIds);
  const targetIds = targetFeatures.map((f) => String(f.feature_id));
  const ckSet = preSearchCkIds instanceof Set ? preSearchCkIds : new Set(preSearchCkIds ?? []);
  const activeTargetIds = targetIds.filter((id) => !ckSet.has(id));
  const activeTargetFeatures = targetFeatures.filter((f) => !ckSet.has(String(f.feature_id)));
  // Any active non-`.0`, non-`certain_ck` feature classifies as Y; disclosing only `.0` preamble stays A.
  const inventiveSet = new Set(
    resolveRequiredCoverFeatures(activeTargetFeatures).map((f) => String(f.feature_id)),
  );
  const seen = new Set();
  const violations = [];
  const normalized = [];
  const byId = new Map();

  for (const entry of evaluations) {
    const fid = typeof entry?.feature_id === "string" ? entry.feature_id.trim() : "";
    if (!allSet.has(fid)) {
      violations.push({ feature_id: fid, rule: "UNKNOWN_FEATURE_ID", detail: `Unknown feature_id '${String(entry?.feature_id ?? "")}'.` });
      continue;
    }
    if (seen.has(fid)) {
      violations.push({ feature_id: fid, rule: "DUPLICATE_FEATURE_ID", detail: `Duplicate evaluation for '${fid}'.` });
      continue;
    }
    seen.add(fid);

    const status = typeof entry?.status === "string" ? entry.status.trim() : "";
    const policy = STATUS_POLICY[status];
    if (!policy) {
      violations.push({
        feature_id: fid,
        rule: "INVALID_STATUS",
        detail: `status must be 'disclosed', 'disclosed_ck', or 'not_disclosed' (no 'partial'); got '${String(entry?.status ?? "")}'.`,
      });
      continue;
    }

    const summary = readOptionalStringField(entry, "summary", fid, violations);
    const quote = readOptionalStringField(entry, "quote", fid, violations).replace(CONTROL_CHAR_RE, "").trim();
    if (quote.length > MAX_QUOTE_LENGTH) {
      violations.push({
        feature_id: fid,
        rule: "INVALID_QUOTE",
        detail: `quote on feature '${fid}' exceeds ${MAX_QUOTE_LENGTH} characters.`,
      });
    }
    const commonKnowledge = readOptionalStringField(entry, "common_knowledge", fid, violations);
    const rawMode = readOptionalStringField(entry, "disclosure_mode", fid, violations);
    const equivalenceNote = readOptionalStringField(entry, "equivalence_note", fid, violations);
    const gapNote = readOptionalStringField(entry, "gap_note", fid, violations);
    const rawParagraphs = entry?.paragraphs;
    const paragraphsProvided = rawParagraphs !== undefined && rawParagraphs !== null;
    const paragraphsIsArray = Array.isArray(rawParagraphs);

    const modeCheck = resolveDisclosureMode({ status, rawMode, equivalenceNote });
    if (!modeCheck.ok) {
      violations.push({ feature_id: fid, rule: modeCheck.rule, detail: `Feature '${fid}': ${modeCheck.detail}` });
    }
    const disclosureMode = modeCheck.ok ? modeCheck.mode : "";

    if (status === "not_disclosed") {
      const hasNonEmptyParagraphs = paragraphsProvided && (paragraphsIsArray ? rawParagraphs.length > 0 : Boolean(String(rawParagraphs).trim()));
      if (hasNonEmptyParagraphs || summary || commonKnowledge || quote) {
        violations.push({
          feature_id: fid,
          rule: "NOT_DISCLOSED_MUST_BE_EMPTY",
          detail: `not_disclosed feature '${fid}' must have empty paragraphs, quote, summary, and common_knowledge.`,
        });
      }
      if (equivalenceNote) {
        violations.push({
          feature_id: fid,
          rule: "UNEXPECTED_EQUIVALENCE_NOTE",
          detail: `not_disclosed feature '${fid}' must not include equivalence_note.`,
        });
      }
      if (gapNote && (PARAGRAPH_REF_LEAK_RE.test(gapNote) || CITATION_SOURCE_LEAK_RE.test(gapNote))) {
        violations.push({
          feature_id: fid,
          rule: "INVALID_GAP_NOTE_CITATION",
          detail: `gap_note for not_disclosed feature '${fid}' must not contain paragraph numbers ([NNNN] / 第N段) or claim/figure/abstract citations.`,
        });
      }
      const row = {
        feature_id: fid,
        status,
        disclosure_mode: "",
        paragraphs: [],
        quote: "",
        summary: "",
        equivalence_note: "",
        common_knowledge: "",
        gap_note: gapNote,
      };
      normalized.push(row);
      byId.set(fid, row);
      continue;
    }

    const paragraphs = [];
    if (paragraphsProvided && !paragraphsIsArray) {
      violations.push({
        feature_id: fid,
        rule: "INVALID_PARAGRAPH_REF",
        detail: `paragraphs on feature '${fid}' must be an array of 4- to 5-digit description paragraph numbers ([NNNN] or [NNNN]-[NNNN]).`,
      });
    } else if (policy.requiresParagraphs && (!paragraphsIsArray || rawParagraphs.length === 0)) {
      violations.push({
        feature_id: fid,
        rule: "MISSING_PARAGRAPH_CITATION",
        detail: `disclosed feature '${fid}' requires at least one description paragraph number like [0012] or [0011]-[0013].`,
      });
    } else if (paragraphsIsArray) {
      for (const p of rawParagraphs) {
        const normP = normalizeParagraphRef(p);
        if (!normP) {
          violations.push({
            feature_id: fid,
            rule: "INVALID_PARAGRAPH_REF",
            detail: `Invalid citation '${p}' on feature '${fid}'; only 4- to 5-digit description paragraph numbers ([NNNN] or [NNNN]-[NNNN]) are allowed.`,
          });
        } else {
          paragraphs.push(normP);
        }
      }
    }
    if (policy.requiresSummary && !summary) {
      violations.push({
        feature_id: fid,
        rule: "MISSING_SUMMARY",
        detail: `disclosed feature '${fid}' requires a concise one-sentence summary.`,
      });
    } else if (summary && CITATION_SOURCE_LEAK_RE.test(summary)) {
      violations.push({
        feature_id: fid,
        rule: "INVALID_SOURCE_CITATION",
        detail: `Summary for feature '${fid}' must cite only description paragraphs [NNNN], not claims/figures/abstracts.`,
      });
    }
    if (policy.forbidsGapNote && gapNote) {
      violations.push({
        feature_id: fid,
        rule: "UNEXPECTED_GAP_NOTE",
        detail: `${status} feature '${fid}' must not include gap_note; use status='not_disclosed' when a core element is missing.`,
      });
    }
    if (policy.requiresCommonKnowledge && !commonKnowledge) {
      violations.push({
        feature_id: fid,
        rule: "MISSING_COMMON_KNOWLEDGE",
        detail: `disclosed_ck feature '${fid}' requires a brief common_knowledge note.`,
      });
    }
    if (policy.forbidsCommonKnowledge && commonKnowledge) {
      violations.push({
        feature_id: fid,
        rule: "UNEXPECTED_COMMON_KNOWLEDGE",
        detail: `disclosed feature '${fid}' must not include common_knowledge; use status='disclosed_ck' instead.`,
      });
    }
    if (status === "disclosed") {
      if (disclosureMode === "substantive") {
        if (!equivalenceNote || isPlaceholderEquivalence(equivalenceNote)) {
          violations.push({
            feature_id: fid,
            rule: "MISSING_EQUIVALENCE_NOTE",
            detail: `substantive disclosure on feature '${fid}' requires a substantive equivalence_note explaining parameter/step mapping and mathematical/structural equivalence (placeholders like '无'/'N/A' are not allowed).`,
          });
        } else if (CITATION_SOURCE_LEAK_RE.test(equivalenceNote)) {
          violations.push({
            feature_id: fid,
            rule: "INVALID_SOURCE_CITATION",
            detail: `equivalence_note for feature '${fid}' must cite only description paragraphs [NNNN], not claims/figures/abstracts.`,
          });
        }
      } else if (disclosureMode === "explicit" && equivalenceNote) {
        violations.push({
          feature_id: fid,
          rule: "UNEXPECTED_EQUIVALENCE_NOTE",
          detail: isPlaceholderEquivalence(equivalenceNote)
            ? `explicit disclosure on feature '${fid}' must omit equivalence_note (do not pass placeholders like '${equivalenceNote}').`
            : `explicit disclosure on feature '${fid}' must not include equivalence_note; use disclosure_mode='substantive' instead.`,
        });
      }
    } else if (status === "disclosed_ck" && equivalenceNote && CITATION_SOURCE_LEAK_RE.test(equivalenceNote)) {
      violations.push({
        feature_id: fid,
        rule: "INVALID_SOURCE_CITATION",
        detail: `equivalence_note for feature '${fid}' must cite only description paragraphs [NNNN], not claims/figures/abstracts.`,
      });
    }

    const row = {
      feature_id: fid,
      status,
      disclosure_mode: disclosureMode,
      paragraphs,
      quote,
      summary,
      equivalence_note: equivalenceNote,
      common_knowledge: commonKnowledge,
      gap_note: "",
    };
    normalized.push(row);
    byId.set(fid, row);
  }

  for (const reqId of targetIds) {
    if (!seen.has(reqId)) {
      violations.push({
        feature_id: reqId,
        rule: "MISSING_TARGET_FEATURE",
        detail: `Target claim feature '${reqId}' is missing from evaluations.`,
      });
    }
  }

  if (violations.length > 0) {
    fail(
      "INVALID_EVALUATION",
      `Evaluation failed ${violations.length} validation rule(s). Fix all violations and resubmit.`,
      { violations },
    );
  }

  const disclosed = [];
  const missing = [];
  let disclosedInventiveCount = 0;
  for (const tid of targetIds) {
    const row = byId.get(tid);
    if (row.status === "disclosed" || row.status === "disclosed_ck") {
      disclosed.push(tid);
      if (inventiveSet.has(tid)) disclosedInventiveCount += 1;
    } else if (!ckSet.has(tid)) {
      missing.push(tid);
    }
  }

  let verdictType;
  if (activeTargetIds.length > 0 && missing.length === 0) verdictType = "X";
  else if (disclosedInventiveCount > 0) verdictType = "Y";
  else verdictType = "A";

  return {
    normalized,
    verdict_type: verdictType,
    disclosed_features: disclosed,
    missing_features: missing,
  };
}

