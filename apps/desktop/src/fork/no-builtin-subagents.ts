/**
 * Fork feature: ship no builtin subagents (90-fork/09).
 *
 * The main process already strips shipped definitions from the catalog, so
 * this wrap is the renderer's own guarantee: the Settings builtin group stays
 * empty whatever a main process answers — an older one from before the strip
 * during an update, or the catalog-failure fallback rows.
 */
export function forkBuiltinSubagentRows<T>(upstreamRows: readonly T[]): T[] {
  void upstreamRows;
  return [];
}
