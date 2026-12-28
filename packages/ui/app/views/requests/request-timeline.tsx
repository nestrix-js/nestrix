import type { TraceTimelineResponse } from "@nestrix-js/protocol";
import { useEffect, useRef } from "react";
import uPlot from "uplot";

import { gridTicks } from "@/components/kit/chart-axis";
import { Swatch } from "@/components/kit/donut";
import { Section } from "@/components/kit/section";
import { ErrorState } from "@/components/kit/states";
import {
  cssColor,
  NO_LEGEND,
  timeAxis,
  valueAxis,
} from "@/components/kit/uplot-preset";
import { Button } from "@/components/ui/button";
import { windowText } from "@/lib/windows";
import {
  formatClock,
  rangeOfBuckets,
  type TimeRange,
} from "@/views/requests/timeline-range";

type Bucket = TraceTimelineResponse["buckets"][number];
/** Sampled requests in one bucket, whatever the outcome. */
const total = (b: Bucket): number => b.ok + b.clientError + b.serverError;

/** A drag shorter than this many pixels is a click. */
const MIN_DRAG_PX = 4;
const HEIGHT = 140;

const LEGEND = [
  { label: "ok", color: "--success" },
  { label: "4xx", color: "--warning" },
  { label: "5xx or error", color: "--destructive" },
] as const;

/** Stacked series for uPlot: each is a running total, drawn largest first so the smaller ones overlay it. */
function stack(data: TraceTimelineResponse): (number | null)[][] {
  const xs = data.buckets.map(
    (b) => (b.startUnixMs + data.bucketMs / 2) / 1000,
  );
  return [
    xs,
    data.buckets.map(total),
    data.buckets.map((b) => b.clientError + b.serverError),
    data.buckets.map((b) => b.serverError),
  ];
}

/**
 * Sampled requests per bucket, split by outcome, above the request list. Dragging over the chart,
 * or clicking a bar, sets the list's time range through `onRange`.
 */
export function RequestTimeline({
  data,
  error,
  range,
  onRange,
}: {
  /** The timeline answer for the page's window; `undefined` until the first one arrives. */
  data: TraceTimelineResponse | undefined;
  /** Set when loading failed and there is nothing to show. */
  error: Error | null;
  range: TimeRange | null;
  onRange: (range: TimeRange | null) => void;
}) {
  const windowMinutes = data?.windowMinutes;

  const hostRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<uPlot | null>(null);
  const latest = useRef({ data, onRange });
  latest.current = { data, onRange };
  const dragged = useRef(false);

  // The plot exists once the first answer has arrived; later answers only replace its data.
  const ready = data !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `ready` and `windowMinutes` stand for what the plot is built from; data and callbacks are read through `latest`
  useEffect(() => {
    const el = hostRef.current;
    const first = latest.current.data;
    if (!el || !first) return;
    const bars = uPlot.paths.bars?.({ size: [0.9, 64], align: 0 });
    const fill = (name: string) => cssColor(name);
    const plot = new uPlot(
      {
        width: el.clientWidth || 480,
        height: HEIGHT,
        legend: NO_LEGEND,
        cursor: {
          drag: { x: true, y: false, setScale: false },
          points: { show: false },
        },
        select: { show: true, left: 0, top: 0, width: 0, height: 0 },
        axes: [
          { ...timeAxis(), grid: { show: false } },
          {
            ...valueAxis((v) => String(Math.round(v)), 36),
            ticks: { show: false },
            splits: (_u, _a, _min, max) => [0, ...gridTicks(max, true)],
          },
        ],
        scales: {
          x: {
            time: true,
            // The whole window, so every bar is inside it and the edges are bucket edges.
            range: () => {
              const d = latest.current.data;
              return d
                ? [
                    d.fromUnixMs / 1000,
                    (d.fromUnixMs + d.buckets.length * d.bucketMs) / 1000,
                  ]
                : [0, 1];
            },
          },
          y: { range: (_u, _min, max) => [0, Math.max(max, 1) * 1.1] },
        },
        series: [
          {},
          {
            label: "ok",
            stroke: fill("--success"),
            fill: fill("--success"),
            points: { show: false },
            paths: bars,
          },
          {
            label: "4xx",
            stroke: fill("--warning"),
            fill: fill("--warning"),
            points: { show: false },
            paths: bars,
          },
          {
            label: "5xx or error",
            stroke: fill("--destructive"),
            fill: fill("--destructive"),
            points: { show: false },
            paths: bars,
          },
        ],
        hooks: {
          setSelect: [
            (u) => {
              const current = latest.current.data;
              if (!current || u.select.width < MIN_DRAG_PX) return;
              dragged.current = true;
              const from = u.posToVal(u.select.left, "x") * 1000;
              const to = u.posToVal(u.select.left + u.select.width, "x") * 1000;
              u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
              latest.current.onRange(
                rangeOfBuckets(
                  from,
                  to,
                  current.fromUnixMs,
                  current.bucketMs,
                  current.buckets.length,
                ),
              );
            },
          ],
        },
      },
      stack(first) as uPlot.AlignedData,
      el,
    );
    plotRef.current = plot;
    const onClick = () => {
      // A drag ends in a click event too; it has been handled by `setSelect`.
      if (dragged.current) {
        dragged.current = false;
        return;
      }
      const current = latest.current.data;
      const idx = plot.cursor.idx;
      if (!current || idx === null || idx === undefined) return;
      const bucket = current.buckets[idx];
      if (!bucket || total(bucket) === 0) return;
      latest.current.onRange(
        rangeOfBuckets(
          bucket.startUnixMs,
          bucket.startUnixMs,
          current.fromUnixMs,
          current.bucketMs,
          current.buckets.length,
        ),
      );
    };
    plot.over.addEventListener("click", onClick);
    const observer = new ResizeObserver(() => {
      const width = el.clientWidth;
      if (width > 0) plot.setSize({ width, height: HEIGHT });
    });
    observer.observe(el);
    return () => {
      plot.over.removeEventListener("click", onClick);
      observer.disconnect();
      plot.destroy();
      plotRef.current = null;
    };
  }, [ready, windowMinutes]);

  useEffect(() => {
    if (data) plotRef.current?.setData(stack(data) as uPlot.AlignedData);
  }, [data]);

  const sampled = data?.buckets.reduce((n, b) => n + total(b), 0) ?? 0;
  return (
    <Section
      title="Requests over time"
      description={
        data
          ? `${sampled.toLocaleString("en-US")} sampled requests in ${windowText(data.windowMinutes)}. Drag over the chart, or click a bar, to filter the list by time.`
          : "Drag over the chart, or click a bar, to filter the list by time."
      }
      source="from sampled traces"
      testId="timeline-panel"
      actions={
        range && (
          <Button
            size="sm"
            variant="outline"
            data-testid="timeline-range"
            onClick={() => onRange(null)}
          >
            {formatClock(range.fromUnixMs)} to {formatClock(range.toUnixMs)}:
            clear
          </Button>
        )
      }
    >
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {LEGEND.map((item) => (
          <li key={item.color} className="flex items-center gap-1.5">
            <Swatch color={item.color} />
            {item.label}
          </li>
        ))}
      </ul>
      {error && data === undefined && (
        <ErrorState
          testId="timeline-error"
          title="Could not load the timeline."
          message={error.message}
          className="py-4"
        />
      )}
      <div
        ref={hostRef}
        role="img"
        aria-label="Sampled requests per time bucket, by outcome"
        data-testid="timeline"
        data-buckets={data?.buckets.length ?? 0}
        className="w-full"
      />
    </Section>
  );
}
