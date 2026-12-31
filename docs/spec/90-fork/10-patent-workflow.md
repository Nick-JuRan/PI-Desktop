# 90-10. Patent workflow SQLite engine

Fork feature. `Extensions/patent-workflow` (`local.patent-workflow`) is a
fork-owned, zero-dependency plugin loaded through the regular plugin mechanism;
it hooks no upstream file. It replaces shared Markdown tables, logs, and Unicode
trees across the `patent-analyse`, `patent-presearch`, and
`patent-search-workflow` skills with a plugin-managed SQLite database
(`node:sqlite` `DatabaseSync` in WAL mode).

## 1. Scope

- Stores workflow state in the plugin's private data directory
  (`<pluginDataPath>/workspaces/<sha256-16>/workflow.sqlite` keyed by the
  normalized workspace path, case-insensitive on Windows, with
  `meta.workspace_path` recorded for discoverability;
  `<pluginDataPath>/workflow.sqlite` when no workspace is open; standalone
  fallback `<workspacePath>/.patent-workflow/workflow.sqlite` only when
  `dataPath` is absent), writing zero files into user workspaces. This workflow
  DB is strictly isolated from Rust `host-core`'s PI-Desktop application SQLite.
- Schema v7 (`v0.6.0`) stores structured application metadata (including
  `filing_date`, `priority_dates_json`, `publication_date`), claims,
  description sections, claim-group analyses (`target_claims_json`,
  `algorithm_flow`, `pre_search_ck_json`), search elements (including
  `keyword_units_json`, `search_patterns_json`, `source_claims_json`,
  `priority`), IPC/CPC classification paths, `verified_class_codes`, keywords,
  frozen claim features (including `parent_claim_nos_json` multi-dependent
  graph and optional open-ended `semantic_spec_json`
  anchors with `meaning_and_role`, `essential_elements`, and
  `non_essential_variations`), two-stage PHOSITA common-knowledge assessments
  (`feature_ck_assessments`), semantic baselines, search rounds, Option B
  tuned reader shards (`MAX_SHARDS = 2`, `TARGET_PAGES_PER_SHARD = 10`:
  `1–200` hits → 1 shard, `201–399` hits → 2 shards, `400–800` soft-truncated
  hits → `dispatch_readers_truncated` with 1 shard pages `1..10`, `> 800` →
  `narrow_query`), bounded `reader_batches`
  (`MAX_DOCS_PER_READER = 3`, `R<round>-S<shard>-B<n>` IDs such as `R1-S1-B1`
  preserving per-library `pn_id`), patent documents (including `owner_batch`,
  `irrelevant_databases_json`, `unavailable_databases_json`, `field_proximity`,
  `problem_alignment`, `d1_fitness`, and `combination_barriers`), alias
  clusters, library hits, per-feature evaluations (including orthogonal
  `disclosure_mode`, `quote`, `equivalence_note`, and `gap_note`), and blind
  arbitration tables (`arbitration_packs`, `arbitration_verdicts`), with
  idempotent transactional `v1/v2/v3/v4/v5/v6 -> v7` migrations and legacy
  `unavailable_databases_json` / `irrelevant_databases_json` /
  `parent_claim_nos_json` backfill on open. Declarative policies and lexicons
  live in `config/workflow-policy.json` and `config/term-lexicon.json` (loaded
  and deep-frozen by `src/config.mjs`, with `unknown = 0` profile scores).
- Runs all writes inside `BEGIN IMMEDIATE` transactions with WAL mode,
  `busy_timeout = 10000`, `foreign_keys = ON`, and bounded busy retries.
- Declares only `["agent.tool.register"]` permission (no network or filesystem
  scope required).
