# Patent Workflow Engine

`local.patent-workflow` is a fork-owned, zero-dependency PI-Desktop plugin backed
by Node's built-in `node:sqlite` (`DatabaseSync` in WAL mode). It replaces
shared Markdown tables, logs, and Unicode trees across the `patent-analyse`,
`patent-presearch`, and `patent-search-workflow` skills with atomic SQLite
transactions and deterministic validation/reduction logic.

## Storage & Concurrency

- Database path resolution order:
  1. `PATENT_WORKFLOW_DB_PATH` environment variable (tests/overrides)
  2. `<pluginDataPath>/workspaces/<sha256-16>/workflow.sqlite` (via
     `pi.plugin.getDataPath()` keyed by the normalized `pi.workspace.get()`
     path; case-insensitive on Windows so case variants map to the same DB)
  3. `<pluginDataPath>/workflow.sqlite` (when no workspace is open)
  4. `<workspacePath>/.patent-workflow/workflow.sqlite` (standalone fallback
     only when `dataPath` is unavailable)
- Zero files are written into the user's git workspace during normal plugin
  execution. When a workspace path is provided, `meta.workspace_path` stores
  the resolved path for discoverability.
- **Architecture boundary**: This plugin-private workflow SQLite database is
  completely isolated from Rust `host-core`'s PI-Desktop application SQLite
  database (`pi.sqlite`).
- **Schema v6 (`v0.5.0`)**: Extends Schema v5 (`search_elements.{keyword_units_json,
  source_claims_json, priority}`, `claim_analyses.{target_claims_json,
  algorithm_flow, pre_search_ck_json}`, `verified_class_codes`,
  `claim_features.semantic_spec_json`, `patent_documents.owner_batch`,
  `reader_batches`, `feature_ck_assessments`, and
  `feature_evaluations.{disclosure_mode, equivalence_note, gap_note}`) with
  `search_elements.search_patterns_json`,
  `patent_documents.{unavailable_databases_json, field_proximity,
  problem_alignment, d1_fitness, combination_barriers}`, and tables
  `arbitration_packs` / `arbitration_verdicts` (with indexes
  `idx_arb_packs_case` and `idx_arb_verdicts_case`), with idempotent
  `v1/v2/v3/v4/v5 -> v6` migrations and legacy `unavailable_databases_json`
  backfill executed inside `BEGIN IMMEDIATE` on open.
- **Declarative JSON configuration (`config/`)**: Centralizes database
  capabilities & aliases, sharding/stop thresholds, reader lease TTLs,
  query-compiler caps, Set-Cover/D1-profile scoring weights, arbitration
  parameters, summary truncation budgets (`config/workflow-policy.json`), and
  linguistic/technical-hyphen lexicons (`config/term-lexicon.json`) loaded via
  deeply frozen accessors in `src/config.mjs`.
- PRAGMAs: `journal_mode = WAL`, `synchronous = NORMAL`,
  `busy_timeout = 10000`, `foreign_keys = ON`, `temp_store = MEMORY`.
- All writes run inside `BEGIN IMMEDIATE` transactions with bounded busy
  retries for multi-process safety.
- All rows returned from `node:sqlite` are projected to plain JS objects before
  leaving the DB layer.
- Plugin permissions: `["agent.tool.register"]` only (no network or filesystem
  scope required).

## Tools

| Tool | Actions | Role |
| --- | --- | --- |
| `pw_application` | `save_application`, `get_application`, `list_cases` | `patent-splitter` and readers of claim/spec slices |
| `pw_analysis` | `save_analysis`, `get_analysis`, `save_classifications`, `save_keywords`, `save_feature_ck_assessments` | `patent-analyst` (pre-search + Stage-2 CK reassessment), `patent-classifier`, `patent-keyworder`, `patent-claim-charter` (Stage-1 CK binding) |
| `pw_charter` | `save_feature_charter`, `get_feature_charter` | `patent-claim-charter` (Step 3 only; 4c merge retired) |
| `pw_search_coord` | `save_baseline`, `get_baseline`, `get_search_context`, `compile_query`, `record_search_round`, `get_round_summary`, `finish_library` | `patent-searcher` |
| `pw_reader_coord` | `get_shard_brief`, `claim_documents`, `get_reader_batch`, `record_evaluation`, `finish_reader_batch`, `finish_shard` | `patent-screener` and bounded `<=3`-doc `patent-reader` batches |
| `pw_summary` | `get_case_summary`, `get_workflow_status`, `get_document_evidence` | Main orchestrator (compact/full cross-library merge, Set Cover, `arbitration`, `effective_verdict`, targeted evidence lookup) |
| `pw_arbiter` | `get_arbitration_brief`, `submit_arbitration` | Blind full-text final arbiter (`patent-arbiter` ONLY; neutral zero-spoiler brief & Two-Phase submission) |
| `pw_arbiter_coord` | `prepare_arbitration_packs`, `get_arbitration_summary` | Main orchestrator ONLY (pack preparation, settlement sync, summary & rebound signals) |

