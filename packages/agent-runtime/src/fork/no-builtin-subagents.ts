/**
 * Fork feature: ship no builtin subagents (90-fork/09).
 *
 * The `Task` tool description upstream ships recommends its builtin roles by
 * name as delegation exemplars. This fork strips those definitions from the
 * catalog, so the exemplars would teach the model to call roles that do not
 * exist. The wrapper removes exactly the parenthetical role mentions from the
 * upstream sentence, which is passed in verbatim; everything else of the text
 * is returned byte-identical.
 */
const BUILTIN_ROLE_EXEMPLARS = [
  " (fixer)",
  " (code-reviewer)",
  " (explorer, test-runner)",
] as const;

export function withoutBuiltinRoleExemplars(text: string): string {
  let out = text;
  for (const exemplar of BUILTIN_ROLE_EXEMPLARS) {
    out = out.split(exemplar).join("");
  }
  return out;
}
