import { RENDERER_SESSION_CONTENT_LIMIT } from "../ipc/session-read-bounds";

/**
 * Display caps for the tool-row replay the main process re-emits after a
 * `tool_end` (`message_end` with the persisted row, see runtime/sidecar.ts).
 *
 * The renderer caps the live `tool_end` payload (`capToolResultForDisplay`,
 * apps/desktop/src/lib/tool-result-display.ts — this module's renderer twin;
 * keep the semantics of the two aligned) and host-core caps every history
 * read (`record_to_ui_for_display`). The replay was the one remaining
 * uncapped inflow: it carried the full result twice (`content` string +
 * `toolResult` value) and replaced the renderer's capped row, so a
 * delegate-heavy session grew the renderer heap by the whole transcript. The
 * persisted copy in the outbox stays untouched — only the emitted envelope is
 * bounded, with the same limit and markers the other two paths use, so all
 * three read alike.
 */
export const REPLAY_TRUNCATION_MARKER =
  "\n\n[truncated for display; the full content remains in the transcript]";
const VALUE_TRUNCATION_MARKER = "[truncated for display]";
/** Entries kept per array or object before the rest is replaced by a marker. */
const MAX_PREVIEW_ENTRIES = 256;
/** Maximum container nesting depth before replacing nested subtrees with a marker. */
const MAX_PREVIEW_DEPTH = 32;
/** Per-entry report cap for `TaskWait` `details.delegations` payloads. */
const MAX_DELEGATION_REPORT_PREVIEW = 2048;
const PRESERVED_DELEGATION_FIELDS = new Set<string>([
  "delegationId",
  "agent",
  "status",
  "modelId",
  "thinkingLevel",
  "startedAt",
  "completedAt",
  "error",
  "scratchReportPath",
]);

function isDelegationListDetails(
  value: unknown,
): value is Record<string, unknown> & { delegations: unknown[] } {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Array.isArray((value as { delegations?: unknown }).delegations),
  );
}

function hasCycleOrDepthOverflow(
  node: unknown,
  seen: WeakSet<object>,
  depth: number,
): boolean {
  if (!node || typeof node !== "object") return false;
  if (depth >= MAX_PREVIEW_DEPTH || seen.has(node)) return true;
  seen.add(node);
  try {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (hasCycleOrDepthOverflow(item, seen, depth + 1)) return true;
      }
      return false;
    }
    for (const item of Object.values(node)) {
      if (hasCycleOrDepthOverflow(item, seen, depth + 1)) return true;
    }
    return false;
  } finally {
    seen.delete(node);
  }
}

function sanitizePreservedValue(
  node: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (!node || typeof node !== "object") return node;
  return hasCycleOrDepthOverflow(node, seen, depth) ? VALUE_TRUNCATION_MARKER : node;
}

type ReplayableMessage = {
  role?: string;
  content?: unknown;
  toolResult?: unknown;
};

function scanCodePoints(text: string, stopAt: number): { count: number; offset: number } {
  let offset = 0;
  let count = 0;
  while (offset < text.length && count < stopAt) {
    const code = text.charCodeAt(offset);
    offset += code >= 0xd800 && code <= 0xdbff && offset + 1 < text.length ? 2 : 1;
    count += 1;
  }
  return { count, offset };
}

function countCodePoints(text: string, limit: number): number {
  return scanCodePoints(text, Math.min(text.length, limit + 1)).count;
}

/** Keep the head of `text` within `limit` code points, marker included. */
export function truncateReplayText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const reach = scanCodePoints(text, limit + 1);
  if (reach.count <= limit) return text;
  const markerLength = REPLAY_TRUNCATION_MARKER.length; // ASCII: one unit per code point
  if (limit <= markerLength) return REPLAY_TRUNCATION_MARKER.slice(0, limit);
  const head = scanCodePoints(text, limit - markerLength);
  return text.slice(0, head.offset) + REPLAY_TRUNCATION_MARKER;
}

/**
 * Bound a structured value by one shared character budget, keeping its shape:
 * strings are clipped, long arrays and objects are cut with a marker, and any
 * value met after the budget is spent becomes the marker. Cycles and nesting
 * past `MAX_PREVIEW_DEPTH` degrade to the marker instead of overflowing the
 * stack, and `TaskWait` `details.delegations` entries keep their structural
 * metadata even after `content` exhausts the shared budget.
 */
