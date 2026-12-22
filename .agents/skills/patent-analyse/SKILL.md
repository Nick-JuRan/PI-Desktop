---
name: patent-analyse
description: "仅单独执行“整理材料+理解发明”阶段（SQLite WAL 版）；完整现有技术检索请直接调用 patent-search-workflow。"
---

# patent-analyse

把用户提供的专利申请材料结构化写入 SQLite（由 `local.patent-workflow` 插件托管），并对指定权利要求执行“理解发明”分析。中间结果不生成 Markdown 文件，不做视觉排版。

## 输入与范围

- 输入：申请文件路径或内联全文；可选目标权利要求编号 `claim_no`（未指定时为 1）以及可选权利要求组 `target_claims`（如 `[1, 2, 3]`，未指定时仅分析 `claim_no`）。
- 只使用申请材料中的事实；缺失字段留空并在回执中列出。

## 固定编排（串行）

1. 启动 `patent-splitter`，传入所有申请材料路径或全文（如有指定 `case_id` 一并传入），随后结束本轮等待后台自动回传回执（不要轮询 `TaskList`）；收到回执后保留其 `case_id`、`status`、`cutoff_date`、`missing` 与 `notes`。`partial` 不阻止下一步。
2. 只要拿到有效 `case_id`，立即启动 `patent-analyst`，传入 `case_id`、`claim_no`（及可选 `target_claims`），随后结束本轮等待后台自动回传回执。
3. 不得并行启动两个子代理。完成后原样汇总两个阶段的 `case_id`、`claim_no`、`status`、`cutoff_date`（`splitter`）、`missing`、`notes` 即可。

## 完成门槛

1. `patent-splitter` 返回有效 `case_id` 且 `claim_count >= 1`；
2. `patent-analyst` 返回 `elements_total >= 1`；
3. 两个子代理的回执均已核对。
