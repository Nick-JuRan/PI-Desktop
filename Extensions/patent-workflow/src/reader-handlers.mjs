import { verifyGroundedCitations } from "./citation-grounding.mjs";
import { computeEffectiveCover, formatClaimFeature, formatScopeFeature, loadApplicationContext, loadClaimScope, splitGapsByClaimScope } from "./claim-scope.mjs";
import { canonicalizeDatabaseCode, canRescueIrrelevantDoc, canRescueUnavailableDoc, compareDatabasePrecedence, normalizeSimValRatio, WORKFLOW_CONFIG } from "./config.mjs";
import { plainRow, plainRows, withImmediateTransaction } from "./db.mjs";
import { validateAndComputeEvaluation, validateDocProfile } from "./disclosure-policy.mjs";
import { backfillDocMetadata, mergeDocClusters, resolveDocKey, upsertHit } from "./doc-clusters.mjs";
import { fail } from "./errors.mjs";
import { extractCandidateAliases, normalizeDatabase } from "./normalize.mjs";
import {
  assertDocInBatch, assignClaimedToBatches, finalizeUnfinishedShardBatches, handleFinishReaderBatch,
  handleGetReaderBatch, loadShardBatchesSummary, MAX_DOCS_PER_READER, normalizeHints,
  refreshBatchSiblingLeases, resolveBatchCoordinates,
} from "./reader-batches.mjs";
import { loadEvaluatedDocs } from "./search-handlers.mjs";

export const DEFAULT_LEASE_TTL_MS = WORKFLOW_CONFIG.readerAndLeases.leaseTtlMs;
const PLACEHOLDER_IRRELEVANT_RE = /^(?:Not relevant to target claim\.?|无关|不相关|无价值|N\/A|none)$/i;

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

function loadShardBriefStats(db, caseId, claimNo, database, round, shardIndex) {
  const row = plainRow(db.prepare(`
    SELECT
      SUM(CASE WHEN action IN ('evaluated', 'irrelevant') THEN 1 ELSE 0 END) AS full_text_read,
      SUM(CASE WHEN action = 'evaluated' THEN 1 ELSE 0 END) AS recorded,
      SUM(CASE WHEN action = 'irrelevant' THEN 1 ELSE 0 END) AS irrelevant,
      SUM(CASE WHEN action = 'unavailable' THEN 1 ELSE 0 END) AS unavailable,
      SUM(CASE WHEN action IN ('reused_evaluated', 'reused_irrelevant', 'reused_unavailable') THEN 1 ELSE 0 END) AS reused
    FROM document_library_hits
    WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ?
  `).get(caseId, claimNo, database, round, shardIndex));
  return {
    full_text_read: Number(row?.full_text_read ?? 0), recorded: Number(row?.recorded ?? 0),
    irrelevant: Number(row?.irrelevant ?? 0), unavailable: Number(row?.unavailable ?? 0), reused: Number(row?.reused ?? 0),
  };
}
const shardStats = loadShardBriefStats;

function allocateDocKey(db, caseId, claimNo, primaryPn) {
  let candidate = primaryPn;
  let counter = 1;
  const checkDoc = db.prepare("SELECT 1 AS ok FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?");
  const checkRedirect = db.prepare("SELECT 1 AS ok FROM doc_key_redirects WHERE case_id = ? AND claim_no = ? AND old_doc_key = ?");
  const checkBatch = db.prepare("SELECT 1 AS ok FROM reader_batches WHERE case_id = ? AND claim_no = ? AND instr(docs_json, ?) > 0 LIMIT 1");
  while (
    plainRow(checkDoc.get(caseId, claimNo, candidate))
    || plainRow(checkRedirect.get(caseId, claimNo, candidate))
    || plainRow(checkBatch.get(caseId, claimNo, `"doc_key":"${candidate}"`))
  ) {
    counter += 1;
    candidate = `${primaryPn}_${counter}`;
  }
  return candidate;
}

function assertShardExists(db, caseId, claimNo, database, round, shardIndex) {
  const shardRow = plainRow(
    db.prepare(`
      SELECT * FROM reader_shards
      WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ?
    `).get(caseId, claimNo, database, round, shardIndex),
  );
  if (!shardRow) {
    fail("SHARD_NOT_FOUND", `Shard ${shardIndex} for ${database} R${round} not found.`);
  }
  return shardRow;
}

function releaseOrphanReadingDoc(db, { caseId, claimNo, database, round, shardIndex, docKey, now }) {
  const evalCount = Number(plainRow(
    db.prepare("SELECT COUNT(*) AS cnt FROM feature_evaluations WHERE case_id = ? AND claim_no = ? AND doc_key = ?").get(caseId, claimNo, docKey),
  ).cnt);
  const otherHits = Number(plainRow(
    db.prepare(`
      SELECT COUNT(*) AS cnt FROM document_library_hits
      WHERE case_id = ? AND claim_no = ? AND doc_key = ?
        AND NOT (database = ? AND round = ? AND shard_index = ?)
    `).get(caseId, claimNo, docKey, database, round, shardIndex),
  ).cnt);
  if (evalCount === 0 && otherHits === 0) {
    db.prepare("DELETE FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?")
      .run(caseId, claimNo, docKey);
  } else {
    db.prepare(`
      UPDATE patent_documents
      SET owner_database = '', owner_round = 0, owner_shard = 0, owner_batch = '', lease_expires_at = 0, updated_at = ?
      WHERE case_id = ? AND claim_no = ? AND doc_key = ?
    `).run(now, caseId, claimNo, docKey);
  }
}