export function previewReplayValue(value: unknown, limit: number): unknown {
  const budget = { left: Math.max(1, limit) };
  const seen = new WeakSet<object>();
  const walkDelegationEntry = (entry: unknown, depth: number): unknown => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return walk(entry, depth);
    }
    if (depth >= MAX_PREVIEW_DEPTH || seen.has(entry)) return VALUE_TRUNCATION_MARKER;
    seen.add(entry);
    try {
      const output: Record<string, unknown> = {};
      let kept = 0;
      for (const [key, item] of Object.entries(entry)) {
        if (PRESERVED_DELEGATION_FIELDS.has(key)) {
          output[key] = sanitizePreservedValue(item, seen, depth + 1);
          continue;
        }
        if (key === "report" && typeof item === "string") {
          output[key] = truncateReplayText(item, MAX_DELEGATION_REPORT_PREVIEW);
          continue;
        }
        if (kept >= MAX_PREVIEW_ENTRIES) {
          output._truncated = true;
          break;
        }
        output[key] = walk(item, depth + 1);
        kept += 1;
      }
      return output;
    } finally {
      seen.delete(entry);
    }
  };
  const walkDelegationDetails = (
    details: Record<string, unknown> & { delegations: unknown[] },
    depth: number,
  ): unknown => {
    if (depth >= MAX_PREVIEW_DEPTH || seen.has(details)) return VALUE_TRUNCATION_MARKER;
    seen.add(details);
    try {
      const output: Record<string, unknown> = {};
      let kept = 0;
      for (const [key, item] of Object.entries(details)) {
        if (key === "delegations" && Array.isArray(item)) {
          output.delegations = item.map((entry) => walkDelegationEntry(entry, depth + 1));
          continue;
        }
        if (budget.left === 0 || kept >= MAX_PREVIEW_ENTRIES) {
          output._truncated = true;
          continue;
        }
        output[key] = walk(item, depth + 1);
        kept += 1;
      }
      return output;
    } finally {
      seen.delete(details);
    }
  };
  const walk = (node: unknown, depth: number): unknown => {
    if (node && typeof node === "object" && !Array.isArray(node)) {
      if (isDelegationListDetails(node)) return walkDelegationDetails(node, depth);
      if (depth >= MAX_PREVIEW_DEPTH || seen.has(node)) return VALUE_TRUNCATION_MARKER;
      seen.add(node);
      try {
        const output: Record<string, unknown> = {};
        let kept = 0;
        let budgetExhausted = false;
        for (const [key, item] of Object.entries(node)) {
          if (key === "details" && isDelegationListDetails(item)) {
            output.details = walkDelegationDetails(item, depth + 1);
            continue;
          }
          if (budget.left === 0 || kept >= MAX_PREVIEW_ENTRIES) {
            budgetExhausted = true;
            continue;
          }
          output[key] = walk(item, depth + 1);
          kept += 1;
        }
        if (budgetExhausted) output._truncated = true;
        return output;
      } finally {
        seen.delete(node);
      }
    }
    if (budget.left === 0) return VALUE_TRUNCATION_MARKER;
    if (typeof node === "string") {
      const clipped = truncateReplayText(node, budget.left);
      budget.left = Math.max(0, budget.left - countCodePoints(clipped, budget.left));
      return clipped;
    }
    if (Array.isArray(node)) {
      if (depth >= MAX_PREVIEW_DEPTH || seen.has(node)) return VALUE_TRUNCATION_MARKER;
      seen.add(node);
      try {
        const output: unknown[] = [];
        for (const item of node) {
          if (budget.left === 0 || output.length >= MAX_PREVIEW_ENTRIES) {
            output.push(VALUE_TRUNCATION_MARKER);
            break;
          }
          output.push(walk(item, depth + 1));
        }
        return output;
      } finally {
        seen.delete(node);
      }
    }
    return node;
  };
  return walk(value, 0);
}

function delegationEntryNeedsPreview(
  entry: unknown,
  budget: { left: number },
  seen: WeakSet<object>,
  depth: number,
): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return valueNeedsPreview(entry, budget, seen, depth);
  }
  if (depth >= MAX_PREVIEW_DEPTH || seen.has(entry)) return true;
  seen.add(entry);
  try {
    const keys = Object.keys(entry);
    const record = entry as Record<string, unknown>;
    let kept = 0;
    for (const key of keys) {
      const item = record[key];
      if (PRESERVED_DELEGATION_FIELDS.has(key)) {
        if (hasCycleOrDepthOverflow(item, seen, depth + 1)) return true;
        continue;
      }
      if (key === "report" && typeof item === "string") {
        if (truncateReplayText(item, MAX_DELEGATION_REPORT_PREVIEW) !== item) return true;
        continue;
      }
      if (kept >= MAX_PREVIEW_ENTRIES) return true;
      if (valueNeedsPreview(item, budget, seen, depth + 1)) return true;
      kept += 1;
    }
    return false;
  } finally {
    seen.delete(entry);
  }
}

