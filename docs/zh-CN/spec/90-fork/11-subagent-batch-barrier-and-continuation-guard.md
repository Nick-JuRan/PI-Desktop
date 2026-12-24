# 90-11. 子代理批次屏障与续跑熔断保护

> **翻译说明：** 本页是与 [英文源规格](/spec/90-fork/11-subagent-batch-barrier-and-continuation-guard) 一一对应的翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

fork 功能。通过两座 fork 岛屿扩展 upstream 的后台子代理自动投递（`subagent-scheduler.ts`、`runtime.ts`）与主进程续跑熔断器（`background-continuations.ts`、`subagent-continuations.ts`、`agent-ipc.ts`），同时完整保留全部 upstream 默认行为。

## 1. 范围

- **子代理批次屏障**（`packages/agent-runtime/src/fork/subagent-batch-barrier.ts`）：
  - 仅在根级 `Task` 工具上新增可选参数 `delivery: "immediate" | "batch"`（通过 `withBatchDeliveryParam` 与 `withBatchDeliveryGuidance` 包裹，不改 upstream 原文）。
  - `"immediate"`（默认）保持 upstream 原有即时投递行为不变。
  - `"batch"` 将同一轮发起的子代理登记到 `SubagentScheduler` 内的 `(sessionId, turnId)` 屏障组中（跨 `DesktopAgentRuntime` 重建保留）。所有报告均暂存至发起轮次封口（`runtime.prompt` 的 `finally`）且全部成员终结后，按发起顺序一次性入队。
  - `TaskList` 为仍在等待兄弟成员或轮次封口的已终结根级委派追加简短提示（`formatBatchBarrierNote`）。
  - 单条带 `suppressDelivery: true` 停止的批次成员会从屏障移除，并在已封口且无剩余活跃成员时释放其余已暂存报告。`Stop All`（`sidecar.ts` 在 `runtime.abort()` 之前先行调用 `suppressPendingDeliveries`）、`suppressPendingDeliveries` 与 `disposeSession` 会清空该会话的全部屏障组。
- **续跑熔断保护与暂停保留**（`apps/desktop/electron/main/fork/continuation-guard.ts`）：
  - 在主进程注入 `createForkContinuationCircuitBreaker`（不改动 upstream 的 `createContinuationCircuitBreaker` 及 `MAX_CONSECUTIVE_AUTO_CONTINUATIONS === 8`）：
    - `FORK_MAX_CONSECUTIVE_AUTO_CONTINUATIONS = 30`
    - `FORK_MAX_CONSECUTIVE_IDENTICAL_FAILURES = 3`
    - `FORK_MAX_CONSECUTIVE_FAILURES = 5`
    - `FORK_RAPID_LOOP_WINDOW_MS = 60_000`
    - `FORK_MAX_CONTINUATIONS_PER_WINDOW = 8`
    - 触发原因优先级：`identical_failures` > `consecutive_failures` > `rapid_loop` > `max_consecutive`。
  - 提供 `withForkSubagentDeliveryNote(message, options?)`，对普通非暂停 `background.kind === "subagent"` 及暂停恢复 `TaskReport` 投递信封做浅拷贝并追加禁止将 `TaskReport` 当作工具调用的提示；暂停恢复前置投递传入 `options.turnId` 时，还将 `id` 与 `toolCallId` 限定为 `subagent-completion-${turnId}-${primaryId}`，避免失败恢复行与后续合批重试发生 ID 冲突而被静默丢弃。
  - 提供 `createForkContinuationPauseManager`：熔断时暂停续跑而非调用 `agent.suppressSubagentDeliveries` 或 `backgroundContinuations.fail`（`background-continuations.ts` 在已熔断时跳过 `onSettledNotify`），弹出本地化 toast 并持久化一条仅可见、不含 `modelSystem` 的 `role: "system"` 记录。
  - 在真实用户消息（`!background && !modeOrigin`）到达时，`agent-ipc.ts` 在参数校验、启动解析、截断检查、`beginTurn`、附件准备与认领全程保持暂停与熔断状态（防止协调器并发抢占）。无截断时认领挂起的子代理报告，以轮次作用域 ID 在 `userMessage` 之前持久化并推送 `prepended`，并传递 `forkPrependCompletion`（`sidecar.ts` 重建时通过 `backgroundCompletionId: params.backgroundCompletion?.id ?? params.forkPrependCompletion?.id` 互斥排除）。仅当 `sidecar.call("agent.prompt", ...)` 返回 `{ accepted: true }` 后，才调用 `resumeOnUserPrompt`、`recordUserPrompt` 及按 100 条分片的幂等 `ack()`；未完成或失败的 ack 会进入 `subagentContinuations.rememberPendingAck`，由 `flushPendingAcks` 在下次认领前重试。接收前任意失败均记录警告日志并调用 `requeue()`，同时保持暂停与熔断状态。
  - 暂停状态同样在 `agent.abort`（仅 `scope === "all"`，不含 `scope === "turn"`）、会话删除（`register.ts`）与主进程退出（`dispose()`）时清理。
  - `sessionHasPendingBackgroundWork` 在 `isBreakerPaused` 返回 `true` 时忽略挂起的待投递报告，避免 Goal/Scheduled 运行被卡住，同时仍计入运行中的子代理与 yielded Bash 任务。
  - 在全部 9 种语言文件中新增 4 个 `forkTaskDock` 词条。