- Moves deterministic checks and computation out of LLM prompts: cross-element
  leaf classification dedup, unit-grouped dual-track keyword & term-hygiene
  validation (`Intl.Segmenter`,
  `en_patterns`/`zh_patterns`/`compounds`, Chinese wildcard handling ahead of
  segmentation, non-exemptable generic compound suffixes including `-cost`,
  broadened technical English hyphen tokens, subsumption/co-occurrence guards),
  structured Boolean query compilation & craft engine (`compile_query`,
  `src/query-craft.mjs`, strategy/provenance/restatement/OR-hygiene gates,
  `TI`/`AB`/`CLMS` field scopes (`DWPI`/`VEN` forbid `CLMS`; `/TX` is
  removed and rejected across all databases with `DATABASE_FIELD_MISMATCH`), `NOTS`/`NOTP`/`NOTF` binary phrases and
  `text_blocks[].exclude_within`, `kind: "compound"` tri-form expansion,
  Chinese-DB uppercase/numeric technical acronym wildcards, ASCII wildcard
  subsumption auto-pruning with `AUTO_PRUNED_WILDCARD_SUBSUMPTION` while
  keeping Chinese substring subsumption hard-blocked, and `craft_suggestions`
  coaching), verbatim feature charter and open-ended
  `semantic_spec` validation, `[NNNN]` description-only citation and
  substantive-disclosure policy checks (`src/disclosure-policy.mjs`: orthogonal
  `explicit` / `substantive` / `direct_substitution` modes, required
  `equivalence_note` on `substantive`, citation-free `gap_note` on
  `not_disclosed`), automatic `X`/`Y`/`A` verdict derivation,
  shard math, exact dominance-pruned BigInt-bitmask Set-Cover Y-combination
  solving (`pruneDominatedGroups` with `{ checkExplicit: true, checkProfile: true }`,
  `MAX_EXACT_K = 5`, `MAX_EXACT_GROUPS = 40`, locally sorted for sound upper
  bounds, stream-capped results, and redundant zero-contribution pruning on
  greedy fallback, solving over `reachableInvMask` so partial-coverage cases
  still return exact optimal covers while keeping `complete_inventive_cover`
  strictly `false` when gaps remain), unified cross-library D1-anchored global
  synthesis (`solveD1AnchoredCombinations`, `d1_combinations`,
  `max_d1_candidates` default 5 / range 1–10, treating database strictly as
  metadata, ranking candidates by examiner `doc_profile` suitability before
  claim/primary/inventive coverage, `totalEvalCount` including `pre_search_ck`,
  and `explicit_count`, grouping D1 slots by `(allInvMask, allActiveMask,
  allEvalMask)`, guarding cross-library primary-DB cells with `STATUS_POLICY`
  default mode on legacy empty `disclosure_mode`, excluding `0`-inventive-point
  docs from D1 slots when inventive hits exist, flagging
  `examiner_usable_cardinality` and `mosaic_warning`, pairing each D1 with
  minimal supplemental covers over `reachableInvMask & ~d1.allInvMask`,
  emitting bitmask-only `same_coverage_alternatives` /
  `same_coverage_alternatives_total` / `same_coverage_alternative_details`
  (top 3 with metadata — never claiming invention equivalence), and per-claim
  coverage tables where `disclosed_features` holds active features while
  `disclosed_total_features`, `explicit_count`, `substantive_count`, and
  `per_claim_coverage[].docs_used[].features` cover all `evaluationFeatures`),
  unified active gap tracking (retaining `requires_search` non-inventive
  features in `independent_gaps` / `dependent_gaps` and
  `unclosed_non_inventive_features`), closed-loop adaptive stop & two-layer
  screener/reader feedback evaluation (no early stop on `allShardsExhausted`
  alone, anti-mosaic blocking on `k > 2` in rounds 1–3 or `k > 3` in rounds
  4–5 and `distant`/`poor` D1 anchors, `/PA`/`/IN` self-collision tracking
  pivot when `xDocsCount === 0`, automatic round extension from `max_rounds` 6
  to `hard_max_rounds` 10 when 0 usable X/Y docs exist,
  `PREMATURE_LIBRARY_STOP` guard on `finish_library` that also rejects
  stopping while `reader_batches` are `pending`/`running` or live reading leases
  remain active and returns `warnings` on `stop_reason: "error"`, strict
  `PREVIOUS_ROUND_INCOMPLETE` barrier on `record_search_round` preventing
  overlapping rounds while earlier shards or batches are unfinished), and
  cross-library Map-Reduce summary reduction (retiring the Step 4c merge
  subagent).