## Key Deterministic Guarantees

- **Cross-element classification leaf dedup** across both IPC and CPC.
- **Unit-grouped dual-track keyword & term-hygiene validation** (`Intl.Segmenter`,
  non-exemptable generic compound suffixes including `-cost`, broadened valid
  English technical hyphen tokens, Chinese `?`/`#`/`+` wildcard validation
  ahead of segmentation, OR subsumption/co-occurrence checks, and count checks)
  with backward-compatible flat `zh`/`en` plus optional `en_patterns`,
  `zh_patterns`, and `compounds` persisted in `search_patterns_json`.
- **Deterministic structured query compiler, craft engine & quality gate**
  (`compile_query` + `src/query-craft.mjs`) enforcing L1-L3/G1-G6 strategy
  shape, classification provenance (`verified_class_codes`), CPC-only rules,
  per-block text `field` scopes (`BA`/`BI`/`TI`/`AB`/`CLMS`/`TX`; `DWPI`/`VEN`
  forbid `CLMS`/`TX`), `NOTS`/`NOTP`/`NOTF` binary phrases and
  `text_blocks[].exclude_within`, `kind: "compound"` tri-form expansion
  (`((p1 =1W p2) OR "p1-p2" OR fused)`), Chinese-DB uppercase/numeric/hyphen
  technical acronym wildcards (`MOS+`, `5G+`, `H26#`, `Wi-?Fi`, `Type-?C`,
  `YOLOv+`, `LiFePO+`) while blocking `temperatur+`/`Sensor+`, automatic
  pruning of redundant literals subsumed by ASCII wildcard stems
  (`AUTO_PRUNED_WILDCARD_SUBSUMPTION` warning; Chinese substring subsumption
  remains hard-blocked), `craft_suggestions` coaching, classification-meaning
  restatement blocking, and cross-round duplicate/proximity-only progress checks.
- **Open-ended semantic anchoring & substantive disclosure policy (`src/disclosure-policy.mjs`)**:
  `claim_features.semantic_spec_json` stores optional domain-agnostic 3-slot
  anchors (`meaning_and_role`, `essential_elements`,
  `non_essential_variations`) validated free of `[NNNN]` / workflow-process
  leaks and injected alongside `application_context` into `get_shard_brief`
  and `get_reader_batch`. `feature_evaluations` keeps `status`
  (`disclosed` / `disclosed_ck` / `not_disclosed`) unchanged while adding
  orthogonal `disclosure_mode` (`explicit` / `substantive` /
  `direct_substitution`), required `equivalence_note` for `substantive`
  disclosures (auto-inferred when `equivalence_note` is provided without
  `disclosure_mode`), and optional citation-free `gap_note` on `not_disclosed`
  rows. `mergeDocClusters` copies all three columns on family merges, and
  `evalSignature` keeps `(status, sorted paragraphs)` so cross-library
  `explicit` vs `substantive` agreement never produces false conflicts.
- **Verbatim feature charter validation** and process-leak rejection in `gist`
  and `semantic_spec`.
- **Cross-library & patent-family deduplication** via `pn`, `pn_stem`,
  normalized `anId` (including CN check-digit normalization), and Union-Find
  cluster merging on multi-member records.
- **Claim-group joint retrieval & two-stage PHOSITA common-knowledge loop**:
  `save_analysis` supports `target_claims`, `algorithm_flow`,
  `pre_search_ck`, and per-element `source_claims` / `priority` (`core` vs
  `dependent_substantive`). `patent-reader` evaluates all `target_claims`
  features in one full-text pass; Stage-1 `certain_ck` features are excluded
  from active gaps and `X` verdicts while still capturing optional bonus
  citations. Stage-2 `post_search` reassessments (`ck_refutable` vs
  `requires_search`) feed `pw_summary(get_case_summary)`'s `common_knowledge`
  and `effective_verdict` (`all_target_claims_refuted`, `per_claim_verdicts`).
- **Tuned screener sharding (Option B)**: `MAX_SHARDS = 2`,
  `TARGET_PAGES_PER_SHARD = 10` (1 screener for 1–200 hits, at most 2 for
  201–399 hits), reserving 35–40 concurrency slots for parallel 3-doc readers.
- **Self-describing batch IDs & forgiving `record_evaluation`**: New batches
  use `R<round>-S<shard>-B<n>`. `get_reader_batch`, `record_evaluation`, and
  `finish_reader_batch` can resolve unique `(round, shard_index)` via
  `batch_id`, and `record_evaluation` infers `outcome = "valuable"` when a
  non-empty `evaluations` array is supplied without `outcome`.
