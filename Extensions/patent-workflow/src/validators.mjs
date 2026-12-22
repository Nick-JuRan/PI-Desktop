import { fail } from "./errors.mjs";
import { collapseWhitespace, normalizeClassificationCode, stripWhitespace } from "./normalize.mjs";
import {
  buildExemptionMap,
  checkAtomicTerm,
  findCooccurringPairs,
  findOrSubsumptions,
} from "./term-hygiene.mjs";

const KEYWORD_FORBIDDEN_RE = /[\s,，;；、/\\()（）\[\]{}<>|"'`~!?！？:：_+=*&#.。·—–]/u;
const GIST_LEAK_RE = /\[\d{4,5}\]|说明书|理解发明|特征基准|(?<![\d.])6-2(?![\d.])|权\s*\d+/u;
const CITATION_SOURCE_LEAK_RE = /(?:权利要求\s*\d+|权\s*\d+|附图\s*\d+|(?:如|参[见考]|见)图\s*\d+|(?:^|[^\p{Script=Han}])图\s*\d+|\bFig(?:ure|\.)?\s*\d+|(?:in|see|per)\s+the\s+abstract|\bAbstract\b(?=\s*[:：]|\s*$)|\bClaim\s*\d+|(?:^|[\s，。；、（(])(?:参见|参看|见|据|根据|由|在)?(?:说明书)?摘要(?:部分|中|所述|记载|公开|[:：]|$))/iu;
const PARAGRAPH_RANGE_RE = /^(?:\[(\d{4,5})\]|(\d{4,5}))(?:\s*[-–~]\s*(?:\[(\d{4,5})\]|(\d{4,5})))?$/;

/**
 * Validate and normalize IPC/CPC classifications per element.
 * Enforces cross-element leaf-code uniqueness across BOTH IPC and CPC.
 * Same element sharing a code between IPC and CPC is allowed.
 */
export function validateClassifications({ existingElements, submittedElements }) {
  if (!Array.isArray(submittedElements) || submittedElements.length === 0) {
    fail("INVALID_INPUT", "elements must be a non-empty array.");
  }
  const existingMap = new Map(existingElements.map((e) => [Number(e.element_no), e]));
  const seenElementNos = new Set();
  const normalized = [];
  const leafOwners = new Map(); // leafCode -> Set<element_no>

  for (const item of submittedElements) {
    const no = Number(item?.element_no);
    if (!existingMap.has(no)) {
      fail("INVALID_INPUT", `Unknown element_no: ${item?.element_no}. Valid: ${[...existingMap.keys()].join(", ")}.`);
    }
    if (seenElementNos.has(no)) {
      fail("INVALID_INPUT", `Duplicate element_no in submission: ${no}.`);
    }
    seenElementNos.add(no);

    const normalizeSystem = (entries, system) => {
      if (entries === undefined || entries === null) return [];
      if (!Array.isArray(entries)) {
        fail("INVALID_CLASSIFICATION", `element ${no} ${system} must be an array.`);
      }
      const cleaned = [];
      for (const entry of entries) {
        if (!entry || !Array.isArray(entry.path) || entry.path.length === 0) {
          fail("INVALID_CLASSIFICATION", `element ${no} ${system} entry must contain a non-empty path array.`);
        }
        const path = entry.path.map((node, idx) => {
          const code = normalizeClassificationCode(node?.code);
          const meaning = String(node?.meaning ?? "").trim();
          if (!meaning) {
            fail("INVALID_CLASSIFICATION", `element ${no} ${system} node '${code}' (depth ${idx}) is missing meaning.`);
          }
          return { code, meaning };
        });
        const leaf = path.at(-1).code;
        if (!leafOwners.has(leaf)) leafOwners.set(leaf, new Set());
        leafOwners.get(leaf).add(no);
        cleaned.push({ leaf_code: leaf, path });
      }
      return cleaned;
    };

    const ipc = normalizeSystem(item.ipc, "ipc");
    const cpc = normalizeSystem(item.cpc, "cpc");
    const unresolvedReason = String(item.unresolved_reason ?? "").trim();
    normalized.push({ element_no: no, ipc, cpc, unresolved_reason: unresolvedReason });
  }

  for (const existing of existingElements) {
    const no = Number(existing?.element_no);
    if (seenElementNos.has(no)) continue;
    for (const entries of [existing?.ipc, existing?.cpc]) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const rawCode = entry?.leaf_code ?? entry?.path?.at(-1)?.code;
        if (rawCode === undefined || rawCode === null || String(rawCode).trim() === "") continue;
        const leaf = normalizeClassificationCode(rawCode);
        if (!leafOwners.has(leaf)) leafOwners.set(leaf, new Set());
        leafOwners.get(leaf).add(no);
      }
    }
  }

  const conflicts = [];
  for (const [code, owners] of leafOwners.entries()) {
    if (owners.size > 1) {
      conflicts.push({ code, element_nos: [...owners].sort((a, b) => a - b) });
    }
  }
  if (conflicts.length > 0) {
    fail(
      "DUPLICATE_LEAF_CLASSIFICATION",
      `Different elements reuse the same leaf classification code: ${conflicts.map((c) => `${c.code} (elements ${c.element_nos.join(", ")})`).join("; ")}. Re-query a more specific subgroup, CPC subdivision, or 2000-series code for the colliding element.`,
      { conflicts },
    );
  }

  const missing = [...existingMap.keys()].filter((no) => !seenElementNos.has(no));
  return { normalized, missing };
}

