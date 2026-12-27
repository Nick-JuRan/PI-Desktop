# 90-10. 专利工作流 SQLite 引擎

> **翻译说明：** 本页是与 [英文源规格](/spec/90-fork/10-patent-workflow) 一一对应的翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

fork 功能。`Extensions/patent-workflow`（`local.patent-workflow`）是通过常规插件机制加载的 fork 自有零依赖插件，不钩入任何 upstream 文件。它用插件托管的 SQLite 数据库（`node:sqlite` `DatabaseSync`，WAL 模式）取代 `patent-analyse`、`patent-presearch` 与 `patent-search-workflow` 中的共享 Markdown 表格、日志与字符树。

## 1. 范围

- 将工作流状态存储在插件私有数据目录（`<pluginDataPath>/workspaces/<sha256-16>/workflow.sqlite`，按规范化工作区路径哈希隔离，Windows 下大小写不敏感并在 `meta.workspace_path` 记录原路径；无活动工作区时为 `<pluginDataPath>/workflow.sqlite`；仅当缺少 `dataPath` 的独立运行场景下退回 `<workspacePath>/.patent-workflow/workflow.sqlite`），不向用户工作区写入任何文件。该工作流数据库与 Rust `host-core` 托管的 PI-Desktop 应用 SQLite 严格隔离。
- Schema v6（`v0.5.0`）存储结构化的申请元数据、权利要求、说明书分段、权利要求组理解发明（`target_claims_json`、`algorithm_flow`、`pre_search_ck_json`）、检索要素（含 `keyword_units_json`、`search_patterns_json`、`source_claims_json`、`priority`）、IPC/CPC 分类路径、`verified_class_codes`、关键词、冻结特征基准（含可选开放式 `semantic_spec_json` 语义锚点：`meaning_and_role`、`essential_elements`、`non_essential_variations`）、两级本领域技术人员公知常识评估（`feature_ck_assessments`）、语义基准、检索轮次、Option B 调优后的阅读切片（`MAX_SHARDS = 2`、`TARGET_PAGES_PER_SHARD = 10`：`1–200` 命中 → 1 片，`201–399` 命中 → 2 片）、有界 `reader_batches`（`MAX_DOCS_PER_READER = 3`，`R<round>-S<shard>-B<n>` 编号如 `R1-S1-B1`，并保留各库原始 `pn_id`）、对比文件（含 `owner_batch`、`unavailable_databases_json`、`field_proximity`、`problem_alignment`、`d1_fitness` 与 `combination_barriers`）、同族别名簇、库命中记录、逐特征评价（含正交 `disclosure_mode`、`equivalence_note` 与 `gap_note`）以及盲审裁决表（`arbitration_packs`、`arbitration_verdicts`），并在打开时以事务方式执行幂等的 `v1/v2/v3/v4/v5 -> v6` 迁移与存量 `unavailable_databases_json` 回填。声明式策略与词典存放在 `config/workflow-policy.json` 与 `config/term-lexicon.json`（由 `src/config.mjs` 加载并深度冻结）。
- 所有写入均在开启 WAL 模式、`busy_timeout = 10000`、`foreign_keys = ON` 的 `BEGIN IMMEDIATE` 事务中执行，并带有有界忙等待重试。
- 仅声明 `["agent.tool.register"]` 权限（无需网络或文件系统权限范围）。
- 将确定性校验与计算移出 LLM 提示词：跨要素叶分类号去重、按最小单元分组的双轨关键词与词卫生校验（基于 `Intl.Segmenter`、`en_patterns`/`zh_patterns`/`compounds`、分词前中文通配校验、含 `-cost` 的不可豁免泛化复合词后缀、放宽合法英文技术连字符词、子串包含/原文共现拦截）、结构化布尔检索式编译与技巧引擎（`compile_query`、`src/query-craft.mjs`，含 L1–L3/G1–G6 策略形状、分类号溯源、复述词检测、`TI`/`AB`/`CLMS`/`TX` 字段域且 `DWPI`/`VEN` 禁用 `CLMS`/`TX`、`NOTS`/`NOTP`/`NOTF` 二元短语与 `text_blocks[].exclude_within`、`kind: "compound"` 三态展开、中文库大写/数字技术缩写通配、ASCII 通配包含自动剪枝 `AUTO_PRUNED_WILDCARD_SUBSUMPTION` 且保持中文子串包含硬拦截、`craft_suggestions` 辅导及跨轮防空转）、特征原文逐字与开放式 `semantic_spec` 校验、`[NNNN]` 说明书段落出处与实质公开策略校验（`src/disclosure-policy.mjs`：正交 `explicit` / `substantive` / `direct_substitution` 公开方式、`substantive` 必填 `equivalence_note`、`not_disclosed` 可选无引证 `gap_note`）、`X`/`Y`/`A` 自动计算、分片数学、基于 BigInt 位掩码与无损支配剪枝（`pruneDominatedGroups` 启用 `{ checkExplicit: true, checkProfile: true }`、`MAX_EXACT_K = 5`、`MAX_EXACT_GROUPS = 40`，内部按目标掩码稳定排序确保上界成立、结果流式截断，并在贪心回退末尾裁剪零净贡献冗余文献）的精确 Set-Cover 最优 Y 组合求解（在 `reachableInvMask` 上求精确最小基数覆盖，确保部分覆盖场景同样返回全局最优解，同时在仍有缺口时保持 `complete_inventive_cover` 严格为 `false`）、跨五库统一池 D1 锚定全局综合（`solveD1AnchoredCombinations`、`d1_combinations`、`max_d1_candidates` 默认 5 / 范围 1–10，数据库仅作元数据，按审查员 `doc_profile` 适宜性优先于权项覆盖、独权覆盖、发明点覆盖、`totalEvalCount`（含 `pre_search_ck`）与 `explicit_count` 排序，按 `(allInvMask, allActiveMask, allEvalMask)` 归槽，跨库字段校验主库并使用 `STATUS_POLICY` 兼容存量空 `disclosure_mode`，存在发明点命中时排除 0 发明点文献占槽，标出 `examiner_usable_cardinality` 与 `mosaic_warning`，围绕每个 D1 求解 `reachableInvMask & ~d1.allInvMask` 的最小补强组合并附仅表示位掩码重合的 `same_coverage_alternatives`、`same_coverage_alternatives_total` 与 `same_coverage_alternative_details`（前 3 篇元数据，绝不误标为“等价”方案）及逐权项覆盖表——其中 `disclosed_features` 仅含活跃特征，而 `disclosed_total_features`、`explicit_count`、`substantive_count` 与 `per_claim_coverage[].docs_used[].features` 覆盖全部 `evaluationFeatures`）、统一活跃缺口跟踪（`requires_search` 非发明点保留在 `independent_gaps` / `dependent_gaps` 与 `unclosed_non_inventive_features`）、闭环自适应停止与粗读/精读两层反馈评估（禁止仅凭 `allShardsExhausted` 提前停库，拦截第 1–3 轮 `k > 2` 或第 4–5 轮 `k > 3` 的碎片化拼盘与 `distant`/`poor` D1 锚点提前停库，0 篇 X 文献时建议 `/PA`/`/IN` 自我抵触追踪，0 可用 X/Y 文献时自动将轮次上限由 `max_rounds` 6 放宽至 `hard_max_rounds` 10，`finish_library` 硬拦截 `PREMATURE_LIBRARY_STOP`，同时拒绝在仍存在 `pending`/`running` `reader_batches` 或未过期阅读租约时停库，且 `stop_reason: "error"` 时允许退出并返回 `warnings`；`record_search_round` 强制校验 `PREVIOUS_ROUND_INCOMPLETE`，禁止上一轮尚有未完分片/批次时抢跑开新轮）以及跨库 Map-Reduce 汇总归约（取消第 4c 步合并子代理）。
- 权利要求组联合检索与两级本领域技术人员公知常识（CK）评估：`pw_analysis(save_analysis)` 支持 `target_claims`（默认 `[claim_no]` 兼容单权）、`algorithm_flow` 及严格校验的 `pre_search_ck` 提示（`{ claim_no?, feature_hint, rationale }`）。一级 `save_feature_ck_assessments(stage: "pre_search", verdict: "certain_ck")` 将 100% 绝对公知常识排除出活跃缺口与 `X` 阻塞，同时在一次全文精读中保留加分引证机会；二级 `save_feature_ck_assessments(stage: "post_search")` 针对最接近现有技术记录 `ck_refutable` 或 `requires_search`（必填 `technical_problem`）。`pw_summary(get_case_summary)` 输出 `scope_semantics`（`primary_claim_no`、`target_claims`、`x_requires_all_target_claims`、`independent_x_requires_primary_claim`、`substantive_counts_as_disclosed`、`same_coverage_means_bitmask_only`）、`d1_combinations`（跨五库统一池）、严格文献结论（`x_documents`、`independent_x_documents`、`y_combinations`、`independent_gaps`、`dependent_gaps`、`unclosed_non_inventive_features`）、`arbitration`（`pw_arbiter_coord` 裁决汇总）与公知/有效结论（`common_knowledge`：`pre_search_certain_ck`、`post_search_reassessments`、`needs_ck_reassessment`、`unassessed_gaps`、`requires_search_features`；`effective_verdict`：`all_target_claims_refuted`、`remaining_unclosed_features`、`per_claim_verdicts` 含 `refuted_by_literature` / `refuted_with_ck` / `not_refuted`）。为避免撑爆主代理上下文，`get_case_summary` 默认 `detail: "compact"`（省略全量 `merged_matrix`，改为返回仅含已公开证据的 `selected_documents`——收录全部必选 X / 独立 X / `y_combinations` 及 `d1_combinations` **前 2 名**涉及的 `d1` / `supplemental_docs` 文档（含精确 `independent_x_doc_keys` 匹配；未被收入的更低排名 D1 包键名写入 `omitted_d1_doc_keys` 供 `get_document_evidence` 按需拉取）及最多 `max_candidate_docs` 篇按缺口重合度排序的候补 Y 文档，并对备注/标题/`d1_combinations` 标题/证据摘要/`equivalence_note`/`gap_note`/分歧说明做 240 字代理对安全截断，冲突按 `X > Y > A` 排序且 `evalSignature` 维持 `(status, sorted paragraphs)` 使跨库 `explicit` 与 `substantive` 一致结论不产生虚假冲突，附 `dedup_stats.verdict_counts` 与带 `*_total` 总数的有界 `manual_attention`）；`detail: "full"` 保留完整原文矩阵，`get_document_evidence` 支持按 `doc_key`、`doc_key_redirects`、`primary_pn` 或同族别名按需拉取原文（且默认保留含跨库分歧的 `not_disclosed` 主库单元格）。
- 通过规范化别名匹配（`pn`、`pn_stem`、含中国校验位归一化的 `anId`）、多成员记录的 Union-Find 簇合并、带 TTL 与有界 `<=3` 篇 `reader_batches` 隔离的原子租约（`patent-searcher` → `patent-screener` → 并发 `patent-reader`）、全局共享的 `irrelevant` 判定，以及分层跨库 `unavailable` 救援（`unavailable_databases_json` 区分 `full_text` 与 `abstract_only`，使 `DWPI`/`VEN` 永不阻塞全文库，且 `mergeDocClusters` 让存活全文 `reading` 租约优先于摘要库 `unavailable`），避免跨库与同族专利的重复全文精读。
- 盲审全文终裁（`pw_arbiter` / `pw_arbiter_coord`、`patent-arbiter`）：物理隔离盲审工具（`pw_arbiter`）与主代理调度工具（`pw_arbiter_coord`）；构建屏蔽精读结论与摘要的中性 `DocA`/`DocB`/`DocC` 盲审包，在事务内执行两阶段零剧透 `[NNNN]` 说明书段号复核（`recheck_required` → `phase: 2`）与严格状态机校验（`PACK_STATE_INVALID`），执行审查指南三步法校验（含增强版 `objective_technical_problem` 反循环论证、`distinguishing_features` 完整性及 `qualified_y` / `qualified_y_with_ck` 边界规则），仅在整代收官时清理旧 `[Arbiter-verified` 记录并同步胜出方案的 `residual_ck` 至 `feature_ck_assessments(stage='post_search')`，对账 `effective_verdict`，并在 `all_disqualified` 时重开 `arbiter_exposed_gaps` 触发 1 轮回炉。

