import { loadActiveReboundContext, loadArbiterReboundSignals } from "./arbiter-state.mjs";
import { computeEffectiveCover, formatClaimFeature, formatScopeFeature, loadApplicationContext, loadClaimScope, splitGapsByClaimScope } from "./claim-scope.mjs";
import { canRescueIrrelevantDoc, canRescueUnavailableDoc, WORKFLOW_CONFIG } from "./config.mjs";
import { plainRow, plainRows, withImmediateTransaction } from "./db.mjs";
import { resolveDocKey, upsertHit } from "./doc-clusters.mjs";
import { fail } from "./errors.mjs";
import { loadEvaluatedDocs } from "./search-handlers.mjs";

export const MAX_DOCS_PER_READER = WORKFLOW_CONFIG.readerAndLeases.maxDocsPerReader;
const OPEN_BATCH_STATUSES = new Set(["pending", "running"]);

/**
 * Compute authoritative active search gaps for screener/reader briefs and
 * receipts, demoting disqualified X docs to Y and merging post-search
 * `requires_search` CK gaps plus arbiter-exposed rebound gaps.
 */
export function computeEffectiveReaderGaps(db, caseId, claimNo, scope) {
  const docs = loadEvaluatedDocs(db, caseId, claimNo);
  const arbiterSignals = loadArbiterReboundSignals(db, caseId, claimNo);
  const disqXSet = new Set((arbiterSignals.disqualified_x_doc_keys ?? []).map(String));
  const xDocs = docs.filter((d) => d.verdict_type === "X" && !disqXSet.has(d.doc_key));
  const yDocs = docs.filter((d) => d.verdict_type === "Y" || (d.verdict_type === "X" && disqXSet.has(d.doc_key)));
  const cover = computeEffectiveCover(scope.active_target_features, xDocs, yDocs);
  const activeTargetIdSet = new Set(scope.active_target_features.map((f) => String(f.feature_id)));
  const disclosedAnySet = new Set([...xDocs, ...yDocs].flatMap((d) => d.disclosed_feature_ids.map(String)));
  const requiresSearchGaps = scope.post_search_ck_list
    .filter((item) => item.verdict === "requires_search" && activeTargetIdSet.has(item.feature_id) && !disclosedAnySet.has(item.feature_id))
    .map((item) => item.feature_id);
  const combinedGaps = [...new Set([
    ...cover.uncovered_inventive_points,
    ...requiresSearchGaps,
    ...arbiterSignals.arbiter_exposed_gaps,
  ])];
  const split = splitGapsByClaimScope(combinedGaps, scope.primary_feature_ids);
  return {
    current_gaps: combinedGaps,
    independent_gaps: split.independent_gaps,
    dependent_gaps: split.dependent_gaps,
  };
}

/** Resolve `(round, shardIndex)` from explicit args or uniquely via `batch_id`. */
export function resolveBatchCoordinates(db, { caseId, claimNo, database, batchId, round, shardIndex }) {
  const hasRoundRaw = round !== undefined && round !== null;
  const hasShardRaw = shardIndex !== undefined && shardIndex !== null;
  let parsedRound = null;
  let parsedShard = null;
  if (hasRoundRaw) {
    parsedRound = Number(round);
    if (!Number.isSafeInteger(parsedRound) || parsedRound < 1) {
      fail("INVALID_INPUT", "round must be a positive integer.");
    }
  }
  if (hasShardRaw) {
    parsedShard = Number(shardIndex);
    if (!Number.isSafeInteger(parsedShard) || parsedShard < 1) {
      fail("INVALID_INPUT", "shard_index must be a positive integer.");
    }
  }
  if (parsedRound !== null && parsedShard !== null) return { round: parsedRound, shardIndex: parsedShard };
  if (!batchId) fail("INVALID_INPUT", "round and shard_index must be positive integers.");
  const clauses = ["case_id = ?", "claim_no = ?", "database = ?", "batch_id = ?"];
  const params = [caseId, claimNo, database, batchId];
  if (parsedRound !== null) {
    clauses.push("round = ?");
    params.push(parsedRound);
  }
  if (parsedShard !== null) {
    clauses.push("shard_index = ?");
    params.push(parsedShard);
  }
  const rows = plainRows(
    db.prepare(`SELECT DISTINCT round, shard_index FROM reader_batches WHERE ${clauses.join(" AND ")}`).all(...params),
  );
  if (rows.length === 0) {
    fail("BATCH_NOT_FOUND", `Batch '${batchId}' for ${database} not found; pass round and shard_index explicitly.`);
  }
  if (rows.length > 1) {
    fail("INVALID_INPUT", `Ambiguous batch_id '${batchId}' across multiple rounds/shards; pass round and shard_index explicitly.`);
  }
  return { round: Number(rows[0].round), shardIndex: Number(rows[0].shard_index) };
}

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

