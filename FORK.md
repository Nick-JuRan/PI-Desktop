# FORK.md — upstream files touched by the fork

Registry required by `FORK-STANDARD.md` D3. Every **upstream** file that differs from `vastsa/PI-Desktop` main in this fork, grouped by the fork feature that owns the change. Fork-only files (islands: `packages/*/src/fork/`, `apps/desktop/src/fork/`, `apps/desktop/electron/main/fork/`, `.agents/subagents/`, `.agents/skills/patent-*/`, `.agents/skills/prc-patent-law-system/`, `.agents/skills/agently-mail/`, `.agents/skills/grill-me/`, `.agents/.skill-lock.json`, `Extensions/` (fusion-search, classification-queryer, non-patent-search, patent-workflow), `docs/spec/90-fork/`, `docs/zh-CN/spec/90-fork/`, `apps/desktop/test/subagent-tool-catalog.test.mjs`, `apps/desktop/test/voice-ipc-contract.test.mjs`, `apps/desktop/test/fork-subagent-document-cap.test.mjs`, `packages/shared/src/subagent-tools.ts`, `apps/desktop/src/components/settings/subagent-presets.ts`, `packages/shared/src/fork/no-builtin-subagents*.ts`, `apps/desktop/src/fork/no-builtin-subagents.ts`, `apps/desktop/test/fork-no-builtin-subagents.test.mjs`, `apps/desktop/src/fork/delegate-rows/`, `apps/desktop/test/fork-delegate-rows-unload.test.mjs`, `apps/desktop/test/fork-delegate-live-gate.test.mjs`, `packages/agent-runtime/src/fork/nested-delegation-convergence.ts`, `packages/agent-runtime/src/fork/nested-delegation-convergence*.test.ts`, `packages/agent-runtime/src/extensions/catalog-probe-ui*.ts`, `apps/desktop/electron/main/ipc/session-read-bounds.ts`, `apps/desktop/src/lib/conversation-read.ts`, `apps/desktop/src/lib/tool-result-display.ts`, `apps/desktop/test/conversation-read.test.mjs`, `apps/desktop/test/delegate-rows-on-demand.test.mjs`, `apps/desktop/test/session-read-bounds.test.mjs`, `apps/desktop/test/tool-result-display.test.mjs`, `apps/desktop/test/fork-replay-display-cap.test.mjs`, `apps/desktop/test/fork-continuation-guard.test.mjs`, `packages/agent-runtime/src/fork/subagent-batch-barrier.ts`, `packages/agent-runtime/src/fork/subagent-batch-barrier*.test.ts`, `crates/host-core/src/fork/`, `packages/agent-runtime/src/fork/plugin-parallel-policy.ts`, `packages/agent-runtime/src/fork/plugin-parallel-policy.test.ts`, `FORK-STANDARD.md`, this file) are not listed because they cannot conflict.

How to use it: (1) it shows the conflict surface at a glance — the fewer rows and the smaller the numbers, the cleaner every upstream sync; (2) during a sync, a conflicting file that is **not** listed here is resolved by taking upstream's version (`FORK-STANDARD.md` C2); (3) every PR that touches an upstream file updates this table. `hook` = a few added lines only (an import statement, a call, a spread, a note). `integration point` = the fork had to change upstream lines; each is a candidate to shrink into a hook or to send upstream as a `fix`.

Feature pages: `docs/spec/90-fork/`. Generated against `upstream/main` = `7e463dcb8`; regenerate the raw list with the command at the end.

