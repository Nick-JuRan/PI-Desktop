# 90-09. No builtin subagents

Fork feature. This build ships none of upstream's builtin subagent
definitions (`explorer`, `code-reviewer`, and the rest of
`BUILTIN_SUBAGENT_DOCUMENTS`): the delegation catalog holds only the owner's
own documents — `~/.agents/subagents/*.md` and the host-core registry. Those
documents behave exactly as upstream defines them; nothing about user-owned
subagents changes.

## 1. Where the strip happens

Upstream's loader (`loadSubagentDefinitions`), its shadowing rules, and its
tests are untouched. The shipped definitions are dropped where production
reads the catalog, by `stripBuiltinSubagents` riding the loader's promise, so
upstream's source contracts on the call shape keep matching:

| call site | serves |
| --- | --- |
| `apps/desktop/electron/main/runtime/session-launch.ts` | the `Task` catalog a session launches with |
| `apps/desktop/electron/main/ipc/skills-ipc.ts` | the capability catalog IPC behind Settings, the Composer mention list, and MCP `subagent/catalog` |
| `packages/host-runtime/src/launch-resolver.ts` | pi-host / LAN launches |

Settings additionally wraps both of its builtin row sources
(`catalog.builtins` and the `fallbackBuiltinDefinitions()` failure path) with
the renderer island `forkBuiltinSubagentRows`, so the builtin group renders
empty even against an older main process from before the strip. The page
already hides an empty builtin group, so no UI change is needed.

The `Task` tool description's builtin role exemplars (`fixer`,
`code-reviewer`, `explorer, test-runner`) are stripped through the
`withoutBuiltinRoleExemplars` wrap in
`packages/agent-runtime/src/fork/no-builtin-subagents.ts`, so the model is
never taught to call roles this build does not ship.

## 2. What stays

- `disabledBuiltins` persistence and its plumbing stay as upstream wrote them;
  with no builtins in the catalog the path is simply never taken.
- The editor's preset templates (`SUBAGENT_PRESETS`) stay: they are documents
  the owner can create user subagents from, not installed delegates.
- `mergeSubagentDefinitions` still orders user documents ahead of builtins, so
  a future un-strip restores upstream behavior with no data change.

## 3. Tests

- `packages/shared/src/fork/no-builtin-subagents.test.ts` drives the strip:
  user documents pass through in order, builtins empty, unknown catalog fields
  ride along.
- `apps/desktop/test/fork-no-builtin-subagents.test.mjs` pins the renderer
  wrap's behavior and the source contract that all three production call sites
  and both Settings row sources go through the fork guards.

#### E2E-NO-BUILTIN-SUBAGENTS-catalog

Manual scenario: with at least one user-owned subagent defined, open Settings
→ Subagents — only the owned group shows, no builtin group and no builtin
rows. Mention a subagent from the Composer — only owned names are offered. A
session's `Task` tool lists only owned definitions.