/** Trim, drop empties, deduplicate preserving order, and cap to configured hint limit. */
export function normalizeHints(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((item) => String(item ?? "").trim()).filter(Boolean))].slice(0, WORKFLOW_CONFIG.readerAndLeases.maxHintsPerBatch);
}

function assertShardRow(db, caseId, claimNo, database, round, shardIndex) {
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

function loadBatchRow(db, caseId, claimNo, database, round, shardIndex, batchId) {
  const row = plainRow(
    db.prepare(`
      SELECT * FROM reader_batches
      WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ? AND batch_id = ?
    `).get(caseId, claimNo, database, round, shardIndex, batchId),
  );
  if (!row) {
    fail("BATCH_NOT_FOUND", `Batch '${batchId}' for ${database} R${round} shard ${shardIndex} not found.`);
  }
  return row;
}

/**
 * Partition an array of items into the minimum number of balanced batches,
 * each containing at most `maxPerReader` items (default 3).
 *
 * Examples for maxPerReader = 3:
 * 0 -> [], 1 -> [1], 2 -> [2], 3 -> [3], 4 -> [2,2], 5 -> [3,2],
 * 6 -> [3,3], 7 -> [3,2,2], 8 -> [3,3,2], 9 -> [3,3,3], 10 -> [3,3,2,2].
 */
export function partitionIntoReaderBatches(items, maxPerReader = MAX_DOCS_PER_READER) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const cap = Number(maxPerReader);
  if (!Number.isSafeInteger(cap) || cap < 1) {
    throw new RangeError(`maxPerReader must be a positive integer, got ${maxPerReader}`);
  }
  const total = items.length;
  const batchCount = Math.ceil(total / cap);
  const base = Math.floor(total / batchCount);
  const remainder = total % batchCount;
  const batches = [];
  let offset = 0;
  for (let i = 0; i < batchCount; i += 1) {
    const size = base + (i < remainder ? 1 : 0);
    batches.push(items.slice(offset, offset + size));
    offset += size;
  }
  return batches;
}

/**
 * Assign live shard-owned reading documents (within claim_documents' tx) to
 * deterministic balanced batches of at most MAX_DOCS_PER_READER documents.
 * Existing open batches for the same shard are reused, preferring the doc's
 * current live `owner_batch` so retries after merges never steal from a sibling.
 */
