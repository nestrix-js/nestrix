import type {
  AlertEventListResponse,
  AlertRule,
  AlertRuleCreate,
  AlertRuleCreateResponse,
  AlertRuleListResponse,
  AlertRuleUpdate,
  AlertTestResponse,
  ApiError,
  ApiTokenCreate,
  ApiTokenCreateResponse,
  ApiTokenListResponse,
  AppMapResponse,
  ClassStatsResponse,
  DependenciesResponse,
  ErrorGroupsResponse,
  ErrorGroupTriageRequest,
  ErrorGroupTriageResponse,
  ErrorInsightsResponse,
  ErrorListResponse,
  InstanceListResponse,
  LogSearchResponse,
  MetaResponse,
  MetricCatalogResponse,
  MetricSeriesResponse,
  OverviewResponse,
  ProfileDetail,
  ProfileListResponse,
  ProfileStartRequest,
  ProfileStartResponse,
  QueryStatsResponse,
  RemoteProfileDetail,
  RemoteProfileListResponse,
  RemoteProfileStartRequest,
  RemoteProfileSummary,
  RouteCompareResponse,
  RouteExplainResponse,
  RouteHistogramResponse,
  RouteStatsResponse,
  RuntimeResponse,
  Slo,
  SloCreate,
  SloListResponse,
  SloUpdate,
  TraceListResponse,
  TraceLogsResponse,
  TraceResponse,
  TraceTimelineResponse,
} from "@nestrix-js/protocol";

import { readConfig } from "@/lib/config";

export type QueryParams = Record<string, string | number | undefined>;

/** A non-2xx answer from the query API (or a body that is not JSON). */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  /** From a `429` problem body (`ProfileCooldownError`). */
  readonly retryAfterSeconds: number | undefined;
  constructor(
    status: number,
    code: string,
    message: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** `<base href>` + `apiBase` + endpoint, with the defined parameters in the query string. */
export function apiUrl(
  endpoint: string,
  params: QueryParams = {},
  apiBase = readConfig().apiBase,
  baseUri = document.baseURI,
): URL {
  const url = new URL(`${apiBase}${endpoint}`, baseUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "")
      url.searchParams.set(key, String(value));
  }
  return url;
}

let knownMode: MetaResponse["mode"] | undefined;

/** A path next to `<base href>`, such as `login` or `logout`. */
export const baseUrl = (path: string, baseUri = document.baseURI) =>
  new URL(path, baseUri);

/** Sends the browser to the standalone server's login page. */
export function goToLogin(): void {
  window.location.assign(baseUrl("login").href);
}

/** Whether a 401 means "log in": always, unless the API is known to be the embedded one. */
export const shouldLogin = (
  status: number,
  mode: MetaResponse["mode"] | undefined,
) => status === 401 && mode !== "embedded";

/**
 * The environment every read is narrowed to (issue #28, D-101), set by the app shell from the
 * URL. Sent as `environment` on the endpoints that take it, unless the call names one itself.
 */
let activeEnvironment: string | undefined;
export function setActiveEnvironment(environment: string | undefined): void {
  activeEnvironment = environment;
}
export const getActiveEnvironment = (): string | undefined => activeEnvironment;

/** The read endpoints that accept `environment` beside `service`. */
const ENVIRONMENT_ENDPOINTS = new Set([
  "traces",
  "traces/timeline",
  "errors",
  "errors/groups",
  "errors/insights",
  "routes",
  "routes/histogram",
  "routes/compare",
  "routes/explain",
  "classes",
  "map",
  "queries",
  "dependencies",
  "overview",
  "instances",
  "remote-profiles",
  "logs",
  "metrics/catalog",
  "metrics/series",
]);

async function getJson<T>(endpoint: string, params?: QueryParams): Promise<T> {
  const scoped =
    activeEnvironment !== undefined &&
    ENVIRONMENT_ENDPOINTS.has(endpoint) &&
    params?.environment === undefined
      ? { ...params, environment: activeEnvironment }
      : params;
  return requestJson<T>("GET", endpoint, scoped);
}

/**
 * One call to the API. A write sends JSON; the browser adds the same-origin `Origin` header the
 * standalone server requires for it. A 204 answers `undefined`.
 */
