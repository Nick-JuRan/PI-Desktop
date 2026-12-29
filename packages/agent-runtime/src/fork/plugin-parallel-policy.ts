/**
 * Fork-owned parallel execution policy for read-only patent / search plugin tools.
 * Upstream keeps all plugin tools sequential by default; only explicitly
 * whitelisted, side-effect-free fork plugin tools opt into parallel batches.
 */

export const FORK_PARALLEL_PLUGIN_TOOLS: ReadonlySet<string> = new Set([
  "plugin_local_fusion_search_fusion_full_text",
  "plugin_local_fusion_search_fusion_semantic_result_page",
  "plugin_local_patent_workflow_pw_application",
]);

export function forkPluginToolExecutionMode(toolName: string): "parallel" | "sequential" {
  return FORK_PARALLEL_PLUGIN_TOOLS.has(toolName) ? "parallel" : "sequential";
}

export function resolveDelegateToolExecutionMode(
  toolName: string,
  currentMode: "parallel" | "sequential" | undefined,
  resolveBuiltin: (name: string, hostFileBatches?: boolean) => "parallel" | "sequential",
): "parallel" | "sequential" {
  if (currentMode !== "parallel") return "sequential";
  return resolveBuiltin(toolName, true) === "parallel" || FORK_PARALLEL_PLUGIN_TOOLS.has(toolName)
    ? "parallel"
    : "sequential";
}