- Claim-group joint retrieval and two-stage PHOSITA common-knowledge (CK)
  assessment: `pw_analysis(save_analysis)` accepts `target_claims` (defaulting
  to `[claim_no]` for backward compatibility), `algorithm_flow`, and strict
  `pre_search_ck` hints (`{ claim_no?, feature_hint, rationale }`). Stage-1
  `save_feature_ck_assessments(stage: "pre_search", verdict: "certain_ck")`
  excludes 100%-certain CK from active gaps and `X` blocking while keeping
  optional bonus citations during one-pass evaluation of all `target_claims`.
  Stage-2 `save_feature_ck_assessments(stage: "post_search")` records
  `ck_refutable` or `requires_search` with a required `technical_problem`.
  `pw_summary(get_case_summary)` reports `scope_semantics`
  (`primary_claim_no`, `target_claims`, `x_requires_all_target_claims`,
  `independent_x_requires_primary_claim`, `substantive_counts_as_disclosed`,
  `same_coverage_means_bitmask_only`),
  `d1_combinations` (single unified cross-library pool), strict literature
  fields (`x_documents`, `independent_x_documents`, `y_combinations`,
  `independent_gaps`, `dependent_gaps`, `unclosed_non_inventive_features`),
  `arbitration` (pack/verdict summary from `pw_arbiter_coord`), and CK/effective fields
  (`common_knowledge`: `pre_search_certain_ck`, `post_search_reassessments`,
  `needs_ck_reassessment`, `unassessed_gaps`, `requires_search_features`;
  `effective_verdict`: `all_target_claims_refuted`,
  `remaining_unclosed_features`, `per_claim_verdicts` with
  `refuted_by_literature` / `refuted_with_ck` / `not_refuted`). To avoid
  flooding orchestrator context, `get_case_summary` defaults to
  `detail: "compact"` (omitting `merged_matrix` in favor of `selected_documents`
  containing only disclosed evidence for mandatory X, independent-X,
  `y_combinations`, and `d1` / `supplemental_docs` entries from the **top 2
  ranks** of `d1_combinations` docs (matched by exact `doc_key`, including
  `independent_x_doc_keys`; omitted lower-rank D1-package keys appear in
  `omitted_d1_doc_keys` for on-demand `get_document_evidence` lookup) plus up
  to `max_candidate_docs` ranked supplemental Y docs, surrogate-safe 240-char
  truncation on notes/titles/disclosed-cell
  summaries/equivalence_note/gap_note/conflict disagreements and
  `d1_combinations` titles, `X > Y > A`
  conflict ordering (keeping `evalSignature` on `(status, sorted paragraphs)`
  so `explicit` vs `substantive` agreement never triggers spurious conflicts),
  `dedup_stats.verdict_counts`, and capped `manual_attention` lists with
  `*_total` counts); `detail: "full"` preserves the complete verbatim matrix,
  and `get_document_evidence` loads specific documents verbatim on demand by
  `doc_key`, `doc_key_redirects`, `primary_pn`, or alias (retaining
  `not_disclosed` primary cells that carry cross-library disagreements).
