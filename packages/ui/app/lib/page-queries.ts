import { type QueryClient, queryOptions } from "@tanstack/react-query";

import {
  getClasses,
  getDependencies,
  getErrorGroups,
  getMap,
  getOverview,
  getQueries,
  getRouteCompare,
  getRoutes,
  type QueryParams,
} from "@/lib/api";

/**
 * The requests more than one place makes: a page, the Overview, the menu. One key per request, so
 * a page opens with the answer another one already has, and refreshes it behind.
 */
interface Shown {
  windowMinutes: number;
  service: string | undefined;
}

/** The window every page but Metrics opens with. */
export const DEFAULT_WINDOW = 15;

export const overviewQuery = (q: Shown) =>
  queryOptions({
    queryKey: ["overview", q.windowMinutes, q.service],
    queryFn: () => getOverview({ ...q }),
  });
export const routesQuery = (q: Shown) =>
  queryOptions({
    queryKey: ["routes", "stats", q.windowMinutes, q.service],
    queryFn: () => getRoutes({ ...q }),
  });
export const routeCompareQuery = (q: Shown) =>
  queryOptions({
    queryKey: ["routes", "compare", "window", q.windowMinutes, q.service],
    queryFn: () => getRouteCompare({ ...q, previous: 1 }),
  });
export const errorGroupsQuery = (q: Shown & QueryParams) =>
  queryOptions({
    queryKey: ["errors", "groups", q],
    queryFn: () => getErrorGroups(q),
  });
export const queriesQuery = (q: Shown & { sort: string }) =>
  queryOptions({
    queryKey: ["queries", q.windowMinutes, q.service, q.sort],
    queryFn: () => getQueries({ ...q }),
  });
export const classesQuery = (q: Shown) =>
  queryOptions({
    queryKey: ["classes", q.windowMinutes, q.service],
    queryFn: () => getClasses({ ...q }),
  });
export const dependenciesQuery = (q: Shown) =>
  queryOptions({
    queryKey: ["dependencies", q.windowMinutes, q.service],
    queryFn: () => getDependencies({ ...q }),
  });
export const mapQuery = (q: Shown) =>
  queryOptions({
    queryKey: ["map", q.windowMinutes, q.service],
    queryFn: () => getMap({ ...q }),
  });

/** Asks for what a page of the menu opens with, before the click; not again within 10 seconds. */
export function prefetchPage(
  client: QueryClient,
  path: string,
  service: string | undefined,
): void {
  const q = { windowMinutes: DEFAULT_WINDOW, service };
  const ahead = { staleTime: 10_000 };
  switch (path) {
    case "/":
      void client.prefetchQuery({ ...overviewQuery(q), ...ahead });
      void client.prefetchQuery({ ...routeCompareQuery(q), ...ahead });
      void client.prefetchQuery({ ...errorGroupsQuery(q), ...ahead });
      void client.prefetchQuery({
        ...queriesQuery({ ...q, sort: "count" }),
        ...ahead,
      });
      break;
    case "/routes":
      void client.prefetchQuery({ ...routesQuery(q), ...ahead });
      void client.prefetchQuery({ ...routeCompareQuery(q), ...ahead });
      break;
    case "/errors":
      void client.prefetchQuery({ ...errorGroupsQuery(q), ...ahead });
      break;
    case "/queries":
      void client.prefetchQuery({
        ...queriesQuery({ ...q, sort: "total" }),
        ...ahead,
      });
      break;
    case "/classes":
      void client.prefetchQuery({ ...classesQuery(q), ...ahead });
      break;
    case "/dependencies":
      void client.prefetchQuery({ ...dependenciesQuery(q), ...ahead });
      break;
    case "/map":
      void client.prefetchQuery({ ...mapQuery(q), ...ahead });
      break;
  }
}
