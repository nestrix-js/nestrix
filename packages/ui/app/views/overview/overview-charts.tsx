import type {
  CompareRange,
  OverviewRelease,
  OverviewSeriesPoint,
} from "@nestrix-js/protocol";

import { AreaChart } from "@/components/kit/area-chart";
import { BarChart } from "@/components/kit/bar-chart";
import { releaseName } from "@/components/kit/format";
import { PERCENTILE_COLOR } from "@/components/kit/series-colors";
import { formatDuration } from "@/lib/format";

/**
 * p50 (typical) and p95 (slowest 5%) of the current window as lines, the previous window's p95 in grey (aligned
 * by bucket), and a vertical marker where a release first appeared. The kit's `AreaChart` with
 * the Overview's series.
 */
export function LatencyChart({
  series,
  previousSeries,
  releases,
  current,
}: {
  series: readonly OverviewSeriesPoint[];
  previousSeries: readonly OverviewSeriesPoint[];
  releases: readonly OverviewRelease[];
  current: CompareRange;
}) {
  const value = (p: OverviewSeriesPoint, key: "p50Ms" | "p95Ms") =>
    p.count > 0 ? (p[key] ?? null) : null;
  const p50 = series.map((p) => value(p, "p50Ms"));
  const p95 = series.map((p) => value(p, "p95Ms"));
  const prev = series.map((_, i) => {
    const p = previousSeries[i];
    return p ? value(p, "p95Ms") : null;
  });
  const peak = Math.max(
    1,
    ...[...p50, ...p95, ...prev].filter((v): v is number => v !== null),
  );
  return (
    <AreaChart
      heightClass="h-44"
      testId="latency-chart"
      markerTestId="release-marker"
      markerLabelTestId="release-label"
      label={`Latency percentiles over the window, peak ${formatDuration(peak)}`}
      format={formatDuration}
      fromUnixMs={current.fromUnixMs}
      toUnixMs={current.toUnixMs}
      previous={prev}
      series={[
        {
          id: "p95",
          label: "Slowest 5%",
          color: PERCENTILE_COLOR.p95,
          values: p95,
        },
        {
          id: "p50",
          label: "Typical",
          color: PERCENTILE_COLOR.p50,
          values: p50,
        },
      ]}
      markers={releases.map((r) => ({
        id: r.version,
        atUnixMs: r.firstSeenUnixMs,
        label: `${releaseName(r.version)} deployed ${new Date(
          r.firstSeenUnixMs,
        ).toLocaleTimeString("en", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })}`,
      }))}
    />
  );
}

/** Requests per bucket as bars, the errors stacked in red on top. */
export function ThroughputBars({
  series,
}: {
  series: readonly OverviewSeriesPoint[];
}) {
  const max = Math.max(1, ...series.map((p) => p.count));
  return (
    <BarChart
      heightClass="h-44"
      testId="throughput-bars"
      barTestId="throughput-bar"
      label={`Requests per bucket, peak ${max}; errors stacked on top`}
      max={max}
      items={series.map((p) => {
        const errors = Math.min(p.errors, p.count);
        return {
          key: String(p.timeUnixMs),
          label: String(p.timeUnixMs),
          title: `${p.count} requests, ${p.errors} errors`,
          attrs: { "data-count": p.count, "data-errors": p.errors },
          segments: [
            { value: p.count - errors, color: "--chart-1" },
            { value: errors, color: "--destructive" },
          ],
        };
      })}
    />
  );
}
