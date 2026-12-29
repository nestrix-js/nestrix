/**
 * Query-parameter specs for the query API (v1).
 *
 * Each spec is an `as const` object so every bound and enum value is a literal type.
 * Two consumers, one source:
 *
 * - `@nestrix-js/ui` builds nuqs parsers from the values (`kind` picks the parser,
 *   `min`/`max`/`values`/`default` configure it).
 * - `@nestrix-js/nestjs` may only `import type` from this private package, so it cannot
 *   read the values. It writes its own copy annotated with the spec type, and `tsc`
 *   fails when the copy drifts (a different bound, a missing or extra key):
 *
 *   ```ts
 *   import type { TraceListParamsSpec } from '@nestrix-js/protocol';
 *   const spec: TraceListParamsSpec = { limit: { kind: 'int', min: 1, max: 200, default: 50 }, ... };
 *   ```
 *
 * Semantics the shapes cannot express: `before` and `after` are mutually exclusive
 * (both given is a `400`); `service` filters by `service.name` (the standalone server serves several services; an embedded dashboard answers empty unless it equals its own name);
 * `environment` (issue #28, D-101) filters by `deployment.environment.name`, beside `service` on
 * every route that takes it: absent is every environment, `unset` the data without an environment
 * (an embedded dashboard answers empty unless it equals its own environment, `unset` when it has
 * none); a parameter absent from the query string takes its
 * `default` when it has one and is unset otherwise; unknown parameters are a `400`.
 */

/** Integer in `[min, max]`; `oneOf`, when present, narrows it to those values. */
export interface IntParam {
  readonly kind: "int";
  readonly min: number;
  readonly max: number;
  readonly oneOf?: readonly number[];
  readonly default?: number;
}

/** Finite number in `[min, max]`. */
export interface NumberParam {
  readonly kind: "number";
  readonly min: number;
  readonly max: number;
  readonly default?: number;
}

/** String of at most `maxLength` characters; `pattern` is a regular-expression source, when present. */
export interface StringParam {
  readonly kind: "string";
  readonly maxLength: number;
  readonly pattern?: string;
  readonly default?: string;
}

/** One of `values`. */
export interface EnumParam {
  readonly kind: "enum";
  readonly values: readonly string[];
  readonly default?: string;
}

/** Opaque paging cursor of at most `maxLength` characters. */
export interface CursorParam {
  readonly kind: "cursor";
  readonly maxLength: number;
}

export type ParamSpec =
  | IntParam
  | NumberParam
  | StringParam
  | EnumParam
  | CursorParam;

/**
 * Windows the standalone server accepts on every aggregate route (`windowMinutes`): 15 min, 1 h,
 * 6 h, 24 h, 7 d and 30 d, capped at the server's retention (`MetaResponse.statistics.windowMinutesOptions`
 * lists those within it). The embedded dashboard keeps `[15, 60]` (the specs above).
 */
export const STANDALONE_WINDOW_MINUTES = [
  15, 60, 360, 1440, 10_080, 43_200,
] as const;

/**
 * What the standalone server's aggregate routes take in place of the embedded spec's
 * `windowMinutes`: any of {@link STANDALONE_WINDOW_MINUTES} (no spec default: the server applies the
 * route's own default, 15 minutes, or 60 for `routes/explain`), or a range with `fromUnixMs` and
 * `toUnixMs`, both together, never with `windowMinutes`: `to` after `from`, at most the retention
 * long and at most 5 minutes in the future. A range is widened to whole buckets (the response's
 * `fromUnixMs` and `windowMinutes` say what was read). The bucket width grows with the span:
 * 1 minute up to 60 minutes (5 on the charts of the span-based views), 5 minutes up to 6 hours,
 * 1 hour up to 7 days, 1 day above (`bucketMs` in the response).
 */
export const standaloneRangeParams = {
  windowMinutes: {
    kind: "int",
    min: 15,
    max: 43_200,
    oneOf: STANDALONE_WINDOW_MINUTES,
  },
  fromUnixMs: { kind: "int", min: 0, max: 8_640_000_000_000_000 },
  toUnixMs: { kind: "int", min: 0, max: 8_640_000_000_000_000 },
} as const;