- In v0.6.0, four new modules harden accuracy, recall, and observability:
  (1) `src/application-parser.mjs` powers
  `pw_application(import_application_file)` (`.txt`/`.md`/`.xml`/`.html`/`.htm`/`.docx`
  with zip-bomb protection), computes `cutoff_date = min(priority_dates,
  filing_date)` (`CUTOFF_DATE_MISMATCH`, `CUTOFF_DATE_IS_PUBLICATION_DATE`,
  `FUTURE_CUTOFF_DATE`, `UNEXTRACTED_EARLIER_PRIORITY_DATE`), enforces
  contiguous claims with `cancelled_claims` (`NON_CONTIGUOUS_CLAIMS`), and
  blocks dropped-prose truncation markers (`TRUNCATED_APPLICATION_TEXT`,
  allowing math sequences like `1, 2, ..., n`);
  (2) `src/claim-graph.mjs` enforces full-claim charter coverage
  (`INCOMPLETE_CLAIM_COVERAGE`), validates multi-dependent `parent_claim_nos[]`
  (`PARENT_CLAIM_MISMATCH`) with per-branch verdicts (`partially_refuted` vs
  full refutation), and keeps all active non-`.0` non-`certain_ck` features in
  Set-Cover regardless of `is_inventive_point`;
  (3) `src/citation-grounding.mjs` validates `[NNNN]` citations, heading-only
  citations, optional `quote` (<=400 chars), unfetched sibling targets, and
  cross-document transpositions against `local.fusion-search >= 0.7.4`
  `grounding.sqlite` on both `record_evaluation` and `submit_arbitration`;
  (4) `src/search-telemetry.mjs` computes `round_novelty` (`novelty_ratio`,
  `HIGH_OVERLAP_WITH_PRIOR_ROUNDS`), `knowledge_utilization`
  (`unused_elements`, `unused_search_patterns`, `element_coverage_ratio`), and
  AST `query_adjustment_prescriptions` (`0`-hit and `>=400`-hit rounds),
  paired with `400..800` soft truncation (`dispatch_readers_truncated`) and
  `INCOMPLETE_SHARD_SCAN` guards on `finish_shard`.
  `record_evaluation(outcome: "valuable")` additionally requires explicit
  non-`"unknown"` `doc_profile` (`MISSING_DOC_PROFILE` /
  `INCOMPLETE_DOC_PROFILE`), high-`sim_val` (`>= 0.75` or `>= 75`) `irrelevant`
  verdicts require a concrete `>= 12`-char reason
  (`INSUFFICIENT_IRRELEVANT_REASON`), `compareDatabasePrecedence` promotes
  full-text native DB evaluations over abstract-only rows, cross-DB conflicts
  feed zero-spoiler Phase-2 `recheck_prompts`, `reserveExplicitEvidenceSlot`
  diversifies arbitration packs when Y packs are substantive-heavy, and
  `get_workflow_status` clears `stages.ck_reassessment.needed` to `false` once
  `arbitration.status === "qualified"` and
  `winning_verdict.all_target_claims_refuted === true`.
- In v0.6.1, audit hardening fixes close end-to-end edge cases across parsing,
  reader/search coordination, summaries, and blind arbitration (covered by
  `Extensions/patent-workflow/test/audit-hardening-v061.test.mjs`):
  `resolveBestFullTextPnId` prioritizes `evaluated_database` and skips
  databases in `unavailable_databases_json`; `get_shard_brief`,
  `get_reader_batch`, `record_evaluation`, and `finish_reader_batch` compute
  unified effective gaps (accounting for disqualified X docs,
  `requires_search`, and `arbiter_exposed_gaps`) while `get_reader_batch`
  matches `irrelevant` rescue parity; rebound libraries cannot early-stop
  without post-disqualification new X/Y prior art; Phase-1 arbitration checks
  omitted `(doc_key, feature_id)` pairs and expands `[NNNN]-[NNNN]` paragraph
  ranges during blind recheck matching, `isCircularProblemSnippet` honors
  `antiCircularitySnippetLength` for CJK text, and `get_arbitration_brief`
  exposes `parent_claim_nos` on `target_features` plus `pre_search_certain_ck`
  (`[{ feature_id, rationale }]`); `src/application-parser.mjs` preserves CJK
  sequence ellipses (`……`), recognizes official `【...】`/`一、`/`[0001]`
  section headers and explicit claim headers, and supports nested claim
  sub-lists; `get_case_summary` consistently demotes disqualified X documents
  and reconciles active gaps across all summary surfaces;
  `get_workflow_status` reports `stages.charter.pre_search_ck_pending`; and
  `get_search_context` exposes sanitized `abstract`, `technical_problem`,
  `inventive_concept`, `key_means`, `technical_effect`, and
  `effect_improvements`.
- Prevents duplicate full-text reading across libraries and patent families via
  canonical alias matching (`pn`, `pn_stem`, normalized `anId` including CN
  check-digit normalization), Union-Find cluster merging on multi-member rows,
  atomic TTL leases with bounded `<=3`-doc `reader_batches` isolation
  (`patent-searcher` → `patent-screener` → concurrent `patent-reader`), and
  tiered cross-library `unavailable` / `irrelevant` rescue
  (`unavailable_databases_json` and `irrelevant_databases_json`: `full_text` vs
  `abstract_only` so `DWPI`/`VEN` never block full-text databases,
  `rescued_from_irrelevant` supports `abstract_only_tier` and `arbiter_rebound`,
  and `mergeDocClusters` preserves a live full-text `reading` lease over
  `abstract_only` `unavailable`/`irrelevant` rows).