async function requestJson<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  endpoint: string,
  params?: QueryParams,
  body?: unknown,
): Promise<T> {
  const response = await fetch(apiUrl(endpoint, params), {
    method,
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    credentials: "same-origin",
    cache: "no-store",
  });
  if (shouldLogin(response.status, knownMode)) goToLogin();
  if (response.status === 204) return undefined as T;
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new ApiRequestError(
      response.status,
      "bad_response",
      `HTTP ${response.status}`,
    );
  }
  if (!response.ok) {
    const error = (parsed as Partial<ApiError> | null)?.error;
    const retry = (parsed as { retryAfterSeconds?: unknown } | null)
      ?.retryAfterSeconds;
    throw new ApiRequestError(
      response.status,
      error?.code ?? "unknown",
      error?.message ?? `HTTP ${response.status}`,
      typeof retry === "number" && Number.isFinite(retry) ? retry : undefined,
    );
  }
  return parsed as T;
}

export async function getMeta(): Promise<MetaResponse> {
  const meta = await getJson<MetaResponse>("meta");
  knownMode = meta.mode;
  return meta;
}

/** Ends the admin session (the server clears the cookie), then shows the login page. */
export async function signOut(): Promise<void> {
  try {
    await fetch(baseUrl("logout"), {
      method: "POST",
      credentials: "same-origin",
    });
  } catch {
    // Go to the login page anyway; it shows whether the session is still open.
  }
  goToLogin();
}
export const getTraces = (params: QueryParams) =>
  getJson<TraceListResponse>("traces", params);
export const getErrors = (params: QueryParams) =>
  getJson<ErrorListResponse>("errors", params);
export const getErrorGroups = (params: QueryParams = {}) =>
  getJson<ErrorGroupsResponse>("errors/groups", params);
/**
 * Stored triage of an error group (standalone server, admin session): resolve it, ignore it, or
 * reopen it (which also un-ignores). Groups are triaged per environment (D-101): the selected one
 * is sent unless the call names one, so acting in the staging view leaves production's copy as
 * it was.
 */
export const triageErrorGroup = (
  action: "resolve" | "ignore" | "reopen",
  body: ErrorGroupTriageRequest,
) =>
  requestJson<ErrorGroupTriageResponse>(
    "POST",
    `errors/groups/${action}`,
    undefined,
    activeEnvironment !== undefined && body.environment === undefined
      ? { ...body, environment: activeEnvironment }
      : body,
  );
export const getErrorInsights = (params: QueryParams = {}) =>
  getJson<ErrorInsightsResponse>("errors/insights", params);
/** With a point for every bucket: the server leaves those without requests out. */
export const getRoutes = async (params: QueryParams = {}) => {
  const answer = await getJson<RouteStatsResponse>("routes", params);
  const { windowMinutes, bucketMs, fromUnixMs } = answer;
  const buckets = Math.ceil((windowMinutes * 60_000) / bucketMs);
  for (const route of answer.routes) {
    const points = new Map(route.series.map((p) => [p.timeUnixMs, p]));
    route.series = Array.from({ length: buckets }, (_, i) => {
      const timeUnixMs = fromUnixMs + i * bucketMs;
      return points.get(timeUnixMs) ?? { timeUnixMs, count: 0, errors: 0 };
    });
  }
  return answer;
};
export const getRouteHistogram = (params: QueryParams) =>
  getJson<RouteHistogramResponse>("routes/histogram", params);
export const getRouteCompare = (params: QueryParams) =>
  getJson<RouteCompareResponse>("routes/compare", params);
/** P12-01: why one route changed, window against window or release against release. */
export const getRouteExplain = (params: QueryParams) =>
  getJson<RouteExplainResponse>("routes/explain", params);
export const getTrace = (id: string) => getJson<TraceResponse>("trace", { id });
/** P9-07: the log lines kept next to a trace (both backends). */
export const getTraceLogs = (id: string) =>
  getJson<TraceLogsResponse>("trace/logs", { id });
/** Issue #17: search over the standalone server's stored log lines. */
export const getLogs = (params: QueryParams) =>
  getJson<LogSearchResponse>("logs", params);
/** Issue #18: the standalone server's stored runtime metrics (`meta.metrics.available`). */
export const getMetricCatalog = (params: QueryParams) =>
  getJson<MetricCatalogResponse>("metrics/catalog", params);
export const getMetricSeries = (params: QueryParams) =>
  getJson<MetricSeriesResponse>("metrics/series", params);
export const getClasses = (params: QueryParams = {}) =>
  getJson<ClassStatsResponse>("classes", params);
export const getMap = (params: QueryParams = {}) =>
  getJson<AppMapResponse>("map", params);
