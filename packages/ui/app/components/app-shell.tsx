import { notifyManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  Bell,
  ChartLine,
  Code,
  Cpu,
  Database,
  Gauge,
  LayoutDashboard,
  List,
  LogOut,
  type LucideIcon,
  Map as MapIcon,
  Menu,
  PanelLeft,
  Pause,
  Play,
  Plug,
  Route as RouteIcon,
  ScrollText,
  Settings,
  Target,
  TriangleAlert,
} from "lucide-react";
import type * as React from "react";
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Chip } from "@/components/kit/chip";
import { LogoMark } from "@/components/logo";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { getMeta, setActiveEnvironment, signOut } from "@/lib/api";
import { readConfig } from "@/lib/config";
import {
  failedRefreshAt,
  formatHm,
  lostConnectionText,
} from "@/lib/connection";
import { useEnvironment } from "@/lib/environment";
import { samplingNotice, showsSamplingNotice } from "@/lib/format";
import { pollInterval, usePaused } from "@/lib/live";
import { useMenuCollapsed } from "@/lib/menu";
import {
  DEFAULT_WINDOW,
  errorGroupsQuery,
  prefetchPage,
} from "@/lib/page-queries";
import { useService } from "@/lib/service";
import { cn } from "@/lib/utils";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
}
interface NavGroup {
  /** `null` for the first group: the three pages to start with. */
  title: string | null;
  items: NavItem[];
}

/** What the menu shows, by what this dashboard can do. */
function navGroups(has: {
  standalone: boolean;
  profiler: boolean;
  runtime: boolean;
  metrics: boolean;
}): NavGroup[] {
  const when = (on: boolean, item: NavItem) => (on ? [item] : []);
  return [
    {
      title: null,
      items: [
        { to: "/", label: "Overview", icon: LayoutDashboard },
        { to: "/requests", label: "Requests", icon: List },
        { to: "/errors", label: "Errors", icon: TriangleAlert },
        // Logs, metrics, SLOs and alerts need the standalone server's storage.
        ...when(has.standalone, {
          to: "/logs",
          label: "Logs",
          icon: ScrollText,
        }),
      ],
    },
    {
      title: "Performance",
      items: [
        { to: "/routes", label: "Routes", icon: RouteIcon },
        { to: "/queries", label: "Queries", icon: Database },
        { to: "/classes", label: "Classes", icon: Code },
        // Embedded: `meta.profiler.available`; standalone: `meta.profiler.remote`.
        ...when(has.profiler, {
          to: "/profiler",
          label: "Profiler",
          icon: Gauge,
        }),
      ],
    },
    {
      title: "System",
      items: [
        { to: "/dependencies", label: "Dependencies", icon: Plug },
        { to: "/map", label: "Map", icon: MapIcon },
        ...when(has.runtime, { to: "/runtime", label: "Runtime", icon: Cpu }),
        ...when(has.metrics, {
          to: "/metrics",
          label: "Metrics",
          icon: ChartLine,
        }),
      ],
    },
    ...(has.standalone
      ? [
          {
            title: "Manage",
            items: [
              { to: "/slos", label: "SLOs", icon: Target },
              { to: "/alerts", label: "Alerts", icon: Bell },
              { to: "/settings", label: "Settings", icon: Settings },
            ],
          },
        ]
      : []),
  ];
}

const MENU_POLL_MS = 30_000;

type Connection = "connecting" | "live" | "paused" | "disconnected";

const connectionLabel: Record<Connection, string> = {
  connecting: "Connecting",
  live: "Live",
  paused: "Paused",
  disconnected: "Disconnected",
};

/** The page column every page shares: the bar and the content line up on it. */
export const PAGE_COLUMN = "mx-auto w-full max-w-7xl px-4 sm:px-6";

/**
 * The section menu on the left (brand and service, the pages in groups), the bar above the page
 * (connection, sampling notice, pickers, live toggle), and the page. The menu folds to its icons,
 * and stays so in this browser. On a phone it is a bar on top with a Menu button.
 */