/** An embedded spec with its `windowMinutes` replaced by {@link standaloneRangeParams}. */
export type StandaloneParamsSpec<T extends { windowMinutes: unknown }> = Omit<
  T,
  "windowMinutes"
> &
  typeof standaloneRangeParams;

/**
 * Attribute filters (issue #27, D-102): `attr.<key>=<value>` on the trace list, the timeline, the
 * error list and the error groups, for example `attr.tenant.id=acme`. The value is compared exactly
 * with the attribute's text (a number or boolean as its decimal or `true`/`false` text) on the
 * trace's root span, or, when the root has none, on the first span of the trace that has it. At
 * most {@link MAX_ATTRIBUTE_FILTERS} per request, all of which must match. Which keys are accepted:
 * `MetaResponse.attributeFilters`; the standalone server accepts only its
 * `NESTRIX_INDEXED_ATTRIBUTES` (an unknown key is a `400`), an embedded dashboard any key that
 * matches {@link ATTRIBUTE_FILTER_KEY_PATTERN}. Older backends answer `400` (unknown parameter).
 */
export const ATTRIBUTE_FILTER_PREFIX = "attr.";
export const MAX_ATTRIBUTE_FILTERS = 4;
export const MAX_ATTRIBUTE_FILTER_VALUE_LENGTH = 256;
export const ATTRIBUTE_FILTER_KEY_PATTERN = "^[A-Za-z][A-Za-z0-9_.-]{0,127}$";

/** `GET <path>/api/v1/traces` */
export const traceListParams = {
  limit: { kind: "int", min: 1, max: 200, default: 50 },
  before: { kind: "cursor", maxLength: 256 },
  after: { kind: "cursor", maxLength: 256 },
  route: { kind: "string", maxLength: 512 },
  method: { kind: "string", maxLength: 16 },
  status: { kind: "enum", values: ["ok", "error", "4xx", "5xx"] },
  minDurationMs: { kind: "number", min: 0, max: 86_400_000 },
  maxDurationMs: { kind: "number", min: 0, max: 86_400_000 },
  /**
   * Case-insensitive text in a span name or the route; an exact request id (the root's recorded
   * `x-request-id` request or response header) also matches (D-102).
   */
  search: { kind: "string", maxLength: 200 },
  /**
   * `http`, `scheduled` and `other` match the trace's root (`TraceSummary.type`). `job` matches
   * every trace with `TraceSummary.hasJob`, whatever its root, so a request that enqueued a
   * job appears under both `http` and `job`.
   */
  type: { kind: "enum", values: ["http", "job", "scheduled", "other"] },
  release: { kind: "string", maxLength: 255 },
  user: { kind: "string", maxLength: 256 },
  /**
   * `true`: traces where any span failed (`TraceSummary.hasErrors`: an error root, a failed job,
   * an error recorded on a child span); `false`: traces with none. Absent: no filter (D-94).
   * Additive; `status=error` still means the root's own outcome.
   */
  hasErrors: { kind: "enum", values: ["true", "false"] },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
  /** Root started at or after / at or before this Unix time in milliseconds (the timeline's range). */
  fromUnixMs: { kind: "int", min: 0, max: 8_640_000_000_000_000 },
  toUnixMs: { kind: "int", min: 0, max: 8_640_000_000_000_000 },
} as const;
export type TraceListParamsSpec = typeof traceListParams;

/** `GET <path>/api/v1/logs`, standalone server only (issue #17). */
export const logSearchParams = {
  limit: { kind: "int", min: 1, max: 200, default: 100 },
  before: { kind: "cursor", maxLength: 256 },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
  /** Minimum level. */
  severity: {
    kind: "enum",
    values: ["trace", "debug", "info", "warn", "error", "fatal"],
  },
  text: { kind: "string", maxLength: 200 },
  match: { kind: "enum", values: ["words", "substring"] },
  traceId: { kind: "string", maxLength: 32, pattern: "^[0-9a-f]{32}$" },
  fromUnixMs: { kind: "int", min: 0, max: 8_640_000_000_000_000 },
  toUnixMs: { kind: "int", min: 0, max: 8_640_000_000_000_000 },
} as const;
export type LogSearchParamsSpec = typeof logSearchParams;