/**
 * Validate minimal single-unit Chinese and English keywords per element.
 * Supports both preferred unit-grouped `units` arrays and legacy flat `zh`/`en` arrays.
 */
export function validateKeywords({ existingElements, submittedElements, corpusTexts = [] }) {
  if (!Array.isArray(submittedElements) || submittedElements.length === 0) {
    fail("INVALID_INPUT", "elements must be a non-empty array.");
  }
  const existingMap = new Map(existingElements.map((e) => [Number(e.element_no), e]));
  const seenElementNos = new Set();
  const normalized = [];
  const violations = [];
  const partialElements = [];

  for (const item of submittedElements) {
    const no = Number(item?.element_no);
    if (!existingMap.has(no)) {
      fail("INVALID_INPUT", `Unknown element_no: ${item?.element_no}.`);
    }
    if (seenElementNos.has(no)) {
      fail("INVALID_INPUT", `Duplicate element_no in submission: ${no}.`);
    }
    seenElementNos.add(no);

    const checkList = (arr, lang, { exemptionMap, unitLabel = "" } = {}) => {
      if (!Array.isArray(arr)) {
        violations.push({
          element_no: no,
          ...(unitLabel ? { unit: unitLabel } : {}),
          lang,
          rule: "INVALID_TYPE",
          detail: `${lang} must be an array of strings.`,
        });
        return [];
      }
      const seen = new Set();
      const cleaned = [];
      for (const raw of arr) {
        const term = String(raw ?? "").trim();
        if (!term) {
          violations.push({
            element_no: no,
            ...(unitLabel ? { unit: unitLabel } : {}),
            lang,
            rule: "EMPTY_TERM",
            detail: "Empty keyword string.",
          });
          continue;
        }
        if (KEYWORD_FORBIDDEN_RE.test(term) || /^[-]+|[-]+$|--/.test(term)) {
          violations.push({
            element_no: no,
            ...(unitLabel ? { unit: unitLabel } : {}),
            lang,
            term,
            rule: "COMPOSITE_OR_DELIMITER",
            detail: `Keyword '${term}' contains whitespace or disallowed punctuation; split into minimal single-unit terms.`,
          });
          continue;
        }
        const key = term.toLocaleLowerCase();
        if (seen.has(key)) {
          violations.push({
            element_no: no,
            ...(unitLabel ? { unit: unitLabel } : {}),
            lang,
            term,
            rule: "DUPLICATE_TERM",
            detail: `Duplicate keyword '${term}' within ${unitLabel ? `unit '${unitLabel}'` : `element ${no}`}.`,
          });
          continue;
        }
        const atomic = checkAtomicTerm(term, { lang, exemptionMap, inProximityPhrase: true });
        if (!atomic.ok) {
          violations.push({
            element_no: no,
            ...(unitLabel ? { unit: unitLabel } : {}),
            lang,
            term,
            rule: atomic.rule,
            exemptable: atomic.exemptable,
            ...(atomic.suggested_split ? { suggested_split: atomic.suggested_split } : {}),
            detail: atomic.detail,
            hint: atomic.hint,
          });
          continue;
        }
        seen.add(key);
        cleaned.push(term);
      }
      return cleaned;
    };

    const elementExemptions = buildExemptionMap(item.atomic_exemptions);
    let zh = [];
    let en = [];
    let normalizedUnits = [];

    if (item.units !== undefined) {
      if (!Array.isArray(item.units)) {
        violations.push({ element_no: no, rule: "INVALID_TYPE", detail: `Element ${no} units must be an array.` });
      } else if (item.units.length === 0) {
        violations.push({ element_no: no, rule: "EMPTY_UNITS", detail: `Element ${no} units must be a non-empty array.` });
      } else {
      const zhSeen = new Set();
      const enSeen = new Set();
      for (let uIdx = 0; uIdx < item.units.length; uIdx += 1) {
        const unit = item.units[uIdx];
        const label = String(unit?.label ?? "").trim();
        if (!label) {
          violations.push({ element_no: no, unit_index: uIdx, rule: "EMPTY_UNIT_LABEL", detail: `Element ${no} unit[${uIdx}] requires a non-empty label.` });
        }
        const unitExemptions = new Map([...elementExemptions, ...buildExemptionMap(unit?.atomic_exemptions)]);
        const uZh = checkList(unit?.zh ?? [], "zh", { exemptionMap: unitExemptions, unitLabel: label || `#${uIdx}` });
        const uEn = checkList(unit?.en ?? [], "en", { exemptionMap: unitExemptions, unitLabel: label || `#${uIdx}` });
        if (uZh.length === 0 && uEn.length === 0) {
          violations.push({ element_no: no, unit: label || `#${uIdx}`, rule: "EMPTY_UNIT_TERMS", detail: `Unit '${label || uIdx}' must contain at least one zh or en term.` });
        }
        for (const sub of findOrSubsumptions(uZh, { isChinese: true })) {
          violations.push({
            element_no: no,
            unit: label || `#${uIdx}`,
            lang: "zh",
            rule: "OR_SUBSUMPTION_REDUNDANT",
            detail: sub.reason,
            hint: `Keep only the intended level ('${sub.broader}' or '${sub.narrower}'), or split '${sub.narrower}' into separate units connected with nD/nW.`,
          });
        }
        for (const sub of findOrSubsumptions(uEn, { isChinese: false })) {
          violations.push({
            element_no: no,
            unit: label || `#${uIdx}`,
            lang: "en",
            rule: "OR_SUBSUMPTION_REDUNDANT",
            detail: sub.reason,
            hint: `Remove the redundant narrower term '${sub.narrower}' or narrow the wildcard stem '${sub.broader}'.`,
          });
        }
        const confirmCooccur = String(unit?.confirm_cooccurring_reason ?? "").trim();
        for (const pair of findCooccurringPairs(uZh, corpusTexts, { isChinese: true, confirmedReason: confirmCooccur })) {
          violations.push({
            element_no: no,
            unit: label || `#${uIdx}`,
            lang: "zh",
            rule: "OR_MISUSED_FOR_PROXIMITY",
            detail: `'${pair.a}' and '${pair.b}' appear adjacently as '${pair.matched_compound}' in the patent text, indicating a compound/modifier relationship rather than synonyms.`,
            hint: `Separate '${pair.a}' and '${pair.b}' into distinct units connected with nD/nW, or pass confirm_cooccurring_reason if they are genuinely coordinate synonyms.`,
          });
        }
        for (const pair of findCooccurringPairs(uEn, corpusTexts, { isChinese: false, confirmedReason: confirmCooccur })) {
          violations.push({
            element_no: no,
            unit: label || `#${uIdx}`,
            lang: "en",
            rule: "OR_MISUSED_FOR_PROXIMITY",
            detail: `'${pair.a}' and '${pair.b}' appear adjacently as '${pair.matched_compound}' in the patent text.`,
            hint: `Separate '${pair.a}' and '${pair.b}' into distinct units connected with nD/nW, or pass confirm_cooccurring_reason if they are genuinely coordinate synonyms.`,
          });
        }
        for (const t of uZh) {
          const k = t.toLocaleLowerCase();
          if (!zhSeen.has(k)) { zhSeen.add(k); zh.push(t); }
        }
        for (const t of uEn) {
          const k = t.toLocaleLowerCase();
          if (!enSeen.has(k)) { enSeen.add(k); en.push(t); }
        }
        normalizedUnits.push({ label, zh: uZh, en: uEn });
      }
      }
    } else {
      zh = checkList(item.zh, "zh", { exemptionMap: elementExemptions });
      en = checkList(item.en, "en", { exemptionMap: elementExemptions });
    }

    const unresolvedReason = String(item.unresolved_reason ?? "").trim();
    if (zh.length < 5 || en.length < 5) {
      if (unresolvedReason) {
        partialElements.push({ element_no: no, zh_count: zh.length, en_count: en.length, reason: unresolvedReason });
      } else {
        violations.push({
          element_no: no,
          rule: "INSUFFICIENT_KEYWORDS",
          detail: `Element ${no} requires >=5 zh and >=5 en keywords (got zh=${zh.length}, en=${en.length}), or provide unresolved_reason.`,
        });
      }
    }
    normalized.push({ element_no: no, zh, en, units: normalizedUnits, unresolved_reason: unresolvedReason });
  }

  if (violations.length > 0) {
    fail(
      "INVALID_KEYWORDS",
      `Keyword validation failed with ${violations.length} violation(s). Fix all violations and resubmit.`,
      { violations },
    );
  }

  const missing = [...existingMap.keys()].filter((no) => !seenElementNos.has(no));
  return { normalized, missing, partialElements };
}