## subagent depth

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/src/features/chat/transcript/SubagentDetail.tsx` | +51 −11 | integration point | feat: 引入子代理深度、子代理工具调用选择; perf 2026-12-22: wrapped `SubagentTopologyNode` and `SubagentTopology` in `memo(...)` (Style 2 layout preserved) |
| `apps/desktop/src/features/chat/transcript/ToolRow.tsx` | +40 −11 | integration point | feat: 引入子代理深度、子代理工具调用选择; sync 2026-12-01: upstream extracted the fork's elapsed-clock logic into `delegation-node.ts` (`useDelegationNode` now returns `duration`), so the fork's copy of that block was dropped (C2.8); the remaining delta is the delegate-rows-on-demand effect (with a fork-only `useEffect` import), the unload-on-collapse hook (2026-12-14, 90-fork/07 §2), the nested `SubagentRunRows` recursion, `role="group"`, and `scrollable={false}`; perf 2026-12-22: narrowed `activeWorkPanelTabId` selector to boolean `panelOpen` and switched `delegateRowsMissing` to `delegateBodyItemsMissing` + `delegateCallNeedsHydration` |
| `apps/desktop/src/features/settings/SettingsDestinationContent.tsx` | +4 −1 | hook | fix(voice): pass settings state to voice panel; sync 2026-11-23: upstream's settings dialog work (#2432) moved the per-tab renders and the settings-recovery gate out of `SettingsPage.tsx` into this new file, so the fork's two hooks moved with them — `"subagents"` now sits in `SETTINGS_BACKED_TABS` and the `tab === "subagents"` render passes `settings`/`saveSettings` to the fork's `AgentSubagentsPage`; `SettingsPage.tsx` is back to upstream's exact version and left this table |
| `apps/desktop/src/lib/api.ts` | +29 −0 | integration point | refactor(fork): isolate subagent-depth into fork-owned modules |
| `apps/desktop/test/mode-definitions-renderer.test.mjs` | +2 −0 | hook (test whitelist, B4) | sync 2026-11-09: upstream's new strict-specifier loader for `api.ts` must know `@pi-desktop/shared/fork` |
| `scripts/e2e-transcript-anchor-repair.mjs` | +1 −0 | hook (esbuild alias, B4) | sync 2026-11-23: upstream's transcript changes pulled `lib/api.ts` into this fixture's bundle graph for the first time, so the script's `@pi-desktop/shared` source alias needs the fork's `@pi-desktop/shared/fork` subpath alias beside it (as `mode-run-elapsed.test.mjs` already has) |
| `scripts/e2e-project-file-manager-tab.mjs` | +1 −0 | hook (esbuild alias, B4) | sync 2026-12-01: upstream's new #2607 fixture bundles `useAppStore` → `lib/api.ts`, so its bare `@pi-desktop/shared` alias needs the fork subpath alias; the step that runs it is still in the pending `ci.yml` diff |
| `apps/desktop/src/lib/assistant-turns.ts` | +64 −21 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `apps/desktop/src/lib/settings-search.ts` | +3 −0 | hook | feat: 引入子代理深度、子代理工具调用选择 |
| `apps/desktop/src/lib/subagent-topology.ts` | +103 −13 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `apps/desktop/src/lib/turn-process.ts` | +11 −1 | integration point | fix(merge): restore activity issue projection import |
| `apps/desktop/src/styles/extensions.css` | +116 −0 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `apps/desktop/src/styles/messages.css` | +67 −2 | integration point | feat: 引入子代理深度、子代理工具调用选择; fix 2026-11-17: upstream `1e7239640` (#2350) replaced the full-height `.subagent-topology-agents::before` stem with per-card `.subagent-topology-node::after` segments, so the fork's branch/children rules were rebuilt on those segments (branch-level first/last ends, a `.subagent-topology-children::after` continuation past nested lists, nested first child reaching the parent card); verified with a headless-browser port of upstream's `test/fixtures/subagent-connector-layout.html` for the fork's wrapper DOM |
| `apps/desktop/test/agent-capability-settings.test.mjs` | +4 −1 | hook | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue |
| `apps/desktop/test/assistant-turns.test.mjs` | +116 −0 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `apps/desktop/test/subagent-topology.test.mjs` | +88 −0 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `apps/desktop/test/subagent-transcript.test.mjs` | +24 −1 | integration point | feat: 引入子代理深度、子代理工具调用选择; fix 2026-11-17: the nested-stem assertion follows the rebuilt rule (`.subagent-topology-children::after`); perf 2026-12-08: the reload-repair source contract follows the registered append/replacement shape of the tool_end handler |
| `crates/host-core/src/rpc/mod.rs` | +130 −16 | integration point | feat: 引入子代理深度、子代理工具调用选择; sync 2026-12-03: upstream moved `session.get` / `session.historyPage` / `session.restoreContext` / `session.getMetadata` into the new `rpc/session_restore.rs`, so the fork's windowed-read parsing (`topLevelOnly` / `delegateOf`) moved there and this file keeps upstream's slim arms; perf 2026-12-08 (candidates to send upstream): `RESERVED_CONTROL_SLOTS` keeps tool executions off the last 4 RPC slots so abort/settle control RPCs stop starving into -32029, and `command_shell_catalog_unlocked` moves the Bash shell PATH probe off the state lock at both tools.execute sites; 2026-12-29 (delta +12 −7): route `MAX_IN_FLIGHT_RPC` to `FORK_MAX_IN_FLIGHT_RPC` (64) and admit `plugin_local_patent_workflow_*` / `plugin_local_fusion_search_*` via isolated `fork::plugin_concurrency` lanes (`AdmittedToolPermit`) |
| `packages/agent-runtime/src/delegation-chain.test.ts` | +52 −0 | hook | fix(subagents): bound resumable chains per direct parent |
| `packages/agent-runtime/src/delegation-chain.ts` | +22 −2 | integration point | feat: 引入子代理深度、子代理工具调用选择; fix(subagents): bound resumable chains per direct parent |
| `packages/agent-runtime/src/delegation-history.ts` | +11 −0 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `packages/agent-runtime/src/runtime.test.ts` | +278 −0 | integration point | feat: 引入子代理深度、子代理工具调用选择; 2026-12-14: the depth-0 test asserts the job controls stay |
| `packages/agent-runtime/src/runtime.ts` | +870 −271 (vs `upstream/main` `8fa0fbf48`; PR-A delta +63 −15 vs `d142168ef`; 2026-12-29 delta +3 −2; 2026-12-31 delta +15 −3) | integration point | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue; 2026-12-22: wired `createNestedChildConvergenceHook` (filtering `priorSettledChildIds` on resume), wrapped `TaskWait` timeout note with `withNestedTaskWaitTimeoutNote`, deferred nested `publishDelegationSettlement` after `onEvent` using `buildNestedTaskMessage` (`id: event.toolCallId`, preserving timing/usage), and routed host tool JSON through `serializeHostToolContent` (90-fork/01, 90-fork/07); 2026-12-23: set `suppressDelivery: true` on depth>1 nested children, steer nested `Task` start text to `TaskWait`, and gate `TaskList` `reportPending` on root scope so nested runs never enter root auto-delivery; 2026-12-24 (90-fork/11): root-only `withBatchDeliveryParam`/`withBatchDeliveryGuidance`, `registerBatchMember`, `sealBatchTurn`, `formatBatchBarrierNote`, and `forkPrependCompletion` (with `fullEntries` dedupe and `extensionBeforeAgentStart` throw retention); 2026-12-29: wire `forkPluginToolExecutionMode` in `execPluginToolDef` and `rebuildToolCatalog`; 2026-12-31: added `toolDispatchRevoked` on `DelegationRecord`, inherited `delegateTurnId` (`delegateExecution.getStore()?.turnId ?? this.turnId`) for `taskTurnId` and `SubagentRun`, set `toolDispatchRevoked` in `abortRunningDelegations` when suppressing delivery, and marked descendant `stopRequested` before `notifyStatusChanged` in `stopSubagents` |
| `packages/agent-runtime/src/sidecar.ts` | +101 −8 (vs `upstream/main` `8fa0fbf48`; PR-A delta +4 −1 vs `d142168ef`) | integration point | refactor(fork): isolate subagent-depth into fork-owned modules; sync 2026-11-09 dropped the fork's unused `MAX_INLINE_IMAGE_BYTES` import when upstream removed `normalizeMode` from the same import list; 2026-12-14: the catalog probe disposes its runner in a `finally`; 2026-12-24 (90-fork/11): `forkPrependCompletion` forwarding & `backgroundCompletionId` exclusion on restore, pre-abort `suppressPendingDeliveries` on `scope === "all"` |
| `packages/agent-runtime/src/subagent.test.ts` | +13 −0 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `packages/agent-runtime/src/subagent.ts` | +49 −7 (2026-12-29 delta +2 −4) | integration point | feat: 引入子代理深度、子代理工具调用选择; sync 2026-12-01: upstream's `writeScope`/`scopeRule` option and untrusted-delimiter paragraph sit beside the fork's `parentLabel`/`canDelegate`, and the final-message sentence keeps the fork's "your direct parent" wording; 2026-12-22: optional `awaitPendingChildren` idle-convergence hook (clears `lastReportText`/`lastReportTruncated` on resume; fails with `SUBAGENT_UNFINISHED_CHILDREN` if max resumes exceeded) (90-fork/01); 2026-12-29: delegate tool execution mode routed through `resolveDelegateToolExecutionMode` (`fork/plugin-parallel-policy.ts`) |
| `packages/host-runtime/src/agent-sidecar.ts` | +9 −4 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `packages/host-runtime/src/launch-resolver.ts` | +3 −0 | hook | refactor(fork): isolate subagent-depth into fork-owned modules |
| `packages/shared/src/types/settings.ts` | +2 −0 | hook | feat: 引入子代理深度、子代理工具调用选择 |
| `scripts/e2e/transcript-render.tsx` | +17 −2 | integration point | fix(e2e): adapt desktop scenarios to upstream UI changes |

## subagent tool selection

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/electron/main/agent-extensions.ts` | +24 −0 | integration point | feat(subagents): discover trusted extension tools dynamically |
| `apps/desktop/electron/main/index.ts` | +48 −23 (vs `upstream/main` `8fa0fbf48`; PR-A delta +23 −1 vs `d142168ef`) | integration point | fix(voice): complete local dictation integration; 2026-12-24 (90-fork/11): fork-only import, instantiate `forkContinuationBreaker` / `forkPauseManager` (with lazy `emitAgentEvent` and `onAckPending`), wire into `createAsyncContinuationServices`, `registerIpcHandlers`, and `disposeContinuations` |
| `apps/desktop/electron/main/ipc/register.ts` | +24 −0 (vs `upstream/main` `8fa0fbf48`; PR-A delta +2 −0 vs `d142168ef`) | hook | subagent tool-catalog channel pass-through (previously misattributed to the voice fix); 2026-12-14: a deleted session clears its agent-extension reports; 2026-12-24 (90-fork/11): clear pause state on session delete and forward `forkPauseManager` to `registerAgentIpc` |
| `apps/desktop/electron/main/ipc/skills-ipc.ts` | +9 −0 | integration point | refactor(fork): isolate subagent-depth into fork-owned modules |
| `apps/desktop/electron/main/plugin-runtime.ts` | +4 −3 | hook | feat(subagents): discover trusted extension tools dynamically — the probe note in the `registerAgentExtensions` doc comment; 2026-12-14: the unregistered NOT_FOUND rewrite of unmatched reveal paths was reverted to upstream's null fallback |
| `apps/desktop/electron/main/runtime/session-launch.ts` | +172 −1 | integration point | refactor(fork): isolate subagent-depth into fork-owned modules; sync 2026-10-26 restored upstream's `../oauth` import position (the fork had moved it, which conflicted); sync 2026-11-17: upstream re-sorted its imports, so the fork's `TrustedExtensionLoadReport` / `TrustedExtensionSpec` types and the `AgentExtensionBridge` import moved into the fork-only import block at the top of the file (B3); 2026-12-14: the subagent tool catalog passes the launch path's disabled builtin-skill ids so Settings cannot offer a ghost grant |
| `apps/desktop/electron/main/runtime/tool-binding.ts` | +3 −0 | integration point | sync 2026-12-22: upstream moved tool definition mapping out of `session-launch.ts` into `tool-binding.ts`, so the fork's `source: "plugin"` / `pluginId` / `source: "mcp"` fields moved here |
| `apps/desktop/electron/main/runtime/sidecar.ts` | +20 −34 | integration point | feat: 引入子代理深度、子代理工具调用选择; perf 2026-12-08: one-line hook caps the persisted-row replay through `electron/main/fork/replay-display-cap.ts` (spec 90-fork/07); perf 2026-12-22: `emitAgentEvent(capLiveEventForDisplay(envelope))` caps live `tool_end`/`tool_update` IPC payloads (preserving `TaskWait` metadata and guarding cycles/depth) without mutating persistence |
| `apps/desktop/src/components/settings/AgentSubagentsPage.tsx` | +73 −4 | integration point | refactor(fork): isolate subagent-depth into fork-owned modules; sync 2026-12-14: upstream's import reshuffle (`Tooltip`) landed beside the fork's `SettingsMenuSelect` / settings-primitives imports |
| `apps/desktop/src/components/settings/SubagentEditorSheet.tsx` | +217 −28 | integration point | refactor(fork): isolate subagent-depth into fork-owned modules; fix(subagents): raise the editor's MAX_SUBAGENT_BYTES to 64 KiB to match host-core — the one extra replaced upstream line is the constant (upstream 32 KiB), pinned to the Rust value by `apps/desktop/test/fork-subagent-document-cap.test.mjs` |
| `apps/desktop/test/agent-extensions.test.mjs` | +14 −8 | integration point | feat(subagents): discover trusted extension tools dynamically |
| `apps/desktop/test/session-collaboration-ipc.test.mjs` | +2 −0 | hook | refactor(i18n): keep fork strings in one block per locale file |
| `apps/desktop/test/subagent-editor-helpers.test.mjs` | +17 −0 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `apps/desktop/test/subagent-editor-presets.test.mjs` | +7 −3 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `apps/desktop/test/subagent-model-launch.test.mjs` | +1 −0 | hook | feat(subagents): discover trusted extension tools dynamically |
| `apps/desktop/test/subagent-wiring.test.mjs` | +32 −0 | integration point | feat(subagents): discover trusted extension tools dynamically |
| `crates/host-core/src/user_subagents.rs` | +91 −1 | integration point | feat: 引入子代理深度、子代理工具调用选择; feat(subagents): raise MAX_SUBAGENT_BYTES to 64 KiB — the one replaced upstream line is the constant (upstream 32 KiB), the rest is its regression test |
| `packages/shared/package.json` | +4 −0 | hook | refactor(fork): isolate subagent-depth into fork-owned modules |
| `packages/shared/src/index.ts` | +1 −0 | hook | feat: 引入子代理深度、子代理工具调用选择 |
| `packages/shared/src/protocol.ts` | +1 −0 | hook | feat: 引入子代理深度、子代理工具调用选择; sync 2026-12-01: the fork delta is down to the single `subagentToolCatalog` channel constant |
| `packages/shared/src/subagent-definition.test.ts` | +65 −0 | integration point | refactor(fork): isolate subagent-depth into fork-owned modules |
| `packages/shared/src/subagent-definition.ts` | +69 −7 | integration point | refactor(fork): isolate subagent-depth into fork-owned modules; feat(subagents): raise MAX_SUBAGENT_CONCURRENCY to 50 |

