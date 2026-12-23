import type { RequestFilters } from "@/lib/params";

/**
 * How many filters sit behind "More filters". The search box and "Failed only"
 * (`hasErrors=true`) are on the page itself, so they do not count.
 */
export function panelFilterCount(filters: RequestFilters): number {
  return [
    filters.route,
    filters.method,
    filters.status,
    filters.type,
    filters.hasErrors === "false" ? "false" : null,
    filters.attrKey !== null && filters.attrValue !== null ? "attr" : null,
    filters.release,
    filters.user,
    filters.minDurationMs,
    filters.maxDurationMs,
    filters.fromUnixMs !== null && filters.toUnixMs !== null ? "range" : null,
  ].filter((value) => value !== null).length;
}
