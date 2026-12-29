import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useQueryState, useQueryStates } from "nuqs";
import type * as React from "react";
import { useMemo } from "react";

import { PageHeader } from "@/components/kit/page-header";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { getMeta } from "@/lib/api";
import { DEFAULT_WINDOW, routesQuery } from "@/lib/page-queries";
import {
  errorFilterParsers,
  routeWindowParser,
  triageParser,
  viewParser,
} from "@/lib/params";
import { useService } from "@/lib/service";
import { windowChoices } from "@/lib/windows";
import { AttributeFilter } from "@/views/requests/attribute-filter";
import { OTHER_ROUTE } from "@/views/routes/route-stats";

const VIEWS = [
  { value: "grouped", label: "Grouped" },
  { value: "all", label: "Every event" },
] as const;

const parsers = {
  ...errorFilterParsers,
  windowMinutes: routeWindowParser.withDefault(DEFAULT_WINDOW),
  triage: triageParser,
};

/** The window and the filters of both views, in the URL: another view shows the same errors. */
export const useErrorFilters = () => useQueryStates(parsers);

/**
 * What both views start with, so that no control moves when the view changes. What only one view
 * has comes last (`children`).
 */
export function ErrorsHeader({
  description,
  onReload,
  children,
}: {
  description: string;
  onReload: () => void;
  children?: React.ReactNode;
}) {
  const [view, setView] = useQueryState("view", viewParser);
  const [filters, setFilters] = useErrorFilters();
  const [service] = useService();
  const meta = useQuery({ queryKey: ["meta"], queryFn: getMeta });
  const routes = useQuery({
    ...routesQuery({ windowMinutes: filters.windowMinutes, service }),
    staleTime: 30_000,
  });
  const routeOptions = useMemo(() => {
    const names = new Set(
      (routes.data?.routes ?? [])
        .map((r) => r.route)
        .filter((r) => r !== OTHER_ROUTE),
    );
    // A route from the URL stays selectable even when the statistics no longer list it.
    if (filters.route) names.add(filters.route);
    return [...names].sort();
  }, [routes.data, filters.route]);

  return (
    <>
      <PageHeader
        title="Errors"
        description={description}
        source="traces"
        controls={
          <Button
            variant="ghost"
            size="sm"
            aria-label="Reload"
            onClick={onReload}
          >
            <RefreshCw />
            Reload
          </Button>
        }
      />
      <div
        className="flex flex-wrap items-center gap-2"
        data-testid="errors-toolbar"
      >
        <SegmentedControl
          label="Error view"
          options={VIEWS}
          value={view}
          onChange={(v) => void setView(v)}
        />
        <SegmentedControl
          label="Time window"
          options={windowChoices(meta.data?.statistics.windowMinutesOptions)}
          value={filters.windowMinutes}
          onChange={(windowMinutes) => void setFilters({ windowMinutes })}
        />
        <label className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">Route</span>
          <Select
            size="sm"
            className="max-w-48"
            value={filters.route ?? ""}
            onChange={(e) => void setFilters({ route: e.target.value || null })}
          >
            <option value="">All routes</option>
            {routeOptions.map((route) => (
              <option key={route} value={route}>
                {route}
              </option>
            ))}
          </Select>
        </label>
        <AttributeFilter
          attrKey={filters.attrKey}
          attrValue={filters.attrValue}
          onChange={(next) => void setFilters(next)}
        />
        {children}
        {filters.type !== null && (
          <span
            data-testid="type-filter"
            className="flex items-center gap-2 text-sm"
          >
            <span className="text-muted-foreground">Type</span>
            <code className="rounded bg-secondary px-2 py-0.5 text-xs">
              {filters.type}
            </code>
            <Button
              size="sm"
              variant="outline"
              data-testid="clear-type-filter"
              onClick={() => void setFilters({ type: null })}
            >
              Clear
            </Button>
          </span>
        )}
        {isFiltered(filters) && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              void setFilters({
                route: null,
                type: null,
                attrKey: null,
                attrValue: null,
              })
            }
          >
            Reset
          </Button>
        )}
      </div>
    </>
  );
}

export type ErrorFilters = ReturnType<typeof useErrorFilters>[0];

/** Whether anything but the window narrows the errors. */
export const isFiltered = (f: ErrorFilters): boolean =>
  f.route !== null || f.type !== null || f.attrValue !== null;

/** The list of every event of a type, with the window and the filters in use. */
export const typeHref = (type: string, f: ErrorFilters): string =>
  `/errors?${new URLSearchParams({
    view: "all",
    type,
    ...(f.route !== null && { route: f.route }),
    ...(f.attrKey !== null &&
      f.attrValue !== null && { attrKey: f.attrKey, attrValue: f.attrValue }),
    ...(f.windowMinutes !== DEFAULT_WINDOW && {
      windowMinutes: String(f.windowMinutes),
    }),
    ...(f.triage !== "active" && { triage: f.triage }),
  })}`;
