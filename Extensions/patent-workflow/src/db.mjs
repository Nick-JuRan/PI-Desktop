import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WORKFLOW_CONFIG } from "./config.mjs";

export const SCHEMA_VERSION = 7;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cases (
  case_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  raw_title TEXT NOT NULL,
  application_number TEXT NOT NULL DEFAULT '',
  filing_date TEXT NOT NULL DEFAULT '',
  priority_dates_json TEXT NOT NULL DEFAULT '[]',
  publication_date TEXT NOT NULL DEFAULT '',
  cutoff_date TEXT NOT NULL DEFAULT '',
  raw_date TEXT NOT NULL DEFAULT '',
  applicant TEXT NOT NULL DEFAULT '',
  inventor TEXT NOT NULL DEFAULT '',
  agency TEXT NOT NULL DEFAULT '',
  abstract TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'completed',
  missing_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS case_claims (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  claim_text TEXT NOT NULL,
  PRIMARY KEY (case_id, claim_no),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS case_description_sections (
  case_id TEXT NOT NULL,
  section_key TEXT NOT NULL,
  section_order INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (case_id, section_key),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS claim_analyses (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  target_claims_json TEXT NOT NULL DEFAULT '[]',
  technical_field TEXT NOT NULL DEFAULT '',
  technical_problem TEXT NOT NULL DEFAULT '',
  inventive_concept TEXT NOT NULL DEFAULT '',
  algorithm_flow TEXT NOT NULL DEFAULT '',
  key_means TEXT NOT NULL DEFAULT '',
  technical_effect TEXT NOT NULL DEFAULT '',
  effect_field TEXT NOT NULL DEFAULT '',
  effect_improvements_json TEXT NOT NULL DEFAULT '[]',
  pre_search_ck_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'completed',
  missing_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS search_elements (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  element_no INTEGER NOT NULL,
  name TEXT NOT NULL,
  source_claims_json TEXT NOT NULL DEFAULT '[]',
  priority TEXT NOT NULL DEFAULT 'core',
  ipc_json TEXT NOT NULL DEFAULT '[]',
  cpc_json TEXT NOT NULL DEFAULT '[]',
  class_unresolved_reason TEXT NOT NULL DEFAULT '',
  keywords_zh_json TEXT NOT NULL DEFAULT '[]',
  keywords_en_json TEXT NOT NULL DEFAULT '[]',
  keyword_units_json TEXT NOT NULL DEFAULT '[]',
  search_patterns_json TEXT NOT NULL DEFAULT '[]',
  keyword_unresolved_reason TEXT NOT NULL DEFAULT '',
  classified_at INTEGER,
  keywords_at INTEGER,
  PRIMARY KEY (case_id, claim_no, element_no),
  FOREIGN KEY (case_id, claim_no) REFERENCES claim_analyses(case_id, claim_no) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS claim_features (
  case_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  parent_claim_no INTEGER,
  parent_claim_nos_json TEXT NOT NULL DEFAULT '[]',
  feature_order INTEGER NOT NULL,
  is_inventive_point INTEGER NOT NULL DEFAULT 0,
  verbatim_text TEXT NOT NULL,
  gist TEXT NOT NULL DEFAULT '',
  semantic_spec_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (case_id, feature_id),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS semantic_baselines (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  element_id TEXT NOT NULL,
  reference_kind TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT '',
  terms_zh_json TEXT NOT NULL DEFAULT '[]',
  terms_en_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS search_rounds (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  database TEXT NOT NULL,
  round INTEGER NOT NULL,
  level TEXT NOT NULL DEFAULT '',
  strategy_group TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL,
  query_summary TEXT NOT NULL DEFAULT '',
  covered_features_json TEXT NOT NULL DEFAULT '[]',
  residual_features_json TEXT NOT NULL DEFAULT '[]',
  diff_note TEXT NOT NULL DEFAULT '',
  rationale TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL,
  total_hits INTEGER NOT NULL,
  total_pages INTEGER NOT NULL,
  shard_count INTEGER NOT NULL,
  min_reads_per_shard INTEGER NOT NULL,
  recommended_action TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, database, round),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS reader_shards (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  database TEXT NOT NULL,
  round INTEGER NOT NULL,
  shard_index INTEGER NOT NULL,
  assigned_pages_json TEXT NOT NULL,
  pages_read_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  slice_status TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  search_direction TEXT NOT NULL DEFAULT '',
  term_hints_zh_json TEXT NOT NULL DEFAULT '[]',
  term_hints_en_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, database, round, shard_index),
  FOREIGN KEY (case_id, claim_no, database, round)
    REFERENCES search_rounds(case_id, claim_no, database, round) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS patent_documents (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  doc_key TEXT NOT NULL,
  primary_pn TEXT NOT NULL,
  raw_pn_id TEXT NOT NULL DEFAULT '',
  raw_an_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'reading',
  verdict_type TEXT NOT NULL DEFAULT '',
  disclosed_features_json TEXT NOT NULL DEFAULT '[]',
  missing_features_json TEXT NOT NULL DEFAULT '[]',
  irrelevant_reason TEXT NOT NULL DEFAULT '',
  irrelevant_databases_json TEXT NOT NULL DEFAULT '[]',
  unavailable_reason TEXT NOT NULL DEFAULT '',
  unavailable_databases_json TEXT NOT NULL DEFAULT '[]',
  field_proximity TEXT NOT NULL DEFAULT 'unknown',
  problem_alignment TEXT NOT NULL DEFAULT 'unknown',
  d1_fitness TEXT NOT NULL DEFAULT 'unknown',
  combination_barriers TEXT NOT NULL DEFAULT '',
  sim_val REAL,
  evaluated_database TEXT NOT NULL DEFAULT '',
  owner_database TEXT NOT NULL DEFAULT '',
  owner_round INTEGER NOT NULL DEFAULT 0,
  owner_shard INTEGER NOT NULL DEFAULT 0,
  owner_batch TEXT NOT NULL DEFAULT '',
  lease_expires_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, doc_key),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS patent_doc_aliases (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  alias_type TEXT NOT NULL,
  alias_value TEXT NOT NULL,
  doc_key TEXT NOT NULL,
  PRIMARY KEY (case_id, claim_no, alias_type, alias_value),
  FOREIGN KEY (case_id, claim_no, doc_key)
    REFERENCES patent_documents(case_id, claim_no, doc_key) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS document_library_hits (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  doc_key TEXT NOT NULL,
  database TEXT NOT NULL,
  round INTEGER NOT NULL,
  shard_index INTEGER NOT NULL,
  raw_pn_id TEXT NOT NULL DEFAULT '',
  sim_val REAL,
  action TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, doc_key, database, round, shard_index),
  FOREIGN KEY (case_id, claim_no, doc_key)
    REFERENCES patent_documents(case_id, claim_no, doc_key) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS feature_evaluations (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  doc_key TEXT NOT NULL,
  database TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  status TEXT NOT NULL,
  disclosure_mode TEXT NOT NULL DEFAULT '',
  paragraphs_json TEXT NOT NULL DEFAULT '[]',
  quote TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  equivalence_note TEXT NOT NULL DEFAULT '',
  common_knowledge TEXT NOT NULL DEFAULT '',
  gap_note TEXT NOT NULL DEFAULT '',
  round INTEGER NOT NULL DEFAULT 0,
  shard_index INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, doc_key, database, feature_id),
  FOREIGN KEY (case_id, claim_no, doc_key)
    REFERENCES patent_documents(case_id, claim_no, doc_key) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS library_runs (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  database TEXT NOT NULL,
  library_status TEXT NOT NULL DEFAULT 'running',
  stop_reason TEXT NOT NULL DEFAULT '',
  preliminary INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, database),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS doc_key_redirects (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  old_doc_key TEXT NOT NULL,
  new_doc_key TEXT NOT NULL,
  PRIMARY KEY (case_id, claim_no, old_doc_key),
  FOREIGN KEY (case_id, claim_no, new_doc_key)
    REFERENCES patent_documents(case_id, claim_no, doc_key) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS verified_class_codes (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  code TEXT NOT NULL,
  system TEXT NOT NULL,
  meaning TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'classification_query',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, code, system),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS reader_batches (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  database TEXT NOT NULL,
  round INTEGER NOT NULL,
  shard_index INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  docs_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  search_direction TEXT NOT NULL DEFAULT '',
  term_hints_zh_json TEXT NOT NULL DEFAULT '[]',
  term_hints_en_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, database, round, shard_index, batch_id),
  FOREIGN KEY (case_id, claim_no, database, round, shard_index)
    REFERENCES reader_shards(case_id, claim_no, database, round, shard_index) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS feature_ck_assessments (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  feature_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  verdict TEXT NOT NULL,
  technical_problem TEXT NOT NULL DEFAULT '',
  rationale TEXT NOT NULL DEFAULT '',
  supporting_docs_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, feature_id, stage),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS arbitration_packs (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  pack_id TEXT NOT NULL,
  pack_rank INTEGER NOT NULL,
  pack_type TEXT NOT NULL,
  pool_digest TEXT NOT NULL,
  candidate_doc_keys_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  recheck_prompts_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, pack_id),
  FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS arbitration_verdicts (
  case_id TEXT NOT NULL,
  claim_no INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  pack_id TEXT NOT NULL,
  phase INTEGER NOT NULL DEFAULT 1,
  final_verdict TEXT NOT NULL,
  confidence_score INTEGER NOT NULL DEFAULT 0,
  confirmed_d1_doc_key TEXT NOT NULL DEFAULT '',
  confirmed_supp_doc_keys_json TEXT NOT NULL DEFAULT '[]',
  d1_qualification_note TEXT NOT NULL DEFAULT '',
  distinguishing_features_json TEXT NOT NULL DEFAULT '[]',
  objective_technical_problem TEXT NOT NULL DEFAULT '',
  combination_motivation TEXT NOT NULL DEFAULT '',
  compatibility_and_teaching_away TEXT NOT NULL DEFAULT '',
  unexpected_effect_assessment TEXT NOT NULL DEFAULT '',
  disqualification_code TEXT NOT NULL DEFAULT '',
  rebound_search_direction TEXT NOT NULL DEFAULT '',
  verified_features_json TEXT NOT NULL DEFAULT '[]',
  residual_ck_json TEXT NOT NULL DEFAULT '[]',
  per_claim_verdicts_json TEXT NOT NULL DEFAULT '[]',
  all_target_claims_refuted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, claim_no, pack_id),
  FOREIGN KEY (case_id, claim_no, pack_id)
    REFERENCES arbitration_packs(case_id, claim_no, pack_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_arb_packs_case ON arbitration_packs(case_id, claim_no, generation);
CREATE INDEX IF NOT EXISTS idx_arb_verdicts_case ON arbitration_verdicts(case_id, claim_no);
CREATE INDEX IF NOT EXISTS idx_ck_assess_case ON feature_ck_assessments(case_id, claim_no);
CREATE INDEX IF NOT EXISTS idx_batches_shard
  ON reader_batches(case_id, claim_no, database, round, shard_index, batch_index);
CREATE INDEX IF NOT EXISTS idx_aliases_doc ON patent_doc_aliases(case_id, claim_no, doc_key);
CREATE INDEX IF NOT EXISTS idx_docs_status ON patent_documents(case_id, claim_no, status);
CREATE INDEX IF NOT EXISTS idx_hits_lib_round ON document_library_hits(case_id, claim_no, database, round);
CREATE INDEX IF NOT EXISTS idx_evals_doc ON feature_evaluations(case_id, claim_no, doc_key);
CREATE INDEX IF NOT EXISTS idx_features_claim ON claim_features(case_id, claim_no);
`;

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function syncSleep(ms) {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

/** Convert a null-prototype row returned by node:sqlite to a plain object. */
export function plainRow(row) {
  if (!row || typeof row !== "object") return null;
  return { ...row };
}

/** Convert an array of null-prototype rows to plain objects. */
export function plainRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => ({ ...row }));
}

export function resolveDbPath({ workspacePath, dataPath } = {}) {
  const override = typeof process?.env?.PATENT_WORKFLOW_DB_PATH === "string"
    ? process.env.PATENT_WORKFLOW_DB_PATH.trim()
    : "";
  if (override) return override;
  const cleanData = typeof dataPath === "string" ? dataPath.trim() : "";
  const cleanWs = typeof workspacePath === "string" ? workspacePath.trim() : "";
  if (cleanData) {
    if (cleanWs) {
      const normalizedWs = resolve(cleanWs);
      const key = process.platform === "win32" ? normalizedWs.toLowerCase() : normalizedWs;
      const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
      return join(cleanData, "workspaces", hash, "workflow.sqlite");
    }
    return join(cleanData, "workflow.sqlite");
  }
  if (cleanWs) {
    return join(cleanWs, ".patent-workflow", "workflow.sqlite");
  }
  throw new Error("Unable to resolve SQLite path: neither dataPath nor workspacePath is available.");
}

export function openDatabase(dbPath, { workspacePath } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  // Set busy_timeout FIRST so concurrent openers wait instead of failing with
  // SQLITE_BUSY during WAL activation or idempotent DDL initialization.
  db.exec("PRAGMA busy_timeout = 10000;");
  let attempt = 0;
  for (;;) {
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA temp_store = MEMORY;
      `);
      withImmediateTransaction(db, () => {
        db.exec(SCHEMA_SQL);
        const existingVerRow = plainRow(
          db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get(),
        );
        const existingVer = existingVerRow ? Number(existingVerRow.value) : 0;
        const caseCols = plainRows(db.prepare("PRAGMA table_info(cases)").all());
        if (caseCols.length > 0) {
          if (!caseCols.some((c) => c.name === "filing_date")) {
            db.exec("ALTER TABLE cases ADD COLUMN filing_date TEXT NOT NULL DEFAULT ''");
          }
          if (!caseCols.some((c) => c.name === "priority_dates_json")) {
            db.exec("ALTER TABLE cases ADD COLUMN priority_dates_json TEXT NOT NULL DEFAULT '[]'");
          }
          if (!caseCols.some((c) => c.name === "publication_date")) {
            db.exec("ALTER TABLE cases ADD COLUMN publication_date TEXT NOT NULL DEFAULT ''");
          }
        }
        const elementCols = plainRows(db.prepare("PRAGMA table_info(search_elements)").all());
        if (!elementCols.some((c) => c.name === "keyword_units_json")) {
          db.exec("ALTER TABLE search_elements ADD COLUMN keyword_units_json TEXT NOT NULL DEFAULT '[]'");
        }
        if (!elementCols.some((c) => c.name === "source_claims_json")) {
          db.exec("ALTER TABLE search_elements ADD COLUMN source_claims_json TEXT NOT NULL DEFAULT '[]'");
        }
        if (!elementCols.some((c) => c.name === "priority")) {
          db.exec("ALTER TABLE search_elements ADD COLUMN priority TEXT NOT NULL DEFAULT 'core'");
        }
        if (!elementCols.some((c) => c.name === "search_patterns_json")) {
          db.exec("ALTER TABLE search_elements ADD COLUMN search_patterns_json TEXT NOT NULL DEFAULT '[]'");
        }
        const analysisCols = plainRows(db.prepare("PRAGMA table_info(claim_analyses)").all());
        if (analysisCols.length > 0) {
          if (!analysisCols.some((c) => c.name === "target_claims_json")) {
            db.exec("ALTER TABLE claim_analyses ADD COLUMN target_claims_json TEXT NOT NULL DEFAULT '[]'");
          }
          if (!analysisCols.some((c) => c.name === "algorithm_flow")) {
            db.exec("ALTER TABLE claim_analyses ADD COLUMN algorithm_flow TEXT NOT NULL DEFAULT ''");
          }
          if (!analysisCols.some((c) => c.name === "pre_search_ck_json")) {
            db.exec("ALTER TABLE claim_analyses ADD COLUMN pre_search_ck_json TEXT NOT NULL DEFAULT '[]'");
          }
        }
        const docCols = plainRows(db.prepare("PRAGMA table_info(patent_documents)").all());
        if (!docCols.some((c) => c.name === "owner_batch")) {
          db.exec("ALTER TABLE patent_documents ADD COLUMN owner_batch TEXT NOT NULL DEFAULT ''");
        }
        if (!docCols.some((c) => c.name === "unavailable_databases_json")) {
          db.exec("ALTER TABLE patent_documents ADD COLUMN unavailable_databases_json TEXT NOT NULL DEFAULT '[]'");
        }
        if (!docCols.some((c) => c.name === "irrelevant_databases_json")) {
          db.exec("ALTER TABLE patent_documents ADD COLUMN irrelevant_databases_json TEXT NOT NULL DEFAULT '[]'");
        }
        if (!docCols.some((c) => c.name === "field_proximity")) {
          db.exec("ALTER TABLE patent_documents ADD COLUMN field_proximity TEXT NOT NULL DEFAULT 'unknown'");
        }
        if (!docCols.some((c) => c.name === "problem_alignment")) {
          db.exec("ALTER TABLE patent_documents ADD COLUMN problem_alignment TEXT NOT NULL DEFAULT 'unknown'");
        }
        if (!docCols.some((c) => c.name === "d1_fitness")) {
          db.exec("ALTER TABLE patent_documents ADD COLUMN d1_fitness TEXT NOT NULL DEFAULT 'unknown'");
        }
        if (!docCols.some((c) => c.name === "combination_barriers")) {
          db.exec("ALTER TABLE patent_documents ADD COLUMN combination_barriers TEXT NOT NULL DEFAULT ''");
        }
        // Backfill failing database provenance on legacy unavailable rows so tiered rescue stays accurate.
        if (docCols.some((c) => c.name === "owner_database") && docCols.some((c) => c.name === "status")) {
          const aliasCases = Object.entries(WORKFLOW_CONFIG.databaseAliases ?? {})
            .map(([alias, target]) => `WHEN '${alias.toUpperCase().replace(/'/g, "''")}' THEN '${target.toUpperCase().replace(/'/g, "''")}'`)
            .join(" ");
          const normalizedExpr = aliasCases
            ? `CASE upper(trim(owner_database)) ${aliasCases} ELSE upper(trim(owner_database)) END`
            : "upper(trim(owner_database))";
          db.exec(`
            UPDATE patent_documents
            SET unavailable_databases_json = json_array(${normalizedExpr})
            WHERE status = 'unavailable' AND trim(owner_database) != '' AND unavailable_databases_json = '[]'
          `);
          db.exec(`
            UPDATE patent_documents
            SET irrelevant_databases_json = json_array(${normalizedExpr})
            WHERE status = 'irrelevant' AND trim(owner_database) != '' AND irrelevant_databases_json = '[]'
          `);
        }
        const featureCols = plainRows(db.prepare("PRAGMA table_info(claim_features)").all());
        if (featureCols.length > 0) {
          if (!featureCols.some((c) => c.name === "semantic_spec_json")) {
            db.exec("ALTER TABLE claim_features ADD COLUMN semantic_spec_json TEXT NOT NULL DEFAULT '{}'");
          }
          if (!featureCols.some((c) => c.name === "parent_claim_nos_json")) {
            db.exec("ALTER TABLE claim_features ADD COLUMN parent_claim_nos_json TEXT NOT NULL DEFAULT '[]'");
          }
          db.exec(`
            UPDATE claim_features
            SET parent_claim_nos_json = json_array(parent_claim_no)
            WHERE parent_claim_no IS NOT NULL AND parent_claim_nos_json = '[]'
          `);
        }
        const evalCols = plainRows(db.prepare("PRAGMA table_info(feature_evaluations)").all());
        if (evalCols.length > 0) {
          if (!evalCols.some((c) => c.name === "disclosure_mode")) {
            db.exec("ALTER TABLE feature_evaluations ADD COLUMN disclosure_mode TEXT NOT NULL DEFAULT ''");
          }
          if (!evalCols.some((c) => c.name === "equivalence_note")) {
            db.exec("ALTER TABLE feature_evaluations ADD COLUMN equivalence_note TEXT NOT NULL DEFAULT ''");
          }
          if (!evalCols.some((c) => c.name === "gap_note")) {
            db.exec("ALTER TABLE feature_evaluations ADD COLUMN gap_note TEXT NOT NULL DEFAULT ''");
          }
          if (!evalCols.some((c) => c.name === "quote")) {
            db.exec("ALTER TABLE feature_evaluations ADD COLUMN quote TEXT NOT NULL DEFAULT ''");
          }
        }
        if (!Number.isFinite(existingVer) || existingVer < SCHEMA_VERSION) {
          db.prepare(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)",
          ).run(String(SCHEMA_VERSION));
        }
        if (typeof workspacePath === "string" && workspacePath.trim()) {
          const normalizedWs = resolve(workspacePath.trim());
          const existingWsRow = plainRow(
            db.prepare("SELECT value FROM meta WHERE key = 'workspace_path'").get(),
          );
          if (!existingWsRow || existingWsRow.value !== normalizedWs) {
            db.prepare(
              "INSERT OR REPLACE INTO meta (key, value) VALUES ('workspace_path', ?)",
            ).run(normalizedWs);
          }
        }
      });
      break;
    } catch (error) {
      if (isBusyError(error) && attempt < 6) {
        attempt += 1;
        syncSleep(20 * attempt + Math.floor(Math.random() * 25));
        continue;
      }
      db.close();
      throw error;
    }
  }
  return db;
}

function isBusyError(error) {
  const baseCode = typeof error?.errcode === "number" ? error.errcode & 0xff : null;
  const msg = String(error?.message ?? error ?? "");
  return baseCode === 5 || baseCode === 6 || /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg);
}

/**
 * Execute `fn(db)` inside an exclusive `BEGIN IMMEDIATE` transaction with
 * bounded busy retries for multi-process WAL contention.
 */
export function withImmediateTransaction(db, fn, { maxRetries = 6 } = {}) {
  let attempt = 0;
  for (;;) {
    let begun = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      begun = true;
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (begun) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback errors after aborted transactions.
        }
      }
      if (isBusyError(error) && attempt < maxRetries) {
        attempt += 1;
        syncSleep(15 * attempt + Math.floor(Math.random() * 20));
        continue;
      }
      throw error;
    }
  }
}

/** Cached pool of DatabaseSync handles keyed by resolved path. */
export function createDatabasePool() {
  const handles = new Map();
  return {
    get(dbPath, options) {
      const normalizedPath = resolve(dbPath);
      const cacheKey = process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
      let db = handles.get(cacheKey);
      if (!db) {
        db = openDatabase(normalizedPath, options);
        handles.set(cacheKey, db);
      }
      return db;
    },
    closeAll() {
      for (const db of handles.values()) {
        try {
          db.close();
        } catch {
          // Best-effort shutdown.
        }
      }
      handles.clear();
    },
  };
}
