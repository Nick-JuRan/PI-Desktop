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
 * value met after the budget is spent becomes the marker.
 */
export function previewReplayValue(value: unknown, limit: number): unknown {
  const budget = { left: Math.max(1, limit) };
  const walk = (node: unknown): unknown => {
    if (budget.left === 0) return VALUE_TRUNCATION_MARKER;
    if (typeof node === "string") {
      const clipped = truncateReplayText(node, budget.left);
      budget.left = Math.max(0, budget.left - countCodePoints(clipped, budget.left));
      return clipped;
    }
    if (Array.isArray(node)) {
      const output: unknown[] = [];
      for (const item of node) {
        if (budget.left === 0 || output.length >= MAX_PREVIEW_ENTRIES) {
          output.push(VALUE_TRUNCATION_MARKER);
          break;
        }
        output.push(walk(item));
      }
      return output;
    }
    if (node && typeof node === "object") {
      const output: Record<string, unknown> = {};
      let kept = 0;
      for (const [key, item] of Object.entries(node)) {
        if (budget.left === 0 || kept >= MAX_PREVIEW_ENTRIES) {
          output._truncated = true;
          break;
        }
        output[key] = walk(item);
        kept += 1;
      }
      return output;
    }
    return node;
  };
  return walk(value);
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
