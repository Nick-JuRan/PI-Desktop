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
- **Schema v7 (`v0.6.0`)**: Extends Schema v6 with `cases.{filing_date,
  priority_dates_json, publication_date}`,
  `claim_features.parent_claim_nos_json`,
  `patent_documents.irrelevant_databases_json`, and
  `feature_evaluations.quote`, alongside `search_elements.{keyword_units_json,
  search_patterns_json, source_claims_json, priority}`,
  `claim_analyses.{target_claims_json, algorithm_flow, pre_search_ck_json}`,
  `verified_class_codes`, `claim_features.semantic_spec_json`,
  `patent_documents.{owner_batch, unavailable_databases_json,
  field_proximity, problem_alignment, d1_fitness, combination_barriers}`,
  `reader_batches`, `feature_ck_assessments`,
  `feature_evaluations.{disclosure_mode, equivalence_note, gap_note}`, and
  `arbitration_packs` / `arbitration_verdicts` (with indexes
  `idx_arb_packs_case` and `idx_arb_verdicts_case`), with idempotent
  `v1/v2/v3/v4/v5/v6 -> v7` migrations and legacy `unavailable_databases_json` /
  `irrelevant_databases_json` / `parent_claim_nos_json` backfill executed
  inside `BEGIN IMMEDIATE` on open.
- **New v0.6.0 modules**:
  - `src/citation-grounding.mjs` — read-only verifier against the shared
    `fusion-search` `grounding.sqlite` (`fulltext_grounding`) cache.
  - `src/application-parser.mjs` — zero-dependency `.txt`/`.md`/`.xml`/`.html`/`.htm`/`.docx`
    parser (with PKZIP zip-bomb guards), structured date calculation,
    claim-numbering continuity, and anti-truncation guards.
  - `src/claim-graph.mjs` — multi-dependent claim reference parser
    (`parent_claim_nos[]`), verbatim feature coverage gate, branch expansion,
    and active non-`.0` Set-Cover target resolver.
  - `src/search-telemetry.mjs` — `computeKnowledgeUtilization`,
    `computeRoundNovelty`, and AST `diagnoseQueryAdjustment` prescriptions.
- **Declarative JSON configuration (`config/`)**: Centralizes database
  capabilities & aliases (incl. `fullTextPriority`), sharding/stop thresholds
  (incl. `softTruncatedMaxHits`, `truncatedReadMaxPages`,
  `lowNoveltyThreshold`, `minSampleForOverlapWarning`,
  `minExhaustedPageCoverageRatio`), reader lease TTLs (incl.
  `requireExplicitDocProfile`, `highSimValIrrelevantThreshold`,
  `minHighSimIrrelevantReasonLength`), `applicationIngestion`, `claimCharter`,
  `citationGrounding`, query-compiler caps, Set-Cover/D1-profile scoring
  weights (`unknown = 0`), arbitration parameters (incl.
  `reserveExplicitEvidenceSlot`), summary truncation budgets
  (`config/workflow-policy.json`), and linguistic/technical-hyphen lexicons
  (`config/term-lexicon.json`) loaded via deeply frozen accessors in
  `src/config.mjs`.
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
| `pw_application` | `save_application`, `import_application_file`, `get_application`, `list_cases` | `patent-splitter` and readers of claim/spec slices |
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
- **Deterministic application ingestion & date/anti-truncation guards (`src/application-parser.mjs`)**:
  `pw_application(import_application_file)` deterministically parses local
  `.txt`/`.md`/`.xml`/`.html`/`.htm`/`.docx` files (pure Node `zlib` PKZIP
  extraction with zip-bomb cap) to avoid long-spec output truncation.
  Structured `filing_date`, `priority_dates[]`, and `publication_date` compute
  `cutoff_date = min(priority_dates, filing_date)` and reject mismatches
  (`CUTOFF_DATE_MISMATCH`), publication-date leakage
  (`CUTOFF_DATE_IS_PUBLICATION_DATE`), future dates (`FUTURE_CUTOFF_DATE`), and
  unextracted earlier priority dates (`UNEXTRACTED_EARLIER_PRIORITY_DATE`).
  Claim continuity enforces `1..maxNo` unless listed in `cancelled_claims`
  (`NON_CONTIGUOUS_CLAIMS`), and prose truncation markers (`……`, `...`,
  `（略）`) are rejected (`TRUNCATED_APPLICATION_TEXT`) while math sequences
  (`1, 2, ..., n`) stay allowed.
- **Claim coverage gate & multi-dependent claim graph (`src/claim-graph.mjs`)**:
  `save_feature_charter` enforces verbatim full-claim coverage
  (`INCOMPLETE_CLAIM_COVERAGE`, default `>= 90%`, no uncovered run `>= 12` Han
  or `>= 24` Latin chars) and validates `parent_claim_nos[]` against parsed
  claim references (`PARENT_CLAIM_MISMATCH`), auto-upgrading compatible scalar
  `parent_claim_no`. Dependent claims with multiple parents expand every
  dependency branch (`partially_refuted` when only a subset of branches closes,
  never falsely setting `all_target_claims_refuted` /
  `all_target_claims_closed`). `resolveRequiredCoverFeatures` keeps every
  active non-`.0`, non-`certain_ck` feature in Set-Cover regardless of
  `is_inventive_point` (which now acts as a ranking tie-breaker).