- Blind full-text final arbitration (`pw_arbiter` / `pw_arbiter_coord`,
  `patent-arbiter`): physically separates blind adjudication (`pw_arbiter`)
  from orchestrator pack management (`pw_arbiter_coord`); neutral
  `DocA`/`DocB`/`DocC` packs isolated from reader summaries/verdicts, two-phase
  zero-spoiler `[NNNN]` paragraph coordinate verification (`recheck_required` →
  `phase: 2`) with strict transactional state transitions (`PACK_STATE_INVALID`),
  CNIPA Three-Step Method validation (including strengthened anti-circularity
  checks on `objective_technical_problem`, `distinguishing_features`
  completeness, and `qualified_y` vs `qualified_y_with_ck` rules), settlement-only
  winning `residual_ck` sync into `feature_ck_assessments(stage='post_search')`
  (clearing stale `[Arbiter-verified` rows), `effective_verdict` reconciliation,
  and 1-cycle rebound gap reopening on `all_disqualified`.

## 2. Tools

| Tool | Actions | Purpose |
| --- | --- | --- |
| `pw_application` | `save_application`, `import_application_file`, `get_application`, `list_cases` | Structured application import/persistence and bounded reads |
| `pw_analysis` | `save_analysis`, `get_analysis`, `save_classifications`, `save_keywords`, `save_feature_ck_assessments` | Claim-group understanding, algorithm flow, classifications, keywords, and two-stage CK assessments |
| `pw_charter` | `save_feature_charter`, `get_feature_charter` | Frozen `x.n` feature charter with verbatim checks and open-ended `semantic_spec` anchors |
| `pw_search_coord` | `save_baseline`, `get_baseline`, `get_search_context`, `compile_query`, `record_search_round`, `get_round_summary`, `finish_library` | Search-round state, query compilation & quality gate, shard math, Set Cover, stop decisions |
| `pw_reader_coord` | `get_shard_brief`, `claim_documents`, `get_reader_batch`, `record_evaluation`, `finish_reader_batch`, `finish_shard` | Atomic claiming, family dedup, balanced `<=3`-doc batching, `application_context` + `semantic_spec` injection, validated substantive evaluations, batch/shard lease cleanup |
| `pw_summary` | `get_case_summary`, `get_workflow_status`, `get_document_evidence` | Cross-library compact/full reduction, `d1_combinations`, `scope_semantics`, `omitted_d1_doc_keys`, `arbitration`, on-demand document evidence, `common_knowledge`, `effective_verdict`, and stage status |
| `pw_arbiter` | `get_arbitration_brief`, `submit_arbitration` | Blind arbiter ONLY: neutral-label zero-spoiler briefs, two-phase `[NNNN]` verification, and CNIPA Three-Step Method validation |
| `pw_arbiter_coord` | `prepare_arbitration_packs`, `get_arbitration_summary` | Orchestrator ONLY: pack preparation, settlement sync, `effective_verdict` summary, and rebound signals |

## 3. E2E scenarios

#### E2E-PLUGIN-patent-workflow-parallel-dedup-and-reduction

- **Preconditions**: `local.patent-workflow` v0.5.0 is loaded in the plugin
  runtime; Node 22+ or Electron 43+ provides `node:sqlite` (`DatabaseSync`).
- **Steps**: 1) Save an application, analysis, deduplicated IPC/CPC
  classifications, unit-grouped keywords, and frozen feature charter. 2) Save
  a semantic baseline, compile and validate structured queries via
  `compile_query`, and record parallel search rounds across multiple databases.
  3) Have multiple shards concurrently claim overlapping publications, kind-code
  variants (`A` vs `B`), CN check-digit variants, and multi-member family rows,
  receiving balanced `<=3`-doc `reader_batches` (`docs_json` keeping per-library
  `pn_id`). 4) Execute Layer-3 `get_reader_batch` / `record_evaluation(..., batch_id)` /
  `finish_reader_batch` across sibling batches concurrently (verifying
  `BATCH_DOC_NOT_ASSIGNED`, `BATCH_ID_REQUIRED`, `BATCH_CLOSED`, sibling
  `LEASE_LOST`, and cross-batch merge lease hand-off), plus `irrelevant`,
  `unavailable`, and `valuable` `[NNNN]` evaluations. 5) Finish shards
  (including orphan-lease cleanup and two-layer screener+reader feedback merge)
  and call `pw_summary(get_case_summary)`.