## i18n fork block (depth + tool-selection strings)

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `packages/i18n/src/locales/de/index.ts` | +111 −1 (vs `upstream/main` `8fa0fbf48`; PR-A +8 −0) | hook (top-of-file block + 3 spreads) | refactor(i18n): keep fork strings in one block per locale file; 2026-12-24: `forkTaskDock` |
| `packages/i18n/src/locales/en/index.ts` | +110 −1 (vs `upstream/main` `8fa0fbf48`; PR-A +8 −0) | hook (top-of-file block + 3 spreads) | refactor(i18n): keep fork strings in one block per locale file; 2026-12-24: `forkTaskDock` |
| `packages/i18n/src/locales/es/index.ts` | +111 −1 (vs `upstream/main` `8fa0fbf48`; PR-A +8 −0) | hook (top-of-file block + 3 spreads) | refactor(i18n): keep fork strings in one block per locale file; 2026-12-24: `forkTaskDock` |
| `packages/i18n/src/locales/fr/index.ts` | +111 −1 (vs `upstream/main` `8fa0fbf48`; PR-A +8 −0) | hook (top-of-file block + 3 spreads) | refactor(i18n): keep fork strings in one block per locale file; 2026-12-24: `forkTaskDock` |
| `packages/i18n/src/locales/ko/index.ts` | +111 −1 (vs `upstream/main` `8fa0fbf48`; PR-A +8 −0) | hook (top-of-file block + 3 spreads) | refactor(i18n): keep fork strings in one block per locale file; 2026-12-24: `forkTaskDock` |
| `packages/i18n/src/locales/pt-BR/index.ts` | +111 −1 (vs `upstream/main` `8fa0fbf48`; PR-A +8 −0) | hook (top-of-file block + 3 spreads) | refactor(i18n): keep fork strings in one block per locale file; 2026-12-24: `forkTaskDock` |
| `packages/i18n/src/locales/tr/index.ts` | +111 −1 (vs `upstream/main` `8fa0fbf48`; PR-A +8 −0) | hook (top-of-file block + 3 spreads) | refactor(i18n): keep fork strings in one block per locale file; 2026-12-24: `forkTaskDock` |
| `packages/i18n/src/locales/zh-CN/index.ts` | +111 −1 (vs `upstream/main` `8fa0fbf48`; PR-A +8 −0) | hook (top-of-file block + 3 spreads) | refactor(i18n): keep fork strings in one block per locale file; 2026-12-24: `forkTaskDock` |
| `packages/i18n/src/locales/zh-TW/index.ts` | +111 −1 (vs `upstream/main` `8fa0fbf48`; PR-A +8 −0) | hook (top-of-file block + 3 spreads) | refactor(i18n): keep fork strings in one block per locale file; 2026-12-24: `forkTaskDock` |