/**
 * Validate frozen feature charter against stored application claims.
 */
export function validateFeatureCharter({ claims, submittedClaims }) {
  if (!Array.isArray(submittedClaims) || submittedClaims.length === 0) {
    fail("INVALID_INPUT", "claims must be a non-empty array.");
  }
  const claimMap = new Map(claims.map((c) => [Number(c.claim_no), c]));
  const submittedNos = new Set();
  const violations = [];
  const rows = [];

  for (const sc of submittedClaims) {
    const claimNo = Number(sc?.claim_no);
    if (!claimMap.has(claimNo)) {
      violations.push({ rule: "UNKNOWN_CLAIM", detail: `claim_no ${sc?.claim_no} does not exist in saved application.` });
      continue;
    }
    if (submittedNos.has(claimNo)) {
      violations.push({ rule: "DUPLICATE_CLAIM", detail: `claim_no ${claimNo} was submitted more than once.` });
      continue;
    }
    submittedNos.add(claimNo);

    const parentClaimNo = sc.parent_claim_no === undefined || sc.parent_claim_no === null
      ? null
      : Number(sc.parent_claim_no);
    if (parentClaimNo !== null && (!claimMap.has(parentClaimNo) || parentClaimNo >= claimNo)) {
      violations.push({
        rule: "INVALID_PARENT_CLAIM",
        detail: `claim ${claimNo} has invalid parent_claim_no=${sc.parent_claim_no}.`,
      });
    }

    const features = sc.features;
    if (!Array.isArray(features) || features.length === 0) {
      violations.push({ rule: "EMPTY_FEATURES", detail: `claim ${claimNo} must have at least one feature.` });
      continue;
    }
    if (parentClaimNo !== null && features.length < 2) {
      violations.push({
        rule: "EMPTY_DEPENDENT_FEATURES",
        detail: `Dependent claim ${claimNo} must include at least its reference preamble (${claimNo}.0) and one additional limitation (${claimNo}.1).`,
      });
    }
    if (parentClaimNo !== null && features[0]?.is_inventive_point === true) {
      violations.push({
        rule: "INVALID_DEPENDENT_PREAMBLE",
        detail: `Dependent claim ${claimNo} reference preamble (${claimNo}.0) must have is_inventive_point=false.`,
      });
    }

    const normalizedClaimText = collapseWhitespace(claimMap.get(claimNo).claim_text);
    const strippedClaimText = stripWhitespace(claimMap.get(claimNo).claim_text);
    for (let i = 0; i < features.length; i += 1) {
      const f = features[i];
      const expectedId = `${claimNo}.${i}`;
      const featureId = String(f?.feature_id ?? "").trim();
      if (featureId !== expectedId) {
        violations.push({
          rule: "NON_CONTIGUOUS_FEATURE_ID",
          detail: `claim ${claimNo} feature[${i}] expected feature_id='${expectedId}', got '${featureId}'.`,
        });
      }
      const verbatim = String(f?.verbatim_text ?? "").trim();
      if (!verbatim) {
        violations.push({ rule: "EMPTY_VERBATIM", detail: `feature ${expectedId} verbatim_text must not be empty.` });
      } else if (
        !normalizedClaimText.includes(collapseWhitespace(verbatim))
        && !strippedClaimText.includes(stripWhitespace(verbatim))
      ) {
        violations.push({
          rule: "VERBATIM_MISMATCH",
          detail: `feature ${expectedId} verbatim_text was not found verbatim in claim ${claimNo}.`,
          snippet: verbatim.slice(0, 80),
        });
      }
      const gist = String(f?.gist ?? "").trim();
      if (gist && GIST_LEAK_RE.test(gist)) {
        violations.push({
          rule: "GIST_PROCESS_LEAK",
          detail: `feature ${expectedId} gist must contain only a concise technical description without citations or filenames.`,
          snippet: gist.slice(0, 80),
        });
      }
      rows.push({
        feature_id: featureId || expectedId,
        claim_no: claimNo,
        parent_claim_no: parentClaimNo,
        feature_order: i,
        is_inventive_point: f?.is_inventive_point === true ? 1 : 0,
        verbatim_text: verbatim,
        gist,
      });
    }
  }

  for (const claimNo of claimMap.keys()) {
    if (!submittedNos.has(claimNo)) {
      violations.push({ rule: "MISSING_CLAIM", detail: `claim_no ${claimNo} is missing from feature charter submission.` });
    }
  }

  if (violations.length > 0) {
    fail(
      "INVALID_CHARTER",
      `Feature charter failed ${violations.length} validation rule(s). Fix all violations and resubmit.`,
      { violations },
    );
  }
  return rows;
}

