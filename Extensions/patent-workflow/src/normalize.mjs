import { createHash } from "node:crypto";
import { getSupportedDatabases, WORKFLOW_CONFIG } from "./config.mjs";
import { fail } from "./errors.mjs";

export const SUPPORTED_DATABASES = Object.freeze(getSupportedDatabases());
const DB_SET = new Set(SUPPORTED_DATABASES);

const CLASS_PREFIX_RE = /^(?:IPC|CPC|IC)\s*:/i;
const PUB_STEM_RE = /^([A-Z]{2}[A-Z0-9]*?\d+)[A-Z]\d?$/;
const CN_PREFIX_12_RE = /^CN(\d{12})(?:\.?[0-9X])?$/i;
const CN_BARE_12_RE = /^((?:19|20)\d{2}[12389]\d{7})(?:\.?[0-9X])?$/i;
const CN_PREFIX_8_RE = /^CN(\d{8})(?:\.?[0-9X])?$/i;
const CN_BARE_8_RE = /^((?:8[5-9]|9\d|0[0-3])[12389]\d{5})(?:\.?[0-9X])?$/i;
const EP_AN_RE = /^(EP\d{7,10})(?:\.\d)?$/i;
const PCT_AN_RE = /^PCT\/([A-Z]{2})(\d{4})\/(\d{5,7})$/i;
const SENTINEL_AN_SET = new Set(["", "N/A", "NA", "NONE", "NULL", "UNKNOWN", "-", "—", "无"]);
const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

/** Normalize a displayed database code, mapping legacy alias CTTXT -> CNTXT. */
export function normalizeDatabase(raw) {
  if (typeof raw !== "string") {
    fail("INVALID_INPUT", `database must be one of ${SUPPORTED_DATABASES.join(", ")}`);
  }
  const upper = raw.trim().toUpperCase();
  const canonical = WORKFLOW_CONFIG.databaseAliases?.[upper] ?? upper;
  if (!DB_SET.has(canonical)) {
    fail("INVALID_INPUT", `database must be one of ${SUPPORTED_DATABASES.join(", ")}`);
  }
  return canonical;
}