- **Atomic full-text leases & bounded 3-layer reader batching**:
  `claim_documents` partitions claimed documents into balanced `reader_batches`
  of at most `MAX_DOCS_PER_READER = 3` documents (`docs_json` preserves each
  library's exact `pn_id`, and intra-call merges re-check canonical ownership to
  avoid phantom batches). `patent-screener` dispatches all batches concurrently
  to `patent-reader`; `get_reader_batch` refreshes/acquires open batch leases
  (rejecting closed batches with `BATCH_CLOSED`), `record_evaluation` enforces
  `batch_id` ownership (`BATCH_ID_REQUIRED` when omitted on a batch-assigned
  same-shard doc; `BATCH_DOC_NOT_ASSIGNED` for cross-batch writes) and refreshes
  sibling leases, and `finish_reader_batch` hands off cross-batch merged reading
  docs to open siblings (preventing deadlocks) or releases only that batch's
  orphan leases without disturbing sibling batches.
- **Tiered cross-library `unavailable` rescue & applicant/inventor tracking**:
  Failed full-text attempts are tracked per database in
  `unavailable_databases_json` (`full_text`: `CNTXT`/`ENTXT`/`ENTXTC` vs
  `abstract_only`: `DWPI`/`VEN`), so `DWPI`/`VEN` `FULL_TEXT_UNAVAILABLE`
  never blocks full-text databases from rescuing the document
  (`rescued_from_unavailable: true` and `mergeDocClusters` preserving a live
  full-text `reading` lease over an `abstract_only` `unavailable` row), while
  shared `irrelevant` verdicts still skip across all five databases.
  `get_search_context` exposes `applicant`, `inventor`, `applicant_tokens`,
  and `inventor_tokens` alongside `search_patterns` and `arbiter_rebound`, and
  `buildAdaptiveFeedback` recommends `/PA`/`/IN` self-collision tracking when
  `xDocsCount === 0`.
- **Examiner `doc_profile`, exact Set-Cover & anti-mosaic D1 global synthesis (`v0.5.0`)**:
  `patent-reader` records optional `doc_profile` (`field_proximity`,
  `problem_alignment`, `d1_fitness`, `combination_barriers`) driving D1 pool
  eligibility, ranking, and intra-slot representative selection (never letting
  a `distant`/`poor` document beat a `same`/`strong` anchor solely by ASCII
  `doc_key`). Documents sharing an identical feature-coverage bitmask are
  grouped as `same_coverage_groups` / `same_coverage_alternatives` /
  `same_coverage_alternatives_total` + `same_coverage_alternative_details`
  (top 3 with metadata) — never mislabeled as "equivalent" technical solutions.
  `pruneDominatedGroups` losslessly removes strictly dominated groups
  (`checkExplicit: true`, `checkProfile: true`) before exact DFS
  (`MAX_EXACT_K = 5`, `MAX_EXACT_GROUPS = 40`, locally sorted for sound upper
  bounds and stream-capped in `solveOptimalYCombinations`) over
  `reachableInvMask`, with redundant zero-contribution pruning on greedy
  fallbacks, so partial-coverage cases still return exact optimal
  minimum-cardinality covers while keeping `complete_inventive_cover` strictly
  `false` when gaps remain. `solveD1AnchoredCombinations` evaluates all X/Y
  documents across every library as one unified pool, flags
  `examiner_usable_cardinality` / `mosaic_warning`, treats database as metadata
  only, excludes `0`-inventive-point docs from D1 slots when inventive hits
  exist, groups D1 slots by `(allInvMask, allActiveMask, allEvalMask)`, solves
  minimal supplemental covers over `reachableInvMask & ~d1.allInvMask`, and
  attaches `per_claim_coverage`. Non-inventive features marked
  `requires_search` stay in active gaps, and `evaluateLibraryStop` blocks
  premature early stop on fragmented Y mosaics (`k > 2` rounds 1–3, `k > 3`
  rounds 4–5) or `distant`/`poor` D1 anchors.
