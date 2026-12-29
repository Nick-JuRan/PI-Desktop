import { describe, expect, it } from "vitest";
import { toolExecutionMode } from "../tool-execution-policy.js";
import {
  FORK_PARALLEL_PLUGIN_TOOLS,
  forkPluginToolExecutionMode,
  resolveDelegateToolExecutionMode,
} from "./plugin-parallel-policy.js";

describe("fork plugin parallel execution policy", () => {
  const whitelisted = [
    "plugin_local_fusion_search_fusion_full_text",
    "plugin_local_fusion_search_fusion_semantic_result_page",
    "plugin_local_patent_workflow_pw_application",
  ];

  const sequentialPlugins = [
    "plugin_local_fusion_search_fusion_boolean_search",
    "plugin_local_patent_workflow_pw_reader_coord",
    "plugin_local_patent_workflow_pw_arbiter",
    "plugin_other_tool",
  ];

  it("allows the three whitelisted read-only fork plugin tools to run in parallel", () => {
    expect([...FORK_PARALLEL_PLUGIN_TOOLS].sort()).toEqual([...whitelisted].sort());
    for (const toolName of whitelisted) {
      expect(forkPluginToolExecutionMode(toolName)).toBe("parallel");
    }
  });

  it("keeps mutating and non-whitelisted plugin tools sequential", () => {
    for (const toolName of sequentialPlugins) {
      expect(forkPluginToolExecutionMode(toolName)).toBe("sequential");
    }
    // Non-builtin shadowing of builtin names must stay sequential here too.
    expect(forkPluginToolExecutionMode("Read")).toBe("sequential");
    expect(forkPluginToolExecutionMode("Task")).toBe("sequential");
  });

  it("resolves delegate tool execution mode while rejecting unproven parallel hints", () => {
    // Reject unproven parallel hints on unknown or non-whitelisted tools.
    for (const toolName of [...sequentialPlugins, "Bash", "unknown_extension_tool"]) {
      expect(resolveDelegateToolExecutionMode(toolName, "parallel", toolExecutionMode)).toBe(
        "sequential",
      );
    }

    // Preserve builtin parallel tools when already marked parallel.
    for (const builtin of ["Read", "Glob", "Grep", "Write", "Edit", "Task"]) {
      expect(resolveDelegateToolExecutionMode(builtin, "parallel", toolExecutionMode)).toBe(
        "parallel",
      );
      expect(resolveDelegateToolExecutionMode(builtin, "sequential", toolExecutionMode)).toBe(
        "sequential",
      );
      expect(resolveDelegateToolExecutionMode(builtin, undefined, toolExecutionMode)).toBe(
        "sequential",
      );
    }

    // Preserve parallel on whitelisted fork plugin tools only when currentMode === "parallel".
    for (const toolName of whitelisted) {
      expect(resolveDelegateToolExecutionMode(toolName, "parallel", toolExecutionMode)).toBe(
        "parallel",
      );
      expect(resolveDelegateToolExecutionMode(toolName, "sequential", toolExecutionMode)).toBe(
        "sequential",
      );
      expect(resolveDelegateToolExecutionMode(toolName, undefined, toolExecutionMode)).toBe(
        "sequential",
      );
    }
  });
});
