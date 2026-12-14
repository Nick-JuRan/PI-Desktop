# 90-09. 不内置子代理

> **翻译说明：** 本页是与 [英文源规格](/spec/90-fork/09-no-builtin-subagents) 一一对应的翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

fork 功能。本构建不附带 upstream 的任何内置子代理定义（`explorer`、`code-reviewer`
及 `BUILTIN_SUBAGENT_DOCUMENTS` 中的其余条目）：委托目录只包含所有者自己的文档——
`~/.agents/subagents/*.md` 与 host-core 注册表。这些文档的行为与 upstream 定义完全一致；
用户自建子代理不受任何影响。

## 1. 剥离发生在哪里

upstream 的加载器（`loadSubagentDefinitions`）、其遮蔽规则与其测试均未改动。
内置定义在生产读取目录的位置被丢弃：`stripBuiltinSubagents` 挂在加载器自身的 promise 上，
因此 upstream 对调用形状的源码契约继续匹配：

| 调用点 | 服务于 |
| --- | --- |
| `apps/desktop/electron/main/runtime/session-launch.ts` | 会话启动时的 `Task` 目录 |
| `apps/desktop/electron/main/ipc/skills-ipc.ts` | 设置页、Composer 提及列表与 MCP `subagent/catalog` 背后的能力目录 IPC |
| `packages/host-runtime/src/launch-resolver.ts` | pi-host / LAN 启动 |

设置页另外用渲染层岛屿 `forkBuiltinSubagentRows` 包裹其两个内置行来源
（`catalog.builtins` 与 `fallbackBuiltinDefinitions()` 失败回退路径），
因此即使面对剥离之前的旧主进程，内置分组也渲染为空。
页面本就会隐藏空的内置分组，无需任何 UI 改动。

`Task` 工具描述中的内置角色示例（`fixer`、`code-reviewer`、`explorer, test-runner`）
经 `packages/agent-runtime/src/fork/no-builtin-subagents.ts` 的
`withoutBuiltinRoleExemplars` 包裹剥离，模型不会再被教去调用本构建没有的角色。

## 2. 保留内容

- `disabledBuiltins` 的持久化及其管线按 upstream 原样保留；
  目录中没有内置项时该路径只是永远不会走到。
- 编辑器的预设模板（`SUBAGENT_PRESETS`）保留：它们是所有者用来创建用户子代理的文档，
  不是已安装的委托。
- `mergeSubagentDefinitions` 仍将用户文档排在内置项之前，
  因此未来取消剥离即可恢复 upstream 行为，无需数据变更。

## 3. 测试

- `packages/shared/src/fork/no-builtin-subagents.test.ts` 驱动剥离逻辑：
  用户文档按序透传、内置清空、未知目录字段随行保留。
- `apps/desktop/test/fork-no-builtin-subagents.test.mjs` 钉住渲染层包裹的行为，
  以及"三个生产调用点与设置页两个行来源都经过 fork 守卫"的源码契约。

#### E2E-NO-BUILTIN-SUBAGENTS-catalog

手工场景：在已定义至少一个用户自建子代理的情况下，打开设置 → 子代理——
只显示自建分组，没有内置分组与内置行。在 Composer 中提及子代理——只提供自建名称。
会话的 `Task` 工具只列出自建定义。
