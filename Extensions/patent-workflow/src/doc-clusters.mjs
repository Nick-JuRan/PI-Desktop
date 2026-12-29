import { canonicalizeDatabaseCode, getDatabasePolicy, isFullTextDatabase } from "./config.mjs";
import { plainRow, plainRows } from "./db.mjs";
import { normalizePublicationMembers } from "./normalize.mjs";

function parseStringArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val.map((v) => String(v ?? "").trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function mergeUniqueDbs(a, b) {
  return [...new Set([...(a ?? []), ...(b ?? [])].map((v) => canonicalizeDatabaseCode(v)).filter(Boolean))];
}

function mergeBarriers(a, b) {
  const parts = [...new Set([String(a ?? "").trim(), String(b ?? "").trim()].filter(Boolean))];
  return parts.join("; ");
}

function isLiveFullTextReading(row, now) {
  return row.status === "reading"
    && Number(row.lease_expires_at) > now
    && isFullTextDatabase(row.owner_database);
}

function isKnownAbstractOnlyUnavailable(row) {
  if (row.status !== "unavailable") return false;
  const dbs = parseStringArray(row.unavailable_databases_json).map((d) => canonicalizeDatabaseCode(d)).filter(Boolean);
  const effective = dbs.length > 0 ? dbs : (row.owner_database ? [canonicalizeDatabaseCode(row.owner_database)] : []);
  return effective.length > 0 && effective.every((d) => getDatabasePolicy(d)?.contentTier === "abstract_only");
}

function isKnownAbstractOnlyIrrelevant(row) {
  if (row.status !== "irrelevant") return false;
  const dbs = parseStringArray(row.irrelevant_databases_json).map((d) => canonicalizeDatabaseCode(d)).filter(Boolean);
  const effective = dbs.length > 0 ? dbs : (row.owner_database ? [canonicalizeDatabaseCode(row.owner_database)] : []);
  return effective.length > 0 && effective.every((d) => getDatabasePolicy(d)?.contentTier === "abstract_only");
}

/**
 * Strictly transitive scalar precedence rank for merging document clusters:
 * evaluated(6) > irrelevant(full_text or legacy empty/unknown)(5)
 * > unavailable(full_text or legacy empty/unknown)(4) > reading(live full_text)(3)
 * > irrelevant(abstract_only)(2) > unavailable(abstract_only)(1) > reading(other/expired)(0).
 */
function clusterMergeRank(row, now) {
  if (row.status === "evaluated") return 6;
  if (row.status === "irrelevant") return isKnownAbstractOnlyIrrelevant(row) ? 2 : 5;
  if (row.status === "unavailable") return isKnownAbstractOnlyUnavailable(row) ? 1 : 4;
  if (row.status === "reading") return isLiveFullTextReading(row, now) ? 3 : 0;
  return -1;
}

export const STATUS_PRIORITY = Object.freeze({
  evaluated: 4,
  irrelevant: 3,
  unavailable: 2,
  reading: 1,
});

const VERDICT_PRIORITY = Object.freeze({ X: 3, Y: 2, A: 1 });

export const HIT_ACTION_PRIORITY = Object.freeze({
  evaluated: 8,
  irrelevant: 7,
  unavailable: 6,
  reused_evaluated: 5,
  reused_irrelevant: 4,
  reused_unavailable: 3,
  claimed: 2,
  skipped_locked: 1,
});

/** Follow any cluster-merge redirect chain to the surviving canonical doc_key. */
export function resolveDocKey(db, caseId, claimNo, docKey) {
  let current = docKey;
  const visited = new Set();
  const stmt = db.prepare(
    "SELECT new_doc_key FROM doc_key_redirects WHERE case_id = ? AND claim_no = ? AND old_doc_key = ?",
  );
  while (current && !visited.has(current)) {
    visited.add(current);
    const next = plainRow(stmt.get(caseId, claimNo, current));
    if (!next) break;
    current = next.new_doc_key;
  }
  return current;
}

/** Merge `;`-joined raw publication ID strings preserving unique uppercase members. */
export function mergeRawPnIds(a, b) {
  const members = [...new Set([...normalizePublicationMembers(a), ...normalizePublicationMembers(b)])];
  return members.join(";");
}

/** Upsert a shard hit row keeping the highest-precedence outcome action. */
export function upsertHit(db, { caseId, claimNo, docKey, database, round, shardIndex, rawPnId, simVal, action, now }) {
  const existing = plainRow(
    db.prepare(`
      SELECT action, raw_pn_id FROM document_library_hits
      WHERE case_id = ? AND claim_no = ? AND doc_key = ? AND database = ? AND round = ? AND shard_index = ?
    `).get(caseId, claimNo, docKey, database, round, shardIndex),
  );
  const nextAction = existing && (HIT_ACTION_PRIORITY[existing.action] ?? 0) > (HIT_ACTION_PRIORITY[action] ?? 0)
    ? existing.action
    : action;
  const mergedPn = existing ? mergeRawPnIds(existing.raw_pn_id, rawPnId) : rawPnId;
  db.prepare(`
    INSERT INTO document_library_hits (
      case_id, claim_no, doc_key, database, round, shard_index, raw_pn_id, sim_val, action, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(case_id, claim_no, doc_key, database, round, shard_index) DO UPDATE SET
      raw_pn_id = excluded.raw_pn_id,
      sim_val = COALESCE(excluded.sim_val, document_library_hits.sim_val),
      action = excluded.action,
      updated_at = excluded.updated_at
  `).run(caseId, claimNo, docKey, database, round, shardIndex, mergedPn, simVal, nextAction, now);
}

/**
 * Merge multiple matched document clusters into one deterministic winner row:
 * - Status priority: evaluated > irrelevant > unavailable > reading
 * - Verdict priority (when both evaluated): X > Y > A
 * - Backfills metadata (raw_pn_id, raw_an_id, title, sim_val)
 * - Keeps the latest lease when merging reading rows
 * - Preserves higher-priority hit actions and writes doc_key redirects
 */
export function mergeDocClusters(db, caseId, claimNo, matchedKeys, now) {
  const rows = matchedKeys
    .map((key) => plainRow(
      db.prepare("SELECT * FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?").get(caseId, claimNo, key),
    ))
    .filter(Boolean);
  if (rows.length <= 1) return rows[0] ?? null;

  rows.sort((a, b) => {
    const rankDiff = clusterMergeRank(b, now) - clusterMergeRank(a, now);
    if (rankDiff !== 0) return rankDiff;
    if (a.status === "evaluated") {
      const va = VERDICT_PRIORITY[a.verdict_type] ?? 0;
      const vb = VERDICT_PRIORITY[b.verdict_type] ?? 0;
      if (vb !== va) return vb - va;
    }
    if (a.status === "reading") {
      const aLive = Number(a.lease_expires_at) > now;
      const bLive = Number(b.lease_expires_at) > now;
      if (aLive !== bLive) return aLive ? -1 : 1;
    }
    if (a.created_at !== b.created_at) return a.created_at - b.created_at;
    return String(a.doc_key).localeCompare(String(b.doc_key));
  });

  const winner = rows[0];
  const losers = rows.slice(1);
  let rawPnId = winner.raw_pn_id;
  let rawAnId = winner.raw_an_id;
  let title = winner.title;
  let simVal = winner.sim_val;
  let leaseExpiresAt = Number(winner.lease_expires_at ?? 0);
  let unavailableDbs = parseStringArray(winner.unavailable_databases_json).map((d) => canonicalizeDatabaseCode(d)).filter(Boolean);
  if (winner.status === "unavailable" && unavailableDbs.length === 0 && winner.owner_database) {
    unavailableDbs = [canonicalizeDatabaseCode(winner.owner_database)].filter(Boolean);
  }
  let irrelevantDbs = parseStringArray(winner.irrelevant_databases_json).map((d) => canonicalizeDatabaseCode(d)).filter(Boolean);
  if (winner.status === "irrelevant" && irrelevantDbs.length === 0 && winner.owner_database) {
    irrelevantDbs = [canonicalizeDatabaseCode(winner.owner_database)].filter(Boolean);
  }
  let fieldProximity = winner.field_proximity || "unknown";
  let problemAlignment = winner.problem_alignment || "unknown";
  let d1Fitness = winner.d1_fitness || "unknown";
  let combinationBarriers = winner.combination_barriers || "";

  for (const loser of losers) {
    rawPnId = mergeRawPnIds(rawPnId, loser.raw_pn_id);
    const loserUnavail = parseStringArray(loser.unavailable_databases_json).map((d) => canonicalizeDatabaseCode(d)).filter(Boolean);
    if (loser.status === "unavailable" && loserUnavail.length === 0 && loser.owner_database) {
      const canon = canonicalizeDatabaseCode(loser.owner_database);
      if (canon) loserUnavail.push(canon);
    }
    unavailableDbs = mergeUniqueDbs(unavailableDbs, loserUnavail);
    const loserIrr = parseStringArray(loser.irrelevant_databases_json).map((d) => canonicalizeDatabaseCode(d)).filter(Boolean);
    if (loser.status === "irrelevant" && loserIrr.length === 0 && loser.owner_database) {
      const canon = canonicalizeDatabaseCode(loser.owner_database);
      if (canon) loserIrr.push(canon);
    }
    irrelevantDbs = mergeUniqueDbs(irrelevantDbs, loserIrr);
    if (fieldProximity === "unknown" && loser.field_proximity && loser.field_proximity !== "unknown") {
      fieldProximity = loser.field_proximity;
    }
    if (problemAlignment === "unknown" && loser.problem_alignment && loser.problem_alignment !== "unknown") {
      problemAlignment = loser.problem_alignment;
    }
    if (d1Fitness === "unknown" && loser.d1_fitness && loser.d1_fitness !== "unknown") {
      d1Fitness = loser.d1_fitness;
    }
    combinationBarriers = mergeBarriers(combinationBarriers, loser.combination_barriers);
    if (!rawAnId && loser.raw_an_id) rawAnId = loser.raw_an_id;
    const winnerBlank = !title || title === "(untitled)";
    const loserBlank = !loser.title || loser.title === "(untitled)";
    if (winnerBlank && !loserBlank) title = loser.title;
    if (typeof loser.sim_val === "number" && (typeof simVal !== "number" || loser.sim_val > simVal)) {
      simVal = loser.sim_val;
    }
    if (winner.status === "reading" && loser.status === "reading") {
      leaseExpiresAt = Math.max(leaseExpiresAt, Number(loser.lease_expires_at ?? 0));
    }

    const aliases = plainRows(
      db.prepare("SELECT alias_type, alias_value FROM patent_doc_aliases WHERE case_id = ? AND claim_no = ? AND doc_key = ?").all(caseId, claimNo, loser.doc_key),
    );
    const updateAlias = db.prepare(
      "UPDATE patent_doc_aliases SET doc_key = ? WHERE case_id = ? AND claim_no = ? AND alias_type = ? AND alias_value = ?",
    );
    for (const a of aliases) {
      updateAlias.run(winner.doc_key, caseId, claimNo, a.alias_type, a.alias_value);
    }

    const hits = plainRows(
      db.prepare("SELECT * FROM document_library_hits WHERE case_id = ? AND claim_no = ? AND doc_key = ?").all(caseId, claimNo, loser.doc_key),
    );
    for (const h of hits) {
      upsertHit(db, {
        caseId,
        claimNo,
        docKey: winner.doc_key,
        database: h.database,
        round: h.round,
        shardIndex: h.shard_index,
        rawPnId: h.raw_pn_id,
        simVal: h.sim_val,
        action: h.action,
        now: Math.max(h.updated_at, now),
      });
    }

    const evals = plainRows(
      db.prepare("SELECT * FROM feature_evaluations WHERE case_id = ? AND claim_no = ? AND doc_key = ?").all(caseId, claimNo, loser.doc_key),
    );
    const insertEval = db.prepare(`
      INSERT INTO feature_evaluations (
        case_id, claim_no, doc_key, database, feature_id, status, disclosure_mode, paragraphs_json,
        quote, summary, equivalence_note, common_knowledge, gap_note, round, shard_index, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(case_id, claim_no, doc_key, database, feature_id) DO UPDATE SET
        quote = CASE
          WHEN feature_evaluations.status = excluded.status AND feature_evaluations.quote = '' AND excluded.quote != ''
            THEN excluded.quote
          ELSE feature_evaluations.quote
        END,
        equivalence_note = CASE
          WHEN feature_evaluations.status = excluded.status AND feature_evaluations.equivalence_note = '' AND excluded.equivalence_note != ''
            THEN excluded.equivalence_note
          ELSE feature_evaluations.equivalence_note
        END,
        gap_note = CASE
          WHEN feature_evaluations.status = excluded.status AND feature_evaluations.gap_note = '' AND excluded.gap_note != ''
            THEN excluded.gap_note
          ELSE feature_evaluations.gap_note
        END
    `);
    for (const ev of evals) {
      insertEval.run(
        caseId, claimNo, winner.doc_key, ev.database, ev.feature_id, ev.status, ev.disclosure_mode ?? "",
        ev.paragraphs_json, ev.quote ?? "", ev.summary, ev.equivalence_note ?? "", ev.common_knowledge, ev.gap_note ?? "",
        ev.round, ev.shard_index, ev.updated_at,
      );
    }

    // Repoint any existing redirects pointing to loser, then record loser -> winner.
    db.prepare(
      "UPDATE doc_key_redirects SET new_doc_key = ? WHERE case_id = ? AND claim_no = ? AND new_doc_key = ?",
    ).run(winner.doc_key, caseId, claimNo, loser.doc_key);
    db.prepare(
      "INSERT OR REPLACE INTO doc_key_redirects (case_id, claim_no, old_doc_key, new_doc_key) VALUES (?, ?, ?, ?)",
    ).run(caseId, claimNo, loser.doc_key, winner.doc_key);

    db.prepare("DELETE FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?")
      .run(caseId, claimNo, loser.doc_key);
  }

  const sameStatusTimestamps = rows
    .filter((r) => r.status === winner.status)
    .map((r) => Number(r.updated_at))
    .filter((ts) => Number.isFinite(ts) && ts > 0);
  const mergedUpdatedAt = winner.status === "reading"
    ? now
    : (sameStatusTimestamps.length > 0 ? Math.max(...sameStatusTimestamps) : Number(winner.updated_at ?? now));

  db.prepare(`
    UPDATE patent_documents
    SET raw_pn_id = ?, raw_an_id = ?, title = ?, sim_val = ?,
        unavailable_databases_json = ?,
        irrelevant_databases_json = ?,
        field_proximity = ?, problem_alignment = ?, d1_fitness = ?, combination_barriers = ?,
        lease_expires_at = CASE WHEN status = 'reading' THEN ? ELSE lease_expires_at END,
        updated_at = ?
    WHERE case_id = ? AND claim_no = ? AND doc_key = ?
  `).run(
    rawPnId, rawAnId, title, simVal,
    JSON.stringify(unavailableDbs),
    JSON.stringify(irrelevantDbs),
    fieldProximity, problemAlignment, d1Fitness, combinationBarriers,
    leaseExpiresAt, mergedUpdatedAt, caseId, claimNo, winner.doc_key,
  );

  return plainRow(
    db.prepare("SELECT * FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?").get(caseId, claimNo, winner.doc_key),
  );
}

/** Backfill missing metadata onto an already-matched single-cluster document row. */
export function backfillDocMetadata(db, { caseId, claimNo, doc, rawPnId, rawAnId, title, simVal }) {
  const nextRawPnId = mergeRawPnIds(doc.raw_pn_id, rawPnId);
  const nextRawAnId = doc.raw_an_id || rawAnId || "";
  const docBlankTitle = !doc.title || doc.title === "(untitled)";
  const incomingBlankTitle = !title || title === "(untitled)";
  const nextTitle = docBlankTitle && !incomingBlankTitle ? title : doc.title;
  const nextSimVal = typeof simVal === "number" && (typeof doc.sim_val !== "number" || simVal > doc.sim_val)
    ? simVal
    : doc.sim_val;
  if (
    nextRawPnId === doc.raw_pn_id
    && nextRawAnId === doc.raw_an_id
    && nextTitle === doc.title
    && nextSimVal === doc.sim_val
  ) {
    return doc;
  }
  db.prepare(`
    UPDATE patent_documents
    SET raw_pn_id = ?, raw_an_id = ?, title = ?, sim_val = ?
    WHERE case_id = ? AND claim_no = ? AND doc_key = ?
  `).run(nextRawPnId, nextRawAnId, nextTitle, nextSimVal, caseId, claimNo, doc.doc_key);
  return { ...doc, raw_pn_id: nextRawPnId, raw_an_id: nextRawAnId, title: nextTitle, sim_val: nextSimVal };
}
