/**
 * Blind full-text final arbitration engine split across two isolated tools:
 * - `pw_arbiter` (`handleArbiter`): blind arbiter ONLY (`get_arbitration_brief`, `submit_arbitration`).
 * - `pw_arbiter_coord` (`handleArbiterCoord`): orchestrator ONLY (`prepare_arbitration_packs`, `get_arbitration_summary`).
 *
 * Validation lives in `arbiter-validation.mjs`, read-only state/ranking in
 * `arbiter-state.mjs`, and pack selection/recheck diffing in `arbiter-packs.mjs`.
 */
import {
  assignNeutralLabels,
  computeBlindRecheckPrompts,
  computeCandidatePoolDigest,
  resolveBestFullTextPnId,
  selectArbitrationPacks,
} from "./arbiter-packs.mjs";
import {
  buildDisplayPnMap,
  loadArbiterReboundSignals,
  loadArbitrationStateForSummary,
  loadCumulativeDisqualifiedX,
  loadXyDocsForPool,
} from "./arbiter-state.mjs";
import { FINAL_VERDICTS, validateArbitrationSubmission } from "./arbiter-validation.mjs";
import { verifyGroundedCitations } from "./citation-grounding.mjs";
import { computeEffectiveCover, formatScopeFeature, loadClaimScope } from "./claim-scope.mjs";
import { computeDocProfileScore, WORKFLOW_CONFIG } from "./config.mjs";
import { plainRow, plainRows, withImmediateTransaction } from "./db.mjs";
import { stripParagraphRefs } from "./disclosure-policy.mjs";
import { resolveDocKey } from "./doc-clusters.mjs";
import { fail } from "./errors.mjs";
import { solveD1AnchoredCombinations } from "./set-cover.mjs";

export { loadArbiterReboundSignals, loadArbitrationStateForSummary };