export const getQueries = (params: QueryParams = {}) =>
  getJson<QueryStatsResponse>("queries", params);
export const getDependencies = (params: QueryParams = {}) =>
  getJson<DependenciesResponse>("dependencies", params);
/** P11-02: the Overview (both backends): verdict, what changed, totals and series. */
export const getOverview = (params: QueryParams = {}) =>
  getJson<OverviewResponse>("overview", params);
export const getTimeline = (params: QueryParams = {}) =>
  getJson<TraceTimelineResponse>("traces/timeline", params);

// CPU profiler: the embedded dashboard only, when `meta.profiler.available` (`/api/v1/profiles`).
export const getProfiles = () => getJson<ProfileListResponse>("profiles");
export const getProfile = (id: string) =>
  getJson<ProfileDetail>(`profiles/${encodeURIComponent(id)}`);
/** Starts a capture with `fetch` (the page's CSP has `form-action 'none'`); the browser adds `Origin`. */
export const startProfile = (durationSeconds: number) =>
  requestJson<ProfileStartResponse>("POST", "profiles", undefined, {
    durationSeconds,
  } satisfies ProfileStartRequest);
/** The `.cpuprofile` download, a plain link: the session cookie authenticates it. */
export const profileDownloadUrl = (id: string) =>
  apiUrl(`profiles/${encodeURIComponent(id)}/download`);

// Remote CPU profiler: the standalone server only, when `meta.profiler.remote` (D-76).
export const getInstances = (service?: string) =>
  getJson<InstanceListResponse>("instances", { service });
export const getRemoteProfiles = (service?: string) =>
  getJson<RemoteProfileListResponse>("remote-profiles", { service });
export const getRemoteProfile = (id: string) =>
  getJson<RemoteProfileDetail>(`remote-profiles/${encodeURIComponent(id)}`);
/** Orders a capture on one instance; it is picked up on the instance's next check-in. */
export const startRemoteProfile = (body: RemoteProfileStartRequest) =>
  requestJson<RemoteProfileSummary>("POST", "remote-profiles", undefined, body);
export const remoteProfileDownloadUrl = (id: string) =>
  apiUrl(`remote-profiles/${encodeURIComponent(id)}/download`);

// Process runtime samples: the embedded dashboard only, when `meta.runtime.available`.
export const getRuntime = () => getJson<RuntimeResponse>("runtime");

// SLOs: the standalone server only (`/api/v1/slos`).
export const getSlos = () => getJson<SloListResponse>("slos");
export const createSlo = (body: SloCreate) =>
  requestJson<Slo>("POST", "slos", undefined, body);
export const updateSlo = (id: string, body: SloUpdate) =>
  requestJson<Slo>("PATCH", `slos/${encodeURIComponent(id)}`, undefined, body);
export const deleteSlo = (id: string) =>
  requestJson<undefined>("DELETE", `slos/${encodeURIComponent(id)}`);

// API tokens: the standalone server only (`/api/v1/tokens`), managed from a signed-in session.
export const getTokens = () => getJson<ApiTokenListResponse>("tokens");
export const createToken = (name: string) =>
  requestJson<ApiTokenCreateResponse>("POST", "tokens", undefined, {
    name,
  } satisfies ApiTokenCreate);
export const revokeToken = (id: string) =>
  requestJson<undefined>("DELETE", `tokens/${encodeURIComponent(id)}`);

// Alert rules: the standalone server only (`/api/v1/alerts`, admin session, same-origin writes).
export const getAlerts = () => getJson<AlertRuleListResponse>("alerts");
export const createAlert = (body: AlertRuleCreate) =>
  requestJson<AlertRuleCreateResponse>("POST", "alerts", undefined, body);
export const updateAlert = (id: string, body: AlertRuleUpdate) =>
  requestJson<AlertRule>(
    "PATCH",
    `alerts/${encodeURIComponent(id)}`,
    undefined,
    body,
  );
export const deleteAlert = (id: string) =>
  requestJson<undefined>("DELETE", `alerts/${encodeURIComponent(id)}`);
/** Sends one clearly marked `test` notification through the real delivery path. */
export const testAlert = (id: string) =>
  requestJson<AlertTestResponse>(
    "POST",
    `alerts/${encodeURIComponent(id)}/test`,
  );
export const getAlertEvents = (rule: string, limit = 20) =>
  getJson<AlertEventListResponse>("alerts/events", { rule, limit });
