/**
 * Centralized declarative configuration & lexicon loader for local.patent-workflow.
 * All policy thresholds, database capabilities, scoring weights, and linguistic
 * dictionaries live in `config/*.json` so behavior evolves without scattering
 * magic constants across modules.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function readJson(relativeUrl) {
  const url = new URL(relativeUrl, import.meta.url);
  const filePath = fileURLToPath(url);
  try {
    return JSON.parse(readFileSync(url, "utf8"));
  } catch (error) {
    throw new Error(`Failed to read config JSON '${filePath}': ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}

/** Build a truly immutable read-only Set facade whose mutators throw TypeError. */
function readOnlySet(iterable) {
  const inner = new Set(iterable);
  const reject = () => {
    throw new TypeError("Cannot mutate read-only workflow configuration Set.");
  };
  const facade = {
    has: (value) => inner.has(value),
    get size() { return inner.size; },
    values: () => inner.values(),
    keys: () => inner.keys(),
    entries: () => inner.entries(),
    forEach: (callback, thisArg) => {
      for (const value of inner) {
        callback.call(thisArg, value, value, facade);
      }
    },
    [Symbol.iterator]: () => inner[Symbol.iterator](),
    add: reject,
    delete: reject,
    clear: reject,
  };
  return Object.freeze(facade);
}

function deepMerge(base, overrides) {
  if (!isPlainObject(overrides)) return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, val] of Object.entries(overrides)) {
    if (isPlainObject(val) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], val);
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertPositiveInt(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid workflow-policy.json value for ${label}: expected positive integer, got ${value}`);
  }
}

function assertNonNegativeInt(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid workflow-policy.json value for ${label}: expected non-negative integer, got ${value}`);
  }
}

function assertBoolean(value, label) {
  if (typeof value !== "boolean") {
    throw new Error(`Invalid workflow-policy.json value for ${label}: expected boolean, got ${typeof value}`);
  }
}

function assertFiniteNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid workflow-policy.json value for ${label}: expected finite number, got ${value}`);
  }
}

function assertRatio(value, label) {
  assertFiniteNumber(value, label);
  if (value <= 0 || value > 1) {
    throw new Error(`Invalid workflow-policy.json value for ${label}: expected number in (0, 1], got ${value}`);
  }
}

function assertStringArray(value, label, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`Invalid configuration value for ${label}: expected ${allowEmpty ? "" : "non-empty "}array of non-empty strings.`);
  }
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new Error(`Invalid configuration value for ${label}: expected plain object.`);
  }
}

function assertNullablePositiveInt(value, label) {
  if (value !== null) assertPositiveInt(value, label);
}

function validateScoreMap(map, label, requiredKeys) {
  assertPlainObject(map, label);
  for (const key of requiredKeys) {
    assertFiniteNumber(map[key], `${label}.${key}`);
  }
}

function validatePolicy(policy) {
  assertPlainObject(policy, "root");
  assertPlainObject(policy.databases, "databases");
  const dbKeys = Object.keys(policy.databases);
  if (dbKeys.length === 0) {
    throw new Error("workflow-policy.json must define at least one database.");
  }
  for (const [code, entry] of Object.entries(policy.databases)) {
    if (!entry || !["zh", "en"].includes(entry.language)) {
      throw new Error(`workflow-policy.json database '${code}' has invalid language '${entry?.language}'.`);
    }
    if (!["full_text", "abstract_only"].includes(entry.contentTier)) {
      throw new Error(`workflow-policy.json database '${code}' has invalid contentTier '${entry?.contentTier}'.`);
    }
    assertStringArray(entry.allowedTextFields, `databases.${code}.allowedTextFields`);
    if (!entry.allowedTextFields.includes(entry.defaultTextField)) {
      throw new Error(`workflow-policy.json database '${code}' defaultTextField must be in allowedTextFields.`);
    }
    if (entry.contentTier === "full_text") {
      assertNonNegativeInt(entry.fullTextPriority, `databases.${code}.fullTextPriority`);
    }
  }

  if (policy.databaseAliases !== undefined) {
    assertPlainObject(policy.databaseAliases, "databaseAliases");
    for (const [alias, target] of Object.entries(policy.databaseAliases)) {
      if (typeof target !== "string" || !policy.databases[target]) {
        throw new Error(`workflow-policy.json databaseAliases['${alias}'] targets unknown database '${target}'.`);
      }
    }
  }

  if (policy.rescuePrefixRules !== undefined) {
    assertPlainObject(policy.rescuePrefixRules, "rescuePrefixRules");
    for (const [code, rule] of Object.entries(policy.rescuePrefixRules)) {
      if (!policy.databases[code]) {
        throw new Error(`workflow-policy.json rescuePrefixRules['${code}'] references unknown database.`);
      }
      assertPlainObject(rule, `rescuePrefixRules.${code}`);
      if (rule.includePrefixes !== undefined) {
        assertStringArray(rule.includePrefixes, `rescuePrefixRules.${code}.includePrefixes`);
      }
      if (rule.excludePrefixes !== undefined) {
        assertStringArray(rule.excludePrefixes, `rescuePrefixRules.${code}.excludePrefixes`);
      }
    }
  }

  assertPlainObject(policy.shardingAndStop, "shardingAndStop");
  assertPositiveInt(policy.shardingAndStop.maxRetainedHits, "shardingAndStop.maxRetainedHits");
  assertPositiveInt(policy.shardingAndStop.pageSize, "shardingAndStop.pageSize");
  assertPositiveInt(policy.shardingAndStop.maxShards, "shardingAndStop.maxShards");
  assertPositiveInt(policy.shardingAndStop.targetPagesPerShard, "shardingAndStop.targetPagesPerShard");
  assertPositiveInt(policy.shardingAndStop.minFullTextPerLibrary, "shardingAndStop.minFullTextPerLibrary");
  assertPositiveInt(policy.shardingAndStop.defaultMaxRounds, "shardingAndStop.defaultMaxRounds");
  assertNonNegativeInt(policy.shardingAndStop.adaptiveExtensionRounds, "shardingAndStop.adaptiveExtensionRounds");
  assertPositiveInt(policy.shardingAndStop.arbiterReboundRounds, "shardingAndStop.arbiterReboundRounds");
  assertRatio(policy.shardingAndStop.earlyStopLateRoundRatio, "shardingAndStop.earlyStopLateRoundRatio");
  assertPositiveInt(policy.shardingAndStop.earlyStopMaxYComboCardinalityEarly, "shardingAndStop.earlyStopMaxYComboCardinalityEarly");
  assertPositiveInt(policy.shardingAndStop.earlyStopMaxYComboCardinalityLate, "shardingAndStop.earlyStopMaxYComboCardinalityLate");
  assertBoolean(policy.shardingAndStop.earlyStopRequireQualifiedD1, "shardingAndStop.earlyStopRequireQualifiedD1");
  assertPositiveInt(policy.shardingAndStop.softTruncatedMaxHits, "shardingAndStop.softTruncatedMaxHits");
  if (policy.shardingAndStop.softTruncatedMaxHits < policy.shardingAndStop.maxRetainedHits) {
    throw new Error(
      `Invalid workflow-policy.json value for shardingAndStop.softTruncatedMaxHits: expected >= maxRetainedHits (${policy.shardingAndStop.maxRetainedHits}), got ${policy.shardingAndStop.softTruncatedMaxHits}`,
    );
  }
  assertPositiveInt(policy.shardingAndStop.truncatedReadMaxPages, "shardingAndStop.truncatedReadMaxPages");
  assertRatio(policy.shardingAndStop.lowNoveltyThreshold, "shardingAndStop.lowNoveltyThreshold");
  assertPositiveInt(policy.shardingAndStop.minSampleForOverlapWarning, "shardingAndStop.minSampleForOverlapWarning");
  assertRatio(policy.shardingAndStop.minExhaustedPageCoverageRatio, "shardingAndStop.minExhaustedPageCoverageRatio");

  assertPlainObject(policy.readerAndLeases, "readerAndLeases");
  assertPositiveInt(policy.readerAndLeases.maxDocsPerReader, "readerAndLeases.maxDocsPerReader");
  assertPositiveInt(policy.readerAndLeases.leaseTtlMs, "readerAndLeases.leaseTtlMs");
  assertPositiveInt(policy.readerAndLeases.maxHintsPerBatch, "readerAndLeases.maxHintsPerBatch");
  assertPositiveInt(policy.readerAndLeases.maxCombinationBarriersLength, "readerAndLeases.maxCombinationBarriersLength");
  assertBoolean(policy.readerAndLeases.requireExplicitDocProfile, "readerAndLeases.requireExplicitDocProfile");
  assertRatio(policy.readerAndLeases.highSimValIrrelevantThreshold, "readerAndLeases.highSimValIrrelevantThreshold");
  assertPositiveInt(policy.readerAndLeases.minHighSimIrrelevantReasonLength, "readerAndLeases.minHighSimIrrelevantReasonLength");

  assertPlainObject(policy.applicationIngestion, "applicationIngestion");
  assertPositiveInt(policy.applicationIngestion.maxFileBytes, "applicationIngestion.maxFileBytes");
  assertPositiveInt(policy.applicationIngestion.maxDocxUncompressedBytes, "applicationIngestion.maxDocxUncompressedBytes");
  assertStringArray(policy.applicationIngestion.allowedExtensions, "applicationIngestion.allowedExtensions");
  assertBoolean(policy.applicationIngestion.rejectFutureDates, "applicationIngestion.rejectFutureDates");
  assertBoolean(policy.applicationIngestion.requireContiguousClaims, "applicationIngestion.requireContiguousClaims");

  assertPlainObject(policy.claimCharter, "claimCharter");
  assertRatio(policy.claimCharter.minCoverageRatio, "claimCharter.minCoverageRatio");
  assertPositiveInt(policy.claimCharter.maxUncoveredHanChars, "claimCharter.maxUncoveredHanChars");
  assertPositiveInt(policy.claimCharter.maxUncoveredLatinChars, "claimCharter.maxUncoveredLatinChars");

  assertPlainObject(policy.citationGrounding, "citationGrounding");
  assertBoolean(policy.citationGrounding.enabled, "citationGrounding.enabled");
  assertRatio(policy.citationGrounding.minQuoteMatchRatio, "citationGrounding.minQuoteMatchRatio");
  assertPositiveInt(policy.citationGrounding.minSummaryTokenLengthEn, "citationGrounding.minSummaryTokenLengthEn");
  assertPositiveInt(policy.citationGrounding.minCrossDocHits, "citationGrounding.minCrossDocHits");

  assertPlainObject(policy.queryCompiler, "queryCompiler");
  assertPositiveInt(policy.queryCompiler.maxOperandDepth, "queryCompiler.maxOperandDepth");
  assertPositiveInt(policy.queryCompiler.maxUnitTerms, "queryCompiler.maxUnitTerms");
  assertPositiveInt(policy.queryCompiler.l1MaxAndBlocks, "queryCompiler.l1MaxAndBlocks");
  assertPlainObject(policy.queryCompiler.proximityCaps, "queryCompiler.proximityCaps");
  for (const level of ["L1", "L2", "L3"]) {
    const caps = policy.queryCompiler.proximityCaps[level];
    assertPlainObject(caps, `queryCompiler.proximityCaps.${level}`);
    assertNullablePositiveInt(caps.zh, `queryCompiler.proximityCaps.${level}.zh`);
    assertNullablePositiveInt(caps.en, `queryCompiler.proximityCaps.${level}.en`);
  }
  assertStringArray(policy.queryCompiler.allowedPhraseOperators, "queryCompiler.allowedPhraseOperators");
  assertStringArray(policy.queryCompiler.allowedExclusionOperators, "queryCompiler.allowedExclusionOperators");
  assertStringArray(policy.queryCompiler.allowedExtraFilterFields, "queryCompiler.allowedExtraFilterFields");
  assertBoolean(policy.queryCompiler.autoPruneWildcardSubsumptions, "queryCompiler.autoPruneWildcardSubsumptions");
  assertPositiveInt(policy.queryCompiler.maxChineseWildcardHanLength, "queryCompiler.maxChineseWildcardHanLength");
  assertPositiveInt(policy.queryCompiler.minEnglishWildcardPrefixLength, "queryCompiler.minEnglishWildcardPrefixLength");
  assertPositiveInt(policy.queryCompiler.minAcronymWildcardPrefixLength, "queryCompiler.minAcronymWildcardPrefixLength");
  assertPlainObject(policy.queryCompiler.craftCoaching, "queryCompiler.craftCoaching");
  assertBoolean(policy.queryCompiler.craftCoaching.enabled, "queryCompiler.craftCoaching.enabled");
  assertPositiveInt(policy.queryCompiler.craftCoaching.minStemmableWordLength, "queryCompiler.craftCoaching.minStemmableWordLength");
  assertPositiveInt(policy.queryCompiler.craftCoaching.minDerivationalTermsForHint, "queryCompiler.craftCoaching.minDerivationalTermsForHint");

  assertPlainObject(policy.synthesisAndSetCover, "synthesisAndSetCover");
  assertPositiveInt(policy.synthesisAndSetCover.maxExactK, "synthesisAndSetCover.maxExactK");
  assertPositiveInt(policy.synthesisAndSetCover.preferredMaxYCardinality, "synthesisAndSetCover.preferredMaxYCardinality");
  assertPositiveInt(policy.synthesisAndSetCover.maxExactGroups, "synthesisAndSetCover.maxExactGroups");
  assertPositiveInt(policy.synthesisAndSetCover.maxSameCoverageAlternatives, "synthesisAndSetCover.maxSameCoverageAlternatives");
  assertPositiveInt(policy.synthesisAndSetCover.topExposedAlternativesPerSlot, "synthesisAndSetCover.topExposedAlternativesPerSlot");
  assertPositiveInt(policy.synthesisAndSetCover.defaultMaxD1Candidates, "synthesisAndSetCover.defaultMaxD1Candidates");
  assertPositiveInt(policy.synthesisAndSetCover.maxD1CandidatesCap, "synthesisAndSetCover.maxD1CandidatesCap");
  assertPlainObject(policy.synthesisAndSetCover.docProfileScores, "synthesisAndSetCover.docProfileScores");
  validateScoreMap(policy.synthesisAndSetCover.docProfileScores.fieldProximity, "synthesisAndSetCover.docProfileScores.fieldProximity", ["same", "adjacent", "distant", "unknown"]);
  validateScoreMap(policy.synthesisAndSetCover.docProfileScores.problemAlignment, "synthesisAndSetCover.docProfileScores.problemAlignment", ["same", "related", "unrelated", "unknown"]);
  validateScoreMap(policy.synthesisAndSetCover.docProfileScores.d1Fitness, "synthesisAndSetCover.docProfileScores.d1Fitness", ["strong", "moderate", "poor", "unknown"]);

  assertPlainObject(policy.arbitration, "arbitration");
  assertPositiveInt(policy.arbitration.defaultMaxPacks, "arbitration.defaultMaxPacks");
  assertPositiveInt(policy.arbitration.maxPacksCap, "arbitration.maxPacksCap");
  assertPositiveInt(policy.arbitration.maxDocsPerPack, "arbitration.maxDocsPerPack");
  assertBoolean(policy.arbitration.includeTopXVerification, "arbitration.includeTopXVerification");
  assertBoolean(policy.arbitration.enableBlindParagraphRecheck, "arbitration.enableBlindParagraphRecheck");
  assertBoolean(policy.arbitration.reserveExplicitEvidenceSlot, "arbitration.reserveExplicitEvidenceSlot");
  assertNonNegativeInt(policy.arbitration.maxReboundCycles, "arbitration.maxReboundCycles");
  assertPlainObject(policy.arbitration.minRationaleLengths, "arbitration.minRationaleLengths");
  for (const key of [
    "d1Qualification",
    "objectiveTechnicalProblem",
    "combinationMotivation",
    "compatibilityAndTeachingAway",
    "unexpectedEffect",
    "reboundSearchDirection",
  ]) {
    assertPositiveInt(policy.arbitration.minRationaleLengths[key], `arbitration.minRationaleLengths.${key}`);
  }
  assertPositiveInt(policy.arbitration.antiCircularitySnippetLength, "arbitration.antiCircularitySnippetLength");

  assertPlainObject(policy.summary, "summary");
  assertPositiveInt(policy.summary.compactTextCap, "summary.compactTextCap");
  assertPositiveInt(policy.summary.maxSelectedD1Ranks, "summary.maxSelectedD1Ranks");
  assertNonNegativeInt(policy.summary.defaultMaxCandidateDocs, "summary.defaultMaxCandidateDocs");
  assertNonNegativeInt(policy.summary.maxCandidateDocsCap, "summary.maxCandidateDocsCap");
  assertPositiveInt(policy.summary.defaultMaxAttentionItems, "summary.defaultMaxAttentionItems");
  assertPositiveInt(policy.summary.maxAttentionItemsCap, "summary.maxAttentionItemsCap");
  return policy;
}

function validateLexicon(lexicon) {
  assertPlainObject(lexicon, "term-lexicon.json");
  for (const key of [
    "ultraGenericSingleCharsZh",
    "unconstrainedGenericSingleCharsZh",
    "nonExemptableSuffixesZh",
    "genericCompoundSuffixesZh",
    "lexicalizedAtomicTermsZh",
    "meaningStopWordsZh",
    "meaningStopWordsEn",
    "mixedCaseTechAllowlist",
    "chineseDbHyphenTechAllowlist",
    "englishValidHyphenExact",
    "englishValidHyphenPrefixes",
    "englishValidHyphenModifierSuffixes",
    "englishNonExemptableSuffixes",
    "derivationalSuffixesEn",
  ]) {
    assertStringArray(lexicon[key], `term-lexicon.${key}`, { allowEmpty: true });
  }
  assertPlainObject(lexicon.ukUsOrthographicPairs, "term-lexicon.ukUsOrthographicPairs");
  for (const [k, v] of Object.entries(lexicon.ukUsOrthographicPairs)) {
    if (typeof v !== "string" || !v.trim()) {
      throw new Error(`Invalid term-lexicon.ukUsOrthographicPairs['${k}']: expected non-empty string.`);
    }
  }
  return lexicon;
}

const RAW_POLICY = readJson("../config/workflow-policy.json");
const RAW_LEXICON = readJson("../config/term-lexicon.json");

validatePolicy(RAW_POLICY);
validateLexicon(RAW_LEXICON);

export const WORKFLOW_CONFIG = deepFreeze(structuredClone(RAW_POLICY));

/** Build a frozen derived workflow configuration for tests or custom profiles. */
export function createWorkflowConfig(overrides = {}) {
  const clonedOverrides = structuredClone(overrides);
  return deepFreeze(validatePolicy(deepMerge(structuredClone(RAW_POLICY), clonedOverrides)));
}

function compileSuffixRegex(items, { caseInsensitive = false } = {}) {
  const escaped = items.map(escapeRegExp).filter(Boolean);
  if (escaped.length === 0) return /(?!)/;
  return new RegExp(`(?:${escaped.join("|")})$`, caseInsensitive ? "iu" : "u");
}

function compileEnglishPrefixRegex(prefixes) {
  const body = prefixes.filter(Boolean).join("|");
  if (!body) return /(?!)/;
  try {
    return new RegExp(`^(?:${body})(?:-[a-z0-9+?#]+){1,2}$`, "i");
  } catch (error) {
    throw new Error(`Invalid term-lexicon.englishValidHyphenPrefixes regex: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export const TERM_LEXICON = deepFreeze({
  ultraGenericSingleCharsZh: readOnlySet(RAW_LEXICON.ultraGenericSingleCharsZh ?? []),
  unconstrainedGenericSingleCharsZh: readOnlySet(RAW_LEXICON.unconstrainedGenericSingleCharsZh ?? []),
  nonExemptableSuffixReZh: compileSuffixRegex(RAW_LEXICON.nonExemptableSuffixesZh ?? []),
  genericCompoundSuffixReZh: compileSuffixRegex(RAW_LEXICON.genericCompoundSuffixesZh ?? []),
  lexicalizedAtomicTermsZh: readOnlySet(RAW_LEXICON.lexicalizedAtomicTermsZh ?? []),
  meaningStopWordsZh: readOnlySet(RAW_LEXICON.meaningStopWordsZh ?? []),
  meaningStopWordsEn: readOnlySet(RAW_LEXICON.meaningStopWordsEn ?? []),
  mixedCaseTechAllowlist: readOnlySet((RAW_LEXICON.mixedCaseTechAllowlist ?? []).map((s) => s.toLowerCase())),
  chineseDbHyphenTechAllowlist: readOnlySet((RAW_LEXICON.chineseDbHyphenTechAllowlist ?? []).map((s) => s.toLowerCase())),
  englishValidHyphenExact: readOnlySet((RAW_LEXICON.englishValidHyphenExact ?? []).map((s) => s.toLowerCase())),
  englishValidHyphenPrefixRe: compileEnglishPrefixRegex(RAW_LEXICON.englishValidHyphenPrefixes ?? []),
  englishValidHyphenModifierSuffixes: readOnlySet((RAW_LEXICON.englishValidHyphenModifierSuffixes ?? []).map((s) => s.toLowerCase())),
  englishNonExemptableSuffixRe: compileSuffixRegex(RAW_LEXICON.englishNonExemptableSuffixes ?? [], { caseInsensitive: true }),
  ukUsOrthographicPairs: { ...(RAW_LEXICON.ukUsOrthographicPairs ?? {}) },
  derivationalSuffixesEn: [...(RAW_LEXICON.derivationalSuffixesEn ?? [])],
});

/** Canonicalize a database code using declarative aliases from config. */
export function canonicalizeDatabaseCode(database, config = WORKFLOW_CONFIG) {
  const upper = String(database ?? "").trim().toUpperCase();
  if (!upper) return "";
  return config.databaseAliases?.[upper] ?? upper;
}

/** Return the declarative database policy entry for a canonical database code. */
export function getDatabasePolicy(database, config = WORKFLOW_CONFIG) {
  const canonical = canonicalizeDatabaseCode(database, config);
  return config.databases?.[canonical] ?? null;
}

/** Return true when `database` carries full patent description texts. */
export function isFullTextDatabase(database, config = WORKFLOW_CONFIG) {
  return getDatabasePolicy(database, config)?.contentTier === "full_text";
}

/** Return canonical list of supported database codes from config. */
export function getSupportedDatabases(config = WORKFLOW_CONFIG) {
  return Object.keys(config.databases);
}

/** Return true when a previously unavailable document may be rescued by `incomingDatabase`. */
export function canRescueUnavailableDoc({ doc, incomingDatabase, unavailableDbs, config = WORKFLOW_CONFIG }) {
  const targetDb = canonicalizeDatabaseCode(incomingDatabase, config);
  if (!targetDb || !isFullTextDatabase(targetDb, config)) return false;
  const rawFailed = Array.isArray(unavailableDbs) && unavailableDbs.length > 0
    ? unavailableDbs
    : (doc?.owner_database ? [doc.owner_database] : []);
  const failedDbs = [...new Set(rawFailed.map((d) => canonicalizeDatabaseCode(d, config)).filter(Boolean))];
  // Legacy synthetic rows without any recorded failing database remain globally skipped.
  if (failedDbs.length === 0) return false;
  if (failedDbs.includes(targetDb)) return false;
  if (failedDbs.every((db) => !isFullTextDatabase(db, config))) return true;
  const primaryPn = String(doc?.primary_pn ?? "").trim().toUpperCase();
  const rule = config.rescuePrefixRules?.[targetDb];
  if (!rule || !primaryPn) return false;
  if (Array.isArray(rule.includePrefixes) && rule.includePrefixes.length > 0) {
    if (!rule.includePrefixes.some((prefix) => primaryPn.startsWith(prefix.toUpperCase()))) return false;
  }
  if (Array.isArray(rule.excludePrefixes) && rule.excludePrefixes.length > 0) {
    if (rule.excludePrefixes.some((prefix) => primaryPn.startsWith(prefix.toUpperCase()))) return false;
  }
  return true;
}

/** Return true when a previously irrelevant document may be rescued by `incomingDatabase`. */
/**
 * Normalize `sim_val` from either `0..1` cosine ratio or `fusion-search`'s
 * `0..100` percentage scale into a `0..1` ratio (`null` when missing/invalid).
 */
export function normalizeSimValRatio(rawSim) {
  if (rawSim === null || rawSim === undefined || rawSim === "") return null;
  const n = Number(rawSim);
  if (!Number.isFinite(n) || n < 0) return null;
  return n > 1 ? Math.min(1, n / 100) : n;
}

export function canRescueIrrelevantDoc({
  doc,
  incomingDatabase,
  irrelevantDbs,
  reboundActive = false,
  reboundCutoffTs = 0,
  config = WORKFLOW_CONFIG,
}) {
  const targetDb = canonicalizeDatabaseCode(incomingDatabase, config);
  if (!targetDb || !isFullTextDatabase(targetDb, config)) return false;
  const rawRecorded = Array.isArray(irrelevantDbs) && irrelevantDbs.length > 0
    ? irrelevantDbs
    : (doc?.owner_database ? [doc.owner_database] : []);
  const recorded = [...new Set(rawRecorded.map((d) => canonicalizeDatabaseCode(d, config)).filter(Boolean))];
  if (recorded.length > 0 && recorded.every((db) => !isFullTextDatabase(db, config))) return true;
  if (reboundActive === true) {
    if (Number(doc?.updated_at ?? 0) >= Number(reboundCutoffTs || 0)) return false;
    const simRatio = normalizeSimValRatio(doc?.sim_val);
    if (simRatio !== null && simRatio >= config.readerAndLeases.highSimValIrrelevantThreshold) return true;
    return !recorded.includes(targetDb);
  }
  return false;
}

/**
 * Compare database provenance precedence for deduplication and upgrading.
 * Returns `> 0` when `incomingDb` supersedes `existingDb`, `< 0` when weaker, `0` on tie.
 */
export function compareDatabasePrecedence(incomingDb, existingDb, primaryPn = "", config = WORKFLOW_CONFIG) {
  const inc = canonicalizeDatabaseCode(incomingDb, config);
  const ext = canonicalizeDatabaseCode(existingDb, config);
  if (inc === ext) return 0;
  const incPolicy = inc ? getDatabasePolicy(inc, config) : null;
  const extPolicy = ext ? getDatabasePolicy(ext, config) : null;
  if (!incPolicy && !extPolicy) return 0;
  if (!incPolicy) return -1;
  if (!extPolicy) return 1;
  const incTier = incPolicy.contentTier === "full_text" ? 1 : 0;
  const extTier = extPolicy.contentTier === "full_text" ? 1 : 0;
  if (incTier !== extTier) return incTier - extTier;
  if (incTier === 1) {
    const pn = String(primaryPn ?? "").trim().toUpperCase();
    if (pn.length >= 2) {
      const nativeDb = pn.startsWith("CN") ? "CNTXT" : "ENTXT";
      const incNative = inc === nativeDb;
      const extNative = ext === nativeDb;
      if (incNative !== extNative) return incNative ? 1 : -1;
    }
    return Math.sign((extPolicy.fullTextPriority ?? Number.MAX_SAFE_INTEGER) - (incPolicy.fullTextPriority ?? Number.MAX_SAFE_INTEGER));
  }
  return 0;
}

/** Return true when at least one examiner profile dimension has been explicitly recorded. */
export function hasExplicitDocProfile(doc) {
  if (!doc || typeof doc !== "object") return false;
  return (
    (doc.field_proximity && doc.field_proximity !== "unknown")
    || (doc.problem_alignment && doc.problem_alignment !== "unknown")
    || (doc.d1_fitness && doc.d1_fitness !== "unknown")
  );
}

/** Compute deterministic examiner D1-suitability score from `doc_profile` weights in config. */
export function computeDocProfileScore(doc, config = WORKFLOW_CONFIG) {
  const weights = config.synthesisAndSetCover.docProfileScores;
  const field = doc?.field_proximity || "unknown";
  const problem = doc?.problem_alignment || "unknown";
  const fitness = doc?.d1_fitness || "unknown";
  return (
    (weights.fieldProximity[field] ?? weights.fieldProximity.unknown)
    + (weights.problemAlignment[problem] ?? weights.problemAlignment.unknown)
    + (weights.d1Fitness[fitness] ?? weights.d1Fitness.unknown)
  );
}

/**
 * Return true when an explicitly profiled document is unsuited to anchor D1
 * (distant technical field or poor overall architectural fitness).
 * Unprofiled legacy docs (`unknown`) return `false` for backward compatibility.
 */
export function isDisqualifiedAsPrimaryD1(doc) {
  if (!doc || typeof doc !== "object") return false;
  return doc.d1_fitness === "poor" || doc.field_proximity === "distant";
}