## fork documentation hooks

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `docs/.vitepress/config.mts` | +1 −0 | hook | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue |
| `docs/spec/03-runtime/02-agent-runtime.md` | +2 −0 | hook | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue |
| `docs/spec/04-ux/08-component-spec.md` | +11 −0 | hook | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue |
| `docs/spec/NAV.md` | +15 −0 (vs `upstream/main` `8fa0fbf48`; PR-A +1 −0) | hook | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue; +1 row for `10-patent-workflow.md`; +1 row for `11-subagent-batch-barrier-and-continuation-guard.md` |

## follow-scroll release (middle pan + streamed wheel-up)

Spec: `docs/spec/90-fork/08-follow-scroll-release.md`. Island: `apps/desktop/src/fork/follow-scroll/release.ts` + `apps/desktop/test/fork-follow-scroll-release.test.mjs`.

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/src/hooks/use-follow-scroll.ts` | +16 −0 | hook (fork import + one effect) | fix(transcript): release follow for middle-button pans and streamed wheel-ups; 2026-12-14: the island's gesture mark also releases a held disclosure anchor |
| `apps/desktop/src/features/chat/transcript/hooks/useTranscriptScroll.ts` | +15 −0 | hook (fork import + one effect) | fix(transcript): release follow for middle-button pans and streamed wheel-ups; 2026-12-14: same anchor release, and the effect sits after the anchor hook it reads |

## no builtin subagents

Spec: `docs/spec/90-fork/09-no-builtin-subagents.md`. Islands: `packages/shared/src/fork/no-builtin-subagents.ts` (+ test), `apps/desktop/src/fork/no-builtin-subagents.ts`, `apps/desktop/test/fork-no-builtin-subagents.test.mjs`.

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/electron/main/runtime/session-launch.ts` | (row above grows by +2) | hook | feat(fork): ship no builtin subagents — `stripBuiltinSubagents` rides the loader promise at the launch catalog |
| `apps/desktop/electron/main/ipc/skills-ipc.ts` | (row above grows by +2) | hook | feat(fork): ship no builtin subagents — same strip on the capability catalog IPC |
| `packages/host-runtime/src/launch-resolver.ts` | (row above grows by +1) | hook | feat(fork): ship no builtin subagents — same strip on the pi-host launch catalog |
| `apps/desktop/src/components/settings/subagent-settings.ts` | +8 −4 | hook | feat(fork): ship no builtin subagents — `forkBuiltinSubagentRows` wraps the catalog rows and the fallback rows |

