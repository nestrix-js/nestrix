/** Response types of the Nestrix query API, version 1. Types only; no runtime code lives here except the version constant (see index.ts). */

import type { MetaAccess } from "./access.js";
import type { MetaMetrics } from "./metrics.js";
import type { MetaProfiler } from "./profiles.js";
import type { MetaRuntime } from "./runtime.js";

export type AttributeScalar = string | number | boolean;
/** An OpenTelemetry attribute value: a scalar or a homogeneous array of scalars. */
export type AttributeValue = AttributeScalar | readonly AttributeScalar[];
export type Attributes = Record<string, AttributeValue>;

export type SpanKind =
  | "server"
  | "client"
  | "internal"
  | "producer"
  | "consumer";
export type StatusCode = "unset" | "ok" | "error";

export interface SpanEvent {
  name: string;
  timeUnixMs: number;
  attributes: Attributes;
}

export interface SpanLink {
  traceId: string;
  spanId: string;
}

/** One stored span, copied from the SDK span after scrubbing and the user's `redact` hook. Times are fractional milliseconds. */
export interface SpanRecord {
  spanId: string;
  /** Absent for a trace root. Present but not among the trace's spans when the parent is remote; such a span is still the local root. */
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  startTimeUnixMs: number;
  durationMs: number;
  attributes: Attributes;
  events: SpanEvent[];
  status: { code: StatusCode; message?: string };
  links: SpanLink[];
  /** Instrumentation scope name. */
  scope?: string;
  /**
   * `service.name` of the span's own resource. The standalone server sets it on every span, so a
   * trace that crosses services keeps each span's service; the embedded API leaves it unset (the
   * whole store is one service, named in `meta.service`).
   */
  service?: string;
}

/** Why a response is not the whole answer; shown by the UI as a banner. */
export interface ApiWarning {
  code: string;
  message: string;
}

/** `GET api/v1/meta` */
export interface MetaResponse {
  protocolVersion: number;
  /** Identifies this process; a cursor from another process answers `reset: true`. */
  processId: string;
  serverTimeUnixMs: number;
  service: {
    name?: string;
    version?: string;
    environment?: string;
  };
  /** `rate` is `null` when the host owns the sampler and Nestrix cannot know it. */
  sampling: { owner: "nestrix"; rate: number } | { owner: "host"; rate: null };
  store: {
    traces: number;
    spans: number;
    bytes: number;
    /** Standalone server, a large store: `traces` and `spans` are the database's estimates. */
    estimated?: boolean;
    maxTraces: number;
    maxBytes: number;
    /** Traces evicted to stay within the limits since the process started. */
    evictedTraces: number;
    /** Spans or attribute data dropped by the redaction step or size limits since the process started. */
    droppedSpans: number;
  };
  statistics: {
    /** Unix ms from which route statistics have been counted (process start). */
    sinceUnixMs: number;
    /**
     * Windows the aggregate endpoints accept: 15 and 60 when embedded; the standalone server adds
     * 360, 1440, 10080 and 43200 as far as its retention reaches (and also takes `fromUnixMs` /
     * `toUnixMs`).
     */
    windowMinutesOptions: number[];
  };
  warnings: ApiWarning[];
  /**
   * Where this API runs: inside one application (`embedded`) or in the standalone server
   * (`standalone`), which stores several services.
   */
  mode: "embedded" | "standalone";
  /**
   * Names of the services (`service.name`) with data in the store, sorted. Absent when the API
   * serves one application (`service.name` names it). Filter lists and statistics with `service`.
   */
  services?: string[];
  /**
   * Environments (`deployment.environment.name`) with data in the store, most recently seen first
   * (issue #28, D-101). Absent when the API serves one application (`service.environment` names
   * its environment). Filter lists and statistics with `environment`; omitting it means every
   * environment.
   */
  environments?: EnvironmentInfo[];
  /** The on-demand CPU profiler (P7-02): `available: false` in the standalone server. */
  profiler: MetaProfiler;
  /** The process runtime view (P9-06): `available: false` in the standalone server. Absent from older servers. */
  runtime?: MetaRuntime;
  /** Historical metrics (issue #18): the standalone server with `NESTRIX_METRICS=on`. Absent from embedded dashboards and older servers. */
  metrics?: MetaMetrics;
  /**
   * Who the request is and what it may do (standalone server, issue #34). Absent from the
   * embedded dashboard and older servers: treat as `admin` (the server decides anyway).
   */
  access?: MetaAccess;
  /**
   * Attribute keys the trace and error lists can be filtered by with `attr.<key>=` (D-102),
   * sorted: the standalone server's `NESTRIX_INDEXED_ATTRIBUTES`; on an embedded dashboard, the
   * keys the app's `context` option and `setTraceAttributes()` have set and `contextPropagation`
   * lists. Empty or absent: none (absent from older backends).
   */
  attributeFilters?: string[];
}

