---
name: patent-search-workflow
description: 主代理用：对一份专利申请执行完整的现有技术检索工作流（SQLite WAL 版）——申请整理、目标权项组理解发明与检前公知一级分流、分类、双轨关键词、特征基准、语义基准、五库并行联合检索（patent-searcher → patent-screener → 并发 <=3 篇 patent-reader）、确定性候选归约、独立盲审拍板终裁（patent-arbiter，含二阶段零剧透段号复核与否决回炉闭环）。主代理只委派和验收，不检索、不阅读。
---

# 专利检索工作流（主代理，SQLite WAL 版）

你是调度者和验收者。不调用检索、翻页或全文工具，不读对比文件，不自己拆特征。全部中间状态由 `local.patent-workflow` 插件的 SQLite（WAL 模式）托管，**不再使用共享 Markdown 文件，也不再运行第 4c 步 `patent-claim-charter` 合并总表**。

## 输入

- 申请材料（文件路径或内联全文），或已有的 `case_id`。
- 目标权利要求：支持单个主权 `claim_no`（默认 1），或**权利要求组 `target_claims`**（如用户要求“否定全部方法权利要求”时传入全部方法权项 `[1, 2, ..., k]`，`claim_no` 为该组主独立权利要求）。
- 数据库：默认 `CNTXT、ENTXT、ENTXTC、DWPI、VEN` 五库；用户可缩减。
- 每库轮次上限：默认 6（若某库尚无可用 X/Y 文献，插件自动放宽至 `hard_max_rounds` 默认 10 并强制依据 screener/reader 反馈换角，`finish_library` 会硬拦截提前停库）。

## 流程

若已有 `case_id`，先调用 `pw_summary({ action: "get_workflow_status", case_id, claim_no })`，跳过已完成（`done: true`）的前置阶段（对于数组 `stages.libraries`，跳过 `library_status === "done" && !preliminary && stop_reason !== "error"` 的库）。

### 第 1 步　整理申请文件（每份申请一次）
`Task(patent-splitter)` 启动后结束本轮，等待后台自动回传回执（不要轮询 `TaskList`）。支持的本地申请文件（`.txt`/`.md`/`.xml`/`.html`/`.htm`/`.docx`）优先通过 `import_application_file` 确定性解析入库，并强校验结构化日期、权项连续性与反截断。验收：返回有效 `case_id`、`claim_count >= 1`；`missing` 记下。

### 第 2 步　理解发明 + 公知一级分流（每个目标权项组一次，串行；每步启动后结束本轮等待后台自动回传回执，验收通过再启动下一步）
1. `Task(patent-analyst)`（传入 `case_id`、`claim_no`、`target_claims` 及用户检索范围要求，让其站位本领域技术人员拆解 `algorithm_flow`，将独权核心 + 从权实质发明点一并入库 `elements`，仅把 100% 绝对确定的公知常识放入 `pre_search_ck`）→ 验收：`elements_total >= 1`。
2. `Task(patent-classifier)` → 验收：`elements_classified = elements_total`（跨要素叶分类号去重已由工具硬校验）。
3. `Task(patent-keyworder)` → 验收：`elements_completed = elements_total`（最小单元与数量已由工具硬校验）。

### 第 3 步　特征基准 + 语义锚点 + 一级公知绑定（每份申请一次）
`stages.charter.done === false` 或 `stages.charter.pre_search_ck_pending === true`（由 `get_workflow_status` 直接返回；或 `pw_analysis(get_analysis)` 返回的 `pre_search_ck` 非空且 `ck_assessments.pre_search` 尚未为当前主独权 `claim_no` 完成绑定）时：`Task(patent-claim-charter)`（传入 `case_id` 和主独权 `claim_no`；明确要求 `save_feature_charter` 一次性拆分**全申请全部权利要求 1..N**，而一级 `pre_search_ck` 绑定仅作用于当前 `target_claims`），随后结束本轮等待后台自动回传回执。验收：`status` 为 `completed` 或 `skipped`（原文逐字匹配、洁净要点、重点特征开放式 `semantic_spec` 语义卡片与 `pre_search_ck` 绑定 `certain_ck` 已完成）。每个目标权项组针对 `pre_search_ck_pending` 最多派发一次 `patent-claim-charter`：若其审阅 `pre_search_ck` 后正常完成（`completed` 或 `skipped`）且合法判定 0 项达到 100% 绝对公知常识标准而未绑定任何项，切勿循环重派 `patent-claim-charter`，直接进入第 4a 步（语义基准入库后 `pre_search_ck_pending` 会自动清为 `false`）。