## windows portability / test-gate adaptations

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/electron/main/logger.ts` | +47 −14 | integration point | fix(desktop): make Windows build and test gates portable; perf 2026-12-08 (candidate to send upstream): per-root redaction regexes are compiled once, `boundData` no longer re-redacts the already-redacted payload, the channel mkdir runs once (with an append retry recovering a removed dir), and the console mirror reuses the serialized line |
| `apps/desktop/electron/main/runtime/lifecycle.ts` | +3 −0 | hook | fix(electron): keep runtime entry within architecture budget |
| `apps/desktop/test/plugin-restore-notifies-renderer.test.mjs` | +1 −0 | hook | fix(sync): stub the fork network-notice hook in upstream's lifecycle test |
| `apps/desktop/package.json` | +2 −2 | hook | fix(desktop): make Windows build and test gates portable; fix 2026-12-08: `build.publish[0].owner` points at `Nick-JuRan` so electron-updater's baked `app-update.yml` reads the fork's releases, not upstream's |
| `apps/desktop/test/chat-error-message.test.mjs` | +1 −2 | hook | fix(desktop): make Windows build and test gates portable |
| `apps/desktop/test/extensions-page.test.mjs` | +4 −1 | hook | fix(desktop): make Windows build and test gates portable |
| `apps/desktop/test/helpers/domain-source.mjs` | +6 −2 | hook | fix(desktop): make Windows build and test gates portable |
| `apps/desktop/test/icon-tooltip.test.mjs` | +1 −1 | hook | fix(test): tolerate CRLF in tooltip source check |
| `apps/desktop/test/macos-release-verification.test.mjs` | +13 −11 | integration point | fix(desktop): make Windows build and test gates portable; sync 2026-11-09 wrapped upstream's two new `stapler validate` retry tests in `macosTest` like every other test in the file |
| `apps/desktop/test/macos-signing-diagnostics.test.mjs` | +8 −6 | integration point | fix(desktop): make Windows build and test gates portable |
| `apps/desktop/test/macos-signing-watchdog.test.mjs` | +14 −12 | integration point | fix(desktop): make Windows build and test gates portable |
| `apps/desktop/test/plugin-websocket.test.mjs` | +13 −4 | integration point | fix(desktop): make Windows build and test gates portable |
| `apps/desktop/test/remote-host-bootstrap-script.test.mjs` | +6 −4 | integration point | fix(desktop): make Windows build and test gates portable |
| `apps/desktop/test/remote-host-ssh-password.test.mjs` | +7 −5 | integration point | fix(desktop): make Windows build and test gates portable |
| `apps/desktop/test/remote-host-ssh-transport.test.mjs` | +11 −9 | integration point | fix(desktop): make Windows build and test gates portable |
| `apps/desktop/test/runtime-build-contract.test.mjs` | +2 −1 | hook | fix(desktop): make Windows build and test gates portable; sync 2026-11-23: upstream `6ca3226a0` adopted the fork's double-quoted pnpm filter, so the remaining fork delta in the expected `build:deps` string is `--fail-if-no-match` only |
| `apps/desktop/test/session-message-presentation.test.mjs` | +1 −0 | hook | fix(test): stub transcript timestamp in presentation fixture |
| `apps/pi-host/src/config.test.ts` | +4 −4 | integration point | fix(desktop): make Windows build and test gates portable |
| `apps/pi-host/src/host-operations.test.ts` | +2 −2 | hook | fix(desktop): make Windows build and test gates portable |
| `apps/pi-host/src/host-operations.ts` | +6 −1 | integration point | fix(desktop): make Windows build and test gates portable; sync 2026-11-17: upstream reformatted the `REMOTE_PATH_FORBIDDEN` throw, the fork keeps its `relative()`/`sep` containment check |
| `crates/host-core/src/mcp_servers/tests.rs` | +2 −1 | hook | fix(desktop): make Windows build and test gates portable |
| `crates/host-core/src/sessions/fork_files.rs` | +6 −1 | hook | merge resolution |
| `crates/host-core/src/user_skills/tests.rs` | +1 −1 | hook | fix(desktop): make Windows build and test gates portable |
| `docs/architecture/allowlist.json` | +2 −0 | hook | architecture-size exemptions for pt-BR locale/changelog, which the fork's i18n block pushes past the growth gate; the Mid-Autumn scene entry left with the scene (upstream removed it, residue dropped 2026-12-14) |
| `scripts/e2e-image-chat.mjs` | +4 −3 | integration point | fix(e2e): adapt desktop scenarios to upstream UI changes; sync 2026-12-03: the Mid-Autumn overlay dismissal left with the scene (upstream removed it); the conflict hunk takes upstream's generic first-launch dismissal (C2.8) |
| `scripts/e2e-keep-awake.mjs` | +55 −21 | integration point | fix(e2e): align portable release and restart checks; 2026-12-14: the Mid-Autumn overlay dismissal and its diagnostics left with the scene (upstream removed it) |

## voice (upstream feature; fork carries an IPC channel fix — candidate to send upstream)

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/electron/main/voice-service.ts` | +4 −2 | hook | fix(voice): complete local dictation integration |

## transcript reads / history pages (bounded renderer reads, top-level history pages, delegate rows on open)

Sync 2026-11-02: upstream re-implemented the host-side delete / unanswered-prompt undo / prefix-free revision activation; the fork now uses upstream's versions of those three paths (B1.2), so `delete-message-preserves-transcript.test.mjs` and `transcript-style.test.mjs` left this table and the rows below shrank. Status note in `docs/spec/90-fork/07`. Sync 2026-12-01: upstream rebuilt the delegation turn shape (`SubagentTranscriptTurn` now carries `call`/`messages`/`reply`), so `apps/desktop/src/lib/subagent-transcript.ts` left this table (fork takes upstream's version, C2.8); the on-demand read in `SubagentTranscriptTab.tsx` and its island test now key off `turn.messages.length === 0` and `turn.call.toolCallId`.