export function AppShell({ children }: { children: React.ReactNode }) {
  const [paused, setPaused] = usePaused();
  const meta = useQuery({
    queryKey: ["meta"],
    queryFn: getMeta,
    refetchInterval: pollInterval(paused),
    refetchIntervalInBackground: false,
  });
  const connection: Connection = meta.isError
    ? "disconnected"
    : meta.data === undefined
      ? "connecting"
      : paused
        ? "paused"
        : "live";
  const serviceName = meta.data?.service.name ?? readConfig().service;
  const standalone = meta.data?.mode === "standalone";
  const profilerOn =
    meta.data?.profiler?.available === true ||
    (standalone && meta.data?.profiler?.remote === true);
  const runtimeOn = meta.data?.runtime?.available === true;
  const metricsOn = standalone && meta.data?.metrics?.available === true;
  const services = meta.data?.services ?? [];
  const [selected, setSelected] = useService();
  const environments = meta.data?.environments ?? [];
  const [selectedEnvironment, setSelectedEnvironment] = useEnvironment();
  // Set while rendering, so the pages' queries below (which run after this render) carry it.
  setActiveEnvironment(selectedEnvironment);
  // The number beside "Errors". Read from stored traces, so not as often as the page's own data.
  const errorGroups = useQuery({
    ...errorGroupsQuery({ windowMinutes: DEFAULT_WINDOW, service: selected }),
    refetchInterval: paused ? false : MENU_POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const errorKinds = (errorGroups.data?.groups ?? []).filter(
    (g) => g.triage?.state !== "resolved" && g.triage?.state !== "ignored",
  ).length;
  const queryClient = useQueryClient();
  const failedRefresh = useSyncExternalStore(
    useCallback(
      (changed) =>
        queryClient
          .getQueryCache()
          .subscribe(notifyManager.batchCalls(changed)),
      [queryClient],
    ),
    () => failedRefreshAt(queryClient.getQueryCache()),
  );
  const firstEnvironment = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of environment is the trigger
  useEffect(() => {
    if (firstEnvironment.current) {
      firstEnvironment.current = false;
      return;
    }
    void queryClient.invalidateQueries({
      predicate: (q) => q.queryKey[0] !== "meta",
    });
  }, [selectedEnvironment]);
  // Links keep the chosen service: the hash holds it, and a plain link would drop it.
  // The route detail page belongs to Routes and a trace to Requests: that link stays marked.
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const onRouteDetail = pathname === "/route";
  const onTrace = pathname.startsWith("/traces/");
  const notice = meta.data ? samplingNotice(meta.data.sampling) : null;
  const keepParams = new URLSearchParams();
  if (selected) keepParams.set("service", selected);
  if (selectedEnvironment) keepParams.set("environment", selectedEnvironment);
  const keep = keepParams.size > 0 ? `?${keepParams.toString()}` : "";

  const [collapsed, setCollapsed] = useMenuCollapsed();
  // Phones only: the menu opens over the page's start and closes when a page is picked.
  const [open, setOpen] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of page is the trigger
  useEffect(() => setOpen(false), [pathname]);
  const groups = navGroups({
    standalone,
    profiler: profilerOn,
    runtime: runtimeOn,
    metrics: metricsOn,
  });
  const iconButton =
    "grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground [&_svg]:size-4";

  return (
    <div className="min-h-screen bg-frame md:flex">
      <aside
        data-testid="sidebar"
        data-collapsed={collapsed}
        className={cn(
          "frame md:sticky md:top-0 md:h-dvh md:shrink-0 md:overflow-y-auto",
          collapsed ? "md:w-16" : "md:w-56",
        )}
      >
        <div
          className={cn(
            "flex items-center justify-between gap-2 px-3 py-2 md:pt-3",
            collapsed && "md:justify-center",
          )}
        >
          <h1
            className={cn(
              "min-w-0 pl-2.5 leading-tight",
              collapsed && "md:sr-only",
            )}
          >
            <span className="flex items-center gap-2 text-lg font-semibold tracking-tight">
              <LogoMark className="size-6 shrink-0" />
              Nestrix
            </span>
            {serviceName && (
              <span
                className="block truncate font-mono text-xs font-normal text-muted-foreground"
                title={serviceName}
              >
                {serviceName}
              </span>
            )}
          </h1>
          <button
            type="button"
            aria-label={collapsed ? "Expand the menu" : "Collapse the menu"}
            aria-expanded={!collapsed}
            aria-controls="section-menu"
            title={collapsed ? "Expand the menu" : "Collapse the menu"}
            onClick={() => setCollapsed(!collapsed)}
            className={cn(iconButton, "max-md:hidden")}
          >
            <PanelLeft aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Menu"
            aria-expanded={open}
            aria-controls="section-menu"
            onClick={() => setOpen(!open)}
            className={cn(iconButton, "md:hidden")}
          >
            <Menu aria-hidden />
          </button>
        </div>
        <nav
          id="section-menu"
          aria-label="Sections"
          data-testid="section-menu"
          className={cn("space-y-4 px-3 pt-1 pb-4", !open && "max-md:hidden")}
        >
          {groups.map((group) => (
            <div key={group.title ?? ""}>
              {group.title && (
                <p
                  className={cn(
                    "px-2.5 pb-1 text-xs text-muted-foreground",
                    collapsed && "md:sr-only",
                  )}
                >
                  {group.title}
                </p>
              )}
              <ul className="space-y-0.5">
                {group.items.map((item) => (
                  <li key={item.to}>
                    <Link
                      to={`${item.to}${keep}` as "/"}
                      activeOptions={{ exact: item.to === "/" }}
                      title={collapsed ? item.label : undefined}
                      onClick={() => setOpen(false)}
                      onPointerEnter={() =>
                        prefetchPage(queryClient, item.to, selected)
                      }
                      onFocus={() =>
                        prefetchPage(queryClient, item.to, selected)
                      }
                      {...(((item.to === "/routes" && onRouteDetail) ||
                        (item.to === "/requests" && onTrace)) && {
                        "aria-current": "true" as const,
                      })}
                      className={cn(
                        "flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground",
                        "data-[status=active]:bg-secondary data-[status=active]:font-medium data-[status=active]:text-foreground data-[status=active]:[&>svg]:text-mark",
                        ((item.to === "/routes" && onRouteDetail) ||
                          (item.to === "/requests" && onTrace)) &&
                          "bg-secondary font-medium text-foreground [&>svg]:text-mark",
                        collapsed && "md:justify-center",
                      )}
                    >
                      <item.icon className="size-4 shrink-0" aria-hidden />
                      <span
                        className={cn("truncate", collapsed && "md:sr-only")}
                      >
                        {item.label}
                      </span>
                      {item.to === "/errors" && errorKinds > 0 && (
                        <span
                          data-testid="menu-errors"
                          title={`${errorKinds} ${errorKinds === 1 ? "kind" : "kinds"} of error in the last 15 minutes`}
                          className={cn(
                            "ml-auto text-xs font-semibold text-destructive-text tabular-nums",
                            collapsed && "md:sr-only",
                          )}
                        >
                          {errorKinds}
                        </span>
                      )}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="frame">
          <div
            className={cn(
              PAGE_COLUMN,
              "flex min-h-12 flex-wrap items-center gap-x-4 gap-y-2 py-2",
            )}
          >
            {standalone && (
              <Chip data-testid="mode" tone="info">
                standalone server
              </Chip>
            )}
            {notice && showsSamplingNotice(pathname) && (
              <Chip
                data-testid="sampling-notice"
                tone="neutral"
                title={notice.title}
              >
                {notice.text}
              </Chip>
            )}
            <div className="ml-auto flex flex-wrap items-center gap-2 sm:gap-3">
              {environments.length > 1 && (
                <Select
                  aria-label="Environment"
                  data-testid="environment-select"
                  value={selectedEnvironment ?? ""}
                  onChange={(e) =>
                    void setSelectedEnvironment(e.target.value || undefined)
                  }
                  size="sm"
                >
                  <option value="">All environments</option>
                  {environments.map((e) => (
                    <option key={e.name} value={e.name}>
                      {e.unset ? "No environment" : e.name}
                    </option>
                  ))}
                </Select>
              )}
              {services.length > 1 && (
                <Select
                  aria-label="Service"
                  data-testid="service-select"
                  value={selected ?? ""}
                  onChange={(e) =>
                    void setSelected(e.target.value || undefined)
                  }
                  size="sm"
                >
                  <option value="">All services</option>
                  {services.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </Select>
              )}
              <span
                data-testid="connection"
                data-state={connection}
                className={cn(
                  "inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium",
                  connection === "live" && "bg-success/10 text-success",
                  connection === "connecting" &&
                    "bg-warning/15 text-warning-text",
                  connection === "paused" &&
                    "bg-secondary text-muted-foreground",
                  connection === "disconnected" &&
                    "bg-destructive/10 text-destructive-text",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 rounded-full bg-current",
                    connection === "live" && "animate-pulse",
                  )}
                />
                {connectionLabel[connection]}
              </span>
              <Button
                variant="outline"
                size="sm"
                aria-pressed={paused}
                // A paused page makes no request, so a failure shown now is old; Resume stays
                // available then. Otherwise there is nothing to pause: the polling is failing anyway.
                disabled={connection === "disconnected" && !paused}
                title={
                  connection === "disconnected" && !paused
                    ? "Not available while disconnected"
                    : undefined
                }
                onClick={() => setPaused(!paused)}
              >
                {paused ? <Play /> : <Pause />}
                <span className="max-sm:sr-only">
                  {paused ? "Resume live" : "Pause live"}
                </span>
              </Button>
              {standalone && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void signOut()}
                >
                  <LogOut />
                  <span className="max-sm:sr-only">Sign out</span>
                </Button>
              )}
            </div>
          </div>
        </header>
        {/* The page, nested in the frame: its corner turns where the menu meets the bar. */}
        <main className="flex-1 bg-page max-md:rounded-t-2xl md:rounded-tl-2xl">
          <div className={cn(PAGE_COLUMN, "space-y-6 pt-7 pb-12")}>
            {/* While `meta` fails, TanStack keeps the last good answer, so the tabs, the service picker and the mode chip stay. */}
            {meta.isError && (
              <div
                role="alert"
                data-testid="connection-banner"
                className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive-text"
              >
                <TriangleAlert aria-hidden className="size-4 shrink-0" />
                {lostConnectionText(meta.dataUpdatedAt)}
              </div>
            )}
            {!meta.isError && failedRefresh !== undefined && (
              <div
                role="alert"
                data-testid="refresh-failed"
                className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive-text"
              >
                <TriangleAlert aria-hidden className="size-4 shrink-0" />
                The last refresh failed, showing data from{" "}
                {formatHm(failedRefresh)}
              </div>
            )}
            {/* A switch of environment remounts the page: no list, store or cached answer of the old one stays. */}
            <Fragment key={selectedEnvironment ?? ""}>{children}</Fragment>
          </div>
        </main>
      </div>
    </div>
  );
}
