// An in-memory stand-in for the Nestrix query API (docs/backlog/phase-2.md "Public API"),
// with the cursor semantics the UI depends on and switches the tests flip: new items,
// overlapping polls, a new epoch (`reset`), failures and delays. Not the P2-03 store.

import type {
  AlertEvent,
  AlertRule,
  ApiToken,
  AppMapResponse,
  ClassStatsResponse,
  DependenciesResponse,
  EnvironmentInfo,
  ErrorGroupsResponse,
  ErrorInsightsResponse,
  InstanceSummary,
  MetaResponse,
  OverviewResponse,
  ProfileDetail,
  ProfileListResponse,
  ProfileRunning,
  ProfileSummary,
  QuerySort,
  QueryStatsResponse,
  RemoteProfileDetail,
  RemoteProfileSummary,
  RouteCompareResponse,
  RouteExplainResponse,
  RouteHistogramResponse,
  RouteStatsResponse,
  RuntimeResponse,
  RuntimeSample,
  Slo,
  TraceListResponse,
  TraceResponse,
  TraceSummary,
} from "@nestrix-js/protocol";
import { generatedClasses, generatedMap } from "./mock-classes-map.ts";
import { generatedDependencies, generatedTimeline } from "./mock-insights.ts";
import {
  catalogAnswer,
  defaultMetrics,
  type MetricsFixture,
  seriesAnswer,
} from "./mock-metrics.ts";
import { empty as emptyOverview } from "./mock-overview.ts";
import { generatedQueries } from "./mock-queries.ts";
import { emptyExplain } from "./mock-route-explain.ts";
import { ErrorStore } from "./mock-stats.ts";

type Endpoint =
  | "meta"
  | "traces"
  | "routes"
  | "routes/explain"
  | "errors"
  | "errors/groups"
  | "errors/insights"
  | "classes"
  | "map"
  | "dependencies"
  | "queries"
  | "overview"
  | "traces/timeline";

const ROUTES = ["/orders", "/orders/:id", "/users", "/health"];
const METHODS = ["GET", "POST", "GET", "PUT"];

const emptyHistogram = (q: URLSearchParams): RouteHistogramResponse => ({
  method: q.get("method"),
  route: q.get("route") ?? "",
  windowMinutes: Number(q.get("windowMinutes") ?? 15),
  fromUnixMs: 0,
  toUnixMs: 0,
  count: 0,
  p50Ms: 0,
  p95Ms: 0,
  p99Ms: 0,
  maxMs: 0,
  buckets: [],
});

const emptyCompare = (q: URLSearchParams): RouteCompareResponse =>
  q.has("releaseA")
    ? {
        mode: "release",
        releaseA: q.get("releaseA") ?? "",
        releaseB: q.get("releaseB") ?? "",
        releases: [],
        routes: [],
      }
    : {
        mode: "window",
        windowMinutes: Number(q.get("windowMinutes") ?? 15),
        previous: { fromUnixMs: 0, toUnixMs: 0 },
        current: { fromUnixMs: 0, toUnixMs: 0 },
        previousCovered: true,
        note: null,
        releases: [],
        routes: [],
      };

const windowOf = (q: URLSearchParams) => Number(q.get("windowMinutes") ?? 15);

interface Item extends TraceSummary {
  seq: number;
  /** The environment the trace belongs to; the `environment` filter matches it (absent: none). */
  environment?: string;
}

/** A small realistic profile: one hot function under a controller frame. */
function sampleProfile(): Pick<ProfileDetail, "flame" | "topFunctions"> {
  const frame = (
    functionName: string,
    url: string,
    line: number,
    selfSamples: number,
    totalSamples: number,
    children: ProfileDetail["flame"][] = [],
  ): ProfileDetail["flame"] => ({
    functionName,
    url,
    line,
    selfSamples,
    totalSamples,
    children,
  });
  const flame = frame("(root)", "", 0, 0, 1000, [
    frame(
      "processTicksAndRejections",
      "node:internal/process/task_queues",
      95,
      10,
      900,
      [
        frame(
          "handle",
          "file:///srv/app/node_modules/express/lib/router/layer.js",
          152,
          20,
          880,
          [
            frame(
              "cpu",
              "file:///srv/app/dist/app.controller.js",
              24,
              30,
              860,
              [
                frame(
                  "hotRouteWork",
                  "file:///srv/app/dist/hot.js",
                  18,
                  830,
                  830,
                ),
              ],
            ),
          ],
        ),
      ],
    ),
    frame("(program)", "", 0, 60, 60),
    frame("(garbage collector)", "", 0, 40, 40),
  ]);
  const topFunctions: ProfileDetail["topFunctions"] = [
    {
      functionName: "hotRouteWork",
      url: "file:///srv/app/dist/hot.js",
      line: 18,
      column: 1,
      selfSamples: 830,
      totalSamples: 830,
    },
    {
      functionName: "(program)",
      url: "",
      line: 0,
      column: 0,
      selfSamples: 60,
      totalSamples: 60,
    },
    {
      functionName: "(garbage collector)",
      url: "",
      line: 0,
      column: 0,
      selfSamples: 40,
      totalSamples: 40,
    },
    {
      functionName: "cpu",
      url: "file:///srv/app/dist/app.controller.js",
      line: 24,
      column: 5,
      selfSamples: 30,
      totalSamples: 860,
    },
  ];
  return { flame, topFunctions };
}