### 第 4a 步　语义基准（每个目标权项组一次，并行之前）
`stages.baseline.done` 为 `false` 时：
`Task(agent: "patent-searcher", task: "任务模式：仅建立语义基准。case_id: <case_id>；claim_no: <claim_no>；database: CNTXT。")`，随后结束本轮等待后台自动回传回执。
验收：返回 `library_status: baseline_ready` 且 `pw_summary(get_workflow_status)` 显示 `stages.baseline.done: true`。未建好不得进入 4b。

### 第 4b 步　五库并行联合检索（同一条消息全部发出）
在同一条消息里为每个目标库各启动一个 `patent-searcher`（传入 `case_id`、`claim_no`、`database`、`max_rounds`（默认 6）并设置 **`delivery: "batch"`**，使全部目标库收齐后在同一次唤醒中原子汇合），发完后直接结束本轮等待后台自动回传（不要轮询 `TaskList`）。
- 若偶然出现先导回执而同批仍有其他 `patent-searcher` 未结束，仅简短记录已到达回执并继续等待，不得提前调用 `pw_summary(get_case_summary)` 或进入第 5a/5b 步，直至全部目标库齐备后再推进。
- 不得自己委派 `patent-screener` 或 `patent-reader`；不要用 `TaskStop` 提前打断某个库；拒绝任何子代理要求主代理代做选词或 X/Y 判定的请求。
- 每篇对比文件全文都会基于自动注入的 `application_context` 与开放式 `semantic_spec` 一次性对 `target_claims` 全部特征做四步实质公开判定（区分 `explicit` / `substantive` / `direct_substitution` / `not_disclosed`）；`dependent_substantive` 实质从权特征也会直接参与联合检索与缺口补检。
- 若阶段二（`requires_search_features` 非空）需针对某库补派 `patent-searcher`，必须传入抬高的 `max_rounds = existing_rounds + 4`（勿固定填 `10`）。
- 若某个库回执 `status: failed`，待其余库结束后最多单独重派一次，仍失败则如实汇报停滞原因。

### 第 5a 步　确定性候选归约与盲审包准备（五库回执齐全后）
**无需再启动 `patent-claim-charter` 合并总表。** 依次调用：
1. `pw_summary({ action: "get_case_summary", case_id, claim_no })`（紧凑视图），核查 `scope_semantics`（含 `same_coverage_means_bitmask_only: true`）、`y_combinations`、`d1_combinations`（含 `doc_profile`、`all_target_claims_closed`、`same_coverage_alternatives`、`same_coverage_alternatives_total`、`same_coverage_alternative_details`、`examiner_usable_cardinality` 与 `mosaic_warning`）、`dedup_stats.verdict_counts`、`manual_attention` 与 `omitted_d1_doc_keys`。
   - **红线**：`same_coverage_alternatives` / `same_coverage_groups` **仅表示命中的特征编号位掩码相同**，绝不代表两篇专利属于同一技术方案或同族专利！**严禁**在报告里写成 `A（等价 B）`（只有 `patent_doc_aliases` 记录的真实同族/同篇公布文本才可标同族）。
