/** Plugin-wide error class and uniform tool error formatter. */

export class PatentWorkflowError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "PatentWorkflowError";
    this.code = code;
    Object.assign(this, details);
  }
}

export function fail(code, message, details) {
  throw new PatentWorkflowError(code, message, details);
}

/** Map any thrown value to the uniform `{ ok: false, error }` tool result. */
export function toErrorResult(error) {
  if (error && typeof error === "object" && typeof error.code === "string") {
    const payload = {
      code: error.code,
      message: error instanceof Error ? error.message : String(error),
    };
    if (Array.isArray(error.violations)) payload.violations = error.violations;
    if (Array.isArray(error.warnings) && error.warnings.length > 0) payload.warnings = error.warnings;
    if (Array.isArray(error.conflicts)) payload.conflicts = error.conflicts;
    if (error.details !== undefined) payload.details = error.details;
    return { ok: false, error: payload };
  }
  return {
    ok: false,
    error: {
      code: "UNEXPECTED_ERROR",
      message: error instanceof Error ? error.message : String(error),
    },
  };
}