export function assignClaimedToBatches(db, { caseId, claimNo, database, round, shardIndex, claimedItems, now }) {
  const existingRows = plainRows(
    db.prepare(`
      SELECT * FROM reader_batches
      WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ?
      ORDER BY batch_index ASC
    `).all(caseId, claimNo, database, round, shardIndex),
  );

  let maxBatchIndex = 0;
  const openBatchesByDocKey = new Map();
  const batchEntriesById = new Map();
  for (const row of existingRows) {
    if (Number(row.batch_index) > maxBatchIndex) maxBatchIndex = Number(row.batch_index);
    const entries = parseJsonArray(row.docs_json);
    batchEntriesById.set(row.batch_id, { row, entries });
    if (OPEN_BATCH_STATUSES.has(row.status)) {
      for (const entry of entries) {
        if (!entry?.doc_key) continue;
        const canonical = resolveDocKey(db, caseId, claimNo, String(entry.doc_key));
        if (!openBatchesByDocKey.has(canonical)) openBatchesByDocKey.set(canonical, []);
        const list = openBatchesByDocKey.get(canonical);
        if (!list.includes(row.batch_id)) list.push(row.batch_id);
      }
    }
  }

  const selectDoc = db.prepare(
    "SELECT doc_key, primary_pn, raw_pn_id, title, sim_val, status, owner_database, owner_round, owner_shard, owner_batch FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?",
  );
  const updateOwnerBatch = db.prepare(`
    UPDATE patent_documents
    SET owner_batch = ?, updated_at = ?
    WHERE case_id = ? AND claim_no = ? AND doc_key = ?
      AND status = 'reading' AND owner_database = ? AND owner_round = ? AND owner_shard = ?
  `);
  const insertBatch = db.prepare(`
    INSERT INTO reader_batches (
      case_id, claim_no, database, round, shard_index, batch_index, batch_id,
      docs_json, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
  `);

  const docKeyToBatchId = new Map();
  const seenClaimed = new Set();
  const unassigned = [];
  const reusedBatchIds = new Set();
  const claimedByKey = new Map();

  for (const item of claimedItems) {
    const canonical = resolveDocKey(db, caseId, claimNo, item.doc_key);
    if (!canonical || seenClaimed.has(canonical)) continue;
    seenClaimed.add(canonical);

    // Re-check canonical row so intra-call merges into non-reading or externally
    // owned documents never produce phantom batches.
    const docRow = plainRow(selectDoc.get(caseId, claimNo, canonical));
    if (
      !docRow
      || docRow.status !== "reading"
      || docRow.owner_database !== database
      || docRow.owner_round !== round
      || docRow.owner_shard !== shardIndex
    ) {
      continue;
    }

    const normalizedItem = {
      doc_key: canonical,
      pn_id: item.pn_id || docRow.raw_pn_id || docRow.primary_pn || canonical,
      primary_pn: docRow.primary_pn || item.primary_pn || canonical,
      title: docRow.title || item.title || "",
      sim_val: docRow.sim_val ?? item.sim_val ?? null,
      owner_batch: docRow.owner_batch || "",
    };
    claimedByKey.set(canonical, normalizedItem);

    const candidateBatches = openBatchesByDocKey.get(canonical);
    if (candidateBatches && candidateBatches.length > 0) {
      const preferred = normalizedItem.owner_batch && candidateBatches.includes(normalizedItem.owner_batch)
        ? normalizedItem.owner_batch
        : candidateBatches[0];
      docKeyToBatchId.set(canonical, preferred);
      reusedBatchIds.add(preferred);
    } else {
      unassigned.push(normalizedItem);
    }
  }

  const readerBatches = [];

  for (const batchId of reusedBatchIds) {
    const info = batchEntriesById.get(batchId);
    if (info.entries.length > MAX_DOCS_PER_READER) {
      fail("BATCH_CAPACITY_EXCEEDED", `Batch '${batchId}' exceeds MAX_DOCS_PER_READER (${MAX_DOCS_PER_READER}).`);
    }
    const docs = [];
    const seenInBatch = new Set();
    for (const entry of info.entries) {
      const canonical = resolveDocKey(db, caseId, claimNo, String(entry?.doc_key ?? ""));
      if (!canonical || seenInBatch.has(canonical)) continue;
      seenInBatch.add(canonical);
      const claimed = claimedByKey.get(canonical);
      const docRow = plainRow(selectDoc.get(caseId, claimNo, canonical));
      const storedPnId = String(entry?.pn_id || claimed?.pn_id || docRow?.raw_pn_id || docRow?.primary_pn || canonical);
      if (
        claimed
        && docRow
        && docRow.status === "reading"
        && (!docRow.owner_batch || docRow.owner_batch === batchId)
      ) {
        updateOwnerBatch.run(batchId, now, caseId, claimNo, canonical, database, round, shardIndex);
      }
      docs.push({
        doc_key: canonical,
        pn_id: storedPnId,
        primary_pn: String(docRow?.primary_pn ?? claimed?.primary_pn ?? canonical),
        title: String(docRow?.title ?? claimed?.title ?? ""),
        sim_val: docRow?.sim_val ?? claimed?.sim_val ?? null,
      });
    }
    readerBatches.push({
      batch_id: batchId,
      doc_count: docs.length,
      existing: true,
      docs,
    });
  }

  const groups = partitionIntoReaderBatches(unassigned, MAX_DOCS_PER_READER);
  for (const group of groups) {
    maxBatchIndex += 1;
    const batchId = `R${round}-S${shardIndex}-B${maxBatchIndex}`;
    const storedEntries = group.map((d) => ({ doc_key: d.doc_key, pn_id: d.pn_id }));
    insertBatch.run(
      caseId, claimNo, database, round, shardIndex, maxBatchIndex, batchId,
      JSON.stringify(storedEntries), now, now,
    );
    for (const d of group) {
      docKeyToBatchId.set(d.doc_key, batchId);
      updateOwnerBatch.run(batchId, now, caseId, claimNo, d.doc_key, database, round, shardIndex);
    }
    readerBatches.push({
      batch_id: batchId,
      doc_count: group.length,
      existing: false,
      docs: group.map((d) => ({
        doc_key: d.doc_key,
        pn_id: d.pn_id,
        primary_pn: d.primary_pn,
        title: d.title,
        sim_val: d.sim_val,
      })),
    });
  }

  return { docKeyToBatchId, readerBatches };
}