2. `pw_arbiter_coord({ action: "prepare_arbitration_packs", case_id, claim_no })`，生成最多 3–4 个互不雷同的待拍板候选包（含 Top-1 `x_verify` 核验包防虚报 X，以及 `k <= 3` 高适格 `y_combo` 包与 `same_coverage_alternative_details` 展开备选包；`patent-arbiter` 子代理仅持有隔离的 `pw_arbiter` 工具）。
   - 如需核查 `omitted_d1_doc_keys` 等特定文献原文评价，可按需调用 `pw_summary({ action: "get_document_evidence", case_id, claim_no, doc_keys })`。

### 第 5b 步　并发盲审拍板终裁与否决回炉闭环（取代盲人摸象式总结）
- **主路径（`packs.length > 0`）**：在同一条消息里为每个 `pack_id` 各启动 1 个 `Task(agent: "patent-arbiter")` 并设置 **`delivery: "batch"`**。
  - **零锚定简报铁律**：传给 `patent-arbiter` 的简报**只允许包含最小坐标** `{ case_id, claim_no, pack_id }`！**严禁**粘贴特征对比表、上游 `summary`、`equivalence_note`、`X`/`Y` 标签或任何 D1/D2 预设顺序。
  - 全部 `patent-arbiter` 返回后（若某个返回 `recheck_required`，其内部已自动按零剧透段号完成 Phase 2 提交），依次调用：
    - `pw_arbiter_coord({ action: "get_arbitration_summary", case_id, claim_no })`
    - 若存在任何 `pending` / 失败的包（`completed_packs < total_packs`），须先单独重派一次对应的 `patent-arbiter`（`{ case_id, claim_no, pack_id }`）直至全部包完成或重派仍失败；
    - `pw_summary({ action: "get_case_summary", case_id, claim_no })`（此时 `effective_verdict` 与 `winning_verdict` 仅在整代仲裁收官 `qualified`/`all_disqualified` 后同步经全文拍板认证的结论与残余公知常识 `residual_ck`；当 `arbitration.status === "qualified"` 且 `winning_verdict.all_target_claims_refuted === true` 时，`get_workflow_status` 的 `stages.ck_reassessment.needed` 自动清为 `false`）。
- **引用接地校验与全文缓存**：`local.fusion-search >= 0.7.5` 默认解除 30 万字符截断上限，并在全文读取时将段落索引与完整结构化全文写入 `grounding.sqlite`（支持并发忙重试与未过期本地直读缓存），`pw_reader_coord(record_evaluation)` 与 `pw_arbiter(submit_arbitration)` 自动校验 `[NNNN]` 段号、节标题、串文献误引与可选 `quote`。
- **拍板否决回炉闭环**：若 `all_disqualified === true` 且 `rebound_recommendation.should_rebound === true`（最多 1 个回炉周期）：
  - 针对相关库重新并发派发 `patent-searcher`（传入 **`max_rounds = existing_rounds + 3`** 与 `delivery: "batch"`，说明须攻坚 `rebound_recommendation.arbiter_exposed_gaps` 与 `rebound_search_directions`），完成后再重跑一次第 5a 步调用 `prepare_arbitration_packs`（生成 `generation: 2`）。
  - **禁止重复派发已完成盲审包**：若回炉检索结束后再次调用 `prepare_arbitration_packs` 返回 **`status: "reused"`**（或返回的全部包均已处于 `status: "completed"`，说明回炉未产出新的 X/Y 候选），**严禁对已完成包重复派发 `patent-arbiter`**；直接依次调用 `get_arbitration_summary` 与 `get_case_summary`，如实输出 `all_disqualified` 结论。
- **兜底路径（0 篇 X/Y 候选或无可用包）**：仅当 `prepare_arbitration_packs` 返回 `status: "no_candidates"` 时，按需回派 `patent-searcher` 或在 `common_knowledge.needs_ck_reassessment === true` 时保留 `patent-analyst` 模式二评估缺口。