/** `GET <path>/api/v1/dependencies` */
export const dependencyParams = {
  windowMinutes: {
    kind: "int",
    min: 15,
    max: 60,
    oneOf: [15, 60],
    default: 15,
  },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
} as const;
export type DependencyParamsSpec = typeof dependencyParams;

/** `GET <path>/api/v1/traces/timeline`: the window, and the trace list's filters that make sense for counts. */
export const traceTimelineParams = {
  windowMinutes: {
    kind: "int",
    min: 15,
    max: 60,
    oneOf: [15, 60],
    default: 15,
  },
  route: { kind: "string", maxLength: 512 },
  method: { kind: "string", maxLength: 16 },
  status: { kind: "enum", values: ["ok", "error", "4xx", "5xx"] },
  search: { kind: "string", maxLength: 200 },
  type: { kind: "enum", values: ["http", "job", "scheduled", "other"] },
  release: { kind: "string", maxLength: 255 },
  user: { kind: "string", maxLength: 256 },
  hasErrors: { kind: "enum", values: ["true", "false"] },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
} as const;
export type TraceTimelineParamsSpec = typeof traceTimelineParams;

/** `GET <path>/api/v1/errors` */
export const errorListParams = {
  /** Only the errors of the window, which starts where that of the error groups does. Unset: all. */
  windowMinutes: { kind: "int", min: 15, max: 60, oneOf: [15, 60] },
  limit: { kind: "int", min: 1, max: 200, default: 50 },
  before: { kind: "cursor", maxLength: 256 },
  after: { kind: "cursor", maxLength: 256 },
  route: { kind: "string", maxLength: 512 },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
} as const;
export type ErrorListParamsSpec = typeof errorListParams;

/** `GET <path>/api/v1/errors/groups` */
export const errorGroupParams = {
  windowMinutes: {
    kind: "int",
    min: 15,
    max: 60,
    oneOf: [15, 60],
    default: 15,
  },
  route: { kind: "string", maxLength: 512 },
  service: { kind: "string", maxLength: 256 },
  /**
   * Standalone server: which stored triage states to list. Unset: every group but the ignored
   * ones. `open` includes groups the server has no stored state for. The embedded dashboard
   * accepts and ignores it.
   */
  triage: {
    kind: "enum",
    values: ["all", "open", "resolved", "regressed", "ignored"],
  },
  environment: { kind: "string", maxLength: 256 },
} as const;
export type ErrorGroupParamsSpec = typeof errorGroupParams;

/** `GET <path>/api/v1/errors/insights` */
export const errorInsightsParams = {
  route: { kind: "string", maxLength: 512 },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
} as const;
export type ErrorInsightsParamsSpec = typeof errorInsightsParams;

/** `GET <path>/api/v1/routes` */
export const routeStatsParams = {
  windowMinutes: {
    kind: "int",
    min: 15,
    max: 60,
    oneOf: [15, 60],
    default: 15,
  },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
} as const;
export type RouteStatsParamsSpec = typeof routeStatsParams;

/** `GET <path>/api/v1/classes` */
export const classStatsParams = {
  windowMinutes: {
    kind: "int",
    min: 15,
    max: 60,
    oneOf: [15, 60],
    default: 15,
  },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
} as const;
export type ClassStatsParamsSpec = typeof classStatsParams;

/** `GET <path>/api/v1/map` */
export const appMapParams = {
  windowMinutes: {
    kind: "int",
    min: 15,
    max: 60,
    oneOf: [15, 60],
    default: 15,
  },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
} as const;
export type AppMapParamsSpec = typeof appMapParams;

/** `GET <path>/api/v1/queries` */
export const queryStatsParams = {
  windowMinutes: {
    kind: "int",
    min: 15,
    max: 60,
    oneOf: [15, 60],
    default: 15,
  },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
  sort: { kind: "enum", values: ["total", "count", "p95", "max"] },
  limit: { kind: "int", min: 1, max: 200, default: 50 },
} as const;
export type QueryStatsParamsSpec = typeof queryStatsParams;