Spec: `docs/spec/90-fork/07-transcript-reads-and-history-pages.md`. Islands: `apps/desktop/electron/main/ipc/session-read-bounds.ts`, `apps/desktop/src/lib/conversation-read.ts`, `apps/desktop/src/lib/tool-result-display.ts` and their tests.

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/electron/main/ipc/session-ipc.ts` | +18 −17 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); 2026-12-14: the revision activation reply keeps its rebuilt transcript in main — the renderer re-reads a bounded window (90-fork/07 §1) |
| `apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx` | +29 −27 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); sync 2026-12-01: the effect reads `sessionId` from upstream's new surface props and the missing-turn test moved to `turn.messages`/`turn.call.toolCallId`; perf 2026-12-22: checks `delegateCallNeedsHydration` + `hasLoadedDelegateBodyRows` and gates fetch on `workPanelOpen` (90-fork/07 §2) |
| `apps/desktop/src/features/chat/transcript/ChatTranscript.tsx` | +7 −4 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/src/lib/remote-project-session.ts` | +5 −1 | hook | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/src/lib/transcript-reading.ts` | +7 −0 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/src/stores/app-state.ts` | +8 −0 | hook | PR #51–#56 (bounded transcript reads, top-level history pages); 2026-12-14: `unloadDelegateRows` type (90-fork/07 §2) |
| `apps/desktop/src/stores/runtime/session-runtime.ts` | +92 −21 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); 2026-12-14: bounded `loadFullSessionMessages`; sync 2026-12-15: kept upstream's `fullReads` refcount pin + `finally` trim; 2026-12-22: copied `parentToolCallId`/`nestedParentToolCallId`/`agentName` on background `tool_end` |
| `apps/desktop/src/stores/runtime/transcript-action.ts` | +36 −9 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/src/stores/runtime/transcript-reading-runtime.ts` | +6 −0 | hook | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/src/stores/slices/events-slice.ts` | +113 −74 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); perf 2026-12-08: registered append/replacement snapshot updates; perf 2026-12-22: live Type S/B delegate gating (`live-gate.ts`) and single-pass frame flush (`batch-flush.ts`) (90-fork/07 §2) |
| `apps/desktop/src/stores/slices/session-slice.ts` | +2 −0 | hook | PR #51–#56 (bounded transcript reads, top-level history pages); sync 2026-12-14: upstream's new `sessionPreviews.prefetch` (bounded 30-message, byte-capped preview) replaced `prefetchSession`, so the fork's bounded-prefetch hook left with it (C2.8); the two `topLevelOnly` hooks on `selectSession` reads remain |
| `apps/desktop/src/stores/slices/transcript-slice.ts` | +235 −35 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); 2026-12-14: `unloadDelegateRows` and in-flight abort guard; 2026-12-22: `loadDelegateRows` merges via `mergeFetchedDelegateRows` + clears `needsHydration`, `unloadDelegateRows` marks `needsHydration` and checks `workPanelOpen`/`workPanelContexts` for `pinnedCalls` (90-fork/07 §2) |
| `apps/desktop/src/stores/slices/work-panel-slice.ts` | +27 −0 | hook | 2026-12-14: closed `subagent:` tab unloads its chain's fetched delegate rows; 2026-12-22: `collapseWorkPanel` also unloads active `subagent:` tabs (90-fork/07 §2) |
| `apps/desktop/src/stores/runtime/session-previews.ts` | +4 −1 | hook | 2026-12-14: upstream's speculative preview reads the top-level space, so its promoted window offsets match the transcript's paging coordinates |
| `apps/desktop/src/lib/composer-smart-stop.ts` | +3 −0 | hook | 2026-12-14: the last-user scan skips a delegate's internal user rows (`parentToolCallId`) |
| `apps/desktop/test/delete-message-preserves-transcript.test.mjs` | +3 −3 | hook | 2026-12-14: the #1614 source contract follows the `readActionWindow` hydration |
| `apps/desktop/test/full-transcript-refresh-race.test.mjs` | +5 −4 | hook | 2026-12-14: assertions follow `loadFullSessionMessages`'s `{messages, window}` shape and truthful window |
| `apps/desktop/test/native-pi-sessions.test.mjs` | +19 −7 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/test/remote-mvp-renderer.test.mjs` | +1 −1 | hook | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/test/mode-run-elapsed.test.mjs` | +1 −1 | hook (esbuild alias, B4) | sync 2026-11-17: upstream's esbuild-bundled renderer test aliases `@pi-desktop/shared` to the source tree, so the fork's `@pi-desktop/shared/fork` subpath needs its own alias (as `remote-mvp-renderer.test.mjs` already has; left failing by the 2026-11-16 sync) |
| `apps/desktop/test/session-fork-running.test.mjs` | +2 −0 | hook | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/test/transcript-reading.test.mjs` | +52 −24 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/test/bounded-history-mutations.test.mjs` | +60 −29 | integration point | sync 2026-11-02: strict-specifier whitelist for the fork modules; 2026-12-14: whitelist for `fork/delegate-rows/unload` + `session-transcript-updates`, and the harness mocks follow the bounded read surface (`readActionWindow`/`readSettledTail`, `{messages, window}`); 2026-12-22: B4 whitelist stub for `../../fork/delegate-rows/live-gate` |
| `apps/desktop/test/session-list-runtime.test.mjs` | +1 −0 | hook (test whitelist, B4) | sync 2026-11-02: same for `./session-read-bounds` |
| `apps/desktop/test/mode-session-create.test.mjs` | +1 −0 | hook (test whitelist, B4) | sync 2026-11-13: upstream's new strict-specifier loader for `session-ipc.ts` must know `./session-read-bounds` |
| `apps/desktop/test/session-delete-running-guard.test.mjs` | +2 −0 | hook (test whitelist, B4) | sync 2026-11-17: same for upstream's `session-ipc.ts` loader test added in #2292 (left failing by the 2026-11-16 sync) |
| `apps/desktop/test/browser-tab-restore.test.mjs` | +4 −1 | hook (test whitelist, B4) | PR #98 (2026-12-14): strict-specifier stub for `../../fork/delegate-rows/unload` and `unloadDelegateRows`/`messages` state fields |
| `apps/desktop/test/work-panel-width-preference.test.mjs` | +1 −0 | hook (test whitelist, B4) | sync 2026-12-15 (PR #99): strict-specifier stub for `../../fork/delegate-rows/unload` added to `work-panel-slice.ts` in PR #97 |
| `crates/host-core/src/rpc/session_restore.rs` | +59 −0 | integration point | sync 2026-12-03: upstream's new session-restore module carries the fork's `topLevelOnly` / `delegateOf` parsing and validation (moved out of `rpc/mod.rs`); the fork params reject `messageRevision` snapshots |
| `crates/host-core/src/sessions.rs` | +277 −35 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); perf 2026-12-08 (candidate to send upstream): `indexed_message_record` resolves the row via `find_message_position` + a one-message window instead of 64-line tail windows that deserialized every delegate row per Task settle; sync 2026-12-03: upstream's `get_session_with_snapshot` (messageRevision windows) hosts the fork's coordinate spaces — the fork `positions` replace upstream's physical range, a snapshot bounds the full space via `partition_point`, and the snapshot end rides into `read_transcript_lines_with_layout` |
| `crates/host-core/src/transcripts.rs` | +59 −16 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); perf 2026-12-08 (candidate to send upstream): `update_message`'s rewrite pass byte-prefilters lines on the id before the per-line JSON parse (same trick as `read_tool_call`); sync 2026-11-09 ported upstream `32b86f49d`'s tail-window fix (`window_end = file_len` when the window ends at the last message) onto the fork's positions-based `read_transcript_lines_with_layout`; sync 2026-12-03: the fork fn gained upstream's `snapshot_end` (frozen-prefix bound + `window_end = snapshot_end - 1` on a tail), and upstream's `read_transcript_snapshot_window` builds a contiguous positions range and delegates to it |
| `crates/host-core/src/transcripts/layout.rs` | +112 −3 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); sync 2026-12-03: the fork's `message_parent` / `top_level_positions` / `delegate_positions` sit after upstream's new `canonical_positions` / `window_revision` in the same impl block |
| `crates/host-core/src/transcripts_layout_tests.rs` | +83 −2 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); sync 2026-12-03: the fork test passes `snapshot_end: None` |
| `docs/spec/03-runtime/01-ipc-protocol.md` | +22 −6 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `docs/spec/03-runtime/04-data-storage.md` | +10 −1 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `docs/spec/03-runtime/06-host-rpc-protocol.md` | +11 −2 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `scripts/e2e-transcript-cache.mjs` | +25 −2 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |

