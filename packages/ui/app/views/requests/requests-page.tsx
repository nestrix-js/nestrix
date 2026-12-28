import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTable } from "@tanstack/react-table";
import { RefreshCw, SlidersHorizontal, X } from "lucide-react";
import { useQueryStates } from "nuqs";
import { useMemo, useState } from "react";

import { DataTable } from "@/components/data-table/data-table";
import { DataTableFacetedFilter } from "@/components/data-table/data-table-faceted-filter";
import { DataTableSkeleton } from "@/components/data-table/data-table-skeleton";
import { DataTableViewOptions } from "@/components/data-table/data-table-view-options";
import { dataTableFeatures } from "@/components/data-table/features";
import { PageHeader } from "@/components/kit/page-header";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { SkeletonChart } from "@/components/kit/skeletons";
import { EmptyState, ErrorState } from "@/components/kit/states";
import { TimeLegend } from "@/components/kit/time-strip";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import {
  ApiRequestError,
  getMeta,
  getRoutes,
  getTimeline,
  getTraces,
  type QueryParams,
} from "@/lib/api";
import { formatClockTime } from "@/lib/clock-time";
import { pollInterval, usePaused } from "@/lib/live";
import {
  attributeParams,
  type RequestFilters,
  requestFilterParsers,
} from "@/lib/params";
import { useService } from "@/lib/service";
import { useCursorList } from "@/lib/use-cursor-list";
import { windowChoices } from "@/lib/windows";
import { AttributeFilter } from "@/views/requests/attribute-filter";
import { columnLabels, columnsFor } from "@/views/requests/columns";
import { DebouncedInput } from "@/views/requests/debounced-input";
import { panelFilterCount } from "@/views/requests/panel-filters";
import { RequestTimeline } from "@/views/requests/request-timeline";
import { SavedFiltersMenu } from "@/views/requests/saved-filters-menu";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const TYPES = [
  { label: "All", value: "" },
  { label: "HTTP", value: "http" },
  { label: "Jobs", value: "job", title: "Traces with job processing" },
  { label: "Scheduled", value: "scheduled" },
];
// D-94: "has errors" is any failed span, the root included; the status filter is the root's own.
const ERROR_FILTERS = [
  { label: "Errors: Any", value: "" },
  {
    label: "Has errors",
    value: "true",
    title:
      "A span failed: the request, a job, or an error recorded below the root",
  },
  { label: "No errors", value: "false", title: "No span failed" },
];
const DEFAULT_WINDOW = 15;
const STATUSES = [
  { label: "ok", value: "ok" },
  { label: "error", value: "error" },
  { label: "4xx", value: "4xx" },
  { label: "5xx", value: "5xx" },
];

/** URL filters as query parameters; unset ones are left out. */
export function filtersToParams(filters: RequestFilters): QueryParams {
  return {
    route: filters.route ?? undefined,
    method: filters.method ?? undefined,
    status: filters.status ?? undefined,
    minDurationMs: filters.minDurationMs ?? undefined,
    maxDurationMs: filters.maxDurationMs ?? undefined,
    search: filters.search ?? undefined,
    type: filters.type ?? undefined,
    release: filters.release ?? undefined,
    user: filters.user ?? undefined,
    hasErrors: filters.hasErrors ?? undefined,
    fromUnixMs: filters.fromUnixMs ?? undefined,
    toUnixMs: filters.toUnixMs ?? undefined,
    ...attributeParams(filters.attrKey, filters.attrValue),
  };
}

const isFiltered = (filters: RequestFilters) =>
  Object.values(filters).some((v) => v !== null);