- **Cross-plugin citation grounding (`src/citation-grounding.mjs`)**: Both
  `pw_reader_coord(record_evaluation)` and `pw_arbiter(submit_arbitration)`
  accept optional `quote` (<=400 chars) and lazily open `grounding.sqlite`
  (`{ readOnly: true }`) populated by `local.fusion-search >= 0.7.4` to reject
  `FULL_TEXT_NOT_FETCHED` (when sibling docs are cached),
  `PARAGRAPH_NOT_FOUND_IN_DOC`, `CITATION_POINTS_TO_HEADING`,
  `CROSS_DOC_CITATION_MISMATCH` (paragraph, `quote`, or zero-overlap summary
  matching a sibling doc), and `QUOTE_NOT_FOUND_IN_PARAGRAPH`. Gracefully skips
  (`checked: false`) when neither target nor sibling is cached.
- **Tiered cross-library `unavailable` & `irrelevant` rescue + applicant/inventor tracking**:
  Failed full-text attempts are tracked per database in
  `unavailable_databases_json` and irrelevant verdicts in
  `irrelevant_databases_json` (`full_text`: `CNTXT`/`ENTXTC`/`ENTXT` vs
  `abstract_only`: `DWPI`/`VEN`). `DWPI`/`VEN` `unavailable` or `irrelevant`
  never blocks full-text databases from rescuing the document
  (`rescued_from_unavailable: true`, `rescued_from_irrelevant: true` with
  `rescue_reason: "abstract_only_tier"`), while Arbiter Rebound also reopens
  eligible pre-cutoff `irrelevant` docs (`rescue_reason: "arbiter_rebound"`).
  High-`sim_val` (`>= 0.75` normalized from `0..1` or `0..100`) `irrelevant`
  verdicts require a concrete `>= 12`-char non-placeholder reason
  (`INSUFFICIENT_IRRELEVANT_REASON`). `mergeDocClusters` preserves live
  full-text `reading` leases over `abstract_only` `unavailable`/`irrelevant`
  rows and copies `quote` during merges.
- **Database precedence, mandatory explicit `doc_profile`, soft truncation & search telemetry (`v0.6.0`)**:
  `record_evaluation(outcome: "valuable")` requires explicit non-`"unknown"`
  `doc_profile` (`MISSING_DOC_PROFILE` / `INCOMPLETE_DOC_PROFILE`); legacy
  migrated `"unknown"` profiles score `0`. `compareDatabasePrecedence` promotes
  `evaluated_database` and `doc_profile` from `abstract_only` to `full_text`
  and prefers native full-text DBs (`CNTXT` on `CN`, `ENTXT` on non-`CN`
  following `fullTextPriority`). `computeShardPlan` soft-truncates `400..800`
  hits as `dispatch_readers_truncated` (`truncated_top_400: true`, 1 shard
  reading pages `1..10`) and reserves `narrow_query` for `> 800` hits;
  `finish_shard` guards low-coverage `exhausted` scans with `0` reads and empty
  `reason` (`INCOMPLETE_SHARD_SCAN`, emitting `scan_warnings` otherwise).
  `buildAdaptiveFeedback` reports `round_novelty` (`novelty_ratio`,
  `HIGH_OVERLAP_WITH_PRIOR_ROUNDS`), `knowledge_utilization`
  (`unused_elements`, `unused_search_patterns`, `element_coverage_ratio`), and
  AST `query_adjustment_prescriptions` for `0`-hit and `>= 400`-hit rounds.
  In arbitration, cross-DB status/paragraph conflicts feed zero-spoiler Phase-2
  `recheck_prompts`, `reserveExplicitEvidenceSlot` reserves a slot for an
  explicit-rich non-disqualified `same`/`adjacent`-field package when existing
  Y packs are substantive-heavy, and `get_workflow_status` clears
  `stages.ck_reassessment.needed` to `false` once
  `arbitration.status === "qualified"` and
  `winning_verdict.all_target_claims_refuted === true`.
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
- **Audit hardening (`v0.6.1`)**:
  - `resolveBestFullTextPnId` prioritizes `evaluated_database` and skips
    databases recorded in `unavailable_databases_json` when selecting the
    `pn_id` passed to `patent-arbiter`.
  - `get_shard_brief`, `get_reader_batch`, `record_evaluation`, and
    `finish_reader_batch` compute unified effective gaps (accounting for
    disqualified X docs, `requires_search`, and `arbiter_exposed_gaps`), while
    `get_reader_batch` aligns with `irrelevant` rescue parity.
  - Rebound early-stop prevention (`evaluateLibraryStop`) requires
    post-disqualification new X/Y prior art before permitting a rebound library
    to stop early.
  - Phase-1 arbitration verification checks omitted `(doc_key, feature_id)`
    pairs and expands `[NNNN]-[NNNN]` paragraph ranges during blind recheck
    matching; `isCircularProblemSnippet` honors `antiCircularitySnippetLength`
    on CJK text; and `get_arbitration_brief` includes `parent_claim_nos` on
    `target_features` plus `pre_search_certain_ck` (`[{ feature_id, rationale }]`).
  - `src/application-parser.mjs` allows CJK sequence ellipses (`……`),
    recognizes official `【...】`/`一、`/`[0001]` headers and explicit claim
    headers, and supports nested claim sub-lists.
  - `get_case_summary` demotes disqualified X documents and reconciles active
    gaps consistently across `x_documents`, `independent_x_documents`,
    `d1_combinations`, and gap arrays; `get_workflow_status` reports
    `stages.charter.pre_search_ck_pending`; and `get_search_context` exposes
    sanitized `abstract`, `technical_problem`, `inventive_concept`, `key_means`,
    `technical_effect`, and `effect_improvements`.
  - Regression coverage lives in `test/audit-hardening-v061.test.mjs`.

## Tests

```powershell
node --test test/*.test.mjs
```
