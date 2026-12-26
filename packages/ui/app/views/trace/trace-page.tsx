import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronLeft } from "lucide-react";

import {
  Chip,
  EmptyState,
  ErrorState,
  SkeletonChart,
  SourceLabel,
} from "@/components/kit";
import { ApiRequestError, getMeta, getTrace, getTraceLogs } from "@/lib/api";
import { formatClockTime, formatZone } from "@/lib/clock-time";
import { useEnvironment } from "@/lib/environment";
import { formatDuration } from "@/lib/format";
import { resultOf } from "@/lib/result";
import { useService } from "@/lib/service";
import { summarizeDropped } from "@/lib/trace-omitted";
import { metricsHrefAroundTrace } from "@/views/metrics/metrics-format";
import { routeDetailHref } from "@/views/route/route-detail";
import { CopyButton } from "@/views/trace/copy-button";
import { summarizeTrace } from "@/views/trace/trace-summary";
import { Waterfall } from "@/views/trace/waterfall";

function BackLink() {
  return (
    <Link
      to="/requests"
      className="inline-flex items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
    >
      <ChevronLeft aria-hidden className="size-4" />
      All requests
    </Link>
  );
}

function TraceId({ id }: { id: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="break-all font-mono text-sm" data-testid="trace-id">
        {id}
      </span>
      <CopyButton label="Copy trace id" text={id} />
    </span>
  );
}

/** Why a trace can be missing, by where the dashboard runs: they keep traces differently. */
export function notFoundText(mode: "embedded" | "standalone" | undefined) {
  if (mode === "standalone")
    return "The server has no trace with this id. It keeps traces for its retention period, so this one may have been removed, or the id belongs to another server.";
  if (mode === "embedded")
    return "This trace is no longer in memory. Nestrix keeps a bounded number of recent traces in this process, and older ones are evicted.";
  return "This trace is not available. It may have expired, or the id may be wrong.";
}

export function TracePage({ traceId }: { traceId: string }) {
  const [service] = useService();
  const [environment] = useEnvironment();
  const query = useQuery({
    queryKey: ["trace", traceId],
    queryFn: () => getTrace(traceId),
  });
  // Issue #18: a link to the stored metrics around the trace, when the server keeps them.
  const meta = useQuery({ queryKey: ["meta"], queryFn: getMeta });
  const metricsOn =
    meta.data?.mode === "standalone" && meta.data.metrics?.available === true;
  // P9-07: the trace's log lines. Optional: a failure (or an older backend without the route)
  // leaves the trace view as it was, without the Logs panel.
  const logs = useQuery({
    queryKey: ["trace-logs", traceId],
    queryFn: () => getTraceLogs(traceId),
    retry: false,
  });

  if (query.isPending)
    return (
      <div className="space-y-6" data-testid="trace-loading">
        <BackLink />
        <SkeletonChart heightClass="h-20" />
        <SkeletonChart heightClass="h-64" />
      </div>
    );

  if (query.isError) {
    const evicted =
      query.error instanceof ApiRequestError && query.error.status === 404;
    return (
      <div className="space-y-6">
        <BackLink />
        {evicted ? (
          <EmptyState
            testId="trace-evicted"
            title="Trace not found"
            action={
              <div className="flex flex-col items-center gap-2">
                <TraceId id={traceId} />
                <Link
                  to="/requests"
                  className="text-sm underline underline-offset-4"
                  data-testid="back-to-list"
                >
                  Back to the request list
                </Link>
              </div>
            }
          >
            {notFoundText(meta.data?.mode)}
          </EmptyState>
        ) : (
          <ErrorState
            testId="trace-error"
            title="Could not load the trace"
            message={query.error.message}
            onRetry={() => query.refetch()}
          />
        )}
        {!evicted && (
          <div className="flex flex-wrap items-center gap-3">
            <TraceId id={traceId} />
            <Link
              to="/requests"
              className="text-sm underline underline-offset-4"
              data-testid="back-to-list"
            >
              Back to the request list
            </Link>
          </div>
        )}
      </div>
    );
  }

  const trace = query.data;
  const summary = summarizeTrace(trace);
  const omitted = summarizeDropped(trace.droppedSpans);
  const result = resultOf(summary.statusCode, summary.error);
  const started = new Date(summary.startMs).toISOString();
  return (
    <div className="space-y-5">
      <header data-testid="trace-header" className="space-y-3">
        <BackLink />
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h2
            className="break-all text-2xl font-semibold tracking-tight"
            data-testid="trace-title"
          >
            {summary.title}
          </h2>
          <Chip
            tone={result.failed ? "worse" : "better"}
            data-testid="trace-status"
            className="h-6 px-2.5"
          >
            {result.word}
            {result.code !== undefined && ` ${result.code}`}
          </Chip>
          <span
            data-testid="trace-duration"
            title="How long the request took"
            className="ml-auto text-2xl font-semibold tracking-tight tabular-nums"
          >
            {formatDuration(summary.durationMs)}
          </span>
        </div>
        <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm [&_dt]:text-muted-foreground [&>div]:flex [&>div]:gap-1.5">
          <div>
            <dt>Time</dt>
            <dd>
              <time dateTime={started} title={started}>
                {formatClockTime(summary.startMs)} (
                {formatZone(summary.startMs)})
              </time>
            </dd>
          </div>
          {summary.user !== undefined && (
            <div>
              <dt>User</dt>
              <dd data-testid="trace-user">{summary.user}</dd>
            </div>
          )}
          {summary.release !== undefined && (
            <div>
              <dt>Release</dt>
              <dd data-testid="trace-release">{summary.release}</dd>
            </div>
          )}
          {summary.service !== undefined && (
            <div>
              <dt>Service</dt>
              <dd data-testid="trace-service">{summary.service}</dd>
            </div>
          )}
        </dl>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
          <TraceId id={trace.traceId} />
          <span data-testid="trace-span-count">
            {trace.spans.length} {trace.spans.length === 1 ? "span" : "spans"}
          </span>
          {omitted ? (
            <Chip tone="warn" data-testid="trace-omitted-chip">
              {omitted.total} omitted
            </Chip>
          ) : null}
          {summary.route !== undefined && (
            <Link
              to={
                routeDetailHref(summary.method, summary.route, {
                  service,
                  environment,
                }) as "/"
              }
              data-testid="trace-route-link"
              className="text-foreground underline underline-offset-4"
            >
              Route details
            </Link>
          )}
          {metricsOn && (
            <Link
              to={
                metricsHrefAroundTrace(
                  { service: summary.service ?? service, environment },
                  summary,
                ) as "/"
              }
              data-testid="trace-metrics-link"
              className="text-foreground underline underline-offset-4"
            >
              Metrics around this time
            </Link>
          )}
          <SourceLabel kind="traces" />
        </div>
      </header>
      <Waterfall
        trace={trace}
        logs={logs.data}
        omittedSummary={omitted}
        failed={summary.error}
        durationMs={summary.durationMs}
      />
    </div>
  );
}