## 2. 工具

| 工具 | 动作 | 用途 |
| --- | --- | --- |
| `pw_application` | `save_application`, `get_application`, `list_cases` | 申请材料结构化持久化与有界读取 |
| `pw_analysis` | `save_analysis`, `get_analysis`, `save_classifications`, `save_keywords`, `save_feature_ck_assessments` | 权利要求组理解发明、算法数据流、分类路径、关键词与两级公知常识评估 |
| `pw_charter` | `save_feature_charter`, `get_feature_charter` | 冻结 `x.n` 特征基准并逐字校验原文及开放式 `semantic_spec` 语义锚点 |
| `pw_search_coord` | `save_baseline`, `get_baseline`, `get_search_context`, `compile_query`, `record_search_round`, `get_round_summary`, `finish_library` | 检索轮次状态、结构化编译与质量门禁、分片数学、Set Cover 与停止判定 |
| `pw_reader_coord` | `get_shard_brief`, `claim_documents`, `get_reader_batch`, `record_evaluation`, `finish_reader_batch`, `finish_shard` | 原子认领、同族去重、均衡 `<=3` 篇分批、`application_context` + `semantic_spec` 注入、实质公开结构化评价与批次/切片租约释放 |
| `pw_summary` | `get_case_summary`, `get_workflow_status`, `get_document_evidence` | 跨库紧凑/全量归约、`d1_combinations`、`scope_semantics`、`omitted_d1_doc_keys`、`arbitration`、按需文献证据、`common_knowledge`、`effective_verdict` 与流程阶段状态 |
| `pw_arbiter` | `get_arbitration_brief`, `submit_arbitration` | 仅限盲审者：中性标签零剧透简报、二阶段 `[NNNN]` 校验与审查指南三步法提交 |
| `pw_arbiter_coord` | `prepare_arbitration_packs`, `get_arbitration_summary` | 仅限主代理：盲审包准备、收官同步、`effective_verdict` 汇总与回炉信号 |

