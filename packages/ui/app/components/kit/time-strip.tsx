import type { TimeByKind, TimeKind } from "@nestrix-js/protocol";

import { Link } from "@tanstack/react-router";

import { CATEGORY_BG } from "@/components/kit/category-style";
import {
  CATEGORIES,
  CATEGORY_LABELS,
  type TimeCategory,
} from "@/lib/trace-time";
import { cn } from "@/lib/utils";

const KIND: Record<TimeCategory, TimeKind> = {
  database: "db",
  cache: "redis",
  http: "http-out",
  messaging: "messaging",
  code: "app",
  other: "other",
};

/** The categories with time in `times`, in display order, with their share (0 to 1). */
export function timeParts(
  times: TimeByKind | undefined,
): { category: TimeCategory; share: number }[] {
  const parts = CATEGORIES.map((category) => ({
    category,
    ms: Math.max(0, times?.[KIND[category]] ?? 0),
  })).filter((p) => p.ms > 0);
  const total = parts.reduce((sum, p) => sum + p.ms, 0);
  return parts.map((p) => ({ category: p.category, share: p.ms / total }));
}

/**
 * Where the time went, as one bar: its length is `value` over `max` (the slowest row), its
 * colours the shares of `times`. One neutral bar when the backend does not send the times.
 */
export function TimeStrip({
  times,
  value,
  max,
}: {
  times: TimeByKind | undefined;
  value: number;
  max: number;
}) {
  const parts = timeParts(times);
  const pct = max > 0 ? Math.min(100, Math.max(1, (value / max) * 100)) : 0;
  const label = parts
    .map(
      (p) =>
        `${CATEGORY_LABELS[p.category]} ${Math.round(p.share * 100) || "<1"}%`,
    )
    .join(", ");
  return (
    <span className="block w-full" title={label || undefined}>
      <span
        data-testid="time-strip"
        data-pct={pct.toFixed(1)}
        className="flex h-2.5 min-w-1 gap-px overflow-hidden rounded-sm"
        style={{ width: `${pct}%` }}
      >
        {parts.length === 0 ? (
          <span
            className="flex-1"
            style={{ background: "var(--chart-neutral)" }}
          />
        ) : (
          parts.map((p) => (
            <span
              key={p.category}
              data-category={p.category}
              className={CATEGORY_BG[p.category]}
              style={{ flex: `${p.share} 1 0` }}
            />
          ))
        )}
      </span>
      {label && <span className="sr-only">{label}</span>}
    </span>
  );
}

/** The colours of the strips on the page: only the categories some strip shows. */
export function TimeLegend({
  rows,
}: {
  rows: readonly (TimeByKind | undefined)[];
}) {
  const used = new Set(
    rows.flatMap((times) => timeParts(times).map((p) => p.category)),
  );
  if (used.size === 0) return null;
  return (
    <ul
      data-testid="time-legend"
      className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
    >
      {CATEGORIES.filter((c) => used.has(c)).map((c) => (
        <li key={c} className="flex items-center gap-1.5">
          <span
            aria-hidden
            className={cn("size-2.5 rounded-sm", CATEGORY_BG[c])}
          />
          {CATEGORY_LABELS[c]}
        </li>
      ))}
    </ul>
  );
}

/** Where the statements, calls or classes behind a category are listed. */
const CATEGORY_PAGE: Partial<Record<TimeCategory, string>> = {
  database: "/queries",
  cache: "/queries",
  http: "/dependencies",
  messaging: "/dependencies",
  code: "/classes",
};

/**
 * Where the app's time goes, over every request of the window: one band, with each kind of work
 * and its share under it. A kind links to the page that lists what is behind it (`search`, the
 * page's scope, goes along).
 */
export function TimeBand({
  times,
  search = "",
}: {
  times: TimeByKind;
  search?: string;
}) {
  const parts = timeParts(times).map((p) => ({
    ...p,
    label: CATEGORY_LABELS[p.category],
    percent: `${Math.round(p.share * 100) || "<1"}%`,
  }));
  return (
    <div data-testid="time-band" className="space-y-3">
      <div
        role="img"
        aria-label={parts.map((p) => `${p.label} ${p.percent}`).join(", ")}
        className="flex h-9 gap-0.5 overflow-hidden rounded-lg"
      >
        {parts.map((p) => (
          <span
            key={p.category}
            data-category={p.category}
            className={cn("min-w-1", CATEGORY_BG[p.category])}
            style={{ flex: `${p.share} 1 0` }}
          />
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
        {parts.map((p) => {
          const page = CATEGORY_PAGE[p.category];
          const text = (
            <>
              <span className="font-semibold tabular-nums">{p.percent}</span>{" "}
              <span className="text-muted-foreground">{p.label}</span>
            </>
          );
          return (
            <li key={p.category} className="flex items-center gap-2">
              <span
                aria-hidden
                className={cn("size-2.5 rounded-sm", CATEGORY_BG[p.category])}
              />
              {page ? (
                <Link
                  to={`${page}${search}` as "/"}
                  className="underline-offset-4 hover:underline"
                >
                  {text}
                </Link>
              ) : (
                <span>{text}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