/** Return compact batch summaries for get_shard_brief. */
export function loadShardBatchesSummary(db, caseId, claimNo, database, round, shardIndex) {
  const rows = plainRows(
    db.prepare(`
      SELECT * FROM reader_batches
      WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ?
      ORDER BY batch_index ASC
    `).all(caseId, claimNo, database, round, shardIndex),
  );
  const reboundCtx = loadActiveReboundContext(db, caseId, claimNo);
  const selectDoc = db.prepare(
    "SELECT status, primary_pn, owner_database, owner_round, owner_shard, owner_batch, unavailable_databases_json, irrelevant_databases_json, sim_val, updated_at FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?",
  );
  return rows.map((row) => {
    const entries = parseJsonArray(row.docs_json);
    const seen = new Set();
    let pendingCount = 0;
    const isOpen = OPEN_BATCH_STATUSES.has(row.status);
    for (const entry of entries) {
      if (!entry?.doc_key) continue;
      const canonical = resolveDocKey(db, caseId, claimNo, String(entry.doc_key));
      if (!canonical || seen.has(canonical)) continue;
      seen.add(canonical);
      if (!isOpen) continue;
      const doc = plainRow(selectDoc.get(caseId, claimNo, canonical));
      if (!doc) continue;
      const isReadingOwned = doc.status === "reading"
        && doc.owner_database === database && doc.owner_round === round && doc.owner_shard === shardIndex
        && (doc.owner_batch === "" || doc.owner_batch === row.batch_id);
      const isRescuableUnavailable = doc.status === "unavailable"
        && canRescueUnavailableDoc({ doc, incomingDatabase: database, unavailableDbs: parseJsonArray(doc.unavailable_databases_json) });
      const isRescuableIrrelevant = doc.status === "irrelevant"
        && canRescueIrrelevantDoc({
          doc,
          incomingDatabase: database,
          irrelevantDbs: parseJsonArray(doc.irrelevant_databases_json),
          reboundActive: reboundCtx.active,
          reboundCutoffTs: reboundCtx.cutoffTs,
        });
      if (isReadingOwned || isRescuableUnavailable || isRescuableIrrelevant) {
        pendingCount += 1;
      }
    }
    return {
      batch_id: row.batch_id,
      status: row.status,
      doc_count: seen.size,
      pending_count: pendingCount,
      search_direction: row.search_direction || "",
      notes: row.notes || "",
    };
  });
}