function delegationDetailsNeedsPreview(
  details: Record<string, unknown> & { delegations: unknown[] },
  budget: { left: number },
  seen: WeakSet<object>,
  depth: number,
): boolean {
  if (depth >= MAX_PREVIEW_DEPTH || seen.has(details)) return true;
  seen.add(details);
  try {
    let kept = 0;
    for (const [key, item] of Object.entries(details)) {
      if (key === "delegations" && Array.isArray(item)) {
        for (const entry of item) {
          if (delegationEntryNeedsPreview(entry, budget, seen, depth + 1)) return true;
        }
        continue;
      }
      if (budget.left === 0 || kept >= MAX_PREVIEW_ENTRIES) return true;
      if (valueNeedsPreview(item, budget, seen, depth + 1)) return true;
      kept += 1;
    }
    return false;
  } finally {
    seen.delete(details);
  }
}

function valueNeedsPreview(
  node: unknown,
  budget: { left: number },
  seen: WeakSet<object>,
  depth: number,
): boolean {
  if (node && typeof node === "object" && !Array.isArray(node)) {
    if (isDelegationListDetails(node)) {
      return delegationDetailsNeedsPreview(node, budget, seen, depth);
    }
    if (depth >= MAX_PREVIEW_DEPTH || seen.has(node)) return true;
    seen.add(node);
    try {
      const keys = Object.keys(node);
      if (keys.length > MAX_PREVIEW_ENTRIES) return true;
      const record = node as Record<string, unknown>;
      for (const key of keys) {
        const item = record[key];
        if (key === "details" && isDelegationListDetails(item)) {
          if (delegationDetailsNeedsPreview(item, budget, seen, depth + 1)) return true;
          continue;
        }
        if (budget.left === 0 || valueNeedsPreview(item, budget, seen, depth + 1)) return true;
      }
      return false;
    } finally {
      seen.delete(node);
    }
  }
  if (budget.left === 0) return true;
  if (typeof node === "string") {
    const reach = scanCodePoints(node, Math.min(node.length, budget.left + 1));
    if (reach.count > budget.left) return true;
    budget.left -= reach.count;
    return false;
  }
  if (Array.isArray(node)) {
    if (depth >= MAX_PREVIEW_DEPTH || seen.has(node)) return true;
    if (node.length > MAX_PREVIEW_ENTRIES) return true;
    seen.add(node);
    try {
      for (const item of node) {
        if (budget.left === 0 || valueNeedsPreview(item, budget, seen, depth + 1)) return true;
      }
      return false;
    } finally {
      seen.delete(node);
    }
  }
  return false;
}

/**
 * Bound a structured value only when it exceeds the display budget or entry cap.
 * Returns the original reference untouched for normal small payloads so callers
 * avoid unnecessary cloning.
 */
export function previewReplayValueIfNeeded(value: unknown, limit: number): unknown {
  if (!valueNeedsPreview(value, { left: Math.max(1, limit) }, new WeakSet<object>(), 0)) {
    return value;
  }
  return previewReplayValue(value, limit);
}

/**
 * Bound live `tool_end` / `tool_update` event payloads before sending over IPC.
 * Leaves the persisted copy and original envelope untouched, and returns the
 * original envelope reference when nothing exceeds the display cap.
 */
export function capLiveEventForDisplay<
  T extends { event?: { type?: string; result?: unknown; partialResult?: unknown } },
>(envelope: T, limit: number = RENDERER_SESSION_CONTENT_LIMIT): T {
  const event = envelope.event;
  if (!event) return envelope;
  if (event.type === "tool_end") {
    const capped = previewReplayValueIfNeeded(event.result, limit);
    if (capped === event.result) return envelope;
    return { ...envelope, event: { ...event, result: capped } };
  }
  if (event.type === "tool_update") {
    const capped = previewReplayValueIfNeeded(event.partialResult, limit);
    if (capped === event.partialResult) return envelope;
    return { ...envelope, event: { ...event, partialResult: capped } };
  }
  return envelope;
}

/**
 * The emitted copy of a persisted tool row, bounded for display. Returns the
 * input object itself when nothing needs clipping, so small results keep
 * their identity and the persisted copy is never mutated.
 */
export function capReplayMessageForDisplay<T extends ReplayableMessage>(
  message: T,
  limit: number = RENDERER_SESSION_CONTENT_LIMIT,
): T {
  if (message.role !== "tool") return message;
  const content = message.content;
  const cappedContent =
    typeof content === "string" ? truncateReplayText(content, limit) : content;
  const needsResultCap =
    message.toolResult !== undefined &&
    (typeof message.toolResult !== "string" || message.toolResult.length > limit);
  if (cappedContent === content && !needsResultCap) return message;
  return {
    ...message,
    content: cappedContent,
    ...(message.toolResult === undefined
      ? {}
      : { toolResult: previewReplayValue(message.toolResult, limit) }),
  };
}
