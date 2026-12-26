import type { TimeKind } from "@nestrix-js/protocol";

import { CATEGORY_LABELS, type TimeCategory } from "@/lib/trace-time";

/**
 * Background of each time category, shared by the "where the time went" bar and the waterfall
 * bars. Theme tokens only. A slow database call is `bg-warning` in the waterfall (a state, not
 * a category), so no category uses that token.
 */
export const CATEGORY_BG: Record<TimeCategory, string> = {
  database: "bg-chart-4",
  cache: "bg-flame-deps",
  http: "bg-flame-runtime",
  messaging: "bg-chart-5",
  code: "bg-flame-app",
  other: "bg-muted-foreground/50",
};

/** The API's name of each category: a page shows either under the same label and colour. */
export const CATEGORY_KIND: Record<TimeCategory, TimeKind> = {
  database: "db",
  cache: "redis",
  http: "http-out",
  messaging: "messaging",
  code: "app",
  other: "other",
};

/** The label and the background of each kind the API answers with, in display order. */
export const TIME_KINDS = Object.fromEntries(
  Object.entries(CATEGORY_KIND).map(([category, kind]) => [
    kind,
    {
      label: CATEGORY_LABELS[category as TimeCategory],
      bg: CATEGORY_BG[category as TimeCategory],
    },
  ]),
) as Record<TimeKind, { label: string; bg: string }>;