- **Expected**: Zero files are created inside the workspace directory (data
  lives under `<pluginDataPath>/workspaces/<sha256-16>/workflow.sqlite` with
  `meta.workspace_path`). Exactly one shard/batch receives `CLAIMED` per
  document family; others receive `SKIP_LOCKED`, `SKIP_IRRELEVANT`,
  `SKIP_UNAVAILABLE`, or `SKIP_EVALUATED`. Unevaluated leases are handed off to
  open merged siblings or released on `finish_reader_batch` / `finish_shard`.
  `X`/`Y`/`A` verdicts, two-layer `adaptive_feedback`, and optimal cross-library
  Y combinations are computed deterministically, and cross-library disagreements
  are preserved under `manual_attention.conflicts`.
- **Specs linked**: this page; `01-subagent-depth.md`; `03-fusion-search.md`;
  `Extensions/patent-workflow/README.md`
- **Acceptance**: Zero shared-Markdown races, zero cross-library duplicate
  full-text claims, deterministic validation and reduction
- **Status**: Covered by `Extensions/patent-workflow/test/*.test.mjs`
  (including multi-process WAL contention and real `PluginRuntime` host test)

#### E2E-PLUGIN-patent-workflow-claim-group-and-ck

- **Preconditions**: `local.patent-workflow` v0.5.0 is loaded with Schema v6.
- **Steps**: 1) Save a multi-claim application and `save_analysis` with
  `target_claims: [1, 2, 3]`, `algorithm_flow`, `core` +
  `dependent_substantive` elements, and `pre_search_ck`. 2) Save charter and
  bind Stage-1 `certain_ck` via `save_feature_ck_assessments(stage: "pre_search")`.
  3) Claim a candidate into `R1-S1-B1`, fetch `get_reader_batch` with omitted
  `round`/`shard_index`, and evaluate all `[1..3]` features in one pass (with
  omitted `outcome` inferred as `"valuable"`). 4) Verify `independent_gaps`,
  `dependent_gaps`, Option B sharding (`1–200` → 1 shard, `201–399` → 2 shards),
  and `PREMATURE_LIBRARY_STOP` (6→10 adaptive extension when 0 X/Y docs exist).
  5) Persist Stage-2 `post_search` CK assessments (`requires_search` /
  `ck_refutable` with `technical_problem`) and call `pw_summary(get_case_summary)`.
- **Expected**: Stage-1 `certain_ck` is excluded from `missing_features` and `X`
  blocking; `independent_x_documents` detects claim-1 coverage while
  `dependent_gaps` triggers pivot guidance; `needs_ck_reassessment` flips from
  `true` to `false` once gaps are assessed; `effective_verdict` reports
  per-claim `refuted_by_literature`, `refuted_with_ck`, or `not_refuted`
  without allowing 0-literature claims to be refuted solely by CK.
- **Specs linked**: this page; `Extensions/patent-workflow/README.md`
- **Acceptance**: Single-pass claim-group evaluation, honest strict vs effective
  CK verdicts, and adaptive 6→10 search extension
- **Status**: Covered by `claim-group-and-ck.test.mjs`,
  `set-cover-and-sharding.test.mjs`, `review-round2-regressions.test.mjs`,
  and `summary-compact-and-barriers.test.mjs`

#### E2E-PLUGIN-patent-workflow-substantive-disclosure

- **Preconditions**: `local.patent-workflow` v0.5.0 is loaded with Schema v6.
- **Steps**: 1) Save application, analysis, and feature charter attaching
  open-ended `semantic_spec` (`meaning_and_role`, `essential_elements`,
  `non_essential_variations`). 2) Inspect `get_shard_brief` and
  `get_reader_batch` for injected `application_context` and `semantic_spec`
  while verifying `patent-reader` stays isolated from `pw_application`. 3)
  Record `substantive` equivalence (with required `equivalence_note`),
  `direct_substitution`, and `not_disclosed` partial-disclosure rows (with
  citation-free `gap_note`), plus cross-library `explicit` vs `substantive`
  agreement and family-cluster merge. 4) Query compact/full summaries and
  `get_document_evidence(..., include_not_disclosed: true)`.