## 3. E2E 场景

#### E2E-PLUGIN-patent-workflow-parallel-dedup-and-reduction

- **前提**：插件运行时已加载 `local.patent-workflow` v0.5.0；Node 22+ 或 Electron 43+ 提供 `node:sqlite`（`DatabaseSync`）。
- **步骤**：1）保存申请材料、理解发明、去重后的 IPC/CPC 分类、按单元分组的关键词和冻结特征基准。2）保存语义基准，通过 `compile_query` 编译并校验结构化检索式，并在多个库并行记录检索轮次。3）多个阅读切片并发认领相同公开号、不同文献种类码（`A` 与 `B`）、中国申请号校验位变体及多成员同族记录，获取均衡的 `<=3` 篇 `reader_batches`（`docs_json` 保留各库原始 `pn_id`）。4）在兄弟批次上并发执行第 3 层 `get_reader_batch`、`record_evaluation(..., batch_id)` 与 `finish_reader_batch`（验证 `BATCH_DOC_NOT_ASSIGNED`、`BATCH_ID_REQUIRED`、`BATCH_CLOSED`、跨批 `LEASE_LOST` 与同族合并租约移交），并记录 `irrelevant`、`unavailable` 与带 `[NNNN]` 出处的 `valuable` 评价。5）结束切片（含孤儿租约释放与粗读/精读两层反馈归并）并调用 `pw_summary(get_case_summary)`。
- **预期**：工作区目录中不产生任何文件（数据位于 `<pluginDataPath>/workspaces/<sha256-16>/workflow.sqlite` 并记录 `meta.workspace_path`）。每个同族簇仅有一个切片/批次获得 `CLAIMED`；其余返回 `SKIP_LOCKED`、`SKIP_IRRELEVANT`、`SKIP_UNAVAILABLE` 或 `SKIP_EVALUATED`。未评价的残留租约在 `finish_reader_batch` / `finish_shard` 时移交至已合并的存活兄弟批次或自动释放。`X`/`Y`/`A` 类型、两层 `adaptive_feedback` 与最优跨库 Y 组合均由代码确定性计算，跨库分歧原样保留在 `manual_attention.conflicts` 中。
- **关联规格**：本页；`01-subagent-depth.md`；`03-fusion-search.md`；`Extensions/patent-workflow/README.md`
- **验收**：零共享 Markdown 竞争态、零跨库重复全文认领、确定性校验与归约
- **状态**：已由 `Extensions/patent-workflow/test/*.test.mjs` 覆盖（含多进程 WAL 并发压测与真实 `PluginRuntime` 宿主测试）

