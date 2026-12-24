# 90-11. Subagent batch barrier and continuation guard

Fork feature. Extends upstream background subagent auto-delivery (`subagent-scheduler.ts`, `runtime.ts`) and Main continuation circuit-breaking (`background-continuations.ts`, `subagent-continuations.ts`, `agent-ipc.ts`) through two fork islands while keeping all upstream defaults intact.

## 1. Scope

- **Subagent batch barrier** (`packages/agent-runtime/src/fork/subagent-batch-barrier.ts`):
  - Adds an optional root-only `delivery: "immediate" | "batch"` parameter on `Task` (wrapped via `withBatchDeliveryParam` and `withBatchDeliveryGuidance` so upstream literals stay untouched).
  - `"immediate"` (default) keeps upstream delivery behavior unchanged.
  - `"batch"` registers delegations in a per-`(sessionId, turnId)` barrier group inside `SubagentScheduler` (surviving `DesktopAgentRuntime` rebuilds). Reports are held until the launching turn seals (in `runtime.prompt`'s `finally`) and every group member settles, then enqueued together in launch order.
  - `TaskList` appends a concise waiting note (`formatBatchBarrierNote`) for settled root delegations still waiting for batch siblings or turn seal.
  - Suppressing a single batch sibling (`stop(..., ids, { suppressDelivery: true })`) removes it from the barrier and releases remaining settled members if the group is sealed and empty. `Stop All` (including pre-abort `suppressPendingDeliveries` in `sidecar.ts` before `runtime.abort()`), `suppressPendingDeliveries`, and `disposeSession` clear all barrier groups for the session.
- **Continuation guard and pause-on-trip** (`apps/desktop/electron/main/fork/continuation-guard.ts`):
  - Replaces the Main-process circuit breaker instance with `createForkContinuationCircuitBreaker` (leaving upstream's `createContinuationCircuitBreaker` and `MAX_CONSECUTIVE_AUTO_CONTINUATIONS === 8` untouched):
    - `FORK_MAX_CONSECUTIVE_AUTO_CONTINUATIONS = 30`
    - `FORK_MAX_CONSECUTIVE_IDENTICAL_FAILURES = 3`
    - `FORK_MAX_CONSECUTIVE_FAILURES = 5`
    - `FORK_RAPID_LOOP_WINDOW_MS = 60_000`
    - `FORK_MAX_CONTINUATIONS_PER_WINDOW = 8`
    - Trip-reason precedence: `identical_failures` > `consecutive_failures` > `rapid_loop` > `max_consecutive`.
  - Adds `withForkSubagentDeliveryNote(message, options?)` to shallow-clone both normal non-paused `background.kind === "subagent"` and paused-recovery `TaskReport` envelopes with a warning never to invoke `TaskReport` as a tool. When `options.turnId` is passed for paused recovery prepends, it also scopes `id` and `toolCallId` to `subagent-completion-${turnId}-${primaryId}` so a later batched retry cannot collide with an earlier failed recovery row.
  - Adds `createForkContinuationPauseManager` so tripping pauses continuations instead of calling `agent.suppressSubagentDeliveries` or `backgroundContinuations.fail` (and skips `onSettledNotify` in `background-continuations.ts` once tripped), emits a localized toast, and persists a visible transcript-only `role: "system"` row (no `modelSystem`).
  - On genuine user prompts (`!background && !modeOrigin`), `agent-ipc.ts` keeps the session paused and breaker tripped throughout validation, launch resolution, truncation, `beginTurn`, attachment prep, and claim (preventing coordinator races). When there is no truncation, it claims held subagent deliveries, persists and emits `prepended` with a turn-scoped ID right before `userMessage`, and passes `forkPrependCompletion` (excluded via `backgroundCompletionId: params.backgroundCompletion?.id ?? params.forkPrependCompletion?.id` in `sidecar.ts` on rebuild). Only when `sidecar.call("agent.prompt", ...)` returns `{ accepted: true }` does it call `resumeOnUserPrompt`, `recordUserPrompt`, and chunked idempotent `ack()` (100 IDs/chunk); incomplete or failed acks are queued into `subagentContinuations.rememberPendingAck` so `flushPendingAcks` retries before any future claim. Any failure before acceptance logs and calls `requeue()` while leaving pause/tripped state intact.
  - Pause state is also cleared on `agent.abort` with `scope === "all"` (not `scope === "turn"`), on session deletion (`register.ts`), and on shutdown (`dispose()`).
  - `sessionHasPendingBackgroundWork` ignores paused pending deliveries when `isBreakerPaused` returns `true` so Goal/Scheduled runs do not wedge while still honoring running subagents and yielded Bash tasks.
  - Adds four `forkTaskDock` keys across all 9 locale catalogs.

## 2. Constants and interfaces

| Component | Symbol | Purpose |
| --- | --- | --- |
| `subagent-batch-barrier.ts` | `SubagentBatchBarrier` | Pure `(sessionId, turnId)` barrier state machine |
| `subagent-batch-barrier.ts` | `withBatchDeliveryParam` / `withBatchDeliveryGuidance` | Root-only `Task` schema and description wrappers |
| `subagent-batch-barrier.ts` | `formatBatchBarrierNote` | Concise `TaskList` suffix while a batch report is held |
| `continuation-guard.ts` | `createForkContinuationCircuitBreaker` | Extended 4-rule circuit breaker with trip-reason precedence |
| `continuation-guard.ts` | `withForkSubagentDeliveryNote` | Shallow-clone `TaskReport` envelope note and turn-scoped recovery ID wrapper |
| `continuation-guard.ts` | `createForkContinuationPauseManager` | Idempotent pause, notice persistence, claim/ack/requeue manager |

## 3. E2E scenarios

#### E2E-SUBAGENT-batch-barrier-and-resume

- **Preconditions**: Root session in Agent mode with `maxSubagentDepth >= 2`.
- **Steps**: 1) Start two root `Task` calls with `delivery: "batch"` in one turn where the second finishes first. 2) Verify `Task` schema omits `delivery` for nested child scopes. 3) Verify `TaskList` reports waiting for siblings and no automatic continuation fires before the first finishes. 4) Let the first task complete and verify one batch delivery arrives in launch order `[first, second]`.
- **Expected**: Held reports count toward `outstandingDeliveryCount` and `hasActiveOrPending`, never fire early, and flush in launch order once the turn seals and all members settle.
- **Related specs**: This page; `01-subagent-depth.md`.
- **Status**: Covered by `packages/agent-runtime/src/fork/subagent-batch-barrier.test.ts` and `subagent-batch-barrier-runtime.test.ts`.

#### E2E-SUBAGENT-continuation-guard-pause-and-prepend

- **Preconditions**: Session trips `createForkContinuationCircuitBreaker` with pending subagent deliveries.
- **Steps**: 1) Trigger repeated failures or rapid continuations until the breaker trips. 2) Verify neither `agent.suppressSubagentDeliveries` nor `backgroundContinuations.fail` runs. 3) Verify a localized toast and visible non-`modelSystem` row are recorded. 4) Send a user prompt (without truncation) and verify held subagent reports prepend before the user message via `forkPrependCompletion` without duplicating on rebuilt runtimes.
- **Expected**: Zero silently dropped reports on circuit break, clean resume on user prompt, and chunked idempotent ack or requeue on failure.
- **Related specs**: This page.
- **Status**: Covered by `apps/desktop/test/fork-continuation-guard.test.mjs` and `packages/agent-runtime/src/fork/subagent-batch-barrier-runtime.test.ts`.
