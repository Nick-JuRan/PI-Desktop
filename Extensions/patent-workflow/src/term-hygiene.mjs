/**
 * Domain-universal, zero-dependency term-hygiene and semantic-overlap engine
 * for patent keyword curation and structured Boolean query compilation.
 *
 * Uses Node's built-in `Intl.Segmenter("zh-CN", { granularity: "word" })` so
 * no external dictionary or npm package is needed.
 */

const HAN_RE = /\p{Script=Han}/u;
const HAN_GLOBAL_RE = /\p{Script=Han}/gu;
const zhSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });

export const ULTRA_GENERIC_SINGLE_CHAR = new Set([
  "化", "性", "的", "地", "得", "和", "与", "或", "及", "等", "其", "此", "该", "某",
  "每", "各", "可", "者", "用", "本",
]);

export const UNCONSTRAINED_GENERIC_SINGLE_CHAR = new Set([
  "度", "率", "值", "量", "型", "法", "件", "体", "部", "具", "品", "物", "式",
  "中", "内", "外", "上", "下", "前", "后", "左", "右", "高", "低", "大", "小",
  "多", "少", "长", "短", "新", "旧", "好", "坏", "强", "弱", "快", "慢", "全",
  "半", "总",
]);

// Non-exemptable Chinese generic noise/result suffixes (strictly minimal so domain terms remain exemptable).
export const NON_EXEMPTABLE_SUFFIX_RE = /(?:最小化|最大化|成本|权限|习惯|风格|行为)$/u;
// Broader compound suffixes that are flagged as compound terms, yet allow explicit atomic_exemptions for domain terms.
export const GENERIC_NON_ATOMIC_SUFFIX_RE = /(?:状态|速率|速度|成本|效率|管理|系统|装置|方法|结构|设备|模块|单元|控制|检测|监测|识别|估算|估计|预测|优化|最小|最大|最小化|最大化|升高|上升|下降|降低|变化|变化率|精度|误差|故障|异常|性能|安全|权限|策略|算法|模型|时间|时长|功率|习惯|风格|行为|分析|计算|处理|传输|存储|保护|诊断|评估|补偿|校正|调整|调节|驱动|加热|冷却|散热|损耗|采集)$/u;

// Lexicalized Chinese technical terms that represent a single standard device/component concept
// in exact-match patent retrieval (OR subsumption & co-occurrence guards remain active).
export const CHINESE_LEXICALIZED_ATOMIC = new Set([
  "激光雷达", "毫米波雷达", "超声波雷达", "深度相机", "广角相机", "红外相机",
  "固态电池", "燃料电池", "太阳能电池", "光伏电池", "锂离子", "微控制器",
  "单片机", "电磁阀", "膨胀阀", "热敏电阻", "霍尔传感器", "发光二极管",
]);

const ENGLISH_VALID_HYPHEN_EXACT = new Set([
  "x-ray", "o-ring", "wi-fi", "li-ion", "na-ion", "mg-ion", "zn-ion", "p-type", "n-type",
  "crispr-cas9", "u-shaped", "t-shaped", "x-axis", "y-axis", "z-axis", "in-situ", "ex-situ",
  "in-vivo", "in-vitro", "ad-hoc", "de-novo", "on-chip", "off-chip", "on-line", "off-line",
  "open-loop", "closed-loop", "dc-dc", "ac-dc", "dc-ac", "ac-ac", "high-k", "low-k",
  "pn-junction", "flip-flop", "ball-screw", "check-valve", "press-fit", "snap-fit",
  "real-time", "bit-rate", "frame-rate", "data-rate", "baud-rate", "slew-rate",
  "ti-6al-4v", "5g-a",
  "high-rise", "low-rise", "high-voltage", "low-voltage", "high-speed", "low-speed",
  "high-frequency", "low-frequency", "wide-angle", "short-circuit", "open-circuit",
  "solid-state", "long-range", "short-range", "three-dimensional", "two-dimensional",
  "single-line", "multi-line", "point-to-point", "end-to-end", "peer-to-peer",
  "cloud-based", "edge-based", "time-of-flight", "field-of-view", "line-of-sight",
  "state-of-charge", "state-of-health", "plug-in", "built-in", "stand-alone",
  "fail-safe", "water-cooled", "air-cooled", "liquid-cooled", "event-driven",
  "event-triggered",
]);

