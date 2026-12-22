---
name: patent-presearch
description: "仅单独执行“分类+关键词扩展”阶段（SQLite WAL 版）；完整现有技术检索请直接调用 patent-search-workflow。"
---

# patent-presearch

按顺序完成指定 `case_id`、`claim_no`（未指定时为 1）的官方 IPC/CPC 分类核验与中英文关键词扩展，所有状态直接读写 `local.patent-workflow` 的 SQLite 数据库，不生成中间 Markdown 或字符树排版。

## 输入

- `case_id`（未提供时先调用 `pw_application({ action: "list_cases" })` 定位）。
- `claim_no`（默认 1）。

## 固定编排（串行）

1. 启动 `patent-classifier`，传入 `case_id` 和 `claim_no`，随后结束本轮等待后台自动回传回执（不要轮询 `TaskList`）。收到回执后验收：`status` 为 `completed`（`partial` 时保留说明并向用户报告），`elements_classified = elements_total`。若失败，保留回执并终止，不提前调用关键词代理。
2. 分类完成后启动 `patent-keyworder`，传入 `case_id` 和 `claim_no`，随后结束本轮等待后台自动回传回执。收到回执后验收：`status` 为 `completed`（`partial` 时保留 `unresolved` 说明并向用户报告），`elements_completed = elements_total`。
3. 向用户简明汇总 `case_id`、`claim_no`、两阶段状态及未完成项（若有）。
