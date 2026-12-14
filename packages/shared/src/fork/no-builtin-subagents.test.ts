import { describe, expect, it } from "vitest";
import { stripBuiltinSubagents } from "./no-builtin-subagents.js";
import type { SubagentDefinition } from "../subagent-definition.js";

function definition(name: string, source: SubagentDefinition["source"]): SubagentDefinition {
  return { name, description: `${name} description`, prompt: "p", tools: [], source };
}

describe("stripBuiltinSubagents", () => {
  it("drops shipped definitions and keeps user documents in order", () => {
    const catalog = {
      definitions: [
        definition("mine-a", "user"),
        definition("explorer", "builtin"),
        definition("mine-b", "user"),
      ],
      builtins: [definition("explorer", "builtin")],
      diagnostics: ["kept"],
    };
    const stripped = stripBuiltinSubagents(catalog);
    expect(stripped.definitions.map((d) => d.name)).toEqual(["mine-a", "mine-b"]);
    expect(stripped.builtins).toEqual([]);
    // Unknown catalog fields ride along so every call site keeps its shape.
    expect(stripped.diagnostics).toEqual(["kept"]);
  });

  it("leaves a user-only catalog untouched apart from the empty builtins", () => {
    const catalog = {
      definitions: [definition("mine", "user")],
      builtins: [] as SubagentDefinition[],
    };
    const stripped = stripBuiltinSubagents(catalog);
    expect(stripped.definitions).toEqual(catalog.definitions);
    expect(stripped.builtins).toEqual([]);
  });

  it("empties a builtin-only catalog outright", () => {
    const stripped = stripBuiltinSubagents({
      definitions: [definition("explorer", "builtin")],
      builtins: [definition("explorer", "builtin")],
    });
    expect(stripped.definitions).toEqual([]);
    expect(stripped.builtins).toEqual([]);
  });
});