/** Load one open bounded <=3-doc batch for patent-reader and refresh/acquire active leases. */
export function handleGetReaderBatch(db, {
  caseId, claimNo, database, round, shardIndex, batchId, leaseTtlMs, now,
}) {
  const tx = withImmediateTransaction(db, () => {
    assertShardRow(db, caseId, claimNo, database, round, shardIndex);
    const batch = loadBatchRow(db, caseId, claimNo, database, round, shardIndex, batchId);
    if (!OPEN_BATCH_STATUSES.has(batch.status)) {
      fail(
        "BATCH_CLOSED",
        `Batch '${batchId}' is already closed (status='${batch.status}'). To retry released documents, call claim_documents again.`,
      );
    }
    const entries = parseJsonArray(batch.docs_json);
    if (entries.length > MAX_DOCS_PER_READER) {
      fail("BATCH_CAPACITY_EXCEEDED", `Batch '${batchId}' exceeds MAX_DOCS_PER_READER (${MAX_DOCS_PER_READER}).`);
    }

    const reboundCtx = loadActiveReboundContext(db, caseId, claimNo);
    const pendingDocs = [];
    const skippedDocs = [];
    const seen = new Set();
    const selectDoc = db.prepare(
      "SELECT * FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?",
    );
    const refreshLease = db.prepare(`
      UPDATE patent_documents
      SET owner_database = ?, owner_round = ?, owner_shard = ?, owner_batch = ?,
          lease_expires_at = ?, updated_at = ?
      WHERE case_id = ? AND claim_no = ? AND doc_key = ?
    `);

    for (const entry of entries) {
      const canonical = resolveDocKey(db, caseId, claimNo, String(entry?.doc_key ?? ""));
      if (!canonical || seen.has(canonical)) continue;
      seen.add(canonical);
      const doc = plainRow(selectDoc.get(caseId, claimNo, canonical));
      if (!doc) {
        skippedDocs.push({ doc_key: canonical, pn_id: String(entry?.pn_id ?? canonical), skip_reason: "DOC_RELEASED" });
        continue;
      }
      if (doc.status === "evaluated") {
        skippedDocs.push({
          doc_key: canonical,
          pn_id: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
          primary_pn: doc.primary_pn,
          skip_reason: "SKIP_EVALUATED",
          verdict_type: doc.verdict_type,
          evaluated_database: doc.evaluated_database,
        });
      } else if (doc.status === "irrelevant") {
        const irrelevantDbs = parseJsonArray(doc.irrelevant_databases_json);
        const abstractOnlyRescue = canRescueIrrelevantDoc({ doc, incomingDatabase: database, irrelevantDbs, reboundActive: false });
        const rescued = abstractOnlyRescue || canRescueIrrelevantDoc({
          doc, incomingDatabase: database, irrelevantDbs, reboundActive: reboundCtx.active, reboundCutoffTs: reboundCtx.cutoffTs,
        });
        if (rescued) {
          db.prepare(`
            UPDATE patent_documents
            SET status = 'reading',
                owner_database = ?, owner_round = ?, owner_shard = ?, owner_batch = ?,
                lease_expires_at = ?, updated_at = ?
            WHERE case_id = ? AND claim_no = ? AND doc_key = ?
          `).run(database, round, shardIndex, batchId, now + leaseTtlMs, now, caseId, claimNo, canonical);
          upsertHit(db, {
            caseId,
            claimNo,
            docKey: canonical,
            database,
            round,
            shardIndex,
            rawPnId: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
            simVal: doc.sim_val,
            action: "claimed",
            now,
          });
          pendingDocs.push({
            doc_key: canonical,
            pn_id: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
            primary_pn: doc.primary_pn,
            title: doc.title,
            sim_val: doc.sim_val,
            rescued_from_irrelevant: true,
            rescue_reason: abstractOnlyRescue ? "abstract_only_tier" : "arbiter_rebound",
          });
        } else {
          skippedDocs.push({
            doc_key: canonical,
            pn_id: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
            primary_pn: doc.primary_pn,
            skip_reason: "SKIP_IRRELEVANT",
            reason: doc.irrelevant_reason,
          });
        }
      } else if (doc.status === "unavailable") {
        const unavailableDbs = parseJsonArray(doc.unavailable_databases_json);
        if (canRescueUnavailableDoc({ doc, incomingDatabase: database, unavailableDbs })) {
          db.prepare(`
            UPDATE patent_documents
            SET status = 'reading',
                owner_database = ?, owner_round = ?, owner_shard = ?, owner_batch = ?,
                lease_expires_at = ?, updated_at = ?
            WHERE case_id = ? AND claim_no = ? AND doc_key = ?
          `).run(database, round, shardIndex, batchId, now + leaseTtlMs, now, caseId, claimNo, canonical);
          upsertHit(db, {
            caseId,
            claimNo,
            docKey: canonical,
            database,
            round,
            shardIndex,
            rawPnId: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
            simVal: doc.sim_val,
            action: "claimed",
            now,
          });
          pendingDocs.push({
            doc_key: canonical,
            pn_id: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
            primary_pn: doc.primary_pn,
            title: doc.title,
            sim_val: doc.sim_val,
            rescued_from_unavailable: true,
          });
        } else {
          skippedDocs.push({
            doc_key: canonical,
            pn_id: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
            primary_pn: doc.primary_pn,
            skip_reason: "SKIP_UNAVAILABLE",
            reason: doc.unavailable_reason,
          });
        }
      } else {
        const sameShardOwner = doc.owner_database === database && doc.owner_round === round && doc.owner_shard === shardIndex;
        const unavailableDbs = parseJsonArray(doc.unavailable_databases_json);
        const blockedByPriorUnavailable = !sameShardOwner && unavailableDbs.length > 0
          && !canRescueUnavailableDoc({ doc, incomingDatabase: database, unavailableDbs });
        const irrelevantDbs = parseJsonArray(doc.irrelevant_databases_json);
        const blockedByPriorIrrelevant = !sameShardOwner && irrelevantDbs.length > 0
          && !canRescueIrrelevantDoc({ doc, incomingDatabase: database, irrelevantDbs, reboundActive: reboundCtx.active, reboundCutoffTs: reboundCtx.cutoffTs });
        const unownedOrExpired = !doc.owner_database || Number(doc.lease_expires_at) <= now;
        const canClaim = ((sameShardOwner && (doc.owner_batch === "" || doc.owner_batch === batchId)) || unownedOrExpired)
          && !blockedByPriorUnavailable && !blockedByPriorIrrelevant;
        if (canClaim) {
          refreshLease.run(database, round, shardIndex, batchId, now + leaseTtlMs, now, caseId, claimNo, canonical);
          pendingDocs.push({
            doc_key: canonical,
            pn_id: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
            primary_pn: doc.primary_pn,
            title: doc.title,
            sim_val: doc.sim_val,
          });
        } else if (blockedByPriorUnavailable && unownedOrExpired) {
          skippedDocs.push({
            doc_key: canonical,
            pn_id: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
            primary_pn: doc.primary_pn,
            skip_reason: "SKIP_UNAVAILABLE",
            reason: doc.unavailable_reason || "FULL_TEXT_UNAVAILABLE",
          });
        } else if (blockedByPriorIrrelevant && unownedOrExpired) {
          skippedDocs.push({
            doc_key: canonical,
            pn_id: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
            primary_pn: doc.primary_pn,
            skip_reason: "SKIP_IRRELEVANT",
            reason: doc.irrelevant_reason,
          });
        } else {
          skippedDocs.push({
            doc_key: canonical,
            pn_id: String(entry?.pn_id || doc.raw_pn_id || doc.primary_pn),
            primary_pn: doc.primary_pn,
            skip_reason: "SKIP_LOCKED",
            owner_database: doc.owner_database,
            owner_round: doc.owner_round,
            owner_shard: doc.owner_shard,
            owner_batch: doc.owner_batch,
          });
        }
      }
    }

    if (batch.status === "pending") {
      db.prepare(`
        UPDATE reader_batches SET status = 'running', updated_at = ?
        WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ? AND batch_id = ?
      `).run(now, caseId, claimNo, database, round, shardIndex, batchId);
    }

    return { assignedCount: seen.size, pendingDocs, skippedDocs };
  });

  const scope = loadClaimScope(db, caseId, claimNo);
  const applicationContext = loadApplicationContext(db, caseId, claimNo);
  const gaps = computeEffectiveReaderGaps(db, caseId, claimNo, scope);

  return {
    ok: true,
    case_id: caseId,
    claim_no: claimNo,
    target_claims: scope.target_claims,
    database,
    round,
    shard_index: shardIndex,
    batch_id: batchId,
    max_docs_per_reader: MAX_DOCS_PER_READER,
    assigned_count: tx.assignedCount,
    pending_docs: tx.pendingDocs,
    skipped_docs: tx.skippedDocs,
    application_context: applicationContext,
    target_features: scope.evaluation_features.map(formatScopeFeature),
    claim_features: scope.all_features.map((f) => formatClaimFeature(f)),
    current_gaps: gaps.current_gaps,
    independent_gaps: gaps.independent_gaps,
    dependent_gaps: gaps.dependent_gaps,
  };
}

