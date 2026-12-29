import type { TraceSummary } from "@nestrix-js/protocol";
import { Link } from "@tanstack/react-router";
import { createColumnHelper } from "@tanstack/react-table";
import { DataTableColumnHeader } from "@/components/data-table/data-table-column-header";
import type { DataTableFeatures } from "@/components/data-table/features";
import { Chip } from "@/components/kit/chip";
import { TimeStrip } from "@/components/kit/time-strip";
import { RelativeTimeCard } from "@/components/relative-time-card";
import { formatDuration } from "@/lib/format";
import { resultOf } from "@/lib/result";
import { cn } from "@/lib/utils";
import { UNMATCHED_ROUTE } from "@/views/routes/route-stats";

const helper = createColumnHelper<DataTableFeatures, TraceSummary>();

/** Column labels, for the "View" menu. */
export const columnLabels: Record<string, string> = {
  time: "Time",
  route: "Request",
  status: "Result",
  where: "Where the time went",
  duration: "Took",
  spans: "Spans",
  release: "Release",
  user: "User",
};

const textOrDash = (value: string | undefined) =>
  value ? (
    <span className="font-mono">{value}</span>
  ) : (
    <span className="text-muted-foreground">-</span>
  );

const buildColumns = (maxDurationMs: number) =>
  helper.columns([
    helper.accessor("startTimeUnixMs", {
      id: "time",
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Time" />
      ),
      enableSorting: false,
      enableColumnFilter: false,
      enableHiding: false,
      cell: (info) => <RelativeTimeCard timeUnixMs={info.getValue()} />,
    }),
    // A request no route matched is named after its method alone, and "GET GET" would say nothing:
    // its path, when one was recorded.
    helper.accessor(
      (row) =>
        row.route ??
        row.path ??
        (row.name === row.method ? UNMATCHED_ROUTE : row.name),
      {
        id: "route",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Request" />
        ),
        enableSorting: false,
        enableHiding: false,
        cell: (info) => {
          const { method, traceId, hasJob } = info.row.original;
          return (
            <span className="inline-flex items-center gap-2">
              <Link
                to="/traces/$traceId"
                params={{ traceId }}
                className="max-w-[22rem] truncate font-mono font-medium underline-offset-4 hover:underline"
                title={traceId}
              >
                {method && (
                  <span className="font-normal text-muted-foreground">
                    {method}{" "}
                  </span>
                )}
                {info.getValue()}
              </Link>
              {hasJob ? (
                <Chip
                  tone="info"
                  data-testid="job-badge"
                  title="This trace includes job processing"
                >
                  job
                </Chip>
              ) : null}
            </span>
          );
        },
      },
    ),
    helper.accessor((row) => row.statusCode, {
      id: "status",
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Result" />
      ),
      enableSorting: false,
      enableColumnFilter: false,
      cell: (info) => {
        const { error, hasErrors } = info.row.original;
        const result = resultOf(info.getValue(), error);
        return (
          <span className="inline-flex items-center gap-2">
            <span
              data-testid="result"
              data-failed={result.failed ? "true" : undefined}
              className={cn(
                result.failed && "font-semibold text-destructive-text",
              )}
            >
              {result.word}
              {result.code !== undefined && (
                <>
                  {" "}
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {result.code}
                  </span>
                </>
              )}
            </span>
            {/* D-94: the request succeeded, but a span inside it failed (a job, a handled error). */}
            {!error && hasErrors ? (
              <Chip
                tone="warn"
                data-testid="has-errors-badge"
                title="The request succeeded, but a span in this trace failed (a job, or an error recorded below the root)"
              >
                errors inside
              </Chip>
            ) : null}
          </span>
        );
      },
    }),
    helper.accessor((row) => row.timeByKind, {
      id: "where",
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Where the time went" />
      ),
      enableSorting: false,
      enableColumnFilter: false,
      cell: (info) => (
        <span className="block w-full min-w-40">
          <TimeStrip
            times={info.getValue()}
            value={info.row.original.durationMs}
            max={maxDurationMs}
          />
        </span>
      ),
    }),
    helper.accessor("durationMs", {
      id: "duration",
      header: ({ column }) => (
        <div className="text-right">
          <DataTableColumnHeader column={column} title="Took" />
        </div>
      ),
      enableSorting: false,
      enableColumnFilter: false,
      cell: (info) => (
        <span className="block text-right tabular-nums">
          {formatDuration(info.getValue())}
        </span>
      ),
    }),
    helper.accessor("spanCount", {
      id: "spans",
      header: ({ column }) => (
        <div className="text-right">
          <DataTableColumnHeader column={column} title="Spans" />
        </div>
      ),
      enableSorting: false,
      enableColumnFilter: false,
      cell: (info) => (
        <span className="block text-right tabular-nums">{info.getValue()}</span>
      ),
    }),
    helper.accessor((row) => row.release, {
      id: "release",
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Release" />
      ),
      enableSorting: false,
      enableColumnFilter: false,
      cell: (info) => textOrDash(info.getValue()),
    }),
    helper.accessor((row) => row.user, {
      id: "user",
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="User" />
      ),
      enableSorting: false,
      enableColumnFilter: false,
      cell: (info) => textOrDash(info.getValue()),
    }),
  ]);

/** The release and user columns exist only while some listed trace has the value. */
export function columnsFor(
  hasRelease: boolean,
  hasUser: boolean,
  maxDurationMs = 0,
): ReturnType<typeof buildColumns>[number][] {
  const out: ReturnType<typeof buildColumns>[number][] = [];
  for (const column of buildColumns(maxDurationMs)) {
    if (column.id === "release" && !hasRelease) continue;
    if (column.id === "user" && !hasUser) continue;
    out.push(column);
  }
  return out;
}
