# FORK.md — upstream files touched by the fork

Registry required by `FORK-STANDARD.md` D3. Every **upstream** file that differs from `vastsa/PI-Desktop` main in this fork, grouped by the fork feature that owns the change. Fork-only files (islands: `packages/*/src/fork/`, `apps/desktop/src/fork/`, `apps/desktop/electron/main/fork/`, `Extensions/` (fusion-search, classification-queryer, non-patent-search), `docs/spec/90-fork/`, `docs/zh-CN/spec/90-fork/`, `apps/desktop/test/subagent-tool-catalog.test.mjs`, `apps/desktop/test/voice-ipc-contract.test.mjs`, `apps/desktop/test/fork-subagent-document-cap.test.mjs`, `packages/shared/src/subagent-tools.ts`, `apps/desktop/src/components/settings/subagent-presets.ts`, `packages/shared/src/fork/no-builtin-subagents*.ts`, `apps/desktop/src/fork/no-builtin-subagents.ts`, `apps/desktop/test/fork-no-builtin-subagents.test.mjs`, `apps/desktop/src/fork/delegate-rows/`, `apps/desktop/test/fork-delegate-rows-unload.test.mjs`, `packages/agent-runtime/src/extensions/catalog-probe-ui*.ts`, `apps/desktop/electron/main/ipc/session-read-bounds.ts`, `apps/desktop/src/lib/conversation-read.ts`, `apps/desktop/src/lib/tool-result-display.ts`, `apps/desktop/test/conversation-read.test.mjs`, `apps/desktop/test/delegate-rows-on-demand.test.mjs`, `apps/desktop/test/session-read-bounds.test.mjs`, `apps/desktop/test/tool-result-display.test.mjs`, `apps/desktop/test/fork-replay-display-cap.test.mjs`, `FORK-STANDARD.md`, this file) are not listed because they cannot conflict.

How to use it: (1) it shows the conflict surface at a glance — the fewer rows and the smaller the numbers, the cleaner every upstream sync; (2) during a sync, a conflicting file that is **not** listed here is resolved by taking upstream's version (`FORK-STANDARD.md` C2); (3) every PR that touches an upstream file updates this table. `hook` = a few added lines only (an import statement, a call, a spread, a note). `integration point` = the fork had to change upstream lines; each is a candidate to shrink into a hook or to send upstream as a `fix`.

Feature pages: `docs/spec/90-fork/`. Generated against `upstream/main` = `71d952fed`; regenerate the raw list with the command at the end.

