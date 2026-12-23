import type {
  InsightLink,
  OverviewResponse,
  OverviewTimeShare,
} from "@nestrix-js/protocol";

import {
  formatFraction,
  formatPercent,
  type Tone,
  twoDigits,
  withSign,
} from "@/components/kit/format";

const DASH = "—";

/** "+41%", "−28%", "0%"; "—" when there is nothing to compare with. */
export function formatChange(change: number | null): string {
  if (change === null || !Number.isFinite(change)) return DASH;
  return withSign(change * 100, formatPercent, "0%");
}

/** `(after - before) / before`; `null` without a (non-zero) before. */
export function relativeChange(
  after: number,
  before: number | null | undefined,
): number | null {
  if (before === null || before === undefined || before === 0) return null;
  return (after - before) / before;
}

/** A difference of two fractions as percentage points: "+0.7 pt", "−1.2 pt"; "—" without both. */
export function formatPoints(delta: number | null): string {
  if (delta === null || !Number.isFinite(delta)) return DASH;
  return withSign(delta * 100, (m) => `${twoDigits(m)} pt`, "0 pt");
}

/** A fraction as a percentage with one decimal below 10%: "96.4%", "0.9%", "100%". */
export function formatShare(fraction: number): string {
  return formatFraction(fraction);
}

/**
 * Whether a change is good or bad news. `badDirection` says which way hurts: `up` for latency and
 * errors, `down` for Apdex, `none` for throughput (more or fewer requests is not news by itself).
 * A change under `epsilon` is neutral.
 */
export function toneOf(
  delta: number | null,
  badDirection: "up" | "down" | "none",
  epsilon = 0.0005,
): Tone {
  if (delta === null || badDirection === "none" || Math.abs(delta) < epsilon)
    return "neutral";
  const up = delta > 0;
  return up === (badDirection === "up") ? "worse" : "better";
}

/** "1,284", "12.4", "0.3": a rate with the precision a small number needs. */
export function formatRate(perMinute: number): string {
  if (!Number.isFinite(perMinute)) return DASH;
  if (perMinute >= 100) return Math.round(perMinute).toLocaleString("en");
  if (perMinute >= 10) return perMinute.toFixed(1).replace(/\.0$/, "");
  return perMinute.toFixed(2).replace(/0$/, "").replace(/\.0$/, "");
}

/** The error rate as a percentage without its sign: "1.9", "0", "12". */
export function formatErrorPercent(rate: number): string {
  const percent = rate * 100;
  if (percent === 0) return "0";
  return twoDigits(percent);
}

export const TIME_KINDS: Record<
  OverviewTimeShare["key"],
  {
    label: string /** The legend's wording; `label` is its tooltip. */;
    short: string;
    color: string;
  }
> = {
  db: { label: "Database", short: "Database", color: "--chart-1" },
  "http-out": { label: "Outgoing HTTP", short: "HTTP out", color: "--chart-3" },
  redis: { label: "Redis", short: "Redis", color: "--chart-5" },
  messaging: { label: "Messaging", short: "Messaging", color: "--chart-4" },
  app: { label: "App code (Nest)", short: "App code", color: "--chart-2" },
  other: { label: "Other", short: "Other", color: "--muted-foreground" },
};

/** Where an insight leads: the target view's path and its search params. */
export function insightHref(link: InsightLink): string {
  const path: Record<InsightLink["view"], string> = {
    route: "/route",
    errors: "/errors",
    dependencies: "/dependencies",
    slos: "/slos",
  };
  const query = new URLSearchParams({
    // The grouped errors view does not read a route from its link; the full list does.
    ...(link.view === "errors" && link.params.route ? { view: "all" } : {}),
    ...link.params,
  }).toString();
  return query === "" ? path[link.view] : `${path[link.view]}?${query}`;
}

/** Whether the overview has any request to talk about. */
export const hasTraffic = (data: OverviewResponse): boolean =>
  data.totals.count > 0;
