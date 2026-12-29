import type { ErrorItem } from "@nestrix-js/protocol";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useQueryState } from "nuqs";
import { useMemo, useState } from "react";

import { DataTableSkeleton } from "@/components/data-table/data-table-skeleton";
import { BarChart } from "@/components/kit/bar-chart";
import { Chip } from "@/components/kit/chip";
import { Section } from "@/components/kit/section";
import { SkeletonKpiStrip } from "@/components/kit/skeletons";
import { KpiStrip, StatTile } from "@/components/kit/stat-tile";
import { EmptyState, ErrorState } from "@/components/kit/states";
import { RelativeTimeCard } from "@/components/relative-time-card";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { getErrors } from "@/lib/api";
import { formatRelative } from "@/lib/format";
import { attributeParams, filterErrorsByType, viewParser } from "@/lib/params";
import { useService } from "@/lib/service";
import { useCursorList } from "@/lib/use-cursor-list";
import { useNow } from "@/lib/use-now";
import { windowLabel, windowText } from "@/lib/windows";
import { ErrorGroups } from "@/views/errors/error-groups";
import {
  ErrorsHeader,
  isFiltered,
  typeHref,
  useErrorFilters,
} from "@/views/errors/errors-header";
import { NO_TYPE, typeCounts } from "@/views/errors/errors-stats";

const COLUMNS = 5;
const SOURCE = "from sampled traces";