- **Expected**: `substantive` requires `equivalence_note` (auto-inferred when
  supplied without `disclosure_mode`); `not_disclosed` forbids citations inside
  `gap_note`; `explicit` vs `substantive` agreement at the same paragraphs
  creates zero false conflicts; family merges preserve `disclosure_mode`,
  `equivalence_note`, and `gap_note`; legacy v4 DBs migrate idempotently to v5
  and degrade gracefully when `semantic_spec_json` is `'{}'`.
- **Specs linked**: this page; `Extensions/patent-workflow/README.md`
- **Acceptance**: Zero literalism false-negatives on equivalent schemes, zero
  partial-disclosure leakage, lossless v4→v5 upgrade and family merge
- **Status**: Covered by `disclosure-policy.test.mjs` and
  `prompts-contract.test.mjs`

#### E2E-PLUGIN-patent-workflow-d1-global-synthesis

- **Preconditions**: `local.patent-workflow` v0.5.0 is loaded with Schema v6.
- **Steps**: 1) Persist a multi-claim case across five databases with active
  inventive points, `pre_search_ck` disclosures, partial literature coverage
  (e.g., 11/12 inventive points covered), 50+ filler Y documents, and a
  single-feature post-search CK gap. 2) Call `pw_summary(get_case_summary)`
  before and after Stage-2 `post_search` CK reassessment (`ck_refutable`), plus
  check single-doc `X` fast-track, legacy single-claim `[1]`, zero
  `independent_x_documents`, and `max_d1_candidates` clamping.
- **Expected**: `solveOptimalYCombinations` returns exact optimal
  minimum-cardinality covers over `reachableInvMask` after lossless dominance
  pruning (`complete_inventive_cover: false` while any inventive point stays
  unreachable). `d1_combinations` treats database purely as metadata, surfaces
  distinct D1 anchors ranked with `totalEvalCount` (including `pre_search_ck`)
  and `explicit_count`, pairs each D1 with the minimal supplemental `[D2, D3…]`
  ordered by net contribution plus `same_coverage_alternatives`,
  `same_coverage_alternatives_total`, and `same_coverage_alternative_details`,
  flips `all_target_claims_closed` from `false`
  to `true` after `ck_refutable` reassessment (never refuting a 0-literature
  claim by CK alone), populates `scope_semantics`, forces top-2 `d1_combinations`
  package keys into compact `selected_documents`, and lists omitted lower-rank
  keys in `omitted_d1_doc_keys`.
- **Specs linked**: this page; `Extensions/patent-workflow/README.md`
- **Acceptance**: Exact partial-cover Set Cover, unified cross-library D1
  synthesis, single-package report alignment, and backward-compatible schema
- **Status**: Covered by `d1-global-synthesis.test.mjs`,
  `set-cover-and-sharding.test.mjs`, `summary-compact-and-barriers.test.mjs`,
  and `prompts-contract.test.mjs`

#### E2E-PLUGIN-patent-workflow-blind-arbitration-and-query-craft

- **Preconditions**: `local.patent-workflow` v0.5.0 (Schema v6) and
  `local.fusion-search` v0.7.3 are loaded with `config/*.json` policies.
- **Steps**: 1) Migrate a legacy v5 SQLite DB to v6 and verify
  `unavailable_databases_json` backfill. 2) Save dual-track keywords
  (`en_patterns`, `zh_patterns`, `compounds`), compile queries with Chinese
  wildcards, CN-DB uppercase/numeric technical acronym wildcards,
  `kind: "compound"`, `NOTS`/`NOTP`/`NOTF`, `exclude_within`, `/TI`/`/AB`/`/CLMS`
  field scopes (`/TX` rejected across all databases), and ASCII wildcard subsumption auto-pruning, and cross-check
  every compiled query with `lintBooleanQuery`. 3) Mark a candidate
  `unavailable` in `DWPI` and rescue it in `CNTXT` (`rescued_from_unavailable:
  true`). 4) Score identical-bitmask candidates with differing `doc_profile`
  values (`distant`/`poor` vs `same`/`strong`) and verify anti-mosaic stop
  gates and `same_coverage_alternative_details`. 5) Run
  `prepare_arbitration_packs` → `get_arbitration_brief` → Phase-1
  `submit_arbitration` (`recheck_required`) → Phase-2 `submit_arbitration`
  across `x_verify` and `y_combo` packs, including `all_disqualified` rebound
  gap reopening and `effective_verdict` reconciliation.