## perf: subagent-heavy session lag (2026-12-08)

Verified fixes for the dev-build and hot-path costs that made delegate-heavy sessions stall (debug deps at opt-level 0, per-settle whole-file JSON parses, uncapped tool replays, per-line logger regex rebuilds, O(N²) outbox drains). Every row is a candidate to send upstream as a `perf`/`fix`. Island: `apps/desktop/electron/main/fork/replay-display-cap.ts` + `apps/desktop/test/fork-replay-display-cap.test.mjs` (registered in the 90-fork/07 spec). Related deltas folded into existing rows above: `rpc/mod.rs`, `sessions.rs`, `transcripts.rs`, `events-slice.ts`, `runtime/sidecar.ts`, `logger.ts`, `subagent-transcript.test.mjs`.

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `Cargo.toml` | +9 −0 | hook | perf(dev): `[profile.dev.package."*"] opt-level = 2` — dev builds keep host-core at opt 0 but stop running serde_json/regex/sha2 and the bundled sqlite3.c/mimalloc at opt 0 |
| `apps/desktop/electron/main/host-binary.ts` | +16 −9 | integration point | perf(dev): between `target/debug` and `target/release` the freshest binary wins (was: debug unconditionally, even when an up-to-date release build existed); packaged resources and `PI_DESKTOP_HOST_BIN` unchanged; sync 2026-12-22: upstream extracted binary lookup out of `host-process.ts` into `host-binary.ts`, so this fork delta moved here |
| `apps/desktop/electron/main/persistence-outbox.ts` | +17 −1 | integration point | perf: the drain loop persists every 16 acknowledged entries and once at exit instead of rewriting the whole queue file per acknowledged message (O(N²)); replay stays idempotent (message id / operationId dedupe), and the finally block awaits nothing when nothing is pending so `prepareSessionMutation`'s attach-to-in-flight-flush timing is unchanged |
| `apps/desktop/src/lib/latex-math.ts` | +5 −0 | hook | perf: text without a `\(`/`\[` opener returns unchanged before the per-character array allocation that ran on every streamed markdown frame |
| `apps/desktop/src/features/chat/transcript/TranscriptProse.tsx` | +4 −1 | integration point | perf: the offscreen-release viewport lookup also matches `.subagent-transcript-scroll` — the subagent tab's markdown never unmounted because only `.thread-scroll` was looked for |
| `apps/desktop/src/lib/transcript-content-observer.ts` | +4 −1 | integration point | perf: same selector extension as `TranscriptProse.tsx` (both ends must agree) |
| `apps/desktop/test/rpc-lifecycle-contract.test.mjs` | +3 −1 | hook | perf 2026-12-08: the reload-repair replay assertion follows the display-capped emit (`capReplayMessageForDisplay(persistedMessage)`) |
| `crates/host-core/src/sessions/usage.rs` | +7 −4 | integration point | perf: the per-recordUsage operation dedupe is indexed by a HashMap instead of a linear rescan per record (O(M²) per call under the state lock) |

## perf: delegate live gating, shared clock, and multi-depth projection (2026-12-22)