/** Verify a batch is open and owns `resolvedDocKey`, returning canonical member keys. */
export function assertDocInBatch(db, { caseId, claimNo, database, round, shardIndex, batchId, resolvedDocKey }) {
  const batch = loadBatchRow(db, caseId, claimNo, database, round, shardIndex, batchId);
  if (!OPEN_BATCH_STATUSES.has(batch.status)) {
    fail(
      "BATCH_CLOSED",
      `Batch '${batchId}' is already closed (status='${batch.status}'). To retry released documents, call claim_documents again.`,
    );
  }
  const entries = parseJsonArray(batch.docs_json);
  if (entries.length > MAX_DOCS_PER_READER) {
    fail("BATCH_CAPACITY_EXCEEDED", `Batch '${batchId}' exceeds MAX_DOCS_PER_READER (${MAX_DOCS_PER_READER}).`);
  }
  const canonicalKeys = [...new Set(
    entries.map((entry) => resolveDocKey(db, caseId, claimNo, String(entry?.doc_key ?? ""))).filter(Boolean),
  )];
  if (!canonicalKeys.includes(resolvedDocKey)) {
    fail(
      "BATCH_DOC_NOT_ASSIGNED",
      `Document '${resolvedDocKey}' is not assigned to batch '${batchId}' (${database} R${round} shard ${shardIndex}).`,
    );
  }
  return canonicalKeys;
}

/** Extend TTL on sibling reading documents owned by the same batch so they never expire mid-batch. */
export function refreshBatchSiblingLeases(db, {
  caseId, claimNo, database, round, shardIndex, batchId, memberKeys, excludeDocKey, leaseTtlMs, now,
}) {
  const stmt = db.prepare(`
    UPDATE patent_documents
    SET lease_expires_at = ?, updated_at = ?
    WHERE case_id = ? AND claim_no = ? AND doc_key = ?
      AND status = 'reading'
      AND owner_database = ? AND owner_round = ? AND owner_shard = ? AND owner_batch = ?
  `);
  for (const key of memberKeys) {
    if (key === excludeDocKey) continue;
    stmt.run(now + leaseTtlMs, now, caseId, claimNo, key, database, round, shardIndex, batchId);
  }
}

