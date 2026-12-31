/**
 * In-process registry of the records this plugin has already shown the agent.
 *
 * `fusion_full_text` takes one argument, the `pnId` listed in a result page.
 * The quick-view endpoint also wants the search session (`ssid` header), the
 * view database and, as a fallback identity, the application number. Every one
 * of those passed through this plugin already: the Boolean search knows which
 * database it searched and which session it created, and the result page sees
 * the raw provider rows (`ssId`, `anId`, `dbName`, `ti`) before projecting them.
 * Remembering them here keeps those fields out of the tool schema.
 *
 * The registry is process-scoped state like `activeSemanticElementId`: the main
 * agent and its delegates share one plugin instance, so a record the reader is
 * asked to read was listed moments earlier. A miss (app restart, a pnId that
 * never appeared in a result page) is not an error; the caller sends a bare
 * request and lets the provider decide.
 */

import { readFileSync } from "node:fs";
import { cleanMarkup, firstDetailText } from "./semantic-result-page.mjs";

export const RECORD_REGISTRY_MAX_RECORDS = 40_000;
export const RECORD_REGISTRY_MAX_SESSIONS = 500;

const LINTER_POLICY = JSON.parse(readFileSync(new URL("../config/linter-policy.json", import.meta.url), "utf8"));
const DATABASE_ALIASES = Object.freeze(
  Object.fromEntries(
    Object.entries(LINTER_POLICY.databaseAliases ?? {}).map(([alias, target]) => [
      String(alias).toUpperCase(),
      String(target).toUpperCase(),
    ]),
  ),
);
const isFullTextPolicy = (policy) => (
  policy?.defaultTextField === "BA"
  || (Array.isArray(policy?.allowedTextFields) && policy.allowedTextFields.includes("CLMS"))
);
const FULL_TEXT_DATABASES = new Set(
  Object.entries(LINTER_POLICY.databases ?? {})
    .filter(([, policy]) => isFullTextPolicy(policy))
    .map(([code]) => String(code).toUpperCase()),
);
const ABSTRACT_ONLY_DATABASES = new Set(
  Object.entries(LINTER_POLICY.databases ?? {})
    .filter(([, policy]) => !isFullTextPolicy(policy))
    .map(([code]) => String(code).toUpperCase()),
);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

/** Canonicalize a Fusion Search database code using `config/linter-policy.json` aliases. */
export function canonicalizeDatabase(database) {
  const upper = text(database).toUpperCase();
  if (!upper) return "";
  return DATABASE_ALIASES[upper] ?? upper;
}

/** True when `database` is a full-text database (`CNTXT`, `ENTXTC`, `ENTXT`). */
export function isFullTextDatabase(database) {
  return FULL_TEXT_DATABASES.has(canonicalizeDatabase(database));
}

/** True when `database` is an abstract-only database (`DWPI`, `VEN`). */
export function isAbstractOnlyDatabase(database) {
  return ABSTRACT_ONLY_DATABASES.has(canonicalizeDatabase(database));
}

/**
 * Priority rank of a database for a given normalized publication member.
 *
 * Full-text databases (`CNTXT`, `ENTXT`, `ENTXTC`) always outrank abstract-only
 * (`DWPI`, `VEN`) and unknown/empty databases. `CNTXT` has top priority across
 * all members; for non-CN members, `ENTXT` is preferred over `ENTXTC`.
 */
function databasePriority(database, member) {
  const canonical = canonicalizeDatabase(database);
  if (canonical === "CNTXT") return 30;
  if (FULL_TEXT_DATABASES.has(canonical)) {
    if (!member.startsWith("CN")) {
      if (canonical === "ENTXT") return 25;
      if (canonical === "ENTXTC") return 20;
    }
    return 20;
  }
  if (ABSTRACT_ONLY_DATABASES.has(canonical)) return 10;
  return canonical ? 5 : 0;
}

/** Members of a provider `pnId` (`CN1A;CN1B`), normalized and deduplicated for lookup. */
export function publicationMembers(pnId) {
  const seen = new Set();
  const out = [];
  for (const part of text(pnId).split(";")) {
    const normalized = part.replace(/[\s,\-/]+/gu, "").toUpperCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function evictOldest(map, max) {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

export function createRecordRegistry({
  maxRecords = RECORD_REGISTRY_MAX_RECORDS,
  maxSessions = RECORD_REGISTRY_MAX_SESSIONS,
} = {}) {
  /** session_id → displayed database code */
  const sessions = new Map();
  /** normalized publication member → record facts */
  const records = new Map();

  return {
    /** Remember which database a Boolean search session was run against. */
    rememberSession(sessionId, database) {
      const id = text(sessionId);
      const db = canonicalizeDatabase(database);
      if (!id || !db) return;
      sessions.delete(id);
      sessions.set(id, db);
      evictOldest(sessions, maxSessions);
    },

    /** Remember the raw provider rows of one result page. */
    rememberRecords(sessionId, rows) {
      const session = text(sessionId);
      if (!Array.isArray(rows)) return;
      const isBlankTitle = (t) => !t || t === "(untitled)";
      for (const row of rows) {
        if (!isObject(row)) continue;
        const pnId = text(row.pnId);
        const members = publicationMembers(pnId);
        if (members.length === 0) continue;
        const db = canonicalizeDatabase(row.dbName) || sessions.get(session) || "";
        const rawTitle = typeof row.ti === "string" ? cleanMarkup(row.ti).trim() : firstDetailText(row.ti);
        const record = {
          pnId,
          anId: text(row.anId),
          database: db,
          sessionId: text(row.ssId) || session,
          title: isBlankTitle(rawTitle) ? "" : rawTitle,
        };
        for (const member of members) {
          const existing = records.get(member);
          records.delete(member);
          if (existing && databasePriority(existing.database, member) > databasePriority(record.database, member)) {
            // Preserve higher-tier database session (e.g. full-text over abstract-only, CNTXT over other full-text)
            // while backfilling missing metadata.
            records.set(member, {
              ...existing,
              anId: existing.anId || record.anId,
              title: isBlankTitle(existing.title) ? record.title : existing.title,
            });
          } else if (existing) {
            records.set(member, {
              ...record,
              anId: record.anId || existing.anId,
              title: isBlankTitle(record.title) ? existing.title : record.title,
            });
          } else {
            records.set(member, record);
          }
        }
      }
      evictOldest(records, maxRecords);
    },

    /**
     * Facts for a pnId as the agent typed it: the whole provider value or any
     * one of its members. `null` when nothing was listed under it.
     */
    resolve(pnId) {
      for (const member of publicationMembers(pnId)) {
        const record = records.get(member);
        if (record) return { ...record };
      }
      return null;
    },

    /** Database a session was searched in, when this plugin created it. */
    databaseForSession(sessionId) {
      return sessions.get(text(sessionId)) ?? "";
    },

    clear() {
      sessions.clear();
      records.clear();
    },
  };
}