function parseJsonArray(text) {
  try {
    const val = JSON.parse(text || "[]");
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

function assertCaseHeader(db, args) {
  const caseId = String(args?.case_id ?? "").trim();
  const claimNo = Number(args?.claim_no ?? 1);
  if (!caseId) fail("INVALID_INPUT", "case_id is required.");
  if (!Number.isSafeInteger(claimNo) || claimNo < 1) fail("INVALID_INPUT", "claim_no must be a positive integer.");
  const caseRow = plainRow(db.prepare("SELECT * FROM cases WHERE case_id = ?").get(caseId));
  if (!caseRow) fail("CASE_NOT_FOUND", `Case '${caseId}' not found.`);
  return { caseId, claimNo };
}

/** Orchestrator-only arbitration tool (`pw_arbiter_coord`): prepare packs and inspect summary. */
export function handleArbiterCoord(db, args) {
  const action = args?.action;
  const { caseId, claimNo } = assertCaseHeader(db, args);

  if (action === "get_arbitration_summary") {
    return { ok: true, case_id: caseId, claim_no: claimNo, ...loadArbitrationStateForSummary(db, caseId, claimNo) };
  }

  if (action === "prepare_arbitration_packs") {
    return withImmediateTransaction(db, () => {
      const scope = loadClaimScope(db, caseId, claimNo);
      const xyDocs = loadXyDocsForPool(db, caseId, claimNo, scope);
      if (xyDocs.length === 0) {
        return {
          ok: true,
          status: "no_candidates",
          case_id: caseId,
          claim_no: claimNo,
          generation: 0,
          packs: [],
        };
      }
      const poolDigest = computeCandidatePoolDigest(xyDocs, scope.pre_search_ck_ids);
      const latestGenRow = plainRow(
        db.prepare("SELECT MAX(generation) AS gen FROM arbitration_packs WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo),
      );
      const currentGen = Number(latestGenRow?.gen ?? 0);
      if (currentGen > 0) {
        const existingPacks = plainRows(
          db.prepare(`
            SELECT * FROM arbitration_packs
            WHERE case_id = ? AND claim_no = ? AND generation = ?
            ORDER BY pack_rank ASC
          `).all(caseId, claimNo, currentGen),
        );
        if (existingPacks.length > 0 && existingPacks[0].pool_digest === poolDigest) {
          return {
            ok: true,
            status: "reused",
            case_id: caseId,
            claim_no: claimNo,
            generation: currentGen,
            pool_digest: poolDigest,
            packs: existingPacks.map((p) => ({
              pack_id: p.pack_id,
              pack_rank: Number(p.pack_rank),
              pack_type: p.pack_type,
              status: p.status,
              candidate_doc_keys: parseJsonArray(p.candidate_doc_keys_json).map((dk) => resolveDocKey(db, caseId, claimNo, String(dk))),
            })),
          };
        }
      }

      const excludedXDocKeys = new Set(loadCumulativeDisqualifiedX(db, caseId, claimNo));
      const effectivePoolDocs = xyDocs.map((d) => (excludedXDocKeys.has(d.doc_key) ? { ...d, verdict_type: "Y" } : d));
      const effectiveXDocs = effectivePoolDocs
        .filter((d) => d.verdict_type === "X")
        .sort((a, b) => {
          const scoreDiff = computeDocProfileScore(b) - computeDocProfileScore(a);
          if (scoreDiff !== 0) return scoreDiff;
          const expDiff = Number(b.explicit_count ?? 0) - Number(a.explicit_count ?? 0);
          if (expDiff !== 0) return expDiff;
          return String(a.doc_key).localeCompare(String(b.doc_key));
        });
      const effectiveYDocs = effectivePoolDocs.filter((d) => d.verdict_type === "Y");
      const cover = computeEffectiveCover(scope.active_target_features, effectiveXDocs, effectiveYDocs);
      const d1Combinations = solveD1AnchoredCombinations({
        targetFeatures: scope.active_target_features,
        evaluationFeatures: scope.evaluation_features,
        primaryFeatureIds: scope.primary_feature_ids,
        primaryClaimNo: claimNo,
        targetClaims: scope.target_claims,
        perClaimFeatures: scope.per_claim_features,
        perClaimBranches: scope.per_claim_branches,
        preSearchCkIds: scope.pre_search_ck_ids,
        postSearchCkMap: scope.post_search_ck_map,
        evaluatedDocs: effectivePoolDocs,
        maxD1Candidates: WORKFLOW_CONFIG.synthesisAndSetCover.defaultMaxD1Candidates,
      });

      const selected = selectArbitrationPacks({
        xDocuments: effectiveXDocs,
        excludedXDocKeys,
        d1Combinations,
        yCombinations: cover.best_combinations,
        maxPacks: args?.max_packs,
      });
      const nextGen = currentGen + 1;
      const now = Date.now();
      const insert = db.prepare(`
        INSERT INTO arbitration_packs (
          case_id, claim_no, generation, pack_id, pack_rank, pack_type,
          pool_digest, candidate_doc_keys_json, status, recheck_prompts_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', '[]', ?, ?)
      `);
      const createdPacks = selected.map((spec) => {
        const packId = `ARB-G${nextGen}-P${spec.pack_rank}`;
        insert.run(
          caseId, claimNo, nextGen, packId, spec.pack_rank, spec.pack_type,
          poolDigest, JSON.stringify(spec.candidate_doc_keys), now, now,
        );
        return {
          pack_id: packId,
          pack_rank: spec.pack_rank,
          pack_type: spec.pack_type,
          status: "pending",
          candidate_doc_keys: spec.candidate_doc_keys,
        };
      });

      return {
        ok: true,
        status: "prepared",
        case_id: caseId,
        claim_no: claimNo,
        generation: nextGen,
        pool_digest: poolDigest,
        packs: createdPacks,
      };
    });
  }

  fail("INVALID_INPUT", `Unsupported pw_arbiter_coord action: '${action}'.`);
}

/** Blind-arbiter-only tool (`pw_arbiter`): fetch zero-spoiler brief and submit adjudication. */
export function handleArbiter(db, args, { groundingStore } = {}) {
  const action = args?.action;
  const { caseId, claimNo } = assertCaseHeader(db, args);

  if (action === "get_arbitration_brief") {
    const packId = String(args?.pack_id ?? "").trim();
    if (!packId) fail("INVALID_INPUT", "pack_id is required.");
    const pack = plainRow(
      db.prepare("SELECT * FROM arbitration_packs WHERE case_id = ? AND claim_no = ? AND pack_id = ?")
        .get(caseId, claimNo, packId),
    );
    if (!pack) fail("PACK_NOT_FOUND", `Arbitration pack '${packId}' not found.`);

    const scope = loadClaimScope(db, caseId, claimNo);
    const analysisRow = plainRow(
      db.prepare("SELECT technical_field, algorithm_flow FROM claim_analyses WHERE case_id = ? AND claim_no = ?")
        .get(caseId, claimNo),
    );
    const resolvedKeys = [...new Set(
      parseJsonArray(pack.candidate_doc_keys_json).map((dk) => resolveDocKey(db, caseId, claimNo, String(dk))).filter(Boolean),
    )];
    const labeled = assignNeutralLabels(resolvedKeys);
    const docStmt = db.prepare(
      "SELECT doc_key, primary_pn, raw_pn_id, evaluated_database, unavailable_databases_json FROM patent_documents WHERE case_id = ? AND claim_no = ? AND doc_key = ?",
    );
    // STRICT BLINDNESS: never return reader verdicts, summaries, equivalence_notes,
    // gap_notes, doc_profile, titles, or D1/D2 ordering hints!
    const candidateDocuments = labeled.map(({ label, doc_key }) => {
      const doc = plainRow(docStmt.get(caseId, claimNo, doc_key))
        ?? { doc_key, primary_pn: doc_key, raw_pn_id: doc_key, evaluated_database: "", unavailable_databases_json: "[]" };
      return {
        label,
        doc_key,
        display_pn: doc.primary_pn,
        pn_id: resolveBestFullTextPnId(db, caseId, claimNo, doc),
      };
    });

    return {
      ok: true,
      case_id: caseId,
      claim_no: claimNo,
      pack_id: pack.pack_id,
      generation: Number(pack.generation),
      status: pack.status,
      target_claims: scope.target_claims,
      technical_field: stripParagraphRefs(analysisRow?.technical_field || ""),
      algorithm_flow: stripParagraphRefs(analysisRow?.algorithm_flow || ""),
      pre_search_certain_ck_ids: [...scope.pre_search_ck_ids].sort(),
      pre_search_certain_ck: scope.pre_search_ck_list.map(({ feature_id, rationale }) => ({
        feature_id,
        rationale: stripParagraphRefs(rationale || ""),
      })),
      target_features: scope.evaluation_features.map((f) => formatScopeFeature(f, { includeParentClaim: true })),
      candidate_documents: candidateDocuments,
      recheck_prompts: parseJsonArray(pack.recheck_prompts_json),
    };
  }

  if (action === "submit_arbitration") {
    const packId = String(args?.pack_id ?? "").trim();
    const phase = Number(args?.phase ?? 1);
    const finalVerdict = String(args?.final_verdict ?? "").trim();
    const confidenceScore = Number(args?.confidence_score);
    if (!packId) fail("INVALID_INPUT", "pack_id is required.");
    if (phase !== 1 && phase !== 2) fail("INVALID_INPUT", "phase must be 1 or 2.");
    if (!FINAL_VERDICTS.has(finalVerdict)) {
      fail("INVALID_INPUT", `final_verdict must be one of [${[...FINAL_VERDICTS].join(", ")}].`);
    }
    if (!Number.isSafeInteger(confidenceScore) || confidenceScore < 0 || confidenceScore > 100) {
      fail("INVALID_INPUT", "confidence_score must be an integer between 0 and 100.");
    }

    return withImmediateTransaction(db, () => {
      const pack = plainRow(
        db.prepare("SELECT * FROM arbitration_packs WHERE case_id = ? AND claim_no = ? AND pack_id = ?")
          .get(caseId, claimNo, packId),
      );
      if (!pack) fail("PACK_NOT_FOUND", `Arbitration pack '${packId}' not found.`);

      const latestGenRow = plainRow(
        db.prepare("SELECT MAX(generation) AS gen FROM arbitration_packs WHERE case_id = ? AND claim_no = ?").get(caseId, claimNo),
      );
      const latestGen = Number(latestGenRow?.gen ?? 0);
      if (Number(pack.generation) < latestGen) {
        fail("PACK_STATE_INVALID", `Arbitration pack '${packId}' (generation ${pack.generation}) is superseded by generation ${latestGen}.`);
      }
      if (pack.status === "completed") {
        fail("PACK_STATE_INVALID", `Arbitration pack '${packId}' is already completed and cannot be overwritten.`);
      }
      if (phase === 2 && pack.status !== "recheck_required") {
        fail("PACK_STATE_INVALID", `phase=2 requires pack '${packId}' to be in status='recheck_required' (got '${pack.status}').`);
      }

      const existingPrompts = parseJsonArray(pack.recheck_prompts_json);
      if (pack.status === "recheck_required" && phase === 1) {
        return {
          ok: true,
          status: "recheck_required",
          case_id: caseId,
          claim_no: claimNo,
          pack_id: packId,
          next_phase: 2,
          recheck_prompts: existingPrompts,
        };
      }

      const resolveKey = (dk) => resolveDocKey(db, caseId, claimNo, dk);
      const candidateDocKeys = [...new Set(
        parseJsonArray(pack.candidate_doc_keys_json).map((dk) => resolveKey(String(dk))).filter(Boolean),
      )];
      const candidateKeySet = new Set(candidateDocKeys);
      const scope = loadClaimScope(db, caseId, claimNo);

      const validated = validateArbitrationSubmission({
        args,
        finalVerdict,
        phase,
        candidateDocKeys,
        candidateKeySet,
        scope,
        existingPrompts,
        resolveKey,
      });
      if (validated.violations.length > 0) {
        fail("INVALID_ARBITRATION", `Arbitration failed ${validated.violations.length} validation rule(s).`, { violations: validated.violations });
      }

      const groundingViolations = [];
      if (candidateDocKeys.length > 0) {
        const placeholders = candidateDocKeys.map(() => "?").join(", ");
        const docMetaRows = plainRows(db.prepare(`
          SELECT doc_key, primary_pn, raw_pn_id FROM patent_documents
          WHERE case_id = ? AND claim_no = ? AND doc_key IN (${placeholders})
        `).all(caseId, claimNo, ...candidateDocKeys));
        const aliasRows = plainRows(db.prepare(`
          SELECT doc_key, alias_value FROM patent_doc_aliases
          WHERE case_id = ? AND claim_no = ? AND alias_type = 'pn' AND doc_key IN (${placeholders})
        `).all(caseId, claimNo, ...candidateDocKeys));
        const docMetaByKey = new Map(docMetaRows.map((d) => [String(d.doc_key), d]));
        const aliasesByKey = new Map();
        for (const a of aliasRows) {
          const dk = String(a.doc_key);
          if (!aliasesByKey.has(dk)) aliasesByKey.set(dk, []);
          aliasesByKey.get(dk).push(a.alias_value);
        }
        const docProfiles = candidateDocKeys.map((dk) => {
          const meta = docMetaByKey.get(dk);
          const members = [meta?.raw_pn_id, meta?.primary_pn, ...(aliasesByKey.get(dk) ?? [])].filter(Boolean);
          return { doc_key: dk, display_pn: meta?.primary_pn || dk, members };
        });
        const entriesByDoc = new Map();
        for (const vf of validated.verifiedFeatures) {
          if (!entriesByDoc.has(vf.doc_key)) entriesByDoc.set(vf.doc_key, []);
          entriesByDoc.get(vf.doc_key).push({
            feature_id: vf.feature_id,
            status: vf.status,
            paragraphs: vf.paragraphs,
            quote: vf.quote,
            summary: vf.evidence_quote_summary,
          });
        }
        for (const profile of docProfiles) {
          const entries = entriesByDoc.get(profile.doc_key);
          if (!entries || entries.length === 0) continue;
          const res = verifyGroundedCitations({
            docMembers: profile.members,
            docLabel: profile.display_pn,
            entries,
            siblingDocs: docProfiles.filter((p) => p.doc_key !== profile.doc_key),
            ...(groundingStore !== undefined ? { groundingStore } : {}),
          });
          groundingViolations.push(...res.violations);
        }
      }
      if (groundingViolations.length > 0) {
        fail("INVALID_ARBITRATION", `Arbitration failed ${groundingViolations.length} citation grounding rule(s).`, { violations: groundingViolations });
      }

      const docDisplayPnMap = buildDisplayPnMap(db, caseId, claimNo);
      if (phase === 1 && WORKFLOW_CONFIG.arbitration.enableBlindParagraphRecheck) {
        const recheckPrompts = computeBlindRecheckPrompts({
          db,
          caseId,
          claimNo,
          candidateDocKeys,
          verifiedFeatures: validated.verifiedFeatures,
          activeFeatureIdSet: validated.activeFeatureIdSet,
          docDisplayPnMap,
        });
        if (recheckPrompts.length > 0) {
          const now = Date.now();
          db.prepare(`
            UPDATE arbitration_packs
            SET status = 'recheck_required', recheck_prompts_json = ?, updated_at = ?
            WHERE case_id = ? AND claim_no = ? AND pack_id = ?
          `).run(JSON.stringify(recheckPrompts), now, caseId, claimNo, packId);
          return {
            ok: true,
            status: "recheck_required",
            case_id: caseId,
            claim_no: claimNo,
            pack_id: packId,
            next_phase: 2,
            recheck_prompts: recheckPrompts,
          };
        }
      }

      const now = Date.now();
      db.prepare(`
        INSERT INTO arbitration_verdicts (
          case_id, claim_no, generation, pack_id, phase, final_verdict, confidence_score,
          confirmed_d1_doc_key, confirmed_supp_doc_keys_json, d1_qualification_note,
          distinguishing_features_json, objective_technical_problem, combination_motivation,
          compatibility_and_teaching_away, unexpected_effect_assessment,
          disqualification_code, rebound_search_direction, verified_features_json,
          residual_ck_json, per_claim_verdicts_json, all_target_claims_refuted, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id, claim_no, pack_id) DO UPDATE SET
          phase = excluded.phase,
          final_verdict = excluded.final_verdict,
          confidence_score = excluded.confidence_score,
          confirmed_d1_doc_key = excluded.confirmed_d1_doc_key,
          confirmed_supp_doc_keys_json = excluded.confirmed_supp_doc_keys_json,
          d1_qualification_note = excluded.d1_qualification_note,
          distinguishing_features_json = excluded.distinguishing_features_json,
          objective_technical_problem = excluded.objective_technical_problem,
          combination_motivation = excluded.combination_motivation,
          compatibility_and_teaching_away = excluded.compatibility_and_teaching_away,
          unexpected_effect_assessment = excluded.unexpected_effect_assessment,
          disqualification_code = excluded.disqualification_code,
          rebound_search_direction = excluded.rebound_search_direction,
          verified_features_json = excluded.verified_features_json,
          residual_ck_json = excluded.residual_ck_json,
          per_claim_verdicts_json = excluded.per_claim_verdicts_json,
          all_target_claims_refuted = excluded.all_target_claims_refuted,
          updated_at = excluded.updated_at
      `).run(
        caseId, claimNo, Number(pack.generation), packId, phase, finalVerdict, confidenceScore,
        finalVerdict === "disqualified" ? "" : validated.d1Key,
        JSON.stringify(finalVerdict === "disqualified" ? [] : validated.suppKeys),
        validated.d1Note,
        JSON.stringify(validated.distinguishing),
        validated.objectiveProblem,
        validated.motivation,
        validated.compatibility,
        validated.unexpectedEffect,
        finalVerdict === "disqualified" ? validated.disqualificationCode : "",
        validated.reboundDirection,
        JSON.stringify(validated.verifiedFeatures),
        JSON.stringify(validated.normalizedResidualCk),
        JSON.stringify(validated.perClaim),
        validated.allRefuted ? 1 : 0,
        now,
      );
      db.prepare(`
        UPDATE arbitration_packs SET status = 'completed', updated_at = ?
        WHERE case_id = ? AND claim_no = ? AND pack_id = ?
      `).run(now, caseId, claimNo, packId);

      // Sync winning verdict's residual CK assessments strictly once the generation settles.
      const summary = loadArbitrationStateForSummary(db, caseId, claimNo);
      if (summary.status === "qualified" || summary.status === "all_disqualified") {
        db.prepare(`
          DELETE FROM feature_ck_assessments
          WHERE case_id = ? AND claim_no = ? AND stage = 'post_search'
            AND rationale LIKE '[Arbiter-verified%'
        `).run(caseId, claimNo);

        if (summary.status === "qualified" && summary.winning_verdict && summary.winning_verdict.residual_ck.length > 0) {
          const win = summary.winning_verdict;
          const supportingDocs = [win.confirmed_d1_display_pn, ...win.confirmed_supp_display_pns].filter(Boolean);
          const upsertCk = db.prepare(`
            INSERT INTO feature_ck_assessments (
              case_id, claim_no, feature_id, stage, verdict,
              technical_problem, rationale, supporting_docs_json, updated_at
            ) VALUES (?, ?, ?, 'post_search', ?, ?, ?, ?, ?)
            ON CONFLICT(case_id, claim_no, feature_id, stage) DO UPDATE SET
              verdict = excluded.verdict,
              technical_problem = excluded.technical_problem,
              rationale = excluded.rationale,
              supporting_docs_json = excluded.supporting_docs_json,
              updated_at = excluded.updated_at
          `);
          for (const ck of win.residual_ck) {
            const prefixed = ck.rationale.startsWith("[Arbiter-verified")
              ? ck.rationale
              : `[Arbiter-verified D1: ${win.confirmed_d1_display_pn}] ${ck.rationale}`;
            upsertCk.run(
              caseId,
              claimNo,
              ck.feature_id,
              ck.verdict,
              ck.technical_problem,
              prefixed,
              JSON.stringify(supportingDocs),
              now,
            );
          }
        }
      }

      return {
        ok: true,
        status: "completed",
        case_id: caseId,
        claim_no: claimNo,
        pack_id: packId,
        phase,
        final_verdict: finalVerdict,
        all_target_claims_refuted: validated.allRefuted,
        winning_pack_id: summary.winning_verdict?.pack_id ?? null,
      };
    });
  }

  fail("INVALID_INPUT", `Unsupported pw_arbiter action: '${action}'.`);
}