#### E2E-PLUGIN-patent-workflow-claim-group-and-ck

- **前提**：插件运行时已加载 `local.patent-workflow` v0.5.0（Schema v6）。
- **步骤**：1）保存多权项申请及带 `target_claims: [1, 2, 3]`、`algorithm_flow`、`core` + `dependent_substantive` 要素和 `pre_search_ck` 的 `save_analysis`。2）保存特征基准并用 `save_feature_ck_assessments(stage: "pre_search")` 绑定一级 `certain_ck`。3）认领候选至 `R1-S1-B1`，省略 `round`/`shard_index` 调用 `get_reader_batch`，一次全文精读评价全部 `[1..3]` 特征（省略 `outcome` 自动推断为 `"valuable"`）。4）核验 `independent_gaps`、`dependent_gaps`、Option B 分片（`1–200` → 1 片，`201–399` → 2 片）与 `PREMATURE_LIBRARY_STOP`（0 篇 X/Y 文献时 6→10 自适应放宽）。5）保存二级 `post_search` 公知评估（`requires_search` / `ck_refutable` 及必填 `technical_problem`）并调用 `pw_summary(get_case_summary)`。
- **预期**：一级 `certain_ck` 不进入 `missing_features` 且不阻塞 `X` 判定；`independent_x_documents` 识别权 1 覆盖而 `dependent_gaps` 驱动转向提示；缺口评估完成后 `needs_ck_reassessment` 由 `true` 变为 `false`；`effective_verdict` 输出逐权项 `refuted_by_literature` / `refuted_with_ck` / `not_refuted`，且不允许 0 篇文献支持的权项仅凭公知常识被判可否定。
- **关联规格**：本页；`Extensions/patent-workflow/README.md`
- **验收**：单次精读覆盖权项组、严格文献与公知有效结论诚实分列、以及 6→10 自适应扩轮
- **状态**：已由 `claim-group-and-ck.test.mjs`、`set-cover-and-sharding.test.mjs`、`review-round2-regressions.test.mjs` 与 `summary-compact-and-barriers.test.mjs` 覆盖