function validateCalendarDate(year, month, day) {
  if (year < 1800 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * Normalize a filing/priority cutoff date to `YYYY.MM.DD`.
 * Accepts `YYYY.MM.DD`, `YYYY-MM-DD`, `YYYY/MM/DD`, `YYYY年M月D日`, or `YYYYMMDD`
 * with consistent separator style.
 */
export function normalizeCutoffDate(raw, { allowRaw = false } = {}) {
  if (raw === undefined || raw === null) return "";
  const text = String(raw).trim();
  if (!text) return "";

  const match = /^(\d{4})[ \t]*\.[ \t]*(\d{1,2})[ \t]*\.[ \t]*(\d{1,2})$/.exec(text)
    || /^(\d{4})[ \t]*-[ \t]*(\d{1,2})[ \t]*-[ \t]*(\d{1,2})$/.exec(text)
    || /^(\d{4})[ \t]*\/[ \t]*(\d{1,2})[ \t]*\/[ \t]*(\d{1,2})$/.exec(text)
    || /^(\d{4})[ \t]*年[ \t]*(\d{1,2})[ \t]*月[ \t]*(\d{1,2})[ \t]*日?$/.exec(text)
    || /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (validateCalendarDate(year, month, day)) {
      return `${String(year).padStart(4, "0")}.${String(month).padStart(2, "0")}.${String(day).padStart(2, "0")}`;
    }
    if (allowRaw) return "";
    fail("INVALID_DATE", `Invalid calendar cutoff date: '${text}'`);
  }
  if (allowRaw) return "";
  fail("INVALID_DATE", `Cannot parse cutoff date '${text}'; expected YYYY.MM.DD (or YYYY-MM-DD / YYYY/MM/DD / YYYYMMDD).`);
}

/** Split a `;`-joined provider pnId list into unique uppercase non-empty members. */
export function normalizePublicationMembers(pnId) {
  const seen = new Set();
  const out = [];
  for (const part of String(pnId ?? "").split(";")) {
    const normalized = part.replace(/[\s,\-/]+/gu, "").toUpperCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/** Strip trailing kind code (`A`, `A1`, `B`, `B2`, `U`, ...) to produce a stem key. */
export function extractPublicationStem(member) {
  const clean = String(member ?? "").replace(/[\s,\-/]+/gu, "").toUpperCase();
  const match = PUB_STEM_RE.exec(clean);
  if (match) return match[1];
  return /^[A-Z]{2}[A-Z0-9]*\d+$/.test(clean) ? clean : "";
}

/**
 * Normalize one application number member conservatively:
 * - Explicit CN numbers (or bare numbers matching real CN year/type patterns)
 *   strip check digits so `CN202210001234.5` and `202210001234` collide.
 * - Bare US/EP/KR/DE numbers are NOT rewritten to CN and never truncated.
 * - EP trailing `.check` digits and PCT slashes are normalized cleanly.
 * - Sentinel values (`N/A`, `NONE`, `null`, etc.) return `""`.
 */
export function normalizeApplicationNumber(raw) {
  const text = String(raw ?? "").trim().toUpperCase();
  if (SENTINEL_AN_SET.has(text)) return "";

  const pct = PCT_AN_RE.exec(text.replace(/\s+/gu, ""));
  if (pct) return `PCT${pct[1]}${pct[2]}${pct[3]}`;

  const stripped = text.replace(/[\s,/\\-]+/gu, "");
  if (SENTINEL_AN_SET.has(stripped)) return "";

  let match = CN_PREFIX_12_RE.exec(stripped) || CN_BARE_12_RE.exec(stripped);
  if (match) return `CN${match[1]}`;
  match = CN_PREFIX_8_RE.exec(stripped) || CN_BARE_8_RE.exec(stripped);
  if (match) return `CN${match[1]}`;
  match = EP_AN_RE.exec(stripped);
  if (match) return match[1];
  return stripped.replace(/\.+$/gu, "");
}

/** Split a `;`-joined provider anId list into unique canonical application aliases. */
export function normalizeApplicationMembers(anId) {
  const seen = new Set();
  const out = [];
  for (const part of String(anId ?? "").split(";")) {
    const normalized = normalizeApplicationNumber(part);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Extract all deduplication/family-merge aliases for a candidate patent hit.
 * Returns `{ primaryPn, aliases: Array<{ alias_type, alias_value }> }`.
 */
export function extractCandidateAliases({ pnId, anId = "" }) {
  const pnMembers = normalizePublicationMembers(pnId);
  if (pnMembers.length === 0) {
    fail("INVALID_INPUT", "Candidate pnId must contain at least one publication number.");
  }
  const primaryPn = pnMembers[0];
  const seen = new Set();
  const aliases = [];
  const push = (alias_type, alias_value) => {
    if (!alias_value) return;
    const key = `${alias_type}:${alias_value}`;
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push({ alias_type, alias_value });
  };
  for (const member of pnMembers) {
    push("pn", member);
    const stem = extractPublicationStem(member);
    if (stem) push("pn_stem", stem);
  }
  for (const an of normalizeApplicationMembers(anId)) {
    push("an", an);
  }
  return { primaryPn, aliases };
}

/** Validate and normalize an IPC/CPC classification code (no whitespace, no prefix). */
export function normalizeClassificationCode(code) {
  const text = String(code ?? "").trim();
  if (!text) fail("INVALID_CLASSIFICATION", "Classification code must not be empty.");
  if (CLASS_PREFIX_RE.test(text)) {
    fail("INVALID_CLASSIFICATION", `Classification code '${text}' must not include IPC:/CPC:/IC: prefix.`);
  }
  if (/\s/u.test(text)) {
    fail("INVALID_CLASSIFICATION", `Classification code '${text}' must not contain whitespace.`);
  }
  return text.toUpperCase();
}

/** Generate a stable, Windows-safe case_id from explicit id, application number, or title hash. */
export function generateCaseId({ caseId, applicationNumber, title }) {
  if (typeof caseId === "string" && caseId.trim()) {
    const clean = caseId.trim();
    if (
      clean === "."
      || clean === ".."
      || WIN_RESERVED_RE.test(clean)
      || !/^[A-Za-z0-9._-]+$/.test(clean)
      || clean.length > 80
    ) {
      fail("INVALID_INPUT", "case_id must be 1-80 safe ASCII characters [A-Za-z0-9._-] (no '.', '..', or Windows reserved names).");
    }
    return clean;
  }
  const normApp = normalizeApplicationNumber(applicationNumber);
  if (normApp && /^[A-Za-z0-9]+$/.test(normApp) && !WIN_RESERVED_RE.test(normApp) && normApp.length >= 6 && normApp.length <= 40) {
    return normApp;
  }
  const seed = String(title ?? "").trim() || String(applicationNumber ?? "").trim() || "untitled";
  const digest = createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 10);
  return `case_${digest}`;
}

/** Normalize whitespace for verbatim substring verification. */
export function collapseWhitespace(text) {
  return String(text ?? "").replace(/\s+/gu, " ").trim();
}

/** Strip all whitespace (for matching CJK verbatim excerpts wrapped across newlines). */
export function stripWhitespace(text) {
  return String(text ?? "").replace(/\s+/gu, "");
}