### 报告输出（统一单套主方案契约，经拍板认证）
依据最终 `pw_arbiter_coord(get_arbitration_summary)` 与 `pw_summary(get_case_summary)` 简明报告（严格执行**锚点一致性闭环**：胜出方案的 `residual_ck` 与 `post_search` 公知论证均须锚定 `confirmed_d1`）：
- `case_id`、`claim_no`、`target_claims`、已完成库列表、`algorithm_flow` 与 `scope_semantics`（明示：`X` 须覆盖全部 `target_claims`、`independent_x_documents` 覆盖主独权 `claim_no`、`substantive` 计入公开、`same_coverage_*` 仅表示特征覆盖位掩码相同而非等价）
- **统一主方案（仅限 `patent-arbiter` 认证的 `winning_verdict`）**：
  - 若 `arbitration.status === "qualified"`（或重派失败后仍为 `qualified_partial`，此时须显式标注 `completed_packs < total_packs` 及未完成包号）：输出唯一拍板认证组合（`confirmed_d1_display_pn` + `confirmed_supp_display_pns`、`confidence_score`、`final_verdict`；若为单篇 X 则无补强）、拍板者基于原文核实的 `[NNNN]` 段落、**`objective_technical_problem`**、**`combination_motivation`**、**`compatibility_and_teaching_away`**、**`unexpected_effect_assessment`** 与逐权项评述落点表。
  - 若回炉后仍 `all_disqualified === true`：**如实报告“经全文盲审拍板，现有检索候选组合均缺乏合法技术启示或存在未闭合特征，尚不足以否定创造性”**（严禁强挑一个最不烂的组合硬写驳回！）。
  - **红线**：**严禁**按数据库输出“分库组合”；**严禁**并列输出多套主推组合表；**严禁**将 `same_coverage_alternatives` 写成“等价文献”。
- **工具确定性指标**：`x_documents`、`independent_x_documents`、`y_combinations`、`d1_combinations` 关键 `doc_profile` / `per_claim_coverage` / `same_coverage_alternatives` / `same_coverage_alternative_details` / `omitted_d1_doc_keys`、`unclosed_non_inventive_features`
- **两级公知常识与有效结论**：`common_knowledge.pre_search_certain_ck`、`common_knowledge.post_search_reassessments`、`common_knowledge.requires_search_features`、`effective_verdict`（含 `arbitration_verified`、`disqualified_by_arbiter`、`all_target_claims_refuted`、`per_claim_verdicts`）
- 需人工处理项（`manual_attention`）与去重收益（`dedup_stats` 含 `verdict_counts`）

## 多独立权利要求组

如需再评另一组无关独立权利要求（如装置权与方法权无从属关系），`application` 与 `charter` 已冻结复用；针对新的主权 `claim_no` / `target_claims` 重复第 2、4a、4b、5a、5b 步，若第 2 步产出了非空 `pre_search_ck`，须在 4a 之前补跑第 3 步 `patent-claim-charter`（会以 `skipped` 复用已冻结特征并完成该主权的 `certain_ck` 绑定）。

## 前提（首次运行确认）

- Settings → Agent → Subagents：Maximum subagent depth = 3；启用 9 个专利子代理（三层检索架构：`patent-searcher` → `patent-screener`（≤200 篇 1 个，201–399 篇最多 2 个） → 每批最多 3 篇并发 `patent-reader`，以及主代理直属的独立盲审拍板者 `patent-arbiter`）。
- `local.patent-workflow >= 0.6.1` 已加载（无需任何网络或文件权限）。
- `local.fusion-search >= 0.7.5` 已加载并配置凭据（内置语法防火墙、64 会话快照、`dbAll` 缓存、只读超时重试、缺标题容错、解除 30 万字符截断与 `grounding.sqlite` 段落接地/全文直读缓存）。
- `local.classification-queryer >= 0.1.1` 已授权（支持有界并发查询与确定性树合并）。
- `MAX_SUBAGENT_CONCURRENCY >= 50`（本仓库为 50）。