#### E2E-PLUGIN-patent-workflow-substantive-disclosure

- **前提**：插件运行时已加载 `local.patent-workflow` v0.5.0（Schema v6）。
- **步骤**：1）保存申请材料、理解发明与带开放式 `semantic_spec`（`meaning_and_role`、`essential_elements`、`non_essential_variations`）的特征基准。2）核验 `get_shard_brief` 与 `get_reader_batch` 自动注入 `application_context` 与 `semantic_spec`，且 `patent-reader` 继续与 `pw_application` 隔离。3）提交 `substantive` 实质等价（必填 `equivalence_note`）、`direct_substitution` 与 `not_disclosed` 部分公开（无引证 `gap_note`）评价，以及跨库 `explicit`/`substantive` 一致评价与同族簇合并。4）读取紧凑/全量摘要及 `get_document_evidence(..., include_not_disclosed: true)`。
- **预期**：`substantive` 强制要求 `equivalence_note`（未显式传 `disclosure_mode` 时自动推断）；`not_disclosed` 的 `gap_note` 禁止含 `[NNNN]` 或权利要求/附图/摘要引用；同段落 `explicit` 与 `substantive` 不触发虚假冲突；同族合并完整保留 `disclosure_mode`、`equivalence_note`、`gap_note`；存量 v4 库幂等升级至 v5 并在 `semantic_spec_json` 为 `'{}'` 时平滑降级。
- **关联规格**：本页；`Extensions/patent-workflow/README.md`
- **验收**：消除机械逐字漏判、守住不漏信息底线、无损 v4→v5 迁移与同族合并
- **状态**：已由 `disclosure-policy.test.mjs` 与 `prompts-contract.test.mjs` 覆盖

#### E2E-PLUGIN-patent-workflow-d1-global-synthesis