- **Blind full-text final arbiter (`pw_arbiter` / `pw_arbiter_coord`,
  `src/arbiter-packs.mjs`, `src/arbiter-handlers.mjs`)**: Physically splits
  orchestrator pack management (`pw_arbiter_coord`) from blind adjudication
  (`pw_arbiter`). `prepare_arbitration_packs` selects candidate `x_verify`
  (capped at 1 slot, excluding cumulatively disqualified X docs) and `y_combo`
  packs (unpacking top `same_coverage_alternative_details` where warranted) with
  neutral `DocA`/`DocB`/`DocC` labels and zero reader summaries/verdicts.
  Two-phase verification runs inside `BEGIN IMMEDIATE`, enforces strict state
  transitions (`PACK_STATE_INVALID`), validates cited `[NNNN]` description
  coordinates (`recheck_required` → zero-spoiler `phase: 2`) and CNIPA
  Three-Step Method fields (incl. strengthened anti-circularity checks on
  `objective_technical_problem`, `distinguishing_features` completeness,
  `qualified_y` vs `qualified_y_with_ck` boundaries, and `CK_ONLY_CLAIM_FORBIDDEN`
  for all qualified verdicts). Winning `residual_ck` entries sync into
  `feature_ck_assessments(stage='post_search')` strictly on settlement
  (`qualified` / `all_disqualified`), clearing stale `[Arbiter-verified` rows
  first; `effective_verdict` reconciles with `winning_verdict`, and
  `all_disqualified === true` reopens `arbiter_exposed_gaps` for a 1-cycle
  rebound search (`preReboundRounds + arbiterReboundRounds`).
- **Round & library completion barriers**: `record_search_round` rejects
  starting round `N+1` with `PREVIOUS_ROUND_INCOMPLETE` while any earlier
  round (`round <= N`, i.e., `round < N+1`) in the same database still has non-completed
  `reader_shards` or `pending`/`running` `reader_batches`. `finish_library`
  (when `stop_reason !== "error"`) rejects with `PREMATURE_LIBRARY_STOP` while
  any incomplete shards, active `reader_batches`, or unexpired reading leases
  (`lease_expires_at > now`) exist for that database; `stop_reason: "error"`
  succeeds with a `warnings` array if any active reader work remains.
- **Closed-loop adaptive stop & two-layer feedback guard**: `get_search_context`
  merges screener shard + reader batch `previous_reader_feedback` (`search_directions`,
  `term_hints_zh`, `term_hints_en`, `suggested_new_class_codes`).
  `get_round_summary` and `PREMATURE_LIBRARY_STOP` errors additionally include
  `untried_levels`, `untried_strategy_groups`, and `recommended_next_pivots`,
  never stop on `allShardsExhausted` alone when 0 usable X/Y docs or uncovered
  gaps remain, auto-extend round limits (`max_rounds` → `hard_max_rounds`,
  default `max_rounds + 4`, i.e., 6 → 10) while 0 usable docs exist, and hard-block premature
  `finish_library` calls with `PREMATURE_LIBRARY_STOP`.
- **Compact cross-library reduction & targeted evidence lookup**:
  `pw_summary(get_case_summary)` defaults to `detail: "compact"`, omitting
  `merged_matrix`, returning `scope_semantics` (`primary_claim_no`,
  `target_claims`, `x_requires_all_target_claims`,
  `independent_x_requires_primary_claim`, `substantive_counts_as_disclosed`,
  `same_coverage_means_bitmask_only`), `unclosed_non_inventive_features`,
  `arbitration`, and arbiter-reconciled `effective_verdict`,
  `d1_combinations` (with compact titles truncated to 240 chars and unprofiled
  `doc_profile` entries omitted in compact mode),
  `dedup_stats.verdict_counts` (`{ X, Y, A }`),
  surrogate-safely truncating `libraries[].notes`, `selected_documents[].title`,
  `disclosed_evidence` cell/disagreement strings (including `equivalence_note`
  and `gap_note` when non-empty), and compact
  `manual_attention.conflicts` disagreement strings to 240 chars (`…` suffix),
  prioritizing conflicts `X` > `Y` > `A`, capping `manual_attention.conflicts`
  and `unavailable_documents` at `max_attention_items` (default 20, max 100) with
  `*_total` counts, and emitting `selected_documents` (all X, independent-X via
  exact `independent_x_doc_keys`, best Y-combination docs, and `d1` /
  `supplemental_docs` entries from the **top 2 ranks** of `d1_combinations`
  plus up to `max_candidate_docs` ranked Y docs, default 5, max 30; lower-rank
  D1-package keys excluded from `selected_documents` are returned in
  `omitted_d1_doc_keys` for on-demand `get_document_evidence` lookup) with empty-string
  fields and disagreement-free `not_disclosed` cells stripped (primary
  `not_disclosed` cells with cross-library `disagreements` are preserved). Pass
  `detail: "full"` to opt back into the complete verbatim `merged_matrix`, or
  call `pw_summary(get_document_evidence)` with up to 20 `doc_keys` (following
  `doc_key_redirects` chains plus `doc_key`, `primary_pn`, and
  `patent_doc_aliases`; returns verbatim cell text; `include_not_disclosed: true`
  also exposes `not_disclosed` features without disagreements). Note that
  `detail: "full"` (`merged_matrix`) preserves raw empty-string optional fields
  verbatim, whereas compact `selected_documents` and `get_document_evidence`
  omit empty or whitespace-only optional strings.

## Tests

```powershell
node --test test/*.test.mjs
```