/** One environment the standalone server holds data for (`MetaResponse.environments`). */
export interface EnvironmentInfo {
  /** The value to pass as `environment`: the environment's name, or `unset` for data without one. */
  name: string;
  /** True for the data without an environment (`name` is `unset`). */
  unset: boolean;
  /** Services seen in this environment, sorted. */
  services: string[];
  /** The last time data arrived for this environment (refreshed about once a minute). */
  lastSeenUnixMs: number;
}

/** Fields shared by every cursor-paged list response. */
export interface PagedResponse {
  /**
   * Cursor for the next poll, to pass as `after`; `null` when the store is empty. Opaque: it need
   * not equal any item's `cursor` (the standalone server's error list answers an ingest-order
   * position, D-114, so an error stored late still comes after it).
   */
  head: string | null;
  /** Cursor for "load older" (pass as `before`); `null` at the end of the store. */
  older: string | null;
  /** True when the request's cursor came from another process or was evicted; `items` then start from the newest. */
  reset: boolean;
}

export interface TraceSummary {
  traceId: string;
  /** The local root: the earliest span with no parent inside the trace (a remote parent counts as none). */
  rootSpanId: string;
  name: string;
  method?: string;
  route?: string;
  /**
   * The request's path as recorded (`url.path`), when no route took it (a static file, a 404).
   * Absent from older backends.
   */
  path?: string;
  statusCode?: number;
  /** True under the error definition (5xx, thrown handler, exception event or error status on the root). */
  error: boolean;
  startTimeUnixMs: number;
  durationMs: number;
  spanCount: number;
  /**
   * What started the trace, from its root span: `http` when the root is a server span; `job` when
   * it is a consumer span or has `nestrix.entry = 'job'`; `scheduled` when it has
   * `nestrix.entry = 'scheduled'`; otherwise `other`.
   */
  type: TraceType;
  /**
   * True when any span of the trace is a consumer span or has `nestrix.entry = 'job'`, whatever
   * the root: a request that enqueued a job processed in the same trace has `type: "http"` and
   * `hasJob: true`.
   */
  hasJob: boolean;
  /**
   * True when any stored span of the trace failed (status `error`, unless every exception on it is
   * expected), the root included: a failed job, or an error recorded on a child span, in a trace
   * whose root succeeded. `error` stays the root's own outcome. Absent from older backends (D-94).
   */
  hasErrors?: boolean;
  /** The release: `service.version` of the trace's resource, when set. */
  release?: string;
  /** `user.id` of the root span, when the app's `user` option recorded one. */
  user?: string;
  /** Where the trace's time went, over its stored spans. Absent from older backends (D-121). */
  timeByKind?: TimeByKind;
  /** Opaque paging cursor of this item. */
  cursor: string;
}

/**
 * What a span's own time is counted under: `db`, `http-out`, `redis`, `messaging`, `app` (Nest
 * handlers, methods, enhancers) or `other`.
 */
export type TimeKind =
  | "db"
  | "http-out"
  | "redis"
  | "messaging"
  | "app"
  | "other";

/**
 * Own time (a span's duration minus its direct children's, never below 0) per kind, ms. A kind
 * without time is absent. Children that ran in parallel can make the sum exceed the duration.
 */
export type TimeByKind = Partial<Record<TimeKind, number>>;

/** What started a trace; see `TraceSummary.type`. */
export type TraceType = "http" | "job" | "scheduled" | "other";

/** `GET api/v1/traces` */
export interface TraceListResponse extends PagedResponse {
  items: TraceSummary[];
  /**
   * Set by the standalone server when it stopped before the page was full, because few traces match
   * the filters (D-148): the ones since this time were looked at. Go on with `before=<older>`; the
   * page can be empty.
   */
  searchedToUnixMs?: number;
}