export class MockApi {
  epoch = 1;
  sampling: MetaResponse["sampling"] = { owner: "nestrix", rate: 0.25 };
  /** Endpoints answering 500. */
  failing = new Set<Endpoint>();
  /** Above 0: a page of traces looks through this many at most, as the server's when few match (D-148). */
  searchStep = 0;
  /** Milliseconds every traces answer is held back. */
  delayMs = 0;
  /** After-polls repeat the item at the cursor too, as a retry or race could. */
  overlap = false;
  /** Error list store; empty until a test pushes into it. */
  errors = new ErrorStore(() => this.epoch);
  /** When set, `errors/groups` answers with this for the asked window; empty groups otherwise. */
  errorGroups: ((windowMinutes: number) => ErrorGroupsResponse) | null = null;
  /** When set, `queries` answers with this for the asked window instead of the generated data. */
  queryStats: ((windowMinutes: number) => QueryStatsResponse) | null = null;
  /** When set, `errors/insights` answers with this; an empty grid and no releases otherwise. */
  errorInsights: (() => ErrorInsightsResponse) | null = null;
  /** When set, `routes` answers with this for the asked window instead of the stub. */
  routeStats: ((windowMinutes: number) => RouteStatsResponse) | null = null;
  /** When set, `routes/histogram` / `routes/compare` answer with these (P9-02). */
  routeHistogram: ((query: URLSearchParams) => RouteHistogramResponse) | null =
    null;
  routeCompare: ((query: URLSearchParams) => RouteCompareResponse) | null =
    null;
  /** When set, `routes/explain` answers with this (P12-02); an empty comparison otherwise. */
  routeExplain: ((query: URLSearchParams) => RouteExplainResponse) | null =
    null;
  /** When set, `overview` answers with this for the asked window; no traffic otherwise (P11-02). */
  overview: ((windowMinutes: number) => OverviewResponse) | null = null;
  /** When set, `classes` / `map` answer with this for the asked window instead of the generated data. */
  classStats: ((windowMinutes: number) => ClassStatsResponse) | null = null;
  appMap: ((windowMinutes: number) => AppMapResponse) | null = null;
  /** When set, `dependencies` answers with this instead of the generated data (P15-01). */
  dependenciesAnswer: ((windowMinutes: number) => DependenciesResponse) | null =
    null;
  /** The standalone server's extras: `mode` and `services` in meta; `mode` defaults to embedded. */
  mode: MetaResponse["mode"] = "embedded";
  services: string[] | undefined = undefined;
  /** `meta.metrics.available` (issue #18): the standalone server with `NESTRIX_METRICS=on`. */
  metricsAvailable = false;
  /** What `metrics/catalog` and `metrics/series` answer from. */
  metrics: MetricsFixture = defaultMetrics();
  /** `meta.environments`; with two or more the environment selector shows. */
  environments: EnvironmentInfo[] | undefined = undefined;
  /** `meta.access` (issue #34); absent unless set, as from an embedded dashboard. */
  access: MetaResponse["access"] = undefined;
  /** Every API call answers 401, as the standalone server does without a session. */
  unauthorized = false;
  /** `POST logout` calls seen. */
  logouts = 0;
  /** The SLOs of the standalone server's `slos` endpoint (list and writes). */
  slos: Slo[] = [];
  /** When set, writes to `slos` answer 400 with this message. */
  sloRefusal: string | null = null;
  /** Write requests to `slos` seen: method, path after `slos`, parsed body. */
  sloWrites: { method: string; id: string | null; body: unknown }[] = [];
  /** The standalone server's alert rules and their deliveries (`alerts` endpoint). */
  alerts: AlertRule[] = [];
  alertEvents: AlertEvent[] = [];
  /** When set, creates and updates of `alerts` answer 400 with this message. */
  alertRefusal: string | null = null;
  /** Write requests to `alerts` seen: method, path after `alerts`, parsed body. */
  alertWrites: { method: string; path: string; body: unknown }[] = [];
  /** What a test notification's delivery ends as. */
  testDelivery: Pick<AlertEvent, "delivery" | "responseStatus" | "error"> = {
    delivery: "sent",
    responseStatus: 200,
    error: null,
  };
  /** The standalone server's API tokens (`tokens` endpoint), newest first. */
  tokens: ApiToken[] = [];
  /** Write requests to `tokens` seen: method, id, parsed body. */
  tokenWrites: { method: string; id: string | null; body: unknown }[] = [];
  /** `meta.profiler.available` (the embedded profiler, P7-02). */
  profilerAvailable = true;
  /** The running capture, finished profiles (newest first) and their details. */
  profileRunning: ProfileRunning | null = null;
  profiles: ProfileSummary[] = [];
  profileDetails = new Map<string, ProfileDetail>();
  lastStartPauseMs: number | null = null;
  /** When set, `POST profiles` answers it (a refusal such as 403 or 429). */
  profileStartRefusal: {
    status: number;
    body: unknown;
    headers?: Record<string, string>;
  } | null = null;
  /** `POST profiles` requests seen: the headers the server checks and the parsed body. */
  profileStarts: {
    origin: string | undefined;
    secFetchSite: string | undefined;
    contentType: string | undefined;
    body: unknown;
  }[] = [];
  /** `meta.profiler.remote` in standalone mode (the remote profiler, D-76). */
  remoteProfiler = false;
  /** The standalone server's instances and remote captures (newest first). */
  instances: InstanceSummary[] = [];
  remoteProfiles: RemoteProfileSummary[] = [];
  /** When set, `POST remote-profiles` answers it (404, 409, 429, ...). */
  remoteStartRefusal: {
    status: number;
    body: unknown;
    headers?: Record<string, string>;
  } | null = null;
  /** `POST remote-profiles` requests seen: the headers the server checks and the parsed body. */
  remoteStarts: {
    origin: string | undefined;
    secFetchSite: string | undefined;
    contentType: string | undefined;
    body: unknown;
  }[] = [];
  /** `meta.runtime.available` (the embedded runtime view, P9-06) and the samples it answers. */
  runtimeAvailable = true;
  runtimeSamples: RuntimeSample[] = [];
  /** Every request seen, `traces?after=...` and so on, in order. */
  requests: string[] = [];
  items: Item[] = []; // newest first
  private seq = 0;