/**
 * Finish one <=3-doc patent-reader batch:
 * - If a reading doc was merged into an open sibling batch in the same shard,
 *   hand off `owner_batch` to that sibling to avoid permanent lease deadlocks.
 * - Otherwise release ONLY orphan leases owned by this batch.
 * - Preserve existing feedback fields when omitted on retry.
 */
export function handleFinishReaderBatch(db, {
  caseId, claimNo, database, round, shardIndex, batchId,
  searchDirection, termHintsZh, termHintsEn, notes,
  leaseTtlMs = WORKFLOW_CONFIG.readerAndLeases.leaseTtlMs, now,
  releaseOrphanDoc, computeShardStats,
}) {
  const tx = withImmediateTransaction(db, () => {
    assertShardRow(db, caseId, claimNo, database, round, shardIndex);
    const batch = loadBatchRow(db, caseId, claimNo, database, round, shardIndex, batchId);
    const entries = parseJsonArray(batch.docs_json);
    const memberKeys = [...new Set(
      entries.map((entry) => resolveDocKey(db, caseId, claimNo, String(entry?.doc_key ?? ""))).filter(Boolean),
    )];

    const otherOpenRows = plainRows(
      db.prepare(`
        SELECT batch_id, docs_json FROM reader_batches
        WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ?
          AND batch_id != ? AND status IN ('pending', 'running')
        ORDER BY batch_index ASC
      `).all(caseId, claimNo, database, round, shardIndex, batchId),
    );
    const otherOpenBatchByDocKey = new Map();
    for (const row of otherOpenRows) {
      for (const entry of parseJsonArray(row.docs_json)) {
        if (!entry?.doc_key) continue;
        const canonical = resolveDocKey(db, caseId, claimNo, String(entry.doc_key));
        if (canonical && !otherOpenBatchByDocKey.has(canonical)) {
          otherOpenBatchByDocKey.set(canonical, row.batch_id);
        }
      }
    }

    let evaluated = 0;
    let irrelevant = 0;
    let unavailable = 0;
    let releasedLeases = 0;
    let handedOff = 0;
    let skippedExternal = 0;
    const xDocsFound = [];
    const yDocsFound = [];

    const selectDoc = db.prepare(
      "SELECT * FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?",
    );
    const handoffLease = db.prepare(`
      UPDATE patent_documents
      SET owner_batch = ?, lease_expires_at = ?, updated_at = ?
      WHERE case_id = ? AND claim_no = ? AND doc_key = ?
    `);

    for (const key of memberKeys) {
      const doc = plainRow(selectDoc.get(caseId, claimNo, key));
      if (!doc) {
        skippedExternal += 1;
        continue;
      }
      if (doc.status === "evaluated") {
        evaluated += 1;
        if (doc.verdict_type === "X") xDocsFound.push(doc.primary_pn);
        else if (doc.verdict_type === "Y") yDocsFound.push(doc.primary_pn);
      } else if (doc.status === "irrelevant") {
        irrelevant += 1;
      } else if (doc.status === "unavailable") {
        unavailable += 1;
      } else if (doc.status === "reading") {
        const sameOwner = doc.owner_database === database && doc.owner_round === round && doc.owner_shard === shardIndex;
        const ownsBatch = doc.owner_batch === batchId || doc.owner_batch === "";
        if (sameOwner && ownsBatch) {
          const siblingBatchId = otherOpenBatchByDocKey.get(doc.doc_key);
          if (siblingBatchId) {
            const nextExpiry = Math.max(Number(doc.lease_expires_at) || 0, now + leaseTtlMs);
            handoffLease.run(siblingBatchId, nextExpiry, now, caseId, claimNo, doc.doc_key);
            handedOff += 1;
          } else {
            releaseOrphanDoc(db, { caseId, claimNo, database, round, shardIndex, docKey: doc.doc_key, now });
            releasedLeases += 1;
          }
        } else {
          skippedExternal += 1;
        }
      }
    }

    const done = evaluated + irrelevant + unavailable;
    let status;
    if (done === 0 && (releasedLeases > 0 || handedOff > 0)) {
      status = "partial";
    } else if (done === 0 && (skippedExternal > 0 || memberKeys.length > 0)) {
      status = "abandoned";
    } else if (done < memberKeys.length || releasedLeases > 0 || handedOff > 0 || skippedExternal > 0) {
      status = "partial";
    } else {
      status = "completed";
    }
    if (batch.status === "partial" && status === "abandoned") status = "partial";

    const nextDirection = searchDirection !== undefined ? String(searchDirection ?? "").trim() : (batch.search_direction || "");
    const nextHintsZh = termHintsZh !== undefined ? JSON.stringify(normalizeHints(termHintsZh)) : (batch.term_hints_zh_json || "[]");
    const nextHintsEn = termHintsEn !== undefined ? JSON.stringify(normalizeHints(termHintsEn)) : (batch.term_hints_en_json || "[]");
    const nextNotes = notes !== undefined ? String(notes ?? "").trim() : (batch.notes || "");

    db.prepare(`
      UPDATE reader_batches
      SET status = ?, search_direction = ?, term_hints_zh_json = ?, term_hints_en_json = ?,
          notes = ?, updated_at = ?
      WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ? AND batch_id = ?
    `).run(
      status,
      nextDirection,
      nextHintsZh,
      nextHintsEn,
      nextNotes,
      now,
      caseId, claimNo, database, round, shardIndex, batchId,
    );

    return {
      status,
      assignedCount: memberKeys.length,
      evaluated,
      irrelevant,
      unavailable,
      releasedLeases,
      handedOff,
      xDocsFound,
      yDocsFound,
    };
  });

  const roundRow = plainRow(
    db.prepare("SELECT min_reads_per_shard FROM search_rounds WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ?")
      .get(caseId, claimNo, database, round),
  );
  const shardStats = computeShardStats(db, caseId, claimNo, database, round, shardIndex);
  const scope = loadClaimScope(db, caseId, claimNo);
  const gaps = computeEffectiveReaderGaps(db, caseId, claimNo, scope);

  return {
    ok: true,
    case_id: caseId,
    claim_no: claimNo,
    database,
    round,
    shard_index: shardIndex,
    batch_id: batchId,
    status: tx.status,
    batch_stats: {
      assigned: tx.assignedCount,
      evaluated: tx.evaluated,
      irrelevant: tx.irrelevant,
      unavailable: tx.unavailable,
    },
    x_docs_found: tx.xDocsFound,
    y_docs_found: tx.yDocsFound,
    shard_stats: shardStats,
    min_reads_remaining: Math.max(0, Number(roundRow?.min_reads_per_shard ?? 0) - shardStats.full_text_read),
    current_gaps: gaps.current_gaps,
    independent_gaps: gaps.independent_gaps,
    dependent_gaps: gaps.dependent_gaps,
    released_leases: tx.releasedLeases,
    handed_off: tx.handedOff,
  };
}

