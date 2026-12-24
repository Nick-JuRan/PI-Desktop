---
name: patent-search-workflow
description: 主代理用：对一份专利申请执行完整的现有技术检索工作流（SQLite WAL 版）——申请整理、目标权项组理解发明与检前公知一级分流、分类、关键词、特征基准、语义基准、五库并行联合检索（patent-searcher → patent-screener → 并发 <=3 篇 patent-reader）、确定性归约汇总与检后公知二级再评估闭环。主代理只委派和验收，不检索、不阅读。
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
`Task(patent-splitter)` 启动后结束本轮，等待后台自动回传回执（不要轮询 `TaskList`）。验收：返回有效 `case_id`、`claim_count >= 1`；`missing` 记下。

### 第 2 步　理解发明 + 公知一级分流（每个目标权项组一次，串行；每步启动后结束本轮等待后台自动回传回执，验收通过再启动下一步）
1. `Task(patent-analyst)`（传入 `case_id`、`claim_no`、`target_claims` 及用户检索范围要求，让其站位本领域技术人员拆解 `algorithm_flow`，将独权核心 + 从权实质发明点一并入库 `elements`，仅把 100% 绝对确定的公知常识放入 `pre_search_ck`）→ 验收：`elements_total >= 1`。
2. `Task(patent-classifier)` → 验收：`elements_classified = elements_total`（跨要素叶分类号去重已由工具硬校验）。
3. `Task(patent-keyworder)` → 验收：`elements_completed = elements_total`（最小单元与数量已由工具硬校验）。

### 第 3 步　特征基准 + 语义锚点 + 一级公知绑定（每份申请一次）
`stages.charter.done` 为 `false` 时，或 `pw_analysis(get_analysis)` 返回的 `pre_search_ck` 非空且 `ck_assessments.pre_search` 尚未为当前主独权 `claim_no` 完成绑定时：`Task(patent-claim-charter)`（传入 `case_id` 和主独权 `claim_no`），随后结束本轮等待后台自动回传回执。验收：`status` 为 `completed` 或 `skipped`（原文逐字匹配、洁净要点、重点特征开放式 `semantic_spec` 语义卡片与 `pre_search_ck` 绑定 `certain_ck` 已完成）。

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

### 第 5a 步　确定性汇总（五库回执齐全后）
**无需再启动 `patent-claim-charter` 合并总表。** 直接调用：
`pw_summary({ action: "get_case_summary", case_id, claim_no })`
默认返回紧凑视图（省略全量 `merged_matrix` 以防上下文膨胀），严格区分**工具确定性输出**与**模型审查判断**：
- **工具确定性输出**：`scope_semantics`（明确 `x_requires_all_target_claims: true`、`independent_x_requires_primary_claim: true`、`substantive_counts_as_disclosed: true`）、`y_combinations`（全局集合覆盖下界校验）、`d1_combinations`（跨五库统一池计算的锚定 D1 候选及最小补强组合，含 `equivalent_alternatives`、`equivalent_alternatives_total`、`all_target_claims_closed` 与 `per_claim_coverage`，数据库仅作元数据）、`selected_documents`（含全部 X / 独权 X / Y 最优组合、`d1_combinations` 前 2 名包涉及的 `d1` 与 `supplemental_docs`，以及限量候补 Y 的 `disclosed_evidence`；更低排名未被选入的 D1 包文献写入 `omitted_d1_doc_keys`）、`dedup_stats.verdict_counts`（精确 `{ X, Y, A }` 计数）以及限量且 X/Y 优先排序的 `manual_attention`（附 `*_total` 总数）。
- 如需深挖 `omitted_d1_doc_keys` 或其他特定文献的未截断证据、实质等价映射依据或未公开特征缺失点（`gap_note`），按需调用 `pw_summary({ action: "get_document_evidence", case_id, claim_no, doc_keys })`（最多 20 篇，默认省略无分歧的 `not_disclosed`，传 `include_not_disclosed: true` 可同时查看 `gap_note`）。

