/**
 * Fork feature: ship no builtin subagents (90-fork/09).
 *
 * The owner's own registry (`~/.agents/subagents` plus host-core documents) is
 * the only source of delegates in this fork. Upstream's shipped definitions
 * are stripped at the production call sites — session launch, the capability
 * catalog IPC, and the host-runtime launch resolver — rather than inside
 * `loadSubagentDefinitions`, so upstream's loader, its shadowing rules, and
 * their tests keep their contract.
 */
import type { SubagentDefinition } from "../subagent-definition.js";

/**
 * Drop every shipped definition from one loaded subagent catalog. User
 * documents pass through untouched; `builtins` empties so no caller can offer
 * a shipped row or its switch.
 */
export function stripBuiltinSubagents<
  T extends {
    definitions: SubagentDefinition[];
    builtins: SubagentDefinition[];
  },
>(catalog: T): T {
  return {
    ...catalog,
    definitions: catalog.definitions.filter(
      (definition) => definition.source !== "builtin",
    ),
    builtins: [],
  };
}