/** `GET api/v1/trace?id=` */
export interface TraceResponse {
  traceId: string;
  rootSpanId: string;
  /** Resource attributes, once for the whole trace. */
  resource: Attributes;
  /** All stored spans of the trace, ordered by start time. */
  spans: SpanRecord[];
  /**
   * Spans of this trace that were counted but not recorded (D-78): over the app's
   * `maxSpansPerTrace`, read from `nestrix.trace.spans_dropped*` on the trace's spans, plus spans
   * the standalone server refused over its per-trace cap, plus spans the app lost to a full export
   * queue (D-126). Absent when nothing was dropped.
   */
  droppedSpans?: DroppedSpans;
}

/** `TraceResponse.droppedSpans`. */
export interface DroppedSpans {
  /** Every dropped span, from the app and the server. */
  total: number;
  /**
   * Dropped in the app, by span kind (`db`, `http-out`, `redis`, `messaging`, `app`, `other`); empty
   * when unknown. `queue_full` counts the spans of any kind lost to a full export queue (D-126).
   */
  byKind: Record<string, number>;
  /** Dropped by the standalone server over its per-trace cap; 0 in the embedded dashboard. */
  byServer: number;
}

export interface ErrorItem {
  traceId: string;
  spanId: string;
  spanName: string;
  spanKind: SpanKind;
  /** Route of the trace's root span, when it has one. */
  route?: string;
  method?: string;
  statusCode?: number;
  /**
   * `exception.type` of the span's first exception event that is neither propagated nor expected
   * (`nestrix.exception.propagated` / `nestrix.exception.expected`, D-93, D-94), or the span's
   * status message.
   */
  errorType?: string;
  message?: string;
  timeUnixMs: number;
  /** Opaque paging cursor of this item. */
  cursor: string;
}

/** `GET api/v1/errors` */
export interface ErrorListResponse extends PagedResponse {
  items: ErrorItem[];
}

export interface RouteSeriesPoint {
  /** Start of the bucket, Unix ms. */
  timeUnixMs: number;
  count: number;
  errors: number;
  /** Percentile latencies of the bucket in ms; absent when `count` is 0. */
  p50Ms?: number;
  p95Ms?: number;
}

/** Per-route statistics, counted before sampling. */
export interface RouteStats {
  method: string;
  /** The route template, for example `/users/:id`. */
  route: string;
  count: number;
  /** 5xx or thrown handler; 4xx is not an error. */
  errors: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  /**
   * By time. A bucket without requests may be left out (the standalone server does): there are
   * `windowMinutes * 60_000 / bucketMs`, rounded up, from `fromUnixMs` on.
   */
  series: RouteSeriesPoint[];
}

/** `GET api/v1/routes` */
export interface RouteStatsResponse {
  windowMinutes: number;
  /** Width of one series bucket in ms. */
  bucketMs: number;
  fromUnixMs: number;
  toUnixMs: number;
  routes: RouteStats[];
}

/** Statistics of one method of one class (phase 3, D-56). */
export interface MethodStats {
  method: string;
  /** Calls counted before sampling. */
  calls: number;
  /** Calls that threw or whose promise rejected, counted before sampling. */
  errors: number;
  /** Sum of call durations in ms, counted before sampling. */
  totalMs: number;
  /** `totalMs / calls`; 0 when `calls` is 0. */
  avgMs: number;
  maxMs: number;
  /**
   * Own time per call in ms (duration minus time spent in child spans), estimated from the sampled
   * traces in the store; `null` when no sampled call of this method is in the store.
   */
  ownAvgMs: number | null;
}

/** Role of a traced class, as Nestrix recognises it. */
export type ClassKind =
  | "controller"
  | "service"
  | "repository"
  | "processor"
  | "provider"
  | "guard"
  | "pipe"
  | "interceptor"
  | "filter";

/** Statistics of one traced class: the sums over its methods. */
export interface ClassStats {
  className: string;
  kind: ClassKind;
  calls: number;
  errors: number;
  totalMs: number;
  avgMs: number;
  /** Own time in ms over the window, estimated as the sum over methods of `ownAvgMs * calls`; `null` when no method has an estimate. */
  ownMs: number | null;
  methods: MethodStats[];
  /**
   * The same sums for the previous window, counted the same way. Absent when the previous window
   * is not covered, or when the class had no calls in it.
   */
  previous?: ClassStatsPrevious;
}

/** The previous window's sums of one class (`ClassStats`). */
export interface ClassStatsPrevious {
  calls: number;
  errors: number;
  totalMs: number;
  avgMs: number;
  ownMs: number | null;
}

/** Sums over every class of the previous window, including classes with no calls now. */
export interface ClassStatsPreviousTotals {
  classes: number;
  calls: number;
  errors: number;
  totalMs: number;
  /** `null` when no class had an own-time estimate. */
  ownMs: number | null;
}