## subagent depth

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/src/features/chat/transcript/SubagentDetail.tsx` | +47 −9 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `apps/desktop/src/features/chat/transcript/ToolRow.tsx` | +29 −4 | integration point | feat: 引入子代理深度、子代理工具调用选择; sync 2026-12-01: upstream extracted the fork's elapsed-clock logic into `delegation-node.ts` (`useDelegationNode` now returns `duration`), so the fork's copy of that block was dropped (C2.8); the remaining delta is the delegate-rows-on-demand effect (with a fork-only `useEffect` import), the unload-on-collapse hook (2026-12-14, 90-fork/07 §2), the nested `SubagentRunRows` recursion, `role="group"`, and `scrollable={false}` |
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
| `crates/host-core/src/rpc/mod.rs` | +118 −9 | integration point | feat: 引入子代理深度、子代理工具调用选择; sync 2026-12-03: upstream moved `session.get` / `session.historyPage` / `session.restoreContext` / `session.getMetadata` into the new `rpc/session_restore.rs`, so the fork's windowed-read parsing (`topLevelOnly` / `delegateOf`) moved there and this file keeps upstream's slim arms; perf 2026-12-08 (candidates to send upstream): `RESERVED_CONTROL_SLOTS` keeps tool executions off the last 4 RPC slots so abort/settle control RPCs stop starving into -32029, and `command_shell_catalog_unlocked` moves the Bash shell PATH probe off the state lock at both tools.execute sites |
| `packages/agent-runtime/src/delegation-chain.test.ts` | +52 −0 | hook | fix(subagents): bound resumable chains per direct parent |
| `packages/agent-runtime/src/delegation-chain.ts` | +22 −2 | integration point | feat: 引入子代理深度、子代理工具调用选择; fix(subagents): bound resumable chains per direct parent |
| `packages/agent-runtime/src/delegation-history.ts` | +11 −0 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `packages/agent-runtime/src/runtime.test.ts` | +278 −0 | integration point | feat: 引入子代理深度、子代理工具调用选择; 2026-12-14: the depth-0 test asserts the job controls stay |
| `packages/agent-runtime/src/runtime.ts` | +305 −51 | integration point | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue; sync 2026-10-27: upstream `3e4bbe123` removed the resumable system-prompt block the depth guard decorated (list now lives in `TaskList`), and upstream `e9f1ca7c1`'s `delegatePrompt` / `scopeDelegateTools(…, applyInstructions)` carry the fork's selection, `parentLabel`, `canDelegate` and trailing `skillIds`; sync 2026-11-09: upstream `f96c59629` wraps `TaskWait` / `TaskList` / `TaskStop` in `buildJobTools(...)` (background Bash jobs) and declares them without subagents — the fork passes its `ROOT_DELEGATION_SCOPE` tools as the delegates and keeps the depth-0 gate around the whole list; sync 2026-12-01: upstream replaced the per-toolCallId authorization maps with the `delegateExecution` AsyncLocalStorage — the fork's `delegatePermissionScopes`/`delegateWorktrees`/`delegateSkillScopes` maps are gone and the skill scope now rides that store as a fork `skillScope` field (set only on Skill-tool wrappers); the fork's depth-scoped names feed upstream's new `selectDelegationTools` with control names excluded (fresh child-scoped control instances are appended at launch, `TaskSend` stays root-only), `toolsForDelegation` was inlined away, upstream's new `resolveResumeChain` call sites keep the fork's `scope.ownerDelegationId` argument, and `subagentGuidance` takes upstream's tool-name-list signature with the fork's `skillIds` as a trailing optional (absent = upstream's every-skill behavior); 2026-12-14 review pass: child TaskList lists its own chains (`parentDelegationId`), idle resume and the heartbeat cover root-owned delegates only, a child TaskWait neither registers the steering abort nor reads root steering, depth 0 keeps the TaskWait/TaskList/TaskStop job controls (Task/TaskSend withheld), child Task starts ignore root steering state, TaskSend reaches only root-owned records; the Task description's builtin role exemplars are stripped through `withoutBuiltinRoleExemplars` (90-fork/09); sync 2026-12-03: upstream's archived-task-history loads (`loadArchivedTaskHistory`) land above the fork's lines — the launch path keeps `resolveResumeChain(…, scope.ownerDelegationId)` and `TaskList` keeps `directDelegations(scope.ownerDelegationId)` |
| `packages/agent-runtime/src/sidecar.ts` | +85 −0 | integration point | refactor(fork): isolate subagent-depth into fork-owned modules; sync 2026-11-09 dropped the fork's unused `MAX_INLINE_IMAGE_BYTES` import when upstream removed `normalizeMode` from the same import list; 2026-12-14: the catalog probe disposes its runner in a `finally` |
| `packages/agent-runtime/src/subagent.test.ts` | +13 −0 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `packages/agent-runtime/src/subagent.ts` | +19 −3 | integration point | feat: 引入子代理深度、子代理工具调用选择; sync 2026-12-01: upstream's `writeScope`/`scopeRule` option and untrusted-delimiter paragraph sit beside the fork's `parentLabel`/`canDelegate`, and the final-message sentence keeps the fork's "your direct parent" wording |
| `packages/host-runtime/src/agent-sidecar.ts` | +9 −4 | integration point | feat: 引入子代理深度、子代理工具调用选择 |
| `packages/host-runtime/src/launch-resolver.ts` | +3 −0 | hook | refactor(fork): isolate subagent-depth into fork-owned modules |
| `packages/shared/src/types/settings.ts` | +2 −0 | hook | feat: 引入子代理深度、子代理工具调用选择 |
| `scripts/e2e/transcript-render.tsx` | +17 −2 | integration point | fix(e2e): adapt desktop scenarios to upstream UI changes |

## subagent tool selection

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/electron/main/agent-extensions.ts` | +24 −0 | integration point | feat(subagents): discover trusted extension tools dynamically |
| `apps/desktop/electron/main/index.ts` | +3 −3 | integration point | fix(voice): complete local dictation integration |
| `apps/desktop/electron/main/ipc/register.ts` | +6 −0 | hook | subagent tool-catalog channel pass-through (previously misattributed to the voice fix); 2026-12-14: a deleted session clears its agent-extension reports |
| `apps/desktop/electron/main/ipc/skills-ipc.ts` | +9 −0 | integration point | refactor(fork): isolate subagent-depth into fork-owned modules |
| `apps/desktop/electron/main/plugin-runtime.ts` | +4 −3 | hook | feat(subagents): discover trusted extension tools dynamically — the probe note in the `registerAgentExtensions` doc comment; 2026-12-14: the unregistered NOT_FOUND rewrite of unmatched reveal paths was reverted to upstream's null fallback |
| `apps/desktop/electron/main/runtime/session-launch.ts` | +172 −1 | integration point | refactor(fork): isolate subagent-depth into fork-owned modules; sync 2026-10-26 restored upstream's `../oauth` import position (the fork had moved it, which conflicted); sync 2026-11-17: upstream re-sorted its imports, so the fork's `TrustedExtensionLoadReport` / `TrustedExtensionSpec` types and the `AgentExtensionBridge` import moved into the fork-only import block at the top of the file (B3); 2026-12-14: the subagent tool catalog passes the launch path's disabled builtin-skill ids so Settings cannot offer a ghost grant |
| `apps/desktop/electron/main/runtime/sidecar.ts` | +12 −2 | integration point | feat: 引入子代理深度、子代理工具调用选择; perf 2026-12-08: one-line hook caps the persisted-row replay through `electron/main/fork/replay-display-cap.ts` (spec 90-fork/07) |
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
| `packages/i18n/src/locales/de/index.ts` | +31 −0 | hook (top-of-file block + 2 spreads) | refactor(i18n): keep fork strings in one block per locale file |
| `packages/i18n/src/locales/en/index.ts` | +30 −0 | hook (top-of-file block + 2 spreads) | refactor(i18n): keep fork strings in one block per locale file |
| `packages/i18n/src/locales/es/index.ts` | +31 −0 | hook (top-of-file block + 2 spreads) | refactor(i18n): keep fork strings in one block per locale file |
| `packages/i18n/src/locales/fr/index.ts` | +31 −0 | hook (top-of-file block + 2 spreads) | refactor(i18n): keep fork strings in one block per locale file |
| `packages/i18n/src/locales/ko/index.ts` | +31 −0 | hook (top-of-file block + 2 spreads) | refactor(i18n): keep fork strings in one block per locale file |
| `packages/i18n/src/locales/pt-BR/index.ts` | +31 −0 | hook (top-of-file block + 2 spreads) | refactor(i18n): keep fork strings in one block per locale file |
| `packages/i18n/src/locales/tr/index.ts` | +31 −0 | hook (top-of-file block + 2 spreads) | refactor(i18n): keep fork strings in one block per locale file |
| `packages/i18n/src/locales/zh-CN/index.ts` | +31 −0 | hook (top-of-file block + 2 spreads) | refactor(i18n): keep fork strings in one block per locale file |
| `packages/i18n/src/locales/zh-TW/index.ts` | +31 −0 | hook (top-of-file block + 2 spreads) | refactor(i18n): keep fork strings in one block per locale file |