  constructor() {
    this.reset(0);
  }

  /** Back to a clean store of `count` items; a new epoch invalidates held cursors. */
  reset(count = 120): void {
    this.epoch += 1;
    this.items = [];
    this.seq = 0;
    this.sampling = { owner: "nestrix", rate: 0.25 };
    this.failing.clear();
    this.delayMs = 0;
    this.overlap = false;
    this.searchStep = 0;
    this.requests = [];
    this.routeStats = null;
    this.errorGroups = null;
    this.queryStats = null;
    this.errorInsights = null;
    this.routeHistogram = null;
    this.routeCompare = null;
    this.routeExplain = null;
    this.overview = null;
    this.classStats = null;
    this.appMap = null;
    this.dependenciesAnswer = null;
    this.mode = "embedded";
    this.services = undefined;
    this.environments = undefined;
    this.metricsAvailable = false;
    this.metrics = defaultMetrics();
    this.access = undefined;
    this.unauthorized = false;
    this.logouts = 0;
    this.slos = [];
    this.sloRefusal = null;
    this.sloWrites = [];
    this.alerts = [];
    this.alertEvents = [];
    this.alertWrites = [];
    this.alertRefusal = null;
    this.testDelivery = { delivery: "sent", responseStatus: 200, error: null };
    this.runtimeAvailable = true;
    this.runtimeSamples = [];
    this.tokens = [];
    this.tokenWrites = [];
    this.profilerAvailable = true;
    this.profileRunning = null;
    this.profiles = [];
    this.profileDetails = new Map();
    this.lastStartPauseMs = null;
    this.profileStartRefusal = null;
    this.profileStarts = [];
    this.remoteProfiler = false;
    this.instances = [];
    this.remoteProfiles = [];
    this.remoteStartRefusal = null;
    this.remoteStarts = [];
    this.errors.reset(0);
    this.push(count);
  }

  /** Replaces the store as a restarted process would: same cursor shape, new epoch. */
  restart(count: number): void {
    this.epoch += 1;
    this.items = [];
    this.seq = 0;
    this.push(count);
  }

  /** `override` is merged into every new item, e.g. `{ type: "job" }`; `undefined` removes a field. */
  push(
    count: number,
    override: Partial<TraceSummary> = {},
    environment?: string,
  ): void {
    for (let i = 0; i < count; i++) {
      const seq = ++this.seq;
      const route = ROUTES[seq % ROUTES.length] as string;
      const method = METHODS[seq % METHODS.length] as string;
      const statusCode = seq % 5 === 0 ? 500 : seq % 7 === 0 ? 404 : 200;
      this.items.unshift({
        seq,
        traceId: seq.toString(16).padStart(32, "0"),
        rootSpanId: seq.toString(16).padStart(16, "0"),
        name: `${method} ${route}`,
        method,
        route,
        statusCode,
        error: statusCode >= 500,
        startTimeUnixMs: Date.now() - 1000 + seq,
        durationMs: 5 + ((seq * 7) % 300),
        spanCount: 1 + (seq % 5),
        type: "http",
        hasJob: override.type === "job",
        release: seq % 2 === 0 ? "1.4.2" : "1.4.1",
        ...(seq % 3 === 0 ? { user: `u-${seq % 10}` } : {}),
        // Every fourth request has no times, as from a backend that does not send them.
        ...(seq % 4 === 0 ? {} : { timeByKind: { db: seq % 7, app: 2 } }),
        cursor: this.cursor(seq),
        ...(environment === undefined ? {} : { environment }),
        ...override,
      });
    }
  }

  get size(): number {
    return this.items.length;
  }

  /** Requests to `traces` carrying the given parameter, as parsed query strings. */
  traceRequests(): URLSearchParams[] {
    return this.requests
      .filter((r) => r.startsWith("traces") && !r.startsWith("traces/"))
      .map((r) => new URLSearchParams(r.split("?")[1] ?? ""));
  }

  private cursor(seq: number): string {
    return `c${this.epoch}.${seq}`;
  }