function ErrorRow({ item }: { item: ErrorItem }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const detailId = `error-detail-${item.cursor}`;
  return (
    <>
      <TableRow
        data-testid="error-row"
        className="cursor-pointer"
        onClick={(event) => {
          // A click on the message button or the link belongs to that control.
          if ((event.target as Element).closest("a, button")) return;
          void navigate({
            to: "/traces/$traceId",
            params: { traceId: item.traceId },
          });
        }}
      >
        <TableCell>
          <RelativeTimeCard timeUnixMs={item.timeUnixMs} />
        </TableCell>
        <TableCell>
          <div className="font-mono">{item.errorType ?? "-"}</div>
          <div className="font-mono text-xs text-muted-foreground">
            {item.spanName}
          </div>
        </TableCell>
        <TableCell className="max-w-md">
          {item.message ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={detailId}
              title={open ? "Hide the full message" : "Show the full message"}
              onClick={() => setOpen(!open)}
              className="flex w-full items-center gap-1 text-left"
            >
              {open ? (
                <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
              ) : (
                <ChevronRight aria-hidden="true" className="size-4 shrink-0" />
              )}
              <span className="truncate" data-testid="error-message">
                {item.message}
              </span>
            </button>
          ) : (
            <span className="text-muted-foreground">-</span>
          )}
        </TableCell>
        <TableCell>
          {item.route ? (
            <span className="font-mono text-xs">{item.route}</span>
          ) : (
            <span className="text-muted-foreground">-</span>
          )}
        </TableCell>
        <TableCell>
          <Link
            to="/traces/$traceId"
            params={{ traceId: item.traceId }}
            title={item.traceId}
            className="underline-offset-4 hover:underline"
          >
            View trace
          </Link>
        </TableCell>
      </TableRow>
      {open && (
        <TableRow className="hover:bg-transparent" data-testid="error-detail">
          <TableCell id={detailId} colSpan={COLUMNS} className="bg-muted/30">
            <pre className="font-mono text-xs break-words whitespace-pre-wrap">
              {item.message}
            </pre>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {item.method && (
                <Chip tone="neutral" className="font-mono">
                  {item.method}
                </Chip>
              )}
              {item.statusCode !== undefined && (
                <Chip
                  tone={item.statusCode >= 500 ? "worse" : "warn"}
                  className="font-mono"
                >
                  {item.statusCode}
                </Chip>
              )}
              <span>{item.spanKind} span</span>
              <span className="font-mono">{item.spanId}</span>
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

function AllErrors() {
  const [filters] = useErrorFilters();
  const { windowMinutes } = filters;
  const [service] = useService();
  const now = useNow();
  const params = useMemo(
    () => ({
      windowMinutes,
      route: filters.route ?? undefined,
      service,
      ...attributeParams(filters.attrKey, filters.attrValue),
    }),
    [windowMinutes, filters.route, filters.attrKey, filters.attrValue, service],
  );
  const list = useCursorList({ name: "errors", params, fetchPage: getErrors });
  const shown = useMemo(
    () => filterErrorsByType(list.items, filters.type),
    [list.items, filters.type],
  );
  const types = useMemo(() => typeCounts(shown), [shown]);

  return (
    <div className="space-y-6" data-testid="errors-all">
      <ErrorsHeader
        description="Every error event, newest first"
        onReload={list.reload}
      />

      {list.status === "loading" && (
        <>
          <SkeletonKpiStrip count={3} />
          <DataTableSkeleton columnCount={COLUMNS} />
        </>
      )}
      {list.status === "error" && (
        <ErrorState
          title="Could not load errors."
          message={list.error?.message}
          onRetry={list.reload}
        />
      )}
      {list.status === "ready" && shown.length > 0 && (
        <>
          <KpiStrip columns={3}>
            <StatTile
              testId="kpi-loaded"
              label="Events loaded"
              value={shown.length.toLocaleString("en")}
              unit={
                list.hasOlder
                  ? "so far, older ones available"
                  : `in ${windowLabel(windowMinutes)}`
              }
              source={SOURCE}
            />
            <StatTile
              testId="kpi-types"
              label="Exception types"
              value={String(types.length)}
              unit="distinct"
              source="in the loaded events"
            />
            <StatTile
              testId="kpi-latest"
              label="Latest error"
              value={shown[0] ? formatRelative(shown[0].timeUnixMs, now) : "—"}
              footer={
                <span className="truncate font-mono text-xs">
                  {shown[0]?.errorType ?? "-"}
                </span>
              }
              source={`most frequent type: ${types[0]?.label ?? "—"}`}
            />
          </KpiStrip>
          {types.length > 1 && (
            <Section
              title="Types in these events"
              description="Click a type to filter the list"
              source={`${shown.length.toLocaleString("en")} loaded events · ${SOURCE}`}
              testId="card-error-types"
            >
              <BarChart
                orientation="horizontal"
                testId="types-chart"
                label={`Loaded events by exception type, most are ${types[0]?.label ?? "none"}`}
                labelWidthClass="w-56"
                items={types.slice(0, 6).map((t) => ({
                  key: t.label,
                  label: t.label,
                  segments: [{ value: t.count, color: "--destructive" }],
                  valueLabel: String(t.count),
                  title: `${t.label}: ${t.count} events`,
                  ...(t.label === NO_TYPE
                    ? {}
                    : {
                        to: typeHref(t.type ?? t.label, filters),
                      }),
                }))}
              />
            </Section>
          )}
        </>
      )}
      {list.status === "ready" && (
        <div className="space-y-3">
          {shown.length > 0 ? (
            <Section
              title="Error events"
              description="Newest first; click a row to open its trace"
              source={SOURCE}
              testId="card-error-events"
              flush
            >
              <Table data-testid="errors" containerClassName="max-h-[70vh]">
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Time</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Message</TableHead>
                    <TableHead>Route</TableHead>
                    <TableHead>Trace</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shown.map((item) => (
                    <ErrorRow key={item.cursor} item={item} />
                  ))}
                </TableBody>
              </Table>
            </Section>
          ) : filters.type !== null ? (
            <EmptyState title="No loaded errors of this type.">
              Load older events or clear the type filter.
            </EmptyState>
          ) : (
            <EmptyState
              title={`No errors in the last ${windowText(windowMinutes)}.`}
            >
              {isFiltered(filters)
                ? "Try a longer window, or reset the filters."
                : "Failed requests and spans appear here. Try a longer window, or send a failing request to your app."}
            </EmptyState>
          )}
          <div className="flex flex-col items-center gap-2">
            {list.olderError && (
              <p role="alert" className="text-sm text-destructive-text">
                Could not load older errors: {list.olderError.message}
              </p>
            )}
            {list.hasOlder ? (
              <Button
                variant="outline"
                disabled={list.loadingOlder}
                onClick={() => void list.loadOlder()}
              >
                {list.loadingOlder ? "Loading" : "Load older"}
              </Button>
            ) : (
              list.items.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  That is every error of the last {windowText(windowMinutes)}.
                </p>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function ErrorsPage() {
  const [view] = useQueryState("view", viewParser);
  return (
    <section className="space-y-6" aria-label="Errors">
      {view === "grouped" ? <ErrorGroups /> : <AllErrors />}
    </section>
  );
}