/** `GET <path>/api/v1/trace?id=<traceId>`: a 32-character lowercase hex trace id. */
export const traceParams = {
  id: { kind: "string", maxLength: 32, pattern: "^[0-9a-f]{32}$" },
} as const;
export type TraceParamsSpec = typeof traceParams;

/** `GET <path>/api/v1/meta` takes no parameters. */
export const metaParams = {} as const;
export type MetaParamsSpec = typeof metaParams;

/**
 * `POST <path>/api/v1/profiles`: the JSON body's fields (not the query string). Unknown fields are
 * a `400`; the body is at most 1,024 bytes.
 */
export const profileStartBody = {
  durationSeconds: { kind: "int", min: 1, max: 120, default: 30 },
} as const;
export type ProfileStartBodySpec = typeof profileStartBody;

/** `GET <path>/api/v1/profiles/<id>` and `.../<id>/download`: the path segment `<id>`. */
export const profileIdParams = {
  id: { kind: "string", maxLength: 16, pattern: "^[0-9a-f]{16}$" },
} as const;
export type ProfileIdParamsSpec = typeof profileIdParams;

/**
 * `GET <path>/api/v1/metrics/series` (issue #18, standalone server with `NESTRIX_METRICS=on`).
 * `metric` is required (a catalog name; another is a `400`). `fromUnixMs`/`toUnixMs` default to the
 * last hour; `toUnixMs` must be after `fromUnixMs`. `stepMs` defaults to the smallest whole minute
 * that gives at most 360 buckets, above 15 minutes to whole hours (D-147); at most 1,440 buckets. `by=instance` returns one series per
 * instance (at most 20, most data first) instead of one across instances; not for histograms.
 * `environment` as on the other routes (D-101).
 */
export const metricSeriesParams = {
  metric: { kind: "string", maxLength: 128 },
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
  instance: { kind: "string", maxLength: 256 },
  fromUnixMs: { kind: "int", min: 0, max: 8_640_000_000_000_000 },
  toUnixMs: { kind: "int", min: 0, max: 8_640_000_000_000_000 },
  stepMs: { kind: "int", min: 60_000, max: 86_400_000 },
  aggregation: { kind: "enum", values: ["sum", "avg", "max", "min"] },
  by: { kind: "enum", values: ["instance"] },
} as const;
export type MetricSeriesParamsSpec = typeof metricSeriesParams;

/**
 * Issue #87 (D-118): `series` with `NESTRIX_METRICS=all`. The spec above, with a `metric` of any
 * stored name (up to 255 characters) and `by=attr.<key>` beside `by=instance`: one series per value
 * of that attribute, at most {@link MAX_METRIC_GROUPS}, most data first. It also takes
 * `attr.<key>=<value>` filters ({@link ATTRIBUTE_FILTER_PREFIX}, keys matching
 * {@link ATTRIBUTE_FILTER_KEY_PATTERN}, at most {@link MAX_ATTRIBUTE_FILTERS}). With `on` the spec
 * above applies as is.
 */
export const metricSeriesAllParams = {
  ...metricSeriesParams,
  metric: { kind: "string", maxLength: 255 },
  by: {
    kind: "string",
    maxLength: 133,
    pattern: "^(instance|attr\\.[A-Za-z][A-Za-z0-9_.-]{0,127})$",
  },
} as const;
export type MetricSeriesAllParamsSpec = typeof metricSeriesAllParams;
/** `by=instance` and `by=attr.<key>` return at most this many series. */
export const MAX_METRIC_GROUPS = 20;

/** `GET <path>/api/v1/metrics/catalog`: the range defaults to the last hour. */
export const metricCatalogParams = {
  service: { kind: "string", maxLength: 256 },
  environment: { kind: "string", maxLength: 256 },
  fromUnixMs: { kind: "int", min: 0, max: 8_640_000_000_000_000 },
  toUnixMs: { kind: "int", min: 0, max: 8_640_000_000_000_000 },
} as const;
export type MetricCatalogParamsSpec = typeof metricCatalogParams;