- **前提**：插件运行时已加载 `local.patent-workflow` v0.5.0（Schema v6）。
- **步骤**：1）写入跨五库的多权项案例，含活跃发明点、`pre_search_ck` 加分公开、部分文献覆盖（如 11/12 发明点覆盖）、50 篇以上干扰 Y 文献及 1 个检后公知缺口。2）在阶段二 `post_search` 公知再评估（`ck_refutable`）前后分别调用 `pw_summary(get_case_summary)`，并核验单篇 `X` 快速通道、旧版单权 `[1]`、无 `independent_x_documents` 回退与 `max_d1_candidates` 钳制。
- **预期**：`solveOptimalYCombinations` 在无损支配剪枝后于 `reachableInvMask` 上返回精确最小基数覆盖（仍有不可达发明点时 `complete_inventive_cover: false`）。`d1_combinations` 仅将数据库作为元数据，按含 `pre_search_ck` 的 `totalEvalCount` 与 `explicit_count` 等指标围绕每个 D1 求解的最小补强 `[D2, D3…]`、`same_coverage_alternatives`、`same_coverage_alternatives_total` 与 `same_coverage_alternative_details`；`ck_refutable` 评估后 `all_target_claims_closed` 由 `false` 变为 `true`（0 文献支持的权项绝不能仅凭公知被判可否定）；输出 `scope_semantics`，将 `d1_combinations` 前 2 名包涉及的 `d1` / `supplemental_docs` 自动收入紧凑 `selected_documents`，并将被省略的更低排名键名写入 `omitted_d1_doc_keys`。
- **关联规格**：本页；`Extensions/patent-workflow/README.md`
- **验收**：部分覆盖精确 Set Cover、跨五库统一 D1 综合、单套主方案报告契约对齐及向后兼容
- **状态**：已由 `d1-global-synthesis.test.mjs`、`set-cover-and-sharding.test.mjs`、`summary-compact-and-barriers.test.mjs` 与 `prompts-contract.test.mjs` 覆盖

#### E2E-PLUGIN-patent-workflow-blind-arbitration-and-query-craft

- **前提**：已加载 `local.patent-workflow` v0.5.0（Schema v6）与 `local.fusion-search` v0.7.3 及 `config/*.json` 策略文件。
- **步骤**：1）将存量 v5 SQLite 数据库迁移至 v6 并验证 `unavailable_databases_json` 回填。2）保存双轨关键词（`en_patterns`、`zh_patterns`、`compounds`），编译含中文通配、中文库大写/数字技术缩写通配、`kind: "compound"`、`NOTS`/`NOTP`/`NOTF`、`exclude_within`、`/TI`/`/AB`/`/CLMS`/`/TX` 字段域及 ASCII 通配包含自动剪枝的检索式，并逐条用 `lintBooleanQuery` 交叉校验。3）将候选在 `DWPI` 标记 `unavailable` 后在 `CNTXT` 救援认领（`rescued_from_unavailable: true`）。4）为相同位掩码候选录入不同 `doc_profile`（`distant`/`poor` 对比 `same`/`strong`），验证防拼盘停库门禁与 `same_coverage_alternative_details`。5）对 `x_verify` 与 `y_combo` 包执行 `prepare_arbitration_packs` → `get_arbitration_brief` → 阶段一 `submit_arbitration`（`recheck_required`）→ 阶段二 `submit_arbitration`，含 `all_disqualified` 回炉重开缺口与 `effective_verdict` 对账。
- **预期**：存量 v5 数据库幂等升级至 v6；编译检索式通过 `lintBooleanQuery`，同时中文库普通英文词与中文子串包含继续被拒；`CNTXT` 成功救援仅 `DWPI` 不可用的文献；`same`/`strong` 无论 ASCII `doc_key` 大小均优于 `distant`/`poor`；`patent-arbiter` 严格隔离精读总结/结论，在阶段二拦截遗漏段号，拒绝循环论证的 `objective_technical_problem`，并在 `all_disqualified` 时重开 `arbiter_exposed_gaps`。
- **关联规格**：本页；`03-fusion-search.md`；`Extensions/patent-workflow/README.md`；`Extensions/fusion-search/README.md`
- **验收**：消除虚假等价标签、高阶编译器与语法检查器对齐、分层跨库救援与严格盲审三步法终裁
- **状态**：已由 `arbiter-and-profile.test.mjs`、`query-craft-and-patterns.test.mjs`、`prompts-contract.test.mjs` 与 `Extensions/fusion-search/test/query-linter.test.mjs` 覆盖