function loadActiveReboundContext(db, caseId, claimNo) {
  const gen = Number(plainRow(db.prepare("SELECT MAX(generation) AS gen FROM arbitration_packs WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo))?.gen ?? 0);
  if (gen <= 0) return { active: false, cutoffTs: 0 };
  const packs = plainRows(db.prepare("SELECT pack_id, status, created_at, updated_at FROM arbitration_packs WHERE case_id = ? AND claim_no = ? AND generation = ?").all(caseId, claimNo, gen));
  if (packs.length === 0 || !packs.every((p) => p.status === "completed")) return { active: false, cutoffTs: 0 };
  const verdicts = plainRows(db.prepare("SELECT pack_id, final_verdict FROM arbitration_verdicts WHERE case_id = ? AND claim_no = ? AND generation = ?").all(caseId, claimNo, gen));
  if (verdicts.length < packs.length) return { active: false, cutoffTs: 0 };
  const verdictByPack = new Map(verdicts.map((v) => [v.pack_id, v.final_verdict]));
  if (!packs.every((p) => verdictByPack.get(p.pack_id) === "disqualified")) return { active: false, cutoffTs: 0 };
  return { active: true, cutoffTs: Math.max(...packs.map((p) => Number(p.updated_at ?? p.created_at ?? 0))) };
}

function verifyDocCitations(db, { caseId, claimNo, database, round, shardIndex, batchId, doc, docKey, entries, groundingStore }) {
  const getMembers = (d) => [
    d.raw_pn_id, d.primary_pn,
    ...plainRows(db.prepare("SELECT alias_value FROM patent_doc_aliases WHERE case_id = ? AND claim_no = ? AND doc_key = ? AND alias_type = 'pn'").all(caseId, claimNo, d.doc_key)).map((r) => r.alias_value),
  ].filter(Boolean);
  const siblingDocs = [];
  if (batchId) {
    const row = plainRow(db.prepare("SELECT docs_json FROM reader_batches WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ? AND batch_id = ?").get(caseId, claimNo, database, round, shardIndex, batchId));
    const seen = new Set();
    const docStmt = db.prepare("SELECT doc_key, primary_pn, raw_pn_id FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?");
    for (const item of parseJsonArray(row?.docs_json)) {
      const sibKey = item?.doc_key ? resolveDocKey(db, caseId, claimNo, String(item.doc_key).trim()) : "";
      if (!sibKey || sibKey === docKey || seen.has(sibKey)) continue;
      seen.add(sibKey);
      const sibDoc = plainRow(docStmt.get(caseId, claimNo, sibKey));
      if (sibDoc) siblingDocs.push({ doc_key: sibKey, display_pn: sibDoc.primary_pn || sibKey, members: getMembers(sibDoc) });
    }
  }
  return verifyGroundedCitations({
    docMembers: getMembers(doc),
    docLabel: doc.primary_pn || docKey,
    entries,
    siblingDocs,
    ...(groundingStore !== undefined ? { groundingStore } : {}),
  });
}

export function handleReaderCoord(db, args, { leaseTtlMs = DEFAULT_LEASE_TTL_MS, nowMs = () => Date.now(), groundingStore } = {}) {
  const action = args?.action;
  const caseId = String(args?.case_id ?? "").trim();
  const claimNo = Number(args?.claim_no);
  const database = normalizeDatabase(args?.database);
  const batchIdArg = String(args?.batch_id ?? "").trim();
  if (!caseId) fail("INVALID_INPUT", "case_id is required.");
  if (!Number.isSafeInteger(claimNo) || claimNo < 1) fail("INVALID_INPUT", "claim_no must be a positive integer.");
  const batchAction = action === "get_reader_batch" || action === "record_evaluation" || action === "finish_reader_batch";
  const coords = batchAction
    ? resolveBatchCoordinates(db, {
      caseId, claimNo, database, batchId: batchIdArg,
      round: args?.round,
      shardIndex: args?.shard_index,
    })
    : { round: Number(args?.round), shardIndex: Number(args?.shard_index) };
  const { round, shardIndex } = coords;
  if (!Number.isSafeInteger(round) || round < 1) fail("INVALID_INPUT", "round must be a positive integer.");
  if (!Number.isSafeInteger(shardIndex) || shardIndex < 1) fail("INVALID_INPUT", "shard_index must be a positive integer.");

  if (action === "get_shard_brief") {
    const roundRow = plainRow(
      db.prepare("SELECT * FROM search_rounds WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?").get(caseId, claimNo, database, round),
    );
    if (!roundRow) fail("ROUND_NOT_FOUND", `Round ${round} for ${database} not found.`);
    const shardRow = assertShardExists(db, caseId, claimNo, database, round, shardIndex);

    const scope = loadClaimScope(db, caseId, claimNo);
    const applicationContext = loadApplicationContext(db, caseId, claimNo);
    const docs = loadEvaluatedDocs(db, caseId, claimNo);
    const cover = computeEffectiveCover(
      scope.active_target_features,
      docs.filter((d) => d.verdict_type === "X"),
      docs.filter((d) => d.verdict_type === "Y"),
    );
    const split = splitGapsByClaimScope(cover.uncovered_inventive_points, scope.primary_feature_ids);
    const stats = shardStats(db, caseId, claimNo, database, round, shardIndex);

    return {
      ok: true, case_id: caseId, claim_no: claimNo, target_claims: scope.target_claims,
      database, round, shard_index: shardIndex, session_id: roundRow.session_id,
      total_hits: roundRow.total_hits, total_pages: roundRow.total_pages, shard_count: roundRow.shard_count,
      query_summary: roundRow.query_summary,
      assigned_pages: parseJsonArray(shardRow.assigned_pages_json), pages_read: parseJsonArray(shardRow.pages_read_json),
      min_reads_per_shard: roundRow.min_reads_per_shard,
      min_reads_remaining: Math.max(0, roundRow.min_reads_per_shard - stats.full_text_read),
      max_docs_per_reader: MAX_DOCS_PER_READER,
      batches: loadShardBatchesSummary(db, caseId, claimNo, database, round, shardIndex),
      shard_stats: stats, application_context: applicationContext,
      target_features: scope.evaluation_features.map(formatScopeFeature),
      claim_features: scope.all_features.map((f) => formatClaimFeature(f)),
      current_gaps: cover.uncovered_inventive_points,
      independent_gaps: split.independent_gaps, dependent_gaps: split.dependent_gaps,
    };
  }

  if (action === "claim_documents") {
    const candidates = args.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) {
      fail("INVALID_INPUT", "candidates must be a non-empty array.");
    }
    const now = nowMs();
    const tx = withImmediateTransaction(db, () => {
      assertShardExists(db, caseId, claimNo, database, round, shardIndex);
      const reboundCtx = loadActiveReboundContext(db, caseId, claimNo);
      const results = [];
      const claimedItems = [];
      const claimedInBatch = new Set();
      for (const cand of candidates) {
        const rawPnId = String(cand?.pn_id ?? "").trim();
        const rawAnId = String(cand?.an_id ?? "").trim();
        const rawTitle = String(cand?.title ?? "").trim();
        const title = rawTitle === "(untitled)" ? "" : rawTitle;
        const simVal = typeof cand?.sim_val === "number" && Number.isFinite(cand.sim_val) ? cand.sim_val : null;
        const { primaryPn, aliases } = extractCandidateAliases({ pnId: rawPnId, anId: rawAnId });

        const matchedKeySet = new Set();
        const findAlias = db.prepare(
          "SELECT doc_key FROM patent_doc_aliases WHERE case_id = ? AND claim_no = ? AND alias_type = ? AND alias_value = ?",
        );
        for (const a of aliases) {
          const hit = plainRow(findAlias.get(caseId, claimNo, a.alias_type, a.alias_value));
          if (hit) matchedKeySet.add(hit.doc_key);
        }

        let doc = matchedKeySet.size > 0
          ? mergeDocClusters(db, caseId, claimNo, [...matchedKeySet], now)
          : null;
        if (doc && matchedKeySet.size === 1) {
          doc = backfillDocMetadata(db, { caseId, claimNo, doc, rawPnId, rawAnId, title, simVal, now });
        }

        if (!doc) {
          const docKey = allocateDocKey(db, caseId, claimNo, primaryPn);
          db.prepare(`
            INSERT INTO patent_documents (
              case_id, claim_no, doc_key, primary_pn, raw_pn_id, raw_an_id, title,
              status, sim_val, owner_database, owner_round, owner_shard, owner_batch, lease_expires_at,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'reading', ?, ?, ?, ?, '', ?, ?, ?)
          `).run(caseId, claimNo, docKey, primaryPn, rawPnId, rawAnId, title, simVal, database, round, shardIndex, now + leaseTtlMs, now, now);

          const insertAlias = db.prepare(
            "INSERT OR IGNORE INTO patent_doc_aliases (case_id, claim_no, alias_type, alias_value, doc_key) VALUES (?, ?, ?, ?, ?)",
          );
          for (const a of aliases) insertAlias.run(caseId, claimNo, a.alias_type, a.alias_value, docKey);
          upsertHit(db, { caseId, claimNo, docKey, database, round, shardIndex, rawPnId, simVal, action: "claimed", now });
          claimedInBatch.add(docKey);
          claimedItems.push({ doc_key: docKey, pn_id: rawPnId, primary_pn: primaryPn, title, sim_val: simVal });
          results.push({ pn_id: rawPnId, doc_key: docKey, primary_pn: primaryPn, decision: "CLAIMED" });
          continue;
        }

        const insertAlias = db.prepare(
          "INSERT OR IGNORE INTO patent_doc_aliases (case_id, claim_no, alias_type, alias_value, doc_key) VALUES (?, ?, ?, ?, ?)",
        );
        for (const a of aliases) insertAlias.run(caseId, claimNo, a.alias_type, a.alias_value, doc.doc_key);

        if (doc.status === "evaluated") {
          upsertHit(db, { caseId, claimNo, docKey: doc.doc_key, database, round, shardIndex, rawPnId, simVal, action: "reused_evaluated", now });
          results.push({ pn_id: rawPnId, doc_key: doc.doc_key, primary_pn: doc.primary_pn, decision: "SKIP_EVALUATED", verdict_type: doc.verdict_type, evaluated_database: doc.evaluated_database, disclosed_features: parseJsonArray(doc.disclosed_features_json) });
        } else if (doc.status === "irrelevant") {
          const irrelevantDbs = parseJsonArray(doc.irrelevant_databases_json);
          const abstractOnlyRescue = canRescueIrrelevantDoc({ doc, incomingDatabase: database, irrelevantDbs, reboundActive: false });
          const rescued = abstractOnlyRescue || canRescueIrrelevantDoc({
            doc, incomingDatabase: database, irrelevantDbs, reboundActive: reboundCtx.active, reboundCutoffTs: reboundCtx.cutoffTs,
          });
          if (rescued) {
            db.prepare("UPDATE patent_documents SET status = 'reading', owner_database = ?, owner_round = ?, owner_shard = ?, owner_batch = '', lease_expires_at = ?, updated_at = ? WHERE case_id = ? AND claim_no = ? AND doc_key = ?")
              .run(database, round, shardIndex, now + leaseTtlMs, now, caseId, claimNo, doc.doc_key);
            upsertHit(db, { caseId, claimNo, docKey: doc.doc_key, database, round, shardIndex, rawPnId, simVal, action: "claimed", now });
            claimedInBatch.add(doc.doc_key);
            claimedItems.push({ doc_key: doc.doc_key, pn_id: rawPnId || doc.raw_pn_id || doc.primary_pn, primary_pn: doc.primary_pn, title: title || doc.title, sim_val: simVal ?? doc.sim_val });
            results.push({ pn_id: rawPnId, doc_key: doc.doc_key, primary_pn: doc.primary_pn, decision: "CLAIMED", rescued_from_irrelevant: true, rescue_reason: abstractOnlyRescue ? "abstract_only_tier" : "arbiter_rebound" });
          } else {
            upsertHit(db, { caseId, claimNo, docKey: doc.doc_key, database, round, shardIndex, rawPnId, simVal, action: "reused_irrelevant", now });
            results.push({ pn_id: rawPnId, doc_key: doc.doc_key, primary_pn: doc.primary_pn, decision: "SKIP_IRRELEVANT", reason: doc.irrelevant_reason });
          }
        } else if (doc.status === "unavailable") {
          const unavailableDbs = parseJsonArray(doc.unavailable_databases_json);
          if (canRescueUnavailableDoc({ doc, incomingDatabase: database, unavailableDbs })) {
            db.prepare(`
              UPDATE patent_documents
              SET status = 'reading',
                  owner_database = ?, owner_round = ?, owner_shard = ?, owner_batch = '',
                  lease_expires_at = ?, updated_at = ?
              WHERE case_id = ? AND claim_no = ? AND doc_key = ?
            `).run(database, round, shardIndex, now + leaseTtlMs, now, caseId, claimNo, doc.doc_key);
            upsertHit(db, { caseId, claimNo, docKey: doc.doc_key, database, round, shardIndex, rawPnId, simVal, action: "claimed", now });
            claimedInBatch.add(doc.doc_key);
            claimedItems.push({
              doc_key: doc.doc_key,
              pn_id: rawPnId || doc.raw_pn_id || doc.primary_pn,
              primary_pn: doc.primary_pn,
              title: title || doc.title,
              sim_val: simVal ?? doc.sim_val,
            });
            results.push({
              pn_id: rawPnId,
              doc_key: doc.doc_key,
              primary_pn: doc.primary_pn,
              decision: "CLAIMED",
              rescued_from_unavailable: true,
              prior_unavailable_databases: unavailableDbs.length > 0
                ? unavailableDbs
                : (doc.owner_database ? [doc.owner_database] : []),
            });
          } else {
            upsertHit(db, { caseId, claimNo, docKey: doc.doc_key, database, round, shardIndex, rawPnId, simVal, action: "reused_unavailable", now });
            results.push({
              pn_id: rawPnId,
              doc_key: doc.doc_key,
              primary_pn: doc.primary_pn,
              decision: "SKIP_UNAVAILABLE",
              reason: doc.unavailable_reason,
            });
          }
        } else {
          const sameOwner = doc.owner_database === database && doc.owner_round === round && doc.owner_shard === shardIndex;
          const expired = Number(doc.lease_expires_at) <= now;
          const unavailableDbs = parseJsonArray(doc.unavailable_databases_json);
          const blockedByPriorUnavailable = !sameOwner && unavailableDbs.length > 0 && !canRescueUnavailableDoc({ doc, incomingDatabase: database, unavailableDbs });
          const irrelevantDbs = parseJsonArray(doc.irrelevant_databases_json);
          const blockedByPriorIrrelevant = !sameOwner && irrelevantDbs.length > 0
            && !canRescueIrrelevantDoc({ doc, incomingDatabase: database, irrelevantDbs, reboundActive: reboundCtx.active, reboundCutoffTs: reboundCtx.cutoffTs });
          if (sameOwner && claimedInBatch.has(doc.doc_key)) {
            upsertHit(db, { caseId, claimNo, docKey: doc.doc_key, database, round, shardIndex, rawPnId, simVal, action: "claimed", now });
            results.push({ pn_id: rawPnId, doc_key: doc.doc_key, primary_pn: doc.primary_pn, decision: "SKIP_LOCKED", same_batch_duplicate: true, owner_database: doc.owner_database, owner_round: doc.owner_round, owner_shard: doc.owner_shard });
          } else if (sameOwner || (expired && !blockedByPriorUnavailable && !blockedByPriorIrrelevant)) {
            db.prepare("UPDATE patent_documents SET owner_database = ?, owner_round = ?, owner_shard = ?, owner_batch = CASE WHEN ? THEN owner_batch ELSE '' END, lease_expires_at = ?, updated_at = ? WHERE case_id = ? AND claim_no = ? AND doc_key = ?")
              .run(database, round, shardIndex, sameOwner ? 1 : 0, now + leaseTtlMs, now, caseId, claimNo, doc.doc_key);
            upsertHit(db, { caseId, claimNo, docKey: doc.doc_key, database, round, shardIndex, rawPnId, simVal, action: "claimed", now });
            claimedInBatch.add(doc.doc_key);
            claimedItems.push({ doc_key: doc.doc_key, pn_id: rawPnId || doc.raw_pn_id || doc.primary_pn, primary_pn: doc.primary_pn, title: title || doc.title, sim_val: simVal ?? doc.sim_val });
            results.push({ pn_id: rawPnId, doc_key: doc.doc_key, primary_pn: doc.primary_pn, decision: "CLAIMED", ...(sameOwner ? { already_owned: true } : { lease_taken_over: true }) });
          } else if (expired && blockedByPriorUnavailable) {
            upsertHit(db, { caseId, claimNo, docKey: doc.doc_key, database, round, shardIndex, rawPnId, simVal, action: "reused_unavailable", now });
            results.push({ pn_id: rawPnId, doc_key: doc.doc_key, primary_pn: doc.primary_pn, decision: "SKIP_UNAVAILABLE", reason: doc.unavailable_reason || "FULL_TEXT_UNAVAILABLE" });
          } else if (expired && blockedByPriorIrrelevant) {
            upsertHit(db, { caseId, claimNo, docKey: doc.doc_key, database, round, shardIndex, rawPnId, simVal, action: "reused_irrelevant", now });
            results.push({ pn_id: rawPnId, doc_key: doc.doc_key, primary_pn: doc.primary_pn, decision: "SKIP_IRRELEVANT", reason: doc.irrelevant_reason });
          } else {
            upsertHit(db, { caseId, claimNo, docKey: doc.doc_key, database, round, shardIndex, rawPnId, simVal, action: "skipped_locked", now });
            results.push({ pn_id: rawPnId, doc_key: doc.doc_key, primary_pn: doc.primary_pn, decision: "SKIP_LOCKED", owner_database: doc.owner_database, owner_round: doc.owner_round, owner_shard: doc.owner_shard });
          }
        }
      }

      const batchAssignment = assignClaimedToBatches(db, {
        caseId, claimNo, database, round, shardIndex, claimedItems, now,
      });
      const selectCanon = db.prepare(
        "SELECT * FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?",
      );
      const assignedClaimedKeys = new Set();
      for (let i = 0; i < results.length; i += 1) {
        const res = results[i];
        if (res.decision !== "CLAIMED") continue;
        const canonical = resolveDocKey(db, caseId, claimNo, res.doc_key);
        const canonRow = plainRow(selectCanon.get(caseId, claimNo, canonical));
        const bid = batchAssignment.docKeyToBatchId.get(canonical);
        if (bid && canonRow && canonRow.status === "reading"
          && canonRow.owner_database === database && canonRow.owner_round === round && canonRow.owner_shard === shardIndex) {
          if (assignedClaimedKeys.has(canonical)) {
            results[i] = {
              pn_id: res.pn_id,
              doc_key: canonical,
              primary_pn: canonRow.primary_pn,
              decision: "SKIP_LOCKED",
              same_batch_duplicate: true,
              batch_id: bid,
              owner_database: canonRow.owner_database,
              owner_round: canonRow.owner_round,
              owner_shard: canonRow.owner_shard,
            };
          } else {
            assignedClaimedKeys.add(canonical);
            res.doc_key = canonical;
            res.primary_pn = canonRow.primary_pn;
            res.batch_id = bid;
          }
        } else if (canonRow) {
          // Intra-call merge moved this row into a non-reading or externally locked winner.
          if (canonRow.status === "evaluated") {
            results[i] = {
              pn_id: res.pn_id,
              doc_key: canonical,
              primary_pn: canonRow.primary_pn,
              decision: "SKIP_EVALUATED",
              verdict_type: canonRow.verdict_type,
              evaluated_database: canonRow.evaluated_database,
              disclosed_features: parseJsonArray(canonRow.disclosed_features_json),
            };
          } else if (canonRow.status === "irrelevant") {
            results[i] = {
              pn_id: res.pn_id,
              doc_key: canonical,
              primary_pn: canonRow.primary_pn,
              decision: "SKIP_IRRELEVANT",
              reason: canonRow.irrelevant_reason,
            };
          } else if (canonRow.status === "unavailable") {
            results[i] = {
              pn_id: res.pn_id,
              doc_key: canonical,
              primary_pn: canonRow.primary_pn,
              decision: "SKIP_UNAVAILABLE",
              reason: canonRow.unavailable_reason,
            };
          } else {
            results[i] = {
              pn_id: res.pn_id,
              doc_key: canonical,
              primary_pn: canonRow.primary_pn,
              decision: "SKIP_LOCKED",
              owner_database: canonRow.owner_database,
              owner_round: canonRow.owner_round,
              owner_shard: canonRow.owner_shard,
            };
          }
        }
      }
      return { results, readerBatches: batchAssignment.readerBatches };
    });

    return {
      ok: true,
      max_docs_per_reader: MAX_DOCS_PER_READER,
      results: tx.results,
      reader_batches: tx.readerBatches,
    };
  }

  if (action === "get_reader_batch") {
    const batchId = String(args.batch_id ?? "").trim();
    if (!batchId) fail("INVALID_INPUT", "batch_id is required.");
    return handleGetReaderBatch(db, {
      caseId, claimNo, database, round, shardIndex, batchId, leaseTtlMs, now: nowMs(),
    });
  }

  if (action === "record_evaluation") {
    const rawDocKey = String(args.doc_key ?? "").trim();
    const rawOutcome = String(args.outcome ?? "").trim();
    const outcome = rawOutcome || (Array.isArray(args.evaluations) && args.evaluations.length > 0 ? "valuable" : "");
    const batchId = batchIdArg;
    if (!rawDocKey) fail("INVALID_INPUT", "doc_key is required.");
    if (!["valuable", "irrelevant", "unavailable"].includes(outcome)) {
      fail("INVALID_INPUT", "outcome must be 'valuable', 'irrelevant', or 'unavailable'.");
    }

    const now = nowMs();
    const txResult = withImmediateTransaction(db, () => {
      assertShardExists(db, caseId, claimNo, database, round, shardIndex);
      const docKey = resolveDocKey(db, caseId, claimNo, rawDocKey);
      const memberKeys = batchId
        ? assertDocInBatch(db, { caseId, claimNo, database, round, shardIndex, batchId, resolvedDocKey: docKey })
        : null;
      const doc = plainRow(
        db.prepare("SELECT * FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?").get(caseId, claimNo, docKey),
      );
      if (!doc) fail("DOC_NOT_FOUND", `Document '${rawDocKey}' was not claimed yet. Call claim_documents first.`);

      // Reject stale shard/batch writes after lease takeover or same-database completion by another owner.
      const sameOwner = doc.owner_database === database && doc.owner_round === round && doc.owner_shard === shardIndex;
      if (doc.status === "reading" && doc.owner_database && Number(doc.lease_expires_at) > now) {
        if (!sameOwner) {
          fail(
            "LEASE_LOST",
            `Document '${docKey}' lease is currently held by ${doc.owner_database} R${doc.owner_round} shard ${doc.owner_shard}; stale write rejected.`,
          );
        }
        if (batchId && doc.owner_batch && doc.owner_batch !== batchId) {
          fail(
            "LEASE_LOST",
            `Document '${docKey}' lease is currently held by ${doc.owner_database} R${doc.owner_round} shard ${doc.owner_shard} batch ${doc.owner_batch}; stale write rejected.`,
          );
        }
      }
      if (doc.status === "evaluated" && doc.evaluated_database === database) {
        if (doc.owner_database && !sameOwner) {
          fail(
            "LEASE_LOST",
            `Document '${docKey}' was already evaluated in ${database} by R${doc.owner_round} shard ${doc.owner_shard}; duplicate/stale overwrite rejected.`,
          );
        }
        if (batchId && sameOwner && doc.owner_batch && doc.owner_batch !== batchId) {
          fail(
            "LEASE_LOST",
            `Document '${docKey}' was already evaluated in ${database} R${round} shard ${shardIndex} by batch ${doc.owner_batch}; duplicate/stale overwrite rejected.`,
          );
        }
      }
      if (outcome === "valuable" && doc.status === "irrelevant" && doc.owner_database) {
        if (!sameOwner && doc.owner_database === database) {
          fail(
            "LEASE_LOST",
            `Document '${docKey}' was already marked irrelevant in ${database} by R${doc.owner_round} shard ${doc.owner_shard}; overwrite rejected.`,
          );
        }
        if (batchId && sameOwner && doc.owner_batch && doc.owner_batch !== batchId) {
          fail(
            "LEASE_LOST",
            `Document '${docKey}' was already marked irrelevant in ${database} R${round} shard ${shardIndex} by batch ${doc.owner_batch}; overwrite rejected.`,
          );
        }
      }
      if (outcome === "valuable" && doc.status === "evaluated" && doc.evaluated_database !== database) {
        const existingDbEval = plainRow(
          db.prepare(`
            SELECT round, shard_index FROM feature_evaluations
            WHERE case_id = ? AND claim_no = ? AND doc_key = ? AND database = ?
            LIMIT 1
          `).get(caseId, claimNo, docKey, database),
        );
        if (existingDbEval && (existingDbEval.round !== round || existingDbEval.shard_index !== shardIndex)) {
          fail(
            "LEASE_LOST",
            `Document '${docKey}' already has an evaluation in ${database} by R${existingDbEval.round} shard ${existingDbEval.shard_index}; duplicate/stale overwrite rejected.`,
          );
        }
      }
      if (!batchId && sameOwner && doc.owner_batch !== "") {
        fail(
          "BATCH_ID_REQUIRED",
          `Document '${docKey}' is assigned to batch '${doc.owner_batch}'. Pass batch_id to record_evaluation.`,
        );
      }

      const rawPnId = doc.raw_pn_id || doc.primary_pn;
      const simVal = typeof args.sim_val === "number" && Number.isFinite(args.sim_val) ? args.sim_val : doc.sim_val;
      const effectiveBatch = batchId || (sameOwner ? doc.owner_batch : "") || "";

      if (outcome === "irrelevant") {
        const rawReason = String(args.reason ?? "").trim();
        const readerCfg = WORKFLOW_CONFIG.readerAndLeases;
        const simRatio = normalizeSimValRatio(simVal);
        if (
          simRatio !== null && simRatio >= readerCfg.highSimValIrrelevantThreshold
          && (rawReason.length < readerCfg.minHighSimIrrelevantReasonLength || PLACEHOLDER_IRRELEVANT_RE.test(rawReason))
        ) {
          fail("INSUFFICIENT_IRRELEVANT_REASON", `Document '${docKey}' has high sim_val (${simVal}, ratio ${simRatio.toFixed(2)} >= ${readerCfg.highSimValIrrelevantThreshold}) and requires a concrete irrelevant reason (>= ${readerCfg.minHighSimIrrelevantReasonLength} chars, not placeholder).`);
        }
        const reason = rawReason || "Not relevant to target claim.";
        const preservedExisting = doc.status === "evaluated";
        const rawExistingIrr = parseJsonArray(doc.irrelevant_databases_json);
        const existingIrr = rawExistingIrr.map((d) => canonicalizeDatabaseCode(d)).filter(Boolean);
        if (doc.status === "irrelevant" && existingIrr.length === 0 && doc.owner_database) {
          const seeded = canonicalizeDatabaseCode(doc.owner_database);
          if (seeded) existingIrr.push(seeded);
        }
        const nextIrrelevantDbs = preservedExisting ? rawExistingIrr : [...new Set([...existingIrr, database])];
        db.prepare(`
          UPDATE patent_documents
          SET status = CASE WHEN status = 'evaluated' THEN status ELSE 'irrelevant' END,
              irrelevant_reason = CASE
                WHEN status = 'evaluated' THEN irrelevant_reason
                WHEN status = 'irrelevant' AND owner_database != '' AND NOT (
                  owner_database = ? AND owner_round = ? AND owner_shard = ?
                  AND (? = '' OR owner_batch = '' OR owner_batch = ?)
                ) AND irrelevant_reason != '' THEN irrelevant_reason
                ELSE ?
              END,
              irrelevant_databases_json = ?,
              owner_database = CASE WHEN status IN ('evaluated', 'irrelevant') AND owner_database != '' THEN owner_database ELSE ? END,
              owner_round = CASE WHEN status IN ('evaluated', 'irrelevant') AND owner_database != '' THEN owner_round ELSE ? END,
              owner_shard = CASE WHEN status IN ('evaluated', 'irrelevant') AND owner_database != '' THEN owner_shard ELSE ? END,
              owner_batch = CASE WHEN status IN ('evaluated', 'irrelevant') AND owner_database != '' THEN owner_batch ELSE ? END,
              sim_val = COALESCE(?, sim_val),
              lease_expires_at = 0,
              updated_at = ?
          WHERE case_id = ? AND claim_no = ? AND doc_key = ?
        `).run(database, round, shardIndex, effectiveBatch, effectiveBatch, reason, JSON.stringify(nextIrrelevantDbs), database, round, shardIndex, effectiveBatch, simVal, now, caseId, claimNo, docKey);
        upsertHit(db, { caseId, claimNo, docKey, database, round, shardIndex, rawPnId, simVal, action: "irrelevant", now });
        if (batchId) {
          refreshBatchSiblingLeases(db, {
            caseId, claimNo, database, round, shardIndex, batchId, memberKeys, excludeDocKey: docKey, leaseTtlMs, now,
          });
        }
        return preservedExisting
          ? {
            doc_key: docKey,
            verdict_type: doc.verdict_type,
            disclosed_features: parseJsonArray(doc.disclosed_features_json),
            missing_features: parseJsonArray(doc.missing_features_json),
            preserved_existing: true,
          }
          : { doc_key: docKey, verdict_type: "IRRELEVANT", disclosed_features: [], missing_features: [] };
      }

      if (outcome === "unavailable") {
        const reason = String(args.reason ?? "").trim() || "FULL_TEXT_UNAVAILABLE";
        const otherUnavailOwner = doc.status === "unavailable" && doc.owner_database !== ""
          && !(sameOwner && (effectiveBatch === "" || doc.owner_batch === "" || doc.owner_batch === effectiveBatch))
          && doc.unavailable_reason !== "";
        const preservedExisting = doc.status === "evaluated" || doc.status === "irrelevant" || otherUnavailOwner;
        const rawExistingUnavail = parseJsonArray(doc.unavailable_databases_json);
        const existingUnavail = rawExistingUnavail.map((d) => canonicalizeDatabaseCode(d)).filter(Boolean);
        if (doc.status === "unavailable" && existingUnavail.length === 0 && doc.owner_database) {
          const seeded = canonicalizeDatabaseCode(doc.owner_database);
          if (seeded) existingUnavail.push(seeded);
        }
        const nextUnavailableDbs = (doc.status === "evaluated" || doc.status === "irrelevant")
          ? rawExistingUnavail
          : [...new Set([...existingUnavail, database])];
        db.prepare(`
          UPDATE patent_documents
          SET status = CASE WHEN status IN ('evaluated', 'irrelevant') THEN status ELSE 'unavailable' END,
              unavailable_reason = CASE
                WHEN status IN ('evaluated', 'irrelevant') THEN unavailable_reason
                WHEN status = 'unavailable' AND owner_database != '' AND NOT (
                  owner_database = ? AND owner_round = ? AND owner_shard = ?
                  AND (? = '' OR owner_batch = '' OR owner_batch = ?)
                ) AND unavailable_reason != '' THEN unavailable_reason
                ELSE ?
              END,
              unavailable_databases_json = ?,
              owner_database = CASE WHEN status IN ('evaluated', 'irrelevant', 'unavailable') AND owner_database != '' THEN owner_database ELSE ? END,
              owner_round = CASE WHEN status IN ('evaluated', 'irrelevant', 'unavailable') AND owner_database != '' THEN owner_round ELSE ? END,
              owner_shard = CASE WHEN status IN ('evaluated', 'irrelevant', 'unavailable') AND owner_database != '' THEN owner_shard ELSE ? END,
              owner_batch = CASE WHEN status IN ('evaluated', 'irrelevant', 'unavailable') AND owner_database != '' THEN owner_batch ELSE ? END,
              sim_val = COALESCE(?, sim_val),
              lease_expires_at = 0,
              updated_at = ?
          WHERE case_id = ? AND claim_no = ? AND doc_key = ?
        `).run(
          database, round, shardIndex, effectiveBatch, effectiveBatch, reason,
          JSON.stringify(nextUnavailableDbs),
          database, round, shardIndex, effectiveBatch, simVal, now, caseId, claimNo, docKey,
        );
        upsertHit(db, { caseId, claimNo, docKey, database, round, shardIndex, rawPnId, simVal, action: "unavailable", now });
        if (batchId) {
          refreshBatchSiblingLeases(db, {
            caseId, claimNo, database, round, shardIndex, batchId, memberKeys, excludeDocKey: docKey, leaseTtlMs, now,
          });
        }
        return preservedExisting
          ? {
            doc_key: docKey,
            verdict_type: doc.status === "evaluated" ? doc.verdict_type : doc.status === "irrelevant" ? "IRRELEVANT" : "UNAVAILABLE",
            disclosed_features: doc.status === "evaluated" ? parseJsonArray(doc.disclosed_features_json) : [],
            missing_features: doc.status === "evaluated" ? parseJsonArray(doc.missing_features_json) : [],
            preserved_existing: true,
          }
          : { doc_key: docKey, verdict_type: "UNAVAILABLE", disclosed_features: [], missing_features: [] };
      }

      // Validate doc_profile, charter, evaluation & citation grounding only after shard/doc/lease checks pass.
      const profileCheck = validateDocProfile(args.doc_profile, {
        requireExplicit: WORKFLOW_CONFIG.readerAndLeases.requireExplicitDocProfile,
      });
      if (profileCheck.violations.length > 0) {
        fail("INVALID_EVALUATION", `Evaluation failed ${profileCheck.violations.length} doc_profile validation rule(s). Fix and resubmit.`, { violations: profileCheck.violations });
      }
      const profile = profileCheck.value;
      const scope = loadClaimScope(db, caseId, claimNo);
      const targetFeatures = scope.evaluation_features;
      const allFeatureIds = scope.all_features.map((f) => String(f.feature_id));
      if (targetFeatures.length === 0) fail("CHARTER_NOT_FOUND", `No feature charter found for case '${caseId}' claim ${claimNo}.`);
      const computed = validateAndComputeEvaluation({
        targetFeatures, allFeatureIds, evaluations: args.evaluations, preSearchCkIds: scope.pre_search_ck_ids,
      });
      const grounding = verifyDocCitations(db, {
        caseId, claimNo, database, round, shardIndex, batchId, doc, docKey, entries: computed.normalized, groundingStore,
      });
      if (grounding.violations.length > 0) {
        fail("INVALID_EVALUATION", `Evaluation failed ${grounding.violations.length} citation grounding rule(s). Fix and resubmit.`, { violations: grounding.violations });
      }

      const insertEval = db.prepare(`
        INSERT INTO feature_evaluations (
          case_id, claim_no, doc_key, database, feature_id, status, disclosure_mode,
          paragraphs_json, quote, summary, equivalence_note, common_knowledge, gap_note, round, shard_index, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id, claim_no, doc_key, database, feature_id) DO UPDATE SET
          status = excluded.status, disclosure_mode = excluded.disclosure_mode, paragraphs_json = excluded.paragraphs_json,
          quote = excluded.quote, summary = excluded.summary, equivalence_note = excluded.equivalence_note,
          common_knowledge = excluded.common_knowledge, gap_note = excluded.gap_note,
          round = excluded.round, shard_index = excluded.shard_index, updated_at = excluded.updated_at
      `);
      for (const ev of computed.normalized) {
        insertEval.run(
          caseId, claimNo, docKey, database, ev.feature_id, ev.status, ev.disclosure_mode,
          JSON.stringify(ev.paragraphs), ev.quote ?? "", ev.summary, ev.equivalence_note, ev.common_knowledge, ev.gap_note, round, shardIndex, now,
        );
      }
      const promote = (
        doc.evaluated_database === ""
        || doc.evaluated_database === database
        || compareDatabasePrecedence(database, doc.evaluated_database, doc.primary_pn) > 0
      ) ? 1 : 0;
      db.prepare(`
        UPDATE patent_documents
        SET status = 'evaluated',
            verdict_type = CASE WHEN ? THEN ? ELSE verdict_type END,
            disclosed_features_json = CASE WHEN ? THEN ? ELSE disclosed_features_json END,
            missing_features_json = CASE WHEN ? THEN ? ELSE missing_features_json END,
            owner_database = CASE WHEN ? THEN ? ELSE owner_database END,
            owner_round = CASE WHEN ? THEN ? ELSE owner_round END,
            owner_shard = CASE WHEN ? THEN ? ELSE owner_shard END,
            owner_batch = CASE WHEN ? THEN ? ELSE owner_batch END,
            evaluated_database = CASE WHEN ? THEN ? ELSE evaluated_database END,
            field_proximity = CASE WHEN ? AND ? != 'unknown' THEN ? WHEN field_proximity = 'unknown' AND ? != 'unknown' THEN ? ELSE field_proximity END,
            problem_alignment = CASE WHEN ? AND ? != 'unknown' THEN ? WHEN problem_alignment = 'unknown' AND ? != 'unknown' THEN ? ELSE problem_alignment END,
            d1_fitness = CASE WHEN ? AND ? != 'unknown' THEN ? WHEN d1_fitness = 'unknown' AND ? != 'unknown' THEN ? ELSE d1_fitness END,
            combination_barriers = CASE WHEN ? AND ? != '' THEN ? WHEN combination_barriers = '' AND ? != '' THEN ? ELSE combination_barriers END,
            sim_val = COALESCE(?, sim_val),
            lease_expires_at = 0,
            updated_at = ?
        WHERE case_id = ? AND claim_no = ? AND doc_key = ?
      `).run(
        promote, computed.verdict_type, promote, JSON.stringify(computed.disclosed_features), promote, JSON.stringify(computed.missing_features),
        promote, database, promote, round, promote, shardIndex, promote, effectiveBatch, promote, database,
        promote, profile.field_proximity, profile.field_proximity, profile.field_proximity, profile.field_proximity,
        promote, profile.problem_alignment, profile.problem_alignment, profile.problem_alignment, profile.problem_alignment,
        promote, profile.d1_fitness, profile.d1_fitness, profile.d1_fitness, profile.d1_fitness,
        promote, profile.combination_barriers, profile.combination_barriers, profile.combination_barriers, profile.combination_barriers,
        simVal, now, caseId, claimNo, docKey,
      );
      upsertHit(db, { caseId, claimNo, docKey, database, round, shardIndex, rawPnId, simVal, action: "evaluated", now });
      if (batchId) {
        refreshBatchSiblingLeases(db, {
          caseId, claimNo, database, round, shardIndex, batchId, memberKeys, excludeDocKey: docKey, leaseTtlMs, now,
        });
      }
      return {
        doc_key: docKey,
        verdict_type: computed.verdict_type,
        disclosed_features: computed.disclosed_features,
        missing_features: computed.missing_features,
        scope,
      };
    });

    const roundRow = plainRow(
      db.prepare("SELECT min_reads_per_shard FROM search_rounds WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?").get(caseId, claimNo, database, round),
    );
    const stats = shardStats(db, caseId, claimNo, database, round, shardIndex);
    const scope = txResult.scope ?? loadClaimScope(db, caseId, claimNo);
    const docs = loadEvaluatedDocs(db, caseId, claimNo);
    const cover = computeEffectiveCover(
      scope.active_target_features,
      docs.filter((d) => d.verdict_type === "X"),
      docs.filter((d) => d.verdict_type === "Y"),
    );
    const split = splitGapsByClaimScope(cover.uncovered_inventive_points, scope.primary_feature_ids);
    const { scope: _unusedScope, ...publicResult } = txResult;

    return {
      ok: true,
      outcome,
      ...(batchId ? { batch_id: batchId } : {}),
      ...publicResult,
      shard_stats: stats,
      min_reads_remaining: Math.max(0, Number(roundRow?.min_reads_per_shard ?? 0) - stats.full_text_read),
      current_gaps: cover.uncovered_inventive_points,
      independent_gaps: split.independent_gaps,
      dependent_gaps: split.dependent_gaps,
    };
  }

  if (action === "finish_reader_batch") {
    const batchId = String(args.batch_id ?? "").trim();
    if (!batchId) fail("INVALID_INPUT", "batch_id is required.");
    return handleFinishReaderBatch(db, {
      caseId,
      claimNo,
      database,
      round,
      shardIndex,
      batchId,
      searchDirection: args.search_direction,
      termHintsZh: args.term_hints_zh,
      termHintsEn: args.term_hints_en,
      notes: args.notes,
      leaseTtlMs,
      now: nowMs(),
      releaseOrphanDoc: releaseOrphanReadingDoc,
      computeShardStats: shardStats,
    });
  }

  if (action === "finish_shard") {
    const sliceStatus = String(args.slice_status ?? "").trim();
    if (sliceStatus !== "exhausted" && sliceStatus !== "more") {
      fail("INVALID_INPUT", "slice_status must be 'exhausted' or 'more'.");
    }
    const pagesRead = Array.isArray(args.pages_read)
      ? [...new Set(args.pages_read.map(Number).filter((n) => Number.isSafeInteger(n) && n >= 1))].sort((a, b) => a - b)
      : [];
    const now = nowMs();

    const tx = withImmediateTransaction(db, () => {
      const shardRow = assertShardExists(db, caseId, claimNo, database, round, shardIndex);
      const assignedPages = parseJsonArray(shardRow.assigned_pages_json).map(Number);
      const coverageRatio = assignedPages.length > 0
        ? pagesRead.filter((p) => assignedPages.includes(p)).length / assignedPages.length
        : 1;
      const minRatio = WORKFLOW_CONFIG.shardingAndStop.minExhaustedPageCoverageRatio;
      const preStats = shardStats(db, caseId, claimNo, database, round, shardIndex);
      const reasonText = String(args.reason ?? "").trim();
      if (sliceStatus === "exhausted" && assignedPages.length >= 2 && coverageRatio < minRatio && preStats.full_text_read === 0 && !reasonText) {
        fail("INCOMPLETE_SHARD_SCAN", `Cannot mark shard ${shardIndex} exhausted with ${(coverageRatio * 100).toFixed(0)}% page coverage (${pagesRead.length}/${assignedPages.length}) and 0 full-text reads without a concrete early-stop reason.`);
      }
      const scanWarnings = sliceStatus === "exhausted" && coverageRatio < minRatio
        ? [`Shard ${shardIndex} marked exhausted with ${(coverageRatio * 100).toFixed(0)}% assigned page coverage (below ${(minRatio * 100).toFixed(0)}% threshold).`]
        : [];

      const ownedReading = plainRows(
        db.prepare(`
          SELECT d.doc_key FROM patent_documents d
          WHERE d.case_id = ? AND d.claim_no = ? AND d.status = 'reading'
            AND d.owner_database = ? AND d.owner_round = ? AND d.owner_shard = ?
        `).all(caseId, claimNo, database, round, shardIndex),
      );
      let released = 0;
      for (const row of ownedReading) {
        releaseOrphanReadingDoc(db, { caseId, claimNo, database, round, shardIndex, docKey: row.doc_key, now });
        released += 1;
      }

      const batchesSummary = finalizeUnfinishedShardBatches(db, { caseId, claimNo, database, round, shardIndex, now });

      db.prepare(`
        UPDATE reader_shards
        SET pages_read_json = ?, status = 'completed', slice_status = ?, reason = ?,
            search_direction = ?, term_hints_zh_json = ?, term_hints_en_json = ?, notes = ?, updated_at = ?
        WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ?
      `).run(
        JSON.stringify(pagesRead),
        sliceStatus,
        reasonText,
        String(args.search_direction ?? "").trim(),
        JSON.stringify(normalizeHints(args.term_hints_zh)),
        JSON.stringify(normalizeHints(args.term_hints_en)),
        String(args.notes ?? "").trim(),
        now,
        caseId, claimNo, database, round, shardIndex,
      );
      return { released, batchesSummary, scanWarnings };
    });

    const stats = shardStats(db, caseId, claimNo, database, round, shardIndex);
    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      database,
      round,
      shard_index: shardIndex,
      slice_status: sliceStatus,
      pages_read: pagesRead,
      shard_stats: stats,
      batches_summary: tx.batchesSummary,
      released_leases: tx.released,
      scan_warnings: tx.scanWarnings,
    };
  }

  fail("INVALID_INPUT", `Unsupported pw_reader_coord action: '${action}'.`);
}