const ENGLISH_VALID_HYPHEN_PREFIX_RE = /^(?:\d+|wi|li|na|mg|zn|fe|cu|al|ti|si|ac|dc|pn|rf|ka|ku|mm|co|re|bi|tri|pre|sub|non|anti|semi|multi|micro|nano|macro|photo|opto|electro|thermo|hydro|piezo|ferro|magneto|opt|bio|geo|cryo|super|hyper|ultra|inter|intra|trans|post|meta|quasi|pseudo|crispr|alpha|beta|gamma|delta|epsilon|ortho|para|cis|tert|sec|iso|neo|mono|di|tetra|penta|hexa|poly|in|ex|on|off|ad|de|self|cross)(?:-[a-z0-9+?#]+){1,2}$/i;

const ENGLISH_NON_EXEMPTABLE_SUFFIX_RE = /(?:privilege|cost-saving)$/i;

// Hyphenated technical tokens allowed inside Chinese databases (/BA); must stay aligned with fusion-search query-linter.mjs.
const CHINESE_DB_HYPHEN_TECH_ALLOW = new Set([
  "x-ray", "o-ring", "wi-fi", "li-ion", "na-ion", "mg-ion", "zn-ion", "p-type", "n-type",
  "crispr-cas9", "u-shaped", "t-shaped", "x-axis", "y-axis", "z-axis", "dc-dc", "ac-dc",
  "dc-ac", "ac-ac", "high-k", "low-k", "pn-junction", "ti-6al-4v", "5g-a",
]);

/** Check whether a hyphenated ASCII token is allowed inside a Chinese database (/BA). */
export function isChineseDbTechHyphenToken(rawTerm) {
  const clean = stripOuterQuotes(rawTerm);
  const lower = clean.toLowerCase();
  if (!lower.includes("-")) return false;
  return CHINESE_DB_HYPHEN_TECH_ALLOW.has(lower) || /^[A-Z0-9]{1,5}-[A-Z0-9]{1,6}$/.test(clean);
}

/** Check whether a hyphenated ASCII token is an allowed technical unit (rejecting non-exemptable noise suffixes). */
export function isValidEnglishHyphenToken(rawTerm) {
  const lower = stripOuterQuotes(rawTerm).toLowerCase();
  if (!lower.includes("-") || ENGLISH_NON_EXEMPTABLE_SUFFIX_RE.test(lower)) return false;
  if (ENGLISH_VALID_HYPHEN_EXACT.has(lower)) return true;
  if (lower.split("-").filter(Boolean).length > 3) return false;
  return ENGLISH_VALID_HYPHEN_PREFIX_RE.test(lower);
}

const MEANING_STOP_ZH = new Set([
  "用于", "装置", "方法", "系统", "具有", "特征", "控制", "其他", "或者", "以及", "包括",
  "所述", "相关", "部分", "专门", "一般", "专用", "设备", "部件", "结构", "元件", "材料",
  "过程", "步骤", "方式", "类型", "通过", "基于", "其中", "进行", "提供", "使用", "适用",
  "专门适用", "不含", "列入", "此组", "小类", "大组", "小组",
]);

const MEANING_STOP_EN = new Set([
  "the", "for", "with", "and", "of", "in", "to", "by", "from", "using", "method", "methods",
  "apparatus", "device", "devices", "system", "systems", "means", "thereof", "having",
  "comprising", "other", "not", "provided", "elsewhere", "characterised", "characterized",
  "details", "arrangements", "arrangement", "adapted", "specially", "general", "relates",
  "relating", "including", "type", "such", "being", "than", "into", "onto", "that", "which",
]);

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
    if (hanLen <= 2 || CHINESE_LEXICALIZED_ATOMIC.has(clean)) return { ok: true };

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
    const lower = clean.toLowerCase();
    const hasStrictSuffix = ENGLISH_NON_EXEMPTABLE_SUFFIX_RE.test(lower);
    if (!hasStrictSuffix && isValidEnglishHyphenToken(lower)) {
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