function normalizeParagraphRef(raw) {
  const text = String(raw ?? "").trim();
  const match = PARAGRAPH_RANGE_RE.exec(text);
  if (!match) return null;
  const start = match[1] ?? match[2];
  const end = match[3] ?? match[4];
  if (end !== undefined) {
    if (Number(start) > Number(end)) return null;
    return `[${start}]-[${end}]`;
  }
  return `[${start}]`;
}

/**
 * Validate per-feature evaluation rows, enforce `[NNNN]` description-only
 * citations, and deterministically compute verdict_type (`X` / `Y` / `A`).
 */
export function validateAndComputeEvaluation({ targetFeatures, allFeatureIds, evaluations, preSearchCkIds = new Set() }) {
  if (!Array.isArray(evaluations) || evaluations.length === 0) {
    fail("INVALID_EVALUATION", "evaluations must be a non-empty array covering all target claim features.");
  }
  const allSet = new Set(allFeatureIds);
  const targetIds = targetFeatures.map((f) => String(f.feature_id));
  const ckSet = preSearchCkIds instanceof Set ? preSearchCkIds : new Set(preSearchCkIds ?? []);
  const activeTargetIds = targetIds.filter((id) => !ckSet.has(id));
  const rawInventive = targetFeatures
    .filter((f) => Number(f.is_inventive_point) === 1 && !ckSet.has(String(f.feature_id)))
    .map((f) => String(f.feature_id));
  // Match set-cover.mjs: if no active inventive points are marked, treat all active target features as inventive.
  const inventiveSet = new Set(rawInventive.length > 0 ? rawInventive : activeTargetIds);
  const seen = new Set();
  const violations = [];
  const normalized = [];
  const byId = new Map();

  for (const entry of evaluations) {
    const fid = String(entry?.feature_id ?? "").trim();
    if (!allSet.has(fid)) {
      violations.push({ feature_id: fid, rule: "UNKNOWN_FEATURE_ID", detail: `Unknown feature_id '${fid}'.` });
      continue;
    }
    if (seen.has(fid)) {
      violations.push({ feature_id: fid, rule: "DUPLICATE_FEATURE_ID", detail: `Duplicate evaluation for '${fid}'.` });
      continue;
    }
    seen.add(fid);

    const status = String(entry?.status ?? "").trim();
    if (status !== "disclosed" && status !== "disclosed_ck" && status !== "not_disclosed") {
      violations.push({
        feature_id: fid,
        rule: "INVALID_STATUS",
        detail: `status must be 'disclosed', 'disclosed_ck', or 'not_disclosed' (no 'partial'); got '${status}'.`,
      });
      continue;
    }

    const summary = String(entry?.summary ?? "").trim();
    const commonKnowledge = String(entry?.common_knowledge ?? "").trim();
    const rawParagraphs = entry?.paragraphs ?? [];

    if (status === "not_disclosed") {
      if ((Array.isArray(rawParagraphs) && rawParagraphs.length > 0) || summary || commonKnowledge) {
        violations.push({
          feature_id: fid,
          rule: "NOT_DISCLOSED_MUST_BE_EMPTY",
          detail: `not_disclosed feature '${fid}' must have empty paragraphs, summary, and common_knowledge.`,
        });
      }
      const row = { feature_id: fid, status, paragraphs: [], summary: "", common_knowledge: "" };
      normalized.push(row);
      byId.set(fid, row);
      continue;
    }

    if (!Array.isArray(rawParagraphs) || rawParagraphs.length === 0) {
      violations.push({
        feature_id: fid,
        rule: "MISSING_PARAGRAPH_CITATION",
        detail: `disclosed feature '${fid}' requires at least one description paragraph number like [0012] or [0011]-[0013].`,
      });
    }
    const paragraphs = [];
    for (const p of Array.isArray(rawParagraphs) ? rawParagraphs : []) {
      const normP = normalizeParagraphRef(p);
      if (!normP) {
        violations.push({
          feature_id: fid,
          rule: "INVALID_PARAGRAPH_REF",
          detail: `Invalid citation '${p}' on feature '${fid}'; only 4-digit description paragraph numbers ([NNNN] or [NNNN]-[NNNN]) are allowed.`,
        });
      } else {
        paragraphs.push(normP);
      }
    }
    if (!summary) {
      violations.push({
        feature_id: fid,
        rule: "MISSING_SUMMARY",
        detail: `disclosed feature '${fid}' requires a concise one-sentence summary.`,
      });
    } else if (CITATION_SOURCE_LEAK_RE.test(summary)) {
      violations.push({
        feature_id: fid,
        rule: "INVALID_SOURCE_CITATION",
        detail: `Summary for feature '${fid}' must cite only description paragraphs [NNNN], not claims/figures/abstracts.`,
      });
    }
    if (status === "disclosed_ck" && !commonKnowledge) {
      violations.push({
        feature_id: fid,
        rule: "MISSING_COMMON_KNOWLEDGE",
        detail: `disclosed_ck feature '${fid}' requires a brief common_knowledge note.`,
      });
    }
    if (status === "disclosed" && commonKnowledge) {
      violations.push({
        feature_id: fid,
        rule: "UNEXPECTED_COMMON_KNOWLEDGE",
        detail: `disclosed feature '${fid}' must not include common_knowledge; use status='disclosed_ck' instead.`,
      });
    }
    const row = { feature_id: fid, status, paragraphs, summary, common_knowledge: commonKnowledge };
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

/** Detect whether two consecutive distinct queries differ ONLY in unquoted numeric proximity distances. */
export function isProximityOnlyDiff(prevQuery, nextQuery) {
  if (!prevQuery || !nextQuery) return false;
  const a = String(prevQuery).trim();
  const b = String(nextQuery).trim();
  if (!a || !b || a === b) return false;
  const normalize = (q) => {
    // Only strip numeric counts on unquoted proximity operators with a leading boundary,
    // preserving part codes (e.g. X10D vs X20D, V1W vs V2W) and `=` (`=3W` != `3W`).
    return q.replace(/"[^"]*"|(^|[\s(])(=?)\d+([DW])(?=$|[\s()])/gi, (match, lead, eq, op) => (
      match.startsWith('"') ? match : `${lead}${eq}${op.toUpperCase()}`
    )).replace(/\s+/g, " ");
  };
  return normalize(a) === normalize(b);
}