## fork documentation hooks

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `docs/.vitepress/config.mts` | +1 −0 | hook | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue |
| `docs/spec/03-runtime/02-agent-runtime.md` | +2 −0 | hook | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue |
| `docs/spec/04-ux/08-component-spec.md` | +11 −0 | hook | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue |
| `docs/spec/NAV.md` | +11 −0 | hook | docs(fork): move fork specs to 90-fork, add island AGENTS.md, FORK.md, drop merge residue |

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
| `apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx` | +15 −0 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); sync 2026-12-01: the effect reads `sessionId` from upstream's new surface props and the missing-turn test moved to `turn.messages`/`turn.call.toolCallId` |
| `apps/desktop/src/features/chat/transcript/ChatTranscript.tsx` | +7 −4 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/src/lib/remote-project-session.ts` | +5 −1 | hook | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/src/lib/transcript-reading.ts` | +7 −0 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/src/stores/app-state.ts` | +8 −0 | hook | PR #51–#56 (bounded transcript reads, top-level history pages); 2026-12-14: `unloadDelegateRows` type (90-fork/07 §2) |
| `apps/desktop/src/stores/runtime/session-runtime.ts` | +81 −19 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); 2026-12-14: `loadFullSessionMessages` is a bounded top-level tail returning `{messages, window}` with `contentLimited: true` — the untruthful full-window constants were what let an edit submit a truncated display copy |
| `apps/desktop/src/stores/runtime/transcript-action.ts` | +36 −9 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/src/stores/runtime/transcript-reading-runtime.ts` | +6 −0 | hook | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/src/stores/slices/events-slice.ts` | +50 −31 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); perf 2026-12-08 (candidates to send upstream): tool_start/tool_end register their append/replacement with the incremental transcript snapshot instead of handing the projection an unregistered array (full O(N) rebuild per tool event), and the permission/ask cleanup returns `state` instead of `{}` so a no-op settle publishes nothing |
| `apps/desktop/src/stores/slices/session-slice.ts` | +2 −0 | hook | PR #51–#56 (bounded transcript reads, top-level history pages); sync 2026-12-14: upstream's new `sessionPreviews.prefetch` (bounded 30-message, byte-capped preview) replaced `prefetchSession`, so the fork's bounded-prefetch hook left with it (C2.8); the two `topLevelOnly` hooks on `selectSession` reads remain |
| `apps/desktop/src/stores/slices/transcript-slice.ts` | +183 −45 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages); 2026-12-14: `unloadDelegateRows` and the in-flight abort guard in `loadDelegateRows` (90-fork/07 §2); 2026-12-14 review pass: delete and revision hydrate through `readActionWindow`, the revision reply's transcript is ignored in favour of `readSettledTail`, the stop-restore window comes from the read itself, the last-user scans skip delegate rows, and the guard-trip restores the pre-read cache entry; sync 2026-11-23: upstream's stop-path turn-ownership guard (#2409) landed on the fork's `readSettledTail` call — the guard is kept verbatim above the fork's bounded read, upstream's separate `cacheSessionTranscript` line is dropped because `readSettledTail` caches internally with its history window, and on a tripped guard the fork drops that premature cache entry so upstream's `native-stop-refresh-failure.test.mjs` cache assertions hold |
| `apps/desktop/src/stores/slices/work-panel-slice.ts` | +22 −0 | hook | 2026-12-14: a closed `subagent:` tab unloads its chain's fetched delegate rows (90-fork/07 §2) |
| `apps/desktop/src/stores/runtime/session-previews.ts` | +4 −1 | hook | 2026-12-14: upstream's speculative preview reads the top-level space, so its promoted window offsets match the transcript's paging coordinates |
| `apps/desktop/src/lib/composer-smart-stop.ts` | +3 −0 | hook | 2026-12-14: the last-user scan skips a delegate's internal user rows (`parentToolCallId`) |
| `apps/desktop/test/delete-message-preserves-transcript.test.mjs` | +3 −3 | hook | 2026-12-14: the #1614 source contract follows the `readActionWindow` hydration |
| `apps/desktop/test/full-transcript-refresh-race.test.mjs` | +5 −4 | hook | 2026-12-14: assertions follow `loadFullSessionMessages`'s `{messages, window}` shape and truthful window |
| `apps/desktop/test/native-pi-sessions.test.mjs` | +19 −7 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/test/remote-mvp-renderer.test.mjs` | +1 −1 | hook | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/test/mode-run-elapsed.test.mjs` | +1 −1 | hook (esbuild alias, B4) | sync 2026-11-17: upstream's esbuild-bundled renderer test aliases `@pi-desktop/shared` to the source tree, so the fork's `@pi-desktop/shared/fork` subpath needs its own alias (as `remote-mvp-renderer.test.mjs` already has; left failing by the 2026-11-16 sync) |
| `apps/desktop/test/session-fork-running.test.mjs` | +2 −0 | hook | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/test/transcript-reading.test.mjs` | +52 −24 | integration point | PR #51–#56 (bounded transcript reads, top-level history pages) |
| `apps/desktop/test/bounded-history-mutations.test.mjs` | +30 −12 | integration point | sync 2026-11-02: strict-specifier whitelist for the fork modules; 2026-12-14: whitelist for `fork/delegate-rows/unload` + `session-transcript-updates`, and the harness mocks follow the bounded read surface (`readActionWindow`/`readSettledTail`, `{messages, window}`) |
| `apps/desktop/test/session-list-runtime.test.mjs` | +1 −0 | hook (test whitelist, B4) | sync 2026-11-02: same for `./session-read-bounds` |
| `apps/desktop/test/mode-session-create.test.mjs` | +1 −0 | hook (test whitelist, B4) | sync 2026-11-13: upstream's new strict-specifier loader for `session-ipc.ts` must know `./session-read-bounds` |
| `apps/desktop/test/session-delete-running-guard.test.mjs` | +2 −0 | hook (test whitelist, B4) | sync 2026-11-17: same for upstream's `session-ipc.ts` loader test added in #2292 (left failing by the 2026-11-16 sync) |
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
| `apps/desktop/electron/main/host-process.ts` | +25 −17 | integration point | perf(dev): between `target/debug` and `target/release` the freshest binary wins (was: debug unconditionally, even when an up-to-date release build existed); packaged resources and `PI_DESKTOP_HOST_BIN` unchanged |
| `apps/desktop/electron/main/persistence-outbox.ts` | +17 −1 | integration point | perf: the drain loop persists every 16 acknowledged entries and once at exit instead of rewriting the whole queue file per acknowledged message (O(N²)); replay stays idempotent (message id / operationId dedupe), and the finally block awaits nothing when nothing is pending so `prepareSessionMutation`'s attach-to-in-flight-flush timing is unchanged |
| `apps/desktop/src/lib/latex-math.ts` | +5 −0 | hook | perf: text without a `\(`/`\[` opener returns unchanged before the per-character array allocation that ran on every streamed markdown frame |
| `apps/desktop/src/features/chat/transcript/TranscriptProse.tsx` | +4 −1 | integration point | perf: the offscreen-release viewport lookup also matches `.subagent-transcript-scroll` — the subagent tab's markdown never unmounted because only `.thread-scroll` was looked for |
| `apps/desktop/src/lib/transcript-content-observer.ts` | +4 −1 | integration point | perf: same selector extension as `TranscriptProse.tsx` (both ends must agree) |
| `apps/desktop/test/rpc-lifecycle-contract.test.mjs` | +3 −1 | hook | perf 2026-12-08: the reload-repair replay assertion follows the display-capped emit (`capReplayMessageForDisplay(persistedMessage)`) |
| `crates/host-core/src/sessions/usage.rs` | +7 −4 | integration point | perf: the per-recordUsage operation dedupe is indexed by a HashMap instead of a linear rescan per record (O(M²) per call under the state lock) |
## fork release channel (auto-update from the fork's own releases)

