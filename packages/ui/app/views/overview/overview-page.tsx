import type {
  Insight,
  OverviewResponse,
  RouteCompareRow,
  Slo,
  TimeByKind,
} from "@nestrix-js/protocol";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CircleAlert, CircleCheck, Clock } from "lucide-react";
import { useQueryStates } from "nuqs";
import { type ReactNode, useMemo, useState } from "react";

import { Delta } from "@/components/kit/delta";
import { Swatch } from "@/components/kit/donut";
import { PageHeader } from "@/components/kit/page-header";
import { Section } from "@/components/kit/section";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { PERCENTILE_COLOR } from "@/components/kit/series-colors";
import { SkeletonChart, SkeletonList } from "@/components/kit/skeletons";
import { SourceLabel } from "@/components/kit/source-label";
import { EmptyState, ErrorState } from "@/components/kit/states";
import { TimeBand, TimeLegend, TimeStrip } from "@/components/kit/time-strip";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  getErrorGroups,
  getMeta,
  getOverview,
  getQueries,
  getRouteCompare,
  getSlos,
} from "@/lib/api";
import { useEnvironment } from "@/lib/environment";
import { formatDuration } from "@/lib/format";
import { pollInterval, usePaused } from "@/lib/live";
import { routeWindowParser } from "@/lib/params";
import { useService } from "@/lib/service";
import { cn } from "@/lib/utils";
import { windowChoices, windowLabel } from "@/lib/windows";
import {
  buildFixList,
  type FixItem,
  headline,
} from "@/views/overview/fix-list";
import { LatencyChart, ThroughputBars } from "@/views/overview/overview-charts";
import {
  formatChange,
  formatShare,
  hasTraffic,
  insightHref,
  relativeChange,
  toneOf,
} from "@/views/overview/overview-format";
import { routeDetailHref } from "@/views/route/route-detail";
import {
  describeMethod,
  describeRoute,
  routeKey,
} from "@/views/routes/route-stats";
import { BudgetRing } from "@/views/slos/budget-ring";
import { budgetState } from "@/views/slos/slo-format";

const DEFAULT_WINDOW = 15;
/** Errors and queries are read from stored traces, which costs more than the counters. */
const SLOW_POLL_MS = 10_000;
const SHOWN_FIXES = 5;
const SHOWN_ROUTES = 8;

function FixRow({ item }: { item: FixItem }) {
  const failing = item.kind === "failing";
  const Icon = item.kind === "faster" ? Clock : CircleAlert;
  return (
    <li
      data-testid="fix-item"
      data-kind={item.kind}
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-3 border-t border-border p-4 first:border-t-0 sm:flex-nowrap",
        failing && "bg-destructive/5",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "grid size-10 shrink-0 place-items-center rounded-lg [&_svg]:size-5",
          failing
            ? "bg-destructive text-white"
            : "bg-warning/15 text-warning-text",
        )}
      >
        <Icon />
      </span>
      <div className="min-w-0 flex-1 basis-60 space-y-0.5">
        <h3 className="font-semibold break-words">{item.title}</h3>
        <p className="text-sm break-words text-muted-foreground">
          {item.reason}
          {item.code && (
            <>
              {" "}
              <code
                title={item.code}
                className="inline-block max-w-full truncate align-bottom font-mono text-xs leading-5"
              >
                {item.code}
              </code>
            </>
          )}
        </p>
      </div>
      <Link
        to={item.action.href as "/"}
        className={cn(
          buttonVariants({
            variant: failing ? "default" : "outline",
            size: "lg",
          }),
        )}
      >
        {item.action.label}
      </Link>
    </li>
  );
}