### 第 5b 步　检后公知二级再评估闭环（当仍有文献未覆盖缺口时）
若 `common_knowledge.needs_ck_reassessment === true`：
1. 可从 `d1_combinations` 选定一个初步锚点 D1 随简报传入，启动 `Task(agent: "patent-analyst", task: "任务模式：检后公知再评估。case_id: <case_id>；claim_no: <claim_no>；可选初步锚点 D1: <pub_no>。")`，随后结束本轮等待后台自动回传回执（站位本领域技术人员，针对锚点 D1 对每个残余缺口给出实际技术问题 + `ck_refutable` 或 `requires_search` 严格判定，并在回执 `notes` 与每条 `rationale` 开头固化最终锚点 D1）。
2. 验收完成后，记录 `<patent-analyst-result>` `notes` / `post_search_reassessments[].rationale` 中的最终锚点 D1，并再次调用 `pw_summary({ action: "get_case_summary", case_id, claim_no })` 获取最终合并结论（需要补检的特定文献可用 `get_document_evidence` 下钻；若 `common_knowledge.requires_search_features` 非空需回派 `patent-searcher` 执行阶段二补检，按第 4b 步传入 `max_rounds = existing_rounds + 4`）。

### 报告输出（统一单套主方案契约）
依据最终 JSON 简明报告（同时展示“严格文献覆盖”与“结合公知常识的有效结论”）：
- `case_id`、`claim_no`、`target_claims`、已完成库列表、`algorithm_flow` 与 `scope_semantics`（明示：`X` 须覆盖全部 `target_claims`、`independent_x_documents` 覆盖主独权 `claim_no`、`substantive` 与 `explicit` 同等计入公开）
- **统一主方案（模型审查判断，跨五库只定一套）**：结合工具输出的 `d1_combinations`、`y_combinations`、`per_claim_coverage` 与 `all_target_claims_closed`，由模型综合判断**技术领域贴近度、技术问题/发明构思匹配度、公开质量（`explicit_count` vs `substantive_count`）、结合启示与公知常识说理顺畅度**，最终只锁定**唯一一套跨五库主推组合**：`唯一最接近现有技术 D1 + 围绕该 D1 的最小补强 D2/D3…（若为单篇 X 则无补强）+ 必要公知常识 + 逐权项评述落点表`（全部目标权项全程沿用同一 D1）。
  - **锚点一致性闭环**：最终报告采用的 D1 **必须**与第 5b 步模式二固化的锚点 D1 一致；如确需切换为另一 D1，**必须**重新针对新 D1 推导（或重跑模式二）区别技术特征、实际技术问题与 `ck_refutable` 公知说理。
  - **红线**：**严禁**按数据库输出“分库组合”（数据库仅是检索来源元数据）；**严禁**并列输出多套主推组合表。仅在确有实质审查权衡时，文末可附最多 1 条简短备选说明（≤ 3 行）。
- **工具确定性指标**：`x_documents`、`independent_x_documents`、最优 `y_combinations`、`d1_combinations` 关键 `per_claim_coverage` / `equivalent_alternatives` / `omitted_d1_doc_keys`、`independent_gaps` / `dependent_gaps`、`selected_documents` 关键引证
- **两级公知常识与有效结论**：`common_knowledge.pre_search_certain_ck`、`common_knowledge.post_search_reassessments`、`common_knowledge.requires_search_features`（明确判定非公知、仍需补检项）、`effective_verdict.all_target_claims_refuted`、逐条权项状态表（`effective_verdict.per_claim_verdicts`：`refuted_by_literature` / `refuted_with_ck` / `not_refuted`）与 `effective_verdict.remaining_unclosed_features`
- 需人工处理项（`manual_attention`：`unavailable_documents` / `unavailable_documents_total`、`max_rounds_libraries`、`preliminary_libraries`、`conflicts` / `conflicts_total`）与去重收益（`dedup_stats` 含 `verdict_counts`）

## 多独立权利要求组

如需再评另一组无关独立权利要求（如装置权与方法权无从属关系），`application` 与 `charter` 已冻结复用；针对新的主权 `claim_no` / `target_claims` 重复第 2、4a、4b、5a、5b 步，若第 2 步产出了非空 `pre_search_ck`，须在 4a 之前补跑第 3 步 `patent-claim-charter`（会以 `skipped` 复用已冻结特征并完成该主权的 `certain_ck` 绑定）。

## 前提（首次运行确认）

- Settings → Agent → Subagents：Maximum subagent depth = 3；启用 8 个专利子代理（三层架构：`patent-searcher` → `patent-screener`（≤200 篇 1 个，201–399 篇最多 2 个） → 每批最多 3 篇并发 `patent-reader`）。
- `local.patent-workflow >= 0.4.0` 已加载（无需任何网络或文件权限）。
- `local.fusion-search >= 0.7.2` 已加载并配置凭据（内置语法防火墙、64 会话快照、`dbAll` 缓存、只读超时重试与缺标题容错）。
- `local.classification-queryer` 已授权。
- `MAX_SUBAGENT_CONCURRENCY >= 50`（本仓库为 50）。