## 2. 常量与接口

| 组件 | 符号 | 用途 |
| --- | --- | --- |
| `subagent-batch-barrier.ts` | `SubagentBatchBarrier` | 纯 `(sessionId, turnId)` 屏障状态机 |
| `subagent-batch-barrier.ts` | `withBatchDeliveryParam` / `withBatchDeliveryGuidance` | 根级 `Task` schema 与说明包裹函数 |
| `subagent-batch-barrier.ts` | `formatBatchBarrierNote` | 批次暂存期间 `TaskList` 的简短后缀 |
| `continuation-guard.ts` | `createForkContinuationCircuitBreaker` | 带触发原因优先级的四规则扩展熔断器 |
| `continuation-guard.ts` | `withForkSubagentDeliveryNote` | `TaskReport` 信封提示浅拷贝与轮次作用域恢复 ID 包裹函数 |
| `continuation-guard.ts` | `createForkContinuationPauseManager` | 幂等暂停、提示持久化与认领/ack/requeue 管理器 |

## 3. E2E 场景

#### E2E-SUBAGENT-batch-barrier-and-resume

- **前提**：Agent 模式根会话且 `maxSubagentDepth >= 2`。
- **步骤**：1）在同一轮发起两个 `delivery: "batch"` 的根级 `Task`，让第二个先完成。2）确认嵌套子代理的 `Task` schema 不暴露 `delivery`。3）确认 `TaskList` 显示等待兄弟成员且首个完成前不触发自动续跑。4）让第一个完成并确认按 `[first, second]` 发起顺序一次性投递。
- **预期**：暂存报告计入 `outstandingDeliveryCount` 与 `hasActiveOrPending`，不会提前触发，且在轮次封口并全部终结后按发起顺序释放。
- **关联规格**：本页；`01-subagent-depth.md`。
- **状态**：已由 `packages/agent-runtime/src/fork/subagent-batch-barrier.test.ts` 与 `subagent-batch-barrier-runtime.test.ts` 覆盖。

#### E2E-SUBAGENT-continuation-guard-pause-and-prepend

- **前提**：会话携带待投递子代理报告并触发 `createForkContinuationCircuitBreaker`。
- **步骤**：1）制造重复失败或短时间高频续跑直至熔断。2）确认不调用 `agent.suppressSubagentDeliveries` 与 `backgroundContinuations.fail`。3）确认弹出本地化 toast 并持久化不含 `modelSystem` 的可见提示行。4）发送普通用户消息（无截断）并确认待投递报告经 `forkPrependCompletion` 前置到用户消息之前，且运行时重建后不重复。
- **预期**：熔断时不静默丢弃报告，用户发消息后正常恢复并完成分片幂等 ack 或失败 requeue。
- **关联规格**：本页。
- **状态**：已由 `apps/desktop/test/fork-continuation-guard.test.mjs` 与 `packages/agent-runtime/src/fork/subagent-batch-barrier-runtime.test.ts` 覆盖。