export function RequestsPage() {
  const [filters, setFilters] = useQueryStates(requestFilterParsers);
  const [service] = useService();
  const params = useMemo(
    () => ({ ...filtersToParams(filters), service }),
    [filters, service],
  );

  // The timeline shows the whole window; it takes the list's filters except the time range and the duration.
  const timelineParams = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(params).filter(
          ([key]) =>
            key !== "minDurationMs" &&
            key !== "maxDurationMs" &&
            key !== "fromUnixMs" &&
            key !== "toUnixMs",
        ),
      ),
    [params],
  );

  const list = useCursorList({
    name: "traces",
    params,
    fetchPage: getTraces,
  });

  // "More filters" starts folded; the first time the URL carries one of its filters it opens,
  // and it stays as the user left it from then on.
  const panelCount = panelFilterCount(filters);
  const [panelChoice, setPanelChoice] = useState<boolean | null>(null);
  if (panelChoice === null && panelCount > 0) setPanelChoice(true);
  const panelOpen = panelChoice ?? false;

  // The window outlives the panel, so folding it does not reset the choice.
  const meta = useQuery({ queryKey: ["meta"], queryFn: getMeta });
  const [windowMinutes, setWindowMinutes] = useState<number>(DEFAULT_WINDOW);
  const [paused] = usePaused();
  const timeline = useQuery({
    queryKey: ["timeline", windowMinutes, timelineParams],
    queryFn: () => getTimeline({ windowMinutes, ...timelineParams }),
    enabled: panelOpen,
    refetchInterval: pollInterval(paused),
    refetchIntervalInBackground: false,
    placeholderData: keepPreviousData,
  });
  const navigate = useNavigate();

  // Route names for the facet; statistics are complete even when the list is sampled.
  const routeStats = useQuery({
    queryKey: ["routes", "facet", service],
    queryFn: () => getRoutes({ service }),
    staleTime: 30_000,
  });
  const routeOptions = useMemo(
    () =>
      [...new Set((routeStats.data?.routes ?? []).map((r) => r.route))].map(
        (route) => ({ label: route, value: route }),
      ),
    [routeStats.data],
  );

  const hasRelease = list.items.some((i) => i.release);
  const hasUser = list.items.some((i) => i.user);
  // Duration bars are relative to the slowest row on screen.
  const maxDurationMs = useMemo(
    () => list.items.reduce((max, i) => Math.max(max, i.durationMs), 0),
    [list.items],
  );
  const columns = useMemo(
    () => columnsFor(hasRelease, hasUser, maxDurationMs),
    [hasRelease, hasUser, maxDurationMs],
  );

  const table = useTable({
    features: dataTableFeatures,
    columns,
    data: list.items,
    getRowId: (row) => row.cursor,
    // The server filters and orders (newest first).
    enableSorting: false,
  });

  const filtered = isFiltered(filters);
  const older = (
    <>
      {list.olderError && (
        <p role="alert" className="text-sm text-destructive-text">
          Could not load older requests: {list.olderError.message}
        </p>
      )}
      {list.hasOlder && (
        <Button
          variant="outline"
          disabled={list.loadingOlder}
          onClick={() => void list.loadOlder()}
        >
          {list.loadingOlder ? "Loading" : "Load older"}
        </Button>
      )}
    </>
  );
  const failedOnly = filters.hasErrors === "true";
  const panel = (
    <div
      id="more-filters"
      data-testid="more-filters"
      className="space-y-4 rounded-xl border border-border bg-background p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <DataTableFacetedFilter
          title="Route"
          options={routeOptions}
          selected={filters.route ?? undefined}
          onSelect={(v) => void setFilters({ route: v ?? null })}
        />
        <DataTableFacetedFilter
          title="Method"
          options={METHODS.map((m) => ({ label: m, value: m }))}
          selected={filters.method ?? undefined}
          onSelect={(v) => void setFilters({ method: v ?? null })}
        />
        <DataTableFacetedFilter
          title="Status"
          options={STATUSES}
          selected={filters.status ?? undefined}
          onSelect={(v) =>
            void setFilters({
              status: (v ?? null) as RequestFilters["status"],
            })
          }
        />
        <Select
          aria-label="Type"
          data-testid="type-filter"
          size="sm"
          value={filters.type ?? ""}
          onChange={(e) => {
            const type = TYPES.find((t) => t.value === e.target.value)?.value;
            void setFilters({
              type: type ? (type as RequestFilters["type"]) : null,
            });
          }}
        >
          {TYPES.map((t) => (
            <option key={t.value} value={t.value} title={t.title}>
              {t.value === "" ? "Type: All" : t.label}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Errors"
          data-testid="has-errors-filter"
          size="sm"
          value={filters.hasErrors ?? ""}
          onChange={(e) => {
            const value = e.target.value;
            void setFilters({
              hasErrors: value === "true" || value === "false" ? value : null,
            });
          }}
        >
          {ERROR_FILTERS.map((f) => (
            <option key={f.value} value={f.value} title={f.title}>
              {f.label}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <AttributeFilter
          attrKey={filters.attrKey}
          attrValue={filters.attrValue}
          onChange={(next) => void setFilters(next)}
        />
        <DebouncedInput
          aria-label="Release"
          placeholder="Release"
          className="h-7 w-28"
          value={filters.release ?? ""}
          onCommit={(v) => void setFilters({ release: v === "" ? null : v })}
        />
        <DebouncedInput
          aria-label="User"
          placeholder="User"
          className="h-7 w-28"
          value={filters.user ?? ""}
          onCommit={(v) => void setFilters({ user: v === "" ? null : v })}
        />
        <DebouncedInput
          aria-label="Minimum duration (ms)"
          placeholder="Min"
          type="number"
          min={0}
          className="h-7 w-24"
          value={
            filters.minDurationMs === null ? "" : String(filters.minDurationMs)
          }
          onCommit={(v) => {
            const n = v.trim() === "" ? Number.NaN : Number(v);
            void setFilters({
              minDurationMs: Number.isFinite(n) && n >= 0 ? n : null,
            });
          }}
        />
        <span aria-hidden className="text-muted-foreground">
          to
        </span>
        <DebouncedInput
          aria-label="Maximum duration (ms)"
          placeholder="Max"
          type="number"
          min={0}
          className="h-7 w-24"
          value={
            filters.maxDurationMs === null ? "" : String(filters.maxDurationMs)
          }
          onCommit={(v) => {
            const n = v.trim() === "" ? Number.NaN : Number(v);
            void setFilters({
              maxDurationMs: Number.isFinite(n) && n >= 0 ? n : null,
            });
          }}
        />
        <span aria-hidden className="text-xs text-muted-foreground">
          ms
        </span>
      </div>
      <SavedFiltersMenu filters={filters} onApply={(f) => void setFilters(f)} />
      <div className="space-y-2 border-t border-border pt-3">
        <SegmentedControl
          label="Timeline window"
          options={windowChoices(meta.data?.statistics.windowMinutesOptions)}
          value={windowMinutes}
          onChange={setWindowMinutes}
        />
        {timeline.data === undefined && !timeline.isError ? (
          <SkeletonChart heightClass="h-36" />
        ) : (
          <RequestTimeline
            data={timeline.data}
            error={timeline.isError ? timeline.error : null}
            range={
              filters.fromUnixMs !== null && filters.toUnixMs !== null
                ? { fromUnixMs: filters.fromUnixMs, toUnixMs: filters.toUnixMs }
                : null
            }
            onRange={(r) =>
              void setFilters({
                fromUnixMs: r?.fromUnixMs ?? null,
                toUnixMs: r?.toUnixMs ?? null,
              })
            }
          />
        )}
      </div>
    </div>
  );

  return (
    <section className="space-y-4" aria-label="Requests">
      <PageHeader
        title="Requests"
        description="Every request the app handled, newest first"
        source="traces"
        controls={
          <Button
            variant="ghost"
            size="sm"
            aria-label="Reload"
            onClick={list.reload}
          >
            <RefreshCw />
            Reload
          </Button>
        }
      />
      <div
        role="toolbar"
        aria-label="Filters"
        className="flex flex-wrap items-center gap-2"
      >
        <DebouncedInput
          aria-label="Search"
          placeholder="Search name, route or request id"
          className="h-9 w-full min-w-0 sm:w-auto sm:flex-1"
          value={filters.search ?? ""}
          onCommit={(v) => void setFilters({ search: v === "" ? null : v })}
        />
        <Button
          variant="outline"
          size="lg"
          aria-pressed={failedOnly}
          title="Requests where anything failed"
          className="aria-pressed:border-primary aria-pressed:bg-primary/10"
          onClick={() =>
            void setFilters({ hasErrors: failedOnly ? null : "true" })
          }
        >
          Failed only
        </Button>
        <Button
          variant="outline"
          size="lg"
          aria-expanded={panelOpen}
          aria-controls="more-filters"
          onClick={() => setPanelChoice(!panelOpen)}
        >
          <SlidersHorizontal />
          More filters
          {panelCount > 0 && (
            <span
              data-testid="filter-count"
              className="rounded-md bg-primary px-1.5 text-xs tabular-nums text-primary-foreground"
            >
              {panelCount}
              <span className="sr-only"> active</span>
            </span>
          )}
        </Button>
        {filtered && (
          <Button
            variant="ghost"
            size="lg"
            onClick={() => void setFilters(null)}
          >
            Reset
            <X />
          </Button>
        )}
      </div>
      {panelOpen && panel}
      {list.status === "loading" && <DataTableSkeleton columnCount={6} />}
      {list.status === "error" && (
        <ErrorState
          title="Could not load requests."
          message={
            // D-94: a backend from before the Errors filter rejects it as an unknown parameter.
            filters.hasErrors !== null &&
            list.error instanceof ApiRequestError &&
            list.error.status === 400
              ? "This backend is too old for the Errors filter. Update it, or clear the filter."
              : list.error?.message
          }
          onRetry={list.reload}
        />
      )}
      {list.status === "ready" &&
        list.items.length === 0 &&
        (list.searchedToUnixMs !== undefined ? (
          <EmptyState
            title="No requests match these filters so far."
            action={older}
          >
            Looked back to {formatClockTime(list.searchedToUnixMs)}.
          </EmptyState>
        ) : filtered ? (
          <EmptyState title="No requests match these filters.">
            Widen the time range or reset the filters.
          </EmptyState>
        ) : (
          <EmptyState title="No requests yet.">
            They appear here as the app handles them. Send a request to your app
            and it shows up within a few seconds.
          </EmptyState>
        ))}
      {list.status === "ready" && list.items.length > 0 && (
        <DataTable
          table={table}
          testId="requests"
          toolbar={
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p
                data-testid="request-count"
                className="text-sm text-muted-foreground"
              >
                Newest {list.items.length}{" "}
                {list.items.length === 1 ? "request" : "requests"}
              </p>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <TimeLegend rows={list.items.map((i) => i.timeByKind)} />
                <DataTableViewOptions table={table} labels={columnLabels} />
              </div>
            </div>
          }
          // The header and 16 whole rows, so the box never cuts a row in half.
          containerClassName="max-h-[calc(2.25rem+16*2.75rem)] [&_td]:h-11 [&_td]:px-3 [&_th]:px-3"
          onRowClick={(row) =>
            void navigate({
              to: "/traces/$traceId",
              params: { traceId: row.traceId },
            })
          }
          footer={
            <div className="flex flex-col items-center gap-2">
              {list.searchedToUnixMs !== undefined && (
                <p className="text-xs text-muted-foreground">
                  Looked back to {formatClockTime(list.searchedToUnixMs)}.
                </p>
              )}
              {older}
              {!list.hasOlder && (
                <p className="text-xs text-muted-foreground">
                  That is everything the store holds.
                </p>
              )}
            </div>
          }
        />
      )}
    </section>
  );
}