Islands: `apps/desktop/src/fork/delegate-rows/live-gate.ts`, `batch-flush.ts`, `shared-clock.ts`, `apps/desktop/test/fork-delegate-live-gate.test.mjs`. Related deltas folded into existing rows above: `sidecar.ts`, `events-slice.ts`, `transcript-slice.ts`, `SubagentTranscriptTab.tsx`, `ToolRow.tsx`, `SubagentDetail.tsx`, `bounded-history-mutations.test.mjs`.

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/src/features/chat/transcript/ActivityGroup.tsx` | +25 −12 | integration point | perf 2026-12-22: replaced per-group `setInterval` with `useSharedSecondTick(live)` (`shared-clock.ts`) |
| `apps/desktop/src/features/chat/transcript/delegation-node.ts` | +4 −9 | integration point | perf 2026-12-22: replaced per-card `setInterval` with `useSharedSecondTick(outcome === "running")` (`shared-clock.ts`) |
| `apps/desktop/src/lib/transcript-projection.ts` | +49 −48 | integration point | perf 2026-12-22: recursive `delegatePath` indexing and structural-sharing updates across nested delegate depths (separate top-of-file fork import) |

## subagent batch barrier and continuation guard (2026-12-24)

Spec: `docs/spec/90-fork/11-subagent-batch-barrier-and-continuation-guard.md`. Islands: `packages/agent-runtime/src/fork/subagent-batch-barrier.ts` (+ unit & runtime tests), `apps/desktop/electron/main/fork/continuation-guard.ts`, `apps/desktop/test/fork-continuation-guard.test.mjs`. Related deltas folded into existing rows above (PR-A delta vs `d142168ef`): `packages/agent-runtime/src/runtime.ts` (+63 −15), `packages/agent-runtime/src/sidecar.ts` (+4 −1), `apps/desktop/electron/main/index.ts` (+23 −1), `apps/desktop/electron/main/ipc/register.ts` (+2 −0), `docs/spec/NAV.md` (+1 −0), and all 9 `packages/i18n/src/locales/*/index.ts` files (+8 −0 each).

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `packages/agent-runtime/src/subagent-scheduler.ts` | +72 −6 (vs `upstream/main` `8fa0fbf48`; PR-A delta +71 −6 vs `d142168ef`; 2026-12-31 delta +3 −1) | integration point | feat(fork): batch barrier island (`registerBatchMember`, `sealBatchTurn`, `batchBarrierStatus`, `holdIfMember` / `completeWithoutDelivery` / `suppressSession` hooks in `recordSettled`, `hasActiveOrPending`, `outstandingDeliveryCount`, `suppressPendingDeliveries`, `stopEntry`, `disposeSession`, `finalizeDisposedSession`); 2026-12-31: added `parentDelegationId` / `toolDispatchRevoked` on `ScheduledDelegation` and guarded `summary()` so nested `suppressDelivery` alone does not emit `stopRequested: true` |
| `apps/desktop/electron/main/runtime/subagent-continuations.ts` | +34 −6 (vs `upstream/main` `8fa0fbf48`; PR-A delta +34 −6 vs `d142168ef`) | integration point | feat(fork): optional `circuitBreaker`, `isBreakerPaused`, and `onCircuitBreakerBlock` pause hook on coordinator & `createAsyncContinuationServices`; expose `rememberPendingAck` reusing `pendingAcks` retry flush; optional `isBreakerPaused` on `sessionHasPendingBackgroundWork` |
| `apps/desktop/electron/main/runtime/background-continuations.ts` | +17 −5 (vs `upstream/main` `8fa0fbf48`; PR-A delta +17 −5 vs `d142168ef`) | integration point | feat(fork): optional `isBreakerPaused` and `onCircuitBreakerBlock` pause hook mirroring subagent continuations; check tripped breaker before `onSettledNotify` |
| `apps/desktop/electron/main/ipc/agent-ipc.ts` | +95 −30 (vs `upstream/main` `8fa0fbf48`; PR-A delta +64 −4 vs `d142168ef`) | integration point | feat(fork): wrap `subagentBatchCompletionMessage` with `withForkSubagentDeliveryNote`, keep session paused/tripped until `agent.prompt` accepts (claim held deliveries with turn-scoped recovery ID on non-truncating user prompts, requeue+log on pre-accept failure, queue unacked IDs via `queuePendingAck`), clear pause state on `agent.abort` `scope === "all"` |
| `apps/desktop/test/agent-compact-session-operation.test.mjs` | +3 −0 (vs `upstream/main` `8fa0fbf48`; PR-A delta +3 −0 vs `d142168ef`) | hook (test whitelist, B4) | feat(fork): strict-specifier stub for `../fork/continuation-guard` |

## fork plugin concurrency lanes and parallel plugin tool policy (2026-12-29)

Islands: `crates/host-core/src/fork/` (`AGENTS.md`, `mod.rs`, `plugin_concurrency.rs`), `packages/agent-runtime/src/fork/plugin-parallel-policy.ts`, `packages/agent-runtime/src/fork/plugin-parallel-policy.test.ts`. Related deltas folded into existing rows above: `crates/host-core/src/rpc/mod.rs` (+12 −7), `packages/agent-runtime/src/runtime.ts` (+3 −2), `packages/agent-runtime/src/subagent.ts` (+2 −4).

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `crates/host-core/src/main.rs` | +1 −0 | hook | fix(fork): register `mod fork;` for isolated host-core plugin concurrency lanes |

## fork release channel (auto-update from the fork's own releases)

The packaged app's electron-updater feed and the manual "open releases" link both point at `Nick-JuRan/PI-Desktop`; upstream's releases stay untouched. Per-push builds run from `.github/workflows/push-release.yml` (fork-only: keep it across sync merges). Upstream-only workflows that require upstream secrets (`release.yml` Apple Developer Team ID `DUV63RKYTW`, `pi-pr-review.yml` / `pi-triage.yml` / `pi.yml` `API_KEY`, `mirror-to-cnb.yml` `CNB_MIRROR_TOKEN`) stay unmodified in Git to preserve zero sync conflict surface and pass upstream workflow contract tests (`ci-workflow.test.mjs`, `pi-pr-review.test.mjs`), and are disabled in GitHub Actions settings on `Nick-JuRan/PI-Desktop`.

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/electron/main/updater.ts` | +2 −1 | hook | fix(updater): RELEASES_URL opens the fork's releases page (manual-delivery installs: macOS, Windows ZIP, Linux deb) |
| `apps/desktop/resources/app-update.yml` | +1 −1 | hook | fix(updater): the static Windows ZIP updater config reads the fork's releases (owner `Nick-JuRan`) |
| `apps/desktop/test/auto-update.test.mjs` | +2 −2 | hook | fix(updater): the two upstream contract assertions (publish owner, releases URL) follow the fork's channel |
| `.github/workflows/push-release.yml` | +216 −0 (file absent upstream) | hook | chore(ci): per-push release pipeline — builds Windows NSIS/ZIP/portable and Linux AppImage/deb/rpm/ASAR (x64, arm64) and publishes a stable `MAJOR.MINOR.(1000 + run)` release the in-app updater follows; docs-only pushes (`docs/**`, `**/*.md`) and `[skip release]` commits opt out while `workflow_dispatch` always runs |

## repository housekeeping

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `.gitignore` | +6 −0 | hook | PR #51–#56 (bounded transcript reads, top-level history pages) |

Total upstream files touched: 152 (2026-12-22 added `ActivityGroup.tsx`, `delegation-node.ts`, and `transcript-projection.ts` for delegate perf; 2026-12-24 added `subagent-scheduler.ts`, `subagent-continuations.ts`, `background-continuations.ts`, `agent-ipc.ts`, and `agent-compact-session-operation.test.mjs` for subagent batch barrier and continuation guard; 2026-12-29 added `crates/host-core/src/main.rs` for fork plugin concurrency lanes). `crates/host-core/src/computer/backend.rs` left the list in the 2026-12-03 sync: upstream fixed the Windows `unused_mut` itself with `#[cfg_attr(windows, allow(unused_mut))]`, so the fork hook was dropped (FORK-STANDARD C2.8). `packages/host-runtime/src/launch-resolver.test.ts` left the list in the 2026-10-23 sync: upstream `ee2f4fd0c` made the same `join()` change, so the fork line was dropped (FORK-STANDARD C2.8). `docs/zh-CN/spec/NAV.md` left the list in the 2026-11-16 sync: upstream deleted the Chinese spec NAV (docs tree slimming, ADR chinese-docs-entry-points-only), so the fork's 10-line 90-fork hook went with it; the zh-CN `90-fork/` island pages stay and satisfy the new `verifyChineseMirrors` check (FORK-STANDARD C2.8).

Fork E2E islands (never conflict): `scripts/e2e/fork-nested-topology.tsx` + `scripts/e2e-fork-nested-topology.mjs` (run with `node scripts/e2e-fork-nested-topology.mjs`).

## Regenerate the raw list

```bash
git fetch upstream main
git diff --name-status upstream/main -- . | awk '$1=="M"{print $2}' | while read -r path; do
  git diff --numstat upstream/main -- "$path"
done | sort -k3
```