/** Finalize any remaining pending/running batches inside finish_shard's transaction. */
export function finalizeUnfinishedShardBatches(db, { caseId, claimNo, database, round, shardIndex, now }) {
  const rows = plainRows(
    db.prepare(`
      SELECT batch_id, docs_json, status FROM reader_batches
      WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ?
    `).all(caseId, claimNo, database, round, shardIndex),
  );
  const selectStatus = db.prepare(
    "SELECT status FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?",
  );
  const updateStatus = db.prepare(`
    UPDATE reader_batches SET status = ?, updated_at = ?
    WHERE case_id = ? AND claim_no = ? AND database = ? AND round = ? AND shard_index = ? AND batch_id = ?
  `);

  let completed = 0;
  let partial = 0;
  let abandoned = 0;
  for (const row of rows) {
    let finalStatus = row.status;
    if (OPEN_BATCH_STATUSES.has(row.status)) {
      const entries = parseJsonArray(row.docs_json);
      let doneCount = 0;
      const seen = new Set();
      for (const entry of entries) {
        if (!entry?.doc_key) continue;
        const canonical = resolveDocKey(db, caseId, claimNo, String(entry.doc_key));
        if (!canonical || seen.has(canonical)) continue;
        seen.add(canonical);
        const doc = plainRow(selectStatus.get(caseId, claimNo, canonical));
        if (doc && (doc.status === "evaluated" || doc.status === "irrelevant" || doc.status === "unavailable")) {
          doneCount += 1;
        }
      }
      finalStatus = seen.size > 0 && doneCount >= seen.size
        ? "completed"
        : doneCount > 0
          ? "partial"
          : "abandoned";
      updateStatus.run(finalStatus, now, caseId, claimNo, database, round, shardIndex, row.batch_id);
    }
    if (finalStatus === "completed") completed += 1;
    else if (finalStatus === "partial") partial += 1;
    else if (finalStatus === "abandoned") abandoned += 1;
  }
  return { total: rows.length, completed, partial, abandoned };
}