- **Expected**: Legacy v5 DB migrates idempotently to v6; compiled queries pass
  `lintBooleanQuery` cleanly while ordinary English words in CN DBs and
  Chinese substring subsumption stay rejected; `CNTXT` rescues `DWPI`-only
  `unavailable` docs; `same`/`strong` beats `distant`/`poor` regardless of
  ASCII `doc_key`; `patent-arbiter` stays strictly isolated from reader
  summaries/verdicts, catches missed paragraph coordinates in Phase 2, rejects
  circular `objective_technical_problem` definitions, and reopens
  `arbiter_exposed_gaps` on `all_disqualified`.
- **Specs linked**: this page; `03-fusion-search.md`;
  `Extensions/patent-workflow/README.md`; `Extensions/fusion-search/README.md`
- **Acceptance**: Zero fake equivalence labels, high-craft compiler↔linter
  parity, tiered rescue, and strictly blind Three-Step Method final arbitration
- **Status**: Covered by `arbiter-and-profile.test.mjs`,
  `query-craft-and-patterns.test.mjs`, `prompts-contract.test.mjs`, and
  `Extensions/fusion-search/test/query-linter.test.mjs`

#### E2E-PLUGIN-patent-workflow-accuracy-grounding-and-recall

- **Preconditions**: `local.patent-workflow` v0.6.0 (Schema v7) and
  `local.fusion-search` v0.7.4 (`grounding-cache.mjs`) are loaded.
- **Steps**: 1) Import `.txt`/`.md`/`.xml`/`.docx` applications via
  `import_application_file`, verifying structured date calculation,
  `cancelled_claims` continuity, and anti-truncation rejection. 2) Save a
  multi-dependent claim charter verifying `INCOMPLETE_CLAIM_COVERAGE`,
  `parent_claim_nos[]`, `partially_refuted` branches, and active non-`.0`
  Set-Cover inclusion. 3) Populate `grounding.sqlite` via `fusion_full_text`
  and exercise `record_evaluation` / `submit_arbitration` citation grounding
  (missing `[0999]`, heading `[0001]`, `quote` match/mismatch, cross-doc
  transposition, `FULL_TEXT_NOT_FETCHED`), mandatory explicit `doc_profile`,
  `compareDatabasePrecedence`, and `INSUFFICIENT_IRRELEVANT_REASON`. 4) Run
  `400..800` soft truncation (`dispatch_readers_truncated`),
  `INCOMPLETE_SHARD_SCAN`, tiered `irrelevant` rescue
  (`abstract_only_tier` / `arbiter_rebound`), `round_novelty` /
  `knowledge_utilization` / `query_adjustment_prescriptions`, cross-DB
  `recheck_prompts`, `reserveExplicitEvidenceSlot`, and `ck_reassessment.needed`
  clearing on qualified arbitration.
- **Expected**: Every hallucinated/transposed citation, missing profile,
  truncated spec, omitted limitation, and unreasoned high-`sim_val` skip is
  hard-rejected; soft-truncated rounds and tiered `irrelevant` rescues preserve
  recall; telemetry guides next-round pivots; qualified winning arbitration
  clears `stages.ck_reassessment.needed`.
- **Specs linked**: this page; `03-fusion-search.md`;
  `Extensions/patent-workflow/README.md`; `Extensions/fusion-search/README.md`
- **Acceptance**: End-to-end citation grounding, deterministic application/graph
  validation, recall rescue, telemetry, and arbitration diversity
- **Status**: Covered by `accuracy-grounding-and-recall.test.mjs`,
  `audit-hardening-v061.test.mjs`, `host-runtime.test.mjs`,
  `prompts-contract.test.mjs`, and
  `Extensions/fusion-search/test/grounding-cache.test.mjs`
