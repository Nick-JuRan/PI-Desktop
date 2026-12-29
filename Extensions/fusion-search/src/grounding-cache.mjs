import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { publicationMembers } from "./record-registry.mjs";

export const DEFAULT_GROUNDING_DIR_NAME = "pi-patent-fulltext-grounding-v1";
export const GROUNDING_DB_FILENAME = "grounding.sqlite";
export const DEFAULT_MAX_DOCS = 300;
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BUSY_TIMEOUT_MS = 2000;
export const DEFAULT_MAX_BUSY_RETRIES = 4;

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function syncSleep(ms) {
  if (ms > 0) Atomics.wait(sleepBuffer, 0, 0, ms);
}

function isBusyError(error) {
  const baseCode = typeof error?.errcode === "number" ? error.errcode & 0xff : null;
  const msg = String(error?.message ?? error ?? "");
  return baseCode === 5 || baseCode === 6 || /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg);
}

function busyRetryDelayMs(attempt) {
  return 15 + Math.floor(Math.random() * 21) + Math.min(attempt - 1, 3) * 10;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS fulltext_grounding (
  member TEXT PRIMARY KEY,
  pn_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  max_paragraph INTEGER NOT NULL DEFAULT 0,
  heading_paragraphs_json TEXT NOT NULL DEFAULT '[]',
  paragraphs_json TEXT NOT NULL DEFAULT '{}',
  fetched_at INTEGER NOT NULL,
  document_json TEXT NOT NULL DEFAULT '',
  has_full_document INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ftg_fetched ON fulltext_grounding(fetched_at);
`;

const UPSERT_SQL = `
INSERT INTO fulltext_grounding (
  member,
  pn_id,
  title,
  max_paragraph,
  heading_paragraphs_json,
  paragraphs_json,
  fetched_at,
  document_json,
  has_full_document
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(member) DO UPDATE SET
  document_json = CASE
    WHEN excluded.has_full_document = 1 THEN excluded.document_json
    WHEN fulltext_grounding.paragraphs_json != excluded.paragraphs_json THEN ''
    ELSE fulltext_grounding.document_json
  END,
  has_full_document = CASE
    WHEN excluded.has_full_document = 1 THEN 1
    WHEN fulltext_grounding.paragraphs_json != excluded.paragraphs_json THEN 0
    ELSE fulltext_grounding.has_full_document
  END,
  pn_id = excluded.pn_id,
  title = excluded.title,
  max_paragraph = excluded.max_paragraph,
  heading_paragraphs_json = excluded.heading_paragraphs_json,
  paragraphs_json = excluded.paragraphs_json,
  fetched_at = excluded.fetched_at
`;

/** Resolve the SQLite path used for cross-plugin full-text paragraph grounding. */
export function resolveGroundingCachePath({ dbPath } = {}) {
  if (typeof dbPath === "string" && dbPath.trim().length > 0) return dbPath;
  const envDir = process.env.PI_PATENT_GROUNDING_DIR?.trim();
  const dir = envDir || join(tmpdir(), DEFAULT_GROUNDING_DIR_NAME);
  return join(dir, GROUNDING_DB_FILENAME);
}

function buildParagraphIndex(paragraphs) {
  const paragraphsMap = {};
  const headingSet = new Set();
  let maxParagraph = 0;
  if (!Array.isArray(paragraphs)) {
    return { paragraphsMap, headingParagraphs: [], maxParagraph };
  }
  for (const item of paragraphs) {
    if (!item || typeof item !== "object") continue;
    const n = Number(item.n);
    if (!Number.isInteger(n) || n < 0) continue;
    if (n > maxParagraph) maxParagraph = n;
    const key = String(n).padStart(4, "0");
    if (item.heading === true) {
      headingSet.add(key);
      continue;
    }
    const text = typeof item.text === "string" ? item.text : "";
    if (text.trim().length > 0) {
      paragraphsMap[key] = text;
    }
  }
  return {
    paragraphsMap,
    headingParagraphs: [...headingSet],
    maxParagraph,
  };
}

function serializeFullDocument(claims, paragraphs) {
  const cleanClaims = [];
  for (const item of claims) {
    if (!item || typeof item !== "object") continue;
    const text = typeof item.text === "string" ? item.text : "";
    if (!text) continue;
    const n = Number(item.n);
    cleanClaims.push({
      ...(Number.isInteger(n) && n >= 0 ? { n } : {}),
      text,
    });
  }
  const cleanParagraphs = [];
  if (Array.isArray(paragraphs)) {
    for (const item of paragraphs) {
      if (!item || typeof item !== "object") continue;
      const n = Number(item.n);
      const text = typeof item.text === "string" ? item.text : "";
      if (!Number.isInteger(n) || n < 0 || !text) continue;
      cleanParagraphs.push({ n, text, heading: item.heading === true });
    }
  }
  return JSON.stringify({ claims: cleanClaims, paragraphs: cleanParagraphs });
}

function migrateSchema(handle) {
  const columns = handle.prepare("PRAGMA table_info(fulltext_grounding)").all();
  const names = new Set(columns.map((col) => String(col.name)));
  if (!names.has("document_json")) {
    handle.exec("ALTER TABLE fulltext_grounding ADD COLUMN document_json TEXT NOT NULL DEFAULT ''");
  }
  if (!names.has("has_full_document")) {
    handle.exec("ALTER TABLE fulltext_grounding ADD COLUMN has_full_document INTEGER NOT NULL DEFAULT 0");
  }
}

function withImmediateTransaction(handle, fn, maxRetries) {
  let attempt = 0;
  for (;;) {
    let begun = false;
    try {
      handle.exec("BEGIN IMMEDIATE");
      begun = true;
      const result = fn(handle);
      handle.exec("COMMIT");
      return result;
    } catch (error) {
      if (begun) {
        try {
          handle.exec("ROLLBACK");
        } catch {
          // Swallow rollback failures so retries or fail-open paths proceed cleanly.
        }
      }
      if (isBusyError(error) && attempt < maxRetries) {
        attempt += 1;
        syncSleep(busyRetryDelayMs(attempt));
        continue;
      }
      throw error;
    }
  }
}

function withBusyRetry(fn, maxRetries) {
  let attempt = 0;
  for (;;) {
    try {
      return fn();
    } catch (error) {
      if (isBusyError(error) && attempt < maxRetries) {
        attempt += 1;
        syncSleep(busyRetryDelayMs(attempt));
        continue;
      }
      throw error;
    }
  }
}

function safeClose(handle) {
  if (!handle) return;
  try {
    handle.close();
  } catch {
    // Closing a failed or already-closed handle must remain fail-open.
  }
}

/**
 * Create a lazy, bounded, fail-open SQLite cache storing parsed patent
 * description paragraphs and optional full parsed documents keyed by
 * normalized publication member.
 */
export function createGroundingCache({
  dbPath,
  maxDocs = DEFAULT_MAX_DOCS,
  ttlMs = DEFAULT_TTL_MS,
  nowMs = () => Date.now(),
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  maxBusyRetries = DEFAULT_MAX_BUSY_RETRIES,
} = {}) {
  const effectiveBusyTimeoutMs = Number.isFinite(busyTimeoutMs) && busyTimeoutMs >= 0
    ? Math.trunc(busyTimeoutMs)
    : DEFAULT_BUSY_TIMEOUT_MS;
  const effectiveMaxRetries = Number.isInteger(maxBusyRetries) && maxBusyRetries >= 0
    ? maxBusyRetries
    : DEFAULT_MAX_BUSY_RETRIES;

  let db = null;
  let openedPath = null;
  let statements = null;

  function resetHandle() {
    const handle = db;
    db = null;
    openedPath = null;
    statements = null;
    safeClose(handle);
  }

  function ensureDb() {
    if (db) return { handle: db, stmts: statements };
    const targetPath = resolveGroundingCachePath({ dbPath });
    if (targetPath !== ":memory:") {
      mkdirSync(dirname(targetPath), { recursive: true });
    }
    const handle = new DatabaseSync(targetPath);
    try {
      handle.exec(`PRAGMA busy_timeout = ${effectiveBusyTimeoutMs};`);
      withBusyRetry(() => {
        handle.exec("PRAGMA journal_mode = WAL;");
        handle.exec("PRAGMA synchronous = NORMAL;");
        withImmediateTransaction(handle, () => {
          handle.exec(SCHEMA_SQL);
          migrateSchema(handle);
        }, effectiveMaxRetries);
      }, effectiveMaxRetries);
      const stmts = {
        upsert: handle.prepare(UPSERT_SQL),
        pruneExpired: handle.prepare("DELETE FROM fulltext_grounding WHERE fetched_at < ?"),
        listPnIds: handle.prepare(
          "SELECT pn_id, MAX(fetched_at) AS last_fetched FROM fulltext_grounding GROUP BY pn_id ORDER BY last_fetched DESC, pn_id ASC",
        ),
        deleteByPnId: handle.prepare("DELETE FROM fulltext_grounding WHERE pn_id = ?"),
      };
      db = handle;
      openedPath = targetPath;
      statements = stmts;
      return { handle, stmts };
    } catch (error) {
      safeClose(handle);
      throw error;
    }
  }

  return {
    getDbPath() {
      return openedPath ?? resolveGroundingCachePath({ dbPath });
    },

    recordDocument({ pnId, title = "", claims, paragraphs = [], fullDocumentPnId } = {}) {
      const members = publicationMembers(pnId);
      if (members.length === 0) return false;
      const normalizedPnId = String(pnId).trim();
      const normalizedTitle = typeof title === "string" ? title : "";
      const { paragraphsMap, headingParagraphs, maxParagraph } = buildParagraphIndex(paragraphs);
      const headingJson = JSON.stringify(headingParagraphs);
      const paragraphsJson = JSON.stringify(paragraphsMap);
      const hasFullDocument = Array.isArray(claims) ? 1 : 0;
      const documentJson = hasFullDocument === 1 ? serializeFullDocument(claims, paragraphs) : "";
      const scopedFullMembers = hasFullDocument === 1 && typeof fullDocumentPnId === "string"
        ? publicationMembers(fullDocumentPnId)
        : [];
      const fullDocMembers = hasFullDocument === 1
        ? new Set(scopedFullMembers.length > 0 ? scopedFullMembers : members)
        : null;
      const rawNow = Number(nowMs());
      const now = Number.isFinite(rawNow) ? Math.trunc(rawNow) : Date.now();

      try {
        const { handle, stmts } = ensureDb();
        withImmediateTransaction(handle, () => {
          for (const member of members) {
            const memberHasFull = hasFullDocument === 1 && fullDocMembers.has(member) ? 1 : 0;
            const memberDocumentJson = memberHasFull === 1 ? documentJson : "";
            stmts.upsert.run(
              member,
              normalizedPnId,
              normalizedTitle,
              maxParagraph,
              headingJson,
              paragraphsJson,
              now,
              memberDocumentJson,
              memberHasFull,
            );
          }

          if (Number.isFinite(ttlMs) && ttlMs >= 0) {
            stmts.pruneExpired.run(now - ttlMs);
          }

          if (Number.isInteger(maxDocs) && maxDocs >= 0) {
            const rows = stmts.listPnIds.all();
            for (let i = maxDocs; i < rows.length; i += 1) {
              stmts.deleteByPnId.run(String(rows[i].pn_id));
            }
          }
        }, effectiveMaxRetries);
        return true;
      } catch {
        resetHandle();
        return false;
      }
    },

    getDocumentByMembers(members) {
      const rawList = Array.isArray(members) ? members : typeof members === "string" ? [members] : [];
      const normalized = [...new Set(rawList.flatMap((item) => publicationMembers(item)))];
      if (normalized.length === 0) return null;

      if (!db) {
        const targetPath = resolveGroundingCachePath({ dbPath });
        if (targetPath === ":memory:" || !existsSync(targetPath)) return null;
      }

      const rawNow = Number(nowMs());
      const now = Number.isFinite(rawNow) ? Math.trunc(rawNow) : Date.now();
      const enforceTtl = Number.isFinite(ttlMs) && ttlMs >= 0;

      try {
        const { handle } = ensureDb();
        const placeholders = normalized.map(() => "?").join(", ");
        const sql = enforceTtl
          ? `
            SELECT pn_id, title, document_json
            FROM fulltext_grounding
            WHERE member IN (${placeholders})
              AND has_full_document = 1
              AND document_json != ''
              AND fetched_at >= ?
            ORDER BY fetched_at DESC
            LIMIT 1
          `
          : `
            SELECT pn_id, title, document_json
            FROM fulltext_grounding
            WHERE member IN (${placeholders})
              AND has_full_document = 1
              AND document_json != ''
            ORDER BY fetched_at DESC
            LIMIT 1
          `;
        const params = enforceTtl ? [...normalized, now - ttlMs] : normalized;
        const row = withBusyRetry(() => handle.prepare(sql).get(...params), effectiveMaxRetries);
        if (!row) return null;
        const parsed = JSON.parse(String(row.document_json ?? ""));
        if (
          !parsed ||
          typeof parsed !== "object" ||
          !Array.isArray(parsed.claims) ||
          !Array.isArray(parsed.paragraphs)
        ) {
          return null;
        }
        if (parsed.claims.length === 0 && parsed.paragraphs.length === 0) return null;
        return {
          pnId: String(row.pn_id ?? ""),
          title: String(row.title ?? ""),
          claims: parsed.claims,
          paragraphs: parsed.paragraphs,
        };
      } catch {
        resetHandle();
        return null;
      }
    },

    close() {
      resetHandle();
    },
  };
}