function FixList({ items }: { items: readonly FixItem[] }) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return null;
  const shown = all ? items : items.slice(0, SHOWN_FIXES);
  return (
    <section
      aria-label="What to fix"
      data-testid="fix-list"
      className="overflow-hidden rounded-xl border border-border bg-background"
    >
      <ul>
        {shown.map((item) => (
          <FixRow key={item.id} item={item} />
        ))}
      </ul>
      {items.length > SHOWN_FIXES && (
        <div className="border-t border-border p-2 text-center">
          <Button variant="ghost" size="sm" onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show ${items.length - SHOWN_FIXES} more`}
          </Button>
        </div>
      )}
    </section>
  );
}

function Better({ items }: { items: readonly Insight[] }) {
  if (items.length === 0) return null;
  return (
    <details data-testid="better" className="text-sm">
      <summary className="inline-flex cursor-pointer items-center gap-2 rounded text-muted-foreground hover:text-foreground">
        <CircleCheck className="size-4 text-success" aria-hidden />
        {items.length} {items.length === 1 ? "thing" : "things"} got better
      </summary>
      <ul className="mt-2 space-y-1 pl-6">
        {items.map((i) => (
          <li key={i.id}>
            <Link
              to={insightHref(i.link) as "/"}
              className="underline-offset-4 hover:underline"
            >
              {i.title}
            </Link>
          </li>
        ))}
      </ul>
    </details>
  );
}

function Figure({
  value,
  label,
  title,
}: {
  value: string;
  label: string;
  title?: string;
}) {
  return (
    <span title={title} className="inline-flex items-baseline gap-1.5">
      <span className="font-semibold tabular-nums">{value}</span>{" "}
      <span className="text-sm text-muted-foreground">{label}</span>
    </span>
  );
}

function ChartBlock({
  title,
  testId,
  figures,
  legend,
  children,
}: {
  title: string;
  testId: string;
  figures: ReactNode;
  legend: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      data-testid={testId}
      aria-label={title}
      className="min-w-0 space-y-4 rounded-xl border border-border bg-background p-5"
    >
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
        <h3 className="mr-auto font-semibold">{title}</h3>
        {figures}
      </div>
      {children}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {legend}
      </div>
    </section>
  );
}

const Key = ({ color, text }: { color: string; text: string }) => (
  <span className="inline-flex items-center gap-1.5">
    <Swatch color={color} />
    {text}
  </span>
);

function Charts({ data }: { data: OverviewResponse }) {
  const { totals, previousTotals: before } = data;
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <ChartBlock
        title="Requests"
        testId="card-throughput"
        figures={
          <>
            <Figure value={totals.count.toLocaleString("en")} label="total" />
            <Figure
              value={formatShare(totals.errorRate)}
              label="failed"
              title="5xx answers and thrown errors"
            />
          </>
        }
        legend={
          <>
            <Key color="--chart-1" text="Worked" />
            <Key color="--destructive" text="Failed" />
            <span className="ml-auto">
              per {Math.round(data.bucketMs / 60_000)} min
            </span>
          </>
        }
      >
        <ThroughputBars series={data.series} />
      </ChartBlock>
      <ChartBlock
        title="Response time"
        testId="card-latency"
        figures={
          <>
            <Figure
              value={formatDuration(totals.p50Ms)}
              label="typical"
              title="p50: half of the requests are faster"
            />
            <Figure
              value={formatDuration(totals.p95Ms)}
              label="slowest 5%"
              title="p95: 5% of the requests take this long or longer"
            />
            {before && (
              <Delta
                text={formatChange(relativeChange(totals.p95Ms, before.p95Ms))}
                tone={toneOf(
                  relativeChange(totals.p95Ms, before.p95Ms),
                  "up",
                  0.02,
                )}
                title="Slowest 5%, against the window before"
              />
            )}
          </>
        }
        legend={
          <>
            <Key color={PERCENTILE_COLOR.p95} text="Slowest 5%" />
            <Key color={PERCENTILE_COLOR.p50} text="Typical" />
            {data.previousCovered && (
              <Key
                color="--muted-foreground"
                text="Slowest 5%, window before"
              />
            )}
          </>
        }
      >
        <LatencyChart
          series={data.series}
          previousSeries={data.previousSeries}
          releases={data.releases}
          current={data.current}
        />
      </ChartBlock>
    </div>
  );
}

/** The band under the list of what to fix: what the app spends its time on. */
function TimeCard({
  data,
  windowMinutes,
}: {
  data: OverviewResponse;
  windowMinutes: number;
}) {
  const [service] = useService();
  const [environment] = useEnvironment();
  const times = Object.fromEntries(
    data.timeByKind.map((t) => [t.key, t.ms]),
  ) as TimeByKind;
  if (!data.timeByKind.some((t) => t.ms > 0)) return null;
  const scope = new URLSearchParams();
  if (windowMinutes !== DEFAULT_WINDOW)
    scope.set("windowMinutes", String(windowMinutes));
  if (service) scope.set("service", service);
  if (environment) scope.set("environment", environment);
  return (
    <section
      data-testid="card-time"
      aria-label="Where the time goes"
      className="space-y-4 rounded-xl border border-border bg-background p-5"
    >
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h3 className="font-semibold">Where the time goes</h3>
        <SourceLabel kind="traces" />
      </div>
      <TimeBand
        times={times}
        search={scope.size > 0 ? `?${scope.toString()}` : ""}
      />
    </section>
  );
}

function RoutesTable({
  data,
  rows,
  windowMinutes,
}: {
  data: OverviewResponse;
  rows: readonly RouteCompareRow[];
  windowMinutes: number;
}) {
  const [service] = useService();
  const [environment] = useEnvironment();
  const covered = data.previousCovered;
  const slowest = useMemo(
    () =>
      rows
        .filter((r) => r.after.count > 0)
        .sort(
          (a, b) =>
            b.after.p95Ms - a.after.p95Ms ||
            routeKey(a).localeCompare(routeKey(b)),
        )
        .slice(0, SHOWN_ROUTES),
    [rows],
  );
  const times = new Map((data.routeTimes ?? []).map((t) => [routeKey(t), t]));
  const max = slowest[0]?.after.p95Ms ?? 0;
  const head = "px-4 py-3 text-xs font-medium whitespace-nowrap";
  if (slowest.length === 0) return null;
  return (
    <section
      data-testid="card-routes"
      aria-label="Routes"
      className="space-y-3 pt-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <h3 className="font-semibold">Routes, slowest first</h3>
        <TimeLegend
          rows={slowest.map((r) => times.get(routeKey(r))?.timeByKind)}
        />
      </div>
      <div className="overflow-x-auto rounded-xl border border-border bg-background">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className={head}>Route</th>
              <th className={cn(head, "text-right")}>Requests</th>
              <th className={cn(head, "text-right")}>Failed</th>
              <th className={cn(head, "w-2/5")}>Where the time goes</th>
              <th className={cn(head, "text-right")} title="p95">
                Slowest 5%
              </th>
              {covered && (
                <th
                  className={cn(head, "text-right")}
                  title="Slowest 5%, against the window before"
                >
                  Change
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {slowest.map((row) => {
              const { after, before } = row;
              const change =
                covered && before.count > 0
                  ? relativeChange(after.p95Ms, before.p95Ms)
                  : null;
              return (
                <tr
                  key={routeKey(row)}
                  data-testid="overview-route"
                  className="border-t border-border hover:bg-muted/50"
                >
                  <td className="px-4 py-3 font-mono whitespace-nowrap">
                    <Link
                      to={
                        routeDetailHref(row.method, row.route, {
                          service,
                          environment,
                          windowMinutes:
                            windowMinutes === DEFAULT_WINDOW
                              ? undefined
                              : windowMinutes,
                        }) as "/"
                      }
                      className="underline-offset-4 hover:underline"
                    >
                      {describeMethod(row.method)} {describeRoute(row).label}
                    </Link>
                  </td>
                  <td className="px-4 text-right tabular-nums">
                    {after.count.toLocaleString("en")}
                  </td>
                  <td
                    className={cn(
                      "px-4 text-right tabular-nums",
                      after.errors > 0
                        ? "font-semibold text-destructive-text"
                        : "text-muted-foreground",
                    )}
                  >
                    {after.errors > 0
                      ? formatShare(after.errors / after.count)
                      : "none"}
                  </td>
                  <td className="px-4">
                    <TimeStrip
                      times={times.get(routeKey(row))?.timeByKind}
                      value={after.p95Ms}
                      max={max}
                    />
                  </td>
                  <td className="px-4 text-right whitespace-nowrap tabular-nums">
                    {formatDuration(after.p95Ms)}
                  </td>
                  {covered && (
                    <td className="px-4 text-right">
                      <Delta
                        text={formatChange(change)}
                        tone={toneOf(change, "up", 0.02)}
                      />
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Link
        to="/routes"
        data-testid="all-routes"
        className="inline-block text-sm underline underline-offset-4"
      >
        All routes
      </Link>
    </section>
  );
}

function SlosCard() {
  const [paused] = usePaused();
  const slos = useQuery({
    queryKey: ["overview", "slos"],
    queryFn: getSlos,
    refetchInterval: pollInterval(paused),
    refetchIntervalInBackground: false,
  });
  const list: Slo[] = (slos.data?.slos ?? []).slice(0, 3);
  if (!slos.data || list.length === 0) return null;
  return (
    <Section
      title="Error budgets"
      testId="card-slos"
      // SLOs are computed from the route rollups (apps/server/src/slos/compute.ts), so they
      // share the page's "counted before sampling" and need no source of their own.
      source="SLOs of the standalone server"
      actions={
        <Link to="/slos" className="text-xs underline">
          All SLOs
        </Link>
      }
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-3">
        {list.map((slo) => {
          const left = slo.status.errorBudget.remainingFraction;
          return (
            <div
              key={slo.id}
              data-testid="slo-ring"
              data-state={budgetState(left)}
              className="flex flex-col items-center gap-1 text-center"
            >
              <BudgetRing remainingFraction={left} name={slo.name} />
              <span className="text-xs font-medium">{slo.name}</span>
            </div>
          );
        })}
      </div>
    </Section>
  );
}

export function OverviewPage() {
  const [query, setQuery] = useQueryStates({
    windowMinutes: routeWindowParser,
  });
  const windowMinutes = query.windowMinutes ?? DEFAULT_WINDOW;
  const [service] = useService();
  const [environment] = useEnvironment();
  const [paused] = usePaused();
  const meta = useQuery({ queryKey: ["meta"], queryFn: getMeta });
  const live = {
    refetchInterval: pollInterval(paused),
    refetchIntervalInBackground: false,
    placeholderData: keepPreviousData,
  };
  const slow = {
    ...live,
    refetchInterval: paused ? (false as const) : SLOW_POLL_MS,
  };
  const overview = useQuery({
    queryKey: ["overview", windowMinutes, service],
    queryFn: () => getOverview({ windowMinutes, service }),
    ...live,
  });
  const compare = useQuery({
    queryKey: ["routes", "compare", "window", windowMinutes, service],
    queryFn: () => getRouteCompare({ windowMinutes, previous: 1, service }),
    ...live,
  });
  const errors = useQuery({
    queryKey: ["overview", "errors", windowMinutes, service],
    queryFn: () => getErrorGroups({ windowMinutes, service }),
    ...slow,
  });
  const queries = useQuery({
    queryKey: ["overview", "queries", windowMinutes, service],
    queryFn: () => getQueries({ windowMinutes, service, sort: "count" }),
    ...slow,
  });
  const data = overview.data;
  const rows =
    compare.data?.mode === "window" ? compare.data.routes : undefined;
  // The verdict waits for every part (or its failure), so it does not change while loading, and
  // never shows another window's or service's answer (the placeholder) under this one's label.
  const parts = [overview, compare, errors, queries];
  const ready =
    data !== undefined &&
    parts.every((q) => !q.isPending && !q.isPlaceholderData);
  const incomplete = parts.some((q) => q.isError);
  const fixes = useMemo(
    () =>
      data
        ? buildFixList({
            errors: errors.data?.groups,
            routes: rows,
            queries: queries.data?.queries ?? [],
            attention: data.attention,
            routeTimes: data.routeTimes,
            apdexMs: data.apdexMs,
            scope: {
              service,
              environment,
              windowMinutes:
                windowMinutes === DEFAULT_WINDOW ? undefined : windowMinutes,
            },
          })
        : [],
    [
      data,
      errors.data,
      queries.data,
      rows,
      service,
      environment,
      windowMinutes,
    ],
  );
  const traffic = data !== undefined && hasTraffic(data);
  const period = `Last ${windowLabel(windowMinutes)}`;

  return (
    <section className="space-y-6" aria-label="Overview">
      <PageHeader
        title={
          !ready || !traffic
            ? "Overview"
            : fixes.length === 0 && incomplete
              ? "Some checks could not run"
              : headline(fixes)
        }
        description={
          !traffic
            ? period
            : data.previousCovered
              ? `${period}, compared with the ${windowLabel(windowMinutes)} before`
              : `${period}. Comparisons start once the ${windowLabel(windowMinutes)} before are kept too`
        }
        source="stats"
        controls={
          <SegmentedControl
            label="Time window"
            options={windowChoices(meta.data?.statistics.windowMinutesOptions)}
            value={windowMinutes}
            onChange={(minutes) =>
              void setQuery({
                windowMinutes: minutes === DEFAULT_WINDOW ? null : minutes,
              })
            }
          />
        }
      />

      {overview.isError && !data && (
        <ErrorState
          testId="overview-error"
          title="Could not load the overview."
          message={overview.error?.message}
          onRetry={() => void overview.refetch()}
        />
      )}

      {!ready && !overview.isError && (
        <div data-testid="overview-loading" className="space-y-8">
          <SkeletonList />
          <SkeletonChart heightClass="h-40" />
        </div>
      )}

      {ready && !traffic && (
        <EmptyState
          testId="overview-empty"
          title={`No requests in the last ${windowLabel(data.windowMinutes)}`}
        >
          Send some traffic to the application, and what to fix and the charts
          appear here. Try a longer window if it was quiet just now.
        </EmptyState>
      )}

      {ready && traffic && (
        <>
          <FixList items={fixes} />
          {incomplete && (
            <p
              role="status"
              data-testid="overview-incomplete"
              className="text-sm text-warning-text"
            >
              Errors, queries or routes could not be checked just now, so
              something may be missing here.
            </p>
          )}
          <Better items={data.better} />
          <TimeCard data={data} windowMinutes={windowMinutes} />
          <Charts data={data} />
          <RoutesTable
            data={data}
            rows={rows ?? []}
            windowMinutes={windowMinutes}
          />
          {meta.data?.mode === "standalone" && <SlosCard />}
        </>
      )}
    </section>
  );
}