The packaged app's electron-updater feed and the manual "open releases" link both point at `Nick-JuRan/PI-Desktop`; upstream's releases stay untouched. Per-push builds run from `.github/workflows/push-release.yml` (fork-only, applied by hand: the sync app's token cannot push workflow files, so keep it across sync merges).

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `apps/desktop/electron/main/updater.ts` | +2 −1 | hook | fix(updater): RELEASES_URL opens the fork's releases page (manual-delivery installs: macOS, Windows ZIP, Linux deb) |
| `apps/desktop/resources/app-update.yml` | +1 −1 | hook | fix(updater): the static Windows ZIP updater config reads the fork's releases (owner `Nick-JuRan`) |
| `apps/desktop/test/auto-update.test.mjs` | +2 −2 | hook | fix(updater): the two upstream contract assertions (publish owner, releases URL) follow the fork's channel |
| `.github/workflows/push-release.yml` | +195 −0 (file absent upstream) | hook | chore(ci): per-push release pipeline — builds Windows NSIS/ZIP and Linux AppImage/deb/rpm/ASAR (x64, arm64) and publishes a stable `MAJOR.MINOR.(1000 + run)` release the in-app updater follows; a `[skip release]` head commit opts out |

## repository housekeeping

| upstream file | +/− vs upstream | kind | introduced by |
| --- | --- | --- | --- |
| `.gitignore` | +6 −0 | hook | PR #51–#56 (bounded transcript reads, top-level history pages) |

## upstream changes pending manual application

Not fork features: upstream edits to `.github/workflows/*` that the Dash0 GitHub App used for sync pushes cannot carry (no `workflows` permission). A sync merge keeps the fork's version of these files; the owner applies the upstream diff by hand (GitHub web editor). The row disappears once applied.

| upstream file | +/− vs upstream | what upstream added | since |
| --- | --- | --- | --- |
| `.github/workflows/ci.yml` | +2 −53 | `trusted-extensions-e2e` job, five steps upstream added between 2026-10-27 and 2026-11-16: `Run staged mode and Goal Host/process E2E` (`PI_SCRATCH_DIR=${{ runner.temp }}`, then `pnpm --filter @pi-desktop/agent-runtime bundle`, `node scripts/e2e-mode-definitions.mjs`, `node scripts/e2e-goal-run-repairs.mjs`, `node scripts/e2e-goal-completion.mjs` — extended from `Run staged mode Host/process E2E` in the 2026-11-16 sync), `Run plugin project enumeration Host/process E2E` (`pnpm test:e2e:plugin-projects`), `Run transcript turn-completion E2E` (`xvfb-run … node scripts/e2e-transcript-turn-completion.mjs`), `Run MCP market owner E2E` (`xvfb-run … node --test apps/desktop/test/mcp-market-owner-user-path.test.mjs`), `Run File Manager directory location E2E` (`xvfb-run … pnpm test:e2e:file-manager-directory`), and since the 2026-11-23 sync also: `Run background completion Host/process E2E` (`pnpm test:e2e:background-continuation`), `Run editable context menu interaction test` (`xvfb-run … node --test apps/desktop/test/editable-context-menu-user-path.test.mjs`), the browser-capture steps rewritten onto `scripts/e2e/with-openbox.sh`, and `openbox xauth x11-utils` added to the xvfb apt install, and since the 2026-12-01 sync also: `Unit-test the architecture checks` (`node --test scripts/architecture-growth.test.mjs`), `Run LAN WebUI browser E2E` (`xvfb-run --auto-servernum pnpm test:e2e:lan-webui`, moved onto the Electron/Xvfb job by upstream `eb3d2cfd7`), `Run image model settings Electron tests`, and the #2607 file-manager tab step, and since the 2026-12-08 sync also: `Test background task detach behavior on Windows` (`cargo test -p host-core --locked background_tasks::windows_tests`, rust-windows job), `Run US-UI-11 empty-slot reuse Electron E2E` (`xvfb-run … node scripts/e2e-us-ui-11-reuse.mjs`), `Run packaged updater cancellation and installer handoff E2E` (`xvfb-run … pnpm test:e2e:updater`), and `Run browser console read E2E` (`xvfb-run … node scripts/e2e-browser-console-read.mjs`) (now +2 −53). Apply with `git diff origin/main upstream/main -- .github/workflows/ci.yml`. | sync 2026-11-02, extended sync 2026-11-09, 2026-11-16, 2026-11-23, 2026-12-01 and 2026-12-08 |
| `.github/workflows/windows-native-snap.yml` | +0 −115 (file absent in fork) | upstream's new `Windows native snap acceptance` workflow (`workflow_dispatch` + path-filtered push/PR on the window-snap E2E scripts and window sources; runs the interactive baseline/candidate/frame-pixel probe on `windows-latest`). The push token cannot create workflow files, so the sync dropped it. Apply by creating the file from `git show upstream/main:.github/workflows/windows-native-snap.yml`. | sync 2026-11-16 |
| `.github/workflows/pi.yml`, `.github/workflows/pi-triage.yml` | +0 −89 (files absent in fork) | upstream's `@pi` issue automation workflows (#2416): `pi.yml` replies to `@pi` mentions with the pi agent, `pi-triage.yml` labels new issues and links duplicates; both read the provider key from the `API_KEY` secret. The push token cannot create workflow files, so the sync dropped them (the inert config `.github/pi-triage.yml` was kept — it is not under `workflows/`). Apply by creating each file from `git show upstream/main:<path>`; they also need the `API_KEY` repository secret to run. The 2026-12-08 sync kept the deletion when upstream's `9b8d0a467` switched `pi-triage.yml` to hy4-flash on the gateway (2-line model change, included when applying from `upstream/main`). | sync 2026-11-23, extended sync 2026-12-08 |

Total upstream files touched: 141 (including the pending workflow changes; 2026-12-14 adds `session-previews.ts`, `composer-smart-stop.ts`, and re-enters `delete-message-preserves-transcript.test.mjs`). `crates/host-core/src/computer/backend.rs` left the list in the 2026-12-03 sync: upstream fixed the Windows `unused_mut` itself with `#[cfg_attr(windows, allow(unused_mut))]`, so the fork hook was dropped (FORK-STANDARD C2.8). `packages/host-runtime/src/launch-resolver.test.ts` left the list in the 2026-10-23 sync: upstream `ee2f4fd0c` made the same `join()` change, so the fork line was dropped (FORK-STANDARD C2.8). `docs/zh-CN/spec/NAV.md` left the list in the 2026-11-16 sync: upstream deleted the Chinese spec NAV (docs tree slimming, ADR chinese-docs-entry-points-only), so the fork's 10-line 90-fork hook went with it; the zh-CN `90-fork/` island pages stay and satisfy the new `verifyChineseMirrors` check (FORK-STANDARD C2.8).

Fork E2E islands (never conflict): `scripts/e2e/fork-nested-topology.tsx` + `scripts/e2e-fork-nested-topology.mjs` (run with `node scripts/e2e-fork-nested-topology.mjs`).

## Regenerate the raw list

```bash
git fetch upstream main
git diff --name-status upstream/main -- . | awk '$1=="M"{print $2}' | while read -r path; do
  git diff --numstat upstream/main -- "$path"
done | sort -k3
```
