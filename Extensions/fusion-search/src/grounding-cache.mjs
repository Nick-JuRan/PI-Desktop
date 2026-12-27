import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { publicationMembers } from "./record-registry.mjs";

export const DEFAULT_GROUNDING_DIR_NAME = "pi-patent-fulltext-grounding-v1";
export const GROUNDING_DB_FILENAME = "grounding.sqlite";
export const DEFAULT_MAX_DOCS = 300;
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS fulltext_grounding (
  member TEXT PRIMARY KEY,
  pn_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  max_paragraph INTEGER NOT NULL DEFAULT 0,
  heading_paragraphs_json TEXT NOT NULL DEFAULT '[]',
  paragraphs_json TEXT NOT NULL DEFAULT '{}',
  fetched_at INTEGER NOT NULL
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
  fetched_at
) VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(member) DO UPDATE SET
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

function normalizeGroundingMember(member) {
  return String(member ?? "").replace(/[\s,\-/]+/gu, "").toUpperCase();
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
 * description paragraphs keyed by normalized publication member.
 */
export function createGroundingCache({
  dbPath,
  maxDocs = DEFAULT_MAX_DOCS,
  ttlMs = DEFAULT_TTL_MS,
  nowMs = () => Date.now(),
} = {}) {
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
      handle.exec("PRAGMA busy_timeout = 5000;");
      handle.exec("PRAGMA journal_mode = WAL;");
      handle.exec("PRAGMA synchronous = NORMAL;");
      handle.exec(SCHEMA_SQL);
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

    recordDocument({ pnId, title = "", paragraphs = [] } = {}) {
      const members = [...new Set(publicationMembers(pnId).map(normalizeGroundingMember).filter(Boolean))];
      if (members.length === 0) return false;
      const normalizedPnId = String(pnId).trim();
      const normalizedTitle = typeof title === "string" ? title : "";
      const { paragraphsMap, headingParagraphs, maxParagraph } = buildParagraphIndex(paragraphs);
      const headingJson = JSON.stringify(headingParagraphs);
      const paragraphsJson = JSON.stringify(paragraphsMap);
      const rawNow = Number(nowMs());
      const now = Number.isFinite(rawNow) ? Math.trunc(rawNow) : Date.now();

      let handle = null;
      let inTransaction = false;
      try {
        const opened = ensureDb();
        handle = opened.handle;
        const { stmts } = opened;
        handle.exec("BEGIN IMMEDIATE");
        inTransaction = true;

        for (const member of members) {
          stmts.upsert.run(
            member,
            normalizedPnId,
            normalizedTitle,
            maxParagraph,
            headingJson,
            paragraphsJson,
            now,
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

        handle.exec("COMMIT");
        inTransaction = false;
        return true;
      } catch {
        if (inTransaction && handle) {
          try {
            handle.exec("ROLLBACK");
          } catch {
            // Swallow rollback failures to keep full-text reads fail-open.
          }
        }
        resetHandle();
        return false;
      }
    },

    close() {
      resetHandle();
    },
  };
}