/** `GET api/v1/classes` */
export interface ClassStatsResponse {
  windowMinutes: number;
  fromUnixMs: number;
  toUnixMs: number;
  /**
   * `off`: no method spans were ever seen (no `NestrixInstrument`, or under `@nestjs/testing`).
   * `no-data-in-range`: they exist but none fall in the window (standalone server only; the
   * embedded dashboard reports `on` or `off`). `on` otherwise.
   */
  methodsState: "on" | "off" | "no-data-in-range";
  /**
   * Standalone server: true when the own-time estimate (`ownMs`, `ownAvgMs`) is from the newer
   * part of the range only (see `AppMapResponse.truncated`).
   */
  ownTimeTruncated?: boolean;
  /** Kept for compatibility: true unless `methodsState` is `off`. `classes` is empty when false. */
  methodsEnabled: boolean;
  classes: ClassStats[];
  /**
   * Whether statistics cover the whole previous window (the same length, just before this one),
   * as `RouteWindowCompareResponse.previousCovered`. Absent from older servers: show no change.
   */
  previousCovered?: boolean;
  /** Why `previousCovered` is false, otherwise `null`. */
  note?: string | null;
  /** Present when `previousCovered` is true. */
  previousTotals?: ClassStatsPreviousTotals;
}

export type MapNodeKind =
  | "app"
  | "database"
  | "cache"
  | "http"
  | "queue"
  | "other";

/** A node of the app map: the app itself, or something it calls. */
export interface MapNode {
  /** Stable within a response, e.g. `db:postgresql:localhost:5432/shop`. */
  id: string;
  kind: MapNodeKind;
  /** Display name, e.g. `postgresql shop`, `api.stripe.com`, `queue emails`. */
  name: string;
  /** `db.system.name`, `messaging.system`, or `http`. */
  system?: string;
}

/** Calls from one node to another, from the sampled spans in the store. */
export interface MapEdge {
  from: string;
  to: string;
  calls: number;
  errors: number;
  p50Ms: number;
  p95Ms: number;
  /** The same numbers for the previous window; absent when it is not covered or had no such calls. */
  previous?: MapEdgePrevious;
}

/** The previous window's numbers of one edge (`MapEdge`). */
export interface MapEdgePrevious {
  calls: number;
  errors: number;
  p50Ms: number;
  p95Ms: number;
}

/** Totals over every edge of the previous window, including edges with no calls now. */
export interface AppMapPreviousTotals {
  /** Nodes other than the app(s) that had calls. */
  targets: number;
  calls: number;
  errors: number;
  /** Highest edge p95; 0 without calls. */
  slowestP95Ms: number;
}

/** `GET api/v1/map`: the app and what it calls (D-56), built from the traces in the store, so it reflects sampling. */
export interface AppMapResponse {
  windowMinutes: number;
  fromUnixMs: number;
  toUnixMs: number;
  /**
   * Standalone server: true when the start of the range is not in the server's rollups yet (after
   * an upgrade it fills them from the stored spans, newest first), so the map is built from the
   * newer part (the same holds for `DependenciesResponse`).
   */
  truncated?: boolean;
  nodes: MapNode[];
  edges: MapEdge[];
  /**
   * Whether statistics cover the whole previous window (the same length, just before this one),
   * as `RouteWindowCompareResponse.previousCovered`. Absent from older servers: show no change.
   */
  previousCovered?: boolean;
  /** Why `previousCovered` is false, otherwise `null`. */
  note?: string | null;
  /** Present when `previousCovered` is true. */
  previousTotals?: AppMapPreviousTotals;
}

export type ApiErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "unavailable"
  | "internal"
  /** `409`: a profiler capture is already running. */
  | "conflict"
  /**
   * `429`: a profiler capture started within 10 s of the previous one's end; on the standalone
   * server also an API token request while the global budget of failed sign-ins is spent.
   */
  | "too_many_requests"
  /** `411`: a write without `Content-Length`. */
  | "length_required"
  /** `413`: a write body over its limit. */
  | "payload_too_large"
  /** `415`: a write that is not `application/json`. */
  | "unsupported_media_type"
  /** `503`, standalone server: a read ran past `NESTRIX_QUERY_TIMEOUT_MS`, or waited that long. */
  | "query_timeout";

export interface ApiError {
  error: { code: ApiErrorCode; message: string };
}
