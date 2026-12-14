import { describe, expect, it } from "vitest";
import { withoutBuiltinRoleExemplars } from "./no-builtin-subagents.js";

describe("withoutBuiltinRoleExemplars", () => {
  it("drops exactly the builtin role mentions from the upstream sentence", () => {
    const upstream =
      "Use it only when the work is genuinely separable and substantial: parallel exploration of independent directions that each need many tool calls (one Task per direction in the same assistant message), a large multi-file implementation with a complete spec (fixer), an adversarial read-only review of a non-trivial change you already finished (code-reviewer), or a wide search whose raw output would fill this context (explorer, test-runner). A single file lookup or a small edit does not warrant delegation.";
    const stripped = withoutBuiltinRoleExemplars(upstream);
    expect(stripped).not.toContain("fixer");
    expect(stripped).not.toContain("code-reviewer");
    expect(stripped).not.toContain("explorer");
    expect(stripped).not.toContain("test-runner");
    // The surrounding guidance survives untouched.
    expect(stripped).toContain("a large multi-file implementation with a complete spec,");
    expect(stripped).toContain(
      "a wide search whose raw output would fill this context.",
    );
    expect(stripped).toContain("(one Task per direction in the same assistant message)");
  });

  it("returns unrelated text byte-identical", () => {
    const text = "Delegate (carefully) when the work is separable.";
    expect(withoutBuiltinRoleExemplars(text)).toBe(text);
  });
});