  private parse(
    cursor: string | null,
  ): { epoch: number; seq: number } | "bad" | null {
    if (cursor === null) return null;
    const m = /^c(\d+)\.(\d+)$/.exec(cursor);
    return m ? { epoch: Number(m[1]), seq: Number(m[2]) } : "bad";
  }

  /** Answers one API request: `endpoint` is the path after `api/v1/`. */
  async handle(
    endpoint: string,
    query: URLSearchParams,
  ): Promise<{ status: number; body: unknown }> {
    this.requests.push(`${endpoint}${query.size > 0 ? `?${query}` : ""}`);
    if (endpoint === "traces" && this.delayMs > 0)
      await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.unauthorized)
      return {
        status: 401,
        body: { error: { code: "forbidden", message: "Sign in" } },
      };
    if (this.failing.has(endpoint as Endpoint))
      return {
        status: 500,
        body: { error: { code: "internal", message: "Mock failure" } },
      };
    switch (endpoint) {
      case "meta":
        return { status: 200, body: this.meta() };
      case "routes":
        return { status: 200, body: this.routes(query) };
      case "routes/histogram":
        return {
          status: 200,
          body: (this.routeHistogram ?? emptyHistogram)(query),
        };
      case "routes/compare":
        return {
          status: 200,
          body: (this.routeCompare ?? emptyCompare)(query),
        };
      case "routes/explain":
        return {
          status: 200,
          body: (this.routeExplain ?? emptyExplain)(query),
        };
      case "overview":
        return {
          status: 200,
          body: (this.overview ?? emptyOverview)(windowOf(query)),
        };
      case "classes":
        return {
          status: 200,
          body: (this.classStats ?? generatedClasses)(windowOf(query)),
        };
      case "map":
        return {
          status: 200,
          body: (this.appMap ?? generatedMap)(windowOf(query)),
        };
      case "queries":
        return {
          status: 200,
          body:
            this.queryStats?.(windowOf(query)) ??
            generatedQueries(
              windowOf(query),
              (query.get("sort") ?? "total") as QuerySort,
            ),
        };
      case "runtime":
        return this.runtimeAvailable && this.mode === "embedded"
          ? { status: 200, body: this.runtime() }
          : {
              status: 404,
              body: { error: { code: "not_found", message: "Not found" } },
            };
      case "dependencies":
        return {
          status: 200,
          body: (this.dependenciesAnswer ?? generatedDependencies)(
            windowOf(query),
          ),
        };
      case "traces/timeline":
        return { status: 200, body: generatedTimeline(windowOf(query)) };
      case "traces":
        return this.traces(query);
      case "trace":
        return this.trace(query.get("id"));
      case "trace/logs":
        // P9-07: no log lines for the generated traces (trace-logs.pw.ts routes its own).
        return {
          status: 200,
          body: { traceId: query.get("id"), items: [], truncated: false },
        };
      case "metrics/catalog":
        return this.metricsAvailable
          ? { status: 200, body: catalogAnswer(query, this.metrics) }
          : {
              status: 404,
              body: { error: { code: "not_found", message: "Not found" } },
            };
      case "metrics/series":
        return this.metricsAvailable
          ? seriesAnswer(query, this.metrics)
          : {
              status: 404,
              body: { error: { code: "not_found", message: "Not found" } },
            };
      case "errors":
        return this.errors.answer(query);
      case "errors/groups": {
        const windowMinutes = windowOf(query);
        const bucketMs = windowMinutes <= 15 ? 60_000 : 300_000;
        const to = Date.now();
        return {
          status: 200,
          body: this.errorGroups?.(windowMinutes) ?? {
            windowMinutes,
            bucketMs,
            fromUnixMs: to - windowMinutes * 60_000,
            toUnixMs: to,
            groups: [],
          },
        };
      }
      case "errors/insights": {
        const to = Date.now();
        return {
          status: 200,
          body: this.errorInsights?.() ?? {
            fromUnixMs: to - 7 * 86_400_000,
            toUnixMs: to,
            coveredFromUnixMs: to - 7 * 86_400_000,
            zone: "UTC",
            heatmap: Array.from({ length: 7 }, () => new Array(24).fill(0)),
            total: 0,
            releases: [],
          },
        };
      }
      default:
        return {
          status: 404,
          body: { error: { code: "not_found", message: "Not found" } },
        };
    }
  }

  /** `slos` and `slos/<id>`: list, create (echoes a computed-looking status), patch, delete. */
  handleSlos(
    method: string,
    id: string | null,
    body: unknown,
  ): { status: number; body: unknown } {
    this.requests.push(id === null ? "slos" : `slos/${id}`);
    if (this.unauthorized)
      return {
        status: 401,
        body: { error: { code: "unauthorized", message: "Sign in" } },
      };
    if (method === "GET" && id === null)
      return { status: 200, body: { slos: this.slos } };
    this.sloWrites.push({ method, id, body });
    if (this.sloRefusal !== null)
      return {
        status: 400,
        body: { error: { code: "bad_request", message: this.sloRefusal } },
      };
    const input = (body ?? {}) as Record<string, unknown>;
    if (method === "POST") {
      const slo: Slo = {
        id: String(this.slos.length + 100),
        name: String(input.name),
        service: String(input.service),
        environment: (input.environment as string | null | undefined) ?? null,
        route: (input.route as string | null | undefined) ?? null,
        kind: input.kind === "latency" ? "latency" : "availability",
        latencyThresholdMs: (input.latencyThresholdMs as number) ?? null,
        objective: Number(input.objective),
        windowDays: input.windowDays === 7 ? 7 : 30,
        createdAtUnixMs: 0,
        updatedAtUnixMs: 0,
        status: {
          totalRequests: 0,
          goodRequests: 0,
          badRequests: 0,
          attainment: null,
          errorBudget: {
            totalRequests: 0,
            remainingRequests: 0,
            remainingFraction: null,
          },
          burnRate: { "1h": null, "6h": null },
          breached: false,
        },
      };
      this.slos.push(slo);
      return { status: 201, body: slo };
    }
    const at = this.slos.findIndex((s) => s.id === id);
    const found = this.slos[at];
    if (found === undefined)
      return {
        status: 404,
        body: { error: { code: "not_found", message: "No such SLO." } },
      };
    if (method === "DELETE") {
      this.slos.splice(at, 1);
      return { status: 204, body: undefined };
    }
    const updated: Slo = {
      ...found,
      ...(input.name !== undefined ? { name: String(input.name) } : {}),
      ...(input.objective !== undefined
        ? { objective: Number(input.objective) }
        : {}),
    };
    this.slos[at] = updated;
    return { status: 200, body: updated };
  }

  /**
   * `alerts`, `alerts/<id>`, `alerts/<id>/test` and `alerts/events?rule=`. A create answers the
   * fixed secret once, as the server does; the list never carries it.
   */
  handleAlerts(
    method: string,
    rest: string,
    query: URLSearchParams,
    body: unknown,
  ): { status: number; body: unknown } {
    this.requests.push(rest === "" ? "alerts" : `alerts/${rest}`);
    if (this.unauthorized)
      return {
        status: 401,
        body: { error: { code: "unauthorized", message: "Sign in" } },
      };
    if (method === "GET" && rest === "")
      return { status: 200, body: { rules: this.alerts } };
    if (method === "GET" && rest === "events") {
      const rule = query.get("rule");
      return {
        status: 200,
        body: {
          events: this.alertEvents.filter(
            (e) => rule === null || e.ruleId === rule,
          ),
        },
      };
    }
    this.alertWrites.push({ method, path: rest, body });
    const input = (body ?? {}) as Record<string, unknown>;
    const refused = (message: string) => ({
      status: 400,
      body: { error: { code: "bad_request", message } },
    });
    if (method === "POST" && rest === "") {
      if (this.alertRefusal !== null) return refused(this.alertRefusal);
      const rule: AlertRule = {
        id: String(this.alerts.length + 100),
        name: String(input.name),
        service:
          input.service === null ? null : String(input.service ?? "from-slo"),
        environment: (input.environment as string | null | undefined) ?? null,
        route: (input.route as string | null | undefined) ?? null,
        metric: input.metric as AlertRule["metric"],
        sloId: (input.sloId as string | undefined) ?? null,
        comparator: ">",
        threshold: Number(input.threshold),
        windowMinutes: Number(input.windowMinutes),
        forMinutes: Number(input.forMinutes),
        minRequests: Number(input.minRequests),
        webhookUrl: String(input.webhookUrl),
        enabled: input.enabled !== false,
        createdAtUnixMs: 0,
        updatedAtUnixMs: 0,
        state: {
          state: "ok",
          sinceUnixMs: null,
          lastValue: null,
          lastEvaluatedAtUnixMs: null,
          lastNotifiedAtUnixMs: null,
        },
      };
      this.alerts.push(rule);
      return {
        status: 201,
        body: { rule, secret: "whsec_mock-signing-secret" },
      };
    }
    const [id, action] = rest.split("/");
    const at = this.alerts.findIndex((r) => r.id === id);
    const found = this.alerts[at];
    if (found === undefined)
      return {
        status: 404,
        body: { error: { code: "not_found", message: "No such alert rule." } },
      };
    if (method === "POST" && action === "test") {
      const event: AlertEvent = {
        id: String(this.alertEvents.length + 500),
        ruleId: found.id,
        atUnixMs: Date.now(),
        kind: "test",
        value: null,
        threshold: found.threshold,
        attempts: 1,
        ...this.testDelivery,
      };
      this.alertEvents.unshift(event);
      return { status: 200, body: { event } };
    }
    if (method === "DELETE") {
      this.alerts.splice(at, 1);
      return { status: 204, body: undefined };
    }
    if (this.alertRefusal !== null) return refused(this.alertRefusal);
    const updated: AlertRule = {
      ...found,
      ...(input.name !== undefined ? { name: String(input.name) } : {}),
      ...(input.threshold !== undefined
        ? { threshold: Number(input.threshold) }
        : {}),
    };
    this.alerts[at] = updated;
    return { status: 200, body: updated };
  }

  /** `tokens` and `tokens/<id>`: list, create (answers a fixed secret), revoke. */
  handleTokens(
    method: string,
    id: string | null,
    body: unknown,
  ): { status: number; body: unknown } {
    this.requests.push(id === null ? "tokens" : `tokens/${id}`);
    if (method === "GET" && id === null)
      return { status: 200, body: { tokens: this.tokens } };
    this.tokenWrites.push({ method, id, body });
    if (method === "POST" && id === null) {
      const name = String((body as { name?: unknown } | undefined)?.name);
      const secret = `nxt_${"A".repeat(4)}${"b".repeat(39)}`;
      const token: ApiToken = {
        id: String(this.tokens.length + 1),
        name,
        prefix: secret.slice(0, 8),
        createdAtUnixMs: Date.now(),
        lastUsedAtUnixMs: null,
        revokedAtUnixMs: null,
      };
      this.tokens.unshift(token);
      return { status: 201, body: { token, secret } };
    }
    const found = this.tokens.find((t) => t.id === id);
    if (method === "DELETE" && found) {
      found.revokedAtUnixMs ??= Date.now();
      return { status: 204, body: undefined };
    }
    return {
      status: 404,
      body: { error: { code: "not_found", message: "No such token." } },
    };
  }

  /**
   * `profiles`, `profiles/<id>`, `profiles/<id>/download` and `POST profiles` (the same-origin
   * checks are serve.ts's). The download answers `body` as text with `headers`.
   */
  handleProfiles(
    method: string,
    rest: string,
    body: unknown,
  ): { status: number; body: unknown; headers?: Record<string, string> } {
    this.requests.push(rest === "" ? "profiles" : `profiles/${rest}`);
    const notFound = {
      status: 404,
      body: { error: { code: "not_found", message: "No such profile" } },
    };
    if (!this.profilerAvailable) return notFound;
    if (method === "POST" && rest === "") {
      if (this.profileStartRefusal) return this.profileStartRefusal;
      if (this.profileRunning)
        return {
          status: 409,
          body: {
            error: { code: "conflict", message: "A capture is running" },
            running: this.profileRunning,
          },
        };
      const seconds =
        (body as { durationSeconds?: number } | undefined)?.durationSeconds ??
        30;
      const now = Date.now();
      this.profileRunning = {
        id: (this.profiles.length + 1).toString(16).padStart(16, "0"),
        startedAtUnixMs: now,
        durationMs: seconds * 1000,
        endsAtUnixMs: now + seconds * 1000,
        startPauseMs: 41.3,
      };
      this.lastStartPauseMs = 41.3;
      return { status: 202, body: this.profileRunning };
    }
    if (method !== "GET") return notFound;
    if (rest === "")
      return {
        status: 200,
        body: {
          running: this.profileRunning,
          profiles: this.profiles,
          lastError: null,
          lastStartPauseMs: this.lastStartPauseMs,
          limits: {
            defaultDurationSeconds: 30,
            maxDurationSeconds: 120,
            kept: 3,
          },
        } satisfies ProfileListResponse,
      };
    const [id, tail] = rest.split("/");
    const detail = this.profileDetails.get(id ?? "");
    if (!detail || (tail !== undefined && tail !== "download")) return notFound;
    if (tail === "download")
      return {
        status: 200,
        body: JSON.stringify({
          nodes: [],
          startTime: 0,
          endTime: 1,
          samples: [],
          timeDeltas: [],
        }),
        headers: {
          "Content-Disposition": `attachment; filename="nestrix-2026-11-11T09-30-00Z-${detail.id}.cpuprofile"`,
        },
      };
    return { status: 200, body: detail };
  }

  /** Adds an instance that checked in 12 s ago. */
  addInstance(
    instanceId: string,
    over: Partial<InstanceSummary> = {},
  ): InstanceSummary {
    const instance: InstanceSummary = {
      service: "demo-service",
      instanceId,
      version: "1.4.2",
      host: "web-1",
      pid: 4242,
      runtime: "v26.1.0",
      sdkVersion: "0.1.0",
      firstSeenUnixMs: Date.now() - 600_000,
      lastSeenUnixMs: Date.now() - 12_000,
      capture: null,
      ...over,
    };
    this.instances.unshift(instance);
    return instance;
  }

  /** Moves a remote capture along as the server would: pending, running, then a final state. */
  advanceRemote(
    id: string,
    state: RemoteProfileSummary["state"],
    error: string | null = null,
  ): void {
    const profile = this.remoteProfiles.find((p) => p.id === id);
    if (!profile) return;
    const now = Date.now();
    profile.state = state;
    if (state === "running") profile.startedAtUnixMs = now;
    const final = state === "done" || state === "failed" || state === "expired";
    if (final) {
      profile.finishedAtUnixMs = now;
      profile.error = error;
    }
    if (state === "done") {
      profile.actualDurationMs = profile.durationMs + 31;
      profile.samples = 1000;
      profile.bytes = 117_521;
    }
    for (const i of this.instances) {
      if (i.capture?.id === id) i.capture = final ? null : profile;
    }
  }

  /**
   * `instances`, `remote-profiles`, `remote-profiles/<id>`, `.../download` and `POST
   * remote-profiles` (the same-origin checks are serve.ts's).
   */
  handleRemote(
    method: string,
    path: string,
    query: URLSearchParams,
    body: unknown,
  ): { status: number; body: unknown; headers?: Record<string, string> } {
    this.requests.push(path);
    const notFound = {
      status: 404,
      body: { error: { code: "not_found", message: "Not found" } },
    };
    if (this.mode !== "standalone" || !this.remoteProfiler) return notFound;
    const service = query.get("service");
    if (path === "instances" && method === "GET") {
      return {
        status: 200,
        body: {
          instances: this.instances.filter(
            (i) => service === null || i.service === service,
          ),
        },
      };
    }
    if (path === "remote-profiles" && method === "POST") {
      if (this.remoteStartRefusal) return this.remoteStartRefusal;
      const req = body as { instanceId: string; durationSeconds?: number };
      const instance = this.instances.find(
        (i) => i.instanceId === req.instanceId,
      );
      if (!instance) return notFound;
      if (instance.capture) {
        return {
          status: 409,
          body: {
            error: { code: "conflict", message: "A capture is in progress" },
            capture: instance.capture,
          },
        };
      }
      const seconds = req.durationSeconds ?? 30;
      const summary: RemoteProfileSummary = {
        id: (this.remoteProfiles.length + 1).toString(16).padStart(16, "0"),
        service: instance.service,
        instanceId: instance.instanceId,
        version: instance.version,
        state: "pending",
        requestedAtUnixMs: Date.now(),
        startedAtUnixMs: null,
        finishedAtUnixMs: null,
        durationMs: seconds * 1000,
        actualDurationMs: null,
        samples: null,
        bytes: null,
        error: null,
      };
      this.remoteProfiles.unshift(summary);
      instance.capture = summary;
      return { status: 202, body: summary };
    }
    if (method !== "GET") return notFound;
    if (path === "remote-profiles") {
      return {
        status: 200,
        body: {
          profiles: this.remoteProfiles.filter(
            (p) => service === null || p.service === service,
          ),
        },
      };
    }
    const [, id, tail] = path.split("/");
    const found = this.remoteProfiles.find((p) => p.id === id);
    if (!found || (tail !== undefined && tail !== "download")) return notFound;
    if (tail === "download") {
      return {
        status: 200,
        body: JSON.stringify({
          nodes: [],
          startTime: 0,
          endTime: 1,
          samples: [],
          timeDeltas: [],
        }),
        headers: {
          "Content-Disposition": `attachment; filename="nestrix-${found.id}.cpuprofile"`,
        },
      };
    }
    const detail: RemoteProfileDetail =
      found.state === "done" ? { ...found, ...sampleProfile() } : { ...found };
    return { status: 200, body: detail };
  }

  /** Ends the running capture as the server's timer would, with a small realistic profile. */
  finishCapture(): void {
    const run = this.profileRunning;
    if (!run) return;
    this.profileRunning = null;
    const { flame, topFunctions } = sampleProfile();
    const summary: ProfileSummary = {
      id: run.id,
      startedAtUnixMs: run.startedAtUnixMs,
      durationMs: run.durationMs,
      actualDurationMs: run.durationMs + 47.5,
      startPauseMs: run.startPauseMs,
      samples: 1000,
      bytes: 117_521,
    };
    this.profiles.unshift(summary);
    this.profiles.length = Math.min(this.profiles.length, 3);
    this.profileDetails.set(run.id, {
      ...summary,
      topFunctions,
      flame,
    });
  }

  private runtime(): RuntimeResponse {
    const samples = this.runtimeSamples;
    return {
      intervalMs: 10_000,
      retentionMinutes: 60,
      samples,
      current: samples.at(-1) ?? null,
      process: { uptimeSeconds: 7380, nodeVersion: "v26.0.0" },
    };
  }

  private meta(): MetaResponse {
    return {
      protocolVersion: 1,
      processId: `p${this.epoch}`,
      serverTimeUnixMs: Date.now(),
      service: { name: "demo-service" },
      sampling: this.sampling,
      store: {
        traces: this.items.length,
        spans: this.items.length * 3,
        bytes: 0,
        maxTraces: 1000,
        maxBytes: 1_000_000,
        evictedTraces: 0,
        droppedSpans: 0,
      },
      statistics: { sinceUnixMs: 0, windowMinutesOptions: [15, 60] },
      warnings: [],
      mode: this.mode,
      ...(this.services ? { services: this.services } : {}),
      ...(this.environments ? { environments: this.environments } : {}),
      ...(this.metricsAvailable ? { metrics: { available: true } } : {}),
      ...(this.access ? { access: this.access } : {}),
      runtime: { available: this.mode === "embedded" && this.runtimeAvailable },
      profiler: {
        available: this.mode === "embedded" && this.profilerAvailable,
        running: this.profileRunning !== null,
        ...(this.mode === "standalone" && this.remoteProfiler
          ? { remote: true }
          : {}),
      },
    };
  }

  private routes(query: URLSearchParams): RouteStatsResponse {
    if (this.routeStats)
      return this.routeStats(Number(query.get("windowMinutes") ?? 15));
    return {
      windowMinutes: 15,
      bucketMs: 60_000,
      fromUnixMs: 0,
      toUnixMs: 0,
      routes: ROUTES.map((route) => ({
        method: "GET",
        route,
        count: 1,
        errors: 0,
        p50Ms: 1,
        p95Ms: 1,
        p99Ms: 1,
        maxMs: 1,
        series: [],
      })),
    };
  }

  /** A stored trace: the item's root span with a guard and a handler child; 404 for an unknown id. */
  private trace(id: string | null): { status: number; body: unknown } {
    const item = this.items.find((i) => i.traceId === id);
    if (!item)
      return {
        status: 404,
        body: { error: { code: "not_found", message: "Trace not found" } },
      };
    const child = (n: number, name: string, offset: number, share: number) => ({
      spanId: `${item.rootSpanId.slice(0, 15)}${n}`,
      parentSpanId: item.rootSpanId,
      name,
      kind: "internal" as const,
      startTimeUnixMs: item.startTimeUnixMs + offset,
      durationMs: item.durationMs * share,
      attributes: {},
      events: [],
      status: { code: "unset" as const },
      links: [],
    });
    const body: TraceResponse = {
      traceId: item.traceId,
      rootSpanId: item.rootSpanId,
      resource: { "service.name": "demo-service" },
      spans: [
        {
          spanId: item.rootSpanId,
          name: item.name,
          kind: "server",
          startTimeUnixMs: item.startTimeUnixMs,
          durationMs: item.durationMs,
          attributes: {
            "http.request.method": item.method ?? "GET",
            "http.route": item.route ?? "/",
            "http.response.status_code": item.statusCode ?? 200,
          },
          events: [],
          status: { code: item.error ? "error" : "unset" },
          links: [],
        },
        child(1, "guard", 0.1, 0.1),
        child(2, "handler", item.durationMs * 0.2, 0.7),
      ],
    };
    return { status: 200, body };
  }

  private matches(item: Item, q: URLSearchParams): boolean {
    const status = q.get("status");
    const code = item.statusCode ?? 0;
    const search = (q.get("search") ?? "").toLowerCase();
    return (
      (!q.get("environment") || item.environment === q.get("environment")) &&
      (!q.get("route") || item.route === q.get("route")) &&
      (!q.get("method") || item.method === q.get("method")) &&
      (!status ||
        (status === "error" && item.error) ||
        (status === "ok" && !item.error) ||
        (status === "4xx" && code >= 400 && code < 500) ||
        (status === "5xx" && code >= 500)) &&
      item.durationMs >= Number(q.get("minDurationMs") ?? 0) &&
      item.startTimeUnixMs >= Number(q.get("fromUnixMs") ?? 0) &&
      item.startTimeUnixMs <=
        Number(q.get("toUnixMs") ?? Number.MAX_SAFE_INTEGER) &&
      item.durationMs <= Number(q.get("maxDurationMs") ?? Number.MAX_VALUE) &&
      (!q.get("type") ||
        (q.get("type") === "job"
          ? item.hasJob
          : item.type === q.get("type"))) &&
      (!q.get("release") || item.release === q.get("release")) &&
      (!q.get("user") || item.user === q.get("user")) &&
      (!search ||
        item.name.toLowerCase().includes(search) ||
        (item.route ?? "").toLowerCase().includes(search))
    );
  }

  private traces(q: URLSearchParams): { status: number; body: unknown } {
    const known = new Set([
      "limit",
      "before",
      "after",
      "route",
      "method",
      "status",
      "minDurationMs",
      "maxDurationMs",
      "search",
      "type",
      "release",
      "user",
      "service",
      "environment",
      "fromUnixMs",
      "toUnixMs",
    ]);
    for (const key of q.keys())
      if (!known.has(key))
        return {
          status: 400,
          body: {
            error: { code: "bad_request", message: `Unknown parameter ${key}` },
          },
        };
    if (q.has("before") && q.has("after"))
      return {
        status: 400,
        body: { error: { code: "bad_request", message: "before and after" } },
      };
    const limit = Number(q.get("limit") ?? 50);
    const before = this.parse(q.get("before"));
    const after = this.parse(q.get("after"));
    const cursor = before ?? after;
    const stale =
      cursor === "bad" || (cursor !== null && cursor.epoch !== this.epoch);

    const filtered = this.items.filter((i) => this.matches(i, q));
    let pool = filtered;
    if (!stale && before && before !== "bad")
      pool = filtered.filter((i) => i.seq < before.seq);
    if (!stale && after && after !== "bad") {
      const from = this.overlap ? after.seq : after.seq + 1;
      pool = filtered.filter((i) => i.seq >= from);
    }
    // `after` pages are the newest items; `before` and first pages start at the newest of the pool.
    if (this.searchStep > 0 && !after) {
      const newest =
        before && before !== "bad" ? before.seq : this.items.length + 1;
      const end = newest - this.searchStep;
      const found = pool.filter((i) => i.seq >= end);
      const item = this.items.find((i) => i.seq === end);
      if (found.length < limit && item)
        return {
          status: 200,
          body: {
            head: this.items[0]?.cursor ?? null,
            older: item.cursor,
            reset: false,
            searchedToUnixMs: item.startTimeUnixMs,
            items: found,
          } satisfies TraceListResponse,
        };
    }
    const page = pool.slice(0, limit);
    const last = page.at(-1);
    const hasOlder =
      last !== undefined && filtered.some((i) => i.seq < last.seq);
    const body: TraceListResponse = {
      head: this.items[0]?.cursor ?? null,
      older: hasOlder && last ? last.cursor : null,
      reset: stale,
      items: page.map(
        ({ seq: _seq, environment: _environment, ...summary }) => summary,
      ),
    };
    return { status: 200, body };
  }
}
